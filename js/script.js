/* ═══════════════════════════════════════════════════════════════
   SiliconAperture — script.js
   Single-image photogrammetry using the pinhole camera model.
   Formula (pinhole, object facing the camera): real_size = distance × span_on_sensor / focal_len,
   per image axis with the sensor side that axis lies along, combined with Pythagoras.
   ═══════════════════════════════════════════════════════════════ */

/* ─── DOM REFS ───────────────────────────────────────────────── */
const canvas     = document.getElementById('image-canvas');
const ctx        = canvas.getContext('2d');
const container  = document.getElementById('image-container');
const overlay    = document.getElementById('drop-overlay');
const fileInput  = document.getElementById('file-input');
const resultBar  = document.getElementById('result-bar');
const valEl      = document.getElementById('result-value');
const unitEl     = document.getElementById('result-unit');

/* ─── TOAST ──────────────────────────────────────────────────── */
const toastCounts = new Map();
const TOAST_DURATION = 5500;
const TOAST_MAX_STACK = 3;

function updateSensorSourceBadges() {
  const active = new Set();
  ['sensor-w-input', 'sensor-h-input', 'focal-length-input'].forEach(id => {
    const cl = document.getElementById(id).classList;
    if (cl.contains('source-exif'))   active.add('exif');
    if (cl.contains('source-db'))     active.add('db');
    if (cl.contains('source-manual')) active.add('custom');
  });
  ['exif', 'db', 'custom'].forEach(t => {
    document.getElementById('src-' + t).classList.toggle('active', active.has(t));
  });
}

function setInputSource(id, type) {
  const el = document.getElementById(id);
  el.classList.remove('source-exif', 'source-db', 'source-manual');
  if (type) el.classList.add('source-' + type);
  updateSensorSourceBadges();
}

function showToast(msg, type = 'error', duration = TOAST_DURATION) {
  const count = toastCounts.get(msg) || 0;
  if (count >= TOAST_MAX_STACK) return;
  toastCounts.set(msg, count + 1);

  const item = document.createElement('div');
  item.className = 'toast-item' + (type === 'success' ? ' toast-success' : '');

  const span = document.createElement('span');
  span.textContent = msg;

  const btn = document.createElement('button');
  btn.className = 'toast-close';
  btn.setAttribute('aria-label', 'Dismiss');
  btn.textContent = '×';
  btn.onclick = () => dismissToast(item, msg);

  item.appendChild(span);
  item.appendChild(btn);
  document.getElementById('toast-container').appendChild(item);
  requestAnimationFrame(() => item.classList.add('toast-visible'));
  setTimeout(() => dismissToast(item, msg), duration);
}

// Fades out, then goes. Once per toast (× and the timer may both call this), and not only on
// transitionend: a hidden container (small window) or no transition never fires it.
const TOAST_FADE_MS = 450;
function dismissToast(item, msg) {
  if (!item.isConnected || item.classList.contains('toast-hiding')) return;
  item.classList.add('toast-hiding');
  let done = false;
  const remove = () => {
    if (done) return;
    done = true;
    item.remove();
    const n = toastCounts.get(msg) || 1;
    if (n <= 1) toastCounts.delete(msg);
    else toastCounts.set(msg, n - 1);
  };
  item.addEventListener('transitionend', remove, { once: true });
  setTimeout(remove, TOAST_FADE_MS + 100);
}

/* ─── STATE ──────────────────────────────────────────────────── */
let img   = null;
let markA = null;   // {x, y} in image pixel space
let markB = null;
let scale   = 1;
let offsetX = 0;
let offsetY = 0;
let panStart  = null;
let hasDragged = false;
const DRAG_THRESHOLD = 4;

let sensorW      = null;
let sensorH      = null;
let focalLength  = null;
let pixelSpan = null;   // marked span on the photo, in image pixels
let distance     = null;
let distanceFromMap = false;   // distance was measured between the map points (not typed)
let solveMode      = 'size';   // 'size' | 'distance'
let knownSize      = null;     // distance-mode input: real-world size of the marked span (m)
let solvedDistance = null;     // distance-mode output (m), for the map ring
let resultValue    = null;     // the current result (m): size, or distance in distance mode
let resultRange    = null;     // unknown camera: [low, high] of the result (m)
let solvedRange    = null;     // distance mode with an unknown camera: [near, far] (m), the ring is a band
let objectRing     = false;    // distance-mode map ring placed (drawn by renderMarks)
let exifFocal    = null;   // focal length from the photo's EXIF (mm): wins over the database's
let exifSensor   = null;   // {w, h} (mm) from the EXIF 35 mm equivalent, when the database camera did not fit: × brings it back
let exifGPS      = null;
let loadSeq      = 0;      // bumped per photo, so a late EXIF read of an earlier photo is dropped
let autosaveDb = null, autosaveTimer = null, autosaveReady = false;   // AUTOSAVE below
let autosaveFailing = false;  // the last save of the measurements failed
let autosaveWarned  = '';     // the message shown about what is not saved, while it lasts
let autosaveSince = 0;     // when the first change still waiting for its save was made
let autosaveRunning = 0;   // saves begun but not finished
let autosavePaused = false;   // the saved work could not be read: nothing is written over it
let autosaveClearing = 0;
const TAB_KEY = 'sa-tab';   // localStorage: the browser tab that saves (AUTOSAVE below)
const TAB_ID  = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);  // deletions begun but not finished: nothing is written until then
let autosaveOn = (() => { try { return localStorage.getItem('sa-autosave') !== '0'; } catch (err) { return true; } })();   // the header's Autosave switch

const CUSTOM_IDX = CAMERA_DB.findIndex(c => c.brand === '—');

// Presets, shown first in the camera list: typical values when the exact model is not known.
// Phone sensors are typical current 4:3 ones; focal_length = eq × sensor diagonal / 43.27, as in camera-db.js.
// "Unknown" has no values: the result is a range over 24–35 mm equivalent (unknownCam).
// label: on the camera button once chosen. group, chip, chipNote: the quick pick in the camera
// list, one labelled row per group (the "Other" row also offers entering the values by hand).
const PRESETS = [
  { label: 'Phone · main camera (24 mm eq)',  group: 'Phone',  chip: 'Main',       chipNote: '24 mm', sensor_w: 8.2,  sensor_h: 6.15, focal_length: 5.69, focal_length_eq: 24 },
  { label: 'Phone · ultrawide (13 mm eq)',    group: 'Phone',  chip: 'Ultrawide',  chipNote: '13 mm', sensor_w: 5.6,  sensor_h: 4.2,  focal_length: 2.10, focal_length_eq: 13 },
  { label: 'Phone · telephoto 3× (77 mm eq)', group: 'Phone',  chip: 'Tele 3×',    chipNote: '77 mm', sensor_w: 4.0,  sensor_h: 3.0,  focal_length: 8.90, focal_length_eq: 77 },
  { label: 'APS-C camera',                    group: 'Camera', chip: 'APS-C',      chipNote: '+ lens', sensor_w: 23.5, sensor_h: 15.6, focal_length: null },
  { label: 'Full-frame camera',               group: 'Camera', chip: 'Full frame', chipNote: '+ lens', sensor_w: 36.0, sensor_h: 24.0, focal_length: null },
  { label: 'Unknown camera (24–35 mm eq)',    group: 'Other',  chip: 'Unknown',    chipNote: '24–35 mm range', sensor_w: null, sensor_h: null, focal_length: null, unknown: true },
].map(p => ({ brand: 'Preset', confidence: 'preset', ...p }));
// Saved work from before the labels were shortened still finds its preset
const OLD_PRESET_LABELS = {
  'APS-C camera (enter the lens focal length)': 'APS-C camera',
  'Full-frame camera (enter the lens focal length)': 'Full-frame camera',
  'Unknown camera (range for 24–35 mm eq)': 'Unknown camera (24–35 mm eq)',
  'Custom sensor dimensions …': 'Custom: entered by hand',
};
const PRESET_START = CAMERA_DB.length;
CAMERA_DB.push(...PRESETS);
const UNKNOWN_IDX = CAMERA_DB.findIndex(c => c.unknown);
const UNKNOWN_EQ  = [24, 35];   // the 35 mm equivalents an unknown camera is computed for
let unknownCam = false;

let map          = null;
let gpsMarker    = null;
let mapPtA       = null;   // {lat, lng}
let mapPtB       = null;
let currentTile  = 'dark';
let camIdx       = null;   // CAMERA_DB entry in use, for the optics slot
let resetBtn     = null;   // map control: clear the map points (made in initMap)

/* ─── IMAGE LOAD ─────────────────────────────────────────────── */
// HEIC (iPhone) cannot be decoded by most browsers: say so rather than "could not load"
const isHeic = file => /^image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name || '');

function loadImage(file, name = file.name) {
  if (isHeic(file)) {
    showToast('HEIC photos cannot be opened in the browser. Export it as JPEG (keeps the EXIF) and drop that.');
    return;
  }
  openPhotoInTab(file, name || 'Photo');
}

// Decodes a photo file into an Image (resolves null when it cannot be read)
function decodeImage(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload  = () => { URL.revokeObjectURL(url); resolve(im); };
    im.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    im.src = url;
  });
}

// The canvas is drawn in CSS pixels (viewW × viewH); its backing store is scaled by the
// device pixel ratio so the photo stays sharp on high-DPI screens.
let viewW = 0, viewH = 0;

const fitScale = () => Math.min(viewW / img.naturalWidth, viewH / img.naturalHeight) * 0.92;

// A photo loaded while its panel has no size (photo side hidden, window below the minimum)
// is fitted once the panel has one
let needsFit = false;

function fitImage() {
  needsFit = !viewW || !viewH;
  if (needsFit) return;
  scale   = fitScale();
  offsetX = (viewW - img.naturalWidth  * scale) / 2;
  offsetY = (viewH - img.naturalHeight * scale) / 2;
}

function resizeCanvas() {
  const r = container.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  viewW = r.width;
  viewH = r.height;
  canvas.width  = Math.round(r.width  * dpr);
  canvas.height = Math.round(r.height * dpr);
  canvas.style.width  = r.width  + 'px';
  canvas.style.height = r.height + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingQuality = 'high';
}

// The size of one photo pixel on the sensor (mm). Pixels are square, and the sensor's long
// side lies along the photo's long side whichever way the photo is turned (portrait or
// landscape). A photo cropped to another aspect (16:9, 1:1) still fills the sensor along one
// side: the smaller of the two ratios is that side. Without a sensor height, the photo's
// own aspect stands in for the sensor's.
function pixelPitch() {
  if (!img || sensorW === null) return null;
  const longPx  = Math.max(img.naturalWidth, img.naturalHeight);
  const shortPx = Math.min(img.naturalWidth, img.naturalHeight);
  const b = sensorH ?? sensorW * shortPx / longPx;
  const longMm = Math.max(sensorW, b), shortMm = Math.min(sensorW, b);
  return Math.min(longMm / longPx, shortMm / shortPx);
}

/* ─── EXIF ───────────────────────────────────────────────────── */
async function readExif(tab, seq) {
  if (typeof exifr === 'undefined') { tab.exifDone = true; return; }
  const file = tab.file;

  // Run both parses concurrently; gps() is a dedicated path that
  // avoids the pick/GPS IFD conflict that breaks combined parsing.
  const [tags, gps] = await Promise.allSettled([
    exifr.parse(file, {
      pick: [
        'Make', 'Model', 'FocalLength', 'FocalLengthIn35mmFormat',
        'ExifImageWidth', 'ExifImageHeight', 'ImageWidth', 'ImageHeight'
      ]
    }),
    exifr.gps(file)
  ]);

  if (seq !== loadSeq) return;   // another tab came first: this one reads it again when shown
  tab.exifDone = true;

  const t = tags.status === 'fulfilled' ? tags.value : null;
  const g = gps.status  === 'fulfilled' ? gps.value  : null;

  if (!t && !g) return;

  if (t) {
    // Damaged photos can hold anything here: what is not of the right kind is left out
    const positive = v => Number.isFinite(v) && v > 0 ? v : null;
    const text     = v => typeof v === 'string' ? v : '';
    const f   = positive(t.FocalLength);
    const f35 = positive(t.FocalLengthIn35mmFormat);
    exifFocal = f;   // before the camera match, so selectCamera keeps it

    const make = text(t.Make), model = text(t.Model);
    const camera = [make, model].filter(Boolean).join(' ').trim();
    if (camera) {
      setExifCell('exif-camera-val', camera);
      autoSelectCamera(make, model);
    }

    if (f) {
      focalLength = f;
      setExifCell('exif-focal-val', f.toFixed(1) + ' mm');
      document.getElementById('focal-length-input').value = f.toFixed(2);
      setInputSource('focal-length-input', 'exif');
    }
    if (f35) {
      document.getElementById('exif-focal-eq').textContent = `≈ ${Math.round(f35)} mm eq`;
    }
    if (f && f35) applyExifSensor(f, f35);

    const w = t.ExifImageWidth  || t.ImageWidth;
    const h = t.ExifImageHeight || t.ImageHeight;
    if (w && h) setExifCell('exif-size-val', `${w} × ${h}`);
  }

  // exifr.gps() returns { latitude, longitude } in decimal degrees, or undefined
  // (a damaged position, such as latitude 95, counts as none)
  exifGPS = g ? validLatLng(g.latitude, g.longitude) : null;
  if (exifGPS) showExifGps(exifGPS, true);

  compute();
}

// The photo's GPS: in the EXIF card (click copies), as a marker, and the GPS button.
// fly: go there (a photo just opened); a tab switched back to keeps the map where it is.
function showExifGps(gps, fly) {
  const gpsEl = document.getElementById('exif-gps-val');
  gpsEl.textContent = `${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`;
  gpsEl.classList.add('has-data', 'clickable');
  gpsEl.onclick = copyGPS;
  document.getElementById('btn-exif').classList.add('has-data');
  if (gpsMarker) gpsMarker.remove();
  gpsMarker = null;
  if (map) {
    const el = document.createElement('div');
    el.className = 'gps-marker';
    el.title = 'Where the photo was taken (EXIF)';
    gpsMarker = new maplibregl.Marker({ element: el }).setLngLat([gps.lng, gps.lat]).addTo(map);
  }
  syncGpsButton();
  if (fly) { stopSpin(); flyToGPS(); }   // the flight also stops the spin
}

// The 35 mm equivalent says how much of the sensor this photo covers, with the lens it was
// taken with: diagonal = f × 43.27 mm (full-frame diagonal) ÷ f35. The database holds the
// main camera only, so a telephoto or ultrawide shot, or a digital crop, does not fit it.
// Keep the database entry when it agrees with the photo; otherwise use the EXIF sensor.
const FF_DIAG = Math.hypot(36, 24);
const EXIF_SENSOR_TOLERANCE = 0.06;   // f35 is a whole number of mm: about ±2 % at 24 mm, plus conventions

function applyExifSensor(f, f35) {
  if (!img) return;
  const W = img.naturalWidth, H = img.naturalHeight, diagPx = Math.hypot(W, H);
  const diag = f * FF_DIAG / f35;
  const longMm  = diag * Math.max(W, H) / diagPx;
  const shortMm = diag * Math.min(W, H) / diagPx;
  if (!(longMm > 1 && longMm < 60)) return;   // implausible tags

  const dbPitch = pixelPitch();
  if (dbPitch !== null && Math.abs(dbPitch / (longMm / Math.max(W, H)) - 1) <= EXIF_SENSOR_TOLERANCE) return;

  const dbCam = camIdx !== null && camIdx !== CUSTOM_IDX ? CAMERA_DB[camIdx] : null;
  exifSensor = { w: +longMm.toFixed(2), h: +shortMm.toFixed(2) };
  setExifSensorFields();
  if (camIdx !== null) clearCameraSelection();   // "By hand" and the presets too
  if (dbCam) {
    showToast((dbCam.brand === 'Preset' ? `This photo's EXIF does not fit "${dbCam.label}". `
                : `This photo does not match the ${dbCam.label} main camera (another lens, or a crop). `) +
              'Sensor size taken from its 35 mm equivalent instead.', 'success');
  }
}

// The sensor size the EXIF gave, into the fields and the state
function setExifSensorFields() {
  sensorW = exifSensor.w;
  sensorH = exifSensor.h;
  ['sensor-w-input', 'sensor-h-input'].forEach((id, i) => {
    const el = document.getElementById(id);
    el.value = i ? sensorH : sensorW;
    el.classList.remove('invalid');
    setInputSource(id, 'exif');
  });
}

/* ─── CAMERA AUTOCOMPLETE FROM EXIF ─────────────────────────── */
const BRAND_MAP = {
  apple: 'Apple', asus: 'Asus', google: 'Google',
  honor: 'Honor', htc: 'HTC', huawei: 'Huawei',
  lg: 'LG', meizu: 'Meizu', motorola: 'Motorola',
  nokia: 'Nokia', nothing: 'Nothing', nubia: 'nubia',
  oneplus: 'OnePlus', oppo: 'Oppo', realme: 'Realme',
  samsung: 'Samsung', sharp: 'Sharp', vivo: 'vivo',
  xiaomi: 'Xiaomi', redmi: 'Xiaomi', poco: 'Xiaomi',
  dji: 'DJI', sony: 'Sony', canon: 'Canon', nikon: 'Nikon',
  fujifilm: 'Fujifilm', fuji: 'Fujifilm',
  panasonic: 'Panasonic', olympus: 'OM System',
  'om digital': 'OM System', 'om system': 'OM System',
  gopro: 'GoPro', hasselblad: 'Hasselblad', 'phase one': 'Phase One',
  leica: 'Leica', pentax: 'Pentax', ricoh: 'Ricoh', sigma: 'Sigma', blackmagic: 'Blackmagic',
};

