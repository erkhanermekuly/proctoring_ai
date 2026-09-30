/** CSV helpers of the user administration screens (pure functions, unit-tested). */

import type { ImportCredential } from "../../lib/types/accounts";

/** RFC 4180 field: quoted when it contains a separator, quote or line break. */
export function csvField(value: string): string {
  // Spreadsheet formula injection: a leading =, +, - or @ is neutralised with a quote.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",;\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** UTF-8 CSV (with BOM for Excel) of generated temporary passwords. */
export function credentialsCsv(rows: ImportCredential[], header: [string, string, string]): string {
  const lines = [header.map(csvField).join(",")];
  for (const row of rows) {
    lines.push([row.email, row.full_name, row.temporary_password].map(csvField).join(","));
  }
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

/** Template for the import file (header + one example row). */
export const IMPORT_TEMPLATE = "email,full_name,role,group,password\r\nstudent@example.edu,Иванов Иван,STUDENT,ИС-21,\r\n";

/** Template for importing students into one group (role and group are not used). */
export const GROUP_IMPORT_TEMPLATE = "email,full_name,password\r\nstudent@example.edu,Иванов Иван,\r\n";
