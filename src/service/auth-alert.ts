// Detects an expired Claude subscription login from runner session failures and decides when the owner is told (once, every 6 h while it lasts, once on recovery).
// Pure: the hub feeds it signals and a clock value and posts what it returns. No credential content is handled here.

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
  lastPostAt: number | null; // last "failing" post; null = not failing (or not yet announced)
}

export const newAuthState = (): AuthState => ({ reactive: false, lastPostAt: null });

export type AuthAction = 'fail' | 'repeat' | 'recover' | null;

/** Call after every signal change and on a timer. Mutates s; returns the message to post, if any. */
export function authStep(s: AuthState, now: number): AuthAction {
  if (s.reactive) {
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

const STEPS = [
  '1. Start a `claude` session in a terminal on the laptop.',
  '2. Run `/login` and choose the subscription.',
  '3. Copy the login URL to your own machine and sign in there.',
  '4. Paste the code it gives you back into the console.',
];
const LONG_LIVED =
  'A one-year token (`claude setup-token`) exists but is not set up here: it cannot read usage data, which the quota chip needs.';

export function authMessage(action: 'fail' | 'repeat' | 'recover'): string {
  if (action === 'recover') return 'Claude login works again.';
  return [
    '⚠ The Claude subscription login has expired (a session failed with a login error), so threads will fail until you log in again.',
    ...STEPS,
    LONG_LIVED,
  ].join('\n');
}
