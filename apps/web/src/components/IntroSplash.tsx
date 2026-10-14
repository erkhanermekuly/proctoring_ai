import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { OrnRule } from "../design/ornament/Ornament";
import { BrandMark } from "./BrandLogo";
import "../styles/intro.css";

/** Сколько длится заставка до начала растворения (таймлайн — в styles/intro.css). */
const HOLD_MS = 5200;
const LEAVE_MS = 800;
/** Кадр заставки: механическая рука и рука человека тянутся к знаку ИИ (public/intro/hands-hd.jpg). */
const PHOTO = "/intro/hands-hd.jpg";

interface IntroSplashProps {
  onDone: () => void;
}

/**
 * Заставка при открытии сайта: на тёмном фоне с ковровым орнаментом две половины кадра —
 * механическая рука слева и рука человека справа — медленно съезжаются из темноты (их внутренние
 * края размыты, под ними проявляется цельный кадр), в точке касания вспыхивает свет, затем проявляется «Proctoring AI», и экран растворяется в страницу
 * входа под ним. Щелчок, Escape, Enter или кнопка «Пропустить» завершают заставку сразу; при
 * prefers-reduced-motion она не показывается (lib/intro.ts).
 */
export function IntroSplash({ onDone }: IntroSplashProps) {
  const { t } = useTranslation();
  const [leaving, setLeaving] = useState(false);
  const done = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const finish = useCallback(() => {
    if (done.current) return;
    done.current = true;
    setLeaving(true);
    window.setTimeout(() => onDoneRef.current(), LEAVE_MS);
  }, []);

  useEffect(() => {
    const hold = window.setTimeout(finish, HOLD_MS);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") finish();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(hold);
      document.removeEventListener("keydown", onKey);
    };
  }, [finish]);

  return (
    <div className={`intro${leaving ? " leave" : ""}`} role="presentation" onClick={finish}>
      <div className="intro-bg orn-carpet" />
      <div className="intro-photo" aria-hidden="true">
        <img className="intro-full" src={PHOTO} alt="" decoding="async" />
        <img className="intro-half intro-half-left" src={PHOTO} alt="" decoding="async" />
        <img className="intro-half intro-half-right" src={PHOTO} alt="" decoding="async" />
        <span className="intro-beam" />
        <span className="intro-burst" />
      </div>
      <div className="intro-word">
        <div className="intro-word-brand">
          <BrandMark size={44} className="intro-mark" />
          <h1>
            Proctoring <span className="intro-ai">AI</span>
          </h1>
        </div>
        <OrnRule className="intro-rule" />
        <p>{t("app.tagline")}</p>
      </div>
      <button type="button" className="intro-skip" onClick={finish}>
        {t("intro.skip")}
      </button>
    </div>
  );
}
