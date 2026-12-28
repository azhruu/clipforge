// ClipForge in-browser studio.
// Everything runs on this page: inspiration analysis, AI voice
// (Kokoro TTS via Transformers.js), scene rendering on canvas, and
// recording to a downloadable video. No server, no localhost.

const $ = (id) => document.getElementById(id);
const DEFAULT_PALETTE = ["#7c3aed", "#2563eb", "#06b6d4", "#db2777", "#f59e0b"];
const STOPWORDS = new Set(("about after again because before being below " +
  "between could does doing during each from have into just like more most " +
  "much never only other over really same should some such than that their " +
  "them then there these they this those through under until very what when " +
  "where which while will with without would your").split(" "));

const DEFAULT_CAPTION = {
  y: 0.82, sizeFrac: 0.052, color: "#ffffff", outlineColor: "#000000",
  outlineFrac: 0.08, boxed: true, highlight: null, sampled: false,
};
let style = { aspect: "9:16", palette: DEFAULT_PALETTE, avgScene: 4.0,
              caption: DEFAULT_CAPTION,
              transition: { type: "fade", duration: 0.35, direction: 1,
                            sampled: false },
              voice: null };
let tts = null;

// ---------- script helpers ----------
function splitScenes(script, targetSeconds) {
  const sentences = script.replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
  const scenes = [];
  let current = [], seconds = 0;
  for (const sentence of sentences) {
    const est = sentence.split(/\s+/).length / 2.6;
    if (current.length && seconds + est > targetSeconds * 1.6) {
      scenes.push(current.join(" ")); current = []; seconds = 0;
    }
    current.push(sentence); seconds += est;
    if (seconds >= targetSeconds) {
      scenes.push(current.join(" ")); current = []; seconds = 0;
    }
  }
  if (current.length) scenes.push(current.join(" "));
  return scenes.length ? scenes : [script.trim()];
}

function keyword(text) {
  const words = text.match(/[A-Za-z][A-Za-z'-]+/g) || [];
  const content = words.filter(w => w.length >= 5 && !STOPWORDS.has(w.toLowerCase()));
  const picked = [...content].sort((a, b) => b.length - a.length).slice(0, 2);
  picked.sort((a, b) => words.indexOf(a) - words.indexOf(b));
  return (picked.length ? picked.join(" ") : (words[0] || "Watch")).toUpperCase();
}


// ---------- caption style sampling ----------
// Captions are usually bright text on a dark outline/box (or the
// reverse), so text rows show many bright<->dark pixel adjacencies
// that ordinary scenery rarely packs into one horizontal band.
// Sampling that band across several frames estimates where the
// captions sit, how big they are, the text and outline colours,
// whether they sit on a solid box, and any saturated highlight
// colour (the karaoke word). Returns null when no band stands out,
// so the caller keeps the default style instead of guessing.
function captionStyleFromFrames(frames) {
  const usable = (frames || []).filter(f => f && f.width > 8 && f.height > 8);
  if (!usable.length) return null;
  const H = usable[0].height, W = usable[0].width;
  const lumOf = (data, i) =>
    0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  const rowEdges = new Float64Array(H);
  for (const frame of usable) {
    const { width: w, height: h, data } = frame;
    for (let y = 0; y < h; y++) {
      let edges = 0;
      for (let x = 0; x < w - 1; x++) {
        const a = lumOf(data, (y * w + x) * 4);
        const b = lumOf(data, (y * w + x + 1) * 4);
        if ((a > 170 && b < 90) || (a < 90 && b > 170)) edges++;
      }
      rowEdges[Math.min(H - 1, Math.round(y * H / h))] += edges / w;
    }
  }
  for (let y = 0; y < H; y++) rowEdges[y] /= usable.length;
  // Smooth over ~2% of the height so one text line reads as one band.
  const win = Math.max(1, Math.round(H * 0.02));
  const smooth = new Float64Array(H);
  for (let y = 0; y < H; y++) {
    let sum = 0, n = 0;
    for (let k = y - win; k <= y + win; k++) {
      if (k >= 0 && k < H) { sum += rowEdges[k]; n++; }
    }
    smooth[y] = sum / n;
  }
  let peak = 0, peakY = -1;
  for (let y = 0; y < H; y++) if (smooth[y] > peak) { peak = smooth[y]; peakY = y; }
  if (peakY < 0 || peak < 0.015) return null;  // no caption-like band
  let top = peakY, bottom = peakY;
  while (top > 0 && smooth[top - 1] >= peak * 0.35) top--;
  while (bottom < H - 1 && smooth[bottom + 1] >= peak * 0.35) bottom++;
  const bandH = Math.max(1, bottom - top + 1);

  // Colours inside the band (central columns, where captions sit).
  const bright = new Map(), dark = new Map(), saturated = new Map();
  let brightN = 0, darkN = 0, bandN = 0;
  const bucket = (map, r, g, b) => {
    const key = [r, g, b].map(v => Math.round(v / 24) * 24).join(",");
    map.set(key, (map.get(key) || 0) + 1);
  };
  for (const frame of usable) {
    const { width: w, height: h, data } = frame;
    const y0 = Math.floor(top * h / H), y1 = Math.ceil((bottom + 1) * h / H);
    for (let y = y0; y < Math.min(h, y1); y++) {
      for (let x = Math.floor(w * 0.08); x < w * 0.92; x++) {
        const i = (y * w + x) * 4;
        const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
        const lum = lumOf(data, i);
        bandN++;
        if (lum > 170) { brightN++; bucket(bright, r, g, b); }
        else if (lum < 90) { darkN++; bucket(dark, r, g, b); }
        if (Math.max(r, g, b) - Math.min(r, g, b) > 90 && lum >= 50 && lum <= 230) {
          bucket(saturated, r, g, b);
        }
      }
    }
  }
  if (!bandN || (!brightN && !darkN)) return null;
  const topColor = (map, fallback) => {
    if (!map.size) return fallback;
    const key = [...map.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return "#" + key.split(",").map(v =>
      Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("");
  };
  // The box/outline touches the surrounding scenery; the text is
  // enclosed by it. So the category whose pixels rarely neighbour
  // a mid-tone pixel is the text (minority count breaks ties).
  let brightTouch = 0, darkTouch = 0;
  for (const frame of usable) {
    const { width: w, height: h, data } = frame;
    const y0 = Math.floor(top * h / H), y1 = Math.ceil((bottom + 1) * h / H);
    for (let y = y0; y < Math.min(h, y1); y++) {
      for (let x = Math.floor(w * 0.08); x < w * 0.92; x++) {
        const lum = lumOf(data, (y * w + x) * 4);
        if (lum > 90 && lum < 170) continue;
        const touches = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) return false;
          const nl = lumOf(data, (ny * w + nx) * 4);
          return nl > 90 && nl < 170;
        });
        if (!touches) continue;
        if (lum >= 170) brightTouch++; else darkTouch++;
      }
    }
  }
  const brightRatio = brightN ? brightTouch / brightN : 1;
  const darkRatio = darkN ? darkTouch / darkN : 1;
  const lightText = Math.abs(brightRatio - darkRatio) > 0.02
    ? brightRatio < darkRatio : brightN <= darkN;
  const color = lightText ? topColor(bright, "#ffffff") : topColor(dark, "#111111");
  const outlineColor = lightText ? topColor(dark, "#000000") : topColor(bright, "#ffffff");
  const majorityShare = Math.max(brightN, darkN) / bandN;
  const boxed = majorityShare > 0.45;
  // Outline weight from how much of the band the outline side fills
  // relative to the text: a heavy halo means a thicker stroke.
  const minority = Math.min(brightN, darkN) || 1;
  const outlineFrac = boxed ? 0.08
    : Math.min(0.28, Math.max(0.08, Math.max(brightN, darkN) / minority * 0.05));
  // Band height covers roughly two caption lines in most references.
  const textH = Math.max(4, bandH - 2 * win);
  const sizeFrac = Math.min(0.085, Math.max(0.034,
    (textH / H) * (H / W) / 2.2));
  let highlight = null;
  if (saturated.size) {
    const [key, count] = [...saturated.entries()].sort((a, b) => b[1] - a[1])[0];
    if (count / bandN > 0.015) {
      highlight = "#" + key.split(",").map(v =>
        Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("");
    }
  }
  return {
    y: Math.min(0.92, Math.max(0.12, (top + bottom) / 2 / H)),
    sizeFrac, color, outlineColor, outlineFrac, boxed, highlight,
    sampled: true,
  };
}

// ---------- scene transitions ----------
// How the inspiration moves between scenes, sampled at its cuts:
// each cut is re-sampled in a short window and the in-between
// frames are matched against three models -- a blend of the two
// scenes (fade), the two scenes side by side mid-push (slide), or
// one scene scaled about the centre (zoom punch). A cut with no
// in-between frames is a hard cut. The majority type across the
// sampled cuts (and its median duration) is then used between the
// generated scenes; with no usable cut the default fade applies
// instead of guessing.
const DEFAULT_TRANSITION = { type: "fade", duration: 0.35, direction: 1,
                             sampled: false };

function grayFrame(frame) {
  const { width, height, data } = frame;
  const gray = new Uint8ClampedArray(width * height);
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4;
    gray[i] = 0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2];
  }
  return { width, height, gray };
}

function meanAbsDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.gray.length; i++) sum += Math.abs(a.gray[i] - b.gray[i]);
  return sum / a.gray.length;
}

// Mean error if mid were alpha*a + (1-alpha)*b, alpha fitted.
function blendResidual(mid, a, b) {
  let num = 0, den = 0;
  for (let i = 0; i < mid.gray.length; i++) {
    const d = a.gray[i] - b.gray[i];
    num += (mid.gray[i] - b.gray[i]) * d;
    den += d * d;
  }
  const alpha = den ? Math.min(1, Math.max(0, num / den)) : 0.5;
  let sum = 0;
  for (let i = 0; i < mid.gray.length; i++)
    sum += Math.abs(mid.gray[i] - (alpha * a.gray[i] + (1 - alpha) * b.gray[i]));
  return sum / mid.gray.length;
}

// Mean error if mid were a (entering from the right) pushing b out
// to the left, or the mirror image when direction is -1: the
// entering scene occupies k columns on its side, the leaving
// scene the rest, both shifted by the same amount.
function slideResidual(mid, leaving, entering, k, direction) {
  const { width: W, height: H } = mid;
  let sum = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const fromEntering = direction > 0 ? x >= W - k : x < k;
      const srcX = direction > 0
        ? (fromEntering ? x - (W - k) : x + k)
        : (fromEntering ? x + (W - k) : x - k);
      const src = fromEntering ? entering : leaving;
      sum += Math.abs(mid.gray[y * W + x] - src.gray[y * W + srcX]);
    }
  }
  return sum / mid.gray.length;
}

// Mean error if mid were src scaled about the centre by s (>1
// zooms in, <1 zooms out); only in-bounds samples count.
function scaleResidual(mid, src, s) {
  const { width: W, height: H } = mid;
  let sum = 0, n = 0;
  for (let y = 0; y < H; y++) {
    const sy = Math.round(H / 2 + (y - H / 2) / s);
    if (sy < 0 || sy >= H) continue;
    for (let x = 0; x < W; x++) {
      const sx = Math.round(W / 2 + (x - W / 2) / s);
      if (sx < 0 || sx >= W) continue;
      sum += Math.abs(mid.gray[y * W + x] - src.gray[sy * W + sx]);
      n++;
    }
  }
  return n ? sum / n : Infinity;
}

// Classify one sampled cut: frames run from the last stable frame
// of the old scene to the first stable frame of the new one,
// interval seconds apart. Returns null when the window holds no
// real scene change.
function classifyTransitionWindow(frames, interval) {
  const usable = (frames || []).filter(f => f && f.width > 8 && f.height > 8);
  if (usable.length < 2) return null;
  const grays = usable.map(grayFrame);
  const a = grays[0], b = grays[grays.length - 1];
  const sceneDiff = meanAbsDiff(a, b);
  if (sceneDiff < 12) return null;
  const mids = grays.slice(1, -1).filter(g =>
    meanAbsDiff(g, a) > 6 && meanAbsDiff(g, b) > 6);
  if (!mids.length) return { type: "cut", duration: 0, direction: 1 };

  const W = a.width;
  let fade = 0, slide = 0, zoom = 0, slideDirection = 1;
  for (const mid of mids) {
    fade += blendResidual(mid, a, b);
    let bestSlide = Infinity, bestDirection = 1;
    for (const direction of [1, -1]) {
      for (const frac of [0.15, 0.3, 0.5, 0.7, 0.85]) {
        const r = slideResidual(mid, a, b,
                                Math.max(1, Math.round(W * frac)), direction);
        if (r < bestSlide) { bestSlide = r; bestDirection = direction; }
      }
    }
    slide += bestSlide;
    slideDirection = bestDirection;
    zoom += Math.min(...[1.12, 1.25, 1.45].flatMap(s =>
      [scaleResidual(mid, a, s), scaleResidual(mid, b, s),
       scaleResidual(mid, b, 1 / s)]));
  }
  const scores = [["fade", fade], ["slide", slide], ["zoom", zoom]]
    .map(([type, total]) => [type, total / mids.length])
    .sort((x, y) => x[1] - y[1]);
  // No model explains the in-between frames (busy motion, a wipe,
  // a flash): call it a hard cut rather than forcing a match.
  if (scores[0][1] > sceneDiff * 0.45)
    return { type: "cut", duration: 0, direction: 1 };
  const duration = Math.round(Math.min(0.7,
    Math.max(0.2, (mids.length + 1) * interval)) * 100) / 100;
  return { type: scores[0][0], duration,
           direction: scores[0][0] === "slide" ? slideDirection : 1 };
}

// Majority transition across sampled cut windows, with the median
// duration of the winning type.
function transitionStyleFromWindows(windows, interval) {
  const found = (windows || [])
    .map(w => classifyTransitionWindow(w, interval)).filter(Boolean);
  if (!found.length) return DEFAULT_TRANSITION;
  const counts = {};
  for (const f of found) counts[f.type] = (counts[f.type] || 0) + 1;
  const type = ["fade", "slide", "zoom", "cut"]
    .sort((x, y) => (counts[y] || 0) - (counts[x] || 0))[0];
  if (type === "cut")
    return { type, duration: 0, direction: 1, sampled: true };
  const durations = found.filter(f => f.type === type)
    .map(f => f.duration).sort((x, y) => x - y);
  const direction = type === "slide"
    ? (found.filter(f => f.type === "slide" && f.direction < 0).length >
       found.filter(f => f.type === "slide" && f.direction > 0).length ? -1 : 1)
    : 1;
  return { type, duration: durations[Math.floor(durations.length / 2)],
           direction, sampled: true };
}

// Eased 0..1 progress through a transition, or null when this
// moment is not inside one (hard cut, or past its duration).
function transitionProgress(t, transition) {
  if (!transition || transition.type === "cut" || !transition.duration)
    return null;
  if (t < 0 || t >= transition.duration) return null;
  const p = t / transition.duration;
  return p * p * (3 - 2 * p);   // smoothstep
}

