"""Phone push for alerts via ntfy (https://ntfy.sh), so a nurse is told even with the dashboard closed.

Off unless NTFY_TOPIC is set. The nurse installs the free ntfy app and subscribes to the
same topic. Only the alert TEXT is sent (bed, score, cues, suggested check): never video,
audio or raw signals. Use a long random topic name: anyone who knows a topic on the public
server can read it. For real patient data, self-host ntfy and set NTFY_SERVER.

Fire-and-forget: a failure is logged and never affects the alert itself.
"""
from __future__ import annotations

import logging
from typing import Optional

import httpx

from .config import settings

log = logging.getLogger("silentsignal.push")
PUSH_TIMEOUT_S = 6.0


def enabled() -> bool:
    return bool(settings.ntfy_topic)


def push_request(bed_id: str, score: float, text: str) -> tuple[str, dict[str, str], bytes]:
    """URL, headers and body for one alert. Header values must stay ASCII (HTTP/1.1)."""
    url = f"{settings.ntfy_server.rstrip('/')}/{settings.ntfy_topic}"
    headers = {
        "Title": f"SilentSignal - Bed {bed_id}: likely pain {round(score)}/10",
        "Priority": "urgent",  # max: bypasses Do Not Disturb if the nurse allows it in the app
        "Tags": "rotating_light",
    }
    if settings.dashboard_url:
        headers["Click"] = f"{settings.dashboard_url.rstrip('/')}/#/bed/{bed_id}"
    if settings.ntfy_token:
        headers["Authorization"] = f"Bearer {settings.ntfy_token}"
    body = f"{text}\n\nDecision support, not a diagnosis. Please check the patient.".encode("utf-8")
    return url, headers, body


async def push_alert(bed_id: str, score: float, text: str, *, transport: Optional[httpx.AsyncBaseTransport] = None) -> bool:
    """Send one push. Returns True if the push server accepted it. Never raises."""
    if not enabled():
        return False
    url, headers, body = push_request(bed_id, score, text)
    try:
        async with httpx.AsyncClient(timeout=PUSH_TIMEOUT_S, transport=transport) as client:
            r = await client.post(url, headers=headers, content=body)
            r.raise_for_status()
        return True
    except Exception as exc:
        log.warning("Phone push failed (%s); the dashboard alert is unaffected", type(exc).__name__)
        return False
