export function isImage(name: string): boolean;
export function fileUrl(threadId: string, msgId: string, n: number): string;
export function sizeLabel(bytes: number): string;
export function fileChip(file: { name: string; size?: number }, url: string): { label: string; download: string };
