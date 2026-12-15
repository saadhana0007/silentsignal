"""Runtime settings, read once from environment / .env (never hardcode keys)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv

ROOT_DIR = Path(__file__).resolve().parent.parent
BACKEND_DIR = Path(__file__).resolve().parent
load_dotenv(ROOT_DIR / ".env")


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


# On Vercel the code folder is read-only; only /tmp is writable (and it is reset when the
# server instance is recycled). Locally everything stays next to the code as before.
ON_VERCEL = bool(os.getenv("VERCEL"))
DATA_DIR = Path("/tmp/silentsignal") if ON_VERCEL else ROOT_DIR


@dataclass(frozen=True)
class Settings:
    database_url: str = field(default_factory=lambda: _env("DATABASE_URL", f"sqlite:///{DATA_DIR / 'silentsignal.db'}"))
    gemini_api_key: str = field(default_factory=lambda: _env("GEMINI_API_KEY"))
    gemini_model: str = field(default_factory=lambda: _env("GEMINI_MODEL", "gemini-3.5-flash-lite"))
    elevenlabs_api_key: str = field(default_factory=lambda: _env("ELEVENLABS_API_KEY"))
    elevenlabs_voice_id: str = field(default_factory=lambda: _env("ELEVENLABS_VOICE_ID"))
    elevenlabs_model: str = field(default_factory=lambda: _env("ELEVENLABS_MODEL", "eleven_multilingual_v2"))
    adaption_endpoint: str = field(default_factory=lambda: _env("ADAPTION_ENDPOINT"))
    adaption_api_key: str = field(default_factory=lambda: _env("ADAPTION_API_KEY"))
    # Set → ADAPTION_ENDPOINT is an OpenAI-compatible base URL (e.g. https://api.together.xyz/v1)
    # and this is the fine-tuned model's id. Empty → ADAPTION_ENDPOINT takes {"features": …} directly.
    adaption_model: str = field(default_factory=lambda: _env("ADAPTION_MODEL"))
    adaption_timeout_s: float = field(default_factory=lambda: float(_env("ADAPTION_TIMEOUT_S", "4")))
    alert_threshold: float = field(default_factory=lambda: float(_env("ALERT_THRESHOLD", "6.0")))
    alert_sustain_s: float = field(default_factory=lambda: float(_env("ALERT_SUSTAIN_S", "20")))
    # Empty = off. Set (e.g. 4.5) → a smoothed score at/above it alerts at once, no 20 s wait.
    alert_instant_at: Optional[float] = field(default_factory=lambda: float(v) if (v := _env("ALERT_INSTANT_AT")) else None)
    alert_cooldown_s: float = field(default_factory=lambda: float(_env("ALERT_COOLDOWN_S", "300")))
    ntfy_topic: str = field(default_factory=lambda: _env("NTFY_TOPIC"))
    ntfy_server: str = field(default_factory=lambda: _env("NTFY_SERVER", "https://ntfy.sh"))
    ntfy_token: str = field(default_factory=lambda: _env("NTFY_TOKEN"))
    dashboard_url: str = field(default_factory=lambda: _env("DASHBOARD_URL"))
    cors_origins: list[str] = field(default_factory=lambda: [o.strip() for o in _env("CORS_ORIGINS", "*").split(",") if o.strip()])
    audio_dir: Path = (DATA_DIR / "audio_cache") if ON_VERCEL else BACKEND_DIR / "audio_cache"


settings = Settings()
