export interface View {
  s: number;
  x: number;
  y: number;
}
export interface Limits {
  min: number;
  max: number;
}
export const MAX_SCALE: number;
export const MAX_CSS: number;
export const PIXELATED_ABOVE: number;
export const STEP: number;
export function fitScale(w: number, h: number, vw: number, vh: number, dpr: number): number;
export function limits(w: number, h: number, vw: number, vh: number, dpr: number): Limits;
export function clampScale(s: number, lim: Limits): number;
export function cssSize(w: number, h: number, s: number, dpr: number): { w: number; h: number };
export function clampAxis(pos: number, size: number, stage: number): number;
export function clampPan(
  x: number,
  y: number,
  iw: number,
  ih: number,
  vw: number,
  vh: number,
): { x: number; y: number };
export function centred(w: number, h: number, s: number, vw: number, vh: number, dpr: number): View;
export function zoomAt(
  view: View,
  ns: number,
  px: number,
  py: number,
  w: number,
  h: number,
  vw: number,
  vh: number,
  dpr: number,
): View;
export function stepScale(s: number, dir: number): number;
export function wheelFactor(deltaY: number, deltaMode: number): number;
export function pixelated(s: number): boolean;
export function scaleLabel(s: number): string;
export function openingScale(mode: string, last: number | 'fit' | null, lim: Limits): number;
export function parseLast(raw: string | null): number | 'fit' | null;
export function toggleScale(s: number, lim: Limits): number;
