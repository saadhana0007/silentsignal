"""ORM tables. Timestamps are UNIX epoch seconds (float) to keep the demo simple.

Privacy: nothing here stores images or audio — only numeric scores, cue strings
and text. That is enforced at the API boundary by the Pydantic schemas.
"""
from __future__ import annotations

import time
from typing import Any, Optional

from sqlalchemy import JSON, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


class Bed(Base):
    __tablename__ = "beds"

    id: Mapped[str] = mapped_column(String(16), primary_key=True)
    ward: Mapped[str] = mapped_column(String(64), default="Ward A")
    # Learned per-bed threshold shift from dismissed alerts (0 .. +2).
    threshold_offset: Mapped[float] = mapped_column(Float, default=0.0)

    patient: Mapped[Optional["Patient"]] = relationship(back_populates="bed", uselist=False)


class Patient(Base):
    """Fictional demo patients only — no real identifying data anywhere."""

    __tablename__ = "patients"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bed_id: Mapped[str] = mapped_column(ForeignKey("beds.id"), unique=True)
    display_name: Mapped[str] = mapped_column(String(64))
    age: Mapped[int] = mapped_column(Integer)
    condition: Mapped[str] = mapped_column(String(128))
    notes: Mapped[str] = mapped_column(Text, default="")

    bed: Mapped[Bed] = relationship(back_populates="patient")


class SignalSample(Base):
    __tablename__ = "signal_samples"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bed_id: Mapped[str] = mapped_column(ForeignKey("beds.id"), index=True)
    ts: Mapped[float] = mapped_column(Float, index=True)
    face_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    voice_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    voice_label: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    motion_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    fused_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)  # 0-10, EMA-smoothed
    painad_total: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)  # 0-6 partial
    cues: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    quality: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)


class Alert(Base):
    __tablename__ = "alerts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bed_id: Mapped[str] = mapped_column(ForeignKey("beds.id"), index=True)
    ts: Mapped[float] = mapped_column(Float, default=time.time, index=True)
    score: Mapped[float] = mapped_column(Float)
    threshold: Mapped[float] = mapped_column(Float)
    painad: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    cues: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)  # [{signal, cue, seconds}]
    # Mean raw 0-1 level per signal over the episode — used to nudge the baseline on dismiss.
    episode_levels: Mapped[dict[str, float]] = mapped_column(JSON, default=dict)
    reason: Mapped[str] = mapped_column(Text, default="")  # English reason (primary)
    reasons: Mapped[dict[str, str]] = mapped_column(JSON, default=dict)  # lang -> sentence
    reason_source: Mapped[str] = mapped_column(String(16), default="template")  # template | gemini
    suggested_check: Mapped[str] = mapped_column(String(64), default="")
    audio: Mapped[dict[str, Optional[str]]] = mapped_column(JSON, default=dict)  # lang -> /audio/x.mp3
    level: Mapped[str] = mapped_column(String(16), default="mild")  # model adapter: none|mild|strong
    level_confidence: Mapped[float] = mapped_column(Float, default=0.0)
    status: Mapped[str] = mapped_column(String(16), default="open", index=True)  # open|confirmed|dismissed


class Feedback(Base):
    __tablename__ = "feedback"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    alert_id: Mapped[int] = mapped_column(ForeignKey("alerts.id"), index=True)
    bed_id: Mapped[str] = mapped_column(ForeignKey("beds.id"), index=True)
    ts: Mapped[float] = mapped_column(Float, default=time.time)
    action: Mapped[str] = mapped_column(String(16))  # confirm | dismiss
    note: Mapped[str] = mapped_column(Text, default="")
    threshold_offset_after: Mapped[float] = mapped_column(Float, default=0.0)


class Baseline(Base):
    """Per-patient resting baseline for one signal (latest row wins)."""

    __tablename__ = "baselines"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bed_id: Mapped[str] = mapped_column(ForeignKey("beds.id"), index=True)
    signal: Mapped[str] = mapped_column(String(16))  # face | voice | motion
    mean: Mapped[float] = mapped_column(Float)
    std: Mapped[float] = mapped_column(Float)
    n: Mapped[int] = mapped_column(Integer, default=0)
    ts: Mapped[float] = mapped_column(Float, default=time.time)
    source: Mapped[str] = mapped_column(String(16), default="calibration")  # calibration | feedback
