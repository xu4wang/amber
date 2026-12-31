// Website (D34). Login happens in a chat with Amber: the person sends 「登录」 in their private chat,
// Amber answers with a one-time link (5 minutes, single use, bound to the sender from the Feishu
// event). No OAuth redirect URL, nothing for Feishu to call back. The link is only ever shown in the
// person's own private chat, so nobody can make someone else's browser log in as them.
// Served on its own loopback port, separate from the agent API.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store, CommandRow, ScheduleRow, PageRow, PageUsage } from './db.ts';
import { HOME } from './db.ts';
import type { Caller } from './engine.ts';
import { runCommand, ownDev, devOnly, devRunnable, AmberError, ENV_NOT_GLOBAL, secretVault, lineOf, runParams, configParams, configValues, validateArgs } from './engine.ts';
import type { Signer } from './identity.ts';
import type { Scheduler } from './scheduler.ts';
import { envsHash, effectiveAccess, credentialPaths, type ExecutorHub } from './executors.ts';
import type { AppStore } from './apps.ts';
import type { Flow } from './flow.ts';
import { outputBlocks, type PageService } from './pages.ts';
import { accessEvents, type AccessEvent } from './access-log.ts';
import type { TriggerService } from './triggers.ts';
import type { LarkOAuth, LarkUserVault, AuthOutcome } from './lark-user.ts';
import type { Assistant } from './assist.ts';
import { saveAssistSettings } from './assist.ts';
import { showFingerprint } from './exec-proto.ts';
import { describeRule, formatAt, defaultTz, timezones } from './schedule-rule.ts';
import { CARD_FOOTER_KEY, CARD_FOOTER_MAX, DEFAULT_CARD_FOOTER, cleanFooter } from './cards.ts';
import { getLimits, saveLimits, timeoutLabel, DEFAULT_LIMITS, TIMEOUT_BOUNDS, CONCURRENCY_BOUNDS, getLocalAllowHosts, getGlobalAllowHosts, saveAllowHosts, checkAllowHosts, FEISHU_HOSTS, SLOTS } from './limits.ts';
import { TRASH_KEEP_MS, type TrashService } from './trash.ts';
import { normFolder, movedPath, appFolderKey, pageFolderKey, CENTER, p2pDirs, allDirs, moveTree, mayRemove } from './folder.ts';

export const LOGIN_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 7 * 24 * 3600_000;
const COOKIE = 'amber_session';
/** 「用飞书登录」: what ties the answer from Feishu to the browser that asked (state, PKCE verifier, where to go after). */
const FS_COOKIE = 'amber_fs_login';
const FS_TTL_S = 600;
/** Where a login may lead back to: a page, or the website itself. */
const nextOf = (v: string | null | undefined): string => v && /^\/p\/[0-9a-f]{8}\/(dev\/)?$/.test(v) ? v : '/';

export function hashToken(t: string): string {
  return createHash('sha256').update(t).digest('hex');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface WebDeps {
  isMember(chatId: string, unionId: string): Promise<boolean | undefined>;
  chatName(chatId: string): Promise<string | undefined>;
  nameOf(unionId: string): Promise<string | undefined>;
  /** The login card in the person's private chat changes to "logged in". */
  onLoginUsed(messageId: string, at: number): Promise<void>;
  feishuChatLink: string;
  cityOf(unionId: string): Promise<string | undefined>;
  signer: Signer;
  scheduler: Scheduler;
  /** Take a command offline (creator or admin only; schedules pause). */
  retire(cmdId: string, actor: { unionId: string }, byLabel: string, opts?: { delist?: boolean }): Promise<{ name: string; schedules: number; delisted?: boolean }>;
  isAdmin(unionId: string): boolean;
  /** #4 orphans: is the command's creator gone from its group; who is in a group; offer a command to a member. */
  isOrphan(c: CommandRow): Promise<boolean | undefined>;
  groupMembers(chatId: string): Promise<{ unionId: string; name: string }[]>;
  /** A company email to the person (Amber's app, contact:user.id:readonly): for sharing a page with anyone. */
  resolveUser?(email: string): Promise<{ unionId: string; openId?: string } | undefined>;
  requestReassign(cmdId: string, toUnionId: string, admin: { unionId: string; openId?: string }): Promise<{ requestId: string }>;
  requestClone?(cmdId: string, toUnionId: string, from: { unionId: string; openId?: string }): Promise<{ requestId: string }>;
  /** Amber Store (#4), and the groups Amber is in (where apps can be installed). */
  apps?: AppStore;
  botGroups?(): Promise<{ chatId: string; name: string }[]>;
  /** Executors (D50): admins see and decide them on the website too. */
  hub?: ExecutorHub;
  /** Origin of the site, e.g. http://amber.example.com — POSTs from anywhere else are refused. */
  origin: string;
  /** How long a website run is waited for before the page is told to poll for it (default 20 s). */
  runWaitMs?: number;
  /** Triggers (triggers.ts): the logged-in person's own. */
  triggers?: TriggerService;
  /** The recycle bin (trash.ts). */
  trash?: TrashService;
  chatBots?(chatId: string): Promise<{ openId: string; name: string }[]>;
  /** Page apps (pages.ts) and the separate origin their files are served from. */
  pages?: PageService;
  /** 开发版s and earlier versions of an app (flow.ts). */
  flow: Flow;
  pagesBaseUrl?: string;
  /** Feishu user identity (D54): the logged-in person can authorize here too, not only in their private chat. */
  larkUser?: LarkUserVault;
  /** 「用飞书登录」: set when the config turns it on. */
  feishuLogin?: Pick<LarkOAuth, 'loginUrl' | 'loginWho'>;
  /** The guide for unmatched messages (assist.ts): on/off and model, admins only. */
  assistant?: Assistant;
  llmModels?: string[];
}

/** An authorization started on the website, per person: the link to show, and how it ended. */
interface WebLarkAuth { url: string; code: string; deviceCode: string; expiresAt: number; outcome?: AuthOutcome }
const webLarkAuth = new Map<string, WebLarkAuth>();
/** The link is shown only while it is still the person's flow: started again elsewhere (their private chat), it is not. */
function liveLarkAuth(v: LarkUserVault, unionId: string, minLeftMs = 0): WebLarkAuth | undefined {
  const now = Date.now();
  for (const [u, x] of webLarkAuth) if (x.expiresAt && x.expiresAt + 600_000 < now) webLarkAuth.delete(u);   // and forget old ones
  const a = webLarkAuth.get(unionId);
  return a && !a.outcome && a.expiresAt > now + minLeftMs && v.isPending(unionId, a.deviceCode) ? a : undefined;
}
const AUTH_FAILED: Record<string, string> = {
  denied: '你在飞书上拒绝了授权。', expired: '授权链接已过期。',
  mismatch: '确认授权的不是你本人的飞书账号，已作废。请用你自己的账号重新授权。', error: '授权没有完成。',
};

/** A website run still going after runWaitMs: the page asks for it by job id. Kept 30 minutes after it ends. */
interface WebJob { owner: string; done?: Record<string, unknown>; endedAt?: number }
const JOB_KEEP_MS = 30 * 60_000;
const OPEN_EVERY_MS = 30 * 60_000;

/** Groups of audit actions for the filter on the audit page (by action name prefix). */
const AUDIT_CATEGORIES: Record<string, { label: string; prefixes: string[] }> = {
  run: { label: '执行', prefixes: ['run.', 'agent.run', 'identity.', 'secret.use', 'request.', 'llm.'] },
  assist: { label: '智能引导', prefixes: ['assist.'] },
  app: { label: '应用与审核', prefixes: ['draft.', 'review.', 'command.', 'operator.', 'scope.', 'app.'] },
  schedule: { label: '定时任务', prefixes: ['schedule.'] },
  executor: { label: '执行端', prefixes: ['executor.', 'web.executor'] },
  gateway: { label: '外网网关', prefixes: ['gateway.'] },
  settings: { label: '设置、目录、配置项与密钥', prefixes: ['folder.', 'web.card_footer', 'web.assistant', 'web.run_limits', 'web.allow_hosts', 'config.', 'secret.set', 'secret.delete', 'secret.drop'] },
  page: { label: '页面应用', prefixes: ['page.'] },
  trigger: { label: '触发器', prefixes: ['trigger.'] },
  login: { label: '登录', prefixes: ['web.login', 'web.logout', 'web.selftest'] },
  system: { label: '系统', prefixes: ['startup.', 'migrate.'] },
};

const escHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64 * 1024) { reject(new AmberError('too_large', '请求太大')); req.destroy(); } });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new AmberError('bad_json', '请求格式不对')); } });
    req.on('error', reject);
  });
}

/**
 * Where a command is being used from the website, and whether this person may use it there.
 * scope: "p2p" (their private-chat commands), "global", or "group:<chat id>" (they must be a member).
 */
/** `dev`: also the person's own 开发版.
 *  The command a request is about. Running needs it to be the person's own command (or a global one, #4);
 *  `manage` (read the code, settings, take offline) also lets an admin reach anyone's command. */
async function target(store: Store, deps: WebDeps, unionId: string, scope: string, commandId: string, manage = false, dev = false): Promise<{ cmd: CommandRow; chatId: string; chatType: 'group' | 'p2p' }> {
  const cmd = store.getCommand(String(commandId));
  const nf = new AmberError('not_found', '没有找到这个应用');
  if (!cmd || (cmd.status !== 'active' && !(dev && devRunnable(store, cmd, unionId)))) throw nf;
  const adminView = manage && deps.isAdmin(unionId);
  if (scope === 'p2p') {
    if (cmd.scopeType !== 'p2p' || (cmd.ownerUnionId !== unionId && !adminView)) throw nf;
    return { cmd, chatId: cmd.chatId, chatType: 'p2p' };
  }
  if (scope === 'global') {
    if (!cmd.global) throw nf;
    // Results of global commands used from the website go to the person's private chat with Amber.
    return { cmd, chatId: `web:${unionId}`, chatType: 'p2p' };
  }
  const m = /^group:(oc_[A-Za-z0-9]+)$/.exec(scope);
  if (!m || cmd.scopeType !== 'group' || cmd.chatId !== m[1]) throw nf;
  if (adminView) return { cmd, chatId: m[1], chatType: 'group' };
  if (cmd.ownerUnionId !== unionId) throw nf;
  const member = await deps.isMember(m[1], unionId);
  if (member !== true) throw new AmberError('forbidden', member === undefined ? 'Amber 暂时无法确认你是否在这个群里（缺少「获取群成员」权限）' : '你不在这个群里');
  return { cmd, chatId: m[1], chatType: 'group' };
}

/** Who submitted this version for review: only admins see it. */
function submissionView(store: Store, c: CommandRow, unionId: string, deps: WebDeps): object {
  return deps.isAdmin(unionId) ? { submission: store.getSubmission(c.id) ?? null } : {};
}

const runTimes = new Map<string, number[]>();
function rateLimit(unionId: string): void {
  const now = Date.now();
  const list = (runTimes.get(unionId) ?? []).filter(t => now - t < 60_000);
  if (list.length >= 20) throw new AmberError('rate_limited', '一分钟内执行太多次了，请稍后再试');
  list.push(now);
  runTimes.set(unionId, list);
}

function cookieOf(req: IncomingMessage, name = COOKIE): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

const SECURITY_HEADERS = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
};

