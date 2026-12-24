// What older apps need from a service, filled in by an operator: for requests to open pages, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, activate, script, GROUP } from './env.ts';
import { applyDeclarations, declaredFor, planDeclarations } from '../src/late-declarations.ts';
import { setServices } from '../src/runner.ts';

const ASKING = { stock: { audience: 'stock', tcpPort: 1, requires: '用到的表' } };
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
    const file = (apps: object, o: object = {}) => ({ batch: 'b1', confirmedBy: '某人', service: 'stock', apps, ...o });
    const one = (n: string, requires: unknown, specHash = named(n).specHash) => ({ [named(n).id]: { specHash, requires } });
    const errors = (f: unknown) => planDeclarations(store, f, ['stock']).errors.join('\n');

    assert.match(errors(null), /batch is missing[^]*confirmedBy is missing[^]*service is missing[^]*apps is empty/);
    assert.match(errors(file(one('老', []), { service: 'other' })), /does not ask/);
    assert.match(errors(file({ nope0000: { specHash: 'x', requires: [] } })), /no such app/);
    assert.match(errors(file(one('老', ['库.老'], 'other'))), /specHash/);
    assert.match(errors(file(one('不查', []))), /does not call stock/);
    assert.match(errors(file(one('新', ['库.x']))), /declares for itself/);
    assert.match(errors(file(one('老', ['a b']))), /不对/);
    // One bad entry and nothing goes in.
    const mixed = planDeclarations(store, file({ ...one('另一个', ['库.另']), ...one('老', 'x') }), ['stock']);
    assert.throws(() => applyDeclarations(store, mixed), /nothing imported/);
    assert.equal(declaredFor(store, named('另一个'), 'stock'), undefined);

    // A request waiting for the declaration goes on once it is imported.
    store.insertPage({ id: 'p1', name: 'old', chatId: GROUP, chatType: 'group', ownerUnionId: env.bob.unionId, ownerOpenId: env.bob.openId, pending: null });
    store.updatePage('p1', { status: 'active', version: 1, apps: [{ name: '老', chatId: GROUP, line: '老', global: false }] as any });
    env.fake.approvals.set('INST', { approvalCode: 'PAGES', status: 'PENDING', tasks: [], openId: env.bob.openId, form: JSON.stringify([{ id: 'w-pages', type: 'textarea', value: 'old' }, { id: 'w-people', type: 'contact', open_ids: [env.carol.openId] }]) } as any);
    const poll = () => (env.amber.bot as any).pollApprovals();
    await poll();
    assert.equal(store.getPageRequest('INST')!.data.pages[0].undeclared.length, 1);
    applyDeclarations(store, planDeclarations(store, file(one('老', ['库.老', '库.老'])), ['stock']));
    await poll(); await poll();
    const p = store.getPageRequest('INST')!.data.pages[0];
    assert.deepEqual([p.requires, p.undeclared], [{ stock: ['库.老'] }, []]);
    assert.match(env.fake.comments.at(-1)!.text, /用到的表：库\.老/);

    // The app itself is untouched, so what its calls carry is too.
    assert.equal(JSON.stringify(named('老')), before);
    assert.equal(named('老').script.services!.stock.requires, undefined);
    // Importing again corrects it, and says what was there.
    const again = planDeclarations(store, file(one('老', []), { batch: 'b2' }), ['stock']);
    assert.deepEqual(again.rows[0].was, ['库.老']);
    applyDeclarations(store, again);
    assert.deepEqual(declaredFor(store, old, 'stock'), []);
    // Not for the next version, whatever its id.
    assert.equal(declaredFor(store, { ...old, specHash: 'next' }, 'stock'), undefined);
  } finally { await env.close(); }
});
