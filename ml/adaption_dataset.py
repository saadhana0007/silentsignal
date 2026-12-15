"""Build the chat fine-tuning dataset for the Adaption pain-level model.

    python -m ml.adaption_dataset                      # → ml/artifacts/adaption/{train,val}.jsonl
    python -m ml.adaption_dataset --n 4000 --seed 3

Each example is one 10-second bedside window, written in EXACTLY the text the live server
sends the model (`backend.model_adapter.prompt_for`), with the answer the model should give:

    {"messages": [{"role": "system", ...}, {"role": "user", "content": "face: score=0.62 au4=0.71 ..."},
                  {"role": "assistant", "content": "{\"level\": \"strong\", \"confidence\": 0.9}"}]}

That is the OpenAI / Together chat format, which Adaption's fine-tuning takes.

!! SYNTHETIC DATA. Windows are generated from scenarios (calm, asleep, smiling, talking, eating,
coughing, fidgeting, mild pain, strong pain, face hidden, ...) with each patient's own resting
face and expressiveness. A model trained on this learns the scenarios we wrote, not real patients:
it shows the pipeline end to end and how look-alikes (smiles, talking, coughs) should be told
apart. Real accuracy needs real labelled data (e.g. UNBC-McMaster, or nurse-labelled windows).
"""
from __future__ import annotations

import argparse
import json
import random
from collections import Counter
from pathlib import Path

from backend.fusion import FusionConfig, fuse
from backend.model_adapter import SYSTEM_PROMPT, prompt_for

OUT = Path(__file__).resolve().parent / "artifacts" / "adaption"
_CFG = FusionConfig()

# scenario: (label, confidence, weight in the mix)
SCENARIOS: dict[str, tuple[str, float, float]] = {
    "calm": ("none", 0.95, 14),
    "asleep": ("none", 0.95, 8),
    "smiling": ("none", 0.85, 8),
    "talking": ("none", 0.85, 8),
    "eating": ("none", 0.85, 5),
    "coughing": ("none", 0.75, 5),
    "fidgeting": ("none", 0.75, 6),
    "concentrating": ("none", 0.8, 5),
    "mild_pain": ("mild", 0.75, 14),
    "mild_pain_quiet": ("mild", 0.7, 6),
    "strong_pain": ("strong", 0.9, 12),
    "strong_pain_hidden_face": ("strong", 0.7, 5),
    "moaning_only": ("mild", 0.65, 4),
}


def _c(x: float) -> float:
    return round(min(1.0, max(0.0, x)), 2)


def _face_score(a: dict[str, float]) -> float:
    """Mirror of bedside/src/scoring/face.ts (weights, FACE_FULL_SUM 0.5, smile suppression 0.9)."""
    s = 0.3 * a["au4"] + 0.25 * max(a["au6"], a["au7"]) + 0.2 * max(a["au9"], a["au10"]) + 0.25 * a["au43"]
    return _c(s / 0.5 * (1 - 0.9 * a["smile"]))


