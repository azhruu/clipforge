"""Modular scene-generation backends.

Every backend turns one :class:`SceneRequest` into one scene visual on
disk, so the pipeline in :mod:`clipforge.generate` does not care how a
scene was made:

- ``palette`` -- the built-in Pillow backdrop (gradient, glow shapes,
  keyword typography). Always available, no downloads.
- ``sd-image`` -- local Stable Diffusion / SDXL image generation per
  scene: a built-in txt2img workflow (checkpoint loader, positive /
  negative CLIP text encode, empty latent, KSampler, VAE decode, save
  image) run on the user's own ComfyUI server, so the only setup is
  naming a checkpoint already in ComfyUI's ``models/checkpoints``
  folder. The still becomes the scene's panning backdrop.
- ``comfyui`` -- a locally running ComfyUI server driven over its HTTP
  API. The user supplies a workflow exported from ComfyUI in API format
  ("Save (API Format)"); ClipForge fills in the per-scene values,
  queues it, waits for it to finish and downloads the result. Which
  model the workflow runs (Wan, LTX-Video, an SD family model, ...)
  is the workflow's business, not ClipForge's -- that is what makes
  the backend modular. Nothing is downloaded by ClipForge itself and
  no paid API is involved: the server is the user's own machine.

Workflow placeholders: anywhere a string value in the workflow JSON
contains ``{{name}}`` it is replaced per scene. A value that is
exactly one placeholder for a numeric field (``"{{width}}"``) becomes
a JSON number, so it can feed node inputs that expect an int. Known
names: ``prompt``, ``negative_prompt``, ``width``, ``height``,
``fps``, ``frames``, ``duration_seconds``, ``seed``, ``scene_index``
and ``filename_prefix``.
"""
import copy
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field, replace

DEFAULT_COMFYUI_URL = "http://127.0.0.1:8188"
COMFYUI_URL_ENV = "CLIPFORGE_COMFYUI_URL"
COMFYUI_WORKFLOW_ENV = "CLIPFORGE_COMFYUI_WORKFLOW"
SD_CHECKPOINT_ENV = "CLIPFORGE_SD_CHECKPOINT"

_NUMERIC_FIELDS = {"width", "height", "fps", "frames", "seed",
                   "scene_index"}
_PLACEHOLDER = re.compile(r"\{\{(\w+)\}\}")
# Output kinds ComfyUI reports in /history, best first for a scene:
# a moving clip beats a still image.
_OUTPUT_KINDS = ("videos", "gifs", "images")


class BackendError(RuntimeError):
    """A scene backend could not produce a scene."""


@dataclass
class SceneRequest:
    """Everything a backend needs to make one scene visual."""
    index: int
    total: int
    text: str                       # the narration line for the scene
    keyword: str
    prompt: str
    width: int
    height: int
    duration_seconds: float
    palette: list = field(default_factory=list)
    negative_prompt: str = ("blurry, distorted, watermark, text, "
                            "captions, logo, low quality")
    fps: int = 30
    seed: int = 0

    @property
    def frames(self):
        return max(1, round(self.duration_seconds * self.fps))


@dataclass
class SceneResult:
    path: str
    backend: str
    is_video: bool                  # False for a still backdrop image
    metadata: dict = field(default_factory=dict)


class SceneBackend:
    """Interface every scene backend implements."""
    name = "base"

    def available(self):
        """(ready, reason) -- reason explains a False in plain words."""
        return True, "ready"

    def generate_scene(self, request, out_path):
        raise NotImplementedError


class PaletteBackend(SceneBackend):
    """The built-in Pillow backdrop; the default, always available."""
    name = "palette"

    def generate_scene(self, request, out_path):
        from . import render  # deferred: Pillow only needed here
        render.make_background(out_path, request.width, request.height,
                               request.palette, request.keyword,
                               request.index, request.total)
        return SceneResult(out_path, self.name, is_video=False)


def scene_prompt(text, keyword, palette):
    """Deterministic visual prompt for one scene from its own words."""
    colours = ", ".join(palette[:3]) if palette else ""
    prompt = (f"Cinematic scene illustrating \"{keyword}\": {text} "
              "Original composition, clean lighting, smooth camera "
              "movement, vertical-video framing, no on-screen text.")
    if colours:
        prompt += f" Colour palette: {colours}."
    return prompt


