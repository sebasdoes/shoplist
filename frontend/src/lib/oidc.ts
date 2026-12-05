// T009 — OIDC public client with PKCE (S256) against Pocket ID.
// Token cache lives in IndexedDB (state store). 401 -> silent refresh via
// refresh_token, else interactive redirect. Session claims also feed T022.
// Wave-2: endpoints resolve ONCE (runtime config → discovery → issuer-derived
// fallback; single cache in memory + state store); expiry is computed exactly
// once at token save (Session.exp) and checked by one helper.
import * as db from './db';
import { config, loadRuntimeConfig } from './config';
import { logBreadcrumb } from './log';

const SESSION_KEY = 'session';
const VERIFIER_KEY = 'pkce_code_verifier';
const STATE_KEY = 'oidc_state';
const ENDPOINTS_KEY = 'oidc_endpoints';

export interface Session {
  access_token: string;
  refresh_token: string | null;
  id_token: string | null;
  /** client-clock expiry for proactive refresh only; the server re-validates every JWT (D7) */
  exp: number;
  sub: string;
  name: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

export interface Endpoints {
  authorization_endpoint: string;
  token_endpoint: string;
}

let cached: Session | null | undefined;
let endpointsCache: Endpoints | null = null;
/** Shared in-flight resolution — concurrent callers never fetch discovery twice. */
let endpointsOnce: Promise<Endpoints> | null = null;

export function defaultEndpoints(): Endpoints {
  return {
    authorization_endpoint: `${config.oidcIssuer}/authorize`,
    token_endpoint: `${config.oidcIssuer}/api/oidc/token`,
  };
}

async function resolveEndpoints(): Promise<Endpoints> {
  await loadRuntimeConfig();
  try {
    const res = await fetch(`${config.oidcIssuer}/.well-known/openid-configuration`);
    if (res.ok) {
      const disc = (await res.json()) as Partial<Endpoints>;
      if (disc.authorization_endpoint && disc.token_endpoint) {
        const found: Endpoints = {
          authorization_endpoint: disc.authorization_endpoint,
          token_endpoint: disc.token_endpoint,
        };
        await db.setState(ENDPOINTS_KEY, found); // persist: offline warm start
        return (endpointsCache = found);
      }
    }
  } catch {
    /* offline / discovery unavailable → IDB cache, then issuer fallback */
  }
  endpointsCache ??= (await db.getState<Endpoints>(ENDPOINTS_KEY)) ?? null;
  return endpointsCache ?? (endpointsCache = defaultEndpoints());
}

/** Resolves endpoints once: a successful resolution is memoized for the
 * session; a failed one (no discovery, no cache) may retry next time. */
export function getEndpoints(): Promise<Endpoints> {
  if (endpointsCache) return Promise.resolve(endpointsCache);
  endpointsOnce ??= resolveEndpoints().finally(() => (endpointsOnce = null));
  return endpointsOnce;
}

// ---- PKCE primitives ----

export function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Random base64url token: 48 bytes → 64 chars (verifier, allowed 43..128);
 * 24 bytes → 32 chars (state, Pocket ID needs >= 8; doubles as CSRF guard). */
function randomB64Url(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncodeBytes(buf);
}
export const randomCodeVerifier = (): string => randomB64Url(48);
export const randomState = (): string => randomB64Url(24);

export async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncodeBytes(new Uint8Array(digest));
}

export function decodeBase64UrlToString(s: string): string {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  return atob(b64 + pad);
}

export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split('.');
  if (parts.length < 2) throw new Error('not a JWT');
  return JSON.parse(decodeBase64UrlToString(parts[1])) as Record<string, unknown>;
}

// ---- flow ----

export function buildAuthorizeUrl(
  endpoints: Endpoints,
  challenge: string,
  state: string,
  redirectUri = config.redirectUri,
  clientId = config.oidcClientId,
  scopes = config.oidcScopes,
): string {
  const url = new URL(endpoints.authorization_endpoint);
  const params: [string, string][] = [
    ['response_type', 'code'],
    ['client_id', clientId],
    ['redirect_uri', redirectUri],
    ['scope', scopes],
    ['state', state],
    ['code_challenge', challenge],
    ['code_challenge_method', 'S256'],
  ];
  for (const [k, v] of params) url.searchParams.set(k, v);
  return url.toString();
}

export async function startLogin(): Promise<void> {
  const verifier = randomCodeVerifier();
  const state = randomState();
  await db.setState(VERIFIER_KEY, verifier);
  await db.setState(STATE_KEY, state);
  const url = buildAuthorizeUrl(await getEndpoints(), await pkceChallengeS256(verifier), state);
  if (typeof location !== 'undefined') location.assign(url);
}

async function tokenRequest(body: URLSearchParams): Promise<TokenResponse> {
  const endpoints = await getEndpoints();
  const res = await fetch(endpoints.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`token endpoint returned ${res.status}`);
  return (await res.json()) as TokenResponse;
}

/** Exchange an authorization code (called with params from the redirect). */
export async function completeLoginWithCode(code: string, verifier: string): Promise<Session> {
  const token = await tokenRequest(
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.oidcClientId,
      redirect_uri: config.redirectUri,
      code_verifier: verifier,
    }),
  );
  await db.setState(VERIFIER_KEY, null);
  return saveTokens(token);
}

/** saveTokens — THE single expiry path: Session.exp is computed exactly here,
 * once per token save. Client clock only decides proactive refresh. */
