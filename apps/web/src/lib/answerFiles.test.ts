import { describe, expect, it } from "vitest";

import { fileProblem } from "./answerFiles";
import { ANSWER_FILE_MAX_BYTES } from "./types/delivery";

describe("answer file pre-check", () => {
  it("checks the type whitelist and the default size limit", () => {
    expect(fileProblem({ type: "image/png", size: 1_000 })).toBeNull();
    expect(fileProblem({ type: "text/plain", size: 1_000 })).toBe("type");
    expect(fileProblem({ type: "application/pdf", size: 0 })).toBe("size");
    expect(fileProblem({ type: "application/pdf", size: ANSWER_FILE_MAX_BYTES })).toBeNull();
    expect(fileProblem({ type: "application/pdf", size: ANSWER_FILE_MAX_BYTES + 1 })).toBe("size");
  });

  it("uses the limit reported by the server", () => {
    expect(fileProblem({ type: "image/jpeg", size: 2_000 }, 1_000)).toBe("size");
    expect(fileProblem({ type: "image/jpeg", size: ANSWER_FILE_MAX_BYTES + 1 }, ANSWER_FILE_MAX_BYTES * 2)).toBeNull();
  });
});