export function startWeb(port: number, store: Store, deps: WebDeps): import('node:http').Server {
  // The landing page for people not logged in (shared with the docs site's front page): the website's own blocks.
  const landing = readFileSync(join(import.meta.dirname, '..', 'web', 'landing.html'), 'utf8').replace(/^<!--[\s\S]*?-->\n/, '')
    .replace(deps.feishuLogin ? /<!--card-->[\s\S]*?<!--\/card-->\n?/g : /<!--feishu-->[\s\S]*?<!--\/feishu-->\n?/g, '').replace(/<!--\/?(card|feishu)-->\n?/g, '')
    .replace(/<!--docs-->[\s\S]*?<!--\/docs-->\n?/g, '').replace(/<!--\/?web-->\n?/g, '')
    .split('__FEISHU__').join(escHtml(deps.feishuChatLink)).split('__DOCS__').join('/docs').split('__ASSETS__').join('/docs/assets');
  // The website in English: web/i18n.js looks the Chinese texts up in web/en.json; both go into the page itself.
  const i18n = `const EN = ${JSON.stringify(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'web', 'en.json'), 'utf8'))).replace(/</g, '\\u003c')};\n${readFileSync(join(import.meta.dirname, '..', 'web', 'i18n.js'), 'utf8')}`;
  const page = readFileSync(join(import.meta.dirname, '..', 'web', 'index.html'), 'utf8').replace('/*__I18N__*/', () => i18n)
    .replace('/*__RESULT_CHARTS__*/', () => readFileSync(join(import.meta.dirname, '..', 'web', 'result-charts.js'), 'utf8')).replace('__FEISHU_CHAT_LINK__', deps.feishuChatLink).replace('__LANDING__', () => landing);
  const logo = readFileSync(join(import.meta.dirname, '..', 'web', 'logo.svg'));
  // Documentation (docs/*.md), readable without logging in. Rendered in the browser.
  // [file, title, nav group "section/subgroup"]; an empty group keeps the page out of the nav (old links still work).
  const DOCS: [string, string, string][] = [['quickstart', '快速上手', '使用手册/业务开发人员'], ['chat', 'Amber 机器人对话', '使用手册/业务开发人员'], ['with-agent', '和自己的 agent 协作', '使用手册/业务开发人员'], ['web', '网站操作', '使用手册/业务开发人员'], ['scenarios', '主要场景的实现方式', '使用手册/业务开发人员'], ['pages', '页面应用', '使用手册/业务开发人员'], ['triggers', '触发器', '使用手册/业务开发人员'], ['lark-identity', '以你本人的飞书身份运行', '使用手册/业务开发人员'], ['sharing', '应用的分享', '使用手册/业务开发人员'], ['samples', '示例应用', '使用手册/业务开发人员'], ['faq', '常见问题', '使用手册/业务开发人员'], ['review', '审核指南', '使用手册/审核人员'], ['admin', '管理员手册', '使用手册/系统管理员'], ['install', '安装与部署', '安装运维'], ['feishu-setup', '飞书应用配置', '安装运维'], ['executor', '执行端与运行环境', '安装运维'], ['gateway', '外网网关', '安装运维'], ['concepts', '概念模型', '概念模型与开发参考'], ['script', '脚本约定', '概念模型与开发参考'], ['cli-and-skill', 'agent 接入：命令行、skill 与接口', '概念模型与开发参考'], ['identity', '可信身份', '概念模型与开发参考'], ['identity-example', '可信身份：完整示例', '概念模型与开发参考'], ['environment-format', '运行环境定义格式', '概念模型与开发参考'], ['usage', '使用指南（已拆分）', '']];
  // Diagrams referenced from the docs as assets/<name>.svg, and the login-page animation (amber-why.gif).
  const docAssets = new Map<string, { type: string; body: Buffer }>();
  for (const f of readdirSync(join(import.meta.dirname, '..', 'docs', 'assets'))) {
    if (/^[a-z0-9-]+\.svg$/.test(f) || f === 'amber-why.gif') docAssets.set(`/docs/assets/${f}`, { type: f.endsWith('.svg') ? 'image/svg+xml' : 'image/gif', body: readFileSync(join(import.meta.dirname, '..', 'docs', 'assets', f)) });
  }
  const docTemplate = readFileSync(join(import.meta.dirname, '..', 'web', 'docs.html'), 'utf8');
  const jobs = new Map<string, WebJob>();
  // Page opens go to the audit log (page.open), at most once per person and page every 30 minutes: reloads are not new opens.
  const opened = new Map<string, number>();
  const noteOpen = (p: PageRow, unionId: string) => {
    const k = `${p.id}:${unionId}`, now = Date.now();
    if ((opened.get(k) ?? 0) > now - OPEN_EVERY_MS) return;
    if (opened.size > 10_000) for (const [key, at] of opened) if (at <= now - OPEN_EVERY_MS) opened.delete(key);
    opened.set(k, now);
    store.audit(unionId, 'page.open', { id: p.id, name: p.name, chatId: p.chatId });
  };
  const docPages = new Map<string, string>();
  for (const [name, title] of DOCS) {
    const md = readFileSync(join(import.meta.dirname, '..', 'docs', `${name}.md`), 'utf8');
    const nav = DOCS.map(([n, t, g]) => ({ name: n, title: t, group: g, current: n === name }));
    // JSON inside <script>: escape "<" so the document can never close the script tag.
    const data = JSON.stringify({ md, nav }).replace(/</g, '\\u003c');
    docPages.set(name, docTemplate.replace('__TITLE__', `${title} · Amber`).replace('__DOC_DATA__', data));
  }

  // Front-end libraries are served from this repo, never from an outside CDN.
  const vendor = new Map<string, Buffer>();
  for (const f of ['marked.min.js', 'purify.min.js', 'vega.min.js', 'vega-lite.min.js', 'vega-embed.min.js', 'highlight.min.js', 'echarts.min.js']) {
    vendor.set(`/vendor/${f}`, readFileSync(join(import.meta.dirname, '..', 'web', 'vendor', f)));
  }

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string | string[]> = {}) => {
    res.writeHead(status, { 'content-type': type, ...SECURITY_HEADERS, ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}) =>
    send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), extra);

  // Page apps: files are served from their own origin (pagesBaseUrl), never from Amber's, so a page has no
  // access to Amber's cookies or API; the shell on Amber's origin frames it and relays its calls.
  const pagesOrigin = deps.pagesBaseUrl ? new URL(deps.pagesBaseUrl).origin : '';
  const pagesHost = deps.pagesBaseUrl ? new URL(deps.pagesBaseUrl).host : '';
  // On Amber's own origin the framed page could reach into the shell and lift its sandbox: refuse to start.
  if (pagesOrigin && (pagesOrigin === deps.origin || pagesHost === new URL(deps.origin).host)) throw new Error('pagesBaseUrl must be a different host from Amber\'s website (see docs/install.md)');
  const sdk = readFileSync(join(import.meta.dirname, '..', 'web', 'page-sdk.js'), 'utf8').replace('__AMBER_ORIGIN__', JSON.stringify(deps.origin));
  const shellTpl = readFileSync(join(import.meta.dirname, '..', 'web', 'page-shell.html'), 'utf8').replace('/*__I18N__*/', () => i18n);
  // frame-src/frame-ancestors 'self': a page may frame the pages it embeds (same page origin, links from the shell).
  const PAGE_CSP = `default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; `
    + `connect-src 'self'; media-src 'self' data: blob:; frame-src 'self'; object-src 'none'; form-action 'none'; base-uri 'self'; frame-ancestors ${deps.origin} 'self'`;
  const pageFile = (res: ServerResponse, status: number, type: string, body: string | Buffer) => {
    res.writeHead(status, { 'content-type': type, 'content-security-policy': PAGE_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
    res.end(body);
  };

  /** A run can take minutes (run limits); one still going after a short wait is handed to the page as a job to poll. */
  const longRun = async <T,>(res: ServerResponse, owner: string, run: Promise<T>, view: (r: T) => Record<string, unknown>) => {
    const quick = await Promise.race([run.then(r => ({ r }), e => ({ e })), new Promise<null>(ok => setTimeout(() => ok(null), deps.runWaitMs ?? (Number(process.env.AMBER_WEB_RUN_WAIT_MS) || 20_000)))]);
    if (quick) { if ('e' in quick) throw quick.e; return json(res, 200, view(quick.r)); }
    const id = randomBytes(12).toString('hex');
    const job: WebJob = { owner };
    jobs.set(id, job);
    run.then(r => { job.done = view(r); }, e => { job.done = { ok: false, error: e instanceof AmberError ? e.code : 'internal', message: e instanceof AmberError ? e.message : '执行失败' }; })
      .finally(() => { job.endedAt = Date.now(); });
    return json(res, 200, { ok: true, pending: true, job: id });
  };

  const fsRedirect = `${deps.origin}/auth/feishu/callback`;
  /** Starts a website session for this person; the cookie to set. */
  const logIn = (req: IncomingMessage, unionId: string, openId: string | null, via: 'link' | 'feishu'): string => {
    const session = newToken();
    store.insertWebSession(hashToken(session), unionId, openId, SESSION_TTL_MS);
    store.audit(unionId, 'web.login', { via, ip: String(req.headers['x-amber-client-ip'] ?? ''), ua: String(req.headers['user-agent'] ?? '').slice(0, 200) });
    return `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://amber');
    try {
      if (pagesHost && req.headers.host === pagesHost) {
        // The page origin: page files (behind a signed, expiring link), the page SDK and the shared libraries. Nothing else.
        if (req.method !== 'GET') return pageFile(res, 405, 'text/plain; charset=utf-8', '');
        if (url.pathname === '/sdk/amber-page.js') return pageFile(res, 200, 'text/javascript; charset=utf-8', sdk);
        // Libraries change only with a deploy: cached for a day (ECharts alone is 1 MB, and every embed loads it).
        if (vendor.has(url.pathname)) { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'max-age=86400' }); return res.end(vendor.get(url.pathname)); }
        const cm = /^\/c\/([A-Za-z0-9._-]{1,300})\/(.*)$/.exec(url.pathname);
        const f = cm && deps.pages ? await deps.pages.file(cm[1], decodeURIComponent(cm[2])) : undefined;
        if (!f) return pageFile(res, 404, 'text/plain; charset=utf-8', '链接无效或已过期，请回到页面刷新');
        return pageFile(res, 200, f.type, f.bytes);
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return send(res, 200, 'text/html; charset=utf-8', page);
      if (req.method === 'GET' && (url.pathname === '/docs' || url.pathname === '/docs/')) return send(res, 200, 'text/html; charset=utf-8', docPages.get(DOCS[0][0])!);
      const dm = /^\/docs\/([a-z-]+)$/.exec(url.pathname);
      if (req.method === 'GET' && dm && docPages.has(dm[1])) return send(res, 200, 'text/html; charset=utf-8', docPages.get(dm[1])!);
      if (req.method === 'GET' && docAssets.has(url.pathname)) { const a = docAssets.get(url.pathname)!; return send(res, 200, a.type, a.body, { 'cache-control': 'max-age=3600' }); }
      if (req.method === 'GET' && vendor.has(url.pathname)) return send(res, 200, 'text/javascript; charset=utf-8', vendor.get(url.pathname)!, { 'cache-control': 'max-age=86400' });
      if (req.method === 'GET' && url.pathname === '/logo.svg') return send(res, 200, 'image/svg+xml', logo, { 'cache-control': 'max-age=86400' });

      if (req.method === 'GET' && url.pathname === '/login') {
        const t = url.searchParams.get('t') ?? '';
        const login = t ? store.consumeWebLogin(hashToken(t), LOGIN_TTL_MS) : undefined;
        if (!login) return send(res, 400, 'text/html; charset=utf-8', `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Amber</title><body style="font:16px/1.7 system-ui,sans-serif;padding:40px 16px;max-width:560px;margin:auto"><h2>登录链接无效</h2><p>链接已用过或已超过 5 分钟。请在飞书里私聊 Amber，重新发送「登录」。</p><p><a href="/">返回 Amber</a></p>`);
        const cookie = logIn(req, login.unionId, login.openId, 'link');
        if (login.messageId) deps.onLoginUsed(login.messageId, Date.now()).catch(() => {});
        return send(res, 302, 'text/plain', '', { location: nextOf(login.next), 'set-cookie': cookie });   // a link sent for a page opens it
      }

      // 「用飞书登录」: Feishu says who is in this browser (docs/identity.md). The bot menu's 「打开网站」 leads here too.
      if (req.method === 'GET' && deps.feishuLogin && url.pathname === '/auth/feishu') {
        const next = nextOf(url.searchParams.get('next')), have = cookieOf(req);
        if (have && store.webSession(hashToken(have))) return send(res, 302, 'text/plain', '', { location: next });
        const state = newToken(), verifier = newToken();
        return send(res, 302, 'text/plain', '', {
          location: deps.feishuLogin.loginUrl({ redirectUri: fsRedirect, state, challenge: createHash('sha256').update(verifier).digest('base64url') }),
          'set-cookie': `${FS_COOKIE}=${state}.${verifier}.${encodeURIComponent(next)}; Path=/auth/feishu; HttpOnly; SameSite=Lax; Max-Age=${FS_TTL_S}`,
        });
      }
      if (req.method === 'GET' && deps.feishuLogin && url.pathname === '/auth/feishu/callback') {
        const [state, verifier, to] = (cookieOf(req, FS_COOKIE) ?? '').split('.');
        const next = nextOf(to && decodeURIComponent(to));
        const clear = `${FS_COOKIE}=; Path=/auth/feishu; HttpOnly; SameSite=Lax; Max-Age=0`;
        const failed = (text: string) => send(res, 400, 'text/html; charset=utf-8', `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Amber</title><body style="font:16px/1.7 system-ui,sans-serif;padding:40px 16px;max-width:560px;margin:auto"><h2>没有登录成功</h2><p>${text}</p><p><a href="/auth/feishu?next=${encodeURIComponent(next)}">重新登录</a></p><p>还是不行的话，在飞书里私聊 Amber 发送「登录」。</p>`, { 'set-cookie': clear });
        // Without this check someone could send a link that logs the reader in as the sender.
        if (!state || !verifier || url.searchParams.get('state') !== state) return failed('这次登录已过期，或者不是从这个浏览器发起的。');
        const code = url.searchParams.get('code');
        if (!code) return failed('你在飞书里没有同意登录。');
        let who: { unionId: string; openId?: string };
        try { who = await deps.feishuLogin.loginWho({ code, redirectUri: fsRedirect, verifier }); }
        catch (e) { console.error('feishu login failed', (e as Error).message); return failed('飞书没有确认你的身份。'); }
        return send(res, 302, 'text/plain', '', { location: next, 'set-cookie': [clear, logIn(req, who.unionId, who.openId ?? null, 'feishu')] });
      }

      const raw = cookieOf(req);
      const who = raw ? store.webSession(hashToken(raw)) : undefined;

      // The shell for a page app: a frame around the page, relaying its calls (web/page-shell.html). Opened in a tab of
      // its own or in the website's right-hand pane.
      const pm = req.method === 'GET' ? /^\/p\/([0-9a-f]{8})(\/dev)?(\/?)$/.exec(url.pathname) : null;
      if (pm && deps.pages && pagesOrigin) {
        if (!pm[3]) return send(res, 301, 'text/plain', '', { location: `/p/${pm[1]}${pm[2] ?? ''}/` });
        // Framable by Amber's own website like the page itself: in the right-hand pane a DENY showed only the browser's "refused to connect".
        const note = (title: string, text: string) => send(res, 200, 'text/html; charset=utf-8', `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Amber</title><body style="font:16px/1.7 system-ui,sans-serif;padding:40px 16px;max-width:560px;margin:auto"><h2>${title}</h2><p>${text}</p>`,
          { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'", 'x-frame-options': 'SAMEORIGIN' });
        // _top: in the website's right-hand pane Feishu's login page would refuse to be framed.
        if (!who && deps.feishuLogin) return note('登录后就能打开这个页面', `登录完会直接打开它。</p><p><a href="/auth/feishu?next=${encodeURIComponent(url.pathname)}" target="_top" style="display:inline-block;background:#f2a23a;color:#181818;font-weight:700;padding:8px 22px;border-radius:6px;text-decoration:none">用飞书登录</a>`);
        if (!who) return note('请先登录 Amber', '回到飞书里这个页面的卡片，点「私聊我免登录链接」，在私聊里一点就能打开。也可以私聊 Amber 发送「登录」，登录后回到这个页面刷新。');
        const p = store.getPage(pm[1]);
        if (!p || !(await deps.pages.canView(p, who.unionId))) return note('打不开这个页面', '页面不存在，或者你没有访问权限。' + (deps.pages.requestUrl ? '需要的话请在飞书提交查看报表的审批，或者联系页面的创建人。' : '需要的话请联系页面的创建人。'));
        // 开发版: for the owner only; everyone else is pointed to the published page.
        const dev = pm[2] ? deps.pages.devOf(p, who.unionId) : undefined;
        if (pm[2] && !dev) return p.ownerUnionId === who.unionId ? send(res, 302, 'text/plain', '', { location: `/p/${p.id}/` })
          : note('这是开发版', `开发版只有页面的创建人能打开。<a href="/p/${p.id}/">打开生产版</a>`);
        if (!dev) noteOpen(p, who.unionId);
        const embeds = await deps.pages.embedsFor(dev ?? p, who.unionId, pagesOrigin, u => deps.nameOf(u));
        // Opened from a page that embeds this one (打开原页面): a way back, when the viewer may open that page.
        const from = /^[0-9a-f]{8}$/.test(url.searchParams.get('from') ?? '') ? store.getPage(url.searchParams.get('from')!) : undefined;
        const back = from && from.id !== p.id && (await deps.pages.canView(from, who.unionId)) ? { url: `/p/${from.id}/${url.searchParams.get('dev') === '1' && deps.pages.devOf(from, who.unionId) ? 'dev/' : ''}`, name: deps.pages.label(from) } : null;
        const title = dev ? `【开发版】${deps.pages.label(p, dev.version)}` : deps.pages.label(p);
        const draft = deps.pages.draftOf(p, who.unionId);
        const data = JSON.stringify({ id: p.id, name: p.name, dev: !!dev, draft, src: `${pagesOrigin}/c/${deps.pages.token(dev ?? p, who.unionId)}/`, pagesOrigin, me: (await deps.nameOf(who.unionId)) ?? '', allowHosts: getGlobalAllowHosts(store), embeds, back, custom: { titles: p.cardTitles, places: p.places, edit: !dev && p.ownerUnionId === who.unionId } }).replace(/</g, '\\u003c');
        return send(res, 200, 'text/html; charset=utf-8', shellTpl.replace('__TITLE__', () => escHtml(title)).replace('__PAGE_DATA__', () => data), {
          'content-security-policy': `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src ${pagesOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
          // Framed only by Amber's own website (clicking a page there opens it in the right-hand pane).
          'x-frame-options': 'SAMEORIGIN',
        });
      }

      if (url.pathname === '/web/api/logout' && req.method === 'POST') {
        if (raw) store.revokeWebSession(hashToken(raw));
        if (who) store.audit(who.unionId, 'web.logout', {});
        return json(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
      }
      if (url.pathname.startsWith('/web/api/')) {
        // A slow answer is on record (how long the website made someone wait, and for what).
        const t0 = Date.now();
        res.on('finish', () => { const ms = Date.now() - t0; if (ms > 1000) console.log(`${new Date().toISOString()} web slow ${req.method} ${url.pathname} ${ms}ms`); });
        if (!who) return json(res, 401, { ok: false, error: 'login_required' });
        if (req.method === 'GET' && url.pathname === '/web/api/me') {
          return json(res, 200, { ok: true, name: (await deps.nameOf(who.unionId)) ?? '', unionId: who.unionId });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/lark-auth') {
          // Feishu user identity (D54): whether the person has authorized, and the authorization started here, if any.
          const v = deps.larkUser;
          if (!v) return json(res, 200, { ok: true, enabled: false });
          const st = v.status(who.unionId);
          const live = liveLarkAuth(v, who.unionId);
          const a = webLarkAuth.get(who.unionId);
          const pending = live ? { url: live.url, code: live.code, expiresAt: live.expiresAt } : null;
          const failed = a?.outcome && !a.outcome.ok ? AUTH_FAILED[a.outcome.reason] ?? AUTH_FAILED.error : null;
          return json(res, 200, { ok: true, enabled: true, authorized: st.authorized, scopes: st.scopes.length, updatedAt: st.updatedAt ?? null, pending, failed });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/messages') {
          // Someone's own only. A page they may open again by now is linked; otherwise where to ask for it.
          const rows = store.listMessages(who.unionId), names = new Map<string, string>(), out = [];
          for (const u of new Set(rows.map(r => r.actor))) names.set(u, (await deps.nameOf(u).catch(() => undefined)) ?? '');
          for (const r of rows) {
            const p = store.getPage(r.pageId), live = p?.status === 'active';
            out.push({ id: r.id, kind: r.kind, title: r.title, by: names.get(r.actor)!, at: r.at, read: r.read, url: live && deps.pages && await deps.pages.canView(p, who.unionId) ? `/p/${p.id}/` : null, gone: !live });
          }
          return json(res, 200, { ok: true, messages: out, unread: store.unreadMessages(who.unionId), requestUrl: deps.pages?.requestUrl ?? null });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/overview') return json(res, 200, { ok: true, ...(await overview(store, deps, who.unionId)), timezones: timezones() });
        if (deps.pages && req.method === 'GET' && url.pathname === '/web/api/access') {
          if (!deps.isAdmin(who.unionId)) return json(res, 404, { ok: false, error: 'not_found' });
          return json(res, 200, { ok: true, ...await accessOverview(store, deps, deps.pages) });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/audit') {
          // The audit log (admins only): newest first, filtered by category, text or person; 50 at a time.
          if (!deps.isAdmin(who.unionId)) return json(res, 404, { ok: false, error: 'not_found' });
          const cat = url.searchParams.get('cat') ?? '';
          const prefixes = AUDIT_CATEGORIES[cat]?.prefixes;
          // chat: a group chat id or 'p2p' (private-chat apps); trigger: 'schedule' or 'once'.
          const chat = (url.searchParams.get('chat') ?? '').slice(0, 100) || undefined;
          const trigger = (['schedule', 'once'] as const).find(t => t === url.searchParams.get('trigger'));
          const rows = store.listAudit({ before: Number(url.searchParams.get('before')) || undefined, limit: 50, prefixes, q: (url.searchParams.get('q') ?? '').trim().slice(0, 100) || undefined, actor: url.searchParams.get('actor') || undefined, chat, trigger });
          // One lookup per person or chat on the page: rows resolve concurrently, so the promises are cached.
          const names = new Map<string, Promise<string>>();
          const nameOf = (u: string) => { if (!names.has(u)) names.set(u, deps.nameOf(u).catch(() => undefined).then(n => n ?? u)); return names.get(u)!; };
          const chats = new Map<string, Promise<string | undefined>>();
          const chatOf = (c: string) => { if (!chats.has(c)) chats.set(c, deps.chatName(c).catch(() => undefined)); return chats.get(c)!; };
          const actorNames = new Map<string, string>();
          for (const u of new Set(rows.map(r => r.actor).filter(Boolean) as string[])) actorNames.set(u, await nameOf(u));
          // Readable names for the chats and people a row refers to (value -> name), shown next to the ids.
          const refsOf = async (detail: string): Promise<Record<string, string> | undefined> => {
            let d: Record<string, unknown>;
            try { d = JSON.parse(detail); } catch { return undefined; }
            const refs: Record<string, string> = {};
            if (typeof d.appOwner === 'string') refs[d.appOwner] = await nameOf(d.appOwner);
            if (typeof d.appChatId === 'string') {
              // A private-chat app belongs to its owner (it is listed by owner, not by chat): say whose, not whose chat this is.
              const n = d.appScope === 'p2p' ? `私聊（创建人 ${typeof d.appOwner === 'string' ? refs[d.appOwner] : '未知'}）` : await chatOf(d.appChatId);
              if (n) refs[d.appChatId] = n;
            }
            if (typeof d.chatId === 'string' && !refs[d.chatId]) { const n = await chatOf(d.chatId); if (n) refs[d.chatId] = n; }
            return Object.keys(refs).length ? refs : undefined;
          };
          // The app a row is about and where it belongs, for every row of a run (by runId, or jobId for relays) or about
          // an app (commandId): the app as it is now. The run's own start record keeps where it belonged at the time.
          // Relay records from before they carried runId: their jobs resolved in one query for the page.
          const legacyJobs = rows.flatMap(r => { try { const d = JSON.parse(r.detail); return typeof d.jobId === 'string' && !d.runId ? [d.jobId] : []; } catch { return []; } });
          const jobRuns = store.runIdsOfJobs(legacyJobs);
          const commandOfRow = (detail: string): string | undefined => {
            let d: Record<string, unknown>;
            try { d = JSON.parse(detail); } catch { return undefined; }
            const s = (v: unknown) => typeof v === 'string' && v ? v : undefined;
            // A direct reference that is not an app id falls through to the run.
            const direct = [s(d.commandId), s(d.command)].find(id => id && store.getCommand(id));
            if (direct) return direct;
            const runId = s(d.runId) ?? (s(d.jobId) ? jobRuns.get(d.jobId as string) : undefined);
            return runId ? store.getRun(runId)?.commandId : undefined;
          };
          const apps = new Map<string, Promise<{ name: string; where: string } | undefined>>();
          const appOf = (id: string) => {
            if (!apps.has(id)) apps.set(id, (async () => {
              const c = store.getCommand(id);
              if (!c) return undefined;
              const where = c.scopeType === 'p2p' ? `私聊（创建人 ${await nameOf(c.ownerUnionId)}）` : `群 ${(await chatOf(c.chatId)) ?? c.chatId}`;
              return { name: c.name, where: c.global ? `${where}，全局应用` : where };
            })());
            return apps.get(id)!;
          };
          // The groups to filter by (only on the first page: the list does not change while paging).
          const chatList = url.searchParams.get('before') ? undefined
            : await Promise.all(store.groupChatsWithApps().map(async id => ({ id, name: (await chatOf(id)) ?? id })));
          return json(res, 200, { ok: true, categories: Object.entries(AUDIT_CATEGORIES).map(([k, v]) => ({ key: k, label: v.label })), ...(chatList ? { chats: chatList } : {}),
            rows: await Promise.all(rows.map(async r => { const cid = commandOfRow(r.detail); return { ...r, actorName: r.actor ? actorNames.get(r.actor) : null, refs: await refsOf(r.detail), app: cid ? await appOf(cid) : undefined, detail: r.detail.length > 2000 ? r.detail.slice(0, 2000) + '…' : r.detail }; })) });
        }
        const pv = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/versions$/.exec(url.pathname) : null;
        if (pv) return json(res, 200, { ok: true, ...deps.pages!.versions(pv[1], who.unionId) });
        const pt = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/custom$/.exec(url.pathname) : null;
        if (pt) {
          const p = store.getPage(pt[1]);
          if (!p || !(await deps.pages!.canView(p, who.unionId))) return json(res, 404, { ok: false, error: 'not_found' });
          return json(res, 200, { ok: true, titles: p.cardTitles, places: p.places });
        }
        const pc = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/compare$/.exec(url.pathname) : null;
        if (pc) return json(res, 200, { ok: true, ...deps.pages!.compare(pc[1], who.unionId, String(url.searchParams.get('from')), String(url.searchParams.get('to'))) });
        const pu = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/usage$/.exec(url.pathname) : null;
        if (pu) {
          // How a page is used: its creator and admins only (the same people who see who may open it).
          const p = store.getPage(pu[1]);
          if (!p || p.status === 'deleted' || (p.ownerUnionId !== who.unionId && !deps.isAdmin(who.unionId))) return json(res, 404, { ok: false, error: 'not_found' });
          const names = new Map<string, Promise<string>>();
          const nameOf = (u: string) => { if (!names.has(u)) names.set(u, deps.nameOf(u).catch(() => undefined).then(n => n ?? u)); return names.get(u)!; };
          const runs = store.pageRuns(p.id, 30), openers = store.pageOpeners(p.id, 30);
          return json(res, 200, { ok: true, usage: store.pageUsage().get(p.id) ?? null,
            runs: await Promise.all(runs.map(async r => ({ ...r, caller: await nameOf(r.callerUnionId), error: r.error ? r.error.split('\n')[0].slice(0, 200) : null }))),
            openers: await Promise.all(openers.map(async o => ({ ...o, name: await nameOf(o.unionId) }))) });
        }
        const pi = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/shown-in$/.exec(url.pathname) : null;
        if (pi) {
          // Which pages show this one, for whoever may delete it: all of them, also those they may not open.
          const p = store.getPage(pi[1]);
          if (!p || p.status === 'deleted' || !deps.pages!.canManage(p, who.unionId, deps.isAdmin(who.unionId))) return json(res, 404, { ok: false, error: 'not_found' });
          return json(res, 200, { ok: true, pages: await Promise.all(deps.pages!.shownIn(p).map(async h => ({ id: h.id, title: deps.pages!.label(h),
            owner: h.ownerUnionId === who.unionId ? null : (await deps.nameOf(h.ownerUnionId).catch(() => undefined)) ?? '' }))) });
        }
        const pe = req.method === 'GET' && deps.pages ? /^\/web\/api\/pages\/([0-9a-f]{8})\/embedded$/.exec(url.pathname) : null;
        if (pe) {
          // The pages shown inside this one and the apps they call. A viewer opening the page sees the names of those they may
          // not open, but no more: their apps are for those who may, and for admins.
          const p = store.getPage(pe[1]), admin = deps.isAdmin(who.unionId), pages = [];
          if (!p || p.status === 'deleted' || !(admin || await deps.pages!.canView(p, who.unionId))) return json(res, 404, { ok: false, error: 'not_found' });
          const inside = new Map(deps.pages!.embedded(p).flatMap(e => e.page ? [[e.page.id, e.page] as const] : []));
          for (const e of inside.values()) {
            const open = await deps.pages!.canView(e, who.unionId);
            pages.push({ title: deps.pages!.label(e), url: open ? `/p/${e.id}/` : null, apps: open || admin ? pageApps(deps, e, who.unionId) : [] });
          }
          return json(res, 200, { ok: true, pages });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/settings') {
          // Site-wide settings: admins only.
          if (!deps.isAdmin(who.unionId)) return json(res, 404, { ok: false, error: 'not_found' });
          const v = store.getSetting(CARD_FOOTER_KEY);
          return json(res, 200, { ok: true, cardFooter: v ?? null, defaultCardFooter: DEFAULT_CARD_FOOTER, max: CARD_FOOTER_MAX,
            limits: getLimits(store), defaultLimits: DEFAULT_LIMITS, bounds: { timeout: TIMEOUT_BOUNDS, concurrency: CONCURRENCY_BOUNDS }, running: SLOTS.snapshot(), localAllowHosts: getLocalAllowHosts(store), globalAllowHosts: getGlobalAllowHosts(store), defaultGlobalAllowHosts: FEISHU_HOSTS,
            assistant: deps.assistant ? { ...deps.assistant.settings(), models: deps.llmModels ?? [] } : null });
        }
        for (const [id, j] of jobs) if (j.endedAt && Date.now() - j.endedAt > JOB_KEEP_MS) jobs.delete(id);
        const jm = req.method === 'GET' ? /^\/web\/api\/run-jobs\/([0-9a-f]{24})$/.exec(url.pathname) : null;
        if (jm) {
          const j = jobs.get(jm[1]);
          if (!j || j.owner !== who.unionId) return json(res, 404, { ok: false, error: 'not_found', message: '没有这个执行（可能已经过期）' });
          if (!j.done) return json(res, 200, { ok: true, pending: true });
          jobs.delete(jm[1]);   // handed over once; the run itself stays in 最近运行
          return json(res, 200, j.done);
        }
        if (req.method === 'GET' && url.pathname === '/web/api/store') {
          // Amber Store (#4): listed apps (plus your own delisted ones), and where you can install.
          if (!deps.apps) return json(res, 404, { ok: false, error: 'not_found' });
          const apps = store.listApps().filter(a => a.status === 'listed' || a.maintainerUnionId === who.unionId || deps.isAdmin(who.unionId));
          const targets: { target: string; name: string }[] = [{ target: 'p2p', name: '我和 Amber 的私聊' }];
          for (const g of await groupsOf(deps, who.unionId)) targets.push({ target: `group:${g.chatId}`, name: g.name });
          return json(res, 200, { ok: true, apps: await Promise.all(apps.map(a => deps.apps!.view(a, who.unionId))), targets });
        }
        const upMatch = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/upgrade$/.exec(url.pathname);
        if (req.method === 'GET' && upMatch && deps.apps) {
          // What upgrading an installation would change (#4): its owner only.
          const t = await target(store, deps, who.unionId, String(url.searchParams.get('scope') ?? ''), upMatch[1]);
          if (t.cmd.ownerUnionId !== who.unionId) throw new AmberError('forbidden', '只有应用的创建人可以升级');
          return json(res, 200, { ok: true, ...deps.apps.upgradeDiff(t.cmd) });
        }
        const srcMatch = /^\/web\/api\/store\/([A-Za-z0-9-]{1,40})\/source$/.exec(url.pathname);
        if (req.method === 'GET' && srcMatch) {
          const app = deps.apps && store.getApp(srcMatch[1]);
          if (!app || (app.status !== 'listed' && app.maintainerUnionId !== who.unionId && !deps.isAdmin(who.unionId))) return json(res, 404, { ok: false, error: 'not_found', message: '没有这个应用' });
          return json(res, 200, { ok: true, ...deps.apps!.source(app) });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/schedule-groups') return json(res, 200, { ok: true, groups: await deps.scheduler.groupsFor(who.unionId) });
        if (req.method === 'GET' && url.pathname === '/web/api/triggers' && deps.triggers) {
          // Your triggers, and what a new one can be about: the events you may hear of, your apps, your groups with Amber.
          const mine = store.listAll().filter(c => c.ownerUnionId === who.unionId && (c.status === 'active' || c.status === 'pending'));
          const apps = new Map<string, { name: string; chatId: string; chat: string }>();
          const chats = await Promise.all(mine.map(async c => c.scopeType === 'p2p' ? '我的私聊' : ((await deps.chatName(c.chatId)) ?? c.chatId)));
          mine.forEach((c, i) => apps.set(`${c.chatId}\u0000${c.line}`, { name: c.line, chatId: c.chatId, chat: chats[i] }));
          const groups = await groupsOf(deps, who.unionId);
          const admin = deps.isAdmin(who.unionId);
          return json(res, 200, { ok: true, triggers: await deps.triggers.list(who.unionId), ...(admin ? { others: (await deps.triggers.list(who.unionId, true)).filter(t => t.owner !== who.unionId) } : {}),
            events: deps.triggers.eventsFor(who.unionId), apps: [...apps.values()], groups });
        }
        if (req.method === 'GET' && /^\/web\/api\/groups\/oc_[A-Za-z0-9]+\/bots$/.test(url.pathname)) {
          // The bots in one of your groups, to @ from a trigger.
          const chat = url.pathname.split('/')[4];
          if (await deps.isMember(chat, who.unionId) !== true) return json(res, 404, { ok: false, error: 'not_found' });
          return json(res, 200, { ok: true, bots: ((await deps.chatBots?.(chat)) ?? []).map(b => ({ name: b.name })) });
        }
        if (req.method === 'GET' && url.pathname.startsWith('/web/api/groups/')) {
          // Members of a group: for an admin offering an orphaned app to someone (#4), or a member copying their app
          // to another member (#8). Only admins and the group's own members may list it.
          const g = /^\/web\/api\/groups\/(oc_[A-Za-z0-9]+)\/members$/.exec(url.pathname);
          if (!g || (!deps.isAdmin(who.unionId) && await deps.isMember(g[1], who.unionId) !== true)) return json(res, 404, { ok: false, error: 'not_found' });
          return json(res, 200, { ok: true, members: await deps.groupMembers(g[1]) });
        }
        if (req.method === 'GET' && url.pathname === '/web/api/runs') {
          return json(res, 200, { ok: true, runs: store.runsByCaller(who.unionId, 30).map(r => ({
            id: r.id, command: r.commandName, channel: r.channel, status: r.status, startedAt: r.startedAt, elapsedMs: r.finishedAt ? r.finishedAt - r.startedAt : null, args: r.args, scheduleId: r.scheduleId,
          })) });
        }
        let m: RegExpExecArray | null;
        if (req.method === 'GET' && (m = /^\/web\/api\/runs\/([A-Za-z0-9-]{1,40})$/.exec(url.pathname))) {
          const r = store.getRun(m[1]);
          // Only your own runs.
          if (!r || r.callerUnionId !== who.unionId) return json(res, 404, { ok: false, error: 'not_found', message: '没有这条运行记录' });
          return json(res, 200, { ok: true, id: r.id, status: r.status, markdown: r.result ?? '', error: r.error, startedAt: r.startedAt });
        }
        if (req.method === 'GET' && (m = /^\/web\/api\/schedules\/([A-Za-z0-9-]{1,40})\/runs$/.exec(url.pathname))) {
          // Its creator and admins. What a run gave is read with the creator's access: only they get it, from /web/api/runs/<id>.
          const s = store.getSchedule(m[1]);
          if (!s || s.status === 'deleted' || (s.creatorUnionId !== who.unionId && !deps.isAdmin(who.unionId))) return json(res, 404, { ok: false, error: 'not_found' });
          const q = url.searchParams.get('status') ?? '', status = q === 'ok' || q === 'failed' ? q : '', size = 20, usage = store.scheduleUsage(s.id);
          const total = status === 'ok' ? usage.ok : status === 'failed' ? usage.failed : usage.runs;
          const page = Math.min(Math.max(1, Math.trunc(Number(url.searchParams.get('page'))) || 1), Math.max(1, Math.ceil(total / size)));
          return json(res, 200, { ok: true, usage, total, page, size,
            runs: store.scheduleRuns(s.id, status, size, (page - 1) * size).map(r => ({ ...r, error: r.error ? r.error.split('\n')[0].slice(0, 200) : null })) });
        }
        if (req.method === 'GET' && (m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/last$/.exec(url.pathname))) {
          // What this person last got from running it themselves (here, in Feishu or on a schedule), in any of its versions.
          const c = (await target(store, deps, who.unionId, String(url.searchParams.get('scope') ?? ''), m[1], true, true)).cmd;
          const last = store.lastRunOf(who.unionId, [...new Set([c.id, ...(c.status === 'active' ? deps.flow.numbered(c).keys() : [])])]);
          return json(res, 200, { ok: true, run: last && { id: last.id, ok: last.status === 'ok', markdown: last.result ?? '', error: last.error, startedAt: last.startedAt, args: last.args } });
        }
        if (deps.pages && req.method === 'GET' && (m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/pages$/.exec(url.pathname))) {
          // Which pages use the app. All of them for its creator and admins, who take it offline; anyone else sees only those they may open.
          const c = (await target(store, deps, who.unionId, String(url.searchParams.get('scope') ?? ''), m[1], true, true)).cmd;
          const all = c.ownerUnionId === who.unionId || deps.isAdmin(who.unionId), out = [];
          for (const p of c.status === 'active' ? deps.pages.usedBy(c) : []) {
            const open = await deps.pages.canView(p, who.unionId);
            if (open || all) out.push({ id: p.id, title: deps.pages.label(p), url: open ? `/p/${p.id}/` : null, owner: p.ownerUnionId === who.unionId ? null : (await deps.nameOf(p.ownerUnionId).catch(() => undefined)) ?? '' });
          }
          return json(res, 200, { ok: true, pages: out });
        }
        if (req.method === 'GET' && (m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/source$/.exec(url.pathname))) {
          // Whoever may run a command may read its code; so may an admin.
          const t = await target(store, deps, who.unionId, String(url.searchParams.get('scope') ?? ''), m[1], true, true);
          const c = t.cmd, nums = deps.flow.numbered(c);
          const review = store.getReview(c.id);
          return json(res, 200, { ok: true, id: c.id, name: c.name, owner: (await deps.nameOf(c.ownerUnionId)) ?? '', specHash: c.specHash, createdAt: c.liveAt ?? c.createdAt, version: nums.get(c.id) ?? nums.size + 1, status: c.status, selfApproved: c.selfApproved,
            script: { kind: c.script.kind, lang: c.script.lang, network: !!c.script.network, services: c.script.services ?? {}, secrets: c.script.secrets ?? [], secretsOptional: !!c.script.secretsOptional, interpreter: c.script.interpreter ?? null, env: c.script.env ?? null, larkUser: !!c.script.larkUser, toAgent: !!c.script.toAgent, declares: c.script.declares ?? {}, timeoutMs: c.script.timeoutMs ?? null, timeoutLabel: timeoutLabel(c.script.timeoutMs, getLimits(store)), code: c.script.code },
            params: c.params, options: c.options, reviewDocUrl: review.docUrl ?? null, ...submissionView(store, c, who.unionId, deps),
            history: [...nums].filter(([id]) => id !== c.id).reverse().map(([id, n]) => ({ ...store.getCommand(id)!, n })).map(v => ({ id: v.id, version: v.n, specHash: v.specHash, createdAt: v.createdAt, reviewDocUrl: store.getReview(v.id).docUrl ?? null })) });
        }
        if (req.method === 'GET' && (m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/(versions|compare)$/.exec(url.pathname))) {
          const { cmd } = await target(store, deps, who.unionId, String(url.searchParams.get('scope') ?? ''), m[1], false, true);
          if (cmd.ownerUnionId !== who.unionId) throw new AmberError('forbidden', '只有应用的创建人可以看版本历史');
          return json(res, 200, { ok: true, ...(m[2] === 'versions' ? deps.flow.versions(cmd) : deps.flow.compare(cmd, String(url.searchParams.get('from')), String(url.searchParams.get('to')))) });
        }
        if (req.method !== 'POST') return json(res, 404, { ok: false, error: 'not_found' });
        // Cross-site request protection: JSON only (forces a CORS preflight, which is never granted) and same origin.
        const origin = req.headers.origin;
        if ((origin && origin !== deps.origin) || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return json(res, 403, { ok: false, error: 'forbidden', message: '请求来源不对' });
        }
        const body = await readJson(req);
        const person: Caller = { unionId: who.unionId, openId: who.openId ?? undefined, chatId: '', chatType: 'p2p', channel: 'web' };
        if (url.pathname === '/web/api/lark-auth/start') {
          // The same device flow as 「授权飞书」 in the private chat; whoever approves must be the logged-in person.
          const v = deps.larkUser;
          if (!v) throw new AmberError('not_found', '飞书用户身份服务没有启用');
          const cur = liveLarkAuth(v, who.unionId, 60_000);
          if (cur) return json(res, 200, { ok: true, url: cur.url, code: cur.code, expiresAt: cur.expiresAt });
          const a: WebLarkAuth = { url: '', code: '', deviceCode: '', expiresAt: 0 };
          webLarkAuth.set(who.unionId, a);
          let s: Awaited<ReturnType<LarkUserVault['start']>>;
          try { s = await v.start(who.unionId, o => { a.outcome = o; }); }
          catch (e) { webLarkAuth.delete(who.unionId); throw new AmberError('lark_auth_failed', `发起授权失败：${(e as Error).message}`); }
          Object.assign(a, { url: s.verificationUrl, code: s.userCode, deviceCode: s.deviceCode, expiresAt: Date.now() + s.expiresIn * 1000 });
          return json(res, 200, { ok: true, url: a.url, code: a.code, expiresAt: a.expiresAt });
        }
        if (deps.triggers && url.pathname === '/web/api/triggers') {
          const t = await deps.triggers.create({ unionId: who.unionId, openId: who.openId }, { on: body.on, name: body.name, app: body.app, appChatId: body.appChatId, to: body.to, chatId: body.chatId, mention: body.mention });
          return json(res, 200, { ok: true, id: t.id });
        }
        if (deps.triggers && (m = /^\/web\/api\/triggers\/([0-9a-f]{8})\/(pause|resume|delete)$/.exec(url.pathname))) {
          deps.triggers.change(m[1], who.unionId, m[2] as 'pause' | 'resume' | 'delete');
          return json(res, 200, { ok: true });
        }
        if (deps.trash && (m = /^\/web\/api\/trash\/(app|page)\/([A-Za-z0-9-]{1,40})\/(restore|purge)$/.exec(url.pathname))) {
          if (m[3] === 'restore') return json(res, 200, { ok: true, ...await deps.trash.restore(m[1], m[2], who.unionId) });
          if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再彻底删除');
          return json(res, 200, { ok: true, ...deps.trash.purge(m[1], m[2], who.unionId) });
        }
        if (deps.pages && (m = /^\/web\/api\/pages\/([0-9a-f]{8})\/(run|access|review|delete|folder|center|publish|rollback|edit|titles|places)$/.exec(url.pathname))) {
          const id = m[1];
          if (m[2] === 'access') {
            const { page: p, submitted, still, told } = await deps.pages.setAccess(id, { unionId: who.unionId, openId: who.openId ?? undefined }, body.access, body.members,
              { submit: body.submit === true, confirmed: typeof body.confirmed === 'string' ? body.confirmed : undefined, version: String(body.version ?? '') });   // none: a page open since before there was one
            if (!still) return json(res, 200, { ok: true, access: p.access, members: p.members, submitted, told: told ?? [] });
            // Not saved yet: people taken off may still open pages shown inside. Sent again with the token, it is.
            const SHOWN = 20;
            const names = new Map(await Promise.all([...new Set(still.pages.flatMap(x => x.people.slice(0, SHOWN)))].map(async u => [u, (await deps.nameOf(u).catch(() => undefined)) ?? u] as const)));
            const { pages, others } = deps.pages.tellable(id, who.unionId, still);   // as of now, after the names
            return json(res, 200, { ok: false, error: 'still_open', message: '去掉的人可能还能打开引用的报表', confirm: still.token, others, unchecked: still.unchecked,
              pages: pages.map(x => ({ id: x.page.id, title: deps.pages!.label(x.page), count: x.people.length, people: x.people.slice(0, SHOWN).map(u => names.get(u)!) })) });
          }
          if (m[2] === 'review') return json(res, 200, { ok: true, submitted: await deps.pages.review(id, { unionId: who.unionId, openId: who.openId ?? undefined }) });
          if (m[2] === 'delete') { deps.pages.remove(id, who.unionId, deps.isAdmin(who.unionId)); return json(res, 200, { ok: true }); }
          if (m[2] === 'publish') { const r = await deps.pages.publishDev(id, { unionId: who.unionId, openId: who.openId ?? undefined }, Number(body.version), { submit: body.submit === true, apps: body.apps }); return json(res, 200, { ok: true, version: r.page.version, submitted: r.submitted }); }
          if (m[2] === 'titles') return json(res, 200, { ok: true, titles: deps.pages.setCardTitle(id, who.unionId, body.key, body.title) });
          if (m[2] === 'places') return json(res, 200, { ok: true, places: deps.pages.setPlaces(id, who.unionId, body.places) });
          if (m[2] === 'edit') { deps.pages.edit(id, who.unionId, deps.isAdmin(who.unionId), body.title, body.description); return json(res, 200, { ok: true }); }
          if (m[2] === 'rollback' && body.dev !== undefined) return json(res, 200, { ok: true, ...deps.pages.rollbackDev(id, who.unionId, Number(body.dev)) });
          if (m[2] === 'rollback') return json(res, 200, { ok: true, ...deps.pages.rollback(id, who.unionId, Number(body.version)) });
          if (m[2] === 'folder') return json(res, 200, { ok: true, folder: deps.pages.setFolder(id, who.unionId, deps.isAdmin(who.unionId), body.folder) });
          if (m[2] === 'center') return json(res, 200, { ok: true, folder: deps.pages.setCenter(id, who.unionId, deps.isAdmin(who.unionId), body.folder) });
          rateLimit(who.unionId);
          const args: Record<string, string> = {};
          for (const [k, v] of Object.entries(body.args ?? {})) if (v !== null && v !== undefined) args[k] = String(v).slice(0, 2000);
          const run = deps.pages.run(id, { unionId: who.unionId, openId: who.openId ?? undefined }, String(body.app ?? ''), args, body.confirm === true, body.dev === true ? { allowNew: body.allowNew === true } : undefined);
          return await longRun(res, who.unionId, run, r => ({ ok: r.ok, runId: r.runId, markdown: r.markdown, ...outputBlocks(r.markdown), error: r.error, elapsedMs: r.elapsedMs, ...(r.dev ? { dev: true } : {}) }));
        }
        if (url.pathname === '/web/api/run') {
          rateLimit(who.unionId);
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), String(body.commandId ?? ''), false, true);
          if (t.cmd.options.confirm && body.confirm !== true) throw new AmberError('needs_confirm', '这个应用需要确认后执行');
          const args: Record<string, string> = {};
          for (const [k, v] of Object.entries(body.args ?? {})) if (v !== null && v !== undefined) args[k] = String(v).slice(0, 2000);
          const run = runCommand(store, t.cmd, args, { ...person, chatId: t.chatId, chatType: t.chatType },
            { city: () => deps.cityOf(who.unionId), signer: deps.signer }, { viaForm: true, dev: t.cmd.status !== 'active' });
          return await longRun(res, who.unionId, run, r => ({ ok: r.ok, runId: r.runId, markdown: r.markdown, error: r.error, elapsedMs: r.elapsedMs }));
        }
        if (url.pathname === '/web/api/schedules') {
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), String(body.commandId ?? ''));
          const args: Record<string, string> = {};
          for (const [k, v] of Object.entries(body.args ?? {})) if (v !== null && v !== undefined && String(v) !== '') args[k] = String(v).slice(0, 2000);
          const { parseRule } = await import('./schedule-rule.ts');
          const sch = await deps.scheduler.create({ cmd: t.cmd, chatId: t.chatId, chatType: t.chatType, replyTo: null, inThread: false, creator: { ...person, chatId: t.chatId, chatType: t.chatType },
            args, rule: parseRule(String(body.at ?? ''), String(body.tz || defaultTz())), ...(Array.isArray(body.to) ? { to: body.to.map(String) } : {}), requestedBy: 'web', via: { via: 'web' } });
          return json(res, 200, { ok: true, scheduleId: sch.id, rule: describeRule(sch.rule), next: formatAt(sch.nextRunAt, sch.rule.tz) });
        }
        if (deps.pages && url.pathname === '/web/api/access/remove') {
          const items = Array.isArray(body.items) ? body.items.map((x: any) => ({ page: String(x?.page ?? ''), person: String(x?.person ?? '') })) : [];
          return json(res, 200, { ok: true, ...await deps.pages.takeOff(items, who.unionId, String(body.reason ?? '').trim().slice(0, 200)) });
        }
        if (url.pathname === '/web/api/messages/read') {
          const all = body.all === true, id = Number(body.id);
          if (!all && (!Number.isSafeInteger(id) || id < 1)) throw new AmberError('bad_request', '参数不对');
          store.readMessages(who.unionId, all ? undefined : id);
          return json(res, 200, { ok: true, unread: store.unreadMessages(who.unionId) });
        }
        // People to share a page with: names for union_ids, or a company email to the person.
        if (url.pathname === '/web/api/users') {
          const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String).filter((u: string) => /^on_[A-Za-z0-9]+$/.test(u)))].slice(0, 500) as string[] : [];
          const out: { unionId: string; name: string; email?: string }[] = [];
          for (const u of ids) out.push({ unionId: u, name: (await deps.nameOf(u).catch(() => undefined)) ?? u });
          const email = String(body.email ?? '').trim().toLowerCase();
          if (email) {
            if (!/^[^@\s]{1,64}@[^@\s]{1,128}$/.test(email)) throw new AmberError('bad_request', '邮箱格式不对');
            rateLimit(who.unionId);
            const r = await deps.resolveUser?.(email).catch(() => undefined);
            if (!r) throw new AmberError('not_found', `公司通讯录里没有找到 ${email}`);
            out.push({ unionId: r.unionId, name: (await deps.nameOf(r.unionId).catch(() => undefined)) ?? email, email });
          }
          return json(res, 200, { ok: true, users: out });
        }
        // Folders: a group's members make and rename them, whoever made one (or an admin) moves or removes it; in 我的私聊
        // they are one's own; 报表中心's folders, and moving a folder there, are for admins. Removing one moves what is in it up a level.
        if (url.pathname === '/web/api/folders') {
          const admin = deps.isAdmin(who.unionId), op = String(body.op ?? '');
          const chatId = body.chatId === 'p2p' ? p2pDirs(who.unionId) : String(body.chatId ?? ''), own = body.chatId === 'p2p';
          if (!own && chatId !== CENTER && !/^oc_[A-Za-z0-9]{1,64}$/.test(chatId)) throw new AmberError('bad_request', '要选一个群');
          if (!admin && !own) {
            if (chatId === CENTER) throw new AmberError('forbidden', '只有管理员可以管理报表中心的目录');
            const member = await deps.isMember(chatId, who.unionId);
            if (member !== true) throw new AmberError('forbidden', member === undefined ? '暂时读不到群成员，请稍后再试' : '只有群成员可以管理这个群的目录');
          }
          const path = normFolder(body.path);
          if (op === 'add') {
            if (!path) throw new AmberError('bad_folder', '要填目录名');
            const makers = store.dirMakers(chatId);
            if ([...makers.keys()].some(d => d === path || d.startsWith(path + '/'))) throw new AmberError('bad_folder', `已经有「${path}」这个目录`);
            // One that exists because something is filed in it, maybe unseen by this person, is not theirs for asking.
            store.addDir(chatId, path, allDirs(store, chatId).has(path) && !mayRemove(store, chatId, path, who.unionId) ? null : who.unionId);
            store.audit(who.unionId, 'folder.add', { chatId, path });
            return json(res, 200, { ok: true, path });
          }
          if (!path) throw new AmberError('bad_folder', '要选一个目录');
          if (!allDirs(store, chatId).has(path)) throw new AmberError('bad_folder', `没有「${path}」这个目录，可能已经改名或删除，请刷新页面`);
          const parent = path.split('/').slice(0, -1).join('/');
          if (op === 'rename') {
            const name = normFolder(body.name);
            if (!name || name.includes('/')) throw new AmberError('bad_folder', '新名字只写这一层的名字，不带 /');
            const to = parent ? parent + '/' + name : name;
            if (to !== path && allDirs(store, chatId).has(to)) throw new AmberError('bad_folder', `已经有「${to}」这个目录`);
            const moved = moveTree(store, chatId, f => movedPath(f, path, to));
            store.audit(who.unionId, 'folder.rename', { chatId, path, to, moved });
            return json(res, 200, { ok: true, path: to, moved });
          }
          if (op === 'move') {
            // The whole folder, with its sub-folders and what is in them, under another folder ('' = the top level).
            // Within its own tree it moves; from a group to 报表中心 its pages and made folders move there, keeping the
            // same structure (apps cannot go there: they stay in the group, in the same folders).
            const toChat = own || body.toChat === undefined ? chatId : String(body.toChat), toParent = normFolder(body.to);
            if (!admin && toChat !== chatId) throw new AmberError('forbidden', '只有管理员可以把目录移到报表中心');
            if (!admin && !mayRemove(store, chatId, path, who.unionId)) throw new AmberError('forbidden', '只有建这个目录的人和管理员可以移动');
            if (toChat !== chatId && !(toChat === CENTER && chatId !== CENTER)) throw new AmberError('bad_request', '只能在同一个群里移动，或者从群移到报表中心');
            const name = path.split('/').pop()!, to = toParent ? toParent + '/' + name : name;
            if (toChat === chatId && (toParent === path || toParent.startsWith(path + '/'))) throw new AmberError('bad_folder', '不能移到它自己下面');
            if (toChat === chatId && to === path) return json(res, 200, { ok: true, path, moved: 0 });
            const filed = store.filedIn(chatId), under = (f: string) => f === path || f.startsWith(path + '/');
            const deepest = Math.max(0, ...[...filed.values(), ...allDirs(store, chatId)].filter(under).map(f => f.split('/').length - path.split('/').length));
            if (to.split('/').length + deepest > 3) throw new AmberError('bad_folder', '移过去会超过 3 层目录');
            if (toChat === chatId) {
              if (allDirs(store, chatId).has(to)) throw new AmberError('bad_folder', `那里已经有「${to}」这个目录`);
              const moved = moveTree(store, chatId, f => movedPath(f, path, to));
              if (parent && !allDirs(store, chatId).has(parent)) store.addDir(chatId, parent);   // the level it left stays
              store.audit(who.unionId, 'folder.move', { chatId, path, to, moved });
              return json(res, 200, { ok: true, path: to, moved });
            }
            const keep = new Set<string>();
            for (const d of store.dirsOf(chatId)) if (under(d)) { keep.add(movedPath(d, path, to)); store.removeDir(chatId, d); }
            let moved = 0;
            for (const [key, f] of filed) {
              if (!key.startsWith('page:') || !under(f)) continue;
              const pg = deps.pages && store.getPage(key.slice(5));
              if (!pg || pg.status === 'deleted') continue;
              const cf = movedPath(f, path, to);
              keep.add(cf);
              store.setFolder(CENTER, key, cf);
              store.setFolder(chatId, key, '');
              moved++;
            }
            keep.add(to);
            for (const d of keep) { const parts = d.split('/'); for (let i = 1; i <= parts.length; i++) store.addDir(CENTER, parts.slice(0, i).join('/')); }
            store.audit(who.unionId, 'folder.move', { chatId, path, toChat, to, moved });
            return json(res, 200, { ok: true, path: to, toChat, moved });
          }
          if (op === 'delete') {
            // A page is in 报表中心 only while filed under a folder there: a top-level folder must be emptied first.
            if (chatId === CENTER && !parent && [...store.filedIn(CENTER).values()].some(f => f === path || f.startsWith(path + '/'))) throw new AmberError('bad_folder', '目录里还有报表，先把它们移到别的目录');
            if (!admin && !mayRemove(store, chatId, path, who.unionId)) throw new AmberError('forbidden', '只有建这个目录的人和管理员可以删除');
            // The level above stays, even when nothing else is in it; it does not become this folder's maker's.
            if (store.dirMakers(chatId).has(path)) { store.removeDir(chatId, path); if (parent) store.addDir(chatId, parent); }
            const moved = moveTree(store, chatId, f => movedPath(f, path, parent));
            store.audit(who.unionId, 'folder.delete', { chatId, path, moved });
            return json(res, 200, { ok: true, path: parent, moved });
          }
          throw new AmberError('bad_request', '不认识的操作');
        }
        // The creator's 开发版 (submitted for review, published once approved, dropped) and going back to an earlier version.
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/(submit|golive|drop|rollback)$/.exec(url.pathname))) {
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], false, m[2] !== 'rollback' || body.dev !== undefined), c = t.cmd;
          if (c.ownerUnionId !== who.unionId) throw new AmberError('forbidden', '只有应用的创建人可以操作');
          // The item on the screen stays: the live app, or — opened as its 开发版 — the one that is now in use.
          if (m[2] === 'rollback' && body.dev !== undefined) { const d = deps.flow.rollbackDev(c, who.unionId, Number(body.dev)); return json(res, 200, { ok: true, dev: d.devNo, commandId: c.status === 'active' ? c.id : d.id }); }
          if (m[2] === 'rollback') { const r = await deps.flow.rollback(c, person, Number(body.version), body.submit === true); return json(res, 200, { ok: true, commandId: r.cmd.id, submitted: r.submitted }); }
          if (c.status !== 'dev') throw new AmberError('closed', c.status === 'pending' ? '这个版本正在审核' : '这个应用没有开发版，可能已经发布过了');
          if (m[2] === 'golive') { await deps.flow.goLiveTogether([c], who.unionId); return json(res, 200, { ok: true }); }
          if (m[2] === 'submit' && c.approved) throw new AmberError('closed', '已经通过审核，可以直接发布');
          await deps.flow.onClaimAction(m[2] === 'submit' ? 'claim_submit' : 'claim_drop', c.id, { ...person, chatId: t.chatId, chatType: t.chatType }, { city: () => deps.cityOf(who.unionId), signer: deps.signer });
          return json(res, 200, { ok: true });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/folder$/.exec(url.pathname))) {
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true, true);
          const c = t.cmd;
          if (c.ownerUnionId !== who.unionId && !deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有应用的创建人或管理员可以修改目录');
          const folder = normFolder(body.folder);
          store.setFolder(c.chatId, appFolderKey(c), folder);
          store.audit(who.unionId, 'command.folder', { id: c.id, name: c.name, folder });
          return json(res, 200, { ok: true, folder });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/secrets$/.exec(url.pathname))) {
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true, true);
          const c = t.cmd;
          if (c.ownerUnionId !== who.unionId && !deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有应用的创建人或管理员可以设置密钥');
          const name = String(body.name ?? '');
          if (!(c.script.secrets ?? []).includes(name)) throw new AmberError('bad_secret', `这个应用没有声明密钥 ${name}`);
          const vault = secretVault();
          if (!vault) throw new AmberError('no_vault', '密钥存储不可用');
          if (body.delete === true) {
            vault.delete(lineOf(c), name);
            store.audit(who.unionId, 'secret.delete', { commandId: c.id, chatId: c.chatId, name: c.name, secret: name, via: 'web' });
          } else {
            try { vault.set(lineOf(c), name, String(body.value ?? '').trim(), who.unionId); } catch (e) { throw new AmberError('bad_secret', (e as Error).message); }
            store.audit(who.unionId, 'secret.set', { commandId: c.id, chatId: c.chatId, name: c.name, secrets: [name], via: 'web' });
          }
          return json(res, 200, { ok: true, secrets: vault.info(lineOf(c), c.script.secrets!) });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/clone$/.exec(url.pathname))) {
          // #8: the creator copies their group app to another member; it is theirs once they accept.
          if (!deps.requestClone) throw new AmberError('not_found', '不支持');
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1]);
          const r = await deps.requestClone(t.cmd.id, String(body.to ?? ''), { unionId: who.unionId, openId: who.openId ?? undefined });
          return json(res, 200, { ok: true, ...r });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/reassign$/.exec(url.pathname))) {
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以重新分配应用');
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true);
          const r = await deps.requestReassign(t.cmd.id, String(body.to ?? ''), { unionId: who.unionId, openId: who.openId ?? undefined });
          return json(res, 200, { ok: true, ...r });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/config$/.exec(url.pathname))) {
          // Configuration items (#3) are set here only: by the command's creator or an admin.
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true, true);
          const c = t.cmd;
          if (c.ownerUnionId !== who.unionId && !deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有应用的创建人或管理员可以设置配置项');
          const p = configParams(c.params).find(x => x.name === String(body.name ?? ''));
          if (!p) throw new AmberError('bad_config', `这个应用没有配置项 ${String(body.name ?? '').slice(0, 40)}`);
          if (body.delete === true) {
            store.deleteConfig(c.chatId, c.line, p.name);
            store.audit(who.unionId, 'config.delete', { commandId: c.id, chatId: c.chatId, name: c.name, item: p.name, via: 'web' });
          } else {
            const value = String(body.value ?? '').trim();
            if (!value) throw new AmberError('bad_config', '请填写值；要清空请点「清除」');
            // Same checks as a run (type, range, length, pattern), without the required/default rules.
            const ok = await validateArgs([{ ...p, required: true, default: undefined }], { [p.name]: value.slice(0, 2000) });
            store.putConfig(c.chatId, c.line, p.name, ok[p.name], who.unionId);
            store.audit(who.unionId, 'config.set', { commandId: c.id, chatId: c.chatId, name: c.name, item: p.name, value: ok[p.name], via: 'web' });
          }
          return json(res, 200, { ok: true });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/publish$/.exec(url.pathname))) {
          // #4: the creator lists their live command in Amber Store; reviewers approve it once.
          if (!deps.apps) throw new AmberError('not_found', '没有开启 Amber Store');
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1]);
          const r = await deps.apps.requestListing(t.cmd.id, { unionId: who.unionId, openId: who.openId ?? undefined });
          return json(res, 200, { ok: true, ...r });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/upgrade$/.exec(url.pathname))) {
          if (!deps.apps) throw new AmberError('not_found', '没有开启 Amber Store');
          if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再升级');
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1]);
          const n = deps.apps.upgrade(t.cmd.id, { unionId: who.unionId, openId: who.openId ?? undefined });
          return json(res, 200, { ok: true, commandId: n.id, version: store.installOf(n.id)?.version ?? null });
        }
        if ((m = /^\/web\/api\/store\/([A-Za-z0-9-]{1,40})\/(install|delist|relist|maintainer)$/.exec(url.pathname))) {
          if (!deps.apps) throw new AmberError('not_found', '没有开启 Amber Store');
          if (m[2] === 'delist' || m[2] === 'relist') {
            if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再操作');
            const a = m[2] === 'delist' ? deps.apps.delist(m[1], who.unionId) : deps.apps.relist(m[1], who.unionId);
            return json(res, 200, { ok: true, status: a.status });
          }
          if (m[2] === 'maintainer') {
            const a = await deps.apps.setMaintainer(m[1], String(body.email ?? ''), who.unionId);
            return json(res, 200, { ok: true, maintainer: (await deps.nameOf(a.maintainerUnionId)) ?? '' });
          }
          rateLimit(who.unionId);
          const c = await deps.apps.install(m[1], { unionId: who.unionId, openId: who.openId ?? undefined }, String(body.target ?? ''), body.name === undefined ? undefined : String(body.name), { dev: body.dev === true });
          return json(res, 200, { ok: true, commandId: c.id, name: c.name, scope: c.scopeType === 'p2p' ? 'p2p' : `group:${c.chatId}`,
            needs: { config: configParams(c.params).filter(p => p.required && p.default === undefined).map(p => p.label ?? p.name), secrets: c.script.secrets ?? [] } });
        }
        if (url.pathname === '/web/api/settings/allow-hosts') {
          // Network allow lists: global (every environment) and Amber's own machine. Admins only.
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以修改网络白名单');
          const before = { global: getGlobalAllowHosts(store), local: getLocalAllowHosts(store) };
          // Both checked before either is saved.
          const g = checkAllowHosts('global', body.global ?? before.global), l = checkAllowHosts('local', body.local ?? before.local);
          const after = { global: saveAllowHosts(store, 'global', g), local: saveAllowHosts(store, 'local', l) };
          store.audit(who.unionId, 'web.allow_hosts', { before, after });
          return json(res, 200, { ok: true, ...after });
        }
        if (url.pathname === '/web/api/settings/run-limits') {
          // Run time and how many runs at once (Amber's machine, executors by default, per person). Admins only.
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以修改运行限制');
          const before = getLimits(store);
          const after = saveLimits(store, { ...before, ...pick(body, ['defaultTimeoutSec', 'maxTimeoutSec', 'maxConcurrentLocal', 'maxConcurrentExecutor', 'maxConcurrentPerUser', 'maxConcurrentScheduled']) });
          store.audit(who.unionId, 'web.run_limits', { before, after });
          return json(res, 200, { ok: true, limits: after });
        }
        if ((m = /^\/web\/api\/executors\/([0-9a-f]{16})\/limit$/.exec(url.pathname))) {
          // One executor's own cap on runs at once; null = back to the executors' default.
          if (!deps.isAdmin(who.unionId) || !deps.hub) throw new AmberError('forbidden', '只有管理员可以修改执行端的并发上限');
          const e = store.listExecutors().find(x => x.id === m![1]);
          if (!e) throw new AmberError('not_found', '没有这个执行端');
          const before = getLimits(store);
          const executors = { ...before.executors };
          if (body.value === null) delete executors[e.name]; else executors[e.name] = Number(body.value);
          const after = saveLimits(store, { ...before, executors });
          store.audit(who.unionId, 'web.executor_limit', { executor: e.id, name: e.name, before: before.executors[e.name] ?? null, after: after.executors[e.name] ?? null });
          return json(res, 200, { ok: true, limit: after.executors[e.name] ?? null, default: after.maxConcurrentExecutor });
        }
        if (url.pathname === '/web/api/settings/assistant') {
          // The guide for unmatched messages: on/off and which model. Only when the large-model service is set up.
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以修改智能引导');
          if (!deps.assistant) throw new AmberError('not_found', '大模型服务没有开启，智能引导不可用');
          const before = deps.assistant.settings();
          let after;
          try { after = saveAssistSettings(store, deps.llmModels ?? [], { enabled: body.enabled, model: body.model }); }
          catch (e) { throw new AmberError('bad_request', (e as Error).message); }
          store.audit(who.unionId, 'web.assistant', { before, after });
          return json(res, 200, { ok: true, assistant: { ...after, models: deps.llmModels ?? [] } });
        }
        if (url.pathname === '/web/api/settings/card-footer') {
          // The line at the bottom of every card. null = back to the default (the project link); "" = no footer.
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以修改卡片页脚');
          const before = store.getSetting(CARD_FOOTER_KEY) ?? null;
          const v = body.value === null ? null : cleanFooter(String(body.value ?? ''));
          store.setSetting(CARD_FOOTER_KEY, v);
          store.audit(who.unionId, 'web.card_footer', { before, after: v });
          return json(res, 200, { ok: true, cardFooter: v });
        }
        if ((m = /^\/web\/api\/executors\/([0-9a-f]{16})\/(approve|reject|revoke)$/.exec(url.pathname))) {
          if (!deps.isAdmin(who.unionId) || !deps.hub) throw new AmberError('forbidden', '只有管理员可以管理执行端');
          if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再操作');
          if (m[2] === 'revoke') {
            const e = deps.hub.revokeId(m[1], who.unionId);
            if (!e) throw new AmberError('stale', '这个执行端现在不是已批准状态');
            return json(res, 200, { ok: true, status: e.status });
          }
          const r = deps.hub.decide(m[1], String(body.h ?? ''), m[2] === 'approve', who.unionId);
          if (!r.ok) throw new AmberError('stale', r.message);
          store.audit(who.unionId, 'web.executor_decide', { id: m[1], approve: m[2] === 'approve' });
          return json(res, 200, { ok: true, status: r.row!.status });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/global$/.exec(url.pathname))) {
          // Global or back to where it was made: changes who can run it, so admins only, same rules as in Feishu.
          if (!deps.isAdmin(who.unionId)) throw new AmberError('forbidden', '只有管理员可以设置全局应用');
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true);
          const c = t.cmd;
          if (typeof body.global !== 'boolean') throw new AmberError('bad_request', 'global 只能是 true 或 false');
          if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再修改');
          const toGlobal = body.global;
          if (toGlobal === c.global) throw new AmberError('not_needed', toGlobal ? `「${c.name}」已经是全局应用` : `「${c.name}」本来就只在创建处可用`);
          if (toGlobal && c.script.env) throw new AmberError('env_not_global', ENV_NOT_GLOBAL);
          if (toGlobal && store.listActiveGlobal().some(g => g.name === c.name && g.id !== c.id)) throw new AmberError('conflict', `已经有一个全局应用叫「${c.name}」，不能重名`);
          store.setGlobal(c.id, toGlobal);
          store.audit(who.unionId, toGlobal ? 'scope.promote' : 'scope.demote', { id: c.id, name: c.name, via: 'web' });
          console.log(new Date().toISOString(), 'scope', toGlobal ? 'promote' : 'demote', c.id, c.name, 'via web');
          return json(res, 200, { ok: true, global: toGlobal });
        }
        if ((m = /^\/web\/api\/commands\/([A-Za-z0-9-]{1,40})\/retire$/.exec(url.pathname))) {
          const t = await target(store, deps, who.unionId, String(body.scope ?? ''), m[1], true);
          if (body.confirm !== true) throw new AmberError('needs_confirm', '请确认后再下线');
          const r = await deps.retire(t.cmd.id, { unionId: who.unionId }, (await deps.nameOf(who.unionId)) ?? '创建人', { delist: body.delist === true });
          return json(res, 200, { ok: true, ...r });
        }
        if ((m = /^\/web\/api\/schedules\/([A-Za-z0-9-]{1,40})\/targets$/.exec(url.pathname))) {
          const sch = store.getSchedule(m[1]);
          if (!sch || !deps.scheduler.canManage(sch, who.unionId)) return json(res, 404, { ok: false, error: 'not_found', message: '没有这个定时任务，或你不是它的创建人' });
          await deps.scheduler.setTargets(sch, Array.isArray(body.to) ? body.to.map(String) : [], who.unionId);
          return json(res, 200, { ok: true });
        }
        if ((m = /^\/web\/api\/schedules\/([A-Za-z0-9-]{1,40})\/(pause|resume|delete|run)$/.exec(url.pathname))) {
          const sch = store.getSchedule(m[1]);
          if (!sch || !deps.scheduler.canManage(sch, who.unionId)) return json(res, 404, { ok: false, error: 'not_found', message: '没有这个定时任务，或你不是它的创建人' });
          if (m[2] === 'pause') deps.scheduler.pauseBy(sch, who.unionId, '在网站上暂停');
          else if (m[2] === 'resume') deps.scheduler.resume(sch, who.unionId);
          else if (m[2] === 'delete') deps.scheduler.remove(sch, who.unionId);
          else {
            // Running it now runs the creator's command: the creator only, not an admin (#4).
            if (sch.creatorUnionId !== who.unionId) return json(res, 403, { ok: false, error: 'forbidden', message: '只有定时任务的创建人可以立即运行' });
            await deps.scheduler.runOnce(sch, true);
            const after = store.getSchedule(sch.id);
            return json(res, 200, { ok: true, runId: after?.lastRunId, lastStatus: after?.lastStatus });
          }
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { ok: false, error: 'not_found' });
      }
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    } catch (e) {
      if (e instanceof AmberError) return json(res, e.code === 'not_found' ? 404 : e.code === 'forbidden' ? 403 : 400, { ok: false, error: e.code, message: e.message });
      console.log(new Date().toISOString(), 'web error', url.pathname, (e as Error).message);
      return json(res, 500, { ok: false, error: 'internal' });
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(new Date().toISOString(), `web listening on 127.0.0.1:${port}`));
  return server;
}

