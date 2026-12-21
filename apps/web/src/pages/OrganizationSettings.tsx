import { AdminEmail } from "../components/admin/AdminEmail";
import type { ProctoringSettings } from "../lib/types";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../api";
import { useAsyncData } from "../hooks/useAsyncData";
import { Alert } from "../components/Alert";
import { describeError } from "../lib/errors";
import { isLocalProfile } from "../proctoring/sessionPolicy";
import type { ExamDefaults } from "../components/authoring/exam/ExamWorkspace";
import "../styles/controls.css";

type Profile = "SERVER_ASSISTED" | "LOCAL_ONLY" | "HYBRID_IDENTITY";

/** Профили, которые администратор может выбрать: профиль адреса системы — нижняя граница. */
const ALLOWED: Record<Profile, Profile[]> = {
  SERVER_ASSISTED: ["SERVER_ASSISTED", "HYBRID_IDENTITY", "LOCAL_ONLY"],
  HYBRID_IDENTITY: ["HYBRID_IDENTITY", "LOCAL_ONLY"],
  LOCAL_ONLY: ["LOCAL_ONLY"],
};
type Values = {
  processing: { profile: Profile; paused: boolean };
  monitoring: NonNullable<ProctoringSettings["monitoring"]>;
  exam: ExamDefaults;
  generation: boolean;
  limit: number;
  followUp: boolean;
  oral: {
    total: number;
    seconds: number;
    speed: number;
    autoplay: boolean;
    handsFree: boolean;
  };
};
type Snapshot = {
  values: Values;
  revision: number;
  defaults: Values;
  ceiling: number;
  /** What this origin allows: its own profile is a floor; `conflicts` block LOCAL_ONLY. */
  processing: { deployment: Profile; conflicts: string[]; paused: boolean };
};
const url = "/organization-settings";

