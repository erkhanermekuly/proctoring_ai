import { describe, expect, it } from "vitest";

import { credentialsCsv, csvField } from "./credentials";

describe("credentials CSV", () => {
  it("quotes separators and neutralises spreadsheet formulas", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField('Иванов, "Иван"')).toBe('"Иванов, ""Иван"""');
    expect(csvField("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvField("-1;2")).toBe("\"'-1;2\"");
  });

  it("builds a UTF-8 CSV with BOM and one line per generated password", () => {
    const csv = credentialsCsv(
      [{ email: "a@example.edu", full_name: "Асель Нурланова", temporary_password: "Kq7m-x9Pt-abcd-EFGH" }],
      ["email", "name", "password"],
    );
    expect(csv.startsWith("﻿email,name,password\r\n")).toBe(true);
    expect(csv).toContain("a@example.edu,Асель Нурланова,Kq7m-x9Pt-abcd-EFGH\r\n");
  });
});
