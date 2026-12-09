# ClipCut — compact in-browser video editor

Everything runs in your browser. Your files never leave your machine. There are no npm dependencies.

## Run it

```bash
cd ClipCut_video_editor
npm install        # one dependency: the Anthropic SDK (for the AI Director)
npm start
```

Open **http://127.0.0.1:5173** in Chrome or Edge. Firefox works too, but it exports WebM only.

## ✨ AI Director: edit by prompt

Open the **AI** tab and describe the edit, for example:

- "Make a 30-second highlight reel of the best moments with upbeat music"
- "Turn this into a vertical TikTok with beat-synced cuts and bold captions"
- "Give it a cinematic look and add a title card that says Summer 2026"

Claude (`claude-opus-5-5`) plans the edit and applies it through 15 editing tools:

- placing, trimming, splitting, deleting and ripple-closing clips
- speed, volume and fades
- transitions, color looks, motion and position
- captions and title cards
- generated music
- aspect ratio

You watch the edits appear live. **The whole AI edit is one undo step (Ctrl+Z).** Follow-up prompts in the same chat refine the edit ("make the captions smaller", "slower cuts").

To make good decisions, Claude receives:

- **Sampled frames** of each video, so it can see your footage. Untick "Let AI see video frames" to keep frames private.
- **Motion and scene-cut analysis** per second, to find action and skip dead footage.
- **Loudness per second** of every clip's audio.
- **BPM and beat times** of music, for cuts on the beat.

Claude cannot hear speech. For spoken captions, paste a transcript into Text → Transcript → captions.

**Setup:**

1. Get an API key at https://platform.claude.com/settings/keys.
2. Create a `.env` file next to `server.mjs` containing `ANTHROPIC_API_KEY=sk-ant-...`, then restart `npm start`. Alternatively, paste the key into the AI tab; the server keeps it in memory until it restarts.
3. Optional: set `CLIPCUT_MODEL` to use a different Claude model.

The key stays in the local server. The browser never sees it. The API endpoint only accepts requests from this page (Host and Origin are checked), so other websites can't use your key.

**Billing:** each prompt makes a few Claude API calls, billed to your Anthropic account. The server enables Anthropic's refusal fallback: if a safety classifier declines a request, it is retried once on a fallback model. You are billed for both attempts.

## Features

| Area | What you can do |
|---|---|
| **Cut & arrange** | Import video, audio and images (button or drag & drop). Drag clips onto 5 tracks (Overlay, Main, Captions, Music, Audio 2). Move clips, trim by dragging the edges, split at the playhead (`S`), duplicate, delete, close gaps. Snapping, timeline zoom, track mute, undo/redo. |
| **Music** | Spotify search (Web API + PKCE login), 30-second preview playback and import, or attach your own copy of a track. Upload your own music or voice-over. 4 generated royalty-free loops. Waveforms on the timeline. |
| **Captions** | 8 caption styles (subtitle, bold social, title, boxed, typewriter, neon, lower third, word-by-word). Animations: fade, pop, slide, typewriter, karaoke word highlight, word-by-word. You can also paste a transcript to get timed captions. SRT/VTT import, SRT export. Full control over font, size, color, outline, box, shadow and position. |
| **Transitions** | 18 transitions: cross dissolve, dip to black/white, 4 wipes, 4 slides, zoom in/out, circle, blur, spin, pixelate and glitch. Adjustable duration. You can apply one to every cut at once. |
| **Effects** | 14 color looks (Cinematic, Vintage, Noir, Warm, Cool…). Brightness, contrast, saturation, hue, blur, grayscale, sepia, invert and vignette. Motion: Ken Burns zoom/pan, pulse, shake, spin. |
| **Compositing** | Scale, position, rotate, opacity and mirror. Fit/fill/stretch. Picture-in-picture preset. Fade in/out. Speed from 0.25× to 4×, volume up to 200%. Solid color / title cards. |
| **Output** | Aspect ratios 16:9, 9:16, 1:1 and 4:5. Export MP4 (H.264/AAC) or WebM from 480p to 1440p at 24/30/60 fps. Save the current frame as a PNG. |
| **Persistence** | The project and media autosave to IndexedDB, so a refresh doesn't lose your work. |

Press **⌨ Shortcuts** in the app to see all keyboard shortcuts.

## Spotify setup

1. Go to https://developer.spotify.com/dashboard and create an app with the **Web API** enabled.
2. Add the redirect URI **`http://127.0.0.1:5173/`**. Spotify rejects `localhost`, so use 127.0.0.1.
3. Open the **Music** tab, paste the app's **Client ID** and click **Connect Spotify**. You don't need a client secret.
4. In Development Mode, only the app owner and users you add under *User Management* can log in.

**Limitations (set by Spotify, not this app):**

- The Web API never provides full song audio.
- It only offers 30-second `preview_url` clips, and these are missing for many tracks and for apps created after Nov 2024.
- When a track has no preview, click **📎 File** to attach your own copy of the song. It will be labeled with the Spotify track info.
- Only publish music you have the rights to use.

## How it works

- `js/renderer.js`: canvas compositor. It syncs a `<video>`/`<audio>` element per clip to the timeline clock and draws layers with transforms, CSS filters, vignettes, transitions and text. Audio is mixed through WebAudio.
- `js/export.js`: records the canvas and the mixed audio stream with `MediaRecorder` in real time. Keep the tab visible while exporting.
- `js/timeline.js`, `js/inspector.js`, `js/panels.js`, `js/spotify.js`: the UI.
- `js/state.js`: project model and undo/redo. `js/db.js`: IndexedDB persistence.
- `server.mjs`: static server plus the `/api/ai/*` proxy to the Claude API.
- `ai/tools.mjs`: the AI's tool schemas and system prompt.
- `js/ai.js`: the chat UI and the agent loop. The browser executes each tool call against the live project and sends the results back.
- `js/analysis.js`: frames, motion, loudness and beat analysis.
