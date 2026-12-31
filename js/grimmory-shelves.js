// All of your Grimmory books on shelves of their own, one for each library there. A book that isn't here yet stands as
// its title, author and cover (meta.remote); its file is fetched the first time you open it.
//
//   meta.remote = { id, who, row, covered }   the book there, whose it is, what the catalogue says of it

import { grimmory, sourceOf } from './grimmory.js';
import { newShelfId, saveShelves } from './arrange.js';
import { importFiles } from './library.js';
import { dropAhead, isText, typesetAhead } from './textbook.js';
import { chooseLook } from './textures.js';
import { COVER_V } from './cover.js';
import * as store from './store.js';

const PAGE = 60;
const DWELL = 1000; // ms: a book in front so long is likely the next to be opened
const AHEAD_MB = 25; // (larger ones are fetched when you ask for them)

// A book you haven't begun there may open on its beginning. One you have is set whole first: your place may be anywhere.
const inParts = (row) => !row.read;
const DROPPED = 'grimmory.dropped'; // (books you took off the shelf: they don't come back by themselves)

const plain = (s) => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sameBook = (m, row) => {
  if (plain(m.title) !== plain(row.title)) return false;
  const [a, b] = [plain(m.author), plain(row.author)];
  return !a || !b || a.split(' ').some((w) => w.length > 2 && b.split(' ').includes(w));
};

function dropped() {
  try {
    return new Set(JSON.parse(localStorage.getItem(DROPPED)) || []);
  } catch {
    return new Set();
  }
}

/** A book that is only there, as it stands here. */
function standIn(row, shelf, n) {
  const id = `g${row.key}-${Date.now().toString(36)}${n.toString(36)}`;
  const pages = Math.round(Math.min(1600, Math.max(48, row.pages || 320)));
  return {
    id,
    title: row.title,
    author: row.author,
    pages,
    aspect: 0.66,
    size: ((row.file && row.file.fileSizeKb) || 0) * 1024,
    fileName: (row.file && row.file.fileName) || '',
    addedAt: Date.parse(row.added) || Date.now() + n,
    openedAt: 0,
    spread: 0,
    bookmarks: [],
    outline: [],
    source: sourceOf(row),
    look: chooseLook(id, row.title, null),
    coverV: COVER_V,
    coverSeen: 1,
    cut: 1,
    inner: 1,
    shelf: shelf.id,
    shelfName: shelf.name,
    section: null,
    remote: { id: +row.key, who: grimmory.who, row },
  };
}

/** Every library there with its books. */
async function catalogue() {
  const out = [];
  for (const lib of await grimmory.libraries()) {
    const rows = [];
    for (let page = 0; ; page++) {
      const r = await grimmory.list({ sort: 'title', facets: [`library:${lib.id}`], page, size: PAGE });
      rows.push(...r.rows);
      if (r.rows.length < PAGE || rows.length >= r.total) break;
    }
    out.push({ name: String(lib.name).slice(0, 40).trim() || 'Grimmory', rows });
  }
  return out;
}

export class GrimmoryShelves {
  constructor(app) {
    this.app = app;
    this.fetching = new Set();
    this.early = null; // the file of a book in front, fetched before it's asked for: { id, file, step, stop }
    this.front = null;
    setInterval(() => this.lookAhead(), 250);
  }

  /** A book that isn't here has stood in front for a moment: fetch and set it now, so it opens sooner. Nothing is kept. */
  lookAhead() {
    const app = this.app;
    if (!grimmory.on || app.reader.active || app.bookcase.on || document.hidden || this.fetching.size || navigator.connection?.saveData) return;
    const e = app.shelf.entries[app.shelf.selected];
    const m = e && e.meta;
    if (!m || Math.abs(app.shelf.p - app.shelf.selected) > 0.05) return void (this.front = null);
    if (this.front?.id !== m.id) return void (this.front = { id: m.id, since: performance.now() });
    if (performance.now() - this.front.since < DWELL || this.early?.id === m.id) return;
    const row = m.remote && m.remote.row;
    if (!row || !row.file || row.file.fileSizeKb > AHEAD_MB * 1024) return;
    this.dropEarly();
    const stop = new AbortController();
    const early = (this.early = { id: m.id, step: null, stop });
    early.file = grimmory.file(row, { signal: stop.signal, step: (p) => early.step?.(p) });
    early.file.then((file) => this.early === early && isText(file) && typesetAhead(file, inParts(row))).catch(() => {});
  }
  dropEarly() {
    if (!this.early) return;
    this.early.stop.abort();
    this.early = null;
    dropAhead();
  }

