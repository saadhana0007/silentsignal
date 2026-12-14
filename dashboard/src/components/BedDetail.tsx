import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { clock, fmtScore, fmtSeconds, SIGNALS, STATE_LABEL } from "../format";
import { bedState, useStore } from "../store";
import type { ShiftSummary, Timeline } from "../types";
import { AlertCard } from "./AlertCard";
import { IconBack } from "./Icons";
import { TimelineChart } from "./TimelineChart";

const WINDOWS = [
  { label: "15 min", hours: 0.25 },
  { label: "1 h", hours: 1 },
  { label: "8 h", hours: 8 },
];

export function BedDetail({ bedId }: { bedId: string }) {
  const { state, now, lang } = useStore();
  const bed = state.beds[bedId];
  const [hours, setHours] = useState(1);
  const [tl, setTl] = useState<Timeline | null>(null);
  const [tlError, setTlError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ShiftSummary | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const alertsKey = Object.values(state.alerts).filter((a) => a.bed_id === bedId).map((a) => `${a.id}${a.status}`).join();

  const load = useCallback(() => {
    api.timeline(bedId, hours).then((t) => { setTl(t); setTlError(null); })
      .catch((e: Error) => setTlError(`Couldn't load the timeline (${e.message}).`));
  }, [bedId, hours]);

  useEffect(() => {
    load();
    const t = window.setInterval(load, 4000);
    return () => window.clearInterval(t);
  }, [load, alertsKey]);

  useEffect(() => setSummary(null), [bedId, lang]);

  if (!bed) {
    return (
      <main className="detail">
        <a className="back" href="#/"><IconBack /> Ward</a>
        <div className="empty"><strong>Bed {bedId} isn't on this ward</strong>Go back to the ward to pick a bed.</div>
      </main>
    );
  }

  const st = bedState(bed, now);
  const openAlerts = Object.values(state.alerts).filter((a) => a.bed_id === bedId && a.status === "open").sort((a, b) => b.ts - a.ts);
  const firstTs = tl?.points[0]?.ts;
  const to = now;
  const from = Math.max(now - hours * 3600, (firstTs ?? now - hours * 3600) - 30);
  const pastAlerts = [...(tl?.alerts ?? [])].reverse();

  const writeSummary = async () => {
    setSummaryBusy(true);
    setSummaryError(null);
    try {
      setSummary(await api.shiftSummary(bedId, lang));
    } catch (e) {
      setSummaryError(`Couldn't write the summary (${(e as Error).message}). Try again.`);
    } finally {
      setSummaryBusy(false);
    }
  };

  const copySummary = async () => {
    if (!summary) return;
    // Handover text is self-contained: bed, period and the decision-support caveat travel with it.
    const text = `${summary.summary}\n\n(SilentSignal, ${clock(now)}. Decision support, not a diagnosis.)`;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        // The nurse's phone opens the dashboard over plain http://<laptop-IP>, where the modern
        // clipboard API doesn't exist; the older copy command still works there.
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (!ok) throw new Error("copy refused");
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setSummaryError("Couldn't copy (the browser blocked clipboard access). Select the text and copy it instead.");
    }
  };

  return (
    <main className="detail">
      <a className="back" href="#/"><IconBack /> Ward</a>

      <div className="detail__head">
        <div className="detail__title">
          <div className="bed__no"><small>Bed</small>{bed.id}</div>
          <div>
            <h1>{bed.patient ? `${bed.patient.name}, ${bed.patient.age}` : "No patient"}</h1>
            <p>{bed.patient?.condition}{bed.patient?.notes ? ` · ${bed.patient.notes}` : ""}</p>
          </div>
        </div>
        <div className="stats">
          <div className={`tone--${st}`}>
            <div className="stat__label">Now · {STATE_LABEL[st]}</div>
            <div className="stat__val" style={{ color: "var(--state)" }}>{st === "offline" ? "–" : fmtScore(bed.score)}<small>/10</small></div>
          </div>
          <div>
            <div className="stat__label">PAINAD partial</div>
            <div className="stat__val">{st === "offline" || bed.painad_total === null ? "–" : bed.painad_total}<small>/6</small></div>
          </div>
          <div>
            <div className="stat__label">Alert at</div>
            <div className="stat__val">{bed.threshold.toFixed(1)}</div>
          </div>
          <div>
            <div className="stat__label">Baseline</div>
            <div className="stat__val" style={{ fontSize: 22, paddingTop: 12 }}>
              {bed.calibrating ? "Calibrating…" : bed.calibrated ? "Personal" : "Default"}
            </div>
          </div>
        </div>
      </div>

      <section className="panel" aria-label="Pain timeline">
        <div className="panel__head">
          <h2>Pain timeline</h2>
          <div className="seg" role="group" aria-label="Time window">
            {WINDOWS.map((w) => (
              <button key={w.hours} className="seg__btn" aria-pressed={hours === w.hours} onClick={() => setHours(w.hours)}>{w.label}</button>
            ))}
          </div>
        </div>
        {tlError && <p className="muted" role="alert">{tlError}</p>}
        {tl && tl.points.length > 0 && <TimelineChart data={tl} threshold={bed.threshold} from={from} to={to} />}
        {tl && tl.points.length === 0 && (
          <div className="empty"><strong>No readings in this window</strong>Readings appear once the bedside device for Bed {bed.id} is sending.</div>
        )}
      </section>

      <div className="detail__cols">
        <section className="panel" aria-label="Alerts for this bed">
          <div className="panel__head"><h2>Alerts in this window</h2></div>
          {openAlerts.map((a) => <AlertCard key={a.id} alert={a} />)}
          {pastAlerts.length === 0 && <p className="muted">No alerts in this window.</p>}
          {pastAlerts.map((a) => {
            const full = state.alerts[a.id];
            const action = tl?.actions.find((f) => f.alert_id === a.id);
            return (
              <details key={a.id} className="why">
                <summary>
                  <span className="why__score">{Math.round(a.score)}</span>
                  <span>{clock(a.ts, true)}</span>
                  <span className={`why__status why__status--${a.status}`}>{a.status}</span>
                </summary>
                <div className="why__body">
                  <p className="alert__reason" lang={lang} style={{ fontSize: 16 }}>{full?.reasons[lang] ?? a.reason}</p>
                  <div className="breakdown">
                    {SIGNALS.map((s) => {
                      const cues = a.cues.filter((c) => c.signal === s.key);
                      return (
                        <div key={s.key} className="breakdown__row">
                          <span className="breakdown__sig"><i style={{ background: s.color }} />{s.label}</span>
                          <span>
                            PAINAD item <b>{a.painad[s.key]}/2</b>
                            {cues.length ? " · " + cues.map((c) => `${c.cue} (${fmtSeconds(c.seconds)})`).join(", ")
                              : <span className="breakdown__none"> · no cue fired</span>}
                          </span>
                        </div>
                      );
                    })}
                    <div className="breakdown__row">
                      <span className="breakdown__sig">Not measured</span>
                      <span className="muted">Breathing and consolability: nurse to assess.</span>
                    </div>
                    {full && (
                      <div className="breakdown__row">
                        <span className="breakdown__sig">Model check</span>
                        <span>{full.level} pain ({Math.round(full.level_confidence * 100)}% confidence) · threshold was {a.painad && full.threshold.toFixed(1)}</span>
                      </div>
                    )}
                    {action && (
                      <div className="breakdown__row">
                        <span className="breakdown__sig">Nurse</span>
                        <span>{action.action === "confirm" ? "Confirmed" : "Dismissed"} at {clock(action.ts)}{action.note ? ` · “${action.note}”` : ""}</span>
                      </div>
                    )}
                  </div>
                </div>
              </details>
            );
          })}
        </section>

        <section className="panel" aria-label="Shift summary">
          <div className="panel__head">
            <h2>Shift summary for rounds</h2>
          </div>
          {summary ? (
            <>
              <dl className="sumstats">
                <div><dt>Average</dt><dd>{summary.stats.mean_score.toFixed(1)}<small>/10</small></dd></div>
                <div><dt>Peak</dt><dd>{summary.stats.peak_score.toFixed(1)}<small>/10</small></dd></div>
                <div>
                  <dt>Alerts</dt>
                  <dd>{summary.stats.alerts}</dd>
                  <span className="sumstats__sub">{summary.stats.confirmed} confirmed · {summary.stats.dismissed} dismissed{summary.stats.open ? ` · ${summary.stats.open} open` : ""}</span>
                </div>
              </dl>
              <p className="summary-text" lang={lang}>{summary.summary}</p>
              <p className="muted">
                {summary.source === "gemini" ? "Written by Gemini from scores and alerts only (no name or condition sent)." : "Standard summary (Gemini unavailable)."}{" "}
                Last {summary.stats.hours} h, {summary.stats.samples} readings. Decision support, not a diagnosis.
              </p>
            </>
          ) : (
            <p className="muted">Summarises the last 8 hours for this bed: score trend, alerts and nurse actions.</p>
          )}
          {summaryError && <p className="muted" role="alert">{summaryError}</p>}
          <div className="sumactions">
            <button className="btn" onClick={writeSummary} disabled={summaryBusy}>
              {summaryBusy ? "Writing summary…" : summary ? "Rewrite summary" : "Write shift summary"}
            </button>
            {summary && (
              <button className="btn btn--ghost" onClick={copySummary}>{copied ? "Copied" : "Copy for handover"}</button>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
