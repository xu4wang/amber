// Standard report components: the SDK draws charts and tables with ECharts (served by Amber), and a page that brings its
// own chart library is published with a note telling the agent to switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, button, GROUP } from './env.ts';
import { ownChartLibs } from '../src/pages.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });
const f = (path: string, s: string) => ({ path, bytes: Buffer.from(s) });

test('own chart libraries are spotted; the standard components are not', () => {
  assert.deepEqual(ownChartLibs([f('index.html', '<script src="https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js"></script>')]), ['index.html']);
  assert.deepEqual(ownChartLibs([f('a.js', 'new Chart(ctx, cfg)'), f('b.html', '<script src="lib/chart.umd.js"></script>'), f('c.html', 'vegaEmbed(el, spec)')]), ['a.js', 'b.html', 'c.html']);
  assert.deepEqual(ownChartLibs([f('index.html', '<script src="/sdk/amber-page.js"></script><script>Amber.chart("#a", { type: "bar" })</script>'), f('amber.json', '{"apps":["vega"]}')]), []);
});

test('publishing: a page with its own chart library gets a note; the SDK and ECharts come from the page origin, cached', async () => {
  const env = await makeEnv();
  const { fake, bob } = env;
  const pages = `http://localhost:${env.webPort}`;
  const publish = (html: string) => env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name: 'board', files: [file('index.html', html), file('amber.json', '{}')] });
  try {
    const first = await publish('<script src="/sdk/amber-page.js"></script><div id="c"></div><script>Amber.chart("#c", { type: "line", data: [], x: "d", y: "v" })</script>');
    assert.equal(first.body.status, 'awaiting');
    assert.ok(!first.body.message.includes('图表库'), 'standard components: no note');
    const c = fake.sent.at(-1)!;
    await env.click(bob, c.id, button(c.card, 'pg_ok')!);
    const own = await publish('<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><canvas></canvas>');
    assert.equal(own.body.status, 'updated', 'still published');
    assert.match(own.body.message, /自己引入了图表库.*Amber\.chart/);

    const sdk = await (await fetch(`${pages}/sdk/amber-page.js`)).text();
    for (const k of ['Amber.chart =', 'Amber.table =', 'Amber.kpis =', 'Amber.filters =', 'amber-edge', 'amber-drop']) assert.ok(sdk.includes(k), k);
    const ec = await fetch(`${pages}/vendor/echarts.min.js`);
    assert.equal(ec.status, 200);
    assert.match(ec.headers.get('cache-control') ?? '', /max-age=86400/);
    assert.ok((await ec.text()).length > 900_000);
  } finally { await env.close?.(); }
});
