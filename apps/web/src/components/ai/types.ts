/** GET /admin/ai/status (apps/api/app/analytics_api.py). */
export interface DependencyCheck {
  name: "database" | "redis" | "storage" | "face_engine";
  status: "ok" | "error";
}

export interface AiLogEntry {
  at: string;
  kind: "event" | "identity";
  event_type: string | null;
  source: string | null;
  confidence: number | null;
  model_version: string | null;
  decision: "MATCH" | "MISMATCH" | "MANUAL_REVIEW" | null;
  session_id: string;
  student_name: string | null;
  exam_title: string | null;
}

export interface ThroughputBucket {
  start: string;
  ai: number;
  browser: number;
  other: number;
}

export interface AiStatus {
  generated_at: string;
  status: "ok" | "degraded";
  version: string;
  checks: DependencyCheck[];
  face_engine: {
    available: boolean;
    model_version: string | null;
    match_threshold: number;
    detection_threshold: number;
    min_face_px: number;
    concurrency: number;
  };
  risk_rules: { version: string; date: string; changes: string };
  active_attempts: number;
  sensors: {
    reported: number;
    camera: number;
    microphone: number;
    screen: number;
    visible: number;
    fullscreen: number;
    ai_active: number;
    ai_engines: Record<string, number>;
  };
  events_last_hour: number;
  events_last_hour_by_source: Record<string, number>;
  models_last_24h: { model_version: string | null; events: number }[];
  identity_last_24h: { total: number; match: number; mismatch: number; manual_review: number };
  open_incidents: number;
  throughput: ThroughputBucket[];
  log: AiLogEntry[];
}
