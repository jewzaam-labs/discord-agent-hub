// Aggregate cost of the turns run through this hub: one line [t, usd] per turn in <stateDir>/costs.jsonl. No thread, session or model is recorded:
// the board shows one number, the cost inside the current quota window. Lines older than KEEP_MS are dropped when the file is loaded.
import fs from 'node:fs';
import type { Clock } from './state.ts';
import type { Logger } from '../util/logger.ts';

const KEEP_MS = 15 * 24 * 3_600_000;

export class CostLedger {
  private rows: [number, number][] = [];
  private readonly file: string;
  private readonly clock: Clock;
  private readonly log: Pick<Logger, 'warn'>;

  constructor(file: string, clock: Clock, log: Pick<Logger, 'warn'>) {
    this.file = file;
    this.clock = clock;
    this.log = log;
    this.load();
  }

  private load(): void {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        this.log.warn(`cost ledger ${this.file} unreadable: ${(e as Error).message}`);
      return;
    }
    const keep = this.clock.now() - KEEP_MS;
    let bad = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as unknown;
        if (Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] >= 0) {
          if (r[0] >= keep) this.rows.push([r[0], r[1]]);
        } else bad++;
      } catch {
        bad++;
      }
    }
    if (bad) this.log.warn(`cost ledger ${this.file}: ${bad} unreadable line(s) skipped`);
  }

  add(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    const t = this.clock.now();
    this.rows.push([t, usd]);
    try {
      fs.appendFileSync(this.file, JSON.stringify([t, usd]) + '\n', { mode: 0o600 });
    } catch (e) {
      this.log.warn(`cost ledger ${this.file} not written: ${(e as Error).message}`);
    }
  }

  /** Total cost of the turns that finished in [from, to]. */
  sum(from: number, to: number): number {
    let s = 0;
    for (const [t, usd] of this.rows) if (t >= from && t <= to) s += usd;
    return s;
  }
}