function cmdView(c: CommandRow, viewer?: string, isAdmin?: (u: string) => boolean, store?: Store, apps?: AppStore, flow?: Flow): Record<string, unknown> {
  const canManage = !!viewer && (c.ownerUnionId === viewer || !!isAdmin?.(viewer));
  // Secret names for everyone; when and what tail only for those who may change them (D48). Never values.
  const secrets = c.script.secrets?.length ? (secretVault()?.info(lineOf(c), c.script.secrets) ?? c.script.secrets.map(name => ({ name, set: false })))
    .map(i => (canManage ? i : { name: i.name, set: i.set })) : [];
  const dev = c.status !== 'active';
  const newer = !dev && flow && viewer && c.ownerUnionId === viewer ? ownDev(store!, viewer, c.chatId, c.line) : undefined;
  return {
    canManage,
    // 开发版: the whole view is one, or the live app has one its creator can open.
    ...(dev ? { dev: c.status === 'pending' ? 'pending' : c.approved ? 'approved' : 'dev', devAt: c.devAt, hasLive: !!store?.activeByName(c.chatId, c.line) } : {}),
    ...(newer ? { devView: { ...cmdView(newer, viewer, isAdmin, store, apps, flow), scope: newer.scopeType === 'p2p' ? 'p2p' : 'group:' + newer.chatId } } : {}),
    hasVersions: !!flow && c.ownerUnionId === viewer && !store?.installOf(c.id),
    // Global or not is the admins' call (it changes who can run it).
    canScope: !dev && !!viewer && !!isAdmin?.(viewer) && (c.global || !c.script.env),
    // Only the creator runs their command (#4); everyone may run a global one. An admin may look, not run.
    canRun: !!viewer && (c.global || c.ownerUnionId === viewer),
    // Amber Store (#4): listed from here (the original), installed from the Store, or can be listed.
    ...(store && apps && !dev ? storeInfo(c, viewer, store, apps) : {}),
    secrets, secretsOptional: !!c.script.secretsOptional, mine: !!viewer && c.ownerUnionId === viewer,
    version: flow?.numbered(c).get(c.id) ?? (store ? store.versionsOf(c.id).length + 1 : 1),
    id: c.id, name: c.name, description: c.description, global: c.global, options: c.options,
    folder: store ? store.folderOf(c.chatId, appFolderKey(c)) : '',
    // Runs as the person running it, with their Feishu authorization (D54).
    larkUser: !!c.script.larkUser,
    params: runParams(c.params).map(p => ({ name: p.name, label: p.label ?? p.name, type: p.type, required: !!p.required, default: p.default, fromCity: p.defaultFrom === 'caller.city' })),
    // Configuration items (#3): values are not secret, everyone who sees the command sees them.
    config: (v => configParams(c.params).map(p => ({ name: p.name, label: p.label ?? p.name, type: p.type, required: !!p.required, default: p.default ?? null, value: v[p.name] ?? null })))(store ? configValues(store, c) : {}),
  };
}

