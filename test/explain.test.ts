// 归因: the page SDK runs the app as the viewer and shows its numbers at the right; what it prints is never taken as HTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', ...p), 'utf8');

test('归因: in the SDK, on KPI cards, and documented with an example that has what the panel needs', () => {
  const sdk = read('web', 'page-sdk.js'), docs = read('docs', 'pages.md');
  for (const k of ['Amber.explain =', "class=\"amber-explain-btn\">归因", 'esc(d.conclusion']) assert.ok(sdk.includes(k), k);
  const d = JSON.parse(/\*\*归因\*\*[\s\S]*?```json\n([\s\S]*?)```/.exec(docs)![1]);
  for (const b of d.breakdowns) for (const k of ['cur', 'prev']) assert.equal(b.rows.reduce((a: number, r: any) => a + r[k], 0), d[k], `${b.name}.${k} adds up`);
});
