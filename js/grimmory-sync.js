// Folio and Grimmory kept alike, both ways: your place in a book, its bookmarks and its highlights. A book that came from
// Grimmory knows which of its books it is (meta.g). What you do here is sent there a moment later, or, without a
// connection, as soon as there is one; what was done there is fetched when Folio starts, when it is looked at again, and
// when a book is opened.
//
//   meta.g = { id, file, type      the book there, and the file of it that is here
//              who                 whose it is: user@server
//              cfi, page, p        the place both agreed on last, and how far through the book it is
//              moved               since when your place here is newer (Date.now()), not yet sent
//              edited              … and the bookmarks and highlights
//              flags { id: { o | page, name, title } }          the bookmarks both have
//              lit   { id: { a, b | page, c, r, k } }           … and the highlights: which letters, colour here and there
//              set                 how the book was set then
//              at                  when all this was last so }
//
// A highlight's strokes say which one they are (stroke.ann). Nothing is ever removed there because a book leaves this shelf.

import { fileOf, grimmory } from './grimmory.js';
import { resetBook } from './textbook.js';
import { Concordance, cfiOf, cfiOfRange, letterAtPercent, lettersOf, percentAt, settingOf } from './grimmory-places.js';
import { MARKER_COLORS, TOOL_KIND } from './ink.js';
import { fromOf, leavesOf, onRight, pageOf, pagesAt, realPage, spreadOf, startOf } from './leaves.js';
import * as store from './store.js';
import { boxes } from './text.js';
import { notesOn } from './textmarks.js';
import { alongLine, wordsUnder } from './words.js';

const PLACE_IN = 2500; // ms after you came to a page until it is sent
const MARKS_IN = 4000; // … and after a mark was made
const LOOK_AGAIN = 20e3; // coming back to Folio within this time, it doesn't ask again
const TEXT = 5000; // letters Grimmory keeps of a highlight

