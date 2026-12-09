// AI Director: chat with Claude, which edits the project through tool calls.
// The browser runs the agent loop (tools execute here, against the live project);
// the local server relays each turn to the Claude API so the API key never reaches the page.
import {
  store, emit, checkpoint, commit, softChange, getClip, clipEnd, clipKind, isVisual, trackKind,
  makeMediaClip, makeTextClip, makeColorClip, prevAdjacent, projectDuration, ASPECTS, DEFAULT_TRANSFORM, clamp, select,
} from './state.js';
import { h, toast } from './ui.js';
import { analyzeMedia } from './analysis.js';
import { importBlob } from './media.js';
import { LOOPS, synthLoop } from './synth.js';
import { TEXT_PRESETS } from './panels.js';

const MAX_TURNS = 14;
const r2 = (v) => Math.round(v * 100) / 100;
const HEX = /^#[0-9a-f]{6}$/i;

let panel, log, input, sendBtn, stopBtn, visionChk, statusBox;
let convo = []; // Anthropic messages, appended only (thinking blocks are passed back unchanged)
const shownMedia = new Set(); // media whose frames Claude has already seen in this conversation
let busy = false;
let abort = null;

// ---------- server calls ----------
async function post(path, body, signal) {
  let res;
  try {
    res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('Cannot reach the ClipCut server. Start it with "npm start".');
  }
  const data = await res.json().catch(() => ({ error: `Server error ${res.status}` }));
  if (!res.ok) {
    const err = new Error(data.error || `Error ${res.status}`);
    err.needsKey = data.needsKey;
    throw err;
  }
  return data;
}

// ---------- project snapshot for Claude ----------
function clipSummary(c) {
  const o = { id: c.id, track: c.track, start: r2(c.start), duration: r2(c.duration), end: r2(clipEnd(c)) };
  if (c.type === 'media') {
    o.media_id = c.mediaId;
    o.source_in = r2(c.in);
    if (c.speed !== 1) o.speed = c.speed;
    if (c.volume !== 1) o.volume = c.volume;
    if (c.muted) o.muted = true;
  }
  if (c.type === 'color') o.color = c.color;
  if (c.type === 'text') { o.text = c.text; o.animation = c.anim; o.position = c.style?.pos; }
  if (c.fadeIn) o.fade_in = c.fadeIn;
  if (c.fadeOut) o.fade_out = c.fadeOut;
  if (c.transition && c.transition.type !== 'none') o.transition = `${c.transition.type} ${c.transition.duration}s`;
  if (c.preset && c.preset !== 'none') o.look = c.preset;
  if (c.motion && c.motion !== 'none') o.motion = c.motion;
  if (c.transform) {
    const t = {};
    for (const [k, v] of Object.entries(c.transform)) if (v !== DEFAULT_TRANSFORM[k]) t[k] = v;
    if (Object.keys(t).length) o.transform = t;
  }
  return o;
}

async function projectState() {
  const p = store.project;
  const media = [];
  for (const m of store.media.values()) {
    let a = null;
    try { a = await analyzeMedia(m); } catch { /* analysis is best-effort */ }
    const e = { id: m.id, name: m.name, type: m.type };
    if (m.type !== 'image') e.duration = r2(m.duration);
    if (m.width) e.size = `${m.width}x${m.height}`;
    if (m.type === 'video') e.has_audio = m.hasAudio !== false;
    if (m.source?.kind === 'spotify') e.song = `${m.source.title} — ${m.source.artist}`;
    if (a?.energy) e.energy_per_sec = a.energy;
    if (a?.motion) e.motion_per_sec = a.motion;
    if (a?.sceneCuts?.length) e.scene_cuts = a.sceneCuts;
    if (a?.bpm) { e.bpm = a.bpm; e.beats = a.beats; }
    media.push(e);
  }
  const clips = [...p.clips].sort((a, b) => a.track.localeCompare(b.track) || a.start - b.start).map(clipSummary);
  return { aspect: p.aspect, resolution: `${p.width}x${p.height}`, total_duration: r2(projectDuration()), playhead: r2(store.time), media, clips };
}

