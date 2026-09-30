import fs from "node:fs";
import path from "node:path";

import { STATE_DIR } from "./env";

/**
 * Cross-spec state (users, exams, sessions created by this run). Playwright restarts the worker
 * process after a failed test, so state lives on disk rather than in module variables.
 *
 * Files in .state/: world.json (this run), tokens.json (API tokens), logins.json (login
 * throttle), totp.json (last TOTP step per secret), admin.json (administrator credentials after
 * the first-login flow — must survive between runs).
 */
export interface UserRecord {
  id: string;
  email: string;
  password: string;
  full_name: string;
  role: string;
  createdVia: "ui" | "api" | "csv";
  /** Temporary password still to be changed at the first sign-in. */
  mustChangePassword?: boolean;
  totpSecret?: string | null;
  recoveryCodes?: string[];
}

export interface QuestionRecord {
  id: string;
  type: string;
  prompt: string;
  points: number;
}

export interface ExamRecord {
  id: string;
  title: string;
  questionIds: string[];
  resultsVisibility?: string;
}

export interface World {
  runId: string;
  createdAt: string;
  users: Record<string, UserRecord>;
  bankId?: string;
  /** Bank authored through the UI (04-teacher-authoring). */
  uiBankId?: string;
  questions: Record<string, QuestionRecord>;
  exams: Record<string, ExamRecord>;
  sessions: Record<string, string>;
  groups: Record<string, { id: string; name: string }>;
  notes: Record<string, unknown>;
}

const WORLD_FILE = path.join(STATE_DIR, "world.json");

export function ensureStateDir(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

export function newWorld(): World {
  const runId = `r${Date.now().toString(36)}`;
  const world: World = {
    runId,
    createdAt: new Date().toISOString(),
    users: {},
    questions: {},
    exams: {},
    sessions: {},
    groups: {},
    notes: {},
  };
  saveWorld(world);
  return world;
}

export function loadWorld(): World {
  ensureStateDir();
  if (!fs.existsSync(WORLD_FILE)) return newWorld();
  const world = JSON.parse(fs.readFileSync(WORLD_FILE, "utf8")) as World;
  world.groups ??= {};
  world.notes ??= {};
  return world;
}

export function saveWorld(world: World): void {
  ensureStateDir();
  fs.writeFileSync(WORLD_FILE, JSON.stringify(world, null, 2));
}

/** Read-modify-write helper. */
export function updateWorld(mutator: (world: World) => void): World {
  const world = loadWorld();
  mutator(world);
  saveWorld(world);
  return world;
}

export function readJson<T>(name: string, fallback: T): T {
  const file = path.join(STATE_DIR, name);
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(name: string, value: unknown): void {
  ensureStateDir();
  const file = path.join(STATE_DIR, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}
