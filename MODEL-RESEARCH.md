# Local video model research

Which open-weight text/image-to-video models ClipForge should plug in
behind its modular scene interface, and in what order. Figures are the
publishers' own published guidance where available, checked
30 December 2026. VRAM numbers move a lot with quantisation, CPU
offloading, resolution and clip length, so treat every figure as a
starting point for the target machine, not a guarantee.

## Summary

| Model | Sizes | Practical VRAM | Licence | Speed character | ClipForge verdict |
| --- | --- | --- | --- | --- | --- |
| Wan 2.1 / 2.2 (Alibaba) | 1.3B, 5B, 14B / A14B MoE | 8 GB (1.3B, 480p) to 24 GB+ (5B/14B at 720p, offloaded or quantised) | Apache 2.0 | Minutes per 5 s clip on a consumer card | **Default backend** |
| LTX-Video / LTX-2.x (Lightricks) | 2B-class original, 22B LTX-2.x | ~12 GB (original, 768×512) to 24–32 GB+ (LTX-2.5) | Community licence: free commercial use below US$10M annual revenue (LTX-2.x); original release non-commercial | Fastest of the group; built for quick previews | Optional speed backend, licence-gated |
| HunyuanVideo / 1.5 (Tencent) | 13B original, 8.3B (1.5) | 14 GB minimum with offloading (1.5); 45–60 GB peak (original) | Tencent Hunyuan Community License — does not apply in the EU, UK or South Korea | Distilled 1.5 variant: full clip within ~75 s on an RTX 4090 per Tencent | Not a default: territory exclusion |
| CogVideoX (Zhipu / Z.ai) | 2B, 5B, 1.5-5B | From ~4 GB (2B, diffusers + offload) to 26 GB (5B, native) | 2B: Apache 2.0; 5B family: CogVideoX License (commercial use by registration, capped) | ~90–180 s per clip on an A100 at 50 steps | Low-VRAM fallback only |

## Wan 2.x — recommended default

- **Variants:** Wan 2.1 T2V-1.3B (480p), Wan 2.2 TI2V-5B (text- and
  image-to-video in one model, 720p at 24 fps), and the Wan 2.2
  T2V/I2V-A14B mixture-of-experts models (27B total, 14B active) for
  the best open quality.
- **VRAM:** the 1.3B model is published at 8.19 GB. TI2V-5B fits in
  8 GB under ComfyUI's native offloading, while Wan's own scripts ask
  for at least 24 GB (RTX 4090 class). The A14B models need FP8/GGUF
  quantisation plus text-encoder offloading on consumer cards; the
  official full-precision command asks for 80 GB.
- **Speed:** about 4 minutes for a 5-second 480p clip from the 1.3B
  model on an RTX 4090 without optimisation; under 9 minutes for a
  5-second 720p TI2V-5B clip on a single consumer GPU.
- **Licence:** Apache 2.0 across the family, including commercial
  use — the cleanest licence of the four, which matters for a tool
  whose users publish monetised videos.
- **Platform:** NVIDIA/CUDA first; ComfyUI ships native Wan support,
  so ClipForge can drive it through the planned ComfyUI backend
  instead of maintaining its own inference code. Windows users reach
  it through ComfyUI's Windows build; macOS support is not a
  publisher-stated target.

## LTX-Video / LTX-2.x — speed option, licence check required

- **Variants:** the original LTX-Video (2024) is small and fast; the
  LTX-2.x line is a much larger 22B model that also generates audio.
- **VRAM:** the original documents a 12 GB minimum at 768×512, with
  VAE decode pushing real peaks higher, so 16 GB is the practical
  floor. LTX-2.5 documentation asks for 32 GB+ VRAM (24 GB+ for the
  desktop app), with optimised/quantised builds quoted lower.
- **Speed:** designed for near-real-time previews on consumer
  hardware — the fastest turnaround here, traded against motion
  quality and end-of-clip fidelity in the small model.
- **Licence:** code is Apache 2.0 but the weights are not. The
  original release is non-commercial research only; LTX-2.x weights
  use a community licence that is free for commercial use only below
  US$10M annual revenue. ClipForge must surface that condition in the
  UI before offering it, never bundle it silently.
- **Platform:** NVIDIA/CUDA; the LTX desktop app also targets Apple
  Silicon with large unified memory.

## HunyuanVideo — strong, but licence territory excludes users

- **Variants:** original 13B (Dec 2024) and HunyuanVideo 1.5 (8.3B,
  Nov 2025) with text- and image-to-video at 480p/720p and optional
  super-resolution to 1080p.
- **VRAM:** 1.5 publishes a 14 GB minimum with model offloading, and
  ComfyUI's templates target a 24 GB card. The original peaks at
  60 GB for 720p and 45 GB for 540p; Tencent recommends 80 GB.
- **Speed:** the step-distilled 1.5 variant cuts end-to-end time by
  about 75% on an RTX 4090 (full clip within ~75 s) per Tencent.
- **Licence:** Tencent Hunyuan Community License, which states it
  does not apply in the European Union, United Kingdom or South
  Korea, and requires a separate licence above 100M monthly active
  users. That makes it unsuitable as ClipForge's default even where
  quality is competitive.
- **Platform:** Linux, Python 3.10+, NVIDIA CUDA per Tencent;
  ComfyUI support exists for 1.5.

## CogVideoX — lowest VRAM, oldest output

- **Variants:** 2B, 5B, 5B-I2V and 1.5-5B checkpoints; later
  CogVideoX releases are API-only, so the open line is frozen at
  1.5.
- **VRAM:** with diffusers offloading the 2B starts from ~4 GB
  (3.6 GB INT8) and the 5B from ~5 GB (4.4 GB INT8); native SAT
  inference is far heavier (18 GB / 26 GB). Low figures buy their
  memory savings with speed.
- **Speed:** roughly 90 s (2B) to 180 s (5B) per clip on an A100 at
  50 steps — slower hardware will take proportionally longer.
- **Licence:** split — 2B is Apache 2.0, the 5B family is under the
  CogVideoX License (free commercial use by registration, capped at
  1M service visits/month).
- **Platform:** diffusers/PyTorch, NVIDIA/CUDA; runs on older cards
  (GTX 1080 Ti class for the 2B) after optimisation.

## Decision for ClipForge

1. **First backend: Wan 2.2 TI2V-5B via ComfyUI** — one model covers
   text- and image-to-video at 720p, Apache 2.0, and offloading
   keeps it reachable on 8–16 GB cards while 24 GB runs it properly.
2. **Low-VRAM fallback: Wan 2.1 T2V-1.3B** for 8 GB machines at 480p,
   ahead of CogVideoX-2B (same licence, newer model family, one
   integration path).
3. **High-end option: Wan 2.2 A14B (FP8)** behind the same interface
   for 24 GB+ cards.
4. **LTX-2.x and HunyuanVideo stay optional, user-installed
   backends** with their licence conditions shown in the model
   manager; neither is ever the silent default.
5. Every backend sits behind the modular scene interface (next
   roadmap item), so a better open model can replace any of these
   without touching the pipeline.

## Sources

Publisher and project documentation, checked 30 December 2026:
Wan 2.1/2.2 model cards and ComfyUI's Wan tutorials; Lightricks
LTX-Video and LTX-2.x model cards, licence and system requirements;
Tencent HunyuanVideo and HunyuanVideo-1.5 repositories and licence;
Zhipu/Z.ai CogVideoX model cards and the diffusers memory table.
