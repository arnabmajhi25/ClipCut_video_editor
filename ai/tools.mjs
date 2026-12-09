// Tool definitions + system prompt for the AI Director.
// The tools are executed in the browser (js/ai.js); the server only relays them to Claude.

const TRANSITIONS = ['none', 'fade', 'fadeblack', 'fadewhite', 'wipeleft', 'wiperight', 'wipeup', 'wipedown',
  'slideleft', 'slideright', 'slideup', 'slidedown', 'zoomin', 'zoomout', 'circle', 'blur', 'spin', 'pixelate', 'glitch'];
const PRESETS = ['none', 'vivid', 'bw', 'noir', 'vintage', 'cinematic', 'warm', 'cool', 'dramatic', 'faded', 'dreamy', 'retro', 'matrix', 'negative'];
const MOTIONS = ['none', 'zoom-in', 'zoom-out', 'pan-left', 'pan-right', 'pulse', 'shake', 'spin'];
const CAPTION_STYLES = ['classic', 'social', 'title', 'boxed', 'typewriter', 'neon', 'lowerthird', 'wordbyword'];
const TEXT_ANIMS = ['none', 'fade', 'pop', 'slide', 'typewriter', 'highlight', 'wordpop'];

const num = (description) => ({ type: 'number', description });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const oneOf = (values, description) => ({ type: 'string', enum: values, description });

function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    strict: true,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const TOOLS = [
  tool('get_project_state',
    'Return the current timeline, media library and analysis as JSON. Call it again after a large batch of edits if you need fresh clip ids or timings.'),

  tool('clear_timeline',
    'Remove every clip from the timeline (media library is kept). Use when the user asks for a new edit from scratch or a complete re-cut.'),

  tool('add_media_clip',
    'Place a segment of a library media file on a track. Video/image media go on V1 (main) or V2 (overlay, drawn on top). Audio media go on A1 (music) or A2. Returns the new clip id.',
    {
      media_id: str('Media id from the library'),
      track: oneOf(['V1', 'V2', 'A1', 'A2'], 'Target track'),
      start: num('Timeline start time in seconds'),
      source_in: num('Where to start inside the source file, in seconds (default 0). Ignored for images.'),
      duration: num('Length on the timeline in seconds. Default: rest of the source (images: 5s). Source consumed = duration × speed.'),
      speed: num('Playback speed 0.25–4 (default 1)'),
    },
    ['media_id', 'track', 'start']),

  tool('update_clip',
    'Change timing or audio properties of any clip (media, color or caption). Only the fields you pass are changed.',
    {
      clip_id: str('Clip id'),
      start: num('New timeline start (s)'),
      duration: num('New timeline duration (s)'),
      source_in: num('New source in-point (s) for video/audio clips'),
      track: oneOf(['V1', 'V2', 'T1', 'A1', 'A2'], 'Move to another track of the same kind'),
      speed: num('Playback speed 0.25–4; duration is rescaled to keep the same source span'),
      volume: num('Volume 0–2 (1 = original)'),
      muted: bool('Mute the clip audio'),
      fade_in: num('Fade-in seconds (opacity for visuals, volume for audio)'),
      fade_out: num('Fade-out seconds'),
    },
    ['clip_id']),

  tool('split_clip',
    'Split a clip at an absolute timeline time. Returns the ids of the left and right parts.',
    { clip_id: str('Clip id'), at: num('Timeline time in seconds, strictly inside the clip') },
    ['clip_id', 'at']),

  tool('delete_clips',
    'Delete one or more clips.',
    { clip_ids: { type: 'array', items: { type: 'string' }, description: 'Clip ids to delete' } },
    ['clip_ids']),

  tool('close_gaps',
    'Slide clips on a track left so there are no empty gaps between them (ripple). Useful after deleting segments.',
    { track: oneOf(['V1', 'V2', 'T1', 'A1', 'A2'], 'Track to tighten') },
    ['track']),

  tool('set_transition',
    'Set the transition that plays at the START of a visual clip, blending from the clip that ends exactly where this one starts on the same track (or from the background if none). Clips must be back-to-back for a blend.',
    {
      clip_id: str('Visual clip id (V1/V2)'),
      type: oneOf(TRANSITIONS, 'Transition type ("none" removes it)'),
      duration: num('Seconds, typically 0.3–1.5'),
    },
    ['clip_id', 'type']),

  tool('set_look',
    'Apply a color look and/or motion and/or manual adjustments to a visual clip.',
    {
      clip_id: str('Visual clip id'),
      preset: oneOf(PRESETS, 'Color look preset'),
      motion: oneOf(MOTIONS, 'Motion effect (Ken Burns zoom/pan etc.)'),
      brightness: num('Percent, 100 = neutral (0–200)'),
      contrast: num('Percent, 100 = neutral (0–200)'),
      saturate: num('Percent, 100 = neutral (0–300)'),
      hue: num('Degrees -180–180'),
      blur: num('Pixels 0–20'),
      grayscale: num('Percent 0–100'),
      sepia: num('Percent 0–100'),
      vignette: num('Percent 0–100'),
    },
    ['clip_id']),

  tool('set_transform',
    'Position/scale a visual clip (e.g. picture-in-picture on V2). x/y are offsets as a fraction of frame size from the center (-1–1).',
    {
      clip_id: str('Visual clip id'),
      fit: oneOf(['contain', 'cover', 'stretch'], 'contain = letterbox, cover = fill & crop (use cover when changing aspect, e.g. landscape footage in 9:16)'),
      scale: num('1 = fitted size'),
      x: num('Horizontal offset fraction'),
      y: num('Vertical offset fraction'),
      rotation: num('Degrees'),
      opacity: num('0–1'),
      mirror: bool('Flip horizontally'),
    },
    ['clip_id']),

  tool('add_caption',
    'Add a text/caption clip on the captions track (T1). Captions may overlap each other in time only if positioned differently. Returns the clip id.',
    {
      text: str('Caption text. Keep each caption short (≈2–8 words) for readability.'),
      start: num('Timeline start (s)'),
      duration: num('Seconds on screen'),
      style: oneOf(CAPTION_STYLES, 'classic = subtitle, social = bold uppercase karaoke, title = huge centered, boxed = text on dark box, typewriter, neon, lowerthird = name tag bottom-left, wordbyword = words pop one by one'),
      animation: oneOf(TEXT_ANIMS, 'Override the style default animation'),
      position: oneOf(['bottom', 'center', 'top'], 'Override the style default position'),
      color: str('Text color as #rrggbb'),
      font_size: num('Font size in px at 1080p (default depends on style, 40–160)'),
    },
    ['text', 'start', 'duration', 'style']),

  tool('update_caption',
    'Edit an existing caption clip. Only the fields you pass are changed.',
    {
      clip_id: str('Caption clip id'),
      text: str('New text'),
      animation: oneOf(TEXT_ANIMS, 'Animation'),
      position: oneOf(['bottom', 'center', 'top'], 'Position'),
      color: str('#rrggbb'),
      highlight_color: str('#rrggbb used by the highlight animation'),
      font_size: num('px at 1080p'),
      uppercase: bool('Force uppercase'),
      box_opacity: num('Background box opacity 0–1'),
    },
    ['clip_id']),

  tool('add_color_clip',
    'Add a solid color clip (e.g. a title card background or a black intro/outro). Returns the clip id.',
    {
      color: str('#rrggbb'),
      track: oneOf(['V1', 'V2'], 'Track'),
      start: num('Timeline start (s)'),
      duration: num('Seconds'),
    },
    ['color', 'track', 'start', 'duration']),

  tool('add_generated_music',
    'Generate a royalty-free backing track and place it on A1. Use only when the user wants music and the library has no suitable audio. Returns the clip ids and the music beat grid.',
    {
      style: oneOf(['lofi', 'pop', 'ambient', 'cinematic'], 'lofi 80bpm chill, pop 118bpm upbeat, ambient 60bpm calm pads, cinematic 92bpm dramatic'),
      start: num('Timeline start (s)'),
      duration: num('Total length to cover in seconds (loops are repeated as needed)'),
    },
    ['style', 'start', 'duration']),

  tool('set_project',
    'Change project-wide settings.',
    {
      aspect: oneOf(['16:9', '9:16', '1:1', '4:5'], '16:9 YouTube, 9:16 TikTok/Reels/Shorts, 1:1 square, 4:5 Instagram feed'),
      background: str('Canvas background color #rrggbb'),
    }),
];

