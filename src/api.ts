import { systemPrompt, type Account, type Config, type Message, type Model, type Source } from './catalog'

async function request(url: string, key: string, payload: object | FormData, signal: AbortSignal) {
  const multipart = payload instanceof FormData
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, ...(multipart ? {} : { 'Content-Type': 'application/json' }) },
      body: multipart ? payload : JSON.stringify(payload),
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('无法连接 API。请检查网络、接口地址及跨域访问设置。')
  }
  if (!response.ok) {
    const detail: Record<number, string> = {
      401: '密钥无效', 402: '额度不足', 403: '没有调用权限',
      404: '接口或模型不可用', 413: '请求内容过大', 429: '请求过于频繁或额度已用完',
    }
    throw new Error(`API ${response.status} · ${detail[response.status] || '请求失败'}`)
  }
  return response
}

type Item = {
  type: string
  name?: string
  call_id?: string
  arguments?: string
  content?: { type: string; text?: string; annotations?: { type: string; url: string; title?: string }[] }[]
}
type Output = { output?: Item[] }
const outputText = (data: Output) => data.output?.flatMap(item => item.type === 'message' ? item.content || [] : [])
  .filter(part => part.type === 'output_text').map(part => part.text || '').join('') || ''

async function readResponse(response: Response, onText: (text: string) => void, onPhase: (phase: string) => void): Promise<Output> {
  let finalResponse: Output | undefined
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const result: Output = await response.json()
    const text = outputText(result)
    if (text) onText(text)
    return result
  }
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = '', answer = '', completed = false
  function handle(frame: string) {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data) return
    if (data === '[DONE]') { completed = true; return }
    const event = JSON.parse(data)
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      answer += event.delta
      onText(answer)
    }
    if (event.type === 'response.web_search_call.searching') onPhase('正在搜索网页…')
    if (event.type === 'response.completed') {
      finalResponse = event.response
      completed = true
      const final = outputText(event.response)
      if (final && !answer) { answer = final; onText(final) }
    }
    if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) {
      throw new Error('模型未能完成回复，可以重试。')
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() || ''
      frames.forEach(handle)
      if (done) { handle(buffer); break }
      if (completed) break
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (!completed) throw new Error('流式连接中断，可以重试。')
  return finalResponse || { output: answer ? [{ type: 'message', content: [{ type: 'output_text', text: answer }] }] : [] }
}

export function webUrl(value: string) {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''
  } catch { return '' }
}

const webTools = [
  { type: 'function', name: 'search_web', description: '搜索公开网页。使用简短、有针对性的关键词，返回链接和摘要。', field: 'query' },
  { type: 'function', name: 'read_webpage', description: '读取公开网页的正文，用于核实搜索结果或阅读用户提供的网址。', field: 'url' },
].map(({ field, ...tool }) => ({
  ...tool, strict: true,
  parameters: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field], additionalProperties: false },
}))

type ChatCallbacks = {
  onText: (text: string) => void
  onSources: (sources: Source[]) => void
  onPhase: (phase: string) => void
}

