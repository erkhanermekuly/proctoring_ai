import type { EnrollResult, RememberResult, VerifyResult } from "./service";

export type IdentityRequest =
  | { type: "init" }
  | { type: "enroll"; id: number; owner: string; crops: ArrayBuffer[]; ttlMs: number }
  | { type: "remember"; id: number; owner: string; crops: ArrayBuffer[] }
  | { type: "verify"; id: number; owner: string; crop: ArrayBuffer; baseline?: boolean; memoryOnly?: boolean }
  | { type: "release" };

export type IdentityResponse =
  | { type: "ready"; modelVersion: string }
  | { type: "unavailable"; reason: string }
  | { type: "enrolled"; id: number; result: EnrollResult }
  | { type: "remembered"; id: number; result: RememberResult }
  | { type: "verified"; id: number; result: VerifyResult };
