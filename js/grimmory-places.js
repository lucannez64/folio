// The same words in two books: an EPUB as Grimmory's reader has it (its chapters, places in them as EPUB CFIs) and the
// pages Folio set from it. Both are read as nothing but their letters, one after another; where a page's letters stand
// among the EPUB's says which place it is. Running heads, page numbers and notes at the foot stand nowhere: they are
// passed over. A PDF has pages of its own, and needs none of this.

import * as CFI from '../vendor/foliate-js/epubcfi.js';
import { openBookPdf } from './pdfdoc.js';
import { bookDims } from './book3d.js';
import { fromOf } from './leaves.js';
import { readPage } from './text.js';
import * as store from './store.js';
import * as notes from './textstore.js';
import { unzip } from './type/markup.js';

const LETTER = /[\p{L}\p{N}]/u;
const folds = new Map();
/** A character as it is compared: '' for what isn't a letter. */
function foldChar(c) {
  let f = folds.get(c);
  if (f === undefined) {
    f = '';
    for (const p of c.normalize('NFKD').toLowerCase()) if (LETTER.test(p)) f += p;
    folds.set(c, f);
  }
  return f;
}
function letters(s) {
  let out = '';
  for (const c of s) out += foldChar(c);
  return out;
}
/** … and for each letter which character it was. */
export function lettersAt(s) {
  let f = '';
  const at = [];
  let i = 0;
  for (const c of s) {
    const x = foldChar(c);
    for (let k = 0; k < x.length; k++) at.push(i);
    f += x;
    i += c.length;
  }
  return { f, at };
}

const breath = () => {
  const a = typeof window !== 'undefined' && window.folio;
  const busy = a && (a.shelf?.dragging || a.reader?.flights?.length || a.reader?.phase === 'opening' || a.reader?.phase === 'closing');
  return new Promise((ok) => setTimeout(ok, busy ? 48 : 16));
};

// ------------------------------------------------------------------ the EPUB
const join = (base, href) => {
  const out = [];
  for (const p of (base + href.split('#')[0]).split('/')) p === '..' ? out.pop() : p !== '.' && p && out.push(p);
  return out.join('/');
};
const clean = (href) => {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
};

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function fastBodyLetters(text) {
  const m = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let body = m ? m[1] : text;
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi, (_, hx, dec, nm) => {
      if (hx) return String.fromCodePoint(parseInt(hx, 16));
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      return ENT[nm.toLowerCase()] ?? ' ';
    });
  return letters(body);
}

/** Lazily parse a single chapter's DOM only when resolving or emitting a CFI inside it. */
function ensurePartDoc(part) {
  if (part.doc || !part.raw) return;
  let doc = new DOMParser().parseFromString(part.raw, 'application/xhtml+xml');
  if (doc.querySelector('parsererror') || !doc.documentElement) doc = new DOMParser().parseFromString(part.raw, 'text/html');
  part.doc = doc;
  const body = doc.body || doc.querySelector('body') || doc.documentElement;
  const walk = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  let at = part.a;
  part.nodes = [];
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (/^(?:script|style)$/i.test(n.parentNode.localName)) continue;
    const f = letters(n.nodeValue);
    if (!f) continue;
    part.nodes.push({ n, a: at, b: at + f.length });
    at += f.length;
  }
}

/** An EPUB's words: { s (all its letters), parts: [{ cfi, doc, href, a, b (its letters), nodes, size, before }], total } */
export async function readEpub(blob) {
  const zip = unzip(new Uint8Array(await blob.arrayBuffer()));
  const xml = (t) => new DOMParser().parseFromString(t, 'application/xml');
  const box = xml(await zip.text('META-INF/container.xml'));
  const opfPath = clean(box.getElementsByTagNameNS('*', 'rootfile')[0].getAttribute('full-path'));
  const opf = xml(await zip.text(opfPath));
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const items = new Map([...opf.getElementsByTagNameNS('*', 'item')].map((el) => [el.getAttribute('id'), el]));
  const refs = [...opf.getElementsByTagNameNS('*', 'itemref')];
  if (!refs.length) throw new Error('no spine');
  const cfis = CFI.fromElements(refs);
  const parts = [];
  const chunks = [];
  let len = 0;
  let before = 0;
  let lastYield = performance.now();
  for (let i = 0; i < refs.length; i++) {
    const item = items.get(refs[i].getAttribute('idref'));
    if (!item) continue;
    const path = join(base, clean(item.getAttribute('href') || ''));
    const type = item.getAttribute('media-type') || '';
    const linear = refs[i].getAttribute('linear') !== 'no';
    const part = { cfi: cfis[i], href: item.getAttribute('href'), a: len, b: len, nodes: [], doc: null, raw: null, before, size: linear ? zip.size(path) : 0 };
    before += part.size;
    parts.push(part);
    if (!/html|xml/.test(type) || /svg/.test(type)) continue;
    const text = await zip.text(path);
    if (!text) continue;
    part.raw = text;
    const f = fastBodyLetters(text);
    if (f) {
      chunks.push(f);
      len += f.length;
      part.b = len;
    }
    if (performance.now() - lastYield > 4) {
      await new Promise((r) => setTimeout(r, 16));
      lastYield = performance.now();
    }
  }
  return { s: chunks.join(''), parts, total: before };
}

