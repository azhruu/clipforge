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

let style = { aspect: "9:16", palette: DEFAULT_PALETTE, avgScene: 4.0 };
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

  // Scene pacing from frame differences.
  let cuts = 0, prev = null;
  const steps = Math.min(120, Math.max(10, Math.floor(duration * 2)));
  for (let i = 0; i < steps; i++) {
    await seek(duration * i / steps);
    sctx.drawImage(video, 0, 0, small.width, small.height);
    const data = sctx.getImageData(0, 0, small.width, small.height).data;
    if (prev) {
      let diff = 0;
      for (let p = 0; p < data.length; p += 16) diff += Math.abs(data[p] - prev[p]);
      if (diff / (data.length / 16) > 28) cuts++;
    }
    prev = data;
  }
  URL.revokeObjectURL(url);
  const avgScene = duration ? duration / (cuts + 1) : 4.0;
  return {
    aspect, duration: Math.round(duration * 10) / 10, cuts,
    avgScene: Math.min(7, Math.max(2.5, avgScene)),
    palette: ranked.length ? ranked : DEFAULT_PALETTE,
  };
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

function drawScene(ctx, W, H, scene, index, total, t, sceneDuration) {
  const palette = style.palette;
  const c1 = scaled(palette[index % palette.length], 0.55);
  const c2 = scaled(palette[(index + 1) % palette.length], 0.30);
  const grad = ctx.createLinearGradient(0, 0, W * 0.3, H);
  grad.addColorStop(0, c1); grad.addColorStop(1, c2);
  ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);

  const rng = seededRandom(1000 + index);
  const drift = (t / sceneDuration - 0.5) * W * 0.06 * (index % 2 ? -1 : 1);
  ctx.save();
  ctx.translate(drift, 0);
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

  // Keyword
  const fade = Math.min(1, t / 0.35);
  ctx.save();
  ctx.globalAlpha = fade;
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

  // Karaoke caption card: each word lights up as it is spoken.
  // sceneDuration includes the silent gap after the voice track.
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, (t - 0.15) / 0.3));
  const capSize = W * 0.052;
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
  const boxX = (W - boxW) / 2, boxY = H - boxH - H * 0.10;
  ctx.fillStyle = "rgba(0,0,0,0.59)";
  ctx.beginPath(); ctx.roundRect(boxX, boxY, boxW, boxH, 28); ctx.fill();
  ctx.textAlign = "left"; ctx.textBaseline = "middle";
  shown.forEach((capLine, li) => {
    let x = W / 2 - capLine.width / 2;
    const y = boxY + pad + capLineH * (li + 0.5);
    for (const { word, index, width } of capLine.words) {
      if (index === active) {
        ctx.fillStyle = palette[index % palette.length];
        ctx.beginPath();
        ctx.roundRect(x - 10, y - capSize * 0.62, width + 20, capSize * 1.24, 14);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
      } else {
        ctx.fillStyle = index < active
          ? "#ffffff" : "rgba(255,255,255,0.55)";
      }
      ctx.fillText(word, x, y);
      x += width + spaceW;
    }
  });
  ctx.restore();

  // Progress dots
  if (total > 1) {
    const gap = 34, x0 = W / 2 - (total - 1) * gap / 2, cy = H - H * 0.055;
    for (let i = 0; i < total; i++) {
      ctx.beginPath(); ctx.arc(x0 + i * gap, cy, 9, 0, Math.PI * 2);
      ctx.fillStyle = i === index ? "#ffffff" : "rgba(255,255,255,0.27)";
      ctx.fill();
    }
  }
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
      const audio = await engine.generate(scenes[i], { voice });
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
    const totalDuration = durations.reduce((a, b) => a + b, 0);

    const stream = canvas.captureStream(30);
    const dest = audioCtx.createMediaStreamDestination();
    stream.addTrack(dest.stream.getAudioTracks()[0]);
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
    buffers.forEach((buffer) => {
      const src = audioCtx.createBufferSource();
      src.buffer = buffer; src.connect(dest); src.start(when);
      when += buffer.duration + gap;
    });
    recorder.start(250);

    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = audioCtx.currentTime - startAt;
        if (elapsed >= totalDuration) { resolve(); return; }
        let acc = 0, index = 0;
        while (index < durations.length - 1 && elapsed >= acc + durations[index]) {
          acc += durations[index]; index++;
        }
        drawScene(ctx, W, H, scenes[index], index, scenes.length,
                  Math.max(0, elapsed - acc), durations[index]);
        requestAnimationFrame(tick);
      };
      tick();
    });
    recorder.stop();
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
    status("Done — preview below, download when ready.");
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

// ---------- wiring ----------
$("analyzeBtn").addEventListener("click", async () => {
  const file = $("inspo").files[0];
  if (!file) { $("styleStatus").textContent = "Pick a video first."; return; }
  $("styleStatus").textContent = "Analysing…";
  try {
    style = await analyzeInspo(file);
    $("format").value = style.aspect;
    $("styleStatus").textContent = "";
    $("styleChips").innerHTML =
      [`Aspect ${style.aspect}`, `${style.duration}s`, `${style.cuts} cuts`,
       `~${style.avgScene.toFixed(1)}s per scene`,
       ...style.palette.map(c =>
         `<span class="swatch" style="background:${c}"></span>${c}`)]
      .map(t => `<span class="chip">${t}</span>`).join("");
  } catch (e) {
    $("styleStatus").textContent = "Could not analyse that video.";
  }
});
$("format").addEventListener("change", (e) => { style.aspect = e.target.value; });
$("script").addEventListener("input", (e) => {
  const words = e.target.value.trim().split(/\s+/).filter(Boolean).length;
  $("wordCount").textContent =
    `${words} words · about ${Math.round(words / 2.6)} seconds of narration`;
});
$("genBtn").addEventListener("click", generate);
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
$("undoBtn").addEventListener("click", () => {
  if (scriptBeforeRewrite !== null) {
    $("script").value = scriptBeforeRewrite;
    $("script").dispatchEvent(new Event("input"));
    scriptBeforeRewrite = null;
    $("undoBtn").hidden = true;
  }
});
