// Your Grimmory server in a panel: signing in, and all of its books to search, sort and look through by library and
// shelf. A tap brings a book onto the shelf, open at the place it was read to; one that is here already is gone to.
import { ICON } from './icons.js';
import { grimmory, sourceOf } from './grimmory.js';
import { clearing, $, esc, field, typing } from './ui-common.js';

const PAGE = 60;
const VIEWS = [
  { key: 'added', name: 'New', sort: '-addedOn' },
  { key: 'reading', name: 'Reading', sort: '-lastReadTime', facets: ['read_status:READING'] },
  { key: 'title', name: 'Title', sort: 'title' },
  { key: 'author', name: 'Author', sort: 'authorSortName' },
  { key: 'series', name: 'Series', sort: 'seriesName' },
];
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 6e4);
  const f = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  return m < 1 ? 'just now' : m < 60 ? f.format(-m, 'minute') : m < 1440 ? f.format(-Math.round(m / 60), 'hour') : f.format(-Math.round(m / 1440), 'day');
};
const hostOf = (s) => s.replace(/^https?:\/\//, '');

export class GrimmoryUI {
  /** account: who is signed in, instead of the books. */
  openGrimmory(account = false) {
    this.pop('add-menu', false);
    this.grim ||= { words: '', view: 'added', only: null, places: null, who: '', jobs: new Map() };
    if (!grimmory.on) return this.grimLogin();
    if (account) return this.grimAccount();
    const c = this.grim;
    if (c.who !== grimmory.who) Object.assign(c, { who: grimmory.who, only: null, places: null, words: '' });
    const body = this.openPanel(
      'grimmory',
      'Grimmory',
      '<div class="strips"><div class="strip" data-k="view" role="group" aria-label="Order"></div><div class="strip" data-k="only" role="group" aria-label="Library or shelf" hidden></div></div><div class="found"></div>',
      `${field('f-grim', 'Search your Grimmory books', c.words)}<button type="button" class="ib" id="grim-who" aria-label="Your account" title="Your account">${ICON.server}</button>`,
    );
    const input = $('f-grim');
    clearing(input);
    $('grim-who').addEventListener('click', () => this.grimAccount());
    const box = body.querySelector('.found');
    let wait = 0;
    const ask = (ms = 0) => {
      clearTimeout(wait);
      wait = setTimeout(() => this.panelMode === 'grimmory' && body.contains(box) && this.grimLook(box), ms);
    };
    input.addEventListener('input', () => {
      c.words = input.value;
      ask(260);
    });
    typing(input, () => {
      input.blur();
      ask();
    });
    body.querySelector('.strips').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const k = b.parentElement.dataset.k;
      if (k === 'view') c.view = b.dataset.v;
      else c.only = c.only === b.dataset.v ? null : b.dataset.v;
      body.scrollTop = 0;
      this.grimStrips();
      ask();
    });
    box.addEventListener('click', (e) => {
      if (e.target.closest('[data-act="again"]')) return ask();
      const b = e.target.closest('[data-row]');
      if (b) this.grimTake(box.rows[+b.dataset.row]);
    });
    // (a cover that can't be had: the plain ground stays)
    box.addEventListener('error', (e) => e.target.matches('.pic img') && e.target.remove(), true);
    body.onscroll = () => this.panelMode === 'grimmory' && box.more && body.scrollTop + body.clientHeight > body.scrollHeight - 900 && box.more();
    this.grimStrips();
    this.grimLook(box);
    if (!c.places)
      Promise.all([grimmory.libraries(), grimmory.shelves()])
        .then(([libs, shelves]) => {
          c.places = [...(libs.length > 1 ? libs.map((l) => [`library:${l.id}`, l.name]) : []), ...shelves.map((s) => [`shelf:${s.id}`, s.name])];
          this.grimStrips();
        })
        .catch(() => {});
    if (!matchMedia('(pointer: coarse)').matches) input.focus({ preventScroll: true });
    if (c.words) input.select();
  }

  grimStrips() {
    if (this.panelMode !== 'grimmory') return;
    const c = this.grim;
    const [a, b] = this.panelBody.querySelectorAll('.strips .strip');
    if (!a) return;
    const chip = (v, on, text) => `<button type="button" data-v="${esc(v)}" aria-pressed="${on}">${esc(text)}</button>`;
    a.innerHTML = VIEWS.map((v) => chip(v.key, v.key === c.view, v.name)).join('');
    const x = b.scrollLeft;
    b.hidden = !(c.places && c.places.length);
    b.innerHTML = (c.places || []).map(([v, name]) => chip(v, v === c.only, name)).join('');
    b.scrollLeft = x;
  }

  /** The books, a page at a time as you go down. */
  async grimLook(box) {
    const c = this.grim;
    const turn = (box.turn = (box.turn || 0) + 1);
    if (this.grimStop) this.grimStop.abort();
    const { signal } = (this.grimStop = new AbortController());
    const now = () => box.turn === turn && this.panelMode === 'grimmory' && box.isConnected;
    const view = VIEWS.find((v) => v.key === c.view);
    const words = c.words.trim();
    const facets = [...(view.facets || []), ...(c.only ? [c.only] : [])];
    const list = document.createElement('ul');
    list.className = 'rows books cat';
    let page = 0;
    let more = true;
    let busy = false;
    box.setAttribute('aria-busy', 'true');
    box.more = async () => {
      if (busy || !more) return;
      busy = true;
      try {
        const r = await grimmory.list({ words, sort: view.sort, facets, page, size: PAGE, signal });
        if (!now()) return;
        if (!page) {
          box.rows = [];
          box.replaceChildren(list);
        }
        this.catCount(r.total);
        list.insertAdjacentHTML('beforeend', r.rows.map((x) => this.grimRow(x, box)).join(''));
        page++;
        more = r.rows.length === PAGE && page * PAGE < r.total;
        if (!r.total) box.innerHTML = `<p class="none">${view.key === 'reading' && !words ? 'Nothing being read' : 'Nothing found'}</p>`;
      } catch (e) {
        if (!now() || e.name === 'AbortError') return;
        if (e.status === 401) return this.grimLogin();
        more = false;
        const lost = `<div class="none lost"><p>${esc(e.message)}</p><button type="button" class="btn" data-act="again" aria-label="Try again" title="Try again">${ICON.reset}</button></div>`;
        if (page) box.insertAdjacentHTML('beforeend', lost);
        else {
          box.innerHTML = lost;
          this.catCount(0);
        }
      } finally {
        busy = false;
        if (now()) box.removeAttribute('aria-busy');
      }
    };
    await box.more();
  }

  grimRow(row, box) {
    const i = box.rows.push(row) - 1;
    const about = [row.author, row.series, row.read >= 0.5 && `${Math.round(row.read)}%`].filter(Boolean).join(' · ');
    const url = grimmory.coverUrl(row);
    return `<li><button type="button" data-row="${i}" data-src="${esc(sourceOf(row))}"${row.file ? '' : ' disabled'}><span class="pic">${url ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</span><span class="w"><b>${esc(row.title)}</b><small>${esc(about)}</small></span><span class="state">${this.grimMark(row)}</span></button></li>`;
  }

  grimMark(row) {
    if (!row.file) return `<small>${esc(row.kind === 'AUDIOBOOK' ? 'Audio' : row.kind || 'No file')}</small>`;
    const job = this.grim.jobs.get(sourceOf(row));
    if (job) return `<i class="ring" style="--p:${Math.round(job.p * 100)}" role="progressbar" aria-label="Fetching it"></i>`;
    return this.app.grimmory.here(row.key) ? `<span role="img" aria-label="On the shelf">${ICON.book}</span>` : `<span role="img" aria-label="Fetch it">${ICON.fetch}</span>`;
  }

  /** A tap: fetch it, stop fetching it, or go to it. */
  async grimTake(row) {
    if (!row || !row.file) return;
    const app = this.app;
    const src = sourceOf(row);
    const { jobs } = this.grim;
    const all = (what) => this.panel.querySelectorAll(`[data-src="${CSS.escape(src)}"] ${what}`);
    const mark = () => all('.state').forEach((s) => (s.innerHTML = this.grimMark(row)));
    if (jobs.has(src)) return jobs.get(src).stop.abort();
    const has = app.grimmory.here(row.key);
    if (has) {
      this.closePanel();
      return app.reader.isOpen ? app.openBookById(has.id) : app.selectBook(has.id);
    }
    const job = { p: 0.02, stop: new AbortController() };
    jobs.set(src, job);
    mark();
    const step = (p) => {
      job.p = Math.max(job.p, p);
      all('.ring').forEach((r) => r.style.setProperty('--p', Math.round(job.p * 100)));
    };
    try {
      const meta = await app.fetchBook(row, { step: (p) => step(p * 0.94), signal: job.stop.signal });
      if (meta) {
        await app.grimmory.link(meta.id, row);
        if (row.cover) {
          const blob = await grimmory.coverBlob(row, { signal: job.stop.signal }).catch(() => null);
          if (blob) await app.setOwnCover(meta, blob).catch(() => {});
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.warn('grimmory', src, e);
        if (e.status === 401 && !grimmory.on) this.grimLogin();
        this.toast(e.status ? `${row.title}: ${e.message === 'import' ? e.status : e.message}` : e.message, 4200);
      }
    } finally {
      jobs.delete(src);
      mark();
    }
  }

  // ------------------------------------------------------------------ the account
  grimLogin() {
    const body = this.openPanel(
      'grimmory-in',
      'Grimmory',
      `<form id="grim-form"><div class="card">
        <input id="g-server" name="url" type="text" inputmode="url" placeholder="Address: books.example.com" aria-label="The server’s address" value="${esc(grimmory.server.replace(/^https:\/\//, ''))}" autocomplete="url" autocapitalize="off" autocorrect="off" spellcheck="false" required>
        <input id="g-user" name="username" type="text" placeholder="Name" aria-label="Name" value="${esc(grimmory.user)}" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" required>
        <input id="g-pass" name="password" type="password" placeholder="Password" aria-label="Password" autocomplete="current-password" required>
      </div>
      <p class="grim-said" id="g-said" role="alert" hidden></p>
      <button type="submit" class="btn main wide" id="g-go">Sign in</button></form>`,
    );
    const form = body.querySelector('form');
    const [server, user, pass, said, go] = ['g-server', 'g-user', 'g-pass', 'g-said', 'g-go'].map($);
    for (const f of [server, user, pass]) f.addEventListener('keydown', (e) => (e.stopPropagation(), e.key === 'Escape' && f.blur()));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      go.disabled = true;
      said.hidden = true;
      try {
        await grimmory.login(server.value, user.value.trim(), pass.value);
        this.app.grimmory.look(true);
        this.app.grimmoryShelves.fill();
        if (this.panelMode === 'grimmory-in') this.openGrimmory();
      } catch (err) {
        said.textContent = err.status === 0 && err.message === 'No connection' ? 'That address doesn’t answer' : err.message;
        said.hidden = false;
        go.disabled = false;
        if (err.status === 401) pass.select();
      }
    });
    (!server.value ? server : !user.value ? user : pass).focus({ preventScroll: true });
  }

  grimAccount() {
    if (!grimmory.on) return this.grimLogin();
    const body = this.openPanel(
      'grimmory-who',
      'Grimmory',
      `<section><div class="line"><span>${esc(grimmory.user)}</span><span class="quiet grim-host">${esc(hostOf(grimmory.server))}</span></div>
       <div class="line"><span id="g-state" aria-live="polite"></span><button type="button" class="ib" id="g-sync" aria-label="Sync now" title="Sync now">${ICON.reset}</button></div></section>
       <section class="grim-acts"><button type="button" class="btn main" id="g-books">Books</button><button type="button" class="btn" id="g-all">All on shelves</button><button type="button" class="btn" id="g-out">Sign out</button></section>`,
    );
    body.querySelector('#g-books').addEventListener('click', () => this.openGrimmory());
    body.querySelector('#g-all').addEventListener('click', () => (this.closePanel(), this.app.grimmoryShelves.fill(true)));
    body.querySelector('#g-sync').addEventListener('click', () => this.app.grimmory.look(true));
    body.querySelector('#g-out').addEventListener('click', () => {
      grimmory.logout();
      this.grimLogin();
    });
    this.grimState();
  }

  /** How the two stand to each other: shown while the account is open. */
  grimState() {
    const el = this.panelMode === 'grimmory-who' && $('g-state');
    if (!el) return;
    const s = this.app.grimmory;
    const wait = s.waiting;
    const toGo = wait ? `, ${wait === 1 ? '1 book' : `${wait} books`} to send` : '';
    el.textContent = { busy: 'Syncing', offline: `No connection${toGo}`, failed: `Couldn’t sync${toGo}`, out: 'Sign in again' }[s.state] || (s.last ? `Synced ${ago(s.last)}` : 'Not synced yet');
    $('g-sync').disabled = s.state === 'busy';
  }
}
