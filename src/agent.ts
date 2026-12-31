// Agent-facing operations (D33). People talk to their own agent; the agent calls Amber through the
// `amber` CLI. The API cannot tell which person is behind an agent (access is by machine IP only),
// so it never acts as a person:
//   1. lookups (commands, schedules, results) — answered directly;
//   2. commands that need no identity (no services, no confirm) — run directly as "agent@machine";
//   3. anything else (needs a person's identity, confirm, schedules) — Amber posts a confirmation
//      card in the chat; whoever clicks it is the identity, taken from the Feishu event.
import { randomUUID } from 'node:crypto';
import type { Store, CommandRow, RequestRow, RequestKind, ScopeType } from './db.ts';
import type { Caller, Block } from './engine.ts';
import { ENV_NOT_GLOBAL, SELF_USE_ONLY, visibleCommands, findVisible, findManageable, findUsable, devOnly, ownDev, devRunnable, shownName, runCommand, validateArgs, AmberError, missingSecrets, secretVault, lineOf, runParams, configParams, configValues, missingConfig, missingConfigMessage } from './engine.ts';
import type { Signer } from './identity.ts';
import { checkPublicKey, seal, READ_INFO, type SealedBox } from './secret-box.ts';
import { requestCard, agentReadDoneCard, runningCard, resultCard, errorCard, closedCard, person, sanitizeMarkdown, type Mentions } from './cards.ts';
import { parseRule, validateRule, nextRun, describeRule, formatAt, defaultTz } from './schedule-rule.ts';
import { canSchedule } from './db.ts';
import type { Scheduler } from './scheduler.ts';
import { MAX_PER_CHAT, NOT_SCHEDULABLE } from './scheduler.ts';

function log(...a: unknown[]): void { console.log(new Date().toISOString(), ...a); }

export interface Deps {
  send(to: { chatId?: string; unionId?: string; openId?: string; replyTo?: string; inThread?: boolean }, card: object): Promise<string | undefined>;
  patch(messageId: string, card: object): Promise<void>;
  resolveUser(email: string): Promise<{ unionId: string; openId?: string } | undefined>;
  cityOf(unionId: string): Promise<string | undefined>;
  isAdmin(unionId: string): boolean;
  /** undefined = cannot tell (missing permission). */
  isMember(chatId: string, unionId: string): Promise<boolean | undefined>;
  signer: Signer;
  /** Take a command offline (checks creator/admin, pauses its schedules). */
  retire(cmdId: string, actor: { unionId: string }, byLabel: string): Promise<{ name: string; schedules: number }>;
  /** How many published pages call this app: it cannot go offline before them. */
  pagesUsing?(c: CommandRow): number;
  nameOf(unionId: string): Promise<string | undefined>;
  /** Group members a real run's result may @ (#1); undefined in private chats, without `@` in the output, or when unknown. */
  mentionsFor(chatId: string, chatType: ScopeType, blocks: Block[]): Promise<Mentions | undefined>;
  /** Private message to every Amber admin. */
  notifyAdmins?(card: object): Promise<void>;
  /** A group's name, for telling someone where a result came from. */
  chatName?(chatId: string): Promise<string | undefined>;
  /** The groups Amber is in; `external`: it has people from outside the company. */
  botGroups?(): Promise<{ chatId: string; name: string; external?: boolean }[]>;
}

/** What the agent says about where it is. Nothing here is trusted as identity. */
export interface AgentContext {
  chatId: string;
  chatType: ScopeType;
  /** Email of the person the agent is working for: picks p2p commands and who may click. Not an identity. */
  user?: string;
  /** Message to reply under (a thread root), so cards land in the topic. */
  replyTo?: string;
  inThread?: boolean;
  /** Free-form agent name, shown after the machine name. */
  label?: string;
}

/** The gateway client a request came through (machine "gw:<link>:<client>", api-link.ts), or undefined. */
export function gatewayClient(machine: string): string | undefined {
  return /^gw:[^:]+:([a-z0-9][a-z0-9-]*)$/.exec(machine)?.[1];
}

interface Ctx { chatId: string; chatType: ScopeType; user?: { unionId: string; openId?: string; email: string }; replyTo?: string; inThread: boolean; requestedBy: string; machine: string }

const REQUEST_TTL_MS = 24 * 3600_000;
/** Reading a secret: the card is good for 10 minutes, and the sealed value waits 10 minutes to be fetched. */
const SECRET_READ_TTL_MS = 10 * 60_000;
const REQUESTS_PER_CHAT_10MIN = 10;
/** `amber read`: the card is good for 10 minutes, and so is the sealed result once it is ready. */
const AGENT_READ_TTL_MS = 10 * 60_000;
/** 「允许一段时间」: the same agent session (machine, name, chat, session id) may read with the same app without asking
 *  again, for as long as the person picked on the card. */
export const AGENT_READ_GRANT_HOURS = ['0.5', '2', '8', '24'];
export const AGENT_READ_GRANT_DEFAULT = '2';
const AGENT_READS_PER_USER_10MIN = 30;

interface ReadGrant { id: string; unionId: string; commandId: string; machine: string; label: string; chatId: string; session: string; until: number }

export function needsPerson(c: CommandRow): boolean {
  // Commands with secrets (D48) always need a person: an agent alone never gets to use them. Nor does a command that
  // runs as the person's own Feishu identity (larkUser): whoever clicks the card is who it runs as.
  return c.options.confirm || Object.keys(c.script.services ?? {}).length > 0 || !!c.script.secrets?.length || !!c.script.larkUser;
}

/** Checks the given arguments before asking a person; values taken from the clicker (city) are filled in later. */
async function precheck(store: Store, cmd: CommandRow, args: Record<string, string>): Promise<void> {
  await validateArgs(runParams(cmd.params).map(p => (p.defaultFrom ? { ...p, required: false } : p)), args);
  const unset = missingConfig(store, cmd);
  if (unset.length) throw new AmberError('missing_config', missingConfigMessage(unset));
  const missing = missingSecrets(cmd);
  if (missing.length) throw new AmberError('missing_secret', `还没设置密钥：${missing.join('、')}。请应用创建人或管理员先私聊 Amber 发「设置密钥 ${cmd.name}」`);
}

