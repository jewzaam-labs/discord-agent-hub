export const AMBER_MS: number;
export function deadline(
  expiresAt: number,
  now: number,
  expired: boolean,
  askedAt: number,
): { text: string; amber: boolean };
