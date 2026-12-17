import { useId } from "react";
import { useTranslation } from "react-i18next";

import { OFFLINE_ACTIONS, PROCTORING_MODES, RISK_PROFILES } from "../../lib/exams/proctoringRules";
import type { OfflineAction, ProctoringMode, RiskProfile } from "../../lib/types";

/**
 * Editable pieces of the proctoring rules, shared by the policy form («Политики») and the
 * step «Правила прокторинга» of an exam: the same choices, help texts and look in both places.
 */

interface ProctoringModeChoicesProps {
  value: string;
  onChange: (mode: ProctoringMode) => void;
  /** Accessible name of the group (the visible heading is the card title). */
  label: string;
}

/** «Когда ИИ замечает нарушение»: the proctoring mode as a stack of choices with help. */
export function ProctoringModeChoices({ value, onChange, label }: ProctoringModeChoicesProps) {
  const { t } = useTranslation();
  const name = useId();
  return (
    <div className="ap-choice-stack" role="radiogroup" aria-label={label}>
      {PROCTORING_MODES.map((mode) => (
        <label key={mode} className="choice">
          <input type="radio" name={name} value={mode} checked={value === mode} onChange={() => onChange(mode)} />
          <span>
            <b>{t(`policies.modes.${mode}`)}</b>
            <small className="block muted">{t(`policies.modeHelp.${mode}`)}</small>
          </span>
        </label>
      ))}
    </div>
  );
}

/** A separate AI switch preserves the selected mode and individual detector preferences. */
export function DisableAiSwitch({ checked, onChange }: { checked: boolean; onChange?: (disabled: boolean) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const helpId = useId();
  return (
    <div className="ap-switch-row">
      <span>
        <label htmlFor={id}>{t("policies.disableAi")}</label>
        <small id={helpId}>{t("policies.disableAiHelp")}</small>
      </span>
      <input id={id} type="checkbox" className="ap-switch" checked={checked} disabled={!onChange}
        aria-describedby={helpId} onChange={(event) => onChange?.(event.target.checked)} />
    </div>
  );
}

interface RiskProfileSegmentsProps {
  value: string;
  onChange: (profile: RiskProfile) => void;
  label: string;
}

/** «Чувствительность ИИ»: the risk profile as a segmented control. */
export function RiskProfileSegments({ value, onChange, label }: RiskProfileSegmentsProps) {
  const { t } = useTranslation();
  const name = useId();
  return (
    <div className="ap-seg" role="radiogroup" aria-label={label}>
      {RISK_PROFILES.map((item) => (
        <label key={item} className="ap-seg-option">
          <input type="radio" name={name} value={item} checked={value === item} onChange={() => onChange(item)} />
          <span>{t(`adminUi.profile.seg.${item}`)}</span>
        </label>
      ))}
    </div>
  );
}

interface BrowserControlSwitchesProps {
  requireFullscreen: boolean;
  allowCopyPaste: boolean;
  onChange: (patch: { require_fullscreen?: boolean; allow_copy_paste?: boolean }) => void;
}

/** «Контроль браузера»: the full-screen requirement and copy/paste as switch rows. */
export function BrowserControlSwitches({ requireFullscreen, allowCopyPaste, onChange }: BrowserControlSwitchesProps) {
  const { t } = useTranslation();
  const ids = { fullscreen: useId(), fullscreenHelp: useId(), copyPaste: useId(), copyPasteHelp: useId() };
  return (
    <>
      <div className="ap-switch-row">
        <span>
          <label htmlFor={ids.fullscreen}>{t("policies.requireFullscreen")}</label>
          <small id={ids.fullscreenHelp}>{t("policies.requireFullscreenHelp")}</small>
        </span>
        <input
          id={ids.fullscreen}
          type="checkbox"
          className="ap-switch"
          aria-describedby={ids.fullscreenHelp}
          checked={requireFullscreen}
          onChange={(event) => onChange({ require_fullscreen: event.target.checked })}
        />
      </div>
      <div className="ap-switch-row">
        <span>
          <label htmlFor={ids.copyPaste}>{t("policies.allowCopyPaste")}</label>
          <small id={ids.copyPasteHelp}>{t("policies.allowCopyPasteHelp")}</small>
        </span>
        <input
          id={ids.copyPaste}
          type="checkbox"
          className="ap-switch"
          aria-describedby={ids.copyPasteHelp}
          checked={allowCopyPaste}
          onChange={(event) => onChange({ allow_copy_paste: event.target.checked })}
        />
      </div>
    </>
  );
}

interface OfflineChoicesProps {
  action: OfflineAction | string;
  minutes: number;
  onChange: (patch: { offline_action?: OfflineAction; offline_terminate_minutes?: number }) => void;
  label: string;
}

/** «Потеря связи»: what happens to an offline attempt and, for TERMINATE, after how many minutes. */
export function OfflineChoices({ action, minutes, onChange, label }: OfflineChoicesProps) {
  const { t } = useTranslation();
  const name = useId();
  const minutesId = useId();
  return (
    <>
      <p className="ap-card-note">{t("policies.offlineHelp")}</p>
      <div className="ap-choice-stack" role="radiogroup" aria-label={label}>
        {OFFLINE_ACTIONS.map((value) => (
          <label key={value} className="choice">
            <input type="radio" name={name} value={value} checked={action === value} onChange={() => onChange({ offline_action: value })} />
            <span>{t(`policies.offlineActions.${value}`)}</span>
          </label>
        ))}
      </div>
      <div className="field">
        <label htmlFor={minutesId}>{t("policies.offlineMinutes")}</label>
        <input
          id={minutesId}
          type="number"
          min={1}
          max={240}
          value={minutes}
          disabled={action !== "TERMINATE"}
          onChange={(event) => onChange({ offline_terminate_minutes: Number(event.target.value) })}
          required
        />
      </div>
    </>
  );
}
