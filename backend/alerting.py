"""Alert creation + async enrichment (Gemini reason, ElevenLabs audio).

An alert is stored and broadcast IMMEDIATELY with template reasons in all three
languages, so the nurse is never waiting on an external API. Enrichment then
upgrades the text/audio in the background and re-broadcasts `alert_updated`.
"""
from __future__ import annotations

import asyncio
import logging

from sqlalchemy.orm import Session

from .db import SessionLocal
from .fusion import AlertDecision
from .model_adapter import get_model
from .models import Alert
from .reasons import LANGS, generate_reasons, template_reason
from .runtime import hub
from .schemas import AlertOut
from .tts import synthesize

log = logging.getLogger("silentsignal.alerting")


def alert_dict(alert: Alert) -> dict:
    return AlertOut.model_validate(alert).model_dump()


async def create_alert(session: Session, bed_id: str, decision: AlertDecision, features: dict[str, float],
                       episode_levels: dict[str, float]) -> Alert:
    cues = [c.as_dict() for c in decision.cues]
    painad = decision.painad.as_dict()
    reasons: dict[str, str] = {}
    check = ""
    for lang in LANGS:
        text, check = template_reason(bed_id, decision.score, cues, painad, lang)
        reasons[lang] = text
    level = await asyncio.to_thread(get_model().confirm_pain_level, {**features, "fused_score": decision.score})
    alert = Alert(
        bed_id=bed_id,
        ts=decision.ts,
        score=decision.score,
        threshold=decision.threshold,
        painad=painad,
        cues=cues,
        episode_levels=episode_levels,
        reason=reasons["en"],
        reasons=reasons,
        reason_source="template",
        suggested_check=check,
        audio={},
        level=level["level"],
        level_confidence=level["confidence"],
        status="open",
    )
    session.add(alert)
    session.commit()
    session.refresh(alert)
    return alert


async def enrich_alert(alert_id: int) -> None:
    """Background task: Gemini reasons for every language + English audio. Never raises."""
    try:
        with SessionLocal() as s:
            alert = s.get(Alert, alert_id)
            if alert is None:
                return
            reasons, check, sources = await generate_reasons(alert.bed_id, alert.score, alert.cues, alert.painad)
            if "gemini" in sources.values():
                alert.reasons = reasons
                alert.reason = reasons["en"]
                alert.reason_source = "gemini" if sources["en"] == "gemini" else "template"
                alert.suggested_check = check
            # English audio up front (the default); other languages are made when a nurse plays them.
            audio_en = await synthesize(alert.reasons["en"])
            alert.audio = {**alert.audio, "en": audio_en}
            s.commit()
            s.refresh(alert)
            await hub.broadcast({"type": "alert_updated", "alert": alert_dict(alert)})
    except Exception:
        log.exception("alert enrichment failed for %s (template reason stays)", alert_id)
