"""ClipForge command line.

  python -m clipforge                 start the localhost web UI
  python -m clipforge setup           download the local Piper voice
  python -m clipforge analyze V.mp4   print an inspo style profile
  python -m clipforge generate --script-file s.txt --title "My Short"
                              [--inspo V.mp4] [--voice piper|edge]
                              [--scene-backend palette|comfyui|sd-image]
                              [--comfyui-url URL] [--comfyui-workflow F]
                              [--sd-checkpoint NAME]
  python -m clipforge backends   scene-backend availability
"""
import argparse
import json
import os
import sys
import urllib.request

from .analyze import analyze
from .backends import SCENE_BACKENDS, BackendError, backend_status
from .generate import generate
from .tts import VOICES_DIR

VOICE_URL = ("https://huggingface.co/rhasspy/piper-voices/resolve/main/"
             "en/en_US/lessac/medium/en_US-lessac-medium.onnx")


def setup():
    os.makedirs(VOICES_DIR, exist_ok=True)
    for suffix in ("", ".json"):
        dest = os.path.join(VOICES_DIR, "en_US-lessac-medium.onnx" + suffix)
        if os.path.exists(dest):
            print(f"already have {os.path.basename(dest)}")
            continue
        print(f"downloading {os.path.basename(dest)} …")
        urllib.request.urlretrieve(VOICE_URL + suffix, dest)
    print("Local voice ready.")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="clipforge")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("serve")
    sub.add_parser("setup")
    p_analyze = sub.add_parser("analyze")
    p_analyze.add_argument("video")
    p_gen = sub.add_parser("generate")
    p_gen.add_argument("--script-file", required=True)
    p_gen.add_argument("--title", default="ClipForge Video")
    p_gen.add_argument("--inspo")
    p_gen.add_argument("--voice", choices=["piper", "edge"], default="piper")
    p_gen.add_argument("--scene-backend", choices=list(SCENE_BACKENDS),
                       default="palette",
                       help="palette (built-in), comfyui (local "
                            "ComfyUI server + API-format workflow) "
                            "or sd-image (SD/SDXL still per scene "
                            "on a local ComfyUI server)")
    p_gen.add_argument("--comfyui-url",
                       help="ComfyUI server URL "
                            "(default http://127.0.0.1:8188)")
    p_gen.add_argument("--comfyui-workflow",
                       help="API-format workflow JSON with "
                            "{{prompt}}/{{width}}/... placeholders")
    p_gen.add_argument("--sd-checkpoint",
                       help="SD/SDXL checkpoint name in ComfyUI's "
                            "models/checkpoints folder (sd-image)")
    p_gen.add_argument("--sd-steps", type=int, default=25,
                       help="diffusion steps per scene image "
                            "(default 25)")
    p_gen.add_argument("--sd-cfg", type=float, default=7.0,
                       help="classifier-free guidance scale "
                            "(default 7.0)")
    p_gen.add_argument("--out-dir", default="output")
    p_backends = sub.add_parser("backends")
    p_backends.add_argument("--comfyui-url")
    p_backends.add_argument("--comfyui-workflow")
    p_backends.add_argument("--sd-checkpoint")
    args = parser.parse_args(argv)

    if args.command == "setup":
        setup()
    elif args.command == "analyze":
        print(json.dumps(analyze(args.video), indent=2))
    elif args.command == "generate":
        with open(args.script_file) as f:
            script = f.read()
        style = analyze(args.inspo) if args.inspo else None
        try:
            info = generate(script, title=args.title, style=style,
                            backend=args.voice, out_dir=args.out_dir,
                            scene_backend=args.scene_backend,
                            comfyui_url=args.comfyui_url,
                            comfyui_workflow=args.comfyui_workflow,
                            sd_checkpoint=args.sd_checkpoint,
                            sd_steps=args.sd_steps, sd_cfg=args.sd_cfg)
        except BackendError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(info, indent=2))
    elif args.command == "backends":
        print(json.dumps(backend_status(
            comfyui_url=args.comfyui_url,
            comfyui_workflow=args.comfyui_workflow,
            sd_checkpoint=args.sd_checkpoint), indent=2))
    else:
        from .app import serve
        serve()
    return 0


if __name__ == "__main__":
    sys.exit(main())
