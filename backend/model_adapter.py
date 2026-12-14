"""Pain-level confirmation model adapter.

Interface: confirm_pain_level(features) -> {"level": "none|mild|strong", "confidence": float}

`features` is a flat dict of NUMBERS ONLY (fused score, per-signal scores,
optional blendshape values / audio features). Images and audio never reach this
layer, so the privacy claim holds even with a remote model.
"""
from __future__ import annotations

import logging
from typing import Literal, Protocol, TypedDict

import httpx

from .config import settings

log = logging.getLogger("silentsignal.model")
Level = Literal["none", "mild", "strong"]


class PainLevel(TypedDict):
    level: Level
    confidence: float


class PainModel(Protocol):
    def confirm_pain_level(self, features: dict[str, float]) -> PainLevel: ...


def _numbers_only(features: dict[str, float]) -> dict[str, float]:
    return {k: float(v) for k, v in features.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}


class RulesModel:
    """Default: thresholds on the fused 0-10 score."""

    def confirm_pain_level(self, features: dict[str, float]) -> PainLevel:
        s = float(features.get("fused_score", 0.0))
        if s >= 7.5:
            return {"level": "strong", "confidence": round(min(1.0, 0.6 + (s - 7.5) / 6), 2)}
        if s >= 4.0:
            return {"level": "mild", "confidence": round(0.5 + (s - 4.0) / 10, 2)}
        return {"level": "none", "confidence": round(0.5 + (4.0 - s) / 10, 2)}


class AdaptionModel:
    """=== TEAM: fine-tuned Adaption model endpoint goes here ===

    Expects ADAPTION_ENDPOINT to accept POST {"features": {...}} and return
    {"level": "none|mild|strong", "confidence": 0..1}. Sends feature vectors only.
    Falls back to RulesModel on any error so alerts never stall.
    """

    def __init__(self, endpoint: str, api_key: str) -> None:
        self.endpoint, self.api_key = endpoint, api_key
        self.fallback = RulesModel()

    def confirm_pain_level(self, features: dict[str, float]) -> PainLevel:
        try:
            r = httpx.post(
                self.endpoint,
                json={"features": _numbers_only(features)},
                headers={"Authorization": f"Bearer {self.api_key}"} if self.api_key else {},
                timeout=2.0,
            )
            r.raise_for_status()
            data = r.json()
            if data.get("level") in ("none", "mild", "strong"):
                return {"level": data["level"], "confidence": float(data.get("confidence", 0.0))}
        except Exception as exc:
            log.warning("Adaption model failed (%s); using rules", type(exc).__name__)
        return self.fallback.confirm_pain_level(features)


def get_model() -> PainModel:
    if settings.adaption_endpoint:
        return AdaptionModel(settings.adaption_endpoint, settings.adaption_api_key)
    return RulesModel()