// Folio's highlighters, and the colours nearest to them in Grimmory's two readers
const INKS = { yellow: '#FACC15', pink: '#F472B6', green: '#4ADE80', blue: '#38BDF8', orange: '#FB923C', violet: '#A78BFA' };
const PDF_INKS = { yellow: '#FFEB3B', pink: '#E91E63', green: '#4CAF50', blue: '#2196F3', orange: '#FF5722', violet: '#9C27B0' };
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const near = (rgb, all) => all.reduce((best, x) => (far(x.rgb, rgb) < far(best.rgb, rgb) ? x : best)).id;
const far = (a, b) => a.reduce((n, v, i) => n + (v - b[i]) ** 2, 0);
const list = (inks) => Object.entries(inks).map(([id, hex]) => ({ id, rgb: rgbOf(hex) }));
/** What a colour of theirs is here; and what one of ours is. */
const inkOf = (hex, inks) => (/^#[\da-f]{6}/i.test(hex || '') ? near(rgbOf(hex), list(inks)) : 'yellow');
const inkName = (s) => (s.c ? near(s.c, MARKER_COLORS) : 'yellow');

const isLit = (s) => (TOOL_KIND[s.tool] || 'marker') === 'marker' && s.pts && s.pts.length > 3;
const same = (a, b) => a === b || (a.tool === b.tool && a.pts && b.pts && a.pts.join() === b.pts.join());
const keyOf = (strokes) => {
  let h = strokes.length;
  for (const { page, s } of strokes) for (const v of [page, ...s.pts]) h = (Math.imul(h, 31) + Math.round(v * 1e4)) | 0;
  return (h >>> 0).toString(36);
};

class Changed extends Error {} // (the book was set anew meanwhile: once more, from the start)

export class GrimmorySync {
  constructor(app) {
    this.app = app;
    this.timers = new Map();
    this.books = new Map(); // id → Concordance, of the book that is open and the last one read
    this.queue = Promise.resolve();
    this.state = 'idle'; // … 'busy', 'offline', 'out'
    this.looked = 0;
    grimmory.onOut = () => this.say('out');
  }

  /** Folio has started. */
  start() {
    window.addEventListener('online', () => this.look(true));
    document.addEventListener('visibilitychange', () => (document.hidden ? this.leave() : (this.look(), this.app.grimmoryShelves.again())));
    window.addEventListener('pagehide', () => this.leave());
    setTimeout(() => {
      this.look(true);
      this.app.grimmoryShelves.fill();
    }, 2500);
  }

  say(state) {
    if (this.state === state) return;
    this.state = state;
    this.app.ui.grimState && this.app.ui.grimState();
  }

  // ------------------------------------------------------------------ which books
  /** The book as it is now (the open one, or the one on the shelf). */
  live(id) {
    const r = this.app.reader;
    return (r.isOpen && r.meta && r.meta.id === id && r.meta) || this.app.metas.find((m) => m.id === id) || null;
  }
  mine = (m) => !!(m && m.g && grimmory.on && m.g.who === grimmory.who);
  linked = () => this.app.metas.map((m) => this.live(m.id)).filter(this.mine);
  /** The book here that is number `key` there. */
  here = (key) => this.app.metas.find((m) => [m.g, m.remote].some((x) => x && x.who === grimmory.who && x.id === +key)) || null;
  /** How many books have something to send. */
  get waiting() {
    return this.linked().filter((m) => m.g.moved || m.g.edited).length;
  }

  /** Change what is known of a book, and keep it. */
  async change(id, fn) {
    const m = this.live(id);
    if (!m || !m.g) return null;
    fn(m.g, m);
    await store.putBook(m);
    // (another copy of it, where the library was read again meanwhile)
    const other = this.app.metas.find((x) => x.id === id);
    if (other && other !== m) other.g = m.g;
    return m;
  }

  /** A book has come from there: from now on it is the same one. */
  async link(id, row) {
    const m = this.live(id);
    if (!m) return;
    if (!(m.g && m.g.who === grimmory.who && m.g.id === +row.key)) {
      m.g = { id: +row.key, file: row.file.id, type: row.file.bookType, hash: hashOf(row.file), who: grimmory.who, flags: {}, lit: {}, set: settingOf(m) };
      // (it was here already: its place counts by when it was read, its marks go there too)
      if (m.spread != null && m.spread !== startOf(m)) m.g.moved = m.openedAt || 1;
    }
    await store.putBook(m);
    await this.sync(id);
  }

  // ------------------------------------------------------------------ what happens here
  /** You came to another place in the open book. */
  moved(meta) {
    if (!meta.g) return;
    if (this.landed && this.landed.id === meta.id && this.landed.spread === meta.spread) return; // (it was taken there)
    this.landed = null;
    meta.g.moved = Date.now();
    this.soon(meta.id, PLACE_IN, 'place');
  }
  /** Its bookmarks or its marks changed. */
  edited(id) {
    const meta = this.live(id);
    if (!meta || !meta.g || this.writing) return;
    meta.g.edited = Date.now();
    store.putBook(meta).catch(() => {});
    this.soon(id, MARKS_IN, 'marks');
  }

  soon(id, ms, what) {
    if (!grimmory.on) return;
    clearTimeout(this.timers.get(id + what));
    this.timers.set(id + what, setTimeout(() => this.sync(id, { marks: what === 'marks' }), ms));
  }
  unsoon(id) {
    for (const what of ['place', 'marks']) {
      clearTimeout(this.timers.get(id + what));
      this.timers.delete(id + what);
    }
  }

  opened(meta) {
    if (!this.mine(meta)) return;
    clearTimeout(this.openTimer);
    this.openTimer = setTimeout(() => {
      if (this.app.reader.isOpen && this.app.reader.meta && this.app.reader.meta.id === meta.id) this.sync(meta.id);
    }, 2500);
  }
  closed(meta) {
    clearTimeout(this.openTimer);
    if (this.mine(meta)) this.sync(meta.id);
  }
  forget() {
    for (const c of this.books.values()) c.rest();
    this.books.clear();
  }

  /** Folio is put away: what is known goes out at once, for as long as the browser lets it. */
  leave() {
    const r = this.app.reader;
    const meta = r.isOpen && r.meta;
    if (!this.mine(meta) || !meta.g.moved) return;
    const c = this.books.get(meta.id);
    if (meta.text && !(c && c.at && c.setting === settingOf(meta))) return; // (it goes when Folio is opened again)
    const place = this.placeOf(meta, c);
    if (place) this.send(meta, place, { keepalive: true }).catch(() => {});
  }

  /** What was read elsewhere, for every book of theirs that is here. */
  look(now = false) {
    if (!grimmory.on || (!now && Date.now() - this.looked < LOOK_AGAIN)) return;
    this.looked = Date.now();
    return this.run(async () => {
      const mine = this.linked();
      if (!mine.length) return;
      const there = new Map((await grimmory.books(mine.map((m) => m.g.id))).map((b) => [b.id, b]));
      const open = this.app.reader.isOpen && this.app.reader.meta.id;
      for (const { id } of mine) {
        const m = this.live(id);
        const b = m && there.get(m.g.id);
        if (!b) continue; // (it isn't there any more: here it stays as it is)
        const f = fileOf(b);
        const h = hashOf(f);
        if (h && !m.g.hash) await this.change(id, (g) => (g.hash = h));
        else if (m.g.type === 'EPUB' && h && m.g.hash && h !== m.g.hash && id !== open) {
          await this.updateEpub(id, b, h);
        }
        const cov = (b.metadata && b.metadata.coverUpdatedOn) || '';
        if (cov && m.g.cover !== cov) await this.updateCover(id, b, cov);
        if (id === open || m.g.moved || m.g.edited || this.news(m.g, b)) await this.one(id, { marks: id === open || !!m.g.edited, book: b });
      }
    });
  }

  /** One after another. A book that can't be done doesn't stop the others; no connection does. */
  run(job) {
    const go = async () => {
      if (!grimmory.on) return;
      this.say('busy');
      try {
        await job();
        this.say('idle');
        this.last = Date.now();
      } catch (e) {
        if (e.name === 'AbortError') return this.say('idle');
        console.warn('grimmory', e);
        this.say(e.status === 401 ? 'out' : e.status === 0 ? 'offline' : 'failed');
      }
    };
    return (this.queue = this.queue.then(go, go));
  }
  sync(id, { marks = true } = {}) {
    clearTimeout(this.timers.get(`${id}place`));
    if (marks) this.unsoon(id);
    return this.run(() => this.one(id, { marks }));
  }

  async one(id, { marks, book = null }) {
    for (let k = 0; ; k++) {
      try {
        return await this.once(id, marks, k ? null : book);
      } catch (e) {
        if (!(e instanceof Changed) || k > 2) throw e;
        this.books.delete(id);
      }
    }
  }

  async once(id, marks, book) {
    let m = this.live(id);
    if (!this.mine(m)) return;
    try {
      book ||= await grimmory.book(m.g.id);
    } catch (e) {
      if (e.status === 404 || e.status === 403) return; // (not there any more)
      throw e;
    }
    await this.place(id, book);
    m = this.live(id);
    if (!marks || !m) return;
    const since = m.g.edited || 0;
    // Skip expensive EPUB Concordance.open() if neither side has any bookmarks/highlights to sync
    if (m.g.type !== 'PDF' && !since && !Object.keys(m.g.flags || {}).length && !Object.keys(m.g.lit || {}).length && !(m.bookmarks && m.bookmarks.length)) {
      const [rf, rn] = await Promise.all([grimmory.flags(m.g.id), grimmory.notes(m.g.id)]);
      if (!rf.length && !rn.length) {
        await this.change(id, (g, now) => {
          g.set = settingOf(now);
          g.at = Date.now();
        });
        return;
      }
    }
    const c = await this.beside(m);
    try {
      await this.flags(id, c);
      if (m.g.type === 'PDF') await this.litPdf(id, c);
      else await this.lit(id, c);
    } finally {
      await c.rest();
    }
    await this.change(id, (g, now) => {
      g.set = settingOf(now);
      g.at = Date.now();
      if ((g.edited || 0) === since) delete g.edited; // (else more was done meanwhile: that goes next)
    });
  }

  /** Pull and apply the book's cover from Grimmory (for existing books and cover changes). */
  async updateCover(id, book, cov) {
    const m = this.live(id);
    if (!m) return;
    try {
      const blob = await grimmory.coverBlob(grimmory.row(book));
      const cur = this.live(id);
      if (!cur || !blob) return;
      await this.app.setOwnCover(cur, blob);
      await this.change(id, (g) => (g.cover = cov));
    } catch (e) {
      console.warn('grimmory updateCover', m.title, e);
    }
  }

  /** Re-download and re-typeset a linked EPUB whose remote file changed on Grimmory. */
  async updateEpub(id, book, hash) {
    const m = this.live(id);
    if (!m || !m.text || (this.app.reader.isOpen && this.app.reader.meta.id === id)) return;
    const row = grimmory.row(book);
    if (!row.file || row.file.bookType !== 'EPUB') return;
    try {
      const file = await grimmory.file(row);
      const cur = this.live(id);
      if (!cur || (this.app.reader.isOpen && this.app.reader.meta.id === id)) return;
      await resetBook(cur, (cur.text && cur.text.choice) || {}, { srcFile: file });
      this.books.delete(id);
      await this.change(id, (g, now) => {
        g.hash = hash;
        g.set = settingOf(now);
        g.at = Date.now();
      });
      if (!this.app.reader.isOpen) await this.app.loadLibrary(id);
      else this.app.libraryDirty = true;
      this.app.ui.toast(`${cur.title} updated`, 3200);
    } catch (e) {
      console.warn('grimmory updateEpub', m.title, e);
    }
  }

  /** The book beside its EPUB. */
  async beside(m) {
    let c = this.books.get(m.id);
    if (c && c.setting === settingOf(m)) return c;
    c = await new Concordance(m).open();
    for (const [id, old] of this.books) if (this.books.size > 3) old.rest(), this.books.delete(id);
    this.books.set(m.id, c);
    return c;
  }
  still(id, c) {
    const m = this.live(id);
    if (!m || !m.g || settingOf(m) !== c.setting) throw new Changed();
    return m;
  }

  // ------------------------------------------------------------------ your place
  /** Was it read on there since? */
  news(g, book) {
    const main = g.type === 'PDF' ? book.pdfProgress : book.epubProgress;
    const alt = [book.koreaderProgress, book.koboProgress].find((x) => x && (x.percentage > 0 || (g.type === 'PDF' && /^\d+$/.test(String(x.progress || '')))));
    const altPage = alt && g.type === 'PDF' && /^\d+$/.test(String(alt.progress || '')) ? +alt.progress : 0;
    const there = main && (main.cfi || main.page || main.percentage) ? main : alt ? { ...(altPage ? { page: altPage } : {}), percentage: alt.percentage } : null;
    if (!there) return null;
    if (g.type === 'PDF') {
      if (there.page) return there.page !== g.page ? there : null;
      return Math.abs((there.percentage || 0) - (g.p || 0)) > 0.5 ? there : null;
    }
    if (there.cfi ? there.cfi !== g.cfi : !g.cfi && !there.percentage) return there.cfi || there.percentage ? there : null;
    return Math.abs((there.percentage || 0) - (g.p || 0)) > 0.5 ? { ...there, cfi: null } : null; // (by a reader that counts only that)
  }

  /** The page you are at. */
  pageHere(m) {
    const { left, right } = pagesAt(fromOf(m), m.pages, m.spread || 0);
    if (m.side != null) return (m.side ? right : left) || left || right || 1;
    return m.rtl ? right || left || m.pages : left || right || 1;
  }
  /** Your place, as it is said there. */
  placeOf(m, c) {
    const n = this.pageHere(m);
    const last = m.rtl ? !m.spread : m.spread >= leavesOf(m.pages, fromOf(m));
    if (m.g.type === 'PDF') {
      const end = m.rtl ? 1 : m.pages;
      const seen = pagesAt(fromOf(m), m.pages, m.spread || 0);
      const page = last || (m.side == null && (seen.left === end || seen.right === end)) ? realPage(m, end) : realPage(m, n);
      const all = m.turned || m.pages;
      return { page, p: Math.round((1000 * page) / all) / 10 };
    }
    const o = c.startOf(n);
    const at = cfiOf(c.src, o);
    // (what stands at the end of an EPUB that Folio leaves out isn't still to be read)
    const end = last || (!m.rtl && n >= m.pages - 1 && m.pages > 4);
    return at && { ...at, p: end ? 100 : Math.round(10 * percentAt(c.src, o)) / 10 };
  }

  async send(m, place, opts) {
    const { g } = m;
    const pdf = g.type === 'PDF';
    const base = {
      bookId: g.id,
      ...(pdf ? { pdfProgress: { page: place.page, percentage: place.p } } : { epubProgress: { cfi: place.cfi, href: place.href, percentage: place.p } }),
    };
    try {
      await grimmory.progress(
        { ...base, fileProgress: { bookFileId: g.file, positionData: pdf ? String(place.page) : place.cfi, positionHref: pdf ? null : place.href, progressPercent: place.p } },
        opts,
      );
    } catch (e) {
      if (e.status === 500) await grimmory.progress(base, opts);
      else throw e;
    }
  }

  async place(id, book) {
    let m = this.live(id);
    const there = this.news(m.g, book);
    const when = there ? Date.parse(book.lastReadTime) || 0 : 0;
    const { moved } = m.g;
    if (!there && !moved) return;
    const c = m.g.type === 'PDF' ? null : await this.beside(m);
    if (c) m = this.still(id, c);
    // (moved on both sides: where you were last)
    if (moved && moved >= when) {
      const place = this.placeOf(m, c);
      if (!place) return;
      if (place.cfi !== m.g.cfi || place.page !== m.g.page || place.p !== m.g.p) await this.send(m, place);
      await this.change(id, (g) => {
        if (g.moved === moved) delete g.moved;
        Object.assign(g, pick(place), { at: Date.now() });
      });
      return;
    }
    // read on there
    let page = null;
    if (m.g.type === 'PDF') {
      const all = m.turned || m.pages;
      const p = there.page || Math.max(1, Math.round((all * (there.percentage || 0)) / 100));
      page = realPage(m, Math.min(all, p));
    } else if (there.percentage >= 99.95) page = m.rtl ? 1 : m.pages;
    else {
      const at = there.cfi && lettersOf(c.src, there.cfi);
      // (only opened there: it says what stood on its screen, and your place was on it)
      const mine = at && m.g.cfi && lettersOf(c.src, m.g.cfi);
      if (mine && mine[0] >= at[0] && mine[0] < at[1]) page = this.pageHere(m);
      else page = c.pageOf(at ? at[0] : letterAtPercent(c.src, there.percentage));
    }
    await this.change(id, (g, now) => {
      delete g.moved;
      Object.assign(g, { cfi: there.cfi || g.cfi, page: there.page, p: there.percentage || 0, at: Date.now() });
      this.goTo(now, Math.max(1, Math.min(now.pages, page)));
    });
  }

  /** The book is taken to that page. */
  goTo(m, page) {
    const from = fromOf(m);
    const spread = Math.min(leavesOf(m.pages, from), spreadOf(from, page));
    const r = this.app.reader;
    const side = onRight(from, page) ? 1 : 0;
    if (spread === m.spread && (m.side == null || m.side === side)) return;
    this.landed = { id: m.id, spread };
    if (r.isOpen && r.meta === m) {
      // (it still opens: once it has)
      const go = () => {
        if (!r.isOpen || r.meta !== m) return;
        if (r.phase === 'opening') return setTimeout(go, 150);
        this.landed = { id: m.id, spread };
        r.goToPage(page);
        this.app.ui.toast(`Read on in Grimmory: page ${r.pageName(page)}`, 2600);
      };
      return go();
    }
    m.spread = spread;
    if (m.side != null) m.side = side;
    delete m.near;
    delete m.back;
  }

  // ------------------------------------------------------------------ bookmarks
  async flags(id, c) {
    const there = await grimmory.flags(this.live(id).g.id);
    let m = this.still(id, c);
    const pdf = m.g.type === 'PDF';
    const from = fromOf(m);
    const ofPdf = (n) => spreadOf(from, realPage(m, n));
    /** The leaf a known one, or one of theirs, lies at; null: nowhere here. */
    const leaf = (k) => (k.page ? ofPdf(k.page) : k.o != null ? spreadOf(from, c.pageOf(k.o)) : null);
    const read = (b) => {
      if (pdf) return b.pageNumber ? { page: b.pageNumber } : null;
      const at = b.cfi && lettersOf(c.src, b.cfi);
      return at && { o: at[0] };
    };
    const reset = m.g.set !== c.setting; // (set anew since: a leaf more or less)
    const known = m.g.flags || {};
    const theirs = new Map(there.map((b) => [String(b.id), b]));
    const mine = new Set(m.bookmarks || []);
    const names = { ...(m.flagNames || {}) };
    const taken = new Set(); // the ones here that are accounted for
    const next = {};
    const todo = [];
    const at = (s) => (mine.has(s) ? s : reset ? [s - 1, s + 1].find((x) => mine.has(x) && !taken.has(x)) ?? null : null);

    for (const [key, k] of Object.entries(known)) {
      const b = theirs.get(key);
      const s = at(leaf(k));
      if (s == null) {
        if (reset) continue; // (lost when the book was set anew: it is put in again, below)
        if (b) todo.push(() => grimmory.dropFlag(key)); // (taken out here)
        theirs.delete(key);
        continue;
      }
      if (!b) {
        k.lost = s; // (taken out there)
        continue;
      }
      theirs.delete(key);
      taken.add(s);
      const name = names[s] || '';
      const now = { ...k };
      if (name !== k.name) {
        // (one without a name of its own is called by its page there)
        now.name = name;
        now.title = name || this.flagTitle(m, s);
        todo.push(() => grimmory.editFlag(key, { title: now.title }));
      } else if ((b.title || '') !== (k.title || '')) {
        now.title = b.title || '';
        now.name = now.title;
        if (now.name) names[s] = now.name;
        else delete names[s];
      }
      next[key] = now;
    }
    for (const k of Object.values(known)) if (k.lost != null && !taken.has(k.lost)) mine.delete(k.lost), delete names[k.lost];
    for (const k of Object.values(known)) delete k.lost;
    // new there
    for (const [key, b] of theirs) {
      const k = read(b);
      if (!k) continue; // (nowhere in this file)
      const s = Math.max(0, Math.min(leavesOf(m.pages, from), leaf(k)));
      const own = mine.has(s) && !taken.has(s) ? names[s] : '';
      mine.add(s);
      taken.add(s);
      const title = b.title || '';
      if (!own && title) names[s] = title;
      next[key] = { ...k, title, name: names[s] || '' };
      if (own && own !== title) {
        next[key].title = own;
        todo.push(() => grimmory.editFlag(key, { title: own }));
      }
    }
    // new here
    for (const s of mine) {
      if (taken.has(s)) continue;
      const n = pageOf(from, m.pages, s);
      const k = pdf ? { page: realPage(m, n) } : { o: c.startOf(n) };
      const place = pdf ? { pageNumber: k.page } : cfiOf(c.src, k.o);
      if (!place) continue;
      const title = names[s] || this.flagTitle(m, s);
      todo.push(async () => {
        const b = await grimmory.addFlag({ bookId: m.g.id, title, ...(pdf ? place : { cfi: place.cfi }) });
        if (b) next[b.id] = { ...k, title, name: names[s] || '' };
      });
    }
    // (here first, then there: were the connection to go, nothing of theirs is taken for removed)
    const sorted = [...mine].sort((a, b) => a - b);
    if (sorted.join() !== (m.bookmarks || []).join() || JSON.stringify(names) !== JSON.stringify(m.flagNames || {})) {
      await this.change(id, (g, now) => {
        now.bookmarks = sorted;
        if (Object.keys(names).length) now.flagNames = names;
        else delete now.flagNames;
      });
      const r = this.app.reader;
      if (r.isOpen && r.meta === m) r.syncFlags(), r.updateBar();
    }
    try {
      for (const go of todo) await go();
    } finally {
      await this.change(id, (g) => (g.flags = next));
    }
  }

  flagTitle(m, s) {
    const n = pageOf(fromOf(m), m.pages, s);
    let t = '';
    for (const o of m.outline || []) if (o.page && (m.rtl ? o.page >= n : o.page <= n + 1)) t = o.title;
    return (t || `Page ${realPage(m, n)}`).slice(0, 200);
  }

  // ------------------------------------------------------------------ highlights: the marks here
  /** Every highlighter's stroke of the book: [{ page, s }], as they are read. */
  async strokes(id) {
    const ink = this.inkOf(id);
    if (ink) await ink.loaded;
    const marks = ink ? ink.marks : await store.getMarks(id);
    const m = this.live(id);
    const out = [];
    for (const page of [...marks.keys()].sort((a, b) => (m.rtl ? b - a : a - b))) for (const s of marks.get(page)) if (isLit(s)) out.push({ page, s });
    return out;
  }
  inkOf(id) {
    const r = this.app.reader;
    return r.isOpen && r.meta && r.meta.id === id ? r.ink : null;
  }

  /** Change a page's marks, in the open book or in the one that is shut. fn(list) → the new list */
  async edit(id, page, fn) {
    const ink = this.inkOf(id);
    if (!ink) {
      const was = (await store.getMarks(id)).get(page) || [];
      if (!this.inkOf(id)) return store.putMarks(id, page, fn(was)); // (opened this moment: then there)
      return this.edit(id, page, fn);
    }
    await ink.loaded;
    ink.marks.set(page, fn(ink.marks.get(page) || []));
    const l = ink.layers.get(page);
    if (l) l.baseDirty = true;
    ink.invalidate(page);
    this.writing = true; // (these are no edits of yours)
    try {
      ink.put(page);
    } finally {
      this.writing = false;
    }
    this.app.invalidate();
  }
  async editAll(id, strokes, fn) {
    for (const page of new Set(strokes.map((x) => x.page))) {
      const its = strokes.filter((x) => x.page === page).map((x) => x.s);
      await this.edit(id, page, (l) => l.map((s) => (its.some((x) => same(x, s)) ? fn(s) : s)).filter(Boolean));
    }
  }
  /** (the strokes themselves say which highlight they are: undo and redo keep it) */
  tag = (id, strokes, ann) => this.editAll(id, strokes, (s) => ((s.ann = ann), s));
  dye(id, strokes, ink) {
    const { rgb, a } = MARKER_COLORS.find((c) => c.id === ink) || MARKER_COLORS[0];
    return this.editAll(id, strokes, (s) => ({ ...s, c: rgb, a }));
  }
  wipe = (id, strokes) => this.editAll(id, strokes, () => null);

  /** Draw one along the words. places: [{ n, w, a, b }] → its strokes [{ page, s }] */
  async draw(id, places, ink, ann) {
    const { rgb, a: alpha } = MARKER_COLORS.find((c) => c.id === ink) || MARKER_COLORS[0];
    const out = [];
    for (const { n, w, a, b } of places) {
      const strokes = boxes(w.t, a, b).map((box) => ({ ...alongLine(w.t, box, 'yellow'), c: rgb, a: alpha, ann }));
      if (!strokes.length) continue;
      await this.edit(id, n, (l) => l.concat(strokes));
      out.push(...strokes.map((s) => ({ page: n, s })));
    }
    return out;
  }

  /** The characters of a page a stroke lies on: [a, b), or null. */
  under(t, s) {
    let [x0, x1, y0, y1] = [1, 0, 1, 0];
    for (let i = 0; i < s.pts.length; i += 2) {
      [x0, x1] = [Math.min(x0, s.pts[i]), Math.max(x1, s.pts[i])];
      [y0, y1] = [Math.min(y0, s.pts[i + 1]), Math.max(y1, s.pts[i + 1])];
    }
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    let line = null;
    let least = Infinity;
    for (const l of t.lines) {
      const d = l.down ? Math.abs((l.x0 + l.x1) / 2 - x) * t.place + Math.max(0, l.y0 - y1, y0 - l.y1) : Math.abs(l.base - 0.29 * l.h - y) + Math.max(0, l.x0 - x1, x0 - l.x1);
      if (d < least) [least, line] = [d, l];
    }
    if (!line || least > line.h) return null;
    let [a, b] = [-1, -1];
    for (let i = line.a; i < line.b; i++) {
      if (/\s/.test(t.str[i])) continue;
      const mid = line.down ? (t.ys[i] + t.ye[i]) / 2 : (t.xs[i] + t.xe[i]) / 2;
      if (line.down ? mid < y0 || mid > y1 : mid < x0 || mid > x1) continue;
      if (a < 0) a = i;
      b = i + 1;
    }
    return a < 0 ? null : [a, b];
  }

  /** The strokes sorted: those of each highlight both know { ann: [{ page, s }] }, and new ones. */
  sort(strokes, known, theirs) {
    const own = new Map();
    const fresh = [];
    for (const x of strokes) {
      // (brought back by an undo after it was removed there: a new one)
      if (x.s.ann != null && (known[x.s.ann] || theirs.has(String(x.s.ann)))) {
        const key = String(x.s.ann);
        if (!own.has(key)) own.set(key, []);
        own.get(key).push(x);
      } else fresh.push(x);
    }
    return { own, fresh };
  }

  // ------------------------------------------------------------------ … in an EPUB
  async lit(id, c) {
    const book = this.live(id).g.id;
    const there = new Map((await grimmory.notes(book)).map((n) => [String(n.id), n]));
    const strokes = await this.strokes(id);
    const m = this.still(id, c);
    const known = m.g.lit || {};
    const reset = m.g.set !== c.setting;
    const { own, fresh } = this.sort(strokes, known, there);
    const next = { ...known };
    const keep = () => this.change(id, (g) => (g.lit = next));
    const extent = async (xs) => {
      let [a, b] = [Infinity, -1];
      for (const { page, s } of xs) {
        const w = await c.words(page);
        const u = this.under(w.t, s);
        if (!u) continue;
        const i = w.at.findIndex((x) => x >= u[0]);
        let j = w.at.length - 1;
        while (j >= 0 && w.at[j] >= u[1]) j--;
        if (i < 0 || j < i) continue;
        const [p, q] = [c.toEpub(page, w.f, i), c.toEpub(page, w.f, j)];
        if (p >= 0) a = Math.min(a, p);
        if (q >= 0) b = Math.max(b, q + 1);
      }
      return b > a ? [a, b] : null;
    };
    const post = async (a, b, ink, more = {}) => {
      const at = cfiOfRange(c.src, a, b);
      if (!at || !at.text) return null;
      const made = await grimmory.addNote({ bookId: book, cfi: at.cfi, text: at.text.slice(0, TEXT), color: INKS[ink], style: 'highlight', chapterTitle: this.chapter(m, c, a), ...more });
      if (made) return made;
      // (there is one at that very place)
      return (await grimmory.notes(book)).find((n) => n.cfi === at.cfi) || null;
    };

    try {
      for (const key of Object.keys(known)) {
        const k = known[key];
        const n = there.get(key);
        const xs = own.get(key);
        if (!n) {
          // removed there
          if (xs) await this.wipe(id, xs);
          own.delete(key);
          delete next[key];
        } else if (!xs) {
          if (k.none) continue; // (not to be drawn here)
          delete next[key];
          if (reset) continue; // (lost when the book was set anew: it is drawn again, below)
          await grimmory.dropNote(key);
          there.delete(key);
        }
        await keep();
      }
      for (const [key, xs] of own) {
        const n = there.get(key);
        if (!n) continue;
        const k = known[key] || {};
        const now = { ...k, k: keyOf(xs) };
        const ink = inkName(xs[0].s);
        if (now.k !== k.k) {
          const e = await extent(xs);
          if (e && k.b && (Math.abs(e[0] - k.a) > 3 || Math.abs(e[1] - k.b) > 3)) {
            // made longer or shorter here: there it has to be another one
            const made = await post(...e, ink, { note: n.note || undefined, style: n.style || 'highlight' });
            if (made && String(made.id) !== key) {
              await this.tag(id, xs, made.id);
              next[made.id] = { a: e[0], b: e[1], c: ink, r: made.color, k: now.k };
              delete next[key];
              await keep();
              await grimmory.dropNote(key);
              there.delete(key);
              there.set(String(made.id), made);
              continue;
            }
          }
          if (e && !k.b) [now.a, now.b] = e;
        }
        if (k.c && ink !== k.c) {
          await grimmory.editNote(key, { color: INKS[ink] });
          Object.assign(now, { c: ink, r: INKS[ink] });
        } else if (n.color !== k.r) {
          const theirs = inkOf(n.color, INKS);
          if (theirs !== ink) await this.dye(id, xs, theirs);
          Object.assign(now, { c: theirs, r: n.color });
        }
        next[key] = now;
      }
      await keep();

      // new there
      for (const [key, n] of there) {
        if (next[key]) continue;
        const at = lettersOf(c.src, n.cfi || '');
        const ink = inkOf(n.color, INKS);
        const places = at && at[1] > at[0] ? await c.onPages(...at) : [];
        this.still(id, c);
        // (highlighted here too, before both knew of each other)
        const twin = at && (await this.twin(fresh, at, extent));
        const xs = twin || (await this.draw(id, places, ink, n.id));
        if (twin) {
          await this.tag(id, twin, n.id);
          for (const x of twin) fresh.splice(fresh.indexOf(x), 1);
        }
        next[key] = xs.length ? { a: at[0], b: at[1], c: twin ? inkName(twin[0].s) : ink, r: n.color, k: keyOf(xs) } : { none: 1 };
        await keep();
      }

      // new here: one line after another of a colour is one highlight
      const runs = [];
      for (const x of fresh) {
        const e = await extent([x]);
        if (!e) continue;
        const [a, b] = e;
        const ink = inkName(x.s);
        const last = runs[runs.length - 1];
        const part = (o) => c.src.parts.find((p) => o < p.b);
        if (last && last.ink === ink && a <= last.b + 1 && a >= last.a && part(a) === part(last.a)) (last.b = Math.max(last.b, b)), last.xs.push(x);
        else runs.push({ a, b, ink, xs: [x] });
      }
      for (const { a, b, ink, xs } of runs) {
        this.still(id, c);
        const made = await post(a, b, ink);
        if (!made) continue;
        await this.tag(id, xs, made.id);
        next[made.id] = { a, b, c: ink, r: made.color, k: keyOf(xs) };
        await keep();
      }
    } finally {
      await keep();
    }
  }

  async twin(fresh, [a, b], extent) {
    const xs = [];
    let [p, q] = [Infinity, -1];
    for (const x of fresh) {
      const e = (x.e ||= (await extent([x])) || [-9, -9]);
      if (e[0] < a - 3 || e[1] > b + 3) continue;
      xs.push(x);
      [p, q] = [Math.min(p, e[0]), Math.max(q, e[1])];
    }
    return xs.length && Math.abs(p - a) <= 3 && Math.abs(q - b) <= 3 ? xs : null;
  }

  chapter(m, c, o) {
    const n = c.pageOf(o);
    let t = '';
    for (const x of m.outline || []) if (x.page && (m.rtl ? x.page >= n : x.page <= n)) t = x.title;
    return t ? t.slice(0, 255) : undefined;
  }

  // ------------------------------------------------------------------ … in a PDF
  // Grimmory keeps all that is drawn in a PDF as one piece: it is read, ours is put in or taken out, and it goes back.
  async litPdf(id, c) {
    const book = this.live(id).g.id;
    const all = await grimmory.pdfNotes(book);
    if (Array.isArray(all) && all.length) return; // (kept in the old way: until Grimmory's reader has opened it once)
    const data = all && !Array.isArray(all) ? all : { format: 'embedpdf', version: 1, annotations: [] };
    const items = (data.annotations ||= []);
    const there = new Map();
    for (const x of items) if (x.annotation && x.annotation.type === 9 && x.annotation.id) there.set(String(x.annotation.id), x.annotation);
    const strokes = await this.strokes(id);
    const m = this.still(id, c);
    const known = m.g.lit || {};
    const { own, fresh } = this.sort(strokes, known, there);
    const next = {};
    const colour = (n) => n.strokeColor ?? n.color;
    let changed = false;
    const put = (key, xs, was) => {
      const n = { type: 9, id: key, opacity: 0.5, ...was, ...xs };
      const i = items.findIndex((x) => x.annotation && String(x.annotation.id) === key);
      if (i >= 0) items[i] = { ...items[i], annotation: n };
      else items.push({ annotation: n });
      changed = true;
    };
    const drop = (key) => {
      const i = items.findIndex((x) => x.annotation && String(x.annotation.id) === key);
      if (i >= 0) items.splice(i, 1), (changed = true);
    };

    for (const key of Object.keys(known)) {
      if (!there.has(key)) {
        if (own.has(key)) await this.wipe(id, own.get(key));
        own.delete(key);
      } else if (!own.has(key)) {
        if (known[key].none) next[key] = known[key];
        else drop(key);
        there.delete(key);
      }
    }
    for (const [key, xs] of own) {
      const n = there.get(key);
      const k = known[key] || {};
      const now = { ...k, k: keyOf(xs) };
      const ink = inkName(xs[0].s);
      if (k.k && now.k !== k.k) {
        const at = await this.rects(m, c, xs);
        if (at) put(key, at, n);
      }
      if (k.c && ink !== k.c) {
        put(key, { color: PDF_INKS[ink], strokeColor: PDF_INKS[ink] }, items.find((x) => x.annotation && String(x.annotation.id) === key).annotation);
        Object.assign(now, { c: ink, r: PDF_INKS[ink] });
      } else if (colour(n) !== k.r) {
        const theirs = inkOf(colour(n), PDF_INKS);
        if (theirs !== ink) await this.dye(id, xs, theirs);
        Object.assign(now, { c: theirs, r: colour(n) });
      }
      next[key] = now;
      there.delete(key);
    }
    for (const [key, n] of there) {
      if (next[key]) continue;
      const ink = inkOf(colour(n), PDF_INKS);
      const xs = await this.drawRects(id, m, c, n, ink, key);
      next[key] = xs.length ? { page: n.pageIndex + 1, c: ink, r: colour(n), k: keyOf(xs) } : { none: 1 };
    }
    const tags = [];
    for (const page of new Set(fresh.map((x) => x.page))) {
      const ss = fresh.filter((x) => x.page === page).map((x) => x.s);
      for (const g of notesOn(ss, c.shape || (await c.words(page)).t.place)) {
        const xs = g.strokes.map((s) => ({ page, s }));
        const at = await this.rects(m, c, xs);
        if (!at) continue;
        const key = crypto.randomUUID();
        const ink = inkName(xs[0].s);
        const { t } = await c.words(page);
        const contents = xs.map(({ s }) => wordsUnder(t, s)).filter(Boolean).join(' ');
        put(key, { ...at, color: PDF_INKS[ink], strokeColor: PDF_INKS[ink], ...(contents && { custom: { text: contents.slice(0, TEXT) } }) });
        next[key] = { page: at.pageIndex + 1, c: ink, r: PDF_INKS[ink], k: keyOf(xs) };
        tags.push([xs, key]);
      }
    }
    this.still(id, c);
    if (changed) await grimmory.putPdfNotes(book, data);
    for (const [xs, key] of tags) await this.tag(id, xs, key);
    await this.change(id, (g) => (g.lit = next));
  }

  /** How a page lies in Folio's box: u = x · sx + ox, v = y · sy + oy (x, y in points, from its head). */
  async boxOf(m, c, n) {
    const page = await (await c.pdf()).getPage(n);
    if (page.rotate % 360) return null; // (turned pages: they are measured otherwise there)
    const vp = page.getViewport({ scale: 1 });
    const { place } = (await c.words(n)).t;
    const own = vp.width / vp.height;
    const b = { sx: 1 / vp.width, sy: 1 / vp.height, ox: 0, oy: 0 };
    if (own > place) (b.sy *= place / own), (b.oy = (1 - place / own) / 2);
    else (b.sx *= own / place), (b.ox = (1 - own / place) / 2);
    return b;
  }

  /** Strokes of one page as Grimmory's PDF reader has a highlight: a rectangle a line. */
  async rects(m, c, xs) {
    const n = xs[0].page;
    const b = await this.boxOf(m, c, n);
    if (!b) return null;
    const { t } = await c.words(n);
    const segmentRects = [];
    for (const { s } of xs) {
      const u = s.t != null && this.under(t, s);
      let its = u ? boxes(t, ...u) : [];
      if (!its.length) {
        // (drawn free, or on a scan: what it covers)
        const [us, vs] = [s.pts.filter((_, i) => i % 2 === 0), s.pts.filter((_, i) => i % 2)];
        const r = (s.w / 2) * t.place;
        its = [{ x0: Math.min(...us), x1: Math.max(...us), y0: Math.min(...vs) - r, y1: Math.max(...vs) + r }];
      }
      for (const r of its) segmentRects.push({ origin: { x: num((r.x0 - b.ox) / b.sx), y: num((r.y0 - b.oy) / b.sy) }, size: { width: num((r.x1 - r.x0) / b.sx), height: num((r.y1 - r.y0) / b.sy) } });
    }
    const x0 = Math.min(...segmentRects.map((r) => r.origin.x));
    const y0 = Math.min(...segmentRects.map((r) => r.origin.y));
    const x1 = Math.max(...segmentRects.map((r) => r.origin.x + r.size.width));
    const y1 = Math.max(...segmentRects.map((r) => r.origin.y + r.size.height));
    return { pageIndex: realPage(m, n) - 1, rect: { origin: { x: x0, y: y0 }, size: { width: num(x1 - x0), height: num(y1 - y0) } }, segmentRects };
  }

  /** … and one of theirs, drawn: along the words it lies on, or as it lies. */
  async drawRects(id, m, c, note, ink, ann) {
    const n = realPage(m, note.pageIndex + 1);
    const b = n >= 1 && n <= m.pages ? await this.boxOf(m, c, n) : null;
    if (!b) return [];
    const w = await c.words(n);
    const { t } = w;
    const { rgb, a: alpha } = MARKER_COLORS.find((x) => x.id === ink) || MARKER_COLORS[0];
    const strokes = [];
    for (const { origin, size } of note.segmentRects && note.segmentRects.length ? note.segmentRects : [note.rect]) {
      const [x0, x1] = [origin.x * b.sx + b.ox, (origin.x + size.width) * b.sx + b.ox];
      const [y0, y1] = [origin.y * b.sy + b.oy, (origin.y + size.height) * b.sy + b.oy];
      let found = false;
      for (const l of t.lines) {
        const mid = l.base - 0.29 * l.h;
        if (l.down || mid < y0 || mid > y1) continue;
        let [i, j] = [-1, -1];
        for (let k = l.a; k < l.b; k++) {
          const x = (t.xs[k] + t.xe[k]) / 2;
          if (x < x0 || x > x1 || /\s/.test(t.str[k])) continue;
          if (i < 0) i = k;
          j = k + 1;
        }
        if (i < 0) continue;
        found = true;
        for (const box of boxes(t, i, j)) strokes.push({ ...alongLine(t, box, 'yellow'), c: rgb, a: alpha, ann });
      }
      if (found) continue;
      const mid = +((y0 + y1) / 2).toFixed(5);
      strokes.push({ tool: 'yellow', c: rgb, a: alpha, w: +((y1 - y0) / t.place).toFixed(5), tip: 'chisel', pts: [+x0.toFixed(4), mid, +((x0 + x1) / 2).toFixed(4), mid, +x1.toFixed(4), mid], wf: [1, 1, 1], ann });
    }
    if (strokes.length) await this.edit(id, n, (l) => l.concat(strokes));
    return strokes.map((s) => ({ page: n, s }));
  }
}

const num = (x) => Math.round(x * 100) / 100;
const pick = ({ cfi, page, p }) => ({ cfi, page, p });
const hashOf = (f) => (f && (f.currentHash || f.initialHash || (f.fileSizeKb ? `sz:${f.fileSizeKb}` : ''))) || '';
