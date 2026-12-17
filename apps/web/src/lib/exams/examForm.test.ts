import { describe, expect, it } from "vitest";

import type { StaffExam } from "../types/exams";
import { emptyExamForm, examFormFromExam, examFormProblems, examFormToPayload } from "./examForm";

const exam: StaffExam = {
  id: "exam-1",
  title: "Final",
  description: null,
  status: "DRAFT",
  starts_at: "2026-10-01T04:00:00Z",
  ends_at: "2026-10-01T07:00:00Z",
  duration_minutes: 90,
  max_attempts: 2,
  consent_version: "1.0",
  requires_camera: true,
  requires_microphone: false,
  requires_screen_share: true,
  requires_identity_check: false,
  allowed_materials: "Calculator",
  results_visibility: "IMMEDIATE",
  policy_id: "policy-1",
  questions_per_attempt: 1,
  randomize_questions: true,
  randomize_options: false,
  questions: [
    { id: "q-1", question_type: "ESSAY", prompt: "Explain", content_json: null, points: 2, options: [] },
    { id: "q-2", question_type: "TRUE_FALSE", prompt: "Is it?", content_json: null, points: 1, options: [] },
  ],
};

describe("exam form", () => {
  it("an exam by subject sends the bank instead of a question list", () => {
    const form = { ...examFormFromExam({ ...exam, question_bank_id: "bank-1" }), questions: [] };
    expect(form.bankId).toBe("bank-1");
    const payload = examFormToPayload(form);
    expect(payload.question_bank_id).toBe("bank-1");
    expect(payload).not.toHaveProperty("question_ids");
    expect(examFormProblems(form).warnings.map((item) => item.code)).not.toContain("EXAM_NO_QUESTIONS");
  });

  it("round-trips an exam through the form", () => {
    const payload = examFormToPayload(examFormFromExam(exam));
    expect(payload).toEqual({
      title: "Final",
      description: null,
      starts_at: "2026-10-01T04:00:00Z",
      ends_at: "2026-10-01T07:00:00Z",
      duration_minutes: 90,
      max_attempts: 2,
      randomize_questions: true,
      randomize_options: false,
      question_ids: ["q-1", "q-2"],
      question_bank_id: null,
      consent_version: "1.0",
      requires_camera: true,
      requires_microphone: false,
      requires_screen_share: true,
      requires_identity_check: false,
      allowed_materials: "Calculator",
      results_visibility: "IMMEDIATE",
      policy_id: "policy-1",
      proctoring: null,
      questions_per_attempt: 1,
    });
  });

  it("keeps the exam's own proctoring rules and sends weights only for the CUSTOM profile", () => {
    const rules = {
      disable_ai: false,
      mode: "FULL_AI" as const,
      risk_profile: "STRICT" as const,
      detectors: { face: true, objects: false, audio: true, head_pose: true, browser: true },
      require_fullscreen: false,
      allow_copy_paste: true,
      offline_action: "PAUSE" as const,
      offline_terminate_minutes: 20,
      risk_weights: { PHONE_DETECTED: 0.5 },
    };
    const form = examFormFromExam({ ...exam, proctoring: rules });
    expect(form.proctoring).toEqual(rules);
    expect(examFormToPayload(form).proctoring).toEqual({ ...rules, risk_weights: {} });
    expect(examFormToPayload({ ...form, proctoring: { ...rules, risk_profile: "CUSTOM" } }).proctoring?.risk_weights).toEqual({ PHONE_DETECTED: 0.5 });
    expect(examFormToPayload({ ...form, proctoring: null }).proctoring).toBeNull();
  });

  it("starts with a valid window tomorrow and warns about missing questions", () => {
    const form = { ...emptyExamForm(new Date(2026, 8, 29, 15, 30)), title: "Draft" };
    const check = examFormProblems(form);
    expect(check.errors).toEqual([]);
    expect(check.warnings.map((item) => item.code)).toEqual(["EXAM_NO_QUESTIONS"]);
    expect(examFormToPayload(form).questions_per_attempt).toBeNull();
  });

  it("reports blocking errors and publication warnings", () => {
    const base = examFormFromExam(exam);
    const broken = { ...base, title: " ", duration: "0", maxAttempts: "x", questionsPerAttempt: "0", endsAt: "" };
    expect(examFormProblems(broken).errors.map((item) => item.code)).toEqual([
      "TITLE_REQUIRED",
      "END_INVALID",
      "DURATION_INVALID",
      "ATTEMPTS_INVALID",
      "QUESTIONS_PER_ATTEMPT_INVALID",
    ]);
    const reversed = { ...base, endsAt: base.startsAt };
    expect(examFormProblems(reversed).errors.map((item) => item.code)).toEqual(["EXAM_WINDOW_INVALID"]);
    const tight = { ...base, duration: "500", questionsPerAttempt: "5" };
    expect(examFormProblems(tight).warnings.map((item) => item.code)).toEqual([
      "EXAM_DURATION_EXCEEDS_WINDOW",
      "QUESTIONS_PER_ATTEMPT_TOO_LARGE",
    ]);
  });
});