function storeInfo(c: CommandRow, viewer: string | undefined, store: Store, apps: AppStore) {
  const original = apps.appOfOriginal(c);
  const inst = store.installOf(c.id);
  const from = inst ? store.getApp(inst.appId) : undefined;
  const pending = store.pendingListingFor(c.id);
  return {
    listed: original ? { appId: original.id, status: original.status } : null,
    installed: inst ? { appId: inst.appId, name: from?.name ?? '', version: inst.version } : null,
    listing: !!pending,
    publishable: !!viewer && c.ownerUnionId === viewer && !apps.whyNotListable(c, viewer),
    upgrade: !!viewer && c.ownerUnionId === viewer ? apps.upgradeOf(c) ?? null : null,
    canClone: !!viewer && c.ownerUnionId === viewer && c.scopeType === 'group' && c.status === 'active' && !inst,
  };
}

const LAST: Record<string, string> = { ok: '成功', ok_silent: '成功（无输出）', failed: '失败', missed: '错过', skipped_overlap: '跳过', busy_retry: '排队中（同时运行已满）', busy_skipped: '跳过（同时运行一直满）', delivery_failed: '结果发送失败', delivery_partial: '成功，但有的群没发到', server_error: '未执行（Amber 服务端问题）', unreachable: '未执行（执行端暂时连不上）', unreachable_notified: '未执行（执行端连不上）' };