// Words that distinguish variants within a model line (Pro, Max, Plus…).
// If the label contains one of these but the EXIF model string doesn't,
// it's penalised so a base model doesn't wrongly match a Pro/Max entry.
const VARIANT_WORDS = new Set(['pro', 'max', 'plus', 'ultra', 'fold', 'mini', 'xr', 'xs', 'classic']);

// Words that many models share: on their own they do not name one ("iPad Air" is no "iPhone Air")
const SHARED_WORDS = new Set([...VARIANT_WORDS, 'air', 'lite', 'se', 'neo', '5g', '4g', 'lte']);

function autoSelectCamera(make, model) {
  const normMake  = (make  || '').toLowerCase();
  const normModel = (model || '').toLowerCase();

  let brand = null;
  for (const [key, val] of Object.entries(BRAND_MAP)) {
    if (normMake.includes(key)) { brand = val; break; }
  }
  // Pentax bodies are made by Ricoh Imaging and say so in Make; the model still says PENTAX
  if (brand === 'Ricoh' && normModel.includes('pentax')) brand = 'Pentax';
  if (!brand) return;

  // Whole words only: a substring test let "7" match "iPhone 17" and "8" match "(2018)".
  const words = s => s.split(/[\s\-\/,_()]+/).filter(w => /[a-z0-9]/i.test(w));
  const modelWords = words(normModel);
  const modelSet   = new Set(modelWords);
  if (!modelWords.length) return;
  // Every number in the model name (7, 15, s24, 2nd…) has to be in the label
  const modelNumbers = modelWords.filter(w => /\d/.test(w));

  let bestIdx = -1, bestScore = -Infinity;

  CAMERA_DB.forEach((cam, i) => {
    if (cam.brand !== brand || cam.sensor_w === null) return;
    const normLabel = cam.label.toLowerCase();
    const labelSet  = new Set(words(normLabel));
    if (!modelNumbers.every(w => labelSet.has(w))) return;
    const matched = modelWords.filter(w => labelSet.has(w));
    if (!matched.some(w => !SHARED_WORDS.has(w))) return;

    // Penalise variant words (Pro, Max…) the EXIF model doesn't mention. A label lists
    // alternatives with "/" ("iPhone 15 / 15 Plus"): the best-fitting alternative counts.
    // Then the one with the fewest other words: "Galaxy A32" before "Galaxy A32 5G".
    const alts = normLabel.split('/').map(alt => words(alt).filter(w => !modelSet.has(w)));
    const extraVariants = Math.min(...alts.map(extra => extra.filter(w => VARIANT_WORDS.has(w)).length));
    const extraWords    = Math.min(...alts.map(extra => extra.length));
    const score = matched.length * 10 - extraVariants * 3 - extraWords * 0.1;

    if (score > bestScore) { bestScore = score; bestIdx = i; }
  });

  if (bestIdx < 0 || bestScore <= 0) return;
  selectCamera(bestIdx);
}

function setExifCell(id, text) {
  const el = document.getElementById(id);
  el.textContent = text;
  el.classList.add('has-data');
  document.getElementById('btn-exif').classList.add('has-data');
}

/* ─── CANVAS DRAW ────────────────────────────────────────────── */
function drawCanvas() {
  ctx.clearRect(0, 0, viewW, viewH);
  if (!img) return;
  ctx.drawImage(img, offsetX, offsetY, img.naturalWidth * scale, img.naturalHeight * scale);

  if (markA && markB) {
    const a = imgToCanvas(markA);
    const b = imgToCanvas(markB);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = 'rgba(230, 57, 70, 0.65)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([7, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }
  if (markA) drawMark(imgToCanvas(markA), 'A');
  if (markB) drawMark(imgToCanvas(markB), 'B');
}

// Pan, zoom and mark drags draw at most once per frame, however many events arrive.
// spanDirty: a dragged mark moved, so the span and result are worked out again first.
let drawRaf = 0, spanDirty = false;
function requestDraw() {
  if (drawRaf) return;
  drawRaf = requestAnimationFrame(() => {
    drawRaf = 0;
    if (spanDirty) { spanDirty = false; computePixelSpan(); }
    drawCanvas();
  });
}

function drawMark(pt, label) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(pt.x, pt.y, 8, 0, Math.PI * 2);
  ctx.fillStyle = '#e63946';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.font = 'bold 10px system-ui';
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, pt.x, pt.y);
  ctx.restore();
}

function imgToCanvas(pt)      { return { x: pt.x * scale + offsetX, y: pt.y * scale + offsetY }; }
function canvasToImg(cx, cy)  { return { x: (cx - offsetX) / scale, y: (cy - offsetY) / scale  }; }

/* ─── CANVAS INTERACTION ─────────────────────────────────────── */
container.addEventListener('dragover', e => {
  e.preventDefault();
  overlay.classList.add('drag-active');
});
// Leaving for a child element (the drop message, the buttons) is not leaving the photo
container.addEventListener('dragleave', e => {
  if (!container.contains(e.relatedTarget)) overlay.classList.remove('drag-active');
});
container.addEventListener('drop', e => {
  e.preventDefault();
  overlay.classList.remove('drag-active');
  const file = e.dataTransfer.files[0];
  if (!file) return;
  if (file.type.startsWith('image/') || isHeic(file) || !file.type) loadImage(file);   // no type: let the decoder decide
  else showToast('Please drop an image file.');
});
// A file dropped anywhere else must not make the browser open it (and leave the app)
const isFileDrag = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragover', e => {
  if (!isFileDrag(e) || container.contains(e.target)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'none';   // no "copy" cursor where a drop does nothing
});
window.addEventListener('drop', e => { if (isFileDrag(e)) e.preventDefault(); });

// Browse opens the file picker (the screen itself is not a click target, as in TracePoint)
document.getElementById('btn-browse').addEventListener('click', () => fileInput.click());

let photoName = null;   // the shown tab's name

/* ─── PHOTO TABS ─────────────────────────────────────────────── */
// Several photos side by side (ported from TracePoint's sessions). Each tab keeps its photo
// file and, while it is not shown, a snapshot of everything measured on it (captureState).
// The shown tab lives in the global state above. A photo dropped or pasted while one is
// open opens in a new tab. Double-click a name to rename it.
let tabs = [];
let activeTab = 0;
let tabSeq = 0;
// The tab whose measurements are in the globals now. null while a tab's photo is still
// decoding: that tab keeps its snapshot until it is shown, so switching away meanwhile loses nothing.
let liveTab = null;
const newTabId = () => `t${Date.now().toString(36)}${(tabSeq++).toString(36)}`;
// exifDone: the photo's EXIF was read (a tab left before that reads it when shown again)
// opened: its photo was shown once, or comes from the saved work
// failed: it is the shown tab, but its photo could not be opened (a click on the tab tries again)
// lost: { name, size } of a photo that is not here: it could not be read, or did not fit in the storage
const emptyTab = () => ({ id: newTabId(), name: null, file: null, img: null, state: null, exifDone: false,
                          opened: false, failed: false, lost: null });
const hasPhoto  = t => !!(t.file || t.lost);
const photoInfo = t => t.lost || (t.file && { name: t.file.name, size: t.file.size });
tabs.push(emptyTab());
liveTab = tabs[0];

// The shown tab's measurements into its snapshot, before another tab takes the globals
function stashLiveTab() {
  if (liveTab) liveTab.state = liveTab.file ? captureState() : null;
}

const INPUT_IDS = ['sensor-w-input', 'sensor-h-input', 'focal-length-input', 'distance-input', 'known-size-input'];
const EXIF_IDS  = ['exif-camera-val', 'exif-focal-val', 'exif-size-val', 'exif-gps-val'];
const SOURCES   = ['source-exif', 'source-db', 'source-manual'];

// Everything that belongs to the shown photo, as plain data (also what autosave writes)
function captureState() {
  const $ = id => document.getElementById(id);
  const inputs = {};
  INPUT_IDS.forEach(id => {
    const el = $(id);
    inputs[id] = { v: el.value, src: SOURCES.find(c => el.classList.contains(c)) || '' };
  });
  const exifCells = {};
  EXIF_IDS.forEach(id => { exifCells[id] = $(id).classList.contains('has-data') ? $(id).textContent : null; });
  return {
    markA, markB, solveMode, unknownCam, sensorW, sensorH, focalLength, distance, knownSize,
    camLabel: camIdx !== null ? CAMERA_DB[camIdx].label : null,
    exifFocal, exifSensor, exifGPS, exifCells, exifEq: $('exif-focal-eq').textContent, inputs,
    mapPtA, mapPtB, objectRing, distanceFromMap,
    view: img && viewW ? { scale, offsetX, offsetY, viewW, viewH } : null,
    hasResult: resultValue !== null
  };
}

// Puts a snapshot back (the photo itself is already in img)
function applyState(s) {
  const $ = id => document.getElementById(id);
  markA = s.markA || null; markB = s.markB || null;
  pixelSpan = markA && markB ? Math.hypot(markB.x - markA.x, markB.y - markA.y) : null;
  $('pixel-span-input').value = pixelSpan !== null ? Math.round(pixelSpan) : '';
  $('span-source').textContent = pixelSpan !== null ? 'from canvas' : 'click two points on photo';
  $('btn-reset-marks').disabled = pixelSpan === null && !markA;

  sensorW = s.sensorW ?? null; sensorH = s.sensorH ?? null; focalLength = s.focalLength ?? null;
  distance = s.distance ?? null; knownSize = s.knownSize ?? null;
  distanceFromMap = !!s.distanceFromMap;
  exifFocal = s.exifFocal ?? null;
  exifSensor = s.exifSensor?.w > 0 && s.exifSensor?.h > 0 ? s.exifSensor : null;
  INPUT_IDS.forEach(id => {
    const saved = s.inputs?.[id];
    $(id).value = saved?.v ?? '';
    SOURCES.forEach(c => $(id).classList.remove(c));
    if (saved?.src) $(id).classList.add(saved.src);
  });
  updateSensorSourceBadges();

  const camLabel = OLD_PRESET_LABELS[s.camLabel] || s.camLabel;
  const idx = camLabel ? CAMERA_DB.findIndex(c => c.label === camLabel) : -1;
  if (idx >= 0) setCameraLabel(idx); else clearCameraSelection();
  unknownCam = !!s.unknownCam;

  exifGPS = s.exifGPS ? validLatLng(s.exifGPS.lat, s.exifGPS.lng) : null;   // older saves may hold an impossible one
  let anyExif = false;
  EXIF_IDS.forEach(id => {
    const t = id === 'exif-gps-val' && !exifGPS ? null : s.exifCells?.[id];
    $(id).textContent = t ?? '—';
    $(id).classList.toggle('has-data', t != null);
    if (t != null) anyExif = true;
  });
  $('exif-focal-eq').textContent = s.exifEq || '';
  $('btn-exif').classList.toggle('has-data', anyExif);
  if (exifGPS) showExifGps(exifGPS, false);
  syncGpsButton();

  solveMode = s.solveMode === 'distance' ? 'distance' : 'size';
  updateModeUI();
  mapPtA = s.mapPtA || null; mapPtB = s.mapPtB || null; objectRing = !!s.objectRing;

  const v = s.view;
  if (v && v.viewW === viewW && v.viewH === viewH) { scale = v.scale; offsetX = v.offsetX; offsetY = v.offsetY; needsFit = false; }
  else fitImage();
  compute();
  renderMarks();
}

// The camera list's label for an entry, without loading its values
function setCameraLabel(idx) {
  const trigger = document.getElementById('camera-trigger');
  trigger.textContent = CAMERA_DB[idx].label;
  camIdx = idx;
  trigger.classList.add('has-selection');
  document.querySelectorAll('#camera-panel [data-idx]').forEach(el =>
    el.classList.toggle('selected', parseInt(el.dataset.idx, 10) === idx));
}

// Shows tab t: its photo (decoded once, then kept) and its state, or the drop screen when empty.
// A photo shown for the first time has its EXIF read.
async function showTab(t) {
  const seq = ++loadSeq;
  liveTab = null;
  t.failed = false;
  resetPhotoState();
  img = null;
  photoName = t.name;
  if (!hasPhoto(t)) {
    liveTab = t;
    overlay.classList.remove('hidden');
    drawCanvas();
    compute();
    renderTabs();
    return;
  }
  const file = t.file || await readPhoto(t.id).catch(() => null);
  const im = file && (t.img || await decodeImage(file));
  if (seq !== loadSeq) return;   // another tab was chosen meanwhile
  if (!im && !t.opened) {
    showToast('Could not open this file: it is not an image the browser can read, or it is damaged.');
    closeTab(tabs.indexOf(t), true);
    return;
  }
  if (!im) { showFailed(t); return; }   // short of memory, say
  t.file = file;
  t.lost = null;
  t.opened = true;
  // Only the shown photo stays decoded: a 50 MP photo is ~200 MB of pixels. Another tab's
  // photo is decoded again from its file when that tab is shown.
  tabs.forEach(o => { if (o !== t) o.img = null; });
  t.img = im;
  img = im;
  overlay.classList.add('hidden');
  // The globe keeps turning under a new photo until its EXIF GPS flies there (or the map is
  // touched); a tab shown again that has something on the map stops it now.
  if (t.state?.exifGPS || t.state?.mapPtA || t.state?.mapPtB) stopSpin();
  resizeCanvas();
  try {
    if (t.state) applyState(t.state);
    else { fitImage(); compute(); }
  } catch (err) {   // damaged
    showFailed(t);
    throw err;
  }
  if (!t.exifDone) readExif(t, seq);
  t.state = null;   // the shown tab's state is the live one
  liveTab = t;
  drawCanvas();
  renderTabs();
  scheduleAutosave();
}

// The shown tab's photo could not be opened. What was measured on it stays in its snapshot, and a
// click on the tab tries again (guideStatus says so).
function showFailed(t) {
  t.failed = true;
  resetPhotoState();
  img = null;
  overlay.classList.remove('hidden');
  drawCanvas();
  compute();
  renderTabs();
}

function switchTab(i) {
  if (!tabs[i] || (i === activeTab && !tabs[i].failed)) return;
  stashLiveTab();
  activeTab = i;
  showTab(tabs[i]);
}

// A new photo: into the shown tab if that one is empty, else into a new tab. One that a tab is
// missing goes back there, to what was measured on it.
function openPhotoInTab(file, name) {
  const missing = tabs.find(o => (o.lost || o.failed) && photoInfo(o).name === file.name && photoInfo(o).size === file.size);
  if (missing) {
    stashLiveTab();
    missing.file = file; missing.lost = null;
    activeTab = tabs.indexOf(missing);
    autosavePutImage(missing);
    showTab(missing);
    return;
  }
  let t = tabs[activeTab];
  if (hasPhoto(t)) {
    stashLiveTab();
    t = emptyTab();
    tabs.push(t);
    activeTab = tabs.length - 1;
  }
  // What was entered before the photo stays (its EXIF is read after that, and wins)
  const entered = t === liveTab ? captureState() : null;
  t.file = file; t.name = name; t.img = null; t.state = entered; t.exifDone = false;
  autosavePutImage(t);
  showTab(t);
}

// "+" and N: a new empty tab, always (as in TracePoint)
function addTab() {
  stashLiveTab();
  tabs.push(emptyTab());
  activeTab = tabs.length - 1;
  showTab(tabs[activeTab]);
  scheduleAutosave();
}

// ×: the tab goes, with its photo and its saved copy. The last one leaves an empty tab and the
// globe goes back to turning.
function closeTab(i, quiet = false) {
  if (!tabs[i]) return;
  tabs.splice(i, 1);
  const wasActive = i === activeTab;
  if (!tabs.length) tabs.push(emptyTab());
  if (i < activeTab || activeTab >= tabs.length) activeTab = Math.max(0, activeTab - 1);
  if (wasActive) showTab(tabs[activeTab]); else renderTabs();
  if (!tabs.some(hasPhoto) && map) { showWholeGlobe(); map.once('moveend', startIdleSpin); }
  if (!quiet) scheduleAutosave();
}

function renameTab(i, nameEl) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'photo-name-edit';
  input.value = tabs[i].name || '';
  input.setAttribute('aria-label', 'Photo name');
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = keep => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (keep && v) { tabs[i].name = v; if (i === activeTab) photoName = v; scheduleAutosave(); }
    tabsKey = null;
    renderTabs();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
}