  /**
   * What the catalogue says now of a book that isn't here: its file, cover or title may have changed since it was shelved.
   * → null (nothing new), or { renamed }
   */
  learn(m, row) {
    const was = m.remote.row;
    if (JSON.stringify(was) === JSON.stringify(row)) return null;
    const renamed = was.title !== row.title || was.author !== row.author;
    m.remote.row = row;
    if (was.cover !== row.cover) m.remote.covered = false;
    if (renamed) Object.assign(m, { title: row.title, author: row.author });
    Object.assign(m, { size: ((row.file && row.file.fileSizeKb) || 0) * 1024, fileName: (row.file && row.file.fileName) || '' });
    if (this.early?.id === m.id) this.dropEarly(); // (it may be the old file)
    return { renamed };
  }

  /** You've come back to Folio: see what has changed there meanwhile (not more than twice a minute). */
  again() {
    if (document.hidden || Date.now() - (this.filled || 0) < 30e3) return;
    this.fill();
  }

  /** Put on the shelves whatever is there and not here. again: also what you had taken off. */
  async fill(again = false) {
    if (!grimmory.on || this.filling) return;
    this.filling = true;
    const app = this.app;
    try {
      const libs = await catalogue();
      const skip = again ? new Set() : dropped();
      for (const m of await store.goneBooks()) if (m.source && m.source.startsWith('grimmory:')) skip.add(m.source);
      if (again) localStorage.removeItem(DROPPED);
      else localStorage.setItem(DROPPED, JSON.stringify([...skip]));
      const here = new Map(); // source → book
      for (const m of app.metas) {
        const key = m.remote ? m.remote.id : m.g && m.g.who === grimmory.who ? m.g.id : null;
        if (key != null) here.set(`grimmory:${key}`, m);
        else if (m.source && m.source.startsWith('grimmory:')) here.set(m.source, m);
      }
      const loose = app.metas.filter((m) => !m.g && !m.remote && !m.source);
      const fresh = [];
      const moved = [];
      const found = []; // (here already, and now known to be theirs)
      const learnt = [];
      let renamed = false;
      let n = 0;
      for (const lib of libs) {
        if (!lib.rows.length) continue;
        let shelf = app.shelves.find((s) => s.name.toLowerCase() === lib.name.toLowerCase());
        if (!shelf) {
          shelf = { id: newShelfId(), name: lib.name };
          app.shelves.push(shelf);
          saveShelves(app.shelves);
        }
        for (const row of lib.rows) {
          const src = sourceOf(row);
          let m = here.get(src);
          if (!m) {
            const at = loose.findIndex((x) => sameBook(x, row));
            if (at >= 0) {
              [m] = loose.splice(at, 1);
              found.push([m, row]);
              here.set(src, m);
            }
          }
          const news = m?.remote && m.remote.who === grimmory.who && !this.fetching.has(m.id) && this.learn(m, row);
          if (news) {
            learnt.push(m);
            renamed ||= news.renamed;
          }
          if (m) {
            // (put in its library's shelf once: where you move it afterwards, it stays)
            if (m.library !== shelf.name) {
              Object.assign(m, { shelf: shelf.id, shelfName: shelf.name, library: shelf.name });
              moved.push(m);
            }
          } else if (!skip.has(src)) {
            const meta = standIn(row, shelf, n++);
            meta.library = shelf.name;
            fresh.push(meta);
          }
        }
      }
      if (learnt.length || fresh.length || moved.length) await store.putBooks([...new Set([...learnt, ...moved]), ...fresh]);
      if (fresh.length || moved.length || renamed) {
        if (app.group !== 'shelves') await app.setArrangement({ group: 'shelves' });
        if (app.reader.active) {
          app.metas = await store.listBooks();
          app.libraryDirty = true;
        } else await app.loadLibrary(app.currentMeta() && app.currentMeta().id);
        if (fresh.length) app.ui.toast(`${fresh.length === 1 ? '1 book' : `${fresh.length} books`} from Grimmory on your shelves`, 4000);
      }
      for (const [m, row] of found) if (row.file) await app.grimmory.link(m.id, row);
      const rows = new Map(libs.flatMap((l) => l.rows).map((r) => [sourceOf(r), r]));
      for (const m of app.metas.filter((x) => x.partial)) this.finish(m.id, rows.get(m.source));
      this.covers();
    } catch (e) {
      console.warn('grimmory shelves', e);
    } finally {
      this.filled = Date.now();
      this.filling = false;
    }
  }

  /** A book opened on its beginning: set the whole of it, and let that take its place, open or not, where you are. */
  async finish(id, row) {
    const app = this.app;
    if (this.finishing?.has(id)) return;
    (this.finishing ||= new Set()).add(id);
    try {
      // (not while it is still on its way open)
      while (app.pending?.id === id || (app.reader.isOpen && app.reader.phase !== 'reading')) await new Promise((r) => setTimeout(r, 200));
      const meta = () => app.metas.find((m) => m.id === id);
      if (!meta()?.partial) return;
      await app.resetText(id, meta().text?.choice || {});
      const m = app.reader.isOpen && app.reader.meta.id === id ? app.reader.meta : meta();
      if (!m) return;
      delete m.partial;
      await store.putBook(m);
      if (row && row.file) await app.grimmory.link(id, row);
    } catch (e) {
      console.warn('grimmory rest of the book', e);
    } finally {
      this.finishing.delete(id);
    }
  }