export const SYSTEM_PROMPT = `You are the AI Director inside ClipCut, a browser video editor. The user describes the edit they want; you carry it out by calling the editing tools, then reply with a short summary.

## The editor
- Timeline in seconds. Tracks: V2 overlay (drawn on top of V1), V1 main video, T1 captions, A1 music, A2 extra audio. Video clips also play their own sound unless muted.
- A clip shows media from source_in to source_in + duration × speed.
- Transitions belong to the incoming clip and play during its first N seconds, blending from the clip that ends exactly at its start on the same track. Put clips back-to-back (next.start = prev.start + prev.duration) when you want blended cuts.
- The project's total length is the end of the last clip on any track, so keep music and captions within the video's length unless the user wants otherwise (trim or fade out music at the end).
- Each user message comes with a <project_state> snapshot. It includes media analysis:
  - energy_per_sec: loudness per second, digits 0–9. Speech, music peaks or action are usually loud.
  - motion_per_sec: visual change per second, digits 0–9. High values mean action or scene cuts; long runs of 0 mean static or dead footage.
  - scene_cuts: times where the shot changes.
  - bpm and beats: the beat grid for music. Cutting on beats feels professional.
- You may also receive sampled frames of each video, labeled with their source timestamp. Use them to judge content, pick highlights and write relevant captions or titles.
- You cannot hear audio or transcribe speech. If the user asks for captions of what is said, tell them to paste a transcript (Text tab → Transcript → captions), or write captions only from what the user gave you.
- Spotify songs can't be fetched by you. If the user asks for a specific song, use matching audio already in the media library, otherwise generate music and tell them they can swap in the song from the Music tab.

## How to work
- Make sensible creative choices yourself instead of asking questions. Only stop to ask if the request cannot be done at all with the media available (for example, there is no media yet).
- Plan the whole edit, then issue the tool calls. Make independent calls in parallel in one turn. Clip ids returned by add_* tools can be used in the next turn.
- Respect source lengths: never request source beyond a media file's duration.
- Common recipes:
  - "Highlights / shorten": keep the loudest or most active segments, place them back-to-back on V1, and add short fades or cross dissolves.
  - "Vertical / TikTok": set the aspect to 9:16, set fit=cover on visual clips, use bold "social" captions at the center, use punchy cuts on the beat, and add upbeat music around volume 0.6–0.8.
  - "Cinematic": use the cinematic preset, slow zoom-in motion, fade or dip-to-black transitions, and a fade-in at the start and fade-out at the end.
  - Lower music volume (around 0.3) under clips with speech.
- When finished, reply in 1–4 short sentences: what you changed, plus anything the user should do themselves (for example, add a transcript). Don't list every tool call.`;
