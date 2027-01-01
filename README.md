# ClipForge 🎬 — Local AI Video Generation Studio

A fully automated, locally hosted AI video generation studio. Upload
inspiration videos, provide a script or topic, click **Generate**, and
receive a complete, original, YouTube-ready video — generated with
locally running open-source AI models on your own computer.

**No paid cloud APIs. No subscriptions. No per-video charges. No
third-party usage quotas.** Generation speed depends on your hardware
(GPU, VRAM, RAM); the software itself imposes no limits.

**Project page:** https://azhruu.github.io/clipforge/

## Core concept

1. Upload one or more inspirational / reference videos.
2. Paste a script, or enter a topic and let the system write one.
3. The system analyses the references — visual style, storytelling
   structure, pacing, transitions, presentation — and generates a
   completely new, original video from your script, guided by that
   style. Reference videos are inspiration, never copied content.
4. Everything runs locally with minimal manual intervention.

## Features

### Reference video analysis
- Scene, transition and pacing detection
- Visual style and colour palette extraction
- Storytelling / scene-structure patterns

### Script processing
- Paste your own script, or generate one from a topic
- Automatic scene breakdown with visual prompts per scene
- Narration matched to scene duration

### Local AI generation
- Open-source models running on your GPU/CPU — no paid APIs
- Text-to-video and image-to-video scene generation
- Regenerate any single scene without restarting the project
- Modular model backends (Wan, LTX-Video, ComfyUI, Stable Diffusion
  family — evaluated for quality, VRAM, licensing and speed)

### Voiceover
- Realistic local TTS (Piper), male and female voices
- Multiple languages
- Upload your own voice recording instead

### Automatic editing
- Scene arrangement and voice synchronisation
- Background music and sound effects
- Subtitles and captions
- Transitions and scene-duration adjustment
- MP4 export (H.264/H.265)

### Output
- Durations: 1:00, 1:30, 2:00, or custom
- Formats: YouTube Shorts 9:16, standard YouTube 16:9
- 1080p, 30/60 FPS where hardware permits

### Dashboard
- New project, reference uploads, script editor
- Scene generator with per-scene status and generation progress
- Voiceover settings, video preview, scene-by-scene editing
- Project history, local model management, GPU/CPU monitoring

## Current status

Working today (v0.1):

