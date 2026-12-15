# SilentSignal

Bedside pain-detection support for non-verbal patients (dementia, post-stroke, ventilated).
Face, voice and movement are analysed **on the bedside device**; only numeric scores and cue
labels reach the server, which fuses them into a 0–10 discomfort score and a partial PAINAD,
and alerts nurses with a plain-language reason.

> **Decision support only, not a diagnosis. Video and audio stay on the bedside device.**

## Live demo

| | Link |
|---|---|
| **Nurse dashboard** | https://silentsignal-ward.vercel.app |
| **Bedside app** | https://silentsignal-bedside.vercel.app |

Open the bedside app on the device at the bed (allow the camera and mic, or pick *Demo video*), and
the dashboard on the nurse's phone or laptop. Tap **Turn on alerts** once on the dashboard for the
pop-up and spoken alert. Both pages are on HTTPS, so phones work without certificate warnings.
They talk to the SilentSignal server, which is also hosted on Vercel
([how it's deployed](#deploying-to-vercel)). All patients are fictional.

## Quick start

Needs Python 3.11+ and Node 20+.

```powershell
cd silentsignal
npm run setup     # once: Python venv + packages, npm packages, MediaPipe models, .env
npm run dev       # API + ward dashboard + bedside app, labelled logs, Ctrl+C stops all three
```

Then open the **ward dashboard** (port 5173) and the **bedside app** (port 5174) at the addresses
the launcher prints, or skip setup and use the [live demo](#live-demo). On macOS/Linux,
`make setup` / `make dev` do the same.

| Command | What it does |
|---|---|
| `npm run dev` | starts all three; a service already running on its port is reused |
| `npm run dev -- --https` | dashboard and bedside app over HTTPS, for **phones** on the same Wi-Fi (camera, pop-up notifications) |
| `npm run demo` | all three, plus the scripted night shift replayed on a loop from a fresh ward |
| `npm test` | backend tests, bedside scoring tests, type-check + build of both web apps |
| `npm run dev` + `?server=` | point a page at any SilentSignal server, e.g. `https://silentsignal-ward.vercel.app/?server=https://my-server.example` (remembered on that device; `?server=` alone clears it) |

Gemini and ElevenLabs are optional: add `GEMINI_API_KEY`, `ELEVENLABS_API_KEY` and
`ELEVENLABS_VOICE_ID` to `.env` and restart. Without them, alerts use template sentences and the
browser's own voice. The startup banner shows which are on.

## Running the stage demo

1. **Before going on stage:** `npm run dev`, then in a second terminal
   `.\.venv\Scripts\python -m backend.demo_replay --fresh`. `--fresh` wipes readings, alerts,
   nurse feedback, calibrated baselines and threshold changes from rehearsals (beds and
   patients stay), and open dashboards update at once.
2. On the dashboard click **Turn on alerts** in the yellow bar: one click turns on the chime,
   the spoken reason and pop-up notifications (browsers need a click before audio, after every reload).
3. The story runs about 2 minutes, all 4 beds, focused on Bed 4 (Mr. R, post-stroke, aphasic):
   grimace at 02:10 → moaning + restless left hand → **alert "likely pain 7/10"** with the reason and
   cue chips → the presenter clicks **Confirm pain** (or add `--auto-feedback`) → the score settles to about 2/10 by 02:30.
4. Switch the alert language to தமிழ் or हिन्दी, open Bed 4 for the timeline and **"Why did this fire?"**,
   and click **Write shift summary**.
5. Live part: bedside app → *Camera + mic* (or *Demo video* with a recorded clip, see
   [demo/README.md](demo/README.md)) → *Calibrate baseline* → frown and moan.

Keep `--speed` at 1 on stage: the 20-second sustain rule runs on real time.

## Status

| Phase | Part | State |
|---|---|---|
| 1 | Backend, fusion engine, tests, seed data, demo replay | ✅ |
| 2 | Nurse/doctor dashboard (ward view, alerts, timeline, feedback) | ✅ |
| 3 | Bedside PWA: on-device face score → backend → dashboard, HTTPS on LAN | ✅ |
| 4 | Voice (Web Audio) + motion (PoseLandmarker) scores, demo video mode | ✅ |
| 5 | Gemini reasons, ElevenLabs voice, Tamil/Hindi, all with fallbacks | ✅ |
| 6 | Shift summary, fresh demo reset, one-command setup/run/test | ✅ |
| 7 | Hosted on Vercel: dashboard, bedside app and server; one spoken voice across all dashboards | ✅ |
| – | Optional `ml/` classifier on blendshape vectors: LOSO CV, ONNX + browser export, bedside flag | ✅ pipeline; needs licensed UNBC data for a real model ([ml/README.md](ml/README.md)) |

Tests: 102 backend (fusion, API, alert rules, model adapter, one-speaker election, Gemini and
ElevenLabs paths with the network mocked), 10 ML pipeline (run when `ml/requirements.txt` is
installed) and 45 bedside (face, voice, motion scoring, trained-model runtime).

## How it fits together

```
 Bedside phone (PWA)                          Laptop / server                     Nurse dashboard
 ┌──────────────────────────┐   every 2 s    ┌──────────────────────────┐  WS   ┌──────────────────┐
 │ camera → MediaPipe face  │  scores + cue  │ FastAPI /signals         │──────▶│ ward tiles, alert│
 │        → MediaPipe pose  │  labels only   │ fusion: baseline z-score │       │ panel, timeline, │
 │ mic → Web Audio features │ ─────────────▶ │ weights, EMA, PAINAD,    │       │ shift summary    │
 │ (video/audio stay here)  │                │ sustained-alert rule     │◀──────│ confirm/dismiss  │
 └──────────────────────────┘                │ → reason (Gemini|template)│ REST │ (adjusts the bed │
                                             │ → voice (ElevenLabs|browser)     │  threshold)      │
                                             └──────────────────────────┘       └──────────────────┘
```

## Layout

```
silentsignal/
  package.json, Makefile  one-command setup / dev / demo / test (scripts/*.mjs)
  backend/            FastAPI + SQLAlchemy (SQLite) + WebSocket hub
    fusion.py         pure fusion engine (baseline z-scores, weights, EMA, PAINAD, alert rule, feedback)
    reasons.py        Gemini reasons in en/ta/hi in one call → per-language template fallback; shift summary
    tts.py            ElevenLabs audio, cached → null = browser speechSynthesis
    model_adapter.py  confirm_pain_level(features): rules by default, or a fine-tuned Adaption model (ADAPTION_*)
    alerting.py       creates the alert instantly (template), upgrades it in the background
    runtime.py        per-bed live state + WebSocket hub
    routes/           signals, beds, alerts
    seed.py           4 fictional patients
    demo_replay.py    feeds demo/scenario_night_shift.json into /signals
    tests/            pytest
  bedside/            Vite + React + TS PWA: on-device face/voice/motion scoring (src/scoring, src/monitor.ts)
  dashboard/          Vite + React + TS dashboard (src/components, store.tsx = live state: WebSocket, or polling /snapshot)
  app.py, requirements.txt, vercel.json, .vercelignore   Vercel entry point and settings for the server
  demo/               scenario JSON, recording guide (actor videos are not committed)
  scripts/            dev.mjs (launcher), setup.mjs, check.mjs
  ml/                 optional pain classifier: data.py (UNBC + synthetic), train.py (LOSO), export.py, notebook;
                      adaption_dataset.py + eval_adaption.py for the Adaption fine-tuned model
```

## Ward dashboard

- **Ward view:** 4 bed tiles: live 0–10 score, colour state (settled < 4, watch 4–threshold,
  alert), a 10-minute trace with the threshold dashed, face/voice/motion bars, PAINAD partial, last alert.
- **Alerts panel:** newest first, chime + ElevenLabs or browser voice, reason, cue chips with
  durations, optional note, **Confirm pain** / **Dismiss**. A dismissal raises that bed's threshold, visible on its tile.
- **One voice per ward:** with several dashboards open (laptop tabs, phones), the server picks one to
  speak each alert; the others show it silently. If that one closes, another takes over within 3 s.
  On one dashboard, alerts are read one after another, never on top of each other.
- **Languages:** EN / தமிழ் / हिन्दी switch the reason, spoken alert and shift summary. If the
  device has no Tamil or Hindi voice and there's no ElevenLabs key, the alert is read in English and the card says so.
- **Bed page** (`#/bed/4`): pain timeline (15 min / 1 h / 8 h) with alert markers and nurse
  actions, gaps where there was no signal, **"Why did this fire?"** per signal, and the
  **shift summary for rounds**: average, peak and alert counts, the handover text, and *Copy for handover*.
- Works on a phone as the nurse's view: start with `npm run dev -- --https`, open
  `https://<laptop-IP>:5173` and accept the certificate warning once. The dashboard reaches the API
  through its own address (`/api` is proxied to the API on port 8000), so a phone needs only port 5173.

### How an alert reaches the nurse

| Channel | When it works |
|---|---|
| Red card in the alerts panel, red bed tile, `(1) Pain alert` in the tab title | always |
| Chime + spoken reason (ElevenLabs or the browser's voice) | after **Turn on alerts** / *Sound on* (one click per page load) |
| Pop-up notification that stays until clicked; clicking opens the bed | after **Turn on alerts** / *Notify me*, on HTTPS or on the laptop itself (browsers don't allow it on plain `http://` network addresses) |
| **Reminder:** chime + "Still open" notification every 60 s | until a nurse presses Confirm or Dismiss |
| **Phone push** via the free [ntfy](https://ntfy.sh) app, even with the browser closed | set `NTFY_TOPIC` in `.env` (below) |

A yellow bar under the header says when alerts are silent or only on screen. The sound and
notification choices are remembered across reloads.

**Phone push (optional).** Install *ntfy* on the nurse's phone, subscribe to a long random topic
name (e.g. `silentsignal-ward-a-7f3kq9`), and put the same name in `.env` as `NTFY_TOPIC=`. Set
`DASHBOARD_URL=https://<laptop-IP>:5173` so tapping the push opens the bed. Every alert then
arrives as an urgent push with the reason. Only the alert text is sent (no video, audio or
names); anyone who knows a topic on the public server can read it, so for real patients
self-host ntfy (`NTFY_SERVER`, `NTFY_TOKEN`). A failed push is logged and never affects the alert.

## Bedside app

**Phone setup:** phones only give camera access to HTTPS pages. `npm run dev -- --https` uses a
self-signed certificate, so Chrome on Android warns the first time: tap *Advanced → Proceed*.
The page calls the backend through the same origin (`/api` is proxied to the API on port 8000), so
only the laptop needs to reach the backend. If Windows Firewall prompts for Node.js, allow it on
private networks. For a trusted certificate use `mkcert`, a tunnel such as `cloudflared`, or the
[live demo](#live-demo). *Add to Home screen* installs it: full screen,
portrait, screen kept on, reopens offline.

**Face** (`src/scoring/face.ts`): MediaPipe FaceLandmarker (52 blendshapes, GPU with CPU
fallback) at about 12 fps maps blendshapes to the PSPI pain action units (AU4 brow lowering,
AU6/7 eye squeeze, AU9/10 nose wrinkle / upper lip raise, AU43 eyes held shut > 0.5 s), weights in
`src/scoring/painConfig.ts`. A smile damps the score (same cheek/eye muscles; PAINAD scores
smiling 0). No face → "face not visible", never "no pain".

**Voice** (`src/scoring/voice.ts`): Web Audio analyser with the browser's noise suppression and
auto-gain off (they erase moans). The first 30 s learn the room's noise floor. A 2-s window is
*moaning* when loud, voiced, low-pitched sound runs ≥ 0.6 s (speech is choppier), and
*crying/shouting* when voiced sound is ≥ 30 dB above the room and loud in absolute terms. The score
grows the longer it lasts. A YAMNet classifier can replace this later (TODO in the file).
If the mic is refused, monitoring continues with face + motion.

**Motion** (`src/scoring/motion.ts`): PoseLandmarker lite at ~5 fps. Wrist/elbow speed and
irregularity per side, normalised by shoulder width → "restless left hand"; shoulder movement →
"restless upper body"; one hand still on the torso while the other moves → "guarding right arm".
Limbs MediaPipe is only guessing (visibility < 0.8 or off-frame) are ignored.

**Demo video mode:** on the start screen choose *Demo video*, then a clip from `demo/` or any
video file. It goes through exactly the same face, pose and voice pipeline, with a DEMO badge.

Also: face/pose overlay toggle, *Calibrate baseline (60 s)*, low-light and face-not-visible
warnings, and a comfort message in EN/தமிழ்/हिन्दी.

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/signals` | bedside payload every 2 s (unknown fields rejected, so no media can slip in) |
| GET | `/beds` · `/beds/{id}` | ward view: live score, colour state, sparkline, last alert |
| GET | `/beds/{id}/timeline?hours=8` | score points + alerts + nurse actions |
| POST | `/beds/{id}/calibrate` | `{"action":"start"\|"finish"\|"cancel"}` baseline capture |
| GET | `/beds/{id}/shift-summary?lang=en` | Gemini (or template) handover summary + stats |
| GET | `/alerts?status=open` | alerts |
| POST | `/alerts/{id}/feedback` | `{"action":"confirm"\|"dismiss","note":"..."}` |
| GET | `/alerts/{id}/reason?lang=ta` | reason in en / ta / hi |
| POST | `/alerts/{id}/audio?lang=hi` | ElevenLabs URL or `null` (use speechSynthesis) |
| POST | `/alerts/{id}/announce?client=…` | which dashboard speaks this alert: `{"speak": true\|false}` |
| GET | `/snapshot` | whole ward (beds + open alerts), polled by dashboards where the WebSocket isn't available |
| POST | `/demo/reset[?fresh=true]` | clear live fusion state; `fresh` also wipes history and learning |
| WS | `/ws/dashboard` | `snapshot`, `score`, `alert`, `alert_updated`, `feedback`, `calibration`, `demo_reset` |

Interactive docs: `/docs` on the server, e.g. https://silentsignal-api.vercel.app/docs

## Fusion (clinical mapping)

- **Baseline:** during calibration, mean/std per signal; afterwards `z = (x-mean)/max(std,0.05)`
  is squashed with a logistic so z=2 (2 SD above this patient's own resting state) maps to 0.5.
- **Weights:** face 0.5, voice 0.25, motion 0.25, renormalised when a signal is missing.
  One strong sign alone also counts: the score is at least 0.8 × face or 0.8 × voice (0.5 × motion,
  so fidgeting alone never alerts). Without this, a full grimace in a quiet, still room could reach only 5/10.
- **Score:** 0–10, EMA-smoothed (α 0.35 at 2 s ticks).
- **Partial PAINAD (3 of 5 items):** facial expression ← face, negative vocalisation ← voice,
  body language ← motion, each 0–2. Breathing and consolability are not measured and are flagged for a nurse check.
- **Alert:** score ≥ threshold (6 by default) sustained 20 s, 5 min cooldown per bed; carries the cues and durations.
  A dip of up to 6 s (a blink, turning away) doesn't restart the 20 s, and a gap of more than 15 s
  with no readings starts a new episode. Optional **instant alert:** with `ALERT_INSTANT_AT` set, a
  score at or above it alerts at once, without the 20 s wait. All numbers are in `.env`
  (`ALERT_THRESHOLD`, `ALERT_SUSTAIN_S`, `ALERT_COOLDOWN_S`, `ALERT_INSTANT_AT`); the hosted demo
  alerts at 3 with instant alerts on, so even mild discomfort is flagged.
- **Learning:** Dismiss raises that bed's threshold by 0.5 (up to +2) and nudges its baselines
  toward the false-alarm level. Confirm leaves both unchanged. Every change is logged.

## Reasons, voice and languages

- An alert is shown **immediately** with template reasons in all three languages; Gemini
  rewording and ElevenLabs audio arrive a moment later and update the card.
- **One Gemini call** returns English, Tamil and Hindi plus a single suggested check
  (reposition / assess pain relief / check device or dressing), enforced by a JSON schema, so
  all three cards agree. Timeout 4 s; thinking kept off on 2.5-flash so replies aren't cut short.
- Each language is checked separately and falls back to its template on its own if it is empty,
  too long, or mentions drugs, doses or a diagnosis (checked in English, Tamil and Hindi script).
- English audio is made up front; Tamil/Hindi audio when a nurse first plays it. Cached by text hash.
  Several dashboards asking for the same clip share one ElevenLabs call (with one retry if it's busy).

## Privacy and safety

- `/signals` accepts only scores, short cue labels and optional numeric feature dicts (`extra="forbid"`).
- Gemini receives only structured cues, durations, scores and the bed number: never images,
  audio, or the patient's name, age or condition (also for the shift summary).
- ElevenLabs receives only the alert sentence. The model adapter receives numeric feature vectors only.
- All seeded patients are fictional. Demo clips are git-ignored: consenting actors only.

## Deploying to Vercel

Three Vercel projects, one per part:

| Project | Folder | Notes |
|---|---|---|
| `silentsignal-api` | repo root (`app.py`) | FastAPI as a Vercel function, Mumbai region (`vercel.json`); `.vercelignore` keeps the web apps out |
| `silentsignal-ward` | `dashboard/` | static Vite build; `VITE_API_URL` = the server's URL |
| `silentsignal-bedside` | `bedside/` | static Vite build (MediaPipe models fetched at build time); `VITE_API_BASE` = the server's URL |

```powershell
npx vercel login
npx vercel link --project silentsignal-api;  npx vercel deploy --prod          # from the repo root
cd dashboard; npx vercel link --project silentsignal-ward;    npx vercel deploy --prod
cd ..\bedside; npx vercel link --project silentsignal-bedside; npx vercel deploy --prod
```

Keys and alert settings go in the server project's **Environment Variables** on Vercel (the same
names as `.env`), never in git. How the hosted server differs from the laptop:

- **No WebSocket:** the dashboard notices and polls `GET /snapshot` every 2 s instead; alerts still
  pop up and speak, up to ~2 s later.
- **Temporary storage:** the database and audio cache live in `/tmp`. When Vercel recycles an idle
  server, it starts again with the 4 demo beds and no history or learned thresholds. A hosted
  Postgres (`DATABASE_URL`) would keep them.
- The two web projects should **not** auto-deploy from GitHub with the repo root as their folder:
  that builds the server instead of the page. Deploy them from their folders as above, or set each
  project's Root Directory.

## Running pieces by hand

```powershell
.\.venv\Scripts\python -m uvicorn backend.main:app --reload --host 0.0.0.0 --port 8000
cd dashboard; npm run dev          # :5173, or npm run dev:https (VITE_API_URL overrides the /api proxy)
cd bedside;   npm run dev          # :5174, or npm run dev:https
.\.venv\Scripts\python -m backend.demo_replay [--fresh] [--auto-feedback] [--loop]
.\.venv\Scripts\python -m backend.seed --reset   # drop and re-create the database
```

## Troubleshooting

- **"port already in use"**: `npm run dev` reuses a service already on its port; stop the other copy to restart it.
- **Phone camera blocked**: the page must be HTTPS (`--https` or the live demo), or opened on the laptop itself.
- **Dashboard stuck on "Connecting…" on a phone**: open it with the same scheme the launcher printed
  (`https://…:5173` after `--https`), and make sure the phone is on the same Wi-Fi as the laptop.
  Guest or event Wi-Fi sometimes blocks devices from reaching each other; a phone hotspot avoids that.
- **No sound on the dashboard**: click *Turn on alerts* (or *Sound on*) once per page load.
- **Testing alerts with your own face**: calibrate while relaxed, then hold a clear grimace
  (brows down, eyes squeezed) and/or moan for **25–30 seconds**; shorter episodes are ignored on
  purpose. For a quicker rehearsal set `ALERT_SUSTAIN_S=10` in `.env` (put it back to 20 for real use).
- **No pop-up notifications**: they need HTTPS (or the page opened on the laptop itself), and *Blocked* means the browser's site
  settings deny them. On a phone use the ntfy push instead.
- **Alert fires late in the demo**: run the replay at `--speed 1`.
- **Scores look off after rehearsals**: `demo_replay --fresh` clears calibrations and learned thresholds.
- **Voices echo or overlap**: close old dashboard tabs (ones opened before an update keep old code),
  then open one fresh dashboard per device.
- **Cloudflare tunnel won't connect** (`error 1033`, `dial tcp …:7844: i/o timeout`): the network
  blocks Cloudflare's tunnel port; use a phone hotspot or the hosted Vercel version.