let tabsKey = null;   // what the strip shows now: rebuilt only when that changes
function renderTabs() {
  updateAutosaveControls();
  const liveState = resultBar.classList.contains('has-result') ? 'result' : img ? 'loaded' : '';
  const dotOf = (t, i) => i === activeTab ? liveState : t.state?.hasResult ? 'result' : hasPhoto(t) ? 'loaded' : '';
  if (tabs[activeTab]) tabs[activeTab].name = photoName;
  const key = tabs.map((t, i) => `${t.id}:${t.name}:${dotOf(t, i)}`).join('|') + `#${activeTab}`;
  if (key === tabsKey) return;
  tabsKey = key;
  const wrap = document.getElementById('photo-tabs');
  wrap.innerHTML = '';
  tabs.forEach((t, i) => {
    const tab = document.createElement('div');
    tab.className = 'photo-tab' + (i === activeTab ? ' active' : '');
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(i === activeTab));
    tab.tabIndex = i === activeTab ? 0 : -1;
    tab.title = (t.name || `Photo ${i + 1}: no photo yet`) + (hasPhoto(t) ? ' · double-click the name to rename' : '');
    const dot = document.createElement('span');
    const state = dotOf(t, i);
    dot.className = 'photo-dot' + (state ? ' ' + state : '');
    const name = document.createElement('span');
    name.className = 'photo-name';
    name.textContent = t.name || `Photo ${i + 1}`;
    tab.append(dot, name);
    tab.addEventListener('click', () => switchTab(i));
    tab.addEventListener('keydown', e => {
      if (e.target !== tab || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
      e.preventDefault();
      const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      switchTab(j);
      wrap.querySelectorAll('.photo-tab')[j]?.focus();
    });
    if (hasPhoto(t)) name.addEventListener('dblclick', e => { e.stopPropagation(); renameTab(i, name); });
    if (hasPhoto(t) || tabs.length > 1) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'photo-tab-close';
      close.textContent = '×';
      close.title = 'Close this photo';
      close.setAttribute('aria-label', `Close ${t.name || 'this tab'}`);
      close.addEventListener('click', e => { e.stopPropagation(); closeTab(i); });
      tab.appendChild(close);
    }
    wrap.appendChild(tab);
  });
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'photo-tab-add';
  add.title = 'New photo';
  add.setAttribute('aria-label', 'New photo');
  add.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
  add.addEventListener('click', addTab);
  wrap.appendChild(add);
}

/* ─── DEMO ───────────────────────────────────────────────────── */
// A demo photo with its EXIF (camera, focal length, GPS), loaded like a dropped file.
// As in ShadowFinder: the marks are for the user to set.
const DEMO_FILE = 'SiliconAperture_Demo.jpg';
function loadDemo() {
  fetch('assets/' + DEMO_FILE)
    .then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); })
    .then(blob => {
      loadImage(new File([blob], DEMO_FILE, { type: 'image/jpeg' }));
      showToast('Demo loaded with its EXIF. Click both ends of the object, then measure the distance on the map.', 'success');
    })
    .catch(() => showToast('Could not load the demo image.'));
}
document.getElementById('btn-demo').addEventListener('click', loadDemo);
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) loadImage(fileInput.files[0]);
  fileInput.value = '';
});

// A mark under the pointer (within MARK_HIT screen px), B first since it is drawn on top
const MARK_HIT = 12;
function markAt(e) {
  if (!img) return null;
  const rect = canvas.getBoundingClientRect();
  const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  for (const [key, m] of [['B', markB], ['A', markA]]) {
    if (!m) continue;
    const c = imgToCanvas(m);
    if (Math.hypot(c.x - p.x, c.y - p.y) <= MARK_HIT) return key;
  }
  return null;
}

// Dragging a mark moves it (clamped to the photo); the span and result follow live.
// Move and release are watched on the window, so the drag goes on past the canvas edge.
let dragMark = null;
function moveMarkTo(e) {
  const rect = canvas.getBoundingClientRect();
  const ip = canvasToImg(e.clientX - rect.left, e.clientY - rect.top);
  ip.x = Math.min(img.naturalWidth,  Math.max(0, ip.x));
  ip.y = Math.min(img.naturalHeight, Math.max(0, ip.y));
  if (dragMark === 'A') markA = ip; else markB = ip;
  if (markA && markB) spanDirty = true;   // the result follows once per frame, with the drawing
  requestDraw();
}
window.addEventListener('mousemove', e => { if (dragMark) moveMarkTo(e); });
window.addEventListener('mouseup', e => {
  if (e.button === 0 || e.button === 1) panStart = null;   // also when the button is let go outside the photo
  if (!dragMark) return;
  if (spanDirty) { spanDirty = false; computePixelSpan(); }   // the last position, without waiting for the frame
  dragMark = null;
  canvas.style.cursor = '';
  updateGuide();
});

canvas.addEventListener('mousedown', e => {
  if (e.button !== 0 && e.button !== 1) return;
  if (e.button === 1) e.preventDefault(); // suppress autoscroll cursor
  if (e.button === 0) {
    dragMark = markAt(e);
    if (dragMark) { e.preventDefault(); canvas.style.cursor = 'grabbing'; return; }
  }
  panStart = { x: e.clientX, y: e.clientY };
  hasDragged = false;
});
canvas.addEventListener('mousemove', e => {
  if (!dragMark && !(e.buttons & 5)) canvas.style.cursor = markAt(e) ? 'grab' : '';
  if (!panStart || !(e.buttons & 5)) return; // 1=left, 4=middle
  const dx = e.clientX - panStart.x;
  const dy = e.clientY - panStart.y;
  if (!hasDragged && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
  hasDragged = true;
  offsetX += dx;
  offsetY += dy;
  panStart = { x: e.clientX, y: e.clientY };
  requestDraw();
});
canvas.addEventListener('mouseup', e => {
  if (dragMark) return;   // the end of a mark drag, not a click (the window handler ends it)
  if (e.button === 0 && panStart && !hasDragged) handleCanvasClick(e);   // (panStart: the press began on the photo, too)
});
// Zoom follows how far the wheel moved: one mouse notch (~100 px) is 12 %, a trackpad's many
// small events add up to the same, rather than 12 % each. From a quarter of the fitted size
// up to 64 screen pixels per photo pixel.
const WHEEL_LINE_PX = 33, WHEEL_PAGE_PX = 800, MAX_ZOOM = 64;
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  if (!img) return;
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const px = e.deltaY * (e.deltaMode === 1 ? WHEEL_LINE_PX : e.deltaMode === 2 ? WHEEL_PAGE_PX : 1);
  const target = Math.min(MAX_ZOOM, Math.max(fitScale() / 4, scale * 0.88 ** (px / 100)));
  const factor = target / scale;
  offsetX = mx - (mx - offsetX) * factor;
  offsetY = my - (my - offsetY) * factor;
  scale = target;
  requestDraw();
}, { passive: false });

function handleCanvasClick(e) {
  if (!img) return;
  const rect = canvas.getBoundingClientRect();
  const ip = canvasToImg(e.clientX - rect.left, e.clientY - rect.top);
  if (ip.x < 0 || ip.x > img.naturalWidth || ip.y < 0 || ip.y > img.naturalHeight) return;

  if (!markA) {
    markA = ip;
    updateGuide();
  } else if (!markB) {
    markB = ip;
    computePixelSpan();
  }
  drawCanvas();
}

function computePixelSpan() {
  if (!markA || !markB) { pixelSpan = null; return; }
  pixelSpan = Math.hypot(markB.x - markA.x, markB.y - markA.y);
  document.getElementById('pixel-span-input').value = Math.round(pixelSpan);
  document.getElementById('span-source').textContent = 'from canvas';
  document.getElementById('btn-reset-marks').disabled = false;
  compute();
}

