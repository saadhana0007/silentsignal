"""Gemini reasons and ElevenLabs TTS with the network mocked: success paths, every fallback,
and the safety filter. No real API keys are needed (or used) by these tests."""
from __future__ import annotations

import asyncio
import dataclasses
import json

import httpx
import pytest

from backend import reasons, tts
from backend.config import settings

CUES = [
    {"signal": "face", "cue": "brow lowering", "seconds": 40.0},
    {"signal": "face", "cue": "eye squeeze", "seconds": 38.0},
    {"signal": "voice", "cue": "moaning", "seconds": 20.0},
    {"signal": "motion", "cue": "restless left hand", "seconds": 18.0},
]
PAINAD = {"face": 2, "voice": 1, "motion": 1, "total": 4}
GOOD = {
    "check": "reposition",
    "en": "Bed 4: likely pain, brow lowering and eye squeeze for 40 s with moaning; suggested check: reposition.",
    "ta": "படுக்கை 4: 40 வினாடி புருவம் சுருக்குதல், முனகல் — வலி இருக்கலாம்; நிலையை மாற்றவும்.",
    "hi": "बेड 4: 40 सेकंड भौंहें सिकोड़ना और कराहना — संभावित दर्द; करवट बदलें.",
}


def fake_gemini(monkeypatch: pytest.MonkeyPatch, reply: str | None) -> list[dict]:
    calls: list[dict] = []

    async def _ask(prompt: str, *, max_tokens: int, schema=None):
        calls.append({"prompt": prompt, "schema": schema})
        return reply

    monkeypatch.setattr(reasons, "_ask_gemini", _ask)
    return calls


def run(coro):
    return asyncio.run(coro)


# ------------------------------------------------------------------ reasons
def test_one_gemini_call_gives_all_languages_and_one_check(monkeypatch):
    calls = fake_gemini(monkeypatch, json.dumps(GOOD, ensure_ascii=False))
    texts, check, sources = run(reasons.generate_reasons("4", 7.2, CUES, PAINAD))
    assert len(calls) == 1 and calls[0]["schema"] == reasons.REASONS_SCHEMA
    assert check == "reposition"
    assert sources == {"en": "gemini", "ta": "gemini", "hi": "gemini"}
    assert texts["ta"] == GOOD["ta"]


def test_prompt_carries_cues_only_never_media_or_identity(monkeypatch):
    calls = fake_gemini(monkeypatch, None)
    run(reasons.generate_reasons("4", 7.2, CUES, PAINAD))
    facts = json.loads(calls[0]["prompt"].split("Signals: ", 1)[1])
    assert set(facts) == {"bed", "discomfort_score_0_10", "painad_partial_items", "cues"}


@pytest.mark.parametrize("reply", [None, "", "not json", "[]", json.dumps({**GOOD, "check": "give morphine"})])
def test_missing_key_failure_or_garbage_uses_templates(monkeypatch, reply):
    fake_gemini(monkeypatch, reply)
    texts, check, sources = run(reasons.generate_reasons("4", 7.2, CUES, PAINAD))
    assert set(sources.values()) == {"template"}
    assert check == reasons.suggested_check(CUES, PAINAD)
    assert texts["en"].startswith("Bed 4: likely pain 7/10")


@pytest.mark.parametrize("lang,bad", [
    ("en", "Bed 4: give paracetamol 500 mg now."),
    ("hi", "बेड 4: मॉर्फिन दें."),
    ("ta", "படுக்கை 4: பாராசிட்டமால் கொடுக்கவும்."),
    ("en", "Bed 4: diagnosis is a fracture."),
])
def test_unsafe_language_falls_back_alone(monkeypatch, lang, bad):
    fake_gemini(monkeypatch, json.dumps({**GOOD, lang: bad}, ensure_ascii=False))
    texts, check, sources = run(reasons.generate_reasons("4", 7.2, CUES, PAINAD))
    assert sources[lang] == "template"
    assert all(sources[o] == "gemini" for o in reasons.LANGS if o != lang)
    # the fallback names Gemini's check, so all three cards still agree
    assert reasons.CHECK_TEXT[check][lang] in texts[lang]


def test_real_client_is_skipped_without_key():
    assert reasons._gemini() is None  # conftest clears GEMINI_API_KEY
    assert run(reasons._ask_gemini("hi", max_tokens=10)) is None


def test_thinking_kept_off_for_flash():
    assert reasons._thinking("gemini-2.5-flash").thinking_budget == 0
    assert reasons._thinking("gemini-2.5-pro") is None


def test_shift_summary_templates_in_three_languages(monkeypatch):
    fake_gemini(monkeypatch, None)
    stats = {"hours": 8, "mean_score": 2.4, "peak_score": 7.1, "alerts": 1, "confirmed": 1, "dismissed": 0,
             "open": 0, "top_cues": ["moaning", "restless left hand"], "threshold": 6.0}
    for lang, needle in (("en", "moaning"), ("ta", "முனகல்"), ("hi", "कराहना")):
        text, src = run(reasons.generate_shift_summary("4", stats, lang))
        assert src == "template" and needle in text and "7.1/10" in text


# ------------------------------------------------------------------ tts
@pytest.fixture
def eleven(monkeypatch, tmp_path):
    seen: list[httpx.Request] = []
    status = {"code": 200}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(status["code"], content=b"ID3fake-mp3")

    real = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setattr(tts, "settings", dataclasses.replace(
        settings, elevenlabs_api_key="test-key", elevenlabs_voice_id="voice123", audio_dir=tmp_path))
    return seen, status, tmp_path


def test_tts_calls_elevenlabs_once_then_serves_cache(eleven):
    seen, _, folder = eleven
    url = run(tts.synthesize("படுக்கை 4: வலி இருக்கலாம்"))
    assert url and url.startswith("/audio/") and url.endswith(".mp3")
    assert (folder / url.split("/")[-1]).read_bytes() == b"ID3fake-mp3"
    req = seen[0]
    assert req.url.path == "/v1/text-to-speech/voice123"
    assert req.headers["xi-api-key"] == "test-key"
    assert json.loads(req.content) == {"text": "படுக்கை 4: வலி இருக்கலாம்", "model_id": "eleven_multilingual_v2"}
    assert run(tts.synthesize("படுக்கை 4: வலி இருக்கலாம்")) == url and len(seen) == 1  # cached


def test_tts_error_returns_none_for_browser_fallback(eleven):
    seen, status, folder = eleven
    status["code"] = 401
    assert run(tts.synthesize("Bed 4")) is None
    assert not list(folder.glob("*.mp3"))  # nothing half-written


def test_tts_without_key_never_calls_out():
    assert run(tts.synthesize("Bed 4")) is None
