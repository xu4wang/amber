// What older apps need from a service, filled in by an operator: for requests to open pages, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, GROUP } from './env.ts';
import { declaredFor, importDeclarations, planDeclarations } from '../src/late-declarations.ts';
import { Store } from '../src/db.ts';
import { mkdtempSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setServices } from '../src/runner.ts';

const ASKING = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表', requiresPattern: '[^.]+\\.[^.]+' } };
const file = (apps: object, o: object = {}) => JSON.stringify({ batch: 'b1', confirmedBy: 'on_someone', ref: 'om_x', service: 'stock', apps, ...o });
const app = (name: string, services: object) => ({ chatId: GROUP, chatType: 'group', name, params: [], script: script('print(1)', { services }) });

test('late declarations: checked as a whole, kept beside the version they are for, and used by page requests', async () => {
  const env = await makeEnv({ services: ASKING, pageRequests: { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people', commentAs: 'ou_alice' } } as any);
  const { store } = env.amber;
  const named = (n: string) => store.activeByName(GROUP, n)!;
  try {
    setServices({ stock: { audience: 'stock', tcpPort: 1 } } as any);
    for (const n of ['老', '另一个']) await activate(env, app(n, { stock: { calls: 1 } }), env.bob);
    await activate(env, app('不查', {}), env.bob);
    setServices(ASKING as any);
    await activate(env, app('新', { stock: { calls: 1, requires: ['库.新'] } }), env.bob);
    const old = named('老'), before = JSON.stringify(old);
    const one = (n: string, requires: unknown, specHash = named(n).specHash) => ({ [named(n).id]: { specHash, requires } });
    const errors = (f: string, services: any = ASKING) => planDeclarations(store, f, services).errors.join('\n');
    const apply = (f: string) => { const p = importDeclarations(store, f, ASKING, 'op'); assert.deepEqual(p.errors, []); return p; };

    assert.match(errors('{'), /not JSON/);
    assert.match(errors('null'), /batch is missing[^]*confirmedBy is missing[^]*service is missing[^]*ref is missing[^]*apps is empty/);
    assert.match(errors(file(one('老', []), { confirmedBy: '某人' })), /union_id/);
    assert.match(errors(file(one('老', []), { service: 'toString' })), /does not ask/);
    assert.match(errors(file(one('老', [])), { stock: { requires: 'x' } }), /requiresPattern/);
    assert.match(errors(file(one('老', ['库.老', 'unqualified', 'a.b.c']))), /not in the form stock takes: unqualified, a\.b\.c/);
    assert.match(errors(file(one('老', []), { service: 'other' })), /does not ask/);
    assert.match(errors(file({ nope0000: { specHash: 'x', requires: [] } })), /no such app/);
    assert.match(errors(file(one('老', ['库.老'], 'other'))), /specHash/);
    assert.match(errors(file(one('不查', []))), /does not call stock/);
    assert.match(errors(file(one('新', ['库.x']))), /declares for itself/);
    assert.match(errors(file(one('老', ['a b']))), /不对/);
    // One bad entry and nothing goes in.
    assert.equal(importDeclarations(store, file({ ...one('另一个', ['库.另']), ...one('老', 'x') }), ASKING, 'op').errors.length, 1);
    assert.equal(declaredFor(store, named('另一个'), 'stock'), undefined);

    // A request waiting for the declaration goes on once it is imported.
    store.insertPage({ id: 'p1', name: 'old', chatId: GROUP, chatType: 'group', ownerUnionId: env.bob.unionId, ownerOpenId: env.bob.openId, pending: null });
    store.updatePage('p1', { status: 'active', version: 1, apps: [{ name: '老', chatId: GROUP, line: '老', global: false }] as any });
    env.fake.approvals.set('INST', { approvalCode: 'PAGES', status: 'PENDING', tasks: [], openId: env.bob.openId, form: JSON.stringify([{ id: 'w-pages', type: 'textarea', value: 'old' }, { id: 'w-people', type: 'contact', open_ids: [env.carol.openId] }]) } as any);
    const poll = () => (env.amber.bot as any).pollApprovals();
    await poll();
    assert.equal(store.getPageRequest('INST')!.data.pages[0].undeclared.length, 1);
    apply(file(one('老', ['库.老', '库.老'])));
    const rec = store.db.prepare(`SELECT * FROM audit WHERE action = 'operator.declare'`).all() as any[];
    assert.equal(rec.length, 1);
    assert.match(JSON.stringify(rec[0]), /on_someone[^]*om_x[^]*op[^]*[0-9a-f]{64}/);
    await poll(); await poll();
    const p = store.getPageRequest('INST')!.data.pages[0];
    assert.deepEqual([p.requires, p.undeclared], [{ stock: ['库.老'] }, []]);
    assert.match(env.fake.comments.at(-1)!.text, /用到的表：库\.老/);

    // The app itself is untouched, so what its calls carry is too.
    assert.equal(JSON.stringify(named('老')), before);
    assert.equal(named('老').script.services!.stock.requires, undefined);
    // Importing again corrects it, and says what was there.
    assert.deepEqual(apply(file(one('老', []), { batch: 'b2' })).rows[0].was, ['库.老']);
    // The request went by the earlier list: it stops, keeping what people saw.
    await poll();
    const d = store.getPageRequest('INST')!.data;
    assert.match(d.problems.join(), /「老」补录的声明已经更正/);
    assert.deepEqual(d.pages[0].requires, { stock: ['库.老'] });
    assert.deepEqual(declaredFor(store, old, 'stock'), []);
    // Replaced between the check and the import: checked again as it is written.
    const stale = file(one('老', ['库.迟']));
    assert.equal(errors(stale), '');
    await activate(env, app('老', { stock: { calls: 1, requires: ['库.自己'] } }), env.bob);
    assert.match(importDeclarations(store, stale, ASKING, 'op').errors.join(), /not active/);
    // Not for the next version, whatever its id.
    assert.equal(declaredFor(store, { ...old, specHash: 'next' }, 'stock'), undefined);
  } finally { await env.close(); }
});

test('late declarations: a corrected list does not slip into a request with the next version', async () => {
  const two = { ...ASKING, other: { audience: 'other', tcpPort: 2, requires: '用到的表', requiresPattern: '.+' } };
  const env = await makeEnv({ services: two, pageRequests: { code: 'PAGES', pagesField: 'w-pages', peopleField: 'w-people' } } as any);
  const { store } = env.amber;
  try {
    setServices({ stock: { audience: 'stock', tcpPort: 1 }, other: { audience: 'other', tcpPort: 2 } } as any);
    await activate(env, app('双', { stock: { calls: 1 }, other: { calls: 1 } }), env.bob);
    setServices(two as any);
    const c = store.activeByName(GROUP, '双')!;
    const say = (t: string) => assert.deepEqual(importDeclarations(store, file({ [c.id]: { specHash: c.specHash, requires: [t] } }, { service: 'other' }), two, 'op').errors, []);
    say('库.旧');
    store.insertPage({ id: 'p1', name: 'two', chatId: GROUP, chatType: 'group', ownerUnionId: env.bob.unionId, ownerOpenId: env.bob.openId, pending: null });
    store.updatePage('p1', { status: 'active', version: 1, apps: [{ name: '双', chatId: GROUP, line: '双', global: false }] as any });
    env.fake.approvals.set('INST', { approvalCode: 'PAGES', status: 'PENDING', tasks: [], openId: env.bob.openId, form: JSON.stringify([{ id: 'w-pages', type: 'textarea', value: 'two' }, { id: 'w-people', type: 'contact', open_ids: [env.carol.openId] }]) } as any);
    const poll = () => (env.amber.bot as any).pollApprovals();
    await poll();
    const before = store.getPageRequest('INST')!.data;
    // Corrected, and a new version out, before Amber looks again.
    say('库.对');
    await activate(env, app('双', { stock: { calls: 1, requires: ['库.补'] }, other: { calls: 1, requires: ['库.对'] } }), env.bob);
    await poll();
    const d = store.getPageRequest('INST')!.data;
    assert.equal(d.problems.length, 1);
    assert.deepEqual(d.pages, before.pages);
    // One already approved: it stops as well, and says so there.
    env.amber.bot.cfg.pageRequests!.commentAs = 'ou_alice';
    store.insertPageRequest('DONE', 'PENDING', { ...before, pages: [{ ...before.pages[0], undeclared: [], apps: [{ name: '双', commandId: c.id, specHash: c.specHash, requires: { other: ['库.旧'] } }] }] });
    store.setPageRequestCommented('DONE');
    env.fake.approvals.set('DONE', { ...env.fake.approvals.get('INST')!, status: 'APPROVED' });
    await poll();
    assert.equal(store.getPageRequest('DONE')!.status, 'APPROVED');
    assert.match(env.fake.comments.filter(x => x.instance === 'DONE').map(x => x.text).join(), /请重新提交[^]*已经更正/);
    // Approved long ago by Feishu's clock, whenever Amber read it: not to be acted on, and reading it again changes nothing.
    const done = env.fake.approvals.get('DONE')!, reqs = (env.amber.bot as any).pageRequests;
    for (const endTime of [Date.now() - 8 * 24 * 3600_000, NaN, Date.now()]) {
      done.endTime = endTime;
      await reqs.sync('DONE');
      assert.equal(store.getPageRequest('DONE')!.status, 'EXPIRED');
    }
    env.fake.approvals.set('LATE', { ...done, endTime: Date.now() - 8 * 24 * 3600_000 });
    await reqs.sync('LATE');
    assert.equal(store.getPageRequest('LATE')!.status, 'EXPIRED', 'also when first read by then');
    assert.equal(store.getPageRequest('INST')!.status, 'PENDING');
  } finally { await env.close(); }
});

test('late declarations: checking a file opens the database read-only, also one from before the table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amber-declare-'));
  new Store(dir).db.close();   // an empty database, then as an older Amber left it
  const db = new DatabaseSync(join(dir, 'amber.db'));
  db.exec('DROP TABLE late_declarations');
  db.close();
  const tables = () => { const d = new DatabaseSync(join(dir, 'amber.db'), { readOnly: true }); const r = d.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(); d.close(); return JSON.stringify(r); };
  const before = tables();
  const store = new Store(dir, { readOnly: true });
  assert.match(planDeclarations(store, file({ nope: {} }), ASKING).errors.join(), /no such app/);
  assert.equal(store.getLateDeclaration('x', 'stock'), undefined);
  assert.throws(() => store.audit(null, 'x', {}), /readonly/);
  store.db.close();
  assert.equal(tables(), before);
  assert.match(readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8'), /readOnly: cmd === 'declare' && !rest\.includes\('--apply'\)/);
});
