// Renders the PR classification truth table from the real classifyPr (proves every row first), to the docs and an out file.
//   node scripts/classify-table.mjs [outFile]
import fs from 'node:fs';
import path from 'node:path';
import { renderDoc } from '../testkit/classify-table.ts';

const md = renderDoc();
const out = process.argv[2];
if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `# PR classification truth table\n\n${md}\n`);
}
const file = new URL('../docs/operations.md', import.meta.url);
let doc = fs.readFileSync(file, 'utf8');
const A = '<!-- classify-table:start -->';
const Z = '<!-- classify-table:end -->';
const block = `${A}\n\n${md}\n\n${Z}`;
if (doc.includes(A)) doc = doc.replace(new RegExp(`${A}[\\s\\S]*${Z}`), () => block);
else doc = `${doc.trimEnd()}\n\n## PR classification truth table\n\n${block}\n`;
fs.writeFileSync(file, doc);
console.log('ok');
