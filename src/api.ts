// API for agents. Listens on 127.0.0.1 only. Fleet machines reach it through nginx, which only
// allows the fleet's IP addresses and passes the client address in X-Amber-Client-IP (D31).
// There are no credentials, so nothing here acts as a person (D33): lookups and identity-free
// commands are answered directly; everything else becomes a confirmation card a person clicks.
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Flow, DraftInput } from './flow.ts';
import type { AgentGate, AgentContext } from './agent.ts';
import { gatewayClient } from './agent.ts';
import { AmberError } from './engine.ts';
import type { ExecutorHub } from './executors.ts';
import type { PageService } from './pages.ts';
import type { TriggerService } from './triggers.ts';

function readRaw(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > limit) { reject(new AmberError('too_large', '请求太大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** One signed executor request (D50), however it arrived: over this API, or carried back by a link (D58, exec-link.ts). */
export async function executorRequest(hub: ExecutorHub, path: string, h: Record<string, string | undefined>, raw: string, machine: string): Promise<{ status: number; body: unknown }> {
  try {
    if (path === '/v1/executor/register') return { status: 200, body: { ok: true, ...(await hub.register(h, 'POST', path, raw, machine)) } };
    const e = hub.authenticate(h, 'POST', path, raw);
    if (path === '/v1/executor/poll') return { status: 200, body: { ok: true, ...(await hub.poll(e)) } };
    if (path === '/v1/executor/result') return { status: 200, body: hub.result(e, raw) };
    if (path === '/v1/executor/relay') return { status: 200, body: await hub.relay(e, raw) };
    return { status: 404, body: { ok: false, error: 'not_found' } };
  } catch (e) {
    if (e instanceof AmberError) return { status: e.code === 'not_found' ? 404 : e.code === 'unauthorized' ? 401 : e.code === 'forbidden' ? 403 : 400, body: { ok: false, error: e.code, message: e.message } };
    return { status: 500, body: { ok: false, error: 'internal', message: (e as Error).message } };
  }
}

/** One API request, however it arrived: over HTTP (startApi), or carried in by an API link (api-link.ts). */
export interface ApiRequest {
  method: string;
  /** Pathname only; the query string is `search`. */
  path: string;
  search: URLSearchParams;
  headers: Record<string, string | undefined>;
  /** The body as received (empty for GET). Size limits are the caller's: apiBodyLimit. */
  raw: string;
  machine: string;
  /** Request status lookups only for requests this machine made (API links: outside callers never see others'). */
  scoped?: boolean;
}
export type ApiHandler = (r: ApiRequest) => Promise<{ status: number; body: unknown }>;

/** The largest body each path accepts: page files come inline (base64), executor requests carry run output. */
export function apiBodyLimit(path: string): number {
  if (path.startsWith('/v1/executor/')) return 1024 * 1024;
  if (path === '/v1/pages') return 16 * 1024 * 1024;
  return 256 * 1024;
}

function parseJson(raw: string): any {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new AmberError('bad_json', '请求不是合法的 JSON'); }
}

export function apiHandler(flow: Flow, agent: AgentGate, jwks: () => object, info: { webUrl: string }, hub?: ExecutorHub, pages?: PageService, triggers?: TriggerService): ApiHandler {
  return async ({ method, path, search, headers, raw, machine, scoped }) => {
    const reply = (status: number, body: unknown) => ({ status, body });
    // Public: services verifying Amber's execution identity tokens fetch the key set here.
    if (method === 'GET' && path === '/v1/keys') return reply(200, jwks());
    try {
      let m: RegExpExecArray | null;
      if (method === 'GET' && (m = /^\/v1\/requests\/([A-Za-z0-9-]{1,40})$/.exec(path))) {
        return reply(200, { ok: true, ...(await agent.requestStatus(m[1], Number(search.get('wait') ?? 0), scoped ? machine : undefined)) });
      }
      // Deployment facts agents need but should not hard-code (the website address).
      if (method === 'GET' && path === '/v1/info') return reply(200, { ok: true, service: 'amber', webUrl: info.webUrl, machine });
      // Environments agents can name in script.env (D51): approved only, no path lists.
      if (method === 'GET' && path === '/v1/envs') return reply(200, { ok: true, executors: hub ? hub.agentList() : [] });
      // Closed: run output is read in Feishu or on the website, never through this API.
      if (method === 'GET' && /^\/v1\/runs\//.test(path)) {
        return reply(410, { ok: false, error: 'gone', message: '这个接口已关闭：运行结果只在飞书卡片和网站上查看' });
      }
      if (method !== 'POST') return reply(404, { ok: false, error: 'not_found' });
      // Executors (D50): every request is signed with the executor's own key (see exec-proto.ts).
      if (hub && path.startsWith('/v1/executor/')) return await executorRequest(hub, path, headers, raw, machine);
      // Page apps: the files come with the request (up to 10MB, base64 in JSON).
      if (path === '/v1/pages' && pages) {
        const body = parseJson(raw);
        const ctx = await agent.context(body as AgentContext, machine);
        if (!ctx.user) throw new AmberError('user_required', '发布页面要用 --user 指明页面属于谁（email）');
        return reply(200, { ok: true, ...(await pages.publish({ ...ctx, user: ctx.user }, String(body.name ?? ''), body.files, body.folder, body.base)) });
      }
      const body = parseJson(raw);
      if (path === '/v1/drafts') {
        const input = body as DraftInput;
        // People see the agent's name (they only know they asked their agent); the machine, taken
        // from the address, is kept for the audit log.
        const label = typeof input.submittedBy === 'string' && input.submittedBy.trim() ? input.submittedBy.trim().slice(0, 40) : '你的 agent';
        const gw = gatewayClient(machine);
        return reply(200, { ok: true, ...(await flow.submitDraft({ ...input, submittedBy: (gw ? `外网·${gw}｜` : '') + label, machine })) });
      }
      // A sealed secret, once, to the machine that asked for it (the request names no chat).
      // `amber read`: the sealed result, once, to the machine that asked.
      if (path === '/v1/reads/fetch') return reply(200, { ok: true, box: agent.readFetch({ machine }, String(body.requestId ?? '')) });
      if (path === '/v1/secrets/fetch') return reply(200, { ok: true, box: agent.secretFetch({ machine }, String(body.requestId ?? '')) });
      const ctx = await agent.context(body as AgentContext, machine);
      if (path === '/v1/secrets/read') return reply(200, { ok: true, ...(await agent.secretRead(ctx, String(body.command ?? ''), String(body.secret ?? ''), body.publicKey)) });
      if (path === '/v1/reads') return reply(200, { ok: true, ...(await agent.agentRead(ctx, String(body.command ?? ''), body.args ?? {}, body.publicKey, body.session)) });
      // The folders to file under: those made by hand, and those the person's own things are in.
      if (path === '/v1/folders') return reply(200, { ok: true, folders: flow.folders(ctx.chatId, ctx.chatType, ctx.user?.unionId) });
      if (path === '/v1/commands/list') return reply(200, { ok: true, commands: agent.list(ctx) });
      // The number and hash of the version to go on from; the code itself is never handed out (base.ts).
      if (path === '/v1/commands/current') return reply(200, { ok: true, ...flow.currentOf(ctx.chatId, String(body.command ?? ''), ctx.user?.unionId) });
      if (path === '/v1/pages/current' && pages) {
        if (!ctx.user) throw new AmberError('user_required', '要用 --user 指明页面属于谁（email）');
        return reply(200, { ok: true, ...pages.currentOf(ctx.chatId, String(body.name ?? ''), ctx.user.unionId) });
      }
      if (path === '/v1/commands/show') return reply(200, { ok: true, command: agent.show(ctx, String(body.command ?? '')) });
      if (path === '/v1/commands/retire') return reply(200, { ok: true, ...(await agent.commandChange(ctx, String(body.command ?? ''), 'retire')) });
      if (path === '/v1/commands/scope') return reply(200, { ok: true, ...(await agent.commandChange(ctx, String(body.command ?? ''), body.global ? 'scope_global' : 'scope_local')) });
      if (path === '/v1/runs') return reply(200, { ok: true, ...(await agent.run(ctx, String(body.command ?? ''), body.args ?? {}, body.dev === true)) });
      if (path === '/v1/schedules/list') return reply(200, { ok: true, schedules: agent.schedules(ctx) });
      if (path === '/v1/schedules') return reply(200, { ok: true, ...(await agent.scheduleAdd(ctx, String(body.command ?? ''), body.args ?? {}, String(body.at ?? ''), body.tz)) });
      // Triggers: a new one waits for its owner's confirmation; pausing is safe, so the agent may do it directly.
      // Resuming and deleting are done on the website.
      if (triggers && path.startsWith('/v1/triggers')) {
        if (!ctx.user) throw new AmberError('user_required', '触发器要用 --user 指明是谁的（email）');
        if (path === '/v1/triggers') {
          // "here": this group (and thread, when asked in one); --app: an app this chat can use (a global one belongs elsewhere).
          const here = body.to === 'here' && ctx.chatType === 'group';
          const found = body.app ? agent.appFor(ctx, String(body.app)) : undefined;
          const spec = { on: body.on, name: body.name, app: found?.app ?? body.app, appChatId: body.app ? (found?.chatId ?? ctx.chatId) : undefined, to: here ? 'chat' : 'me', chatId: ctx.chatId, rootId: here ? ctx.replyTo : undefined, mention: body.mention };
          return reply(200, { ok: true, ...(await triggers.request({ ...ctx, user: ctx.user }, spec)) });
        }
        if (path === '/v1/triggers/list') return reply(200, { ok: true, triggers: await triggers.list(ctx.user.unionId) });
        if ((m = /^\/v1\/triggers\/([0-9a-f]{8})\/pause$/.exec(path))) { triggers.change(m[1], ctx.user.unionId, 'pause'); return reply(200, { ok: true, message: '已暂停' }); }
        return reply(404, { ok: false, error: 'not_found' });
      }
      if ((m = /^\/v1\/schedules\/([A-Za-z0-9-]{1,40})\/(pause|resume|delete)$/.exec(path))) {
        if (m[2] === 'pause') return reply(200, { ok: true, ...agent.schedulePause(ctx, m[1]) });
        return reply(200, { ok: true, ...(await agent.scheduleChange(ctx, m[1], m[2] === 'resume' ? 'schedule_resume' : 'schedule_delete')) });
      }
      return reply(404, { ok: false, error: 'not_found' });
    } catch (e) {
      if (e instanceof AmberError) return reply(e.code === 'not_found' ? 404 : e.code === 'unauthorized' ? 401 : e.code === 'forbidden' ? 403 : 400, { ok: false, error: e.code, message: e.message });
      console.log(new Date().toISOString(), 'api error', path, (e as Error).message);
      return reply(500, { ok: false, error: 'internal', message: (e as Error).message });
    }
  };
}

export function startApi(port: number, machines: Record<string, string>, handle: ApiHandler): import('node:http').Server {
  const server = createServer(async (req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? '/', 'http://amber');
    const path = url.pathname, method = req.method ?? 'GET';
    const headers = req.headers as Record<string, string | undefined>;
    if (method === 'GET' && path === '/v1/keys') return reply(200, (await handle({ method, path, search: url.searchParams, headers, raw: '', machine: '' })).body);
    // Behind nginx: the client address comes from X-Amber-Client-IP. Direct loopback calls are this machine.
    const fwd = String(req.headers['x-amber-client-ip'] ?? '').trim();
    const machine = fwd ? machines[fwd] : (machines['127.0.0.1'] ?? 'local');
    if (!machine) return reply(403, { ok: false, error: 'forbidden', message: `IP ${fwd} 不在白名单里` });
    let raw = '';
    // Only POST bodies are read, each up to its path's limit; a body over it is refused like any other bad request.
    if (method === 'POST') {
      try { raw = await readRaw(req, apiBodyLimit(path)); } catch (e) {
        if (e instanceof AmberError) return reply(400, { ok: false, error: e.code, message: e.message });
        console.log(new Date().toISOString(), 'api error', path, (e as Error).message);
        return reply(500, { ok: false, error: 'internal', message: (e as Error).message });
      }
    }
    const r = await handle({ method, path, search: url.searchParams, headers, raw, machine });
    return reply(r.status, r.body);
  });
  server.listen(port, '127.0.0.1', () => console.log(new Date().toISOString(), `api listening on 127.0.0.1:${port}`));
  return server;
}
