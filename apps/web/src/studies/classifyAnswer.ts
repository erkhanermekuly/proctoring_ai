import type { BranchLabel } from "./types";

export function classifyAnswer(text: string): BranchLabel {
  const token = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  if (/^(всегдаоднастрока|однастроканастудента|әрқашанбіржол|бірстуденткебіржол)$/.test(token)) return "MULTIPLICITY_ERROR";
  if (/^(учитываемтолькосовпадения|тексәйкестіктер)$/.test(token)) return "MATCHES_ONLY";
  if (/^(потомучтоleft|left|өйткеніleft)$/.test(token)) return "PARTIAL";
  if (/^(leftсохраняетстрокусnull|leftжолдыnullмәніменсақтайды)$/.test(token)) return "FULL";
  return "UNCERTAIN";
}