// ---------- inspiration analysis ----------
async function analyzeInspo(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true; video.src = url;
  await new Promise((res, rej) => {
    video.onloadedmetadata = res; video.onerror = rej;
  });
  const duration = video.duration || 0;
  const aspect = video.videoHeight > video.videoWidth ? "9:16"
    : video.videoWidth > video.videoHeight ? "16:9" : "1:1";

  const small = document.createElement("canvas");
  small.width = 64; small.height = Math.max(36, Math.round(64 * video.videoHeight / video.videoWidth));
  const sctx = small.getContext("2d", { willReadFrequently: true });
  const seek = (t) => new Promise(res => {
    video.onseeked = res; video.currentTime = Math.min(t, Math.max(0, duration - 0.05));
  });

  // Palette from sampled frames.
  const buckets = new Map();
  const samples = 5;
  for (let i = 0; i < samples; i++) {
    await seek(duration * (i + 0.5) / samples);
    sctx.drawImage(video, 0, 0, small.width, small.height);
    const data = sctx.getImageData(0, 0, small.width, small.height).data;
    for (let p = 0; p < data.length; p += 16) {
      const key = [data[p], data[p + 1], data[p + 2]]
        .map(v => Math.round(v / 24) * 24).join(",");
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
  }
  const ranked = [...buckets.entries()].sort((a, b) => {
    const sat = (k) => { const v = k.split(",").map(Number); return Math.max(...v) - Math.min(...v); };
    return (sat(b[0]) > 40) - (sat(a[0]) > 40) || b[1] - a[1];
  }).slice(0, 5).map(([k]) =>
    "#" + k.split(",").map(v => Number(v).toString(16).padStart(2, "0")).join(""));

  // Caption style from larger frames spread across the video.
  const capCanvas = document.createElement("canvas");
  capCanvas.width = 192;
  capCanvas.height = Math.max(72,
    Math.round(192 * video.videoHeight / video.videoWidth));
  const capCtx = capCanvas.getContext("2d", { willReadFrequently: true });
  const capFrames = [];
  for (let i = 0; i < 8; i++) {
    await seek(duration * (0.08 + 0.84 * i / 7));
    capCtx.drawImage(video, 0, 0, capCanvas.width, capCanvas.height);
    const img = capCtx.getImageData(0, 0, capCanvas.width, capCanvas.height);
    capFrames.push({ width: img.width, height: img.height, data: img.data });
  }
  const caption = captionStyleFromFrames(capFrames) || DEFAULT_CAPTION;

  // Scene pacing from frame differences.
  let cuts = 0, prev = null;
  const cutTimes = [];
  const steps = Math.min(120, Math.max(10, Math.floor(duration * 2)));
  for (let i = 0; i < steps; i++) {
    await seek(duration * i / steps);
    sctx.drawImage(video, 0, 0, small.width, small.height);
    const data = sctx.getImageData(0, 0, small.width, small.height).data;
    if (prev) {
      let diff = 0;
      for (let p = 0; p < data.length; p += 16) diff += Math.abs(data[p] - prev[p]);
      if (diff / (data.length / 16) > 28) {
        cuts++;
        cutTimes.push(duration * i / steps);
      }
    }
    prev = data;
  }
  // Transition style: re-sample up to five cuts finely (the pacing
  // scan only sees one frame every ~0.5s, too coarse to tell a
  // fade from a hard cut). Each window runs from just before the
  // cut could have started to just after it was detected.
  const stepSeconds = duration / steps;
  const picked = cutTimes.length <= 5 ? cutTimes
    : [0, 1, 2, 3, 4].map(i =>
        cutTimes[Math.floor(i * (cutTimes.length - 1) / 4)]);
  const windows = [];
  for (const cutAt of picked) {
    const frames = [];
    for (let t = cutAt - stepSeconds - 0.3; t <= cutAt + 0.41; t += 0.1) {
      await seek(Math.max(0, t));
      sctx.drawImage(video, 0, 0, small.width, small.height);
      const img = sctx.getImageData(0, 0, small.width, small.height);
      frames.push({ width: img.width, height: img.height, data: img.data });
    }
    windows.push(frames);
  }
  const transition = transitionStyleFromWindows(windows, 0.1);
  const voice = await voiceCharacterFromFile(file);

  URL.revokeObjectURL(url);
  const avgScene = duration ? duration / (cuts + 1) : 4.0;
  return {
    aspect, duration: Math.round(duration * 10) / 10, cuts,
    avgScene: Math.min(7, Math.max(2.5, avgScene)),
    palette: ranked.length ? ranked : DEFAULT_PALETTE,
    caption,
    transition,
    voice,
  };
}

// ---------- blending several inspirations ----------
// One style profile from several analysed inspirations, so a
// channel's look can be sampled from a handful of its videos
// instead of whichever single one happened to be picked. Each
// aspect blends the way it was measured: aspect ratio and
// transition type by majority, scene pacing pooled over the total
// runtime and cuts, the palette round-robin across videos (near-
// duplicate colours merged, so every video contributes), caption
// position/size/outline averaged over the videos where captions
// were actually detected, and voice pitch by geometric mean (pitch
// is heard on a log scale). Anything no video supplied falls back
// to the same default a single analysis would have used.
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255];
}
function rgbToHex([r, g, b]) {
  return "#" + [r, g, b].map(v =>
    Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, "0"))
    .join("");
}
function averageColor(hexes) {
  const rgbs = hexes.map(hexToRgb).filter(Boolean);
  if (!rgbs.length) return null;
  return rgbToHex([0, 1, 2].map(i =>
    rgbs.reduce((sum, rgb) => sum + rgb[i], 0) / rgbs.length));
}
function majorityValue(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null, bestCount = 0;
  for (const v of values) {           // first-seen wins ties
    if (counts.get(v) > bestCount) { best = v; bestCount = counts.get(v); }
  }
  return best;
}
function blendStyleProfiles(profiles) {
  const usable = (profiles || []).filter(Boolean);
  if (!usable.length) return null;
  if (usable.length === 1) return { ...usable[0], sources: 1 };

  const duration = usable.reduce((sum, p) => sum + (p.duration || 0), 0);
  const cuts = usable.reduce((sum, p) => sum + (p.cuts || 0), 0);
  const scenes = usable.reduce((sum, p) => sum + (p.cuts || 0) + 1, 0);
  const avgScene = duration > 0
    ? Math.min(7, Math.max(2.5, duration / scenes))
    : usable.reduce((sum, p) => sum + p.avgScene, 0) / usable.length;

  // Palette: take each video's colours in rank order, one video at
  // a time, skipping anything close to a colour already picked.
  const palette = [];
  const maxRank = Math.max(...usable.map(p => (p.palette || []).length));
  for (let rank = 0; rank < maxRank && palette.length < 5; rank++) {
    for (const p of usable) {
      const colour = (p.palette || [])[rank];
      if (!colour || palette.length >= 5) continue;
      const rgb = hexToRgb(colour);
      const near = rgb && palette.some(picked => {
        const other = hexToRgb(picked);
        return other && Math.hypot(rgb[0] - other[0], rgb[1] - other[1],
                                   rgb[2] - other[2]) < 48;
      });
      if (!near) palette.push(colour);
    }
  }

  const captions = usable.map(p => p.caption)
    .filter(c => c && c.sampled);
  const mean = (values) =>
    values.reduce((sum, v) => sum + v, 0) / values.length;
  const highlights = captions.map(c => c.highlight).filter(Boolean);
  const caption = captions.length ? {
    y: mean(captions.map(c => c.y)),
    sizeFrac: mean(captions.map(c => c.sizeFrac)),
    color: averageColor(captions.map(c => c.color)) || DEFAULT_CAPTION.color,
    outlineColor: averageColor(captions.map(c => c.outlineColor)) ||
      DEFAULT_CAPTION.outlineColor,
    outlineFrac: mean(captions.map(c => c.outlineFrac)),
    boxed: captions.filter(c => c.boxed).length * 2 >= captions.length,
    highlight: highlights.length ? majorityValue(highlights) : null,
    sampled: true,
  } : DEFAULT_CAPTION;

  const transitions = usable.map(p => p.transition)
    .filter(t => t && t.sampled);
  let transition = DEFAULT_TRANSITION;
  if (transitions.length) {
    const type = majorityValue(transitions.map(t => t.type));
    const winners = transitions.filter(t => t.type === type);
    const durations = winners.map(t => t.duration).sort((a, b) => a - b);
    transition = {
      type,
      duration: type === "cut" ? 0
        : durations[Math.floor(durations.length / 2)],
      direction: type === "slide"
        ? majorityValue(winners.map(t => t.direction || 1)) : 1,
      sampled: true,
    };
  }

  const voices = usable.map(p => p.voice).filter(v => v && v.pitchHz);
  let voice = null;
  if (voices.length) {
    const pitchHz = Math.round(Math.exp(
      mean(voices.map(v => Math.log(v.pitchHz)))));
    const rates = voices.map(v => v.wordsPerMinute).filter(Boolean);
    const wordsPerMinute = rates.length ? Math.round(mean(rates)) : null;
    const picked = pickClosestVoice(pitchHz);
    voice = { pitchHz, wordsPerMinute, voiceId: picked.id,
              voiceLabel: picked.label,
              speed: speedForRate(wordsPerMinute), sampled: true };
  }

  return {
    aspect: majorityValue(usable.map(p => p.aspect)),
    duration: Math.round(duration * 10) / 10,
    cuts,
    avgScene,
    palette: palette.length ? palette : DEFAULT_PALETTE,
    caption,
    transition,
    voice,
    sources: usable.length,
  };
}

// ---------- saved style presets ----------
// An analysed (or blended) style profile can be saved under a
// name in this browser's localStorage and reapplied in one
// click, so a channel's look does not need re-analysing for
// every video. Only the profile numbers/colours are stored --
// never the inspiration video or script. Anything read back is
// re-validated field by field (sanitizeStyleProfile), so a
// corrupted or hand-edited entry degrades to defaults instead
// of breaking generation.
const PRESET_STORAGE_KEY = "clipforge.stylePresets.v1";
const MAX_STYLE_PRESETS = 20;
let styleAnalysed = false;   // true once a real profile is in use

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function cleanHex(value, fallback) {
  return /^#[0-9a-f]{6}$/i.test(value || "")
    ? value.toLowerCase() : fallback;
}
function sanitizeStyleProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const palette = (Array.isArray(raw.palette) ? raw.palette : [])
    .map(c => cleanHex(c, null)).filter(Boolean).slice(0, 5);
  const cap = raw.caption && typeof raw.caption === "object"
    ? raw.caption : {};
  const tr = raw.transition && typeof raw.transition === "object"
    ? raw.transition : {};
  const transitionType = ["fade", "slide", "zoom", "cut"].includes(tr.type)
    ? tr.type : DEFAULT_TRANSITION.type;
  let voice = null;
  if (raw.voice && Number.isFinite(Number(raw.voice.pitchHz))) {
    voice = {
      pitchHz: Math.round(clampNumber(raw.voice.pitchHz, 50, 500, 150)),
      wordsPerMinute: raw.voice.wordsPerMinute
        ? Math.round(clampNumber(raw.voice.wordsPerMinute, 60, 300, 156))
        : null,
      voiceId: /^[a-z]{2}_[a-z]+$/.test(raw.voice.voiceId || "")
        ? raw.voice.voiceId : null,
      voiceLabel: String(raw.voice.voiceLabel || "matched voice")
        .slice(0, 60),
      speed: clampNumber(raw.voice.speed, 0.85, 1.15, 1),
      sampled: true,
    };
  }
  return {
    aspect: ["9:16", "16:9", "1:1"].includes(raw.aspect)
      ? raw.aspect : "9:16",
    duration: Number.isFinite(Number(raw.duration))
      ? Math.max(0, Number(raw.duration)) : null,
    cuts: Number.isFinite(Number(raw.cuts))
      ? Math.max(0, Math.round(Number(raw.cuts))) : null,
    avgScene: clampNumber(raw.avgScene, 2.5, 7, 4.0),
    palette: palette.length ? palette : DEFAULT_PALETTE.slice(),
    caption: {
      y: clampNumber(cap.y, 0.05, 0.98, DEFAULT_CAPTION.y),
      sizeFrac: clampNumber(cap.sizeFrac, 0.02, 0.12,
                            DEFAULT_CAPTION.sizeFrac),
      color: cleanHex(cap.color, DEFAULT_CAPTION.color),
      outlineColor: cleanHex(cap.outlineColor,
                             DEFAULT_CAPTION.outlineColor),
      outlineFrac: clampNumber(cap.outlineFrac, 0, 0.3,
                               DEFAULT_CAPTION.outlineFrac),
      boxed: Boolean(cap.boxed),
      highlight: cleanHex(cap.highlight, null),
      sampled: Boolean(cap.sampled),
    },
    transition: {
      type: transitionType,
      duration: transitionType === "cut" ? 0
        : clampNumber(tr.duration, 0.05, 1.5, DEFAULT_TRANSITION.duration),
      direction: Number(tr.direction) < 0 ? -1 : 1,
      sampled: Boolean(tr.sampled),
    },
    voice,
    sources: Math.max(1, Math.round(clampNumber(raw.sources, 1, 50, 1))),
  };
}
function cleanPresetName(name) {
  return String(name || "").replace(/\s+/g, " ").trim().slice(0, 48);
}
function parseStylePresets(json) {
  let parsed;
  try { parsed = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set(), presets = [];
  for (const entry of parsed) {
    const name = cleanPresetName(entry && entry.name);
    const profile = entry && sanitizeStyleProfile(entry.style);
    if (!name || !profile || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    presets.push({ name, savedAt: String(entry.savedAt || ""),
                   style: profile });
    if (presets.length >= MAX_STYLE_PRESETS) break;
  }
  return presets;
}
function upsertStylePreset(presets, name, profile, savedAt) {
  const cleanName = cleanPresetName(name);
  const cleanProfile = sanitizeStyleProfile(profile);
  if (!cleanName || !cleanProfile) return presets.slice();
  return [{ name: cleanName, savedAt: savedAt || "", style: cleanProfile },
          ...presets.filter(p =>
            p.name.toLowerCase() !== cleanName.toLowerCase())]
    .slice(0, MAX_STYLE_PRESETS);
}
function removeStylePreset(presets, name) {
  const target = cleanPresetName(name).toLowerCase();
  return presets.filter(p => p.name.toLowerCase() !== target);
}
function loadStylePresets() {
  try { return parseStylePresets(localStorage.getItem(PRESET_STORAGE_KEY)); }
  catch { return []; }
}
function storeStylePresets(presets) {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(presets));
    return true;
  } catch { return false; }
}
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
       "'": "&#39;" }[c]));
}
function renderStyleChips() {
  const chips = [
    ...(style.presetName ? [`Preset: ${style.presetName}`] : []),
    ...(style.sources > 1 ? [`Blended from ${style.sources} videos`] : []),
    `Aspect ${style.aspect}`,
    ...(style.duration ? [`${style.duration}s`] : []),
    ...(style.cuts !== null && style.cuts !== undefined
        ? [`${style.cuts} cuts`] : []),
    `~${style.avgScene.toFixed(1)}s per scene`,
    style.transition && style.transition.sampled
      ? (style.transition.type === "cut"
           ? "Transitions: hard cuts"
           : `Transitions: ${style.transition.type} ` +
             `~${style.transition.duration.toFixed(1)}s`)
      : "Transitions: fade (default)",
    style.caption.sampled
      ? `Captions ~${Math.round(style.caption.y * 100)}% down \u00b7 ` +
        `${style.caption.color} on ${style.caption.outlineColor}` +
        (style.caption.boxed ? " (boxed)" : " (outlined)")
      : "Captions: default style (none detected)",
    style.voice
      ? `Voice ~${style.voice.pitchHz} Hz` +
        (style.voice.wordsPerMinute
           ? ` \u00b7 ~${style.voice.wordsPerMinute} wpm` : "") +
        ` \u2192 ${style.voice.voiceLabel} at ${style.voice.speed}\u00d7`
      : "Voice: your selection (none detected)",
  ];
  $("styleChips").innerHTML =
    chips.map(t => `<span class="chip">${escapeHtml(t)}</span>`).join("") +
    style.palette.map(c => {
      const colour = cleanHex(c, "#000000");
      return `<span class="chip"><span class="swatch" ` +
        `style="background:${colour}"></span>${colour}</span>`;
    }).join("");
}
function renderStylePresets() {
  const presets = loadStylePresets();
  $("presetList").innerHTML = presets.length
    ? presets.map((preset, i) =>
        `<span class="chip"><button type="button" class="presetApply" ` +
        `data-preset-apply="${i}" title="Apply this preset">` +
        `${escapeHtml(preset.name)}</button>` +
        `<button type="button" class="presetDelete" ` +
        `data-preset-delete="${i}" ` +
        `aria-label="Delete preset ${escapeHtml(preset.name)}" ` +
        `title="Delete this preset">\u00d7</button></span>`).join("")
    : `<span style="color:var(--muted);font-size:14px">` +
      `No saved presets yet.</span>`;
}
function applyStylePreset(preset) {
  const profile = preset && sanitizeStyleProfile(preset.style);
  if (!profile) return false;
  style = { ...profile, presetName: cleanPresetName(preset.name) };
  styleAnalysed = true;
  $("format").value = style.aspect;
  if (style.voice && style.voice.voiceId &&
      [...$("voice").options].some(o => o.value === style.voice.voiceId))
    $("voice").value = style.voice.voiceId;
  renderStyleChips();
  $("styleStatus").textContent =
    `Preset "${style.presetName}" applied \u2014 ready to generate.`;
  return true;
}

