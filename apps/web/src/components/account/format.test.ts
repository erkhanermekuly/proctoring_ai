import { describe, expect, it } from "vitest";

import { formatSecret, normalizeTotp } from "./format";

describe("account formatting", () => {
  it("groups the TOTP secret by four characters", () => {
    expect(formatSecret("JBSWY3DPEHPK3PXPJBSW")).toBe("JBSW Y3DP EHPK 3PXP JBSW");
  });

  it("normalises TOTP codes typed with spaces", () => {
    expect(normalizeTotp(" 123 456 ")).toBe("123456");
    expect(normalizeTotp("12345")).toBeNull();
    expect(normalizeTotp("abcd-efgh")).toBeNull();
  });
});
