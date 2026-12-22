import { describe, expect, it } from "vitest";

import { buildAnswer, nextCommand, stagedAnswer } from "./answerCommand";
import { GRAPH } from "./classifyAnswer";
import type { Task } from "./types";

const dialogue: Task = {
  id: "attempt-1",
  version: 7,
  state: "DIALOGUE",
  turn_id: "turn-1",
  graph_version: GRAPH.version,
  graph_digest: GRAPH.digest,
  step: { stage: "E", kind: "MAIN" },
  voice_trial: true,
};

describe("answer command of the study dialogue (plan P0-09)", () => {
  it("proposes a label and a step of the graph, never an item", () => {
    const partial = buildAnswer(dialogue, "Потому что LEFT", "VOICE_CONFIRMED", "key-00001");
    expect(partial).toMatchObject({ action: "answer", target: "attempt-1", expected_version: 7 });
    expect(partial.fields).toEqual({
      text: "Потому что LEFT",
      turn_id: "turn-1",
      answer_method: "VOICE_CONFIRMED",
      question_voice: "NOT_PLAYED",
      branch: { version: GRAPH.version, label: "PARTIAL", step: "CLARIFY" },
    });
    expect(partial.body).not.toContain("next_item");
    const clarified = buildAnswer(
      { ...dialogue, step: { stage: "E", kind: "CLARIFICATION" } },
      "Потому что LEFT",
      "TEXT",
      "key-00002",
    );
    expect(clarified.fields.branch).toEqual({ version: GRAPH.version, label: "PARTIAL", step: "ADVANCE" });
    const unknown = buildAnswer(dialogue, "Строка остаётся, справа NULL", "TEXT_FALLBACK", "key-00003");
    expect(unknown.fields.branch).toEqual({ version: GRAPH.version, label: "UNCERTAIN", step: "ADVANCE" });
    expect(unknown.fields.answer_method).toBe("TEXT_FALLBACK");
  });

  it("names how the question was heard only in a voice trial", () => {
    const heard = buildAnswer(dialogue, "left", "VOICE_CONFIRMED", "key-00008", "RECORDED");
    expect(heard.fields.question_voice).toBe("RECORDED");
    const typed = buildAnswer({ ...dialogue, voice_trial: false }, "left", "TEXT", "key-00009", "UNAVAILABLE");
    expect(typed.fields).not.toHaveProperty("question_voice");
  });

  it("sends no proposal and no method outside a graph-led dialogue", () => {
    const test = buildAnswer({ ...dialogue, state: "TEST", graph_version: undefined }, "LEFT JOIN", "TEXT", "key-00004");
    expect(test.fields).toEqual({ text: "LEFT JOIN", turn_id: "turn-1" });
    const classic = buildAnswer({ ...dialogue, graph_version: undefined }, "left", "TEXT", "key-00005");
    expect(classic.fields).toEqual({ text: "left", turn_id: "turn-1" });
    for (const state of ["PRACTICE", "REPEAT"]) {
      expect(buildAnswer({ ...dialogue, state }, "SELECT 1", "TEXT", "key-00006").action).toBe("submit");
    }
  });

  it("repeats a staged command exactly: same key, text and answer method", () => {
    const spoken = buildAnswer(dialogue, "Всегда одна строка", "VOICE_CONFIRMED", "key-voice-1");
    // Сеть оборвалась; студент нажимает «Отправить» — интерфейс собрал бы текстовую команду.
    const retyped = buildAnswer(dialogue, "Всегда одна строка", "TEXT", "key-voice-1");
    expect(retyped.body).not.toBe(spoken.body);
    const resent = nextCommand(retyped, spoken.body);
    expect(resent.body).toBe(spoken.body);
    expect(resent.idempotency_key).toBe("key-voice-1");
    expect(resent.fields.answer_method).toBe("VOICE_CONFIRMED");
    // То, что уйдёт на сервер, совпадает с поставленным телом.
    const { action, target, expected_version, idempotency_key, fields } = resent;
    expect(JSON.parse(JSON.stringify({ action, target, expected_version, idempotency_key, ...fields }))).toEqual(
      JSON.parse(spoken.body),
    );
    // Изменённый текст не подменяет поставленный ответ.
    const edited = buildAnswer(dialogue, "left", "TEXT", "key-other-2");
    expect(nextCommand(edited, spoken.body).fields.text).toBe("Всегда одна строка");
    expect(nextCommand(edited, undefined)).toBe(edited);
    expect(nextCommand(spoken, spoken.body)).toBe(spoken);
  });

  it("ignores a queue record that is not an answer command", () => {
    expect(stagedAnswer("not json")).toBeNull();
    expect(stagedAnswer(JSON.stringify({ action: "withdraw", target: "a", expected_version: 1, idempotency_key: "k" }))).toBeNull();
    expect(stagedAnswer(JSON.stringify({ action: "answer", target: "a" }))).toBeNull();
    const fresh = buildAnswer(dialogue, "left", "TEXT", "key-00007");
    expect(nextCommand(fresh, "not json")).toBe(fresh);
  });
});
