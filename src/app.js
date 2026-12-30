const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const win = window.__TAURI__.window.getCurrentWindow();
const $ = s => document.querySelector(s);
const VIDEO = /\.(mp4|webm|mov)$/i;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a.name, b.name);
const SORTS = {
  'date-desc': (a, b) => b.mtime - a.mtime || byName(b, a),
  'date-asc': (a, b) => a.mtime - b.mtime || byName(a, b),
  'name-desc': (a, b) => byName(b, a),
  'name-asc': byName,
};

// `all` is the sorted folder listing; `entries` is what the filter keeps, and what navigation and the strip walk.
// Both panes share the folder, the filter and the marks; each pane has its own file and zoom.
let dir = null, sep = '\\', all = [], entries = [], marks = new Set();
let sort = 'date-desc', filter = 'all', lock = false, dual = false, sync = false;
const FILTERS = { all: () => true, kept: e => !marks.has(e.name), marked: e => marks.has(e.name) };
const EMPTY = { all: 'No images or videos in this folder', kept: 'Every file is marked for deletion', marked: 'No file marked for deletion' };
let wfOn = false;


const fullPath = e => dir + sep + e.name;
const srcOf = e => convertFileSrc(fullPath(e)) + '?v=' + e.mtime;
const findName = name => entries.findIndex(e => e.name === name);

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 1600);
}

// ---------- panes ----------
function createPane(el, letter) {
  const p = { el, letter, msg: el.querySelector('.msg'), label: el.querySelector('.label'),
    idx: -1, last: null, media: null, pending: null, natural: [0, 0], view: { k: 1, x: 0, y: 0 }, fitted: true, preloaded: [] };

  el.addEventListener('wheel', e => {
    e.preventDefault();
    if (!p.media) return;
    const r = el.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top, v = p.view;
    const k = Math.min(64, Math.max(minK(p), v.k * Math.exp(-e.deltaY * 0.0015)));
    v.x = mx - (mx - v.x) * k / v.k;
    v.y = my - (my - v.y) * k / v.k;
    v.k = k;
    apply(p);
  }, { passive: false });

  let drag = null;
  el.addEventListener('pointerdown', e => {
    setActive(p);
    if (e.button !== 0 || !p.media) return;
    drag = { sx: e.clientX, sy: e.clientY, x: p.view.x, y: p.view.y };
    el.setPointerCapture(e.pointerId);
    el.classList.add('panning');
  });
  el.addEventListener('pointermove', e => {
    if (!drag) return;
    p.view.x = drag.x + e.clientX - drag.sx;
    p.view.y = drag.y + e.clientY - drag.sy;
    apply(p);
  });
  el.addEventListener('pointerup', () => { drag = null; el.classList.remove('panning'); });
  el.addEventListener('dblclick', () => p.fitted ? actualSize(p) : fit(p));

  const bar = p.bar = el.querySelector('.vbar'), seekBar = bar.querySelector('.vseek');
  for (const t of ['pointerdown', 'wheel', 'dblclick']) bar.addEventListener(t, e => e.stopPropagation());
  bar.addEventListener('pointerdown', () => setActive(p));
  bar.querySelector('.vplay').onclick = () => togglePlay(p);
  bar.querySelector('.vmute').onclick = () => { p.media.muted = !p.media.muted; };
  seekBar.oninput = () => seek(p, +seekBar.value);
  seekBar.onchange = () => seekBar.blur();
  return p;
}

