"""SilentSignal API.  Run from the repo root:

    uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from sqlalchemy import delete, select, update

from .alerting import alert_dict
from .config import ON_VERCEL, settings
from .db import SessionLocal, init_db
from .models import Alert, Bed, Feedback, SignalSample
from .models import Baseline as BaselineRow
from .routes import alerts, beds, signals
from .routes.beds import bed_summary
from .runtime import hub, runtime
from .seed import seed

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")


def _prepare() -> None:
    settings.audio_dir.mkdir(parents=True, exist_ok=True)
    if settings.database_url.startswith("sqlite:///"):
        Path(settings.database_url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
    init_db()
    with SessionLocal() as s:
        if s.scalars(select(Bed).limit(1)).first() is None:
            seed()  # demo-proof: a fresh checkout (or a fresh Vercel instance) always has beds


@asynccontextmanager
async def lifespan(_: FastAPI):
    _prepare()
    yield


if ON_VERCEL:
    _prepare()  # don't rely on the hosting platform running the startup hook


app = FastAPI(title="SilentSignal API", version="0.1.0", lifespan=lifespan,
              description="Decision support, not a diagnosis. Video and audio stay on the bedside device.")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(signals.router)
app.include_router(beds.router)
app.include_router(alerts.router)
settings.audio_dir.mkdir(parents=True, exist_ok=True)
app.mount("/audio", StaticFiles(directory=settings.audio_dir), name="audio")


@app.get("/health")
def health() -> dict:
    return {
        "ok": True,
        "time": time.time(),
        "integrations": {
            "gemini": bool(settings.gemini_api_key),
            "elevenlabs": bool(settings.elevenlabs_api_key and settings.elevenlabs_voice_id),
            "adaption_model": bool(settings.adaption_endpoint),
        },
    }


def _snapshot() -> dict:
    with SessionLocal() as s:
        beds_ = [bed_summary(s, b) for b in s.scalars(select(Bed).order_by(Bed.id)).all()]
        open_ = [alert_dict(a) for a in s.scalars(select(Alert).where(Alert.status == "open").order_by(Alert.ts.desc())).all()]
    return {"type": "snapshot", "beds": beds_, "alerts": open_}


@app.get("/snapshot")
def snapshot() -> dict:
    """Whole-ward state (beds + open alerts). Dashboards poll this where the live socket isn't
    available (e.g. when the server is hosted on Vercel)."""
    return _snapshot()


@app.post("/demo/reset")
async def demo_reset(fresh: bool = False) -> dict:
    """Clear in-memory fusion state (EMA, sustain timers, cooldowns) so a rehearsal can alert again.

    By default learned thresholds and baselines are kept (they live in the DB). With
    `fresh=true` the ward goes back to the seeded state: readings, alerts, nurse feedback,
    calibrated baselines and threshold changes are deleted (patients and beds stay), so a
    calibration done during rehearsal can't change the stage demo."""
    cleared: dict[str, int] = {}
    if fresh:
        with SessionLocal() as s:
            for model in (Feedback, Alert, SignalSample, BaselineRow):
                cleared[model.__tablename__] = s.execute(delete(model)).rowcount or 0
            s.execute(update(Bed).values(threshold_offset=0.0))
            s.commit()
    runtime.reset()
    await hub.broadcast({"type": "demo_reset", "time": time.time(), "fresh": fresh})
    if fresh:
        await hub.broadcast(_snapshot())  # dashboards drop old alerts and traces immediately
    return {"ok": True, "fresh": fresh, "cleared": cleared}


@app.websocket("/ws/dashboard")
async def ws_dashboard(ws: WebSocket) -> None:
    await hub.connect(ws)
    try:
        await ws.send_json(_snapshot())
        while True:  # we only push; reading keeps the socket alive and notices disconnects
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_json({"type": "pong", "time": time.time()})
    except WebSocketDisconnect:
        pass
    finally:
        await hub.disconnect(ws)
