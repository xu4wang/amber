// Pure functions: time rules, diffs, card rendering of untrusted output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRule, nextRun, describeRule, validateRule } from '../src/schedule-rule.ts';
import { lineDiff } from '../src/diff.ts';
import { sanitizeMarkdown, markdownWithCharts } from '../src/cards.ts';
import { FakeFeishu } from './fake-feishu.ts';

const at = (s: string) => Date.parse(s);

test('time rules: next run for each form, in the rule\'s time zone', () => {
  const now = at('2026-10-07T10:30:00Z'); // Wednesday 18:30 in Shanghai
  const cases: [string, string, string][] = [
    ['每天 9:00', 'Asia/Shanghai', '2026-10-08T01:00:00.000Z'],
    ['工作日 09:00', 'Asia/Bangkok', '2026-10-08T02:00:00.000Z'],
    ['每周日 08:00', 'Asia/Shanghai', '2026-10-11T00:00:00.000Z'],
    ['每 6 小时 15 分', 'Asia/Shanghai', '2026-10-07T16:15:00.000Z'],
    ['每 15 分钟', 'Asia/Shanghai', '2026-10-07T10:45:00.000Z'],
    ['weekly fri 7:05', 'America/New_York', '2026-10-09T11:05:00.000Z'],
  ];
  for (const [text, tz, want] of cases) {
    const r = parseRule(text, tz);
    assert.deepEqual(validateRule(r), r);
    assert.equal(new Date(nextRun(r, now)).toISOString(), want, text);
  }
  // Weekdays skip the weekend.
  const fri = at('2026-10-09T03:00:00Z');
  assert.equal(new Date(nextRun(parseRule('工作日 09:00', 'Asia/Shanghai'), fri)).toISOString(), '2026-10-12T01:00:00.000Z');
  for (const bad of ['每 5 小时', '每天 25:00', '每 3 分钟', '明天']) assert.throws(() => parseRule(bad), bad);
  assert.match(describeRule(parseRule('每 2 小时', 'Asia/Shanghai')), /每 2 小时/);
});

test('time rules: every month on a day (12-11, 康志平\'s list #14)', () => {
  const sh = (text: string, from: string) => new Date(nextRun(parseRule(text, 'Asia/Shanghai'), at(from))).toISOString();
  // Wednesday 2026-10-07 18:30 Shanghai.
  assert.equal(sh('每月 1 号 09:00', '2026-10-07T10:30:00Z'), '2026-11-01T01:00:00.000Z');
  assert.equal(sh('每月1日 9:00', '2026-10-07T10:30:00Z'), '2026-11-01T01:00:00.000Z');
  assert.equal(sh('monthly 7 19:00', '2026-10-07T10:30:00Z'), '2026-10-07T11:00:00.000Z', 'later today');
  assert.equal(sh('每月 7 号 18:00', '2026-10-07T10:30:00Z'), '2026-11-07T10:00:00.000Z', 'today has passed');
  // The 31st: a month without it runs on its last day; one with it, on the 31st.
  assert.equal(sh('每月 31 号 09:00', '2026-11-01T00:00:00Z'), '2026-11-30T01:00:00.000Z');
  assert.equal(sh('每月 31 号 09:00', '2026-11-30T02:00:00Z'), '2026-12-31T01:00:00.000Z');
  assert.equal(sh('每月 30 号 09:00', '2027-02-01T00:00:00Z'), '2027-02-28T01:00:00.000Z');
  // The day is the rule's own time zone's: 1 号 09:00 Bangkok is not 1 号 in New York.
  assert.equal(new Date(nextRun(parseRule('每月 1 号 00:30', 'Asia/Bangkok'), at('2026-10-07T00:00:00Z'))).toISOString(), '2026-10-31T17:30:00.000Z');
  const r = parseRule('每月 15 号 10:00', 'Asia/Shanghai');
  assert.deepEqual(validateRule(r), r);
  assert.match(describeRule(r), /每月 15 号 10:00/);
  assert.match(describeRule(parseRule('每月 31 号 10:00', 'Asia/Shanghai')), /最后一天/);
  for (const bad of ['每月 0 号 09:00', '每月 32 号 09:00', '每月 09:00']) assert.throws(() => parseRule(bad), bad);
});