  /** The covers of those that aren't here, a few on their way at a time. Not while a book is open. */
  async covers() {
    if (this.covering) return;
    this.covering = true;
    const app = this.app;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const todo = app.metas.filter((m) => m.remote && m.remote.row.cover && !m.remote.covered).map((m) => m.id);
      const next = async () => {
        for (let id; (id = todo.shift()); ) {
          while (app.reader.active) await wait(2000);
          const find = () => app.metas.find((m) => m.id === id && m.remote);
          let meta = find();
          if (!meta) continue;
          const blob = await grimmory.coverBlob(meta.remote.row).catch(() => null);
          meta = find();
          if (!blob || !meta) continue;
          await (this.painting = (this.painting || Promise.resolve()).then(async () => {
            meta.remote.covered = true;
            await app.setOwnCover(meta, blob);
          }).catch((e) => console.warn('grimmory cover', meta.title, e)));
          await wait(30); // (the shelf is to stay smooth meanwhile)
        }
      };
      await Promise.all([next(), next(), next()]);
    } finally {
      this.covering = false;
    }
  }

  /** You open a book that is only there: fetch it, put it in the stand-in's place, and open it. */
  async open(entry, at = null) {
    const app = this.app;
    const was = entry.meta;
    if (this.fetching.has(was.id)) return;
    if (!grimmory.on) return app.ui.openGrimmory();
    this.fetching.add(was.id);
    const say = (p, doing = 'Fetching') => app.ui.toast(`${doing} ${was.title}`, 600000, p);
    try {
      say(0.02);
      // (it had no file when last seen: one may have been added since)
      if (!was.remote.row.file) {
        const now = await grimmory.book(was.remote.id);
        if (now && this.learn(was, grimmory.row(now))) await store.putBook(was);
        if (!was.remote.row.file) return app.ui.toast(`${was.title}: there is no EPUB or PDF of it in Grimmory`, 4200);
      }
      const { row } = was.remote;
      // (a cover that changed is fetched first: the book takes it along)
      if (row.cover && !was.remote.covered) {
        const blob = await grimmory.coverBlob(row).catch(() => null);
        if (blob) {
          await app.setOwnCover(was, blob).then(() => (was.remote.covered = true)).catch((e) => console.warn('grimmory cover', was.title, e));
        }
      }
      let file = null;
      if (this.early?.id === was.id) {
        this.early.step = say;
        file = await this.early.file.catch(() => null);
      } else this.dropEarly();
      file ||= await grimmory.file(row, { step: (p) => say(p) });
      const res = await importFiles([file], app.metas.filter((m) => m.id !== was.id), (i, n, name) => say(name ? 0.02 : (i + 0.5) / n, 'Setting the pages of'), {
        about: { source: sourceOf(row), title: row.title, author: row.author, sure: true, first: inParts(row), step: () => {} },
        shelf: was.shelf,
        shelfName: was.shelfName,
      });
      const meta = res.added[0] || (res.known[0] && res.known[0].meta);
      if (!meta) throw new Error('it cannot be read');
      Object.assign(meta, { addedAt: was.addedAt, order: was.order, section: was.section, shelf: was.shelf, shelfName: was.shelfName, library: was.library });
      const cover = await store.getOwnCover(was.id);
      if (cover) {
        await store.putOwnCover(meta.id, cover);
        const { coverMode, cloth, ink, accent } = was.look;
        meta.look = { ...meta.look, coverMode, cloth, ink, accent };
        meta.coverSeen = 1;
      }
      await store.putBook(meta);
      await store.deleteBook(was.id);
      const busy = app.reader.active;
      if (busy) {
        app.metas = await store.listBooks();
        app.libraryDirty = true;
      } else await app.loadLibrary(meta.id);
      // (syncs go one after another, and others may be ahead: it doesn't wait long for its own, which turns to your place
      // when it gets there)
      if (!meta.partial) {
        const linked = app.grimmory.link(meta.id, row).catch((e) => console.warn('grimmory link', was.title, e));
        await Promise.race([linked, new Promise((r) => setTimeout(r, 1500))]);
      }
      this.early = null;
      app.ui.hideToast();
      if (!busy && !app.reader.active) app.openBookById(meta.id, at);
      if (meta.partial) this.finish(meta.id, row);
    } catch (e) {
      console.warn('grimmory fetch', was.title, e);
      app.ui.toast(`${was.title}: ${e.message}`, 5000);
    } finally {
      this.fetching.delete(was.id);
    }
  }
}
