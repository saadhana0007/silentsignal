"""Fusion engine — pure logic, no I/O, fully unit-tested.

Pipeline for every 2-second sample from a bedside device:

  1. Normalise each signal against the patient's own resting baseline
     (z = (x - mean) / max(std, floor), squashed to 0..1). Before calibration
     the bedside 0..1 score is used as-is.
  2. Weighted fusion (face 0.5, voice 0.25, motion 0.25 by default). Missing
     signals (e.g. face not visible) are dropped and the weights renormalised,
     so a hidden face does not read as "no pain". One strong sign on its own
     (a grimace, a moan) also counts: score >= 0.8 x that signal.
  3. Scale to a 0-10 discomfort score and smooth with an EMA.
  4. Partial PAINAD mapping (3 of 5 items; breathing & consolability need a nurse).
  5. Alert rule: score >= threshold sustained for `sustain_s` (dips shorter than
     `dip_grace_s` don't restart the count), with a per-bed cooldown. The cues active during the episode, with durations, are attached
     so every alert can explain itself.
  6. Learning from feedback: a dismissed alert raises the bed's threshold by 0.5
     (cap +2) and nudges the baseline toward the levels that were a false alarm.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from typing import Literal, Optional

SignalName = Literal["face", "voice", "motion"]
SIGNALS: tuple[SignalName, ...] = ("face", "voice", "motion")


# --------------------------------------------------------------------------- types
@dataclass(frozen=True)
class Baseline:
    mean: float
    std: float


@dataclass(frozen=True)
class FusionConfig:
    weights: dict[str, float] = field(default_factory=lambda: {"face": 0.5, "voice": 0.25, "motion": 0.25})
    # A single strong sign is enough on its own: score >= solo[name] * that signal. Without
    # this, a full grimace with a quiet room capped the weighted mean at 5/10, under the
    # alert line, so face-only pain could never alert. Motion alone (fidgeting) stays below it.
    solo: dict[str, float] = field(default_factory=lambda: {"face": 0.8, "voice": 0.8, "motion": 0.5})
    max_gap_s: float = 15.0  # no readings for longer than this → the next one starts a fresh episode
    dip_grace_s: float = 6.0  # a dip shorter than this (blink, turning away) doesn't restart the sustain timer
    base_threshold: float = 6.0
    threshold_offset: float = 0.0  # learned from dismissals
    dismiss_step: float = 0.5
    max_threshold_offset: float = 2.0
    sustain_s: float = 20.0
    # Optional fast path: at or above this (smoothed) score, alert at once without waiting
    # sustain_s. None = off. Cooldown still applies.
    instant_threshold: Optional[float] = None
    cooldown_s: float = 300.0
    ema_alpha: float = 0.35  # weight of the newest sample (2 s cadence → ~5 s time constant)
    std_floor: float = 0.05  # stops a very still baseline from exploding z-scores
    baseline_nudge: float = 0.25  # fraction to move baseline mean toward a false-alarm level

    @property
    def threshold(self) -> float:
        return self.base_threshold + self.threshold_offset


@dataclass(frozen=True)
class SignalReading:
    score: Optional[float]  # 0..1 from the bedside, None = not measurable right now
    cues: tuple[str, ...] = ()
    label: Optional[str] = None  # voice: quiet | moaning | crying/shouting


@dataclass(frozen=True)
class Sample:
    ts: float
    face: Optional[SignalReading] = None
    voice: Optional[SignalReading] = None
    motion: Optional[SignalReading] = None

    def reading(self, name: str) -> Optional[SignalReading]:
        return getattr(self, name)


@dataclass
class BedState:
    """Mutable per-bed runtime state. One instance per bed, owned by the service layer."""

    ema: Optional[float] = None
    above_since: Optional[float] = None
    below_since: Optional[float] = None  # start of a dip inside an episode
    last_alert_ts: Optional[float] = None
    last_ts: Optional[float] = None
    cue_since: dict[str, float] = field(default_factory=dict)  # "signal|cue" -> first ts in streak


@dataclass(frozen=True)
class Painad:
    face: int
    voice: int
    motion: int

    @property
    def total(self) -> int:
        return self.face + self.voice + self.motion

    def as_dict(self) -> dict:
        return {
            "face": self.face,
            "voice": self.voice,
            "motion": self.motion,
            "total": self.total,
            "max": 6,
            "note": f"PAINAD partial: {self.total}/6 (breathing and consolability need nurse check)",
        }


@dataclass(frozen=True)
class ActiveCue:
    signal: str
    cue: str
    seconds: float

    def as_dict(self) -> dict:
        return {"signal": self.signal, "cue": self.cue, "seconds": round(self.seconds, 1)}


@dataclass(frozen=True)
class AlertDecision:
    ts: float
    score: float
    threshold: float
    painad: Painad
    cues: tuple[ActiveCue, ...]


@dataclass(frozen=True)
class FusionResult:
    ts: float
    raw_score: Optional[float]  # 0-10 before smoothing (None if no signal at all)
    score: Optional[float]  # 0-10 EMA-smoothed
    normalised: dict[str, Optional[float]]
    painad: Painad
    active_cues: tuple[ActiveCue, ...]
    threshold: float
    above_threshold: bool
    alert: Optional[AlertDecision] = None


# --------------------------------------------------------------------------- math
def squash_z(z: float) -> float:
    """Map a z-score to 0..1. z<=0 (at/below baseline) ~0; z=2 → 0.5; z>=4 → ~0.95.

    A logistic centred at z=2 means "two standard deviations above this patient's
    own resting state" is the midpoint of concern.
    """
    return 1.0 / (1.0 + math.exp(-1.5 * (z - 2.0)))


def normalise(value: Optional[float], baseline: Optional[Baseline], std_floor: float) -> Optional[float]:
    if value is None:
        return None
    value = min(max(value, 0.0), 1.0)
    if baseline is None:
        return value
    z = (value - baseline.mean) / max(baseline.std, std_floor)
    return squash_z(z) if z > 0 else squash_z(0.0) * max(0.0, 1.0 + z)  # fades to 0 below baseline


def fuse(
    normalised: dict[str, Optional[float]], weights: dict[str, float], solo: Optional[dict[str, float]] = None
) -> Optional[float]:
    """Weighted mean over the signals that are present (weights renormalised), raised to
    `solo[k] * v` when one signal alone is strong. Returns 0..1."""
    present = {k: v for k, v in normalised.items() if v is not None and weights.get(k, 0) > 0}
    if not present:
        return None
    total_w = sum(weights[k] for k in present)
    mean = sum(weights[k] * v for k, v in present.items()) / total_w
    strongest = max(((solo or {}).get(k, 0.0) * v for k, v in present.items()), default=0.0)
    return max(mean, strongest)


def _band(x: Optional[float]) -> int:
    """0..1 → PAINAD item 0/1/2."""
    if x is None or x < 0.3:
        return 0
    return 1 if x < 0.6 else 2


def painad_partial(normalised: dict[str, Optional[float]], voice_label: Optional[str]) -> Painad:
    """Partial PAINAD (Warden et al. 2003) — 3 of the 5 items:

    - Facial expression (0 smiling/inexpressive, 1 sad/frightened/frown, 2 grimacing) ← face score
    - Negative vocalisation (0 none, 1 occasional moan, 2 repeated calling out/crying) ← voice label+score
    - Body language (0 relaxed, 1 tense/fidgeting, 2 rigid/fists/pulling away) ← motion score
    Breathing and consolability are NOT measured and must be checked by the nurse.
    """
    voice = _band(normalised.get("voice"))
    if voice_label == "crying/shouting":
        voice = 2
    elif voice_label == "moaning":
        voice = max(voice, 1)
    elif voice_label == "quiet":
        voice = min(voice, 1)
    return Painad(face=_band(normalised.get("face")), voice=voice, motion=_band(normalised.get("motion")))


# --------------------------------------------------------------------------- cues
def _current_cues(sample: Sample) -> list[tuple[str, str]]:
    cues: list[tuple[str, str]] = []
    for name in SIGNALS:
        r = sample.reading(name)
        if r is None or r.score is None:
            continue
        cues.extend((name, c) for c in r.cues)
        if name == "voice" and r.label and r.label != "quiet":
            cues.append((name, r.label))
    return cues


def _update_cue_streaks(state: BedState, sample: Sample) -> tuple[ActiveCue, ...]:
    period = (sample.ts - state.last_ts) if state.last_ts is not None else 2.0
    period = min(max(period, 0.0), 10.0)
    now_keys = {f"{s}|{c}" for s, c in _current_cues(sample)}
    state.cue_since = {k: v for k, v in state.cue_since.items() if k in now_keys}
    for k in now_keys:
        state.cue_since.setdefault(k, sample.ts)
    out = []
    for k, since in state.cue_since.items():
        sig, cue = k.split("|", 1)
        out.append(ActiveCue(signal=sig, cue=cue, seconds=sample.ts - since + period))
    order = {s: i for i, s in enumerate(SIGNALS)}
    return tuple(sorted(out, key=lambda c: (order[c.signal], -c.seconds, c.cue)))


# --------------------------------------------------------------------------- step
def step(
    state: BedState,
    config: FusionConfig,
    baselines: dict[str, Baseline],
    sample: Sample,
    *,
    alerts_enabled: bool = True,
) -> FusionResult:
    """Advance one bed by one sample. Mutates `state`; everything else is pure."""
    if state.last_ts is not None and sample.ts - state.last_ts > config.max_gap_s:
        # Monitoring stopped (device paused, app closed): what came before is a different
        # episode. Without this, a grimace minutes ago counted toward "sustained" and cue
        # durations spanned the gap ("brow lowering for 348 s").
        state.ema = state.above_since = state.below_since = None
        state.cue_since = {}
        state.last_ts = None
    normalised = {
        name: normalise(r.score if (r := sample.reading(name)) else None, baselines.get(name), config.std_floor)
        for name in SIGNALS
    }
    fused01 = fuse(normalised, config.weights, config.solo)
    raw = None if fused01 is None else round(10.0 * fused01, 3)

    if raw is not None:
        state.ema = raw if state.ema is None else config.ema_alpha * raw + (1 - config.ema_alpha) * state.ema
    score = None if raw is None else round(state.ema, 2)  # type: ignore[arg-type]

    voice = sample.voice
    painad = painad_partial(normalised, voice.label if voice and voice.score is not None else None)
    cues = _update_cue_streaks(state, sample)
    state.last_ts = sample.ts

    threshold = config.threshold
    instant = (config.instant_threshold is not None and score is not None
               and score >= config.instant_threshold + config.threshold_offset)
    above = score is not None and (score >= threshold or instant)
    alert: Optional[AlertDecision] = None
    if not above:
        # Keep the episode through a short dip; end it once below for longer than the grace.
        if state.above_since is not None:
            state.below_since = state.below_since if state.below_since is not None else sample.ts
            if sample.ts - state.below_since > config.dip_grace_s:
                state.above_since = state.below_since = None
    else:
        state.below_since = None
        if state.above_since is None:
            state.above_since = sample.ts
        sustained = sample.ts - state.above_since >= config.sustain_s
        if config.instant_threshold is not None and score >= config.instant_threshold + config.threshold_offset:  # type: ignore[operator]
            sustained = True
        cooled = state.last_alert_ts is None or sample.ts - state.last_alert_ts >= config.cooldown_s
        if alerts_enabled and sustained and cooled:
            state.last_alert_ts = sample.ts
            alert = AlertDecision(ts=sample.ts, score=score, threshold=threshold, painad=painad, cues=cues)  # type: ignore[arg-type]

    return FusionResult(
        ts=sample.ts,
        raw_score=raw,
        score=score,
        normalised=normalised,
        painad=painad,
        active_cues=cues,
        threshold=threshold,
        above_threshold=above,
        alert=alert,
    )


# --------------------------------------------------------------------------- baseline & feedback
def compute_baseline(values: list[float], std_floor: float = 0.05) -> Optional[Baseline]:
    """Mean/std of a calibration window. Needs >= 3 samples."""
    vals = [v for v in values if v is not None]
    if len(vals) < 3:
        return None
    mean = sum(vals) / len(vals)
    var = sum((v - mean) ** 2 for v in vals) / (len(vals) - 1)
    return Baseline(mean=mean, std=max(math.sqrt(var), std_floor))


def apply_feedback(
    config: FusionConfig,
    baselines: dict[str, Baseline],
    action: Literal["confirm", "dismiss"],
    episode_levels: Optional[dict[str, float]] = None,
) -> tuple[FusionConfig, dict[str, Baseline]]:
    """Learn from a nurse's decision.

    confirm → nothing changes (the system was right).
    dismiss → raise this bed's threshold by `dismiss_step` (capped), and nudge each
              existing baseline mean a fraction toward the raw level seen during the
              false alarm, so this patient's "normal" expression is better learned.
    """
    if action == "confirm":
        return config, dict(baselines)
    new_offset = min(config.threshold_offset + config.dismiss_step, config.max_threshold_offset)
    new_cfg = replace(config, threshold_offset=new_offset)
    new_base = dict(baselines)
    for name, level in (episode_levels or {}).items():
        b = baselines.get(name)
        if b is None or level is None or level <= b.mean:
            continue
        new_base[name] = Baseline(mean=b.mean + config.baseline_nudge * (level - b.mean), std=b.std)
    return new_cfg, new_base
