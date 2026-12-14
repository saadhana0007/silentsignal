"""Train and validate the 3-class (none / mild / strong) face pain classifier.

    python -m ml.train --synthetic                       # pipeline check, no licence needed
    python -m ml.train --unbc D:/UNBC --stride 2         # real data (licensed)
    python -m ml.train --synthetic --install             # also copy the model into the bedside app

Validation is leave-one-subject-out (LOSO): every fold holds out ALL frames of one person, so
the score measures how the model does on a face it has never seen, which is the bedside
situation. Frames of the same person are highly correlated; a random split would leak them
and inflate the result.

Class imbalance (~82 % of frames are no-pain): logistic regression uses balanced class
weights; the MLP (which has no class weights in scikit-learn) gets random oversampling of the
minority classes. Both happen INSIDE each training fold, never on the held-out person.

Reported metric: macro-F1 (the mean of the three per-class F1s), so the rare "strong" class
counts as much as "none". Accuracy would reward always answering "none".
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import confusion_matrix, f1_score
from sklearn.model_selection import LeaveOneGroupOut
from sklearn.neural_network import MLPClassifier
from sklearn.pipeline import Pipeline, make_pipeline
from sklearn.preprocessing import StandardScaler

from .data import Dataset, load_unbc, make_synthetic
from .export import export_all
from .features import CLASSES, au_proxy

ROOT = Path(__file__).resolve().parent.parent
ARTIFACTS = Path(__file__).resolve().parent / "artifacts"
FACE_MODEL = ROOT / "bedside" / "public" / "models" / "face_landmarker.task"
BEDSIDE_MODEL = ROOT / "bedside" / "public" / "models" / "pain_classifier.json"


def oversample(X: np.ndarray, y: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    """Randomly repeat minority-class rows until every class has as many rows as the largest."""
    counts = np.bincount(y, minlength=len(CLASSES))
    target = counts.max()
    idx = [np.arange(len(y))]
    for c, n in enumerate(counts):
        if 0 < n < target:
            idx.append(rng.choice(np.flatnonzero(y == c), target - n, replace=True))
    order = np.concatenate(idx)
    return X[order], y[order]


@dataclass(frozen=True)
class Candidate:
    name: str
    build: Callable[[], Pipeline]
    oversample: bool


CANDIDATES = (
    Candidate("logreg", lambda: make_pipeline(
        StandardScaler(), LogisticRegression(class_weight="balanced", max_iter=2000, C=1.0)), oversample=False),
    Candidate("mlp", lambda: make_pipeline(
        StandardScaler(), MLPClassifier(hidden_layer_sizes=(32,), alpha=1e-3, max_iter=300, early_stopping=True,
                                        random_state=0)), oversample=True),
)


def fit(c: Candidate, X: np.ndarray, y: np.ndarray, seed: int = 0) -> Pipeline:
    if c.oversample:
        X, y = oversample(X, y, np.random.default_rng(seed))
    return c.build().fit(X, y)


def _scores(y_true: np.ndarray, y_pred: np.ndarray) -> dict:
    labels = list(range(len(CLASSES)))
    per_class = f1_score(y_true, y_pred, labels=labels, average=None, zero_division=0)
    return {
        "macro_f1": round(float(np.mean(per_class)), 4),
        "f1": {CLASSES[i]: round(float(v), 4) for i, v in enumerate(per_class)},
        "confusion": confusion_matrix(y_true, y_pred, labels=labels).tolist(),  # rows = truth, cols = predicted
    }


def _proxy_thresholds(p: np.ndarray, y: np.ndarray) -> tuple[float, float]:
    """Pick the two cut points on the AU sum that maximise macro-F1 on the TRAINING frames."""
    grid = np.quantile(p, np.linspace(0.5, 0.995, 40))
    best, cuts = -1.0, (grid[0], grid[-1])
    for i, a in enumerate(grid):
        for b in grid[i + 1:]:
            f = f1_score(y, np.digitize(p, (a, b)), average="macro", labels=[0, 1, 2], zero_division=0)
            if f > best:
                best, cuts = f, (a, b)
    return cuts


def loso(ds: Dataset, log: Callable[[str], None] = print) -> dict:
    """Leave-one-subject-out CV for every candidate and both baselines. Predictions from all
    folds are pooled before scoring (per-person F1 is unstable when a person has no 'strong'
    frames); the spread across people is reported as well."""
    folds = list(LeaveOneGroupOut().split(ds.X, ds.y, ds.groups))
    pred = {c.name: np.empty_like(ds.y) for c in CANDIDATES}
    pred["baseline_majority"] = np.zeros_like(ds.y)
    pred["baseline_au_sum"] = np.empty_like(ds.y)
    proxy = au_proxy(ds.X)
    per_subject: dict[str, list[float]] = {k: [] for k in pred}
    t0 = time.time()
    for k, (tr, te) in enumerate(folds, 1):
        for c in CANDIDATES:
            pred[c.name][te] = fit(c, ds.X[tr], ds.y[tr], seed=k).predict(ds.X[te])
        pred["baseline_au_sum"][te] = np.digitize(proxy[te], _proxy_thresholds(proxy[tr], ds.y[tr]))
        for name, p in pred.items():
            per_subject[name].append(f1_score(ds.y[te], p[te], average="macro", labels=[0, 1, 2], zero_division=0))
        if k % 5 == 0 or k == len(folds):
            log(f"  fold {k}/{len(folds)} ({time.time() - t0:.0f} s)")
    out = {}
    for name, p in pred.items():
        s = _scores(ds.y, p)
        s["per_subject_macro_f1"] = {"mean": round(float(np.mean(per_subject[name])), 4),
                                     "std": round(float(np.std(per_subject[name])), 4)}
        out[name] = s
    return out


def run(ds: Dataset, out_dir: Path = ARTIFACTS, install: bool = False, log: Callable[[str], None] = print) -> dict:
    log(f"Data: {json.dumps(ds.describe())}")
    if ds.synthetic:
        log("  ! SYNTHETIC data: this checks the pipeline only. The scores say nothing about real patients.")
    log("Leave-one-subject-out cross-validation…")
    cv = loso(ds, log)
    best = max(CANDIDATES, key=lambda c: cv[c.name]["macro_f1"])
    log(f"Best: {best.name} (macro-F1 {cv[best.name]['macro_f1']}); refitting on all subjects and exporting…")
    model = fit(best, ds.X, ds.y)
    report = {
        "created": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "data": ds.describe(),
        "validation": "leave-one-subject-out, predictions pooled across folds",
        "classes": list(CLASSES),
        "cv": cv,
        "chosen": best.name,
    }
    paths = export_all(model, best.name, report, out_dir)
    if install:
        shutil.copyfile(paths["json"], BEDSIDE_MODEL)
        log(f"Installed for the bedside app: {BEDSIDE_MODEL.relative_to(ROOT)} (enable with VITE_FACE_MODEL=on)")
    shown = lambda p: str(p.relative_to(ROOT)) if p.resolve().is_relative_to(ROOT) else str(p)  # noqa: E731
    report["artifacts"] = {k: shown(Path(v).resolve()) for k, v in paths.items()}
    return report


def table(cv: dict) -> str:
    rows = ["model                 macro-F1   none    mild    strong   per-person mean±sd"]
    for name, s in cv.items():
        f = s["f1"]
        ps = s["per_subject_macro_f1"]
        rows.append(f"{name:<20}  {s['macro_f1']:.3f}    {f['none']:.3f}   {f['mild']:.3f}   {f['strong']:.3f}    "
                    f"{ps['mean']:.3f}±{ps['std']:.3f}")
    return "\n".join(rows)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--synthetic", action="store_true", help="UNBC-shaped synthetic data (pipeline check)")
    src.add_argument("--unbc", type=Path, help="root of the licensed UNBC-McMaster archive")
    p.add_argument("--stride", type=int, default=2, help="use every Nth frame (UNBC is 30 fps; neighbours are near-duplicates)")
    p.add_argument("--subjects", type=int, default=25, help="synthetic only")
    p.add_argument("--install", action="store_true", help="copy the browser model into bedside/public/models")
    p.add_argument("--out", type=Path, default=ARTIFACTS)
    a = p.parse_args()
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")

    if a.synthetic:
        ds = make_synthetic(n_subjects=a.subjects)
    else:
        print(f"Extracting blendshapes from {a.unbc} with {FACE_MODEL.name} (cached after the first run)…")
        ds = load_unbc(a.unbc, FACE_MODEL, cache=a.out / f"unbc_features_stride{a.stride}.npz", stride=a.stride,
                       progress=lambda n: print(f"  {n} frames"))
    report = run(ds, a.out, a.install)
    print("\n" + table(report["cv"]))
    print(f"\nArtifacts: {', '.join(report['artifacts'].values())}")


if __name__ == "__main__":
    main()