const isVideo = p => p.media?.tagName === 'VIDEO';
const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function updateBar(p) {
  p.bar.hidden = !isVideo(p);
  if (p.bar.hidden) return;
  const v = p.media, seekBar = p.bar.querySelector('.vseek');
  p.bar.classList.toggle('paused', v.paused);
  p.bar.querySelector('.vplay').textContent = v.paused ? '' : '';
  p.bar.querySelector('.vmute').textContent = v.muted ? '' : '';
  seekBar.max = v.duration || 0;
  if (document.activeElement !== seekBar) seekBar.value = v.currentTime;
  p.bar.querySelector('.vtime').textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration || 0)}`;
}

// With sync on and a video in each pane, play, pause and seek drive both, and the other pane follows `src`'s clock.
const linked = p => sync && dual && isVideo(p) && isVideo(other(p));

function align(src) {
  const a = src.media, b = other(src).media;
  b.currentTime = Math.min(a.currentTime, b.duration || 0);
  if (a.paused) b.pause();
  else b.play();
}

function togglePlay(p) {
  if (p.media.paused) p.media.play();
  else p.media.pause();
  if (linked(p)) align(p);
}

function seek(p, t) {
  p.media.currentTime = t;
  if (linked(p)) align(p);
}

const panes = [createPane($('#paneA'), 'A'), createPane($('#paneB'), 'B')];
let active = panes[0];
const other = p => p === panes[0] ? panes[1] : panes[0];
const current = (p = active) => entries[p.idx];
const shownPanes = () => dual ? panes : [panes[0]];

function setActive(p) {
  if (p === active) return;
  active = p;
  updateInfo();
  wfBoxes.forEach((b, i) => b.classList.toggle('active', panes[i] === p));
}

function show(p, i, newFolder = false) {
  if (!entries.length) {
    p.idx = -1;
    p.media?.remove();
    p.media = p.pending = null;
    p.msg.textContent = dir ? EMPTY[filter] : 'Open a file (Ctrl+O) or drop one here';
    updateBar(p);
    return updateInfo();
  }
  p.idx = Math.min(Math.max(i, 0), entries.length - 1);
  const e = current(p), src = srcOf(e);
  p.last = e.name;
  updateInfo();
  if (wfOn && shownPanes().includes(p)) loadWorkflow(p);
  if (p.media?.dataset.src === src && !newFolder) return;
  const video = VIDEO.test(e.name);
  const el = video ? document.createElement('video') : new Image();
  el.className = 'media';
  el.draggable = false;
  el.dataset.src = src;
  p.pending = el;
  el.addEventListener(video ? 'loadedmetadata' : 'load', () => {
    if (p.pending !== el) return;
    p.pending = null;
    p.media?.remove();
    p.media = el;
    p.natural = video ? [el.videoWidth, el.videoHeight] : [el.naturalWidth, el.naturalHeight];
    p.msg.textContent = '';
    p.el.appendChild(el);
    updateDims();
    const o = other(p);
    if (sync && dual && o.media) syncTo(o, p);
    else if (lock && !p.fitted && !newFolder) apply(p, false);
    else fit(p, false);
    updateBar(p);
    if (!video) return;
    el.play().catch(() => { el.muted = true; el.play(); });
    if (linked(p)) align(o);
  });
  if (video) {
    for (const t of ['play', 'pause', 'volumechange', 'durationchange']) el.addEventListener(t, () => p.media === el && updateBar(p));
    el.addEventListener('timeupdate', () => {
      if (p.media !== el) return;
      updateBar(p);
      // The active pane's video is the clock; correct the other one when it drifts, and after a loop.
      const b = other(p).media;
      if (p === active && linked(p) && !b.seeking && el.currentTime < b.duration && Math.abs(b.currentTime - el.currentTime) > 0.15) align(p);
    });
  }
  el.addEventListener('error', () => {
    if (p.pending !== el) return;
    p.pending = null;
    p.media?.remove();
    p.media = null;
    p.msg.textContent = `Cannot display ${e.name}`;
    updateBar(p);
  });
  if (video) el.loop = true;
  el.src = src;
  p.preloaded = [p.idx - 1, p.idx + 1].map(j => entries[j]).filter(n => n && !VIDEO.test(n.name)).map(n => Object.assign(new Image(), { src: srcOf(n) }));
}

// Fit fills the pane, upscaling small images; zooming out still goes down to 100 % for those.
const fitK = p => Math.min(p.el.clientWidth / p.natural[0], p.el.clientHeight / p.natural[1]);
const minK = p => Math.min(fitK(p), 1);

// Keeps the image covering the pane on axes where it is larger, centered where it is smaller.
// With sync on, the other pane follows.
function apply(p, propagate = true) {
  if (!p.media) return;
  const W = p.el.clientWidth, H = p.el.clientHeight, [w, h] = p.natural, v = p.view;
  v.k = Math.max(v.k, minK(p));
  const axis = (pos, size, screen) => size <= screen ? (screen - size) / 2 : Math.min(0, Math.max(screen - size, pos));
  v.x = axis(v.x, w * v.k, W);
  v.y = axis(v.y, h * v.k, H);
  p.fitted = Math.abs(v.k - fitK(p)) < 1e-9;
  p.media.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
  p.media.classList.toggle('pixel', v.k >= 3 && !p.fitted);
  if (propagate && sync && dual) syncTo(p, other(p));
}
function fit(p, propagate = true) {
  if (!p.natural[0] || !p.natural[1]) return;
  p.view.k = fitK(p);
  apply(p, propagate);
}
function actualSize(p) {
  const [w, h] = p.natural;
  p.view = { k: 1, x: (p.el.clientWidth - w) / 2, y: (p.el.clientHeight - h) / 2 };
  apply(p);
}

// Copies the view of `src` to `dst`: same displayed width and same point at the pane center,
// so two images of different sizes (an upscale and its source) still line up.
function syncTo(src, dst) {
  if (!src.media || !dst.media) return;
  const s = src.view, [sw, sh] = src.natural, [dw, dh] = dst.natural;
  const fx = (src.el.clientWidth / 2 - s.x) / (s.k * sw), fy = (src.el.clientHeight / 2 - s.y) / (s.k * sh);
  const k = s.k * sw / dw;
  dst.view = { k, x: dst.el.clientWidth / 2 - fx * k * dw, y: dst.el.clientHeight / 2 - fy * k * dh };
  apply(dst, false);
}

function relayout() {
  for (const p of shownPanes()) p.fitted ? fit(p, false) : apply(p, false);
  const t = document.querySelector('.thumb.cur');
  if (stripOn && t) { stripJump = true; centerThumb(t); }
}
addEventListener('resize', relayout);

function toggleDual() {
  dual = !dual;
  document.body.classList.toggle('dual', dual);
  panes[1].el.hidden = !dual;
  $('#dualBtn').classList.toggle('on', dual);
  if (dual) show(panes[1], panes[0].idx, true);
  else {
    if (active === panes[1]) show(panes[0], panes[1].idx);
    setActive(panes[0]);
    panes[1].media?.remove();
    panes[1].media = panes[1].pending = null;
    panes[1].idx = -1;
  }
  relayout();
  updateInfo();
  if (wfOn) showWorkflows();
}

function toggleSync() {
  sync = !sync;
  $('#syncBtn').classList.toggle('on', sync);
  if (sync && dual) syncTo(active, other(active));
  if (linked(active)) align(active);
  toast(sync ? 'Zoom, position and playback synchronized' : 'Panes independent');
}

// ---------- folder ----------
async function openPath(path) {
  if (!await flushMarks()) return;
  let f;
  try { f = await invoke('open_path', { path }); }
  catch (e) { return toast(String(e)); }
  dir = f.dir;
  sep = dir.includes('\\') ? '\\' : '/';
  marks = new Set(f.marks);
  all = f.entries.sort(SORTS[sort]);
  // The kept filter applies to the new folder, unless it hides the file being opened.
  if (f.file && !FILTERS[filter]({ name: f.file })) filter = 'all';
  syncFilterButtons();
  entries = all.filter(FILTERS[filter]);
  renderStrip();
  const i = f.file ? Math.max(0, findName(f.file)) : 0;
  for (const p of shownPanes()) show(p, i, true);
}

// Re-filters and keeps each pane on its file; a pane whose file left the list shows the one taking its place.
// p.last remembers the file across a filter that left the pane empty.
function refilter() {
  const names = panes.map(p => current(p)?.name ?? p.last);
  entries = all.filter(FILTERS[filter]);
  renderStrip();
  for (const p of shownPanes()) {
    const k = findName(names[panes.indexOf(p)]);
    show(p, k >= 0 ? k : Math.min(p.idx, entries.length - 1));
  }
}

function syncFilterButtons() {
  document.querySelectorAll('#filters button').forEach(b => b.classList.toggle('on', b.dataset.filter === filter));
}
function setFilter(f) {
  filter = f;
  saveSettings();
  syncFilterButtons();
  refilter();
}

// Re-list after a change on disk. A pane on the newest file follows new outputs as they arrive.
async function refresh() {
  if (!dir) return;
  const list = await invoke('list_dir', { dir });
  const state = shownPanes().map(p => {
    const cur = current(p);
    return [p, cur?.name, !!cur && entries.every(e => e.mtime <= cur.mtime)];
  });
  all = list.sort(SORTS[sort]);
  const names = new Set(all.map(e => e.name));
  const before = marks.size;
  marks = new Set([...marks].filter(n => names.has(n)));
  if (marks.size !== before) saveMarks();
  entries = all.filter(FILTERS[filter]);
  renderStrip();
  for (const [p, name, newest] of state) {
    let i = findName(name);
    if (newest && entries.length) i = entries.reduce((b, e, j) => e.mtime > entries[b].mtime ? j : b, 0);
    show(p, i < 0 ? Math.min(p.idx, entries.length - 1) : i);
  }
}
let refreshTimer;
listen('dir-changed', () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 300); });

function setSort(s) {
  sort = s;
  saveSettings();
  all.sort(SORTS[sort]);
  refilter();
}

// ---------- marks ----------
function saveMarks() { invoke('set_marks', { dir, names: [...marks] }); }

function toggleMark() {
  const e = current();
  if (!e) return;
  marks.has(e.name) ? marks.delete(e.name) : marks.add(e.name);
  saveMarks();
  if (filter !== 'all') return refilter();
  thumbEls.get(e.name)?.classList.toggle('marked', marks.has(e.name));
  updateInfo();
}

// Ask before sending marked files to the Recycle Bin; false when the user cancels.
function flushMarks() {
  if (!marks.size) return Promise.resolve(true);
  $('#modalText').textContent = `${marks.size} file${marks.size > 1 ? 's' : ''} marked for deletion will be sent to the Recycle Bin.`;
  $('#modal').hidden = false;
  return new Promise(resolve => {
    const done = async ok => {
      $('#modal').hidden = true;
      $('#modalOk').onclick = $('#modalCancel').onclick = null;
      modalKey = null;
      if (ok) {
        try { await invoke('trash_marks', { dir, names: [...marks] }); marks.clear(); }
        catch (e) { toast(String(e)); ok = false; }
      }
      resolve(ok);
    };
    $('#modalOk').onclick = () => done(true);
    $('#modalCancel').onclick = () => done(false);
    modalKey = e => { if (e.key === 'Enter') done(true); else if (e.key === 'Escape') done(false); };
  });
}
let modalKey = null;

win.onCloseRequested(async e => {
  if (!marks.size) return;
  e.preventDefault();
  if (await flushMarks()) await win.destroy();
});

// ---------- info ----------
let markedThumbs = [];
// Empty until the active pane's file is loaded, so the size never belongs to the previous one.
function updateDims() {
  const e = current(), shown = e && active.media?.dataset.src === srcOf(e);
  $('#dims').textContent = shown ? active.natural.join(' × ') : '';
}
// ComfyUI does not save the generation time. A %date:yyyy-MM-dd hh-mm-ss% prefix holds the time the prompt was
// queued, and mtime the time the file was saved. Past a day, the file was surely modified since.
function tookOf(e) {
  const m = e.name.match(/(\d{4})-(\d\d)-(\d\d)[ _T-](\d\d)-(\d\d)-(\d\d)(?!\d)/);
  if (!m) return '';
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const t = Math.floor((e.mtime - new Date(y, mo - 1, d, h, mi, s)) / 1000);
  if (t < 1 || t >= 86400) return '';
  return '≈ ' + (t < 60 ? `${t} s` : t < 3600 ? `${Math.floor(t / 60)} min ${t % 60} s` : `${Math.floor(t / 3600)} h ${Math.floor(t % 3600 / 60)} min`);
}
function updateInfo() {
  const e = current();
  $('#name').textContent = e ? e.name : '';
  updateDims();
  $('#took').textContent = e ? tookOf(e) : '';
  $('#pos').textContent = e ? `${active.idx + 1} / ${entries.length}` : '';
  $('#markinfo').textContent = marks.size ? `🗑 ${marks.size} marked` : '';
  win.setTitle(e ? `${e.name} — ComfyUI Image Viewer` : 'ComfyUI Image Viewer');
  for (const p of panes) {
    const pe = current(p);
    p.el.classList.toggle('marked', !!pe && marks.has(pe.name));
    p.el.classList.toggle('active', p === active);
    p.label.textContent = pe ? `${p.letter} · ${pe.name}` : p.letter;
  }
  const counts = { all: all.length, kept: all.length - marks.size, marked: marks.size };
  document.querySelectorAll('#filters button').forEach(b => b.querySelector('b').textContent = counts[b.dataset.filter]);

  // Strip: the active pane's thumbnail is outlined; in dual view each pane's thumbnail gets its letter.
  for (const t of markedThumbs) { t.classList.remove('cur'); delete t.dataset.ab; }
  markedThumbs = [];
  for (const p of shownPanes()) {
    const pe = current(p), t = pe && thumbEls.get(pe.name);
    if (!t) continue;
    if (dual) t.dataset.ab = (t.dataset.ab || '') + p.letter;
    if (p === active) t.classList.add('cur');
    markedThumbs.push(t);
  }
  const t = e && thumbEls.get(e.name);
  if (stripOn && t) centerThumb(t);
}

// ---------- thumbnail strip ----------
// stripJump: the next centering is instant (opening, filter or strip toggle); arrow navigation glides.
let stripOn = false, thumbEls = new Map(), stripJump = true;

function centerThumb(t) {
  const thumbs = $('#thumbs');
  stopGlide();
  const x = t.offsetLeft - thumbs.offsetLeft + t.offsetWidth / 2;
  thumbs.scrollTo({ left: x - thumbs.clientWidth / 2, behavior: stripJump ? 'instant' : 'smooth' });
  stripJump = false;
}

// Rebuilds the strip in `entries` order, reusing the elements of files that did not change.
function renderStrip() {
  stripJump = true;
  markedThumbs = [];
  const old = thumbEls;
  thumbEls = new Map();
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    let t = old.get(e.name);
    if (!t || t.dataset.mtime != e.mtime) {
      t = document.createElement('div');
      t.className = 'thumb';
      t.dataset.name = e.name;
      t.dataset.mtime = e.mtime;
      t.title = e.name;
      const img = new Image();
      img.loading = 'lazy';
      img.draggable = false;
      img.src = convertFileSrc(fullPath(e), 'thumb') + '?v=' + e.mtime;
      img.onerror = () => img.remove();
      t.appendChild(img);
      if (VIDEO.test(e.name)) t.insertAdjacentHTML('beforeend', '<span class="ext">▶</span>');
    }
    t.classList.remove('cur');
    delete t.dataset.ab;
    t.classList.toggle('marked', marks.has(e.name));
    thumbEls.set(e.name, t);
    frag.appendChild(t);
  }
  $('#thumbs').replaceChildren(frag);
}

function toggleStrip() {
  stripOn = !stripOn;
  saveSettings();
  document.body.classList.toggle('strip', stripOn);
  $('#stripBtn').classList.toggle('on', stripOn);
  relayout();
  stripJump = true;
  updateInfo();
}

// Click: show in the active pane. Ctrl+click: show in the other pane (opening dual view).
function pickThumb(t, ctrl) {
  const i = findName(t.dataset.name);
  if (!ctrl) return show(active, i);
  if (!dual) toggleDual();
  show(other(active), i);
}

// The strip scrolls by dragging (with inertia) or the wheel. A drag never counts as a click on a thumbnail,
// and pressing during a glide only stops it.
let stripDrag = null, glide = 0;
const stopGlide = () => { cancelAnimationFrame(glide); glide = 0; };

function startGlide(v) {   // v in px/ms
  let last = performance.now();
  const step = now => {
    const dt = now - last;
    last = now;
    $('#thumbs').scrollLeft -= v * dt;
    v *= Math.pow(0.995, dt);   // friction: about 5 % speed lost every 10 ms
    glide = Math.abs(v) > 0.02 ? requestAnimationFrame(step) : 0;
  };
  glide = requestAnimationFrame(step);
}

$('#thumbs').addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  const stopped = !!glide;
  stopGlide();
  stripDrag = { x: e.clientX, left: $('#thumbs').scrollLeft, moved: stopped, samples: [[e.timeStamp, e.clientX]] };
});
$('#thumbs').addEventListener('pointermove', e => {
  if (!stripDrag) return;
  const dx = e.clientX - stripDrag.x;
  stripDrag.samples.push([e.timeStamp, e.clientX]);
  if (!stripDrag.moved && Math.abs(dx) < 4) return;
  if (!$('#thumbs').classList.contains('dragging')) {
    stripDrag.moved = true;
    $('#thumbs').setPointerCapture(e.pointerId);
    $('#thumbs').classList.add('dragging');
  }
  $('#thumbs').scrollLeft = stripDrag.left - dx;
});
$('#thumbs').addEventListener('pointerup', e => {
  if (!stripDrag) return;
  const { moved, samples } = stripDrag;
  stripDrag = null;
  $('#thumbs').classList.remove('dragging');
  if (moved) {
    // Release speed over the last ~80 ms of movement.
    const recent = samples.filter(([t]) => e.timeStamp - t < 80);
    const [t0, x0] = recent[0] || samples[samples.length - 1];
    const v = e.timeStamp > t0 ? (e.clientX - x0) / (e.timeStamp - t0) : 0;
    if (Math.abs(v) > 0.1) startGlide(v);
    return;
  }
  const t = e.target.closest('.thumb');
  if (t) pickThumb(t, e.ctrlKey);
});
$('#thumbs').addEventListener('wheel', e => {
  e.preventDefault();
  stopGlide();
  $('#thumbs').scrollLeft += e.deltaY + e.deltaX;
}, { passive: false });
$('#filters').addEventListener('click', e => {
  const b = e.target.closest('[data-filter]');
  if (b) { setFilter(b.dataset.filter); b.blur(); }
});

// ---------- workflow ----------
// One reader per pane. In dual view they are linked: they compare their workflows and move together.
const wfBoxes = [$('#wfA'), $('#wfB')], wfViews = [];
const wfView = i => wfViews[i] ??= WorkflowReader.createView(wfBoxes[i]);
wfBoxes[0].classList.add('active');

async function loadWorkflow(p) {
  const i = panes.indexOf(p), box = wfBoxes[i], e = current(p), path = e ? fullPath(e) : '';
  if (box.dataset.path === path) return;
  box.dataset.path = path;
  const r = path && await WorkflowReader.extract(new Uint8Array(await invoke('read_file', { path })));
  if (!wfOn || box.dataset.path !== path) return;
  if (!r && !dual) {
    closeWorkflow();
    return toast(`No workflow in ${e?.name ?? 'this pane'}`);
  }
  box.classList.toggle('empty', !r);
  box.querySelector('.wfmsg').textContent = r ? '' : `No workflow in ${e?.name ?? 'this pane'}`;
  if (r) wfView(i).open(r, e.name);
}
function showWorkflows() {
  wfOn = true;
  $('#wf').hidden = false;
  wfBoxes[1].hidden = !dual;
  $('#wfBtn').classList.add('on');
  if (dual) WorkflowReader.link(wfView(0), wfView(1));
  else if (wfViews[0]) WorkflowReader.link(wfViews[0], null);
  for (const p of shownPanes()) loadWorkflow(p);
}
function closeWorkflow() {
  wfOn = false;
  $('#wf').hidden = true;
  $('#wfBtn').classList.remove('on');
  for (const b of wfBoxes) b.dataset.path = '';
}
const toggleWorkflow = () => wfOn ? closeWorkflow() : current() && showWorkflows();
wfBoxes.forEach((b, i) => b.addEventListener('pointerdown', () => dual && setActive(panes[i]), true));

// ---------- input ----------
async function pickFile() {
  const p = await invoke('pick_file');
  if (p) openPath(p);
}

async function toggleFullscreen() {
  const fs = !await win.isFullscreen();
  await win.setFullscreen(fs);
  document.body.classList.toggle('fs', fs);
  setTimeout(relayout, 50);
}

function toggleLock() {
  lock = !lock;
  $('#lockBtn').classList.toggle('on', lock);
  toast(lock ? 'Zoom locked' : 'Zoom unlocked');
}

addEventListener('keydown', e => {
  if (modalKey) return modalKey(e);
  if (e.target.closest?.('input, select, textarea')) return;
  if (wfOn && wfViews[panes.indexOf(active)]?.handleKey(e)) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key, media = active.media;
  if (e.ctrlKey && key === 'o') pickFile();
  else if (key === 'ArrowRight') show(active, active.idx + 1);
  else if (key === 'ArrowLeft') show(active, active.idx - 1);
  else if (key === 'PageDown') show(active, active.idx + 10);
  else if (key === 'PageUp') show(active, active.idx - 10);
  else if (key === 'Home') show(active, 0);
  else if (key === 'End') show(active, entries.length - 1);
  else if (key === 'Tab' && dual) setActive(other(active));
  else if (key === 'Delete') toggleMark();
  else if (key === 'w') toggleWorkflow();
  else if (key === 't') toggleStrip();
  else if (key === 'f') {
    const names = Object.keys(FILTERS);
    setFilter(names[(names.indexOf(filter) + 1) % names.length]);
    toast({ all: 'All files', kept: 'Kept files', marked: 'Marked files' }[filter]);
  }
  else if (key === 'd') toggleDual();
  else if (key === 's') toggleSync();
  else if (key === 'Escape' && wfOn) closeWorkflow();
  else if (key === 'Escape' && document.body.classList.contains('fs')) toggleFullscreen();
  else if (key === 'Escape') win.close();
  else if (key === 'F11') toggleFullscreen();
  else if (wfOn) return;
  else if (key === '0') fit(active);
  else if (key === '1') actualSize(active);
  else if (key === 'l') toggleLock();
  else if (key === ' ' && isVideo(active)) togglePlay(active);
  else if (key === 'm' && isVideo(active)) media.muted = !media.muted;
  else return;
  e.preventDefault();
});

$('#lockBtn').onclick = toggleLock;
$('#dualBtn').onclick = toggleDual;
$('#syncBtn').onclick = toggleSync;
$('#minBtn').onclick = () => win.minimize();
$('#maxBtn').onclick = () => win.toggleMaximize();
$('#closeBtn').onclick = () => win.close();
const syncMaxButton = async () => {
  const max = await win.isMaximized();
  $('#maxBtn').innerHTML = max ? '&#xE923;' : '&#xE922;';
  $('#maxBtn').title = max ? 'Restore' : 'Maximize';
};
win.onResized(syncMaxButton);
syncMaxButton();
$('#wfBtn').onclick = toggleWorkflow;
$('#stripBtn').onclick = toggleStrip;
$('#sort').onchange = e => { setSort(e.target.value); e.target.blur(); };
// Keep keyboard shortcuts working after a toolbar click.
document.querySelectorAll('#bar button').forEach(b => b.addEventListener('click', () => b.blur()));

listen('tauri://drag-drop', e => { if (e.payload.paths?.length) openPath(e.payload.paths[0]); });

// ---------- updates ----------
// Checked once at startup; failures (offline, no release yet) stay silent.
invoke('check_update').then(version => {
  if (!version) return;
  $('#updateBtn').textContent = `Update to v${version}`;
  $('#updateBtn').hidden = false;
}).catch(() => {});
$('#updateBtn').onclick = async () => {
  if (!await flushMarks()) return;
  $('#updateBtn').disabled = true;
  $('#updateBtn').textContent = 'Downloading update…';
  try { await invoke('install_update'); }
  catch (e) {
    toast(String(e));
    $('#updateBtn').hidden = true;
  }
};

const saveSettings = () => invoke('save_settings', { settings: { sort, filter, strip: stripOn } });

(async () => {
  const s = await invoke('load_settings') ?? {};
  if (SORTS[s.sort]) sort = s.sort;
  if (FILTERS[s.filter]) filter = s.filter;
  stripOn = !!s.strip;
  $('#sort').value = sort;
  syncFilterButtons();
  document.body.classList.toggle('strip', stripOn);
  $('#stripBtn').classList.toggle('on', stripOn);
  const p = await invoke('startup_path');
  p ? openPath(p) : show(panes[0], 0);
})();
