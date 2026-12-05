// Diagnostic beacon: POST browser-side errors to the server log so a silent
// OIDC failure can be seen from docker logs (unauthenticated, stores nothing).
// Also the build identity (diag.ts was folded in here — one beacon fetch).
import { config } from './config';

declare const __BUILD_SHA__: string;

/** Build identity; real sha injected by CI (VITE_BUILD_SHA build arg). */
export function buildId(): string {
  return __BUILD_SHA__;
}

async function beacon(msg: string): Promise<void> {
  try {
    await fetch(`${config.apiBase}/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg }),
    });
  } catch {
    /* the beacon must never become the error */
  }
}

/** Fire-and-forget breadcrumb: immediately POSTed so a freeze still shows the
 * last step that completed in docker logs. One small POST per boot step. */
export function bootStep(step: string): void {
  void beacon(`boot ${buildId().slice(0, 7)} ${step}`);
}

export function bootErr(step: string, detail: string): void {
  bootStep(`${step} FAILED ${detail}`);
}

export function logBreadcrumb(msg: string): Promise<void> {
  return beacon(msg);
}
