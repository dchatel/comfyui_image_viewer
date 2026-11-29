const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const win = window.__TAURI__.window.getCurrentWindow();
const $ = s => document.querySelector(s);
const stage = $('#stage'), msg = $('#msg');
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
let dir = null, sep = '\\', all = [], entries = [], idx = -1, marks = new Set();
let sort = 'date-desc', filter = 'all', lock = false;
const FILTERS = { all: () => true, kept: e => !marks.has(e.name), marked: e => marks.has(e.name) };
const EMPTY = { all: 'No images or videos in this folder', kept: 'Every file is marked for deletion', marked: 'No file marked for deletion' };
let media = null, pending = null, natural = [0, 0], preloaded = [];
let view = { k: 1, x: 0, y: 0 }, fitted = true;
let reader = null, wfPath = null;

try { sort = localStorage.getItem('sort') || sort; } catch {}
$('#sort').value = sort;

const fullPath = e => dir + sep + e.name;
const srcOf = e => convertFileSrc(fullPath(e)) + '?v=' + e.mtime;
const current = () => entries[idx];

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 1600);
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
  setFilter('all', false);
  const i = f.file ? entries.findIndex(e => e.name === f.file) : 0;
  show(Math.max(0, i), true);
}

function applyFilter() {
  entries = all.filter(FILTERS[filter]);
  renderStrip();
}
function setFilter(f, keep = true) {
  filter = f;
  document.querySelectorAll('#filters button').forEach(b => b.classList.toggle('on', b.dataset.filter === f));
  const cur = current();
  applyFilter();
  if (keep) show(Math.max(0, entries.indexOf(cur)));
}

// Re-list after a change on disk. Staying on the newest file follows new outputs as they arrive.
async function refresh() {
  if (!dir) return;
  const list = await invoke('list_dir', { dir });
  const cur = current();
  const newest = cur && entries.every(e => e.mtime <= cur.mtime);
  all = list.sort(SORTS[sort]);
  const names = new Set(all.map(e => e.name));
  const before = marks.size;
  marks = new Set([...marks].filter(n => names.has(n)));
  if (marks.size !== before) saveMarks();
  applyFilter();
  let i = cur ? entries.findIndex(e => e.name === cur.name) : 0;
  if (newest && entries.length) i = entries.reduce((b, e, j) => e.mtime > entries[b].mtime ? j : b, 0);
  show(i < 0 ? Math.min(idx, entries.length - 1) : i);
}
let refreshTimer;
listen('dir-changed', () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 300); });

function setSort(s) {
  sort = s;
  try { localStorage.setItem('sort', s); } catch {}
  const cur = current();
  all.sort(SORTS[sort]);
  applyFilter();
  if (cur) show(entries.indexOf(cur));
}

// ---------- marks ----------
function saveMarks() { invoke('set_marks', { dir, names: [...marks] }); }

