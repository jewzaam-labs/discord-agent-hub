import assert from 'node:assert/strict';
import test from 'node:test';
import {
  centred,
  clampPan,
  clampScale,
  cssSize,
  fitScale,
  limits,
  openingScale,
  parseLast,
  pixelated,
  scaleLabel,
  stepScale,
  toggleScale,
  wheelFactor,
  zoomAt,
} from '../src/web/public/imageview.js';

const near = (a: number, b: number, m = '') => assert.ok(Math.abs(a - b) < 1e-6, `${m} ${a} vs ${b}`);

test('fit: whole image in the stage, never enlarged past true size', () => {
  // 8000x6000 and a tall 1200x12000 in a 1280x720 CSS-px stage at dpr 1
  near(fitScale(8000, 6000, 1280, 720, 1), 0.12);
  near(fitScale(1200, 12000, 1280, 720, 1), 0.06);
  for (const [w, h] of [
    [8000, 6000],
    [1200, 12000],
  ] as const) {
    const s = fitScale(w!, h!, 1280, 720, 1);
    const z = cssSize(w!, h!, s, 1);
    assert.ok(z.w <= 1280 + 1e-6 && z.h <= 720 + 1e-6);
  }
  assert.equal(fitScale(64, 64, 1280, 720, 1), 1);
  assert.equal(fitScale(300, 200, 1280, 720, 1), 1);
  assert.equal(fitScale(0, 0, 0, 0, 0), 1); // hostile input
});

test('100% is true device pixels at any page zoom (dpr 1, 1.5, 2)', () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    const z = cssSize(800, 600, 1, dpr);
    near(z.w * dpr, 800, `dpr ${dpr}`);
    near(z.h * dpr, 600, `dpr ${dpr}`);
  }
  // the same stage in device pixels (1280 device px wide) fits the same share at every zoom
  for (const dpr of [1, 1.5, 2]) near(fitScale(4000, 3000, 1280 / dpr, 720 / dpr, dpr), 0.24);
});

test('limits and clamp: nothing below Fit, 800% above, layout capped for huge images', () => {
  const l = limits(64, 64, 1280, 720, 1);
  assert.deepEqual(l, { min: 1, max: 8 });
  const big = limits(8000, 6000, 1280, 720, 1);
  near(big.min, 0.12);
  near(big.max, 3.75); // 30000 css px cap
  assert.equal(clampScale(100, l), 8);
  assert.equal(clampScale(0.1, l), 1);
  assert.equal(clampScale(NaN, l), 1);
  assert.deepEqual(limits(40000, 40000, 40000, 40000, 1), { min: 1, max: 1 }); // cap below Fit: never max < min
});

test('pan limits: centred when smaller, no gap at the edges when larger', () => {
  assert.deepEqual(clampPan(500, 500, 100, 100, 400, 300), { x: 150, y: 100 });
  assert.deepEqual(clampPan(50, 50, 1000, 800, 400, 300), { x: 0, y: 0 });
  assert.deepEqual(clampPan(-9999, -9999, 1000, 800, 400, 300), { x: -600, y: -500 });
  assert.deepEqual(clampPan(-100, -200, 1000, 800, 400, 300), { x: -100, y: -200 });
  assert.deepEqual(centred(1000, 800, 1, 400, 300, 1), { s: 1, x: -300, y: -250 });
});

test('wheel zoom keeps the point under the cursor fixed', () => {
  const w = 4000;
  const h = 3000;
  const v0 = centred(w, h, 1, 1000, 600, 1); // 100%, centred
  const px = 700;
  const py = 200;
  const imgPt = { x: (px - v0.x) / v0.s, y: (py - v0.y) / v0.s };
  const v1 = zoomAt(v0, 2, px, py, w, h, 1000, 600, 1);
  near(v1.s, 2);
  near((px - v1.x) / v1.s, imgPt.x);
  near((py - v1.y) / v1.s, imgPt.y);
  // clamped scale and pan: zoom far out stays at Fit, centred
  const out = zoomAt(v1, 0.0001, px, py, w, h, 1000, 600, 1);
  near(out.s, fitScale(w, h, 1000, 600, 1));
  const z = cssSize(w, h, out.s, 1);
  near(out.x, (1000 - z.w) / 2);
  near(out.y, (600 - z.h) / 2);
  // zoom in at a corner never leaves a gap
  const c = zoomAt(v0, 8, 0, 0, w, h, 1000, 600, 1);
  assert.ok(c.x <= 0 && c.y <= 0);
});

test('step lands on 100%; small images zoom to 800% and go pixelated above 200%', () => {
  assert.equal(stepScale(0.9, 1), 1);
  assert.equal(stepScale(1.1, -1), 1);
  near(stepScale(1, 1), 1.25);
  const l = limits(64, 64, 1280, 720, 1);
  let s = 1;
  for (let i = 0; i < 30; i++) s = clampScale(stepScale(s, 1), l);
  assert.equal(s, 8);
  assert.equal(pixelated(2), false);
  assert.equal(pixelated(2.1), true);
  assert.equal(scaleLabel(8), '800%');
  assert.equal(scaleLabel(0.1234), '12%');
  assert.ok(wheelFactor(-100, 0) > 1 && wheelFactor(100, 0) < 1 && wheelFactor(0, 0) === 1);
  assert.ok(wheelFactor(-100000, 0) < 2); // a flick is bounded
  assert.ok(wheelFactor(-3, 1) > wheelFactor(-3, 0)); // line deltas count more than pixel deltas
});

test('opening scale and toggle', () => {
  const l = limits(2000, 1000, 1000, 600, 1); // min 0.5
  assert.equal(openingScale('fit', 3, l), 0.5);
  assert.equal(openingScale('actual', null, l), 1);
  assert.equal(openingScale('last', 2, l), 2);
  assert.equal(openingScale('last', 'fit', l), 0.5);
  assert.equal(openingScale('last', null, l), 0.5);
  assert.equal(toggleScale(0.5, l), 1);
  assert.equal(toggleScale(1, l), 0.5);
  assert.equal(toggleScale(3, l), 0.5);
  const small = limits(64, 64, 1000, 600, 1);
  assert.equal(toggleScale(1, small), 1); // Fit is 100% for a small image
});

test('parseLast accepts only fit or a sane scale', () => {
  assert.equal(parseLast('fit'), 'fit');
  assert.equal(parseLast('2.5'), 2.5);
  for (const bad of [null, '', '0', '-1', 'x', '9', 'Infinity']) assert.equal(parseLast(bad), null, String(bad));
});