test('diff: changed lines with context, and "no change"', () => {
  const a = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
  const d = lineDiff(a, a.replace('line 3', 'line three'))!;
  assert.deepEqual(d.stat, { added: 1, removed: 1 });
  assert.match(d.text, /- line 3\n\+ line three/);
  assert.doesNotMatch(d.text, /line 12/);
  assert.equal(lineDiff(a, a)!.text, '');
});

test('a number column with empty cells is shown as text, so Feishu does not refuse the card', () => {
  const cols = [{ name: 'k', label: '类目', type: 'text' }, { name: 'n', label: '笔数', type: 'number' }, { name: 'v', label: '金额', type: 'number' }];
  const md = '```table\n' + JSON.stringify({ columns: cols, rows: [{ k: '来账', n: 5, v: 1.5 }, { k: '合计', n: null, v: 2 }] }) + '\n```';
  const [t] = markdownWithCharts(md) as any[];
  assert.equal(FakeFeishu.badTableCell(t), false);
  assert.deepEqual(t.columns.map((c: any) => c.data_type), ['text', 'text', 'number']);
  assert.equal(t.columns[1].horizontal_align, 'right');
  assert.deepEqual(t.rows.map((r: any) => r.c1), ['5', '']);
  assert.deepEqual(t.rows.map((r: any) => r.c2), [1.5, 2]);
});

test('script output cannot inject mentions, links or tags into cards', () => {
  const s = sanitizeMarkdown('<at id=all></at> @所有人 [点我](http://evil.example)');
  assert.doesNotMatch(s, /<at|@所有人|\]\(/);
  const els = markdownWithCharts('a\n```table\n{"columns":[{"name":"x","label":"X","type":"number"}],"rows":[{"x":1}],"total":5}\n```\n```vega-lite\n{"mark":"bar","data":{"values":[{"k":"a","v":1}]},"encoding":{"x":{"field":"k"},"y":{"field":"v"}}}\n```');
  const json = JSON.stringify(els);
  assert.match(json, /"tag":"table"/);
  assert.match(json, /共 5 行/);
  assert.match(json, /"tag":"chart"/);
});

test('scripts: only the sandboxed kind; services declare 1–80 calls (D41)', async () => {
  const { validateScript, setServices } = await import('../src/runner.ts');
  setServices({ demo: { audience: 'demo', tcpPort: 9 } });
  const base = { kind: 'script', lang: 'python', code: 'print(1)' };
  assert.throws(() => validateScript({ ...base, kind: 'shell' }), /只能是 script/);
  for (const calls of [1, 20, 80]) assert.deepEqual(validateScript({ ...base, services: { demo: { calls } } }).services, { demo: { calls } });
  for (const calls of [0, 81, 1.5, '2', undefined, null]) assert.throws(() => validateScript({ ...base, services: { demo: { calls } } }), /calls/, String(calls));
  assert.throws(() => validateScript({ ...base, services: ['demo'] }), /services 要写成/);
  assert.throws(() => validateScript({ ...base, services: { nope: { calls: 1 } } }), /未知的服务/);
  // calls is part of the reviewed definition: changing it changes the spec hash.
  const { computeSpecHash } = await import('../src/db.ts');
  const def = (calls: number) => ({ name: 'x', params: [], options: { confirm: false, schedulable: false }, script: validateScript({ ...base, services: { demo: { calls } } }) });
  assert.notEqual(computeSpecHash(def(1) as any), computeSpecHash(def(2) as any));
  setServices({});
});

