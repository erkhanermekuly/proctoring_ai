import { api } from "../api";
import { uuid } from "../lib/uuid";
import type { Task, Home } from "./types";
export function notify(task: Task, reason: NonNullable<Home["diagnostics"]>[number]["reason"]) {
  return api("/studies/storage", {
    method: "POST",
    body: JSON.stringify({
      idempotency_key: uuid(),
      expected_version: task.version,
      target: task.id,
      reason,
    }),
  });
}