export class AgentGate {
  private store: Store;
  private deps: Deps;
  scheduler!: Scheduler;

  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }

  async context(raw: AgentContext, machine: string): Promise<Ctx> {
    if (!raw || !/^oc_[A-Za-z0-9]+$/.test(String(raw.chatId ?? ''))) throw new AmberError('bad_chat', 'chatId 格式不对（botmux 里是 $BOTMUX_CHAT_ID）');
    if (raw.chatType !== 'group' && raw.chatType !== 'p2p') throw new AmberError('bad_chat', 'chatType 只能是 group 或 p2p');
    let user: Ctx['user'];
    if (raw.user) {
      const email = String(raw.user).trim();
      const u = await this.deps.resolveUser(email);
      if (!u) throw new AmberError('user_unresolved', `找不到用户 ${email}`);
      user = { ...u, email };
    }
    if (raw.chatType === 'p2p' && !user) throw new AmberError('user_required', '私聊里需要用 --user 指明是谁（email）');
    const replyTo = raw.replyTo && /^om_[A-Za-z0-9]+$/.test(raw.replyTo) ? raw.replyTo : undefined;
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 40) : '';
    // The label is free text from the caller; through a gateway the trusted client name goes in front of it, so a card
    // never lets an outside caller pass for an agent inside the company.
    const gw = gatewayClient(machine);
    const requestedBy = (gw ? `外网·${gw}｜` : '') + (label || '你的 agent');
    return { chatId: raw.chatId, chatType: raw.chatType, user, replyTo, inThread: !!(replyTo && raw.inThread), machine, requestedBy };
  }

  /** An app this chat can use, as triggers name it: its line (what events carry as the name) and where it belongs
   *  (for a global app, not this chat). Undefined when this chat cannot use it. */
  appFor(ctx: Ctx, name: string): { app: string; chatId: string } | undefined {
    try { const c = findVisible(this.store, this.viewer(ctx), name); return { app: c.line ?? c.name, chatId: c.chatId }; } catch { return undefined; }
  }

  private viewer(ctx: Ctx): Caller {
    return { unionId: ctx.user?.unionId ?? '', chatId: ctx.chatId, chatType: ctx.chatType, channel: 'agent' };
  }

  private describe(c: CommandRow): object {
    return {
      id: c.id, name: c.name, description: c.description, global: c.global,
      params: runParams(c.params).map(p => ({ name: p.name, label: p.label, type: p.type, required: !!p.required, default: p.default, defaultFrom: p.defaultFrom, min: p.min, max: p.max, maxLength: p.maxLength, pattern: p.pattern })),
      // schedulable: for command lines from before 12-30, which still read it.
      options: { ...c.options, schedulable: canSchedule(c.options) },
      // How `amber run` will behave for this command.
      run: needsPerson(c) || c.status !== 'active' ? 'confirm_card' : 'direct',
      // Not published: only its creator can run it, by hand.
      ...(c.status !== 'active' ? { dev: true } : {}),
      // Names only; values are never exposed through the agent interface (D48).
      ...(c.script.secrets?.length ? { secrets: c.script.secrets, secretsMissing: missingSecrets(c) } : {}),
      // Configuration items (#3): set once on the website, not passed by the agent. Values are not secret.
      ...(configParams(c.params).length ? { config: (v => configParams(c.params).map(p => ({ name: p.name, label: p.label, value: v[p.name] ?? null, default: p.default })))(configValues(this.store, c)), configMissing: missingConfig(this.store, c) } : {}),
      ...(c.script.env ? { env: c.script.env } : {}),
    };
  }

  list(ctx: Ctx): object[] {
    const v = this.viewer(ctx);
    return [...visibleCommands(this.store, v), ...devOnly(this.store, v)].map(c => this.describe(c));
  }

  show(ctx: Ctx, name: string): object {
    return this.describe(findUsable(this.store, this.viewer(ctx), name));
  }

  /** Tier 2 runs directly; tier 3 posts a confirmation card and returns the request. */
  async run(ctx: Ctx, name: string, args: Record<string, string>, dev = false): Promise<object> {
    let cmd = findUsable(this.store, this.viewer(ctx), name);
    if (dev && cmd.status === 'active') {
      const d = ctx.user && ownDev(this.store, ctx.user.unionId, cmd.chatId, cmd.line);
      if (!d) throw new AmberError('not_found', `「${cmd.name}」没有开发版`);
      cmd = d;
    }
    const cleanArgs = this.cleanArgs(args);
    // A 开发版 always asks its creator.
    if (!needsPerson(cmd) && cmd.status === 'active') {
      const caller: Caller = { unionId: `agent:${ctx.machine}`, chatId: ctx.chatId, chatType: ctx.chatType, channel: 'agent' };
      // The claimed user only fills "default to the caller's city"; it grants nothing.
      const r = await runCommand(this.store, cmd, cleanArgs, caller, { city: ctx.user ? () => this.deps.cityOf(ctx.user!.unionId) : undefined, signer: this.deps.signer });
      this.store.audit(null, 'agent.run', { runId: r.runId, command: cmd.id, requestedBy: ctx.requestedBy, machine: ctx.machine, claimedUser: ctx.user?.email ?? null });
      return { mode: 'direct', runId: r.runId, status: r.ok ? 'ok' : 'failed', markdown: r.markdown, error: r.error, elapsedMs: r.elapsedMs };
    }
    // Check the arguments now, so the person is not asked to confirm something that cannot run.
    await precheck(this.store, cmd, cleanArgs);
    const req = await this.post(ctx, 'run', cmd, cleanArgs, {});
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', message: `已在飞书发出确认卡片，等${ctx.user ? ` ${ctx.user.email} ` : '群里有人'}点「执行」。用 amber wait ${req.id} 查看是否完成；结果只显示在飞书卡片上，不返回给 agent。` };
  }

  async scheduleAdd(ctx: Ctx, name: string, args: Record<string, string>, at: string, tz?: string): Promise<object> {
    const cmd = findUsable(this.store, this.viewer(ctx), name);
    if (cmd.status !== 'active') throw new AmberError('not_active', `「${cmd.name}」还是开发版，提交审核通过后才能定时执行`);
    if (!canSchedule(cmd.options)) throw new AmberError('not_schedulable', `「${cmd.name}」${NOT_SCHEDULABLE}`);
    if (this.store.schedulesInChat(ctx.chatId).length >= MAX_PER_CHAT) throw new AmberError('too_many', `这里已有 ${MAX_PER_CHAT} 个定时任务`);
    const rule = parseRule(String(at ?? ''), tz || defaultTz());
    const cleanArgs = this.cleanArgs(args);
    await precheck(this.store, cmd, cleanArgs);
    const req = await this.post(ctx, 'schedule', cmd, cleanArgs, { rule });
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', rule: describeRule(rule), firstRun: formatAt(nextRun(rule, Date.now()), rule.tz), message: `已在飞书发出确认卡片，点「创建定时任务」后生效。用 amber wait ${req.id} 查看结果。` };
  }

  schedules(ctx: Ctx): object[] {
    const rows = ctx.chatType === 'p2p' && ctx.user
      ? [...this.store.schedulesInChat(ctx.chatId), ...this.store.schedulesByCreator(ctx.user.unionId).filter(s => s.chatType === 'p2p' && s.chatId !== ctx.chatId)]
      : this.store.schedulesInChat(ctx.chatId);
    // Only the named person's own schedules (#4).
    return rows.filter(s => !!ctx.user && s.creatorUnionId === ctx.user.unionId).map(s => {
      const v = this.scheduler.view(s);
      return { id: v.id, command: v.command, rule: v.ruleText, status: v.status, pauseReason: v.pauseReason, nextRun: v.status === 'active' ? v.nextText : null, last: v.lastText, args: v.args };
    });
  }

  private scheduleInCtx(ctx: Ctx, id: string) {
    const s = this.store.getSchedule(id);
    if (!s || !(s.chatId === ctx.chatId || (ctx.chatType === 'p2p' && s.chatType === 'p2p' && ctx.user?.unionId === s.creatorUnionId))) throw new AmberError('not_found', `这里没有定时任务 ${id}`);
    // Only the named person's own schedules, or any for an admin (#4).
    if (!ctx.user || (ctx.user.unionId !== s.creatorUnionId && !this.deps.isAdmin(ctx.user.unionId))) throw new AmberError('not_found', `这里没有定时任务 ${id}`);
    return s;
  }

  /** Pausing only ever stops something, so the agent may do it directly (for the creator or an admin). */
  schedulePause(ctx: Ctx, id: string): object {
    const s = this.scheduleInCtx(ctx, id);
    this.scheduler.pauseBy(s, `agent:${ctx.machine}`, `由 ${ctx.requestedBy} 暂停`);
    return { id: s.id, status: 'paused' };
  }

  /** Resume and delete change what runs under someone's name: the creator (or an admin) must click. */
  async scheduleChange(ctx: Ctx, id: string, kind: 'schedule_resume' | 'schedule_delete'): Promise<object> {
    const s = this.scheduleInCtx(ctx, id);
    const cmd = this.store.getCommand(s.commandId);
    if (!cmd) throw new AmberError('not_found', '应用不存在');
    const req = await this.post({ ...ctx, user: undefined }, kind, cmd, s.args, { rule: s.rule, scheduleId: s.id, target: s.creatorUnionId, targetOpenId: s.creatorOpenId ?? undefined, toCreatorDm: s.chatType === 'p2p' });
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', message: '已发出确认卡片，需要定时任务的创建人（或管理员）点确认。' };
  }

  /**
   * Take a command offline, or change its scope (global / local). These change what everyone can run,
   * so — like schedule resume/delete — a person with the right (creator or admin for retire; admin for
   * scope) must click Amber's card. When the agent names the person, the permission is checked now, so
   * nobody is asked to confirm something they cannot do (D44).
   */
  async commandChange(ctx: Ctx, name: string, kind: 'retire' | 'scope_global' | 'scope_local'): Promise<object> {
    const cmd = findManageable(this.store, this.viewer(ctx), name, !!ctx.user && this.deps.isAdmin(ctx.user.unionId));
    if (ctx.user) {
      const allowed = kind === 'retire'
        ? cmd.ownerUnionId === ctx.user.unionId || this.deps.isAdmin(ctx.user.unionId)
        : this.deps.isAdmin(ctx.user.unionId);
      if (!allowed) throw new AmberError('forbidden', kind === 'retire' ? '只有应用的创建人或管理员可以下线' : '只有管理员可以修改应用的执行范围');
    }
    if (kind === 'scope_global' && cmd.script.env) throw new AmberError('env_not_global', ENV_NOT_GLOBAL);
    if (kind === 'scope_global' && cmd.selfApproved) throw new AmberError('self_use', SELF_USE_ONLY);
    if (kind === 'scope_global' && cmd.global) throw new AmberError('not_needed', `「${cmd.name}」已经是全局应用`);
    if (kind === 'scope_local' && !cmd.global) throw new AmberError('not_needed', `「${cmd.name}」本来就只在创建处可用`);
    if (kind === 'scope_global' && this.store.listActiveGlobal().some(g => g.name === cmd.name && g.id !== cmd.id)) throw new AmberError('conflict', `已经有一个全局应用叫「${cmd.name}」，不能重名`);
    const using = kind === 'retire' ? this.deps.pagesUsing?.(cmd) ?? 0 : 0;
    if (using) throw new AmberError('in_use', `不能下线「${cmd.name}」：有 ${using} 个页面还在使用它。请先删除这些页面，或让页面不再使用它。是哪些页面，创建人可以在网站的「应用信息」里看`);
    const schedules = kind === 'retire' ? this.store.schedulesOfCommand(cmd.id).length : 0;
    const req = await this.post(ctx, kind, cmd, {}, { schedules });
    const who = kind === 'retire' ? '应用的创建人（或管理员）' : '管理员';
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', message: `已发出确认卡片，需要${ctx.user ? ` ${ctx.user.email}（须是${who}）` : who}点确认。用 amber wait ${req.id} 查看结果。` };
  }

  /** Sealed secret values waiting for the machine that asked: in memory only, handed out once. */
  private sealed = new Map<string, { machine: string; box: SealedBox; at: number }>();

  /**
   * `amber secret get`: read one secret of an app, for the agent to save on its machine. Only the app's creator
   * can allow it, on a card in their private chat with Amber, each time. The value is sealed to the public key
   * the asking client made for this request and fetched once by the same machine (secretFetch).
   */
  async secretRead(ctx: Ctx, command: string, secret: string, publicKey: unknown): Promise<object> {
    if (!ctx.user) throw new AmberError('user_required', '读取密钥要用 --user 写应用创建人的邮箱：确认卡发给他');
    let pub: string;
    try { pub = checkPublicKey(publicKey); } catch (e) { throw new AmberError('bad_request', (e as Error).message); }
    const name = String(secret ?? '').trim();
    // The creator's apps: those usable here, and their private-chat ones (a vault is usually installed there).
    const seen = new Map<string, CommandRow>();
    for (const c of [...visibleCommands(this.store, this.viewer(ctx)), ...this.store.listActiveP2pByOwner(ctx.user.unionId)]) seen.set(c.id, c);
    const matches = [...seen.values()].filter(c => c.id === command || c.name === command);
    if (!matches.length) throw new AmberError('not_found', `没有找到 ${ctx.user.email} 的应用「${command}」`);
    if (matches.length > 1) throw new AmberError('ambiguous', `有 ${matches.length} 个叫「${command}」的应用，请改用应用 id：${matches.map(c => c.id).join('、')}`);
    const cmd = matches[0];
    if (cmd.ownerUnionId !== ctx.user.unionId) throw new AmberError('forbidden', '只有应用的创建人可以允许读取它的密钥：--user 要写创建人');
    if (!(cmd.script.secrets ?? []).includes(name)) throw new AmberError('not_found', `应用「${cmd.name}」没有声明密钥 ${name}${cmd.script.secrets?.length ? `（有：${cmd.script.secrets.join('、')}）` : ''}`);
    if (!secretVault()?.info(lineOf(cmd), [name])[0]?.set) throw new AmberError('secret_missing', `应用「${cmd.name}」的密钥 ${name} 还没有设置`);
    const req = await this.post(ctx, 'secret_read', cmd, { secret: name, publicKey: pub, machine: ctx.machine }, { target: ctx.user.unionId, targetOpenId: ctx.user.openId, toCreatorDm: true });
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', message: `已私聊 ${ctx.user.email} 发出确认卡，对方允许后取回（10 分钟内有效）。` };
  }

  /** The sealed value of an allowed secret read, once, to the machine that asked. */
  secretFetch(ctx: { machine: string }, requestId: string): SealedBox {
    const s = this.sealed.get(requestId);
    if (!s || s.machine !== ctx.machine) throw new AmberError('not_found', '没有可取的密钥（还没允许、已经取过、过期，或不是这台机器发起的）');
    this.sealed.delete(requestId);
    if (Date.now() - s.at > SECRET_READ_TTL_MS) throw new AmberError('expired', '已经过了 10 分钟，请重新发起');
    this.store.audit(null, 'secret.read_fetched', { request: requestId, machine: ctx.machine });
    return s.box;
  }

  private async onSecretReadClick(ok: boolean, req: RequestRow, clicker: Caller): Promise<object> {
    const cmd = this.store.getCommand(req.commandId ?? '');
    if (!cmd) throw new AmberError('not_found', '应用不存在');
    if (req.targetUnionId !== clicker.unionId || cmd.ownerUnionId !== clicker.unionId) throw new AmberError('forbidden', '只有应用的创建人可以确认');
    const actor = clicker.unionId;
    if (Date.now() - req.createdAt > SECRET_READ_TTL_MS) {
      this.store.transitionRequest(req.id, 'awaiting', 'expired');
      return closedCard('请求已过期', 'grey', '这个读取请求已超过 10 分钟，请让 agent 重新发起。');
    }
    if (!ok) {
      if (!this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
      this.store.audit(actor, 'request.cancel', { id: req.id });
      return closedCard('已拒绝', 'grey', `${person(clicker.openId)} 拒绝了读取密钥（${req.id}）。`);
    }
    if (cmd.status !== 'active') throw new AmberError('not_found', '应用已下线');
    const name = req.args.secret ?? '';
    const got = secretVault()?.values(lineOf(cmd), [name]);
    if (!got || !('values' in got)) throw new AmberError('secret_missing', `密钥 ${name} 已经不在了`);
    if (!this.store.transitionRequest(req.id, 'awaiting', 'done', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
    this.sealed.set(req.id, { machine: req.args.machine ?? '', box: seal(req.args.publicKey ?? '', Buffer.from(got.values[name], 'utf8')), at: Date.now() });
    for (const [id, s] of this.sealed) if (Date.now() - s.at > SECRET_READ_TTL_MS) this.sealed.delete(id);
    this.store.audit(actor, 'secret.read', { request: req.id, command: cmd.id, name: cmd.name, secret: name, machine: req.args.machine ?? null, requestedBy: req.requestedBy });
    return closedCard('已允许读取', 'green', `${person(clicker.openId)} 允许读取「${sanitizeMarkdown(cmd.name, 40)}」的密钥 **${sanitizeMarkdown(name, 40)}**。值已加密交给机器 ${sanitizeMarkdown(req.args.machine ?? '?', 60)} 上发起请求的命令行，10 分钟内取一次有效。`);
  }

  /** Sealed `amber read` results waiting for the machine that asked: in memory only, handed out once. */
  private readBoxes = new Map<string, { machine: string; box: SealedBox; at: number }>();
  /** 「允许 2 小时」 grants. In memory only: a restart ends them all (the safe direction). */
  private grants = new Map<string, ReadGrant>();
  private readTimes = new Map<string, number[]>();

  /**
   * `amber read`: run an app that declares toAgent as the person the agent works for, and hand the output to that
   * agent — sealed to a key pair the asking client made for this request, fetched once by the same machine. The person
   * allows it on a card in their private chat with Amber, once or for this agent for 2 hours. Only from the person's
   * private chat with the agent: in a group the data would be in front of everyone there.
   */
  async agentRead(ctx: Ctx, command: string, args: Record<string, string>, publicKey: unknown, sessionId?: unknown): Promise<object> {
    // The agent's own session (Claude Code: $CLAUDE_CODE_SESSION_ID, Codex: $CODEX_THREAD_ID): a grant covers that session only. Self-reported, like the name.
    const session = typeof sessionId === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(sessionId.trim()) ? sessionId.trim() : '';
    if (!ctx.user) throw new AmberError('user_required', '读取要用 --user 写数据主人的邮箱：以他的身份执行，确认卡发给他');
    if (ctx.chatType !== 'p2p') throw new AmberError('forbidden', '个人数据只能在本人和机器人的私聊里读取：在群里读出来，群里的人都能看到');
    let pub: string;
    try { pub = checkPublicKey(publicKey); } catch (e) { throw new AmberError('bad_request', (e as Error).message); }
    const cmd = findVisible(this.store, this.viewer(ctx), command);
    if (!cmd.script.toAgent) throw new AmberError('forbidden', `「${cmd.name}」没有声明结果可以交给 agent（script.toAgent），不能用 amber read；用 amber run（结果只显示在飞书卡片上）`);
    const cleanArgs = this.cleanArgs(args);
    await precheck(this.store, cmd, cleanArgs);
    const now = Date.now();
    const times = (this.readTimes.get(ctx.user.unionId) ?? []).filter(t => now - t < 10 * 60_000);
    if (times.length >= AGENT_READS_PER_USER_10MIN) throw new AmberError('rate_limited', `10 分钟内最多读取 ${AGENT_READS_PER_USER_10MIN} 次，请稍后再试`);
    times.push(now); this.readTimes.set(ctx.user.unionId, times);
    const extra = { args: JSON.stringify(cleanArgs), publicKey: pub, machine: ctx.machine, session };
    const grant = this.findGrant(ctx.user.unionId, cmd.id, ctx.machine, ctx.requestedBy, ctx.chatId, session);
    if (grant) {
      const req = this.store.insertRequest({
        kind: 'agent_read', commandId: cmd.id, specHash: cmd.specHash, chatId: ctx.chatId, chatType: ctx.chatType, targetUnionId: ctx.user.unionId,
        args: extra, rule: null, scheduleId: null, requestedBy: ctx.requestedBy, replyTo: null, inThread: false, machine: ctx.machine,
      });
      this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: ctx.user.unionId });
      this.store.audit(ctx.user.unionId, 'agentread.granted', { request: req.id, grant: grant.id, command: cmd.id, name: cmd.name, machine: ctx.machine, requestedBy: ctx.requestedBy });
      this.startRead(req, cmd, ctx.user.unionId);
      return { mode: 'granted', requestId: req.id, status: 'running', message: `${ctx.user.email} 已允许这个 agent 读取（到 ${formatAt(grant.until, defaultTz())}），正在执行。` };
    }
    const req = await this.post(ctx, 'agent_read', cmd, extra, { target: ctx.user.unionId, targetOpenId: ctx.user.openId, toCreatorDm: true });
    return { mode: 'confirm_card', requestId: req.id, status: 'awaiting', message: `已私聊 ${ctx.user.email} 发出确认卡，对方允许后执行并取回结果（10 分钟内有效）。` };
  }

  private findGrant(unionId: string, commandId: string, machine: string, label: string, chatId: string, session: string): ReadGrant | undefined {
    const now = Date.now();
    for (const [id, g] of this.grants) {
      if (g.until <= now) { this.grants.delete(id); continue; }
      if (g.unionId === unionId && g.commandId === commandId && g.machine === machine && g.label === label && g.chatId === chatId && g.session === session) return g;
    }
    return undefined;
  }

  /** Runs an allowed read as the person, in the background, and seals the outcome for the machine that asked. */
  private startRead(req: RequestRow, cmd: CommandRow, unionId: string): void {
    let args: Record<string, string> = {};
    try { args = JSON.parse(req.args.args ?? '{}'); } catch { /* checked when the request was made */ }
    const caller: Caller = { unionId, chatId: req.chatId, chatType: req.chatType, channel: 'agent' };
    setTimeout(async () => {
      let payload: object;
      try {
        findVisible(this.store, caller, cmd.id);
        const r = await runCommand(this.store, cmd, args, caller, { city: () => this.deps.cityOf(unionId), signer: this.deps.signer }, { viaForm: true, asPerson: true });
        payload = r.ok ? { ok: true, markdown: r.markdown, runId: r.runId } : { ok: false, error: r.error ?? 'failed', runId: r.runId };
        this.store.audit(unionId, 'agentread.run', { request: req.id, runId: r.runId, ok: r.ok, command: cmd.id, machine: req.args.machine ?? null, requestedBy: req.requestedBy, bytes: r.markdown.length });
        this.readBoxes.set(req.id, { machine: req.args.machine ?? '', box: seal(req.args.publicKey ?? '', Buffer.from(JSON.stringify(payload), 'utf8'), READ_INFO), at: Date.now() });
        for (const [id, b] of this.readBoxes) if (Date.now() - b.at > AGENT_READ_TTL_MS) this.readBoxes.delete(id);
        this.store.transitionRequest(req.id, 'running', 'done', { runId: r.runId });
      } catch (e) {
        // Reasons only (no data): not authorized on Feishu, app offline, at the run limit …
        this.store.transitionRequest(req.id, 'running', 'failed', { error: e instanceof AmberError ? e.message : `出错了：${(e as Error).message}` });
      }
    }, 10);
  }

  /** The sealed result of an `amber read`, once, to the machine that asked. */
  readFetch(ctx: { machine: string }, requestId: string): SealedBox {
    const s = this.readBoxes.get(requestId);
    if (!s || s.machine !== ctx.machine) throw new AmberError('not_found', '没有可取的结果（还没完成、已经取过、过期，或不是这台机器发起的）');
    this.readBoxes.delete(requestId);
    if (Date.now() - s.at > AGENT_READ_TTL_MS) throw new AmberError('expired', '结果已经放了超过 10 分钟，请重新发起');
    this.store.audit(null, 'agentread.fetched', { request: requestId, machine: ctx.machine });
    return s.box;
  }

  private async onAgentReadClick(ok: boolean, req: RequestRow, clicker: Caller, hours?: string): Promise<object> {
    if (req.targetUnionId !== clicker.unionId) throw new AmberError('forbidden', '只有被读取数据的本人可以确认');
    const actor = clicker.unionId;
    if (Date.now() - req.createdAt > AGENT_READ_TTL_MS) {
      this.store.transitionRequest(req.id, 'awaiting', 'expired');
      return closedCard('请求已过期', 'grey', '这个读取请求已超过 10 分钟，请让 agent 重新发起。');
    }
    if (!ok) {
      if (!this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
      this.store.audit(actor, 'request.cancel', { id: req.id });
      return closedCard('已拒绝', 'grey', `${person(clicker.openId)} 拒绝了这次读取（${req.id}），没有执行。`);
    }
    const cmd = this.store.getCommand(req.commandId ?? '');
    if (!cmd || cmd.status !== 'active' || cmd.specHash !== req.specHash) {
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: 'command_changed' });
      return closedCard('没有执行', 'grey', '应用在请求之后已下线或换了新版本，请让 agent 重新发起。');
    }
    if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
    let grant: ReadGrant | undefined;
    if (hours !== undefined) {
      const h = AGENT_READ_GRANT_HOURS.includes(hours) ? Number(hours) : Number(AGENT_READ_GRANT_DEFAULT);
      grant = { id: randomUUID().slice(0, 8), unionId: actor, commandId: cmd.id, machine: req.args.machine ?? '', label: req.requestedBy, chatId: req.chatId, session: req.args.session ?? '', until: Date.now() + h * 3600_000 };
      this.grants.set(grant.id, grant);
      this.store.audit(actor, 'agentread.grant', { grant: grant.id, request: req.id, command: cmd.id, name: cmd.name, machine: grant.machine, requestedBy: grant.label, chatId: grant.chatId, session: grant.session || null, until: grant.until });
    }
    this.store.audit(actor, 'agentread.allow', { request: req.id, command: cmd.id, name: cmd.name, machine: req.args.machine ?? null, requestedBy: req.requestedBy });
    this.startRead(req, cmd, actor);
    return agentReadDoneCard({ name: cmd.name, clickerOpenId: clicker.openId, machine: req.args.machine ?? '?', requestedBy: req.requestedBy, reqId: req.id, grant: grant ? { id: grant.id, until: grant.until, session: grant.session } : undefined });
  }

  /** The person ends a 「允许 2 小时」 early, from the button on that card. */
  revokeGrant(id: string, clicker: Caller): object {
    const g = this.grants.get(id);
    if (g && g.unionId !== clicker.unionId) throw new AmberError('forbidden', '只有授权的本人可以撤销');
    const had = !!g && g.until > Date.now();
    this.grants.delete(id);
    if (had) this.store.audit(clicker.unionId, 'agentread.revoke', { grant: id });
    return closedCard('已撤销授权', 'grey', had ? `授权 ${id} 已撤销：这个 agent 之后读取要重新确认。` : `授权 ${id} 已经到期或撤销过了。`);
  }

  private cleanArgs(args: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (args && typeof args === 'object') for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) out[k] = String(v).slice(0, 2000);
    return out;
  }

  private async post(ctx: Ctx, kind: RequestKind, cmd: CommandRow, args: Record<string, string>, o: { rule?: unknown; scheduleId?: string; target?: string; targetOpenId?: string; toCreatorDm?: boolean; schedules?: number }): Promise<RequestRow> {
    // Agents are not trusted: cap how many cards they can make Amber post into one chat.
    if (this.store.recentRequestsInChat(ctx.chatId, 10 * 60_000) >= REQUESTS_PER_CHAT_10MIN) throw new AmberError('rate_limited', '这个会话 10 分钟内的确认请求太多了，请稍后再试');
    const target = o.target ?? ctx.user?.unionId ?? null;
    const req = this.store.insertRequest({
      kind, commandId: cmd.id, specHash: cmd.specHash, chatId: ctx.chatId, chatType: ctx.chatType, targetUnionId: target,
      args, rule: o.rule ?? null, scheduleId: o.scheduleId ?? null, requestedBy: ctx.requestedBy, replyTo: ctx.replyTo ?? null, inThread: ctx.inThread, machine: ctx.machine,
    });
    const rule = o.rule ? validateRule(o.rule) : undefined;
    const card = requestCard({
      kind, reqId: req.id, cmd, args, requestedBy: ctx.requestedBy, targetOpenId: o.targetOpenId ?? ctx.user?.openId,
      ruleText: rule ? describeRule(rule) : undefined, nextText: rule ? formatAt(nextRun(rule, Date.now()), rule.tz) : undefined, scheduleId: o.scheduleId,
      schedules: o.schedules, machine: args.machine, session: kind === 'agent_read' ? args.session : undefined, chatId: ctx.chatId,
      outside: gatewayClient(ctx.machine),
    });
    // p2p: Amber cannot post into the agent's private chat, so the card goes to the person's chat with Amber.
    const to = ctx.chatType === 'p2p' || o.toCreatorDm ? { unionId: target! } : ctx.replyTo ? { replyTo: ctx.replyTo, inThread: ctx.inThread } : { chatId: ctx.chatId };
    let messageId: string | undefined;
    try { messageId = await this.deps.send(to, card); } catch (e: any) {
      const code = e?.response?.data?.code;
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: `card_failed ${code ?? ''}` });
      throw new AmberError('card_failed', code === 230002 || code === 232011 ? 'Amber 机器人不在这个群里，请先把 Amber 拉进群' : `确认卡片发送失败：${code ?? e?.message}`);
    }
    if (messageId) this.store.setRequestMessage(req.id, messageId);
    this.store.audit(null, 'request.create', { id: req.id, kind, command: cmd.id, chatId: ctx.chatId, requestedBy: ctx.requestedBy, machine: ctx.machine, target });
    log('request', req.id, kind, cmd.name, ctx.chatId, ctx.requestedBy);
    return { ...req, messageId: messageId ?? null };
  }

  private async onCommandChangeClick(ok: boolean, req: RequestRow, clicker: Caller, cardChatId: string): Promise<object> {
    const cmd = this.store.getCommand(req.commandId ?? '');
    if (!cmd) throw new AmberError('not_found', '应用不存在');
    const retire = req.kind === 'retire';
    const allowed = retire ? cmd.ownerUnionId === clicker.unionId || this.deps.isAdmin(clicker.unionId) : this.deps.isAdmin(clicker.unionId);
    if (!allowed) throw new AmberError('forbidden', retire ? '只有应用的创建人或管理员可以下线' : '只有管理员可以修改应用的执行范围');
    if (req.targetUnionId && req.targetUnionId !== clicker.unionId) throw new AmberError('forbidden', '这个请求是发给别人的，只有被请求人可以点');
    if (req.chatType === 'group' && cardChatId !== req.chatId) throw new AmberError('forbidden', '请在原来的群里操作');
    const actor = clicker.unionId;
    if (!ok) {
      if (!this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
      this.store.audit(actor, 'request.cancel', { id: req.id });
      return closedCard('已取消', 'grey', `${person(clicker.openId)} 取消了这个请求（${req.id}），应用没有变化。`);
    }
    // Act only on the version the request was made for.
    if (cmd.status !== 'active' || cmd.specHash !== req.specHash) {
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: 'command_changed' });
      return closedCard('没有执行', 'grey', `应用「${sanitizeMarkdown(cmd.name, 40)}」在请求之后已下线或换了新版本，请让 agent 重新发起。`);
    }
    if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
    try {
      if (retire) {
        const r = await this.deps.retire(cmd.id, { unionId: actor }, (await this.deps.nameOf(actor)) ?? '创建人');
        this.store.transitionRequest(req.id, 'running', 'done');
        return closedCard(`应用已下线：${cmd.name}`, 'grey', `「${sanitizeMarkdown(r.name, 40)}」已由 ${person(clicker.openId)} 下线，不能再执行。${r.schedules ? `它的 ${r.schedules} 个定时任务已暂停，并已通知创建人。` : ''}`);
      }
      const toGlobal = req.kind === 'scope_global';
      if (toGlobal && cmd.script.env) throw new AmberError('env_not_global', ENV_NOT_GLOBAL);
      if (toGlobal && cmd.selfApproved) throw new AmberError('self_use', SELF_USE_ONLY);
      if (toGlobal && this.store.listActiveGlobal().some(g => g.name === cmd.name && g.id !== cmd.id)) throw new AmberError('conflict', `已经有一个全局应用叫「${cmd.name}」，不能重名`);
      this.store.setGlobal(cmd.id, toGlobal);
      this.store.audit(actor, toGlobal ? 'scope.promote' : 'scope.demote', { id: cmd.id, name: cmd.name, via: 'agent', request: req.id });
      log('scope', toGlobal ? 'promote' : 'demote', cmd.id, cmd.name, 'via agent');
      this.store.transitionRequest(req.id, 'running', 'done');
      return closedCard('执行范围已修改', 'green', toGlobal
        ? `「${sanitizeMarkdown(cmd.name, 40)}」已设为**全局**：Amber 所在的任何群和私聊都能使用。`
        : `「${sanitizeMarkdown(cmd.name, 40)}」已改回**只在创建处可用**。`);
    } catch (e) {
      this.store.transitionRequest(req.id, 'running', 'failed', { error: (e as Error).message });
      throw e;
    }
  }

  /** Status for `amber wait`; long-polls up to waitSec while the request is still open. `machine`: only a request that
   *  machine made (callers through an API link: request ids are printed on cards in chats, so knowing one proves
   *  nothing); someone else's is answered exactly like an unknown id. */
  async requestStatus(id: string, waitSec: number, machine?: string): Promise<object> {
    const deadline = Date.now() + Math.min(Math.max(waitSec, 0), 50) * 1000;
    const mine = (x: RequestRow | undefined) => x && (machine === undefined || x.machine === machine) ? x : undefined;
    let r = mine(this.store.getRequest(id));
    while (r && (r.status === 'awaiting' || r.status === 'running') && Date.now() < deadline) {
      await new Promise(res => setTimeout(res, 1000));
      r = mine(this.store.getRequest(id));
    }
    if (!r) {
      // Unknown ids are logged: repeated misses from one machine look like enumeration.
      log('request lookup miss', id.slice(0, 40));
      throw new AmberError('not_found', `没有请求 ${id}`);
    }
    if (r.status === 'awaiting' && Date.now() - r.createdAt > REQUEST_TTL_MS) {
      this.store.transitionRequest(r.id, 'awaiting', 'expired');
      r = this.store.getRequest(id)!;
    }
    const run = r.runId ? this.store.getRun(r.runId) : undefined;
    return {
      requestId: r.id, kind: r.kind, status: r.status, scheduleId: r.scheduleId, error: r.error,
      // The output of a confirmed run belongs to the person who clicked: it is shown on the card in
      // Feishu (and on the website), never handed back to the agent. Only the outcome is.
      ...(run ? { runStatus: run.status, resultIn: r.kind === 'agent_read' ? 'sealed' : 'feishu_card' } : {}),
    };
  }


  /**
   * A person clicked 确认 / 取消 on a request card. Returns the card to show right away; long work
   * (running the command) patches the card afterwards.
   */
  async onClick(ok: boolean, reqId: string, clicker: Caller, cardChatId: string, messageId?: string, opts: { hours?: string } = {}): Promise<object> {
    const req = this.store.getRequest(reqId);
    if (!req) throw new AmberError('not_found', '请求不存在');
    if (req.status !== 'awaiting') throw new AmberError('closed', '这个请求已经处理过了');
    if (Date.now() - req.createdAt > REQUEST_TTL_MS) {
      this.store.transitionRequest(req.id, 'awaiting', 'expired');
      return closedCard('请求已过期', 'grey', '这个请求已超过 24 小时，请让 agent 重新发起。');
    }
    const s = req.scheduleId ? this.store.getSchedule(req.scheduleId) : undefined;
    if (req.kind === 'retire' || req.kind === 'scope_global' || req.kind === 'scope_local') return this.onCommandChangeClick(ok, req, clicker, cardChatId);
    if (req.kind === 'secret_read') return this.onSecretReadClick(ok, req, clicker);
    if (req.kind === 'agent_read') return this.onAgentReadClick(ok, req, clicker, opts.hours);
    // Who may click.
    if (req.kind === 'schedule_resume' || req.kind === 'schedule_delete') {
      if (!s) throw new AmberError('not_found', '定时任务已不存在');
      if (!this.scheduler.canManage(s, clicker.unionId)) throw new AmberError('forbidden', '只有定时任务的创建人或管理员可以操作');
    } else if (req.targetUnionId && req.targetUnionId !== clicker.unionId) {
      throw new AmberError('forbidden', '这个请求是发给别人的，只有被请求人可以点');
    }
    if (req.chatType === 'group' && !(req.kind === 'schedule_resume' || req.kind === 'schedule_delete') && cardChatId !== req.chatId) throw new AmberError('forbidden', '请在原来的群里操作');
    const actor = clicker.unionId;
    if (!ok) {
      if (!this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
      this.store.audit(actor, 'request.cancel', { id: req.id });
      return closedCard('已取消', 'grey', `${person(clicker.openId)} 取消了这个请求（${req.id}）。`);
    }
    const cmd = this.store.getCommand(req.commandId ?? '');
    if (!cmd) throw new AmberError('not_found', '应用不存在');
    if (req.kind === 'schedule_resume' || req.kind === 'schedule_delete') {
      if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
      try {
        if (req.kind === 'schedule_resume') {
          const n = this.scheduler.resume(s!, actor);
          this.store.transitionRequest(req.id, 'running', 'done');
          return closedCard(`定时任务已恢复：${cmd.name}`, 'green', `${describeRule(n.rule)} · 下次 ${formatAt(n.nextRunAt, n.rule.tz)} · 任务 ${n.id}`);
        }
        this.scheduler.remove(s!, actor);
        this.store.transitionRequest(req.id, 'running', 'done');
        return closedCard(`定时任务已删除：${cmd.name}`, 'grey', `任务 ${s!.id} 已由 ${person(clicker.openId)} 删除。`);
      } catch (e) {
        this.store.transitionRequest(req.id, 'running', 'failed', { error: (e as Error).message });
        throw e;
      }
    }
    // run / schedule: the command must still be the version the request was made for.
    const dev = req.kind === 'run' && cmd.status !== 'active';
    if (dev && cmd.ownerUnionId !== actor) throw new AmberError('forbidden', '开发版只有创建人本人能执行');
    if ((dev ? !devRunnable(this.store, cmd, actor) : cmd.status !== 'active') || cmd.specHash !== req.specHash) {
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: 'command_changed' });
      return closedCard('无法执行', 'red', `应用「${sanitizeMarkdown(cmd.name, 40)}」在请求之后已变更或下线，请让 agent 重新发起。`);
    }
    const caller: Caller = { ...clicker, chatId: req.chatId, chatType: req.chatType, channel: 'agent' };
    if (!dev) findVisible(this.store, caller, cmd.id);
    if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: actor })) throw new AmberError('closed', '这个请求已经处理过了');
    if (req.kind === 'schedule') {
      try {
        const sch = await this.scheduler.createFromRequest(req, caller);
        this.store.transitionRequest(req.id, 'running', 'done', { scheduleId: sch.id });
        return closedCard(`定时任务已创建：${cmd.name}`, 'green',
          `${describeRule(sch.rule)}，以 ${person(clicker.openId)} 的身份执行。\n首次运行：${formatAt(sch.nextRunAt, sch.rule.tz)}\n<font color="grey">任务 ${sch.id} · 在这里 @Amber 发「定时任务」可以查看、暂停或删除</font>`);
      } catch (e) {
        this.store.transitionRequest(req.id, 'running', 'failed', { error: (e as Error).message });
        throw e;
      }
    }
    // Running can outlast the callback window: answer with "running", patch when done.
    const shown = shownName(cmd);
    setTimeout(async () => {
      let card: object;
      try {
        // asPerson: the click, not the agent, says who it runs as — a larkUser app gets the clicker's own token.
        const r = await runCommand(this.store, cmd, req.args, caller, { city: () => this.deps.cityOf(clicker.unionId), signer: this.deps.signer }, { viaForm: true, asPerson: true, dev });
        this.store.transitionRequest(req.id, 'running', r.ok ? 'done' : 'failed', { runId: r.runId, error: r.error });
        card = r.ok ? resultCard(shown, clicker.openId, r.blocks, r.runId, r.elapsedMs, cmd.id, cmd.global && !!cmd.script.secrets?.length, await this.deps.mentionsFor(caller.chatId, caller.chatType, r.blocks)) : errorCard(shown, `执行失败：${r.error}`);
      } catch (e) {
        this.store.transitionRequest(req.id, 'running', 'failed', { error: (e as Error).message });
        card = errorCard(shown, e instanceof AmberError ? e.message : `出错了：${(e as Error).message}`);
      }
      if (messageId) await this.deps.patch(messageId, card);
    }, 300);
    return runningCard(shown, clicker.openId);
  }
}