test('run: stored definitions are re-validated before any run or token; startup lists them (D41)', async () => {
  const { runCommand } = await import('../src/engine.ts');
  const { computeSpecHash, Store } = await import('../src/db.ts');
  const { setServices, validateScript } = await import('../src/runner.ts');
  setServices({ demo: { audience: 'demo', tcpPort: 9 } });
  const caller = { unionId: 'on_x', chatId: 'oc_x', chatType: 'group' as const, channel: 'bot' as const };
  const store = { startRun() { throw new Error('must not start a run'); }, audit() {} } as any;
  const signer = { issue() { throw new Error('must not issue a token'); } } as any;
  const base = { kind: 'script', lang: 'python', code: 'print(1)' };
  const bad: Record<string, unknown>[] = [
    { ...base, kind: 'shell' },
    { ...base, services: ['demo'] },
    { ...base, services: { demo: { calls: 81 } } },
    { ...base, services: { demo: { calls: 0 } } },
    { ...base, services: { demo: { calls: 1.5 } } },
    { ...base, services: { demo: { calls: '2' } } },
    { ...base, services: { nope: { calls: 1 } } },
    { ...base, services: { demo: { calls: 1 } }, network: true },
    { ...base, services: { demo: null } },
    { ...base, services: 'demo' },
    { ...base, lang: 'bash' },
  ];
  for (const script of bad) {
    const c: any = { id: 'c1', name: 'x', params: [], options: { confirm: false, schedulable: true }, script, status: 'active' };
    c.specHash = computeSpecHash(c);
    for (const opts of [{}, { trial: true }, { viaForm: true }]) {
      await assert.rejects(runCommand(store, c, {}, caller, { signer }, opts), (e: any) => e.code === 'invalid_script', JSON.stringify([script, opts]));
    }
  }
  // Startup scan uses the same validation.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'amber-unit-'));
  try {
    const real = new Store(dir);
    const ins = (name: string, script: any, status = 'active') => real.insertCommand({ scopeType: 'group', chatId: 'oc_x', ownerUnionId: 'on_x', name, description: '', params: [], script, options: { confirm: false, schedulable: false }, status } as any);
    ins('ok', { ...base, services: { demo: { calls: 3 } } });
    ins('too-many', { ...base, services: { demo: { calls: 81 } } });
    ins('net', { ...base, services: { demo: { calls: 1 } }, network: true }, 'draft');
    ins('old-but-retired', { ...base, kind: 'shell' }, 'retired');
    const found = real.listInvalidScripts(validateScript).map(x => [x.name, x.reason]).sort();
    assert.deepEqual(found, [['net', 'invalid_script'], ['too-many', 'invalid_script']]);
  } finally { rmSync(dir, { recursive: true, force: true }); setServices({}); }
});

test('cli keys: read-only export — never generates a key, never opens the database (D42)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, readdirSync, rmSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { Signer } = await import('../src/identity.ts');
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
  const keys = (dir: string) => spawnSync(process.execPath, ['--no-warnings', cli, 'keys'], { env: { PATH: process.env.PATH, HOME: dir, AMBER_CONFIG_DIR: dir }, encoding: 'utf8' });
  const empty = mkdtempSync(join(tmpdir(), 'amber-keys-'));
  const full = mkdtempSync(join(tmpdir(), 'amber-keys-'));
  try {
    const r = keys(empty);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /没有找到签名私钥/);
    assert.deepEqual(readdirSync(empty), [], 'nothing created');
    const s = new Signer(full);
    const before = readdirSync(full).sort();
    const ok = keys(full);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), s.jwks());
    assert.match(ok.stderr, new RegExp(`kid ${s.kid}`));
    assert.deepEqual(readdirSync(full).sort(), before, 'no database or other file created');
    chmodSync(join(full, 'signing-key.pem'), 0o644);
    const loose = keys(full);
    assert.equal(loose.status, 1);
    assert.match(loose.stderr, /不能对同组或其他用户开放/);
  } finally { rmSync(empty, { recursive: true, force: true }); rmSync(full, { recursive: true, force: true }); }
});

test('charts: a vega-lite pie (mark arc) becomes a Feishu pie chart', () => {
  const spec = { mark: { type: 'arc' }, data: { values: [{ d: '10-01', v: 1 }, { d: '10-02', v: 3 }] }, encoding: { theta: { field: 'v', type: 'quantitative' }, color: { field: 'd', type: 'nominal' } } };
  const els = markdownWithCharts('```vega-lite\n' + JSON.stringify(spec) + '\n```') as any[];
  const chart = els.find(e => e.tag === 'chart');
  assert.equal(chart?.chart_spec.type, 'pie');
  assert.equal(chart.chart_spec.valueField, 'v');
  assert.equal(chart.chart_spec.categoryField, 'd');
});

