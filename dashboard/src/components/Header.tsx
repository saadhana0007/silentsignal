import { useEffect, useRef, useState } from "react";
import { clock, LANGS } from "../format";
import {
  announceAlert, announcedHere, chime, claimAlert, enableNotifications, isSpeakerTab, notifyState, prefs, setTitleCount, systemNotify, unlockAudio,
} from "../notify";
import { useStore } from "../store";
import { IconBell, IconSound, Mark } from "./Icons";

const CONN_LABEL = { connecting: "Connecting…", live: "Live", down: "Reconnecting" };
/** An alert nobody has confirmed or dismissed chimes and notifies again this often. */
const REMIND_MS = 60_000;

export function Header() {
  const { conn, now, lang, setLang, state, dispatch } = useStore();
  const [sound, setSound] = useState(false); // audio needs a click on every page load
  const [notifyWanted, setNotifyWanted] = useState(() => prefs.get("notify") || notifyState(true) === "on");
  const notify = notifyState(notifyWanted);
  const reminded = useRef(new Map<number, number>());

  // Fire outputs once per newly arrived alert.
  useEffect(() => {
    if (!state.newAlertIds.length) return;
    const ids = [...state.newAlertIds];
    dispatch({ kind: "consumed", ids });
    for (const id of ids) {
      const a = state.alerts[id];
      if (!a) continue;
      reminded.current.set(id, Date.now());
      if (sound && isSpeakerTab()) {
        void claimAlert(a).then((mine) => {
          if (!mine) return; // another dashboard in the ward is speaking this one
          chime();
          window.setTimeout(() => announceAlert(a, lang), 1300);
        });
      }
      if (notify === "on") void systemNotify(a, lang);
    }
  }, [state.newAlertIds, state.alerts, sound, notify, lang, dispatch]);

  // Reminders for alerts still open, and the open count in the tab title.
  const open = Object.values(state.alerts).filter((a) => a.status === "open");
  useEffect(() => {
    setTitleCount(open.length);
    const t = Date.now();
    for (const a of open) {
      const last = reminded.current.get(a.id);
      if (last === undefined) {
        reminded.current.set(a.id, t); // alerts loaded with the page: remind from now on
      } else if (t - last >= REMIND_MS) {
        reminded.current.set(a.id, t);
        if (sound && isSpeakerTab() && announcedHere(a.id)) chime();
        if (notify === "on") void systemNotify(a, lang, true);
      }
    }
  }, [now, open, sound, notify, lang]);

  const turnOnSound = async () => {
    const ok = await unlockAudio();
    setSound(ok);
    prefs.set("sound", ok);
    if (ok) chime();
    return ok;
  };
  const turnOnNotify = async () => {
    const ok = await enableNotifications();
    setNotifyWanted(ok);
    prefs.set("notify", ok);
    return ok;
  };
  const toggleSound = async () => {
    if (!sound) return void turnOnSound();
    setSound(false);
    prefs.set("sound", false);
  };
  const toggleNotify = async () => {
    if (notify !== "on") return void turnOnNotify();
    setNotifyWanted(false);
    prefs.set("notify", false);
  };
  const turnOnAll = async () => {
    await turnOnSound(); // first, while the click still counts as a user gesture
    if (notify === "off") await turnOnNotify();
  };

  const needsSound = !sound;
  const needsNotify = notify === "off";
  return (
    <>
      <header className="topbar">
        <a className="brand" href="#/">
          <Mark />
          <span className="brand__name">SilentSignal</span>
          <span className="brand__ward">Ward A · night</span>
        </a>
        <span className="clock" aria-label="Current time">{clock(now)}</span>
        <span className={`pill pill--${conn}`} role="status"><i className="pill__dot" />{CONN_LABEL[conn]}</span>
        <span className="topbar__spacer" />

        <div className="seg" role="group" aria-label="Alert language">
          {LANGS.map((l) => (
            <button key={l.code} className="seg__btn" aria-pressed={lang === l.code} onClick={() => setLang(l.code)} lang={l.code}>
              {l.label}
            </button>
          ))}
        </div>
        <button className="toggle" aria-pressed={sound} onClick={toggleSound} title="Chime and spoken alert">
          <IconSound on={sound} /> <span className="toggle__text">{sound ? "Sound on" : "Sound off"}</span>
        </button>
        {notify !== "unsupported" && (
          <button className="toggle" aria-pressed={notify === "on"} onClick={toggleNotify} disabled={notify === "blocked"}
            title={notify === "blocked" ? "Notifications are blocked for this site in the browser settings" : "System notifications"}>
            <IconBell /> <span className="toggle__text">{notify === "on" ? "Notifications on" : notify === "blocked" ? "Blocked" : "Notify me"}</span>
          </button>
        )}
      </header>

      {(needsSound || needsNotify) && (
        <div className="alertbar" role="region" aria-label="Alert settings">
          <span>
            <strong>Alerts are {needsSound && needsNotify ? "silent" : needsSound ? "silent" : "only on this screen"}.</strong>{" "}
            {needsSound && needsNotify ? "Turn on the chime, spoken reason and pop-up notifications for this screen."
              : needsSound ? "Turn on the chime and spoken reason (browsers need one click after each reload)."
              : "Turn on pop-up notifications so alerts reach you in other tabs and apps."}
            {notify === "unsupported" && " This address can't show pop-up notifications (they need HTTPS or localhost); use the phone push in the README."}
            {notify === "blocked" && " Pop-up notifications are blocked for this site in the browser's settings."}
          </span>
          <button className="btn btn--watch" onClick={turnOnAll}>Turn on alerts</button>
        </div>
      )}
    </>
  );
}
