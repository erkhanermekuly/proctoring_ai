/// <reference types="vite/client" />

/** Build-time settings of the web client (all optional; see lib/demoLogin.ts, lib/organization.ts). */
interface ImportMetaEnv {
  readonly VITE_ADMIN_CONTROLS?: string;
  readonly VITE_STUDY_RELEASE?: string;
  readonly VITE_POST_TEST?: string;
  readonly VITE_DEV_INSTANCE?: string;
  readonly VITE_ORGANIZATION?: string;
  readonly VITE_DEMO_LOGIN?: string;
  readonly VITE_DEMO_ORGANIZATION?: string;
  readonly VITE_DEMO_ACCOUNTS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
