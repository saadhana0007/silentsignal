"""Alerts: list, nurse feedback (confirm/dismiss → learning), per-language reason & audio."""
from __future__ import annotations

import asyncio
import time
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..alerting import alert_dict
from ..db import get_session
from ..fusion import apply_feedback
from ..models import Alert, Baseline, Bed, Feedback
from ..reasons import Lang
from ..runtime import hub, runtime
from ..schemas import FeedbackIn
from ..tts import synthesize

router = APIRouter(tags=["alerts"])

# ------------------------------------------------------------------ who speaks an alert
# Every dashboard with sound on (laptop tabs on localhost and on the Wi-Fi address count as
# different sites, plus phones) used to speak each alert at the same time. Each asks here
# first; exactly one is told to speak. The ward keeps one "announcer" dashboard: it gets every
# alert, and another dashboard takes over only if the announcer hasn't claimed an alert
# within ANNOUNCER_GRACE_S (closed, asleep, or sound off). In memory only.
ANNOUNCER_GRACE_S = 3.0
ANNOUNCER_IDLE_S = 600.0  # an announcer silent this long is forgotten
_claims: dict[int, str] = {}  # alert id -> client that speaks it
_announcer: dict[str, float | str] = {}  # {"client": id, "seen": ts}


def _grant(alert_id: int, client: str) -> bool:
    _claims[alert_id] = client
    _announcer.update(client=client, seen=time.time())
    if len(_claims) > 500:
        for k in sorted(_claims)[:250]:
            _claims.pop(k, None)
    return True


@router.post("/alerts/{alert_id}/announce")
async def announce(alert_id: int, client: str = Query(..., min_length=4, max_length=64)) -> dict:
    """Should this dashboard (`client`, random per page load) speak this alert? Only one does."""
    deadline = time.monotonic() + ANNOUNCER_GRACE_S
    while True:
        owner = _claims.get(alert_id)
        if owner is not None:
            if owner == client:
                _announcer.update(client=client, seen=time.time())
            return {"alert_id": alert_id, "speak": owner == client}
        current = _announcer.get("client")
        stale = time.time() - float(_announcer.get("seen", 0.0)) > ANNOUNCER_IDLE_S
        if current in (None, client) or stale or time.monotonic() >= deadline:
            return {"alert_id": alert_id, "speak": _grant(alert_id, client)}
        await asyncio.sleep(0.2)  # give the usual announcer a moment to claim it


@router.get("/alerts")
def list_alerts(status: Optional[str] = Query(None, pattern="^(open|confirmed|dismissed)$"),
                bed_id: Optional[str] = None, limit: int = Query(50, ge=1, le=500),
                s: Session = Depends(get_session)) -> list[dict]:
    q = select(Alert).order_by(Alert.ts.desc()).limit(limit)
    if status:
        q = q.where(Alert.status == status)
    if bed_id:
        q = q.where(Alert.bed_id == bed_id)
    return [alert_dict(a) for a in s.scalars(q).all()]


def _alert_or_404(s: Session, alert_id: int) -> Alert:
    a = s.get(Alert, alert_id)
    if a is None:
        raise HTTPException(404, f"unknown alert {alert_id}")
    return a


@router.post("/alerts/{alert_id}/feedback")
async def feedback(alert_id: int, body: FeedbackIn, s: Session = Depends(get_session)) -> dict:
    alert = _alert_or_404(s, alert_id)
    if alert.status != "open":
        raise HTTPException(409, f"alert already {alert.status}")
    rt = runtime.get(s, alert.bed_id)
    bed = s.get(Bed, alert.bed_id)
    assert rt is not None and bed is not None

    before = rt.config.threshold
    new_cfg, new_base = apply_feedback(rt.config, rt.baselines, body.action, alert.episode_levels)
    # Persist anything the nurse's decision changed (all logged for audit).
    for name, b in new_base.items():
        if rt.baselines.get(name) != b:
            s.add(Baseline(bed_id=bed.id, signal=name, mean=b.mean, std=b.std, n=0, source="feedback"))
    rt.config, rt.baselines = new_cfg, new_base
    bed.threshold_offset = new_cfg.threshold_offset
    alert.status = "confirmed" if body.action == "confirm" else "dismissed"
    fb = Feedback(alert_id=alert.id, bed_id=bed.id, ts=time.time(), action=body.action, note=body.note,
                  threshold_offset_after=new_cfg.threshold_offset)
    s.add(fb)
    s.commit()
    s.refresh(alert)

    result = {
        "alert": alert_dict(alert),
        "feedback": {"id": fb.id, "ts": fb.ts, "action": fb.action, "note": fb.note},
        "threshold_before": before,
        "threshold_after": new_cfg.threshold,
    }
    await hub.broadcast({"type": "feedback", **result})
    return result


@router.get("/alerts/{alert_id}/reason")
def reason(alert_id: int, lang: Lang = "en", s: Session = Depends(get_session)) -> dict:
    a = _alert_or_404(s, alert_id)
    return {"alert_id": a.id, "lang": lang, "reason": a.reasons.get(lang, a.reason), "source": a.reason_source}


@router.post("/alerts/{alert_id}/audio")
async def audio(alert_id: int, lang: Lang = "en", s: Session = Depends(get_session)) -> dict:
    """ElevenLabs audio for the reason in `lang`; url=None means use browser speechSynthesis."""
    a = _alert_or_404(s, alert_id)
    if a.audio.get(lang):
        return {"alert_id": a.id, "lang": lang, "url": a.audio[lang]}
    url = await synthesize(a.reasons.get(lang, a.reason))
    if url:
        a.audio = {**a.audio, lang: url}
        s.commit()
    return {"alert_id": a.id, "lang": lang, "url": url}
