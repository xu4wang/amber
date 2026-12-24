// A test environment with a page: bob owns it, carol uses it; what each sees on the website.
import { makeEnv, urlButton, button, GROUP } from './env.ts';

const file = (path: string, s: string) => ({ path, data: Buffer.from(s).toString('base64') });

export async function setup(cfg: Parameters<typeof makeEnv>[0] = {}) {
  const env = await makeEnv(cfg);
  const { fake, bob, carol } = env;   // bob owns the page, carol uses it
  fake.chats.get(GROUP)!.members.add(carol.unionId);
  const web = `http://127.0.0.1:${env.webPort}`, pages = `http://localhost:${env.webPort}`;
  const login = async (u: any) => { await env.dm(u, '登录'); return (await fetch(urlButton(fake.sent.at(-1)!.card)!, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]; };
  const post = (cookie: string, path: string, body: unknown) => fetch(web + path, { method: 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async x => ({ status: x.status, body: await x.json() }));
  const get = (cookie: string, path: string) => fetch(web + path, { headers: { cookie }, redirect: 'manual' }).then(async r => ({ status: r.status, location: r.headers.get('location'), text: await r.text() }));
  const publish = (html: string, json: object = {}, name = 'report') => env.api('POST', '/v1/pages', { chatId: GROUP, chatType: 'group', user: bob.email, label: 'TestBot', name, files: [file('index.html', html), file('amber.json', JSON.stringify(json))] }).then((r: any) => r.body);
  const confirm = async () => { const c = fake.sent.at(-1)!; return JSON.stringify(await env.click(bob, c.id, button(c.card, 'pg_ok')!)); };
  /** What a person sees at a path: the shell's data and the page's own html. */
  const open = async (cookie: string, path: string) => {
    const r = await get(cookie, path);
    const m = /const PAGE = (\{.*\});/.exec(r.text);
    if (!m) return { ...r, data: null, html: '', tab: '' };
    const data = JSON.parse(m[1]);
    return { ...r, data, html: await (await fetch(data.src.replace(new URL(data.src).origin, pages) + 'index.html')).text(), tab: /<title>(.*?)<\/title>/.exec(r.text)![1] };
  };
  return { env, fake, bob, carol, web, login, post, get, publish, confirm, open };
}