// ---------- voice character matching ----------
// The inspiration's narrator is characterised from its audio track:
// median fundamental pitch by autocorrelation over voiced frames,
// and speaking rate from syllable-like energy peaks in the voiced
// stretches. The closest built-in voice (by pitch, log scale) is
// then pre-selected and Kokoro's speed is nudged toward the
// sampled pace. This matches voice *character* (deep/bright,
// slow/fast) with an original stock voice -- it never clones the
// inspiration speaker. Returns null when too little voiced audio
// is found, so the caller keeps the user's own voice choice.
const VOICE_CATALOG = [
  { id: "af_heart", label: "Heart (female, US)", pitchHz: 200 },
  { id: "am_michael", label: "Michael (male, US)", pitchHz: 115 },
  { id: "af_bella", label: "Bella (female, US)", pitchHz: 215 },
  { id: "am_fenrir", label: "Fenrir (male, US)", pitchHz: 100 },
  { id: "bf_emma", label: "Emma (female, UK)", pitchHz: 190 },
  { id: "bm_george", label: "George (male, UK)", pitchHz: 125 },
];
const BASE_WORDS_PER_MINUTE = 156;   // splitScenes assumes 2.6 words/s

function pickClosestVoice(pitchHz) {
  let best = null, bestDist = Infinity;
  for (const voice of VOICE_CATALOG) {
    const dist = Math.abs(Math.log(pitchHz / voice.pitchHz));
    if (dist < bestDist) { bestDist = dist; best = voice; }
  }
  return best;
}

function speedForRate(wordsPerMinute) {
  if (!wordsPerMinute) return 1;
  const speed = Math.min(1.15, Math.max(0.85,
    wordsPerMinute / BASE_WORDS_PER_MINUTE));
  return Math.round(speed * 100) / 100;
}

function estimateVoiceCharacter(samples, sampleRate) {
  if (!samples || !sampleRate || samples.length < sampleRate * 2)
    return null;
  // Decimate to ~8 kHz: pitch and envelope need no more, and the
  // autocorrelation stays cheap on a minute of audio.
  const factor = Math.max(1, Math.round(sampleRate / 8000));
  const rate = sampleRate / factor;
  const maxSamples = Math.floor(rate * 60);
  const mono = new Float32Array(
    Math.min(maxSamples, Math.floor(samples.length / factor)));
  for (let i = 0; i < mono.length; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) sum += samples[i * factor + j] || 0;
    mono[i] = sum / factor;
  }
  // Frame energies (25 ms hop, 40 ms window) drive both the voiced
  // gate and the syllable-peak rate estimate.
  const hop = Math.round(rate * 0.025), win = Math.round(rate * 0.04);
  const frames = Math.floor((mono.length - win) / hop);
  if (frames < 40) return null;
  const rms = new Float64Array(frames);
  let energySum = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < win; i++) { const v = mono[f * hop + i]; sum += v * v; }
    rms[f] = Math.sqrt(sum / win);
    energySum += rms[f];
  }
  const meanRms = energySum / frames;
  if (meanRms < 0.005) return null;            // effectively silent
  const voicedGate = Math.max(0.01, meanRms * 0.55);

  // Pitch per voiced frame: normalised autocorrelation, lag range
  // 70-400 Hz, smallest lag near the peak wins (octave guard).
  const minLag = Math.floor(rate / 400), maxLag = Math.ceil(rate / 70);
  const pitches = [];
  for (let f = 0; f < frames; f += 2) {        // every 50 ms is plenty
    if (rms[f] < voicedGate) continue;
    const start = f * hop;
    let bestLag = -1, bestCorr = 0;
    const corrs = new Float64Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag++) {
      let dot = 0, a = 0, b = 0;
      for (let i = 0; i + lag < win; i++) {
        const x = mono[start + i], y = mono[start + i + lag];
        dot += x * y; a += x * x; b += y * y;
      }
      corrs[lag] = a && b ? dot / Math.sqrt(a * b) : 0;
      if (corrs[lag] > bestCorr) { bestCorr = corrs[lag]; bestLag = lag; }
    }
    if (bestLag < 0 || bestCorr < 0.45) continue;
    let lag = bestLag;
    for (let l = minLag; l < bestLag; l++)
      if (corrs[l] >= bestCorr * 0.97) { lag = l; break; }
    pitches.push(rate / lag);
  }
  if (pitches.length < 8) return null;
  pitches.sort((a, b) => a - b);
  const pitchHz = Math.round(pitches[Math.floor(pitches.length / 2)]);

  // Speaking rate: peaks in the smoothed energy envelope, at
  // least 120 ms apart, approximate syllable nuclei; ~1.35
  // syllables per English word converts to words per minute.
  let peaks = 0, lastPeak = -Infinity;
  for (let f = 2; f < frames - 2; f++) {
    const v = (rms[f - 1] + rms[f] * 2 + rms[f + 1]) / 4;
    const prev = (rms[f - 2] + rms[f - 1] * 2 + rms[f]) / 4;
    const next = (rms[f] + rms[f + 1] * 2 + rms[f + 2]) / 4;
    if (v > voicedGate && v >= prev && v > next &&
        f - lastPeak >= 5) { peaks++; lastPeak = f; }
  }
  // Rate is over the whole clip, pauses included: that is the
  // pace the generated narration should match.
  const totalSeconds = frames * 0.025;
  let wordsPerMinute = null;
  if (peaks >= 10 && totalSeconds > 2) {
    wordsPerMinute = Math.round(Math.min(220, Math.max(90,
      peaks / totalSeconds / 1.35 * 60)));
  }
  const voice = pickClosestVoice(pitchHz);
  return { pitchHz, wordsPerMinute, voiceId: voice.id,
           voiceLabel: voice.label, speed: speedForRate(wordsPerMinute),
           sampled: true };
}

// Decode the inspiration's audio track and characterise its voice.
// Any failure (no audio track, undecodable container) returns null
// and style analysis carries on without voice matching.
async function voiceCharacterFromFile(file) {
  const decodeCtx = new AudioContext();
  try {
    const decoded = await decodeCtx.decodeAudioData(
      await file.arrayBuffer());
    const channels = [];
    for (let c = 0; c < decoded.numberOfChannels; c++)
      channels.push(decoded.getChannelData(c));
    const length = Math.min(channels[0].length,
      Math.floor(decoded.sampleRate * 60));
    const mono = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      let sum = 0;
      for (const ch of channels) sum += ch[i];
      mono[i] = sum / channels.length;
    }
    return estimateVoiceCharacter(mono, decoded.sampleRate);
  } catch {
    return null;
  } finally { decodeCtx.close(); }
}

// ---------- voice ----------
async function loadVoice(onProgress) {
  if (tts) return tts;
  const { KokoroTTS } = await import(
    "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js");
  const model = "onnx-community/Kokoro-82M-v1.0-ONNX";
  const attempts = navigator.gpu
    ? [{ dtype: "fp16", device: "webgpu" }, { dtype: "q8", device: "wasm" }]
    : [{ dtype: "q8", device: "wasm" }];
  let lastError;
  for (const opts of attempts) {
    try {
      tts = await KokoroTTS.from_pretrained(model, {
        ...opts,
        progress_callback: (p) => {
          if (p.status === "progress" && p.total) {
            onProgress(`Downloading voice model… ${Math.round(p.loaded / p.total * 100)}% (one time, then cached)`);
          }
        },
      });
      return tts;
    } catch (e) { lastError = e; }
  }
  throw lastError;
}

// ---------- karaoke captions ----------
// Word timings are estimated from the voice track's real duration:
// each word gets time in proportion to its length, with a small extra
// pause after sentence punctuation, so the highlight tracks the voice.
function karaokeTimings(words, voiceDuration) {
  const weights = words.map(w =>
    Math.max(2, w.replace(/[^A-Za-z0-9]/g, "").length) +
    (/[.!?]$/.test(w) ? 3 : /[,;:]$/.test(w) ? 1.5 : 0));
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  return weights.map(w => {
    const start = acc / total * voiceDuration;
    acc += w;
    return { start, end: acc / total * voiceDuration };
  });
}
function activeWordAt(timings, t) {
  if (!timings.length) return -1;
  if (t >= timings[timings.length - 1].end) return timings.length - 1;
  return timings.findIndex(w => t >= w.start && t < w.end);
}

// ---------- hook card ----------
// The opening card: big title text over the first scene for the
// first couple of seconds, while the narration and karaoke captions
// already run underneath, then it fades out and the scene keyword
// takes its place. Text comes from the hook field when given, else
// the video title, else the script's opening line shortened to a
// punchy phrase. It is always the creator's own wording.
const HOOK_SECONDS = 2.0;
function deriveHook(script, hookText, title) {
  const clean = (v) => (v || "").replace(/\s+/g, " ").trim();
  const shorten = (text, maxWords, maxChars) => {
    let out = text.split(/\s+/).slice(0, maxWords).join(" ");
    if (out.length > maxChars) {
      out = out.slice(0, maxChars).replace(/\s+\S*$/, "").trim();
    }
    return out.replace(/[.,;:]+$/, "");
  };
  const explicit = clean(hookText);
  if (explicit) return shorten(explicit, 10, 64);
  const named = clean(title);
  if (named && !/^(my short|clipforge video)$/i.test(named)) {
    return shorten(named, 10, 64);
  }
  const opening = clean(script).split(/(?<=[.!?])\s+/)[0] || "";
  if (opening) {
    const clause = opening.split(/[,;:—–-]/)[0].trim();
    if (clause.split(/\s+/).length >= 3 && clause.length <= 64) {
      return shorten(clause, 9, 64);
    }
    return shorten(opening, 8, 56);
  }
  return "Watch this";
}
// Pure timing for the card: scale/fade in, hold, fade out at the end.
function hookCardState(t, duration = HOOK_SECONDS) {
  if (!(duration > 0) || t < 0 || t >= duration) {
    return { visible: false, alpha: 0, scale: 1 };
  }
  const fadeIn = Math.min(1, t / 0.35);
  const fadeOut = t > duration - 0.4
    ? Math.max(0, (duration - t) / 0.4) : 1;
  const eased = 1 - Math.pow(1 - fadeIn, 3);
  return {
    visible: true,
    alpha: Math.min(fadeIn, fadeOut),
    scale: 0.92 + 0.08 * eased + 0.03 * (1 - fadeOut),
  };
}
function drawHookCard(ctx, W, H, text, t, duration) {
  const state = hookCardState(t, duration);
  if (!state.visible || !text) return;
  const palette = style.palette;
  const cap = style.caption || DEFAULT_CAPTION;
  const accent = cap.highlight || palette[0];
  const centreY = H * 0.36;
  ctx.save();
  ctx.globalAlpha = state.alpha;
  ctx.translate(W / 2, centreY);
  ctx.scale(state.scale, state.scale);
  ctx.translate(-W / 2, -centreY);
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  let size = W * 0.115;
  let lines = [];
  for (;;) {
    ctx.font = `800 ${size}px system-ui, sans-serif`;
    lines = wrapText(ctx, text, W * 0.82);
    if ((lines.length <= 3 && lines.length * size * 1.16 <= H * 0.40) ||
        size <= W * 0.045) break;
    size *= 0.9;
  }
  const lineH = size * 1.16;
  const textW = Math.max(...lines.map(l => ctx.measureText(l).width));
  const padX = W * 0.055, padY = size * 0.55;
  const boxW = Math.min(W - 64, textW + padX * 2);
  const boxH = lines.length * lineH + padY * 2 + size * 0.35;
  const boxX = (W - boxW) / 2, boxY = centreY - boxH / 2;
  if (cap.boxed) {
    const [r, g, b] = hexRgb(cap.outlineColor);
    ctx.fillStyle = `rgba(${r},${g},${b},0.85)`;
  } else {
    ctx.fillStyle = "rgba(0,0,0,0.45)";
  }
  ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 32); ctx.fill();
  // Accent rule in the sampled highlight / palette colour.
  ctx.fillStyle = accent;
  const ruleW = W * 0.22;
  ctx.beginPath();
  ctx.roundRect((W - ruleW) / 2, boxY + padY * 0.55, ruleW, 12, 6);
  ctx.fill();
  let y = centreY - (lines.length * lineH) / 2 + lineH / 2 + size * 0.16;
  for (const line of lines) {
    if (!cap.boxed) {
      ctx.strokeStyle = cap.outlineColor;
      ctx.lineWidth = Math.max(3, size * cap.outlineFrac);
      ctx.lineJoin = "round";
      ctx.strokeText(line, W / 2, y);
    }
    ctx.fillStyle = cap.color;
    ctx.fillText(line, W / 2, y);
    y += lineH;
  }
  ctx.restore();
}

