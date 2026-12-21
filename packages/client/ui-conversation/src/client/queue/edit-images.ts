/** Tab-owned image files saved separately from the synchronous transfer and delivery intents. */
import { ConversationError } from '../error.ts'

const DATABASE = 'dsh-queue-edit-images'
const STORE = 'files'

/** IndexedDB can throw during setup or report an error later on the request or transaction. */
function storageOperation<T>(
  start: (resolve: (result: T) => void, fail: (cause: unknown) => void) => void,
  error: (cause: unknown) => ConversationError,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = (cause: unknown) => { reject(error(cause)) }
    try { start(resolve, fail) } catch (cause) { fail(cause) }
  })
}

async function withFiles<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await storageOperation<IDBDatabase>((resolve, fail) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { fail(request.error) }
  }, cause => new ConversationError('Queue edit image database could not open', 'CONVERSATION_IMAGE_STORAGE_UNAVAILABLE', { cause }))
  try {
    return await storageOperation<T>((resolve, fail) => {
      const transaction = database.transaction(STORE, mode)
      const request = run(transaction.objectStore(STORE))
      transaction.oncomplete = () => { resolve(request.result) }
      transaction.onabort = () => { fail(transaction.error) }
    }, cause => new ConversationError('Queue edit image transaction was aborted', 'CONVERSATION_IMAGE_TRANSACTION_FAILED', { cause }))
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