const seek = (list, test) => {
  let [lo, hi] = [0, list.length];
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (test(list[m])) lo = m + 1;
    else hi = m;
  }
  return lo; // the first that fails
};

/** Where letter o stands: [its part, its text node, the character before it, the one after it] */
function spotOf(src, o) {
  src.full ||= src.parts.filter((p) => p.b > p.a);
  const part = src.full[seek(src.full, (p) => p.b <= o)];
  if (!part) return null;
  ensurePartDoc(part);
  if (!part.nodes.length) return null;
  const clamped = Math.min(o, part.nodes[part.nodes.length - 1].b - 1);
  const node = part.nodes[seek(part.nodes, (n) => n.b <= clamped)];
  if (!node) return null;
  const { at } = lettersAt(node.n.nodeValue);
  const i = at[clamped - node.a];
  return { part, n: node.n, i, end: i + String.fromCodePoint(node.n.nodeValue.codePointAt(i)).length };
}

/** The place of letter o, as Grimmory writes places down. */
export function cfiOf(src, o) {
  const p = spotOf(src, Math.max(0, Math.min(src.s.length - 1, o)));
  if (!p) return null;
  const r = p.part.doc.createRange();
  r.setStart(p.n, p.i);
  r.collapse(true);
  return { cfi: CFI.joinIndir(p.part.cfi, CFI.fromRange(r)), href: p.part.href };
}

/** The stretch from letter a up to b: { cfi, text }, or null where it isn't within one chapter. */
export function cfiOfRange(src, a, b) {
  const p = spotOf(src, a);
  const q = b > a && spotOf(src, b - 1);
  if (!p || !q || p.part !== q.part) return null;
  const r = p.part.doc.createRange();
  r.setStart(p.n, p.i);
  r.setEnd(q.n, q.end);
  return { cfi: CFI.joinIndir(p.part.cfi, CFI.fromRange(r)), text: r.toString().replace(/\s+/g, ' ').trim() };
}

/** … and back: the letters [a, b) a CFI speaks of (a place: b = a), or null. */
export function lettersOf(src, cfi) {
  try {
    const parts = CFI.parse(cfi);
    const top = (parts.parent || parts)[0];
    const i = top[top.length - 1].index;
    // (by its number in the spine: ids may have been left out)
    const part = src.parts.find((p) => {
      const own = CFI.parse(p.cfi)[0];
      return own[own.length - 1].index === i;
    });
    if (!part) return null;
    ensurePartDoc(part);
    if (!part.doc || !(parts.parent || parts)[1]) return [part.a, part.a];
    const inner = parts.parent ? { parent: parts.parent.slice(1), start: parts.start, end: parts.end } : parts.slice(1);
    const r = CFI.toRange(part.doc, inner);
    const a = letterAt(part, r.startContainer, r.startOffset);
    const b = r.collapsed ? a : letterAt(part, r.endContainer, r.endOffset);
    return [a, Math.max(a, b)];
  } catch (e) {
    console.warn('grimmory: a place that isn’t in this book', cfi, e);
    return null;
  }
}
/** How many letters stand before a point of the chapter. */
function letterAt(part, box, offset) {
  if (box.nodeType === 3 || box.nodeType === 4) {
    const own = part.nodes.find((x) => x.n === box);
    if (own) return own.a + letters(box.nodeValue.slice(0, offset)).length;
  }
  const p = part.doc.createRange();
  p.setStart(box, offset);
  p.collapse(true);
  // (the first letters after it)
  const next = part.nodes[seek(part.nodes, (x) => p.comparePoint(x.n, 0) < 0)];
  return next ? next.a : part.b;
}

