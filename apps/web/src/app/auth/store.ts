/** Состояние аутентификации (zustand). RBAC на клиенте — только для UI; backend — граница доверия (ТЗ §4). */
import { create } from 'zustand';
import { api, tokens, refreshTokens, applyServerTime } from '@/shared/api/client';

export interface MeUser {
  id: string;
  organization_id: string;
  email: string;
  username: string | null;
  full_name: string;
  locale: string;
  is_active: boolean;
  mfa_enabled: boolean;
  auth_provider: string;
  student_id: string | null;
}

export interface MeResponse {
  user: MeUser;
  roles: string[];
  permissions: string[];
  mfa_passed: boolean;
  organization: { id: string; name: string; slug: string; locale_default: string; branding: Record<string, unknown>; timezone: string };
  server_time: string;
}

export interface TokenPair {
  access_token: string;
  refresh_token?: string | null;
  expires_in: number;
  mfa_required: boolean;
  mfa_setup_required: boolean;
  mfa_token?: string | null;
}

interface AuthState {
  status: 'idle' | 'loading' | 'authenticated' | 'anonymous';
  me: MeResponse | null;
  mfaToken: string | null;
  mfaSetupRequired: boolean;
  error: string | null;
  bootstrap: () => Promise<void>;
  login: (email: string, password: string, organization?: string) => Promise<TokenPair>;
  verifyMfa: (code: string) => Promise<void>;
  completeSso: (code: string) => Promise<void>;
  logout: () => Promise<void>;
  loadMe: () => Promise<void>;
  has: (...perms: string[]) => boolean;
  hasAny: (...perms: string[]) => boolean;
  hasRole: (...roles: string[]) => boolean;
}

export const useAuth = create<AuthState>((set, get) => ({
  status: 'idle',
  me: null,
  mfaToken: null,
  mfaSetupRequired: false,
  error: null,

  async bootstrap() {
    set({ status: 'loading' });
    if (!tokens.accessToken) {
      const ok = await refreshTokens();
      // вход, завершившийся во время проверки старой сессии, уже положил свои токены — не выкидываем на /login
      if (!ok && !tokens.accessToken) {
        set({ status: 'anonymous', me: null });
        return;
      }
    }
    try {
      await get().loadMe();
    } catch {
      set({ status: 'anonymous', me: null });
    }
  },

  async loadMe() {
    const started = Date.now();
    const me = await api.get<MeResponse>('/auth/me');
    applyServerTime(me.server_time, started);
    set({ status: 'authenticated', me, error: null });
  },

  async login(email, password, organization) {
    set({ error: null });
    const pair = await api.post<TokenPair>('/auth/login', { email, password, organization: organization || undefined }, { retryOn401: false });
    if (pair.mfa_required) {
      set({ mfaToken: pair.mfa_token ?? null, status: 'anonymous' });
      return pair;
    }
    tokens.set(pair.access_token, pair.refresh_token ?? null);
    set({ mfaSetupRequired: pair.mfa_setup_required, mfaToken: null });
    await get().loadMe();
    return pair;
  },

  async verifyMfa(code) {
    const mfaToken = get().mfaToken;
    if (!mfaToken) throw new Error('mfa_token_missing');
    const pair = await api.post<TokenPair>('/auth/mfa/verify', { mfa_token: mfaToken, code }, { retryOn401: false });
    tokens.set(pair.access_token, pair.refresh_token ?? null);
    set({ mfaToken: null, mfaSetupRequired: false });
    await get().loadMe();
  },

  async completeSso(code) {
    const pair = await api.post<TokenPair>('/integrations/sso/exchange', { code }, { retryOn401: false });
    tokens.set(pair.access_token, pair.refresh_token ?? null);
    await get().loadMe();
  },

  async logout() {
    try {
      await api.post('/auth/logout', { refresh_token: tokens.refresh });
    } catch {
      /* ignore */
    }
    tokens.set(null, null);
    set({ status: 'anonymous', me: null, mfaToken: null, mfaSetupRequired: false });
  },

  has: (...perms) => {
    const p = get().me?.permissions ?? [];
    return perms.every((x) => p.includes(x));
  },
  hasAny: (...perms) => {
    const p = get().me?.permissions ?? [];
    return perms.some((x) => p.includes(x));
  },
  hasRole: (...roles) => {
    const r = get().me?.roles ?? [];
    return roles.some((x) => r.includes(x));
  },
}));

export function homeFor(roles: string[]): string {
  if (roles.includes('admin') || roles.includes('super_admin')) return '/admin';
  if (roles.includes('proctor')) return '/proctor';
  if (roles.includes('committee')) return '/committee';
  if (roles.includes('teacher')) return '/teacher';
  return '/student';
}