def fill_workflow(workflow, request, filename_prefix):
    """Deep-copy `workflow` with every {{placeholder}} filled in."""
    values = {
        "prompt": request.prompt,
        "negative_prompt": request.negative_prompt,
        "width": request.width,
        "height": request.height,
        "fps": request.fps,
        "frames": request.frames,
        "duration_seconds": round(request.duration_seconds, 3),
        "seed": request.seed,
        "scene_index": request.index,
        "filename_prefix": filename_prefix,
    }

    def fill(node):
        if isinstance(node, dict):
            return {k: fill(v) for k, v in node.items()}
        if isinstance(node, list):
            return [fill(v) for v in node]
        if isinstance(node, str):
            whole = _PLACEHOLDER.fullmatch(node.strip())
            if whole and whole.group(1) in values:
                name = whole.group(1)
                # "{{width}}" alone becomes a number for int inputs;
                # "{{prompt}}" alone stays the prompt text.
                return values[name] if name in _NUMERIC_FIELDS \
                    or name == "duration_seconds" else str(values[name])
            return _PLACEHOLDER.sub(
                lambda m: str(values.get(m.group(1), m.group(0))), node)
        return node

    return fill(copy.deepcopy(workflow))


class ComfyUIBackend(SceneBackend):
    """Drive a local ComfyUI server with a user-supplied workflow.

    `workflow` is a path to an API-format workflow JSON (or the parsed
    dict itself). The workflow's save/output node decides the file
    type; a video output is used as the scene clip, an image output
    as a still backdrop.
    """
    name = "comfyui"

    def __init__(self, base_url=None, workflow=None, timeout=1800,
                 poll_seconds=2.0):
        self.base_url = (base_url or os.environ.get(COMFYUI_URL_ENV)
                         or DEFAULT_COMFYUI_URL).rstrip("/")
        if workflow is None:
            workflow = os.environ.get(COMFYUI_WORKFLOW_ENV)
        self.workflow_path = workflow if isinstance(workflow, str) else None
        self._workflow = workflow if isinstance(workflow, dict) else None
        self.timeout = timeout
        self.poll_seconds = poll_seconds
        self.client_id = uuid.uuid4().hex

    # -- HTTP helpers -------------------------------------------------
    def _request(self, path, payload=None, timeout=30):
        url = self.base_url + path
        data = None
        headers = {}
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:500]
            raise BackendError(
                f"ComfyUI at {self.base_url} answered HTTP {exc.code} "
                f"for {path}: {detail}") from exc
        except (urllib.error.URLError, OSError) as exc:
            raise BackendError(
                f"cannot reach ComfyUI at {self.base_url} ({exc}). "
                "Start ComfyUI locally, or pass --comfyui-url.") from exc

    def _json(self, path, payload=None, timeout=30):
        raw = self._request(path, payload, timeout)
        try:
            return json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise BackendError(
                f"ComfyUI at {self.base_url} returned non-JSON for "
                f"{path}") from exc

    # -- workflow -----------------------------------------------------
    def load_workflow(self):
        if self._workflow is not None:
            return self._workflow
        if not self.workflow_path:
            raise BackendError(
                "no ComfyUI workflow given: export one from ComfyUI "
                "with \"Save (API Format)\" and pass "
                "--comfyui-workflow FILE (placeholders like "
                "{{prompt}} and {{width}} are filled per scene).")
        try:
            with open(self.workflow_path) as f:
                workflow = json.load(f)
        except OSError as exc:
            raise BackendError(
                f"cannot read ComfyUI workflow "
                f"{self.workflow_path}: {exc}") from exc
        except ValueError as exc:
            raise BackendError(
                f"ComfyUI workflow {self.workflow_path} is not valid "
                f"JSON: {exc}") from exc
        if not isinstance(workflow, dict) or not workflow:
            raise BackendError(
                f"ComfyUI workflow {self.workflow_path} is not an "
                "API-format workflow (expected an object of nodes).")
        self._workflow = workflow
        return workflow

    def available(self):
        try:
            self.load_workflow()
        except BackendError as exc:
            return False, str(exc)
        try:
            stats = self._json("/system_stats", timeout=5)
        except BackendError as exc:
            return False, str(exc)
        devices = stats.get("devices") or []
        device = devices[0].get("name", "unknown device") if devices \
            else "unknown device"
        return True, f"ComfyUI reachable at {self.base_url} ({device})"

    # -- generation ---------------------------------------------------
    def generate_scene(self, request, out_path):
        workflow = fill_workflow(
            self.load_workflow(), request,
            filename_prefix=f"clipforge-scene{request.index}")
        queued = self._json("/prompt", {"prompt": workflow,
                                        "client_id": self.client_id})
        prompt_id = queued.get("prompt_id")
        if not prompt_id:
            raise BackendError(
                f"ComfyUI did not queue the workflow: {queued}")
        entry = self._wait(prompt_id)
        filename, subfolder, kind = self._first_output(entry, prompt_id)
        query = urllib.parse.urlencode(
            {"filename": filename, "subfolder": subfolder,
             "type": "output"})
        data = self._request(f"/view?{query}", timeout=120)
        if not data:
            raise BackendError(
                f"ComfyUI returned an empty file for {filename}")
        # Keep the extension ComfyUI actually produced so ffmpeg and
        # the caller can tell a clip from a still.
        root, ext = os.path.splitext(out_path)
        if ext.lower() != os.path.splitext(filename)[1].lower():
            out_path = root + os.path.splitext(filename)[1].lower()
        with open(out_path, "wb") as f:
            f.write(data)
        return SceneResult(out_path, self.name,
                           is_video=kind in ("videos", "gifs"),
                           metadata={"prompt_id": prompt_id,
                                     "comfyui_file": filename})

    def _wait(self, prompt_id):
        deadline = time.monotonic() + self.timeout
        while True:
            history = self._json(f"/history/{prompt_id}")
            entry = history.get(prompt_id)
            if entry:
                status = entry.get("status") or {}
                if status.get("status_str") == "error":
                    messages = status.get("messages") or []
                    raise BackendError(
                        f"ComfyUI workflow failed for scene "
                        f"(prompt {prompt_id}): {messages}")
                if entry.get("outputs"):
                    return entry
            if time.monotonic() >= deadline:
                raise BackendError(
                    f"ComfyUI did not finish prompt {prompt_id} within "
                    f"{self.timeout}s; it may still be running on the "
                    "server -- check the ComfyUI queue.")
            time.sleep(self.poll_seconds)

    @staticmethod
    def _first_output(entry, prompt_id):
        outputs = entry.get("outputs") or {}
        for kind in _OUTPUT_KINDS:
            for node in outputs.values():
                for item in node.get(kind) or []:
                    if item.get("filename"):
                        return (item["filename"],
                                item.get("subfolder", ""), kind)
        raise BackendError(
            f"ComfyUI prompt {prompt_id} finished but produced no "
            "video or image output; end the workflow with a save "
            "node (e.g. Save Video / Save Image).")



