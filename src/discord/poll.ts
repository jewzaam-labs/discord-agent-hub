// AskUserQuestion -> Discord poll. Limits from the Discord poll docs: question 300, answer 55, 10 answers.
import type { Question } from '../service/types.ts';
import { fmtHm } from '../util/when.ts';

export const MAX_Q = 300;
export const MAX_A = 55;
export const MAX_N = 10;
export type Q = Question['questions'][number];

export const fitsPoll = (q: Q): boolean =>
  !!q.question &&
  q.question.length <= MAX_Q &&
  q.options.length >= 1 &&
  q.options.length <= MAX_N &&
  q.options.every((o) => !!o.label && o.label.length <= MAX_A);

// discord.js 14 message option (PollData)
export const pollData = (q: Q) => ({
  question: { text: q.question },
  answers: q.options.map((o) => ({ text: o.label })),
  duration: 24,
  allowMultiselect: q.multiSelect,
});

/** One line telling the owner when the question closes (empty when no deadline is known). */
export const expiryLine = (expiresAt?: number): string =>
  expiresAt ? `This question expires at ${fmtHm(expiresAt)}.` : '';

export function textQuestion(q: Q, expiresAt?: number): string {
  const lines = q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ''}`);
  const how = q.multiSelect
    ? 'Reply with numbers (e.g. 1,3) or your own text.'
    : 'Reply with a number or your own text.';
  return [q.question, ...lines, how, expiryLine(expiresAt)].filter(Boolean).join('\n');
}

/** A typed reply -> labels (digits map to options) or the free text ("Other"). */
export function parseReply(q: Q, text: string): string | string[] {
  const t = text.trim();
  if (/^\d+(\s*[,\s]\s*\d+)*$/.test(t)) {
    const labels = t.split(/[,\s]+/).map((n) => q.options[+n - 1]?.label);
    if (labels.every((l): l is string => !!l)) {
      if (q.multiSelect) return labels;
      if (labels.length === 1) return labels[0] as string; // several numbers on a single-select question stay free text
    }
  }
  return t;
}

/** The runner takes Record<string,string>: a multi-select answer is its labels joined by ', '. */
export const answerValue = (v: string | string[]): string => (Array.isArray(v) ? v.join(', ') : v);
