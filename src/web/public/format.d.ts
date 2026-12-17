export function fmtCountdown(seconds: number): [string, string];
export function fmtAgo(ms: number): string;
export function stripIcons(name: string): string;
export function modelLine(model: string, percent: number | null): string;
export function splitAnswer(text: string, labels: string[]): { chosen: string[]; other: string };
