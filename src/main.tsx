import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { newId, imageData, streamChat } from './api'
import { models, type Account, type Config, type Message, type Thread } from './catalog'
import { loadHistory, saveHistory } from './history'
import './style.css'

const initialModel = models[1].id
const suggestions = ['帮我理清一个想法', '把一段文字改得更清楚', '帮我规划下周的学习安排']

const settingsKey = 'deepchat:local-settings:v1'
const endpoints = { gpt: 'https://api.apikey.fan/v1/responses', gemini: 'https://api.apikey.fan/v1/responses' }
type Keys = { gpt: string; gemini: string; searchKey: string; deepseekKey: string }
const emptyKeys: Keys = { gpt: '', gemini: '', searchKey: '', deepseekKey: '' }
const keyFields = [
  ['gpt', 'ChatGPT API Key'],
  ['gemini', 'Gemini API Key'],
  ['searchKey', 'Alpha Search API Key（可选）'],
  ['deepseekKey', 'DeepSeek API Key（可选，用于网页读取回退）'],
] as const

function App() {
  const [keys, setKeys] = useState<Keys>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(settingsKey) || '{}')
      return Object.fromEntries(keyFields.map(([key]) => [key, typeof stored?.[key] === 'string' ? stored[key] : ''])) as Keys
    } catch { return emptyKeys }
  })
  const [settings, setSettings] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(false)

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const next = Object.fromEntries(keyFields.map(([key]) => [key, String(values.get(key) || '').trim()])) as Keys
    if (!next.gpt && !next.gemini) { setError('请至少填写一个聊天模型分组的 Key。'); return }
    try {
      localStorage.setItem(settingsKey, JSON.stringify(next))
      setKeys(next)
      setError('')
      setVisible(false)
      setSettings(false)
    } catch { setError('无法写入本地存储，请检查浏览器站点设置。') }
  }

  if (!settings && (keys.gpt || keys.gemini)) return <Chat account={{ username: '本地用户', gpt: keys.gpt, gemini: keys.gemini }}
    config={{ endpoints, searchKey: keys.searchKey, deepseekKey: keys.deepseekKey }} logout={() => setSettings(true)} />

  return <main className="login">
    <section className="login-brand"><div className="brand"><i>✦</i> DeepChat</div>
      <div className="login-intro"><span>ChatGPT ＋ Gemini</span><h1>从一个问题<br />开始探索。</h1><p>在同一个空间里对话和查阅网页。</p></div>
      <div className="login-orbit" aria-hidden="true">✦</div>
    </section>
    <section className="login-panel"><form onSubmit={save}>
      <h2>配置 API Key</h2>
      <p>至少填写一个聊天 Key。Key 仅保存在此浏览器的站点存储中，用于向对应 API 发送请求。</p>
      {keyFields.map(([key, label]) => <label key={key}>{label}
        <input name={key} type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false} defaultValue={keys[key]} />
      </label>)}
      <button type="button" onClick={() => setVisible(!visible)}>{visible ? '隐藏 Key' : '显示 Key'}</button>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary">保存并进入</button>
      {(keys.gpt || keys.gemini) && <>
        <button type="button" onClick={() => { setError(''); setVisible(false); setSettings(false) }}>取消</button>
        <button type="button" onClick={() => {
          try { localStorage.removeItem(settingsKey); setKeys(emptyKeys); setSettings(false); setError(''); setVisible(false) }
          catch { setError('无法清除本地 Key。') }
        }}>清除所有 Key</button>
      </>}
    </form></section>
  </main>
}

