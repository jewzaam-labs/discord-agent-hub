// Minimal read-only Discord REST client. The token is sent only in the Authorization header and never logged.

export interface RestResponse {
  status: number;
  body: unknown;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function restClient(token: string, fetchFn: Fetch = fetch, timeoutMs = 20000) {
  return async function get(path: string): Promise<RestResponse> {
    const res = await fetchFn('https://discord.com/api/v10' + path, {
      headers: {
        Authorization: 'Bot ' + token,
        'User-Agent': 'DiscordBot (https://github.com/jewzaam-labs/discord-agent-hub, 0.1.0)',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, body: res.ok ? await res.json() : null };
  };
}
