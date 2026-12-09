// Media analysis for the AI Director: Claude can see images but can't watch video or
// hear audio, so we sample frames and summarise motion, loudness and musical beats.

const cache = new Map(); // `${mediaId}:${hasPeaks}` -> Promise<analysis>
const FRAME_W = 480;

export function analyzeMedia(media) {
  const key = `${media.id}:${!!media.peaks}`;
  if (!cache.has(key)) cache.set(key, run(media).catch((e) => { cache.delete(key); throw e; }));
  return cache.get(key);
}

async function run(media) {
  const out = { energy: null, motion: null, sceneCuts: [], frames: [], bpm: null, beats: [] };
  if (media.peaks) {
    out.energy = energyPerSec(media);
    if (media.type === 'audio') Object.assign(out, detectBeats(media));
  }
  if (media.type === 'video') Object.assign(out, await scanVideo(media));
  if (media.type === 'image') out.frames = [{ t: 0, data: frameData(media.img, media.width, media.height) }];
  return out;
}

// ---------- audio ----------
function energyPerSec(media) {
  const { peaks, peaksPerSec: pps } = media;
  const secs = Math.ceil(peaks.length / pps);
  const vals = [];
  for (let s = 0; s < secs; s++) {
    let sum = 0, n = 0;
    for (let i = s * pps; i < Math.min(peaks.length, (s + 1) * pps); i++) { sum += peaks[i]; n++; }
    vals.push(n ? sum / n : 0);
  }
  const max = Math.max(...vals, 1e-6);
  return vals.map((v) => Math.min(9, Math.round((v / max) * 9))).join('');
}

/** Rough tempo + beat grid from the peak envelope (autocorrelation of onsets). */
function detectBeats(media) {
  const { peaks: p, peaksPerSec: pps } = media;
  const n = p.length;
  if (n < pps * 4) return { bpm: null, beats: [] };
  const on = new Float32Array(n);
  for (let i = 1; i < n; i++) on[i] = Math.max(0, p[i] - p[i - 1]);
  let best = -1, bestBpm = 0;
  for (let bpm = 60; bpm <= 180; bpm += 0.5) {
    const lag = (60 / bpm) * pps;
    let s = 0, c = 0;
    for (let i = 0; i + lag < n; i += 1) { s += on[i] * on[Math.round(i + lag)]; c++; }
    // mild preference for common tempos (90–140) to reduce half/double-time errors
    const score = (s / Math.max(1, c)) * (bpm >= 90 && bpm <= 140 ? 1.1 : 1);
    if (score > best) { best = score; bestBpm = bpm; }
  }
  const lag = (60 / bestBpm) * pps;
  let bestPhase = 0, bestSum = -1;
  for (let ph = 0; ph < lag; ph++) {
    let s = 0;
    for (let i = ph; i < n; i += lag) s += on[Math.round(i)];
    if (s > bestSum) { bestSum = s; bestPhase = ph; }
  }
  const beats = [];
  for (let i = bestPhase; i < n && beats.length < 240; i += lag) beats.push(+(i / pps).toFixed(2));
  return { bpm: bestBpm, beats };
}

// ---------- video ----------
const once = (el, ev) => new Promise((res, rej) => {
  const ok = () => { el.removeEventListener('error', bad); res(); };
  const bad = () => { el.removeEventListener(ev, ok); rej(new Error('decode failed')); };
  el.addEventListener(ev, ok, { once: true });
  el.addEventListener('error', bad, { once: true });
});

function frameData(src, w, h) {
  const c = document.createElement('canvas');
  c.width = FRAME_W;
  c.height = Math.max(2, Math.round(FRAME_W * ((h || 9) / (w || 16))));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7).split(',')[1];
}

async function scanVideo(media) {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = media.url;
  await once(v, 'loadeddata');
  const dur = media.duration;

  // 1) motion / scene changes on a tiny grayscale thumbnail
  const step = Math.max(0.5, dur / 240);
  const small = document.createElement('canvas');
  small.width = 32;
  small.height = 18;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  let prev = null;
  const diffs = []; // [time, meanAbsDiff]
  for (let t = 0; t < dur - 0.05; t += step) {
    v.currentTime = t;
    await once(v, 'seeked');
    sctx.drawImage(v, 0, 0, 32, 18);
    const px = sctx.getImageData(0, 0, 32, 18).data;
    const g = new Float32Array(32 * 18);
    for (let i = 0; i < g.length; i++) g[i] = px[i * 4] * 0.3 + px[i * 4 + 1] * 0.59 + px[i * 4 + 2] * 0.11;
    if (prev) {
      let d = 0;
      for (let i = 0; i < g.length; i++) d += Math.abs(g[i] - prev[i]);
      diffs.push([t, d / g.length]);
    }
    prev = g;
  }
  const secs = Math.ceil(dur);
  const perSec = new Array(secs).fill(0);
  for (const [t, d] of diffs) { const s = Math.min(secs - 1, Math.floor(t)); perSec[s] = Math.max(perSec[s], d); }
  const motion = perSec.map((d) => Math.min(9, Math.floor(d / 3))).join('');
  const mean = diffs.reduce((a, [, d]) => a + d, 0) / Math.max(1, diffs.length);
  const sd = Math.sqrt(diffs.reduce((a, [, d]) => a + (d - mean) ** 2, 0) / Math.max(1, diffs.length));
  const sceneCuts = diffs.filter(([, d]) => d > Math.max(25, mean + 3 * sd)).map(([t]) => +t.toFixed(1)).slice(0, 80);

  // 2) evenly spaced frames for Claude's vision
  const count = Math.max(1, Math.min(10, Math.ceil(dur / 4)));
  const frames = [];
  for (let i = 0; i < count; i++) {
    const t = Math.min(dur - 0.05, ((i + 0.5) * dur) / count);
    v.currentTime = t;
    await once(v, 'seeked');
    frames.push({ t, data: frameData(v, v.videoWidth, v.videoHeight) });
  }
  v.removeAttribute('src');
  v.load();
  return { motion, sceneCuts, frames };
}