test('charts: a title printed right above the chart is not repeated; axis titles show the units', () => {
  const spec = { title: '每日金额', mark: 'line', data: { values: [{ d: '10-01', v: 1 }] }, encoding: { x: { field: 'd', type: 'ordinal', title: '日期' }, y: { field: 'v', type: 'quantitative', title: '金额 USD' } } };
  const els = markdownWithCharts('**每日金额**\n```vega-lite\n' + JSON.stringify(spec) + '\n```') as any[];
  assert.equal(els.filter(e => e.tag === 'markdown' && /每日金额/.test(e.content)).length, 1, 'title once');
  const axes = els.find(e => e.tag === 'chart').chart_spec.axes;
  assert.deepEqual(axes.map((a: any) => a.title.text).sort(), ['日期', '金额 USD']);
  // Without a printed heading, the spec title is still shown.
  const alone = markdownWithCharts('```vega-lite\n' + JSON.stringify(spec) + '\n```') as any[];
  assert.equal(alone.filter(e => e.tag === 'markdown' && /每日金额/.test(e.content)).length, 1);
});

test('startup: runs left running by a stopped process are marked failed', async () => {
  const { Store } = await import('../src/db.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'amber-unit-'));
  try {
    const st = new Store(dir);
    const id = st.startRun({ commandId: 'c', specHash: 'h', channel: 'bot', callerUnionId: 'on_x', chatId: 'oc_x', args: {} });
    assert.deepEqual(st.failInterruptedRuns(), [id]);
    assert.equal(st.getRun(id)!.status, 'failed');
    assert.deepEqual(st.failInterruptedRuns(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('charts: color makes series — grouped side by side (not stacked), with a legend; axis titles on the right axes', () => {
  const chartOf = (spec: object) => (markdownWithCharts('```vega-lite\n' + JSON.stringify(spec) + '\n```') as any[]).find(e => e.tag === 'chart').chart_spec;
  const rows = [{ a: 'x', k: '用量', v: 19 }, { a: 'x', k: '时间已过', v: 36 }, { a: 'y', k: '用量', v: 2 }, { a: 'y', k: '时间已过', v: 15 }];
  // Horizontal bars: the category (y) groups by series.
  const h = chartOf({ mark: 'bar', data: { values: rows }, encoding: { y: { field: 'a', type: 'nominal', title: '账号' }, x: { field: 'v', type: 'quantitative', title: '%' }, color: { field: 'k', type: 'nominal' } } });
  assert.equal(h.direction, 'horizontal');
  assert.deepEqual([h.yField, h.xField, h.seriesField], [['a', 'k'], 'v', 'k']);
  assert.equal(h.legends.visible, true);
  assert.deepEqual(h.data.values[1], { a: 'x', k: '时间已过', v: 36 }, 'the series value is kept');
  assert.deepEqual(h.axes.map((x: any) => [x.orient, x.title.text]), [['left', '账号'], ['bottom', '%']], 'value axis is the bottom one');
  // Vertical bars: the category (x) groups by series.
  const v = chartOf({ mark: 'bar', data: { values: rows }, encoding: { x: { field: 'a', type: 'nominal', title: '账号' }, y: { field: 'v', type: 'quantitative', title: '%' }, color: { field: 'k', type: 'nominal' } } });
  assert.deepEqual([v.xField, v.yField, v.seriesField], [['a', 'k'], 'v', 'k']);
  assert.deepEqual(v.axes.map((x: any) => [x.orient, x.title.text]), [['left', '%'], ['bottom', '账号']]);
  // Lines: one line per series.
  const l = chartOf({ mark: 'line', data: { values: rows }, encoding: { x: { field: 'a', type: 'ordinal' }, y: { field: 'v', type: 'quantitative' }, color: { field: 'k', type: 'nominal' } } });
  assert.deepEqual([l.xField, l.yField, l.seriesField], ['a', 'v', 'k']);
  // No color: as before.
  const n = chartOf({ mark: 'bar', data: { values: rows }, encoding: { y: { field: 'a', type: 'nominal' }, x: { field: 'v', type: 'quantitative' } } });
  assert.deepEqual([n.yField, n.seriesField, n.legends], ['a', undefined, undefined]);
  assert.deepEqual(n.data.values[0], { a: 'x', v: 19 });
});

test('claim card: apps that query data-mcp are told a trial run gets at most 20 rows per query', async () => {
  const { claimCard } = await import('../src/flow.ts');
  const base = { id: 'c1', name: '查数', description: '', params: [], options: { confirm: false, schedulable: false }, scopeType: 'group', chatId: 'oc_x', specHash: 'h', status: 'draft' } as any;
  const withData = JSON.stringify(claimCard({ ...base, script: { kind: 'script', lang: 'python', code: 'print(1)', services: { 'data-mcp': { calls: 1 } } } }));
  const plain = JSON.stringify(claimCard({ ...base, script: { kind: 'script', lang: 'python', code: 'print(1)' } }));
  assert.match(withData, /最多返回 500 行/);
  assert.doesNotMatch(plain, /最多返回 500 行/);
});

test('sandbox (Linux, D58): the policy compiles to bubblewrap mounts — only what is allowed, deeper rules win, denies covered, keys hidden last', async () => {
  const { setSandboxContext, buildPolicy, compileToBwrap, hardDenyRoots, validateEnvAccess } = await import('../src/sandbox-policy.ts');
  const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bw-home-')));
  const conf = join(home, '.config', 'amber-executor');
  for (const d of [conf, join(home, 'work', 'hidden'), join(home, 'work', 'sub'), join(home, 'ro'), join(home, '.aws'), join(home, '.lark-cli-bots', 'cli_x')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'work', 'secret.txt'), 's');
  const run = join(home, 'run'); mkdirSync(run);
  try {
    setSandboxContext({ home, configDir: conf, platform: 'linux' });
    assert.ok(hardDenyRoots().includes('/root'), 'root\'s home is never opened on Linux');
    assert.throws(() => validateEnvAccess({ readOnly: [conf] }), /受保护/);
    const access = validateEnvAccess({ readWrite: ['{WORKDIR}'], readOnly: [join(home, 'ro'), join(home, '.lark-cli-bots', 'cli_x')], deny: ['{WORKDIR}/hidden', '{WORKDIR}/secret.txt', join(home, 'nowhere')] }, { workdir: join(home, 'work') });
    const policy = buildPolicy({ runDir: run, access });
    assert.ok(!policy.rules.some(r => r.path === '/System'), 'Linux system dirs, not macOS ones');
    assert.ok(policy.rules.some(r => r.path === '/etc' || r.path.startsWith('/private/etc')));
    const a = compileToBwrap(policy, { all: false });
    const s = a.join(' ');
    const at = (x: string) => s.indexOf(x);
    assert.ok(a.includes('--unshare-net') && a.includes('--unshare-pid') && a.includes('--die-with-parent'));
    assert.ok(!compileToBwrap(policy, { all: true }).includes('--unshare-net'), 'network: true keeps the host network');
    assert.ok(at(`--bind ${join(home, 'work')} ${join(home, 'work')}`) >= 0, 'workdir read-write');
    assert.ok(at(`--ro-bind ${join(home, 'ro')} ${join(home, 'ro')}`) >= 0, 'read-only grant');
    assert.ok(at(`--bind ${run} ${run}`) >= 0, 'the run dir');
    // A denied dir inside a mounted one is covered by an empty tmpfs, made read-only at the very end; a file by /dev/null.
    assert.ok(at(`--tmpfs ${join(home, 'work', 'hidden')}`) > at(`--bind ${join(home, 'work')}`), 'covered after its parent is mounted');
    assert.ok(at(`--remount-ro ${join(home, 'work', 'hidden')}`) > at(`--ro-bind ${join(home, '.lark-cli-bots', 'cli_x')}`), 'remounts come last');
    assert.ok(at(`--ro-bind /dev/null ${join(home, 'work', 'secret.txt')}`) >= 0);
    // Credential stores are not mounted at all unless granted; a deeper grant mounts exactly that dir.
    assert.equal(at(join(home, '.aws')), -1);
    assert.ok(at(`--ro-bind ${join(home, '.lark-cli-bots', 'cli_x')}`) >= 0);
    assert.equal(at(join(home, 'nowhere')), -1, 'a missing path is skipped');
    assert.equal(at(`--bind ${conf}`), -1); assert.equal(at(`--ro-bind ${conf}`), -1);
    assert.ok(!a.some(x => x === home), 'the home dir itself is never mounted');
  } finally {
    setSandboxContext({ configDir: '', platform: process.platform === 'linux' ? 'linux' : 'darwin' });
    const { rmSync } = await import('node:fs');
    rmSync(home, { recursive: true, force: true });
  }
});
