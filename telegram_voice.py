"""
Free speech helpers for the Telegram bot.

- transcribe(): voice note -> text with faster-whisper, running locally (no key, no cost).
- synthesize(): text -> Telegram voice note (OGG/Opus) with edge-tts (free Microsoft voices).

Settings (.env, all optional):
  SWIMPLE_WHISPER_MODEL  tiny | base | small (default base; bigger = more accurate, slower)
  SWIMPLE_WHISPER_LANGUAGE  language you speak, e.g. en, af, zu (default en; "auto" detects, slower)
  SWIMPLE_TTS_VOICE      any edge-tts voice (default en-US-AriaNeural; list with `edge-tts --list-voices`)
"""

from __future__ import annotations

import io
import os
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
import re
import threading

import av
import edge_tts

WHISPER_MODEL = os.environ.get("SWIMPLE_WHISPER_MODEL", "base")
_lang = os.environ.get("SWIMPLE_WHISPER_LANGUAGE", "en").strip().lower()
WHISPER_LANGUAGE = None if _lang in ("", "auto") else _lang
TTS_VOICE = os.environ.get("SWIMPLE_TTS_VOICE", "en-US-AriaNeural")
MAX_SPOKEN_CHARS = 1200   # longer replies are read up to here; the full text is sent too

_model = None
_model_lock = threading.Lock()


def _whisper():
    global _model
    with _model_lock:
        if _model is None:
            from faster_whisper import WhisperModel  # heavy import, load on first use
            _model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8",
                                  cpu_threads=os.cpu_count() or 4)
        return _model


def transcribe(audio: bytes) -> str:
    """Blocking: run with asyncio.to_thread."""
    segments, _info = _whisper().transcribe(_decode_16k(audio), beam_size=1, vad_filter=True,
                                             language=WHISPER_LANGUAGE)
    return " ".join(s.text.strip() for s in segments).strip()


def _decode_16k(audio: bytes):
    """Any audio (Telegram sends OGG/Opus) -> 16 kHz mono float32, what Whisper expects."""
    import numpy as np
    chunks = []
    with av.open(io.BytesIO(audio)) as src:
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in src.decode(audio=0):
            for f in resampler.resample(frame):
                chunks.append(f.to_ndarray().reshape(-1))
        for f in resampler.resample(None):
            chunks.append(f.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def warm_up() -> None:
    """Load the Whisper model ahead of the first voice note (downloads it once)."""
    _whisper()


def speakable(text: str) -> str:
    """Strip Markdown and URLs so the voice doesn't read symbols aloud."""
    t = re.sub(r"```.*?```", " (code omitted) ", text, flags=re.S)
    t = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", t)
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"[*_`#>|]", "", t)
    t = re.sub(r"^\s*[-•]\s+", "", t, flags=re.M)
    t = re.sub(r"\s+", " ", t).strip()
    if len(t) > MAX_SPOKEN_CHARS:
        cut = t.rfind(". ", 0, MAX_SPOKEN_CHARS)
        t = t[: cut + 1 if cut > 200 else MAX_SPOKEN_CHARS] + " The full answer is in the text above."
    return t


async def synthesize(text: str) -> bytes:
    """Text -> OGG/Opus bytes, which Telegram shows as a voice note."""
    mp3 = bytearray()
    async for chunk in edge_tts.Communicate(text, TTS_VOICE).stream():
        if chunk["type"] == "audio":
            mp3.extend(chunk["data"])
    return _mp3_to_ogg_opus(bytes(mp3))


def _mp3_to_ogg_opus(mp3: bytes) -> bytes:
    out = io.BytesIO()
    with av.open(io.BytesIO(mp3)) as src, av.open(out, "w", format="ogg") as dst:
        stream = dst.add_stream("libopus", rate=48000)
        stream.layout = "mono"
        stream.bit_rate = 32000
        resampler = av.AudioResampler(format="s16", layout="mono", rate=48000)
        for frame in src.decode(audio=0):
            for f in resampler.resample(frame):
                for packet in stream.encode(f):
                    dst.mux(packet)
        for f in resampler.resample(None):
            for packet in stream.encode(f):
                dst.mux(packet)
        for packet in stream.encode(None):
            dst.mux(packet)
    return out.getvalue()
