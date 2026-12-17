import { describe, expect, it } from "vitest";

import { generationErrorCode, isGenerationActive, needsAdministrator, questionsToAdd, remainingCount, type GenerationJob } from "./aiGeneration";

const question = (id: string) => ({ id, prompt: `Q ${id}`, question_type: "SINGLE_CHOICE", points: 1 });

const job: GenerationJob = {
  id: "job-1",
  topic: "SQL",
  language: "ru",
  requested: 3,
  created_count: 3,
  status: "DONE",
  error: null,
  questions: [question("a"), question("b"), question("c")],
};

describe("exam AI generation", () => {
  it("adds only the questions the exam does not have yet, in the job's order", () => {
    expect(questionsToAdd(job, [question("b")]).map((item) => item.id)).toEqual(["a", "c"]);
    expect(questionsToAdd(job, [])).toHaveLength(3);
    expect(questionsToAdd(null, [])).toEqual([]);
    expect(questionsToAdd(job, [])[0]).not.toBe(job.questions[0]);
  });

  it("treats queued and running jobs as active", () => {
    expect(isGenerationActive({ ...job, status: "PENDING" })).toBe(true);
    expect(isGenerationActive({ ...job, status: "RUNNING" })).toBe(true);
    expect(isGenerationActive(job)).toBe(false);
    expect(isGenerationActive(null)).toBe(false);
  });

  it("reads the stop reason code from the error text and counts what is left", () => {
    expect(generationErrorCode("MODEL_FORMAT: model reply is not JSON")).toBe("MODEL_FORMAT");
    expect(generationErrorCode("MODEL_UNAVAILABLE: model replied with HTTP 503")).toBe("MODEL_UNAVAILABLE");
    expect(generationErrorCode("MODEL_AUTH: the model service rejected the API key (HTTP 401)")).toBe("MODEL_AUTH");
    expect(generationErrorCode("the model produced no usable questions")).toBeNull();
    expect(generationErrorCode(null)).toBeNull();
    expect(remainingCount({ ...job, requested: 20, created_count: 5 })).toBe(15);
    expect(remainingCount(job)).toBe(0);
    expect(remainingCount(null)).toBe(0);
  });

  it("offers a retry only when a retry can help", () => {
    expect(needsAdministrator("MODEL_AUTH")).toBe(true);
    expect(needsAdministrator("NOT_CONFIGURED")).toBe(true);
    expect(needsAdministrator("MODEL_UNAVAILABLE")).toBe(false);
    expect(needsAdministrator(null)).toBe(false);
  });
});
