// One unacknowledged command per participant and server-issued turn.
// A transaction is durable only after oncomplete (request success may still roll back).
export interface Pending {
  key: string;
  text: string;
  body?: string;
  conflict?: boolean;
}
export function queue<T>(operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const db = indexedDB.open("sql-pilot-v1", 1);
    db.onerror = () => reject(db.error);
    db.onupgradeneeded = () => db.result.createObjectStore("turns", { keyPath: "key" });
    db.onsuccess = () => {
      const conn = db.result;
      try {
        const tx = conn.transaction("turns", "readwrite");
        const req = operation(tx.objectStore("turns"));
        tx.oncomplete = () => {
          conn.close();
          resolve(req.result);
        };
        tx.onabort = () => {
          conn.close();
          reject(tx.error);
        };
      } catch (e) {
        conn.close();
        reject(e);
      }
    };
  });
}
export async function pending(prefix: string): Promise<Pending[]> {
  const entries: Pending[] = await queue((store) =>
    store.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")),
  );
  return entries;
}

// Compare and write in one transaction, including between tabs.
// Once queued, the immutable command wins over later drafts until acknowledged.
export async function stage(next: Pending): Promise<Pending> {
  const current: Pending | undefined = await queue((store) => {
    const get = store.get(next.key);
    get.onsuccess = () => {
      if (!get.result?.body) {
        try {
          store.put(next);
        } catch {
          store.transaction.abort();
        }
      }
    };
    return get;
  });
  return current?.body ? current : next;
}
