"""The feature vector and the labels, shared by extraction, training and export.

Input: the 52 MediaPipe FaceLandmarker blendshape scores of ONE frame, in this fixed order.
The bedside app receives exactly these from the same face_landmarker.task model, so the
trained model runs on the phone unchanged.

Labels: UNBC-McMaster gives each frame a PSPI score (Prkachin & Solomon Pain Intensity,
0–16 = AU4 + max(AU6,AU7) + max(AU9,AU10) + AU43). We use 3 classes:
    none   PSPI 0
    mild   PSPI 1–3
    strong PSPI ≥ 4
The 4-point cut is a common choice for "clinically noticeable" facial pain in PSPI work;
change PSPI_CUTS if your clinical partner prefers another split.
"""
from __future__ import annotations

from typing import Mapping

import numpy as np

BLENDSHAPES: tuple[str, ...] = (
    "_neutral", "browDownLeft", "browDownRight", "browInnerUp", "browOuterUpLeft", "browOuterUpRight",
    "cheekPuff", "cheekSquintLeft", "cheekSquintRight", "eyeBlinkLeft", "eyeBlinkRight",
    "eyeLookDownLeft", "eyeLookDownRight", "eyeLookInLeft", "eyeLookInRight", "eyeLookOutLeft",
    "eyeLookOutRight", "eyeLookUpLeft", "eyeLookUpRight", "eyeSquintLeft", "eyeSquintRight",
    "eyeWideLeft", "eyeWideRight", "jawForward", "jawLeft", "jawOpen", "jawRight", "mouthClose",
    "mouthDimpleLeft", "mouthDimpleRight", "mouthFrownLeft", "mouthFrownRight", "mouthFunnel",
    "mouthLeft", "mouthLowerDownLeft", "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight",
    "mouthPucker", "mouthRight", "mouthRollLower", "mouthRollUpper", "mouthShrugLower",
    "mouthShrugUpper", "mouthSmileLeft", "mouthSmileRight", "mouthStretchLeft", "mouthStretchRight",
    "mouthUpperUpLeft", "mouthUpperUpRight", "noseSneerLeft", "noseSneerRight",
)
INDEX = {name: i for i, name in enumerate(BLENDSHAPES)}
N_FEATURES = len(BLENDSHAPES)

CLASSES: tuple[str, ...] = ("none", "mild", "strong")
PSPI_CUTS = (1.0, 4.0)  # PSPI < 1 → none, < 4 → mild, else strong


def pspi_to_class(pspi: float | np.ndarray) -> np.ndarray:
    """Class index (0 none, 1 mild, 2 strong) for one PSPI value or an array of them."""
    return np.digitize(np.asarray(pspi, dtype=float), PSPI_CUTS).astype(np.int64)


def vector(blendshapes: Mapping[str, float]) -> np.ndarray:
    """Fixed-order feature vector from {categoryName: score}. A missing name is an error,
    never a silent 0: it would mean a different face model than the one we trained on."""
    missing = [n for n in BLENDSHAPES if n not in blendshapes]
    if missing:
        raise KeyError(f"blendshapes missing from input: {missing[:5]}{'…' if len(missing) > 5 else ''}")
    return np.array([float(blendshapes[n]) for n in BLENDSHAPES], dtype=np.float32)


def au_proxy(X: np.ndarray) -> np.ndarray:
    """PSPI-like sum from blendshapes (the idea behind the bedside rule score), used as the
    baseline the classifier has to beat: AU4 + max(AU6,AU7) + max(AU9,AU10) + AU43."""
    pair = lambda a, b: (X[:, INDEX[a]] + X[:, INDEX[b]]) / 2  # noqa: E731
    au4 = pair("browDownLeft", "browDownRight")
    au6_7 = np.maximum(pair("cheekSquintLeft", "cheekSquintRight"), pair("eyeSquintLeft", "eyeSquintRight"))
    au9_10 = np.maximum(pair("noseSneerLeft", "noseSneerRight"), pair("mouthUpperUpLeft", "mouthUpperUpRight"))
    au43 = pair("eyeBlinkLeft", "eyeBlinkRight")
    return au4 + au6_7 + au9_10 + au43
