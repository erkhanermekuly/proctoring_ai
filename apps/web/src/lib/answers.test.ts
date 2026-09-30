import { describe, expect, it } from "vitest";

import { describeAnswer, isAnswered, isFileAnswer, matchingValue, offersClearButton, orderedOptions } from "./answers";
import type { DeliveryQuestion } from "./types/delivery";

const t = ((key: string) => key) as unknown as Parameters<typeof describeAnswer>[2];

function question(overrides: Partial<DeliveryQuestion>): DeliveryQuestion {
  return {
    id: "q",
    question_type: "ORDERING",
    prompt: "?",
    content_json: null,
    points: 1,
    // Server display order; `position` is the display index, never the author's order.
    options: [
      { id: "c", text: "C", position: 0 },
      { id: "a", text: "A", position: 1 },
      { id: "b", text: "B", position: 2 },
    ],
    targets: [],
    attachments: [],
    ...overrides,
  };
}

describe("answer helpers", () => {
  it("keeps the server order of options and never sorts them (A-2)", () => {
    const shuffled = question({
      options: [
        { id: "c", text: "C", position: 2 },
        { id: "a", text: "A", position: 0 },
        { id: "b", text: "B", position: 1 },
      ],
    });
    expect(orderedOptions(shuffled, undefined).map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect(orderedOptions(shuffled, ["b", "c", "a"]).map((item) => item.id)).toEqual(["b", "c", "a"]);
    // Unknown ids are ignored, missing ones are appended in server order.
    expect(orderedOptions(shuffled, ["b", "zzz"]).map((item) => item.id)).toEqual(["b", "c", "a"]);
  });

  it("sanitises MATCHING values to {left option id: target index}", () => {
    const matching = question({
      question_type: "MATCHING",
      targets: [
        { index: 2, text: "Tokyo" },
        { index: 0, text: "Astana" },
        { index: 1, text: "Paris" },
      ],
    });
    expect(matchingValue(matching, { a: 0, b: 2, c: "1", foreign: 1 })).toEqual({ a: 0, b: 2 });
    expect(matchingValue(matching, { a: 5 })).toEqual({});
    expect(matchingValue(matching, [0, 1])).toEqual({});
    expect(describeAnswer(matching, { a: 0, b: 2 }, t)).toBe("A → Astana; B → Tokyo");
  });

  it("recognises uploaded file values and treats false/0 as answers", () => {
    expect(isFileAnswer({ file_id: "f", name: "a.png", size: 1, type: "image/png", sha256: "x" })).toBe(true);
    expect(isFileAnswer({ name: "a.png", size: 1, type: "image/png", sha256: "x" })).toBe(false);
    expect(isAnswered(false)).toBe(true);
    expect(isAnswered(0)).toBe(true);
    expect(isAnswered("  ")).toBe(false);
    expect(isAnswered({})).toBe(false);
    expect(describeAnswer(question({ question_type: "TRUE_FALSE", options: [] }), false, t)).toBe("delivery.trueFalse.false");
  });
});

describe("clear answer button", () => {
  it("is offered for answered single choice, true/false and ordering only", () => {
    expect(offersClearButton("SINGLE_CHOICE", "option-1")).toBe(true);
    expect(offersClearButton("TRUE_FALSE", false)).toBe(true);
    expect(offersClearButton("TRUE_FALSE", true)).toBe(true);
    expect(offersClearButton("ORDERING", ["b", "a"])).toBe(true);
  });

  it("is hidden when nothing is answered or the control can be emptied in place", () => {
    expect(offersClearButton("SINGLE_CHOICE", null)).toBe(false);
    expect(offersClearButton("TRUE_FALSE", undefined)).toBe(false);
    expect(offersClearButton("ORDERING", [])).toBe(false);
    expect(offersClearButton("MULTIPLE_CHOICE", ["a"])).toBe(false);
    expect(offersClearButton("MATCHING", { a: 0 })).toBe(false);
    expect(offersClearButton("SHORT_TEXT", "text")).toBe(false);
    expect(offersClearButton("NUMERIC", 3)).toBe(false);
    expect(offersClearButton("IMAGE_FILE", { file_id: "f" })).toBe(false);
  });
});
