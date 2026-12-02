/** Tab-owned image files saved separately from the synchronous transfer and delivery intents. */
const DATABASE = 'dsh-queue-edit-images'
const STORE = 'files'

async function withFiles<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(new Error('Queue edit image database could not open', { cause: request.error })) }
  })
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode)
      const request = run(transaction.objectStore(STORE))
      transaction.oncomplete = () => { resolve(request.result) }
      transaction.onabort = () => { reject(new Error('Queue edit image transaction was aborted', { cause: transaction.error })) }
    })
  } finally { database.close() }
}

/** Local browser files for one transfer, addressed by its random storage revision. */
export const queueEditImages = {
  async read(id: string): Promise<readonly File[] | undefined> {
    const files: unknown = await withFiles('readonly', store => store.get(id))
    if (Array.isArray(files) && files.every(file => file instanceof File)) return files
  },
  async write(id: string, files: readonly File[]): Promise<void> {
    await withFiles('readwrite', store => store.put(files, id))
  },
  async clear(id: string): Promise<void> {
    await withFiles('readwrite', store => store.delete(id))
  },
}
