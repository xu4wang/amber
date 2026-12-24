import type { Store, CommandRow, ParamDef } from './db.ts';
import { computeSpecHash } from './db.ts';
import { serviceDef, serviceNames, validateScript, type Script, type ScriptInput } from './runner.ts';
import type { Signer } from './identity.ts';
import { redact, type SecretVault } from './secrets.ts';
import type { ExecutorHub, CallGrant } from './executors.ts';
import { newTicket, SERVICE_TOKEN_TTL_SEC } from './identity.ts';
import { getLimits, effectiveTimeoutMs, SLOTS, localEgress, getGlobalAllowHosts, FEISHU_HOSTS } from './limits.ts';
import { NeedsLarkAuth, type LarkUserVault } from './lark-user.ts';
import { emitEvent } from './events.ts';
import { quotaFor, learnQuota } from './quota.ts';

let HUB: ExecutorHub | undefined;
/** Where commands with script.env are sent (D50); set once at startup. */
export function setExecutorHub(h: ExecutorHub): void { HUB = h; }
export function executorHub(): ExecutorHub | undefined { return HUB; }

let WEB_URL = '';
/** The website, for "set it there" hints (#3); set once at startup. */
export function setWebUrl(u: string): void { WEB_URL = u; }

/** Parameters asked at each run, and configuration items (#3) set once on the website. */
export const runParams = (params: ParamDef[]): ParamDef[] => params.filter(p => p.scope !== 'config');
export const configParams = (params: ParamDef[]): ParamDef[] => params.filter(p => p.scope === 'config');

/** Where a command's secrets and configuration live: its chat and its line (#4), shared by its versions. */
export function lineOf(c: { chatId: string; name: string; line?: string }): { chatId: string; name: string } {
  return { chatId: c.chatId, name: c.line ?? c.name };
}

/** Stored configuration values of a command line. Callers read only the items the version declares. */
export function configValues(store: Store, c: { chatId: string; name: string; line?: string }): Record<string, string> {
  const l = lineOf(c);
  return Object.fromEntries(store.configRows(l.chatId, l.name).map(r => [r.name, r.value]));
}

/** Required configuration items with neither a value nor a default. */
export function missingConfig(store: Store, c: { chatId: string; name: string; line?: string; params: ParamDef[] }, values = configValues(store, c)): string[] {
  return configParams(c.params).filter(p => p.required && p.default === undefined && !(values[p.name] ?? '').trim()).map(p => p.label ?? p.name);
}

export function missingConfigMessage(missing: string[]): string {
  return `还没设置配置项：${missing.join('、')}。请应用创建人或管理员在网站${WEB_URL ? `（${WEB_URL}）` : ''}的应用页面设置`;
}

let VAULT: SecretVault | undefined;
/** The secret store used for runs (D48); set once at startup. */
export function setSecretVault(v: SecretVault): void { VAULT = v; }
/** Feishu user identity (D54). `onDead`: the person's authorization stopped working (the bot reminds them). */
let LARK_USER: { vault: LarkUserVault; onDead: (unionId: string) => void; onScopesMissing: (unionId: string, scopes: string[]) => void } | undefined;
/** `onScopesMissing`: the app has user scopes the person's authorization predates (the bot asks them to authorize again). */
/** A run used every call it declared for a service (not on trial runs): its owner is told (the bot, at most once a day per app). */
export function setLarkUser(v: LarkUserVault, onDead: (unionId: string) => void = () => {}, onScopesMissing: (unionId: string, scopes: string[]) => void = () => {}): void { LARK_USER = { vault: v, onDead, onScopesMissing }; }
export function larkUserVault(): LarkUserVault | undefined { return LARK_USER?.vault; }
export const LARK_AUTH_HINT = '私聊 Amber 发「授权飞书」';
export const LARK_CLI_MISSING = 'Amber 服务器上暂时找不到 lark-cli（可能正在升级），这次没有执行，请稍后再试；一直这样请联系 Amber 管理员';
/** Amber's own faults, not the app's or the person's: a schedule does not count them towards pausing. */
export const SERVER_FAULTS = new Set(['lark_cli_missing']);
export function secretVault(): SecretVault | undefined { return VAULT; }

