// What a book's PDF had to be read for, kept so it needn't be again: its words (text.js) and small pictures of its pages
// (thumbs.js). In a store of its own: nothing here that couldn't be made again, so when anything goes wrong it just isn't
// there.

const NAME = 'folio-text';
const VERSION = 2; // (of the way a page is read: text kept by another is read anew)
let dbp = null;

function open() {
  return (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('text', { keyPath: 'id' });
      req.result.createObjectStore('thumbs', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => reject(req.error || new Error('blocked'));
  }));
}
const done = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
const store = async (name, mode) => (await open()).transaction(name, mode).objectStore(name);
const of = (book) => IDBKeyRange.bound(`${book}|`, `${book}|\uffff`);

/** Every page's text, or null. */
export async function getText(id) {
  try {
    await open(); // (before the worker looks: it mustn't be the one to make the database)
    const sliced = await inSlices(id).catch(() => undefined);
    if (sliced !== undefined) return sliced;
    const r = await done((await store('text', 'readonly')).get(id));
    return r && r.v === VERSION ? r.pages : null;
  } catch {
    return null;
  }
}

// (text-worker.js)
let reader = null;
const asked = new Map(); // number → { pages, resolve, reject }
let count = 0;

function inSlices(id) {
  if (!reader) {
    reader = new Worker(new URL('./text-worker.js', import.meta.url));
    reader.onmessage = ({ data: { n, v, part, last, failed } }) => {
      const job = asked.get(n);
      if (!job) return;
      if (failed || v !== VERSION) {
        asked.delete(n);
        return failed ? job.reject(new Error('text')) : job.resolve(null);
      }
      for (const page of part) job.pages.push(page);
      if (!last) return;
      asked.delete(n);
      job.resolve(job.pages);
    };
    reader.onerror = (e) => {
      e.preventDefault();
      for (const job of asked.values()) job.reject(new Error('text worker'));
      asked.clear();
      reader = null;
    };
  }
  return new Promise((resolve, reject) => {
    asked.set(++count, { pages: [], resolve, reject });
    reader.postMessage({ n: count, id });
  });
}

export async function putText(id, pages) {
  try {
    await done((await store('text', 'readwrite')).put({ id, v: VERSION, pages }));
  } catch {}
}

/** Cached Grimmory EPUB→page alignment, keyed by book setting. */
export async function getAlign(id, setting) {
  try {
    const r = await done((await store('text', 'readonly')).get(`align:${id}`));
    return r && r.v === VERSION && r.setting === setting ? r.at : null;
  } catch {
    return null;
  }
}

export async function putAlign(id, setting, at) {
  try {
    await done((await store('text', 'readwrite')).put({ id: `align:${id}`, v: VERSION, setting, at }));
  } catch {}
}

/** The small pictures there are of a book's pages: Map(page → Blob). */
export async function getThumbs(id) {
  try {
    const all = await done((await store('thumbs', 'readonly')).getAll(of(id)));
    return new Map(all.map((r) => [+r.key.split('|')[1], r.blob]));
  } catch {
    return new Map();
  }
}

export async function putThumb(id, n, blob) {
  try {
    await done((await store('thumbs', 'readwrite')).put({ key: `${id}|${n}`, blob }));
  } catch {}
}

export async function drop(id) {
  try {
    await done((await store('text', 'readwrite')).delete(id));
    await done((await store('thumbs', 'readwrite')).delete(of(id)));
  } catch {}
}
