/* SafetyVision frontend — talks to the FastAPI backend.
   Boxes are drawn client-side on a canvas, so sliders / class toggles react instantly. */
(() => {
'use strict';

// ------------------------------------------------------------------ config
const API = new URLSearchParams(location.search).get('api')
  || (location.protocol === 'file:' ? 'http://localhost:8000' : '');
const LIVE_MAX_SIDE = 800;            // frames are downscaled to this before upload
const IMAGE_SERVER_CONF = 0.05;       // image mode: fetch low, filter client-side
const $ = (s) => document.querySelector(s);

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

// ------------------------------------------------------------------ state
const DEFAULTS = { conf: 0.5, iou: 0.45, fps: 5, showLabels: true, showConf: true, thick: 3, labelSize: 0.6, sound: false };
const S = { ...DEFAULTS, ...store.get('sv.settings', {}) };

let mode = 'image';
let classes = {};                       // id -> {id,name,color,visible,violation}
let classPrefs = store.get('sv.classes', {});   // name -> {visible, violation}
let current = { dets: [], srcW: 1, srcH: 1, ms: null };   // raw detections for current frame
let imageFile = null;
let objectUrl = null;
let natW = 0, natH = 0;                 // native media size (canvas resolution)

let loopActive = false, busy = false, lastSent = 0, failures = 0, stream = null;
let session = freshSession();
let prevViol = new Set();
const lastLogged = {};

function freshSession() { return { frames: 0, violFrames: 0, log: [] }; }

// ------------------------------------------------------------------ elements
const E = {
  status: $('#status'), statusText: $('#statusText'),
  stage: $('#stage'), dropzone: $('#dropzone'), dzTitle: $('#dzTitle'), dzSub: $('#dzSub'),
  wrap: $('#mediaWrap'), img: $('#imgEl'), video: $('#videoEl'), cv: $('#overlay'),
  liveChip: $('#liveChip'), liveChipText: $('#liveChipText'), busy: $('#busy'),
  file: $('#fileInput'), pick: $('#pickBtn'), cam: $('#camBtn'), snap: $('#snapBtn'), json: $('#jsonBtn'), render: $('#renderBtn'),
  banner: $('#banner'), bIcon: $('#bannerIcon'), bTitle: $('#bannerTitle'), bSub: $('#bannerSub'),
  mTotal: $('#mTotal'), mViol: $('#mViol'), mConf: $('#mConf'), mMs: $('#mMs'),
  breakdown: $('#breakdown'), table: $('#detTable tbody'), classList: $('#classList'),
  sessionPanel: $('#sessionPanel'), sFrames: $('#sFrames'), sViol: $('#sViolFrames'), sComp: $('#sCompliance'), log: $('#eventLog'),
  renderPanel: $('#renderPanel'), renderBody: $('#renderBody'),
  sidebar: $('#sidebar'), toasts: $('#toasts'),
};

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const fmtTime = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  E.toasts.appendChild(t);
  setTimeout(() => t.remove(), isErr ? 6000 : 3500);
}

function defaultIsViolation(name) {
  return /^(no|non|without|missing)([\s_\-]|$)/i.test(name) || /^no(?=[A-Z])/.test(name);
}

// ------------------------------------------------------------------ settings UI
const sliders = {
  conf: (v) => (+v).toFixed(2), iou: (v) => (+v).toFixed(2), fps: (v) => `${v} fps`,
  thick: (v) => `${v}px`, labelSize: (v) => (+v).toFixed(1),
};
const checks = ['showLabels', 'showConf', 'sound'];

const reRequestImage = debounce(() => { if (mode === 'image' && imageFile) detectImage(); }, 350);

function initSettings() {
  for (const [id, fmt] of Object.entries(sliders)) {
    const el = $('#' + id), out = $('#' + id + 'Out');
    el.value = S[id]; out.textContent = fmt(S[id]);
    el.addEventListener('input', () => {
      S[id] = +el.value; out.textContent = fmt(el.value); store.set('sv.settings', S);
      if (id === 'iou') reRequestImage(); else render();
    });
  }
  for (const id of checks) {
    const el = $('#' + id); el.checked = S[id];
    el.addEventListener('change', () => { S[id] = el.checked; store.set('sv.settings', S); render(); });
  }
  $('#clsAll').onclick = () => { Object.values(classes).forEach((c) => (c.visible = true)); saveClasses(); renderClassList(); render(); };
  $('#clsViol').onclick = () => { Object.values(classes).forEach((c) => (c.visible = c.violation)); saveClasses(); renderClassList(); render(); };
  $('#menuBtn').onclick = () => E.sidebar.classList.toggle('open');
  E.stage.addEventListener('click', () => E.sidebar.classList.remove('open'));
}

// ------------------------------------------------------------------ model / classes
const SAFE_COLORS = ['#30d158', '#5ac8fa', '#64a0ff', '#bf5af2', '#ffd60a', '#40e0d0', '#a2e24a', '#ff9ff3'];
const VIOL_COLORS = ['#ff453a', '#ff6b3d', '#ff3d7f', '#ff8a00', '#e8384f', '#ff5e5e'];

function buildClasses(names) {
  let si = 0, vi = 0;
  classes = {};
  for (const [id, name] of Object.entries(names)) {
    const pref = classPrefs[name] || {};
    const violation = pref.violation ?? defaultIsViolation(name);
    classes[id] = {
      id: +id, name, violation,
      visible: pref.visible ?? true,
      color: violation ? VIOL_COLORS[vi++ % VIOL_COLORS.length] : SAFE_COLORS[si++ % SAFE_COLORS.length],
    };
  }
  renderClassList();
}

function saveClasses() {
  for (const c of Object.values(classes)) classPrefs[c.name] = { visible: c.visible, violation: c.violation };
  store.set('sv.classes', classPrefs);
}

function recolor() {
  let si = 0, vi = 0;
  for (const c of Object.values(classes)) c.color = c.violation ? VIOL_COLORS[vi++ % VIOL_COLORS.length] : SAFE_COLORS[si++ % SAFE_COLORS.length];
}

function renderClassList() {
  const items = Object.values(classes);
  if (!items.length) { E.classList.innerHTML = '<li class="muted">Waiting for model…</li>'; return; }
  E.classList.innerHTML = items.map((c) => `
    <li data-id="${c.id}">
      <span class="swatch" style="background:${c.color}"></span>
      <span class="cname ${c.visible ? '' : 'off'}">${esc(c.name)}</span>
      <button class="icon-toggle ${c.visible ? 'on' : ''}" data-act="vis" title="Show / hide" aria-label="Toggle visibility of ${esc(c.name)}">👁</button>
      <button class="icon-toggle warn ${c.violation ? 'on' : ''}" data-act="viol" title="Treat as violation" aria-label="Toggle violation for ${esc(c.name)}">⚠</button>
    </li>`).join('');
}

E.classList.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]'); if (!btn) return;
  const c = classes[btn.closest('li').dataset.id];
  if (btn.dataset.act === 'vis') c.visible = !c.visible; else { c.violation = !c.violation; recolor(); }
  saveClasses(); renderClassList(); render();
});