/** Declared secret names that have no value yet (all of them when no vault is configured). */
export function missingSecrets(c: { chatId: string; name: string; line?: string; script: { secrets?: string[]; secretsOptional?: boolean } }): string[] {
  const names = c.script.secrets ?? [];
  if (!names.length || c.script.secretsOptional) return [];
  if (!VAULT) return names;
  return VAULT.info(lineOf(c), names).filter(i => !i.set).map(i => i.name);
}

/** After a command line ends (retired, or a draft dropped / rejected with nothing active left under that
 *  name), its secrets and configuration values go too, so a later, unrelated command with the same name cannot inherit them. */
export function dropOrphanSettings(store: Store, chatId: string, name: string, actor: string | null): void {   // name: the line
  if (store.lineTaken(chatId, name)) return;
  const c = store.deleteConfigOf(chatId, name);
  if (c) store.audit(actor, 'config.drop_all', { chatId, name, count: c });
  if (!VAULT) return;
  const n = VAULT.deleteAll({ chatId, name });
  if (n) store.audit(actor, 'secret.drop_all', { chatId, name, count: n });
}

export interface Caller {
  unionId: string;
  openId?: string;
  /** Chat the request came from (Feishu event / card context). */
  chatId: string;
  chatType: 'group' | 'p2p';
  channel: 'bot' | 'web' | 'agent' | 'schedule' | 'page';
  /** The page app the call came through (channel 'page'). */
  pageId?: string;
}

export class AmberError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

/**
 * Scope rules:
 * - local (default): only its creator sees and runs it (#4), and only in the chat it was created in (D11/D14);
 *   a p2p command is also visible in its owner's private chat with Amber (D12). Others get their own copy by
 *   installing it from Amber Store once it is listed. Admins can look at it and take it offline, not run it.
 * - global (D20): promoted by an admin; visible in every chat Amber is in.
 * When a local and a global command share a name, the local one wins in that chat.
 */
