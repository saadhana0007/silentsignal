"""Pydantic API contracts.

The /signals payload deliberately has NO field that could carry pixels or audio:
extra fields are rejected (extra="forbid"), and cue strings are length-limited,
so a client bug can't smuggle a base64 frame into the database.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

VoiceLabel = Literal["quiet", "moaning", "crying/shouting"]
Lang = Literal["en", "ta", "hi"]

_MAX_CUE_LEN = 64
_MAX_CUES = 12


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _check_cues(cues: list[str]) -> list[str]:
    if len(cues) > _MAX_CUES:
        raise ValueError(f"at most {_MAX_CUES} cues")
    for c in cues:
        if len(c) > _MAX_CUE_LEN:
            raise ValueError("cue strings must be short human-readable labels")
    return cues


class FaceIn(_Strict):
    score: Optional[float] = Field(default=None, ge=0, le=1)
    cues: list[str] = Field(default_factory=list)
    reason: Optional[str] = Field(default=None, max_length=_MAX_CUE_LEN)  # e.g. "face not visible"
    # Optional raw blendshape summary (numbers only) for the model adapter.
    features: Optional[dict[str, float]] = None

    @field_validator("cues")
    @classmethod
    def _cues(cls, v: list[str]) -> list[str]:
        return _check_cues(v)


class VoiceIn(_Strict):
    score: Optional[float] = Field(default=None, ge=0, le=1)
    label: VoiceLabel = "quiet"
    features: Optional[dict[str, float]] = None


class MotionIn(_Strict):
    score: Optional[float] = Field(default=None, ge=0, le=1)
    cues: list[str] = Field(default_factory=list)
    features: Optional[dict[str, float]] = None  # numbers only (pose activity), for the model adapter

    @field_validator("cues")
    @classmethod
    def _cues(cls, v: list[str]) -> list[str]:
        return _check_cues(v)


class QualityIn(_Strict):
    face_visible: bool = True
    light_ok: bool = True


class SignalsIn(_Strict):
    bed_id: str = Field(max_length=16)
    ts: Optional[float] = None  # epoch seconds; server time used when absent
    face: Optional[FaceIn] = None
    voice: Optional[VoiceIn] = None
    motion: Optional[MotionIn] = None
    quality: QualityIn = Field(default_factory=QualityIn)


class FeedbackIn(_Strict):
    action: Literal["confirm", "dismiss"]
    note: str = Field(default="", max_length=500)


class CalibrateIn(_Strict):
    action: Literal["start", "finish", "cancel"]


class PainadOut(BaseModel):
    face: int
    voice: int
    motion: int
    total: int
    max: int = 6
    note: str


class CueOut(BaseModel):
    signal: str
    cue: str
    seconds: float


class SignalsOut(BaseModel):
    bed_id: str
    ts: float
    score: Optional[float]
    raw_score: Optional[float]
    threshold: float
    painad: PainadOut
    calibrating: bool
    alert_id: Optional[int] = None


class AlertOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    bed_id: str
    ts: float
    score: float
    threshold: float
    painad: dict
    cues: list[dict]
    reason: str
    reasons: dict[str, str]
    reason_source: str
    suggested_check: str
    audio: dict[str, Optional[str]]
    level: str
    level_confidence: float
    status: str
