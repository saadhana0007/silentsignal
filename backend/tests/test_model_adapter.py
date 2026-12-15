"""Pain-level model adapter: rules default, Adaption JSON and chat modes, fallbacks."""
from __future__ import annotations

import json

import httpx
import pytest

from backend import model_adapter as ma
from ml.adaption_dataset import SCENARIOS, build, window

FEATURES = {"fused_score": 7.8, "face_score": 0.9, "face.au4": 0.6, "voice_score": 0.8, "voice.moan_frac": 0.9}


class _Resp:
    def __init__(self, data: dict, status: int = 200) -> None:
        self._data, self.status_code = data, status

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("bad", request=httpx.Request("POST", "http://x"), response=None)  # type: ignore[arg-type]

    def json(self) -> dict:
        return self._data


def _chat(content: str) -> dict:
    return {"choices": [{"message": {"content": content}}]}


def test_rules_levels():
    m = ma.RulesModel()
    assert m.confirm_pain_level({"fused_score": 8})["level"] == "strong"
    assert m.confirm_pain_level({"fused_score": 5})["level"] == "mild"
    assert m.confirm_pain_level({"fused_score": 1})["level"] == "none"


def test_prompt_is_numbers_only_and_marks_missing_signals():
    text = ma.prompt_for({**FEATURES, "note": "Mr R", "flag": True})  # type: ignore[dict-item]
    assert "Mr R" not in text and "flag" not in text
    assert text.splitlines()[0].startswith("face: score=0.90 au4=0.60")
    assert "motion: not available" in text and text.endswith("fused_score=7.8/10")


@pytest.mark.parametrize("reply,level,conf", [
    ('{"level": "strong", "confidence": 0.91}', "strong", 0.91),
    ('```json\n{"level":"Mild","confidence":"0.7"}\n```', "mild", 0.7),
    ('Answer: {"level": "none"}', "none", 0.5),
    ('{"level": "none", "confidence": 7}', "none", 1.0),
])
def test_parse_answer(reply, level, conf):
    assert ma.parse_answer(reply) == {"level": level, "confidence": conf}


@pytest.mark.parametrize("reply", ["", "no json here", '{"level": "maybe"}', "{not json}"])
def test_parse_answer_rejects_junk(reply):
    assert ma.parse_answer(reply) is None


def test_chat_mode_sends_shared_prompt(monkeypatch):
    seen: dict = {}

    def fake_post(url, json=None, headers=None, timeout=None):  # noqa: A002
        seen.update(url=url, body=json, headers=headers, timeout=timeout)
        return _Resp(_chat('{"level": "strong", "confidence": 0.88}'))

    monkeypatch.setattr(ma.httpx, "post", fake_post)
    m = ma.AdaptionModel("https://api.together.xyz/v1/", "k", model="team/silentsignal-ft", timeout_s=3)
    assert m.confirm_pain_level(FEATURES) == {"level": "strong", "confidence": 0.88}
    assert seen["url"] == "https://api.together.xyz/v1/chat/completions"
    assert seen["headers"] == {"Authorization": "Bearer k"} and seen["timeout"] == 3
    msgs = seen["body"]["messages"]
    assert seen["body"]["model"] == "team/silentsignal-ft" and seen["body"]["temperature"] == 0
    assert msgs[0]["content"] == ma.SYSTEM_PROMPT and msgs[1]["content"] == ma.prompt_for(FEATURES)


def test_json_mode_still_works(monkeypatch):
    monkeypatch.setattr(ma.httpx, "post", lambda *a, **k: _Resp({"level": "mild", "confidence": 0.6}))
    assert ma.AdaptionModel("http://m/predict", "").confirm_pain_level(FEATURES) == {"level": "mild", "confidence": 0.6}


@pytest.mark.parametrize("behaviour", ["timeout", "http_error", "junk_reply"])
def test_falls_back_to_rules(monkeypatch, behaviour):
    def fake_post(*a, **k):
        if behaviour == "timeout":
            raise httpx.ReadTimeout("slow")
        if behaviour == "http_error":
            return _Resp({}, status=503)
        return _Resp(_chat("I think the patient is fine"))

    monkeypatch.setattr(ma.httpx, "post", fake_post)
    got = ma.AdaptionModel("https://x/v1", "k", model="m").confirm_pain_level(FEATURES)
    assert got == ma.RulesModel().confirm_pain_level(FEATURES)


def test_get_model_picks_from_settings(monkeypatch):
    monkeypatch.setattr(ma, "settings", type("S", (), {"adaption_endpoint": "", "adaption_api_key": "",
                                                       "adaption_model": "", "adaption_timeout_s": 4.0})())
    assert isinstance(ma.get_model(), ma.RulesModel)
    monkeypatch.setattr(ma.settings, "adaption_endpoint", "https://x/v1", raising=False)
    monkeypatch.setattr(ma.settings, "adaption_model", "m", raising=False)
    m = ma.get_model()
    assert isinstance(m, ma.AdaptionModel) and m.model == "m"


# ------------------------------------------------------------------ training data
def test_dataset_matches_live_prompt_and_chat_format():
    train, val, labels = build(n=300, seed=1)
    assert len(train) == 270 and len(val) == 30 and set(labels) == {"none", "mild", "strong"}
    for row in train + val:
        system, user, assistant = row["messages"]
        assert [m["role"] for m in row["messages"]] == ["system", "user", "assistant"]
        assert system["content"] == ma.SYSTEM_PROMPT
        assert user["content"].startswith(("face: ", "face: not available"))
        assert ma.parse_answer(assistant["content"]) is not None
        json.dumps(row)  # serialisable


def test_dataset_is_reproducible():
    assert build(n=50, seed=4)[0] == build(n=50, seed=4)[0]


def test_every_scenario_produces_live_feature_names():
    import random
    rng = random.Random(0)
    for s in SCENARIOS:
        w = window(s, rng)
        assert "fused_score" in w and 0 <= w["fused_score"] <= 10
        assert {"voice_score", "motion_score"} <= set(w)
        assert all(k.split(".")[0] in ("face", "voice", "motion") or k.endswith("_score") for k in w)
    assert "face_score" not in window("strong_pain_hidden_face", rng)