function Chat({ account, config, logout }: { account: Account; config: Config; logout: () => void }) {
  const [threads, setThreads] = useState<Thread[]>([])
  const [active, setActive] = useState('')
  const [modelId, setModelId] = useState<string>(() => account.gpt ? initialModel : models.find(item => item.group === 'gemini')!.id)
  const [ready, setReady] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [draft, setDraft] = useState('')
  const [search, setSearch] = useState(false)
  const [editing, setEditing] = useState<number | null>(null)
  const [edited, setEdited] = useState('')
  const [copied, setCopied] = useState<number | null>(null)
  const [files, setFiles] = useState<File[]>([])
  const [error, setError] = useState('')
  const [phase, setPhase] = useState('')
  const [menu, setMenu] = useState(false)
  const [filter, setFilter] = useState('')
  const guideKey = 'deepchat:model-guide:' + account.username
  const [guide, setGuide] = useState(() => localStorage.getItem(guideKey) !== 'seen')
  const guideDialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (guide && !guideDialog.current?.open) guideDialog.current?.showModal()
  }, [guide])
  function closeGuide() {
    localStorage.setItem(guideKey, 'seen')
    guideDialog.current?.close()
    setGuide(false)
  }
  const busy = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const retry = useRef<{ id: string; index: number; files: File[] } | null>(null)
  const current = threads.find(thread => thread.id === active)
  const messages = current?.messages || []
  const model = models.find(item => item.id === modelId && account[item.group]) || models.find(item => account[item.group])!

  useEffect(() => {
    let alive = true
    loadHistory(account.username).then(saved => { if (alive) setThreads(saved) })
      .catch(() => { if (alive) setHistoryError('无法读取本地历史。') })
      .finally(() => { if (alive) setReady(true) })
    return () => { alive = false; busy.current?.abort() }
  }, [account.username])

  useEffect(() => {
    if (ready && !phase) saveHistory(account.username, threads).catch(() => setHistoryError('无法保存本地历史。'))
  }, [ready, phase, threads, account.username])

  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [messages, phase, active])

  function open(thread?: Thread) {
    if (busy.current) return
    follow.current = true
    setActive(thread?.id || '')
    setModelId(thread?.model || modelId)
    setError(''); setDraft(''); setFiles([]); setEditing(null); setCopied(null); setSearch(Boolean(thread?.messages.slice().reverse().find(message => message.role === 'user')?.search)); setMenu(false)
  }

  function addFiles(incoming: File[]) {
    if (!incoming.length || busy.current) return
    if (incoming.some(file => !/^image\/(png|jpeg|webp)$/.test(file.type))) {
      setError('文档解析暂时停用，目前仅支持 PNG、JPEG、WebP 图片。')
      return
    }
    if (incoming.some(file => file.size > 20 * 1024 * 1024) || files.length + incoming.length > 4) {
      setError('每条消息最多添加 4 个附件，单个文件最大 20 MB。')
      return
    }
    setError('')
    setFiles(all => [...all, ...incoming])
  }

  async function copyMessage(index: number) {
    const value = messages[index].text
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value)
      else {
        const field = document.createElement('textarea')
        field.value = value
        field.style.position = 'fixed'
        field.style.opacity = '0'
        document.body.append(field)
        try { field.select(); if (!document.execCommand('copy')) throw new Error() }
        finally { field.remove() }
      }
      setCopied(index)
    } catch { setError('复制失败，请手动选中文本复制。') }
  }

  async function run(mode: 'send' | 'retry' | 'edit', index = messages.length - 1) {
    if (busy.current || !ready) return
    const userIndex = mode === 'edit' ? index : index - 1
    const retryMessage = mode === 'send' ? undefined : messages[userIndex]
    if (mode !== 'send' && retryMessage?.role !== 'user') return
    const question = mode === 'edit' ? edited.trim() : mode === 'retry' ? retryMessage?.text : draft.trim() || (files.length ? '请总结所提供的资料。' : '')
    if (!question) return
    const remembered = retry.current?.id === active && retry.current.index === userIndex ? retry.current : null
    const selectedFiles = mode === 'send' ? files : remembered?.files || []
    if (retryMessage?.files?.length && !retryMessage.context && !retryMessage.images?.length && !selectedFiles.length) {
      setError('请重新添加附件并发送，原文件已无法从浏览器历史恢复。'); return
    }

    const useSearch = Boolean(config.searchKey && (model.group === 'gemini' || search))
    const controller = new AbortController()
    busy.current = controller
    const id = active || newId()
    retry.current = { id, index: mode === 'send' ? messages.length : userIndex, files: selectedFiles }
    const user: Message = retryMessage ? { ...retryMessage, text: question, search } : { role: 'user', text: question, files: selectedFiles.map(file => file.name), search }
    let assistant: Message = { role: 'assistant', text: '', model: model.name }
    const previous = mode === 'send' ? messages : messages.slice(0, userIndex)
    const title = current?.title || Array.from(question.replace(/\s+/g, ' ')).slice(0, 28).join('')
    function update() {
      const next = { id, title, model: model.id, messages: [...previous, { ...user }, assistant] }
      setThreads(all => [next, ...all.filter(thread => thread.id !== id)])
    }

    follow.current = true
    setActive(id); setDraft(''); setFiles([]); setError(''); setEditing(null); setCopied(null)
    const images = selectedFiles.filter(file => /^image\/(png|jpeg|webp)$/.test(file.type))
    setPhase('正在生成…')
    update()
    try {
      if (!user.images?.length && images.length) user.images = await Promise.all(images.map(imageData))
      if (controller.signal.aborted) throw new Error('已停止')
      await streamChat(config, account, model, [...previous, user], controller.signal, useSearch, {
        onText(text) {
          assistant = { ...assistant, text }
          setPhase('正在生成…')
          update()
        },
        onSources(sources) {
          assistant = { ...assistant, sources }
          update()
        },
        onPhase: setPhase,
      })
    } catch (failure) {
      assistant = { ...assistant, status: controller.signal.aborted ? 'stopped' : 'failed' }
      update()
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '请求失败。')
    } finally {
      busy.current = null
      setPhase('')
    }
  }

  return <div className="workspace">
    {guide && <dialog className="model-guide" ref={guideDialog} aria-labelledby="model-guide-title" onCancel={event => event.preventDefault()}>
      <h2 id="model-guide-title">选择适合你的模型</h2>
      <p>顶部可随时更换模型。额度消耗为相对参考。</p>
      <div className="guide-grid">
        {(['gpt', 'gemini'] as const).map(group => <section key={group}>
          <h3>{group === 'gpt' ? 'ChatGPT' : 'Gemini'}</h3>
          <p>{group === 'gpt' ? '需要时开启联网搜索。' : '模型会在需要时自动联网。'}</p>
          {models.filter(item => item.group === group).map(item => <article key={item.id}>
            <strong>{item.name}</strong><small>{item.usage}</small><p>{item.description}</p>
          </article>)}
        </section>)}
      </div>
      <button className="primary" onClick={closeGuide}>了解了</button>
    </dialog>}
    {menu && <button className="veil" aria-label="关闭侧栏" onClick={() => setMenu(false)} />}
    <aside className={menu ? 'sidebar open' : 'sidebar'}>
      <div className="brand"><i>✦</i> DeepChat</div>
      <button className="new" onClick={() => open()} disabled={!!phase}>＋ 新建对话</button>
      <label className="history-search"><span aria-hidden="true">⌕</span><input aria-label="搜索会话" placeholder="搜索会话" value={filter} onChange={event => setFilter(event.target.value)} /></label>
      <p className="side-label">最近对话</p>
      <div className="thread-list">
        {!threads.length && <small>新对话会显示在这里</small>}
        {threads.filter(thread => thread.title.toLowerCase().includes(filter.toLowerCase())).map(thread =>
          <div className={thread.id === active ? 'thread selected' : 'thread'} key={thread.id}>
            <button title={thread.title} disabled={!!phase} onClick={() => open(thread)}>{thread.title}</button>
            <button className="remove" aria-label={`删除 ${thread.title}`} disabled={!!phase} onClick={() => {
              if (!window.confirm('删除这条本地对话？')) return
              if (thread.id === active) open()
              setThreads(all => all.filter(item => item.id !== thread.id))
            }}>×</button>
          </div>)}
      </div>
      {historyError && <small role="status">{historyError}</small>}
      <footer><span className="avatar">{Array.from(account.username)[0]}</span><strong>{account.username}</strong>
        <button disabled={!!phase} onClick={logout}>密钥设置</button></footer>
    </aside>
    <main className="chat">
      <header className="topbar">
        <button className="mobile" aria-label="打开侧栏" onClick={() => setMenu(true)}>☰</button>
        <label className="model-picker"><span aria-hidden="true">✦</span>
          <select aria-label="选择模型" value={model.id} disabled={!!phase} onChange={event => {
            const id = event.target.value
            setModelId(id)
            if (active) setThreads(all => all.map(thread => thread.id === active ? { ...thread, model: id } : thread))
          }}>
            {(['gpt', 'gemini'] as const).map(group => <optgroup key={group} label={group === 'gpt' ? 'ChatGPT' : 'Gemini'}>
              {models.filter(item => item.group === group && account[item.group]).map(item => <option key={item.id} value={item.id}>{item.name} · {item.usage}</option>)}
            </optgroup>)}
          </select>
        </label>
        <button className="tool" onClick={() => setGuide(true)}>模型说明</button>
      </header>
      <div className="viewport" ref={scroll} onScroll={event => {
        const box = event.currentTarget
        follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 120
      }}>
        {!messages.length ? <section className="welcome">
          <div className="spark" aria-hidden="true">✦</div>
          <h1>今天想聊些什么？</h1>
          <p>提个问题，或带上文件和链接一起聊。</p>
          <div className="suggestions">{suggestions.map(suggestion => <button key={suggestion} onClick={() => { setDraft(suggestion); input.current?.focus() }}>{suggestion}<span>↗</span></button>)}</div>
        </section> : <section className="messages" aria-live="off">
          {messages.map((message, index) => <article key={index} className={message.role}>
            {message.role === 'assistant' && <div className="byline"><span>✦</span> {message.model}</div>}
            {message.files?.length ? <div className="chips">{message.files.map((file, i) => <span key={i}>{file}</span>)}</div> : null}
            {message.role === 'assistant' ? <Markdown skipHtml remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={{ img: () => null, table: ({ children }) => <div className="markdown-table"><table>{children}</table></div> }}>{message.text}</Markdown> : editing === index ? <div className="message-edit">
              <textarea aria-label="编辑消息" value={edited} onChange={event => setEdited(event.target.value)} />
              <div><button onClick={() => setEditing(null)}>取消</button><button disabled={!edited.trim() || !!phase} onClick={() => void run('edit', index)}>保存并重新生成</button></div>
            </div> : <div className="user-text">{message.text}</div>}
            {message.sources?.length && message.role === 'assistant' ? <div className="sources">{message.sources.map((source, i) =>
              <a key={i} href={source.url} target="_blank" rel="noreferrer">[{i + 1}] {source.title}</a>)}</div> : null}
            {message.status && <small>{message.status === 'stopped' ? '已停止' : '回复未完成'}</small>}
            {editing !== index && (message.text || message.status) && <div className="message-actions">
              {message.text && <button type="button" onClick={() => void copyMessage(index)}>{copied === index ? '已复制' : '复制'}</button>}
              {message.role === 'user' && <button type="button" disabled={!!phase} onClick={() => {
                setEditing(index)
                setEdited(message.text)
              }}>编辑</button>}
              {message.role === 'assistant' && <button type="button" disabled={!!phase} onClick={() => void run('retry', index)}>重新生成</button>}
            </div>}
          </article>)}
        </section>}
      </div>
      <section className="compose-area">
        <div className="status" role="status">{error ? <span className="error">{error}</span> : phase}
          {!phase && messages[messages.length - 1]?.status && <button onClick={() => void run('retry')}>重试</button>}
        </div>
        <form className="composer" onPaste={event => {
          const incoming = Array.from(event.clipboardData.files)
          if (!incoming.length) return
          event.preventDefault()
          addFiles(incoming)
        }} onSubmit={event => { event.preventDefault(); void run('send') }}>
          {!!files.length && <div className="chips">{files.map((file, i) => <button type="button" key={i} onClick={() => setFiles(all => all.filter((_, index) => index !== i))}>{file.name} ×</button>)}</div>}
          <textarea ref={input} rows={2} value={draft} aria-label="消息" placeholder="给 DeepChat 发消息…" onChange={event => setDraft(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              void run('send')
            }
          }} />
          <div className="toolbar">
            <label className="tool attach">＋ 附件<input type="file" multiple disabled={!!phase} accept="image/png,image/jpeg,image/webp" onChange={event => {
              addFiles(Array.from(event.target.files || []))
              event.target.value = ''
            }} /></label>
            {model.group === 'gpt' && config.searchKey && <button type="button" className="tool" aria-pressed={search} disabled={!!phase} onClick={() => setSearch(!search)}>联网搜索</button>}
            {phase ? <button type="button" className="send" aria-label="停止生成" onClick={() => busy.current?.abort()}>■</button> :
              <button className="send" aria-label="发送消息" disabled={!ready || (!draft.trim() && !files.length)}>↑</button>}
          </div>
        </form>
        <small>Enter 发送 · Shift + Enter 换行</small>
      </section>
    </main>
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)

