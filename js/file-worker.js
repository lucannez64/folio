// Reads a book's PDF out of the database for the page (store.js: getFile). The record it lies in also holds what a book was
// set from, with where every line of it stands: for a long novel a tenth of a second to read back, spent here instead.
let dbp = null;

const open = () =>
  (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('folio-library'); // (the page has made it, at whatever version)
    req.onsuccess = () => {
      req.result.onversionchange = () => {
        req.result.close();
        dbp = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }));

self.onmessage = async ({ data: { n, id } }) => {
  try {
    const db = await open();
    const req = db.transaction(['files'], 'readonly').objectStore('files').get(id);
    req.onsuccess = () => self.postMessage({ n, blob: req.result && req.result.blob });
    req.onerror = () => self.postMessage({ n, failed: true });
  } catch {
    dbp = null;
    self.postMessage({ n, failed: true });
  }
};
