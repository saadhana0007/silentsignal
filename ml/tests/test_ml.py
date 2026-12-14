"""ML pipeline tests (skipped if the ml/requirements.txt packages aren't installed)."""
from __future__ import annotations

import json

import numpy as np
import pytest

pytest.importorskip("sklearn")
pytest.importorskip("onnxruntime")

from ml import features as F  # noqa: E402
from ml.data import load_unbc, make_synthetic, unbc_frames  # noqa: E402
from ml.export import json_predict  # noqa: E402
from ml.train import CANDIDATES, fit, loso, oversample, run  # noqa: E402


def test_pspi_classes():
    assert F.pspi_to_class([0, 0.5, 1, 3, 3.9, 4, 16]).tolist() == [0, 0, 1, 1, 1, 2, 2]


def test_feature_vector_is_fixed_order_and_refuses_missing_names():
    bs = {n: i / 100 for i, n in enumerate(F.BLENDSHAPES)}
    v = F.vector(bs)
    assert v.shape == (52,) and v[F.INDEX["browDownLeft"]] == pytest.approx(0.01)
    del bs["eyeBlinkLeft"]
    with pytest.raises(KeyError, match="eyeBlinkLeft"):
        F.vector(bs)


def test_oversample_balances_without_dropping_rows():
    y = np.array([0] * 80 + [1] * 15 + [2] * 5)
    X = np.arange(100, dtype=float)[:, None]
    Xo, yo = oversample(X, y, np.random.default_rng(0))
    assert np.bincount(yo).tolist() == [80, 80, 80]
    assert set(X[:, 0]) <= set(Xo[:, 0])  # every original row kept


def test_synthetic_is_unbc_shaped():
    ds = make_synthetic(n_subjects=6, seqs_per_subject=4)
    d = ds.describe()
    assert d["subjects"] == 6 and ds.synthetic and 0.7 < d["no_pain_share"] < 0.92
    assert ds.X.min() >= 0 and ds.X.max() <= 1


def _fake_unbc(tmp_path, frames):
    for subject, seq, frame, pspi in frames:
        img = tmp_path / "Images" / subject / seq / f"{frame}.png"
        img.parent.mkdir(parents=True, exist_ok=True)
        img.write_bytes(b"not really a png")
        if pspi is not None:
            lab = tmp_path / "Frame_Labels" / "PSPI" / subject / seq / f"{frame}_facs.txt"
            lab.parent.mkdir(parents=True, exist_ok=True)
            lab.write_text(f"   {pspi:.7e}\n")
    return tmp_path


def test_unbc_layout_labels_strides_and_skips(tmp_path):
    root = _fake_unbc(tmp_path, [
        ("042-ll042", "ll042t1aaaff", "ll042t1aaaff001", 0.0),
        ("042-ll042", "ll042t1aaaff", "ll042t1aaaff002", 5.0),
        ("042-ll042", "ll042t1aaaff", "ll042t1aaaff003", None),  # unlabelled → ignored
        ("064-ak064", "ak064t1aaaff", "ak064t1aaaff001", 2.0),
    ])
    got = [(s, p.name, v) for s, p, v in unbc_frames(root)]
    assert got == [("042-ll042", "ll042t1aaaff001.png", 0.0), ("042-ll042", "ll042t1aaaff002.png", 5.0),
                   ("064-ak064", "ak064t1aaaff001.png", 2.0)]

    seen = []

    def fake_extract(img):  # second frame: "no face found"
        seen.append(img.name)
        return None if img.name.endswith("002.png") else np.full(52, 0.1, dtype=np.float32)

    cache = tmp_path / "cache.npz"
    ds = load_unbc(root, model_path=tmp_path / "unused.task", cache=cache, extract=fake_extract)
    assert ds.y.tolist() == [0, 1] and ds.groups.tolist() == ["042-ll042", "064-ak064"]
    assert ds.notes["no_face_frames"] == 1  # counted, not labelled "no pain"
    again = load_unbc(root, model_path=tmp_path / "unused.task", cache=cache, extract=lambda _: 1 / 0)
    assert again.y.tolist() == [0, 1]  # served from the cache, no re-extraction


def test_unbc_missing_layout_is_explained(tmp_path):
    with pytest.raises(FileNotFoundError, match="UNBC-McMaster"):
        list(unbc_frames(tmp_path))


def test_loso_never_trains_on_the_held_out_person(monkeypatch):
    ds = make_synthetic(n_subjects=4, seqs_per_subject=3)
    trained_on: list[set] = []
    real_fit = fit

    def spy(c, X, y, seed=0):
        trained_on.append({tuple(r) for r in np.round(X[:3], 6)})
        return real_fit(c, X, y, seed)

    import ml.train as T
    monkeypatch.setattr(T, "fit", spy)
    from sklearn.model_selection import LeaveOneGroupOut
    for tr, te in LeaveOneGroupOut().split(ds.X, ds.y, ds.groups):
        assert not set(ds.groups[tr]) & set(ds.groups[te])
    cv = loso(ds, log=lambda _: None)
    assert len(trained_on) == 4 * len(CANDIDATES)
    assert set(cv) == {"logreg", "mlp", "baseline_majority", "baseline_au_sum"}
    assert cv["baseline_majority"]["f1"]["mild"] == 0


@pytest.mark.parametrize("candidate", CANDIDATES, ids=lambda c: c.name)
def test_export_matches_sklearn_and_onnx(tmp_path, candidate):
    from ml.export import export_all

    ds = make_synthetic(n_subjects=3, seqs_per_subject=3)
    model = fit(candidate, ds.X, ds.y)
    report = {"created": "t", "data": ds.describe(), "validation": "test",
              "cv": {candidate.name: {"macro_f1": 0.5}, "baseline_au_sum": {"macro_f1": 0.4}}}
    paths = export_all(model, candidate.name, report, tmp_path, X_check=ds.X[:200])
    doc = json.loads(paths["json"].read_text())
    assert doc["features"] == list(F.BLENDSHAPES) and doc["classes"] == ["none", "mild", "strong"]
    assert doc["metadata"]["synthetic"] is True
    assert np.allclose(json_predict(doc, ds.X[:50]), model.predict_proba(ds.X[:50]), atol=1e-4)
    assert report["parity_max_abs_diff"]["onnx_vs_sklearn"] < 1e-4
    ref = doc["reference"][0]
    assert np.allclose(json_predict(doc, np.array([ref["input"]])), [ref["probs"]], atol=1e-6)


def test_run_end_to_end_small(tmp_path):
    report = run(make_synthetic(n_subjects=4, seqs_per_subject=3), tmp_path, log=lambda _: None)
    assert report["chosen"] in {"logreg", "mlp"}
    assert (tmp_path / "pain_classifier.onnx").exists() and (tmp_path / "report.json").exists()
