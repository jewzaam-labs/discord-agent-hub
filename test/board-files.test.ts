import { test } from 'node:test';
import assert from 'node:assert/strict';
import { voiceDownload } from '../src/web/public/voice.js';
import { fileChip, fileUrl, isImage, sizeLabel } from '../src/web/public/files.js';

test('isImage only for thumbnail types; every other allowed type is a chip', () => {
  for (const n of ['a.PNG', 'b.jpeg', 'c.webp', 'd.gif']) assert.equal(isImage(n), true, n);
  for (const n of ['a.txt', 'a.md', 'a.pdf', 'a.zip', 'a.json', 'a.csv', 'a.log', 'a.mp4'])
    assert.equal(isImage(n), false, n);
});

test('fileUrl encodes ids and keeps the index', () => {
  assert.equal(fileUrl('t 1', 'm/2', 3), '/api/file/t%201/m%2F2/3');
});

test('fileChip: label with icon and size, download link', () => {
  const c = fileChip({ name: 'transcript.txt', size: 2048 }, '/api/file/t/m/0');
  assert.equal(c.label, '📄 transcript.txt · 2.0 KB');
  assert.equal(c.download, '/api/file/t/m/0?dl=1');
  assert.match(fileChip({ name: 'r.PDF', size: 5 }, 'u').label, /^📕 r\.PDF · 5 B$/);
  assert.equal(fileChip({ name: 'x.zip' }, 'u').label, '🗜 x.zip');
  assert.equal(sizeLabel(3 * 1048576), '3.0 MB');
});

test('voiceDownload links a voice bubble only while its recording id is set', () => {
  assert.equal(voiceDownload({ threadId: 't 1', rid: 'rec-1' }), '/api/voice/audio?threadId=t+1&rid=rec-1');
  assert.equal(voiceDownload({ threadId: 't1' }), null);
});
