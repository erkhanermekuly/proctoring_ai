/**
 * Excel для импорта пользователей: оформленный шаблон (лист для заполнения + инструкция с
 * примером), превращение заполненной книги в CSV для сервера и выгрузка временных паролей.
 *
 * Заголовок колонки в шаблоне — две строки: подпись на языке интерфейса и технический ключ
 * (email, full_name, …). Сервер понимает только ключи, поэтому при загрузке колонка узнаётся
 * по ключу или по подписи на любом из языков интерфейса.
 */
import type { TFunction } from "i18next";

import type { ImportCredential } from "../../lib/types/accounts";
import { XlsxError, buildXlsx, readFirstSheet, type Sheet, type SheetCell } from "../../lib/xlsx";

export type ImportColumn = "email" | "full_name" | "role" | "group" | "password";

const ROLES = ["STUDENT", "TEACHER", "PROCTOR", "EXAM_COMMITTEE", "ADMINISTRATOR"];
const WIDTHS: Record<ImportColumn, number> = { email: 34, full_name: 36, role: 20, group: 18, password: 24 };

/** Подписи колонок на всех языках интерфейса (для распознавания заголовков при загрузке). */
const ALIASES: Record<ImportColumn, string[]> = {
  email: ["email", "e-mail", "электронная почта", "почта", "электрондық пошта", "пошта"],
  full_name: ["full_name", "фио", "фио студента", "аты-жөні", "студенттің аты-жөні", "full name", "student full name", "name"],
  role: ["role", "роль", "рөл"],
  group: ["group", "группа", "топ"],
  password: ["password", "пароль", "құпиясөз"],
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[*:]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Колонка по заголовку ячейки (любая строка ячейки может быть подписью или ключом). */
export function columnOf(header: string): ImportColumn | null {
  for (const part of header.split(/\r?\n/)) {
    const key = normalize(part);
    if (!key) continue;
    for (const [column, aliases] of Object.entries(ALIASES) as [ImportColumn, string[]][]) {
      if (aliases.includes(key)) return column;
    }
  }
  return null;
}

function columnsFor(groupMode: boolean): ImportColumn[] {
  return groupMode ? ["email", "full_name", "password"] : ["email", "full_name", "role", "group", "password"];
}

function headerCell(t: TFunction, column: ImportColumn): SheetCell {
  return { value: `${t(`import.xlsx.column.${column}`)}\n${column}`, style: "header" };
}

/** Шаблон импорта: лист для заполнения (100 строк с рамками) и лист с инструкцией. */
export function templateWorkbook(t: TFunction, groupMode: boolean, hints: string[]): Blob {
  const columns = columnsFor(groupMode);
  const roleIndex = columns.indexOf("role");
  const fill: Sheet = {
    name: t(groupMode ? "import.xlsx.sheetStudents" : "import.xlsx.sheetUsers"),
    rows: [columns.map((column) => headerCell(t, column))],
    widths: columns.map((column) => WIDTHS[column]),
    freezeHeader: true,
    blankRows: 100,
    lists: roleIndex >= 0 ? { [roleIndex]: ROLES } : undefined,
  };
  const example: Record<ImportColumn, string> = {
    email: "ivanov@stud.example.edu",
    full_name: t("import.xlsx.exampleName"),
    role: "STUDENT",
    group: t("import.xlsx.exampleGroup"),
    password: "",
  };
  const guide: Sheet = {
    name: t("import.xlsx.sheetGuide"),
    widths: [34, 36, 20, 18, 24],
    rows: [
      [{ value: t(groupMode ? "import.groupTitle" : "import.title").replace(/ CSV$/, ""), style: "title" }],
      [],
      ...[t("import.xlsx.howTo", { sheet: fill.name }), ...hints.slice(1), t("import.xlsx.keepHeaders")].map((line) => [{ value: `• ${line}`, style: "text" as const }]),
      [],
      [{ value: t("import.xlsx.exampleTitle"), style: "title" }],
      columns.map((column) => headerCell(t, column)),
      columns.map((column) => ({ value: example[column], style: "example" as const })),
      [{ value: t("import.xlsx.exampleNote"), style: "note" }],
    ],
  };
  return buildXlsx([fill, guide]);
}

function csvCell(value: string): string {
  // Данные передаются серверу как есть (без экранирования формул — это не выгрузка в Excel).
  return /[",;\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * Первый лист заполненной книги → CSV с ключами колонок в заголовке. Строка заголовка —
 * первая непустая; неизвестные колонки отбрасываются, пустые строки пропускаются. Если ни
 * одной известной колонки нет, заголовок передаётся как есть — сервер вернёт понятную ошибку.
 */
export function rowsToCsv(rows: string[][]): string {
  const headerIndex = rows.findIndex((row) => row.some((value) => value.trim()));
  if (headerIndex < 0) return "";
  const header = rows[headerIndex];
  const mapped = header.map((value) => columnOf(value));
  const keep = mapped.map((column, index) => (column ? index : -1)).filter((index) => index >= 0);
  const lines = keep.length
    ? [keep.map((index) => mapped[index] as string).join(",")]
    : [header.map((value) => csvCell(value.trim())).join(",")];
  const indexes = keep.length ? keep : header.map((_, index) => index);
  for (const row of rows.slice(headerIndex + 1)) {
    const values = indexes.map((index) => (row[index] ?? "").trim());
    if (!values.some(Boolean)) continue;
    lines.push(values.map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function isXlsxFile(file: File): boolean {
  return /\.xlsx$/i.test(file.name) || file.type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
}

/** Загруженный .xlsx → CSV-файл для сервера (CSV и прочее — без изменений). */
export async function importFileBody(file: File): Promise<Blob> {
  if (!isXlsxFile(file)) return file;
  const csv = rowsToCsv(await readFirstSheet(new Uint8Array(await file.arrayBuffer())));
  if (!csv) throw new XlsxError("EMPTY");
  return new Blob([csv], { type: "text/csv;charset=utf-8" });
}

/** Временные пароли импортированных пользователей — Excel с оформленной таблицей. */
export function credentialsWorkbook(t: TFunction, rows: ImportCredential[]): Blob {
  const header = [t("import.credentialsEmail"), t("import.credentialsName"), t("import.credentialsPassword")].map(
    (value): SheetCell => ({ value, style: "header" }),
  );
  return buildXlsx([
    {
      name: t("import.xlsx.sheetCredentials"),
      rows: [header, ...rows.map((row) => [row.email, row.full_name, row.temporary_password].map((value): SheetCell => ({ value, style: "cell" })))],
      widths: [34, 36, 24],
      freezeHeader: true,
    },
  ]);
}