// ---------- progress bar and end-screen follow card ----------
// Short-form videos carry two retention cues the studio lacked: a
// thin bar along the bottom edge that fills across the WHOLE video
// (the scene dots only say which scene, not how far through), and
// an end-screen card over the final seconds asking viewers to
// follow, so the last frame is a call to action instead of a scene
// simply stopping. Both use the sampled caption highlight /
// palette accent, like the hook card. The timing helpers are pure
// so they can be tested without a canvas.
// [pure:progress-endcard]
const END_CARD_SECONDS = 2.5;
function progressFraction(elapsed, total) {
  if (!(total > 0) || !(elapsed > 0)) return 0;
  return Math.min(1, elapsed / total);
}
function deriveFollowText(followText) {
  const clean = (followText || "").replace(/\s+/g, " ").trim();
  if (!clean) return "Follow for more";
  return clean.length > 48
    ? clean.slice(0, 48).replace(/\s+\S*$/, "").trim() || clean.slice(0, 48)
    : clean;
}
// Pure timing for the end card: it appears for the last
// END_CARD_SECONDS (capped at 35% of a very short video so it
// never covers most of it), eases in, then holds to the final
// frame -- there is no fade-out, the card IS the ending.
function endCardState(elapsed, total, duration = END_CARD_SECONDS) {
  if (!(total > 0) || !(duration > 0)) {
    return { visible: false, alpha: 0, scale: 1 };
  }
  const window_ = Math.min(duration, total * 0.35);
  const start = total - window_;
  if (elapsed < start) return { visible: false, alpha: 0, scale: 1 };
  const fadeIn = Math.min(1, (elapsed - start) / 0.35);
  const eased = 1 - Math.pow(1 - fadeIn, 3);
  return { visible: true, alpha: fadeIn, scale: 0.94 + 0.06 * eased };
}
// [/pure:progress-endcard]
function drawProgressBar(ctx, W, H, fraction) {
  const palette = style.palette;
  const cap = style.caption || DEFAULT_CAPTION;
  const barH = Math.max(8, Math.round(H * 0.006));
  ctx.save();
  ctx.fillStyle = "rgba(255,255,255,0.22)";
  ctx.fillRect(0, H - barH, W, barH);
  ctx.fillStyle = cap.highlight || palette[0];
  ctx.fillRect(0, H - barH, W * Math.min(1, Math.max(0, fraction)), barH);
  ctx.restore();
}
function drawEndCard(ctx, W, H, text, elapsed, total) {
  const state = endCardState(elapsed, total);
  if (!state.visible || !text) return;
  const palette = style.palette;
  const cap = style.caption || DEFAULT_CAPTION;
  const accent = cap.highlight || palette[0];
  const centreY = H * 0.42;
  ctx.save();
  // Dim the final scene behind the card so it reads as an ending.
  ctx.fillStyle = `rgba(0,0,0,${0.35 * state.alpha})`;
  ctx.fillRect(0, 0, W, H);
  ctx.globalAlpha = state.alpha;
  ctx.translate(W / 2, centreY);
  ctx.scale(state.scale, state.scale);
  ctx.translate(-W / 2, -centreY);
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  let size = W * 0.085;
  let lines = [];
  for (;;) {
    ctx.font = `800 ${size}px system-ui, sans-serif`;
    lines = wrapText(ctx, text, W * 0.80);
    if ((lines.length <= 3 && lines.length * size * 1.16 <= H * 0.34) ||
        size <= W * 0.04) break;
    size *= 0.9;
  }
  const lineH = size * 1.16;
  const subSize = W * 0.034;
  const textW = Math.max(...lines.map(l => ctx.measureText(l).width));
  const padX = W * 0.055, padY = size * 0.55;
  const boxW = Math.min(W - 64, Math.max(textW, W * 0.52) + padX * 2);
  const boxH = lines.length * lineH + subSize * 2.4 + padY * 2;
  const boxX = (W - boxW) / 2, boxY = centreY - boxH / 2;
  if (cap.boxed) {
    const [r, g, b] = hexRgb(cap.outlineColor);
    ctx.fillStyle = `rgba(${r},${g},${b},0.88)`;
  } else {
    ctx.fillStyle = "rgba(0,0,0,0.55)";
  }
  ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 32); ctx.fill();
  ctx.fillStyle = accent;
  const ruleW = W * 0.22;
  ctx.beginPath();
  ctx.roundRect((W - ruleW) / 2, boxY + padY * 0.55, ruleW, 12, 6);
  ctx.fill();
  let y = boxY + padY + size * 0.25 + lineH / 2;
  for (const line of lines) {
    if (!cap.boxed) {
      ctx.strokeStyle = cap.outlineColor;
      ctx.lineWidth = Math.max(3, size * cap.outlineFrac);
      ctx.lineJoin = "round";
      ctx.strokeText(line, W / 2, y);
    }
    ctx.fillStyle = cap.color;
    ctx.fillText(line, W / 2, y);
    y += lineH;
  }
  ctx.font = `600 ${subSize}px system-ui, sans-serif`;
  ctx.fillStyle = cap.color;
  ctx.globalAlpha = state.alpha * 0.8;
  ctx.fillText("Thanks for watching", W / 2, y + subSize * 0.7);
  ctx.restore();
}

// ---------- scene drawing ----------
function hexRgb(hex) {
  const h = hex.replace("#", "");
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
}
function scaled(hex, f) {
  const [r, g, b] = hexRgb(hex).map(v => Math.round(Math.min(255, v * f)));
  return `rgb(${r},${g},${b})`;
}
function seededRandom(seed) {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
}
function wrapText(ctx, text, maxWidth) {
  const words = text.split(/\s+/), lines = [];
  let line = "";
  for (const word of words) {
    const test = line ? line + " " + word : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line); line = word;
    } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

// Ken Burns camera move for one scene: a slow, eased zoom with a
// gentle pan, alternating direction scene to scene so consecutive
// scenes never drift the same way. Returns the scale about the
// frame centre plus pan offsets as fractions of width/height.
// The scale never drops to 1, and the pan stays inside the
// overscale margin ((scale - 1) / 2), so the moving picture
// always covers the whole frame with no edge gaps. Captions, the
// hook card and progress dots are drawn outside this transform
// and stay perfectly still for readability.
const KEN_BURNS_MOVES = [
  { from: 1.08, to: 1.18, panX: 0.020, panY: -0.012 },  // push in, drift right/up
  { from: 1.18, to: 1.08, panX: -0.020, panY: 0.010 },  // pull back, drift left/down
  { from: 1.08, to: 1.17, panX: -0.018, panY: 0.012 },  // push in, drift left/down
  { from: 1.17, to: 1.08, panX: 0.018, panY: -0.010 },  // pull back, drift right/up
];
function kenBurnsAt(index, t, sceneDuration) {
  const move = KEN_BURNS_MOVES[((index % 4) + 4) % 4];
  const raw = sceneDuration > 0 ? t / sceneDuration : 1;
  const clamped = Math.min(1, Math.max(0, raw));
  const p = clamped * clamped * (3 - 2 * clamped);   // smoothstep ease
  return {
    scale: move.from + (move.to - move.from) * p,
    panX: move.panX * (p - 0.5) * 2,
    panY: move.panY * (p - 0.5) * 2,
  };
}

// ---------- generated scene art ----------
// Each scene gets original artwork generated from its keyword
// instead of a plain gradient with random dots: the keyword picks
// a motif (money -> rising bars and a coin, ocean -> waves and a
// sail, space -> a ringed planet, and so on; anything else gets a
// seeded abstract composition), and a hash of the keyword seeds
// the details, so the same keyword always draws the same art and
// different keywords never look alike. Colours come from the
// sampled palette, and the art sits between the keyword above and
// the captions below, inside the Ken Burns move. Pure canvas, no
// model download and no paid API; the local diffusion backends on
// the roadmap can later replace this behind the same draw call.
const SCENE_ART_MOTIFS = [
  ["finance", "money gold bank stock market price dollar rupee profit finance trading crypto bitcoin economy business sales revenue cost wealth invest"],
  ["ocean", "ocean sea water river lake rain wave beach island ship boat fish swim"],
  ["space", "space star planet moon earth sun sky universe galaxy astronaut rocket mars solar cosmic"],
  ["nature", "nature mountain forest tree animal bird flower garden jungle lion dog cat horse elephant"],
  ["city", "city building home house street road bridge town village school hospital office"],
  ["health", "health heart body food diet exercise sleep doctor disease virus muscle"],
  ["tech", "brain mind computer robot artificial intelligence technology science data internet phone software code machine learning"],
  ["energy", "fire energy power light electric electricity flame heat burn fuel"],
  ["time", "time clock day year history ancient future morning night today tomorrow century"],
];
function sceneArtFor(keywordText) {
  const text = String(keywordText || "").toLowerCase();
  const words = text.match(/[a-z]+/g) || [];
  let motif = "abstract";
  for (const [name, stems] of SCENE_ART_MOTIFS) {
    const hit = stems.split(" ").some(stem =>
      words.some(w => w === stem || (stem.length >= 4 && w.startsWith(stem))));
    if (hit) { motif = name; break; }
  }
  // FNV-1a hash of the keyword: stable across runs and devices.
  let seed = 2166136261;
  for (let i = 0; i < text.length; i++) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  return { motif, seed: (seed >>> 0) % 2147483646 + 1 };
}

function drawSceneArt(ctx, W, H, scene, index) {
  const palette = style.palette;
  const accent = palette[index % palette.length];
  const accent2 = palette[(index + 1) % palette.length];
  const art = sceneArtFor(keyword(scene));
  const rng = seededRandom(art.seed);
  const cx = W / 2, cy = H * 0.59;
  const R = Math.min(W * 0.36, H * 0.22);
  const lw = Math.max(3, R * 0.035);
  ctx.save();
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  // Soft halo behind the motif so it reads as one picture.
  const halo = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R * 1.55);
  halo.addColorStop(0, accent + "40"); halo.addColorStop(1, accent + "00");
  ctx.fillStyle = halo;
  ctx.beginPath(); ctx.arc(cx, cy, R * 1.55, 0, Math.PI * 2); ctx.fill();
  const circle = (x, y, r, fill) => {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill; ctx.fill();
  };
  const ring = (x, y, r, stroke, width) => {
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.strokeStyle = stroke; ctx.lineWidth = width || lw; ctx.stroke();
  };
  const line = (pts, stroke, width) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = stroke; ctx.lineWidth = width || lw; ctx.stroke();
  };

  if (art.motif === "finance") {
    const base = cy + R * 0.85, bw = R * 0.30, gap = R * 0.16;
    const tops = [];
    for (let i = 0; i < 5; i++) {
      const h = R * (0.45 + i * 0.24 + rng() * 0.22);
      const x = cx - (5 * bw + 4 * gap) / 2 + i * (bw + gap);
      ctx.fillStyle = (i % 2 ? accent2 : accent) + "d9";
      ctx.fillRect(x, base - h, bw, h);
      tops.push([x + bw / 2, base - h - R * 0.10]);
    }
    line([[cx - R * 1.25, base], [cx + R * 1.25, base]], "rgba(255,255,255,0.65)");
    line(tops, "#ffffff", lw * 1.2);
    const [ax, ay] = tops[tops.length - 1];
    line([[ax - R * 0.22, ay + R * 0.02], [ax, ay], [ax - R * 0.02, ay + R * 0.24]],
         "#ffffff", lw * 1.2);
    circle(cx + R * 0.95, cy - R * 0.85, R * 0.30, accent + "e6");
    ring(cx + R * 0.95, cy - R * 0.85, R * 0.19, "rgba(255,255,255,0.85)");
  } else if (art.motif === "ocean") {
    circle(cx + R * 0.72, cy - R * 0.72, R * 0.30, accent2 + "e6");
    // Sailboat: hull, mast and two sails above the waves.
    const bx = cx - R * 0.25, by = cy + R * 0.18;
    ctx.beginPath();
    ctx.moveTo(bx - R * 0.55, by); ctx.lineTo(bx + R * 0.55, by);
    ctx.lineTo(bx + R * 0.34, by + R * 0.30); ctx.lineTo(bx - R * 0.34, by + R * 0.30);
    ctx.closePath(); ctx.fillStyle = accent + "e6"; ctx.fill();
    line([[bx, by], [bx, by - R * 0.95]], "#ffffff");
    ctx.beginPath();
    ctx.moveTo(bx + R * 0.06, by - R * 0.92); ctx.lineTo(bx + R * 0.52, by - R * 0.08);
    ctx.lineTo(bx + R * 0.06, by - R * 0.08); ctx.closePath();
    ctx.fillStyle = "rgba(255,255,255,0.92)"; ctx.fill();
    ctx.beginPath();
    ctx.moveTo(bx - R * 0.06, by - R * 0.80); ctx.lineTo(bx - R * 0.42, by - R * 0.08);
    ctx.lineTo(bx - R * 0.06, by - R * 0.08); ctx.closePath();
    ctx.fillStyle = accent2 + "d9"; ctx.fill();
    for (let row = 0; row < 4; row++) {
      const pts = [], y0 = cy + R * (0.48 + row * 0.24), phase = rng() * 6.28;
      for (let i = 0; i <= 24; i++) {
        const x = cx - R * 1.3 + (i / 24) * R * 2.6;
        pts.push([x, y0 + Math.sin(i / 24 * 6.28 * 2 + phase) * R * 0.07]);
      }
      line(pts, row % 2 ? accent2 + "cc" : "rgba(255,255,255,0.75)");
    }
  } else if (art.motif === "space") {
    circle(cx, cy, R * 0.62, accent + "e6");
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath();
      ctx.ellipse(cx, cy + i * R * 0.26, R * 0.58, R * 0.16, 0, 0.15, Math.PI - 0.15);
      ctx.strokeStyle = "rgba(255,255,255,0.45)"; ctx.lineWidth = lw; ctx.stroke();
    }
    ctx.beginPath();
    ctx.ellipse(cx, cy, R * 1.25, R * 0.34, -0.32, 0, Math.PI * 2);
    ctx.strokeStyle = accent2 + "e6"; ctx.lineWidth = lw * 1.6; ctx.stroke();
    const a = rng() * Math.PI * 2;
    circle(cx + Math.cos(a) * R * 1.25, cy + Math.sin(a) * R * 0.34 - R * 0.18,
           R * 0.14, "#ffffff");
    for (let i = 0; i < 14; i++) {
      circle(cx + (rng() - 0.5) * R * 2.7, cy + (rng() - 0.5) * R * 2.0,
             1.5 + rng() * 2.5, `rgba(255,255,255,${0.4 + rng() * 0.6})`);
    }
  } else if (art.motif === "nature") {
    circle(cx - R * 0.85, cy - R * 0.72, R * 0.28, accent2 + "e6");
    const ridge = (base, peak, fill) => {
      ctx.beginPath(); ctx.moveTo(cx - R * 1.35, base);
      let x = cx - R * 1.35;
      while (x < cx + R * 1.35) {
        const step = R * (0.35 + rng() * 0.4);
        ctx.lineTo(x + step / 2, base - peak * (0.55 + rng() * 0.7));
        ctx.lineTo(x + step, base - peak * rng() * 0.25);
        x += step;
      }
      ctx.lineTo(cx + R * 1.35, base); ctx.closePath();
      ctx.fillStyle = fill; ctx.fill();
    };
    ridge(cy + R * 0.55, R * 1.05, accent + "80");
    ridge(cy + R * 0.95, R * 0.80, accent + "d9");
    for (let i = 0; i < 5; i++) {           // pine silhouettes
      const x = cx - R * 1.05 + i * R * 0.52 + rng() * R * 0.15;
      const y = cy + R * 0.98, h = R * (0.42 + rng() * 0.30);
      ctx.beginPath();
      ctx.moveTo(x, y - h); ctx.lineTo(x + R * 0.16, y - h * 0.25);
      ctx.lineTo(x + R * 0.06, y - h * 0.25); ctx.lineTo(x + R * 0.06, y);
      ctx.lineTo(x - R * 0.06, y); ctx.lineTo(x - R * 0.06, y - h * 0.25);
      ctx.lineTo(x - R * 0.16, y - h * 0.25); ctx.closePath();
      ctx.fillStyle = "rgba(0,0,0,0.45)"; ctx.fill();
    }
  } else if (art.motif === "city") {
    circle(cx + R * 0.95, cy - R * 0.80, R * 0.22, "rgba(255,255,255,0.9)");
    const base = cy + R * 0.95;
    let x = cx - R * 1.3;
    while (x < cx + R * 1.15) {
      const bw = R * (0.26 + rng() * 0.24), bh = R * (0.7 + rng() * 1.15);
      ctx.fillStyle = (rng() > 0.5 ? accent : accent2) + "d9";
      ctx.fillRect(x, base - bh, bw, bh);
      for (let wy = base - bh + R * 0.14; wy < base - R * 0.12; wy += R * 0.20) {
        for (let wx = x + R * 0.07; wx < x + bw - R * 0.05; wx += R * 0.14) {
          if (rng() > 0.45) {
            ctx.fillStyle = `rgba(255,240,190,${0.55 + rng() * 0.45})`;
            ctx.fillRect(wx, wy, R * 0.055, R * 0.085);
          }
        }
      }
      x += bw + R * 0.07;
    }
    line([[cx - R * 1.35, base], [cx + R * 1.35, base]], "rgba(255,255,255,0.65)");
  } else if (art.motif === "health") {
    const s = R * 0.95;                     // heart behind the pulse line
    ctx.beginPath();
    ctx.moveTo(cx, cy + s * 0.78);
    ctx.bezierCurveTo(cx - s * 1.25, cy - s * 0.05, cx - s * 0.72, cy - s * 1.05,
                      cx, cy - s * 0.38);
    ctx.bezierCurveTo(cx + s * 0.72, cy - s * 1.05, cx + s * 1.25, cy - s * 0.05,
                      cx, cy + s * 0.78);
    ctx.closePath(); ctx.fillStyle = accent + "d9"; ctx.fill();
    const y = cy + R * 0.05;
    line([[cx - R * 1.3, y], [cx - R * 0.55, y], [cx - R * 0.38, y - R * 0.34],
          [cx - R * 0.16, y + R * 0.40], [cx + R * 0.02, y - R * 0.62],
          [cx + R * 0.20, y], [cx + R * 1.3, y]], "#ffffff", lw * 1.3);
  } else if (art.motif === "tech") {
    const nodes = [];
    for (let i = 0; i < 16; i++) {
      const a = rng() * Math.PI * 2, d = Math.sqrt(rng());
      nodes.push([cx + Math.cos(a) * d * R * 1.25, cy + Math.sin(a) * d * R * 0.92]);
    }
    nodes.push([cx, cy]);
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[i][0] - nodes[j][0], dy = nodes[i][1] - nodes[j][1];
        if (dx * dx + dy * dy < (R * 0.85) ** 2) {
          line([nodes[i], nodes[j]], accent2 + "70", lw * 0.7);
        }
      }
    }
    nodes.forEach(([x, y], i) =>
      circle(x, y, i === nodes.length - 1 ? R * 0.13 : R * (0.045 + rng() * 0.05),
             i % 3 ? accent + "e6" : "#ffffff"));
    ring(cx, cy, R * 0.30, "rgba(255,255,255,0.7)");
  } else if (art.motif === "energy") {
    for (let i = 0; i < 12; i++) {          // rays
      const a = i / 12 * Math.PI * 2 + rng() * 0.12;
      line([[cx + Math.cos(a) * R * 0.78, cy + Math.sin(a) * R * 0.78],
            [cx + Math.cos(a) * R * (1.05 + rng() * 0.25),
             cy + Math.sin(a) * R * (1.05 + rng() * 0.25)]],
           accent2 + "cc", lw * 1.2);
    }
    const flame = (s, fill) => {
      ctx.beginPath();
      ctx.moveTo(cx, cy - s);
      ctx.bezierCurveTo(cx + s * 0.72, cy - s * 0.25, cx + s * 0.58, cy + s * 0.55,
                        cx, cy + s * 0.82);
      ctx.bezierCurveTo(cx - s * 0.58, cy + s * 0.55, cx - s * 0.72, cy - s * 0.25,
                        cx, cy - s);
      ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
    };
    flame(R * 0.85, accent + "e6");
    flame(R * 0.52, accent2 + "e6");
    flame(R * 0.26, "rgba(255,255,255,0.92)");
  } else if (art.motif === "time") {
    ring(cx, cy, R * 0.92, accent + "e6", lw * 2.2);
    ring(cx, cy, R * 0.76, "rgba(255,255,255,0.55)");
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * Math.PI * 2, long = i % 3 === 0;
      line([[cx + Math.cos(a) * R * (long ? 0.58 : 0.66),
             cy + Math.sin(a) * R * (long ? 0.58 : 0.66)],
            [cx + Math.cos(a) * R * 0.72, cy + Math.sin(a) * R * 0.72]],
           "#ffffff", long ? lw * 1.2 : lw * 0.7);
    }
    const hourA = rng() * Math.PI * 2, minA = rng() * Math.PI * 2;
    line([[cx, cy], [cx + Math.cos(hourA) * R * 0.42, cy + Math.sin(hourA) * R * 0.42]],
         "#ffffff", lw * 1.8);
    line([[cx, cy], [cx + Math.cos(minA) * R * 0.62, cy + Math.sin(minA) * R * 0.62]],
         accent2, lw * 1.3);
    circle(cx, cy, R * 0.07, "#ffffff");
  } else {                                  // abstract, seeded by keyword
    for (let i = 0; i < 5; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * (0.35 + i * 0.20), rng() * 6.28, rng() * 3 + 2.5);
      ctx.strokeStyle = (i % 2 ? accent2 : accent) + "b3";
      ctx.lineWidth = lw * (1 + rng()); ctx.stroke();
    }
    for (let i = 0; i < 9; i++) {
      const x = cx + (rng() - 0.5) * R * 2.4, y = cy + (rng() - 0.5) * R * 1.8;
      const s = R * (0.10 + rng() * 0.22), fill = (i % 2 ? accent : accent2) + "d9";
      if (i % 3 === 0) circle(x, y, s * 0.6, fill);
      else if (i % 3 === 1) { ctx.fillStyle = fill; ctx.fillRect(x - s / 2, y - s / 2, s, s); }
      else {
        ctx.beginPath();
        ctx.moveTo(x, y - s * 0.65); ctx.lineTo(x + s * 0.6, y + s * 0.5);
        ctx.lineTo(x - s * 0.6, y + s * 0.5); ctx.closePath();
        ctx.fillStyle = fill; ctx.fill();
      }
    }
  }
  ctx.restore();
}

