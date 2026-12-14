"""Spoken alerts via ElevenLabs (multilingual model so Tamil/Hindi work).

Audio is cached on disk by a hash of (text, voice, model) and served at
/audio/{hash}.mp3. With no key, or on any failure, returns None and the dashboard
falls back to the browser's speechSynthesis. Only alert TEXT is sent — no patient data.
"""
from __future__ import annotations

import hashlib
import logging
from typing import Optional

import httpx

from .config import settings

log = logging.getLogger("silentsignal.tts")
ELEVENLABS_URL = "https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"
TTS_TIMEOUT_S = 8.0


def audio_hash(text: str) -> str:
    key = f"{settings.elevenlabs_voice_id}|{settings.elevenlabs_model}|{text}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


async def synthesize(text: str) -> Optional[str]:
    """Return a URL path like '/audio/ab12.mp3', or None to use the browser fallback."""
    if not (settings.elevenlabs_api_key and settings.elevenlabs_voice_id and text):
        return None
    settings.audio_dir.mkdir(parents=True, exist_ok=True)
    h = audio_hash(text)
    path = settings.audio_dir / f"{h}.mp3"
    if path.exists():
        return f"/audio/{h}.mp3"
    try:
        async with httpx.AsyncClient(timeout=TTS_TIMEOUT_S) as client:
            r = await client.post(
                ELEVENLABS_URL.format(voice_id=settings.elevenlabs_voice_id),
                params={"output_format": "mp3_44100_128"},
                headers={"xi-api-key": settings.elevenlabs_api_key, "accept": "audio/mpeg"},
                json={"text": text, "model_id": settings.elevenlabs_model},
            )
            r.raise_for_status()
        path.write_bytes(r.content)
        return f"/audio/{h}.mp3"
    except Exception as exc:
        log.warning("ElevenLabs TTS failed (%s); dashboard will use speechSynthesis", type(exc).__name__)
        return None