def sd_latent_size(width, height, max_side=1024):
    """Latent size for an SD/SDXL still at the frame's aspect ratio.

    Diffusion models work best near their training resolution, so the
    frame is scaled down until its longest side is `max_side` (the
    pipeline upscales the still to the backdrop canvas afterwards),
    and each side is rounded to a multiple of 8 as the VAE requires.
    """
    scale = min(1.0, max_side / max(width, height))
    def side(value):
        return max(64, round(value * scale / 8) * 8)
    return side(width), side(height)


def sd_txt2img_workflow(checkpoint, steps=25, cfg=7.0,
                        sampler="euler", scheduler="normal"):
    """Built-in SD/SDXL txt2img workflow in ComfyUI API format.

    Standard core nodes only -- no custom nodes to install. Per-scene
    values stay as {{placeholders}} for fill_workflow().
    """
    if not checkpoint:
        raise BackendError("no Stable Diffusion checkpoint named")
    if steps < 1:
        raise BackendError(f"SD steps must be at least 1, got {steps}")
    if cfg <= 0:
        raise BackendError(f"SD cfg must be positive, got {cfg}")
    return {
        "1": {"class_type": "CheckpointLoaderSimple",
              "inputs": {"ckpt_name": checkpoint}},
        "2": {"class_type": "CLIPTextEncode",
              "inputs": {"clip": ["1", 1], "text": "{{prompt}}"}},
        "3": {"class_type": "CLIPTextEncode",
              "inputs": {"clip": ["1", 1],
                         "text": "{{negative_prompt}}"}},
        "4": {"class_type": "EmptyLatentImage",
              "inputs": {"width": "{{width}}", "height": "{{height}}",
                         "batch_size": 1}},
        "5": {"class_type": "KSampler",
              "inputs": {"model": ["1", 0], "positive": ["2", 0],
                         "negative": ["3", 0], "latent_image": ["4", 0],
                         "seed": "{{seed}}", "steps": steps, "cfg": cfg,
                         "sampler_name": sampler,
                         "scheduler": scheduler, "denoise": 1.0}},
        "6": {"class_type": "VAEDecode",
              "inputs": {"samples": ["5", 0], "vae": ["1", 2]}},
        "7": {"class_type": "SaveImage",
              "inputs": {"images": ["6", 0],
                         "filename_prefix": "{{filename_prefix}}"}},
    }


