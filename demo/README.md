# Demo clips

Put `.mp4` / `.webm` / `.mov` clips in this folder. The bedside app lists them under
**Demo video** (served by its Vite dev server, never uploaded anywhere). On a phone you can
also pick a file saved on the device. Clips are git-ignored: only use actors who agreed to be
filmed, never real patients.

## Recording a 60-second clip (a teammate acting)

Phone in portrait, 1–1.5 m away, face and both shoulders/hands in frame, even light from the
front. Record with sound.

| Time | Do | What the app should show |
|------|----|-----------|
| 0–30 s | Lie still, relaxed face, room quiet | Voice learns the room noise; scores low |
| 30–40 s | Frown, squeeze eyes shut, wrinkle nose | Face cues: brow lowering, eye squeeze |
| 40–55 s | Keep the grimace + a low, steady moan (not words); fidget one hand, hold the other on your stomach | Voice "moaning"; motion "restless left hand", "guarding right arm" |
| 55–60 s | Relax | Scores fall |

The alert needs the score to stay at or above 6 for 20 s, so hold the 40–55 s part for at least
that long (loop the clip, or record 90 s). Calibrate the baseline during a calm stretch first.

Without a camera or clip, the scripted scenario still runs the whole ward:
`python -m backend.demo_replay --auto-feedback` (see the main README).
