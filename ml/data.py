"""Datasets as (X, y, groups): one row per video frame, groups = subject id (for
leave-subject-out validation).

Two sources:

* UNBC-McMaster Shoulder Pain Expression Archive (licensed; not included). Expected layout,
  as distributed:
      <root>/Images/<subject>/<sequence>/<frame>.png
      <root>/Frame_Labels/PSPI/<subject>/<sequence>/<frame>_facs.txt   (one number: PSPI)
  Each image goes through the same MediaPipe FaceLandmarker model as the bedside app; the 52
  blendshape scores are cached to an .npz so extraction runs once. Pixels are never stored.

* Synthetic stand-in (no licence needed): structured like UNBC (25 subjects, sequences, ~80 %
  no-pain frames, per-person differences, smiles and talking as look-alikes). It exists ONLY
  to exercise the pipeline end to end. Its scores say nothing about real patients, and every
  model trained on it is stamped synthetic=True.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterator, Optional

import numpy as np

from .features import BLENDSHAPES, INDEX, N_FEATURES, pspi_to_class

IMAGE_EXTS = {".png", ".jpg", ".jpeg"}


@dataclass
class Dataset:
    X: np.ndarray  # (n, 52) float32 blendshape scores
    y: np.ndarray  # (n,) class index: 0 none, 1 mild, 2 strong
    groups: np.ndarray  # (n,) subject id
    pspi: np.ndarray  # (n,) raw PSPI, kept for reporting
    source: str
    synthetic: bool
    notes: dict = field(default_factory=dict)

    def __post_init__(self) -> None:
        assert self.X.shape == (len(self.y), N_FEATURES), self.X.shape
        assert len(self.groups) == len(self.y) == len(self.pspi)

    def describe(self) -> dict:
        counts = np.bincount(self.y, minlength=3)
        return {
            "source": self.source,
            "synthetic": self.synthetic,
            "frames": int(len(self.y)),
            "subjects": int(len(np.unique(self.groups))),
            "class_counts": {"none": int(counts[0]), "mild": int(counts[1]), "strong": int(counts[2])},
            "no_pain_share": round(float(counts[0] / max(1, counts.sum())), 3),
            **self.notes,
        }


# ------------------------------------------------------------------ UNBC-McMaster
def _read_pspi(path: Path) -> float:
    return float(path.read_text().split()[0])


def unbc_frames(root: Path, stride: int = 1) -> Iterator[tuple[str, Path, float]]:
    """Yields (subject, image path, PSPI) for every labelled frame (every `stride`-th)."""
    images, labels = root / "Images", root / "Frame_Labels" / "PSPI"
    if not images.is_dir() or not labels.is_dir():
        raise FileNotFoundError(
            f"{root} doesn't look like UNBC-McMaster: expected {images} and {labels}. See ml/README.md."
        )
    for subject_dir in sorted(p for p in images.iterdir() if p.is_dir()):
        for seq_dir in sorted(p for p in subject_dir.iterdir() if p.is_dir()):
            frames = sorted(p for p in seq_dir.iterdir() if p.suffix.lower() in IMAGE_EXTS)
            for img in frames[::stride]:
                label = labels / subject_dir.name / seq_dir.name / f"{img.stem}_facs.txt"
                if label.exists():
                    yield subject_dir.name, img, _read_pspi(label)


def mediapipe_extractor(model_path: Path) -> Callable[[Path], Optional[np.ndarray]]:
    """Image → 52 blendshapes with the bedside app's own FaceLandmarker model (None = no face)."""
    import mediapipe as mp  # heavy; only needed for real-data extraction
    from mediapipe.tasks.python import BaseOptions, vision

    opts = vision.FaceLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(model_path)), output_face_blendshapes=True, num_faces=1,
    )
    landmarker = vision.FaceLandmarker.create_from_options(opts)

    def extract(img: Path) -> Optional[np.ndarray]:
        result = landmarker.detect(mp.Image.create_from_file(str(img)))
        if not result.face_blendshapes:
            return None
        scores = {c.category_name: c.score for c in result.face_blendshapes[0]}
        return np.array([scores[n] for n in BLENDSHAPES], dtype=np.float32)

    return extract