export function visibleCommands(store: Store, caller: Caller): CommandRow[] {
  const out: CommandRow[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  const add = (list: CommandRow[]) => {
    for (const c of list) {
      if (ids.has(c.id) || names.has(c.name)) continue;
      ids.add(c.id); names.add(c.name); out.push(c);
    }
  };
  add(store.listActiveByChat(caller.chatId).filter(c => !!caller.unionId && c.ownerUnionId === caller.unionId));
  if (caller.chatType === 'p2p') add(store.listActiveP2pByOwner(caller.unionId));
  add(store.listActiveGlobal());
  return out;
}

export function findVisible(store: Store, caller: Caller, idOrName: string): CommandRow {
  const c = visibleCommands(store, caller).find(x => x.id === idOrName || x.name === idOrName);
  // Out-of-scope and non-existent look the same to the caller.
  if (!c) throw new AmberError('not_found', `没有找到应用「${idOrName}」`);
  return c;
}

/** How a 开发版 is named wherever it is shown or its result is. */
export const DEV_MARK = '【开发版】';
export const shownName = (c: CommandRow): string => (c.status === 'active' ? '' : DEV_MARK) + c.name;

/** Whether `unionId` may run this 开发版: its creator alone, while the app is still theirs. */
export function devRunnable(store: Store, c: CommandRow, unionId: string): boolean {
  if (!(c.status === 'dev' || (c.status === 'pending' && c.devAt)) || !unionId || c.ownerUnionId !== unionId) return false;
  const live = store.activeByName(c.chatId, c.line);
  return !live || live.ownerUnionId === unionId;
}
/** A person's own 开发版 of an app. */
export function ownDev(store: Store, unionId: string, chatId: string, line: string): CommandRow | undefined {
  return store.devVersions(unionId).filter(c => c.chatId === chatId && c.line === line && devRunnable(store, c, unionId)).at(-1);
}
const devsHere = (store: Store, caller: Caller) => (caller.unionId ? store.devVersions(caller.unionId) : [])
  .filter(c => (c.scopeType === 'p2p' ? caller.chatType === 'p2p' : c.chatId === caller.chatId) && devRunnable(store, c, caller.unionId));
/** The caller's apps here that have only a 开发版. */
export function devOnly(store: Store, caller: Caller): CommandRow[] {
  return devsHere(store, caller).filter(c => !store.activeByName(c.chatId, c.line));
}
/** For running by hand: the live version, else the caller's own 开发版 — by name when the app has nothing live, by id always. */
export function findUsable(store: Store, caller: Caller, idOrName: string): CommandRow {
  try { return findVisible(store, caller, idOrName); } catch (e) {
    const c = devsHere(store, caller).find(x => x.id === idOrName) ?? devOnly(store, caller).find(x => x.name === idOrName);
    if (!c) throw e;
    return c;
  }
}

/** An app that runs in an executor environment (script.env) can never be global: that would let everyone run
 *  code in a bot's environment, with whatever data it can reach. Who may use an environment is #8. */
/** A self-use version (went live without review) is its creator's alone. */
export const SELF_USE_ONLY = '这个版本是「仅自己用」免审生效的，只有创建人本人能执行，也不能设为全局、上架、复制或转给别人。要给别人用，请让 agent 重新提交这个应用，认领时选「提交审核」';

/** Why an app cannot go live without review for its creator's own use: it would reach something its creator's agent
 *  cannot reach on its own. Empty = it may (self-use). `services` = the services allowed without review (config). */
export function selfUseBlockers(script: Script, services: string[], opts: { envProven?: boolean } = {}): string[] {
  const out: string[] = [];
  if (script.larkUser) out.push('以执行人的飞书身份运行（larkUser）');
  if (script.secrets?.length) out.push('使用密钥');
  if (script.network) out.push('访问外网');
  // An environment the agent proved it is inside (an exported botmux sandbox, see flow.ts envProvenFor) adds nothing.
  if (script.env && !opts.envProven) out.push('在执行端环境里运行（env）');
  const other = serviceNames(script).filter(n => !services.includes(n));
  if (other.length) out.push(`调用服务 ${other.join('、')}`);
  return out;
}

export const ENV_NOT_GLOBAL = '在执行端环境里运行的应用（写了 env）不能设为全局：那等于让所有人都能在这个环境里执行、访问它能访问的数据';

/** For managing (take offline, change scope): what the caller can run, and for an admin also anyone's
 *  command by id, or by name in this chat. Never for running. */
export function findManageable(store: Store, caller: Caller, idOrName: string, admin: boolean): CommandRow {
  try { return findVisible(store, caller, idOrName); } catch (e) {
    if (!admin) throw e;
    const active = store.listAll().filter(c => c.status === 'active');
    const c = active.find(x => x.id === idOrName) ?? active.find(x => x.name === idOrName && x.chatId === caller.chatId);
    if (!c) throw e;
    return c;
  }
}

export interface CallerFacts { city?: () => Promise<string | undefined>; signer?: Signer }

export async function validateArgs(params: ParamDef[], raw: Record<string, string | undefined>, facts: CallerFacts = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of params) {
    let v = (raw[p.name] ?? '').trim();
    if (!v && p.defaultFrom === 'caller.city' && facts.city) v = (await facts.city()) ?? '';
    if (!v && p.default !== undefined) v = p.default;
    if (!v) {
      if (p.required) throw new AmberError('invalid_args', `缺少参数「${p.label ?? p.name}」`);
      continue;
    }
    // Say what was received: a value that looks fine to the person (e.g. "66" from typing 6 after a default) shows up at once.
    const got = `（收到的是「${v.length > 40 ? v.slice(0, 40) + '…' : v}」）`;
    if (p.type === 'integer') {
      if (!/^-?\d+$/.test(v)) throw new AmberError('invalid_args', `参数「${p.label ?? p.name}」必须是整数${got}`);
      const n = Number(v);
      if (p.min !== undefined && n < p.min) throw new AmberError('invalid_args', `参数「${p.label ?? p.name}」不能小于 ${p.min}${got}`);
      if (p.max !== undefined && n > p.max) throw new AmberError('invalid_args', `参数「${p.label ?? p.name}」不能大于 ${p.max}${got}`);
    } else {
      if (p.maxLength !== undefined && v.length > p.maxLength) throw new AmberError('invalid_args', `参数「${p.label ?? p.name}」太长（最多 ${p.maxLength} 个字，收到 ${v.length} 个）`);
      if (p.pattern && !new RegExp(p.pattern, 'u').test(v)) throw new AmberError('invalid_args', `参数「${p.label ?? p.name}」格式不对${got}`);
    }
    out[p.name] = v;
  }
  return out;
}

