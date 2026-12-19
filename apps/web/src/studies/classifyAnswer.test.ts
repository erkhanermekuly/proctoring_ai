import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { GRAPH, classifyAnswer, graphCurrent, normalize, proposeStep, type BranchLabel } from "./classifyAnswer";
import casesRaw from "./dialogueGraph.cases.json?raw";
import source from "./classifyAnswer.ts?raw";
import graphRaw from "./dialogueGraph.json?raw";

const corpus = JSON.parse(casesRaw) as { version: string; cases: { text: string; label: BranchLabel }[] };

/** Канонический JSON сервера: ключи по алфавиту, без пробелов, без экранирования Unicode. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

describe("browser classifier of the study dialogue (plan P0-09)", () => {
  it("loads an unmodified graph of the expected version", () => {
    const { digest, ...body } = JSON.parse(graphRaw) as Record<string, unknown>;
    expect(createHash("sha256").update(canonical(body), "utf8").digest("hex")).toBe(digest);
    expect(GRAPH.version).toBe("local-dialogue-2");
    expect(corpus.version).toBe(GRAPH.version);
  });

  it("labels the shared corpus exactly as the server does", () => {
    expect(corpus.cases.length).toBeGreaterThan(20);
    for (const { text, label } of corpus.cases) expect(classifyAnswer(text), JSON.stringify(text)).toBe(label);
    expect(new Set(corpus.cases.map((row) => row.label))).toEqual(new Set(GRAPH.labels));
  });

  it("normalizes like the server: NFKC, lower case, letters and digits only", () => {
    expect(normalize(" ＬＥＦＴ_Join — №1! ")).toBe("leftjoinno1");
    expect(normalize("ӘРҚАШАН бір\u00a0жол")).toBe("әрқашанбіржол");
    expect(normalize("и\u0306")).toBe("й");
    expect(normalize("🙂 … ")).toBe("");
  });

  it("uses the main branch for anything it does not recognize", () => {
    for (const text of ["", "не знаю", "LEFT сохраняет строку с NULL", "LEFT жолды NULL мәнімен сақтайды"]) {
      expect(classifyAnswer(text)).toBe("UNCERTAIN");
      expect(proposeStep("MAIN", classifyAnswer(text))).toBe("ADVANCE");
    }
  });

  it("proposes a clarification once: for a partial answer to a main question", () => {
    expect(proposeStep("MAIN", "PARTIAL")).toBe("CLARIFY");
    for (const label of GRAPH.labels) expect(proposeStep("CLARIFICATION", label)).toBe("ADVANCE");
    expect(proposeStep("MAIN", "MULTIPLICITY_ERROR")).toBe("ADVANCE");
    expect(proposeStep("MAIN", "MATCHES_ONLY")).toBe("ADVANCE");
    expect(GRAPH.clarifications_per_stage).toBe(1);
  });

  it("ships no reference answers, no item identifiers and no group", () => {
    expect(GRAPH.labels).not.toContain("FULL");
    for (const item of ["E01", "A01", "A02", "T01", "T02", "P01", "F01", "K01"]) expect(graphRaw).not.toContain(item);
    for (const reference of ["сохраняетстроку", "жолдыnull", "arm", "COUNT", "GROUP BY"]) {
      expect(graphRaw).not.toContain(reference);
    }
    // Правила берутся только из графа: в коде классификатора нет ни фраз, ни BOM.
    expect(source.charCodeAt(0)).not.toBe(0xfeff);
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\p{Script=Cyrillic}/u);
  });

  it("knows whether the server runs the same graph", () => {
    expect(graphCurrent({ graph_version: GRAPH.version, graph_digest: GRAPH.digest })).toBe(true);
    expect(graphCurrent({ graph_version: "local-dialogue-1", graph_digest: GRAPH.digest })).toBe(false);
    expect(graphCurrent({ graph_version: GRAPH.version, graph_digest: "0".repeat(64) })).toBe(false);
    expect(graphCurrent({})).toBe(false);
  });
});