// ------------------------------------------------------------------ API status
async function pollHealth() {
  try {
    const r = await fetch(`${API}/health`, { cache: 'no-store' });
    const h = await r.json();
    if (h.model_loaded) {
      E.status.className = 'status ok';
      const n = Object.keys(h.classes).length;
      E.statusText.textContent = `Model ready · ${n} classes`;
      if (!Object.keys(classes).length || Object.keys(classes).length !== n) { buildClasses(h.classes); render(); }
    } else {
      E.status.className = 'status err';
      E.statusText.textContent = 'API up, model not loaded';
    }
  } catch {
    E.status.className = 'status err';
    E.statusText.textContent = 'API offline — start the backend';
  }
}

// ------------------------------------------------------------------ mode switching
const MODE_TEXT = {
  image: ['Drop an image here', 'or click to browse · you can also paste from clipboard (Ctrl+V)', 'image/*'],
  video: ['Drop a video here', 'mp4 · mov · avi — detection runs live while it plays', 'video/*'],
  webcam: ['Webcam is off', 'Press “Start camera” to begin live detection', ''],
};

function setMode(m) {
  mode = m;
  stopLive(true);
  clearStage();
  document.querySelectorAll('.tab[data-mode]').forEach((t) => t.classList.toggle('active', t.dataset.mode === m));
  document.querySelectorAll('[data-modes]').forEach((b) => (b.hidden = !b.dataset.modes.split(' ').includes(m)));
  const [title, sub, accept] = MODE_TEXT[m];
  E.dzTitle.textContent = title; E.dzSub.textContent = sub; E.file.accept = accept;
  E.dropzone.classList.toggle('static', m === 'webcam');
  E.sessionPanel.hidden = m === 'image';
  E.renderPanel.hidden = true;
  E.cam.textContent = 'Start camera'; E.cam.classList.remove('danger'); E.cam.classList.add('primary');
}
document.querySelectorAll('.tab[data-mode]').forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)));

