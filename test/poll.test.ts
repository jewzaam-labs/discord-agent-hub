import assert from 'node:assert/strict';
import test, { describe, it } from 'node:test';
import { answerValue, expiryLine, fitsPoll, parseReply, pollData, textQuestion } from '../src/discord/poll.ts';
import type { Q } from '../src/discord/poll.ts';

const opts = (n: number, len = 3): Q['options'] =>
  Array.from({ length: n }, (_, i) => ({ label: String(i).padEnd(len, 'x'), description: '' }));
const q = (o: Partial<Q> = {}): Q => ({ question: 'Pick?', header: 'h', multiSelect: false, options: opts(3), ...o });

describe('poll', () => {
  it('fits within the Discord limits: question 300, answer 55, 10 answers', () => {
    assert.equal(fitsPoll(q()), true);
    assert.equal(fitsPoll(q({ question: 'q'.repeat(300) })), true);
    assert.equal(fitsPoll(q({ question: 'q'.repeat(301) })), false);
    assert.equal(fitsPoll(q({ question: '' })), false);
    assert.equal(fitsPoll(q({ options: opts(3, 55) })), true);
    assert.equal(fitsPoll(q({ options: opts(3, 56) })), false);
    assert.equal(fitsPoll(q({ options: opts(10) })), true);
    assert.equal(fitsPoll(q({ options: opts(11) })), false);
    assert.equal(fitsPoll(q({ options: [] })), false);
    assert.equal(fitsPoll(q({ options: [{ label: '', description: 'x' }] })), false);
  });

  it('builds the discord.js poll data', () => {
    assert.deepEqual(pollData(q({ multiSelect: true, options: opts(2) })), {
      question: { text: 'Pick?' },
      answers: [{ text: '0xx' }, { text: '1xx' }],
      duration: 24,
      allowMultiselect: true,
    });
  });

  it('an over-limit question is not a poll and its text form keeps everything', () => {
    const long = q({ question: 'x'.repeat(2500), options: [{ label: 'o'.repeat(80), description: 'd'.repeat(500) }] });
    assert.equal(fitsPoll(long), false);
    assert.ok(textQuestion(long).includes('x'.repeat(2500)));
  });

  it('formats the numbered text question, with descriptions', () => {
    const t = textQuestion(
      q({
        options: [
          { label: 'A', description: 'first' },
          { label: 'B', description: '' },
        ],
      }),
    );
    assert.equal(t, 'Pick?\n1. A - first\n2. B\nReply with a number or your own text.');
    assert.match(textQuestion(q({ multiSelect: true })), /numbers \(e\.g\. 1,3\)/);
  });

  it('parseReply maps digits to labels and passes free text through', () => {
    const single = q({
      options: [
        { label: 'A', description: '' },
        { label: 'B', description: '' },
      ],
    });
    const multi = { ...single, multiSelect: true };
    assert.equal(parseReply(single, ' 2 '), 'B');
    assert.equal(parseReply(single, '1,2'), '1,2'); // several numbers on a single choice stay free text
    assert.deepEqual(parseReply(multi, '1, 2'), ['A', 'B']);
    assert.deepEqual(parseReply(multi, '2 1'), ['B', 'A']);
    assert.equal(parseReply(single, '3'), '3'); // out of range: free text
    assert.equal(parseReply(single, '0'), '0');
    assert.equal(parseReply(single, 'both please'), 'both please');
    assert.equal(parseReply(single, '1 and 2'), '1 and 2');
  });

  it('a multi-select answer value is the labels joined by a comma and space', () => {
    assert.equal(answerValue(['A', 'B']), 'A, B');
    assert.equal(answerValue('A'), 'A');
    assert.equal(answerValue([]), '');
  });
});

test('the expiry line names the deadline in ET and is left out without one', () => {
  const at = Date.UTC(2026, 11, 23, 20, 42); // 15:42 EST
  assert.equal(expiryLine(at), 'This question expires at 15:42 ET.');
  assert.equal(expiryLine(undefined), '');
  const qq = { question: 'Q?', header: '', multiSelect: false, options: [{ label: 'A', description: '' }] };
  assert.ok(textQuestion(qq, at).endsWith('This question expires at 15:42 ET.'));
  assert.ok(!textQuestion(qq).includes('expires'));
});