async function schView(store: Store, deps: WebDeps, s: ScheduleRow, viewer?: string, isAdmin?: (u: string) => boolean) {
  return {
    mine: viewer ? s.creatorUnionId === viewer : false,
    canManage: !!viewer && (s.creatorUnionId === viewer || !!isAdmin?.(viewer)),
    commandId: s.commandId,
    id: s.id, command: store.getCommand(s.commandId)?.name ?? s.commandId, rule: describeRule(s.rule), status: s.status, pauseReason: s.pauseReason,
    next: s.status === 'active' ? formatAt(s.nextRunAt, s.rule.tz) : null, last: s.lastRunAt ? `${formatAt(s.lastRunAt, s.rule.tz)} ${LAST[s.lastStatus ?? ''] ?? ''}` : null,
    args: s.args, thread: s.inThread,
    // Where results go; null: only its own chat.
    to: s.targets && await Promise.all(s.targets.map(async t => t === HOME ? { id: HOME } : { id: t, name: (await deps.chatName(t)) ?? t })),
  };
}

/** What this person can see: their own commands (in their private chat and in groups they are in) and global
 *  commands (#4). An admin also sees everyone's commands, in every group, to look at and take offline. */
/** The groups with Amber that this person is in (where to install an app, a trigger's group): all checked at once. */
async function groupsOf(deps: WebDeps, unionId: string): Promise<{ chatId: string; name: string }[]> {
  const all = (await deps.botGroups?.().catch(() => [])) ?? [];
  const inIt = await Promise.all(all.map(g => deps.isMember(g.chatId, unionId)));
  return all.filter((_, i) => inIt[i] === true).map(g => ({ chatId: g.chatId, name: g.name || g.chatId }));
}

