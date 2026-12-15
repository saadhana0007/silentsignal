"""Pain-level confirmation model adapter.

Interface: confirm_pain_level(features) -> {"level": "none|mild|strong", "confidence": float}

`features` is a flat dict of NUMBERS ONLY (fused score, per-signal scores, the face
action-unit averages, audio/motion summary numbers). Images and audio never reach this
layer, so the privacy claim holds even with a remote model.

Three implementations:
- RulesModel: thresholds on the fused score (default, offline).
- AdaptionModel, JSON mode: ADAPTION_ENDPOINT takes POST {"features": …}, returns {"level", "confidence"}.
- AdaptionModel, chat mode (ADAPTION_MODEL set): a language model fine-tuned on Adaption,
  served on an OpenAI-compatible endpoint (e.g. Together). It sees `prompt_for(features)`,
  the same text `ml/adaption_dataset.py` trains it on, and answers one line of JSON.
Any failure or timeout falls back to RulesModel, so alerts never stall.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Literal, Optional, Protocol, TypedDict

import httpx

from .config import settings

log = logging.getLogger("silentsignal.model")
Level = Literal["none", "mild", "strong"]
LEVELS = ("none", "mild", "strong")


class PainLevel(TypedDict):
    level: Level
    confidence: float


class PainModel(Protocol):
    def confirm_pain_level(self, features: dict[str, float]) -> PainLevel: ...


def _numbers_only(features: dict[str, float]) -> dict[str, float]:
    return {k: float(v) for k, v in features.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}


# ------------------------------------------------------------------ prompt shared with training
SYSTEM_PROMPT = (
    "You are SilentSignal's pain-level checker. You get numeric readings from a bedside phone that "
    "watches a non-verbal patient: face action units (PSPI pain units au4 brow lowering, au6/au7 "
    "eye tightening, au9/au10 nose wrinkle / upper lip raise, au43 eyes shut; smile and jawOpen are "
    "look-alikes), voice summary numbers and body-movement numbers, all 0-1 unless a unit is given, "
    "plus the fused pain score out of 10. Decide whether the patient shows no pain, mild pain or "
    "strong pain. This is decision support, not a diagnosis. Answer with one line of JSON only: "
    '{"level": "none|mild|strong", "confidence": 0.0-1.0}'
)

# Order and grouping of the numbers in the prompt; anything else is listed after, sorted.
_GROUPS = {
    "face": ["face_score", "face.au4", "face.au6", "face.au7", "face.au9", "face.au10", "face.au43",
             "face.smile", "face.jawOpen", "face.mouthStretch", "face.visible_fraction"],
    "voice": ["voice_score", "voice.moan_frac", "voice.shout_frac", "voice.peak_db", "voice.floor_db",
              "voice.centroid_hz", "voice.zcr", "voice.sustained_s"],
    "motion": ["motion_score", "motion.left_activity", "motion.right_activity", "motion.body_speed",
               "motion.visible_fraction"],
}


def _fmt(v: float) -> str:
    return f"{v:.0f}" if abs(v) >= 100 else f"{v:.2f}"


def prompt_for(features: dict[str, float]) -> str:
    """Numbers → compact text. Missing signals say 'not available' so the model learns that case."""
    f = _numbers_only(features)
    used: set[str] = set()
    lines = []
    for group, keys in _GROUPS.items():
        parts = [f"{k.split('.', 1)[-1].replace(f'{group}_', '')}={_fmt(f[k])}" for k in keys if k in f]
        used.update(k for k in keys if k in f)
        lines.append(f"{group}: " + (" ".join(parts) if parts else "not available"))
    extra = sorted(k for k in f if k not in used and k != "fused_score")
    if extra:
        lines.append("other: " + " ".join(f"{k}={_fmt(f[k])}" for k in extra))
    if "fused_score" in f:
        lines.append(f"fused_score={f['fused_score']:.1f}/10")
    return "\n".join(lines)


def parse_answer(text: str) -> Optional[PainLevel]:
    """Pull {"level", "confidence"} out of a model reply; tolerant of code fences or extra words."""
    m = re.search(r"\{.*?\}", text or "", re.S)
    if not m:
        return None
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError:
        return None
    level = str(data.get("level", "")).strip().lower()
    if level not in LEVELS:
        return None
    try:
        conf = float(data.get("confidence", 0.5))
    except (TypeError, ValueError):
        conf = 0.5
    return {"level": level, "confidence": round(min(1.0, max(0.0, conf)), 2)}  # type: ignore[typeddict-item]


# ------------------------------------------------------------------ implementations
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
    """=== TEAM: the fine-tuned Adaption model ===

    Chat mode (model given): POST {endpoint}/chat/completions with SYSTEM_PROMPT + prompt_for(features).
    JSON mode (no model): POST {endpoint} with {"features": {...}}, expecting {"level", "confidence"}.
    Sends numbers only. Falls back to RulesModel on any error so alerts never stall.
    """

    def __init__(self, endpoint: str, api_key: str, model: str = "", timeout_s: float = 4.0) -> None:
        self.endpoint, self.api_key, self.model, self.timeout_s = endpoint.rstrip("/"), api_key, model, timeout_s
        self.fallback = RulesModel()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}

    def _ask_chat(self, features: dict[str, float]) -> Optional[PainLevel]:
        return self._ask_chat_text(prompt_for(features))

    def _ask_chat_text(self, user_text: str) -> Optional[PainLevel]:
        url = self.endpoint if self.endpoint.endswith("/chat/completions") else f"{self.endpoint}/chat/completions"
        r = httpx.post(url, headers=self._headers(), timeout=self.timeout_s, json={
            "model": self.model,
            "messages": [{"role": "system", "content": SYSTEM_PROMPT},
                         {"role": "user", "content": user_text}],
            "temperature": 0,
            "max_tokens": 40,
        })
        r.raise_for_status()
        return parse_answer(r.json()["choices"][0]["message"]["content"])

    def _ask_json(self, features: dict[str, float]) -> Optional[PainLevel]:
        r = httpx.post(self.endpoint, json={"features": _numbers_only(features)}, headers=self._headers(),
                       timeout=self.timeout_s)
        r.raise_for_status()
        data = r.json()
        if data.get("level") in LEVELS:
            return {"level": data["level"], "confidence": float(data.get("confidence", 0.0))}
        return None

    def confirm_pain_level(self, features: dict[str, float]) -> PainLevel:
        try:
            answer = self._ask_chat(features) if self.model else self._ask_json(features)
            if answer:
                return answer
            log.warning("Adaption model gave no usable answer; using rules")
        except Exception as exc:
            log.warning("Adaption model failed (%s); using rules", type(exc).__name__)
        return self.fallback.confirm_pain_level(features)


def get_model() -> PainModel:
    if settings.adaption_endpoint:
        return AdaptionModel(settings.adaption_endpoint, settings.adaption_api_key,
                             settings.adaption_model, settings.adaption_timeout_s)
    return RulesModel()
