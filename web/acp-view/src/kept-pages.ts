// What a hub's pages last had, kept in this browser so an app opened from a Home Screen, or a page
// opened again, shows it before the hub has answered (docs/hub.md). It goes with the browser's key: when the
// hub says that is no longer good, all of it is erased.
const DATABASE = "agents-hub";
const STORE = "pages";
/** How many are kept, the newest ones. */
const MOST_PAGES = 30;
/** One page bigger than this is not kept, and is read again. */
const LARGEST = 1_500_000;
/** Reading what is kept never holds up asking the hub for longer. */
const READ_MS = 300;

interface Row { saved: number; text: string }

let opening: Promise<IDBDatabase | undefined> | undefined;
function database(): Promise<IDBDatabase | undefined> {
  opening ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore(STORE).createIndex("saved", "saved"); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = request.onblocked = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
  return opening;
}

/** Runs `use` on the pages and gives its request's result; undefined where a browser keeps nothing. */
async function pages<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T> | undefined): Promise<T | undefined> {
  const held = await database();
  if (!held) return undefined;
  return new Promise((resolve) => {
    try {
      const transaction = held.transaction(STORE, mode);
      const request = use(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = transaction.onabort = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}

/** What was kept under a name, or undefined, also when the browser is slow to say. */
export async function keptPage<T>(name: string): Promise<T | undefined> {
  const row = await Promise.race([pages<Row>("readonly", (store) => store.get(name)), new Promise<undefined>((resolve) => setTimeout(resolve, READ_MS))]);
  try { return row ? JSON.parse(row.text) as T : undefined; } catch { return undefined; }
}

/** Keeps a page under a name; nothing, or one too big, takes away what was kept there. */
export async function keepPage(name: string, value: unknown): Promise<void> {
  const text = value === undefined ? "" : JSON.stringify(value);
  if (!text || text.length > LARGEST) { await pages("readwrite", (store) => { store.delete(name); return undefined; }); return; }
  await pages("readwrite", (store) => {
    store.put({ saved: Date.now(), text } satisfies Row, name);
    const names = store.index("saved").getAllKeys();
    names.onsuccess = () => { for (const old of names.result.slice(0, -MOST_PAGES)) store.delete(old); };
    return undefined;
  });
}

export async function forgetKeptPages(): Promise<void> {
  await pages("readwrite", (store) => { store.clear(); return undefined; });
}
