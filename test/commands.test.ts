import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, HELP, MODELS, parse } from '../src/service/commands.ts';

test('ordinary text and slash text are not commands', () => {
  assert.equal(parse('hello'), null);
  assert.equal(parse('/compact'), null);
  assert.equal(parse('say !stop'), null);
  assert.equal(parse('!'), null);
});

test('every table entry has a parse case and appears in HELP exactly once', () => {
  for (const [name] of COMMANDS) {
    const p = parse(`!${name} 1 x`) ?? parse(`!${name}`);
    assert.ok(p, name);
    assert.ok(!(p.name === 'error' && /unknown command/.test(p.message)), `${name} is not implemented`);
    assert.equal(HELP.split(`!${name}`).length - 1 >= 1, true, `${name} missing from HELP`);
    assert.equal(HELP.split('\n').filter((l) => l.startsWith(`!${name} `) || l === `!${name}`).length, 1, name);
  }
});

test('HELP groups', () => {
  const titles = [...HELP.matchAll(/^\*\*(.+)\*\*$/gm)].map((m) => m[1]);
  assert.deepEqual(titles, [
    'Main channel',
    'Session control',
    'Hold messages',
    'Scheduling',
    'To-dos',
    'Board access',
    'Other',
  ]);
  assert.ok(!/!reviews/.test(HELP));
});

test('dropped commands are unknown', () => {
  for (const n of ['reviews']) {
    const p = parse(`!${n}`);
    assert.equal(p?.name, 'error');
    assert.match((p as { message: string }).message, /unknown command/);
  }
});

test('simple commands, case-insensitive', () => {
  for (const n of ['stop', 'help', 'sessions', 'prs', 'close', 'dump', 'schedules', 'pause', 'signin'] as const)
    assert.deepEqual(parse(`!${n.toUpperCase()}`), { name: n });
});

test('!prs refresh', () => {
  assert.deepEqual(parse('!prs refresh'), { name: 'prs', refresh: true });
  assert.deepEqual(parse('!PRS Refresh'), { name: 'prs', refresh: true });
  assert.deepEqual(parse('!prs'), { name: 'prs' });
});

test('aliases', () => {
  assert.deepEqual(parse('!unpause'), { name: 'resume' });
  assert.deepEqual(parse('!resume'), { name: 'resume' });
  assert.deepEqual(parse('!signout-all'), { name: 'signout-all' });
  assert.deepEqual(parse('!signoutall'), { name: 'signout-all' });
  assert.deepEqual(parse('!queue'), { name: 'peek' });
  assert.deepEqual(parse('!queue 2'), { name: 'peek', text: '2' });
});

test('scheduling commands need arguments and cap length', () => {
  assert.deepEqual(parse('!in 10m do it'), { name: 'in', text: '10m do it' });
  assert.deepEqual(parse('!at\n3pm x'), { name: 'at', text: '3pm x' });
  assert.equal(parse('!remind')?.name, 'error');
  assert.equal((parse('!in ' + 'x'.repeat(2000)) as { text: string }).text.length, 2000);
  assert.deepEqual(parse('!in ' + 'x'.repeat(2001)), {
    name: 'error',
    message: '!in text is 2001 characters; the limit is 2000',
  });
  assert.equal(parse('!todo ' + 'x'.repeat(501))?.name, 'error');
  assert.equal(parse('!rule ' + 'x'.repeat(1501))?.name, 'error');
});

test('todo', () => {
  assert.deepEqual(parse('!todo buy milk'), { name: 'todo', text: 'buy milk' });
  assert.deepEqual(parse('!todos DONE'), { name: 'todo', done: true });
  assert.deepEqual(parse('!todo'), { name: 'todo', text: '' });
});

test('peek and discard', () => {
  assert.deepEqual(parse('!peek #3'), { name: 'peek', text: '3' });
  assert.deepEqual(parse('!discard'), { name: 'discard' });
  assert.deepEqual(parse('!discard 2'), { name: 'discard', text: '2' });
  assert.equal(parse('!discard all')?.name, 'error');
  assert.equal(parse('!peek x')?.name, 'error');
});

test('cancel', () => {
  assert.deepEqual(parse('!cancel #3'), { name: 'cancel', text: '3' });
  assert.equal(parse('!cancel')?.name, 'error');
  assert.equal(parse('!cancel abc')?.name, 'error');
});

test('new, review, rule', () => {
  assert.deepEqual(parse('!new Fix bug in sub'), { name: 'new', text: 'Fix bug in sub' });
  assert.equal(parse('!new')?.name, 'error');
  assert.deepEqual(parse('!review https://github.com/a/b/pull/1 focus'), {
    name: 'review',
    text: 'https://github.com/a/b/pull/1 focus',
  });
  assert.equal(parse('!review')?.name, 'error');
  assert.deepEqual(parse('!rule never x'), { name: 'rule', text: 'never x' });
  assert.equal(parse('!rule')?.name, 'error');
});

test('model', () => {
  assert.deepEqual(MODELS, ['sonnet', 'haiku', 'opus', 'fable']);
  assert.deepEqual(parse('!model OPUS'), { name: 'model', model: 'opus' });
  const e = parse('!model gpt') as { name: string; message: string };
  assert.equal(e.name, 'error');
  assert.match(e.message, /sonnet, haiku, opus, fable/);
});

test('!pr-owner parses a PR and an optional target', () => {
  assert.deepEqual(parse('!pr-owner o/r#5'), { name: 'pr-owner', pr: 'o/r#5' });
  assert.deepEqual(parse('!pr-owner https://github.com/o/r/pull/5 main'), {
    name: 'pr-owner',
    pr: 'https://github.com/o/r/pull/5',
    target: 'main',
  });
  assert.equal(parse('!pr-owner')?.name, 'error');
  assert.equal(parse('!pr-owner a b c')?.name, 'error');
});
