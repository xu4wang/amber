// An app's result on the website: its simple line, bar and pie charts (vega-lite) drawn in the style of the reports'
// standard charts (Amber.chart in page-sdk.js), with the values printed on them. Put into the page by the server.
const RESULT_COLORS = ['#3370ff', '#14c0ff', '#f2a23a', '#00b42a', '#7b61ff', '#f53f3f', '#ff7d00', '#0fc6c2', '#8a8f99'];
/**
 * The ECharts option and height for a vega-lite spec, or null when the spec uses anything this does not know
 * (layers, transforms, times, log scales…): vega draws those, so that nothing is drawn with a different meaning.
 */
function resultChart(spec, { dark = false, zh = true, narrow = false } = {}) {
  const only = (o, keys) => o == null || (typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k)));
  const rows = spec?.data?.values, enc = spec?.encoding, mark = typeof spec?.mark === 'string' ? { type: spec.mark } : spec?.mark;
  if (!Array.isArray(rows) || !rows.length || !rows.every(r => r && typeof r === 'object') || !enc || !mark) return null;
  if (!only(spec, ['$schema', 'data', 'title', 'description', 'mark', 'encoding', 'width', 'height']) || !only(spec.data, ['values'])) return null;
  if (!only(mark, ['type', 'point', 'tooltip', 'color', 'size', 'strokeWidth', 'cornerRadius', 'cornerRadiusEnd', 'cornerRadiusTopLeft', 'cornerRadiusTopRight'])) return null;
  const FIELD = ['field', 'type', 'title', 'sort', 'legend'];
  const cat = (c, more = []) => typeof c?.field === 'string' && ['nominal', 'ordinal'].includes(c.type) && only(c, [...FIELD, ...more])
    && (c.sort == null || c.sort === 'ascending' || c.sort === 'descending' || Array.isArray(c.sort));
  const PCT = /^\.?\d?%$/;
  const num = (c, more = []) => typeof c?.field === 'string' && c.type === 'quantitative' && only(c, ['field', 'type', 'title', 'axis', 'aggregate', ...more])
    && (c.aggregate == null || c.aggregate === 'sum') && only(c.axis, ['title', 'format', 'grid']) && (c.axis?.format == null || PCT.test(c.axis.format));
  const isColor = x => typeof x === 'string' && /^[#\w(),.%\s-]{1,40}$/.test(x);
  // A category's own colours are kept.
  const colorOk = c => cat(c, ['scale']) && only(c.scale, ['domain', 'range'])
    && (!c.scale || (Array.isArray(c.scale.domain) && Array.isArray(c.scale.range) && c.scale.range.length >= c.scale.domain.length && c.scale.range.every(isColor)));

  const ink = dark ? '#ffffff' : '#1f2329', muted = dark ? '#a6a6a6' : '#646a73', line = dark ? '#3a3a3a' : '#e5e6eb', paper = dark ? '#242424' : '#ffffff';
  // The field may hold numbers written as text; anything else has no value.
  const val = v => v === null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v);
  const full = v => v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const trim = n => String(Number(n.toFixed(Math.abs(n) < 10 ? 2 : 1)));
  const short = v => {
    const a = Math.abs(v), units = zh ? [[1e8, '亿'], [1e4, '万']] : [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [n, u] of units) if (a >= n) return trim(v / n) + u;
    return full(v);
  };
  const html = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // The order vega gives the values of a field: as listed, sorted, or as they come (sort: null).
  const domain = (c, byDefault) => {
    const all = [...new Set(rows.map(r => r[c.field]).map(v => v == null ? '' : v))], sort = c.sort === undefined ? byDefault : c.sort;
    if (sort === null) return all;
    const up = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    if (Array.isArray(sort)) return [...sort.filter(v => all.includes(v)), ...all.filter(v => !sort.includes(v))];
    return all.sort(sort === 'descending' ? (a, b) => up(b, a) : up);
  };
  const key = (r, c) => r[c.field] == null ? '' : r[c.field];
  const colorOf = (c, v, i) => { const k = c?.scale ? c.scale.domain.indexOf(v) : -1; return k >= 0 ? c.scale.range[k] : RESULT_COLORS[i % RESULT_COLORS.length]; };
  const text = { fontFamily: 'Inter, -apple-system, "PingFang SC", sans-serif', color: ink };
  const tooltip = { backgroundColor: paper, borderColor: line, textStyle: { color: ink, fontSize: 12 }, confine: true };
  const height = d => typeof spec.height === 'number' && spec.height >= 80 ? spec.height : d;

  if (mark.type === 'arc') {
    if (!only(enc, ['theta', 'color', 'tooltip']) || !num(enc.theta, ['stack']) || !colorOk(enc.color)) return null;
    const sums = new Map();
    for (const r of rows) { const v = val(r[enc.theta.field]); if (v != null && v < 0) return null; const k = key(r, enc.color); sums.set(k, (sums.get(k) ?? 0) + (v ?? 0)); }
    const data = domain(enc.color, null).map((k, i) => ({ name: String(k), value: sums.get(k), itemStyle: { color: colorOf(enc.color, k, i) } }));
    return { height: height(320), option: { textStyle: text, tooltip: { ...tooltip, trigger: 'item', formatter: p => `${html(p.name)}<br>${full(p.value)}（${p.percent.toFixed(1)}%）` },
      series: [{ type: 'pie', radius: narrow ? ['32%', '48%'] : ['44%', '66%'], center: ['50%', '50%'], startAngle: 90, itemStyle: { borderColor: paper, borderWidth: 2 },
        label: { color: ink, lineHeight: 17, formatter: p => narrow ? `${p.name}\n${p.percent.toFixed(1)}% ${short(p.value)}` : `${p.name}，${p.percent.toFixed(1)}%\n${full(p.value)}` }, data }] } };
  }

  if ((mark.type !== 'line' && mark.type !== 'bar') || !only(enc, ['x', 'y', 'color', 'xOffset', 'yOffset', 'tooltip'])) return null;
  const flat = mark.type === 'bar' && enc.x?.type === 'quantitative', [c, v] = flat ? [enc.y, enc.x] : [enc.x, enc.y], offset = flat ? enc.yOffset : enc.xOffset;
  if (!cat(c, ['axis']) || !only(c.axis, ['title', 'labelAngle', 'grid']) || !num(v, ['stack']) || (enc.color && !colorOk(enc.color))) return null;
  if ((flat ? enc.xOffset : enc.yOffset) || (offset && (mark.type !== 'bar' || !only(offset, ['field', 'type']) || offset.field !== enc.color?.field))) return null;
  const stacked = mark.type === 'bar' && !!enc.color && !offset && enc.color.field !== c.field;
  if (v.stack !== undefined && !(v.stack === true || v.stack === 'zero') && !(v.stack === null && !stacked)) return null;

  const cats = domain(c), groups = enc.color ? domain(enc.color) : [null], byGroup = groups.map(() => cats.map(() => null)), many = groups.length > 1;
  for (const r of rows) {
    const n = val(r[v.field]); if (n == null) continue;
    const g = byGroup[enc.color ? groups.indexOf(key(r, enc.color)) : 0], i = cats.indexOf(key(r, c));
    if (g[i] != null && mark.type === 'line' && !v.aggregate) return null;   // several points on one day: not one line
    g[i] = (g[i] ?? 0) + n;
  }
  const pct = v.axis?.format ? x => (x * 100).toFixed(1) + '%' : null, show = pct ?? full, tag = pct ?? (narrow ? short : full);   // tag: printed on the chart, short on a phone
  const titleOf = f => { const t = f.axis?.title !== undefined ? f.axis.title : f.title; return t === null ? '' : typeof t === 'string' ? t : f.field; };
  const name = g => g === null ? titleOf(v) || v.field : String(g);
  // Coloured by the category itself: one bar each, so they share the one slot instead of leaving gaps.
  const own = !!enc.color && enc.color.field === c.field && mark.type === 'bar';
  const series = byGroup.map((data, k) => ({
    name: name(groups[k]), data, color: enc.color ? colorOf(enc.color, groups[k], k) : isColor(mark.color) ? mark.color : RESULT_COLORS[0],
    ...(mark.type === 'line'
      ? { type: 'line', smooth: true, smoothMonotone: 'x', symbol: 'circle', symbolSize: 5, showSymbol: cats.length <= 60, showAllSymbol: true, lineStyle: { width: 2 }, label: { show: true, position: 'top', color: many ? 'inherit' : muted, fontSize: 11, formatter: p => p.value == null ? '' : tag(p.value) } }
      : { type: 'bar', barMaxWidth: flat ? 16 : 28, ...(stacked || own ? { stack: 'all' } : {}),
        itemStyle: { borderRadius: stacked ? 0 : flat ? [0, 3, 3, 0] : [3, 3, 0, 0] },
        label: { show: true, fontSize: stacked ? 10 : 11, formatter: p => !p.value && (stacked || p.value == null) ? '' : (stacked ? pct ?? short : tag)(p.value), ...(stacked ? { position: 'inside', color: '#fff' } : { position: flat ? 'right' : 'top', color: muted }) } }),
    // Values that would cover each other, or do not fit into their part of a stack, are left to the tooltip.
    labelLayout: stacked ? p => p.labelRect.height > p.rect.height || p.labelRect.width > p.rect.width + (flat ? 0 : 6) ? { x: -999, y: -999 } : {} : { hideOverlap: true },
  }));
  const catAxis = { type: 'category', data: cats.map(String), inverse: flat, axisLine: { lineStyle: { color: line } }, axisTick: { show: false }, axisLabel: { color: muted, ...(flat && narrow ? { width: 110, overflow: 'truncate' } : {}) }, splitLine: { show: false } };
  const valAxis = { type: 'value', name: titleOf(v), nameLocation: 'end', nameTextStyle: { color: muted, align: flat ? 'right' : 'left' }, axisLine: { show: false }, axisTick: { show: false },
    axisLabel: { color: muted, hideOverlap: true, formatter: pct ?? short }, splitLine: { lineStyle: { color: line, type: 'dashed' } } };
  const legend = many && !own && enc.color.legend !== null;
  const top = (legend ? 28 : 8) + (!flat && valAxis.name ? 26 : 12);
  if (flat) { valAxis.nameLocation = 'middle'; valAxis.nameGap = 28; valAxis.nameTextStyle = { color: muted }; }
  return { height: height(flat ? Math.max(180, top + 50 + cats.length * (stacked || own || !many ? 30 : 12 + 18 * groups.length)) : legend ? 300 : 270), option: {
    textStyle: text, legend: legend ? { type: 'scroll', top: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, textStyle: { color: muted }, pageTextStyle: { color: muted } } : { show: false },
    tooltip: { ...tooltip, trigger: 'axis', axisPointer: { type: mark.type === 'bar' ? 'shadow' : 'line', lineStyle: { color: line } },
      formatter: ps => { const l = ps.filter(p => p.value != null); return [html(ps[0].name), ...l.map(p => `${p.marker}${html(p.seriesName)}：${show(p.value)}`)].join('<br>'); } },
    grid: { left: 8, right: flat ? 70 : 16, top, bottom: flat && valAxis.name ? 28 : 8, containLabel: true },
    xAxis: flat ? valAxis : catAxis, yAxis: flat ? catAxis : valAxis, series } };
}
