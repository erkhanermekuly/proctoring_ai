import { describe, expect, it } from "vitest";

import { MAX_TRANSPARENCY, parseAppearance } from "./appearance";

describe("parseAppearance", () => {
  it("falls back to the default for missing or broken storage", () => {
    expect(parseAppearance(null).background).toBe("aurora");
    expect(parseAppearance("{not json").background).toBe("aurora");
  });

  it("keeps a valid preset and clamps transparency", () => {
    expect(parseAppearance(JSON.stringify({ background: "ocean", transparency: 999 }))).toEqual({
      background: "ocean",
      transparency: MAX_TRANSPARENCY,
      image: null,
    });
    expect(parseAppearance(JSON.stringify({ background: "ocean", transparency: -5 })).transparency).toBe(0);
  });

  it("rejects unknown presets and a custom background without an image", () => {
    expect(parseAppearance(JSON.stringify({ background: "neon" })).background).toBe("aurora");
    expect(parseAppearance(JSON.stringify({ background: "custom", image: null })).background).toBe("aurora");
  });

  it("accepts only data:image URLs as the custom image", () => {
    const stored = parseAppearance(JSON.stringify({ background: "custom", image: "javascript:alert(1)" }));
    expect(stored).toMatchObject({ background: "aurora", image: null });
    const image = "data:image/jpeg;base64,AAAA";
    expect(parseAppearance(JSON.stringify({ background: "custom", image }))).toMatchObject({ background: "custom", image });
  });
});