function toggleMark() {
  const e = current();
  if (!e) return;
  marks.has(e.name) ? marks.delete(e.name) : marks.add(e.name);
  saveMarks();
  if (filter === 'all') {
    thumbEls.get(e.name)?.classList.toggle('marked', marks.has(e.name));
    return updateInfo();
  }
  // The file leaves the filtered list: show the one that takes its place.
  const i = idx;
  applyFilter();
  show(Math.min(i, entries.length - 1));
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

// ---------- display ----------
function show(i, newFolder = false) {
  if (!entries.length) {
    idx = -1;
    stage.querySelector('.media')?.remove();
    media = pending = null;
    msg.textContent = dir ? EMPTY[filter] : 'Open a file (Ctrl+O) or drop one here';
    return updateInfo();
  }
  idx = Math.min(Math.max(i, 0), entries.length - 1);
  const e = current(), src = srcOf(e);
  updateInfo();
  if (wfPath && wfPath !== fullPath(e)) loadWorkflow();
  if (media?.dataset.src === src && !newFolder) return;
  const video = VIDEO.test(e.name);
  const el = video ? document.createElement('video') : new Image();
  el.className = 'media';
  el.draggable = false;
  el.dataset.src = src;
  pending = el;
  el.addEventListener(video ? 'loadedmetadata' : 'load', () => {
    if (pending !== el) return;
    pending = null;
    media?.remove();
    media = el;
    natural = video ? [el.videoWidth, el.videoHeight] : [el.naturalWidth, el.naturalHeight];
    msg.textContent = '';
    stage.appendChild(el);
    lock && !fitted && !newFolder ? apply() : fit();
    if (video) el.play().catch(() => { el.muted = true; el.play(); });
  });
  el.addEventListener('error', () => {
    if (pending !== el) return;
    pending = null;
    media?.remove();
    media = null;
    msg.textContent = `Cannot display ${e.name}`;
  });
  if (video) el.loop = true;
  el.src = src;
  preloaded = [idx - 1, idx + 1].map(j => entries[j]).filter(n => n && !VIDEO.test(n.name)).map(n => Object.assign(new Image(), { src: srcOf(n) }));
}

function updateInfo() {
  const e = current();
  $('#name').textContent = e ? e.name : '';
  $('#pos').textContent = e ? `${idx + 1} / ${entries.length}` : '';
  $('#markinfo').textContent = marks.size ? `🗑 ${marks.size} marked` : '';
  stage.classList.toggle('marked', !!e && marks.has(e.name));
  win.setTitle(e ? `${e.name} — ComfyUI Image Viewer` : 'ComfyUI Image Viewer');
  const counts = { all: all.length, kept: all.length - marks.size, marked: marks.size };
  document.querySelectorAll('#filters button').forEach(b => b.querySelector('b').textContent = counts[b.dataset.filter]);
  document.querySelector('.thumb.cur')?.classList.remove('cur');
  const t = e && thumbEls.get(e.name);
  t?.classList.add('cur');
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
try { stripOn = localStorage.getItem('strip') === '1'; } catch {}

// Rebuilds the strip in `entries` order, reusing the elements of files that did not change.
function renderStrip() {
  stripJump = true;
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
    t.classList.toggle('marked', marks.has(e.name));
    thumbEls.set(e.name, t);
    frag.appendChild(t);
  }
  $('#thumbs').replaceChildren(frag);
}

function toggleStrip() {
  stripOn = !stripOn;
  try { localStorage.setItem('strip', stripOn ? '1' : '0'); } catch {}
  document.body.classList.toggle('strip', stripOn);
  $('#stripBtn').classList.toggle('on', stripOn);
  fitted ? fit() : apply();
  stripJump = true;
  updateInfo();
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
  if (t) show(entries.findIndex(n => n.name === t.dataset.name));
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
document.body.classList.toggle('strip', stripOn);
$('#stripBtn').classList.toggle('on', stripOn);

// Smallest zoom: the whole image on screen, never upscaled.
const minK = () => Math.min(stage.clientWidth / natural[0], stage.clientHeight / natural[1], 1);

// Keeps the image covering the screen on axes where it is larger, centered where it is smaller.
function apply() {
  if (!media) return;
  const W = stage.clientWidth, H = stage.clientHeight, [w, h] = natural;
  view.k = Math.max(view.k, minK());
  const axis = (pos, size, screen) => size <= screen ? (screen - size) / 2 : Math.min(0, Math.max(screen - size, pos));
  view.x = axis(view.x, w * view.k, W);
  view.y = axis(view.y, h * view.k, H);
  fitted = view.k <= minK() + 1e-9;
  media.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
  media.classList.toggle('pixel', view.k >= 3);
}
function fit() {
  if (!natural[0] || !natural[1]) return;
  view.k = 0;
  apply();
}
function actualSize() {
  const [w, h] = natural;
  view = { k: 1, x: (stage.clientWidth - w) / 2, y: (stage.clientHeight - h) / 2 };
  apply();
}
addEventListener('resize', () => {
  fitted ? fit() : apply();
  const t = document.querySelector('.thumb.cur');
  if (stripOn && t) { stripJump = true; centerThumb(t); }
});

stage.addEventListener('wheel', e => {
  e.preventDefault();
  if (!media) return;
  const r = stage.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const k = Math.min(64, Math.max(minK(), view.k * Math.exp(-e.deltaY * 0.0015)));
  view.x = mx - (mx - view.x) * k / view.k;
  view.y = my - (my - view.y) * k / view.k;
  view.k = k;
  apply();
}, { passive: false });

let drag = null;
stage.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !media) return;
  drag = { sx: e.clientX, sy: e.clientY, x: view.x, y: view.y };
  stage.setPointerCapture(e.pointerId);
  stage.classList.add('panning');
});
stage.addEventListener('pointermove', e => {
  if (!drag) return;
  view.x = drag.x + e.clientX - drag.sx;
  view.y = drag.y + e.clientY - drag.sy;
  apply();
});
stage.addEventListener('pointerup', () => { drag = null; stage.classList.remove('panning'); });
stage.addEventListener('dblclick', () => fitted ? actualSize() : fit());