/** Of the folders someone sees in a group, those they may not remove. */
function keepDirs(store: Store, chatId: string, seen: string[], unionId: string): string[] {
  const all = new Set(seen.filter(Boolean).flatMap(f => f.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'))));
  return [...all].filter(p => !mayRemove(store, chatId, p, unionId));
}

/** 报表权限 (admins): who is on the lists of all pages, and every change of that, newest first. */
async function accessOverview(store: Store, deps: WebDeps, svc: PageService) {
  const pages = store.listPages().filter(p => p.status === 'active'), of = new Map(pages.map(p => [p.id, p])), opens = store.lastOpens();
  const events = accessEvents(store.accessRecords()).filter(e => of.has(e.pageId));
  const names = new Map<string, Promise<string>>();
  const nameOf = (u: string) => { if (!names.has(u)) names.set(u, deps.nameOf(u).catch(() => undefined).then(n => n ?? u)); return names.get(u)!; };
  const asker = new Map<string, string | undefined>();
  const askerOf = (i: string) => { if (!asker.has(i)) asker.set(i, store.getPageRequest(i)?.data.initiator); return asker.get(i); };
  const basis = async (e: AccessEvent) => { const who = e.request && askerOf(e.request); return { request: !!e.request, asker: who ? await nameOf(who) : null, reason: e.reason ?? null }; };
  const last = new Map<string, AccessEvent>();   // how each person came to each page
  for (const e of events) if (e.kind === 'add' && e.person) last.set(`${e.pageId} ${e.person}`, e);
  const people = new Map<string, object[]>();
  for (const p of pages) {
    const row = { id: p.id, title: svc.label(p), owner: await nameOf(p.ownerUnionId), ownerId: p.ownerUnionId };
    const add = (u: string, x: object) => people.set(u, [...(people.get(u) ?? []), { ...row, lastOpen: opens.get(`${p.id} ${u}`) ?? null, ...x }]);
    add(p.ownerUnionId, { own: true, at: p.createdAt, open: true });
    if (p.access === 'owner') continue;
    for (const u of p.members) if (u !== p.ownerUnionId) {
      const e = last.get(`${p.id} ${u}`);
      add(u, { own: false, byOwner: e?.by === p.ownerUnionId, at: e?.at ?? null, open: await svc.canView(p, u), ...(e ? await basis(e) : {}) });
    }
  }
  const out = await Promise.all([...people].map(async ([id, l]) => ({ id, name: await nameOf(id), pages: l })));
  return {
    people: out.sort((a, b) => a.name.localeCompare(b.name, 'zh')),
    // Pages still open to a whole group: whoever is in it is not on a list.
    groups: pages.filter(p => p.access === 'group').map(p => svc.label(p)),
    log: await Promise.all(events.reverse().slice(0, 2000).map(async e => ({ at: e.at, kind: e.kind, page: svc.label(of.get(e.pageId)!), pageId: e.pageId, person: e.person && await nameOf(e.person), personId: e.person, by: e.by && await nameOf(e.by), ...await basis(e) }))),
  };
}

async function overview(store: Store, deps: WebDeps, unionId: string) {
  const groups: { chatId: string; name: string; commands: unknown[]; schedules: unknown[]; pages: unknown[]; dirs: string[]; keepDirs: string[] }[] = [];
  const admin = deps.isAdmin(unionId);
  let membershipUnknown = false;
  // By what they are called, as folders are: changing a page does not move it.
  const allPages = (deps.pages ? store.listPages() : []).filter(p => p.status === 'active').map(p => ({ p, name: deps.pages!.label(p) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }) || a.p.id.localeCompare(b.p.id)).map(x => x.p);
  // A page is listed for its owner, for the people it is shared with, and for admins (to manage; opening still needs access).
  const inCenter = store.filedIn(CENTER);
  const pagesIn = (chatId: string) => allPages.filter(p => p.chatId === chatId && !inCenter.has(pageFolderKey(p.id)) && (admin || p.ownerUnionId === unionId || p.access === 'group' || ((p.access === 'members' || p.access === 'people') && p.members.includes(unionId))))
    .map(p => pageView(store, deps, p, unionId));
  // Every group at once: each may need a call to Feishu (its members, its name), one after another took seconds.
  const chats = [...new Set([...store.groupChatsWithContent(), ...allPages.filter(p => p.chatType === 'group').map(p => p.chatId)])];
  const found = await Promise.all(chats.map(async chatId => {
    if (!admin) {
      const m = await deps.isMember(chatId, unionId);
      if (m === undefined) membershipUnknown = true;
      if (m !== true) return null;   // pages of it shared with this person by name are under 分享给我的
    }
    const commands = [...store.listActiveByChat(chatId).filter(c => c.scopeType === 'group' && (admin || c.ownerUnionId === unionId)),
      ...devOnly(store, { unionId, chatId, chatType: 'group', channel: 'web' })];
    const schedules = store.schedulesInChat(chatId).filter(s => admin || s.creatorUnionId === unionId);
    const pages = pagesIn(chatId);
    const dirs = store.dirsOf(chatId);
    if (!commands.length && !schedules.length && !pages.length && !dirs.length) return null;
    // For admins: which of them lost their creator (#4), so they can be offered to someone else.
    const orphans = new Set<string>();
    if (admin) await Promise.all(commands.map(async c => { if (await deps.isOrphan(c) === true) orphans.add(c.id); }));
    return {
      chatId, name: (await deps.chatName(chatId)) ?? chatId,
      commands: commands.map(c => ({ ...cmdView(c, unionId, deps.isAdmin, store, deps.apps, deps.flow), orphan: orphans.has(c.id) })),
      schedules: await Promise.all(schedules.map(s => schView(store, deps, s, unionId, deps.isAdmin))),
      pages,
      dirs,
      keepDirs: admin ? [] : keepDirs(store, chatId, [...dirs, ...commands.map(c => store.folderOf(chatId, appFolderKey(c))), ...pages.map(p => p.folder)], unionId),
    };
  }));
  for (const g of found) if (g) groups.push(g);
  groups.sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }) || a.chatId.localeCompare(b.chatId));   // as pages are
  // 分享给我的: every page of someone else's this person was given by name and may open, made in a group or in a private chat.
  // Those of a group they are in are listed there too. The owner's folders in a private chat are the owner's own.
  const shared = (await Promise.all(allPages.map(async p => p.ownerUnionId !== unionId && p.members.includes(unionId) && !inCenter.has(pageFolderKey(p.id)) && await deps.pages!.canView(p, unionId)
    ? { ...pageView(store, deps, p, unionId), folder: '' } : null))).filter(x => x !== null);
  // 报表中心: the pages moved there that this person may open (admins see all of them, to manage).
  const centerFiled = inCenter;
  const centerPages = [];
  const shown = await Promise.all(allPages.map(async p => {
    const f = centerFiled.get(pageFolderKey(p.id));
    return f && (admin || (deps.pages && await deps.pages.canView(p, unionId))) ? { ...pageView(store, deps, p, unionId), folder: f } : null;
  }));
  for (const v of shown) if (v) centerPages.push(v);
  return {
    center: { pages: centerPages, dirs: store.dirsOf(CENTER) },
    p2p: {
      commands: [...store.listActiveP2pByOwner(unionId), ...devOnly(store, { unionId, chatId: `p2p:${unionId}`, chatType: 'p2p', channel: 'web' })].map(c => cmdView(c, unionId, deps.isAdmin, store, deps.apps, deps.flow)),
      schedules: await Promise.all(store.schedulesByCreator(unionId).filter(s => s.chatType === 'p2p').map(s => schView(store, deps, s, unionId))),
      pages: allPages.filter(p => p.chatType === 'p2p' && p.ownerUnionId === unionId && !inCenter.has(pageFolderKey(p.id))).map(p => pageView(store, deps, p, unionId)),
      dirs: store.dirsOf(p2pDirs(unionId)),
    },
    shared,
    groups,
    global: store.listActiveGlobal().map(c => cmdView(c, unionId, deps.isAdmin, store, deps.apps, deps.flow)),
    trash: await Promise.all((deps.trash?.list(unionId) ?? []).map(async t => ({ kind: t.kind, id: t.id, name: t.name, at: t.at, until: t.at + TRASH_KEEP_MS, may: deps.trash!.may(t, unionId),
      place: t.chatType === 'p2p' ? null : (await deps.chatName(t.chatId)) ?? t.chatId, folder: t.data.center || t.data.folder || '', center: !!t.data.center,
      owner: t.ownerUnionId === unionId ? null : (await deps.nameOf(t.ownerUnionId).catch(() => undefined)) ?? t.ownerUnionId, by: t.by === unionId ? null : (await deps.nameOf(t.by).catch(() => undefined)) ?? t.by }))),
    membershipUnknown,
    me: unionId,
    isAdmin: deps.isAdmin(unionId),
    ...(deps.isAdmin(unionId) && deps.hub ? { executors: await executorViews(store, deps) } : {}),
    ...(admin && deps.pages ? { allPages: await Promise.all(allPages.map(async p => ({ ...pageView(store, deps, p, unionId),
      where: p.chatType === 'p2p' ? 'p2p' : 'group:' + p.chatId, chatName: p.chatType === 'p2p' ? null : (await deps.chatName(p.chatId)) ?? p.chatId,
      owner: (await deps.nameOf(p.ownerUnionId).catch(() => undefined)) ?? p.ownerUnionId }))) } : {}),
  };
}