/* ─── STEP GUIDE ─────────────────────────────────────────────── */
// The steps as icons down the right edge of the photo, the current one lit; the hint at the
// bottom of the photo says what to do next (as in TracePoint and ShadowFinder).
const GUIDE_STEPS = [
  { title: 'Add a photo',
    icon: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="M21 16l-5-5-8 8"/>' },
  { title: 'Pick the camera, or enter sensor and focal length',
    icon: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/>' },
  { title: 'Mark both ends of the object on the photo',
    icon: '<path d="M6 18L18 6" stroke-dasharray="2.5 2.5"/><circle cx="5" cy="19" r="2.2" fill="currentColor"/><circle cx="19" cy="5" r="2.2" fill="currentColor"/>' },
  { title: 'The known value: distance or size, typed or from the map',
    icon: '<path d="M12 21s-6-5.3-6-10a6 6 0 0 1 12 0c0 4.7-6 10-6 10z"/><circle cx="12" cy="11" r="2.2"/>' },
];

function guideStatus() {
  if (tabs[activeTab]?.failed)
    return { idx: 0, hint: 'This photo could not be opened. Its measurements are kept: click its tab to try again, or add the same photo again' };
  if (!img) return { idx: 0, hint: 'Drop or paste a photo, or browse · no photo at hand? try the demo' };
  if (!unknownCam && sensorW !== null && focalLength === null)   // a body without its lens (APS-C, full frame…)
    return { idx: 1, hint: 'Enter the lens focal length above', await: 'focal-length-input' };
  if (!unknownCam && (sensorW === null || focalLength === null))
    return { idx: 1, hint: 'Pick the camera above, or enter sensor width and focal length' };
  if (pixelSpan === null)
    return { idx: 2, hint: markA ? 'Click the other end of the object'
                                 : 'Click both ends of the object · scroll to zoom, drag to pan' };
  if (!(pixelSpan > 0)) return { idx: 2, hint: 'Both marks are on the same spot: drag one to the other end' };
  if (solveMode === 'distance') {
    if (knownSize === null || solvedDistance === null) return { idx: 3, hint: "Enter the object's real size above" };
    if (mapPtA === null) return { idx: 3, hint: 'Click where the object is on the map to draw the ring' };
    return { idx: GUIDE_STEPS.length, hint: solvedRange ? 'The camera stood somewhere in this band' : 'The camera stood somewhere on this ring', cls: 'done' };
  }
  if (distance === null) return { idx: 3, hint: 'Enter the distance above, or click camera then object on the map' };
  return { idx: GUIDE_STEPS.length, hint: 'R resets the marks · N turns the map north and flat', cls: 'muted' };
}

function buildGuide() {
  const g = document.getElementById('guide');
  g.innerHTML = '<div class="guide-rail"><div class="guide-rail-fill"></div></div>';
  GUIDE_STEPS.forEach((st, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'guide-step';
    b.title = st.title;
    b.setAttribute('aria-label', st.title);
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${st.icon}</svg>`;
    b.addEventListener('click', e => { e.stopPropagation(); guideAction(i); });
    g.appendChild(b);
  });
}

// Clicking the current step does it where it can.
function guideAction(i) {
  if (i !== guideStatus().idx) return;
  if (i === 0) fileInput.click();
  else if (i === 1) {
    const awaitId = guideStatus().await;
    if (awaitId) document.getElementById(awaitId).focus();
    else document.getElementById('camera-trigger').click();
  }
  else if (i === 3 && solveMode === 'size') document.getElementById('distance-input').focus();
  else if (i === 3 && knownSize === null) document.getElementById('known-size-input').focus();
}

function updateGuide() {
  const { idx, hint, cls, await: awaitField } = guideStatus();
  document.querySelectorAll('#guide .guide-step').forEach((b, i) => {
    b.classList.toggle('done', i < idx);
    b.classList.toggle('current', i === idx);
  });
  document.querySelector('#guide .guide-rail-fill').style.height =
    `${Math.min(1, idx / (GUIDE_STEPS.length - 1)) * 100}%`;
  const h = document.getElementById('image-hint');
  h.textContent = hint;
  h.className = 'step-hint' + (cls ? ' ' + cls : '');
  updateDiagram();
  scheduleAutosave();

  // These follow from the marks and fields, whatever changed them
  document.getElementById('btn-reset-marks').disabled = !markA;
  INPUT_IDS.forEach(id => positiveValue(document.getElementById(id)));

  // Mark the input the current step waits for.
  let awaitId = null;
  if      (awaitField) awaitId = awaitField;
  else if (idx === 1) awaitId = 'camera-trigger';
  else if (idx === 3 && solveMode === 'size') awaitId = 'distance-input';
  else if (idx === 3 && knownSize === null)   awaitId = 'known-size-input';
  ['camera-trigger', 'focal-length-input', 'pixel-span-input', 'distance-input', 'known-size-input'].forEach(id =>
    document.getElementById(id).classList.toggle('awaiting', id === awaitId));

  updateMapHint();
}
buildGuide();

/* ─── CUSTOM CAMERA DROPDOWN ─────────────────────────────────── */
// × on the camera button: undoes the choice. The values it brought go (sensor size, the
// database's focal length, or what was typed for "By hand"); what the photo's EXIF says stays,
// and so does a lens focal length typed for a camera body.
function clearCamera() {
  const byHand = camIdx === CUSTOM_IDX;
  clearCameraSelection();
  const clearField = id => {
    const el = document.getElementById(id);
    el.value = '';
    el.classList.remove('invalid');
    setInputSource(id, '');
  };
  ['sensor-w-input', 'sensor-h-input'].forEach(id => {
    if (!document.getElementById(id).classList.contains('source-exif')) clearField(id);
  });
  if (!document.getElementById('sensor-w-input').classList.contains('source-exif')) { sensorW = null; sensorH = null; }
  if (exifSensor) setExifSensorFields();   // the size the photo's EXIF gave comes back
  const f = document.getElementById('focal-length-input');
  if (exifFocal !== null) {
    focalLength = exifFocal;
    f.value = exifFocal.toFixed(2);
    f.classList.remove('invalid');
    setInputSource('focal-length-input', 'exif');
  } else if (f.classList.contains('source-db') || (byHand && f.classList.contains('source-manual'))) {
    clearField('focal-length-input');
    focalLength = null;
  }
  compute();
  scheduleAutosave();
}
document.getElementById('camera-clear').addEventListener('click', e => { e.stopPropagation(); closeCameraPanel(); clearCamera(); });

function closeCameraPanel() {
  const panel = document.getElementById('camera-panel');
  if (panel) panel.classList.remove('open');
}

function clearCameraSelection() {
  const trigger = document.getElementById('camera-trigger');
  trigger.textContent = '— select camera / phone —';
  camIdx = null;
  unknownCam = false;
  trigger.classList.remove('has-selection');
  document.querySelectorAll('#camera-panel [data-idx]').forEach(el => el.classList.remove('selected'));
}

function selectCamera(idx) {
  const cam = CAMERA_DB[idx];
  if (!cam) return;

  const trigger = document.getElementById('camera-trigger');
  trigger.textContent = cam.label;
  camIdx = idx;
  unknownCam = !!cam.unknown;
  trigger.classList.add('has-selection');
  document.querySelectorAll('#camera-panel [data-idx]').forEach(el => {
    el.classList.toggle('selected', parseInt(el.dataset.idx, 10) === idx);
  });

  if (cam.sensor_w === null) {
    document.getElementById('sensor-w-input').value = '';
    document.getElementById('sensor-h-input').value = '';
    setInputSource('sensor-w-input', '');
    setInputSource('sensor-h-input', '');
    if (!cam.unknown) document.getElementById('sensor-w-input').focus();   // Custom: type them
    sensorW = null; sensorH = null;
  } else {
    document.getElementById('sensor-w-input').value = cam.sensor_w;
    document.getElementById('sensor-h-input').value = cam.sensor_h ?? '';
    setInputSource('sensor-w-input', 'db');
    setInputSource('sensor-h-input', 'db');
    sensorW = cam.sensor_w;
    sensorH = cam.sensor_h ?? null;
  }

  // The photo's own focal length wins (it is the lens actually used); else the database's.
  // An interchangeable-lens body has none: the previous camera's must not linger.
  const fInput = document.getElementById('focal-length-input');
  if (exifFocal !== null) {
    focalLength = exifFocal;
    fInput.value = exifFocal.toFixed(2);
    setInputSource('focal-length-input', 'exif');
  } else if (cam.focal_length !== null) {
    focalLength = cam.focal_length;
    fInput.value = cam.focal_length;
    setInputSource('focal-length-input', 'db');
  } else if (fInput.classList.contains('source-db')) {
    focalLength = null;
    fInput.value = '';
    setInputSource('focal-length-input', '');
  }

  compute();
}

function populateCameraDropdown() {
  const trigger = document.getElementById('camera-trigger');

  // Panel lives in <body> to avoid overflow clipping inside the controls panel
  const panel = document.createElement('div');
  panel.id = 'camera-panel';
  document.body.appendChild(panel);

  // Filter input (sticky at top)
  const filterInput = document.createElement('input');
  filterInput.type = 'text';
  filterInput.id = 'cam-filter';
  const modelCount = CAMERA_DB.filter(c => c.brand !== '—' && c.brand !== 'Preset').length;
  filterInput.placeholder = `Search ${Math.floor(modelCount / 10) * 10}+ cameras and phones`;
  filterInput.setAttribute('aria-label', 'Search cameras and phones');
  filterInput.autocomplete = 'off';
  filterInput.spellcheck = false;
  panel.appendChild(filterInput);

  function applyFilter(q) {
    q = q.toLowerCase().trim();
    panel.querySelectorAll('.cam-brand').forEach(brandEl => {
      let visible = 0;
      brandEl.querySelectorAll('.cam-model').forEach(modelEl => {
        const show = !q || modelEl.querySelector('span').textContent.toLowerCase().includes(q);
        modelEl.style.display = show ? '' : 'none';
        if (show) visible++;
      });
      brandEl.style.display = visible ? '' : 'none';
      if (q && visible) brandEl.classList.add('open');
      else if (!q) brandEl.classList.remove('open');
    });
    // While searching, only matching models show: the quick picks step aside
    quick.style.display = q ? 'none' : '';
    panel.querySelectorAll('.cam-category-hdr').forEach(hdr => {
      let next = hdr.nextElementSibling;
      let anyVisible = false;
      while (next && !next.classList.contains('cam-category-hdr')) {
        if (next.classList.contains('cam-brand') && next.style.display !== 'none') anyVisible = true;
        next = next.nextElementSibling;
      }
      hdr.style.display = anyVisible ? '' : 'none';
    });
  }

  filterInput.addEventListener('input', () => applyFilter(filterInput.value));
  filterInput.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    // Esc clears the search; with nothing typed, it closes the list
    if (filterInput.value) { filterInput.value = ''; applyFilter(''); }
    else { closeCameraPanel(); trigger.focus(); }
  });
  filterInput.addEventListener('click', e => e.stopPropagation());

  // Typical cameras under the search, for when the exact model is not known: one labelled row
  // each for a phone's lenses, a camera body (its lens focal length is typed), and the rest:
  // Unknown (a range) and entering the values by hand.
  const quick = document.createElement('div');
  quick.className = 'cam-quick';
  const quickHdr = document.createElement('div');
  quickHdr.className = 'cam-section-hdr';
  quickHdr.textContent = 'Typical cameras';
  quick.appendChild(quickHdr);
  const makeChip = (idx, text, note, title) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cam-chip';
    chip.dataset.idx = idx;
    chip.title = title;
    chip.textContent = text;
    if (note) {
      const n = document.createElement('span');
      n.className = 'cam-chip-note';
      n.textContent = note;
      chip.append(' ', n);
    }
    chip.addEventListener('click', () => { closeCameraPanel(); selectCamera(idx); });
    return chip;
  };
  const rows = {};
  CAMERA_DB.forEach((cam, i) => {
    if (cam.brand !== 'Preset') return;
    if (!rows[cam.group]) {
      const row = document.createElement('div');
      row.className = 'cam-quick-row';
      const lbl = document.createElement('span');
      lbl.className = 'cam-quick-lbl';
      lbl.textContent = cam.group;
      const chips = document.createElement('div');
      chips.className = 'cam-chips';
      row.append(lbl, chips);
      quick.appendChild(row);
      rows[cam.group] = chips;
    }
    rows[cam.group].appendChild(makeChip(i, cam.chip, cam.chipNote,
      cam.label + (cam.focal_length === null && !cam.unknown ? ': then type the lens focal length' : '')));
  });
  // Not a model: the values typed by hand (typing in the sensor or focal field does the same)
  if (CUSTOM_IDX >= 0 && rows.Other) {
    rows.Other.appendChild(makeChip(CUSTOM_IDX, '✎ By hand', '', 'Type the sensor size and focal length yourself'));
  }
  panel.appendChild(quick);

  // Group by brand (DB order = newest first within each brand)
  const byBrand = {};
  CAMERA_DB.forEach((cam, i) => {
    if (cam.brand === '—' || cam.brand === 'Preset') return;
    if (!byBrand[cam.brand]) byBrand[cam.brand] = [];
    byBrand[cam.brand].push({ cam, i });
  });

  const CATEGORIES = {
    'Smartphones': ['Apple', 'Asus', 'Google', 'Honor', 'HTC', 'Huawei', 'LG', 'Meizu', 'Motorola', 'Nokia', 'Nothing', 'nubia', 'OnePlus', 'Oppo', 'Realme', 'Samsung', 'Sharp', 'vivo', 'Xiaomi'],
    'Cameras and drones': ['Blackmagic', 'Canon', 'DJI', 'Fujifilm', 'GoPro', 'Hasselblad', 'Leica', 'Nikon', 'OM System', 'Panasonic', 'Pentax', 'Phase One', 'Ricoh', 'Sigma', 'Sony'],
  };

  Object.entries(CATEGORIES).forEach(([catName, brands]) => {
    const catHdr = document.createElement('div');
    catHdr.className = 'cam-category-hdr';
    catHdr.textContent = catName;
    panel.appendChild(catHdr);

    brands.forEach(brand => {
      const entries = byBrand[brand];
      if (!entries) return;

      const brandEl  = document.createElement('div');
      brandEl.className = 'cam-brand';

      const brandRow = document.createElement('div');
      brandRow.className = 'cam-brand-row';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = brand;
      const countSpan = document.createElement('span');
      countSpan.className = 'cam-count';
      countSpan.textContent = entries.length;
      const arrowSpan = document.createElement('span');
      arrowSpan.className = 'cam-arrow';
      arrowSpan.textContent = '›';
      brandRow.append(nameSpan, countSpan, arrowSpan);
      brandRow.addEventListener('click', () => {
        const wasOpen = brandEl.classList.contains('open');
        brandEl.classList.toggle('open');
        if (!wasOpen) {
          requestAnimationFrame(() => {
            // below the search and the pinned section header
            const hdrH = panel.querySelector('.cam-category-hdr')?.offsetHeight || 0;
            panel.scrollTop = brandEl.offsetTop - filterInput.offsetHeight - hdrH;
          });
        }
      });

      const modelsEl = document.createElement('div');
      modelsEl.className = 'cam-models';
      entries.forEach(({ cam, i }) => {
        const modelEl = document.createElement('div');
        modelEl.className = 'cam-model';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = cam.label;
        const badge = document.createElement('span');
        if (cam.confidence === '✓') {
          badge.className = 'cam-conf cam-conf--ok';
          badge.textContent = 'confirmed';
        } else if (cam.confidence === '~') {
          badge.className = 'cam-conf cam-conf--inferred';
          badge.textContent = 'unconfirmed';
        } else if (cam.confidence === '?') {
          badge.className = 'cam-conf cam-conf--unknown';
          badge.textContent = 'missing data';
        }
        modelEl.appendChild(nameSpan);
        if (badge.className) modelEl.appendChild(badge);
        modelEl.dataset.idx = i;
        modelEl.addEventListener('click', () => { selectCamera(i); closeCameraPanel(); });
        modelsEl.appendChild(modelEl);
      });

      brandEl.appendChild(brandRow);
      brandEl.appendChild(modelsEl);
      panel.appendChild(brandEl);
    });
  });

  // Open / close
  trigger.addEventListener('click', e => {
    e.stopPropagation();
    if (panel.classList.contains('open')) {
      closeCameraPanel();
    } else {
      // The trigger is narrow in the input strip; give the list room, as tall as the window
      // allows (up to 560 px), and keep it on screen.
      const r = trigger.getBoundingClientRect();
      const w = Math.max(r.width, 400);
      panel.style.top   = (r.bottom + 3) + 'px';
      panel.style.left  = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      panel.style.width = w + 'px';
      panel.style.maxHeight = Math.max(200, Math.min(560, window.innerHeight - r.bottom - 12)) + 'px';
      panel.classList.add('open');
      panel.style.setProperty('--filter-h', filterInput.offsetHeight + 'px');   // section headers stick under it
      panel.scrollTop = 0;
      filterInput.value = '';
      applyFilter('');
      filterInput.focus();
    }
  });

  panel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', closeCameraPanel);
  window.addEventListener('resize', closeCameraPanel);
}

// A typed value counts only if it is a positive number (the inputs' min is not enforced on typing)
function positiveValue(input) {
  const v = parseFloat(input.value);
  input.classList.toggle('invalid', input.value.trim() !== '' && !(v > 0 && isFinite(v)));
  return v > 0 && isFinite(v) ? v : null;
}

document.getElementById('sensor-w-input').addEventListener('input', function () {
  sensorW = positiveValue(this);
  setInputSource('sensor-w-input', sensorW ? 'manual' : '');
  jumpToCustom();
  compute();
});
document.getElementById('sensor-h-input').addEventListener('input', function () {
  sensorH = positiveValue(this);
  setInputSource('sensor-h-input', sensorH ? 'manual' : '');
  jumpToCustom();
  compute();
});
document.getElementById('focal-length-input').addEventListener('input', function () {
  focalLength = positiveValue(this);
  setInputSource('focal-length-input', focalLength ? 'manual' : '');
  // Unknown ignores the lens: a typed one counts, so the camera becomes "by hand" (the guide then asks for the sensor)
  if (unknownCam && focalLength) jumpToCustom();
  compute();
});
document.getElementById('distance-input').addEventListener('input', function () {
  distance = positiveValue(this);
  distanceFromMap = false;   // typed: Clear map points leaves it
  compute();
});
document.getElementById('known-size-input').addEventListener('input', function () {
  knownSize = positiveValue(this);
  compute();
});

/* ─── SOLVE MODE (size ⇄ distance) ───────────────────────────── */
// Switching mode takes the map points away, and with them the distance they gave (a typed one stays)
function applyMode() {
  updateModeUI();
  if (distanceFromMap) {
    distance = null;
    distanceFromMap = false;
    document.getElementById('distance-input').value = '';
  }
  resetMapPoints();
  compute();
  scheduleAutosave();
}
// The toggle and the fields that follow the mode (also used when a tab is shown again)
function updateModeUI() {
  const distMode = solveMode === 'distance';
  document.querySelectorAll('.solve-btn').forEach(b =>
    b.classList.toggle('active-solve', b.dataset.mode === solveMode));
  document.getElementById('distance-field').style.display   = distMode ? 'none' : '';
  document.getElementById('known-size-field').style.display = distMode ? '' : 'none';
  document.getElementById('dist-size-label').textContent    = distMode ? 'Known size' : 'Distance';
  document.getElementById('known-source').textContent       = distMode ? "the object's real size" : 'type it, or click the map';
  document.getElementById('result-label').textContent       = distMode ? 'Distance to object' : 'Real-world size';
}
document.querySelectorAll('.solve-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.dataset.mode === solveMode) return;   // already in it: the map points stay
    solveMode = btn.dataset.mode;
    applyMode();
  });
});
applyMode();

/* ─── OPTICS ─────────────────────────────────────────────────── */
// What the camera values mean, in the bar's optics slot, with the same pinhole model as compute().
// Crop factor and 35 mm equivalent go by the diagonal (43.27 mm / sensor diagonal), as EXIF
// and camera-db.js do. Without a sensor height (and no photo), a 3:2 sensor, where the width
// and the diagonal give the same.

function setFact(id, text) {
  const el = document.getElementById(id);
  el.textContent = text ?? '—';
  el.classList.toggle('has-data', text != null);
  el.title = text ?? '';
}

function updateOptics() {
  const DB_CONF = {
    '✓': { cls: 'ok',       text: '✓ confirmed' },
    '~': { cls: 'inferred', text: '~ unconfirmed' },
    '?': { cls: '',         text: '? estimated' },
    preset: { cls: '',      text: 'typical values' }
  };
  const deg = rad => (rad * 180 / Math.PI).toFixed(1) + '°';
  const fov = mm => deg(2 * Math.atan(mm / 2 / focalLength));
  const pitch = pixelPitch();
  // Without a sensor height, the photo's aspect stands in for the sensor's (landscape)
  const sh  = sensorH ?? (sensorW !== null && img
    ? sensorW * Math.min(img.naturalWidth, img.naturalHeight) / Math.max(img.naturalWidth, img.naturalHeight)
    : null);
  const haveLens = sensorW !== null && focalLength !== null;

  // With a photo: the photo's own field of view, across × down, as it is turned and cropped
  setFact('fact-fov', !haveLens ? null
    : pitch !== null ? `${fov(img.naturalWidth * pitch)} × ${fov(img.naturalHeight * pitch)}`
    : fov(sensorW) + (sh !== null ? ` × ${fov(sh)}` : ''));
  setFact('fact-sensor', sensorW !== null ? `${sensorW} × ${sh !== null ? +sh.toFixed(2) : '?'} mm` : null);
  const sensorDiag = sensorW !== null ? Math.hypot(sensorW, sh ?? sensorW * 2 / 3) : null;
  setFact('fact-crop', sensorDiag !== null ? `${(FF_DIAG / sensorDiag).toFixed(2)}×` : null);
  setFact('fact-eq', haveLens ? `${Math.round(focalLength * FF_DIAG / sensorDiag)} mm` : null);
  if (unknownCam) setFact('fact-eq', `${UNKNOWN_EQ[0]}–${UNKNOWN_EQ[1]} mm?`);
  setFact('fact-photo', img
    ? `${img.naturalWidth} × ${img.naturalHeight}`
    : null);

  // One pixel of marking error, on the ground at the distance in play (or 100 m before there is one)
  const D = solveMode === 'distance' ? solvedDistance : distance;
  const atD = D ?? 100;
  document.getElementById('fact-px-lbl').textContent = `1 px @ ${formatMapDist(atD).replace('.0 m', ' m')}`;
  if (haveLens && pitch !== null) {
    const m = atD * pitch / focalLength;
    setFact('fact-px', m >= 1 ? `${m.toFixed(2)} m` : m >= 0.01 ? `${(m * 100).toFixed(1)} cm` : `${(m * 1000).toFixed(1)} mm`);
  } else setFact('fact-px', null);

  const dbEl = document.getElementById('optics-db');
  const cam  = camIdx !== null && camIdx !== CUSTOM_IDX ? CAMERA_DB[camIdx] : null;
  const conf = cam ? DB_CONF[cam.confidence] : null;
  dbEl.textContent = conf ? conf.text : '';
  dbEl.className = 'optics-db' + (conf && conf.cls ? ' ' + conf.cls : '');
}

/* ─── COMPUTE ────────────────────────────────────────────────── */
function compute() {
  const haveCamera = unknownCam || (sensorW !== null && focalLength !== null);
  if (!img || !haveCamera || pixelSpan === null) {
    solvedDistance = null; solvedRange = null; clearResult(); return;
  }
  solvedDistance = null; solvedRange = null;   // set only on a valid distance-mode result below
  // Pinhole: a span s on the sensor is s / f of the distance, whatever its angle on the photo
  // (Δx and Δy each times the pitch, then Pythagoras, is the span times the pitch).
  // real_size = distance × k, so distance = real_size / k.
  // Unknown camera: k for a 24 mm and a 35 mm equivalent lens, so the answer is a range.
  // A 35 mm equivalent f₃₅ spans the photo's diagonal with the full-frame diagonal: k = span × 43.27 / (f₃₅ × diagonal px).
  let kLo, kHi;
  if (unknownCam) {
    const diagPx = Math.hypot(img.naturalWidth, img.naturalHeight);
    kHi = pixelSpan * FF_DIAG / (UNKNOWN_EQ[0] * diagPx);   // wide lens: more metres per pixel
    kLo = pixelSpan * FF_DIAG / (UNKNOWN_EQ[1] * diagPx);
  } else {
    const pitch = pixelPitch();
    kLo = kHi = pixelSpan * pitch / focalLength;
  }

  let lo, hi;
  if (solveMode === 'distance') {
    if (knownSize === null || !(kLo > 0)) { clearResult(); return; }
    lo = knownSize / kHi; hi = knownSize / kLo;
  } else {
    if (distance === null) { clearResult(); return; }
    lo = distance * kLo; hi = distance * kHi;
  }
  const value = (lo + hi) / 2;
  if (!isFinite(hi) || !(lo > 0)) { clearResult(); return; }
  resultValue = value;
  resultRange = unknownCam ? [lo, hi] : null;
  if (solveMode === 'distance') { solvedDistance = value; solvedRange = resultRange; }

  // One unit for both ends of a range, chosen by the larger
  const km = hi >= 1000;
  const num = v => km ? (v / 1000).toFixed(2) : v >= 100 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toFixed(3);
  valEl.textContent  = resultRange ? `${num(lo)}–${num(hi)}` : num(value);
  unitEl.textContent = km ? 'km' : 'm';
  // Under the result: only a note when the camera is unknown
  document.getElementById('result-eq').textContent = resultRange ? `camera unknown: ${UNKNOWN_EQ[0]}–${UNKNOWN_EQ[1]} mm equivalent` : '';
  resultBar.classList.add('has-result');
  resultBar.classList.toggle('is-range', !!resultRange);
  renderTabs();
  updateOptics();
  updateGuide();
  refreshObjectRing();
}

function clearResult() {
  resultValue = null;
  resultRange = null;
  resultBar.classList.remove('is-range');
  document.getElementById('result-value').textContent  = '—';
  document.getElementById('result-unit').textContent   = 'm';
  document.getElementById('result-eq').textContent     = '';
  document.getElementById('result-bar').classList.remove('has-result');
  if (objectRing) renderMarks();   // no distance any more: the ring goes (it comes back with the next result)
  renderTabs();
  updateOptics();
  updateGuide();
}

/* ─── DIAGRAM ────────────────────────────────────────────────── */
function updateDiagram() {
  const sizeMode = solveMode === 'size';
  const hasResult = resultValue !== null;
  const hasPixels = pixelSpan !== null, hasFocal = unknownCam || focalLength !== null, hasSensor = unknownCam || sensorW !== null;
  const hasD      = sizeMode ? distance !== null : hasResult;
  const hasObject = sizeMode ? hasResult : knownSize !== null;
  const allSet    = hasResult;
  const fmtMm = v => `${+v.toFixed(2)} mm`;

  // Which part the next step asks for (the same order as the step guide)
  const idx = guideStatus().idx;
  const next = idx === 0 || idx === 2 ? 'px' : idx === 1 ? 'camera' : idx === 3 ? (sizeMode ? 'd' : 'object') : null;

  const part = (ids, state) => ids.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('lit',     state === 'known');
    el.classList.toggle('result',  state === 'result');
    el.classList.toggle('unknown', state === 'unknown');
    el.classList.toggle('next',    state === 'next');
  });
  const state = (known, name, isUnknown = false) =>
    isUnknown ? (known ? 'result' : 'unknown') : known ? 'known' : next === name ? 'next' : '';

  part(['seg-sensor', 'diag-lbl-sensor'], state(hasSensor, 'camera'));
  part(['seg-focal', 'diag-lbl-f'],       state(hasFocal,  'camera'));
  part(['seg-pixels', 'diag-lbl-px'],     state(hasPixels, 'px'));
  part(['seg-distance', 'diag-lbl-d'],    state(hasD, 'd', !sizeMode));
  part(['seg-object', 'diag-lbl-object'], state(hasObject, 'object', sizeMode));
  // Solved: the whole diagram is the measurement, so all of it turns red (not red and white mixed)
  document.getElementById('diagram-svg').classList.toggle('solved', allSet);
  // The light path: lit once there is a result
  ['seg-pinhole', 'ray-tl', 'ray-bl', 'ray-tr', 'ray-br'].forEach(id => part([id], allSet ? 'result' : ''));

  const label = (id, text) => { document.getElementById(id).textContent = text; };
  label('diag-lbl-sensor', unknownCam ? 'sensor ?' : hasSensor ? `sensor ${fmtMm(sensorW)}` : 'sensor');
  label('diag-lbl-f',      unknownCam ? 'f ?' : hasFocal ? `f = ${fmtMm(focalLength)}` : 'f');
  label('diag-lbl-px',     hasPixels ? `px = ${Math.round(pixelSpan)}` : 'px');
  label('diag-lbl-d',      sizeMode ? (hasD ? `D = ${fmtLength(distance)}` : 'D')
                                    : (hasResult ? `D = ${fmtResult()}` : 'D = ?'));
  label('diag-lbl-object', sizeMode ? (hasResult ? `size = ${fmtResult()}` : 'size = ?')
                                    : (hasObject ? `size = ${fmtLength(knownSize)}` : 'size'));
}

// The result for labels: one length, or "6.1–8.9 m" for an unknown camera
function fmtResult() {
  if (!resultRange) return fmtLength(resultValue);
  const [lo, hi] = resultRange.map(fmtLength);
  return lo.split(' ')[1] === hi.split(' ')[1] ? `${lo.split(' ')[0]}–${hi}` : `${lo}–${hi}`;
}

// A length for labels: 8.42 m, 312 m, 1.25 km
function fmtLength(m) {
  return m >= 1000 ? `${+(m / 1000).toFixed(2)} km`
       : m >= 100  ? `${Math.round(m)} m`
       : m >= 10   ? `${+m.toFixed(1)} m`
       :             `${+m.toFixed(2)} m`;
}

// Clicking a part of the diagram goes to its input, where there is one
function diagramAction(partName) {
  if (partName === 'camera') {
    if (sensorW === null || camIdx === null) document.getElementById('camera-trigger').click();
    else document.getElementById('focal-length-input').focus();
  } else if (partName === 'px') {
    if (!img) fileInput.click();
  } else if (partName === 'd' && solveMode === 'size') {
    document.getElementById('distance-input').focus();
  } else if (partName === 'object' && solveMode === 'distance') {
    document.getElementById('known-size-input').focus();
  }
}
{
  const PARTS = { camera: ['seg-sensor', 'seg-focal', 'diag-lbl-sensor', 'diag-lbl-f'], px: ['seg-pixels', 'diag-lbl-px'],
                  d: ['seg-distance', 'diag-lbl-d'], object: ['seg-object', 'diag-lbl-object'] };
  Object.entries(PARTS).forEach(([name, ids]) => ids.forEach(id => {
    const el = document.getElementById(id);
    const targets = [el];
    if (el.tagName === 'line') {   // a 2 px line is hard to hit: a wide invisible twin takes the click
      const hit = el.cloneNode();
      hit.removeAttribute('id');
      hit.setAttribute('class', 'diag-hit');
      el.after(hit);
      targets.push(hit);
    }
    targets.forEach(t => {
      t.classList.add('diag-part');
      t.addEventListener('click', e => { e.stopPropagation(); diagramAction(name); });
    });
  }));
}

/* ─── RESET / NEW IMAGE ──────────────────────────────────────── */
function jumpToCustom() {
  if (CUSTOM_IDX < 0) return;
  const trigger = document.getElementById('camera-trigger');
  if (trigger.textContent === CAMERA_DB[CUSTOM_IDX].label) return;
  trigger.textContent = CAMERA_DB[CUSTOM_IDX].label;
  camIdx = CUSTOM_IDX;
  unknownCam = false;
  trigger.classList.add('has-selection');
  document.querySelectorAll('#camera-panel [data-idx]').forEach(el => {
    el.classList.toggle('selected', parseInt(el.dataset.idx, 10) === CUSTOM_IDX);
  });
}

// The marks only, state and inputs; the caller recomputes
function clearMarks() {
  markA = null; markB = null; pixelSpan = null;
  dragMark = null; spanDirty = false;   // a mark being dragged goes too
  canvas.style.cursor = '';
  document.getElementById('pixel-span-input').value = '';
  document.getElementById('span-source').textContent = 'click two points on photo';
  document.getElementById('btn-reset-marks').disabled = true;
}

function resetMarks() {
  clearMarks();
  drawCanvas();
  compute();        // also updates the guide, diagram, tabs and optics
}

// Everything that belongs to one photo: marks, EXIF, camera, the known value and the map
// points. Shared by "new photo" and by loading a photo over another one. The caller recomputes.
function resetPhotoState() {
  clearMarks();
  panStart = null;   // a press on the photo before is no click on the next one
  exifFocal = null; exifSensor = null; exifGPS = null;
  syncGpsButton();
  focalLength = null; sensorW = null; sensorH = null; distance = null; distanceFromMap = false;
  knownSize = null; solvedDistance = null;
  if (gpsMarker) { gpsMarker.remove(); gpsMarker = null; }
  resetMapPoints();

  ['exif-camera-val', 'exif-focal-val', 'exif-size-val', 'exif-gps-val'].forEach(id => {
    const el = document.getElementById(id);
    el.textContent = '—';
    el.classList.remove('has-data', 'clickable');
    el.onclick = null;
  });
  document.getElementById('btn-exif').classList.remove('has-data');
  document.getElementById('exif-focal-eq').textContent = '';

  ['focal-length-input', 'sensor-w-input', 'sensor-h-input', 'distance-input', 'known-size-input'].forEach(id => {
    const el = document.getElementById(id);
    el.value = '';
    el.classList.remove('invalid');
  });
  ['focal-length-input', 'sensor-w-input', 'sensor-h-input'].forEach(id => setInputSource(id, ''));
  clearCameraSelection();
}

// N: the map back to north up and looking straight down (as N in TracePoint)
function northMap() {
  if (!map) return;
  stopSpin();
  map.easeTo({ bearing: 0, pitch: 0, duration: 500 });
}

document.getElementById('btn-reset-marks').addEventListener('click', resetMarks);

/* ─── MAP (MapLibre globe, as in ShadowFinder) ───────────────── */
// MapLibre GL is bundled in vendor/ and exposed as window.maplibregl by js/maplibre-global.js.
// A globe in space that turns slowly until you touch it. Marks, the measured line and the
// ring are one GeoJSON source (sa-marks) drawn by four layers; renderMarks() rebuilds it.

const START_LAT  = 20;    // fresh view: the globe tipped a little toward the north, where most land is
const CAMERA_FOV = 10;    // narrow lens: the globe looks nearly orthographic, the whole hemisphere shows
const EARTH_R    = 6371000;
const RING_STEPS = 128;

const TILE_SETS = {
  dark: [
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', attribution: 'Powered by Esri · Esri, TomTom, Garmin, FAO, NOAA, USGS, © OpenStreetMap contributors, and the GIS User Community', maxzoom: 16 },
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', maxzoom: 16 }
  ],
  esri: [
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attribution: 'Powered by Esri · Esri, Maxar, Earthstar Geographics, and the GIS User Community', maxzoom: 19 },
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', opacity: 0.7, maxzoom: 19 }
  ],
  osm: [
    { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', maxzoom: 19 }
  ]
};

let mapReady = Promise.resolve();
let activeBaseIds = [];

// Without WebGL 2 there is no map: the map side says so, and everything else goes on without it
function showNoMap(err) {
  console.error('SiliconAperture: the map could not start.', err);
  const note = document.createElement('div');
  note.id = 'no-map';
  note.setAttribute('role', 'alert');
  note.textContent = 'The map could not start: it needs WebGL 2. Switch on hardware acceleration or use another browser, then reload the page. Measuring on the photo still works: type the distance or size.';
  document.getElementById('map-section').appendChild(note);
}

function initMap() {
  const options = {
    container: 'map-container',
    style: {
      version: 8,
      projection: { type: 'globe' },
      sources: {},
      layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#111' } }]
    },
    center: [0, START_LAT],
    zoom: 1.4,
    attributionControl: { compact: true },
    // Right-drag (or Ctrl+drag) rotates and tilts. As in TracePoint: aroundCenter false makes a
    // horizontal drag plain bearing (MapLibre's default hybrid mode wobbles near the centre line),
    // and half of MapLibre's default speed (0.8°/px is twitchy).
    aroundCenter: false,
    rotateSpeed: 0.4
  };
  try { map = new maplibregl.Map(options); } catch (err) { map = null; showNoMap(err); return; }
  mapReady = new Promise(resolve => map.once('load', resolve));
  map.setVerticalFieldOfView(CAMERA_FOV);
  map.addControl(new maplibregl.NavigationControl({ showZoom: false, showCompass: true, visualizePitch: true }), 'top-right');
  document.getElementById('map-container').classList.add('space');
  paintStarfield();

  mapReady.then(() => {
    map.jumpTo({ zoom: globeFitZoom() });
    map.addSource('sa-marks', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const kind = k => ['==', ['get', 'kind'], k];
    map.addLayer({ id: 'sa-ring-fill', type: 'fill', source: 'sa-marks', filter: kind('ring'),
      paint: { 'fill-color': '#e63946', 'fill-opacity': 0.06 } });
    map.addLayer({ id: 'sa-ring-line', type: 'line', source: 'sa-marks', filter: kind('ring'),
      paint: { 'line-color': '#e63946', 'line-width': 2, 'line-opacity': 0.85, 'line-dasharray': [3.5, 2] } });
    map.addLayer({ id: 'sa-line', type: 'line', source: 'sa-marks', filter: kind('line'),
      paint: { 'line-color': '#e63946', 'line-width': 2, 'line-opacity': 0.8, 'line-dasharray': [3.5, 2] } });    setTileSet(currentTile);
    renderMarks();
  });

  map.on('click', e => {
    if (e.originalEvent?.target?.closest?.('.map-pt, .search-pin')) return;   // a click on a point or pin is theirs
    const p = { lat: e.lngLat.lat, lng: e.lngLat.lng };
    if (isFinite(p.lat) && isFinite(p.lng)) handleMapClick(p);
  });
  map.on('contextmenu', e => { e.preventDefault(); showMapMenu(e); });
  map.on('click', hideMapMenu);
  map.on('movestart', e => { if (!e.spin) hideMapMenu(); if (!e.spin && spinRaf) stopSpin(); });
  map.on('move', updateMapView);
  map.on('moveend', e => { if (!e.spin) scheduleAutosave(); });
  map.on('load', updateMapView);
  // Top left, each in its own box: back to the photo's GPS above Let it spin (as ShadowFinder's
  // Centre on the ring). The GPS button stays visible, greyed out until a photo brings GPS.
  gpsBtn = mapButton('sa-gps-btn', 'Fly to where the photo was taken (EXIF GPS)',
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4"/></svg>');
  gpsBtn.disabled = true;
  gpsBtn.addEventListener('click', flyToGPS);
  addSpinButton();
  // Top right under the compass: clear the points (and the distance or ring they gave). Greyed out with no points.
  resetBtn = mapButton('sa-reset-btn', 'Clear the map points',
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><polyline points="3 3.5 3.5 8.5 8.5 8"/></svg>', 'top-right');
  resetBtn.disabled = true;
  resetBtn.addEventListener('click', clearMapPoints);
  startIdleSpin();
}

// The map slot's live view: zoom, bearing (compass style, 0–359°) and tilt
let mapViewRaf = 0;
function updateMapView() {
  if (mapViewRaf || !map) return;
  mapViewRaf = requestAnimationFrame(() => {   // at most once per frame, the spin moves every frame
    mapViewRaf = 0;
    const set = (id, v) => { const el = document.getElementById(id); el.textContent = v; el.classList.add('has-data'); };
    set('view-zoom',    map.getZoom().toFixed(1));
    set('view-bearing', `${Math.round(((map.getBearing() % 360) + 360) % 360) % 360}°`);
    set('view-tilt',    `${Math.round(map.getPitch())}°`);
  });
}

// A button of its own on the map, top left unless a corner is given
function mapButton(cls, label, svg, corner = 'top-left') {
  let btn;
  map.addControl({
    onAdd() {
      const wrap = document.createElement('div');
      wrap.className = 'maplibregl-ctrl maplibregl-ctrl-group';
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sa-map-btn ' + cls;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.innerHTML = svg;
      wrap.appendChild(btn);
      return wrap;
    },
    onRemove() {}
  }, corner);
  return btn;
}

let gpsBtn = null;
function flyToGPS() {
  if (!exifGPS || !map) return;
  stopSpin();
  const zoom = tabs[activeTab]?.file?.name === DEMO_FILE ? 14 : 16;   // the demo: wider, to see the lake
  map.flyTo({ center: [exifGPS.lng, exifGPS.lat], zoom, bearing: 0, pitch: 0, duration: 3500, essential: true });
}
function syncGpsButton() { if (gpsBtn) gpsBtn.disabled = !exifGPS; }

// The zoom at which the whole globe fits the pane with ~40 px to spare, centred on `lat`.
// MapLibre keeps the scale at the centre as on a Mercator map, so the globe's radius is
// 512·2^z / (2π·cos lat) px; seen from the camera its edge is at cam·tan(asin(R / (cam + R))).
function globeFitZoom(lat = map.getCenter().lat) {
  const H = map.getContainer().clientHeight, W = map.getContainer().clientWidth;
  if (!H || !W) return map.getZoom();   // map hidden (or the app, below the minimum window): no size to fit
  const target = Math.max(80, Math.min(H - 80, W - 80) / 2);
  const cam = 0.5 * H / Math.tan(CAMERA_FOV / 2 * Math.PI / 180);
  const t = target / cam, k = t / Math.sqrt(1 + t * t);
  const R = k * cam / (1 - k);
  const cosLat = Math.cos(Math.min(89, Math.abs(lat)) * Math.PI / 180);
  const z = Math.log2(2 * Math.PI * R * cosLat / 512);
  return isFinite(z) ? z : map.getZoom();
}

// Back to the whole globe, upright, around the current longitude
function showWholeGlobe() {
  if (!map) return;
  map.easeTo({ center: [map.getCenter().lng, START_LAT], zoom: globeFitZoom(START_LAT), bearing: 0, pitch: 0 });
}

// A starfield tile for the space behind the globe: seeded, so it is the same on every load
function paintStarfield() {
  const S = 600, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  let seed = 20240414;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < 260; i++) {
    const x = rnd() * S, y = rnd() * S, big = rnd() < 0.06;
    const r = big ? 0.9 + rnd() * 0.6 : 0.35 + rnd() * 0.45;
    const a = (big ? 0.7 + rnd() * 0.3 : 0.25 + rnd() * 0.45) * 0.82;
    const tint = rnd();
    g.fillStyle = tint < 0.12 ? `rgba(255,220,170,${a})` : tint < 0.24 ? `rgba(180,200,255,${a})` : `rgba(255,255,255,${a})`;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
  document.getElementById('map-container').style.setProperty('--stars', `url(${c.toDataURL()})`);
}

async function setTileSet(id) {
  const set = TILE_SETS[id] || TILE_SETS.dark;
  await mapReady;
  activeBaseIds.forEach(lid => { map.removeLayer(lid); map.removeSource(lid); });
  activeBaseIds = [];
  // Basemap layers go under the marks
  const beforeId = map.getLayer('sa-ring-fill') ? 'sa-ring-fill' : undefined;
  set.forEach((l, i) => {
    const lid = `base-${id}-${i}`;
    map.addSource(lid, { type: 'raster', tiles: [l.url], tileSize: 256, maxzoom: l.maxzoom, attribution: l.attribution || '' });
    map.addLayer({ id: lid, type: 'raster', source: lid, paint: { 'raster-opacity': l.opacity ?? 1 } }, beforeId);
    activeBaseIds.push(lid);
  });
}

/* ─── SPIN ─── */
// The globe turns slowly eastward until the map is touched (a click, drag or scroll on it, or
// any map move that is not the spin itself) or a photo's EXIF GPS flies it there. Work on the
// photo, the inputs or the tabs leaves it turning. The button top left starts it again.
// It starts by itself only with no photo and no map points. Never with reduced motion.
const SPIN_DEG_PER_SEC = 3;   // one turn in two minutes
const SPIN_STOP_EVENTS = ['pointerdown', 'wheel'];   // on the map only
let spinRaf = 0, spinBtn = null;

const isSpinning = () => !!spinRaf;
function syncSpinButton() {
  if (!spinBtn) return;
  const on = isSpinning();
  spinBtn.classList.toggle('active', on);
  spinBtn.setAttribute('aria-pressed', String(on));
  spinBtn.title = on ? 'Stop the globe' : 'Let it spin';
}
function onIdleInput(e) { if (!e.target.closest?.('.sa-spin-btn')) stopSpin(); }

function runSpin() {
  let last = performance.now();
  const step = now => {
    const dt = Math.min(0.1, (now - last) / 1000);   // no jump after the tab was in the background
    last = now;
    spinRaf = requestAnimationFrame(step);
    // Map without a size (the small-window notice): keep the turn, skip the redraw
    if (!map.getContainer().clientWidth) return;
    const c = map.getCenter();
    // zoomed in, the turn slows with the zoom so the surface does not race past
    const speed = SPIN_DEG_PER_SEC * Math.min(1, 2 ** (globeFitZoom(c.lat) - map.getZoom()));
    map.jumpTo({ center: [((c.lng - speed * dt + 540) % 360) - 180, c.lat] }, { spin: true });
  };
  spinRaf = requestAnimationFrame(step);
  watchMapTouch();
  syncSpinButton();
}
function stopSpin() {
  cancelAnimationFrame(spinRaf);
  spinRaf = 0;
  SPIN_STOP_EVENTS.forEach(t => map?.getContainer().removeEventListener(t, onIdleInput, true));
  syncSpinButton();
}
// Touching the map stops the turn, from the spin button too (it starts its own)
function watchMapTouch() {
  SPIN_STOP_EVENTS.forEach(t => map.getContainer().addEventListener(t, onIdleInput, { capture: true, passive: true }));
}
async function startIdleSpin() {
  const still = () => img === null && mapPtA === null && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!still()) return;
  await mapReady;
  if (!still() || isSpinning()) return;
  runSpin();
}

function addSpinButton() {
  // a globe, and under it an arrow running left to right, the way its surface turns
  spinBtn = mapButton('sa-spin-btn', 'Let it spin',
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="10.5" r="6"/><ellipse cx="12" cy="10.5" rx="2.6" ry="6"/><path d="M6 10.5h12"/>' +
    '<path d="M4 17.5c4.5 3.2 11.5 3.2 16 0"/><polyline points="16.5 17.8 20 17.5 18.5 20.7"/></svg>');
  spinBtn.addEventListener('click', () => {
    if (isSpinning()) { stopSpin(); return; }
    stopSpin(); runSpin();
  });
  syncSpinButton();
}

/* ─── MARKS ─── */
// Great-circle distance in metres
function distM(a, b) {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// The ring: every point `radius` metres from `c` along the ground, as [lng, lat] pairs
function ringCoords(c, radius) {
  const r = Math.PI / 180, d = radius / EARTH_R;
  const lat1 = c.lat * r, lng1 = c.lng * r;
  const pts = [];
  for (let i = 0; i <= RING_STEPS; i++) {
    const brg = 2 * Math.PI * i / RING_STEPS;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brg));
    const lng2 = lng1 + Math.atan2(Math.sin(brg) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    pts.push([lng2 / r, lat2 / r]);
  }
  return pts;
}

function renderMarks() {
  updateMapHint();
  scheduleAutosave();
  const src = map && map.getSource('sa-marks');
  if (!src) return;
  const features = [];
  if (objectRing && mapPtA && solvedDistance !== null) {
    // An unknown camera gives a band: the outer ring with the inner one as its hole
    const rings = solvedRange
      ? [ringCoords(mapPtA, solvedRange[1]), ringCoords(mapPtA, solvedRange[0]).reverse()]
      : [ringCoords(mapPtA, solvedDistance)];
    features.push({ type: 'Feature', properties: { kind: 'ring' }, geometry: { type: 'Polygon', coordinates: rings } });
  }
  if (mapPtA && mapPtB) {
    features.push({ type: 'Feature', properties: { kind: 'line' },
      geometry: { type: 'LineString', coordinates: [[mapPtA.lng, mapPtA.lat], [mapPtB.lng, mapPtB.lat]] } });
  }
  src.setData({ type: 'FeatureCollection', features });
  syncPointMarkers();
}

// The map points as draggable markers: A (the camera in size mode, the object in distance
// mode) and B (the object). Above the photo's GPS marker, so a point set on it stays on top
// and can be grabbed. Dragging updates the line, the distance or the ring as it moves.
const pointMarkers = { A: null, B: null };
// Their symbols: the same badge (dark, red rim), with a white camera or a white crosshair.
// Badge, rim and symbol are one drawing around one centre (13, 13): they cannot drift apart.
const pointBadge = glyph => '<svg width="26" height="26" viewBox="0 0 26 26">' +
  '<circle cx="13" cy="13" r="12.5" fill="#000" fill-opacity="0.5"/>' +
  '<circle cx="13" cy="13" r="10.5" fill="#111" stroke="#e63946" stroke-width="2"/>' + glyph + '</svg>';
const POINT_ICONS = {
  camera: pointBadge('<g transform="translate(7 7) scale(0.5)" fill="none" stroke="#fff" stroke-width="2.4" stroke-linejoin="round">' +
                     '<path d="M2 8h5l2-3h6l2 3h5v11H2z"/><circle cx="12" cy="13.5" r="3.6"/></g>'),
  object: pointBadge('<g fill="none" stroke="#fff" stroke-width="1.3" stroke-linecap="round">' +
                     '<circle cx="13" cy="13" r="4.2"/><path d="M13 6.5v3.2M13 16.3v3.2M6.5 13h3.2M16.3 13h3.2"/></g>' +
                     '<circle cx="13" cy="13" r="1.1" fill="#fff"/>')
};
let pointDragging = null;

function syncPointMarkers() {
  if (!map) return;
  const want = { A: mapPtA, B: mapPtB };
  for (const key of ['A', 'B']) {
    const p = want[key];
    let m = pointMarkers[key];
    if (!p) { if (m) { m.remove(); pointMarkers[key] = null; } continue; }
    if (!m) {
      const el = document.createElement('div');
      el.className = 'map-pt';
      m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([p.lng, p.lat]).addTo(map);
      m.on('dragstart', () => { pointDragging = key; });
      m.on('drag', () => movePoint(key, m.getLngLat()));
      m.on('dragend', () => { pointDragging = null; movePoint(key, m.getLngLat()); updateGuide(); });
      pointMarkers[key] = m;
    } else if (pointDragging !== key) {
      m.setLngLat([p.lng, p.lat]);
    }
    const role = key === 'B' || solveMode === 'distance' ? 'object' : 'camera';
    const el = m.getElement();
    if (el.dataset.role !== role) { el.dataset.role = role; el.innerHTML = POINT_ICONS[role]; }
    el.title = `The ${role} · drag to move`;
  }
}

function movePoint(key, ll) {
  const p = { lat: ll.lat, lng: ll.lng };
  if (key === 'A') mapPtA = p; else mapPtB = p;
  if (solveMode === 'size' && mapPtA && mapPtB) setDistance(distM(mapPtA, mapPtB));
  renderMarks();
}

// Clicking cycles: place the camera (A) → place the object (B) + measure → a third click starts over.
function handleMapClick(p) {
  if (solveMode === 'distance') { placeObjectRing(p); return; }
  if (mapPtA && mapPtB) clearMapPoints();
  setMapPoint(mapPtA ? 'object' : 'camera', p);
}

// Size mode: put the camera (A) or the object (B) at p; with both, their distance is D.
// Used by clicks, the right-click menu and pasted coordinates.
function setMapPoint(which, p) {
  if (which === 'camera') mapPtA = p; else mapPtB = p;
  if (mapPtA && mapPtB) setDistance(distM(mapPtA, mapPtB));
  renderMarks();
  updateGuide();
}

function setDistance(d) {
  distance = d;
  distanceFromMap = true;
  document.getElementById('distance-input').value = d.toFixed(1);
  compute();
}

// Distance mode: one click places the object; the ring of radius = solved distance
// is the set of all points the camera could be standing at.
function placeObjectRing(p) {
  if (solvedDistance === null) {
    showToast('Solve the distance first: mark the object on the photo and enter its known size.');
    return false;
  }
  resetMapPoints();
  mapPtA = p;
  objectRing = true;
  renderMarks();
  // Fit the ring as if it sat at longitude 0, then centre on the real point: a ring across
  // the antimeridian would otherwise span the whole world in min/max longitude.
  const ring = ringCoords({ lat: p.lat, lng: 0 }, solvedRange ? solvedRange[1] : solvedDistance);
  const lngs = ring.map(c => c[0]), lats = ring.map(c => c[1]);
  const cam = map.cameraForBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 30 });
  if (cam) map.easeTo({ center: [p.lng, cam.center.lat ?? p.lat], zoom: cam.zoom, bearing: 0, essential: true });
  updateGuide();
  return true;
}

// Keep the ring in sync when the solved distance changes (e.g. known size edited).
function refreshObjectRing() {
  if (solveMode !== 'distance' || !objectRing || mapPtA === null || solvedDistance === null) return;
  renderMarks();
}

function resetMapPoints() {
  objectRing = false;
  mapPtA = null; mapPtB = null;
  renderMarks();
}

function formatMapDist(d) {
  return d >= 1000 ? (d / 1000).toFixed(2) + ' km' : d.toFixed(1) + ' m';
}

// The map's own hint: a pill at the bottom of the map, like the photo's. It says what the map
// wants next (red), or what it measured; it is empty while the map has nothing to do.
// Called from renderMarks() and updateGuide(), so it follows every change of state.
function updateMapHint() {
  const el = document.getElementById('map-hint-text');
  const ready = img !== null && (unknownCam || (sensorW !== null && focalLength !== null)) && pixelSpan > 0;
  let text = '', cls = '';
  if (solveMode === 'distance') {
    if (objectRing && mapPtA && solvedDistance !== null) {
      text = solvedRange
        ? `The camera stood somewhere in this band · ${formatMapDist(solvedRange[0])} to ${formatMapDist(solvedRange[1])}`
        : `The camera stood somewhere on this ring · r = ${formatMapDist(solvedDistance)}`;
      cls = 'done';
    } else if (solvedDistance !== null) {
      text = 'Click where the object is to draw the ring';
    }
  } else if (mapPtA && mapPtB) {
    text = `Camera → object · ${formatMapDist(distM(mapPtA, mapPtB))}`; cls = 'muted';
  } else if (mapPtA) {
    text = "Now click the object's position";
  } else if (mapPtB) {
    text = 'Now click where the camera stood';
  } else if (ready && distance === null) {
    text = 'Click where the camera stood, then the object';
  }
  el.textContent = text;
  el.className = 'step-hint' + (cls ? ' ' + cls : '');
  if (resetBtn) resetBtn.disabled = !mapPtA && !mapPtB;
}

// The map's reset button (top left on the map): clears the points and the distance they gave
function clearMapPoints() {
  resetMapPoints();
  if (solveMode === 'size' && distanceFromMap) {   // the distance the points gave; a typed one stays
    distance = null;
    distanceFromMap = false;
    document.getElementById('distance-input').value = '';
  }
  compute();
}

// Clicking the GPS value in the EXIF card copies it
function copyGPS() {
  if (!exifGPS) return;
  const text = `${exifGPS.lat.toFixed(5)}, ${exifGPS.lng.toFixed(5)}`;
  navigator.clipboard.writeText(text).then(
    () => showToast('Coordinates copied.', 'success', 1800),
    () => {}
  );
}

// One coordinate: decimal or degrees/minutes/seconds, with the hemisphere letter before or
// after it (or a minus sign). Groups: lead letter, d, m, s | d, m, s, trailing letter.
const COORD_BODY = String.raw`(-?\d+(?:\.\d+)?)\s*(?:°|º|d(?![a-z]))?\s*(?:(\d+(?:\.\d+)?)\s*')?\s*(?:(\d+(?:\.\d+)?)\s*")?`;
const COORD_RE   = new RegExp(String.raw`(?<![a-z])([NSEW])\s*${COORD_BODY}|${COORD_BODY}\s*([NSEW](?![a-z]))?`, 'gi');

// "52.520, 13.405", "33.9S 151.2E", "N 52.5 E 13.4", 52°32'43.8"N 13°13'11.6"E, "52,52 13,405" …
// Returns { lat, lng } or null. A hemisphere letter decides the axis, so "13.4E 52.5N" works too.
function parseCoordInput(raw) {
  let s = raw.trim()
    .replace(/[′’ʼ‘]/g, "'").replace(/[″”“]/g, '"').replace(/''/g, '"')
    .replace(/(^|[\s,;:=(])[−–]\s?(?=\d)/g, '$1-');   // typographic minus signs: a "−74" must not turn into 74
  // Decimal commas ("52,52 13,405"), when something else separates the two numbers
  if (/\d,\d/.test(s) && /[\s;]/.test(s)) s = s.replace(/(\d),(\d)/g, '$1.$2');

  const coords = [];
  for (const m of s.matchAll(COORD_RE)) {
    const [d, min, sec, letter] = m[1] ? [m[2], m[3], m[4], m[1]] : [m[5], m[6], m[7], m[8]];
    const mm = min ? parseFloat(min) : 0, ss = sec ? parseFloat(sec) : 0;
    if (coords.length < 2 && (mm >= 60 || ss >= 60)) return null;
    const dir = (letter || '').toUpperCase();
    let v = Math.abs(parseFloat(d)) + mm / 60 + ss / 3600;
    if (d.startsWith('-') || dir === 'S' || dir === 'W') v = -v;
    coords.push({ v, axis: dir === 'N' || dir === 'S' ? 'lat' : dir === 'E' || dir === 'W' ? 'lng' : null,
                  whole: !/[.]/.test(d) && !min && !sec });
  }
  if (coords.length < 2) return null;
  // "52 31.5, 13 24.3" is degrees and minutes without their signs, not 52 and 31.5: not guessed
  if (coords.length >= 4 && coords[0].whole) return null;
  let [a, b] = coords;
  if (a.axis && a.axis === b.axis) return null;            // two latitudes, or two longitudes
  if (a.axis === 'lng' || b.axis === 'lat') [a, b] = [b, a]; // written longitude first
  else if (!a.axis && !b.axis && Math.abs(a.v) > 90 && Math.abs(b.v) <= 90) [a, b] = [b, a];   // plainly lng first
  return validLatLng(a.v, b.v);
}

function validLatLng(lat, lng) {
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

// Coordinates in any form people paste: plain text (above), or a link from a map service.
// Ported from TracePoint's parser (formats after briatlon's coordinatePaste.js).
function parseCoordinates(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 2000) return null;
  if (/^https?:\/\//i.test(s)) {
    const known = parseCoordinateUrl(s);
    if (known !== undefined) return known;
    // A Google Maps place link: "@" is only the middle of the map, the place itself follows as
    // !3dLAT!4dLNG. With several places the map decides. "@…,3a" is Street View: the photo's own spot
    if (/^https?:\/\/([a-z0-9-]+\.)*google\.[a-z.]+\//i.test(s) && !/@[-\d.,]+,3a,/.test(s)) {
      const places = new Map([...s.replace(/%21/g, '!').matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)].map(p => [p[0], p]));
      if (places.size === 1) { const [p] = places.values(); return validLatLng(+p[1], +p[2]); }
    }
    const m = s.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/) ||
              s.match(/[?&](?:q|ll|query|center)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i);
    return m ? validLatLng(+m[1], +m[2]) : null;
  }
  return parseCoordInput(s);
}

// A link from a known map service, read by that service's rules (Yandex writes longitude
// first). undefined: not a service known here, the generic rules get their turn.
function parseCoordinateUrl(s) {
  let url;
  try { url = new URL(s.replace(/\\&/g, '&')); } catch (err) { return null; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const q = url.searchParams, hash = new URLSearchParams(url.hash.slice(1));
  const NUM = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)';
  const pair = (t, sep = ',', lngFirst = false) => {
    const m = (t || '').match(new RegExp(`^\\s*(${NUM})\\s*${sep}\\s*(${NUM})\\s*$`));
    return m ? validLatLng(+m[lngFirst ? 2 : 1], +m[lngFirst ? 1 : 2]) : null;
  };
  if (host === 'maps.apple.com') return pair(q.get('coordinate') ?? q.get('ll') ?? q.get('q'));
  if (host === 'bing.com')       return pair(q.get('cp'), '~');
  if (/^yandex\.[a-z.]+$/.test(host)) return pair(q.get('ll'), ',', true);
  if (host === 'openstreetmap.org' || host === 'osm.org') {
    if (q.has('mlat') && q.has('mlon')) return pair(`${q.get('mlat')},${q.get('mlon')}`);
    const view = hash.get('map')?.split('/');   // #map=zoom/lat/lng
    return view?.length === 3 ? pair(`${view[1]},${view[2]}`) : null;
  }
  if (host === 'earth.google.com') {
    const m = url.pathname.match(/^\/web\/search\/([^/]+)/);
    if (m) { try { const p = pair(decodeURIComponent(m[1])); if (p) return p; } catch (err) { /* not a pair */ } }
  }
  if (q.has('lat') && (q.has('lon') || q.has('lng'))) return pair(`${q.get('lat')},${q.get('lon') ?? q.get('lng')}`);
  return undefined;
}

// Short links carry no coordinates; reading them would mean asking their server where they lead
function isShortMapLink(text) {
  const m = String(text || '').trim().match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?/i);
  if (!m) return false;
  const host = m[1].toLowerCase().replace(/^www\./, '');
  return ['maps.app.goo.gl', 'goo.gl', 'g.co', 'maps.apple', 'binged.it', 'bit.ly', 't.co', 'tinyurl.com'].includes(host) ||
         (/^yandex\./.test(host) && /^\/maps\/-\//.test(m[2] || ''));
}
const SHORT_LINK_NOTE = "Short links can't be read here. Open it and copy the full address.";
const COORD_HELP = 'Enter coordinates as 52.520, 13.405, 52°32\'43.8"N 13°13\'11.6"E or a map link';

/* ─── COORDINATE PINS (as in TracePoint) ─────────────────────── */
// Pasted or typed coordinates drop a numbered pin and the map flies there, in either solve
// mode. A pin is a reference, not a measurement point: click it to put the next point
// (camera, object, or the object of the ring) exactly on it, or right-click the map there.
// Pins live in memory only. The list floats on the map, next to its buttons.
let searchPins = [];   // { lat, lng, marker }
let searchList = null;
const fmtCoords = p => `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;

// Gentle flight: keep the zoom unless zoomed out further than town level
function flyToPin(p) {
  stopSpin();
  const z = map.getZoom() >= 11 ? map.getZoom() : 15;
  const c = map.getContainer();
  if (!c.clientWidth || !c.clientHeight) { map.jumpTo({ center: [p.lng, p.lat], zoom: z }); return; }
  map.flyTo({ center: [p.lng, p.lat], zoom: z, duration: 1200, essential: true });
}

function addSearchPin(coords) {
  if (!map) return;
  const existing = searchPins.find(p => fmtCoords(p) === fmtCoords(coords));
  if (existing) { flyToPin(existing); return; }
  const pin = { lat: coords.lat, lng: coords.lng, marker: null };
  const node = document.createElement('div');
  node.className = 'search-pin';
  node.textContent = searchPins.length + 1;
  node.title = `${fmtCoords(pin)} · click: put the next point here`;
  node.addEventListener('click', e => { e.stopPropagation(); handleMapClick({ lat: pin.lat, lng: pin.lng }); });
  pin.marker = new maplibregl.Marker({ element: node }).setLngLat([pin.lng, pin.lat]).addTo(map);
  searchPins.push(pin);
  renderSearchList();
  flyToPin(pin);
}

function removeSearchPin(i) {
  searchPins[i].marker.remove();
  searchPins.splice(i, 1);
  searchPins.forEach((p, n) => { p.marker.getElement().textContent = n + 1; });   // numbers follow the list
  renderSearchList();
}

function renderSearchList() {
  if (!searchList) {
    searchList = document.createElement('div');
    searchList.className = 'search-list';
    document.getElementById('map-container').appendChild(searchList);
  }
  searchList.innerHTML = '';
  searchPins.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'search-row';
    row.title = 'Go to this location';
    const num = document.createElement('span');
    num.className = 'search-num';
    num.textContent = i + 1;
    const txt = document.createElement('span');
    txt.className = 'search-coords';
    txt.textContent = fmtCoords(p);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'search-del';
    del.title = 'Remove pin';
    del.setAttribute('aria-label', `Remove pin ${i + 1}`);
    del.textContent = '×';
    del.addEventListener('click', e => { e.stopPropagation(); removeSearchPin(i); });
    row.append(num, txt, del);
    row.addEventListener('click', () => flyToPin(p));
    searchList.appendChild(row);
  });
  if (searchPins.length > 1) {
    const clear = document.createElement('div');
    clear.className = 'search-clear';
    clear.textContent = 'Clear all';
    clear.addEventListener('click', () => { searchPins.forEach(p => p.marker.remove()); searchPins = []; renderSearchList(); });
    searchList.appendChild(clear);
  }
  searchList.style.display = searchPins.length ? 'block' : 'none';
}

document.getElementById('coord-input').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { this.value = ''; this.blur(); return; }
  if (e.key !== 'Enter') return;
  const p = parseCoordinates(this.value);
  if (!p) { showToast(isShortMapLink(this.value) ? SHORT_LINK_NOTE : COORD_HELP); return; }
  this.value = '';
  this.blur();
  addSearchPin(p);
});
// A clean paste into the empty field drops the pin at once (as in TracePoint)
document.getElementById('coord-input').addEventListener('paste', function (e) {
  const text = e.clipboardData && e.clipboardData.getData('text');
  const p = this.value === '' && parseCoordinates(text);
  if (p) { e.preventDefault(); this.blur(); addSearchPin(p); }
});

/* ─── PASTE ANYWHERE ─────────────────────────────────────────── */
// Ctrl+V outside text fields: an image opens as the photo, text with coordinates drops a
// pin. An image wins over text ("Copy image" on a web page carries both). Only what is
// pasted is read, on the paste itself: the page never reads the clipboard on its own.
document.addEventListener('paste', e => {
  const t = e.target;
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) return;
  const image = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
  if (image) {
    e.preventDefault();
    loadImage(image, 'Pasted photo');   // no EXIF: the step hint asks for the camera
    return;
  }
  const text = e.clipboardData && e.clipboardData.getData('text');
  if (!text || !text.trim()) return;
  e.preventDefault();
  const p = parseCoordinates(text);
  if (!p) { showToast(isShortMapLink(text) ? SHORT_LINK_NOTE : 'No image or coordinates found in the clipboard.'); return; }
  addSearchPin(p);
});

/* ─── MAP RIGHT-CLICK MENU ───────────────────────────────────── */
// As in TracePoint: the coordinates, copy, put a point here, the main map services and
// TracePoint, then "Open in…" with the rest (formats after briatlon's mapLocationMenu.js).
// MapLibre fires 'contextmenu' only for a right-click without drag, so right-drag still
// rotates. The links are plain hrefs: nothing is sent anywhere until one is clicked.
// The other services count zoom in 256 px tiles, MapLibre in 512 px: one level apart.
const MAP_LINKS = [
  ['Google Maps',   (la, ln) => `https://www.google.com/maps/search/?api=1&query=${la},${ln}`],
  ['Street View',   (la, ln) => `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${la},${ln}`],
  ['Google Earth',  (la, ln) => `https://earth.google.com/web/@${la},${ln},0a,2000d,35y,0h,0t,0r`],
  ['OpenStreetMap', (la, ln, z) => `https://www.openstreetmap.org/?mlat=${la}&mlon=${ln}#map=${z}/${la}/${ln}`]
];
// TracePoint opens a view from its URL hash: #lat,lng,zoom (MapLibre zoom), as ShadowFinder links it
const TRACEPOINT_URL = 'https://kluter.github.io/TracePoint/';
const MAP_MORE_LINKS = [
  ['Apple Maps',  (la, ln, z) => `https://maps.apple.com/?ll=${la},${ln}&q=${la},${ln}&z=${z}`],
  ['Lookmap',     (la, ln, z) => `https://lookmap.skzk.dev/#c=${z - 1}/${la}/${ln}`],
  ['Bing Maps',   (la, ln, z) => `https://www.bing.com/maps?cp=${la}~${ln}&lvl=${z}&sp=point.${la}_${ln}_Pin`],
  ['Mapillary',   (la, ln, z) => `https://www.mapillary.com/app/?lat=${la}&lng=${ln}&z=${z - 1}`],
  ['Yandex Maps', (la, ln, z) => `https://yandex.com/maps/?ll=${ln},${la}&z=${z}&pt=${ln},${la}`],
  ['Baidu Maps',  (la, ln) => `https://api.map.baidu.com/marker?location=${la},${ln}&coord_type=wgs84&title=SiliconAperture&content=${la},${ln}&output=html&src=webapp.siliconaperture`]
];
let mapMenu = null, mapSub = null, mapSubTimer = null;

function hideMapSub()  { clearTimeout(mapSubTimer); if (mapSub) mapSub.style.display = 'none'; }
function hideMapMenu() { if (mapMenu) mapMenu.style.display = 'none'; hideMapSub(); }
// Leaving towards the submenu must not close it on the way: closing waits a moment
function leaveMapSub() { clearTimeout(mapSubTimer); mapSubTimer = setTimeout(hideMapSub, 250); }

// The submenu right of the menu, level with its "Open in…" row; left of it where the map ends
function showMapSub(trigger) {
  clearTimeout(mapSubTimer);
  const box = map.getContainer().getBoundingClientRect();
  const m = mapMenu.getBoundingClientRect(), t = trigger.getBoundingClientRect();
  mapSub.style.display = 'block';
  const w = mapSub.offsetWidth, h = mapSub.offsetHeight;
  const left = m.right - box.left + w > box.width ? m.left - box.left - w + 1 : m.right - box.left - 1;
  mapSub.style.left = `${Math.max(0, left)}px`;
  mapSub.style.top  = `${Math.max(0, Math.min(t.top - box.top, box.height - h))}px`;
}

function showMapMenu(e) {
  const p  = { lat: e.lngLat.lat, lng: e.lngLat.lng };
  const la = p.lat.toFixed(6), ln = p.lng.toFixed(6);
  const z  = Math.round(map.getZoom()) + 1;
  if (!mapMenu) {
    const make = cls => {
      const d = document.createElement('div');
      d.className = cls;
      d.setAttribute('role', 'menu');
      d.style.display = 'none';
      map.getContainer().appendChild(d);
      return d;
    };
    mapMenu = make('map-ctx-menu');
    mapSub  = make('map-ctx-menu map-ctx-sub');
    mapSub.addEventListener('mouseenter', () => clearTimeout(mapSubTimer));
    mapSub.addEventListener('mouseleave', leaveMapSub);
  }
  const add = (parent, tag, cls, text) => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    if (tag === 'button') { n.type = 'button'; n.setAttribute('role', 'menuitem'); }
    parent.appendChild(n);
    return n;
  };
  const link = (parent, text, href) => {
    const a = add(parent, 'a', 'map-ctx-item', text);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.setAttribute('role', 'menuitem');
    a.onclick = hideMapMenu;
    return a;
  };
  mapMenu.innerHTML = '';
  hideMapSub();
  add(mapMenu, 'div', 'map-ctx-head', `${la}, ${ln}`);
  add(mapMenu, 'button', 'map-ctx-item', 'Copy coordinates').onclick = () => {
    hideMapMenu();
    navigator.clipboard.writeText(`${la}, ${ln}`)
      .then(() => showToast('Coordinates copied.', 'success', 1800))
      .catch(() => showToast('Could not copy to clipboard.'));
  };
  // Put a measurement point here: the camera or the object (distance mode: the object, centre of the ring)
  if (solveMode === 'size') {
    add(mapMenu, 'button', 'map-ctx-item', 'The camera stood here').onclick = () => { hideMapMenu(); setMapPoint('camera', p); };
  }
  add(mapMenu, 'button', 'map-ctx-item', 'The object is here').onclick = () => {
    hideMapMenu();
    if (solveMode === 'size') setMapPoint('object', p); else placeObjectRing(p);
  };
  add(mapMenu, 'div', 'map-ctx-divider', '');
  MAP_LINKS.forEach(([label, url]) => link(mapMenu, `Open in ${label}`, url(la, ln, z)).addEventListener('mouseenter', leaveMapSub));
  link(mapMenu, 'Open in TracePoint', `${TRACEPOINT_URL}#${la},${ln},${Math.max(14, Math.round(map.getZoom())).toFixed(2)}`)
    .addEventListener('mouseenter', leaveMapSub);
  // "Open in…" opens the submenu on hover and on click
  const more = add(mapMenu, 'button', 'map-ctx-item map-ctx-more', 'Open in…');
  more.setAttribute('aria-haspopup', 'true');
  more.addEventListener('mouseenter', () => showMapSub(more));
  more.addEventListener('mouseleave', leaveMapSub);
  more.onclick = () => { if (mapSub.style.display === 'none') showMapSub(more); else hideMapSub(); };
  mapSub.innerHTML = '';
  MAP_MORE_LINKS.forEach(([label, url]) => link(mapSub, label, url(la, ln, z)));

  // At the click, flipped so it stays inside the map
  const box = map.getContainer().getBoundingClientRect();
  mapMenu.style.display = 'block';
  const w = mapMenu.offsetWidth, h = mapMenu.offsetHeight;
  mapMenu.style.left = `${Math.max(0, e.point.x + w > box.width  ? e.point.x - w : e.point.x)}px`;
  mapMenu.style.top  = `${Math.max(0, e.point.y + h > box.height ? e.point.y - h : e.point.y)}px`;
}
document.addEventListener('mousedown', e => {
  if (mapMenu && !mapMenu.contains(e.target) && !mapSub.contains(e.target)) hideMapMenu();
});


function setBasemap(tile) {
  if (!map || tile === currentTile || !TILE_SETS[tile]) return;
  currentTile = tile;
  setTileSet(tile);
  document.querySelectorAll('.tile-btn').forEach(b => b.classList.toggle('active-tile', b.dataset.tile === tile));
  scheduleAutosave();
}
document.querySelectorAll('.tile-btn').forEach(btn => btn.addEventListener('click', () => setBasemap(btn.dataset.tile)));

/* ─── KEYBOARD ───────────────────────────────────────────────── */
document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  // Ctrl/Cmd+R and +N are the browser's (reload, new window): they must not wipe the work first
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code !== 'Escape' && document.getElementById('help-card').style.display !== 'none') return;
  // By key position (e.code), not by letter: R and N stay where they are on German or French layouts
  // A key used here is claimed (preventDefault), else the browser also takes it: Firefox's
  // "search when you start typing" would open its find bar with the letter in it
  switch (e.code) {
    case 'KeyR': e.preventDefault(); resetMarks(); break;
    case 'KeyN': e.preventDefault(); northMap();   break;
    case 'Escape':
      document.getElementById('help-card').style.display = 'none';
      hideMapMenu();
      closeCameraPanel();
      break;
  }
});

