import * as lark from '@larksuiteoapi/node-sdk';
import { PageService } from './pages.ts';
import { PageRequests, requestFormUrl } from './page-requests.ts';
import { askingServices } from './page-sources.ts';
import { declaredFor } from './late-declarations.ts';
import { TriggerService } from './triggers.ts';
import { emitEvent, appEvent } from './events.ts';
import { randomUUID } from 'node:crypto';
import type { Store, CommandRow, PageRow, ScopeType } from './db.ts';
import type { Caller, Block } from './engine.ts';
import { ENV_NOT_GLOBAL, SELF_USE_ONLY, visibleCommands, findVisible, findManageable, findUsable, devOnly, devRunnable, shownName, runCommand, AmberError, secretVault, lineOf, dropOrphanSettings, runParams } from './engine.ts';
import { TrashService, binApp } from './trash.ts';
import { cardFooter, withFooter, Mentions, reassignCard, cloneCard, listCard, formCard, runningCard, trialRunningCard, resultCard, assistThinkingCard, assistCard, errorCard, infoCard, retireConfirmCard, closedCard, secretFormCard, secretPickCard, executorApprovalCard, executorDecidedCard, executorListCard, executorFollowCard } from './cards.ts';
import { ExecutorHub } from './executors.ts';
import { AppStore } from './apps.ts';
import type { AmberConfig } from './config.ts';
import { Flow } from './flow.ts';
import { Signer } from './identity.ts';
import { FeishuReview } from './feishu-review.ts';
import { AgentGate } from './agent.ts';
import type { Deps } from './agent.ts';
import { Scheduler, CREATOR_LEFT } from './scheduler.ts';
import { newToken, hashToken, LOGIN_TTL_MS } from './web.ts';
import { formatAtDefault } from './schedule-rule.ts';
import { getLimits, timeoutLabel } from './limits.ts';
import { Assistant, ASSIST_DOCS } from './assist.ts';
import type { LarkUserVault, AuthOutcome } from './lark-user.ts';

const LARK_AUTH_VERBS = ['授权飞书', '撤销飞书授权', '飞书授权状态'];

/** The card with the authorization link (D54), in the person's private chat only. */
function larkAuthCard(started: { userCode: string; scopes: string[]; expiresIn: number; verificationUrl: string }): object {
  return {
    schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: 'Amber · 授权飞书' }, template: 'orange' },
    body: { elements: [
      { tag: 'markdown', content: `点下面的按钮，用**你本人的飞书账号**确认授权（验证码 **${started.userCode}**）。\n授权后，声明了「以执行人飞书身份运行」的应用由你执行时，会以你的身份调用飞书，范围是 Amber 应用开通的 ${started.scopes.length} 项用户权限；具体调用什么由应用的代码决定，代码都经过审核。\n<font color="grey">链接 ${Math.round(started.expiresIn / 60)} 分钟内有效。**不要转发给别人**：Amber 会核对确认授权的是不是你本人，不是的话作废。随时可以发「撤销飞书授权」。</font>` },
      { tag: 'button', text: { tag: 'plain_text', content: '去飞书确认授权' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: started.verificationUrl }] },
    ] },
  };
}

function larkAuthDoneCard(o: AuthOutcome): object {
  if (o.ok) return infoCard('已授权飞书', `已授权，${o.scopes.length} 项用户权限。需要时发「撤销飞书授权」。`);
  const why = o.reason === 'mismatch' ? '确认授权的不是你本人的飞书账号，这次授权已作废。请用你自己的账号重新发「授权飞书」。'
    : o.reason === 'denied' ? '你拒绝了这次授权。需要时重新发「授权飞书」。'
    : o.reason === 'expired' ? '授权链接已过期，没有完成授权。需要时重新发「授权飞书」。'
    : `授权没有完成：${o.detail ?? '出错了'}。请稍后重新发「授权飞书」。`;
  return errorCard('授权飞书', why);
}

function log(...a: unknown[]): void {
  console.log(new Date().toISOString(), ...a);
}

/** Split "天气 \"New York\" 3" into ["天气", "New York", "3"]. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|“([^”]*)”|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** #4: how long an offer to take over an orphaned command stays open. */
const REASSIGN_TTL_MS = 7 * 24 * 3600_000;

/** D44: how long a Feishu retire confirmation stays usable. */
const RETIRE_CONFIRM_MS = 5 * 60_000;
/** Feishu stops updating a card 14 days after it was sent; an hour of margin for clocks and slow clicks. */
export const STALE_CARD_MS = 14 * 24 * 3600_000 - 3600_000;
const CARD_TIME_WAIT_MS = 1500;
/** Key on a card action's answer naming the card a background step will update (onCardAction). */
const STALE_PLACEHOLDER = Symbol('staleCard');

/** A group's members as last read; `whole` when it was read to the end. */
interface Roster { ids: Set<string>; whole: boolean; at: number }

export class AmberBot {
  private client: lark.Client;
  private ws: lark.WSClient;
  private botOpenId = '';
  /** How long a 提交审核 click waits before answering and finishing in the background (Feishu allows ~3s). */
  claimSubmitWaitMs = 2500;
  private seen = new Map<string, number>();
  private chatTypeCache = new Map<string, 'group' | 'p2p'>();
  private store: Store;
  private cfg: AmberConfig;
  private adminUnionIds = new Set<string>();
  flow: Flow;
  signer: Signer;
  agent: AgentGate;
  scheduler: Scheduler;
  hub: ExecutorHub;
  apps: AppStore;
  pages: PageService;
  pageRequests?: PageRequests;
  triggers: TriggerService;
  trash: TrashService;

  private timers: boolean;