/** Page usage for one overview: read once, not once per page. */
const USAGE = new WeakMap<Store, { at: number; v: Map<string, PageUsage> }>();
function usageOf(store: Store): Map<string, PageUsage> {
  const c = USAGE.get(store);
  if (c && Date.now() - c.at < 1000) return c.v;
  const v = store.pageUsage();
  USAGE.set(store, { at: Date.now(), v });
  return v;
}

/** What the website shows about a page. Who may open it is shown to its owner (and admins) only. */
function pageView(store: Store, deps: WebDeps, p: PageRow, viewer: string) {
  const mine = p.ownerUnionId === viewer, admin = deps.isAdmin(viewer);
  return {
    id: p.id, name: p.name, title: deps.pages!.label(p), ownTitle: p.title, fileTitle: deps.pages!.fileTitle(p), description: p.description, version: p.version, updatedAt: p.updatedAt, mine, url: `/p/${p.id}/`, hasDev: !!deps.pages!.devOf(p, viewer),
    canDelete: deps.pages!.canManage(p, viewer, admin), canGrant: deps.pages!.canGrant(p, viewer, admin), inCenter: deps.pages!.inCenter(p.id),
    folder: store.folderOf(p.chatId, pageFolderKey(p.id)),
    center: store.folderOf(CENTER, pageFolderKey(p.id)), group: p.chatType === 'group',
    ...(deps.pages!.requestUrl && (mine || admin) ? { requestUrl: deps.pages!.requestUrl, requestName: deps.pages!.requestName(p), unreviewed: deps.pages!.unreviewed(p) } : {}),
    ...(mine || admin ? { access: p.access, members: p.members, accessVersion: deps.pages!.accessVersion(p), nextAccess: deps.pages!.releaseOf(p)?.access ?? null, chatId: p.chatType === 'group' ? p.chatId : null, usage: usageOf(store).get(p.id) ?? null } : {}),
    apps: pageApps(deps, p, viewer),
  };
}

