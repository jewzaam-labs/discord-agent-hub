// Which voice recordings of a thread are live: being recorded now (a browser pings while it records) or being transcribed.
export const VOICE_ACTIVE_TTL_MS = 90_000;

interface Entry {
  threadId: string;
  rid: string;
  until: number;
}

/** Recordings a browser is making right now. Each lives VOICE_ACTIVE_TTL_MS past its last ping; a stopped one cannot be revived by a late ping. */
export class ActiveRecs {
  private live = new Map<string, Entry>();
  private ended = new Map<string, number>(); // key -> until: a ping that crosses the stop on the wire is ignored

  private key = (threadId: string, rid: string): string => `${threadId}:${rid}`;

  /** Registers or refreshes; true when the set of live recordings changed (a new one). */
  beat(threadId: string, rid: string, now: number): boolean {
    const k = this.key(threadId, rid);
    if (this.ended.has(k)) return false;
    const had = this.live.has(k);
    this.live.set(k, { threadId, rid, until: now + VOICE_ACTIVE_TTL_MS });
    return !had;
  }

  /** The recording is over (finished, cancelled, discarded); true when it was live. */
  end(threadId: string, rid: string, now: number): boolean {
    const k = this.key(threadId, rid);
    this.ended.set(k, now + VOICE_ACTIVE_TTL_MS);
    return this.live.delete(k);
  }

  /** Forgets expired recordings; true when a live one expired. */
  prune(now: number): boolean {
    for (const [k, until] of this.ended) if (until <= now) this.ended.delete(k);
    let changed = false;
    for (const [k, e] of this.live)
      if (e.until <= now) {
        this.live.delete(k);
        changed = true;
      }
    return changed;
  }

  list(now: number): { threadId: string; rid: string }[] {
    return [...this.live.values()].filter((e) => e.until > now);
  }
}

export interface VoiceCount {
  transcribing: number;
  recording: number;
}

/** Per thread: transcribing = finished recordings still in flight (+ legacy one-shot uploads); recording = live ones not already counted as transcribing (same rid counts once). */
export function countVoice(
  transcribing: { threadId: string; rid: string }[],
  active: { threadId: string; rid: string }[],
  legacy: Iterable<[string, number]> = [],
): Map<string, VoiceCount> {
  const out = new Map<string, VoiceCount>();
  const at = (id: string): VoiceCount => {
    let c = out.get(id);
    if (!c) out.set(id, (c = { transcribing: 0, recording: 0 }));
    return c;
  };
  const seen = new Set<string>();
  for (const r of transcribing) {
    seen.add(`${r.threadId}:${r.rid}`);
    at(r.threadId).transcribing++;
  }
  for (const [id, n] of legacy) if (n > 0) at(id).transcribing += n;
  for (const r of active) if (!seen.has(`${r.threadId}:${r.rid}`)) at(r.threadId).recording++;
  return out;
}