function drawScene(ctx, W, H, scene, index, total, t, sceneDuration,
                   hookText = null, hookDuration = HOOK_SECONDS,
                   alpha = 1, bare = false, overlay = null) {
  const palette = style.palette;
  ctx.globalAlpha = alpha;
  // Ken Burns: move the scene picture (background + keyword);
  // captions, hook card and dots below stay untransformed.
  const kb = kenBurnsAt(index, t, sceneDuration);
  ctx.save();
  ctx.translate(W / 2 + kb.panX * W, H / 2 + kb.panY * H);
  ctx.scale(kb.scale, kb.scale);
  ctx.translate(-W / 2, -H / 2);
  const c1 = scaled(palette[index % palette.length], 0.55);
  const c2 = scaled(palette[(index + 1) % palette.length], 0.30);
  const grad = ctx.createLinearGradient(0, 0, W * 0.3, H);
  grad.addColorStop(0, c1); grad.addColorStop(1, c2);
  ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);

  const rng = seededRandom(1000 + index);
  ctx.save();
  for (let i = 0; i < 7; i++) {
    const cx = rng() * W, cy = rng() * H, r = 90 + rng() * 250;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = palette[index % palette.length] + "1a"; ctx.fill();
  }
  for (let i = 0; i < 90; i++) {
    const cx = rng() * W, cy = rng() * H, r = 1 + rng() * 2.2;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,255,255,${0.15 + rng() * 0.45})`; ctx.fill();
  }
  ctx.restore();

  // Generated artwork for this scene's keyword, over the gradient.
  drawSceneArt(ctx, W, H, scene, index);

  // Keyword (held back while the hook card is up, then fades in)
  const fade = hookText && index === 0
    ? Math.min(1, Math.max(0, (t - hookDuration) / 0.3))
    : Math.min(1, t / 0.35);
  ctx.save();
  ctx.globalAlpha = fade * alpha;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  let size = W * 0.105;
  ctx.font = `800 ${size}px system-ui, sans-serif`;
  let lines = wrapText(ctx, keyword(scene), W * 0.88);
  const longest = Math.max(...lines.map(l => ctx.measureText(l).width));
  if (longest > W * 0.88) {
    size *= (W * 0.88) / longest;
    ctx.font = `800 ${size}px system-ui, sans-serif`;
    lines = wrapText(ctx, keyword(scene), W * 0.88);
  }
  const lineH = size * 1.18;
  let y = H * 0.30 - (lines.length * lineH) / 2 + lineH / 2;
  for (const line of lines) {
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillText(line, W / 2 + 4, y + 5);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(line, W / 2, y);
    y += lineH;
  }
  ctx.fillStyle = palette[index % palette.length];
  const ruleW = W * 0.22;
  ctx.beginPath();
  ctx.roundRect((W - ruleW) / 2, y + 6, ruleW, 12, 6); ctx.fill();
  ctx.restore();
  ctx.restore();   // end Ken Burns transform
  ctx.globalAlpha = alpha;

  // Hook card over the opening seconds of the first scene.
  if (!bare && index === 0 && hookText)
    drawHookCard(ctx, W, H, hookText, t, hookDuration);
  if (bare) { ctx.globalAlpha = 1; return; }

  // Karaoke caption card: each word lights up as it is spoken.
  // sceneDuration includes the silent gap after the voice track.
  ctx.save();
  ctx.globalAlpha = alpha * Math.min(1, Math.max(0, (t - 0.15) / 0.3));
  const cap = style.caption || DEFAULT_CAPTION;
  const capSize = W * cap.sizeFrac;
  ctx.font = `700 ${capSize}px system-ui, sans-serif`;
  const words = scene.split(/\s+/).filter(Boolean);
  const voiceDuration = Math.max(0.1, sceneDuration - 0.4);
  const active = activeWordAt(karaokeTimings(words, voiceDuration), t);
  const spaceW = ctx.measureText(" ").width;
  const capLines = [];
  let line = [], lineW = 0;
  words.forEach((word, i) => {
    const w = ctx.measureText(word).width;
    if (line.length && lineW + spaceW + w > W * 0.80) {
      capLines.push({ words: line, width: lineW }); line = []; lineW = 0;
    }
    lineW += (line.length ? spaceW : 0) + w;
    line.push({ word, index: i, width: w });
  });
  if (line.length) capLines.push({ words: line, width: lineW });
  const shown = capLines.slice(0, 3);
  const capLineH = capSize * 1.25, pad = 34;
  const boxH = shown.length * capLineH + pad * 2;
  const boxW = Math.min(W - 80,
    Math.max(...shown.map(l => l.width)) + pad * 2);
  const boxX = (W - boxW) / 2;
  const boxY = Math.min(H - boxH - 24,
    Math.max(24, cap.y * H - boxH / 2));
  if (cap.boxed) {
    const [or_, og, ob] = hexRgb(cap.outlineColor);
    const lum = 0.2126 * or_ + 0.7152 * og + 0.0722 * ob;
    ctx.fillStyle = `rgba(${or_},${og},${ob},${lum > 170 ? 0.88 : 0.59})`;
    ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 28); ctx.fill();
  }
  ctx.textAlign = "left"; ctx.textBaseline = "middle";
  shown.forEach((capLine, li) => {
    let x = W / 2 - capLine.width / 2;
    const y = boxY + pad + capLineH * (li + 0.5);
    for (const { word, index, width } of capLine.words) {
      const highlight = cap.highlight || palette[index % palette.length];
      if (index === active) {
        ctx.fillStyle = highlight;
        ctx.beginPath();
        ctx.roundRect(x - 10, y - capSize * 0.62, width + 20, capSize * 1.24, 14);
        ctx.fill();
        const [hr, hg, hb] = hexRgb(highlight);
        ctx.fillStyle = (0.2126 * hr + 0.7152 * hg + 0.0722 * hb) > 170
          ? "#111111" : "#ffffff";
      } else if (index < active) {
        ctx.fillStyle = cap.color;
      } else {
        const [cr, cg, cb] = hexRgb(cap.color);
        ctx.fillStyle = `rgba(${cr},${cg},${cb},0.55)`;
      }
      if (!cap.boxed && index !== active) {
        ctx.strokeStyle = cap.outlineColor;
        ctx.lineWidth = Math.max(2, capSize * cap.outlineFrac);
        ctx.lineJoin = "round";
        ctx.strokeText(word, x, y);
      }
      ctx.fillText(word, x, y);
      x += width + spaceW;
    }
  });
  ctx.restore();

  // Progress dots
  ctx.globalAlpha = alpha;
  if (total > 1) {
    const gap = 34, x0 = W / 2 - (total - 1) * gap / 2, cy = H - H * 0.055;
    for (let i = 0; i < total; i++) {
      ctx.beginPath(); ctx.arc(x0 + i * gap, cy, 9, 0, Math.PI * 2);
      ctx.fillStyle = i === index ? "#ffffff" : "rgba(255,255,255,0.27)";
      ctx.fill();
    }
  }

  // Whole-video progress bar, and the follow card over the final
  // scene's last seconds. overlay carries the recording clock:
  // { elapsed, totalDuration, followText }.
  if (overlay) {
    ctx.globalAlpha = alpha;
    if (index === total - 1) {
      drawEndCard(ctx, W, H, overlay.followText,
                  overlay.elapsed, overlay.totalDuration);
    }
    ctx.globalAlpha = alpha;
    drawProgressBar(ctx, W, H,
                    progressFraction(overlay.elapsed, overlay.totalDuration));
  }
  ctx.globalAlpha = 1;
}

// Draw the current scene, blended/pushed/zoomed over the previous
// one while inside the sampled transition. The previous scene is
// drawn bare (no captions or dots) so only its picture and keyword
// carry over; the current scene's captions fade in as usual.
function drawSceneWithTransition(ctx, W, H, scenes, durations, index, t,
                                 hookText, hookDuration, overlay = null) {
  const transition = style.transition || DEFAULT_TRANSITION;
  const p = index > 0 ? transitionProgress(t, transition) : null;
  if (p === null) {
    drawScene(ctx, W, H, scenes[index], index, scenes.length, t,
              durations[index], hookText, hookDuration, 1, false, overlay);
    return;
  }
  const drawPrev = () => drawScene(
    ctx, W, H, scenes[index - 1], index - 1, scenes.length,
    durations[index - 1], durations[index - 1], null, hookDuration, 1, true);
  const drawCurrent = (alpha) => drawScene(
    ctx, W, H, scenes[index], index, scenes.length, t,
    durations[index], hookText, hookDuration, alpha, false, overlay);
  if (transition.type === "slide") {
    const dir = transition.direction || 1;
    ctx.save(); ctx.translate(-dir * p * W, 0); drawPrev(); ctx.restore();
    ctx.save(); ctx.translate(dir * (1 - p) * W, 0); drawCurrent(1);
    ctx.restore();
  } else if (transition.type === "zoom") {
    // Punch in on the old scene while the new one settles from a
    // slight overscale, crossfading between them.
    ctx.save();
    ctx.translate(W / 2, H / 2); ctx.scale(1 + 0.25 * p, 1 + 0.25 * p);
    ctx.translate(-W / 2, -H / 2); drawPrev(); ctx.restore();
    ctx.save();
    const s = 1.18 - 0.18 * p;
    ctx.translate(W / 2, H / 2); ctx.scale(s, s);
    ctx.translate(-W / 2, -H / 2); drawCurrent(p); ctx.restore();
  } else {   // fade
    drawPrev();
    drawCurrent(p);
  }
  ctx.globalAlpha = 1;
}



// ---------- thumbnail generator ----------
// A matching thumbnail from the same ingredients as the video:
// the sampled palette gradient, the generated scene art for the
// opening scene's keyword, the hook/title text in the sampled
// caption colours (boxed or outlined, highlight accent rule), and
// a keyword chip. Sized to the chosen format -- 1280x720 for
// 16:9 (YouTube's recommended thumbnail size), 1080x1920 for
// Shorts, 1080x1080 square -- and downloadable as a PNG, so the
// upload's cover looks like the video instead of a random frame.
// Pure canvas, no model download; regenerate after changing the
// title, hook, script, format or style.
// [pure:thumbnail]
function thumbnailSpec(aspect) {
  if (aspect === "16:9") return { width: 1280, height: 720 };
  if (aspect === "1:1") return { width: 1080, height: 1080 };
  return { width: 1080, height: 1920 };
}
function thumbnailFilename(title) {
  const slug = String(title || "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `${slug || "clipforge"}-thumbnail.png`;
}
// Readable text colour on a filled accent: near-black on bright
// accents (amber, cyan, yellow), white on dark ones (blue,
// purple, pink). The 140 luminance cut sits between those groups
// in the default palette, so the chip text always contrasts.
function contrastTextOn(hex) {
  const h = String(hex || "").replace("#", "");
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) || 0);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 140 ? "#111111" : "#ffffff";
}
// [/pure:thumbnail]
function drawThumbnail(ctx, W, H, text, sceneText) {
  const palette = style.palette;
  const cap = style.caption || DEFAULT_CAPTION;
  const accent = cap.highlight || palette[0];
  const landscape = W > H;
  // Same palette gradient and seeded starfield as a scene.
  const grad = ctx.createLinearGradient(0, 0, W * 0.3, H);
  grad.addColorStop(0, scaled(palette[0], 0.55));
  grad.addColorStop(1, scaled(palette[1 % palette.length], 0.30));
  ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
  const rng = seededRandom(sceneArtFor(keyword(sceneText)).seed);
  for (let i = 0; i < 7; i++) {
    ctx.beginPath();
    ctx.arc(rng() * W, rng() * H, 90 + rng() * 250, 0, Math.PI * 2);
    ctx.fillStyle = palette[0] + "1a"; ctx.fill();
  }
  for (let i = 0; i < 90; i++) {
    ctx.beginPath();
    ctx.arc(rng() * W, rng() * H, 1 + rng() * 2.2, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,255,255,${0.15 + rng() * 0.45})`; ctx.fill();
  }
  // The opening scene's generated artwork, in the sampled palette.
  drawSceneArt(ctx, W, H, sceneText, 0);

  // Big hook/title text in a hook-card panel across the top.
  ctx.save();
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  let size = landscape ? W * 0.072 : W * 0.115;
  let lines = [];
  for (;;) {
    ctx.font = `800 ${size}px system-ui, sans-serif`;
    lines = wrapText(ctx, text, W * 0.84);
    if ((lines.length <= 3 && lines.length * size * 1.16 <= H * 0.36) ||
        size <= W * 0.04) break;
    size *= 0.9;
  }
  const lineH = size * 1.16;
  const textW = Math.max(...lines.map(l => ctx.measureText(l).width));
  const padX = W * 0.05, padY = size * 0.55;
  const boxW = Math.min(W - 64, textW + padX * 2);
  const boxH = lines.length * lineH + padY * 2 + size * 0.35;
  const boxX = (W - boxW) / 2, boxY = H * (landscape ? 0.07 : 0.055);
  if (cap.boxed) {
    const [r, g, b] = hexRgb(cap.outlineColor);
    ctx.fillStyle = `rgba(${r},${g},${b},0.85)`;
  } else {
    ctx.fillStyle = "rgba(0,0,0,0.45)";
  }
  ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 32); ctx.fill();
  ctx.fillStyle = accent;
  const ruleW = W * 0.22;
  ctx.beginPath();
  ctx.roundRect((W - ruleW) / 2, boxY + padY * 0.55, ruleW, 12, 6);
  ctx.fill();
  let y = boxY + padY + size * 0.35 + lineH / 2;
  for (const line of lines) {
    if (!cap.boxed) {
      ctx.strokeStyle = cap.outlineColor;
      ctx.lineWidth = Math.max(3, size * cap.outlineFrac);
      ctx.lineJoin = "round";
      ctx.strokeText(line, W / 2, y);
    }
    ctx.fillStyle = cap.color;
    ctx.fillText(line, W / 2, y);
    y += lineH;
  }
  ctx.restore();

  // Keyword chip along the bottom, in the accent colour.
  const chipText = keyword(sceneText);
  ctx.save();
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  let chipSize = Math.min(W, H) * 0.045;
  ctx.font = `800 ${chipSize}px system-ui, sans-serif`;
  while (ctx.measureText(chipText).width > W * 0.8 && chipSize > 18) {
    chipSize *= 0.9;
    ctx.font = `800 ${chipSize}px system-ui, sans-serif`;
  }
  const chipW = ctx.measureText(chipText).width + chipSize * 1.6;
  const chipH = chipSize * 1.9;
  const chipX = (W - chipW) / 2, chipY = H * 0.94 - chipH;
  ctx.fillStyle = accent;
  ctx.beginPath(); ctx.roundRect(chipX, chipY, chipW, chipH, chipH / 2); ctx.fill();
  ctx.fillStyle = contrastTextOn(accent);
  ctx.fillText(chipText, W / 2, chipY + chipH / 2 + 2);
  ctx.restore();

  // Thin accent frame so the cover reads as one designed piece.
  ctx.save();
  ctx.strokeStyle = accent + "cc";
  ctx.lineWidth = Math.max(6, W * 0.006);
  ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2,
                 W - ctx.lineWidth, H - ctx.lineWidth);
  ctx.restore();
}
let thumbnailUrl = null;
function makeThumbnail() {
  const script = $("script").value.trim();
  const hook = $("hook").value.trim();
  const title = $("title").value.trim();
  const named = title && !/^(my short|clipforge video)$/i.test(title);
  if (!script && !hook && !named) {
    $("thumbStatus").textContent =
      "Add a title, hook text or script first, then make the thumbnail.";
    return false;
  }
  const text = deriveHook(script, hook, title);
  const sceneText = script
    ? splitScenes(script, style.avgScene)[0] : (hook || title);
  const { width, height } = thumbnailSpec(style.aspect);
  const canvas = $("thumbCanvas");
  canvas.width = width; canvas.height = height;
  drawThumbnail(canvas.getContext("2d"), width, height, text, sceneText);
  canvas.hidden = false;
  canvas.toBlob((blob) => {
    if (!blob) return;
    if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl);
    thumbnailUrl = URL.createObjectURL(blob);
    const dl = $("thumbDownload");
    dl.href = thumbnailUrl;
    dl.download = thumbnailFilename(named ? title : text);
    dl.hidden = false;
  }, "image/png");
  $("thumbStatus").textContent =
    `Thumbnail ready — ${width}\u00d7${height} PNG in your video's style. ` +
    "Regenerate after changing the title, format or style.";
  return true;
}

