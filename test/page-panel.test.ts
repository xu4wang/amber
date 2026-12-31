// A button on a page that runs an app and shows the result at the right. What the app is for (归因, details) is not the SDK's business.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (...p: string[]) => readFileSync(join(import.meta.dirname, '..', ...p), 'utf8');

test('Amber.panel: in the SDK and on KPI cards, texts escaped, nothing about one kind of analysis', () => {
  const sdk = read('web', 'page-sdk.js');
  for (const k of ['Amber.panel =', 'Amber.format =', "esc(k.action.label", 'esc(title)', 'esc(o.wait']) assert.ok(sdk.includes(k), k);
  for (const k of ['breakdowns', 'conclusion', 'prevLabel']) assert.ok(!sdk.includes(k), `${k} belongs to the app or the page`);
  assert.ok(read('docs', 'pages.md').includes('Amber.panel('));
  assert.ok(read('skills', 'amber-dashboard', 'SKILL.md').includes('`action`'));
});