document.getElementById('btn-help').addEventListener('click', () => {
  document.getElementById('help-card').style.display = 'flex';
});
document.getElementById('btn-help-close').addEventListener('click', () => {
  document.getElementById('help-card').style.display = 'none';
});
document.getElementById('help-card').addEventListener('click', function (e) {
  if (e.target === this) this.style.display = 'none';
});

/* ─── PHOTO / MAP DIVIDER ────────────────────────────────────── */
// --split on #workspace is the photo panel's share of the width. Drag, double-click
// (back to the default 60:40), arrow keys (Shift = bigger steps); the chevron hides the photo.
// Split and hidden state are remembered in this browser.
const workspace = document.getElementById('workspace');
const splitter  = document.getElementById('pane-splitter');
const SPLIT_KEY = 'sa-split';
const HIDDEN_KEY = 'sa-hidden-side';   // "photo" or empty
const SPLIT_DEFAULT = 60, SPLIT_MIN = 30, SPLIT_MAX = 80;   // photo share; the map gets the rest
let splitPct  = SPLIT_DEFAULT;

function storageGet(key)      { try { return localStorage.getItem(key); } catch (err) { return null; } }
function storageSet(key, val) { try { localStorage.setItem(key, val); } catch (err) { /* storage off: not remembered */ } }