export type Block = { kind: 'markdown'; text: string };
export interface RunOutcome { runId: string; ok: boolean; blocks: Block[]; markdown: string; error?: string; elapsedMs: number; args: Record<string, string>; envProven?: boolean; unreachable?: boolean;
  /** Failed because the script exited non-zero (not a timeout, a refusal or an unreachable executor). `failedOutput`:
   *  what it printed to stdout before that, secrets masked; empty from executors older than 12-11. Only schedules use these. */
  exitFailure?: boolean; failedOutput?: string }
/** `脚本退出码 …`, from Amber's own sandbox or (prefixed by Amber) an executor's. */
export const isExitFailure = (error: string | undefined): boolean => /^(执行端：)?脚本退出码 /.test(error ?? '');

export async function runCommand(store: Store, cmd: CommandRow, rawArgs: Record<string, string | undefined>, caller: Caller, facts: CallerFacts = {}, opts: { trial?: boolean; viaForm?: boolean; asPerson?: boolean; envProof?: string; dev?: boolean } = {}): Promise<RunOutcome> {
  if (opts.dev && cmd.status !== 'active') {
    // 开发版: not reviewed (or not published). Its creator, by hand; an agent's request only with the creator's click.
    if (!devRunnable(store, cmd, caller.unionId) || caller.channel === 'schedule' || (caller.channel === 'agent' && !opts.asPerson)) throw new AmberError('forbidden', '开发版只有创建人本人能手动执行');
  } else if (cmd.status !== 'active' && !(opts.trial && cmd.status === 'draft')) throw new AmberError('not_active', '应用未生效');
  if (computeSpecHash(cmd) !== cmd.specHash) throw new AmberError('spec_mismatch', '应用定义与审核通过的版本不一致，已拒绝执行');
  // The stored definition is re-validated with the same rules as a new draft, and only the validated
  // copy runs: unknown kinds, the old services list (D41), calls outside 1–MAX_SERVICE_CALLS, services
  // together with internet, unknown services … are all refused before any run record or token exists.
  let script;
  try { script = validateScript(cmd.script); } catch (e) { throw new AmberError('invalid_script', `应用定义不合规，已拒绝执行：${(e as Error).message}`); }
  // Belt and braces for ENV_NOT_GLOBAL: a global app with an environment runs for its creator only.
  if (cmd.global && script.env && caller.unionId !== cmd.ownerUnionId) throw new AmberError('forbidden', ENV_NOT_GLOBAL);
  // A self-use version runs for its creator only, however it is reached (global, a page, an agent, a schedule).
  if (cmd.selfApproved && caller.unionId !== cmd.ownerUnionId) throw new AmberError('forbidden', SELF_USE_ONLY);
  // confirm = true: only runnable from the confirmation form, never from a one-line shortcut (D30).
  if (cmd.options.confirm && !opts.trial && !opts.viaForm) throw new AmberError('needs_confirm', '这个应用需要在表单卡片上确认后执行');
  const args = await validateArgs(runParams(cmd.params), rawArgs, facts);
  // Configuration items (#3): the stored values, never the caller's. A trial run (the command is not live yet, so
  // nothing can be stored) takes them from the trial form instead.
  let config: Record<string, string> = {};
  if (configParams(cmd.params).length) {
    const stored = configValues(store, cmd);
    const raw = opts.trial ? { ...stored, ...Object.fromEntries(configParams(cmd.params).filter(p => (rawArgs[p.name] ?? '').trim()).map(p => [p.name, rawArgs[p.name]!])) } : stored;
    const missing = missingConfig(store, cmd, raw);
    if (missing.length) throw new AmberError('missing_config', opts.trial ? `试运行需要填写配置项：${missing.join('、')}` : missingConfigMessage(missing));
    config = await validateArgs(configParams(cmd.params), raw);
  }
  // Command secrets (D48): all declared names must be set before anything runs — unless the app says they may be
  // set in part (secretsOptional): then it gets those that are set.
  let secrets: Record<string, string> | undefined;
  if (script.secrets?.length) {
    if (!VAULT) throw new AmberError('no_vault', '密钥存储不可用');
    const names = script.secretsOptional ? VAULT.info(lineOf(cmd), script.secrets).filter(i => i.set).map(i => i.name) : script.secrets;
    const got = VAULT.values(lineOf(cmd), names);
    if ('missing' in got) throw new AmberError('missing_secret', `还没设置密钥：${got.missing.join('、')}。请应用创建人或管理员先设置（私聊 Amber 发「设置密钥 ${cmd.name}」，或在网站的应用页面设置）`);
    secrets = got.values;
  }
  const city = facts.city ? await facts.city() : undefined;
  // Run limits (admin, on the website): refused at once when its machine or this person is at the cap; the run
  // may take what the app asked for (or the default), never more than the maximum now in force.
  const limits = getLimits(store);
  const release = SLOTS.acquire(caller.unionId, script.env, limits);
  try {
    script = { ...script, timeoutMs: effectiveTimeoutMs(script.timeoutMs, limits) };
    // Feishu user identity (D54): the caller's own token, valid for the whole run, or no run at all. Only a person
    // can be a caller here; an agent run stands for nobody (docs/identity.md).
    let larkUser: ScriptInput['larkUser'];
    if (script.larkUser) {
      if (!LARK_USER) throw new AmberError('no_lark_user', '飞书用户身份服务不可用');
      // asPerson: an agent read (`amber read`) the person allowed on a card in their private chat with Amber, or allowed
      // that agent for a while; or an agent's `amber run` the person confirmed on its card — the click, not the agent,
      // says who it runs as.
      if ((caller.channel === 'agent' && !opts.asPerson) || !caller.unionId.startsWith('on_')) throw new AmberError('forbidden', '这个应用以执行人的飞书身份运行，只能由人执行（在飞书或网站上）');
      try {
        const t = await LARK_USER.vault.token(caller.unionId, script.timeoutMs ?? 0);
        const appId = LARK_USER.vault.appId;
        // Not found (being reinstalled, or not installed): an Amber fault, not the app's or the person's — the
        // script never starts, and a schedule does not count it towards pausing (scheduler.ts).
        const cli = LARK_USER.vault.larkCli();
        if (!cli) throw new AmberError('lark_cli_missing', LARK_CLI_MISSING);
        larkUser = { accessToken: t.token, appId, expiresAt: t.expiresAt, env: { LARKSUITE_CLI_USER_ACCESS_TOKEN: t.token, LARKSUITE_CLI_APP_ID: appId }, cli };
        // Scopes opened after this person authorized: the run goes ahead (most apps do not need them), the script is
        // told which ones are missing, and the person is reminded to authorize again.
        // Never holds a run up for long: the lookup gets 3 seconds, then the run goes ahead without it.
        const missing = await Promise.race([LARK_USER.vault.missingScopes(caller.unionId).catch(() => [] as string[]), new Promise<string[]>(res => setTimeout(() => res([]), 3000).unref())]);
        if (missing.length) { larkUser.missingScopes = missing; LARK_USER.onScopesMissing(caller.unionId, missing); }
      } catch (e) {
        if (e instanceof AmberError) throw e;
        if (e instanceof NeedsLarkAuth) {
          LARK_USER.onDead(caller.unionId);
          throw new AmberError('needs_lark_auth', `这个应用以执行人的飞书身份运行，${e.message}。请${LARK_AUTH_HINT}，授权一次后再执行`);
        }
        throw new AmberError('lark_user_unavailable', `取飞书授权失败，请稍后再试：${(e as Error).message}`);
      }
    }
    const started = Date.now();
    const runId = store.startRun({ commandId: cmd.id, specHash: cmd.specHash, channel: opts.trial ? `${caller.channel}.trial` : caller.channel, callerUnionId: caller.unionId, chatId: caller.chatId, args, ...(caller.pageId ? { pageId: caller.pageId } : {}) });
    // chatId: where it was run from. app*: where the app itself belongs (a group, or its owner's private chat), as of this run.
    store.audit(caller.unionId, 'run.start', { runId, commandId: cmd.id, name: cmd.name, channel: caller.channel, chatId: caller.chatId, ...(caller.pageId ? { pageId: caller.pageId } : {}), ...(cmd.status !== 'active' && opts.dev ? { dev: true } : {}),
      appScope: cmd.scopeType, appChatId: cmd.chatId, ...(cmd.scopeType === 'p2p' ? { appOwner: cmd.ownerUnionId } : {}), ...(cmd.global ? { appGlobal: true } : {}) });
    // The script gets one single-use ticket per declared call (D41), never a signed token and never the service's
    // address: its call goes to the run's relay port (ExecutorHub, relay-port.ts), and Amber signs the token for the
    // ticket right then, valid SERVICE_TOKEN_TTL_SEC — however long the run itself may take.
    const services: Record<string, { tokens: string[] }> = {};
    // How many calls this run gets: data services by Amber's own allowance for the app (quota.ts), others as declared.
    const quota: Record<string, number> = {};
    // Services see the documented channels only (docs/identity.md): a page call is a website call.
    const claim = caller.channel === 'page' ? 'web' : caller.channel;
    const channel = opts.trial ? `${claim}.trial` : claim;
    for (const [name, use] of Object.entries(script.services ?? {})) {
      if (!serviceDef(name) || !facts.signer) continue;
      quota[name] = quotaFor(store, cmd, name, use.calls);
      services[name] = { tokens: Array.from({ length: quota[name] }, newTicket) };
      store.audit(caller.unionId, 'identity.grant', { runId, service: name, count: quota[name] });
    }
    const signer = facts.signer;
    const used: Record<string, number> = {};
    const grant: CallGrant | undefined = signer && Object.keys(services).length ? {
      tickets: Object.fromEntries(Object.entries(services).map(([n, s]) => [n, s.tokens])),
      issue: (name, callIndex) => {
        const d = serviceDef(name)!;
        store.audit(caller.unionId, 'identity.issue', { runId, service: name, aud: d.audience, callIndex });
        used[name] = (used[name] ?? 0) + 1;
        return signer.issue({ aud: d.audience, sub: caller.unionId, cmd: cmd.id, rev: cmd.specHash, run: runId, chat: caller.chatId, channel, callIndex, callCount: quota[name], requires: script.services?.[name]?.requires, ttlSec: SERVICE_TOKEN_TTL_SEC });
      },
    } : undefined;
    if (larkUser) store.audit(caller.unionId, 'larkuser.issue', { runId, commandId: cmd.id, channel });
    const input = { params: { ...args, ...config }, caller: { unionId: caller.unionId, chatId: caller.chatId, channel: caller.channel, city }, runId, trial: !!opts.trial, ...(Object.keys(services).length ? { services } : {}), ...(secrets ? { secrets } : {}), ...(larkUser ? { larkUser } : {}) };
    // script.env (D50): on the executor that holds the data, never here. Without it: on Amber's own machine, as the same kind of job.
    const raw = !HUB ? { ok: false, content: '', error: '执行端服务不可用' }
      : script.env ? await HUB.run(script, { name: cmd.name, params: cmd.params, script: cmd.script, options: cmd.options }, cmd.specHash, input, { allowHosts: getGlobalAllowHosts(store), grant, ...(opts.trial && opts.envProof ? { envProof: opts.envProof } : {}) })
      // A run with a Feishu user token reaches Feishu and nothing else (D54), whatever Amber's own allow list says.
      : await HUB.runLocal(script, input, { egress: larkUser ? FEISHU_HOSTS : localEgress(store), grant });
    // A secret (or the user token) that ends up in the output or the error message is masked before it is stored or shown.
    const masked = { ...(secrets ?? {}), ...(larkUser ? { '': larkUser.accessToken } : {}) };
    const r = Object.keys(masked).length ? { ...raw, content: redact(raw.content, masked), ...(raw.error ? { error: redact(raw.error, masked) } : {}) } : raw;
    // The app ran out of calls or came close: its next run gets more (quota.ts). Nobody is told; the audit keeps it.
    if (!opts.trial) for (const n of Object.keys(services)) {
      const to = learnQuota(store, cmd, n, quota[n], used[n] ?? 0, r.ok);
      if (to) store.audit(caller.unionId, 'quota.raise', { runId, commandId: cmd.id, service: n, used: used[n] ?? 0, from: quota[n], to });
    }
    if (secrets) store.audit(caller.unionId, 'secret.use', { runId, commandId: cmd.id, names: Object.keys(secrets) });
    if (!r.ok) {
      store.finishRun(runId, 'failed', null, r.error ?? 'failed');
      store.audit(caller.unionId, 'run.failed', { runId, error: r.error });
      emitEvent('run.failed', { runId, commandId: cmd.id, name: cmd.line ?? cmd.name, appChatId: cmd.chatId, chatId: caller.chatId, chatType: caller.chatType, callerUnionId: caller.unionId, channel: opts.trial ? `${caller.channel}.trial` : caller.channel, error: (r.error ?? '').slice(0, 300) });
      const exitFailure = isExitFailure(r.error);
      return { runId, ok: false, blocks: [], markdown: '', error: r.error, elapsedMs: Date.now() - started, args, ...(r.unreachable ? { unreachable: true } : {}),
        ...(exitFailure ? { exitFailure, ...(r.content?.trim() ? { failedOutput: r.content.trim() } : {}) } : {}) };
    }
    const blocks: Block[] = [{ kind: 'markdown', text: r.content.trim() }];
    const markdown = blocks.map(b => b.text).join('\n\n');
    store.finishRun(runId, 'ok', markdown, null);
    store.audit(caller.unionId, 'run.ok', { runId });
    // A scheduled run that printed something: monitoring apps print only when something is wrong.
    if (caller.channel === 'schedule' && markdown) emitEvent('run.output', { runId, commandId: cmd.id, name: cmd.line ?? cmd.name, appChatId: cmd.chatId, chatId: caller.chatId, chatType: caller.chatType, callerUnionId: caller.unionId, channel: caller.channel });
    return { runId, ok: true, blocks, markdown, elapsedMs: Date.now() - started, args, ...(r.envProven ? { envProven: true } : {}) };
  } finally { release(); }
}
