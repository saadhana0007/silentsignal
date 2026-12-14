import { useState } from "react";
import { api } from "../api";
import { clock, fmtSeconds } from "../format";
import { speakAlert, type SpokenWith } from "../notify";
import { useStore } from "../store";
import type { Alert, Lang } from "../types";

const LANG_NAME: Record<Lang, string> = { en: "English", ta: "Tamil", hi: "Hindi" };
import { IconCheck, IconPlay, IconX } from "./Icons";

const CHECK_LABEL: Record<string, string> = {
  reposition: "Reposition",
  "assess pain relief": "Assess pain relief",
  "check device or dressing": "Check device or dressing",
};

export function CueChips({ cues }: { cues: Alert["cues"] }) {
  return (
    <div className="chips">
      {cues.map((c) => (
        <span key={`${c.signal}-${c.cue}`} className={`chip chip--${c.signal}`}>
          {c.cue} <small>{fmtSeconds(c.seconds)}</small>
        </span>
      ))}
    </div>
  );
}

export function AlertCard({ alert }: { alert: Alert }) {
  const { state, lang, dispatch } = useStore();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"confirm" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [spoken, setSpoken] = useState<{ with: SpokenWith; lang: Lang } | null>(null);
  const bed = state.beds[alert.bed_id];
  const reason = alert.reasons[lang] ?? alert.reason;

  const act = async (action: "confirm" | "dismiss") => {
    setBusy(action);
    setError(null);
    try {
      const r = await api.feedback(alert.id, action, note.trim());
      dispatch({ kind: "alert", alert: r.alert }); // WS will also broadcast; this makes it instant
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Check the connection and try again.");
      setBusy(null);
    }
  };

  return (
    <article className="alert" aria-live="assertive" aria-labelledby={`alert-${alert.id}`}>
      <header className="alert__head">
        <a className="alert__bed" id={`alert-${alert.id}`} href={`#/bed/${alert.bed_id}`}>Bed {alert.bed_id}</a>
        {bed?.patient && <span className="alert__patient">{bed.patient.name}, {bed.patient.age}</span>}
        <time className="alert__time" dateTime={new Date(alert.ts * 1000).toISOString()}>{clock(alert.ts, true)}</time>
      </header>

      <div className="alert__score">
        <div className="alert__num">{Math.round(alert.score)}<span>/10</span></div>
        <div className="alert__painad">
          PAINAD partial <b>{alert.painad.total}/6</b>
          <br />
          breathing &amp; consolability: nurse check
        </div>
      </div>

      <p className="alert__reason" lang={lang}>{reason}</p>
      <CueChips cues={alert.cues} />
      <div className="check">
        {/* sentences normally end with the suggested check; show it separately only if missing */}
        {alert.reason_source === "gemini" && lang === "en" && !reason.toLowerCase().includes(alert.suggested_check) && (
          <>Suggested check: <b>{CHECK_LABEL[alert.suggested_check] ?? alert.suggested_check}</b> · </>
        )}
        <span className="alert__src">{alert.reason_source === "gemini" ? "worded by Gemini from cues only" : "standard wording"}</span>
      </div>

      <label className="sr-only" htmlFor={`note-${alert.id}`}>Note (optional)</label>
      <input id={`note-${alert.id}`} className="note" placeholder="Add a note (optional), e.g. repositioned"
        value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />

      <div className="actions">
        <button className="btn btn--ghost btn--icon" title="Play spoken alert" aria-label="Play spoken alert"
          onClick={async () => setSpoken({ with: await speakAlert(alert, lang), lang })}>
          <IconPlay />
        </button>
        <button className="btn" disabled={busy !== null} onClick={() => act("dismiss")}>
          <IconX /> {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
        </button>
        <button className="btn btn--confirm" disabled={busy !== null} onClick={() => act("confirm")}>
          <IconCheck /> {busy === "confirm" ? "Confirming…" : "Confirm pain"}
        </button>
      </div>
      {spoken?.with === "browser-english" && spoken.lang === lang && (
        <div className="muted">
          This device has no {LANG_NAME[lang]} voice, so the alert was read in English. Add an ElevenLabs key for spoken {LANG_NAME[lang]}.
        </div>
      )}
      {error && <div className="muted" role="alert">{error}</div>}
    </article>
  );
}
