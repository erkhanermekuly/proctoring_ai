import { describe, expect, it } from "vitest";

import type { AuthoringQuestion } from "../types/exams";
import {
  changeType,
  draftFromQuestion,
  draftProblems,
  draftToPayload,
  emptyDraft,
  newItem,
  permutation,
  splitTags,
} from "./questionDraft";

function question(overrides: Partial<AuthoringQuestion>): AuthoringQuestion {
  return {
    id: "q-1",
    bank_id: "bank-1",
    question_type: "SINGLE_CHOICE",
    prompt: "Prompt",
    content_json: null,
    points: 2,
    difficulty: null,
    tags_json: ["math"],
    options: [],
    correct_answer_json: null,
    is_active: true,
    created_by: "teacher",
    created_at: "2026-09-29T00:00:00Z",
    updated_at: null,
    in_use: false,
    exam_count: 0,
    attachments: [],
    ...overrides,
  };
}

const options = (texts: string[]) => texts.map((text, position) => ({ id: `opt-${position}`, text, position }));

describe("draftToPayload", () => {
  it("stores choice answers as option positions", () => {
    const draft = emptyDraft("MULTIPLE_CHOICE");
    draft.prompt = "Primes";
    draft.options = [newItem("2"), newItem("4"), newItem("5")];
    draft.correct = [draft.options[0].key, draft.options[2].key];
    const payload = draftToPayload(draft);
    expect(payload.options).toEqual([{ text: "2" }, { text: "4" }, { text: "5" }]);
    expect(payload.correct_answer).toEqual([0, 2]);
    expect(payload.points).toBe(1);
  });

  it("shuffles ORDERING storage but keeps the correct order", () => {
    const draft = emptyDraft("ORDERING");
    draft.options = [newItem("first"), newItem("second"), newItem("third")];
    const values = [0.1, 0.9];
    const payload = draftToPayload(draft, () => values.shift() ?? 0);
    const stored = payload.options.map((option) => option.text);
    const order = (payload.correct_answer as number[]).map((position) => stored[position]);
    expect(order).toEqual(["first", "second", "third"]);
    expect(stored).not.toEqual(["first", "second", "third"]);
  });

  it("maps MATCHING pairs to target indexes and keeps unknown content keys", () => {
    const draft = emptyDraft("MATCHING");
    draft.options = [newItem("Kazakhstan"), newItem("France")];
    draft.targets = [newItem("Paris"), newItem("Astana"), newItem("Rome")];
    draft.matches = { [draft.options[0].key]: draft.targets[1].key, [draft.options[1].key]: draft.targets[0].key };
    draft.extraContent = { hint: "keep" };
    const payload = draftToPayload(draft);
    expect(payload.correct_answer).toEqual([1, 0]);
    expect(payload.content).toEqual({ hint: "keep", targets: ["Paris", "Astana", "Rome"] });
  });

  it("parses numbers with a comma and fill-in alternatives", () => {
    const numeric = { ...emptyDraft("NUMERIC"), numeric: "3,14", tolerance: "0,01", unit: " cm " };
    expect(draftToPayload(numeric)).toMatchObject({ correct_answer: 3.14, content: { tolerance: 0.01, unit: "cm" } });
    const fill = { ...emptyDraft("FILL_IN_THE_BLANK"), alternatives: [" H2O ", "", "вода"], caseSensitive: true };
    expect(draftToPayload(fill)).toMatchObject({ correct_answer: ["H2O", "вода"], content: { case_sensitive: true } });
    const single = { ...emptyDraft("FILL_IN_THE_BLANK"), alternatives: ["H2O"] };
    expect(draftToPayload(single).correct_answer).toBe("H2O");
  });

  it("sends no correct answer for manually graded types", () => {
    const essay = { ...emptyDraft("ESSAY"), prompt: "Explain", placeholder: " 300 words " };
    expect(draftToPayload(essay)).toMatchObject({ correct_answer: null, options: [], content: { placeholder: "300 words" } });
  });
});

describe("draftFromQuestion", () => {
  it("round-trips every canonical answer", () => {
    const ordering = draftFromQuestion(
      question({ question_type: "ORDERING", options: options(["3", "1", "2"]), correct_answer_json: [1, 2, 0] }),
    );
    expect(ordering.options.map((item) => item.text)).toEqual(["1", "2", "3"]);
    const matching = draftFromQuestion(
      question({
        question_type: "MATCHING",
        options: options(["KZ", "FR"]),
        content_json: { targets: ["Paris", "Astana"] },
        correct_answer_json: [1, 0],
      }),
    );
    const payload = draftToPayload(matching);
    expect(payload.correct_answer).toEqual([1, 0]);
    const single = draftFromQuestion(question({ options: options(["a", "b"]), correct_answer_json: 1 }));
    expect(single.correct).toEqual(["opt-1"]);
    expect(draftToPayload(single).correct_answer).toBe(1);
    const tf = draftFromQuestion(question({ question_type: "TRUE_FALSE", correct_answer_json: false }));
    expect(tf.trueFalse).toBe(false);
    expect(single.tags).toBe("math");
  });
});

describe("draftProblems", () => {
  it("reports the same codes as the server", () => {
    const draft = emptyDraft("SINGLE_CHOICE");
    expect(draftProblems(draft).map((problem) => problem.code)).toEqual([
      "PROMPT_REQUIRED",
      "OPTION_EMPTY",
      "CORRECT_REQUIRED",
    ]);
    const matching = { ...emptyDraft("MATCHING"), prompt: "x" };
    matching.options = [newItem("a"), newItem("b")];
    matching.targets = [newItem("1"), newItem("1")];
    expect(draftProblems(matching).map((problem) => problem.code)).toEqual(["TARGET_DUPLICATE", "MATCH_MISSING"]);
    const numeric = { ...emptyDraft("NUMERIC"), prompt: "x", numeric: "abc", tolerance: "-1", points: "0" };
    expect(draftProblems(numeric).map((problem) => problem.code)).toEqual([
      "POINTS_INVALID",
      "NUMBER_INVALID",
      "TOLERANCE_INVALID",
    ]);
  });
});

describe("helpers", () => {
  it("changeType keeps shared fields and option texts", () => {
    const draft = { ...emptyDraft("SINGLE_CHOICE"), prompt: "Keep", options: [newItem("a"), newItem("b")] };
    const next = changeType(draft, "ORDERING");
    expect(next.prompt).toBe("Keep");
    expect(next.options.map((item) => item.text)).toEqual(["a", "b"]);
    expect(changeType(draft, "TRUE_FALSE").options).toEqual([]);
  });

  it("splitTags trims and removes duplicates case-insensitively", () => {
    expect(splitTags(" История, история,,Math ")).toEqual(["История", "Math"]);
  });

  it("permutation is a permutation", () => {
    expect([...permutation(5)].sort()).toEqual([0, 1, 2, 3, 4]);
  });
});
