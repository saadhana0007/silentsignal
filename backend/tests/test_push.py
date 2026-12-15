"""Phone push (ntfy): off by default, correct request when on, never breaks an alert."""
from __future__ import annotations

import asyncio
import dataclasses

import httpx

from backend import push
from backend.config import settings


def _on(monkeypatch, **kw):
    monkeypatch.setattr(push, "settings", dataclasses.replace(settings, ntfy_topic="ward-a-test-7f3k", **kw))


def test_off_without_a_topic():
    assert not push.enabled()
    assert asyncio.run(push.push_alert("4", 7.2, "Bed 4: likely pain")) is False


def test_sends_urgent_push_with_reason_and_link(monkeypatch):
    _on(monkeypatch, dashboard_url="http://192.168.1.12:5173/", ntfy_token="tk_abc")
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.update(url=str(req.url), headers=dict(req.headers), body=req.content.decode())
        return httpx.Response(200, json={"id": "x"})

    ok = asyncio.run(push.push_alert("4", 7.2, "Bed 4: frowning and squeezed eyes for 40 s, moaning. Suggested check: reposition.",
                                     transport=httpx.MockTransport(handler)))
    assert ok
    assert seen["url"] == "https://ntfy.sh/ward-a-test-7f3k"
    h = seen["headers"]
    assert h["title"] == "SilentSignal - Bed 4: likely pain 7/10"
    assert h["priority"] == "urgent"
    assert h["click"] == "http://192.168.1.12:5173/#/bed/4"
    assert h["authorization"] == "Bearer tk_abc"
    assert "Suggested check: reposition." in seen["body"] and "not a diagnosis" in seen["body"]


def test_tamil_text_goes_in_the_body_not_headers(monkeypatch):
    _on(monkeypatch)
    url, headers, body = push.push_request("2", 6.0, "படுக்கை 2: வலி இருக்கலாம்")
    assert all(v.isascii() for v in headers.values())
    assert "படுக்கை" in body.decode("utf-8")


def test_server_down_is_logged_not_raised(monkeypatch):
    _on(monkeypatch)

    def boom(req):
        raise httpx.ConnectError("no network")

    assert asyncio.run(push.push_alert("1", 8, "x", transport=httpx.MockTransport(boom))) is False
    assert asyncio.run(push.push_alert("1", 8, "x", transport=httpx.MockTransport(lambda r: httpx.Response(500)))) is False