// ---------- title, description and hashtag suggestions ----------
// Upload-ready metadata worked out from the script itself, so the
// finished video does not sit waiting on a title. Keywords are the
// script's most repeated content words (stopwords removed, ties
// broken by first appearance); titles are the creator's own hook
// or opening line, shortened to a readable length, plus a plain
// keyword template as a third option -- nothing is invented about
// what the video claims. The description leads with the opening
// sentences, lists the keywords it covers, adds the follow text
// when given, and ends with the hashtags (top keywords, plus
// #Shorts for vertical video). Pure text work: no model, no API.
// [pure:metadata]
const METADATA_STOPWORDS = new Set(("about above after again against all " +
  "also and any another are because been before being below beneath " +
  "beside between beyond both but can " +
  "channel could does doing down during each few first follow for from " +
  "every further get gets got had has have here how into just like made " +
  "make " +
  "makes many more most much now only other our out over own really same " +
  "should so some subscribe such than that the their them then there " +
  "these they this those through today too under until upon very video " +
  "watch within " +
  "watching way ways what when where which while who why will with " +
  "without would you your yours").split(" "));

function metadataSentences(script) {
  return String(script || "").replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/).map(x => x.trim()).filter(Boolean);
}

function metadataKeywords(script, max = 8) {
  const counts = new Map();
  const words = String(script || "").toLowerCase().match(/[a-z]+/g) || [];
  words.forEach((word, i) => {
    if (METADATA_STOPWORDS.has(word)) return;
    const entry = counts.get(word) || { word, count: 0, first: i };
    entry.count++;
    counts.set(word, entry);
  });
  return [...counts.values()]
    .filter(e => e.word.length >= 4 || (e.word.length === 3 && e.count >= 2))
    .sort((a, b) => b.count - a.count || a.first - b.first)
    .slice(0, max)
    .map(e => e.word);
}

function shortenTitle(text, maxChars = 70) {
  let out = String(text || "").replace(/\s+/g, " ").trim();
  if (out.length > maxChars) {
    out = out.slice(0, maxChars).replace(/\s+\S*$/, "").trim();
  }
  return out.replace(/[.,;:]+$/, "");
}

function suggestMetadata(script, options = {}) {
  const sentences = metadataSentences(script);
  const keywords = metadataKeywords(script);
  const hook = shortenTitle(options.hook || "");
  if (!sentences.length && !hook) {
    return { titles: [], description: "", hashtags: [], keywords: [] };
  }
  const capitalise = (w) => w.charAt(0).toUpperCase() + w.slice(1);
  const candidates = [];
  if (hook) candidates.push(hook);
  if (sentences.length) candidates.push(shortenTitle(sentences[0]));
  if (keywords.length) {
    candidates.push(`${capitalise(keywords[0])}, Explained`);
  }
  if (keywords.length > 1) {
    candidates.push(
      `Understanding ${capitalise(keywords[0])} and ${capitalise(keywords[1])}`);
  }
  const seen = new Set();
  const titles = candidates.filter(t => {
    const key = t.toLowerCase();
    if (!t || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3);

  const hashtags = [];
  if (options.format === "9:16") hashtags.push("#Shorts");
  for (const word of keywords) {
    if (hashtags.length >= 8) break;
    hashtags.push("#" + word);
  }

  const parts = [];
  if (sentences.length) {
    let lead = sentences[0];
    for (const sentence of sentences.slice(1)) {
      if (lead.length + 1 + sentence.length > 280) break;
      lead += " " + sentence;
    }
    if (lead.length > 280) lead = shortenTitle(lead, 280) + "\u2026";
    parts.push(lead);
  }
  if (keywords.length > 1) {
    parts.push(`In this video: ${keywords.slice(0, 5).join(", ")}.`);
  }
  const follow = String(options.follow || "").replace(/\s+/g, " ").trim();
  if (follow) parts.push(follow);
  if (hashtags.length) parts.push(hashtags.join(" "));
  return { titles, description: parts.join("\n\n"), hashtags, keywords };
}
// [/pure:metadata]

let lastMetadata = null;
function makeMetadataSuggestions() {
  const script = $("script").value.trim();
  const hook = $("hook").value.trim();
  const title = $("title").value.trim();
  const named = title && !/^(my short|clipforge video)$/i.test(title);
  if (!script && !hook && !named) {
    $("metaStatus").textContent =
      "Add a script first, then suggest the title and hashtags.";
    return false;
  }
  lastMetadata = suggestMetadata(script, {
    hook: deriveHook(script, hook, title),
    format: style.aspect,
    follow: $("follow").value,
  });
  $("metaTitles").innerHTML = lastMetadata.titles.map((t, i) =>
    `<button class="ghost metaTitle" data-meta-title="${i}">${escapeHtml(t)}</button>`
  ).join("");
  $("metaDescription").value = lastMetadata.description;
  $("metaHashtags").textContent = lastMetadata.hashtags.join(" ");
  $("metaOut").hidden = false;
  $("metaStatus").textContent =
    "Suggestions ready \u2014 click a title to use it, then copy the " +
    "description and hashtags into your upload.";
  return true;
}

async function copyMetadataText(text, label) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    $("metaStatus").textContent = `${label} copied.`;
  } catch {
    $("metaStatus").textContent =
      `Copy was blocked by the browser \u2014 select the ${label.toLowerCase()} and copy it manually.`;
  }
}

// ---------- background music with auto-ducking ----------
// Music sits under the narration: it swells in the pauses between
// scenes and ducks down while the voice is speaking, with smooth
// ramps so the level change never clicks. The envelope is worked
// out from the voice track's known schedule (each scene buffer and
// the silent gap after it), so ducking lines up exactly with the
// narration instead of reacting late. Tracks are either generated
// live with WebAudio oscillators (no audio files, nothing to
// license) or a music file the creator uploads themselves.
const MUSIC_TRACKS = {
  calm:      { label: "Calm pad",    chordSeconds: 4, wave: "sine",
               chords: [[261.63, 329.63, 392.00],   // C major
                        [220.00, 261.63, 329.63],   // A minor
                        [174.61, 220.00, 261.63],   // F major
                        [196.00, 246.94, 293.66]] },// G major
  upbeat:    { label: "Upbeat pulse", chordSeconds: 2, wave: "triangle",
               arpeggio: true,
               chords: [[261.63, 329.63, 392.00],
                        [196.00, 246.94, 293.66],
                        [220.00, 261.63, 329.63],
                        [174.61, 220.00, 261.63]] },
  cinematic: { label: "Cinematic",   chordSeconds: 4, wave: "triangle",
               chords: [[146.83, 174.61, 220.00],   // D minor
                        [116.54, 146.83, 174.61],   // Bb major
                        [174.61, 220.00, 261.63],   // F major
                        [130.81, 164.81, 196.00]] },// C major
};
const DUCK_RATIO = 0.32;    // music level while narration speaks
const DUCK_RAMP = 0.18;     // seconds to duck / recover

// Gain automation points [{time, gain}] for the music bus, times
// relative to the first voice buffer. Full level in pauses,
// ducked during every voice interval, faded in at the start and
// out over the final second. Overlapping intervals are merged.
function duckingEnvelope(voiceIntervals, totalDuration, baseGain,
                         duckRatio = DUCK_RATIO, ramp = DUCK_RAMP) {
  if (!(totalDuration > 0) || !(baseGain > 0)) return [];
  const ducked = baseGain * duckRatio;
  const merged = [];
  const sorted = (voiceIntervals || [])
    .filter(iv => iv && iv.end > iv.start)
    .map(iv => ({ start: Math.max(0, iv.start),
                  end: Math.min(totalDuration, iv.end) }))
    .filter(iv => iv.end > iv.start)
    .sort((a, b) => a.start - b.start);
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start - last.end < ramp * 1.5) last.end = Math.max(last.end, iv.end);
    else merged.push({ ...iv });
  }
  const points = [{ time: 0, gain: 0 }];
  const push = (time, gain) => {
    const t = Math.min(totalDuration, Math.max(0, time));
    const last = points[points.length - 1];
    if (Math.abs(last.time - t) < 1e-6) last.gain = gain;
    else points.push({ time: t, gain });
  };
  // Fade in to whichever level the opening moment calls for.
  const opensWithVoice = merged.length && merged[0].start < ramp;
  push(Math.min(0.8, totalDuration), opensWithVoice ? ducked : baseGain);
  for (const iv of merged) {
    if (iv.start >= ramp) {           // swell before, duck into voice
      push(iv.start - ramp, baseGain);
      push(iv.start + ramp * 0.5, ducked);
    }
    if (iv.end < totalDuration - 0.05) {  // recover in the pause
      push(iv.end, ducked);
      push(iv.end + ramp, baseGain);
    }
  }
  // Fade out over the last second (or what is left of it).
  const fadeStart = Math.max(points[points.length - 1].time,
                             totalDuration - 1.0);
  if (fadeStart < totalDuration) {
    const before = points[points.length - 1];
    push(fadeStart, before.gain);
    push(totalDuration, 0);
  }
  return points;
}

