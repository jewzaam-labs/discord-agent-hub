export interface QuotaFileWindow {
  percentLeft: number;
  resetsAt: string | null;
  label: string;
  windowHours?: number;
}
export function quotaFileOf(usage: unknown, bucket?: string): (QuotaFileWindow & { fiveHour?: QuotaFileWindow }) | null;
