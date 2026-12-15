"""Unit tests for the pure fusion engine."""
from __future__ import annotations

import math

import pytest

from backend.fusion import (
    Baseline,
    BedState,
    FusionConfig,
    Sample,
    SignalReading,
    apply_feedback,
    compute_baseline,
    fuse,
    normalise,
    painad_partial,
    squash_z,
    step,
)

CFG = FusionConfig(ema_alpha=1.0)  # no smoothing → easy arithmetic


def s(ts: float, face=None, voice=None, motion=None, *, fc=(), vl="quiet", mc=()) -> Sample:
    return Sample(
        ts=ts,
        face=SignalReading(face, tuple(fc)) if face is not None or fc else SignalReading(None),
        voice=SignalReading(voice, (), vl) if voice is not None else None,
        motion=SignalReading(motion, tuple(mc)) if motion is not None else None,
    )


def run(samples, cfg=CFG, baselines=None, state=None, **kw):
    state = state or BedState()
    return state, [step(state, cfg, baselines or {}, x, **kw) for x in samples]


# --------------------------------------------------------------------------- baseline / normalise
class TestBaseline:
    def test_compute_baseline_mean_std(self):
        b = compute_baseline([0.1, 0.2, 0.3])
        assert b is not None
        assert b.mean == pytest.approx(0.2)
        assert b.std == pytest.approx(0.1)

    def test_compute_baseline_needs_three_samples(self):
        assert compute_baseline([0.1, 0.2]) is None

    def test_std_floor_applied(self):
        b = compute_baseline([0.2, 0.2, 0.2], std_floor=0.05)
        assert b is not None and b.std == 0.05

    def test_without_baseline_raw_score_used(self):
        assert normalise(0.42, None, 0.05) == 0.42

    def test_with_baseline_uses_z_score(self):
        b = Baseline(mean=0.2, std=0.1)
        assert normalise(0.4, b, 0.05) == pytest.approx(squash_z(2.0))  # z = 2 → 0.5
        assert normalise(0.4, b, 0.05) == pytest.approx(0.5)

    def test_std_floor_prevents_explosion(self):
        b = Baseline(mean=0.2, std=0.0001)
        # z uses max(std, floor) = 0.05 → z = 1 instead of 1000
        assert normalise(0.25, b, 0.05) == pytest.approx(squash_z(1.0))

    def test_below_baseline_is_near_zero(self):
        b = Baseline(mean=0.5, std=0.1)
        assert normalise(0.1, b, 0.05) == 0.0
        assert normalise(0.5, b, 0.05) < 0.06

    def test_same_raw_score_differs_by_patient_baseline(self):
        calm, expressive = Baseline(0.05, 0.05), Baseline(0.4, 0.1)
        assert normalise(0.5, calm, 0.05) > 0.9
        assert normalise(0.5, expressive, 0.05) < 0.3

    def test_squash_monotonic(self):
        vals = [squash_z(z) for z in (-1, 0, 1, 2, 3, 4, 6)]
        assert vals == sorted(vals) and vals[-1] < 1.0


# --------------------------------------------------------------------------- fusion / missing signals
class TestFusion:
    W = {"face": 0.5, "voice": 0.25, "motion": 0.25}

    def test_weighted_mean(self):
        assert fuse({"face": 1.0, "voice": 0.0, "motion": 0.0}, self.W) == pytest.approx(0.5)

    def test_one_strong_signal_lifts_the_mean(self):
        solo = {"face": 0.8, "voice": 0.8, "motion": 0.5}
        assert fuse({"face": 1.0, "voice": 0.0, "motion": 0.0}, self.W, solo) == pytest.approx(0.8)
        assert fuse({"face": 0.6, "voice": 0.6, "motion": 0.6}, self.W, solo) == pytest.approx(0.6)  # mean wins

    def test_missing_signal_renormalises(self):
        # face missing → voice & motion share weight equally
        assert fuse({"face": None, "voice": 0.8, "motion": 0.4}, self.W) == pytest.approx(0.6)

    def test_only_face(self):
        assert fuse({"face": 0.7, "voice": None, "motion": None}, self.W) == pytest.approx(0.7)

    def test_all_missing_is_none_not_zero(self):
        assert fuse({"face": None, "voice": None, "motion": None}, self.W) is None

    def test_step_score_scale_0_to_10(self):
        _, [r] = run([s(0, face=0.6, voice=0.6, motion=0.6)])
        assert r.score == pytest.approx(6.0)

    def test_face_not_visible_does_not_read_as_zero(self):
        _, [r] = run([s(0, face=None, voice=0.8, motion=0.8)])
        assert r.score == pytest.approx(8.0)
        assert r.normalised["face"] is None

    def test_no_signals_gives_none_score(self):
        _, [r] = run([Sample(ts=0)])
        assert r.score is None and r.alert is None

    def test_ema_smoothing(self):
        cfg = FusionConfig(ema_alpha=0.5)
        _, rs = run([s(0, face=0.0), s(2, face=1.0)], cfg=cfg)
        assert rs[0].score == 0.0
        assert rs[1].score == pytest.approx(5.0)