  /** `inject` is for tests: a fake Feishu client / long connection, and no background timers. */
  constructor(cfg: AmberConfig, store: Store, inject: { client?: unknown; ws?: unknown; timers?: boolean } = {}) {
    this.cfg = cfg;
    this.store = store;
    this.timers = inject.timers ?? true;
    this.client = (inject.client as lark.Client) ?? new lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    this.ws = (inject.ws as lark.WSClient) ?? new lark.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret, loggerLevel: lark.LoggerLevel.warn });
    this.signer = new Signer(cfg.configDir);
    this.flow = new Flow(this.client, store, cfg.reviewers);
    this.flow.policy = cfg.reviewPolicy ?? 'all';
    this.flow.selfUseServices = cfg.selfUse?.services;
    this.flow.signer = this.signer;
    this.flow.review = new FeishuReview(this.client, { approval: cfg.approval, wiki: cfg.wiki });
    this.flow.nameOf = (u: string) => this.nameOf(u);
    this.flow.nameNow = (u: string) => this.nameNow(u);
    this.flow.isAdmin = (u: string) => this.isAdmin(u);
    const deps: Deps = {
      send: (to, card) => this.flow.send(to, card),
      patch: (id, card) => this.patch(id, card),
      resolveUser: email => this.resolveUser(email),
      cityOf: u => this.cityOf(u),
      isAdmin: u => this.isAdmin(u),
      isMember: (chatId, u) => this.isMember(chatId, u),
      signer: this.signer,
      retire: (id, actor, by) => this.retire(id, actor, by),
      pagesUsing: c => this.pages.usedBy(c).length,
      nameOf: u => this.nameOf(u),
      mentionsFor: (chatId, chatType, blocks) => this.mentionsFor(chatId, chatType, blocks),
      chatName: chatId => this.chatName(chatId),
      botGroups: () => this.botGroups(),
    };
    this.agent = new AgentGate(store, deps);
    this.pages = new PageService(store, cfg.dataDir, {
      send: deps.send, patch: deps.patch, isMember: deps.isMember, rosterOf: c => this.rosterOf(c), rosterNow: c => this.memberCache.get(c), isAdmin: u => this.isAdmin(u), cityOf: deps.cityOf, facts: { signer: this.signer }, webUrl: () => cfg.webBaseUrl,
      asking: () => askingServices(cfg.services), declared: (c, s) => declaredFor(store, c, s),
      uploadImage: async png => { const r = await this.client.im.v1.image.create({ data: { image_type: 'message', image: png } }) as any; return r?.image_key ?? r?.data?.image_key; },
    });
    if (cfg.pageRequests) this.pageRequests = new PageRequests(this.client, store, cfg.pageRequests, {
      label: p => this.pages.label(p), resolveApp: (p, n) => this.pages.resolveApp(p, n), embedded: p => this.pages.embedded(p), sources: (p, apps) => this.pages.sourceCheck(p, apps),
      declaring: () => Object.entries(cfg.services).filter(([, d]) => d.requires).map(([n]) => n),
      open: (ids, people, by) => this.pages.open(ids, people, by), url: p => this.pages.url(p as any), nameOf: u => this.nameOf(u), send: (to, card, once) => this.flow.send(to, card, once),
    });
    if (cfg.pageRequests?.required) this.pages.requestUrl = requestFormUrl(cfg.pageRequests.formId);
    this.trash = new TrashService(store, { isAdmin: deps.isAdmin, isMember: deps.isMember, pages: this.pages });
    deps.notifyAdmins = async card => {
      for (const u of this.adminUnionIds) await this.flow.send({ unionId: u }, card).catch(e => log('admin notice failed', e?.message));
    };
    this.scheduler = new Scheduler(store, deps);
    this.agent.scheduler = this.scheduler;
    this.flow.isListed = c => !!this.apps.appOfOriginal(c);
    this.flow.inUse = c => !!store.activeByName(c.chatId, c.line)?.global || !!this.apps.appOfOriginal(c) || this.pages.usesApp(c);
    this.pages.flow = this.flow;
    this.flow.pages = { on: c => this.pages.onClaimCard(c), join: c => this.pages.join(c), claimed: (c, by, how) => this.pages.onAppClaimed(c, by, how) };
    this.flow.trying = id => this.trialsRunning.has(id);
    this.flow.onApproved = c => this.pages.onAppApproved(c);
    this.flow.onRejected = (c, why) => this.pages.onAppRejected(c, why);
    this.flow.onReplaced = async (prev, next) => {
      await this.scheduler.onCommandReplaced(prev, next);
      await this.apps.onVersionLive(prev, next);
    };
    this.hub = new ExecutorHub(store, this.signer);
    this.triggers = new TriggerService(store, {
      send: deps.send, patch: (id, card) => this.patch(id, card), isAdmin: u => this.isAdmin(u), isReviewer: u => this.flow.reviewers.includes(u),
      isMember: (c, u) => this.isMember(c, u), chatBots: c => this.chatBots(c), chatName: async c => this.chatName(c), nameOf: u => this.nameOf(u), webUrl: () => cfg.webBaseUrl,
    }, { timers: this.timers });
    this.apps = new AppStore(store, this.flow, {
      isMember: (c, u) => this.isMember(c, u), isAdmin: u => this.isAdmin(u), nameOf: u => this.nameOf(u), openIdOf: u => this.flow.openIdOf(u), webUrl: cfg.webBaseUrl, resolveUser: e => this.resolveUser(e),
    });
    this.hub.approvalCard = executorApprovalCard;
    this.hub.followCard = executorFollowCard;
    this.hub.notifyAdmins = async card => {
      if (!this.adminUnionIds.size) log('executor registered but no admin resolved to approve it');
      for (const u of this.adminUnionIds) await this.flow.send({ unionId: u }, card).catch(e => log('executor card failed', e?.message));
    };
  }

  /** Take a command offline (D39). Only its creator or an admin. Its schedules pause. */
  async retire(cmdId: string, actor: { unionId: string }, byLabel: string, opts: { delist?: boolean } = {}): Promise<{ name: string; schedules: number; delisted?: boolean }> {
    const c = this.store.getCommand(cmdId);
    if (!c || c.status !== 'active') throw new AmberError('not_found', '应用不存在或已下线');
    if (c.ownerUnionId !== actor.unionId && !this.isAdmin(actor.unionId)) throw new AmberError('forbidden', '只有应用的创建人或管理员可以下线');
    // An app that pages call stays, whoever asks: they would stop working.
    const pages = this.pages.usedBy(c);
    if (pages.length) throw new AmberError('in_use', this.inUseText(c, pages));
    // Check before anything changes: delisting is for the app's maintainer or an admin (#4).
    const app = this.apps.appOfOriginal(c);
    const delist = !!opts.delist && app?.status === 'listed';
    if (delist && app!.maintainerUnionId !== actor.unionId && !this.isAdmin(actor.unionId)) throw new AmberError('forbidden', '只有应用的维护人或管理员可以下架；不下架的话可以直接下线');
    this.store.setStatus(c.id, 'retired');
    const devs = this.store.dropDevs(c.chatId, c.line);
    this.store.audit(actor.unionId, 'command.retire', { id: c.id, name: c.name, specHash: c.specHash, ...(devs.length ? { devs } : {}) });
    emitEvent('app.retired', appEvent(c));
    log('command retired', c.id, c.name);
    binApp(this.store, c, actor.unionId);
    const schedules = await this.scheduler.onCommandRetired(c, byLabel);
    // An app's original (#4): by default the app stays in the Store (no more new versions); or it goes too.
    if (delist) { this.apps.delist(app!.id, actor.unionId); return { name: c.name, schedules, delisted: true }; }
    return { name: c.name, schedules };
  }

  private inUseText(c: CommandRow, pages: PageRow[]): string {
    const names = pages.slice(0, 5).map(p => `「${this.pages.label(p)}」`).join('、');
    return `不能下线「${c.name}」：${names}${pages.length > 5 ? `等 ${pages.length} 个页面` : `这 ${pages.length} 个页面`}还在使用它。请先删除这些页面，或让页面不再使用它`;
  }

  isAdminPublic(unionId: string): boolean { return this.isAdmin(unionId); }

  /** Who may set a command's secrets (D48): its creator or an admin; for a new draft, whoever may claim it. */
  async checkSecretEditor(c: CommandRow, unionId: string): Promise<void> {
    if (!c.script.secrets?.length) throw new AmberError('no_secrets', `「${c.name}」没有声明需要密钥`);
    if (c.status === 'dev' && !devRunnable(this.store, c, unionId)) throw new AmberError('forbidden', '只有应用的创建人可以设置密钥');
    if (this.isAdmin(unionId)) return;
    if (c.status === 'dev' || c.status === 'active' || c.status === 'pending') {
      if (c.ownerUnionId === unionId) return;
      throw new AmberError('forbidden', '只有应用的创建人或管理员可以设置密钥');
    }
    if (c.status === 'draft') {
      const prev = this.flow.prevOf(c.id);
      if (prev) { if (prev.ownerUnionId === unionId) return; throw new AmberError('forbidden', `这是「${c.name}」的新版本，只有原创建人或管理员可以设置密钥`); }
      const meta = this.store.getMeta(c.id);
      if (meta.expectedClaimer) { if (meta.expectedClaimer === unionId) return; throw new AmberError('forbidden', '只有指定的认领人可以设置密钥'); }
      if (c.scopeType === 'group' && (await this.isMember(c.chatId, unionId)) === true) return;
      throw new AmberError('forbidden', '只有草稿所在群的成员可以设置密钥');
    }
    throw new AmberError('stale', '这个应用已下线或没有通过审核，不能设置密钥');
  }

  private secretCard(c: CommandRow, note?: string): object {
    return secretFormCard(c, secretVault()!.info(lineOf(c), c.script.secrets ?? []), note);
  }

  /** Commands named `name` whose secrets this person may set. */
  private async secretTargets(name: string, unionId: string): Promise<CommandRow[]> {
    const out: CommandRow[] = [];
    for (const c of this.store.listAll()) {
      if (c.name !== name || !c.script.secrets?.length || !['draft', 'pending', 'dev', 'active'].includes(c.status)) continue;
      try { await this.checkSecretEditor(c, unionId); out.push(c); } catch { /* not theirs */ }
    }
    return out;
  }

  /** Secrets are only ever typed in the person's private chat with Amber. */
  private async secretEntry(text: string, caller: Caller, messageId: string, inThread: boolean): Promise<void> {
    const targets = await this.secretTargets(text, caller.unionId);
    if (!targets.length) {
      await this.replyCard(messageId, inThread, errorCard('Amber', `没有找到你可以设置密钥的应用「${text}」（需要应用声明了密钥，并且你是创建人或管理员）`));
      return;
    }
    let card: object;
    if (targets.length === 1) card = this.secretCard(targets[0]);
    else card = secretPickCard(await Promise.all(targets.map(async c => ({ c, where: c.scopeType === 'p2p' ? '私聊' : `群：${(await this.chatName(c.chatId)) ?? c.chatId}` }))));
    if (caller.chatType === 'p2p') { await this.replyCard(messageId, inThread, card); return; }
    await this.flow.send({ unionId: caller.unionId }, card);
    await this.replyCard(messageId, inThread, infoCard('设置密钥', '密钥只能在私聊里填写，已私聊发给你。'));
  }

  private async onSecretAction(a: string, cmdId: string, caller: Caller, form: Record<string, string>): Promise<object> {
    const c = this.store.getCommand(cmdId);
    if (!c) throw new AmberError('not_found', '应用不存在');
    await this.checkSecretEditor(c, caller.unionId);
    if (a === 'sec_form') {
      // A draft's form comes from its claim card: send it as a new message so the claim card (试运行 / 提交审核) stays.
      if (caller.chatType === 'p2p' && c.status !== 'draft') return { card: { type: 'raw', data: this.footed(this.secretCard(c)) } };
      await this.flow.send({ unionId: caller.unionId }, this.secretCard(c));
      return { toast: { type: 'info', content: caller.chatType === 'p2p' ? '密钥表单已发在下面，填好后回到认领卡试运行' : '已私聊你填写密钥' } };
    }
    // sec_save: only from the private chat, only declared names, empty = unchanged.
    if (caller.chatType !== 'p2p') throw new AmberError('p2p_only', '密钥只能在和 Amber 的私聊里填写');
    const saved: string[] = [];
    for (const n of c.script.secrets ?? []) {
      const v = (form[n] ?? '').trim();
      if (!v) continue;
      try { secretVault()!.set(lineOf(c), n, v, caller.unionId); } catch (e) { throw new AmberError('bad_secret', `${n}：${(e as Error).message}`); }
      saved.push(n);
    }
    if (!saved.length) throw new AmberError('empty', '没有填写任何值');
    this.store.audit(caller.unionId, 'secret.set', { commandId: c.id, chatId: c.chatId, name: c.name, secrets: saved, via: 'bot' });
    log('secrets set', c.id, saved.join(','));
    return { card: { type: 'raw', data: this.footed(this.secretCard(c, `已保存：${saved.join('、')}`)) } };
  }

  /** Email → ids as seen by Amber's app. */
  async resolveUser(email: string): Promise<{ unionId: string; openId?: string } | undefined> {
    const get = async (type: 'union_id' | 'open_id') => {
      const r = await this.client.contact.v3.user.batchGetId({ params: { user_id_type: type }, data: { emails: [email] } }) as any;
      return (r?.data?.user_list ?? []).find((u: any) => u.email === email && u.user_id)?.user_id as string | undefined;
    };
    try {
      const unionId = await get('union_id');
      if (!unionId) return undefined;
      return { unionId, openId: await get('open_id').catch(() => undefined) };
    } catch (e: any) {
      log('user lookup failed', e?.response?.data?.code ?? e?.message);
      return undefined;
    }
  }

  private memberCache = new Map<string, Roster>();

  /** Whether a person is in a group. undefined when Amber cannot tell (needs im:chat.members:read). */
  /** #4: a group command whose creator is no longer in its group. undefined = cannot tell. */
  async isOrphan(c: CommandRow): Promise<boolean | undefined> {
    if (c.scopeType !== 'group') return false;   // no owner on record counts as gone
    const m = await this.isMember(c.chatId, c.ownerUnionId);
    return m === undefined ? undefined : !m;
  }

  /** People in a group, for an admin choosing who takes over an orphaned command. */
  async groupMembers(chatId: string): Promise<{ unionId: string; name: string }[]> {
    const out: { unionId: string; name: string }[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}/members`, params: { member_id_type: 'union_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } }) as any;
      for (const m of r?.data?.items ?? []) if (m.member_id) out.push({ unionId: String(m.member_id), name: String(m.name ?? '') });
      if (!r?.data?.has_more) break;
      pageToken = r.data.page_token;
    }
    return out;
  }

  /** #4: an admin offers an orphaned command to a group member; it changes hands only when that person accepts. */
  async requestReassign(cmdId: string, toUnionId: string, admin: { unionId: string; openId?: string }): Promise<{ requestId: string }> {
    if (!this.isAdmin(admin.unionId)) throw new AmberError('forbidden', '只有管理员可以重新分配应用');
    const c = this.store.getCommand(cmdId);
    if (!c || c.status !== 'active' || c.scopeType !== 'group') throw new AmberError('not_found', '没有找到这个群应用');
    // It would run as the new owner: unreviewed code must not change hands.
    if (c.selfApproved) throw new AmberError('self_use', SELF_USE_ONLY);
    this.memberCache.delete(c.chatId);   // decide on the current roster, not a cached one
    const orphan = await this.isOrphan(c);
    if (orphan === undefined) throw new AmberError('unknown_membership', 'Amber 暂时无法确认创建人是否还在群里（缺少「获取群成员」权限）');
    if (!orphan) throw new AmberError('not_orphan', '创建人还在群里：只有创建人已不在群里的应用才能重新分配');
    if (await this.isMember(c.chatId, toUnionId) !== true) throw new AmberError('bad_target', '只能分配给这个群的成员');
    // One open offer at a time: a new one replaces the old.
    for (const r of this.store.awaitingReassigns(c.id)) this.store.transitionRequest(r.id, 'awaiting', 'canceled', { actorUnionId: admin.unionId });
    const req = this.store.insertRequest({ kind: 'reassign', commandId: c.id, specHash: c.specHash, chatId: c.chatId, chatType: 'group', targetUnionId: toUnionId,
      args: { from: c.ownerUnionId }, rule: null, scheduleId: null, requestedBy: admin.unionId, replyTo: null, inThread: false });
    const schedules = this.store.schedulesOfCommand(c.id).filter(s => s.creatorUnionId === c.ownerUnionId).map(s => this.scheduler.view(s));
    const card = reassignCard({ requestId: req.id, name: c.name, chatName: (await this.chatName(c.chatId)) ?? '这个群', adminOpenId: admin.openId,
      schedules, secrets: this.store.secretRows(c.chatId, c.line).filter(r => (c.script.secrets ?? []).includes(r.name)).length,
      config: this.store.configRows(c.chatId, c.line).filter(r => c.params.some(p => p.scope === 'config' && p.name === r.name)).length });
    try {
      const mid = await this.flow.send({ unionId: toUnionId }, card);
      if (mid) this.store.setRequestMessage(req.id, mid);
    } catch (e) {
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: 'card_failed' });
      throw new AmberError('send_failed', '没能把确认卡发给对方，请稍后再试');
    }
    this.store.audit(admin.unionId, 'command.reassign_request', { commandId: c.id, name: c.name, chatId: c.chatId, from: c.ownerUnionId, to: toUnionId, requestId: req.id });
    return { requestId: req.id };
  }

  /** The creator offers a copy of their group app to another member of the group (#8). Nothing changes until
   *  that person accepts; their copy is then a separate app of theirs. */
  async requestClone(cmdId: string, toUnionId: string, from: { unionId: string; openId?: string }): Promise<{ requestId: string }> {
    const c = this.store.getCommand(cmdId);
    if (!c || c.status !== 'active') throw new AmberError('not_found', '没有找到这个应用');
    if (c.ownerUnionId !== from.unionId) throw new AmberError('forbidden', '只有应用的创建人可以复制给别人');
    if (c.scopeType !== 'group') throw new AmberError('bad_target', '只有群里的应用可以复制给同群的人');
    if (this.store.installOf(c.id)) throw new AmberError('bad_target', '从 Amber Store 装的应用不能复制；对方可以自己去 Store 安装');
    if (c.selfApproved) throw new AmberError('self_use', SELF_USE_ONLY);
    if (toUnionId === from.unionId) throw new AmberError('bad_target', '不能复制给自己');
    this.memberCache.delete(c.chatId);
    if (await this.isMember(c.chatId, toUnionId) !== true) throw new AmberError('bad_target', '只能复制给这个群的成员');
    // One open offer per person: a new one replaces the old.
    for (const r of this.store.awaitingOffers('clone', c.id).filter(r => r.targetUnionId === toUnionId)) this.store.transitionRequest(r.id, 'awaiting', 'canceled', { actorUnionId: from.unionId });
    const req = this.store.insertRequest({ kind: 'clone', commandId: c.id, specHash: c.specHash, chatId: c.chatId, chatType: 'group', targetUnionId: toUnionId,
      args: { from: from.unionId }, rule: null, scheduleId: null, requestedBy: from.unionId, replyTo: null, inThread: false });
    const card = cloneCard({ requestId: req.id, name: c.name, chatName: (await this.chatName(c.chatId)) ?? '这个群', fromOpenId: from.openId, description: c.description,
      config: this.store.configRows(c.chatId, c.line).filter(r => c.params.some(p => p.scope === 'config' && p.name === r.name)).length, secrets: c.script.secrets ?? [], env: c.script.env });
    try {
      const mid = await this.flow.send({ unionId: toUnionId }, card);
      if (mid) this.store.setRequestMessage(req.id, mid);
    } catch {
      this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: 'card_failed' });
      throw new AmberError('send_failed', '没能把确认卡发给对方，请稍后再试');
    }
    this.store.audit(from.unionId, 'command.clone_offer', { requestId: req.id, commandId: c.id, name: c.name, chatId: c.chatId, to: toUnionId });
    return { requestId: req.id };
  }

  private async onCloneClick(value: Record<string, string>, form: Record<string, string>, caller: Caller): Promise<object> {
    const req = this.store.getRequest(String(value.r));
    if (!req || req.kind !== 'clone') throw new AmberError('not_found', '这个请求已不存在');
    if (req.targetUnionId !== caller.unionId) throw new AmberError('forbidden', '这张卡片是发给别人的');
    if (req.status !== 'awaiting') throw new AmberError('closed', '这个请求已经处理过或被取消了');
    const src = req.commandId ? this.store.getCommand(req.commandId) : undefined;
    if (value.a === 'cl_no') {
      this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: caller.unionId });
      this.store.audit(caller.unionId, 'command.clone_decline', { requestId: req.id, commandId: req.commandId });
      return closedCard('没有接收', 'grey', `你没有接收「${src?.name ?? '应用'}」。`);
    }
    if (Date.now() - req.createdAt > REASSIGN_TTL_MS) {
      this.store.transitionRequest(req.id, 'awaiting', 'expired');
      throw new AmberError('expired', '这张卡片已超过 7 天，请让对方重新发起');
    }
    const name = String(form.name ?? src?.name ?? '').trim();
    if (!name || name.length > 40 || /\s/.test(name)) throw new AmberError('bad_name', '名称不能为空、不能有空格、最多 40 个字');
    const fail = (why: string) => { this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: why }); return closedCard('没有接收', 'red', why); };
    if (!src || src.status !== 'active' || src.specHash !== req.specHash || src.ownerUnionId !== (req.args.from ?? '')) return fail('这个应用在发起之后已经更新、下线或换了负责人，请让对方重新发起。');
    this.memberCache.delete(src.chatId);
    if (await this.isMember(src.chatId, caller.unionId) !== true) return fail('你已不在这个群里，不能接收。');
    // Re-read after the await, then no more awaits until the copy exists.
    const now = this.store.getCommand(src.id);
    if (!now || now.status !== 'active' || now.specHash !== req.specHash || now.ownerUnionId !== (req.args.from ?? '')) return fail('这个应用在发起之后已经更新、下线或换了负责人，请让对方重新发起。');
    if (visibleCommands(this.store, { ...caller, chatId: src.chatId, chatType: 'group' }).some(c => c.name === name)) throw new AmberError('name_taken', `你在这个群里已经有一个叫「${name}」的应用，请换个名字再点接收`);
    if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: caller.unionId })) throw new AmberError('closed', '这个请求已经处理过了');
    // A separate app: same reviewed code, its own line and owner. Configuration values come along (not secret);
    // secrets and schedules do not.
    let copy;
    try {
      copy = this.store.insertCommand({ scopeType: 'group', chatId: src.chatId, ownerUnionId: caller.unionId, name, description: now.description,
        params: now.params, script: now.script, options: now.options, status: 'active', line: `${name}#${randomUUID().slice(0, 12)}` });
    } catch (e) {
      this.store.transitionRequest(req.id, 'running', 'failed', { error: (e as Error).message.slice(0, 200) });
      throw new AmberError('clone_failed', '复制没有成功，请让对方重新发起');
    }
    this.store.setMeta(copy.id, { ownerOpenId: caller.openId ?? null });
    const declared = new Set(now.params.filter(p => p.scope === 'config').map(p => p.name));
    for (const r of this.store.configRows(now.chatId, now.line)) if (declared.has(r.name)) this.store.putConfig(copy.chatId, copy.line, r.name, r.value, caller.unionId);
    this.store.transitionRequest(req.id, 'running', 'done', { actorUnionId: caller.unionId });
    this.store.audit(caller.unionId, 'command.clone', { requestId: req.id, from: now.id, fromSpec: now.specHash, to: copy.id, chatId: copy.chatId, name });
    try { await this.flow.send({ unionId: req.requestedBy }, infoCard('对方已接收', `「${now.name}」已复制给对方，现在是对方自己的应用。`)); } catch { /* best effort */ }
    const needs = now.script.secrets?.length ? `它需要密钥（${now.script.secrets.join('、')}），请先在网站上这个应用的页面里填写，填好之前不能执行。` : '';
    return closedCard(`已接收：${name}`, 'green', `「${name}」现在是你自己的应用，在这个群里 @Amber 发「${name}」就能执行。${needs}`);
  }

  /** The person an orphaned command was offered to clicks: accept (optionally rebuilding its schedules as them) or decline. */
  private async onReassignClick(value: Record<string, string>, caller: Caller): Promise<object> {
    const req = this.store.getRequest(String(value.r));
    if (!req || req.kind !== 'reassign') throw new AmberError('not_found', '这个请求已不存在');
    if (req.targetUnionId !== caller.unionId) throw new AmberError('forbidden', '这张卡片是发给别人的');
    if (req.status !== 'awaiting') throw new AmberError('closed', '这个请求已经处理过或被取消了');
    const c = req.commandId ? this.store.getCommand(req.commandId) : undefined;
    if (value.a === 'rs_no') {
      this.store.transitionRequest(req.id, 'awaiting', 'canceled', { actorUnionId: caller.unionId });
      this.store.audit(caller.unionId, 'command.reassign_decline', { requestId: req.id, commandId: req.commandId });
      try { await this.flow.send({ unionId: req.requestedBy }, infoCard('对方没有接收', `${c?.name ?? '应用'}：对方选择了不接收。`)); } catch { /* best effort */ }
      return closedCard('没有接收', 'grey', `你没有接收「${c?.name ?? '应用'}」。`);
    }
    if (Date.now() - req.createdAt > REASSIGN_TTL_MS) {
      this.store.transitionRequest(req.id, 'awaiting', 'expired');
      throw new AmberError('expired', '这张卡片已超过 7 天，请管理员重新发起');
    }
    const fail = (why: string) => { this.store.transitionRequest(req.id, 'awaiting', 'failed', { error: why }); return closedCard('没有接收', 'red', why); };
    if (!c || c.status !== 'active' || c.specHash !== req.specHash) return fail('这个应用在发起之后已经更新或下线，请管理员重新发起。');
    // Someone else accepted another offer for it meanwhile.
    if (c.ownerUnionId !== (req.args.from ?? '')) return fail('这个应用已经由别人接手了。');
    this.memberCache.delete(c.chatId);   // decide on the current roster, not a cached one
    if (await this.isOrphan(c) !== true) return fail('原创建人已经回到群里（或暂时无法确认），这个应用不再需要重新分配。');
    if (await this.isMember(c.chatId, caller.unionId) !== true) return fail('你已不在这个群里，不能接手。');
    // The checks above awaited the roster: the command may have been retired or updated meanwhile.
    const fresh = this.store.getCommand(c.id);
    if (!fresh || fresh.status !== 'active' || fresh.specHash !== req.specHash || fresh.ownerUnionId !== (req.args.from ?? '')) return fail('这个应用在发起之后已经更新、下线或由别人接手，请管理员重新发起。');
    // No await from here to the owner change, and taking this offer voids every other one for the command:
    // when two people accept at the same moment, the second finds their offer already voided.
    if (!this.store.transitionRequest(req.id, 'awaiting', 'running', { actorUnionId: caller.unionId })) throw new AmberError('closed', '这个请求已经处理过或被取消了');
    for (const r of this.store.awaitingReassigns(c.id)) this.store.transitionRequest(r.id, 'awaiting', 'canceled', { actorUnionId: caller.unionId });
    const from = c.ownerUnionId;
    const old = this.store.schedulesOfCommand(c.id).filter(s => s.creatorUnionId === from);
    this.store.setMeta(c.id, { ownerUnionId: caller.unionId, ownerOpenId: caller.openId ?? null });
    this.store.dropDevs(c.chatId, c.line);   // the former creator's 开发版 shares the settings that change hands
    const now = this.store.getCommand(c.id)!;
    const rebuilt: string[] = [], failed: string[] = [];
    for (const s of old) {
      this.scheduler.remove(s, caller.unionId);
      if (value.s !== '1') continue;
      try {
        const n = await this.scheduler.create({ cmd: now, chatId: s.chatId, chatType: s.chatType, replyTo: s.replyTo, inThread: s.inThread,
          creator: { ...caller, chatId: s.chatId, chatType: s.chatType, channel: 'bot' }, args: s.args, rule: s.rule, to: await this.scheduler.keepTargets(s, caller.unionId), requestedBy: '重新分配', via: { reassignFrom: s.id } });
        // Paused because the creator left: that is what this fixes, so it runs again. Paused for any other reason
        // (by hand, after failures): it stays paused.
        if (s.status === 'paused' && s.pauseReason !== CREATOR_LEFT) this.scheduler.pauseBy(n, caller.unionId, s.pauseReason ?? '原来已暂停');
        rebuilt.push(n.id);
      } catch (e) { failed.push(`${s.id}：${e instanceof AmberError ? e.message : '出错了'}`); }
    }
    this.store.transitionRequest(req.id, 'running', 'done', { actorUnionId: caller.unionId });
    this.store.audit(caller.unionId, 'command.reassign', { requestId: req.id, commandId: c.id, name: c.name, chatId: c.chatId, from, to: caller.unionId, schedulesDeleted: old.map(s => s.id), schedulesRebuilt: rebuilt });
    const note = `${old.length ? (value.s === '1' ? `原来的 ${old.length} 个定时任务已以你的身份重建 ${rebuilt.length} 个${failed.length ? `；没能重建：${failed.join('；')}` : ''}。` : `原来的 ${old.length} 个定时任务已删除。`) : ''}`;
    try { await this.flow.send({ unionId: req.requestedBy }, infoCard('应用已接手', `「${c.name}」已由新的负责人接收。${note}`)); } catch { /* best effort */ }
    return closedCard(`已接手：${c.name}`, 'green', `你现在是「${c.name}」的创建人。在网站上可以查看和修改它的配置项、密钥。${note}`);
  }

  private groupsCache?: { at: number; list: { chatId: string; name: string; external?: boolean }[] };

  /** Groups Amber is in (#4: where someone may install an app). Kept for a minute. */
  async botGroups(): Promise<{ chatId: string; name: string; external?: boolean }[]> {
    const c = this.groupsCache;
    if (c && Date.now() - c.at < 10 * 60_000) return c.list;
    // Up to an hour old: answer now, refresh behind.
    if (c && Date.now() - c.at < 60 * 60_000) { if (!this.groupsInflight) this.groupsInflight = this.fetchBotGroups().catch(() => c.list).finally(() => { this.groupsInflight = undefined; }); return c.list; }
    if (!this.groupsInflight) this.groupsInflight = this.fetchBotGroups().finally(() => { this.groupsInflight = undefined; });
    return this.groupsInflight;
  }
  private groupsInflight?: Promise<{ chatId: string; name: string; external?: boolean }[]>;

  /** The website asks Feishu about every group Amber is in (who is in it): fetched ahead, so nobody waits on a cold cache. */
  async warmRosters(): Promise<void> {
    try {
      const groups = await this.botGroups();
      await Promise.all(groups.map(g => this.roster(g.chatId)));
    } catch (e: any) { log('roster warm-up failed', e?.message); }
  }

  private async fetchBotGroups(): Promise<{ chatId: string; name: string; external?: boolean }[]> {
    const list: { chatId: string; name: string; external?: boolean }[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await this.client.request({ method: 'GET', url: '/open-apis/im/v1/chats', params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } }) as any;
      for (const c of r?.data?.items ?? []) if (c.chat_id) list.push({ chatId: String(c.chat_id), name: String(c.name ?? ''), ...(c.external === true ? { external: true } : {}) });
      if (!r?.data?.has_more) break;
      pageToken = r.data.page_token;
    }
    this.groupsCache = { at: Date.now(), list };
    return list;
  }

  /** Fallback for when approval events are not delivered: look at every pending approval (commands and listings). */
  async pollApprovals(): Promise<void> {
    for (const code of [...this.store.pendingApprovalInstances(), ...this.store.pendingListingInstances()]) {
      await this.onApprovalEvent(code).catch(e => log('approval poll failed', code, (e as Error).message));
    }
    await this.pageRequests?.poll().catch(e => log('page request poll failed', (e as Error).message));
  }

  /** An approval instance is either a command review or a Store listing (#4). */
  async onApprovalEvent(code: string): Promise<void> {
    if (await this.apps.onApprovalEvent(code)) return;
    await this.flow.onApprovalEvent(code);
  }

  async isMember(chatId: string, unionId: string): Promise<boolean | undefined> {
    return (await this.rosterOf(chatId))?.ids.has(unionId);
  }

  /** The members `isMember` goes by. `whole` is false for a group too large to be read to the end: the rest is not known. */
  async rosterOf(chatId: string): Promise<Roster | undefined> {
    const hit = this.memberCache.get(chatId);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
    // A roster up to an hour old answers at once while a fresh one is fetched (the website lists ~30 groups per load).
    if (hit && Date.now() - hit.at < 60 * 60_000) { void this.roster(chatId); return hit; }
    return this.roster(chatId);
  }

  /** One fetch per group at a time, shared by everyone asking meanwhile. */
  private rosterInflight = new Map<string, Promise<Roster | undefined>>();
  private roster(chatId: string): Promise<Roster | undefined> {
    const running = this.rosterInflight.get(chatId);
    if (running) return running;
    const p = this.limited(() => this.fetchRoster(chatId)).finally(() => this.rosterInflight.delete(chatId));
    this.rosterInflight.set(chatId, p);
    return p;
  }

  // At most 8 roster fetches at a time, within Feishu's rate limit for this call.
  private rosterSlots = 8;
  private rosterQueue: (() => void)[] = [];
  private async limited<T>(f: () => Promise<T>): Promise<T> {
    if (this.rosterSlots > 0) this.rosterSlots--;
    else await new Promise<void>(r => this.rosterQueue.push(r));
    try { return await f(); } finally { const next = this.rosterQueue.shift(); if (next) next(); else this.rosterSlots++; }
  }

  private async fetchRoster(chatId: string): Promise<Roster | undefined> {
    const ids = new Set<string>();
    let pageToken: string | undefined, whole = false, missing = false;
    try {
      for (let i = 0; i < 50; i++) {
        const r = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}/members`, params: { member_id_type: 'union_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } }) as any;
        // An error, or no list at all, is not an empty group.
        if (r?.code || !r?.data || (i === 0 && !Array.isArray(r.data.items))) { log('member check unavailable', chatId, r?.code ?? 'no list'); return undefined; }
        if (!Array.isArray(r.data.items)) missing = true;
        for (const m of r.data.items ?? []) if (m.member_id) ids.add(m.member_id);
        if (!r.data.has_more) { whole = !missing; break; }
        pageToken = r.data.page_token;
      }
    } catch (e: any) {
      log('member check unavailable', chatId, e?.response?.data?.code ?? e?.message);
      return undefined;
    }
    const roster = { ids, whole, at: Date.now() };
    this.memberCache.set(chatId, roster);
    return roster;
  }

  private mentionCache = new Map<string, { members: Map<string, string>; bots: Set<string>; at: number }>();

  /** Who a real run's result may @ in this group (#1): every member, person or bot, by display name. Amber itself
   *  and names two members share are left out. Fetched only when the output has an `@`; kept for a minute. */
  async mentionsFor(chatId: string, chatType: ScopeType, blocks: Block[]): Promise<Mentions | undefined> {
    if (chatType !== 'group' || !blocks.some(b => b.text.includes('@'))) return undefined;
    const hit = this.mentionCache.get(chatId);
    if (hit && Date.now() - hit.at < 60_000) return new Mentions(hit.members, hit.bots);
    const seen = new Map<string, string | null>();   // name -> open_id, or null when the name is taken twice
    const bots = new Set<string>();
    const add = (name: unknown, id: unknown) => {
      if (typeof name !== 'string' || typeof id !== 'string' || !name || id === this.botOpenId) return;
      seen.set(name, seen.has(name) && seen.get(name) !== id ? null : id);
    };
    try {
      let pageToken: string | undefined;
      let complete = false;
      for (let i = 0; i < 50; i++) {
        const r = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}/members`, params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } }) as any;
        for (const m of r?.data?.items ?? []) add(m.name, m.member_id);
        if (!r?.data?.has_more) { complete = true; break; }
        pageToken = r.data.page_token;
      }
      // Without the whole list a name another member also has could look unique: no @s rather than a wrong one.
      if (!complete) throw new Error('member list too long');
      const b = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}/members/bots` }) as any;
      for (const m of b?.data?.items ?? []) { add(m.bot_name, m.bot_id); if (typeof m.bot_id === 'string') bots.add(m.bot_id); }
    } catch (e: any) {
      log('mention lookup unavailable', chatId, e?.response?.data?.code ?? e?.message);
      return undefined;
    }
    const members = new Map([...seen].filter((x): x is [string, string] => x[1] !== null));
    this.mentionCache.set(chatId, { members, bots, at: Date.now() });
    return new Mentions(members, bots);
  }

  async start(): Promise<void> {
    const info = await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' }) as { bot?: { open_id?: string; app_name?: string } };
    this.botOpenId = info.bot?.open_id ?? '';
    if (!this.botOpenId) throw new Error('cannot resolve Amber bot open_id');
    log('bot', info.bot?.app_name, this.botOpenId);
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (d: any) => { this.onMessage(d).catch(e => log('onMessage error', e?.message ?? e)); },
      'card.action.trigger': async (d: any) => this.onCardAction(d),
      // The menu under the private chat with Amber (configured on the Feishu developer console).
      'application.bot.menu_v6': async (d: any) => { this.onMenu(d).catch(e => log('menu error', e?.message ?? e)); },
      'approval_instance': async (d: any) => {
        const code = d?.instance_code ?? d?.event?.instance_code;
        log('approval event', code, d?.status ?? d?.event?.status);
        if (code) this.onApprovalEvent(String(code)).catch(e => log('approval handling failed', (e as Error).message));
      },
    } as any);
    this.ws.start({ eventDispatcher: dispatcher });
    log('long connection started');
    await this.resolveAdmins();
    await this.flow.loadReviewers();
    const poll = () => this.pollApprovals();
    await poll();
    if (!this.timers) return;
    setInterval(() => { poll().catch(() => {}); }, 60_000);
    this.scheduler.start();
    this.trash.start();
    // Executors going offline or coming back are events too (their state is only known by looking).
    const executors = () => this.triggers.checkExecutors(this.store.listExecutors().filter(e => e.status === 'approved').map(e => ({ name: e.name, machine: e.machine, online: this.hub.online(e) })));
    executors();
    setInterval(executors, 60_000).unref?.();
  }

  /** Emails are resolved through Amber's own app (needs contact:user.id:readonly); union_ids are taken as-is. */
  async resolveAdmins(): Promise<void> {
    const ids = new Set<string>();
    const emails: string[] = [];
    for (const a of this.cfg.admins) (a.startsWith('on_') ? ids.add(a) : emails.push(a));
    if (emails.length) {
      try {
        const r = await this.client.contact.v3.user.batchGetId({ params: { user_id_type: 'union_id' }, data: { emails } }) as any;
        const list: any[] = r?.data?.user_list ?? [];
        for (const e of emails) {
          const hit = list.find(u => u.email === e && u.user_id);
          if (hit) ids.add(hit.user_id); else log('admin email not resolved', e);
        }
      } catch (e: any) {
        log('admin email lookup failed (missing contact:user.id:readonly?)', e?.response?.data?.code ?? e?.message);
      }
    }
    this.adminUnionIds = ids;
    log('admins resolved', ids.size, 'of', this.cfg.admins.length, 'entries');
  }

  private isAdmin(unionId: string): boolean {
    return this.adminUnionIds.has(unionId);
  }

  /** Admin-only chat commands: change a command's scope, or list every command. Returns true when handled. */
  private async adminCommand(parts: string[], caller: Caller, messageId: string, inThread: boolean): Promise<boolean> {
    // #9: commands are called apps now; the old word keeps working.
    const verb = parts[0] === '所有指令' ? '所有应用' : parts[0];
    const verbs = ['全局', '设为全局', '取消全局', '设为本地', '所有应用', '执行端', '撤销执行端'];
    if (!verbs.includes(verb)) return false;
    if (!this.isAdmin(caller.unionId)) {
      await this.replyCard(messageId, inThread, errorCard('Amber', verb.includes('执行端') ? '只有管理员可以管理执行端' : '只有管理员可以修改应用的执行范围'));
      return true;
    }
    if (verb === '执行端') {
      await this.replyCard(messageId, inThread, executorListCard(this.store.listExecutors().map(e => ({ e, online: this.hub.online(e) }))));
      return true;
    }
    if (verb === '撤销执行端') {
      const e = parts[1] ? this.hub.revoke(parts[1], caller.unionId) : undefined;
      await this.replyCard(messageId, inThread, e ? infoCard('执行端已撤销', `「${e.name}」已撤销：不会再给它派任务，正在等的任务立即失败。要恢复，需要在那台机器上重新生成密钥并再次批准。`) : errorCard('Amber', parts[1] ? `没有已批准的执行端叫「${parts[1]}」` : '用法：撤销执行端 <名称>'));
      return true;
    }
    if (verb === '所有应用') {
      const rows = this.store.listAll().filter(c => c.status === 'active');
      const lines = rows.map(c => `- **${c.name}**（${c.id}）· ${c.global ? '全局' : c.scopeType === 'p2p' ? '私聊' : '群'} · 创建于 ${c.chatId}`);
      await this.replyCard(messageId, inThread, infoCard('所有生效的应用', lines.join('\n') || '（没有）'));
      return true;
    }
    const target = parts[1];
    if (!target) {
      await this.replyCard(messageId, inThread, errorCard('Amber', `用法：${verb} <应用名或 id>`));
      return true;
    }
    const all = this.store.listAll().filter(c => c.status === 'active');
    let cmd = all.find(c => c.id === target);
    if (!cmd) {
      const visible = visibleCommands(this.store, caller).filter(c => c.name === target);
      const sameName = all.filter(c => c.name === target);
      cmd = visible[0] ?? (sameName.length === 1 ? sameName[0] : undefined);
      if (!cmd && sameName.length > 1) {
        await this.replyCard(messageId, inThread, errorCard('Amber', `有 ${sameName.length} 个叫「${target}」的应用，请改用 id（发「所有应用」查看）`));
        return true;
      }
    }
    if (!cmd) {
      await this.replyCard(messageId, inThread, errorCard('Amber', `没有找到应用「${target}」`));
      return true;
    }
    const toGlobal = verb === '全局' || verb === '设为全局';
    if (toGlobal && cmd.script.env) {
      await this.replyCard(messageId, inThread, errorCard('Amber', ENV_NOT_GLOBAL));
      return true;
    }
    if (toGlobal && cmd.selfApproved) {
      await this.replyCard(messageId, inThread, errorCard('Amber', SELF_USE_ONLY));
      return true;
    }
    if (toGlobal && !cmd.global && this.store.listActiveGlobal().some(g => g.name === cmd!.name)) {
      await this.replyCard(messageId, inThread, errorCard('Amber', `已经有一个全局应用叫「${cmd.name}」，不能重名`));
      return true;
    }
    this.store.setGlobal(cmd.id, toGlobal);
    this.store.audit(caller.unionId, toGlobal ? 'scope.promote' : 'scope.demote', { id: cmd.id, name: cmd.name });
    log('scope', toGlobal ? 'promote' : 'demote', cmd.id, cmd.name);
    await this.replyCard(messageId, inThread, infoCard('执行范围已修改', toGlobal
      ? `「${cmd.name}」（${cmd.id}）已设为**全局**：Amber 所在的任何群和私聊都能使用。${cmd.script.secrets?.length ? `\n\n⚠️ 这个应用使用密钥（${cmd.script.secrets.join('、')}）：设为全局后，任何地方执行都会用到同一份密钥。` : ''}`
      : `「${cmd.name}」（${cmd.id}）已改回**只在创建处可用**。`));
    return true;
  }

  private firstTime(key: string): boolean {
    const now = Date.now();
    for (const [k, t] of this.seen) if (now - t > 10 * 60_000) this.seen.delete(k);
    if (this.seen.has(key)) return false;
    this.seen.set(key, now);
    return true;
  }

  private async chatType(chatId: string): Promise<'group' | 'p2p'> {
    const cached = this.chatTypeCache.get(chatId);
    if (cached) return cached;
    const r = await this.client.im.v1.chat.get({ path: { chat_id: chatId } }) as any;
    const mode = r?.data?.chat_mode === 'p2p' ? 'p2p' : 'group';
    this.chatTypeCache.set(chatId, mode);
    return mode;
  }

  private scopeLabel(caller: Caller): string {
    return caller.chatType === 'p2p' ? '你的私聊里' : '你在本群';
  }

  /** Every card Amber sends or updates ends with the footer an admin set on the website. */
  private footed<T>(card: T): T { return withFooter(card, cardFooter(this.store)); }

  private async replyCard(messageId: string, inThread: boolean, card: object): Promise<void> {
    await this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { msg_type: 'interactive', content: JSON.stringify(this.footed(card)), reply_in_thread: inThread },
    });
  }

  private async onMessage(d: any): Promise<void> {
    const msg = d.message;
    const sender = d.sender;
    if (!msg || !sender) return;
    if (sender.sender_type !== 'user') return; // bots never trigger Amber
    if (!this.firstTime(`m:${msg.message_id}`)) return;
    const chatType: 'group' | 'p2p' = msg.chat_type === 'p2p' ? 'p2p' : 'group';
    const mentions: any[] = msg.mentions ?? [];
    if (chatType === 'group' && !mentions.some(m => m?.id?.open_id === this.botOpenId)) return;
    if (msg.message_type !== 'text') return;
    let text = '';
    try { text = JSON.parse(msg.content).text ?? ''; } catch { return; }
    for (const m of mentions) text = text.split(m.key).join(' ');
    text = text.trim();
    const caller: Caller = {
      unionId: sender.sender_id?.union_id ?? '',
      openId: sender.sender_id?.open_id,
      chatId: msg.chat_id,
      chatType,
      channel: 'bot',
    };
    if (!caller.unionId) return;
    this.chatTypeCache.set(msg.chat_id, chatType);
    const inThread = !!msg.thread_id;
    log('message', chatType, msg.chat_id, inThread ? `thread ${msg.thread_id}` : '', JSON.stringify(text.slice(0, 80)));

    const parts = splitArgs(text);
    if (parts.length > 0 && await this.adminCommand(parts, caller, msg.message_id, inThread)) return;
    if (parts.length === 1 && ['登录', '登录网站', 'login', '退出网站', 'logout'].includes(parts[0].toLowerCase())) {
      await this.webLogin(parts[0].toLowerCase(), caller, msg.message_id, inThread);
      return;
    }
    if (parts.length === 1 && LARK_AUTH_VERBS.includes(parts[0])) {
      await this.larkAuth(parts[0], caller, msg.message_id, inThread);
      return;
    }
    if (parts.length === 2 && ['下线', 'retire'].includes(parts[0].toLowerCase())) {
      try {
        const cmd = findManageable(this.store, caller, parts[1], this.isAdmin(caller.unionId));
        // Check the permission now so nobody gets a confirmation they cannot use (D44).
        if (cmd.ownerUnionId !== caller.unionId && !this.isAdmin(caller.unionId)) throw new AmberError('forbidden', '只有应用的创建人或管理员可以下线');
        const pages = this.pages.usedBy(cmd);
        // The whole chat reads this card: which pages they are is on the website.
        if (pages.length) throw new AmberError('in_use', `不能下线「${cmd.name}」：有 ${pages.length} 个页面还在使用它。请先删除这些页面，或让页面不再使用它。是哪些页面，在网站的「应用信息」里看`);
        const schedules = this.store.schedulesOfCommand(cmd.id).length;
        await this.replyCard(msg.message_id, inThread, retireConfirmCard(cmd, schedules, caller.unionId, Date.now(), this.apps.appOfOriginal(cmd)?.status === 'listed'));
      } catch (e) {
        await this.replyCard(msg.message_id, inThread, errorCard('Amber', e instanceof AmberError ? e.message : '出错了'));
      }
      return;
    }
    if (parts.length === 2 && ['设置密钥', '密钥', 'secrets'].includes(parts[0].toLowerCase())) {
      try { await this.secretEntry(parts[1], caller, msg.message_id, inThread); }
      catch (e) { await this.replyCard(msg.message_id, inThread, errorCard('Amber', e instanceof AmberError ? e.message : '出错了')); }
      return;
    }
    if (parts.length === 1 && ['定时任务', '定时', 'schedules'].includes(parts[0].toLowerCase())) {
      await this.replyCard(msg.message_id, inThread, this.scheduleList(caller));
      return;
    }
    if (parts.length === 0 || ['帮助', 'help', '列表', 'list', '应用', '指令'].includes(parts[0].toLowerCase())) {
      await this.replyCard(msg.message_id, inThread, this.appList(caller));
      return;
    }
    let cmd: CommandRow;
    try {
      cmd = findUsable(this.store, caller, parts[0].replace(/^\//, ''));
    } catch (e) {
      if (e instanceof AmberError && e.code === 'not_found' && await this.guide(text, caller, msg.message_id, inThread)) return;
      await this.replyCard(msg.message_id, inThread, errorCard('Amber', e instanceof AmberError ? e.message : '出错了'));
      return;
    }
    const positional = parts.slice(1);
    const raw: Record<string, string> = {};
    const params = runParams(cmd.params);
    params.forEach((p, i) => { if (positional[i] !== undefined) raw[p.name] = positional[i]; });
    // confirm = true: never run from a one-line shortcut; show the confirmation form, prefilled.
    if (cmd.options.confirm || (positional.length === 0 && params.some(p => p.required && p.default === undefined))) {
      await this.replyCard(msg.message_id, inThread, formCard({ ...cmd, name: shownName(cmd) }, raw));
      return;
    }
    // Reply with a "running" card first, then patch it with the result.
    const sent = await this.client.im.v1.message.reply({
      path: { message_id: msg.message_id },
      data: { msg_type: 'interactive', content: JSON.stringify(this.footed(runningCard(shownName(cmd), caller.openId))), reply_in_thread: inThread },
    }) as any;
    const cardMessageId: string | undefined = sent?.data?.message_id;
    const final = await this.execute(cmd, raw, caller);
    if (cardMessageId) await this.patch(cardMessageId, final);
  }

  /** Nothing matched: let the guide suggest what the person meant (assist.ts). False when it is off or had no answer. */
  private async guide(text: string, caller: Caller, messageId: string, inThread: boolean): Promise<boolean> {
    const a = this.assistant;
    if (!a || !a.take(caller.unionId)) return false;
    const r = await this.client.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: 'interactive', content: JSON.stringify(this.footed(assistThinkingCard())), reply_in_thread: inThread } }).catch(() => undefined) as any;
    const cardId: string | undefined = r?.data?.message_id;
    const apps = visibleCommands(this.store, caller);
    const g = await a.guide(caller.unionId, text, apps, { chatId: caller.chatId, chatType: caller.chatType });
    if (!g) {
      if (cardId) await this.patch(cardId, errorCard('Amber', `没有对上命令或应用名。发「帮助」看${this.scopeLabel(caller)}能用的应用。`));
      return !!cardId;
    }
    const next = g.kind === 'app' ? `👉 应用「${g.cmd.name}」：下面的表单已按你的话预填，核对后点「执行」。`
      : g.kind === 'amber' ? `👉 发送：**${g.command}**`
      : `👉 发「帮助」看${this.scopeLabel(caller)}能用的应用。`;
    const card = assistCard(g.reply, next, ASSIST_DOCS);
    if (cardId) await this.patch(cardId, card); else await this.replyCard(messageId, inThread, card);
    if (g.kind === 'app') await this.replyCard(messageId, inThread, formCard(g.cmd, g.args));
    return true;
  }

  /** D34: website login by chatting with Amber. The link only ever appears in the person's own
   *  private chat with Amber: asked in a group, Amber sends it there and says so in the group (D43). */
  private async webLogin(verb: string, caller: Caller, messageId: string, inThread: boolean): Promise<void> {
    const inGroup = caller.chatType !== 'p2p';
    // From the menu (no message to reply to): everything goes to the person's private chat.
    const fromMenu = !messageId;
    const say = (card: object) => fromMenu ? this.flow.send({ unionId: caller.unionId }, card).then(() => {}) : this.replyCard(messageId, inThread, card);
    if (verb === '退出网站' || verb === 'logout') {
      const n = this.store.revokeWebSessionsOf(caller.unionId);
      this.store.audit(caller.unionId, 'web.logout_all', { sessions: n });
      await say(infoCard('已退出网站', n ? `已让你在所有浏览器里的 ${n} 个登录失效。` : '你当前没有登录中的浏览器。'));
      return;
    }
    if (this.store.recentWebLogins(caller.unionId, 3600_000) >= 10) {
      await say(errorCard('网站登录', '一小时内申请登录太多次了，请稍后再试'));
      return;
    }
    if (inGroup && !caller.unionId) return;
    const token = newToken();
    const h = hashToken(token);
    this.store.insertWebLogin(h, caller.unionId, caller.openId ?? null);
    const url = `${this.cfg.webBaseUrl}/login?t=${token}`;
    const card = {
      schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: 'Amber · 登录网站' }, template: 'orange' },
      body: { elements: [
        { tag: 'markdown', content: '点下面的按钮，在浏览器里登录 Amber 网站。\n<font color="grey">链接 5 分钟内有效、只能用一次。**不要转发给别人**——拿到链接的人就能以你的身份登录。</font>' },
        { tag: 'button', text: { tag: 'plain_text', content: '打开 Amber 网站' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: url }] },
      ] },
    };
    let sentId: string | undefined;
    if (inGroup || fromMenu) {
      // Never into the group: anyone there could open the link. Send it to the person's private chat.
      try { sentId = await this.flow.send({ unionId: caller.unionId }, card); } catch (e: any) { log('login dm failed', e?.response?.data?.code ?? e?.message); }
      if (!sentId) {
        this.store.consumeWebLogin(h, LOGIN_TTL_MS + 60_000); // burn the unsent link
        if (!fromMenu) await this.replyCard(messageId, inThread, errorCard('网站登录', '没能给你发私聊消息。请直接私聊 Amber 发送「登录」。'));
        return;
      }
      if (!fromMenu) await this.replyCard(messageId, inThread, infoCard('网站登录', '登录链接已私聊发给你，请到和 Amber 的私聊里打开。链接只在私聊里发，不会出现在群里。'));
    } else {
      const r = await this.client.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: 'interactive', content: JSON.stringify(this.footed(card)), reply_in_thread: inThread } }) as any;
      sentId = r?.data?.message_id;
    }
    if (sentId) this.store.setWebLoginMessage(h, sentId);
    this.store.audit(caller.unionId, 'web.login_link', inGroup ? { requestedIn: caller.chatId } : {});
    this.expireLoginCard(h, sentId);
  }

  /** The guide for unmatched messages (assist.ts), set by app.ts when the large-model service is on. */
  assistant?: Assistant;

  /** Drafts whose trial run is under way (one at a time per draft). */
  private trialsRunning = new Set<string>();

  /** Feishu user identity (D54), set by app.ts. */
  larkUser?: LarkUserVault;

  /** 「授权飞书」/「撤销飞书授权」/「飞书授权状态」(D54). The authorization link only ever appears in the person's own
   *  private chat, like the login link; asked in a group, Amber sends it there and says so. */
  /** The bot menu (D57) in the private chat with Amber: no typing needed for the everyday entries. */
  async onMenu(d: any): Promise<void> {
    const unionId: string = d?.operator?.operator_id?.union_id ?? '';
    const openId: string | undefined = d?.operator?.operator_id?.open_id;
    const key = String(d?.event_key ?? '');
    if (!unionId) return;
    if (!this.firstTime(`menu:${unionId}:${key}:${d?.timestamp ?? ''}`)) return;
    log('menu', key, unionId.slice(0, 12));
    // 「打开网站」 as a pushed event: the one-time login link (a plain jump link cannot carry a per-person token).
    if (key === 'amber_login') { await this.webLogin('登录', { unionId, openId, chatId: '', chatType: 'p2p', channel: 'bot' }, '', false); return; }
    if (key === 'amber_auth') { await this.larkAuth('授权飞书', { unionId, openId, chatId: '', chatType: 'p2p', channel: 'bot' }, '', false); return; }
    if (key !== 'amber_apps' && key !== 'amber_schedules') {
      await this.flow.send({ unionId }, infoCard('Amber', '这个菜单项 Amber 还不认识。可以发「应用」查看能用的应用。'));
      return;
    }
    // In a private chat, what is visible depends on the person only (their private-chat apps and the global ones), so the
    // chat id the menu event does not carry is not needed; buttons on the card are handled in the chat they land in.
    const caller: Caller = { unionId, openId, chatId: '', chatType: 'p2p', channel: 'bot' };
    await this.flow.send({ unionId }, key === 'amber_apps' ? this.appList(caller) : this.scheduleList(caller));
  }

  private async larkAuth(verb: string, caller: Caller, messageId: string, inThread: boolean): Promise<void> {
    // From the menu there is no message to reply to: the cards go to the person's private chat.
    if (!messageId) {
      const ok = await this.larkAuthDm(verb, caller);
      if (!ok) log('lark auth from menu failed', caller.unionId.slice(0, 12));
      return;
    }
    const v = this.larkUser;
    if (!v) { await this.replyCard(messageId, inThread, errorCard('授权飞书', '飞书用户身份服务没有启用')); return; }
    if (verb === '撤销飞书授权') {
      const had = v.revoke(caller.unionId);
      await this.replyCard(messageId, inThread, infoCard('撤销飞书授权', had ? '已删除你的飞书授权。以你的飞书身份运行的应用，之后由你执行时会被拒绝，直到你重新授权。' : '你当前没有飞书授权。'));
      return;
    }
    if (verb === '飞书授权状态') {
      const st = v.status(caller.unionId);
      await this.replyCard(messageId, inThread, infoCard('飞书授权状态', st.authorized
        ? `已授权，${st.scopes.length} 项用户权限，最近更新于 ${formatAtDefault(st.updatedAt!)}。\n需要时发「撤销飞书授权」。`
        : '还没有授权（或授权已失效）。需要时发「授权飞书」。'));
      return;
    }
    const inGroup = caller.chatType !== 'p2p';
    let started: Awaited<ReturnType<LarkUserVault['start']>>;
    let cardId: string | undefined;
    const outcomes: AuthOutcome[] = [];
    const onDone = (o: AuthOutcome) => { outcomes.push(o); if (cardId) this.patch(cardId, larkAuthDoneCard(o)).catch(() => {}); };
    try { started = await v.start(caller.unionId, onDone); }
    catch (e) { await this.replyCard(messageId, inThread, errorCard('授权飞书', `发起授权失败：${(e as Error).message}`)); return; }
    const card = larkAuthCard(started);
    if (inGroup) {
      try { cardId = await this.flow.send({ unionId: caller.unionId }, card); } catch (e: any) { log('lark auth dm failed', e?.response?.data?.code ?? e?.message); }
      if (!cardId) { v.cancel(caller.unionId); await this.replyCard(messageId, inThread, errorCard('授权飞书', '没能给你发私聊消息。请直接私聊 Amber 发送「授权飞书」。')); return; }
      await this.replyCard(messageId, inThread, infoCard('授权飞书', '授权链接已私聊发给你，请到和 Amber 的私聊里打开。'));
    } else {
      const r = await this.client.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: 'interactive', content: JSON.stringify(this.footed(card)), reply_in_thread: inThread } }) as any;
      cardId = r?.data?.message_id;
    }
    // The flow may have ended before the card existed.
    if (cardId && outcomes.length) await this.patch(cardId, larkAuthDoneCard(outcomes[0])).catch(() => {});
  }

  /** 「授权飞书」 started from the menu: like a request from a group, everything goes to the person's private chat. */
  private async larkAuthDm(verb: string, caller: Caller): Promise<boolean> {
    const v = this.larkUser;
    if (!v) { await this.flow.send({ unionId: caller.unionId }, errorCard('授权飞书', '飞书用户身份服务没有启用')); return false; }
    let cardId: string | undefined;
    const outcomes: AuthOutcome[] = [];
    const onDone = (o: AuthOutcome) => { outcomes.push(o); if (cardId) this.patch(cardId, larkAuthDoneCard(o)).catch(() => {}); };
    let started: Awaited<ReturnType<LarkUserVault['start']>>;
    try { started = await v.start(caller.unionId, onDone); }
    catch (e) { await this.flow.send({ unionId: caller.unionId }, errorCard('授权飞书', `发起授权失败：${(e as Error).message}`)); return false; }
    try { cardId = await this.flow.send({ unionId: caller.unionId }, larkAuthCard(started)); }
    catch (e: any) { log('lark auth dm failed', e?.response?.data?.code ?? e?.message); v.cancel(caller.unionId); return false; }
    if (cardId && outcomes.length) await this.patch(cardId, larkAuthDoneCard(outcomes[0])).catch(() => {});
    return true;
  }

  /** Amber's app gained user scopes after this person authorized: ask them to authorize again, at most once a day. */
  remindLarkScopes(unionId: string, scopes: string[]): void {
    if (!this.larkUser?.shouldRemindScopes(unionId)) return;
    const list = scopes.slice(0, 8).map(s => `\`${s}\``).join('、') + (scopes.length > 8 ? ` 等 ${scopes.length} 项` : '');
    this.flow.send({ unionId }, infoCard('请重新授权飞书', `Amber 新开通了飞书权限（${list}），你上次授权时还没有，用到这些权限的应用由你执行时会失败。请发「授权飞书」（或点私聊菜单「授权飞书」）重新授权一次。（每天最多提醒一次）`))
      .catch((e: any) => log('lark scope reminder failed', e?.response?.data?.code ?? e?.message));
  }

  /** The person's Feishu authorization stopped working while running an app: tell them, at most once a day (D54). */
  remindLarkAuth(unionId: string): void {
    if (!this.larkUser?.shouldRemind(unionId)) return;
    this.flow.send({ unionId }, infoCard('飞书授权已失效', '你的飞书授权已失效（被撤销或过期），以你的飞书身份运行的应用暂时无法执行。请发「授权飞书」重新授权。'))
      .catch((e: any) => log('lark auth reminder failed', e?.response?.data?.code ?? e?.message));
  }

  /** Expires a login card visibly once its link can no longer be used. */
  private expireLoginCard(h: string, messageId: string | undefined): void {
    setTimeout(() => {
      if (messageId && this.store.consumeWebLogin(h, LOGIN_TTL_MS + 60_000)) {
        this.patch(messageId, infoCard('登录链接已过期', '这个登录链接没有使用，已失效。需要时请重新发送「登录」。')).catch(() => {});
      }
    }, LOGIN_TTL_MS + 5_000);
  }

  /** 「私聊我免登录链接」on a page's card: a one-time link in the clicker's private chat that logs them in and
   *  lands on the page. Only for people who may open it; the link never appears in the group. */
  private async pageLink(pageId: string, caller: Caller): Promise<object> {
    const p = this.store.getPage(pageId);
    if (!p || !(await this.pages.canView(p, caller.unionId))) return { toast: { type: 'error', content: '你没有这个页面的访问权限：页面创建人可以在网站上设置谁能访问' } };
    if (this.store.recentWebLogins(caller.unionId, 3600_000) >= 10) return { toast: { type: 'error', content: '一小时内申请登录太多次了，请稍后再试' } };
    const token = newToken();
    const h = hashToken(token);
    this.store.insertWebLogin(h, caller.unionId, caller.openId ?? null, `/p/${p.id}/`);
    const card = {
      schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: `Amber · 打开页面：${this.pages.label(p)}` }, template: 'orange' },
      body: { elements: [
        { tag: 'markdown', content: '点下面的按钮，在浏览器里打开页面，同时登录 Amber 网站。\n<font color="grey">链接 5 分钟内有效、只能用一次。**不要转发给别人**——拿到链接的人就能以你的身份登录。</font>' },
        { tag: 'button', text: { tag: 'plain_text', content: '打开页面' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: `${this.cfg.webBaseUrl}/login?t=${token}` }] },
      ] },
    };
    let sentId: string | undefined;
    try { sentId = await this.flow.send({ unionId: caller.unionId }, card); } catch (e: any) { log('page link dm failed', e?.response?.data?.code ?? e?.message); }
    if (!sentId) {
      this.store.consumeWebLogin(h, LOGIN_TTL_MS + 60_000); // burn the unsent link
      return { toast: { type: 'error', content: '没能给你发私聊消息，请先私聊 Amber 发一句话再试' } };
    }
    this.store.setWebLoginMessage(h, sentId);
    this.store.audit(caller.unionId, 'web.login_link', { page: p.id });
    this.expireLoginCard(h, sentId);
    return { toast: { type: 'success', content: '已私聊发给你，点开就能直接打开页面' } };
  }

  /** Card in the private chat after the link was used. */
  async onLoginUsed(messageId: string, at: number): Promise<void> {
    await this.patch(messageId, infoCard('已登录网站', `这个链接已于 ${formatAtDefault(at)} 使用，不能再次使用。\n如果不是你本人操作，请立即发送「退出网站」。`));
  }

  /** The bots in a chat other than Amber, by the open_ids Amber's app knows them by (to @ them). */
  async chatBots(chatId: string): Promise<{ openId: string; name: string }[]> {
    try {
      const b = await this.client.request({ method: 'GET', url: `/open-apis/im/v1/chats/${chatId}/members/bots` }) as any;
      return (b?.data?.items ?? []).filter((m: any) => m.bot_id && m.bot_id !== this.botOpenId).map((m: any) => ({ openId: String(m.bot_id), name: String(m.bot_name ?? '') }));
    } catch (e: any) {
      log('chat bots unavailable', chatId, e?.response?.data?.code ?? e?.message);
      return [];
    }
  }

  private chatNameCache = new Map<string, string>();

  async chatName(chatId: string): Promise<string | undefined> {
    if (this.chatNameCache.has(chatId)) return this.chatNameCache.get(chatId);
    try {
      const r = await this.client.im.v1.chat.get({ path: { chat_id: chatId } }) as any;
      const n = r?.data?.name;
      if (n) this.chatNameCache.set(chatId, n);
      return n;
    } catch { return undefined; }
  }

  private scheduleList(caller: Caller): object {
    // Your own schedules (#4): in a group, those in this group; in the private chat, your private-chat ones.
    const rows = caller.chatType === 'p2p'
      ? this.store.schedulesByCreator(caller.unionId).filter(s => s.chatType === 'p2p')
      : this.store.schedulesInChat(caller.chatId).filter(s => s.creatorUnionId === caller.unionId);
    return this.scheduler.listCard(rows, caller.unionId, caller.chatType === 'p2p' ? '你的私聊' : '本群');
  }

  /** What the person can use here, their apps with only a 开发版 last. */
  private appList(caller: Caller): object {
    return listCard([...visibleCommands(this.store, caller), ...devOnly(this.store, caller).map(c => ({ ...c, name: shownName(c) }))], this.scopeLabel(caller));
  }

  private async execute(cmd: CommandRow, raw: Record<string, string | undefined>, caller: Caller, viaForm = false): Promise<object> {
    const name = shownName(cmd);
    try {
      const r = await runCommand(this.store, cmd, raw, caller, { city: () => this.cityOf(caller.unionId), signer: this.signer }, { viaForm, dev: cmd.status !== 'active' });
      if (!r.ok) return errorCard(name, `执行失败：${r.error}`, cmd.id);
      return resultCard(name, caller.openId, r.blocks, r.runId, r.elapsedMs, cmd.id, cmd.global && !!cmd.script.secrets?.length, await this.mentionsFor(caller.chatId, caller.chatType, r.blocks));
    } catch (e) {
      return errorCard(name, e instanceof AmberError ? e.message : `出错了：${(e as Error).message}`, cmd.id);
    }
  }

  private nameCache = new Map<string, string>();

  async nameOf(unionId: string): Promise<string | undefined> {
    return this.nameCache.get(unionId) ?? this.nameNow(unionId);
  }

  /** Asks Feishu, whatever name is remembered. Undefined when it does not answer within 3 seconds. */
  nameNow(unionId: string): Promise<string | undefined> {
    return Promise.race([this.askName(unionId), new Promise<undefined>(r => setTimeout(() => r(undefined), 3000).unref())]);
  }

  private async askName(unionId: string): Promise<string | undefined> {
    try {
      const r = await this.client.contact.v3.user.get({ path: { user_id: unionId }, params: { user_id_type: 'union_id' } }) as any;
      const n = r?.data?.user?.name;
      if (n) this.nameCache.set(unionId, n);
      return n;
    } catch { return undefined; }
  }

  private cityCache = new Map<string, { city?: string; at: number }>();
  /** message id → when Feishu says it was sent (cardTooOld). */
  private cardSentAt = new Map<string, number>();

  /** Office city from the Feishu directory, via Amber's own app. Needs the contact permission for city/work_station. */
  async cityOf(unionId: string): Promise<string | undefined> {
    const hit = this.cityCache.get(unionId);
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.city;
    let city: string | undefined;
    try {
      const r = await this.client.contact.v3.user.get({ path: { user_id: unionId }, params: { user_id_type: 'union_id' } }) as any;
      const u = r?.data?.user ?? {};
      city = (u.city || u.work_station || '').trim() || undefined;
    } catch (e: any) {
      log('city lookup failed', e?.response?.data?.code ?? e?.message);
    }
    this.cityCache.set(unionId, { city, at: Date.now() });
    return city;
  }

  /** Returns false when Feishu refused the update (the card then still shows its old content). */
  private async patch(messageId: string, card: object): Promise<boolean> {
    try {
      await this.client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(this.footed(card)) } });
      return true;
    } catch (e: any) {
      log('patch failed', messageId, e?.response?.data ? JSON.stringify(e.response.data) : e?.message);
      return false;
    }
  }

  /** Feishu updates a card only within 14 days of sending it (a click on an older card answered with a new card leaves
   *  it as it was: 11-24, 「Simba额度与负载」 from 11-07 never showed its form). The next step then goes out as a new card. */
  private async onCardAction(d: any): Promise<object | undefined> {
    const messageId: string | undefined = d.context?.open_message_id;
    // Where later updates of this card go (a run's result, a trial's): this card, or the new one sent for it.
    let settle!: (id: string | undefined) => void;
    const target = new Promise<string | undefined>(r => { settle = r; });
    let settled = false;
    try {
      const [res, old] = await Promise.all([this.handleCardAction(d, target), messageId ? this.cardTooOld(messageId) : Promise.resolve(false)]);
      // A step that finishes in the background (提交审核) answers with a toast only; on an old card its later update
      // needs a card of its own to land on, so it names one here (never sent to Feishu as part of the answer).
      const later = (res as any)?.[STALE_PLACEHOLDER];
      if (later) delete (res as any)[STALE_PLACEHOLDER];
      const card = (res as any)?.card?.data ?? later;
      if (!old || !card || !messageId) return res;
      // Sent in the background: the callback has to be answered within about 3 seconds, and the step itself may
      // already have used most of them.
      settled = true;
      void this.client.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: false } }).then(
        (r: any) => settle(r?.data?.message_id),
        (e: any) => { log('stale card reply failed', messageId, e?.response?.data?.code ?? e?.message); settle(undefined); },
      );
      return { toast: { type: 'info', content: '这张卡片发出已超过 14 天，飞书不再允许更新，新的卡片会发在下面' } };
    } finally { if (!settled) settle(messageId); }
  }

  /** Sent more than STALE_CARD_MS ago. Looked up once per message (the time never changes), within a short wait:
   *  unknown counts as recent, which is how every card was treated before. */
  private async cardTooOld(messageId: string): Promise<boolean> {
    let sentAt = this.cardSentAt.get(messageId);
    if (sentAt === undefined) {
      const get = this.client.im.v1.message.get({ path: { message_id: messageId } }).then((r: any) => Number(r?.data?.items?.[0]?.create_time) || undefined, (e: any) => { log('card time lookup failed', messageId, e?.response?.data?.code ?? e?.message); return undefined; });
      let timer: NodeJS.Timeout | undefined;
      sentAt = await Promise.race([get, new Promise<undefined>(r => { timer = setTimeout(() => r(undefined), CARD_TIME_WAIT_MS); })]).finally(() => clearTimeout(timer));
      if (sentAt === undefined) return false;
      if (this.cardSentAt.size >= 10_000) this.cardSentAt.clear();
      this.cardSentAt.set(messageId, sentAt);
    }
    return Date.now() - sentAt > STALE_CARD_MS;
  }

  private async handleCardAction(d: any, target: Promise<string | undefined>): Promise<object | undefined> {
    const op = d.operator ?? {};
    const value = d.action?.value ?? {};
    const chatId: string | undefined = d.context?.open_chat_id;
    const messageId: string | undefined = d.context?.open_message_id;
    if (!op.union_id || !chatId) return { toast: { type: 'error', content: '无法识别操作人' } };
    const key = `a:${d.event_id ?? ''}:${messageId}:${JSON.stringify(value)}:${op.union_id}`;
    if (d.event_id && !this.firstTime(key)) return undefined;
    const caller: Caller = { unionId: op.union_id, openId: op.open_id, chatId, chatType: await this.chatType(chatId), channel: 'bot' };
    log('card action', value.a, value.c ?? '', caller.chatType, chatId);
    const raw = (card: object) => ({ card: { type: 'raw', data: this.footed(card) } });
    try {
      if (value.a === 'claim_try') {
        // Trial runs can take longer than the callback window: answer now, patch the card when done. Until then
        // the card says it is running (no buttons), and another click on the same draft does not start a second run.
        const id = String(value.c);
        this.flow.checkClaimer(id, caller);
        if (this.trialsRunning.has(id)) return { toast: { type: 'info', content: '试运行还在进行中，结果会更新在这张卡片上，不用重复点击' } };
        const draft = this.store.getCommand(id);
        if (draft) this.flow.checkDeclared(draft); // refused as a toast: the card and its buttons stay
        this.trialsRunning.add(id);
        setTimeout(async () => {
          let card: object;
          try { card = await this.flow.onClaimAction('claim_try', id, caller, { city: () => this.cityOf(caller.unionId), signer: this.signer }, d.action?.form_value ?? {}); }
          catch (e) { card = this.flow.trialRefusedCard(id, e instanceof AmberError ? e.message : '试运行出错'); }
          finally { this.trialsRunning.delete(id); }
          // If Feishu refuses the result card, the card would stay on "running" with no buttons and the
          // draft could be neither submitted nor dropped: put the buttons back without the results.
          const to = await target;
          if (to && !(await this.patch(to, card))) await this.patch(to, this.flow.trialUnshownCard(id, caller));
        }, 300);
        return {
          toast: { type: 'info', content: '试运行已开始，结果会更新在这张卡片上' },
          ...(draft ? raw(trialRunningCard(draft.name, caller.openId, formatAtDefault(Date.now()), timeoutLabel(draft.script.timeoutMs, getLimits(this.store)))) : {}),
        };
      }
      if (value.a === 'claim_submit') {
        // A trial still running is the one that counts: don't submit on an earlier result meanwhile.
        if (this.trialsRunning.has(String(value.c))) return { toast: { type: 'info', content: '试运行还在进行中，等结果出来后再提交审核' } };
        // Creating the review doc and the approval can outlast the callback window. Wait briefly so
        // refusals still come back as a toast; past that, answer now and patch the card when done.
        const work = this.flow.onClaimAction('claim_submit', String(value.c), caller, { city: () => this.cityOf(caller.unionId), signer: this.signer }, {}, String(value.pv ?? ''));
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<'late'>(r => { timer = setTimeout(() => r('late'), this.claimSubmitWaitMs); });
        const first = await Promise.race([work, late]).finally(() => clearTimeout(timer));
        if (first !== 'late') return raw(first);
        void work.then(
          async card => { const to = await target; if (to) await this.patch(to, card); },
          // The command is back to draft, so the claim card stays usable: leave it and reply instead.
          async e => {
            const card = errorCard('提交审核失败', e instanceof AmberError ? e.message : '出错了');
            // On an old card the placeholder sent for it says 正在发起审批: it is the one to correct.
            const to = await target;
            if (to && to !== messageId) await this.patch(to, card);
            else if (messageId) await this.replyCard(messageId, false, card).catch(() => {});
          },
        );
        return { toast: { type: 'info', content: '正在发起审批，结果会更新在这张卡片上' }, [STALE_PLACEHOLDER]: this.footed(infoCard('提交审核', '正在发起审批，结果会更新在这张卡片上。')) };
      }
      if (typeof value.a === 'string' && value.a.startsWith('claim_')) {
        if (value.a === 'claim_self' && this.trialsRunning.has(String(value.c))) return { toast: { type: 'info', content: '试运行还在进行中，等结果出来后再操作' } };
        return raw(await this.flow.onClaimAction(value.a, String(value.c), caller, { city: () => this.cityOf(caller.unionId), signer: this.signer }, {}, String(value.pv ?? '')));
      }
      if (value.a === 'sec_form' || value.a === 'sec_save') {
        return await this.onSecretAction(value.a, String(value.c), caller, d.action?.form_value ?? {});
      }
      if (value.a === 'lst_ok' || value.a === 'lst_no') {
        return raw(await this.apps.onListingReview(value.a, String(value.l), String(d.action?.form_value?.reason ?? ''), caller));
      }
      if (value.a === 'review_ok' || value.a === 'review_no') {
        const reason = String(d.action?.form_value?.reason ?? '');
        return raw(await this.flow.onReviewAction(value.a, String(value.c), String(value.h), reason, caller));
      }
      if (value.a === 'exe_ok' || value.a === 'exe_no') {
        if (!this.isAdmin(caller.unionId)) return { toast: { type: 'error', content: '只有管理员可以批准执行端' } };
        const r = this.hub.decide(String(value.e), String(value.h), value.a === 'exe_ok', caller.unionId);
        log('executor decision', value.a, value.e, r.message);
        if (!r.ok || !r.row) return { toast: { type: 'error', content: r.message } };
        return raw(executorDecidedCard(r.row, (await this.nameOf(caller.unionId)) ?? '管理员'));
      }
      if (value.a === 'preq_ok' && this.pageRequests) {
        this.pageRequests.confirm(String(value.i), caller, String(value.l));
        return raw(closedCard('已确认', 'green', '约 1 分钟内把人加进报表名单，Amber 会通知发起人和看报表的人。'));
      }
      if (value.a === 'preq_stop' && this.pageRequests) {
        this.pageRequests.stop(String(value.i), caller, this.isAdmin(caller.unionId));
        return raw(closedCard('报表审批已停止', 'grey', '不会把人加进报表名单，Amber 会告诉发起人。审批单还在飞书里，可以在那里拒绝或办理，都不会再加人。'));
      }
      if (value.a === 'exe_rv') {
        if (!this.isAdmin(caller.unionId)) return { toast: { type: 'error', content: '只有管理员可以撤销执行端' } };
        const e = this.hub.revokeId(String(value.e), caller.unionId);
        if (!e) return { toast: { type: 'error', content: '这个执行端现在不是已批准状态' } };
        return raw(closedCard('执行端已撤销', 'grey', `「${e.name}」已撤销：不会再给它派任务。要恢复，需要在那台机器上重新生成密钥并再次批准。`));
      }
      if (value.a === 'req_ok' || value.a === 'req_no') {
        return raw(await this.agent.onClick(value.a === 'req_ok', String(value.r), caller, chatId, messageId));
      }
      // `amber read`: allow for the time picked on the card, or end such a grant early.
      if (value.a === 'ar_hours') {
        return raw(await this.agent.onClick(true, String(value.r), caller, chatId, messageId, { hours: String(d.action?.form_value?.hours ?? '') }));
      }
      if (value.a === 'ar_revoke') return raw(this.agent.revokeGrant(String(value.g), caller));
      if (value.a === 'rs_ok' || value.a === 'rs_no') return raw(await this.onReassignClick(value, caller));
      if (value.a === 'pg_open') return await this.pageLink(String(value.p), caller);
      if (value.a === 'tg_ok' || value.a === 'tg_no') return raw(this.triggers.onClick(value.a === 'tg_ok', String(value.t), caller));
      if (value.a === 'pg_ok' || value.a === 'pg_no') return raw(await this.pages.onClick(value.a === 'pg_ok', String(value.p), Number(value.v), caller, chatId));
      if (value.a === 'cl_ok' || value.a === 'cl_no') return raw(await this.onCloneClick(value, d.action?.form_value ?? {}, caller));
      if (value.a === 'sch_rebind' || value.a === 'sch_drop') {
        const s = this.store.getSchedule(String(value.s));
        if (!s) throw new AmberError('not_found', '定时任务已不存在');
        if (value.a === 'sch_rebind') return raw(this.scheduler.rebind(s, String(value.c), caller));
        if (!this.scheduler.canManage(s, caller.unionId)) throw new AmberError('forbidden', '只有定时任务的创建人或管理员可以操作');
        this.scheduler.remove(s, caller.unionId);
        return raw(infoCard('定时任务已删除', `定时任务 ${s.id} 已删除。`));
      }
      // Cards from before #4: a schedule can no longer be taken over, only its creator can run the command.
      if (value.a === 'sch_takeover') return raw(closedCard('不能接手', 'grey', '应用只有创建人自己能执行，定时任务不能再由别人接手。需要的话，等这个应用上架后从 Amber Store 安装一份，再建自己的定时任务。'));
      if (typeof value.a === 'string' && value.a.startsWith('sch_')) {
        const s = this.store.getSchedule(String(value.s));
        if (!s) throw new AmberError('not_found', '定时任务已不存在');
        if (!this.scheduler.canManage(s, caller.unionId)) throw new AmberError('forbidden', '只有创建人或管理员可以操作');
        if (s.chatType === 'group' && s.chatId !== chatId) throw new AmberError('forbidden', '请在原来的群里操作');
        if (value.a === 'sch_pause') this.scheduler.pauseBy(s, caller.unionId, '手动暂停');
        else if (value.a === 'sch_resume') this.scheduler.resume(s, caller.unionId);
        else if (value.a === 'sch_del') this.scheduler.remove(s, caller.unionId);
        else if (value.a === 'sch_run') {
          // Running it now runs the creator's command: the creator only, not an admin (#4).
          if (s.creatorUnionId !== caller.unionId) throw new AmberError('forbidden', '只有定时任务的创建人可以立即运行');
          void this.scheduler.runOnce(s, true).catch(e => log('manual schedule run failed', (e as Error).message));
          return { toast: { type: 'info', content: '已开始运行，结果会发到原来的位置' } };
        }
        return raw(this.scheduleList(caller));
      }
      if (value.a === 'retire_ok' || value.a === 'retire_no') {
        if (String(value.u) !== caller.unionId) throw new AmberError('forbidden', '只有发起下线的人能确认');
        if (value.a === 'retire_no') return raw(closedCard('已取消下线', 'grey', '没有下线，应用照常可用。'));
        if (Date.now() - Number(value.t) > RETIRE_CONFIRM_MS) return raw(closedCard('确认已过期', 'grey', '这张确认卡已超过 5 分钟，没有下线。需要时请重新发送「下线 应用名」。'));
        const c = this.store.getCommand(String(value.c));
        if (!c || c.status !== 'active' || c.specHash !== String(value.h)) return raw(closedCard('没有下线', 'grey', '这个应用在确认前已经下线或换了新版本。需要时请重新发送「下线 应用名」。'));
        const r = await this.retire(c.id, caller, (await this.nameOf(caller.unionId)) ?? '创建人');
        return raw(infoCard('应用已下线', `「${r.name}」已下线，不能再执行。${r.schedules ? `它的 ${r.schedules} 个定时任务已暂停，并已通知创建人。` : ''}`));
      }
      if (value.a === 'list') return raw(this.appList(caller));
      if (value.a === 'pick' || value.a === 'dev_open') {
        const c = findUsable(this.store, caller, String(value.c));
        const card = formCard({ ...c, name: shownName(c) });
        if (value.a === 'pick' || !messageId) return raw(card);
        // Below the card it was opened from, which keeps its own buttons.
        await this.replyCard(messageId, false, card);
        return { toast: { type: 'info', content: '已发在下面' } };
      }
      if (value.a === 'run') {
        const cmd = findUsable(this.store, caller, String(value.c));
        const form: Record<string, string> = d.action?.form_value ?? {};
        // Respond within the callback window, then patch the card when execution finishes.
        setTimeout(async () => {
          const final = await this.execute(cmd, form, caller, true);
          const to = await target;
          if (to) await this.patch(to, final);
        }, 300);
        return raw(runningCard(shownName(cmd), caller.openId));
      }
      return { toast: { type: 'warning', content: '未知操作' } };
    } catch (e) {
      // Keep the card as it is (others may still need it); tell only the clicker.
      log('card action rejected', value.a, e instanceof AmberError ? e.code : (e as Error).message);
      return { toast: { type: 'error', content: e instanceof AmberError ? e.message : '出错了' } };
    }
  }
}
