"""Beds: ward list, timeline, calibration, shift summary."""
from __future__ import annotations

import time
from collections import Counter
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import get_session
from ..fusion import SIGNALS, compute_baseline
from ..models import Alert, Baseline, Bed, Feedback, SignalSample
from ..reasons import Lang, generate_shift_summary
from ..runtime import hub, runtime
from ..schemas import CalibrateIn

router = APIRouter(tags=["beds"])
OFFLINE_AFTER_S = 30.0


def _state(score: Optional[float], threshold: float, open_alert: bool, last_seen: Optional[float]) -> str:
    """red = an open alert; amber = score >= 4 or at the alert line but no alert yet (it must
    last before one fires, so the card doesn't claim "Alert" when none exists); green below 4;
    grey = offline."""
    if open_alert:
        return "red"
    if last_seen is None or time.time() - last_seen > OFFLINE_AFTER_S:
        return "offline"
    if score is None:
        return "unknown"
    return "amber" if score >= min(4.0, threshold) else "green"


def bed_summary(s: Session, bed: Bed) -> dict:
    rt = runtime.get(s, bed.id)
    assert rt is not None
    now = time.time()
    spark = s.execute(
        select(SignalSample.ts, SignalSample.fused_score)
        .where(SignalSample.bed_id == bed.id, SignalSample.ts >= now - 600)
        .order_by(SignalSample.ts)
    ).all()
    latest = s.scalars(
        select(SignalSample).where(SignalSample.bed_id == bed.id).order_by(SignalSample.ts.desc()).limit(1)
    ).first()
    last_alert = s.scalars(
        select(Alert).where(Alert.bed_id == bed.id).order_by(Alert.ts.desc()).limit(1)
    ).first()
    open_alerts = s.scalar(select(func.count()).select_from(Alert).where(Alert.bed_id == bed.id, Alert.status == "open")) or 0
    score = latest.fused_score if latest else None
    last_seen = latest.ts if latest else None
    p = bed.patient
    return {
        "id": bed.id,
        "ward": bed.ward,
        "patient": {"name": p.display_name, "age": p.age, "condition": p.condition, "notes": p.notes} if p else None,
        "score": score,
        "painad_total": latest.painad_total if latest else None,
        "threshold": rt.config.threshold,
        "threshold_offset": rt.config.threshold_offset,
        "state": _state(score, rt.config.threshold, open_alerts > 0, last_seen),
        "last_seen": last_seen,
        "last_alert_ts": last_alert.ts if last_alert else None,
        "open_alerts": open_alerts,
        "calibrating": rt.calibrating,
        "calibrated": bool(rt.baselines),
        "baselines": {k: {"mean": round(b.mean, 3), "std": round(b.std, 3)} for k, b in rt.baselines.items()},
        "sparkline": [{"ts": t, "score": v} for t, v in spark[-60:] if v is not None],
        "latest": rt.last,
    }


def _bed_or_404(s: Session, bed_id: str) -> Bed:
    bed = s.get(Bed, bed_id)
    if bed is None:
        raise HTTPException(404, f"unknown bed {bed_id}")
    return bed


@router.get("/beds")
def list_beds(s: Session = Depends(get_session)) -> list[dict]:
    beds = s.scalars(select(Bed).order_by(Bed.id)).all()
    return [bed_summary(s, b) for b in beds]


@router.get("/beds/{bed_id}")
def get_bed(bed_id: str, s: Session = Depends(get_session)) -> dict:
    return bed_summary(s, _bed_or_404(s, bed_id))