def load_unbc(root: Path, model_path: Path, cache: Optional[Path] = None, stride: int = 1,
              extract: Optional[Callable[[Path], Optional[np.ndarray]]] = None,
              progress: Callable[[int], None] = lambda n: None) -> Dataset:
    root = Path(root)
    if cache and Path(cache).exists():
        z = np.load(cache, allow_pickle=False)
        return Dataset(z["X"], z["y"], z["groups"], z["pspi"], "unbc-mcmaster", False,
                       {"stride": int(z["stride"]), "no_face_frames": int(z["no_face"])})
    extract = extract or mediapipe_extractor(model_path)
    X, groups, pspi = [], [], []
    no_face = 0
    for n, (subject, img, score) in enumerate(unbc_frames(root, stride), 1):
        v = extract(img)
        if v is None:
            no_face += 1  # skipped, and counted: never treated as "no pain"
        else:
            X.append(v)
            groups.append(subject)
            pspi.append(score)
        if n % 500 == 0:
            progress(n)
    if not X:
        raise ValueError(f"No usable frames found under {root}.")
    ds = Dataset(np.stack(X), pspi_to_class(np.array(pspi)), np.array(groups), np.array(pspi, dtype=np.float32),
                 "unbc-mcmaster", False, {"stride": stride, "no_face_frames": no_face})
    if cache:
        Path(cache).parent.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(cache, X=ds.X, y=ds.y, groups=ds.groups, pspi=ds.pspi, stride=stride, no_face=no_face)
    return ds


# ------------------------------------------------------------------ synthetic stand-in
def make_synthetic(n_subjects: int = 25, seqs_per_subject: int = 8, seq_len: int = 120, seed: int = 0) -> Dataset:
    """UNBC-shaped synthetic data. Pain raises the PSPI action units' blendshapes in proportion
    to a latent PSPI, scaled by each person's expressiveness; smiles (cheek/eye squint + mouth
    smile) and talking (jaw) are added as pain look-alikes with PSPI 0."""
    rng = np.random.default_rng(seed)
    rows, groups, pspis = [], [], []
    pain_units = {
        "browDown": 0.075, "cheekSquint": 0.06, "eyeSquint": 0.07, "noseSneer": 0.05, "mouthUpperUp": 0.045,
    }
    for s in range(n_subjects):
        subject = f"S{s:03d}"
        resting = rng.uniform(0.0, 0.18, N_FEATURES)  # each face rests differently
        expressive = rng.uniform(0.55, 1.45)
        for _ in range(seqs_per_subject):
            t = np.arange(seq_len)
            latent = np.zeros(seq_len)
            for _ in range(rng.integers(0, 3)):  # 0–2 pain episodes per sequence
                if rng.random() < 0.45:
                    centre, width, peak = rng.uniform(0, seq_len), rng.uniform(5, 18), rng.uniform(2, 12)
                    latent += peak * np.exp(-0.5 * ((t - centre) / width) ** 2)
            pspi = np.round(np.clip(latent + rng.normal(0, 0.3, seq_len), 0, 16))
            smile = np.zeros(seq_len)
            if rng.random() < 0.3:
                c, w = rng.uniform(0, seq_len), rng.uniform(6, 20)
                smile = rng.uniform(0.5, 0.95) * np.exp(-0.5 * ((t - c) / w) ** 2)
            talk = (rng.random() < 0.3) * np.abs(np.sin(t * rng.uniform(0.6, 1.2))) * rng.uniform(0.2, 0.6)
            for i in range(seq_len):
                x = resting + rng.normal(0, 0.035, N_FEATURES)
                k = expressive * pspi[i]
                for unit, gain in pain_units.items():
                    for side in ("Left", "Right"):
                        x[INDEX[unit + side]] += gain * k * rng.uniform(0.7, 1.3)
                if pspi[i] >= 6:  # eyes held shut at high intensity (AU43)
                    x[INDEX["eyeBlinkLeft"]] += 0.6
                    x[INDEX["eyeBlinkRight"]] += 0.6
                if rng.random() < 0.04:  # ordinary blink: brief, not pain
                    x[INDEX["eyeBlinkLeft"]] += 0.7
                    x[INDEX["eyeBlinkRight"]] += 0.7
                for side in ("Left", "Right"):
                    x[INDEX["mouthSmile" + side]] += smile[i]
                    x[INDEX["cheekSquint" + side]] += 0.5 * smile[i]
                    x[INDEX["eyeSquint" + side]] += 0.4 * smile[i]
                x[INDEX["jawOpen"]] += talk[i] if np.ndim(talk) else 0
                rows.append(np.clip(x, 0, 1))
                groups.append(subject)
                pspis.append(pspi[i])
    pspi_arr = np.array(pspis, dtype=np.float32)
    return Dataset(np.array(rows, dtype=np.float32), pspi_to_class(pspi_arr), np.array(groups), pspi_arr,
                   "synthetic", True, {"seed": seed})