// ---------- workflow ----------
async function loadWorkflow() {
  const e = current();
  wfPath = fullPath(e);
  const r = await WorkflowReader.extract(new Uint8Array(await invoke('read_file', { path: wfPath })));
  if (wfPath !== fullPath(current())) return;
  if (!r) {
    closeWorkflow();
    return toast(`No workflow in ${e.name}`);
  }
  reader ??= WorkflowReader.createView($('#wf'));
  $('#wf').hidden = false;
  $('#wfBtn').classList.add('on');
  reader.open(r, e.name);
}
function closeWorkflow() {
  wfPath = null;
  $('#wf').hidden = true;
  $('#wfBtn').classList.remove('on');
}
const toggleWorkflow = () => wfPath ? closeWorkflow() : current() && loadWorkflow();

// ---------- input ----------
async function pickFile() {
  const p = await invoke('pick_file');
  if (p) openPath(p);
}

async function toggleFullscreen() {
  const fs = !await win.isFullscreen();
  await win.setFullscreen(fs);
  document.body.classList.toggle('fs', fs);
  if (fitted) setTimeout(fit, 50);
}

addEventListener('keydown', e => {
  if (modalKey) return modalKey(e);
  if (e.target.closest?.('input, select, textarea')) return;
  if (wfPath && reader.handleKey(e)) return;
  if (e.ctrlKey && e.key === 'o') pickFile();
  else if (e.key === 'ArrowRight') show(idx + 1);
  else if (e.key === 'ArrowLeft') show(idx - 1);
  else if (e.key === 'PageDown') show(idx + 10);
  else if (e.key === 'PageUp') show(idx - 10);
  else if (e.key === 'Home') show(0);
  else if (e.key === 'End') show(entries.length - 1);
  else if (e.key === 'Delete') toggleMark();
  else if (e.key === 'w' || e.key === 'W') toggleWorkflow();
  else if (e.key === 't' || e.key === 'T') toggleStrip();
  else if (e.key === 'Escape' && wfPath) closeWorkflow();
  else if (e.key === 'Escape' && document.body.classList.contains('fs')) toggleFullscreen();
  else if (e.key === 'F11') toggleFullscreen();
  else if (wfPath) return;
  else if (e.key === '0') fit();
  else if (e.key === '1') actualSize();
  else if (e.key === 'l' || e.key === 'L') toggleLock();
  else if (e.key === ' ' && media?.tagName === 'VIDEO') media.paused ? media.play() : media.pause();
  else if ((e.key === 'm' || e.key === 'M') && media?.tagName === 'VIDEO') media.muted = !media.muted;
  else return;
  e.preventDefault();
});

function toggleLock() {
  lock = !lock;
  $('#lockBtn').classList.toggle('on', lock);
  toast(lock ? 'Zoom locked' : 'Zoom unlocked');
}
$('#lockBtn').onclick = toggleLock;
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

(async () => {
  const p = await invoke('startup_path');
  p ? openPath(p) : show(0);
})();