function clearStage() {
  imageFile = null;
  current = { dets: [], srcW: 1, srcH: 1, ms: null };
  session = freshSession(); prevViol = new Set(); natW = natH = 0;
  if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
  E.img.hidden = true; E.img.removeAttribute('src');
  E.video.hidden = true; E.video.removeAttribute('src'); E.video.srcObject = null; E.video.controls = false;
  E.wrap.hidden = true; E.dropzone.hidden = false; E.liveChip.hidden = true;
  E.snap.disabled = E.json.disabled = E.render.disabled = true;
  render();
}

function showMedia(w, h) {
  natW = w; natH = h;
  E.wrap.style.setProperty('--ar', w / h);
  E.cv.width = w; E.cv.height = h;
  E.dropzone.hidden = true; E.wrap.hidden = false;
}

// ------------------------------------------------------------------ file input
E.dropzone.addEventListener('click', () => { if (mode !== 'webcam') E.file.click(); });
E.dropzone.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && mode !== 'webcam') { e.preventDefault(); E.file.click(); } });
E.pick.addEventListener('click', () => E.file.click());
E.file.addEventListener('change', () => { if (E.file.files[0]) handleFile(E.file.files[0]); E.file.value = ''; });

['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if (mode !== 'webcam') E.dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); E.dropzone.classList.remove('drag'); }));
document.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) handleFile(f); });
document.addEventListener('paste', (e) => {
  const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
  if (f) handleFile(f);
});

function handleFile(file) {
  if (file.type.startsWith('image/')) { if (mode !== 'image') setMode('image'); loadImage(file); }
  else if (file.type.startsWith('video/')) { if (mode !== 'video') setMode('video'); loadVideo(file); }
  else toast('Unsupported file type. Use an image or video.', true);
}

// ------------------------------------------------------------------ IMAGE mode
function loadImage(file) {
  clearStage(); stopLive(true);
  imageFile = file;
  objectUrl = URL.createObjectURL(file);
  E.img.onload = () => {
    showMedia(E.img.naturalWidth, E.img.naturalHeight);
    E.img.hidden = false;
    detectImage();
  };
  E.img.onerror = () => toast('Could not read that image.', true);
  E.img.src = objectUrl;
}

