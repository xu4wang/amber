// 「用飞书登录」on the website: Feishu says who is in this browser; the answer only counts in the browser that asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeEnv } from './env.ts';
import { feishuOAuth, type LarkOAuth } from '../src/lark-user.ts';

const get = (url: string, cookie = '') => fetch(url, { redirect: 'manual', headers: cookie ? { cookie } : {} });
const cookies = (r: Response) => Object.fromEntries(r.headers.getSetCookie().map(c => { const [k, ...v] = c.split(';')[0].split('='); return [k, v.join('=')]; }));

function fakeLogin() {
  const seen: any[] = [], codes = new Map<string, { unionId: string; openId?: string }>();
  let challenge = '';
  const real = feishuOAuth('cli_x', 'secret', (async () => { throw new Error('no network in tests'); }) as any);
  const oauth: LarkOAuth = { ...real,
    loginUrl: o => { challenge = o.challenge; return real.loginUrl(o); },
    async loginWho(o) {
      seen.push(o);
      assert.equal(createHash('sha256').update(o.verifier).digest('base64url'), challenge, 'PKCE pair');
      const who = codes.get(o.code); codes.delete(o.code);
      if (!who) throw new Error('invalid_grant');
      return who;
    } };
  return { oauth, codes, seen };
}

test('feishu login: same person as the chat login, back to the page asked for', async () => {
  const f = fakeLogin(), env = await makeEnv({ feishuLogin: true }, { larkOAuth: f.oauth }), web = `http://127.0.0.1:${env.webPort}`;
  try {
    const home = await (await get(web + '/')).text();
    assert.ok(home.includes('href="/auth/feishu"') && !home.includes('点卡片上的「打开 Amber 网站」') && !home.includes('<!--feishu') && !home.includes('<!--card'));
    const page = await (await get(`${web}/p/0123abcd/`)).text();
    assert.ok(page.includes('/auth/feishu?next=%2Fp%2F0123abcd%2F') && page.includes('target="_top"'));

    const start = await get(`${web}/auth/feishu?next=${encodeURIComponent('/p/0123abcd/')}`), to = new URL(start.headers.get('location')!);
    assert.equal(start.status, 302);
    assert.equal(to.origin + to.pathname, 'https://accounts.feishu.cn/open-apis/authen/v1/authorize');
    assert.equal(to.searchParams.get('redirect_uri'), `${web}/auth/feishu/callback`);
    assert.equal(to.searchParams.get('scope'), null, 'asks for no permission');
    assert.ok(!to.href.includes('secret'));
    const jar = cookies(start), state = to.searchParams.get('state')!, mine = `amber_fs_login=${jar.amber_fs_login}`;
    assert.ok(start.headers.getSetCookie()[0].includes('HttpOnly'));
    f.codes.set('c1', { unionId: env.bob.unionId, openId: env.bob.openId });
    const back = await get(`${web}/auth/feishu/callback?code=c1&state=${state}`, mine);
    assert.equal(back.status, 302); assert.equal(back.headers.get('location'), '/p/0123abcd/');
    const set = cookies(back); assert.equal(set.amber_fs_login, '', 'used up');
    const session = `amber_session=${set.amber_session}`;
    const me = await (await get(`${web}/web/api/me`, session)).json() as any;
    assert.equal(me.ok, true);
    assert.equal(env.amber.store.webSession(createHash('sha256').update(set.amber_session).digest('hex'))!.unionId, env.bob.unionId);
    // Logged in already: no trip to Feishu.
    assert.equal((await get(`${web}/auth/feishu`, session)).headers.get('location'), '/');
    // 「退出网站」 ends this login like any other.
    await env.dm(env.bob, '退出网站');
    assert.equal((await get(`${web}/web/api/me`, session)).status, 401);
  } finally { await env.close(); }
});

test('feishu login: refused when it was not asked for here, denied, or not confirmed; never leads off the site', async () => {
  const f = fakeLogin(), env = await makeEnv({ feishuLogin: true }, { larkOAuth: f.oauth }), web = `http://127.0.0.1:${env.webPort}`;
  try {
    const begin = async (next = '') => { const r = await get(`${web}/auth/feishu${next && '?next=' + encodeURIComponent(next)}`); return { state: new URL(r.headers.get('location')!).searchParams.get('state')!, cookie: `amber_fs_login=${cookies(r).amber_fs_login}` }; };
    const refused = async (q: string, cookie = '') => { const r = await get(`${web}/auth/feishu/callback?${q}`, cookie); assert.equal(r.status, 400, q); assert.ok(!cookies(r).amber_session); };
    f.codes.set('evil', { unionId: env.carol.unionId });
    const a = await begin(), b = await begin();
    await refused(`code=evil&state=${a.state}`);
    await refused(`code=evil&state=${a.state}`, b.cookie);
    await refused('code=evil');
    await refused('code=evil&state=', 'amber_fs_login=..');
    assert.equal(f.seen.length, 0, 'Feishu is not even asked');
    await refused(`error=access_denied&state=${b.state}`, b.cookie);
    await refused(`code=unknown&state=${b.state}`, b.cookie);
    for (const next of ['https://evil.example/', '//evil.example/', '/p/0123abcd/../../x', '/web/api/logout']) {
      const s = await begin(next); f.codes.set('ok', { unionId: env.bob.unionId });
      assert.equal((await get(`${web}/auth/feishu/callback?code=ok&state=${s.state}`, s.cookie)).headers.get('location'), '/', next);
    }
  } finally { await env.close(); }
});

test('feishu login: off unless the config turns it on', async () => {
  const env = await makeEnv(), web = `http://127.0.0.1:${env.webPort}`;
  try {
    const home = await (await get(web + '/')).text();
    assert.ok(!home.includes('/auth/feishu') && home.includes('点卡片上的「打开 Amber 网站」') && !home.includes('<!--card'));
    assert.equal((await get(`${web}/auth/feishu`)).status, 404);
    assert.ok((await (await get(`${web}/p/0123abcd/`)).text()).includes('私聊我免登录链接'));
  } finally { await env.close(); }
});

test('feishu login: the exchange with Feishu', async () => {
  const calls: any[] = [];
  const o = feishuOAuth('cli_x', 'secret', (async (url: string, init: any) => { calls.push([url, init]); return { json: async () => String(url).includes('/token') ? { code: 0, access_token: 'u-1', expires_in: 7200 } : { code: 0, data: { union_id: 'on_1', open_id: 'ou_1' } } }; }) as any);
  assert.deepEqual(await o.loginWho({ code: 'c', redirectUri: 'http://a/cb', verifier: 'v' }), { unionId: 'on_1', openId: 'ou_1' });
  assert.deepEqual(JSON.parse(calls[0][1].body), { grant_type: 'authorization_code', code: 'c', redirect_uri: 'http://a/cb', code_verifier: 'v', client_id: 'cli_x', client_secret: 'secret' });
  assert.equal(calls[1][1].headers.authorization, 'Bearer u-1');
});