@router.get("/beds/{bed_id}/timeline")
def timeline(bed_id: str, hours: float = Query(8, gt=0, le=48), max_points: int = Query(720, ge=10, le=5000),
             s: Session = Depends(get_session)) -> dict:
    _bed_or_404(s, bed_id)
    since = time.time() - hours * 3600
    rows = s.scalars(
        select(SignalSample).where(SignalSample.bed_id == bed_id, SignalSample.ts >= since).order_by(SignalSample.ts)
    ).all()
    stride = max(1, len(rows) // max_points)
    points = [
        {
            "ts": r.ts, "score": r.fused_score, "face": r.face_score, "voice": r.voice_score,
            "motion": r.motion_score, "voice_label": r.voice_label, "painad": r.painad_total,
        }
        for r in rows[::stride]
    ]
    alerts = s.scalars(select(Alert).where(Alert.bed_id == bed_id, Alert.ts >= since).order_by(Alert.ts)).all()
    feedback = s.scalars(select(Feedback).where(Feedback.bed_id == bed_id, Feedback.ts >= since).order_by(Feedback.ts)).all()
    return {
        "bed_id": bed_id,
        "hours": hours,
        "points": points,
        "alerts": [{"id": a.id, "ts": a.ts, "score": a.score, "status": a.status, "reason": a.reason,
                    "cues": a.cues, "painad": a.painad} for a in alerts],
        "actions": [{"id": f.id, "alert_id": f.alert_id, "ts": f.ts, "action": f.action, "note": f.note} for f in feedback],
    }


@router.post("/beds/{bed_id}/calibrate")
async def calibrate(bed_id: str, body: CalibrateIn, s: Session = Depends(get_session)) -> dict:
    """start → collect raw scores; finish → store mean/std per signal as this patient's baseline."""
    _bed_or_404(s, bed_id)
    rt = runtime.get(s, bed_id)
    assert rt is not None
    if body.action == "start":
        rt.calibration = {n: [] for n in SIGNALS}
        rt.calibration_started = time.time()
        result = {"bed_id": bed_id, "calibrating": True, "started": rt.calibration_started}
    elif body.action == "cancel":
        rt.calibration = None
        result = {"bed_id": bed_id, "calibrating": False, "cancelled": True}
    else:
        if rt.calibration is None:
            raise HTTPException(409, "calibration was not started")
        stored: dict[str, dict] = {}
        for name, vals in rt.calibration.items():
            b = compute_baseline(vals, rt.config.std_floor)
            if b is None:
                continue
            s.add(Baseline(bed_id=bed_id, signal=name, mean=b.mean, std=b.std, n=len(vals), source="calibration"))
            rt.baselines[name] = b
            stored[name] = {"mean": round(b.mean, 4), "std": round(b.std, 4), "n": len(vals)}
        s.commit()
        rt.calibration = None
        rt.state.ema = None  # restart smoothing on the new scale
        if not stored:
            raise HTTPException(409, "not enough samples to calibrate (need >= 3 per signal)")
        result = {"bed_id": bed_id, "calibrating": False, "baselines": stored}
    await hub.broadcast({"type": "calibration", **result})
    return result


@router.get("/beds/{bed_id}/shift-summary")
async def shift_summary(bed_id: str, hours: float = Query(8, gt=0, le=24), lang: Lang = "en",
                        s: Session = Depends(get_session)) -> dict:
    bed = _bed_or_404(s, bed_id)
    since = time.time() - hours * 3600
    scores = [v for v in s.scalars(
        select(SignalSample.fused_score).where(SignalSample.bed_id == bed_id, SignalSample.ts >= since)
    ).all() if v is not None]
    alerts = s.scalars(select(Alert).where(Alert.bed_id == bed_id, Alert.ts >= since)).all()
    cue_counts: Counter[str] = Counter(c["cue"] for a in alerts for c in a.cues)
    stats = {
        "hours": hours,
        "samples": len(scores),
        "mean_score": round(sum(scores) / len(scores), 1) if scores else 0.0,
        "peak_score": round(max(scores), 1) if scores else 0.0,
        "alerts": len(alerts),
        "confirmed": sum(a.status == "confirmed" for a in alerts),
        "dismissed": sum(a.status == "dismissed" for a in alerts),
        "open": sum(a.status == "open" for a in alerts),
        "top_cues": [c for c, _ in cue_counts.most_common(4)],
        "threshold": runtime.get(s, bed_id).config.threshold,  # type: ignore[union-attr]
    }
    text, source = await generate_shift_summary(bed.id, stats, lang)  # bed number + stats only
    return {"bed_id": bed_id, "summary": text, "source": source, "stats": stats}