/** How far letter o is through the book, 0 … 100, as Grimmory's reader counts it: by the size of the chapters. */
export function percentAt(src, o) {
  if (!src.total) return 0;
  const p = src.parts.find((x) => o < x.b) || src.parts[src.parts.length - 1];
  const within = p.b > p.a ? Math.min(1, Math.max(0, (o - p.a) / (p.b - p.a))) : 0;
  return (100 * (p.before + within * p.size)) / src.total;
}
export function letterAtPercent(src, percent) {
  const want = (Math.min(100, Math.max(0, percent)) / 100) * src.total;
  const p = src.parts.find((x) => x.size && want <= x.before + x.size) || src.parts[src.parts.length - 1];
  return Math.round(p.a + (p.size ? Math.max(0, want - p.before) / p.size : 0) * (p.b - p.a));
}

// ------------------------------------------------------------------ the one in the other
/** The place of `w` in `s` nearest to `near`, from `from` up to `to`; or -1. */
function nearest(s, w, near, from, to) {
  if (!w) return -1;
  from = Math.max(0, from);
  const hay = s.slice(from, Math.max(from, to));
  let best = -1;
  for (let i = hay.indexOf(w); i >= 0; i = hay.indexOf(w, i + 1)) {
    if (best < 0 || Math.abs(from + i - near) < Math.abs(best - near)) best = from + i;
    else break; // (only farther from here on)
  }
  return best;
}
/** Letter k of `a`, found in `b` by the letters around it, near `near` (within `room`); or -1. */
export function find(a, k, b, near, room) {
  for (const [l, r] of [[10, 26], [0, 32], [32, 1], [0, 18], [18, 1], [6, 8], [0, 9], [9, 1]]) {
    const x = Math.max(0, k - l);
    const w = a.slice(x, k + r);
    if (w.length < Math.min(l + r, 8)) continue;
    const i = nearest(b, w, near - (k - x), near - room, near + room);
    if (i >= 0) return i + (k - x);
  }
  return -1;
}

const W = 24; // the letters a page is looked for by, at a time
/**
 * Where each page begins among the EPUB's letters. pages: the text of each, in the order they are read. → [{ o (letter of
 * the EPUB), k (letter of the page) }]; never going back.
 */
export async function align(s, pages) {
  const out = [];
  let last = 0;
  let lastYield = performance.now();
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (performance.now() - lastYield > 4) {
      await new Promise((r) => setTimeout(r, 16));
      lastYield = performance.now();
    }
    const w = Math.min(W, p.length);
    let hits = [];
    const look = async (to) => {
      hits = [];
      const win = to < s.length ? s.slice(last, to) : null;
      const step = Math.max(8, Math.floor((p.length - w) / (win !== null ? 14 : 4)) || 8);
      for (let k = 0; k + w <= p.length; k += step) {
        const needle = p.slice(k, k + w);
        const o = win !== null ? win.indexOf(needle) : s.indexOf(needle, last);
        if (o >= 0) {
          const at = win !== null ? last + o : o;
          hits.push({ k, o: at, d: at - k });
        }
        if (win === null && performance.now() - lastYield > 5) {
          await breath();
          lastYield = performance.now();
        }
      }
      // what most of them agree on
      const ds = hits.map((h) => h.d).sort((a, b) => a - b);
      const mid = ds[ds.length >> 1];
      hits = hits.filter((h) => Math.abs(h.d - mid) < 400);
      return w >= 10 && hits.length >= (p.length > 200 ? 3 : 1);
    };
    if (w < 10 || !((await look(last + 40000)) || (p.length > 200 && (await look(s.length))))) {
      out.push(null);
      continue;
    }
    // back to the very first letter of the page that is the EPUB's
    let { k, o } = hits[0];
    while (k > 0 && o > last && p[k - 1] === s[o - 1]) k--, o--;
    out.push({ o, k });
    last = o;
  }
  // (a page of its own words, a title page or a picture: it stands where the next one does)
  let next = s.length;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]) next = out[i].o;
    else out[i] = { o: next, k: 0, none: true };
  }
  return out;
}

/** A book's setting: what a Concordance was made for. */
export const settingOf = (meta) => `${meta.pages}|${meta.size}|${fromOf(meta)}|${meta.turned || 0}`;

/** A book of Folio's beside the file it came from. */
export class Concordance {
  constructor(meta) {
    this.meta = meta;
    this.id = meta.id;
    this.pages = meta.pages;
    this.rtl = !!meta.rtl;
    this.setting = settingOf(meta);
    this.epub = !!meta.text;
  }

