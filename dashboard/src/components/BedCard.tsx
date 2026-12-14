import { ago, fmtScore, SIGNALS, STATE_LABEL } from "../format";
import { bedState } from "../store";
import type { Bed } from "../types";
import { Trace } from "./Trace";

const STATE_COLOR = { green: "var(--calm)", amber: "var(--watch)", red: "var(--alarm)", offline: "var(--offline)", unknown: "var(--offline)" };

export function BedCard({ bed, now }: { bed: Bed; now: number }) {
  const state = bedState(bed, now);
  const sig = bed.latest?.signals;
  const faceHidden = sig && sig.face.score === null;
  const live = state !== "offline";

  return (
    <a className={`bed bed--${state}`} href={`#/bed/${bed.id}`} aria-label={`Bed ${bed.id}, ${STATE_LABEL[state]}, open detail`}>
      <div className="bed__top">
        <div className="bed__no"><small>Bed</small>{bed.id}</div>
        <div className="bed__who">
          <div className="bed__name">{bed.patient ? `${bed.patient.name}, ${bed.patient.age}` : "No patient"}</div>
          <div className="bed__cond" title={bed.patient?.condition}>{bed.patient?.condition}</div>
        </div>
        <div className="bed__score">
          <div className="bed__num">{live ? fmtScore(bed.score) : "–"}<span>/10</span></div>
          <div className="bed__state">{STATE_LABEL[state]}</div>
        </div>
      </div>

      <Trace id={bed.id} points={bed.sparkline} threshold={bed.threshold} now={now} color={STATE_COLOR[state]} />

      <div className="bars">
        {SIGNALS.map(({ key, label }) => {
          const v = sig?.[key].score ?? null;
          return (
            <div key={key} className={`bar bar--${key}`}>
              <div className="bar__label">
                <span>{label}</span>
                <span>{v === null ? "" : Math.round(v * 100)}</span>
              </div>
              {v === null || !live ? (
                <div className="bar__na">{key === "face" && faceHidden ? "face not visible" : "–"}</div>
              ) : (
                <div className="bar__track"><div className="bar__fill" style={{ width: `${v * 100}%` }} /></div>
              )}
            </div>
          );
        })}
      </div>

      <div className="bed__foot">
        <span>PAINAD <b>{live && bed.painad_total !== null ? `${bed.painad_total}/6` : "–"}</b> partial</span>
        <span>Last alert <b>{ago(bed.last_alert_ts, now)}</b></span>
        {bed.threshold_offset > 0 && <span className="tag" title="Raised after dismissed alerts">threshold {bed.threshold.toFixed(1)}</span>}
        {bed.calibrating && <span className="tag tag--warn">calibrating</span>}
        {!bed.calibrated && !bed.calibrating && <span className="tag">no baseline</span>}
        {sig && live && sig.voice.label && sig.voice.label !== "quiet" && <span className="tag tag--warn">{sig.voice.label}</span>}
      </div>
    </a>
  );
}