// Start a music track into `destination` at absolute context time
// `startAt`, applying the ducking envelope. `source` is either a
// MUSIC_TRACKS key or { buffer } for an uploaded file (looped).
// Returns a stop() that silences and releases every node.
function startBackgroundMusic(audioCtx, destination, source, startAt,
                              voiceIntervals, totalDuration, baseGain) {
  const bus = audioCtx.createGain();
  bus.gain.value = 0;
  const filter = audioCtx.createBiquadFilter();
  filter.type = "lowpass"; filter.frequency.value = 5200;
  bus.connect(filter); filter.connect(destination);
  for (const point of duckingEnvelope(voiceIntervals, totalDuration, baseGain)) {
    bus.gain.linearRampToValueAtTime(point.gain, startAt + point.time);
  }
  const nodes = [];
  const endAt = startAt + totalDuration + 0.1;
  if (source && source.buffer) {
    const src = audioCtx.createBufferSource();
    src.buffer = source.buffer; src.loop = true;
    src.connect(bus); src.start(startAt); src.stop(endAt);
    nodes.push(src);
  } else {
    const track = MUSIC_TRACKS[source] || MUSIC_TRACKS.calm;
    const step = track.chordSeconds;
    for (let t = 0, i = 0; t < totalDuration; t += step, i++) {
      const chord = track.chords[i % track.chords.length];
      const at = startAt + t;
      const until = Math.min(endAt, at + step + 0.6);
      for (const freq of chord) {
        const osc = audioCtx.createOscillator();
        osc.type = track.wave; osc.frequency.value = freq;
        const g = audioCtx.createGain();
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(0.16, at + Math.min(0.7, step / 3));
        g.gain.setValueAtTime(0.16, Math.max(at, until - 0.7));
        g.gain.linearRampToValueAtTime(0, until);
        osc.connect(g); g.connect(bus);
        osc.start(at); osc.stop(until + 0.05);
        nodes.push(osc);
      }
      // Root bass, one octave under the chord.
      const bass = audioCtx.createOscillator();
      bass.type = "sine"; bass.frequency.value = chord[0] / 2;
      const bg = audioCtx.createGain();
      bg.gain.setValueAtTime(0, at);
      bg.gain.linearRampToValueAtTime(0.20, at + 0.25);
      bg.gain.setValueAtTime(0.20, Math.max(at, until - 0.5));
      bg.gain.linearRampToValueAtTime(0, until);
      bass.connect(bg); bg.connect(bus);
      bass.start(at); bass.stop(until + 0.05);
      nodes.push(bass);
      if (track.arpeggio) {
        const notes = [...chord, chord[1] * 2, chord[2] * 2, chord[1] * 2];
        notes.forEach((freq, n) => {
          const noteAt = at + n * (step / notes.length);
          if (noteAt >= endAt) return;
          const osc = audioCtx.createOscillator();
          osc.type = "sine"; osc.frequency.value = freq * 2;
          const g = audioCtx.createGain();
          g.gain.setValueAtTime(0, noteAt);
          g.gain.linearRampToValueAtTime(0.07, noteAt + 0.03);
          g.gain.exponentialRampToValueAtTime(0.001, noteAt + step / notes.length);
          osc.connect(g); g.connect(bus);
          osc.start(noteAt); osc.stop(noteAt + step / notes.length + 0.05);
          nodes.push(osc);
        });
      }
    }
  }
  return () => {
    try { bus.gain.cancelScheduledValues(audioCtx.currentTime); } catch {}
    try { bus.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05); } catch {}
    for (const node of nodes) { try { node.stop(); } catch {} }
    try { bus.disconnect(); filter.disconnect(); } catch {}
  };
}

// ---------- sound effects ----------
// A soft whoosh carries each scene change and a short pop marks
// the moment the scene's big keyword finishes fading in (on the
// first scene that is after the hook card clears). Effects are
// synthesised with WebAudio -- filtered noise for the whoosh, a
// falling sine for the pop -- so there are no audio files to
// license, and they are scheduled on the same master bus as the
// narration and music, so they land in the exported video, not
// just the preview. One whoosh and at most one pop per scene,
// never a tick per spoken word, keeps them from wearing out
// their welcome; very short scenes drop the pop, and effects
// closer than 0.35s to the previous one are skipped entirely.
// Pure schedule: [{ time, type, scene, duration }], times in
// seconds from the first voice buffer.
function sfxSchedule(durations, options = {}) {
  const hookDuration = options.hookDuration ?? 2.0;
  const transition = options.transition || {};
  const isCut = transition.type === "cut" || !(transition.duration > 0);
  const events = [];
  let start = 0;
  (durations || []).forEach((duration, scene) => {
    if (!(duration > 0)) return;
    const end = start + duration;
    if (scene > 0) {
      // Sweep across the boundary: most of the whoosh sits in the
      // silent gap before the next narration starts. A hard cut
      // gets a shorter, softer swish centred on the cut itself.
      const whooshDuration = isCut ? 0.22 : 0.38;
      events.push({
        time: Math.max(0, start - (isCut ? 0.04 : 0.18)),
        type: "whoosh", scene, duration: whooshDuration,
      });
    }
    // Keyword reveal: the typography fades in over 0.35s from the
    // scene start (held behind the hook card on scene one), so
    // the pop lands as it reaches full opacity -- clear of the
    // whoosh, and only when the scene is long enough to hold it.
    const revealAt = scene === 0 ? hookDuration + 0.3 : start + 0.35;
    if (revealAt < end - 0.15)
      events.push({ time: revealAt, type: "pop", scene, duration: 0.15 });
    start = end;
  });
  const kept = [];
  for (const event of events.sort((a, b) => a.time - b.time)) {
    const last = kept[kept.length - 1];
    if (last && event.time - last.time < 0.35) continue;
    kept.push({ ...event, time: Math.round(event.time * 1000) / 1000 });
  }
  return kept;
}

// Schedule every effect into `destination` (the shared master
// bus) at absolute context times. `volume` is 0..1 from the UI
// slider; the bus scaling keeps even full volume under the
// narration. Returns a stop() that silences and releases nodes.
function startSoundEffects(audioCtx, destination, events, startAt, volume) {
  const bus = audioCtx.createGain();
  bus.gain.value = Math.min(1, Math.max(0, volume)) * 0.4;
  bus.connect(destination);
  const nodes = [];
  // One shared noise buffer for every whoosh.
  const noise = audioCtx.createBuffer(
    1, Math.ceil(audioCtx.sampleRate * 0.5), audioCtx.sampleRate);
  const samples = noise.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
  for (const event of events || []) {
    const at = startAt + event.time;
    if (event.type === "whoosh") {
      const src = audioCtx.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      const filter = audioCtx.createBiquadFilter();
      filter.type = "bandpass"; filter.Q.value = 0.9;
      // Sweep up through the boundary, then settle back down.
      filter.frequency.setValueAtTime(350, at);
      filter.frequency.exponentialRampToValueAtTime(
        1600, at + event.duration * 0.65);
      filter.frequency.exponentialRampToValueAtTime(
        700, at + event.duration);
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.55, at + event.duration * 0.4);
      g.gain.linearRampToValueAtTime(0, at + event.duration);
      src.connect(filter); filter.connect(g); g.connect(bus);
      src.start(at); src.stop(at + event.duration + 0.05);
      nodes.push(src);
    } else {   // pop
      const osc = audioCtx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(540, at);
      osc.frequency.exponentialRampToValueAtTime(190, at + 0.11);
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.7, at + 0.008);
      g.gain.exponentialRampToValueAtTime(0.001, at + event.duration);
      osc.connect(g); g.connect(bus);
      osc.start(at); osc.stop(at + event.duration + 0.05);
      nodes.push(osc);
    }
  }
  return () => {
    try { bus.gain.cancelScheduledValues(audioCtx.currentTime); } catch {}
    try { bus.gain.setTargetAtTime(0, audioCtx.currentTime, 0.03); } catch {}
    for (const node of nodes) { try { node.stop(); } catch {} }
    try { bus.disconnect(); } catch {}
  };
}

// ---------- generation ----------
async function generate() {
  const script = $("script").value.trim();
  const title = $("title").value.trim() || "ClipForge Video";
  const voice = $("voice").value;
  const status = (msg) => { $("status").textContent = msg; };
  if (!script) { status("Paste a script first."); return; }
  $("genBtn").disabled = true;
  $("result").hidden = true;
  try {
    const scenes = splitScenes(script, style.avgScene);
    status("Loading AI voice…");
    const engine = await loadVoice(status);

    const audioCtx = new AudioContext();
    const buffers = [];
    for (let i = 0; i < scenes.length; i++) {
      status(`Voicing scene ${i + 1} of ${scenes.length}…`);
      // Pace follows the inspiration when its voice was sampled;
      // the voice itself is whatever the select holds, so a manual
      // change after analysis is respected.
      const speed = style.voice ? style.voice.speed : 1;
      const audio = await engine.generate(scenes[i], { voice, speed });
      const buffer = audioCtx.createBuffer(1, audio.audio.length, audio.sampling_rate);
      buffer.copyToChannel(audio.audio, 0);
      buffers.push(buffer);
    }

    const [W, H] = style.aspect === "16:9" ? [1920, 1080]
      : style.aspect === "1:1" ? [1080, 1080] : [1080, 1920];
    const canvas = $("stage");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");

    const gap = 0.4;
    const durations = buffers.map(b => b.duration + gap);
    const musicChoice = $("music").value;
    const musicVolume = Number($("musicVolume").value) / 100;
    const sfxChoice = $("sfx").value;
    const sfxVolume = Number($("sfxVolume").value) / 100;
    let musicSource = musicChoice;
    if (musicChoice === "upload") {
      const file = $("musicFile").files[0];
      if (!file) throw new Error("Pick a music file, or choose a built-in track.");
      status("Reading your music file…");
      try {
        musicSource = { buffer: await audioCtx.decodeAudioData(
          await file.arrayBuffer()) };
      } catch {
        throw new Error("Could not read that music file. Try MP3, WAV or M4A.");
      }
    }
    const hookText = deriveHook(script, $("hook").value, title);
    const followText = deriveFollowText($("follow").value);
    const hookDuration = Math.min(HOOK_SECONDS, durations[0] || HOOK_SECONDS);
    const totalDuration = durations.reduce((a, b) => a + b, 0);

    const stream = canvas.captureStream(30);
    const dest = audioCtx.createMediaStreamDestination();
    stream.addTrack(dest.stream.getAudioTracks()[0]);
    // Voice, music and sound effects share a gentle compressor
    // so the ducked music plus narration never clips the recording.
    const master = audioCtx.createDynamicsCompressor();
    master.threshold.value = -14; master.ratio.value = 4;
    master.connect(dest);
    const mime = ["video/mp4;codecs=avc1.640028,mp4a.40.2",
                  "video/webm;codecs=vp9,opus", "video/webm"]
      .find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
    if (!mime) throw new Error("This browser cannot record video. Try Chrome or Edge.");
    const recorder = new MediaRecorder(stream, {
      mimeType: mime, videoBitsPerSecond: 8_000_000,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise(res => { recorder.onstop = res; });

    status(`Recording ${Math.round(totalDuration)}s video in real time — keep this tab open…`);
    await audioCtx.resume();
    const startAt = audioCtx.currentTime + 0.25;
    let when = startAt;
    const voiceIntervals = [];
    buffers.forEach((buffer) => {
      const src = audioCtx.createBufferSource();
      src.buffer = buffer; src.connect(master); src.start(when);
      voiceIntervals.push({ start: when - startAt,
                            end: when - startAt + buffer.duration });
      when += buffer.duration + gap;
    });
    let stopMusic = null;
    if (musicChoice !== "none" && musicVolume > 0) {
      // Uploaded tracks are mastered loud; generated pads are
      // quieter, so each gets its own scaling at the same slider.
      const baseGain = musicVolume *
        (musicSource && musicSource.buffer ? 0.45 : 0.9);
      stopMusic = startBackgroundMusic(audioCtx, master, musicSource,
        startAt, voiceIntervals, totalDuration, baseGain);
    }
    let stopSfx = null;
    if (sfxChoice !== "off" && sfxVolume > 0) {
      // Same master bus as voice and music, so the whooshes and
      // keyword pops are recorded into the exported video.
      stopSfx = startSoundEffects(audioCtx, master,
        sfxSchedule(durations, { hookDuration, transition: style.transition }),
        startAt, sfxVolume);
    }
    recorder.start(250);

    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = audioCtx.currentTime - startAt;
        if (elapsed >= totalDuration) { resolve(); return; }
        let acc = 0, index = 0;
        while (index < durations.length - 1 && elapsed >= acc + durations[index]) {
          acc += durations[index]; index++;
        }
        drawSceneWithTransition(ctx, W, H, scenes, durations, index,
                                Math.max(0, elapsed - acc),
                                hookText, hookDuration,
                                { elapsed: Math.max(0, elapsed),
                                  totalDuration, followText });
        requestAnimationFrame(tick);
      };
      tick();
    });
    recorder.stop();
    if (stopMusic) stopMusic();
    if (stopSfx) stopSfx();
    await stopped;
    await audioCtx.close();

    const ext = mime.startsWith("video/mp4") ? "mp4" : "webm";
    const blob = new Blob(chunks, { type: mime.split(";")[0] });
    const url = URL.createObjectURL(blob);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "clipforge-video";
    $("player").src = url;
    const dl = $("download");
    dl.href = url; dl.download = `${slug}.${ext}`;
    $("meta").textContent =
      `· ${Math.round(totalDuration)}s · ${scenes.length} scenes · ${W}×${H} · ${(blob.size / 1048576).toFixed(1)} MB`;
    $("result").hidden = false;
    makeThumbnail();
    makeMetadataSuggestions();
    status("Done — preview, matching thumbnail and title/description/hashtags below, download when ready.");
  } catch (e) {
    console.error(e);
    status("Error: " + (e.message || e));
  }
  $("genBtn").disabled = false;
}