- ✅ Local image generation per scene (`--scene-backend sd-image`): a built-in Stable Diffusion / SDXL txt2img workflow (checkpoint loader, positive/negative CLIP text encode, empty latent, KSampler, VAE decode, save image — standard ComfyUI core nodes only) runs on your own ComfyUI server, so there is no workflow file to export: name a checkpoint already in ComfyUI's `models/checkpoints` folder with `--sd-checkpoint NAME` (or `CLIPFORGE_SD_CHECKPOINT`), tune `--sd-steps` / `--sd-cfg` if you like, and each scene's prompt becomes a generated still that pans as the scene backdrop. Images generate near the model's native resolution (longest side 1024, sides rounded to a multiple of 8, frame aspect kept) and are scaled up to the backdrop canvas by the pipeline; availability is checked before any voiceover work, including that the named checkpoint is one the server actually offers, with the offered names in the error if it is not. Nothing is downloaded, no paid API
- ✅ ComfyUI scene backend with a modular scene interface (`clipforge/backends.py`): every backend turns one scene request (prompt, size, duration, palette, seed) into one scene visual — `palette` is the built-in Pillow backdrop, `comfyui` drives a locally running ComfyUI server over its HTTP API with a workflow you export in API format, filling `{{prompt}}`, `{{negative_prompt}}`, `{{width}}`, `{{height}}`, `{{fps}}`, `{{frames}}`, `{{seed}}` and `{{filename_prefix}}` per scene (numeric placeholders become JSON numbers for int node inputs), queueing it, polling `/history` and downloading the finished clip or still via `/view`; a returned clip is looped/trimmed to the narration, scaled and centre-cropped to the frame and captioned like any other scene, a returned still becomes a panning backdrop. The model is the workflow's choice (Wan, LTX-Video, SD family), ClipForge downloads nothing and no paid API is involved; availability is checked before any voiceover work so a missing workflow or unreachable server fails fast with the fix in the message. CLI: `--scene-backend comfyui --comfyui-workflow FILE [--comfyui-url URL]`, `python -m clipforge backends` reports each backend's readiness
- ✅ Local video model research ([MODEL-RESEARCH.md](MODEL-RESEARCH.md)): Wan 2.x vs LTX-Video vs HunyuanVideo vs CogVideoX compared on VRAM, quality, licensing, speed and GPU/Windows compatibility — Wan 2.2 TI2V-5B via ComfyUI is the chosen first backend (Apache 2.0, 720p text+image-to-video, offloads to 8–16 GB cards), Wan 2.1 1.3B the low-VRAM fallback, A14B the high-end option; LTX-2.x and HunyuanVideo stay optional user-installed backends because of their licence conditions
- ✅ Stronger rewrite with a local LLM in the browser studio: "Rewrite fully (local AI)" paraphrases the whole script sentence-group by sentence-group with SmolLM2-360M-Instruct (q4, via Transformers.js, WebGPU where available) running entirely in the browser — one-time ~390 MB download, then cached, nothing sent anywhere; each chunk's result is checked for length drift and dropped numbers and retried once at a steadier temperature, and if it still drifts the script is left untouched; Undo restores the original
- ✅ Inspiration analysis: aspect ratio, scene pacing, colour palette
- ✅ Multiple inspirations blended into one style profile in the browser studio: pick several videos and each is analysed, then merged — majority aspect ratio and transition type, scene pacing pooled over total runtime and cuts, palette taken round-robin across videos with near-duplicate colours merged, caption position/size/colours averaged over the videos where captions were detected, voice pitch by geometric mean; unreadable videos are skipped and script extraction still uses the first video
- ✅ Title, description and hashtag suggestions in the browser studio: three title options worked out from your hook/opening line and the script's most repeated keywords (click one to use it as the video title), a description led by the opening sentences with the covered keywords, your follow text and the hashtags, and copy buttons for the description and hashtags (#Shorts added for vertical video) — pure text analysis of your own script, no model or API; made automatically with every finished video and regenerable after editing the script
- ✅ Thumbnail generator in the browser studio: a matching cover drawn from the hook/title text, the opening scene's generated artwork and keyword chip, in the analysed palette and sampled caption colours (boxed or outlined, highlight accent), sized to the chosen format (1280×720 for 16:9, 1080×1920 for Shorts, 1080×1080 square) and downloadable as a PNG; one is made automatically with every finished video and can be regenerated any time after changing title, format or style
- ✅ Saved style presets in the browser studio: name an analysed or blended style profile and save it in the browser (localStorage, profile numbers/colours only — never the video or script), then reapply aspect, palette, pacing, captions, transitions and matched voice in one click for the next video; re-saving a name replaces it, presets can be deleted, and stored profiles are re-validated field by field on load so a corrupted entry falls back to defaults
- ✅ Caption style sampling in the browser studio: caption position, size, text/outline colours, boxed vs outlined, and highlight colour read from inspiration frames (falls back to the default style when no captions are detected)
- ✅ Hook card opening in the browser studio: big title text over the first 2 seconds (your hook text, title, or opening line), styled with the sampled caption colours, fading into the first scene
- ✅ Voice character matching in the browser studio: the inspiration narrator's median pitch (autocorrelation over voiced frames) and speaking rate (syllable-like energy peaks) are estimated from its audio track, the closest built-in Kokoro voice is pre-selected, and narration speed is nudged toward the sampled pace — character matching with a stock voice, never cloning; silent or music-only inspirations keep your own voice choice
- ✅ Background music with auto-ducking in the browser studio: three generated tracks (calm, upbeat, cinematic) or your own uploaded music, automatically lowered under the narration and swelling in the pauses, with a volume slider
- ✅ Progress bar and end-screen follow card in the browser studio: a thin accent bar along the bottom edge fills across the whole video, and a follow card (your channel/handle text, or “Follow for more”) eases in over the final seconds and holds to the last frame
- ✅ Sound effects in the browser studio: a soft synthesised whoosh on every scene change (shorter and softer for hard cuts) and a short pop as each scene keyword appears, mixed under the narration into the exported video, with an on/off switch and volume slider
- ✅ Generated scene art in the browser studio: each scene's keyword picks a motif (money → rising bars and a coin, ocean → waves and a sailboat, space → a ringed planet, plus nature, city, health, tech, energy and time; anything else gets a seeded abstract composition) drawn in the sampled palette over the gradient, seeded by the keyword so the same keyword always draws the same art — pure canvas, no model download
- ✅ Ken Burns zoom/pan on every scene in the browser studio: a slow eased push-in or pull-back with a gentle drift, alternating direction per scene, while captions stay still for readability
- ✅ Scene transitions matched to the inspiration in the browser studio: its cuts are re-sampled finely and classified as fade, slide, zoom punch or hard cut, and the majority style (with its duration) is used between generated scenes
- ✅ Script → scene breakdown matched to reference pacing
- ✅ Local Piper voiceover (offline) + optional Edge voices
- ✅ Styled animated scenes with keyword typography and slow pan
- ✅ Burned-in captions, scene progress, MP4 render (1080×1920)
- ✅ Localhost web UI and CLI

In progress — see [ROADMAP.md](ROADMAP.md): local diffusion
text/image-to-video backends (Wan / LTX-Video via ComfyUI), topic-to-
script with a local LLM, karaoke captions with Whisper, full dashboard with model management and hardware
monitoring, batch generation.

## Generate on GitHub (no install)

Videos can be generated entirely on GitHub — no localhost, nothing to
install:

1. Open the [Generate video workflow](https://github.com/azhruu/clipforge/actions/workflows/generate.yml)
2. Click **Run workflow**, enter a title and your script
   (~155 words ≈ one minute), pick a voice
3. When the run finishes, download the finished MP4 from the run's
   **Artifacts** section

## Run it locally (optional)

Requires Python 3.10+ and [ffmpeg](https://ffmpeg.org/download.html).

```bash
git clone https://github.com/azhruu/clipforge.git
cd clipforge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m clipforge setup   # downloads the local voice (~63 MB, once)
.venv/bin/python -m clipforge         # opens http://localhost:8765
```

Open **http://localhost:8765**, upload an inspiration video, paste a
script (~155 words ≈ one minute), and hit **Generate video**.

```bash
# Command line
.venv/bin/python -m clipforge analyze inspo.mp4
.venv/bin/python -m clipforge generate \
  --script-file script.txt --title "My Short" --inspo inspo.mp4
```

## Architecture

```
clipforge/
  analyze.py    reference analysis (ffprobe, scene cuts, palette)
  tts.py        local Piper + Edge voice backends
  render.py     scene visuals, caption cards, ffmpeg assembly
  generate.py   script -> scenes -> finished MP4 pipeline
  app.py        localhost dashboard (standard library only)
  __main__.py   CLI: serve / setup / analyze / generate
docs/           project page (GitHub Pages)
```

Model backends are modular by design: generation engines plug into
the pipeline behind a common scene interface, so models can be
replaced or upgraded as better open-source releases appear.

## License

MIT