function setSplit(pct, save = true) {
  splitPct = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, pct));
  document.getElementById('app').style.setProperty('--split', splitPct + '%');
  splitter.setAttribute('aria-valuenow', Math.round(splitPct));
  if (save) storageSet(SPLIT_KEY, splitPct.toFixed(1));
}

// The chevron hides the photo for a full-width map, and brings it back (as in ShadowFinder).
// The map itself is never hidden.
let photoHidden = false;
function setPhotoHidden(hidden, save = true) {
  photoHidden = hidden;
  workspace.classList.toggle('photo-collapsed', hidden);
  const b = document.getElementById('btn-photo-collapse');
  b.textContent = hidden ? '›' : '‹';
  b.title = hidden ? 'Show photo' : 'Hide photo';
  b.setAttribute('aria-label', b.title);
  if (save) storageSet(HIDDEN_KEY, hidden ? 'photo' : '');
}

const sideHidden = () => photoHidden;   // the photo hidden: nothing to drag

splitter.addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.target.closest('.splitter-chevron') || sideHidden()) return;
  e.preventDefault();
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add('dragging');
  document.body.classList.add('splitter-dragging');
});
splitter.addEventListener('pointermove', e => {
  if (!splitter.hasPointerCapture(e.pointerId)) return;
  const r = workspace.getBoundingClientRect();
  setSplit((e.clientX - r.left) / r.width * 100, false);
});
splitter.addEventListener('lostpointercapture', () => {
  splitter.classList.remove('dragging');
  document.body.classList.remove('splitter-dragging');
  setSplit(splitPct);
});
splitter.addEventListener('dblclick', e => {
  if (e.target.closest('.splitter-chevron') || sideHidden()) return;
  setSplit(SPLIT_DEFAULT);
});
splitter.addEventListener('keydown', e => {
  if (sideHidden() || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  const step = e.shiftKey ? 10 : 2;
  setSplit(splitPct + (e.key === 'ArrowRight' ? step : -step));
});
document.getElementById('btn-photo-collapse').addEventListener('click', () => setPhotoHidden(!photoHidden));

splitter.setAttribute('aria-valuemin', SPLIT_MIN);
splitter.setAttribute('aria-valuemax', SPLIT_MAX);
{
  const saved = parseFloat(storageGet(SPLIT_KEY));
  setSplit(isFinite(saved) ? saved : SPLIT_DEFAULT, false);
  setPhotoHidden(storageGet(HIDDEN_KEY) === 'photo', false);   // a map hidden before stays shown
}

/* ─── AUTOSAVE ───────────────────────────────────────────────── */
// A refresh keeps the work (ported from TracePoint): IndexedDB "siliconaperture", key "state"
// holds the tabs with what was measured on each, the map view and the basemap; key
// "img:<tab id>" holds each tab's photo file. Nothing leaves the browser. Closing a tab
// deletes its saved copy. One browser tab at a time (as in TracePoint): the newest tab takes over
// the saved work, and the one before is covered until it is reloaded (Use here). So there is only
// ever one version of the work. With autosave off, tabs have nothing to do with each other.
const AUTOSAVE_STORE = 'autosave';
let savedView = null;   // the map view as it was saved, for a start without a map
function claimAutosave() { storageSet(TAB_KEY, TAB_ID); }
function ownsAutosave()  { return (storageGet(TAB_KEY) ?? TAB_ID) === TAB_ID; }   // without localStorage: this one
function autosaveIsOff() { return storageGet('sa-autosave') === '0'; }            // switched off, in whichever tab

// Work here that is not saved. Use here would lose it, so such a tab is never covered.
function autosaveTrouble() { return autosavePaused || autosaveFailing || tabs.some(t => t.photoSaveFailed); }

// Another tab was opened, or switched autosave off
function checkOtherTabs() {
  if (!autosaveOn) return;
  if (autosaveIsOff()) {
    const owned = ownsAutosave();
    autosaveOn = false;   // also if it is switched on again elsewhere: that is for the work there
    // That tab has deleted the saved copy, but a save begun here may have come after it
    if (owned || autosavePaused) autosaveClearStore();
    else { clearTimeout(autosaveTimer); autosaveTimer = null; }
  } else if (!ownsAutosave()) {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    if (!autosaveTrouble()) coverTab();
    else showToast('SiliconAperture was opened in another tab, which saves from now on. This tab no longer saves: keep it open until its work is safe.');
  }
  updateAutosaveControls();
}
window.addEventListener('storage', e => { if (e.key === TAB_KEY || e.key === 'sa-autosave') checkOtherTabs(); });

function coverTab() {
  if (document.getElementById('other-tab')) return;
  const cover = document.createElement('div');
  cover.id = 'other-tab';
  cover.setAttribute('role', 'alert');
  const text = document.createElement('span');
  text.textContent = 'SiliconAperture is open in another tab.';
  const use = document.createElement('button');
  use.type = 'button';
  use.className = 'btn-primary';
  use.textContent = 'Use here';
  use.title = 'Reload this tab with the saved work, and save from here';
  use.onclick = () => location.reload();   // this is the newest tab then
  cover.append(text, use);
  document.body.appendChild(cover);
  document.getElementById('app').inert = true;   // the keyboard cannot reach what is under it either
  use.focus();
}
// Keys, pasting and dropping stay out of the page under the cover: what they changed could not be saved
['keydown', 'paste', 'drop'].forEach(type => window.addEventListener(type, e => {
  if (!document.getElementById('other-tab') || (type === 'keydown' && ['Tab', 'Enter', ' '].includes(e.key))) return;
  e.stopPropagation();
  e.preventDefault();
}, true));

// A connection the browser closes later (site data cleared, storage trouble) is opened again on the
// next use, as in TracePoint. A first open that fails is not tried again: the restore never saw what
// is saved, so a later write could replace it.
let autosaveDbWorked = false;
function openAutosaveDb() {
  if (!autosaveDb) autosaveDb = new Promise((resolve, reject) => {
    const req = indexedDB.open('siliconaperture', 1);
    req.onupgradeneeded = () => req.result.createObjectStore(AUTOSAVE_STORE);
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { autosaveDb = null; };   // closed by the browser
      // Another page deleting or upgrading the database must not wait on this one
      db.onversionchange = () => { db.close(); autosaveDb = null; };
      autosaveDbWorked = true;
      resolve(db);
    };
    req.onblocked = () => reject(new Error('autosave database blocked by another tab'));
    req.onerror   = () => { if (autosaveDbWorked) autosaveDb = null; reject(req.error); };
  });
  return autosaveDb;
}

