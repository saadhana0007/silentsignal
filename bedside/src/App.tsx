import { useCallback, useEffect, useRef, useState } from "react";
import type { FaceLandmarker, PoseLandmarker } from "@mediapipe/tasks-vision";
import { api, type BedInfo } from "./api";
import { AudioEngine, audioContext } from "./audio";
import { COMFORT_LINES, enterBedsideMode, keepScreenOn, playComfort, releaseScreen, type ComfortLang } from "./device";
import { Monitor, type LiveState } from "./monitor";
import { faceModelEnabled, loadPainModel, type PainModel } from "./scoring/painModel";
import { CameraError, openCamera, openDemoVideo, stopStream } from "./vision/camera";
import { createFaceLandmarker, createPoseLandmarker } from "./vision/landmarker";

type Phase = "idle" | "loading" | "running" | "paused" | "error";
type Source = "camera" | "demo";
interface DemoClip { name: string; url: string }

const CALIBRATION_S = 60;
const FALLBACK_BEDS: BedInfo[] = ["1", "2", "3", "4"].map((id) => ({ id, patient: null, calibrated: false }));

function tone(score: number | null | undefined, threshold: number): "calm" | "watch" | "alarm" | "none" {
  if (score === null || score === undefined) return "none";
  if (score >= threshold) return "alarm";
  return score >= 4 ? "watch" : "calm";
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const monitorRef = useRef<Monitor | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<AudioEngine | null>(null);
  const faceRef = useRef<FaceLandmarker | null>(null);
  const poseRef = useRef<PoseLandmarker | null | undefined>(undefined);
  const painModelRef = useRef<PainModel | null | undefined>(undefined);
  const [painModel, setPainModel] = useState<PainModel | null>(null);

  const [beds, setBeds] = useState<BedInfo[]>([]);
  const [bedsError, setBedsError] = useState(false);
  const [bedId, setBedId] = useState(() => localStorage.getItem("ss.bed") ?? "4");
  const [source, setSource] = useState<Source>(() => (localStorage.getItem("ss.source") as Source) || "camera");
  const [clips, setClips] = useState<DemoClip[]>([]);
  const [clip, setClip] = useState<DemoClip | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<{ title: string; hint: string } | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [mesh, setMesh] = useState(true);
  const [delegate, setDelegate] = useState<string>("");
  const [calib, setCalib] = useState<{ left: number } | { done: string } | { failed: string } | null>(null);
  const [alertFlashUntil, setAlertFlashUntil] = useState(0);
  const [comfortLang, setComfortLang] = useState<ComfortLang>("en");
  const [now, setNow] = useState(Date.now());

  const loadBeds = useCallback(() => {
    api.beds().then((b) => { setBeds(b); setBedsError(false); }).catch(() => { setBeds(FALLBACK_BEDS); setBedsError(true); });
  }, []);
  useEffect(loadBeds, [loadBeds]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Clips from silentsignal/demo/ (served by the Vite dev server).
  useEffect(() => {
    fetch("/demo-files").then((r) => (r.ok ? r.json() : [])).then((files: { name: string }[]) => {
      const list = files.map((f) => ({ name: f.name, url: `/demo/${encodeURIComponent(f.name)}` }));
      setClips(list);
      setClip((c) => c ?? list[0] ?? null);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    localStorage.setItem("ss.bed", bedId);
    if (monitorRef.current) monitorRef.current.bedId = bedId;
  }, [bedId]);
  useEffect(() => localStorage.setItem("ss.source", source), [source]);
  useEffect(() => {
    if (monitorRef.current) monitorRef.current.showMesh = mesh;
  }, [mesh]);
  useEffect(() => {
    if (live?.lastSend?.response?.alert_id) setAlertFlashUntil(Date.now() + 15000);
  }, [live?.lastSend?.response?.alert_id]);

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    const c = { name: file.name, url: URL.createObjectURL(file) };
    setClips((l) => [c, ...l.filter((x) => x.name !== c.name)]);
    setClip(c);
  };

  const start = async () => {
    setError(null);
    setPhase("loading");
    const ctxReady = audioContext().catch(() => null); // must start inside the click, before any await
    void enterBedsideMode();
    try {
      if (source === "demo" && !clip) throw new CameraError("No demo video chosen.", "Pick a clip from the list or choose a video file.");
      if (!faceRef.current) {
        const { landmarker, delegate } = await createFaceLandmarker();
        faceRef.current = landmarker;
        setDelegate(delegate);
      }
      if (poseRef.current === undefined) poseRef.current = await createPoseLandmarker();
      if (painModelRef.current === undefined) {
        painModelRef.current = faceModelEnabled() ? await loadPainModel() : null; // null → action-unit rules
        setPainModel(painModelRef.current);
      }
      await ctxReady;

      const video = videoRef.current!;
      let audio: AudioEngine | null = null;
      if (source === "camera") {
        const { stream, micOk } = await openCamera(video);
        streamRef.current = stream;
        audio = micOk ? await AudioEngine.fromStream(stream) : null;
      } else {
        await openDemoVideo(video, clip!.url);
        audio = await AudioEngine.fromMediaElement(video);
      }
      audioRef.current = audio;

      const m = new Monitor({ video, overlay: overlayRef.current!, face: faceRef.current, pose: poseRef.current, audio, painModel: painModelRef.current }, bedId);
      m.showMesh = mesh;
      m.subscribe(setLive);
      m.start();
      monitorRef.current = m;
      void keepScreenOn();
      setPhase("running");
    } catch (e) {
      stopStream(streamRef.current);
      setError(e instanceof CameraError
        ? { title: e.message, hint: e.hint }
        : { title: "The face model couldn't load.", hint: "Run npm run assets on the laptop, then reload this page." });
      setPhase("error");
    }
  };

  const pause = () => {
    monitorRef.current?.stop();
    monitorRef.current = null;
    audioRef.current?.dispose();
    audioRef.current = null;
    stopStream(streamRef.current);
    streamRef.current = null;
    videoRef.current?.pause();
    releaseScreen();
    if (calib && "left" in calib) void api.calibrate(bedId, "cancel").catch(() => {});
    setCalib(null);
    setPhase("paused");
  };

  useEffect(() => () => { monitorRef.current?.stop(); audioRef.current?.dispose(); stopStream(streamRef.current); }, []);

  // Baseline calibration: patient at rest for 60 s; the backend stores mean/std per signal.
  const calibrate = async () => {
    try {
      await api.calibrate(bedId, "start");
    } catch (e) {
      setCalib({ failed: `Couldn't start calibration (${(e as Error).message}).` });
      return;
    }
    const startedAt = Date.now();
    setCalib({ left: CALIBRATION_S });
    const tick = window.setInterval(async () => {
      const left = CALIBRATION_S - Math.floor((Date.now() - startedAt) / 1000);
      if (!monitorRef.current) return window.clearInterval(tick);
      if (left > 0) return setCalib({ left });
      window.clearInterval(tick);
      try {
        const r = await api.calibrate(bedId, "finish");
        const parts = Object.entries(r.baselines ?? {}).map(([k, b]) => `${k} ${(b.mean * 100).toFixed(0)}±${(b.std * 100).toFixed(0)}`);
        setCalib({ done: `Baseline saved · ${parts.join(" · ") || "resting levels stored"}` });
        loadBeds();
      } catch (e) {
        setCalib({ failed: `Calibration didn't finish (${(e as Error).message}). Keep the patient in view and try again.` });
      }
    }, 1000);
  };

  const resp = live?.lastSend?.ok ? live.lastSend.response : undefined;
  const t = tone(resp?.score, resp?.threshold ?? 6);
  const running = phase === "running";
  const stale = live?.lastSend && now - live.lastSend.at > 6000;
  const bed = beds.find((b) => b.id === bedId);
  const calibrating = calib !== null && "left" in calib;
  const demo = source === "demo";

  const conn = !running
    ? { cls: "idle", text: phase === "paused" ? "Paused" : "Not monitoring" }
    : !live?.lastSend
      ? { cls: "idle", text: "Starting…" }
      : live.lastSend.ok && !stale
        ? { cls: "ok", text: "Sending to ward" }
        : { cls: "bad", text: "Server unreachable" };

  const voiceNote = !running ? "–"
    : !live?.micOk ? "microphone off: face and motion only"
    : live.noiseProgress < 1 ? `learning room noise… ${Math.round(live.noiseProgress * 100)}%`
    : live.voiceLabel ?? "listening";
  const motionNote = !running ? "–"
    : !live?.poseOk ? "pose model unavailable"
    : !live.poseVisible && live.motionScore === null ? "upper body not in view"
    : live.motionCues.join(" · ") || "calm";

  return (
    <div className="app">
      <header className="bar">
        <div className="brand">
          <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M4 18h6l3-8 4 14 3-9 2 3h6" fill="none" stroke="var(--calm)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span>SilentSignal</span>
        </div>
        <label className="bed-select">
          <span className="sr-only">Bed</span>
          <select value={bedId} onChange={(e) => setBedId(e.target.value)} disabled={calibrating}>
            {(beds.length ? beds : FALLBACK_BEDS).map((b) => (
              <option key={b.id} value={b.id}>Bed {b.id}{b.patient ? ` · ${b.patient.name}` : ""}</option>
            ))}
          </select>
        </label>
        <span className={`conn conn--${conn.cls}`} role="status" title={conn.text}><i /><span className="conn__text">{conn.text}</span></span>
      </header>

      <section className={`stage ${running ? "stage--live" : ""} ${demo ? "stage--demo" : ""}`} aria-label="Camera preview">
        <video ref={videoRef} className="stage__video" playsInline aria-hidden="true" />
        <canvas ref={overlayRef} className="stage__overlay" aria-hidden="true" />
        <span className="badge badge--privacy">Processed on this phone · video never leaves it</span>
        {running && demo && <span className="badge badge--demo">Demo video</span>}
        {running && painModel?.metadata.synthetic && (
          <span className="badge badge--demo badge--model" title="Face score from a classifier trained on synthetic data">Synthetic face model · demo only</span>
        )}

        {running && live && !live.faceVisible && <span className="badge badge--warn badge--low">Face not visible</span>}
        {running && live?.lightOk === false && live.faceVisible && <span className="badge badge--warn badge--low">Low light: accuracy reduced</span>}
        {calib && "left" in calib && (
          <div className="calib-ring" role="timer" aria-live="polite">
            <b>{calib.left}</b>
            <small>Calibrating · patient at rest</small>
          </div>
        )}

        {!running && (
          <div className="stage__cover">
            {phase === "error" && error ? (
              <>
                <h1>{error.title}</h1>
                <p>{error.hint}</p>
              </>
            ) : (
              <>
                <h1>{phase === "paused" ? "Monitoring paused" : `Ready for Bed ${bedId}`}</h1>
                <p>{bed?.patient ? `${bed.patient.name}, ${bed.patient.age} · ${bed.patient.condition}` : "Point the camera at the patient's face and upper body."}</p>
              </>
            )}

            <div className="seg" role="radiogroup" aria-label="Input">
              <button role="radio" aria-checked={!demo} className="seg__btn" onClick={() => setSource("camera")}>Camera + mic</button>
              <button role="radio" aria-checked={demo} className="seg__btn" onClick={() => setSource("demo")}>Demo video</button>
            </div>
            {demo && (
              <div className="clips">
                {clips.length > 0 && (
                  <select value={clip?.url ?? ""} onChange={(e) => setClip(clips.find((c) => c.url === e.target.value) ?? null)} aria-label="Demo clip">
                    {clips.map((c) => <option key={c.url} value={c.url}>{c.name}</option>)}
                  </select>
                )}
                <label className="file-btn">
                  Choose video file…
                  <input type="file" accept="video/*" onChange={(e) => pickFile(e.target.files?.[0])} />
                </label>
                {clips.length === 0 && <p className="muted">No clips in silentsignal/demo yet. Choose a file, or see demo/README.md to record one.</p>}
              </div>
            )}

            <button className="btn btn--primary btn--big" onClick={start} disabled={phase === "loading" || (demo && !clip)}>
              {phase === "loading" ? "Loading models…" : phase === "paused" || phase === "error" ? "Resume monitoring" : "Start monitoring"}
            </button>
            {bedsError && <p className="muted">Can't reach the SilentSignal server. Monitoring will start, and scores send once it's back.</p>}
          </div>
        )}
      </section>

      <section className={`readout readout--${t}`} aria-label="Current readings">
        <div className="readout__score">
          <span className="label">Discomfort</span>
          <span className="big">{resp?.score === null || resp?.score === undefined ? "–" : resp.score.toFixed(1)}<small>/10</small></span>
        </div>
        <div className="readout__painad">
          <span className="label">PAINAD partial</span>
          <span className="mid">{resp ? resp.painad.total : "–"}<small>/6</small></span>
          <span className="tiny">breathing &amp; consolability: nurse check</span>
        </div>
        {now < alertFlashUntil && <div className="alerted" role="alert">Nurses alerted</div>}
      </section>

      <section className="signals" aria-label="Signals">
        <Signal name="Face" color="var(--face)" value={running ? live?.faceNow ?? null : null}
          note={running ? (live?.faceVisible ? (live.lastSummary?.face.cues.join(" · ") || "no pain cues") : "face not visible") : "–"} />
        <Signal name="Voice" color="var(--voice)" value={running && live?.micOk ? live.voiceNow : null} note={voiceNote}
          alert={live?.voiceLabel && live.voiceLabel !== "quiet" ? live.voiceLabel : undefined} />
        <Signal name="Motion" color="var(--motion)" value={running ? live?.motionScore ?? null : null} note={motionNote} />
      </section>

      <section className="controls">
        {running ? (
          <button className="btn" onClick={pause}>Pause</button>
        ) : (
          <button className="btn" onClick={start} disabled={phase === "loading" || (demo && !clip)}>Start</button>
        )}
        <button className="btn" aria-pressed={mesh} onClick={() => setMesh((m) => !m)}>{mesh ? "Hide overlay" : "Show overlay"}</button>
        <button className="btn" onClick={calibrate} disabled={!running || calibrating}>
          {calibrating ? "Calibrating…" : `Calibrate baseline (${CALIBRATION_S} s)`}
        </button>
        <div className="comfort">
          <button className="btn btn--soft" onClick={() => playComfort(comfortLang)} title={COMFORT_LINES[comfortLang]}>
            Comfort message
          </button>
          <select value={comfortLang} onChange={(e) => setComfortLang(e.target.value as ComfortLang)} aria-label="Comfort message language">
            <option value="en">EN</option>
            <option value="ta">தமிழ்</option>
            <option value="hi">हिन्दी</option>
          </select>
        </div>
      </section>
      {calib && "done" in calib && <p className="note note--ok">{calib.done}</p>}
      {calib && "failed" in calib && <p className="note note--bad" role="alert">{calib.failed}</p>}

      <footer className="foot">
        <span><b>Decision support, not a diagnosis.</b> Only scores and cue words are sent to the ward.</span>
        {running && <span className="tech">{live?.fps ?? 0} fps · {delegate}{live?.poseOk ? " · pose" : ""}{painModel ? ` · face: trained ${painModel.kind}` : " · face: AU rules"}{live?.micOk ? " · mic" : ""} · {live?.sent ?? 0} sent</span>}
      </footer>
    </div>
  );
}

function Signal({ name, color, value, note, alert }: { name: string; color: string; value: number | null; note: string; alert?: string }) {
  return (
    <div className="sig">
      <div className="sig__head">
        <span className="sig__name"><i style={{ background: color }} />{name}{alert && <em className="sig__flag">{alert}</em>}</span>
        <span className="sig__val">{value === null ? "" : Math.round(value * 100)}</span>
      </div>
      <div className="sig__track">{value !== null && <div className="sig__fill" style={{ width: `${value * 100}%`, background: color }} />}</div>
      <div className="sig__note">{note}</div>
    </div>
  );
}
