"""Script -> finished video pipeline."""
import os
import re
import tempfile

from . import backends, render, tts
from .analyze import DEFAULT_STYLE

STOPWORDS = {
    "about", "after", "again", "because", "before", "being", "below",
    "between", "could", "does", "doing", "during", "each", "from",
    "have", "into", "just", "like", "more", "most", "much", "never",
    "only", "other", "over", "really", "same", "should", "some",
    "such", "than", "that", "their", "them", "then", "there", "these",
    "they", "this", "those", "through", "under", "until", "very",
    "what", "when", "where", "which", "while", "will", "with",
    "without", "would", "your", "youre",
}
WORDS_PER_SECOND = 2.6


def split_scenes(script, target_seconds=4.0):
    """Split a script into scenes of roughly `target_seconds` of speech."""
    sentences = [s.strip() for s in
                 re.split(r"(?<=[.!?])\s+", script.replace("\n", " "))
                 if s.strip()]
    scenes, current, seconds = [], [], 0.0
    for sentence in sentences:
        est = len(sentence.split()) / WORDS_PER_SECOND
        if current and seconds + est > target_seconds * 1.6:
            scenes.append(" ".join(current))
            current, seconds = [], 0.0
        current.append(sentence)
        seconds += est
        if seconds >= target_seconds:
            scenes.append(" ".join(current))
            current, seconds = [], 0.0
    if current:
        scenes.append(" ".join(current))
    return scenes or [script.strip()]


def keyword(scene_text):
    words = re.findall(r"[A-Za-z][A-Za-z'-]+", scene_text)
    content = [w for w in words
               if len(w) >= 5 and w.lower() not in STOPWORDS]
    picked = sorted(content, key=len, reverse=True)[:2]
    picked.sort(key=lambda w: words.index(w))
    return " ".join(picked) if picked else (words[0] if words else "Watch")


def slugify(title):
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return slug or "clipforge-video"


def frame_size(style):
    aspect = style.get("aspect", "9:16")
    if aspect == "16:9":
        return 1920, 1080
    if aspect == "1:1":
        return 1080, 1080
    return 1080, 1920


def _pad_to_pan_width(image, out, width, height):
    """Scale a backend still to cover the pan-sized backdrop canvas."""
    from PIL import Image
    target_w = int(width * render.PAN_RATIO)
    img = Image.open(image).convert("RGB")
    scale = max(target_w / img.width, height / img.height)
    img = img.resize((round(img.width * scale),
                      round(img.height * scale)))
    left = (img.width - target_w) // 2
    top = (img.height - height) // 2
    img.crop((left, top, left + target_w, top + height)).save(out)
    return out


def generate(script, title="ClipForge Video", style=None, backend="piper",
             out_dir="output", scene_backend="palette",
             comfyui_url=None, comfyui_workflow=None,
             sd_checkpoint=None, sd_steps=25, sd_cfg=7.0):
    """Build a video from `script`. Returns an info dict.

    `backend` picks the voice (piper/edge); `scene_backend` picks how
    scene visuals are made (palette/comfyui/sd-image, see
    backends.py). A non-palette backend is checked up front so a
    missing workflow or checkpoint, or an unreachable server, fails
    before any voiceover work is done.
    """
    scenes_maker = backends.get_scene_backend(
        scene_backend, comfyui_url=comfyui_url,
        comfyui_workflow=comfyui_workflow, sd_checkpoint=sd_checkpoint,
        sd_steps=sd_steps, sd_cfg=sd_cfg)
    ready, reason = scenes_maker.available()
    if not ready:
        raise backends.BackendError(reason)
    style = style or DEFAULT_STYLE
    width, height = frame_size(style)
    palette = style.get("palette") or DEFAULT_STYLE["palette"]
    target = min(7.0, max(2.5, float(style.get("avg_scene_seconds", 4.0))))
    scenes = split_scenes(script, target)
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, slugify(title) + ".mp4")

    clips, total = [], 0.0
    with tempfile.TemporaryDirectory() as tmp:
        for i, scene in enumerate(scenes):
            audio = os.path.join(tmp, f"scene{i}.wav")
            _, spoken = tts.synthesize(scene, audio, backend)
            duration = spoken + 0.4
            caption, caption_h = render.make_caption(
                os.path.join(tmp, f"cap{i}.png"), width, scene)
            clip = os.path.join(tmp, f"clip{i}.mp4")
            if scenes_maker.name == "palette":
                bg = render.make_background(
                    os.path.join(tmp, f"bg{i}.png"), width, height,
                    palette, keyword(scene), i, len(scenes))
                render.scene_clip(bg, caption, caption_h, audio, clip,
                                  width, height, duration,
                                  pan_left=(i % 2 == 0))
            else:
                request = backends.SceneRequest(
                    index=i, total=len(scenes), text=scene,
                    keyword=keyword(scene),
                    prompt=backends.scene_prompt(
                        scene, keyword(scene), palette),
                    width=width, height=height,
                    duration_seconds=duration, palette=palette,
                    seed=1000 + i)
                result = scenes_maker.generate_scene(
                    request, os.path.join(tmp, f"scene{i}.mp4"))
                if result.is_video:
                    render.video_scene_clip(
                        result.path, caption, caption_h, audio, clip,
                        width, height, duration)
                else:
                    # A still from the backend is a backdrop like the
                    # palette one, but it is frame-sized, not wider:
                    # pad it to the pan width scene_clip() crops from.
                    bg = os.path.join(tmp, f"bg{i}.png")
                    _pad_to_pan_width(result.path, bg, width, height)
                    render.scene_clip(bg, caption, caption_h, audio,
                                      clip, width, height, duration,
                                      pan_left=(i % 2 == 0))
            clips.append(clip)
            total += duration
        render.concat_clips(clips, out_path)

    return {
        "path": out_path,
        "title": title,
        "scenes": len(scenes),
        "duration": round(total, 1),
        "width": width,
        "height": height,
        "backend": backend,
        "scene_backend": scenes_maker.name,
    }
