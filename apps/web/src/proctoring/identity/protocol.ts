import type { EnrollResult, VerifyResult } from "./service";

export type IdentityRequest =
  | { type: "init" }
  | { type: "enroll"; id: number; owner: string; crops: ArrayBuffer[]; ttlMs: number }
  | { type: "verify"; id: number; owner: string; crop: ArrayBuffer; baseline?: boolean }
  | { type: "release" };

export type IdentityResponse =
  | { type: "ready"; modelVersion: string }
  | { type: "unavailable"; reason: string }
  | { type: "enrolled"; id: number; result: EnrollResult }
  | { type: "verified"; id: number; result: VerifyResult };
