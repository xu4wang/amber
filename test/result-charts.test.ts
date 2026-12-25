// The website draws an app's simple line, bar and pie charts like the reports' charts; anything else is left to vega.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../web/result-charts.js', import.meta.url), 'utf8');
const ctx: any = vm.createContext({});
vm.runInContext(code + '\nglobalThis.f = resultChart;', ctx);
// Out of the other realm, so that deepEqual compares values.
const plain = (x: any) => JSON.parse(JSON.stringify(x));
const chart = (mark: any, encoding: any, values: any[], more = {}) => ctx.f({ data: { values }, mark, encoding, ...more });
const X = { field: 'd', type: 'ordinal' }, Y = { field: 'v', type: 'quantitative', title: '金额' }, G = { field: 'g', type: 'nominal' };

test('line, bar and pie: values, order and labels', () => {
  const l = chart({ type: 'line', point: true }, { x: X, y: Y }, [{ d: '02', v: 2 }, { d: '01', v: '1.5' }, { d: '03', v: null }]).option;
  assert.deepEqual(plain(l.xAxis.data), ['01', '02', '03'], 'sorted, as vega does');
  assert.deepEqual(plain(l.series[0].data), [1.5, 2, null], 'no value is a gap, not 0');
  assert.equal(l.yAxis.name, '金额');
  assert.equal(l.series[0].label.formatter({ value: 1234567.891 }), '1,234,567.89');
  assert.equal(l.yAxis.axisLabel.formatter(1500000), '150万');
  assert.deepEqual(plain(chart('bar', { x: { ...X, sort: null }, y: Y }, [{ d: '02', v: 2 }, { d: '01', v: 1 }, { d: '02', v: 3 }]).option.series[0].data), [5, 1], 'bars in one place add up');
  const p = chart('arc', { theta: Y, color: G }, [{ g: 'B', v: 3 }, { g: 'A', v: 1 }]).option.series[0];
  assert.deepEqual(plain(p.data.map((x: any) => [x.name, x.value])), [['B', 3], ['A', 1]]);
  assert.equal(p.label.formatter({ name: 'B', value: 3, percent: 75 }), 'B，75.0%\n3');
});

test('series: stacked by default, side by side with an offset, horizontal', () => {
  const rows = [{ d: '1', g: 'a', v: 1 }, { d: '1', g: 'b', v: 2 }, { d: '2', g: 'b', v: 4 }];
  const s = chart('bar', { x: X, y: Y, color: G }, rows).option;
  assert.deepEqual(plain(s.series.map((x: any) => [x.name, x.data, x.stack])), [['a', [1, null], 'all'], ['b', [2, 4], 'all']]);
  const h = chart('bar', { y: X, x: Y, color: G, yOffset: { field: 'g' } }, rows).option;
  assert.equal(h.yAxis.type, 'category'); assert.equal(h.yAxis.inverse, true); assert.equal(h.series[0].stack, undefined);
  assert.deepEqual(plain(chart('bar', { x: X, y: Y, color: { ...G, scale: { domain: ['b', 'a'], range: ['#111111', '#222222'] } } }, rows).option.series.map((x: any) => x.color)), ['#222222', '#111111'], 'its own colours stay');
});

test('text from the data is escaped in the tooltip', () => {
  const o = chart('bar', { x: X, y: Y }, [{ d: '<img src=x>', v: 1 }]).option;
  assert.ok(!o.tooltip.formatter([{ name: '<img src=x>', value: 1, marker: '', seriesName: '<b>' }]).includes('<img'));
});

test('anything it does not know is left to vega', () => {
  const rows = [{ d: '1', g: 'a', v: 1 }];
  for (const [mark, enc, more] of [
    ['area', { x: X, y: Y }], ['point', { x: X, y: Y }],
    ['line', { x: { ...X, type: 'temporal' }, y: Y }],
    ['bar', { x: X, y: { ...Y, stack: 'normalize' }, color: G }],
    ['bar', { x: X, y: { ...Y, aggregate: 'mean' } }],
    ['bar', { x: X, y: { ...Y, scale: { type: 'log' } } }],
    ['bar', { x: X, y: Y, color: { ...G, scale: { scheme: 'redyellowgreen' } } }],
    ['bar', { x: X, y: Y, color: { value: 'red' } }],
    ['bar', { x: X, y: Y, facet: G }],
    ['bar', { x: X, y: Y }, { transform: [{ filter: 'datum.v > 1' }] }],
    ['bar', { x: X, y: Y }, { layer: [] }],
    [{ type: 'line', strokeDash: [4, 4] }, { x: X, y: Y }],
  ] as [any, any, any?][]) assert.equal(chart(mark, enc, rows, more), null, JSON.stringify([mark, enc, more]));
  assert.equal(chart('line', { x: X, y: Y }, [{ d: '1', v: 1 }, { d: '1', v: 2 }]), null, 'two points on one day');
  assert.equal(chart('bar', { x: X, y: Y }, []), null);
  assert.equal(ctx.f(null), null);
});
