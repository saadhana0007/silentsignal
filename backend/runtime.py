"""In-memory runtime: per-bed fusion state + the dashboard WebSocket hub.

The DB is the source of truth for baselines and learned thresholds; this layer
caches them next to the live EMA/sustain state that `fusion.step` mutates.
"""
from __future__ import annotations

import asyncio
import logging
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi import WebSocket
from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import settings
from .fusion import SIGNALS, Baseline, BedState, FusionConfig
from .models import Baseline as BaselineRow
from .models import Bed

log = logging.getLogger("silentsignal.runtime")


def default_config(threshold_offset: float = 0.0) -> FusionConfig:
    return FusionConfig(
        base_threshold=settings.alert_threshold,
        sustain_s=settings.alert_sustain_s,
        cooldown_s=settings.alert_cooldown_s,
        instant_threshold=settings.alert_instant_at,
        threshold_offset=threshold_offset,
    )


@dataclass
class BedRuntime:
    config: FusionConfig
    baselines: dict[str, Baseline]
    state: BedState = field(default_factory=BedState)
    calibration: Optional[dict[str, list[float]]] = None  # raw values while calibrating
    calibration_started: Optional[float] = None
    # (ts, {signal: raw 0..1}) for the last ~2 minutes — feeds episode levels on alerts
    recent: deque = field(default_factory=lambda: deque(maxlen=60))
    last: Optional[dict[str, Any]] = None  # last broadcast score message

    @property
    def calibrating(self) -> bool:
        return self.calibration is not None

    def episode_levels(self, since_ts: float) -> dict[str, float]:
        out: dict[str, float] = {}
        for name in SIGNALS:
            vals = [raw[name] for ts, raw in self.recent if ts >= since_ts and raw.get(name) is not None]
            if vals:
                out[name] = round(sum(vals) / len(vals), 4)
        return out


class Runtime:
    def __init__(self) -> None:
        self.beds: dict[str, BedRuntime] = {}

    def get(self, session: Session, bed_id: str) -> Optional[BedRuntime]:
        rt = self.beds.get(bed_id)
        if rt is not None:
            return rt
        bed = session.get(Bed, bed_id)
        if bed is None:
            return None
        rt = BedRuntime(config=default_config(bed.threshold_offset), baselines=load_baselines(session, bed_id))
        self.beds[bed_id] = rt
        return rt

    def reset(self) -> None:
        self.beds.clear()


def load_baselines(session: Session, bed_id: str) -> dict[str, Baseline]:
    rows = session.scalars(
        select(BaselineRow).where(BaselineRow.bed_id == bed_id).order_by(BaselineRow.ts.desc(), BaselineRow.id.desc())
    ).all()
    out: dict[str, Baseline] = {}
    for r in rows:  # newest first; keep the first seen per signal
        out.setdefault(r.signal, Baseline(mean=r.mean, std=r.std))
    return out


class Hub:
    """Fan-out of JSON messages to every connected dashboard."""

    def __init__(self) -> None:
        self.clients: set[WebSocket] = set()
        self._lock = asyncio.Lock()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        async with self._lock:
            self.clients.add(ws)

    async def disconnect(self, ws: WebSocket) -> None:
        async with self._lock:
            self.clients.discard(ws)

    async def broadcast(self, message: dict[str, Any]) -> None:
        async with self._lock:
            clients = list(self.clients)
        dead = []
        for ws in clients:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            await self.disconnect(ws)


runtime = Runtime()
hub = Hub()
