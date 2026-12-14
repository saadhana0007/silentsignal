"""Replay a scripted scenario into POST /signals so the dashboard demos with no camera.

    python -m backend.demo_replay                       # night-shift story once
    python -m backend.demo_replay --loop --auto-feedback
    python -m backend.demo_replay --speed 2 --api http://192.168.1.20:8000

Timestamps are real wall-clock time, so the 20 s sustain rule and cooldown behave
exactly as they would with a live bedside device. Before each run the in-memory
fusion state is reset (POST /demo/reset) so the alert can fire again on rehearsal.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import sys
import time
from pathlib import Path
from typing import Any, Optional

import httpx

from .config import ROOT_DIR

DEFAULT_SCENARIO = ROOT_DIR / "demo" / "scenario_night_shift.json"


def _lerp(a: float, b: float, f: float) -> float:
    return a + (b - a) * f


def _clip(x: float) -> float:
    return round(min(1.0, max(0.0, x)), 3)


def frame_at(keyframes: list[dict], t: float) -> dict:
    """Scores are linearly interpolated between keyframes; cues/labels come from the last keyframe passed."""
    prev = keyframes[0]
    nxt = keyframes[-1]
    for k in keyframes:
        if k["t"] <= t:
            prev = k
        if k["t"] > t:
            nxt = k
            break
    else:
        nxt = prev
    f = 0.0 if nxt["t"] == prev["t"] else (t - prev["t"]) / (nxt["t"] - prev["t"])
    return {
        "note": prev.get("note", ""),
        "face": {"score": _lerp(prev["face"]["score"], nxt["face"]["score"], f), "cues": prev["face"]["cues"]},
        "voice": {"score": _lerp(prev["voice"]["score"], nxt["voice"]["score"], f), "label": prev["voice"]["label"]},
        "motion": {"score": _lerp(prev["motion"]["score"], nxt["motion"]["score"], f), "cues": prev["motion"]["cues"]},
    }


def clock_label(sc: dict, t: float) -> str:
    h0, m0 = map(int, sc["clock"]["start"].split(":"))
    h1, m1 = map(int, sc["clock"]["end"].split(":"))
    start, end = h0 * 60 + m0, h1 * 60 + m1
    mins = start + (end - start) * t / sc["duration_s"]
    return f"{int(mins // 60) % 24:02d}:{int(mins % 60):02d}"


def focus_payload(sc: dict, bed: str, t: float, rng: random.Random) -> dict[str, Any]:
    fr = frame_at(sc["keyframes"], t)
    n = sc.get("noise", 0.0)
    return {
        "bed_id": bed,
        "ts": time.time(),
        "face": {"score": _clip(fr["face"]["score"] + rng.uniform(-n, n)), "cues": fr["face"]["cues"]},
        "voice": {"score": _clip(fr["voice"]["score"] + rng.uniform(-n, n)), "label": fr["voice"]["label"]},
        "motion": {"score": _clip(fr["motion"]["score"] + rng.uniform(-n, n)), "cues": fr["motion"]["cues"]},
        "quality": {"face_visible": True, "light_ok": False},  # night: dim light
    }


def background_payload(bed: str, cfg: dict, tick: int, n: float, rng: random.Random) -> dict[str, Any]:
    every = cfg.get("face_visible_every")
    hidden = bool(every) and tick % every == 0
    face = ({"score": None, "cues": [], "reason": "face not visible"} if hidden
            else {"score": _clip(cfg["face"] + rng.uniform(-n, n)), "cues": cfg.get("face_cues", [])})
    return {
        "bed_id": bed,
        "ts": time.time(),
        "face": face,
        "voice": {"score": _clip(cfg["voice"] + rng.uniform(-n, n)), "label": cfg.get("voice_label", "quiet")},
        "motion": {"score": _clip(cfg["motion"] + rng.uniform(-n, n)), "cues": cfg.get("motion_cues", [])},
        "quality": {"face_visible": not hidden, "light_ok": False},
    }


async def _post(client: httpx.AsyncClient, url: str, body: dict) -> Optional[dict]:
    try:
        r = await client.post(url, json=body)
        r.raise_for_status()
        return r.json()
    except httpx.HTTPError as exc:
        print(f"  ! {url}: {exc}", file=sys.stderr)
        return None


async def auto_feedback(client: httpx.AsyncClient, api: str, bed: str, action: str, note: str) -> None:
    try:
        alerts = (await client.get(f"{api}/alerts", params={"status": "open", "bed_id": bed})).json()
    except (httpx.HTTPError, ValueError):
        return
    for a in alerts:
        await _post(client, f"{api}/alerts/{a['id']}/feedback", {"action": action, "note": note})
        print(f"  ✓ nurse {action}ed alert #{a['id']}: {note}")


async def run_once(client: httpx.AsyncClient, sc: dict, args: argparse.Namespace, rng: random.Random) -> None:
    if not args.no_reset:
        url = f"{args.api}/demo/reset" + ("?fresh=true" if args.fresh else "")
        await _post(client, url, {})
        args.fresh = False  # with --loop, only the first run wipes history
    focus = args.bed or sc["focus_bed"]
    events = {k["t"]: k["event"] for k in sc["keyframes"] if "event" in k}
    done_events: set[float] = set()
    tick_s = sc["tick_s"]
    t, tick = 0.0, 0
    while t <= sc["duration_s"]:
        started = time.monotonic()
        bodies = [focus_payload(sc, focus, t, rng)]
        if not args.focus_only:
            bodies += [background_payload(b, cfg, tick, sc.get("noise", 0.0), rng)
                       for b, cfg in sc.get("background_beds", {}).items() if b != focus]
        results = await asyncio.gather(*(_post(client, f"{args.api}/signals", b) for b in bodies))
        r = results[0]
        if r:
            flag = f"  🔔 ALERT #{r['alert_id']}" if r.get("alert_id") else ""
            score = "—" if r["score"] is None else f"{r['score']:.1f}"
            print(f"[{clock_label(sc, t)}] bed {focus} score {score}/10  PAINAD {r['painad']['total']}/6  "
                  f"{frame_at(sc['keyframes'], t)['note']}{flag}")
        for et, ev in events.items():
            if et <= t and et not in done_events:
                done_events.add(et)
                if args.auto_feedback and ev["type"] == "feedback":
                    await auto_feedback(client, args.api, focus, ev["action"], ev["note"])
                elif ev["type"] == "feedback":
                    print(f"  → cue for presenter: {ev['action']} the alert on the dashboard now")
        t += tick_s * args.speed
        tick += 1
        await asyncio.sleep(max(0.0, tick_s - (time.monotonic() - started)))


async def main(args: argparse.Namespace) -> None:
    sc = json.loads(Path(args.scenario).read_text(encoding="utf-8"))
    rng = random.Random(args.seed)
    async with httpx.AsyncClient(timeout=10) as client:
        try:
            (await client.get(f"{args.api}/health")).raise_for_status()
        except httpx.HTTPError:
            sys.exit(f"Backend not reachable at {args.api}. Start it with: uvicorn backend.main:app --port 8000")
        print(f"Replaying '{sc['name']}' → {args.api}  (speed x{args.speed}, ~{sc['duration_s'] / args.speed:.0f}s)")
        while True:
            await run_once(client, sc, args, rng)
            if not args.loop:
                break
            print("— looping —")


def cli() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--api", default="http://127.0.0.1:8000")
    p.add_argument("--scenario", default=str(DEFAULT_SCENARIO))
    p.add_argument("--bed", default=None, help="override the focus bed")
    p.add_argument("--speed", type=float, default=1.0,
                   help=">1 advances the story faster, for smoke tests only: the 20 s sustain rule runs on real "
                        "time, so the alert fires later in the story. Use 1 on stage.")
    p.add_argument("--loop", action="store_true")
    p.add_argument("--auto-feedback", action="store_true", help="confirm the alert automatically at the scripted time")
    p.add_argument("--focus-only", action="store_true", help="don't send background data for other beds")
    p.add_argument("--no-reset", action="store_true", help="keep fusion state/cooldowns from earlier runs")
    p.add_argument("--fresh", action="store_true",
                   help="also wipe readings, alerts, feedback, calibrated baselines and threshold changes "
                        "(back to the seeded ward). Use before going on stage.")
    p.add_argument("--seed", type=int, default=7)
    for stream in (sys.stdout, sys.stderr):  # Windows consoles default to cp1252
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    try:
        asyncio.run(main(p.parse_args()))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    cli()
