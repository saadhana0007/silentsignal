"""Test setup: isolated SQLite DB and no external API keys (forces fallbacks)."""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

_tmp = Path(tempfile.mkdtemp(prefix="silentsignal-test-"))
os.environ["DATABASE_URL"] = f"sqlite:///{(_tmp / 'test.db').as_posix()}"
for key in ("GEMINI_API_KEY", "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "ADAPTION_ENDPOINT", "NTFY_TOPIC", "NTFY_TOKEN"):
    os.environ[key] = ""