// One transaction on the store; resolves with the result of the request fn returns (if any).
// commit: fn makes all its requests at once, so the transaction is committed right away. Without
// that, it waits for the page to handle their results, which a page being closed no longer does.
function autosaveTx(mode, fn, commit = false) {
  const open = () => openAutosaveDb().then(db => db.transaction(AUTOSAVE_STORE, mode));
  return open().catch(err => {
    if (err?.name !== 'InvalidStateError' || !autosaveDbWorked) throw err;
    autosaveDb = null;   // the connection was closed without a word
    return open();
  }).then(tx => new Promise((resolve, reject) => {
    const req = fn(tx.objectStore(AUTOSAVE_STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
    if (commit) tx.commit?.();
  }));
}

const FAILED_NOTE = "Autosave isn't working: browser storage is full or blocked. Your latest changes are not saved in this browser.";
const photoNote = t => `The photo "${t.name}" could not be saved: browser storage may be full. Its measurements are saved separately. Keep the photo file: after a reload, adding it again brings them back.`;

// What is not saved, the most serious first; '' when everything is
function troubleText() {
  if (!autosaveOn) return '';
  if (autosavePaused) return PAUSED_NOTE;
  if (autosaveFailing) return FAILED_NOTE;
  const t = tabs.find(t => t.photoSaveFailed);
  return t ? photoNote(t) : '';
}
// As in TracePoint: one message when something stops being saved, and a note next to Autosave until
// everything is saved again
function showAutosaveTrouble() {
  const text = troubleText(), note = document.getElementById('autosave-note');
  if (text && !autosaveWarned) showToast(text);
  autosaveWarned = text;
  note.hidden = !text;
  note.title = text;
}
function autosaveWriteFailed() {
  autosaveFailing = true;
  showAutosaveTrouble();
}

// Looked up before every write, so a tab can never write over the work of a newer one
function autosaveWrites() {
  return autosaveOn && autosaveReady && !autosaveClearing && !autosavePaused && ownsAutosave() && !autosaveIsOff();
}

// Saves shortly after the last change, and at the latest 2 s after the first one that waits
function scheduleAutosave() {
  if (!autosaveWrites()) return;
  const now = performance.now();
  if (autosaveTimer === null) autosaveSince = now;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveWrite, Math.max(0, Math.min(400, autosaveSince + 2000 - now)));
}

// A photo tab's measurements as they are now: the shown tab's from the page, the others' snapshots
const tabState = t => t === liveTab ? (t.file ? captureState() : null) : t.state;

function autosaveWrite() {
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  if (!autosaveWrites()) return;
  const c = map ? map.getCenter() : null;   // (without a map, the saved view stays as it was)
  const data = {
    v: 1,
    active: activeTab,
    tabs: tabs.map(t => ({ id: t.id, name: t.name, hasFile: hasPhoto(t), photo: photoInfo(t), exif: !!t.exifDone,
                           state: tabState(t) })),
    map: c ? { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() } : savedView,
    basemap: currentTile
  };
  const savedIds = tabs.filter(hasPhoto).map(t => t.id);
  const json = savedIds.length ? JSON.stringify(data) : null;
  // The measurements have a transaction of their own, so a photo that does not fit cannot undo
  // them. The photos follow once they are saved: until then, the older copy still needs its own.
  autosaveRunning++;
  autosaveTx('readwrite', store => {
    if (json) store.put(json, 'state'); else store.delete('state');
  }, true).finally(() => { autosaveRunning--; }).then(() => {
    autosaveFailing = false;   // it works (again)
    showAutosaveTrouble();
    autosaveTidyPhotos(savedIds);
  }, autosaveWriteFailed);
}

// Photos of closed tabs go, missing ones are put back. savedIds: the tabs in the state just saved;
// those open now stay too. A failure needs no message, the measurements are saved: the next save
// tries again.
function autosaveTidyPhotos(savedIds) {
  if (!autosaveWrites()) return;
  let have = new Set(), freed = false;
  autosaveTx('readwrite', store => {
    const keep = new Set([...savedIds, ...tabs.filter(hasPhoto).map(t => t.id)].map(id => 'img:' + id));
    store.getAllKeys().onsuccess = e => {
      have = new Set(e.target.result);
      have.forEach(k => { if (k !== 'state' && !keep.has(k)) { store.delete(k); freed = true; } });
    };
  }).then(() => {
    if (freed) tabs.forEach(t => { t.photoSaveFailed = false; });   // there is room again: try once more
    tabs.forEach(t => { if (!have.has('img:' + t.id) && !t.photoSaveFailed) autosavePutImage(t); });
  }).catch(() => {});
}

// One photo. A failed one is not tried again with every edit, only once there may be room for it.
function autosavePutImage(t) {
  if (!autosaveWrites() || !t.file || !tabs.includes(t)) return;
  const file = t.file, key = 'img:' + t.id;
  autosaveTx('readwrite', store => { store.put(file, key); }, true).then(() => false, () => true).then(failed => {
    if (t.file !== file || t.photoSaveFailed === failed) return;
    t.photoSaveFailed = failed && tabs.includes(t);
    showAutosaveTrouble();
  });
}

// Saves everything there is now, photos that did not fit before too
function autosaveAgain() {
  autosaveFailing = false;
  tabs.forEach(t => { t.photoSaveFailed = false; });
  autosaveWrite();
}

// Runs once at start: puts the saved tabs, map view and basemap back
async function autosaveRestore() {
  if (!autosaveOn) { await autosaveClearStore(); autosaveReady = true; return; }
  claimAutosave();   // the tab before is covered now
  try { await openAutosaveDb(); }
  catch (err) { autosaveReady = true; return; }   // no IndexedDB here: work without autosave (nothing can be written either)
  await restoreSaved();
  autosaveReady = true;
  autosaveWrite();   // tidies photos the saved state no longer lists
}

const readState = async () => (await autosaveTx('readonly', store => store.get('state'))) ?? null;
async function readPhoto(id) {
  const file = await autosaveTx('readonly', store => store.get('img:' + id));
  return file instanceof Blob ? file : null;
}

// A saved state, and its tabs that have a photo; throws when it is not one
function parseSaved(json) {
  const data = JSON.parse(json);
  if (!Array.isArray(data?.tabs)) throw new Error('not a saved state');
  return { data, list: data.tabs.filter(td => td && typeof td.id === 'string' && td.hasFile) };
}

// Reads all a saved state needs before anything on screen changes. A photo that cannot be read
// costs only itself: its tab keeps the measurements, and the stored photo stays.
async function readSaved(json) {
  const { data, list } = parseSaved(json), restored = [];
  for (const td of list) {
    const file = await readPhoto(td.id).catch(() => null);
    // exif: older saves did not say; their tabs had it read before they were saved
    restored.push({ ...emptyTab(), id: td.id, name: td.name ?? null, file, lost: file ? null : td.photo || {},
                    state: td.state || null, exifDone: td.exif !== false, opened: true });
  }
  if (restored.length) await mapReady;   // (the map can take seconds: a photo may be opened meanwhile)
  return { data, restored };
}

// Shows it, next to what is open. If that fails, for whatever reason, the saved copy is kept and
// autosave pauses: deleting it would turn an error in here into lost work. Returns whether it worked.
async function showSaved({ data, restored }) {
  const shown = tabs[activeTab], own = tabs.filter(hasPhoto);
  try {
    if (restored.length && own.length) {
      // A photo opened while the saved work was read: it stays shown, the saved tabs go before it
      tabs = [...restored, ...own];
      activeTab = tabs.indexOf(shown);
      if (activeTab < 0) { activeTab = tabs.length - 1; await showTab(tabs[activeTab]); }
      else renderTabs();
    } else if (restored.length) {
      const activeId = data.tabs[data.active]?.id;
      tabs = restored;
      activeTab = Math.max(0, tabs.findIndex(t => t.id === activeId));
      stopSpin();
      savedView = data.map || null;
      if (map && data.map) map.jumpTo({ center: data.map.center, zoom: data.map.zoom, bearing: data.map.bearing, pitch: data.map.pitch });
      if (TILE_SETS[data.basemap]) { if (map) setBasemap(data.basemap); else currentTile = data.basemap; }
      await showTab(tabs[activeTab]);
    }
    return true;
  } catch (err) {
    console.error('SiliconAperture: the saved work could not be shown.', err);
    pauseAutosave();
    tabs = own.length ? own : [emptyTab()];
    activeTab = Math.max(0, tabs.indexOf(shown));
    await showTab(tabs[activeTab]);
    return false;
  }
}

async function restoreSaved() {
  let saved = null;
  try {
    const json = await readState();
    if (json !== null) saved = await readSaved(json);
  } catch (err) {   // it is there, but cannot be read: the next save would replace it
    console.error('SiliconAperture: the saved work could not be read.', err);
    pauseAutosave();
    return false;
  }
  return saved ? showSaved(saved) : true;
}

const PAUSED_NOTE = 'Your saved work could not be read. Autosave is paused so it is not overwritten, and new work is not saved. Use Retry at the top, or Clear to delete the saved work.';

// Saved work that cannot be read or shown is kept, never deleted: nothing is written over it
function pauseAutosave() {
  autosavePaused = true;
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  updateAutosaveControls();   // says so (showAutosaveTrouble)
}

// Retry: reads the saved work again, and puts it before what was opened since
async function retryAutosave() {
  if (!autosavePaused) return;
  autosavePaused = false;
  autosaveReady = false;   // nothing is written until it is read
  updateAutosaveControls();
  const ok = await restoreSaved();
  autosaveReady = true;
  if (!ok) return;
  autosaveAgain();
  showToast('Your saved work is back, and autosave goes on.', 'success');
}

// Deletes the saved copy; resolves to whether that worked
function autosaveClearStore() {
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  autosaveClearing++;
  return autosaveTx('readwrite', store => { store.clear(); }, true)
    .then(() => {   // nothing left to protect
      autosavePaused = autosaveFailing = false;
      tabs.forEach(t => { t.photoSaveFailed = false; });
      return true;
    }, () => false)
    .finally(() => { autosaveClearing--; updateAutosaveControls(); });
}
const NOT_DELETED = "the saved copy could not be deleted. Clear this site's data in the browser settings.";

// The Autosave switch (as in TracePoint): off deletes the saved copy and holds in every open tab. On
// is for the work in this tab only, so not while another tab has switched it on: the saved copy is
// the work there.
function setAutosave(on) {
  if (on && storageGet('sa-autosave') === '1') {
    showToast('Autosave is already on in another tab. To save here, reload this tab: it then shows the saved work instead of its own.');
    updateAutosaveControls();
    return;
  }
  autosaveOn = on;
  storageSet('sa-autosave', on ? '1' : '0');
  if (on) claimAutosave();
  autosaveClearStore().then(ok => {
    if (on) {
      autosaveAgain();
      showToast('Autosave on: your work is kept in this browser.', 'success');
    } else if (!autosaveOn) {
      showToast(ok ? 'Autosave off: the saved copy was deleted.' : 'Autosave is off, but ' + NOT_DELETED, ok ? 'success' : 'error');
    }
  });
}

// Clear: delete the saved copy and start empty
function clearSaved() {
  if (!ownsAutosave()) return showToast('Another SiliconAperture tab saves now: clear the saved work there.');
  if (!confirm((autosavePaused ? 'Your saved work could not be read. Clear deletes it for good.\n\n' : '') +
               'Delete the saved photos and measurements and start empty? This cannot be undone.')) return;
  autosaveClearStore().then(ok => {
    if (!ok) { scheduleAutosave(); return showToast('Nothing was cleared: ' + NOT_DELETED); }
    tabs = [emptyTab()];
    activeTab = 0;
    showTab(tabs[0]);
    autosaveWrite();   // a save that was still running may have put something back
    if (map) { showWholeGlobe(); map.once('moveend', startIdleSpin); }
    showToast('Saved work cleared.', 'success');
  });
}

// The header's autosave switch and Clear (right of the photo tabs, before Try the Demo and GitHub).
// Clear is live only when there is saved work this tab owns.
function updateAutosaveControls() {
  const swAutosave = document.getElementById('sw-autosave'), btnClearSaved = document.getElementById('btn-clear-saved');
  swAutosave.checked = autosaveOn;
  const owner = ownsAutosave();
  btnClearSaved.disabled = !(autosaveOn && owner && (autosavePaused || tabs.some(hasPhoto)));
  document.getElementById('btn-retry-saved').style.display = autosavePaused ? '' : 'none';
  showAutosaveTrouble();
  document.getElementById('autosave-ctl').classList.toggle('not-owner', autosaveOn && !owner);
  btnClearSaved.title = owner
    ? 'Delete the saved photos and measurements and start empty'
    : 'Another SiliconAperture tab saves now: this one does not.';
}
document.getElementById('sw-autosave').addEventListener('change', e => { setAutosave(e.target.checked); updateAutosaveControls(); });
document.getElementById('btn-clear-saved').addEventListener('click', clearSaved);
document.getElementById('btn-retry-saved').addEventListener('click', retryAutosave);
document.getElementById('autosave-note').addEventListener('click', e => showToast(e.currentTarget.title));
document.getElementById('btn-demo-top').addEventListener('click', loadDemo);
updateAutosaveControls();

// Leaving or hiding the page saves what is still waiting, or was changed during a save still running
function flushAutosave() { if (autosaveTimer !== null || autosaveRunning) autosaveWrite(); }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushAutosave();
  else checkOtherTabs();   // a page the browser had frozen missed the event
});
window.addEventListener('pagehide', flushAutosave);

/* ─── RESIZE ─────────────────────────────────────────────────── */
// Panels change size with the window and with the divider: follow both.
new ResizeObserver(() => {
  resizeCanvas();
  if (img && needsFit) fitImage();
  drawCanvas();
}).observe(container);
new ResizeObserver(() => { if (map) map.resize(); }).observe(document.getElementById('map-container'));

/* ─── INIT ───────────────────────────────────────────────────── */
populateCameraDropdown();
renderTabs();
resizeCanvas();
initMap();
updateGuide();
autosaveRestore();
