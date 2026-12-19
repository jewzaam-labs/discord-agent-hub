// Pure rules of the chunked voice recorder (no DOM, no network), shared with the tests. Same idea as local-transcribe's chunking.py.

/** Silence-triggered cut: >= silenceMs below `level` and the segment holds >= minChunkMs of audio; or the segment reached maxChunkMs. */
export const CUT = { level: 0.08, silenceMs: 1000, minChunkMs: 10000, maxChunkMs: 120000 };
/** Waits before the 1st, 2nd and 3rd retry of a part that did not get through. */
export const RETRY_MS = [1000, 3000, 10000];

/** step(level 0..1, audio ms of this segment, now ms) says whether to cut now; reset() when a segment starts or recording resumes. */
export function makeCutter(cfg = CUT) {
  let quietSince = null;
  return {
    reset() {
      quietSince = null;
    },
    step(level, audioMs, now) {
      if (level >= cfg.level) quietSince = null;
      else if (quietSince === null) quietSince = now;
      if (audioMs >= cfg.maxChunkMs) return true;
      return audioMs >= cfg.minChunkMs && quietSince !== null && now - quietSince >= cfg.silenceMs;
    },
  };
}

/** A failed request is worth repeating when the hub or the network was at fault, not when the hub refused the request. */
export const retryable = (status) => status === 0 || status === 408 || status === 429 || status >= 500;

/** URL of one of the hub's chunked voice routes: kind is 'part', 'finish' or 'drop'. */
export function voiceUrl(kind, threadId, rid, extra = {}) {
  const q = new URLSearchParams({ threadId, rid, ...extra });
  return '/api/voice/' + kind + '?' + q.toString();
}
