// Shared by the hub scripts: when HUB_URL is set (a session in a cluster sandbox, where the hub's state folder is out of reach) they call the
// hub over HTTPS (/hub-api/*, bearer $HUB_TOKEN) instead of writing <stateDir>/inject files and reading <stateDir>/*.json. Unset = the file path.
// In a sandbox HUB_TOKEN holds a gateway placeholder that the egress proxy swaps for the real token; the script never sees the token.

export const hubUrl = (env = process.env) => env.HUB_URL?.replace(/\/+$/, '') || undefined;

/** One call to the hub; returns the parsed JSON body. Throws with the hub's reason (never the token). */
export async function hubCall(method, route, body, env = process.env, fetchFn = fetch) {
  if (!env.HUB_TOKEN) throw new Error('HUB_URL is set but HUB_TOKEN is not');
  const r = await fetchFn(`${hubUrl(env)}/hub-api/${route}`, {
    method,
    headers: { authorization: `Bearer ${env.HUB_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const j = await r.json().catch(() => undefined);
  if (!r.ok) throw new Error(`hub answered ${r.status}: ${j?.error ?? 'request failed'}`);
  return j;
}

/** Sends one inject message: over HTTPS when HUB_URL is set, else through `viaFile` (the script's file writer). */
export async function deliver(msg, viaFile, env = process.env, fetchFn = fetch) {
  if (hubUrl(env)) await hubCall('POST', 'inject', msg, env, fetchFn);
  else viaFile(msg);
}
