"""Localhost web UI: upload inspo, paste script, generate, download.

Standard library only. Run with `python -m clipforge` and open
http://localhost:8765 in your browser.
"""
import base64
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .analyze import analyze
from .generate import generate

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UPLOADS = os.path.join(ROOT, "uploads")
OUTPUT = os.path.join(ROOT, "output")

PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClipForge — local video generator</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;
       margin:0;padding:32px 16px}
  main{max-width:760px;margin:0 auto}
  h1{margin:0 0 4px} .sub{color:#8b949e;margin:0 0 28px}
  section{background:#161b22;border:1px solid #30363d;border-radius:14px;
          padding:20px;margin-bottom:18px}
  h2{margin:0 0 12px;font-size:17px}
  textarea,input,select{width:100%;box-sizing:border-box;background:#0d1117;
    color:#e6edf3;border:1px solid #30363d;border-radius:8px;padding:10px;
    font:inherit;margin-bottom:12px}
  textarea{min-height:150px;resize:vertical}
  button{background:#7c3aed;color:#fff;border:0;border-radius:8px;
         padding:11px 22px;font:inherit;font-weight:600;cursor:pointer}
  button:disabled{opacity:.5;cursor:wait}
  .chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
  .chip{background:#21262d;border-radius:999px;padding:4px 12px;font-size:13px}
  .swatch{display:inline-block;width:14px;height:14px;border-radius:4px;
          vertical-align:-2px;margin-right:5px}
  video{width:100%;max-height:70vh;border-radius:12px;background:#000}
  #status{color:#8b949e;margin-left:12px}
  a.dl{color:#a78bfa;font-weight:600}
</style></head><body><main>
<h1>🎬 ClipForge</h1>
<p class="sub">Local, free, unlimited short-video generator. Your videos
never leave this computer.</p>

<section>
  <h2>1 · Inspiration video (optional)</h2>
  <input type="file" id="inspo" accept="video/*">
  <button id="analyzeBtn">Analyse style</button><span id="styleStatus"></span>
  <div class="chips" id="styleChips"></div>
</section>

<section>
  <h2>2 · Script</h2>
  <input id="title" placeholder="Video title" value="My Short">
  <textarea id="script" placeholder="Paste your script here. Around 150 words makes a one-minute video."></textarea>
  <select id="voice">
    <option value="piper">Piper voice — fully local &amp; offline</option>
    <option value="edge">Edge voice — online, more natural</option>
  </select>
  <button id="genBtn">Generate video</button><span id="status"></span>
</section>

<section id="result" hidden>
  <h2>3 · Your video</h2>
  <video id="player" controls></video>
  <p><a class="dl" id="download" download>Download MP4</a>
     <span id="meta"></span></p>
</section>

<script>
let style = null;
const $ = id => document.getElementById(id);

$("analyzeBtn").onclick = async () => {
  const file = $("inspo").files[0];
  if (!file) { $("styleStatus").textContent = "Pick a video first."; return; }
  $("styleStatus").textContent = "Analysing…";
  const data = await new Promise(res => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(",")[1]);
    r.readAsDataURL(file);
  });
  const resp = await fetch("/api/analyze", {method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({filename: file.name, data})});
  style = await resp.json();
  $("styleStatus").textContent = "";
  $("styleChips").innerHTML =
    [`Aspect ${style.aspect}`, `${style.duration}s`,
     `${style.scene_cuts} cuts`, `~${style.avg_scene_seconds}s per scene`,
     ...style.palette.map(c =>
       `<span class="swatch" style="background:${c}"></span>${c}`)]
    .map(t => `<span class="chip">${t}</span>`).join("");
};

$("genBtn").onclick = async () => {
  const script = $("script").value.trim();
  if (!script) { $("status").textContent = "Paste a script first."; return; }
  $("genBtn").disabled = true;
  $("status").textContent = "Generating… voice, scenes, captions, render.";
  try {
    const resp = await fetch("/api/generate", {method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({script, title: $("title").value,
                            voice: $("voice").value, style})});
    const info = await resp.json();
    if (info.error) throw new Error(info.error);
    $("result").hidden = false;
    $("player").src = info.url;
    $("download").href = info.url;
    $("meta").textContent =
      `· ${info.duration}s · ${info.scenes} scenes · ${info.width}×${info.height}`;
    $("status").textContent = "Done.";
  } catch (e) {
    $("status").textContent = "Error: " + e.message;
  }
  $("genBtn").disabled = false;
};
</script></main></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(length) or b"{}")

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            body = PAGE.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path.startswith("/output/"):
            name = os.path.basename(self.path)
            path = os.path.join(OUTPUT, name)
            if not os.path.isfile(path):
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(os.path.getsize(path)))
            self.end_headers()
            with open(path, "rb") as f:
                while chunk := f.read(1 << 16):
                    self.wfile.write(chunk)
        else:
            self.send_error(404)

    def do_POST(self):
        try:
            data = self._body()
            if self.path == "/api/analyze":
                os.makedirs(UPLOADS, exist_ok=True)
                name = os.path.basename(data["filename"]) or "inspo.mp4"
                path = os.path.join(UPLOADS, name)
                with open(path, "wb") as f:
                    f.write(base64.b64decode(data["data"]))
                self._json(analyze(path))
            elif self.path == "/api/generate":
                info = generate(
                    data["script"],
                    title=data.get("title") or "ClipForge Video",
                    style=data.get("style"),
                    backend=data.get("voice") or "piper",
                    out_dir=OUTPUT,
                )
                info["url"] = "/output/" + os.path.basename(info["path"])
                self._json(info)
            else:
                self.send_error(404)
        except Exception as exc:  # surfaced to the UI, not swallowed
            self._json({"error": str(exc)}, code=500)


def serve(port=8765):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"ClipForge running at http://localhost:{port}  (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    serve()
