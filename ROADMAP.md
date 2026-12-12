# ClipForge Roadmap

Local AI-powered unlimited YouTube video generator: upload inspiration
videos, provide a script or topic, click Generate, receive a complete
original YouTube-ready video — no paid APIs, no subscriptions, no
per-video charges. Speed depends on local hardware; the software
imposes no limits.

## Phase 1 — Core pipeline (done)
- [x] Inspiration analysis: aspect ratio, scene pacing, colour palette
- [x] Script-to-scenes splitting matched to inspiration pacing
- [x] Local Piper voiceover (offline, unlimited)
- [x] Edge neural voiceover option (online)
- [x] Animated palette scenes with keyword typography and slow pan
- [x] Burned-in caption cards and scene progress dots
- [x] Localhost web UI: upload inspo, paste script, generate, download
- [x] CLI: serve / setup / analyze / generate
- [x] Project page on GitHub Pages
- [x] Generate on GitHub: Actions workflow renders the MP4, no install
- [x] In-browser studio on the project page (Kokoro voice, canvas scenes)

## Phase 2 — Local AI generation models
- [ ] Research report: Wan 2.x vs LTX-Video vs HunyuanVideo vs CogVideoX
      (VRAM, quality, licensing, speed, Windows/GPU compatibility)
- [ ] ComfyUI backend integration with a modular scene interface
- [ ] Local image generation per scene (Stable Diffusion / SDXL family)
- [ ] Image-to-video scene generation
- [ ] Text-to-video scene generation where hardware allows
- [ ] Regenerate a single scene without restarting the project
- [ ] Model manager: download, select and remove local models

## Phase 3 — Script and reference intelligence
- [ ] Topic-to-script generation with a local LLM (Ollama)
- [ ] Automatic visual prompt generation per scene
- [ ] Deeper reference analysis: transitions, camera movement,
      storytelling structure
- [ ] Multiple reference videos blended into one style profile
- [ ] Saved style profiles

## Phase 4 — Editing and audio
- [ ] Word-by-word karaoke captions synced with Whisper
- [ ] Background music library with auto-ducking under narration
- [ ] Sound effects placement
- [ ] Scene transitions (fade, slide, zoom) matched to reference style
- [ ] Male/female voice picker, multiple languages (incl. Urdu/Hindi)
- [ ] Upload your own voice recording
- [ ] Title / hook card opening scene and thumbnail generator

## Phase 5 — Dashboard and output
- [ ] Full dashboard: projects, history, per-scene status and progress
- [ ] Scene-by-scene editing in the UI
- [ ] GPU/CPU resource monitoring
- [ ] Batch generation: many scripts to many videos
- [ ] Duration targets 1:00 / 1:30 / 2:00 / custom
- [ ] 16:9 standard YouTube layout tuning, 1080p60 export
- [ ] One-click YouTube upload with title, description and tags
- [ ] Windows and macOS install guides
