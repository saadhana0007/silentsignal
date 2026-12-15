"""Test setup: isolated SQLite DB and no external API keys (forces fallbacks)."""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

_tmp = Path(tempfile.mkdtemp(prefix="silentsignal-test-"))
os.environ["DATABASE_URL"] = f"sqlite:///{(_tmp / 'test.db').as_posix()}"
for key in ("GEMINI_API_KEY", "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID", "ADAPTION_ENDPOINT", "ADAPTION_MODEL", "NTFY_TOPIC", "NTFY_TOKEN"):
    os.environ[key] = ""
# Standard alert settings, whatever the developer's own .env says (e.g. ALERT_THRESHOLD=5).
os.environ.update(ALERT_THRESHOLD="6.0", ALERT_SUSTAIN_S="20", ALERT_COOLDOWN_S="300", ALERT_INSTANT_AT="")
