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
