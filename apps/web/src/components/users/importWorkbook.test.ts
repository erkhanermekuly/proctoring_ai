import { describe, expect, it } from "vitest";

import { buildXlsx, unzip, zipStore } from "../../lib/xlsx";
import { columnOf, rowsToCsv } from "./importWorkbook";

describe("import workbook", () => {
  it("recognises columns by key or by a localized label, ignoring notes in brackets", () => {
    expect(columnOf("Электронная почта\nemail")).toBe("email");
    expect(columnOf("ФИО студента")).toBe("full_name");
    expect(columnOf("Пароль (необязательно)")).toBe("password");
    expect(columnOf("Құпиясөз (міндетті емес)")).toBe("password");
    expect(columnOf("Password (optional)")).toBe("password");
    expect(columnOf("Комментарий")).toBeNull();
  });

  it("turns the filled sheet into CSV with server keys, skipping empty rows and unknown columns", () => {
    const csv = rowsToCsv([
      [],
      ["Электронная почта\nemail", "ФИО\nfull_name", "Заметка", "Пароль (необязательно)\npassword"],
      ["a@x.edu", "Иванов, Иван", "не нужно", ""],
      ["", "", "", ""],
      ["b@x.edu", 'Петров "Пётр"', "", "-Secret1"],
    ]);
    expect(csv).toBe('email,full_name,password\r\na@x.edu,"Иванов, Иван",\r\nb@x.edu,"Петров ""Пётр""",-Secret1\r\n');
  });

  it("returns an empty string for a workbook without data", () => {
    expect(rowsToCsv([[], ["", " "]])).toBe("");
  });
});

describe("xlsx container", () => {
  it("round-trips stored zip entries with UTF-8 names", async () => {
    const encoder = new TextEncoder();
    const files = await unzip(zipStore([{ name: "a.txt", data: encoder.encode("привет") }, { name: "xl/б.xml", data: encoder.encode("<x/>") }]));
    expect(new TextDecoder().decode(files.get("a.txt"))).toBe("привет");
    expect(new TextDecoder().decode(files.get("xl/б.xml"))).toBe("<x/>");
  });

  // deflate-raw есть во всех целевых браузерах, но в Node — только с 21.2 (там тест пропускается).
  const rawDeflate = (() => {
    try {
      new CompressionStream("deflate-raw");
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!rawDeflate)("reads deflated entries (how Excel saves books)", async () => {
    const text = "<sheet>".repeat(200);
    const deflated = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
    const stored = zipStore([{ name: "s.xml", data: deflated }]);
    // Тот же архив, но с методом 8 и исходным размером — как у настоящего Excel.
    const view = new DataView(stored.buffer);
    view.setUint16(8, 8, true);
    const central = stored.length - 22 - 46 - "s.xml".length;
    view.setUint16(central + 10, 8, true);
    const files = await unzip(stored);
    expect(new TextDecoder().decode(files.get("s.xml"))).toBe(text);
  });

  it("builds a workbook with styles, frozen header, bordered blank rows and a role list", async () => {
    const blob = buildXlsx([
      { name: "Пользователи", rows: [[{ value: "Роль\nrole", style: "header" }]], freezeHeader: true, blankRows: 3, widths: [20], lists: { 0: ["STUDENT", "TEACHER"] } },
      { name: "Инструкция", rows: [[{ value: "a & <b>", style: "text" }]] },
    ]);
    const files = await unzip(new Uint8Array(await blob.arrayBuffer()));
    const decode = (name: string) => new TextDecoder().decode(files.get(name));
    expect([...files.keys()]).toEqual(
      expect.arrayContaining(["[Content_Types].xml", "xl/workbook.xml", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]),
    );
    const sheet = decode("xl/worksheets/sheet1.xml");
    expect(sheet).toContain('state="frozen"');
    expect(sheet).toContain('<c r="A4" s="1"/>');
    expect(sheet).toContain('<formula1>"STUDENT,TEACHER"</formula1>');
    expect(decode("xl/worksheets/sheet2.xml")).toContain("a &amp; &lt;b&gt;");
    expect(decode("xl/workbook.xml")).toContain('name="Пользователи"');
  });
});