  async open() {
    if (!this.epub) return this;
    const made = await store.getMade(this.id);
    if (!made || !made.src) throw new Error('the EPUB is missing');
    this.src = await readEpub(made.src);
    const cached = await notes.getAlign(this.id, this.setting);
    if (cached && cached.length === this.pages) {
      this.at = cached;
      return this;
    }
    let text = await notes.getText(this.id);
    if (!text || text.length !== this.pages) {
      const doc = await this.pdf();
      text = [];
      let t = performance.now();
      for (let n = 1; n <= this.pages; n++) {
        text.push(await readPage(doc, n).then((x) => x.str, () => ''));
        if (performance.now() - t > 6) {
          await breath();
          t = performance.now();
        }
      }
      notes.putText(this.id, text);
    }
    this.order = text.map((_, i) => (this.rtl ? this.pages - i : i + 1)); // the pages as they are read
    const folded = [];
    let t = performance.now();
    for (let i = 0; i < this.order.length; i++) {
      folded.push(letters(text[this.order[i] - 1] || ''));
      if (performance.now() - t > 6) {
        await breath();
        t = performance.now();
      }
    }
    this.at = await align(this.src.s, folded);
    notes.putAlign(this.id, this.setting, this.at);
    return this;
  }

  pdf() {
    return (this.doc ||= store.getFile(this.id).then(async (blob) => {
      if (!blob) throw new Error('the PDF is missing');
      return openBookPdf(await blob.arrayBuffer(), this.meta);
    }));
  }
  /** The PDF isn't needed for now (what is known stays). */
  async rest() {
    const doc = this.doc;
    this.doc = null;
    this.words_ = null;
    if (doc) (await doc.catch(() => null))?.destroy();
  }

  /** A page's words with their places: as readPage gives them, and its letters { f, at }. */
  async words(n) {
    const near = (this.words_ ||= new Map());
    if (!near.has(n)) {
      const d = bookDims(this.pages, this.meta.aspect);
      const t = await readPage(await this.pdf(), n, d.Wp / d.Hp);
      near.set(n, { t, ...lettersAt(t.str) });
      if (near.size > 12) near.delete(near.keys().next().value);
    }
    return near.get(n);
  }

  // (from here on: an EPUB's)
  idx = (n) => (this.rtl ? this.pages - n : n - 1);
  /** The first letter of page n. */
  startOf = (n) => this.at[this.idx(n)].o;
  /** The page letter o stands on. */
  pageOf(o) {
    let i = seek(this.at, (x) => x.o <= o) - 1;
    // (a page without the EPUB’s words shares the place of the one that follows, which is found first; past the last: back)
    while (i > 0 && this.at[i].none) i--;
    return this.order[Math.max(0, i)];
  }
  /** Letter k of page n (of its words(n).f) among the EPUB's; or -1. */
  toEpub(n, f, k) {
    const a = this.at[this.idx(n)];
    return find(f, k, this.src.s, a.o + k - a.k, 6000);
  }
  /** … and the letters [a, b) of the EPUB on the pages: [{ n, w (its words), a, b (characters of them) }] */
  async onPages(a, b) {
    const out = [];
    for (let i = this.idx(this.pageOf(a)); i < this.at.length; i++) {
      const here = this.at[i];
      const end = i + 1 < this.at.length ? this.at[i + 1].o : this.src.s.length;
      if (here.o >= b && out.length) break;
      if (here.o >= b && here.o > a) break;
      if (here.none) continue;
      const [x, y] = [Math.max(a, here.o), Math.min(b, end)];
      if (y <= x) continue;
      const w = await this.words(this.order[i]);
      const { s } = this.src;
      // piece by piece, as far as both go on alike (a note's text stands apart at the foot, a verse in the middle of it)
      const its = [];
      let lost = 0;
      for (let o = x; o < y && lost < 60; ) {
        const last = its[its.length - 1];
        const p = find(s, o, w.f, last ? last.q + o - last.o : o - here.o + here.k, w.f.length);
        let q = p;
        while (p >= 0 && o < y && w.f[q] === s[o]) q++, o++;
        if (q <= p || p < 0) {
          lost++;
          o++;
          continue;
        }
        lost = 0;
        if (last && p >= last.q && p - last.q < 4) (last.q = q), (last.o = o);
        else its.push({ p, q, o });
      }
      for (const { p, q } of its) if (q - p > 1 || y - x < 3) out.push({ n: this.order[i], w, a: w.at[p], b: w.at[q - 1] + 1 });
    }
    return out;
  }
}
