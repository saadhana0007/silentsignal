"""Export a fitted StandardScaler + (LogisticRegression | MLPClassifier) pipeline as:

* pain_classifier.onnx: the standard interchange format (as the spec asks), for any runtime.
* pain_classifier.json: the same weights in a tiny format the bedside app evaluates with ~40
  lines of TypeScript (bedside/src/scoring/painModel.ts). For a model this small, shipping
  onnxruntime-web would add ~10 MB of WebAssembly to a phone PWA for no gain.
* report.json: data description, cross-validation results, chosen model.

`check_parity` proves the three agree (scikit-learn, ONNX Runtime, our JSON maths) on real
rows, and a few of those rows are embedded in the JSON so the TypeScript test can prove the
browser gets the same probabilities too.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.neural_network import MLPClassifier
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from .features import BLENDSHAPES, CLASSES, N_FEATURES

FORMAT = "silentsignal-pain-classifier/1"


def _r(a: np.ndarray) -> list:
    return np.round(np.asarray(a, dtype=np.float64), 7).tolist()


def to_browser_json(model: Pipeline, name: str, report: dict, reference_X: np.ndarray) -> dict:
    scaler, clf = model.steps[0][1], model.steps[-1][1]
    assert isinstance(scaler, StandardScaler)
    assert list(clf.classes_) == list(range(len(CLASSES))), clf.classes_
    if isinstance(clf, LogisticRegression):
        layers = [{"weights": _r(clf.coef_), "bias": _r(clf.intercept_), "activation": "softmax"}]
    elif isinstance(clf, MLPClassifier):
        assert clf.activation == "relu" and clf.out_activation_ == "softmax"
        layers = [
            {"weights": _r(W.T), "bias": _r(b), "activation": "relu" if i < len(clf.coefs_) - 1 else "softmax"}
            for i, (W, b) in enumerate(zip(clf.coefs_, clf.intercepts_))
        ]
    else:
        raise TypeError(f"unsupported classifier {type(clf).__name__}")
    doc = {
        "format": FORMAT,
        "kind": name,
        "classes": list(CLASSES),
        "features": list(BLENDSHAPES),
        "scaler": {"mean": _r(scaler.mean_), "scale": _r(scaler.scale_)},
        "layers": layers,
        "metadata": {
            "trained_on": report["data"]["source"],
            "synthetic": report["data"]["synthetic"],
            "frames": report["data"]["frames"],
            "subjects": report["data"]["subjects"],
            "cv_macro_f1": report["cv"][name]["macro_f1"],
            "baseline_au_sum_macro_f1": report["cv"]["baseline_au_sum"]["macro_f1"],
            "validation": report["validation"],
            "created": report["created"],
        },
    }
    probs = json_predict(doc, reference_X)
    doc["reference"] = [{"input": _r(x), "probs": _r(p)} for x, p in zip(reference_X, probs)]
    return doc


def json_predict(doc: dict, X: np.ndarray) -> np.ndarray:
    """Exactly the maths the browser runs, in NumPy: standardise → dense layers → softmax."""
    h = (np.asarray(X, dtype=np.float64) - np.array(doc["scaler"]["mean"])) / np.array(doc["scaler"]["scale"])
    for layer in doc["layers"]:
        h = h @ np.array(layer["weights"]).T + np.array(layer["bias"])
        if layer["activation"] == "relu":
            h = np.maximum(h, 0)
        else:
            h = np.exp(h - h.max(axis=1, keepdims=True))
            h /= h.sum(axis=1, keepdims=True)
    return h


def to_onnx(model: Pipeline) -> bytes:
    from skl2onnx import to_onnx as _to_onnx
    from skl2onnx.common.data_types import FloatTensorType

    onx = _to_onnx(model, initial_types=[("blendshapes", FloatTensorType([None, N_FEATURES]))],
                   options={id(model.steps[-1][1]): {"zipmap": False}}, target_opset=17)
    return onx.SerializeToString()


def onnx_predict(onnx_bytes: bytes, X: np.ndarray) -> np.ndarray:
    import onnxruntime as ort

    sess = ort.InferenceSession(onnx_bytes, providers=["CPUExecutionProvider"])
    outputs = sess.run(None, {"blendshapes": np.asarray(X, dtype=np.float32)})
    return next(o for o in outputs if getattr(o, "ndim", 0) == 2 and o.shape[1] == len(CLASSES))


def check_parity(model: Pipeline, doc: dict, onnx_bytes: bytes, X: np.ndarray, tol: float = 1e-4) -> dict:
    sk = model.predict_proba(X)
    js = json_predict(doc, X)
    ox = onnx_predict(onnx_bytes, X)
    diff = {"json_vs_sklearn": float(np.abs(js - sk).max()), "onnx_vs_sklearn": float(np.abs(ox - sk).max())}
    if max(diff.values()) > tol:
        raise AssertionError(f"exported model disagrees with scikit-learn: {diff}")
    return diff


def export_all(model: Pipeline, name: str, report: dict, out_dir: Path, X_check: np.ndarray | None = None) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(0)
    X_check = X_check if X_check is not None else rng.uniform(0, 1, (256, N_FEATURES)).astype(np.float32)
    reference = X_check[:5]
    doc = to_browser_json(model, name, report, reference)
    onnx_bytes = to_onnx(model)
    report["parity_max_abs_diff"] = check_parity(model, doc, onnx_bytes, X_check)
    paths = {"json": out_dir / "pain_classifier.json", "onnx": out_dir / "pain_classifier.onnx", "report": out_dir / "report.json"}
    paths["json"].write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    paths["onnx"].write_bytes(onnx_bytes)
    paths["report"].write_text(json.dumps(report, indent=2), encoding="utf-8")
    return paths
