// Wires Amber together. main.ts runs it for real; tests run it with a fake Feishu client.
import type { Server } from 'node:http';
import type { AmberConfig } from './config.ts';
import { Store } from './db.ts';
import { AmberBot } from './bot.ts';
import { setServices, validateScript } from './runner.ts';
import { setSandboxContext } from './sandbox-policy.ts';
import { startApi, apiHandler, executorRequest, type ApiHandler } from './api.ts';
import { startWeb } from './web.ts';
import { setTimezones } from './schedule-rule.ts';
import { SecretVault } from './secrets.ts';
import { setSecretVault, setExecutorHub, setWebUrl, setLarkUser } from './engine.ts';
import { LarkUserVault, feishuOAuth, type LarkOAuth } from './lark-user.ts';
import { ExecutorHub } from './executors.ts';
import { ExecutorLinks } from './exec-link.ts';
import { ApiLinks } from './api-link.ts';
import { seedAllowHosts, FEISHU_HOSTS } from './limits.ts';
import { makePageShooter } from './page-shot.ts';
import { LlmService, LLM_SERVICE } from './llm.ts';
import { Assistant } from './assist.ts';

export interface Amber { bot: AmberBot; store: Store; api: Server; web: Server; hub: ExecutorHub; handleApi: ApiHandler; apiLinks: ApiLinks; close(): Promise<void> }

export async function startAmber(cfg: AmberConfig, opts: { apiPort: number; webPort: number; client?: unknown; ws?: unknown; timers?: boolean; larkOAuth?: LarkOAuth }): Promise<Amber> {
  // The large-model service is Amber's own: scripts declare it like any service; Amber answers it (src/llm.ts).
  const llm = cfg.llm ? new LlmService(cfg.llm, cfg.dataDir) : undefined;
  setServices({ ...cfg.services, ...(llm ? { [LLM_SERVICE]: { audience: LLM_SERVICE, executor: true, links: true, builtin: true } } : {}) });
  setSandboxContext({ configDir: cfg.configDir });
  setTimezones(cfg.timezones);
  const store = new Store(cfg.dataDir);
  setSecretVault(new SecretVault(store, cfg.configDir));
  setWebUrl(cfg.webBaseUrl);
  if (seedAllowHosts(store)) store.audit(null, 'startup.seed', { setting: 'global_allow_hosts', value: FEISHU_HOSTS });
  // Fail closed and say so: these commands stay in the database but every run is refused (D41).
  const interrupted = store.failInterruptedRuns();
  if (interrupted.length) { console.warn(new Date().toISOString(), 'interrupted runs marked failed', interrupted); store.audit(null, 'startup.interrupted_runs', { runs: interrupted }); }
  for (const u of store.listInvalidScripts(validateScript)) {
    console.warn(new Date().toISOString(), 'command cannot run', u);
    store.audit(null, 'startup.unrunnable', u);
  }
  const bot = new AmberBot(cfg, store, { client: opts.client, ws: opts.ws, timers: opts.timers });
  // Feishu user identity (D54): authorizations on Amber's own app; tests pass a fake Feishu OAuth.
  const larkOAuth = opts.larkOAuth ?? feishuOAuth(cfg.appId, cfg.appSecret);
  const larkUser = new LarkUserVault(store, cfg.configDir, larkOAuth, cfg.appId);
  bot.larkUser = larkUser;
  setLarkUser(larkUser, u => bot.remindLarkAuth(u), (u, s) => bot.remindLarkScopes(u, s));
  await bot.start();
  // Group rosters fetched ahead and kept fresh (every 30 minutes, within the hour a roster may be served stale).
  let warm: ReturnType<typeof setInterval> | undefined;
  if (opts.timers !== false) { void bot.warmRosters(); warm = setInterval(() => void bot.warmRosters(), 30 * 60_000); warm.unref?.(); }
  const hub = bot.hub;
  hub.llm = llm;
  if (llm) bot.assistant = new Assistant(store, llm);
  setExecutorHub(hub);
  const handleApi = apiHandler(bot.flow, bot.agent, () => bot.signer.jwks(), { webUrl: cfg.webBaseUrl }, hub, bot.pages, bot.triggers);
  const api = startApi(opts.apiPort, cfg.machines, handleApi);
  // Link-mode executors (D58): Amber connects to them and carries their requests to the same handlers as the API.
  const links = new ExecutorLinks(cfg.executorLinks ?? [], bot.signer, (path, h, raw, machine) => executorRequest(hub, path, h, raw, machine));
  links.start();
  // API links: amber-gateway services carrying outside callers' API requests to the same handler, under their policy.
  const apiLinks = new ApiLinks(cfg.apiLinks ?? [], bot.signer, handleApi, d => store.audit(null, 'gateway.request', d));
  apiLinks.start();
  const web = startWeb(opts.webPort, store, {
    isMember: (c, u) => bot.isMember(c, u),
    chatName: c => bot.chatName(c),
    nameOf: u => bot.nameOf(u),
    onLoginUsed: (m, at) => bot.onLoginUsed(m, at),
    feishuChatLink: `https://applink.feishu.cn/client/bot/open?appId=${cfg.appId}`,
    cityOf: u => bot.cityOf(u),
    signer: bot.signer,
    scheduler: bot.scheduler,
    origin: new URL(cfg.webBaseUrl).origin,
    retire: (id, actor, by, opts) => bot.retire(id, actor, by, opts),
    isAdmin: u => bot.isAdminPublic(u),
    hub: bot.hub,
    apps: bot.apps,
    botGroups: () => bot.botGroups(),
    isOrphan: c => bot.isOrphan(c),
    groupMembers: c => bot.groupMembers(c),
    resolveUser: e => bot.resolveUser(e),
    requestReassign: (id, to, admin) => bot.requestReassign(id, to, admin),
    requestClone: (id, to, from) => bot.requestClone(id, to, from),
    pages: bot.pages,
    flow: bot.flow,
    triggers: bot.triggers,
    trash: bot.trash,
    chatBots: c => bot.chatBots(c),
    pagesBaseUrl: cfg.pagesBaseUrl,
    larkUser,
    ...(cfg.feishuLogin ? { feishuLogin: larkOAuth } : {}),
    assistant: bot.assistant,
    llmModels: llm?.models,
  });
  if (cfg.pagesBaseUrl && cfg.pageScreenshotChrome) bot.pages.shoot = makePageShooter(cfg.pageScreenshotChrome, cfg.pagesBaseUrl, opts.webPort);
  const closeServer = (s: Server) => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); });
  return { bot, store, api, web, hub, handleApi, apiLinks, close: async () => { if (warm) clearInterval(warm); links.close(); apiLinks.close(); hub.close(); bot.triggers.close(); bot.trash.close(); await Promise.all([closeServer(api), closeServer(web)]); } };
}