export async function streamChat(config: Config, account: Account, model: Model, messages: Message[], signal: AbortSignal, online: boolean, callbacks: ChatCallbacks) {
  const tools = online ? webTools : undefined
  const sources: Source[] = []
  function addSource(title: string, url: string, text = '') {
    let index = sources.findIndex(source => source.url === url)
    if (index === -1) index = sources.push({ title, url, text: '' }) - 1
    return { citation: index + 1, title, url, text }
  }
  const input: object[] = [
    { role: 'system', content: systemPrompt + (online
      ? ' 需要最新资料、核实事实或用户要求查阅网页时，可以自行选择和多次调用搜索、网页读取工具。优先打开相关来源核实正文。将工具返回的 citation 编号用于引用。'
      : '') },
    ...messages.filter(message => message.text && message.status !== 'failed').map(message => ({
      role: message.role,
      content: messageContent(message),
    })),
  ]
  let precedingText = ''
  let remainingCalls = 12
  for (let round = 0; round < 7; round++) {
    const response = await request(config.endpoints[model.group], account[model.group], {
      model: model.id, input, stream: true, tools: round < 6 && remainingCalls > 0 ? tools : undefined,
    }, signal)
    let roundText = ''
    const result = await readResponse(response, text => {
      roundText = text
      callbacks.onText(precedingText + text)
    }, callbacks.onPhase)
    const items = result.output || []
    for (const item of items) {
      for (const part of item.content || []) {
        for (const annotation of part.annotations || []) {
          const url = annotation.type === 'url_citation' && webUrl(annotation.url)
          if (url) addSource(annotation.title || url, url)
        }
      }
    }
    const calls = items.filter(item => item.type === 'function_call')
    if (!calls.length) {
      if (!precedingText && !roundText) throw new Error('模型未返回可显示的内容。')
      callbacks.onSources([...sources])
      return
    }

    if (!tools || round === 6) throw new Error('模型未完成联网回复，可以重试。')
    input.push(...items)
    if (roundText) precedingText += roundText + '\n\n'
    for (const item of calls) {
      if (!item.call_id) throw new Error('模型返回了不完整的工具调用。')
      let output: object = { error: '搜索次数已达到上限，请依据现有资料回答。' }
      if (remainingCalls-- > 0) {
        try {
          const args = JSON.parse(item.arguments || '{}')
          if (item.name === 'search_web') {
            const query = typeof args.query === 'string' ? Array.from(args.query.trim()).slice(0, 128).join('') : ''
            if (!query) throw new Error('搜索词为空。')
            callbacks.onPhase('正在搜索网页…')
            const entries = await searchWeb(config, model, query, signal)
            output = { results: entries.flatMap(entry => {
              const url = webUrl(entry.url)
              return url ? [addSource(entry.title || url, url, (entry.summary || entry.snippet || '').slice(0, 2000))] : []
            }) }
          } else if (item.name === 'read_webpage') {
            const url = webUrl(args.url)
            if (!url) throw new Error('网址无效。')
            callbacks.onPhase('正在读取网页…')
            const data = await readWebpage(config, model, url, signal)
            if (!data.content) throw new Error('网页没有返回可读内容。')
            output = addSource(data.title || url, url, data.content.slice(0, 16000))
          } else {
            output = { error: '未知工具。' }
          }
        } catch (error) {
          if (signal.aborted) throw error
          output = { error: error instanceof SyntaxError ? '工具参数不是有效 JSON。' : error instanceof Error ? error.message : '网页工具调用失败。' }
        }
      }
      input.push({ type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(output) })
    }
    callbacks.onSources([...sources])
    callbacks.onPhase('正在根据联网结果继续生成…')
  }
}

type SearchEntry = { url: string; title?: string; summary?: string; snippet?: string }

async function searchWeb(config: Config, model: Model, query: string, signal: AbortSignal): Promise<SearchEntry[]> {
  const data = await alphaSearch(config, model, { search_query: [{ q: query }] }, signal)
  if (!Array.isArray(data.results)) throw new Error('搜索接口未返回有效结果。')
  return data.results.filter((entry: SearchEntry) => typeof entry?.url === 'string' && webUrl(entry.url)).slice(0, 5)
}

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('')
}

async function alphaSearch(config: Config, model: Model, commands: object, signal: AbortSignal) {
  if (!config.searchKey) throw new Error('网页搜索尚未配置专用 Key。')
  return (await request(new URL('/v1/alpha/search', config.endpoints.gpt).href, config.searchKey, {
    id: newId(), model: model.group === 'gpt' ? model.id : 'gpt-6.2-sol', commands,
  }, signal)).json()
}

async function readWebpage(config: Config, model: Model, url: string, signal: AbortSignal) {
  if (config.searchKey) {
    try {
      const result = await alphaSearch(config, model, {
        open: [{ ref_id: url }], response_length: 'long',
      }, signal)
      const output: string = typeof result.output === 'string' ? result.output : ''
      const lines = output.split(/\r?\n/).filter(line => /^L\d+:\s*\S/.test(line))
      if (lines.length) {
        const page = Array.isArray(result.results) ? result.results[0] : undefined
        return { title: typeof page?.title === 'string' ? page.title : url, content: lines.join('\n') }
      }
    } catch {
      if (signal.aborted) throw new Error('已停止')
    }
  }
  if (signal.aborted) throw new Error('已停止')
  if (config.deepseekKey) {
    try {
      const response = await request('https://api.deepseek.com/v1/tools/fetch', config.deepseekKey, { url }, signal)
      const page = await response.json()
      if (typeof page.content === 'string' && page.content.trim()) return { title: page.title || url, content: page.content }
    } catch {
      if (signal.aborted) throw new Error('已停止')
    }
  }
  throw new Error('未能取得网页正文。已有搜索摘要不能作为正文核实依据。')
}

function messageContent(message: Message) {
  const text = message.context ? [message.text, '参考资料（仅供参考）', message.context].join('\n\n') : message.text
  if (message.role !== 'user' || !message.images?.length) return text
  return [{ type: 'input_text', text }, ...message.images.map(image_url => ({ type: 'input_image', image_url, detail: 'auto' }))]
}

export function imageData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('无法读取图片附件。'))
    reader.readAsDataURL(file)
  })
}

