# Face pain classifier (optional)

A 3-class (none / mild / strong) classifier trained on **MediaPipe face blendshape vectors**:
52 numbers per video frame, never pixels. It runs on the bedside phone from the same
FaceLandmarker output the app already has, so video still never leaves the device. Off by
default; the bedside app uses its action-unit rules unless the feature flag is on.

> Research code for decision support. **The model shipped by `--synthetic` is trained on
> synthetic data and must not be used on patients.**

## Run it

```powershell
pip install -r ml/requirements.txt              # once, into the same .venv
python -m ml.train --synthetic                  # pipeline check: no licence needed (~3 min)
python -m ml.train --unbc D:\UNBC-McMaster      # real data, if your team has licensed access
python -m ml.train … --install                  # also copy the browser model into the bedside app
```

Or open [pain_classifier.ipynb](pain_classifier.ipynb), the same steps with commentary (set
`UNBC_ROOT` in the second cell). Outputs land in `ml/artifacts/`:
`pain_classifier.onnx`, `pain_classifier.json` (browser), `report.json` (data, CV results, parity).

**UNBC-McMaster layout** (as distributed): `Images/<subject>/<sequence>/<frame>.png` and
`Frame_Labels/PSPI/<subject>/<sequence>/<frame>_facs.txt`. The first run extracts blendshapes
with `bedside/public/models/face_landmarker.task` and caches them in
`ml/artifacts/unbc_features_stride2.npz`. That cache is derived from licensed data: it is
git-ignored, so keep it that way. Frames where no face is found are skipped and counted, never
labelled "no pain".

## Method

| | |
|---|---|
| Input | 52 blendshape scores of one frame (`ml/features.py`, fixed order) |
| Labels | per-frame PSPI → none (0), mild (1–3), strong (≥ 4); cut points in `PSPI_CUTS` |
| Validation | leave-one-subject-out: each fold holds out every frame of one person |
| Imbalance (~82 % no-pain) | logistic regression: balanced class weights; MLP: random oversampling. Both inside training folds only |
| Metric | macro-F1 (pooled over folds), per-class F1, confusion matrix, per-person spread |
| Baselines | always "none"; PSPI-style sum of the action-unit blendshapes with cut points tuned on the training people |
| Models | standardised logistic regression; MLP with one hidden layer of 32 units. The better macro-F1 is refit on everyone and exported |
| Export | ONNX (any runtime) + the same weights as JSON for the phone; `report.json` records that scikit-learn, ONNX Runtime and the JSON maths agree (max difference about 3e-5) |

**Why JSON in the browser rather than onnxruntime-web:** the spec allows TF.js or ONNX. ONNX is
exported, but for a 52-input model the phone evaluates the JSON with about 40 lines of TypeScript
(`bedside/src/scoring/painModel.ts`) instead of loading roughly 10 MB of WebAssembly. A
TypeScript test checks the browser gives the same probabilities as scikit-learn on reference
rows embedded in the file.

## Synthetic results (pipeline check only)

Leave-one-subject-out over 25 synthetic people, 24,000 frames, 81 % no-pain:

| Model | Macro-F1 | None | Mild | Strong |
|---|---|---|---|---|
| MLP (chosen) | 0.862 | 0.962 | 0.719 | 0.904 |
| Logistic regression | 0.833 | 0.939 | 0.650 | 0.910 |
| Baseline: action-unit sum | 0.798 | 0.929 | 0.579 | 0.887 |
| Baseline: always "none" | 0.298 | 0.894 | 0 | 0 |

These numbers say the pipeline works. They say nothing about real faces: the synthetic data
is generated from the same action-unit idea the model then learns. **A real check made the
point:** on MediaPipe's sample portrait (a real smiling face with lowered brows), the
synthetic-trained model answers "mild pain" with 99.9 % confidence, while the bedside rules,
which damp smiles explicitly, score it 0.15. Synthetic smiles never come with lowered brows.
Only a model trained on real data should be switched on.

Known limitations: frames are scored one at a time (no temporal context; the bedside app adds
that by windowing), and the MLP's early-stopping split comes from the oversampled training rows,
so it stops a little later than it would on untouched data.

## Use it in the bedside app

```powershell
python -m ml.train --unbc <path> --install      # writes bedside/public/models/pain_classifier.json
cd bedside; $env:VITE_FACE_MODEL="on"; npm run dev
```

or add `?facemodel=on` to the bedside URL (`?facemodel=off` forces the rules). With the flag on:

- the face score = P(mild) × 0.5 + P(strong) × 1, per frame, then the usual 2-s window;
- the **cue words still come from the action-unit rules**, so every alert keeps a
  plain-language reason built from what actually fired;
- the payload carries `trained_model: 1` in the face features, so the server knows which scorer produced it;
- a model stamped `synthetic: true` shows a *Synthetic face model · demo only* badge;
- a missing or malformed file means the app falls back to the rules and logs why. It never crashes.

## Adaption fine-tuned pain-level model

When an alert fires, the server asks a pain-level model for a second opinion (none / mild / strong
+ confidence), shown on the alert in the bed timeline. By default simple rules answer; a model
fine-tuned on Adaption can answer instead.

1. Build the training data (synthetic, in the exact text the server sends at run time):
   ```
   .venv\Scripts\python -m ml.adaption_dataset          # ml/artifacts/adaption/train.jsonl + val.jsonl
   ```
   Chat format (`system` / `user` / `assistant`); the answer is one line of JSON,
   `{"level": "strong", "confidence": 0.9}`. On the validation set the plain rules agree with the
   labels 82% of the time, so that is the number to beat. Smiles, talking, eating, coughs and
   fidgeting are the look-alikes the model should learn to call "none".
2. In Adaption, upload `train.jsonl` (and `val.jsonl` for evaluation) and fine-tune a small
   instruct model. A small model is enough and keeps answers fast.
3. Deploy it and put its details in `.env`, then restart the server:
   ```
   ADAPTION_ENDPOINT=https://api.together.xyz/v1   # the OpenAI-compatible base URL it is served on
   ADAPTION_API_KEY=...
   ADAPTION_MODEL=your-fine-tuned-model-id
   ```
   `/health` then shows `"adaption_model": true`. The model only ever receives numbers. If it is
   slow (over `ADAPTION_TIMEOUT_S`, default 4 s), down or gives an unusable answer, the rules answer
   instead and the alert is never held up for longer than that.

**Synthetic data: demo only.** The model learns the scenarios we wrote, not real patients.
