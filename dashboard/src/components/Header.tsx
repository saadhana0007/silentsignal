import { useEffect, useState } from "react";
import { clock, LANGS } from "../format";
import { chime, enableNotifications, notificationsSupported, speakAlert, systemNotify, unlockAudio } from "../notify";
import { useStore } from "../store";
import { IconBell, IconSound, Mark } from "./Icons";

const CONN_LABEL = { connecting: "Connecting…", live: "Live", down: "Reconnecting" };

export function Header() {
  const { conn, now, lang, setLang, state, dispatch } = useStore();
  const [sound, setSound] = useState(false);
  const [notify, setNotify] = useState(notificationsSupported() && Notification.permission === "granted");

  // Fire outputs once per newly arrived alert.
  useEffect(() => {
    if (!state.newAlertIds.length) return;
    const ids = [...state.newAlertIds];
    dispatch({ kind: "consumed", ids });
    for (const id of ids) {
      const a = state.alerts[id];
      if (!a) continue;
      if (sound) {
        chime();
        window.setTimeout(() => speakAlert(a, lang), 1300);
      }
      if (notify) systemNotify(a, lang);
    }
  }, [state.newAlertIds, state.alerts, sound, notify, lang, dispatch]);

  const toggleSound = async () => {
    if (sound) return setSound(false);
    const ok = await unlockAudio();
    setSound(ok);
    if (ok) chime();
  };

  const toggleNotify = async () => {
    if (notify) return setNotify(false);
    setNotify(await enableNotifications());
  };

  return (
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
      {notificationsSupported() && (
        <button className="toggle" aria-pressed={notify} onClick={toggleNotify} title="System notifications">
          <IconBell /> <span className="toggle__text">{notify ? "Notifications on" : "Notify me"}</span>
        </button>
      )}
    </header>
  );
}
