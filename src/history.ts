import type { Thread } from './catalog'

function openHistory(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('deepchat', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('history')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function loadHistory(username: string): Promise<Thread[]> {
  const db = await openHistory()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('history').objectStore('history').get(username)
      request.onsuccess = () => resolve(request.result || [])
      request.onerror = () => reject(request.error)
    })
  } finally { db.close() }
}

export async function saveHistory(username: string, threads: Thread[]) {
  const db = await openHistory()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('history', 'readwrite')
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
      transaction.objectStore('history').put(threads, username)
    })
  } finally { db.close() }
}