// ---------- script extraction (Whisper) ----------
let transcriber = null;
async function extractScript(file, onProgress) {
  if (!transcriber) {
    onProgress("Loading speech recognition…");
    const { pipeline } = await import(
      "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm");
    transcriber = await pipeline(
      "automatic-speech-recognition", "onnx-community/whisper-base.en", {
        dtype: "q8", device: "wasm",
        progress_callback: (p) => {
          if (p.status === "progress" && p.total) {
            onProgress(`Downloading Whisper model… ${Math.round(p.loaded / p.total * 100)}% (one time, then cached)`);
          }
        },
      });
  }
  onProgress("Reading audio from video…");
  const bytes = await file.arrayBuffer();
  const decodeCtx = new AudioContext();
  let decoded;
  try {
    decoded = await decodeCtx.decodeAudioData(bytes);
  } catch {
    throw new Error("Could not read audio from this video. Try an MP4 or WebM file.");
  } finally { decodeCtx.close(); }
  const offline = new OfflineAudioContext(
    1, Math.ceil(decoded.duration * 16000), 16000);
  const src = offline.createBufferSource();
  src.buffer = decoded; src.connect(offline.destination); src.start();
  const audio = (await offline.startRendering()).getChannelData(0);

  onProgress(`Transcribing ${Math.round(decoded.duration)}s of audio…`);
  const output = await transcriber(audio, {
    chunk_length_s: 30, stride_length_s: 5,
  });
  return (output.text || "").trim();
}

// ---------- light rewrite ----------
const SYNONYMS = {
  amazing: "incredible", awesome: "fantastic", beautiful: "stunning",
  big: "huge", buy: "get", called: "known as", change: "transform",
  check: "look at", choose: "pick", complete: "entire", create: "make",
  discover: "find out", easy: "simple", eat: "consume", end: "finish",
  every: "each", fact: "truth", fast: "quick", find: "spot",
  first: "initial", follow: "subscribe", found: "discovered",
  free: "costless", get: "receive", give: "hand over", good: "great",
  great: "amazing", happen: "occur", happy: "glad", hard: "tough",
  help: "assist", hidden: "secret", hold: "keep", huge: "massive",
  important: "key", inside: "within", interesting: "fascinating",
  keep: "hold onto", know: "realize", large: "enormous", last: "final",
  learn: "discover", leave: "exit", little: "tiny", live: "survive",
  look: "seem", love: "adore", make: "create", many: "countless",
  maybe: "perhaps", more: "even more", most: "nearly all",
  never: "not ever", new: "fresh", next: "following", old: "ancient",
  only: "just", people: "humans", perfect: "flawless", place: "spot",
  popular: "well-known", possible: "doable", powerful: "mighty",
  pretty: "quite", quick: "rapid", really: "truly", reason: "cause",
  remember: "keep in mind", right: "correct", say: "tell",
  secret: "hidden", see: "notice", show: "reveal", small: "tiny",
  smart: "clever", start: "begin", still: "even now", stop: "halt",
  strange: "bizarre", strong: "powerful", take: "grab", tell: "share",
  thing: "detail", think: "believe", tiny: "minuscule", top: "best",
  try: "attempt", use: "utilize", very: "extremely", wait: "hold on",
  want: "wish", watch: "view", weird: "strange", whole: "entire",
  world: "planet", wrong: "incorrect", young: "youthful",
};
const CONTRACTIONS = {
  "it is": "it's", "that is": "that's", "there is": "there's",
  "you are": "you're", "they are": "they're", "we are": "we're",
  "do not": "don't", "does not": "doesn't", "did not": "didn't",
  "cannot": "can't", "could not": "couldn't", "would not": "wouldn't",
  "will not": "won't", "you will": "you'll", "it will": "it'll",
  "what is": "what's", "here is": "here's",
};
function rewriteSlightly(text) {
  let out = text;
  for (const [long, short] of Object.entries(CONTRACTIONS)) {
    out = out.replace(new RegExp(`\\b${long}\\b`, "gi"),
      (m) => m[0] === m[0].toUpperCase()
        ? short[0].toUpperCase() + short.slice(1) : short);
  }
  out = out.replace(/[A-Za-z]+/g, (word) => {
    const lower = word.toLowerCase();
    const synonym = SYNONYMS[lower];
    if (!synonym || Math.random() > 0.65) return word;
    return word[0] === word[0].toUpperCase()
      ? synonym[0].toUpperCase() + synonym.slice(1) : synonym;
  });
  out = out.replace(/\b(actually|basically|literally)\s+/gi, "");
  return out.replace(/\s+/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
}


// ---------- stronger rewrite (local LLM) ----------
// Full paraphrase with a small instruct model running entirely in
// the browser via Transformers.js -- the same stack as Whisper
// extraction above. No paid API, nothing leaves the machine; the
// q4 weights (~390 MB) download once on first use, then cache.
const PARAPHRASE_MODEL = "HuggingFaceTB/SmolLM2-360M-Instruct";
let paraphraser = null;

function countWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

// Split a script into sentence groups small enough for the model
// to paraphrase without truncating; a single over-long sentence is
// hard-split by words so no chunk ever exceeds the budget.
function splitRewriteChunks(text, maxWords = 110) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return [];
  const sentences = flat.match(/.*?[.!?]+(?=\s|$)|.+$/g) || [flat];
  const chunks = [];
  let current = "";
  const push = () => { if (current.trim()) chunks.push(current.trim()); current = ""; };
  for (const sentence of sentences) {
    const s = sentence.trim();
    if (!s) continue;
    if (countWords(s) > maxWords) {
      push();
      const words = s.split(/\s+/);
      for (let i = 0; i < words.length; i += maxWords) {
        chunks.push(words.slice(i, i + maxWords).join(" "));
      }
    } else if (countWords(current) + countWords(s) > maxWords) {
      push();
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }
  push();
  return chunks;
}

// Small models sometimes wrap the answer in quotes, a code fence or
// a "Rewritten script:" label despite being told not to -- strip
// that packaging so only the narration text reaches the script box.
function cleanParaphraseOutput(raw) {
  let out = String(raw || "").trim();
  out = out.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "");
  out = out.replace(/^(here(?:'s| is)(?: the)?(?: rewritten| paraphrased)?(?: script| text| version)?|rewritten(?: script| text| version)?|paraphrase)\s*:\s*/i, "");
  if (out.length > 1 && ((out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("\u201c") && out.endsWith("\u201d")))) {
    out = out.slice(1, -1).trim();
  }
  return out.replace(/\s+/g, " ").trim();
}

// A paraphrase that drops half the script, balloons, or loses a
// number has changed the meaning, not just the wording -- reject it
// so the caller can retry or keep the original untouched.
function paraphraseLooksValid(original, rewritten) {
  if (!rewritten) return false;
  const ratio = countWords(rewritten) / Math.max(1, countWords(original));
  if (ratio < 0.45 || ratio > 1.8) return false;
  const numbers = original.match(/\d[\d,.]*/g) || [];
  return numbers.every((n) => rewritten.includes(n));
}

function buildParaphraseMessages(chunk) {
  return [
    { role: "system", content:
      "You rewrite video narration scripts. Paraphrase the user's " +
      "text fully in your own words: change the sentence structure " +
      "and vocabulary, but keep the exact same meaning, facts, " +
      "names, numbers, order of ideas and roughly the same length. " +
      "Write in a natural spoken style. Output only the rewritten " +
      "text -- no introduction, labels, quotes or explanation." },
    { role: "user", content: chunk },
  ];
}

async function paraphraseWithLocalLLM(text, onProgress) {
  if (!paraphraser) {
    onProgress("Loading local AI writer\u2026");
    const { pipeline } = await import(
      "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm");
    paraphraser = await pipeline("text-generation", PARAPHRASE_MODEL, {
      dtype: "q4",
      device: navigator.gpu ? "webgpu" : "wasm",
      progress_callback: (p) => {
        if (p.status === "progress" && p.total) {
          onProgress(`Downloading local AI writer\u2026 ${Math.round(p.loaded / p.total * 100)}% (one time, then cached)`);
        }
      },
    });
  }
  const chunks = splitRewriteChunks(text);
  const rewritten = [];
  for (let i = 0; i < chunks.length; i++) {
    onProgress(chunks.length > 1
      ? `Rewriting part ${i + 1} of ${chunks.length} with the local AI\u2026`
      : "Rewriting with the local AI\u2026");
    let cleaned = "";
    // One retry at a steadier temperature if the first attempt
    // drifts too far from the original meaning/length.
    for (const temperature of [0.7, 0.4]) {
      const output = await paraphraser(buildParaphraseMessages(chunks[i]), {
        max_new_tokens: Math.min(512, Math.max(96, Math.ceil(countWords(chunks[i]) * 2.2))),
        do_sample: true, temperature, top_p: 0.9,
        repetition_penalty: 1.1,
      });
      cleaned = cleanParaphraseOutput(
        output?.[0]?.generated_text?.at(-1)?.content ?? "");
      if (paraphraseLooksValid(chunks[i], cleaned)) break;
      cleaned = "";
    }
    if (!cleaned) {
      throw new Error("The local AI rewrite drifted too far from your script, so nothing was changed. Try again, or use Rewrite slightly.");
    }
    rewritten.push(cleaned);
  }
  return rewritten.join(" ");
}

// ---------- wiring ----------
$("analyzeBtn").addEventListener("click", async () => {
  const files = [...$("inspo").files];
  if (!files.length) {
    $("styleStatus").textContent = "Pick a video first."; return;
  }
  $("analyzeBtn").disabled = true;
  try {
    // Analyse each inspiration in turn, then blend them into one
    // profile; a video that cannot be read is skipped, not fatal,
    // as long as at least one analysed cleanly.
    const profiles = [];
    for (let i = 0; i < files.length; i++) {
      $("styleStatus").textContent = files.length > 1
        ? `Analysing ${i + 1} of ${files.length}: ${files[i].name}…`
        : "Analysing…";
      try { profiles.push(await analyzeInspo(files[i])); } catch { /* skip */ }
    }
    if (!profiles.length) throw new Error("No video could be analysed.");
    style = blendStyleProfiles(profiles);
    $("format").value = style.aspect;
    if (style.voice) $("voice").value = style.voice.voiceId;
    $("styleStatus").textContent = profiles.length < files.length
      ? `${files.length - profiles.length} video(s) could not be read and were skipped.`
      : "";
    styleAnalysed = true;
    renderStyleChips();
  } catch (e) {
    $("styleStatus").textContent = files.length > 1
      ? "Could not analyse those videos."
      : "Could not analyse that video.";
  } finally {
    $("analyzeBtn").disabled = false;
  }
});
$("format").addEventListener("change", (e) => { style.aspect = e.target.value; });
$("savePresetBtn").addEventListener("click", () => {
  if (!styleAnalysed) {
    $("styleStatus").textContent =
      "Analyse an inspiration video first, then save its style as a preset.";
    return;
  }
  const existing = loadStylePresets();
  let name = cleanPresetName($("presetName").value);
  if (!name) {
    let n = existing.length + 1;
    while (existing.some(p => p.name.toLowerCase() === `my style ${n}`)) n++;
    name = `My style ${n}`;
  }
  const presets = upsertStylePreset(existing, name, style,
                                    new Date().toISOString());
  if (!storeStylePresets(presets)) {
    $("styleStatus").textContent =
      "Could not save the preset \u2014 browser storage is unavailable.";
    return;
  }
  $("presetName").value = "";
  renderStylePresets();
  $("styleStatus").textContent =
    `Saved preset "${name}" \u2014 click it any time to reapply in one click.`;
});
$("presetName").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("savePresetBtn").click();
});
$("presetList").addEventListener("click", (e) => {
  const presets = loadStylePresets();
  const deleteBtn = e.target.closest("[data-preset-delete]");
  const applyBtn = e.target.closest("[data-preset-apply]");
  if (deleteBtn) {
    const preset = presets[Number(deleteBtn.dataset.presetDelete)];
    if (!preset) return;
    storeStylePresets(removeStylePreset(presets, preset.name));
    renderStylePresets();
    $("styleStatus").textContent = `Deleted preset "${preset.name}".`;
  } else if (applyBtn) {
    applyStylePreset(presets[Number(applyBtn.dataset.presetApply)]);
  }
});
renderStylePresets();
$("script").addEventListener("input", (e) => {
  const words = e.target.value.trim().split(/\s+/).filter(Boolean).length;
  $("wordCount").textContent =
    `${words} words · about ${Math.round(words / 2.6)} seconds of narration`;
});
$("music").addEventListener("change", (e) => {
  $("musicFile").disabled = e.target.value !== "upload";
});
$("sfx").addEventListener("change", (e) => {
  $("sfxVolume").disabled = e.target.value === "off";
});
$("genBtn").addEventListener("click", generate);
$("thumbBtn").addEventListener("click", makeThumbnail);
$("metaBtn").addEventListener("click", makeMetadataSuggestions);
$("metaTitles").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-meta-title]");
  if (!btn || !lastMetadata) return;
  const chosen = lastMetadata.titles[Number(btn.dataset.metaTitle)];
  if (!chosen) return;
  $("title").value = chosen;
  $("metaStatus").textContent =
    `Title set to "${chosen}" \u2014 regenerate the thumbnail to match.`;
});
$("copyDescBtn").addEventListener("click", () =>
  copyMetadataText($("metaDescription").value, "Description"));
$("copyTagsBtn").addEventListener("click", () =>
  copyMetadataText(lastMetadata ? lastMetadata.hashtags.join(" ") : "",
                   "Hashtags"));
$("extractBtn").addEventListener("click", async () => {
  const file = $("inspo").files[0];
  if (!file) { $("styleStatus").textContent = "Pick a video first."; return; }
  $("extractBtn").disabled = true;
  $("styleStatus").textContent = "Starting extraction…";
  try {
    const text = await extractScript(file,
      (msg) => { $("styleStatus").textContent = msg; });
    if (!text) throw new Error("No speech found in this video.");
    $("script").value = text;
    $("script").dispatchEvent(new Event("input"));
    $("styleStatus").textContent = "Script extracted — edit or rewrite it below.";
    $("script").scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (e) {
    $("styleStatus").textContent = "Error: " + (e.message || e);
  }
  $("extractBtn").disabled = false;
});
let scriptBeforeRewrite = null;
$("rewriteBtn").addEventListener("click", () => {
  const current = $("script").value.trim();
  if (!current) { $("status").textContent = "Nothing to rewrite yet."; return; }
  scriptBeforeRewrite = current;
  $("script").value = rewriteSlightly(current);
  $("script").dispatchEvent(new Event("input"));
  $("undoBtn").hidden = false;
});
$("paraphraseBtn").addEventListener("click", async () => {
  const current = $("script").value.trim();
  if (!current) { $("rewriteStatus").textContent = "Nothing to rewrite yet."; return; }
  $("paraphraseBtn").disabled = true;
  $("rewriteBtn").disabled = true;
  try {
    const rewritten = await paraphraseWithLocalLLM(current,
      (msg) => { $("rewriteStatus").textContent = msg; });
    scriptBeforeRewrite = current;
    $("script").value = rewritten;
    $("script").dispatchEvent(new Event("input"));
    $("undoBtn").hidden = false;
    $("rewriteStatus").textContent =
      "Fully rewritten by the local AI \u2014 read it through, Undo brings the original back.";
  } catch (e) {
    $("rewriteStatus").textContent = "Error: " + (e.message || e);
  } finally {
    $("paraphraseBtn").disabled = false;
    $("rewriteBtn").disabled = false;
  }
});
$("undoBtn").addEventListener("click", () => {
  if (scriptBeforeRewrite !== null) {
    $("script").value = scriptBeforeRewrite;
    $("script").dispatchEvent(new Event("input"));
    scriptBeforeRewrite = null;
    $("undoBtn").hidden = true;
  }
});
