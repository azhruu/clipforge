"""Extract a style profile from an inspiration video.

Reads the container with ffprobe (duration, resolution, frame rate),
detects scene cuts with ffmpeg to measure pacing, and samples frames
to pull the dominant colour palette. The generator uses this profile
so new videos match the look and rhythm of the inspiration.
"""
import json
import os
import re
import subprocess
import tempfile
from collections import Counter

from PIL import Image


def _probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_format", "-show_streams", path],
        capture_output=True, text=True, timeout=60,
    )
    data = json.loads(out.stdout or "{}")
    video = next((s for s in data.get("streams", [])
                  if s.get("codec_type") == "video"), {})
    fps = 30.0
    rate = video.get("avg_frame_rate") or video.get("r_frame_rate") or "30/1"
    try:
        num, den = rate.split("/")
        fps = round(float(num) / float(den), 2) if float(den) else 30.0
    except (ValueError, ZeroDivisionError):
        pass
    return {
        "duration": float(data.get("format", {}).get("duration", 0) or 0),
        "width": int(video.get("width", 0) or 0),
        "height": int(video.get("height", 0) or 0),
        "fps": fps,
        "has_audio": any(s.get("codec_type") == "audio"
                         for s in data.get("streams", [])),
    }


def _scene_cuts(path, threshold=0.35):
    proc = subprocess.run(
        ["ffmpeg", "-i", path, "-filter:v",
         f"select='gt(scene,{threshold})',showinfo",
         "-f", "null", "-"],
        capture_output=True, text=True, timeout=300,
    )
    return [float(t) for t in re.findall(r"pts_time:([\d.]+)", proc.stderr)]


def _palette(path, duration, samples=5, colours=5):
    counts = Counter()
    with tempfile.TemporaryDirectory() as tmp:
        for i in range(samples):
            at = duration * (i + 0.5) / samples if duration else 0
            frame = os.path.join(tmp, f"f{i}.png")
            subprocess.run(
                ["ffmpeg", "-v", "quiet", "-ss", str(at), "-i", path,
                 "-frames:v", "1", "-vf", "scale=160:-1", frame],
                capture_output=True, timeout=60,
            )
            if not os.path.exists(frame):
                continue
            img = Image.open(frame).convert("RGB").quantize(colors=16)
            pal = img.getpalette()
            for n, idx in sorted(img.getcolors() or [], reverse=True)[:6]:
                r, g, b = pal[idx * 3:idx * 3 + 3]
                # Bucket near-identical colours together.
                key = (r // 24 * 24, g // 24 * 24, b // 24 * 24)
                counts[key] += n
    ranked = [c for c, _ in counts.most_common(colours * 2)]
    # Prefer saturated, non-grey colours for the scene backgrounds.
    def saturation(c):
        return max(c) - min(c)
    ranked.sort(key=lambda c: (saturation(c) > 40, counts[c]), reverse=True)
    return ["#%02x%02x%02x" % c for c in ranked[:colours]]


def analyze(path):
    """Return a style profile dict for the inspiration video at `path`."""
    info = _probe(path)
    w, h = info["width"], info["height"]
    if h > w:
        aspect = "9:16"
    elif w > h:
        aspect = "16:9"
    else:
        aspect = "1:1"
    cuts = _scene_cuts(path)
    scenes = len(cuts) + 1
    avg_scene = round(info["duration"] / scenes, 2) if info["duration"] else 4.0
    return {
        "source": os.path.basename(path),
        "duration": round(info["duration"], 2),
        "width": w,
        "height": h,
        "aspect": aspect,
        "fps": info["fps"],
        "has_audio": info["has_audio"],
        "scene_cuts": len(cuts),
        "avg_scene_seconds": avg_scene,
        "palette": _palette(path, info["duration"]),
    }


DEFAULT_STYLE = {
    "source": "default",
    "duration": 60,
    "width": 1080,
    "height": 1920,
    "aspect": "9:16",
    "fps": 30,
    "has_audio": True,
    "scene_cuts": 14,
    "avg_scene_seconds": 4.0,
    "palette": ["#7c3aed", "#2563eb", "#06b6d4", "#db2777", "#f59e0b"],
}
