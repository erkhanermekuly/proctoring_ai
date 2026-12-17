import { describe, expect, it } from "vitest";

import { fixedOrganization } from "./organization";

describe("fixedOrganization", () => {
  it("defaults to the university organisation", () => {
    expect(fixedOrganization(undefined)).toBe("university");
  });

  it("uses the configured slug", () => {
    expect(fixedOrganization(" kaztbu ")).toBe("kaztbu");
  });

  it("an empty value brings the organisation field back", () => {
    expect(fixedOrganization("")).toBe("");
    expect(fixedOrganization("  ")).toBe("");
  });
});