async function detectImage() {
  if (!imageFile) return;
  E.busy.hidden = false;
  try {
    const fd = new FormData(); fd.append('file', imageFile);
    const r = await fetch(`${API}/predict/image?conf=${IMAGE_SERVER_CONF}&iou=${S.iou}`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
    const j = await r.json();
    current = { dets: j.detections, srcW: j.width, srcH: j.height, ms: j.inference_ms };
    E.snap.disabled = E.json.disabled = false;
    render();
  } catch (err) {
    toast(`Detection failed: ${err.message}`, true);
  } finally { E.busy.hidden = true; }
}

// ------------------------------------------------------------------ VIDEO mode
function loadVideo(file) {
  clearStage(); stopLive(true);
  objectUrl = URL.createObjectURL(file);
  imageFile = file;                       // kept for "render on server"
  E.video.muted = true; E.video.controls = true;
  E.video.onloadedmetadata = () => {
    showMedia(E.video.videoWidth, E.video.videoHeight);
    E.video.hidden = false;
    E.render.disabled = false;
    toast('Video loaded — press play to start detection.');
  };
  E.video.onerror = () => toast('Browser cannot play this video format.', true);
  E.video.src = objectUrl;
}

// ------------------------------------------------------------------ WEBCAM mode
E.cam.addEventListener('click', async () => {
  if (stream) { setMode('webcam'); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (err) {
    toast(`Camera error: ${err.message}. (Needs HTTPS or localhost + permission.)`, true); return;
  }
  clearStage();
  E.video.srcObject = stream; E.video.controls = false; E.video.muted = true;
  E.video.onloadedmetadata = async () => {
    showMedia(E.video.videoWidth, E.video.videoHeight);
    E.video.hidden = false; await E.video.play();
  };
  E.cam.textContent = 'Stop camera'; E.cam.classList.replace('primary', 'danger');
});

// ------------------------------------------------------------------ live loop (video + webcam)
E.video.addEventListener('play', () => { if (!loopActive) startLoop(); });
E.video.addEventListener('pause', stopLoop);
E.video.addEventListener('ended', () => { stopLoop(); toast('Video finished.'); });
E.video.addEventListener('seeked', () => { if (mode === 'video' && E.video.paused) grabAndDetect(); });

function startLoop() {
  loopActive = true; failures = 0;
  E.liveChip.hidden = false; E.liveChipText.textContent = mode === 'webcam' ? 'LIVE' : 'ANALYSING';
  E.snap.disabled = E.json.disabled = false;
  requestAnimationFrame(tick);
}
function stopLoop() { loopActive = false; E.liveChip.hidden = true; }

function tick(now) {
  if (!loopActive) return;
  if (!busy && now - lastSent >= 1000 / S.fps && E.video.readyState >= 2) { lastSent = now; grabAndDetect(); }
  requestAnimationFrame(tick);
}

const grab = document.createElement('canvas');
async function grabAndDetect() {
  if (busy) return;
  busy = true;
  try {
    const vw = E.video.videoWidth, vh = E.video.videoHeight; if (!vw) return;
    const k = Math.min(1, LIVE_MAX_SIDE / Math.max(vw, vh));
    grab.width = Math.round(vw * k); grab.height = Math.round(vh * k);
    grab.getContext('2d').drawImage(E.video, 0, 0, grab.width, grab.height);
    const blob = await new Promise((res) => grab.toBlob(res, 'image/jpeg', 0.8));
    const fd = new FormData(); fd.append('file', blob, 'frame.jpg');
    const r = await fetch(`${API}/predict/frame?conf=${S.conf}&iou=${S.iou}`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    current = { dets: j.detections, srcW: j.width, srcH: j.height, ms: j.inference_ms };
    failures = 0;
    updateSession();
    render();
  } catch (err) {
    if (++failures >= 3) { stopLoop(); E.video.pause?.(); toast(`Live detection stopped: ${err.message}`, true); }
  } finally { busy = false; }
}

function stopLive(killStream) {
  stopLoop();
  if (killStream && stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  try { E.video.pause(); } catch { /* noop */ }
}

// ------------------------------------------------------------------ session stats / alerts
let lastBeep = 0;
function beep() {
  if (!S.sound || performance.now() - lastBeep < 2000) return;
  lastBeep = performance.now();
  try {
    const ac = beep.ac ||= new (window.AudioContext || window.webkitAudioContext)();
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'square'; o.frequency.value = 880; g.gain.value = 0.06;
    o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.18);
  } catch { /* audio blocked */ }
}

function updateSession() {
  const dets = visibleDets();
  const viol = dets.filter((d) => classes[d.class_id]?.violation);
  session.frames++;
  if (viol.length) session.violFrames++;
  const names = new Set(viol.map((d) => d.class_name));
  const stamp = mode === 'video' ? fmtTime(E.video.currentTime) : new Date().toLocaleTimeString();
  const now = Date.now();
  for (const n of names) {
    if (!prevViol.has(n) && now - (lastLogged[n] || 0) > 3000) {
      lastLogged[n] = now;
      const top = Math.max(...viol.filter((d) => d.class_name === n).map((d) => d.confidence));
      session.log.unshift({ t: stamp, n, c: top });
      session.log.length = Math.min(session.log.length, 60);
      beep();
    }
  }
  prevViol = names;
}
$('#resetSession').onclick = () => { session = freshSession(); prevViol = new Set(); renderSession(); };

function renderSession() {
  E.sFrames.textContent = session.frames;
  E.sViol.textContent = session.violFrames;
  E.sComp.textContent = session.frames ? `${Math.round((1 - session.violFrames / session.frames) * 100)}%` : '—';
  E.log.innerHTML = session.log.length
    ? session.log.map((l) => `<li><time>${esc(l.t)}</time><span class="v">${esc(l.n)}</span><span class="muted">${(l.c * 100).toFixed(0)}%</span></li>`).join('')
    : '<li class="muted">No violations logged.</li>';
}

// ------------------------------------------------------------------ rendering
function visibleDets() {
  return current.dets.filter((d) => d.confidence >= S.conf && classes[d.class_id]?.visible !== false);
}

function render() {
  const dets = visibleDets();
  drawOverlay(dets);
  renderPanel(dets);
  if (mode !== 'image') renderSession();
}

function drawOverlay(dets) {
  const cv = E.cv; if (!natW) return;
  if (cv.width !== natW || cv.height !== natH) { cv.width = natW; cv.height = natH; }
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, natW, natH);
  const sx = natW / current.srcW, sy = natH / current.srcH;
  const lw = S.thick * Math.max(1, natW / 640);
  const fs = Math.max(11, natW / 52) * (S.labelSize / 0.6);
  ctx.font = `600 ${fs}px "IBM Plex Sans", system-ui, sans-serif`;
  ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  const placed = [];

  for (const d of [...dets].sort((a, b) => a.box[1] - b.box[1])) {
    const c = classes[d.class_id]; if (!c) continue;
    const [x1, y1, x2, y2] = [d.box[0] * sx, d.box[1] * sy, d.box[2] * sx, d.box[3] * sy];
    ctx.lineWidth = lw; ctx.strokeStyle = c.color;
    if (c.violation) { ctx.fillStyle = c.color + '26'; ctx.fillRect(x1, y1, x2 - x1, y2 - y1); }
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);

    if (!S.showLabels) continue;
    const text = S.showConf ? `${c.name} ${Math.round(d.confidence * 100)}%` : c.name;
    const tw = ctx.measureText(text).width + 10, th = fs * 1.5;
    let lx = Math.min(Math.max(0, x1 - lw / 2), natW - tw), ly = y1 - th;
    if (ly < 0) ly = y1;
    for (let i = 0; i < 6; i++) {       // nudge labels down if they collide
      const hit = placed.find((p) => lx < p.x + p.w && lx + tw > p.x && ly < p.y + p.h && ly + th > p.y);
      if (!hit) break; ly = hit.y + hit.h;
    }
    placed.push({ x: lx, y: ly, w: tw, h: th });
    ctx.fillStyle = c.color; ctx.fillRect(lx, ly, tw, th);
    ctx.fillStyle = '#0b0d10'; ctx.fillText(text, lx + 5, ly + th / 2 + 1);
  }
}

function setBanner(kind, icon, title, sub) {
  E.banner.className = `banner ${kind}`; E.bIcon.textContent = icon; E.bTitle.textContent = title; E.bSub.textContent = sub;
}

function renderPanel(dets) {
  const hasInput = natW > 0 && !E.wrap.hidden;
  const viol = dets.filter((d) => classes[d.class_id]?.violation);
  E.mTotal.textContent = dets.length;
  E.mViol.textContent = viol.length; E.mViol.classList.toggle('has', viol.length > 0);
  E.mConf.textContent = dets.length ? `${Math.round(dets.reduce((a, d) => a + d.confidence, 0) / dets.length * 100)}%` : '—';
  E.mMs.textContent = current.ms != null ? `${current.ms} ms` : '—';

  // banner
  if (!hasInput) setBanner('idle', '—', 'Waiting for input', 'Upload an image, play a video, or start the webcam.');
  else if (current.ms == null) setBanner('idle', '…', 'Analysing', 'Running the model…');
  else if (viol.length) {
    const counts = tally(viol);
    setBanner('alert', '!', `${viol.length} violation${viol.length > 1 ? 's' : ''} detected`, Object.entries(counts).map(([n, c]) => `${n} ×${c}`).join(' · '));
  } else if (dets.length) setBanner('ok', '✓', 'All clear', 'No safety violations in this frame.');
  else setBanner('idle', '0', 'Nothing detected', 'Try lowering the confidence threshold.');

  // breakdown
  const counts = tally(dets);
  const max = Math.max(1, ...Object.values(counts));
  const byName = Object.fromEntries(Object.values(classes).map((c) => [c.name, c]));
  E.breakdown.innerHTML = Object.keys(counts).length
    ? Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([n, c]) => `
        <div class="bar-row"><div class="bar-top"><span>${esc(n)}</span><b>${c}</b></div>
        <div class="bar"><i style="width:${c / max * 100}%;background:${byName[n]?.color || '#888'}"></i></div></div>`).join('')
    : '<p class="muted">No data yet.</p>';

  // table
  E.table.innerHTML = dets.length
    ? [...dets].sort((a, b) => b.confidence - a.confidence).map((d) => `
        <tr><td><span class="tag"><span class="swatch" style="background:${classes[d.class_id]?.color}"></span>${esc(d.class_name)}</span></td>
        <td>${(d.confidence * 100).toFixed(1)}%</td><td class="mono">${d.box.map((v) => Math.round(v)).join(', ')}</td></tr>`).join('')
    : '<tr><td colspan="3" class="muted">No detections.</td></tr>';
}

