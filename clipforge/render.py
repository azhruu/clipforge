"""Scene rendering: Pillow backgrounds + captions, ffmpeg assembly."""
import os
import random
import subprocess
import textwrap

from PIL import Image, ImageDraw, ImageFont

FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
PAN_RATIO = 1.2  # background is 20% wider than the frame, for the pan


def _rgb(hex_colour):
    h = hex_colour.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def _scale(colour, factor):
    return tuple(max(0, min(255, int(c * factor))) for c in colour)


def _font(path, size):
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        return ImageFont.load_default()


def make_background(path, width, height, palette, keyword, index, total):
    """Animated-scene backdrop: palette gradient, glow shapes, keyword."""
    w = int(width * PAN_RATIO)
    c1 = _scale(_rgb(palette[index % len(palette)]), 0.55)
    c2 = _scale(_rgb(palette[(index + 1) % len(palette)]), 0.30)
    column = Image.new("RGB", (1, height))
    column.putdata([
        tuple(int(c1[i] + (c2[i] - c1[i]) * (y / height)) for i in range(3))
        for y in range(height)
    ])
    img = column.resize((w, height))
    overlay = Image.new("RGBA", (w, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    rng = random.Random(1000 + index)
    accent = _rgb(palette[index % len(palette)])
    for _ in range(7):
        cx, cy = rng.uniform(0, w), rng.uniform(0, height)
        r = rng.uniform(90, 340)
        draw.ellipse([cx - r, cy - r, cx + r, cy + r],
                     fill=accent + (26,))
    for _ in range(90):
        cx, cy = rng.uniform(0, w), rng.uniform(0, height)
        r = rng.uniform(1, 3.2)
        draw.ellipse([cx - r, cy - r, cx + r, cy + r],
                     fill=(255, 255, 255, rng.randint(40, 150)))
    img = Image.alpha_composite(img.convert("RGBA"), overlay)
    draw = ImageDraw.Draw(img)

    # Big keyword, wrapped, upper-middle of the frame. Shrink the font
    # until the longest line fits inside the visible frame width.
    lines = textwrap.wrap(keyword.upper(), width=12) or [""]
    size = int(width * 0.105)
    font = _font(FONT_BOLD, size)
    longest = max(draw.textlength(line, font=font) for line in lines)
    if longest > width * 0.88:
        size = int(size * (width * 0.88) / longest)
        font = _font(FONT_BOLD, size)
    line_h = int(size * 1.18)
    y = int(height * 0.30) - (len(lines) * line_h) // 2
    for line in lines:
        tw = draw.textlength(line, font=font)
        x = (w - tw) / 2
        draw.text((x + 4, y + 5), line, font=font, fill=(0, 0, 0, 160))
        draw.text((x, y), line, font=font, fill=(255, 255, 255, 255))
        y += line_h
    # Accent rule under the keyword.
    rule_w = int(width * 0.22)
    draw.rounded_rectangle(
        [(w - rule_w) / 2, y + 18, (w + rule_w) / 2, y + 30],
        radius=6, fill=accent + (255,))
    # Scene progress dots.
    if total > 1:
        dot_r, gap = 9, 34
        x0 = w / 2 - (total - 1) * gap / 2
        for i in range(total):
            cx = x0 + i * gap
            cy = height - int(height * 0.055)
            fill = (255, 255, 255, 255) if i == index else (255, 255, 255, 70)
            draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r],
                         fill=fill)
    img.convert("RGB").save(path)
    return path


def make_caption(path, width, text):
    """Transparent caption card: wrapped bold text on a dark rounded box."""
    font = _font(FONT_BOLD, int(width * 0.052))
    lines = textwrap.wrap(text, width=26)[:3]
    line_h = int(width * 0.052 * 1.25)
    pad = 34
    height = len(lines) * line_h + pad * 2
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    widths = [draw.textlength(line, font=font) for line in lines]
    box_w = min(width - 80, max(widths) + pad * 2)
    x0 = (width - box_w) / 2
    draw.rounded_rectangle([x0, 0, x0 + box_w, height], radius=28,
                           fill=(0, 0, 0, 150))
    y = pad
    for line, tw in zip(lines, widths):
        draw.text(((width - tw) / 2, y), line, font=font,
                  fill=(255, 255, 255, 255))
        y += line_h
    img.save(path)
    return path, height


def scene_clip(bg, caption_png, caption_h, audio, out, width, height,
               duration, pan_left=True):
    """One scene: slow pan across the backdrop, caption card, voiceover."""
    bg_w = int(width * PAN_RATIO)
    travel = bg_w - width
    x_expr = (f"{travel}*(1-t/{duration:.3f})" if pan_left
              else f"{travel}*t/{duration:.3f}")
    caption_y = height - caption_h - int(height * 0.10)
    filt = (
        f"[0:v]crop=w={width}:h={height}:x='{x_expr}':y=0[base];"
        f"[base][1:v]overlay=x=0:y={caption_y}:"
        f"enable='between(t,0.15,{duration:.3f})'[v]"
    )
    subprocess.run(
        ["ffmpeg", "-v", "quiet", "-y",
         "-loop", "1", "-i", bg,
         "-loop", "1", "-i", caption_png,
         "-i", audio,
         "-filter_complex", filt,
         "-map", "[v]", "-map", "2:a",
         "-t", f"{duration:.3f}", "-r", "30",
         "-c:v", "libx264", "-preset", "medium", "-crf", "20",
         "-pix_fmt", "yuv420p",
         "-af", "apad", "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
         out],
        check=True, timeout=600,
    )
    return out


def video_scene_clip(video, caption_png, caption_h, audio, out, width,
                     height, duration):
    """One scene from a generated clip instead of a still backdrop.

    The clip is looped if it is shorter than the narration and
    trimmed if longer, scaled to cover the frame and centre-cropped
    (a backend may return a slightly different size than asked), then
    the caption card and voiceover go on exactly as in scene_clip().
    """
    caption_y = height - caption_h - int(height * 0.10)
    filt = (
        f"[0:v]scale=w={width}:h={height}:"
        f"force_original_aspect_ratio=increase,"
        f"crop=w={width}:h={height},fps=30,setsar=1[base];"
        f"[base][1:v]overlay=x=0:y={caption_y}:"
        f"enable='between(t,0.15,{duration:.3f})'[v]"
    )
    subprocess.run(
        ["ffmpeg", "-v", "quiet", "-y",
         "-stream_loop", "-1", "-i", video,
         "-loop", "1", "-i", caption_png,
         "-i", audio,
         "-filter_complex", filt,
         "-map", "[v]", "-map", "2:a",
         "-t", f"{duration:.3f}", "-r", "30",
         "-c:v", "libx264", "-preset", "medium", "-crf", "20",
         "-pix_fmt", "yuv420p",
         "-af", "apad", "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
         out],
        check=True, timeout=600,
    )
    return out


def concat_clips(clips, out):
    list_file = out + ".list.txt"
    with open(list_file, "w") as f:
        for clip in clips:
            f.write(f"file '{os.path.abspath(clip)}'\n")
    subprocess.run(
        ["ffmpeg", "-v", "quiet", "-y", "-f", "concat", "-safe", "0",
         "-i", list_file, "-c:v", "libx264", "-preset", "medium",
         "-crf", "20", "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out],
        check=True, timeout=900,
    )
    os.remove(list_file)
    return out