def window(scenario: str, rng: random.Random) -> dict[str, float]:
    rest = rng.uniform(0.0, 0.15)  # this patient's resting face
    ex = rng.uniform(0.6, 1.3)  # how expressive they are
    n = lambda s=0.05: rng.gauss(0, s)  # noqa: E731

    def face(pain: float, smile: float = 0.0, jaw: float = 0.0, eyes_shut: float = 0.0, brow: float = 0.0):
        p = pain * ex
        a = {
            "au4": _c(rest + 0.85 * p + brow + n()), "au6": _c(rest + 0.7 * p + 0.6 * smile + n()),
            "au7": _c(rest + 0.75 * p + 0.3 * smile + n()), "au9": _c(rest / 2 + 0.5 * p + n()),
            "au10": _c(rest / 2 + 0.55 * p + 0.3 * smile + n()), "au43": _c(eyes_shut + (0.4 * p if p > 0.6 else 0) + n(0.03)),
            "smile": _c(smile + n(0.03)), "jawOpen": _c(jaw + 0.2 * p + n()), "mouthStretch": _c(0.4 * p + n()),
            "visible_fraction": _c(rng.uniform(0.85, 1.0)),
        }
        return a

    def voice(moan: float = 0.0, shout: float = 0.0, talk: float = 0.0):
        floor = rng.uniform(-62, -48)
        peak = floor + 6 + 30 * max(moan, shout, talk * 0.8) + n(2)
        return {
            "voice_score": _c(max(moan, shout) + n(0.04)), "voice.moan_frac": _c(moan + n(0.05)),
            "voice.shout_frac": _c(shout + n(0.03)), "voice.peak_db": round(min(-3.0, peak), 1),
            "voice.floor_db": round(floor, 1),
            "voice.centroid_hz": round(rng.uniform(250, 600) if moan > talk else rng.uniform(900, 2200)),
            "voice.zcr": _c(0.04 + 0.12 * talk + 0.15 * shout + n(0.02)),
            "voice.sustained_s": round(max(0.0, 8 * moan + rng.uniform(0, 1.5)), 1),
        }

    def motion(level: float):
        left, right = _c(level + n(0.1)), _c(level * rng.uniform(0.3, 1.2) + n(0.1))
        return {"motion_score": _c(max(left, right) * 0.9 + n(0.03)), "motion.left_activity": left,
                "motion.right_activity": right, "motion.body_speed": _c(level * 0.6 + n(0.05)),
                "motion.visible_fraction": _c(rng.uniform(0.8, 1.0))}

    u = rng.uniform
    spec = {
        "calm": lambda: (face(0), voice(), motion(u(0, 0.1))),
        "asleep": lambda: (face(0, eyes_shut=u(0.6, 0.95)), voice(), motion(u(0, 0.05))),
        "smiling": lambda: (face(0, smile=u(0.5, 0.95)), voice(talk=u(0, 0.4)), motion(u(0, 0.2))),
        "talking": lambda: (face(0, jaw=u(0.3, 0.7)), voice(talk=u(0.5, 1.0)), motion(u(0, 0.25))),
        "eating": lambda: (face(0.05, jaw=u(0.4, 0.8)), voice(talk=u(0, 0.2)), motion(u(0.2, 0.45))),
        "coughing": lambda: (face(u(0.1, 0.3), eyes_shut=u(0, 0.3)), voice(shout=u(0.2, 0.45)), motion(u(0.2, 0.5))),
        "fidgeting": lambda: (face(0), voice(), motion(u(0.5, 0.9))),
        "concentrating": lambda: (face(0, brow=u(0.25, 0.45)), voice(), motion(u(0, 0.1))),
        "mild_pain": lambda: (face(u(0.3, 0.55)), voice(moan=u(0, 0.4)), motion(u(0.1, 0.45))),
        "mild_pain_quiet": lambda: (face(u(0.35, 0.6)), voice(), motion(u(0, 0.15))),
        "strong_pain": lambda: (face(u(0.65, 1.0), eyes_shut=u(0, 0.5)), voice(moan=u(0.4, 1.0), shout=u(0, 0.4)),
                                motion(u(0.3, 0.9))),
        "strong_pain_hidden_face": lambda: (None, voice(moan=u(0.6, 1.0), shout=u(0, 0.5)), motion(u(0.5, 0.95))),
        "moaning_only": lambda: (face(u(0.05, 0.2)), voice(moan=u(0.5, 0.85)), motion(u(0, 0.2))),
    }
    f, v, m = spec[scenario]()
    out: dict[str, float] = {}
    if f is not None:
        out["face_score"] = _face_score(f)
        out.update({f"face.{k}": val for k, val in f.items()})
    out.update(v)
    out.update(m)
    fused = fuse({"face": out.get("face_score"), "voice": out["voice_score"], "motion": out["motion_score"]},
                 _CFG.weights, _CFG.solo)
    out["fused_score"] = round(10 * (fused or 0.0) + rng.gauss(0, 0.3), 1)
    out["fused_score"] = min(10.0, max(0.0, out["fused_score"]))
    return out


def example(scenario: str, rng: random.Random) -> dict:
    level, conf = SCENARIOS[scenario][:2]
    answer = json.dumps({"level": level, "confidence": round(min(0.99, max(0.5, conf + rng.gauss(0, 0.04))), 2)})
    return {"messages": [{"role": "system", "content": SYSTEM_PROMPT},
                         {"role": "user", "content": prompt_for(window(scenario, rng))},
                         {"role": "assistant", "content": answer}]}


def build(n: int = 3000, val_fraction: float = 0.1, seed: int = 0) -> tuple[list[dict], list[dict], Counter]:
    rng = random.Random(seed)
    names = list(SCENARIOS)
    weights = [SCENARIOS[s][2] for s in names]
    picks = rng.choices(names, weights=weights, k=n)
    rows = [example(s, rng) for s in picks]
    n_val = max(1, int(n * val_fraction))
    labels = Counter(json.loads(r["messages"][2]["content"])["level"] for r in rows)
    return rows[n_val:], rows[:n_val], labels


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--n", type=int, default=3000, help="total examples (10%% go to val)")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--out", type=Path, default=OUT)
    a = p.parse_args()
    train, val, labels = build(a.n, seed=a.seed)
    a.out.mkdir(parents=True, exist_ok=True)
    for name, rows in (("train", train), ("val", val)):
        with open(a.out / f"{name}.jsonl", "w", encoding="utf-8") as fh:
            fh.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    print(f"wrote {len(train)} train + {len(val)} val examples to {a.out}")
    print("labels:", dict(labels))


if __name__ == "__main__":
    main()
