import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../api";
import type { QuestionBank } from "../types/exams";
import { request, sendJson } from "./http";
import { ensurePersonalBank, findPersonalBank } from "./personalBank";

vi.mock("./http", () => ({ request: vi.fn(), sendJson: vi.fn() }));

const NAMES = { name: "Вопросы экзаменов", description: "" };
const FIRST = "11111111-aaaa-4aaa-8aaa-000000000001";
const SECOND = "22222222-bbbb-4bbb-8bbb-000000000002";

/** The server of the release: one name per organization, a teacher sees only own banks. */
let stored: QuestionBank[];
let me: string;

beforeEach(() => {
  stored = [];
  vi.mocked(request).mockImplementation(async () => stored.filter((bank) => bank.created_by === me));
  vi.mocked(sendJson).mockImplementation(async (_path, _method, body) => {
    const { name } = body as { name: string };
    if (stored.some((bank) => bank.name === name)) throw new ApiError(409, "exists", { code: "QUESTION_BANK_EXISTS" });
    const bank = { id: `bank-${stored.length + 1}`, name, description: null, created_by: me } as QuestionBank;
    stored.push(bank);
    return bank;
  });
});

const ensure = (userId: string) => {
  me = userId;
  return ensurePersonalBank(NAMES, userId);
};

describe("personal bank of questions created inside an exam", () => {
  it("gives every teacher an own bank and finds it again", async () => {
    expect(await ensure(FIRST)).toBe("bank-1");
    expect(await ensure(SECOND)).toBe("bank-2");
    expect(stored.map((bank) => bank.name)).toEqual(["Вопросы экзаменов", "Вопросы экзаменов (22222222)"]);
    expect(await ensure(FIRST)).toBe("bank-1");
    expect(await ensure(SECOND)).toBe("bank-2");
    expect(stored).toHaveLength(2);
  });

  it("uses the bank the same teacher has just created in another tab", async () => {
    me = FIRST;
    vi.mocked(request).mockImplementationOnce(async () => []);
    stored.push({ id: "bank-9", name: NAMES.name, created_by: FIRST } as QuestionBank);
    expect(await ensurePersonalBank(NAMES, FIRST)).toBe("bank-9");
    expect(stored).toHaveLength(1);
  });

  it("does not hide other failures", async () => {
    me = FIRST;
    vi.mocked(sendJson).mockRejectedValueOnce(new ApiError(403, "no", { code: "FORBIDDEN" }));
    await expect(ensurePersonalBank(NAMES, FIRST)).rejects.toMatchObject({ status: 403 });
    expect(stored).toEqual([]);
  });

  it("never takes a colleague's bank, even when the list shows it", () => {
    const banks = [{ id: "x", name: NAMES.name, created_by: SECOND }] as QuestionBank[];
    expect(findPersonalBank(banks, NAMES.name, FIRST)).toBeUndefined();
  });
});
