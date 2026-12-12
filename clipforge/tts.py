"""Text-to-speech backends.

- piper: fully local neural voice (Piper). Free, offline, unlimited.
  Needs a voice model in ./voices (see `python -m clipforge setup`).
- edge: Microsoft Edge neural voices via edge-tts. Free, but online.
"""
import asyncio
import os
import subprocess
import wave

VOICES_DIR = os.path.join(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))), "voices")
DEFAULT_PIPER_VOICE = "en_US-lessac-medium.onnx"
DEFAULT_EDGE_VOICE = "en-US-AriaNeural"


def audio_duration(path):
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
         "-of", "csv=p=0", path],
        capture_output=True, text=True, timeout=30,
    )
    try:
        return float(out.stdout.strip())
    except ValueError:
        return 0.0


def _piper(text, out_wav, voice_file=DEFAULT_PIPER_VOICE):
    model = os.path.join(VOICES_DIR, voice_file)
    if not os.path.exists(model):
        raise FileNotFoundError(
            f"Piper voice not found at {model}. "
            "Run `python -m clipforge setup` to download it.")
    try:
        from piper import PiperVoice
    except ImportError:  # piper >= 2.0 renamed the package
        from piper_tts import PiperVoice
    voice = PiperVoice.load(model)
    with wave.open(out_wav, "wb") as wav:
        if hasattr(voice, "synthesize_wav"):
            voice.synthesize_wav(text, wav)
        else:
            voice.synthesize(text, wav)
    return out_wav


def _edge(text, out_wav, voice=DEFAULT_EDGE_VOICE):
    import edge_tts
    mp3 = out_wav + ".mp3"
    asyncio.run(edge_tts.Communicate(text, voice).save(mp3))
    subprocess.run(
        ["ffmpeg", "-v", "quiet", "-y", "-i", mp3,
         "-ar", "22050", "-ac", "1", out_wav],
        check=True, timeout=120,
    )
    os.remove(mp3)
    return out_wav


def synthesize(text, out_wav, backend="piper"):
    """Speak `text` into `out_wav`; returns (path, duration_seconds)."""
    if backend == "edge":
        _edge(text, out_wav)
    else:
        _piper(text, out_wav)
    return out_wav, audio_duration(out_wav)