async function frameBlocks(m) {
  const a = await analyzeMedia(m);
  if (!a.frames.length) return [];
  const blocks = [{ type: 'text', text: `Frames from media ${m.id} "${m.name}" (source time in seconds):` }];
  for (const f of a.frames) {
    blocks.push({ type: 'text', text: `t=${f.t.toFixed(1)}` });
    blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.data } });
  }
  return blocks;
}

// ---------- tool execution (direct project edits; the whole AI run is one undo step) ----------
const P = () => store.project;
const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v, lo, hi, def) => (fin(v) ? clamp(v, lo, hi) : def);

function needClip(id) {
  const c = getClip(id);
  if (!c) throw new Error(`No clip with id "${id}". Call get_project_state for current ids.`);
  return c;
}
function needVisual(id) {
  const c = needClip(id);
  if (!isVisual(c)) throw new Error(`Clip ${id} is not a video, image or color clip.`);
  return c;
}
function sourceLimit(c) {
  const m = c.type === 'media' ? store.media.get(c.mediaId) : null;
  return m && m.type !== 'image' ? (m.duration - c.in) / (c.speed || 1) : Infinity;
}
const PRESET_BY_ID = Object.fromEntries(TEXT_PRESETS.map((p) => [p.id, p]));

const TOOLS = {
  get_project_state: () => projectState(),

  clear_timeline() {
    const n = P().clips.length;
    P().clips = [];
    store.selected = null;
    return `Removed ${n} clips.`;
  },

  add_media_clip(a) {
    const m = store.media.get(a.media_id);
    if (!m) throw new Error(`Unknown media_id "${a.media_id}".`);
    const kind = m.type === 'audio' ? 'audio' : 'video';
    if (trackKind(a.track) !== kind) throw new Error(`${m.type} media can't go on ${a.track}; use ${kind === 'audio' ? 'A1 or A2' : 'V1 or V2'}.`);
    const c = makeMediaClip(m, a.track, Math.max(0, a.start || 0));
    if (m.type === 'image') c.duration = num(a.duration, 0.1, 3600, 5);
    else {
      c.speed = num(a.speed, 0.25, 4, 1);
      c.in = num(a.source_in, 0, Math.max(0, m.duration - 0.1), 0);
      const max = (m.duration - c.in) / c.speed;
      c.duration = num(a.duration, 0.1, max, max);
    }
    P().clips.push(c);
    return { clip_id: c.id, start: r2(c.start), duration: r2(c.duration), end: r2(clipEnd(c)) };
  },

  update_clip(a) {
    const c = needClip(a.clip_id);
    if (a.track) {
      if (trackKind(a.track) !== clipKind(c)) throw new Error(`Clip ${c.id} can't move to ${a.track} (wrong track type).`);
      c.track = a.track;
    }
    if (fin(a.start)) c.start = Math.max(0, a.start);
    if (c.type === 'media') {
      const m = store.media.get(c.mediaId);
      if (fin(a.speed) && m?.type !== 'image') { const old = c.speed || 1; c.speed = clamp(a.speed, 0.25, 4); c.duration = (c.duration * old) / c.speed; }
      if (fin(a.source_in) && m && m.type !== 'image') c.in = clamp(a.source_in, 0, Math.max(0, m.duration - 0.1));
      if (fin(a.volume)) c.volume = clamp(a.volume, 0, 2);
      if (typeof a.muted === 'boolean') c.muted = a.muted;
    }
    if (fin(a.duration)) c.duration = Math.max(0.1, a.duration);
    c.duration = Math.max(0.1, Math.min(c.duration, sourceLimit(c)));
    if (c.type !== 'text') {
      if (fin(a.fade_in)) c.fadeIn = clamp(a.fade_in, 0, c.duration);
      if (fin(a.fade_out)) c.fadeOut = clamp(a.fade_out, 0, c.duration);
    }
    return clipSummary(c);
  },

  split_clip({ clip_id, at }) {
    const c = needClip(clip_id);
    if (!(at > c.start + 0.05 && at < clipEnd(c) - 0.05)) throw new Error(`Split time ${at} is not inside clip ${clip_id} (${r2(c.start)}–${r2(clipEnd(c))}).`);
    const off = at - c.start;
    const b = structuredClone(c);
    b.id = 'c' + Math.random().toString(36).slice(2, 10);
    b.start = at;
    b.duration = c.duration - off;
    if (c.type === 'media') b.in = c.in + off * (c.speed || 1);
    if (b.transition) b.transition = { type: 'none', duration: 0.8 };
    if ('fadeIn' in b) b.fadeIn = 0;
    if ('fadeOut' in c) c.fadeOut = 0;
    c.duration = off;
    P().clips.push(b);
    return { left_id: c.id, right_id: b.id };
  },

  delete_clips({ clip_ids }) {
    const ids = new Set(clip_ids);
    const before = P().clips.length;
    P().clips = P().clips.filter((c) => !ids.has(c.id));
    if (ids.has(store.selected)) store.selected = null;
    return `Deleted ${before - P().clips.length} of ${ids.size} clips.`;
  },

  close_gaps({ track }) {
    let t = 0;
    for (const c of P().clips.filter((x) => x.track === track).sort((x, y) => x.start - y.start)) {
      if (c.start > t) c.start = t;
      t = Math.max(t, clipEnd(c));
    }
    return `Track ${track} now ends at ${r2(t)}s.`;
  },

  set_transition({ clip_id, type, duration }) {
    const c = needVisual(clip_id);
    c.transition = { type, duration: num(duration, 0.1, 5, 0.8) };
    if (type !== 'none' && !prevAdjacent(c)) return `Set, but no clip ends exactly at ${r2(c.start)}s on ${c.track}, so it reveals over the background.`;
    return 'OK';
  },

  set_look(a) {
    const c = needVisual(a.clip_id);
    if (a.preset) c.preset = a.preset;
    if (a.motion) c.motion = a.motion;
    for (const k of ['brightness', 'contrast', 'saturate', 'hue', 'blur', 'grayscale', 'sepia', 'vignette']) {
      if (fin(a[k])) c.fx[k] = a[k];
    }
    return 'OK';
  },

  set_transform(a) {
    const c = needVisual(a.clip_id);
    const t = { ...DEFAULT_TRANSFORM, ...c.transform };
    if (a.fit) t.fit = a.fit;
    if (fin(a.scale)) t.scale = clamp(a.scale, 0.05, 6);
    if (fin(a.x)) t.x = clamp(a.x, -1.5, 1.5);
    if (fin(a.y)) t.y = clamp(a.y, -1.5, 1.5);
    if (fin(a.rotation)) t.rotation = a.rotation;
    if (fin(a.opacity)) t.opacity = clamp(a.opacity, 0, 1);
    if (typeof a.mirror === 'boolean') t.flipH = a.mirror;
    c.transform = t;
    return 'OK';
  },

  add_caption(a) {
    const preset = PRESET_BY_ID[a.style] || TEXT_PRESETS[0];
    const style = { ...preset.style };
    if (a.position) style.pos = a.position;
    if (a.color && HEX.test(a.color)) style.color = a.color;
    if (fin(a.font_size)) style.size = clamp(a.font_size, 16, 220);
    const c = makeTextClip(String(a.text), Math.max(0, a.start || 0), num(a.duration, 0.2, 600, 3), style, a.animation || preset.anim);
    P().clips.push(c);
    return { clip_id: c.id };
  },

  update_caption(a) {
    const c = needClip(a.clip_id);
    if (c.type !== 'text') throw new Error(`Clip ${c.id} is not a caption.`);
    if (typeof a.text === 'string') { c.text = a.text; c.name = a.text; }
    if (a.animation) c.anim = a.animation;
    if (a.position) c.style.pos = a.position;
    if (a.color && HEX.test(a.color)) c.style.color = a.color;
    if (a.highlight_color && HEX.test(a.highlight_color)) c.style.highlight = a.highlight_color;
    if (fin(a.font_size)) c.style.size = clamp(a.font_size, 16, 220);
    if (typeof a.uppercase === 'boolean') c.style.uppercase = a.uppercase;
    if (fin(a.box_opacity)) c.style.bgOpacity = clamp(a.box_opacity, 0, 1);
    return 'OK';
  },

  add_color_clip(a) {
    if (!HEX.test(a.color)) throw new Error('color must be #rrggbb');
    const c = makeColorClip(a.color, a.track, Math.max(0, a.start || 0), num(a.duration, 0.1, 3600, 3));
    P().clips.push(c);
    return { clip_id: c.id };
  },

  async add_generated_music({ style, start, duration }) {
    const cfg = LOOPS[style];
    if (!cfg) throw new Error(`Unknown style ${style}`);
    const media = await importBlob(await synthLoop(style), `${cfg.label} (AI).wav`);
    const s = Math.max(0, start || 0);
    const end = s + num(duration, 1, 3600, 30);
    const ids = [];
    let last = null;
    for (let t = s; t < end - 0.05;) {
      const c = makeMediaClip(media, 'A1', t);
      c.duration = Math.min(media.duration, end - t);
      c.volume = 0.8;
      P().clips.push(c);
      ids.push(c.id);
      last = c;
      t += c.duration;
    }
    if (last) last.fadeOut = Math.min(2, last.duration / 2);
    const beats = [];
    for (let t = s; t < end && beats.length < 240; t += 60 / cfg.bpm) beats.push(r2(t));
    return { clip_ids: ids, bpm: cfg.bpm, beats_on_timeline: beats };
  },

  set_project(a) {
    if (a.aspect && ASPECTS[a.aspect]) {
      const [w, hgt] = ASPECTS[a.aspect];
      Object.assign(P(), { aspect: a.aspect, width: w, height: hgt });
    }
    if (a.background && HEX.test(a.background)) P().background = a.background;
    return 'OK';
  },
};

