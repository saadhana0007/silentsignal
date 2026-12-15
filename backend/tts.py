"""Spoken alerts via ElevenLabs (multilingual model so Tamil/Hindi work).

Audio is cached on disk by a hash of (text, voice, model) and served at
/audio/{hash}.mp3. With no key, or on any failure, returns None and the dashboard
falls back to the browser's speechSynthesis. Only alert TEXT is sent — no patient data.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
from typing import Optional

import httpx

from .config import settings

log = logging.getLogger("silentsignal.tts")
ELEVENLABS_URL = "https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"
TTS_TIMEOUT_S = 8.0
_locks: dict[str, asyncio.Lock] = {}  # one ElevenLabs call per text at a time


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
    # Several dashboards asking for the same alert at once used to start parallel ElevenLabs
    # calls, which hit its concurrency limit (429). Now the first one generates; the rest wait
    # and reuse the file.
    lock = _locks.setdefault(h, asyncio.Lock())
    async with lock:
        if path.exists():
            return f"/audio/{h}.mp3"
        try:
            async with httpx.AsyncClient(timeout=TTS_TIMEOUT_S) as client:
                for attempt in range(2):
                    r = await client.post(
                        ELEVENLABS_URL.format(voice_id=settings.elevenlabs_voice_id),
                        params={"output_format": "mp3_44100_128"},
                        headers={"xi-api-key": settings.elevenlabs_api_key, "accept": "audio/mpeg"},
                        json={"text": text, "model_id": settings.elevenlabs_model},
                    )
                    if r.status_code == 429 and attempt == 0:
                        await asyncio.sleep(1.5)  # busy: one retry
                        continue
                    break
                r.raise_for_status()
            path.write_bytes(r.content)
            return f"/audio/{h}.mp3"
        except Exception as exc:
            log.warning("ElevenLabs TTS failed (%s); dashboard will use speechSynthesis", type(exc).__name__)
            return None
        finally:
            _locks.pop(h, None)
