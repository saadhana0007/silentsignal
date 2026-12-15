"""Only one dashboard speaks each alert; ElevenLabs is called once per text even when asked in parallel."""
from __future__ import annotations

import asyncio
import time

import pytest

from backend import tts
from backend.routes import alerts as alerts_route


@pytest.fixture(autouse=True)
def fresh_announcer(monkeypatch):
    monkeypatch.setattr(alerts_route, "_claims", {})
    monkeypatch.setattr(alerts_route, "_announcer", {})
    monkeypatch.setattr(alerts_route, "ANNOUNCER_GRACE_S", 0.4)


def ask(alert_id: int, client: str) -> bool:
    return asyncio.run(alerts_route.announce(alert_id, client))["speak"]


def test_first_dashboard_speaks_the_rest_stay_quiet():
    assert ask(1, "laptop") is True
    assert ask(1, "phone") is False
    assert ask(1, "laptop") is True  # asking again is fine


def test_announcer_keeps_speaking_later_alerts():
    assert ask(1, "laptop")
    t0 = time.monotonic()
    # the phone asks first this time: it waits for the usual announcer, which claims meanwhile
    async def race():
        phone = asyncio.create_task(alerts_route.announce(2, "phone"))
        await asyncio.sleep(0.1)
        laptop = await alerts_route.announce(2, "laptop")
        return (await phone)["speak"], laptop["speak"]

    phone, laptop = asyncio.run(race())
    assert (phone, laptop) == (False, True) and time.monotonic() - t0 < 1


def test_another_dashboard_takes_over_when_the_announcer_is_gone():
    assert ask(1, "laptop")
    assert ask(2, "phone") is True  # laptop never claimed alert 2 within the grace
    assert ask(3, "phone") is True  # and the phone is now the announcer


@pytest.fixture()
def eleven(monkeypatch, tmp_path):
    from dataclasses import replace
    monkeypatch.setattr(tts, "settings", replace(tts.settings, elevenlabs_api_key="k", elevenlabs_voice_id="v",
                                                 audio_dir=tmp_path))
    calls: list[int] = []

    class Resp:
        def __init__(self, status: int) -> None:
            self.status_code, self.content = status, b"ID3fake"

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(self.status_code)

    class Client:
        statuses: list[int] = []

        def __init__(self, *a, **k) -> None: ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False

        async def post(self, *a, **k):
            calls.append(1)
            await asyncio.sleep(0.05)
            return Resp(Client.statuses.pop(0) if Client.statuses else 200)

    monkeypatch.setattr(tts.httpx, "AsyncClient", Client)
    real_sleep = asyncio.sleep
    monkeypatch.setattr(tts.asyncio, "sleep", lambda s: real_sleep(min(s, 0.05)))  # skip the retry pause
    return calls, Client


def test_parallel_requests_make_one_elevenlabs_call(eleven):
    calls, _ = eleven

    async def many():
        return await asyncio.gather(*(tts.synthesize("Bed 1: likely pain") for _ in range(3)))

    urls = asyncio.run(many())
    assert len(set(urls)) == 1 and urls[0].startswith("/audio/") and len(calls) == 1


def test_busy_elevenlabs_is_retried_once(eleven):
    calls, client = eleven
    client.statuses = [429, 200]
    assert asyncio.run(tts.synthesize("Bed 2: likely pain")) is not None and len(calls) == 2
    client.statuses = [429, 429]
    assert asyncio.run(tts.synthesize("Bed 3: likely pain")) is None  # still busy → browser voice