# --------------------------------------------------------------------------- PAINAD
class TestPainad:
    def test_bands(self):
        p = painad_partial({"face": 0.1, "voice": 0.45, "motion": 0.9}, None)
        assert (p.face, p.voice, p.motion, p.total) == (0, 1, 2, 3)

    def test_voice_label_drives_vocalisation(self):
        assert painad_partial({"voice": 0.1}, "moaning").voice == 1
        assert painad_partial({"voice": 0.1}, "crying/shouting").voice == 2
        assert painad_partial({"voice": 0.9}, "quiet").voice == 1  # loud but not distress-like

    def test_note_is_honest_about_unmeasured_items(self):
        d = painad_partial({"face": 0.9}, None).as_dict()
        assert d["max"] == 6
        assert "breathing and consolability need nurse check" in d["note"]


# --------------------------------------------------------------------------- sustained threshold
class TestSustainedThreshold:
    def test_short_spike_does_not_alert(self):
        samples = [s(t, face=0.9) for t in range(0, 18, 2)] + [s(18, face=0.1)]
        _, rs = run(samples)
        assert all(r.alert is None for r in rs)

    def test_alert_after_20s_sustained(self):
        samples = [s(t, face=0.9, fc=["brow lowering"]) for t in range(0, 24, 2)]
        _, rs = run(samples)
        fired = [r for r in rs if r.alert]
        assert len(fired) == 1
        assert fired[0].ts == 20  # first sample at which ts - above_since >= 20

    def test_long_dip_resets_sustain_timer(self):
        samples = ([s(t, face=0.9) for t in range(0, 16, 2)] + [s(t, face=0.1) for t in range(16, 26, 2)]
                   + [s(t, face=0.9) for t in range(26, 42, 2)])
        _, rs = run(samples)
        assert all(r.alert is None for r in rs)

    def test_brief_dip_does_not_restart_the_count(self):
        # a blink or a moment turning away mid-grimace
        samples = [s(t, face=0.9) for t in range(0, 16, 2)] + [s(16, face=0.1)] + [s(t, face=0.9) for t in range(18, 24, 2)]
        _, rs = run(samples)
        assert [r.ts for r in rs if r.alert] == [20]

    def test_no_alert_while_currently_below(self):
        samples = [s(t, face=0.9) for t in range(0, 20, 2)] + [s(20, face=0.1), s(22, face=0.1)]
        _, rs = run(samples)
        assert all(r.alert is None for r in rs)

    def test_instant_level_alerts_without_waiting(self):
        cfg = FusionConfig(base_threshold=4.0, instant_threshold=4.5)
        st = BedState()
        rs = [step(st, cfg, {}, s(t, face=f)) for t, f in [(0, 0.1), (2, 1.0), (4, 1.0), (6, 1.0)]]
        fired = [r for r in rs if r.alert]
        assert len(fired) == 1 and fired[0].score >= 4.5 and fired[0].ts < 20

    def test_instant_level_off_by_default_and_respects_cooldown(self):
        st = BedState()
        rs = [step(st, FusionConfig(base_threshold=4.0), {}, s(t, face=1.0)) for t in range(0, 12, 2)]
        assert not any(r.alert for r in rs)  # no instant level → still waits 20 s
        cfg = FusionConfig(base_threshold=4.0, instant_threshold=4.5)
        st = BedState()
        rs = [step(st, cfg, {}, s(t, face=1.0)) for t in range(0, 60, 2)]
        assert sum(1 for r in rs if r.alert) == 1  # cooldown still applies

    def test_instant_level_moves_with_dismissals(self):
        cfg = FusionConfig(base_threshold=4.0, instant_threshold=4.5, threshold_offset=2.0)
        rs = [step(BedState(), cfg, {}, s(0, face=0.55))]  # ~5.5: over 4.5 but under 6.5
        assert not rs[0].alert

    def test_gap_in_readings_starts_a_fresh_episode(self):
        # 16 s of pain, monitoring stops for 5 min, then pain again: the clock and cue
        # durations must restart, not carry the old episode across the gap.
        before = [s(t, face=0.9, fc=["brow lowering"]) for t in range(0, 18, 2)]
        after = [s(t, face=0.9, fc=["brow lowering"]) for t in range(318, 340, 2)]
        _, rs = run(before + after)
        fired = [r for r in rs if r.alert]
        assert [r.ts for r in fired] == [338]  # 20 s after monitoring resumed, not at once
        assert fired[0].alert.cues[0].seconds == pytest.approx(22.0)

    def test_grimace_alone_alerts_in_a_quiet_still_room(self):
        # Real-camera case: strong face, voice quiet (0) and motion still (0) are all present.
        samples = [s(t, face=0.85, fc=["brow lowering"], voice=0.0, motion=0.0) for t in range(0, 24, 2)]
        _, rs = run(samples)
        assert rs[-1].score == pytest.approx(6.8)
        assert any(r.alert for r in rs)

    def test_moaning_alone_alerts(self):
        samples = [s(t, face=0.0, voice=0.9, vl="moaning", motion=0.0) for t in range(0, 24, 2)]
        _, rs = run(samples)
        assert any(r.alert for r in rs)

    def test_fidgeting_alone_does_not_alert(self):
        samples = [s(t, face=0.0, voice=0.0, motion=1.0, mc=["restless right hand"]) for t in range(0, 40, 2)]
        _, rs = run(samples)
        assert not any(r.alert for r in rs) and rs[-1].score == pytest.approx(5.0)

    def test_threshold_inclusive(self):
        samples = [s(t, face=0.6) for t in range(0, 22, 2)]  # exactly 6.0
        _, rs = run(samples)
        assert any(r.alert for r in rs)

    def test_alerts_disabled_during_calibration(self):
        samples = [s(t, face=0.9) for t in range(0, 40, 2)]
        _, rs = run(samples, alerts_enabled=False)
        assert all(r.alert is None for r in rs)

    def test_alert_carries_cues_with_durations(self):
        samples = [s(t, face=0.9, fc=["brow lowering", "eye squeeze"], voice=0.8, vl="moaning",
                     motion=0.7, mc=["restless left hand"]) for t in range(0, 42, 2)]
        cfg = FusionConfig(ema_alpha=1.0, sustain_s=40)
        _, rs = run(samples, cfg=cfg)
        alert = next(r.alert for r in rs if r.alert)
        cues = {c.cue: c for c in alert.cues}
        assert set(cues) == {"brow lowering", "eye squeeze", "moaning", "restless left hand"}
        assert cues["brow lowering"].seconds == pytest.approx(42.0)
        assert cues["moaning"].signal == "voice"
        assert alert.cues[0].signal == "face"  # ordered face → voice → motion

    def test_cue_streak_resets_when_cue_disappears(self):
        samples = [s(0, face=0.5, fc=["eye squeeze"]), s(2, face=0.5), s(4, face=0.5, fc=["eye squeeze"])]
        _, rs = run(samples)
        assert rs[-1].active_cues[0].seconds == pytest.approx(2.0)


