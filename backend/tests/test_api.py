"""API integration tests: ingest → fusion → alert → feedback, with all AI fallbacks."""
from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.reasons import cue_phrase, template_reason
from backend.runtime import runtime
from backend.seed import seed


@pytest.fixture()
def client():
    seed(reset=True)
    runtime.reset()
    with TestClient(app) as c:
        yield c


def payload(bed="4", ts=None, face=0.9, voice=0.8, motion=0.7):
    return {
        "bed_id": bed,
        "ts": ts,
        "face": {"score": face, "cues": ["brow lowering", "eye squeeze"]},
        "voice": {"score": voice, "label": "moaning"},
        "motion": {"score": motion, "cues": ["restless left hand"]},
        "quality": {"face_visible": True, "light_ok": True},
    }


def drive_alert(c: TestClient, bed="4") -> int:
    t0 = time.time() - 60
    alert_id = None
    for i in range(0, 30, 2):
        r = c.post("/signals", json=payload(bed, ts=t0 + i))
        assert r.status_code == 200, r.text
        alert_id = alert_id or r.json()["alert_id"]
    assert alert_id
    return alert_id


def test_beds_seeded(client):
    beds = client.get("/beds").json()
    assert [b["id"] for b in beds] == ["1", "2", "3", "4"]
    assert beds[3]["patient"]["name"] == "Mr. R"


def test_rejects_unknown_fields_so_no_media_can_be_uploaded(client):
    bad = payload()
    bad["frame"] = "data:image/jpeg;base64,AAAA"
    assert client.post("/signals", json=bad).status_code == 422
    bad = payload()
    bad["face"]["image"] = "AAAA"
    assert client.post("/signals", json=bad).status_code == 422


def test_unknown_bed_404(client):
    assert client.post("/signals", json=payload(bed="99")).status_code == 404


def test_alert_flow_with_template_reason_and_feedback(client):
    alert_id = drive_alert(client)
    alerts = client.get("/alerts", params={"status": "open"}).json()
    a = next(x for x in alerts if x["id"] == alert_id)
    assert a["reason_source"] == "template"
    assert "brow lowering + eye squeeze" in a["reason"] and "moaning" in a["reason"]
    assert set(a["reasons"]) == {"en", "ta", "hi"}
    assert a["painad"]["max"] == 6

    r = client.post(f"/alerts/{alert_id}/feedback", json={"action": "dismiss", "note": "was yawning"})
    assert r.status_code == 200
    assert r.json()["threshold_after"] == pytest.approx(6.5)
    assert client.post(f"/alerts/{alert_id}/feedback", json={"action": "confirm"}).status_code == 409

    tl = client.get("/beds/4/timeline", params={"hours": 1}).json()
    assert tl["alerts"][0]["status"] == "dismissed"
    assert tl["actions"][0]["action"] == "dismiss"
    assert len(tl["points"]) == 15


def test_gemini_upgrades_alert_and_pushes_update(client, monkeypatch):
    import json

    from backend import reasons

    reply = {"check": "check device or dressing", "en": "Bed 4: possible discomfort, brow lowering and moaning; check device or dressing.",
             "ta": "படுக்கை 4: புருவம் சுருக்குதல், முனகல்; சாதனம் அல்லது கட்டை சரிபார்க்கவும்.",
             "hi": "बेड 4: भौंहें सिकोड़ना, कराहना; उपकरण या पट्टी जाँचें."}

    async def fake(prompt, *, max_tokens, schema=None):
        return json.dumps(reply, ensure_ascii=False)

    monkeypatch.setattr(reasons, "_ask_gemini", fake)
    with client.websocket_connect("/ws/dashboard") as ws:
        alert_id = drive_alert(client)
        msg = ws.receive_json()
        while not (msg.get("type") == "alert_updated" and msg["alert"]["id"] == alert_id):
            msg = ws.receive_json()
    a = msg["alert"]
    assert a["reason_source"] == "gemini" and a["reasons"]["hi"] == reply["hi"]
    assert a["suggested_check"] == "check device or dressing"


def test_fresh_demo_reset_restores_seeded_ward(client):
    alert_id = drive_alert(client)
    client.post(f"/alerts/{alert_id}/feedback", json={"action": "dismiss"})
    client.post("/beds/2/calibrate", json={"action": "start"})
    for i in range(5):
        client.post("/signals", json=payload("2", ts=time.time() + i, face=0.1, voice=0.1, motion=0.1))
    assert client.post("/beds/2/calibrate", json={"action": "finish"}).status_code == 200

    kept = client.post("/demo/reset").json()  # default: history and learning are kept
    assert kept["cleared"] == {} and client.get("/beds/4").json()["threshold"] == pytest.approx(6.5)

    with client.websocket_connect("/ws/dashboard") as ws:
        ws.receive_json()  # initial snapshot
        r = client.post("/demo/reset", params={"fresh": "true"}).json()
        assert ws.receive_json() == {"type": "demo_reset", "time": pytest.approx(time.time(), abs=5), "fresh": True}
        snap = ws.receive_json()
    assert snap["type"] == "snapshot" and snap["alerts"] == []
    assert r["cleared"]["alerts"] >= 1 and r["cleared"]["baselines"] >= 1
    assert client.get("/beds/4").json()["threshold"] == pytest.approx(6.0)
    assert client.get("/beds/2").json()["calibrated"] is False
    assert client.get("/alerts").json() == []
    assert [b["id"] for b in client.get("/beds").json()] == ["1", "2", "3", "4"]  # patients stay


def test_audio_falls_back_to_browser(client):
    alert_id = drive_alert(client)
    assert client.post(f"/alerts/{alert_id}/audio", params={"lang": "ta"}).json()["url"] is None


def test_calibration_sets_baseline(client):
    assert client.post("/beds/2/calibrate", json={"action": "start"}).json()["calibrating"]
    t0 = time.time() - 30
    for i, f in enumerate([0.1, 0.12, 0.08, 0.11, 0.09]):
        r = client.post("/signals", json=payload("2", ts=t0 + 2 * i, face=f, voice=0.05, motion=0.1))
        assert r.json()["calibrating"] is True
    out = client.post("/beds/2/calibrate", json={"action": "finish"}).json()
    assert out["baselines"]["face"]["mean"] == pytest.approx(0.1, abs=1e-3)
    assert client.get("/beds/2").json()["calibrated"] is True


def test_shift_summary_template(client):
    drive_alert(client)
    r = client.get("/beds/4/shift-summary").json()
    assert r["source"] == "template" and "Bed 4" in r["summary"]


def test_websocket_snapshot_and_live_score(client):
    with client.websocket_connect("/ws/dashboard") as ws:
        snap = ws.receive_json()
        assert snap["type"] == "snapshot" and len(snap["beds"]) == 4
        client.post("/signals", json=payload("1", face=0.2, voice=0.1, motion=0.1))
        msg = ws.receive_json()
        assert msg["type"] == "score" and msg["bed_id"] == "1"


def test_template_reason_languages():
    cues = [{"signal": "face", "cue": "brow lowering", "seconds": 40},
            {"signal": "voice", "cue": "moaning", "seconds": 20},
            {"signal": "motion", "cue": "guarding right arm", "seconds": 30}]
    assert cue_phrase(cues) == "brow lowering for 40 s, moaning, guarding right arm"
    en, check = template_reason("4", 7.2, cues, {"face": 2})
    assert check == "check device or dressing" and "7/10" in en
    ta, _ = template_reason("4", 7.2, cues, {"face": 2}, "ta")
    assert "முனகல்" in ta
