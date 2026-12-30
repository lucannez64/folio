// A Grimmory server (the book server that was BookLore): signing in, its catalogue, its books, and what it keeps about
// them. Everything goes straight from the browser to the server; nothing stands in between.

// (not called folio.…: a backup takes every setting of that name along, and this one is a key to your server)
const KEY = 'grimmory.session';
const EARLY = 60e3; // a token is renewed this long before it ends
const YOUNG = 150e3; // … and can't be renewed at all in its first two minutes (the server's rule)
/** What Folio can make a book of. */
const TAKES = ['EPUB', 'PDF'];

export class GrimmoryError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status; // (0: no answer at all)
  }
}

/** What somebody types as the server's address, as it is used. */
export function serverOf(typed) {
  let s = String(typed || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `${/^(?:localhost|127\.|\[::1\])/i.test(s) ? 'http' : 'https'}://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  // (an address copied from its own pages: /dashboard, /login, /book/12 …)
  const path = u.pathname.replace(/\/(?:api|dashboard|login|book|books|all-books|library|shelf|magic-shelf|ebook-reader|pdf-reader)(?:\/.*)?$/i, '').replace(/\/+$/, '');
  return u.origin + path;
}

export class Grimmory {
  constructor() {
    this.read();
    window.addEventListener('storage', (e) => e.key === KEY && this.read()); // (another tab renewed it, or signed out)
  }

  read() {
    try {
      this.s = JSON.parse(localStorage.getItem(KEY)) || null;
    } catch {
      this.s = null;
    }
  }
  keep(s) {
    this.s = s;
    try {
      if (s) localStorage.setItem(KEY, JSON.stringify(s));
      else localStorage.removeItem(KEY);
    } catch {}
  }

  /** Signed in? */
  get on() {
    return !!(this.s && this.s.refresh);
  }
  get server() {
    return this.s ? this.s.server : '';
  }
  get user() {
    return this.s ? this.s.user : '';
  }
  /** Whose books these are: another account's places and highlights are not this one's. */
  get who() {
    return this.s ? `${this.s.user}@${this.s.server}` : '';
  }

  async login(typed, user, password) {
    const server = serverOf(typed);
    if (!server) throw new GrimmoryError('That is not an address');
    if (location.protocol === 'https:' && /^http:/.test(server) && !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/.test(server)) throw new GrimmoryError('The address must begin with https://');
    const r = await this.send(`${server}/api/v1/auth/login`, { method: 'POST', body: { username: user, password } });
    if (r.status === 401 || r.status === 403 || r.status === 400) throw new GrimmoryError('Wrong name or password', r.status);
    if (r.status === 429) throw new GrimmoryError('Too many tries: wait a little', 429);
    const t = r.ok && (await r.json().catch(() => null));
    if (!t || !t.accessToken) throw new GrimmoryError(`No Grimmory answers there${r.ok ? '' : ` (${r.status})`}`, r.status);
    this.keep({ server, user, ...tokens(t) });
  }

  /** Signed out: the address and the name stay, to sign in again. */
  logout() {
    this.keep(this.s && { server: this.s.server, user: this.s.user });
  }

  async send(url, { method = 'GET', body, token, signal, keepalive = false } = {}) {
    try {
      return await fetch(url, {
        method,
        signal,
        keepalive,
        credentials: 'omit',
        headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new GrimmoryError('No connection', 0);
    }
  }

  /** A token that still counts. The renewing one can be used once: one tab at a time, and the others take what it got. */
  async token(stale = null) {
    const good = () => this.s && this.s.access && this.s.access !== stale && this.s.until - EARLY > Date.now();
    if (good()) return this.s.access;
    const renew = async () => {
      this.read();
      if (good()) return this.s.access;
      if (!this.on) throw new GrimmoryError('Signed out', 401);
      const r = await this.send(`${this.server}/api/v1/auth/refresh`, { method: 'POST', body: { refreshToken: this.s.refresh } });
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        if (Date.now() - (this.s.since || 0) < YOUNG) throw new GrimmoryError('The server is not ready: try again soon', 503);
        this.logout();
        this.onOut && this.onOut();
        throw new GrimmoryError('Sign in again', 401);
      }
      if (!r.ok) throw new GrimmoryError(`The server says ${r.status}`, r.status);
      const t = await r.json();
      this.keep({ ...this.s, ...tokens(t) });
      return this.s.access;
    };
    if (navigator.locks) return navigator.locks.request(KEY, renew);
    return (this.renewing ||= renew().finally(() => (this.renewing = null)));
  }

  /** Ask it something: the answer, whatever it is. */
  async ask(path, opts = {}) {
    const url = `${this.server}/api/v1${path}`;
    const token = await this.token();
    let r = await this.send(url, { ...opts, token });
    if (r.status === 401) r = await this.send(url, { ...opts, token: await this.token(token) });
    return r;
  }

  /** … and it must be a good one: → what it says (null: nothing). */
  async json(path, opts) {
    const r = await this.ask(path, opts);
    if (!r.ok) throw new GrimmoryError(`The server says ${r.status}`, r.status);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }

  // ------------------------------------------------------------------ the catalogue
  /** One page of it: { rows, total }. facets: ['library:3', 'read_status:READING'] */
  async list({ words = '', sort = 'title', facets = [], page = 0, size = 60, signal } = {}) {
    const q = new URLSearchParams({ sort, page, size });
    if (words.trim()) q.set('query', words.trim());
    for (const f of facets) q.append('facet', f);
    const r = await this.json(`/books/page?${q}`, { signal });
    return { rows: (r.content || []).map((b) => this.row(b)), total: r.page ? r.page.totalElements : (r.content || []).length };
  }

  libraries = () => this.json('/libraries');
  shelves = () => this.json('/shelves');

  /** A book of its as a row of the catalogue. */
  row(b) {
    const m = b.metadata || {};
    const file = fileOf(b);
    return {
      lib: 'grimmory',
      key: String(b.id),
      title: m.title || b.title || (b.primaryFile && b.primaryFile.fileName) || 'Untitled',
      author: (m.authors || []).join(', '),
      series: m.seriesName ? `${m.seriesName}${m.seriesNumber != null ? ` ${m.seriesNumber}` : ''}` : '',
      file, // null: nothing Folio can open
      kind: (file && file.bookType) || typeOf(b.primaryFile, b.bookType) || '',
      read: percentOf(b),
      pages: m.pageCount || 0,
      added: b.addedOn || '',
      cover: m.coverUpdatedOn || '',
    };
  }

  /** The address of a cover. (An <img> can't send the token along, so it stands in the address, as in Grimmory's own pages.) */
  coverUrl(row, full = false) {
    return row.cover && this.s && this.s.access ? `${this.server}/api/v1/media/book/${encodeURIComponent(row.key)}/${full ? 'cover' : 'thumbnail'}?${new URLSearchParams({ v: row.cover, token: this.s.access })}` : '';
  }

  /** Fetch the cover image as a Blob (falls back to same-origin /_cover/ proxy when /media lacks CORS). */
  async coverBlob(row, { signal } = {}) {
    if (!row.cover) return null;
    await this.token();
    const qs = new URLSearchParams({ v: row.cover, token: this.s.access });
    const id = encodeURIComponent(row.key);
    const urls = [
      this.coverUrl(row, true),
      `/_cover/book/${id}/cover?${qs}`,
      `/_cover/book/${id}/thumbnail?${qs}`,
      this.coverUrl(row, false),
    ].filter(Boolean);
    for (const url of urls) {
      const r = await fetch(url, { credentials: 'omit', signal }).catch(() => null);
      if (r && r.ok) return r.blob();
    }
    return null;
  }

  /** The file of a book. step(0 … 1) */
  async file(row, { step = () => {}, signal } = {}) {
    const { bookType, fileName, fileSizeKb } = row.file;
    let r = await this.ask(`/books/${row.key}/content?bookType=${bookType}`, { signal });
    if (r.status === 404) r = await this.ask(`/books/${row.key}/content`, { signal });
    if (!r.ok) throw new GrimmoryError(`The server says ${r.status}`, r.status);
    const all = +r.headers.get('content-length') || (fileSizeKb || 0) * 1024;
    const parts = [];
    let got = 0;
    const reader = r.body.getReader();
    for (;;) {
      let bit;
      try {
        bit = await reader.read();
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw new GrimmoryError('No connection', 0);
      }
      if (bit.done) break;
      parts.push(bit.value);
      got += bit.value.length;
      if (all) step(Math.min(1, got / all));
    }
    const ext = bookType === 'EPUB' ? 'epub' : 'pdf';
    const name = fileName && fileName.toLowerCase().endsWith(`.${ext}`) ? fileName : `${row.title}.${ext}`;
    return new File(parts, name, { type: ext === 'epub' ? 'application/epub+zip' : 'application/pdf' });
  }

  // ------------------------------------------------------------------ what it keeps about a book
  book = (id) => this.json(`/books/${id}`);
  /** Several at once (those that are still there). */
  async books(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...((await this.json(`/books/batch?ids=${ids.slice(i, i + 50).join(',')}`)) || []));
    return out;
  }
  progress = (body, opts) => this.json('/books/progress', { method: 'POST', body, ...opts });

  notes = (id) => this.json(`/annotations/book/${id}`).then((l) => l || []);
  /** → what was made, or null where there is one at that very place already. */
  addNote = (body) => this.made('/annotations', body);
  editNote = (id, body) => this.json(`/annotations/${id}`, { method: 'PUT', body });
  dropNote = (id) => this.drop(`/annotations/${id}`);

  flags = (id) => this.json(`/bookmarks/book/${id}`).then((l) => l || []);
  addFlag = (body) => this.made('/bookmarks', body);
  editFlag = (id, body) => this.json(`/bookmarks/${id}`, { method: 'PUT', body });
  dropFlag = (id) => this.drop(`/bookmarks/${id}`);

  pdfNotes = (id) => this.json(`/pdf-annotations/book/${id}`).then((r) => (r && r.data ? JSON.parse(r.data) : null));
  putPdfNotes = (id, data) => this.json(`/pdf-annotations/book/${id}`, { method: 'PUT', body: { data: JSON.stringify(data) } });

  async made(path, body) {
    const r = await this.ask(path, { method: 'POST', body });
    if (r.status === 409) return null;
    if (!r.ok) throw new GrimmoryError(`The server says ${r.status}`, r.status);
    return r.json();
  }
  async drop(path) {
    const r = await this.ask(path, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new GrimmoryError(`The server says ${r.status}`, r.status); // (gone is gone)
  }
}

const tokens = (t) => ({ access: t.accessToken, refresh: t.refreshToken, since: Date.now(), until: Date.now() + (t.expires || 3600) * 1000 });

const typeOf = (f, fallback = '') => {
  if (!f) return '';
  if (f.bookType) return f.bookType;
  if (fallback) return fallback;
  const m = /\.(epub|pdf)$/i.exec(f.fileName || '');
  return m ? m[1].toUpperCase() : '';
};

/** The file of a book Folio opens: its first, or another form of it. */
export function fileOf(b) {
  const norm = (f, fb) => {
    if (!f || f.folderBased) return null;
    const bookType = typeOf(f, fb);
    return TAKES.includes(bookType) ? { ...f, bookType } : null;
  };
  const first = norm(b.primaryFile, b.bookType);
  if (first) return first;
  const alts = (b.alternativeFormats || []).map((f) => norm(f)).filter(Boolean);
  return alts.find((f) => f.bookType === 'EPUB') || alts[0] || null;
}

/** How far it was read there, 0 … 100, by whatever it was read with last. */
export function percentOf(b) {
  const p = [b.epubProgress, b.pdfProgress, b.cbxProgress, b.audiobookProgress, b.koreaderProgress, b.koboProgress].map((x) => (x && x.percentage) || 0);
  return Math.max(0, ...p);
}

export const grimmory = new Grimmory();

// (as catalogue.js has them, for App.fetchBook)
export const sourceOf = (row) => `grimmory:${row.key}`;
export const fetchRow = (row, opts) => grimmory.file(row, opts);