# --------------------------------------------------------------------------- cooldown
class TestCooldown:
    def test_no_second_alert_within_cooldown(self):
        cfg = FusionConfig(ema_alpha=1.0, cooldown_s=300)
        samples = [s(t, face=0.9) for t in range(0, 200, 2)]
        _, rs = run(samples, cfg=cfg)
        assert sum(1 for r in rs if r.alert) == 1

    def test_alert_again_after_cooldown(self):
        cfg = FusionConfig(ema_alpha=1.0, cooldown_s=60)
        samples = [s(t, face=0.9) for t in range(0, 130, 2)]
        _, rs = run(samples, cfg=cfg)
        times = [r.ts for r in rs if r.alert]
        assert times == [20, 80]

    def test_cooldown_is_per_bed(self):
        a, b = BedState(), BedState()
        samples = [s(t, face=0.9) for t in range(0, 24, 2)]
        ra = [step(a, CFG, {}, x) for x in samples]
        rb = [step(b, CFG, {}, x) for x in samples]
        assert any(r.alert for r in ra) and any(r.alert for r in rb)


# --------------------------------------------------------------------------- feedback learning
class TestFeedback:
    def test_confirm_keeps_threshold(self):
        cfg, base = apply_feedback(FusionConfig(), {"face": Baseline(0.1, 0.05)}, "confirm", {"face": 0.7})
        assert cfg.threshold == 6.0
        assert base["face"] == Baseline(0.1, 0.05)

    def test_dismiss_raises_threshold_by_half(self):
        cfg, _ = apply_feedback(FusionConfig(), {}, "dismiss")
        assert cfg.threshold == pytest.approx(6.5)

    def test_dismiss_capped_at_plus_two(self):
        cfg = FusionConfig()
        for _ in range(10):
            cfg, _ = apply_feedback(cfg, {}, "dismiss")
        assert cfg.threshold_offset == 2.0 and cfg.threshold == 8.0

    def test_dismiss_nudges_baseline_toward_episode(self):
        _, base = apply_feedback(FusionConfig(), {"face": Baseline(0.1, 0.05)}, "dismiss", {"face": 0.5})
        assert base["face"].mean == pytest.approx(0.1 + 0.25 * 0.4)
        assert base["face"].std == 0.05

    def test_dismiss_never_lowers_baseline(self):
        _, base = apply_feedback(FusionConfig(), {"face": Baseline(0.3, 0.05)}, "dismiss", {"face": 0.1})
        assert base["face"].mean == 0.3

    def test_raised_threshold_suppresses_marginal_alert(self):
        samples = [s(t, face=0.62) for t in range(0, 30, 2)]
        _, before = run(samples)
        cfg, _ = apply_feedback(CFG, {}, "dismiss")
        _, after = run(samples, cfg=cfg)
        assert any(r.alert for r in before) and not any(r.alert for r in after)
        assert not math.isnan(after[-1].threshold) and after[-1].threshold == 6.5