export default function OrganizationSettings({
  links,
  go,
}: {
  links: { id: string; label: string }[];
  go: (id: string) => void;
}) {
  const { t } = useTranslation();
  const data = useAsyncData((signal) => api<Snapshot>(url, { signal }), []);
  const [draft, edit] = useState<Values>();
  const [busy, lock] = useState(false);
  const [error, fail] = useState<unknown>();
  const [saved, mark] = useState(false);
  const snapshot = data.data;
  if (data.error)
    return (
      <Alert tone="error">
        {describeError(data.error, t)}{" "}
        <button onClick={data.reload}>{t("common.retry")}</button>
      </Alert>
    );
  if (!snapshot || data.loading)
    return <p role="status">{t("common.loading")}</p>;
  const v = draft ?? snapshot.values;
  const change = (patch: Partial<Values>) => {
    edit({ ...v, ...patch });
    mark(false);
  };
  const exam = (patch: Partial<ExamDefaults>) =>
    change({ exam: { ...v.exam, ...patch } });
  const oral = (patch: Partial<Values["oral"]>) =>
    change({ oral: { ...v.oral, ...patch } });
  const check = (label: string, value: boolean, set: (b: boolean) => void) => (
    <label className="org-check">
      <input
        type="checkbox"
        checked={value}
        onChange={(e) => set(e.target.checked)}
      />
      {t(label)}
    </label>
  );
  const number = (
    label: string,
    value: number,
    min: number,
    max: number,
    set: (n: number) => void,
  ) => (
    <label>
      {t(label)}{" "}
      <small>
        ({min}–{max})
      </small>
      <input
        type="number"
        required
        min={min}
        max={max}
        value={Number.isNaN(value) ? "" : value}
        onChange={(e) => set(e.target.valueAsNumber)}
      />
    </label>
  );
  const rules = v.monitoring;
  const monitor = (patch: Partial<Values["monitoring"]>) =>
    change({ monitoring: { ...rules, ...patch } });
  const conflict = error instanceof ApiError && error.code === "SETTINGS_CHANGED";
  const origin = snapshot.processing;
  const profiles = ALLOWED[origin.deployment as Profile] ?? ALLOWED.LOCAL_ONLY;
  const local = isLocalProfile(v.processing.profile);
  return (
    <div className="org-controls">
      <header>
        <h1>{t("controls.title")}</h1>
        <p>{t("controls.intro")}</p>
      </header>
      <AdminEmail dirty={!!draft} />
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!draft || busy || conflict) return;
          lock(true);
          fail(null);
          try {
            const next = await api<Snapshot>(url, {
              method: "PUT",
              body: JSON.stringify({
                revision: snapshot.revision,
                values: draft,
              }),
            });
            data.setData(next);
            edit(undefined);
            mark(true);
          } catch (err) {
            fail(err);
          } finally {
            lock(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          <legend>{t("controls.processing.title")}</legend>
          <label>
            {t("controls.processing.profile")}
            <select
              value={v.processing.profile}
              onChange={(e) => {
                const profile = e.target.value as Profile;
                // Пауза относится только к локальным профилям; сменить профиль во время паузы сервер не даст.
                change({
                  processing: { profile, paused: isLocalProfile(profile) && v.processing.paused },
                });
              }}
            >
              {profiles.map((profile) => (
                <option
                  key={profile}
                  value={profile}
                  disabled={isLocalProfile(profile) && origin.conflicts.length > 0 && v.processing.profile !== profile}
                >
                  {t("controls.processing." + profile)}
                </option>
              ))}
            </select>
          </label>
          <p className="hint">
            {t(
              origin.deployment === "LOCAL_ONLY"
                ? "controls.processing.fixed"
                : origin.deployment === "HYBRID_IDENTITY"
                  ? "controls.processing.fixedHybrid"
                : origin.conflicts.length > 0
                  ? "controls.processing.blocked"
                  : "controls.processing.hint",
              { settings: origin.conflicts.join(", ") },
            )}
          </p>
          {local && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={v.processing.paused}
                  onChange={(e) =>
                    change({ processing: { ...v.processing, paused: e.target.checked } })
                  }
                />{" "}
                {t("controls.processing.paused")}
              </label>
              <p className="hint">
                {t(origin.paused ? "controls.processing.pausedOrigin" : "controls.processing.pausedHint")}
              </p>
            </>
          )}
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("controls.exam")}</legend>
          <div className="org-grid">
            {number("authoring.exams.duration", v.exam.duration, 1, 1440, (n) =>
              exam({ duration: n }),
            )}
            {number(
              "authoring.exams.maxAttempts",
              v.exam.maxAttempts,
              1,
              100,
              (n) => exam({ maxAttempts: n }),
            )}
            <label>
              {t("authoring.exams.resultsVisibility")}
              <select
                value={v.exam.resultsVisibility}
                onChange={(e) =>
                  exam({
                    resultsVisibility: e.target
                      .value as ExamDefaults["resultsVisibility"],
                  })
                }
              >
                {["AFTER_GRADING", "IMMEDIATE", "HIDDEN"].map((k) => (
                  <option key={k} value={k}>
                    {t("authoring.visibility." + k)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="org-grid">
            {check(
              "authoring.exams.randomizeQuestions",
              v.exam.randomizeQuestions,
              (b) => exam({ randomizeQuestions: b }),
            )}
            {check(
              "authoring.exams.randomizeOptions",
              v.exam.randomizeOptions,
              (b) => exam({ randomizeOptions: b }),
            )}
          </div>
          <label>
            {t("authoring.exams.allowedMaterials")}
            <textarea
              rows={2}
              maxLength={10000}
              value={v.exam.allowedMaterials}
              onChange={(e) => exam({ allowedMaterials: e.target.value })}
            />
          </label>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("controls.devices")}</legend>
          <div className="org-grid">
            {check(
              "authoring.exams.require.camera",
              v.exam.requiresCamera,
              (b) => exam({ requiresCamera: b }),
            )}
            {check(
              "authoring.exams.require.microphone",
              v.exam.requiresMicrophone,
              (b) => exam({ requiresMicrophone: b }),
            )}
            {check(
              "authoring.exams.require.screen",
              v.exam.requiresScreenShare,
              (b) => exam({ requiresScreenShare: b }),
            )}
            {check(
              "authoring.exams.require.identity",
              v.exam.requiresIdentityCheck,
              (b) => exam({ requiresIdentityCheck: b }),
            )}
          </div>
          <button
            type="button"
            className="link"
            disabled={!!draft}
            onClick={() => go("policies")}
          >
            {t("controls.policies")} →
          </button>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("individual.events")}</legend>
          <p>{t("individual.help")}</p>
          <div className="org-grid">
            {Object.entries(rules.events).map(([key, on]) => (
              <div key={key}>
                {check("proctoring.eventType." + key, on, (b) =>
                  monitor({ events: { ...rules.events, [key]: b } }),
                )}
              </div>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("student.selfCam.alerts.label")}</legend>
          <p>{t("individual.warning")}</p>
          {Object.entries(rules.alerts).map(([key, on]) => (
            <div className="org-grid org-signal" key={key}>
              {check("student.selfCam.alerts." + key, on, (b) =>
                monitor({ alerts: { ...rules.alerts, [key]: b } }),
              )}
              {key in rules.delay &&
                number("individual.delay", rules.delay[key], 0, 10000, (n) =>
                  monitor({ delay: { ...rules.delay, [key]: n } }),
                )}
            </div>
          ))}
          <div className="org-grid">
            {number("individual.clear", rules.clearMs, 100, 10000, (n) =>
              monitor({ clearMs: n }),
            )}
            {number(
              "individual.confidence",
              rules.objectConfidence,
              10,
              100,
              (n) => monitor({ objectConfidence: n }),
            )}
            {number("individual.dark", rules.minQuality, 1, 90, (n) =>
              monitor({ minQuality: n }),
            )}
          </div>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("controls.ai")}</legend>
          <div className="org-grid">
            {check("controls.generate", v.generation, (b) =>
              change({ generation: b }),
            )}
            {number("controls.limit", v.limit, 1, snapshot.ceiling, (n) =>
              change({ limit: n }),
            )}
          </div>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>{t("results.postTest.title")}</legend>
          {check("controls.follow", v.followUp, (b) => change({ followUp: b }))}
          <p>{t("controls.freeze")}</p>
          <div className="org-grid">
            {number("controls.count", v.oral.total, 1, 3, (n) =>
              oral({ total: n }),
            )}
            {number("controls.seconds", v.oral.seconds, 5, 30, (n) =>
              oral({ seconds: n }),
            )}
            {number("controls.speed", v.oral.speed, 75, 125, (n) =>
              oral({ speed: n }),
            )}
          </div>
          <div className="org-grid">
            {check("results.postTest.auto", v.oral.autoplay, (b) =>
              oral({ autoplay: b }),
            )}
            {check("controls.mic", v.oral.handsFree, (b) =>
              oral({ handsFree: b }),
            )}
          </div>
        </fieldset>
        {error != null && (
          <Alert tone="error">
            {conflict ? t("controls.conflict") : describeError(error, t)}
          </Alert>
        )}
        <div className="org-buttons">
          {conflict ? (
            <button
              type="button"
              onClick={() => {
                edit(undefined);
                fail(null);
                data.reload();
              }}
            >
              {t("app.reload")}
            </button>
          ) : (
            <button type="submit" disabled={!draft || busy}>
              {t(busy ? "common.loading" : "common.save")}
            </button>
          )}
          <button
            className="secondary"
            type="button"
            disabled={busy || !draft}
            onClick={() => {
              edit(undefined);
              if (!conflict) fail(null);
            }}
          >
            {t("controls.undo")}
          </button>
          <button
            className="link"
            type="button"
            disabled={busy}
            onClick={() => change(snapshot.defaults)}
          >
            {t("controls.reset")}
          </button>
          <span role="status">
            {saved
              ? t("controls.saved")
              : draft
                ? t("adminUi.exam.unsaved")
                : ""}
          </span>
        </div>
      </form>
      <section>
        <h2>{t("controls.sections")}</h2>
        <div className="org-grid">
          {links.map((l) => (
            <button
              className="link"
              key={l.id}
              disabled={!!draft || busy}
              onClick={() => go(l.id)}
            >
              {l.label} →
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
