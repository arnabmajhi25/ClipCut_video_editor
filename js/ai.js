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

// ---------- chat UI ----------
function addMsg(kind, content) {
  const el = h('div', { class: `ai-msg ${kind}` }, content);
  log.append(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

function actionGroup() {
  const list = h('ul');
  const summary = h('summary', {}, 'Working…');
  const box = h('details', { class: 'ai-actions' }, summary, list);
  log.append(box);
  let ok = 0, bad = 0;
  return {
    add(text, success, err) {
      success ? ok++ : bad++;
      list.append(h('li', { class: success ? '' : 'err', title: err || '' }, `${success ? '✓' : '✗'} ${text}${err ? ` — ${err}` : ''}`));
      summary.textContent = `✓ ${ok} edit${ok === 1 ? '' : 's'}${bad ? ` · ✗ ${bad} failed` : ''}`;
      log.scrollTop = log.scrollHeight;
    },
  };
}

function setBusy(on, label = '') {
  busy = on;
  sendBtn.classList.toggle('hidden', on);
  stopBtn.classList.toggle('hidden', !on);
  input.disabled = on;
  statusBox.textContent = label;
  statusBox.classList.toggle('hidden', !label);
}

async function run(prompt) {
  if (busy || !prompt.trim()) return;
  addMsg('user', prompt);
  input.value = '';
  setBusy(true, store.media.size ? 'Analyzing your media…' : 'Thinking…');
  abort = new AbortController();
  checkpoint(); // the whole AI edit becomes a single undo step
  let group = null;
  try {
    const content = [];
    if (visionChk.checked) {
      for (const m of store.media.values()) {
        if (shownMedia.has(m.id) || m.type === 'audio') continue;
        content.push(...(await frameBlocks(m)));
        shownMedia.add(m.id);
      }
    }
    const state = await projectState();
    content.push({ type: 'text', text: `<project_state>\n${JSON.stringify(state)}\n</project_state>\n\n${prompt}` });
    convo.push({ role: 'user', content });

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (abort.signal.aborted) break;
      setBusy(true, turn === 0 ? 'Claude is planning the edit…' : 'Claude is refining…');
      const res = await post('/api/ai/chat', { messages: convo }, abort.signal);
      convo.push({ role: 'assistant', content: res.content });

      for (const b of res.content) if (b.type === 'text' && b.text.trim()) addMsg('assistant', b.text.trim());
      if (res.stop_reason === 'refusal') {
        addMsg('error', 'Claude declined this request. Try rephrasing it.');
        break;
      }
      const uses = res.content.filter((b) => b.type === 'tool_use');
      if (!uses.length) {
        if (res.stop_reason === 'pause_turn') continue;
        break;
      }
      group ||= actionGroup();
      const results = [];
      for (const u of uses) {
        if (res.stop_reason === 'max_tokens') {
          results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: 'Your output was cut off (max_tokens) so this call was not run. Re-issue it, using fewer calls per turn.' });
          continue;
        }
        setBusy(true, describe(u.name, u.input) + '…');
        try {
          const out = await TOOLS[u.name]?.(u.input);
          if (out === undefined) throw new Error(`Unknown tool ${u.name}`);
          results.push({ type: 'tool_result', tool_use_id: u.id, content: typeof out === 'string' ? out : JSON.stringify(out) });
          if (u.name !== 'get_project_state') group.add(describe(u.name, u.input), true);
        } catch (e) {
          results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: `Error: ${e.message}` });
          group.add(describe(u.name, u.input), false, e.message);
        }
      }
      convo.push({ role: 'user', content: results });
      softChange(); // show progress live on the timeline/preview
    }
  } catch (e) {
    if (e.name === 'AbortError') addMsg('note', 'Stopped.');
    else {
      addMsg('error', e.message);
      if (e.needsKey) renderSetup(true);
    }
  } finally {
    commit();
    emit('change');
    if (store.selected && !getClip(store.selected)) select(null);
    setBusy(false);
    abort = null;
    input.focus();
  }
}

