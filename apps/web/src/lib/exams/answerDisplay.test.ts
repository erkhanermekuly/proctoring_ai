import { describe, expect, it } from "vitest";

import { describeCorrect, describeValue, type DisplayQuestion, type Translate } from "./answerDisplay";

const t: Translate = (key, options) => (options ? `${key}:${JSON.stringify(options)}` : key);
const options = [
  { id: "b", text: "Beta", position: 1 },
  { id: "a", text: "Alpha", position: 0 },
  { id: "c", text: "Gamma", position: 2 },
];

function question(type: string, content: Record<string, unknown> | null = null): DisplayQuestion {
  return { question_type: type, options, content_json: content };
}

describe("describeValue", () => {
  it("renders option ids as texts", () => {
    expect(describeValue(question("SINGLE_CHOICE"), "c", t)).toEqual(["Gamma"]);
    expect(describeValue(question("MULTIPLE_CHOICE"), ["a", "zzz"], t)).toEqual(["Alpha", "authoring.display.unknownOption"]);
    expect(describeValue(question("ORDERING"), ["c", "a", "b"], t)).toEqual(["1. Gamma", "2. Alpha", "3. Beta"]);
  });

  it("renders MATCHING pairs by left position with target texts", () => {
    const matching = question("MATCHING", { targets: ["One", "Two"] });
    expect(describeValue(matching, { b: 0, a: 1 }, t)).toEqual([
      "Alpha → Two",
      "Beta → One",
      "Gamma → authoring.display.noMatch",
    ]);
  });

  it("returns nothing for empty answers and labels booleans", () => {
    expect(describeValue(question("ESSAY"), null, t)).toEqual([]);
    expect(describeValue(question("TRUE_FALSE"), true, t)).toEqual(["questions.true"]);
    expect(describeValue(question("IMAGE_FILE"), { name: "photo.png", file_id: "x" }, t)).toEqual(["photo.png"]);
  });
});

describe("describeCorrect", () => {
  it("renders stored positions and target indexes", () => {
    expect(describeCorrect(question("SINGLE_CHOICE"), 2, t)).toEqual(["Gamma"]);
    expect(describeCorrect(question("ORDERING"), [2, 0, 1], t)).toEqual(["1. Gamma", "2. Alpha", "3. Beta"]);
    expect(describeCorrect(question("MATCHING", { targets: ["X", "Y", "Z"] }), [2, 0, 1], t)).toEqual([
      "Alpha → Z",
      "Beta → X",
      "Gamma → Y",
    ]);
  });

  it("describes numeric tolerance and fill-in alternatives", () => {
    expect(describeCorrect(question("NUMERIC", { tolerance: 0.01, unit: "m" }), 3.14, t)).toEqual([
      'authoring.display.numeric:{"value":3.14,"tolerance":0.01,"unit":" m"}',
    ]);
    expect(describeCorrect(question("NUMERIC"), 7, t)).toEqual(["7"]);
    expect(describeCorrect(question("FILL_IN_THE_BLANK"), ["H2O", "вода"], t)).toEqual([
      "H2O",
      "вода",
      "authoring.display.caseInsensitive",
    ]);
    expect(describeCorrect(question("ESSAY"), null, t)).toEqual([]);
  });
});