class SDImageBackend(ComfyUIBackend):
    """One SD/SDXL still per scene from a local ComfyUI server.

    Unlike the generic ``comfyui`` backend there is no workflow file
    to export: ClipForge ships the txt2img workflow and the user only
    names a checkpoint (SD 1.5 / SDXL family) already present in
    ComfyUI's ``models/checkpoints`` folder, via ``--sd-checkpoint``
    or the ``CLIPFORGE_SD_CHECKPOINT`` environment variable. Nothing
    is downloaded and no paid API is involved.
    """
    name = "sd-image"

    def __init__(self, base_url=None, checkpoint=None, steps=25,
                 cfg=7.0, sampler="euler", scheduler="normal",
                 timeout=1800, poll_seconds=2.0):
        super().__init__(base_url=base_url, workflow=None,
                         timeout=timeout, poll_seconds=poll_seconds)
        self.checkpoint = checkpoint or os.environ.get(SD_CHECKPOINT_ENV)
        self.steps = steps
        self.cfg = cfg
        self.sampler = sampler
        self.scheduler = scheduler

    def load_workflow(self):
        if not self.checkpoint:
            raise BackendError(
                "no Stable Diffusion checkpoint given: put an SD/SDXL "
                "checkpoint in ComfyUI's models/checkpoints folder "
                "and pass --sd-checkpoint NAME (or set "
                f"{SD_CHECKPOINT_ENV}).")
        return sd_txt2img_workflow(self.checkpoint, steps=self.steps,
                                   cfg=self.cfg, sampler=self.sampler,
                                   scheduler=self.scheduler)

    def _server_checkpoints(self):
        """Checkpoint names the server offers, or None if unreadable."""
        try:
            info = self._json("/object_info/CheckpointLoaderSimple",
                              timeout=5)
            required = (info["CheckpointLoaderSimple"]["input"]
                        ["required"]["ckpt_name"])
            names = required[0]
        except (BackendError, KeyError, IndexError, TypeError):
            return None
        return names if isinstance(names, list) else None

    def available(self):
        try:
            self.load_workflow()
        except BackendError as exc:
            return False, str(exc)
        try:
            stats = self._json("/system_stats", timeout=5)
        except BackendError as exc:
            return False, str(exc)
        names = self._server_checkpoints()
        if names is not None and self.checkpoint not in names:
            offered = ", ".join(names[:8]) or "none"
            return False, (
                f"checkpoint {self.checkpoint!r} is not in ComfyUI's "
                f"models/checkpoints folder (server offers: {offered}); "
                "pass --sd-checkpoint with one of those names.")
        devices = stats.get("devices") or []
        device = devices[0].get("name", "unknown device") if devices \
            else "unknown device"
        return True, (f"SD checkpoint {self.checkpoint} on ComfyUI at "
                      f"{self.base_url} ({device})")

    def generate_scene(self, request, out_path):
        # Generate near the model's native resolution, not at full
        # frame size; the pipeline scales the still up to the
        # backdrop canvas, and a 1080x1920 latent would crawl or OOM
        # on the cards SD/SDXL usually runs on.
        width, height = sd_latent_size(request.width, request.height)
        result = super().generate_scene(
            replace(request, width=width, height=height), out_path)
        result.metadata.update({"checkpoint": self.checkpoint,
                                "generated_width": width,
                                "generated_height": height})
        return result


SCENE_BACKENDS = ("palette", "comfyui", "sd-image")


def get_scene_backend(name="palette", comfyui_url=None,
                      comfyui_workflow=None, sd_checkpoint=None,
                      sd_steps=25, sd_cfg=7.0):
    """Build a scene backend by name; unknown names fail loudly."""
    if name == "palette":
        return PaletteBackend()
    if name == "comfyui":
        return ComfyUIBackend(base_url=comfyui_url,
                              workflow=comfyui_workflow)
    if name == "sd-image":
        return SDImageBackend(base_url=comfyui_url,
                              checkpoint=sd_checkpoint,
                              steps=sd_steps, cfg=sd_cfg)
    raise BackendError(
        f"unknown scene backend {name!r}; choose one of "
        + ", ".join(SCENE_BACKENDS))


def backend_status(comfyui_url=None, comfyui_workflow=None,
                   sd_checkpoint=None):
    """Availability of every scene backend, for CLI/UI display."""
    status = []
    for name in SCENE_BACKENDS:
        backend = get_scene_backend(name, comfyui_url, comfyui_workflow,
                                    sd_checkpoint=sd_checkpoint)
        ready, reason = backend.available()
        status.append({"backend": name, "ready": ready,
                       "detail": reason})
    return status
