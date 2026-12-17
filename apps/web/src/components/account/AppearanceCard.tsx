import { useId, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";

import {
  BACKGROUNDS,
  MAX_TRANSPARENCY,
  imageFileToDataUrl,
  resetAppearance,
  setAppearance,
  useAppearance,
  type Background,
} from "../../lib/appearance";
import { Alert } from "../Alert";

/** Личное оформление: фон рабочей области и прозрачность панелей (хранится в этом браузере). */
export function AppearanceCard() {
  const { t } = useTranslation();
  const appearance = useAppearance();
  const fileInput = useRef<HTMLInputElement>(null);
  const rangeId = useId();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function choose(background: Background) {
    setError(null);
    if (background === "custom" && !appearance.image) {
      fileInput.current?.click();
      return;
    }
    setAppearance({ background });
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const image = await imageFileToDataUrl(file);
      if (!setAppearance({ background: "custom", image })) setError(t("account.appearance.notSaved"));
    } catch {
      setError(t("account.appearance.badImage"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="content-card appearance-card">
      <div>
        <h3>{t("account.appearance.title")}</h3>
        <p className="muted">{t("account.appearance.intro")}</p>
      </div>

      <fieldset>
        <legend className="appearance-legend">{t("account.appearance.background")}</legend>
        <div className="appearance-swatches">
          {BACKGROUNDS.map((background) => (
            <label key={background} className="appearance-swatch">
              <input
                type="radio"
                name="app-background"
                value={background}
                checked={appearance.background === background}
                disabled={busy}
                onChange={() => choose(background)}
              />
              <span
                className={`appearance-preview swatch-${background}`}
                style={background === "custom" && appearance.image ? { backgroundImage: `url("${appearance.image}")` } : undefined}
                aria-hidden="true"
              />
              {t(`account.appearance.presets.${background}`)}
            </label>
          ))}
        </div>
        <input ref={fileInput} type="file" accept="image/*" hidden onChange={(event) => void onFile(event)} />
      </fieldset>

      {error && <Alert tone="error">{error}</Alert>}

      <div className="appearance-range">
        <label htmlFor={rangeId}>
          <span>{t("account.appearance.transparency")}</span>
          <span>{appearance.transparency}%</span>
        </label>
        <input
          id={rangeId}
          type="range"
          min={0}
          max={MAX_TRANSPARENCY}
          step={5}
          value={appearance.transparency}
          onChange={(event) => setAppearance({ transparency: Number(event.target.value) })}
        />
        <small>{t("account.appearance.transparencyHint")}</small>
      </div>

      <div className="button-row">
        {appearance.image && (
          <button type="button" className="secondary small" disabled={busy} onClick={() => fileInput.current?.click()}>
            {t("account.appearance.replaceImage")}
          </button>
        )}
        <button type="button" className="text-button small" onClick={resetAppearance}>
          {t("account.appearance.reset")}
        </button>
      </div>
    </section>
  );
}