/** The apps a page calls itself; those of pages shown inside it are theirs. */
function pageApps(deps: WebDeps, p: PageRow, viewer: string) {
  return p.apps.map(a => {
    try {
      const c = deps.pages!.resolveApp(p, a.name, viewer);
      return { name: a.name, global: c.global, env: c.script.env ?? null, secrets: !!c.script.secrets?.length, confirm: !!c.options.confirm, ...(c.status !== 'active' ? { dev: true } : {}) };
    } catch (e) { return { name: a.name, missing: (e as Error).message }; }
  });
}

/** Admins only: every executor with what the approval card shows. */
async function executorViews(store: Store, deps: WebDeps) {
  const out = [];
  for (const e of store.listExecutors()) {
    out.push({
      id: e.id, name: e.name, machine: e.machine, version: e.version, status: e.status, online: e.status === 'approved' && deps.hub!.online(e),
      envs: Object.fromEntries(Object.entries(e.envs).map(([k, v]) => [k, { ...v, access: effectiveAccess(v), credential: credentialPaths(v) }])), fingerprint: showFingerprint(e.fingerprint), createdAt: e.createdAt, lastSeen: e.lastSeen, decidedAt: e.decidedAt,
      decidedBy: e.decidedBy ? (await deps.nameOf(e.decidedBy)) ?? e.decidedBy : null,
      // Binds a decision to what the page showed, like the card.
      ...(e.status === 'pending' ? { h: envsHash(e.name, e.envs) } : {}),
    });
  }
  return out;
}