function describe(name, a) {
  const media = (id) => store.media.get(id)?.name || id;
  const t = (v) => (fin(v) ? `${r2(v)}s` : '');
  switch (name) {
    case 'get_project_state': return 'Reviewed the project';
    case 'clear_timeline': return 'Cleared the timeline';
    case 'add_media_clip': return `Placed ${media(a.media_id)} on ${a.track} at ${t(a.start)}${fin(a.source_in) ? ` (from ${t(a.source_in)})` : ''}`;
    case 'update_clip': return `Adjusted clip ${Object.keys(a).filter((k) => k !== 'clip_id').join(', ')}`;
    case 'split_clip': return `Split at ${t(a.at)}`;
    case 'delete_clips': return `Deleted ${a.clip_ids.length} clip(s)`;
    case 'close_gaps': return `Closed gaps on ${a.track}`;
    case 'set_transition': return `Transition: ${a.type}`;
    case 'set_look': return `Look: ${[a.preset, a.motion].filter((x) => x && x !== 'none').join(' + ') || 'adjustments'}`;
    case 'set_transform': return 'Repositioned clip';
    case 'add_caption': return `Caption “${a.text}”`;
    case 'update_caption': return 'Edited caption';
    case 'add_color_clip': return `Color card ${a.color}`;
    case 'add_generated_music': return `Generated ${a.style} music (${t(a.duration)})`;
    case 'set_project': return `Project ${[a.aspect, a.background].filter(Boolean).join(', ')}`;
    default: return name;
  }
}
