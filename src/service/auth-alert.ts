import { execFile } from 'node:child_process';

// Detects an expired Claude subscription login and decides when the owner is told (once, every 6 h while it lasts, once on recovery).
// Pure except checkClaudeAuth: the hub feeds it signals and a clock value and posts what it returns. No credential content is handled here.

/** Texts that mean "the login is gone" (case-insensitive). Add new wordings here. */
export const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
  /failed to authenticate/i,
  /oauth session expired/i,
  /could not be refreshed/i,
  /reached its time limit/i,
  /oauth token revoked/i,
  /oauth access token has expired/i,
  /please run \/login/i,
  /authentication_failed/i,
  /login expired/i,
];

export const isAuthError = (text: string): boolean => AUTH_ERROR_PATTERNS.some((p) => p.test(text));

export const AUTH_REPEAT_MS = 6 * 3_600_000;

export interface AuthState {
  reactive: boolean; // a runner turn or session failed with an auth error and nothing has worked since
  loggedOut: boolean; // `claude auth status` says not logged in
  lastPostAt: number | null; // last "failing" post; null = not failing (or not yet announced)
}

export const newAuthState = (): AuthState => ({ reactive: false, loggedOut: false, lastPostAt: null });

export type AuthAction = 'fail' | 'repeat' | 'recover' | null;

/** Call after every signal change and on a timer. Mutates s; returns the message to post, if any. */
export function authStep(s: AuthState, now: number): AuthAction {
  const failing = s.reactive || s.loggedOut;
  if (failing) {
    if (s.lastPostAt === null) {
      s.lastPostAt = now;
      return 'fail';
    }
    if (now - s.lastPostAt >= AUTH_REPEAT_MS) {
      s.lastPostAt = now;
      return 'repeat';
    }
    return null;
  }
  if (s.lastPostAt !== null) {
    s.lastPostAt = null;
    return 'recover';
  }
  return null;
}

export interface LoginWarned {
  expiresAt: number;
  level: number; // smallest threshold (days) already announced for that expiry
}
const DAY = 86_400_000;

/** The heads-up threshold (7, 3 or 1 days) to announce now, or null when none is due or it was already announced. */
export function loginWarning(expiresAt: number | null, now: number, warned?: LoginWarned): number | null {
  if (expiresAt === null) return null;
  const left = (expiresAt - now) / DAY;
  const level = left <= 1 ? 1 : left <= 3 ? 3 : left <= 7 ? 7 : null;
  if (level === null) return null;
  return warned && warned.expiresAt === expiresAt && warned.level <= level ? null : level;
}

export const CHECK_FAIL_LIMIT = 3;

export interface LoginStatus {
  loggedIn: boolean;
  loginExpiresAt: number | null; // ms
}

export const AUTH_CHECK_SLOW_MS = 6 * 3_600_000;
export const AUTH_CHECK_FAST_MS = 3_600_000;

/** Delay to the next login check: hourly when logged out, the check failed (st null) or the login ends in under 2 days, else 6 h. */
export function authCheckInterval(st: LoginStatus | null, now: number): number {
  if (!st || !st.loggedIn) return AUTH_CHECK_FAST_MS;
  return st.loginExpiresAt !== null && st.loginExpiresAt - now < 2 * DAY ? AUTH_CHECK_FAST_MS : AUTH_CHECK_SLOW_MS;
}

/** Runs `claude auth status --json` (claude from PATH: the hub does not know the runner's executable). Keeps only loggedIn and
 * loginExpiresAt; email, org and the rest are dropped here and stdout is never logged. Throws a fixed message when the check itself fails. */
export function checkClaudeAuth(timeoutMs = 20_000): Promise<LoginStatus> {
  return new Promise((resolve, reject) => {
    // shell on Windows: claude is a .cmd wrapper there; the arguments are constants
    execFile(
      'claude',
      ['auth', 'status', '--json'],
      { timeout: timeoutMs, windowsHide: true, shell: process.platform === 'win32' },
      (err, stdout) => {
        const code = (err as { code?: unknown } | null)?.code;
        if (err && code !== 1) return reject(new Error('claude auth status did not run'));
        try {
          const j = JSON.parse(String(stdout)) as { loggedIn?: unknown; loginExpiresAt?: unknown };
          const at = typeof j.loginExpiresAt === 'string' ? Date.parse(j.loginExpiresAt) : NaN;
          resolve({ loggedIn: j.loggedIn === true && !err, loginExpiresAt: Number.isNaN(at) ? null : at });
        } catch {
          if (code === 1)
            resolve({ loggedIn: false, loginExpiresAt: null }); // exit 1 = not logged in
          else reject(new Error('claude auth status gave no JSON'));
        }
      },
    );
  });
}

const STEPS = [
  '1. Start a `claude` session in a terminal on the laptop.',
  '2. Run `/login` and choose the subscription.',
  '3. Copy the login URL to your own machine and sign in there.',
  '4. Paste the code it gives you back into the console.',
];
const LONG_LIVED =
  'A one-year token (`claude setup-token`) exists but is not set up here: it cannot read usage data, which the quota chip needs.';

export function authMessage(action: 'fail' | 'repeat' | 'recover', s: Pick<AuthState, 'reactive'>): string {
  if (action === 'recover') return 'Claude login works again.';
  const signal = s.reactive ? 'a session failed with a login error' : '`claude auth status` says you are logged out';
  return [
    `⚠ The Claude subscription login has expired (${signal}), so threads will fail until you log in again.`,
    ...STEPS,
    LONG_LIVED,
  ].join('\n');
}

export function warnMessage(expiresAt: number): string {
  return [
    `Heads-up: your Claude login ends on ${new Date(expiresAt).toLocaleString()} (local time). Re-login before then:`,
    ...STEPS,
    LONG_LIVED,
  ].join('\n');
}

export const CHECK_FAILING_MESSAGE =
  'The Claude login check is failing (`claude auth status` did not answer 3 times in a row). Look at the hub log.';
