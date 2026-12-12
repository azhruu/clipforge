# ClipForge 🎬

**Local, free, unlimited short-video generator.** Upload an inspiration
video to capture its style, paste a script, and ClipForge builds a
finished vertical video on your own computer — AI voiceover, animated
scenes, burned-in captions, ready for YouTube Shorts, TikTok and Reels.
No subscriptions, no credits, no uploads to anyone's cloud.

**Live page:** https://azhruu.github.io/clipforge/

## How it works

1. **Inspiration (optional)** — drop in a video whose style you like.
   ClipForge reads its aspect ratio, scene pacing and colour palette.
2. **Script** — paste your narration. Around 155 words makes a
   one-minute video.
3. **Generate** — the script is split into scenes, voiced, styled from
   your inspiration profile, captioned, and rendered to MP4.

## Quick start

Requires Python 3.10+ and [ffmpeg](https://ffmpeg.org/download.html).

```bash
git clone https://github.com/azhruu/clipforge.git
cd clipforge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m clipforge setup   # downloads the local voice (~63 MB, once)
.venv/bin/python -m clipforge         # opens http://localhost:8765
```

Then open **http://localhost:8765**, upload an inspiration video,
paste a script, and hit **Generate video**.

## Command line

```bash
# Analyse an inspiration video's style
.venv/bin/python -m clipforge analyze inspo.mp4

# Generate from a script file
.venv/bin/python -m clipforge generate \
  --script-file script.txt --title "My Short" --inspo inspo.mp4
```

## Voices

| Voice | How it runs | Notes |
|---|---|---|
| **Piper** (default) | Fully local, offline | Free forever, unlimited, nothing leaves your PC |
| **Edge** | Online (Microsoft neural voices) | More natural, needs internet |

## What it is — and isn't

ClipForge is a local production pipeline: script → voice → styled
scenes → captions → render. It is not a text-to-video diffusion model
like Sora or Runway; those need a high-end GPU and still produce
few-second clips. ClipForge runs on an ordinary computer and produces
complete, upload-ready one-minute videos, as many as you want.

## Project layout

```
clipforge/
  analyze.py    inspiration style extraction (ffprobe + scene cuts + palette)
  tts.py        Piper (local) and Edge (online) voice backends
  render.py     scene backgrounds, caption cards, ffmpeg assembly
  generate.py   script -> scenes -> finished MP4 pipeline
  app.py        localhost web UI (standard library only)
  __main__.py   CLI: serve / setup / analyze / generate
docs/           project page (GitHub Pages)
```

## Roadmap

See [ROADMAP.md](ROADMAP.md) — stock-footage scenes, word-by-word
karaoke captions, background music, more voices and languages, and
thumbnail generation are on the list.

## License

MIT