function saveTokens(t: TokenResponse): Promise<Session> {
  const parse = (jwt?: string): Record<string, unknown> | null => {
    try {
      return jwt ? decodeJwtPayload(jwt) : null;
    } catch {
      return null;
    }
  };
  // Claims: id_token payload; if it lacks `sub` (or fails to parse), the
  // access_token payload is the fallback (original order kept verbatim).
  const claims: Record<string, unknown> = parse(t.id_token)?.sub
    ? parse(t.id_token)!
    : (parse(t.access_token) ?? {});
  const sub = String(claims.sub ?? '');
  const raw =
    (typeof claims.name === 'string' && claims.name) ||
    (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
    sub ||
    'Household member';
  // First name only: the header shows who's shopping, not their full name.
  const name = raw.includes('@')
    ? raw.split('@')[0].split('.')[0]
    : raw.trim().split(/\s+/)[0] || raw;
  const session: Session = {
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? null,
    id_token: t.id_token ?? null,
    exp:
      t.expires_in !== undefined
        ? Date.now() / 1000 + t.expires_in
        : typeof claims.exp === 'number'
          ? claims.exp
          : Date.now() / 1000 + 3600,
    sub,
    name,
  };
  cached = session;
  return db.setState(SESSION_KEY, session).then(() => session);
}

/** Drop callback URL params so a reload cannot re-enter the flow. */
function cleanRedirect(): void {
  if (typeof history !== 'undefined') history.replaceState(null, '', location.pathname);
}

/** Soft-fail the redirect: surface (optional console error + breadcrumb),
 * clean the URL, report false. */
function bail(msg: string, consoleErr = false): false {
  if (consoleErr) console.error(msg);
  void logBreadcrumb(msg);
  cleanRedirect();
  return false;
}

/** Detects ?code= on the callback URL and completes the flow. Returns true on login.
 * Verifies the OIDC state parameter (CSRF guard); surfaces provider errors. */
export async function handleRedirectIfPresent(): Promise<boolean> {
  if (typeof location === 'undefined') return false;
  const params = new URLSearchParams(location.search);
  const oidcError = params.get('error');
  if (oidcError) {
    return bail(`oidc_error ${oidcError}: ${params.get('error_description') ?? ''}`, true);
  }
  const code = params.get('code');
  if (!code) return false;
  const expected = await db.getState<string>(STATE_KEY);
  const returned = params.get('state');
  if (!expected || !returned || returned !== expected) {
    return bail(`state-mismatch returned=${returned ?? 'none'}`);
  }
  // Idempotency FIRST: on a double-loaded callback the verifier is already
  // cleared and the code already (attempted to be) consumed.
  const consumed = await db.getState<string | null>('oidc_consumed_code');
  if (consumed === code) {
    // Session should already be cached from the first pass; just clean up.
    await clearLoginState();
    cleanRedirect();
    return true;
  }
  const verifier = await db.getState<string>(VERIFIER_KEY);
  if (!verifier) return false;
  try {
    await completeLoginWithCode(code, verifier);
  } catch (e) {
    const msg = `token-exchange-failed ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`;
    // Mark the code consumed anyway: a retry of this URL can never succeed
    // and would only 400 again; the user signs in fresh instead of dead-ending.
    await db.setState('oidc_consumed_code', code);
    return bail(msg, true);
  }
  await db.setState('oidc_consumed_code', code);
  await db.setState(STATE_KEY, null);
  cleanRedirect();
  return true;
}

/** Clears one-shot login artifacts (verifier + state) after use or failure. */
async function clearLoginState(): Promise<void> {
  await db.setState(STATE_KEY, null);
  await db.setState(VERIFIER_KEY, null);
}

export async function getSession(): Promise<Session | null> {
  if (cached !== undefined) return cached;
  cached = (await db.getState<Session>(SESSION_KEY)) ?? null;
  return cached;
}

/** Silent refresh via refresh_token grant. Returns null on any failure. */
export async function refreshSession(): Promise<Session | null> {
  const s = await getSession();
  if (!s?.refresh_token) return null;
  try {
    const t = await tokenRequest(
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: s.refresh_token,
        client_id: config.oidcClientId,
      }),
    );
    return await saveTokens({ ...t, refresh_token: t.refresh_token ?? s.refresh_token });
  } catch {
    return null;
  }
}

/** Freshness — the ONE expiry decision point (30s skew, proactive refresh only). */
function isFresh(s: Session, nowSec: number = Date.now() / 1000): boolean {
  return s.exp > nowSec + 30;
}

/**
 * Returns a valid access token, or null when interactive sign-in is needed.
 * Never triggers an interactive redirect (does not block offline usage).
 */
export async function ensureFreshToken(): Promise<string | null> {
  let s = await getSession();
  if (!s) {
    if (await handleRedirectIfPresent()) s = await getSession();
  }
  if (!s) return null;
  if (isFresh(s)) return s.access_token;
  s = await refreshSession();
  return s ? s.access_token : null;
}

/** Re-auth hook for api.ts: silent first, interactive redirect as last resort. */
export async function reAuthenticate(): Promise<boolean> {
  const s = await refreshSession();
  if (s) return true;
  await startLogin();
  return false;
}

export async function signOut(): Promise<void> {
  cached = null;
  await db.setState(SESSION_KEY, null);
}

/** Clear in-memory mirror so a fresh state store is picked up (tests). */
export function resetForTests(): void {
  cached = undefined;
  endpointsCache = null;
  endpointsOnce = null;
}
