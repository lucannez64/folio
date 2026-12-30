// Reads a book's words out of the database for the page (textstore.js: getText), and hands them over a few hundred pages
// at a time: all at once, a long novel's held the page up for a tenth of a second.
const SLICE = 400;
let dbp = null;

const open = () =>
  (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('folio-text'); // (the page has made it)
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));

self.onmessage = async ({ data: { n, id } }) => {
  try {
    const req = (await open()).transaction('text', 'readonly').objectStore('text').get(id);
    req.onerror = () => self.postMessage({ n, failed: true });
    req.onsuccess = async () => {
      const r = req.result;
      if (!r || !Array.isArray(r.pages)) return self.postMessage({ n, v: null });
      for (let i = 0; ; i += SLICE) {
        const last = i + SLICE >= r.pages.length;
        self.postMessage({ n, v: r.v, part: r.pages.slice(i, i + SLICE), last });
        if (last) return;
        await new Promise((ok) => setTimeout(ok, 8)); // (the page draws between them)
      }
    };
  } catch {
    dbp = null;
    self.postMessage({ n, failed: true });
  }
};