function tally(arr) { const o = {}; arr.forEach((d) => (o[d.class_name] = (o[d.class_name] || 0) + 1)); return o; }

// ------------------------------------------------------------------ export
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

E.snap.addEventListener('click', () => {
  const src = mode === 'image' ? E.img : E.video;
  const c = document.createElement('canvas'); c.width = natW; c.height = natH;
  const ctx = c.getContext('2d'); ctx.drawImage(src, 0, 0, natW, natH); ctx.drawImage(E.cv, 0, 0);
  c.toBlob((b) => download(b, `safetyvision_${Date.now()}.png`));
});

E.json.addEventListener('click', () => {
  const dets = visibleDets();
  const data = { mode, time: new Date().toISOString(), image_size: [current.srcW, current.srcH], inference_ms: current.ms,
                 thresholds: { conf: S.conf, iou: S.iou }, count: dets.length, detections: dets,
                 ...(mode !== 'image' ? { session: { frames: session.frames, frames_with_violation: session.violFrames, log: session.log } } : {}) };
  download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `detections_${Date.now()}.json`);
});

// ------------------------------------------------------------------ server-side full video render
E.render.addEventListener('click', async () => {
  if (!imageFile || mode !== 'video') return;
  E.video.pause();
  E.renderPanel.hidden = false;
  E.renderBody.innerHTML = '<p class="muted">Processing on the server… this can take a while on CPU.</p>';
  E.render.disabled = true;
  try {
    const fd = new FormData(); fd.append('file', imageFile);
    const r = await fetch(`${API}/predict/video?conf=${S.conf}&iou=${S.iou}&frame_skip=2`, { method: 'POST', body: fd });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
    const j = await r.json();
    const url = API + j.annotated_video_url;
    const summary = Object.entries(j.class_counts || {}).map(([n, c]) => `${esc(n)}: ${c}`).join(' · ') || 'no detections';
    E.renderBody.innerHTML = `<video src="${url}" controls playsinline></video>
      <div class="row"><a class="btn primary" href="${url}" download>Download annotated video</a>
      <span class="muted">${j.frames_processed} frames · ${j.total_detections} detections · ${summary}</span></div>`;
  } catch (err) {
    E.renderBody.innerHTML = `<p style="color:var(--bad)">Failed: ${esc(err.message)}</p>`;
  } finally { E.render.disabled = false; }
});

// ------------------------------------------------------------------ boot
initSettings();
setMode('image');
pollHealth();
setInterval(pollHealth, 5000);
})();
