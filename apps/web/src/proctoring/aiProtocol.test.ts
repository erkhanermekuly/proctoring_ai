import { describe, expect, it } from "vitest";

import { monotonicTimestamp, summarizeFaces, summarizeObjects } from "./aiProtocol";

describe("AI protocol helpers", () => {
  it("summarises faces with the best detection score", () => {
    expect(summarizeFaces([], 1)).toEqual({ faceCount: 0, confidence: 0.9 });
    expect(summarizeFaces([], 0).confidence).toBeCloseTo(0.4);
    expect(
      summarizeFaces([{ categories: [{ score: 0.71 }] }, { categories: [{ score: 0.93 }] }], 0.2),
    ).toEqual({ faceCount: 2, confidence: 0.93 });
  });

  it("maps COCO labels to proctoring objects and keeps the best score per label", () => {
    const objects = summarizeObjects([
      { categories: [{ score: 0.55, categoryName: "cell phone" }] },
      { categories: [{ score: 0.8, categoryName: "Cell Phone" }] },
      { categories: [{ score: 0.6, categoryName: "book" }] },
      { categories: [{ score: 0.99, categoryName: "laptop" }] },
    ]);
    expect(objects).toEqual([
      { label: "phone", confidence: 0.8 },
      { label: "book", confidence: 0.6 },
    ]);
    expect(summarizeObjects([])).toEqual([]);
  });

  it("keeps detectForVideo timestamps strictly increasing", () => {
    expect(monotonicTimestamp(100, null)).toBe(100);
    expect(monotonicTimestamp(200, 100)).toBe(200);
    expect(monotonicTimestamp(90, 100)).toBe(101);
    expect(monotonicTimestamp(100, 100)).toBe(101);
  });
});