// ---------- setup / panel ----------
async function renderSetup(force = false) {
  const box = panel.querySelector('.ai-setup');
  box.replaceChildren();
  let status = { configured: false };
  try { status = await (await fetch('/api/ai/status')).json(); } catch {
    box.append(h('div', { class: 'note warn' }, 'The ClipCut server is not running, so AI features are unavailable. Start it with ', h('code', {}, 'npm start'), '.'));
    return;
  }
  if (status.configured && !force) {
    box.append(h('div', { class: 'ai-model' }, `Model: ${status.model}`));
    return;
  }
  const key = h('input', { type: 'password', placeholder: 'sk-ant-…', autocomplete: 'off', spellcheck: false });
  box.append(
    h('div', { class: 'note', html: `<b>Connect Claude to enable the AI Director.</b><br>
      Put <code>ANTHROPIC_API_KEY=sk-ant-…</code> in a <code>.env</code> file in the project folder and restart the server,
      or paste a key here (kept in server memory only, until restart). Get a key at
      <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com</a>.` }),
    h('form', {
      class: 'row', style: { marginTop: '8px' },
      onsubmit: async (e) => {
        e.preventDefault();
        try { await post('/api/ai/key', { key: key.value }); toast('API key saved for this session', 'ok'); renderSetup(); }
        catch (err) { toast(err.message, 'error'); }
      },
    }, h('input', { type: 'text', name: 'username', value: 'anthropic', autocomplete: 'username', hidden: true }), key,
      h('button', { class: 'btn accent', type: 'submit' }, 'Save'))
  );
}

const EXAMPLES = [
  'Make a 30-second highlight reel of the best moments with upbeat music and smooth transitions',
  'Turn this into a vertical TikTok: beat-synced cuts, bold captions and energetic music',
  'Give everything a cinematic look with slow zooms, dip-to-black transitions and a title card',
  'Cut out the static, boring parts and tighten the edit',
  'Add an intro title and an outro card that says "Thanks for watching"',
  'Lower the music under speech and fade it out at the end',
];

export function initAIPanel(el) {
  panel = el;
  log = h('div', { class: 'ai-log' },
    h('div', { class: 'ai-msg assistant' }, 'Hi! Import your clips, then tell me how you want the video edited — I can cut, trim, reorder, add music, captions, transitions and effects. Every AI edit can be undone with Ctrl+Z.'));
  input = h('textarea', { rows: 3, placeholder: 'Describe your edit… (Enter to send, Shift+Enter for a new line)' });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); }
  });
  sendBtn = h('button', { class: 'btn accent', onclick: () => run(input.value) }, '✨ Edit');
  stopBtn = h('button', { class: 'btn danger hidden', onclick: () => abort?.abort() }, '■ Stop');
  visionChk = h('input', { type: 'checkbox', checked: true });
  statusBox = h('div', { class: 'ai-status hidden' });

  panel.append(
    h('div', { class: 'panel-title' }, '✨ AI Director',
      h('button', {
        class: 'chip', style: { marginLeft: 'auto' }, title: 'Start a new conversation',
        onclick: () => {
          if (busy) return;
          convo = [];
          shownMedia.clear();
          log.replaceChildren(h('div', { class: 'ai-msg note' }, 'New conversation started.'));
        },
      }, 'New chat')),
    h('div', { class: 'ai-setup' }),
    log,
    statusBox,
    h('div', { class: 'chips ai-examples' }, EXAMPLES.map((ex) => h('button', { class: 'chip', title: ex, onclick: () => { input.value = ex; input.focus(); } }, ex.length > 34 ? ex.slice(0, 32) + '…' : ex))),
    h('div', { class: 'ai-input' }, input, h('div', { class: 'row' },
      h('label', { class: 'muted', style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '12px' }, title: 'Sends sampled video frames so Claude can see your footage' }, visionChk, 'Let AI see video frames'),
      h('div', { class: 'spacer' }), stopBtn, sendBtn))
  );
  renderSetup();
}
