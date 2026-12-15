"""POST /signals — the only ingest path from bedside devices (numbers + cue text only)."""
from __future__ import annotations

import time

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from sqlalchemy.orm import Session

from ..alerting import alert_dict, create_alert, enrich_alert
from ..db import get_session
from ..fusion import SIGNALS, Sample, SignalReading, step
from ..models import SignalSample
from ..push import push_alert
from ..runtime import hub, runtime
from ..schemas import SignalsIn, SignalsOut

router = APIRouter(tags=["signals"])


def to_sample(p: SignalsIn, ts: float) -> Sample:
    face = SignalReading(p.face.score, tuple(p.face.cues)) if p.face else None
    voice = SignalReading(p.voice.score, (), p.voice.label) if p.voice else None
    motion = SignalReading(p.motion.score, tuple(p.motion.cues)) if p.motion else None
    return Sample(ts=ts, face=face, voice=voice, motion=motion)


def features_of(p: SignalsIn) -> dict[str, float]:
    """Flat numeric feature vector for the model adapter (never pixels/audio)."""
    f: dict[str, float] = {}
    for name in SIGNALS:
        r = getattr(p, name)
        if r is not None and r.score is not None:
            f[f"{name}_score"] = r.score
        for k, v in ((getattr(r, "features", None) or {}) if r else {}).items():
            f[f"{name}.{k}"] = v
    return f


@router.post("/signals", response_model=SignalsOut)
async def post_signals(p: SignalsIn, background: BackgroundTasks, s: Session = Depends(get_session)) -> SignalsOut:
    rt = runtime.get(s, p.bed_id)
    if rt is None:
        raise HTTPException(404, f"unknown bed {p.bed_id}")
    ts = p.ts if p.ts and abs(p.ts - time.time()) < 3600 else time.time()
    sample = to_sample(p, ts)
    raw = {n: (r.score if (r := sample.reading(n)) else None) for n in SIGNALS}
    rt.recent.append((ts, raw))

    if rt.calibration is not None:
        for n, v in raw.items():
            if v is not None:
                rt.calibration[n].append(v)

    result = step(rt.state, rt.config, rt.baselines, sample, alerts_enabled=not rt.calibrating)
    cues = {
        "face": list(p.face.cues) if p.face else [],
        "face_reason": p.face.reason if p.face else None,
        "voice": p.voice.label if p.voice else None,
        "motion": list(p.motion.cues) if p.motion else [],
        "active": [c.as_dict() for c in result.active_cues],
    }
    s.add(SignalSample(
        bed_id=p.bed_id, ts=ts,
        face_score=raw["face"], voice_score=raw["voice"], motion_score=raw["motion"],
        voice_label=p.voice.label if p.voice else None,
        fused_score=result.score, painad_total=result.painad.total,
        cues=cues, quality=p.quality.model_dump(),
    ))
    s.commit()

    alert_id = None
    if result.alert is not None:
        window_start = ts - max(rt.config.sustain_s, 20.0) - 10.0
        alert = await create_alert(s, p.bed_id, result.alert, features_of(p), rt.episode_levels(window_start))
        alert_id = alert.id
        await hub.broadcast({"type": "alert", "alert": alert_dict(alert)})
        background.add_task(push_alert, alert.bed_id, alert.score, alert.reason)  # phone, if NTFY_TOPIC is set
        background.add_task(enrich_alert, alert.id)

    msg = {
        "type": "score",
        "bed_id": p.bed_id,
        "ts": ts,
        "score": result.score,
        "raw_score": result.raw_score,
        "threshold": result.threshold,
        "above_threshold": result.above_threshold,
        "painad": result.painad.as_dict(),
        "signals": {
            "face": {"score": raw["face"], "norm": result.normalised["face"], "cues": cues["face"], "reason": cues["face_reason"]},
            "voice": {"score": raw["voice"], "norm": result.normalised["voice"], "label": cues["voice"]},
            "motion": {"score": raw["motion"], "norm": result.normalised["motion"], "cues": cues["motion"]},
        },
        "active_cues": cues["active"],
        "quality": p.quality.model_dump(),
        "calibrating": rt.calibrating,
    }
    rt.last = msg
    await hub.broadcast(msg)
    return SignalsOut(
        bed_id=p.bed_id, ts=ts, score=result.score, raw_score=result.raw_score, threshold=result.threshold,
        painad=result.painad.as_dict(), calibrating=rt.calibrating, alert_id=alert_id,
    )
