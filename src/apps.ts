// Amber Store (#4). A command that is live can be listed: reviewers approve the listing once, and then anyone can
// install their own copy of it into a group they are in, or into their private chat with Amber, without another
// approval. An installation is an ordinary command owned by the installer, on a line of its own, so its secrets,
// configuration and schedules are the installer's. The command it was listed from is the app's original.
import { getLimits, timeoutLabel } from './limits.ts';
import { randomUUID } from 'node:crypto';
import type { Store, CommandRow, AppRow, ListingRow } from './db.ts';
import { computeSpecHash } from './db.ts';
import type { Flow } from './flow.ts';
import { specSummary, codePanels, reviewRuleText, reviewPassed } from './flow.ts';
import { AmberError, SELF_USE_ONLY, visibleCommands, runParams, configParams } from './engine.ts';
import { sanitizeMarkdown, person, buttonRow } from './cards.ts';
import { describeServices } from './runner.ts';
import { lineDiff } from './diff.ts';

function log(...a: unknown[]): void { console.log(new Date().toISOString(), ...a); }

export interface AppDeps {
  isMember(chatId: string, unionId: string): Promise<boolean | undefined>;
  isAdmin(unionId: string): boolean;
  nameOf(unionId: string): Promise<string | undefined>;
  openIdOf(unionId: string): Promise<string | undefined>;
  /** The website, for links in notifications. */
  webUrl: string;
  resolveUser(email: string): Promise<{ unionId: string } | undefined>;
}

type Who = { unionId: string; openId?: string };

const shell = (title: string, template: string, elements: unknown[]) => ({ schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: title }, template }, body: { elements } });
const btn = (text: string, value: Record<string, string>, type = 'default', extra: Record<string, unknown> = {}) => ({ tag: 'button', text: { tag: 'plain_text', content: text }, type, behaviors: [{ type: 'callback', value }], ...extra });

/** Without a Feishu approval configured, reviewers approve a listing on a card (like a command review). */
export function listingReviewCard(c: CommandRow, l: ListingRow, ownerOpenId: string | undefined, state: { approved: number; total: number; mine?: 'approve' | 'reject'; policy?: 'all' | 'any' }): object {
  const els: unknown[] = [
    { tag: 'markdown', content: `**申请上架到 Amber Store**：上架后其他人可以安装自己的一份（自己的配置项和密钥，以自己的身份执行），安装不再审批。需要 **${reviewRuleText(state.policy ?? 'all', state.total)}**通过，目前已通过 ${state.approved} 位。\n请额外检查：代码里有没有写死只适用于某个群或某个人的内容，这些应该改成配置项。` },
    { tag: 'markdown', content: specSummary(c) },
    ...codePanels(c),
    { tag: 'markdown', content: `**创建人**：${person(ownerOpenId)}　**spec**：\`${c.specHash.slice(0, 12)}\`` },
  ];
  if (state.mine) els.push({ tag: 'markdown', content: state.mine === 'approve' ? '✅ 你已通过' : '❌ 你已驳回' });
  else els.push({
    tag: 'form', name: 'review', elements: [
      { tag: 'input', name: 'reason', label: { tag: 'plain_text', content: '驳回原因' }, label_position: 'left', placeholder: { tag: 'plain_text', content: '驳回时填写' } },
      buttonRow([
        btn('通过', { a: 'lst_ok', l: l.id }, 'primary', { form_action_type: 'submit', name: 'ok' }),
        btn('驳回', { a: 'lst_no', l: l.id }, 'danger', { form_action_type: 'submit', name: 'no' }),
      ]),
    ],
  });
  return shell(`上架审核：${c.name}`, 'purple', els);
}

export const INSTALL_NAME_MAX = 40;

export class AppStore {
  private store: Store;
  private flow: Flow;
  private deps: AppDeps;

  constructor(store: Store, flow: Flow, deps: AppDeps) {
    this.store = store;
    this.flow = flow;
    this.deps = deps;
  }

  /** The app a command was listed from (its original), if any. */
  appOfOriginal(c: CommandRow): AppRow | undefined { return this.store.appByOrigin(c.chatId, c.line); }

  /** Why this command cannot be listed by this person right now; undefined when it can. */
  whyNotListable(c: CommandRow, who: string): string | undefined {
    if (c.status !== 'active') return '应用未生效';
    if (c.ownerUnionId !== who) return '只有应用的创建人可以申请上架';
    if (this.store.installOf(c.id)) return '这是从 Amber Store 安装的应用，不能再上架';
    if (c.selfApproved) return SELF_USE_ONLY;
    if (c.script.env) return '在执行端环境里运行的应用（写了 env）暂时不能上架：环境绑定在某台机器、某个机器人上，装到别处用不了';
    if (this.appOfOriginal(c)) return '已经上架了';
    if (this.store.pendingListingFor(c.id)) return '上架申请正在审核中';
    return undefined;
  }

  /** The creator asks to list a live command: reviewers approve it once, in Feishu approval (or on cards). */
  async requestListing(cmdId: string, who: Who): Promise<{ listingId: string; docUrl?: string }> {
    const c = this.store.getCommand(cmdId);
    if (!c) throw new AmberError('not_found', '没有找到这个应用');
    const why = this.whyNotListable(c, who.unionId);
    if (why) throw new AmberError('not_listable', why);
    if (computeSpecHash(c) !== c.specHash) throw new AmberError('spec_mismatch', '应用定义与审核通过的版本不一致');
    if (this.flow.reviewers.length === 0) throw new AmberError('no_reviewers', '审核人名单未配置或无法解析，暂时不能上架');
    const l = this.store.insertListing({ commandId: c.id, specHash: c.specHash, requestedBy: who.unionId });
    this.store.audit(who.unionId, 'app.listing_request', { listingId: l.id, commandId: c.id, name: c.name, specHash: c.specHash });
    const review = this.flow.review;
    if (review?.enabled) {
      const openId = who.openId ?? await this.deps.openIdOf(who.unionId);
      if (!openId) { this.store.updateListing(l.id, { status: 'canceled', reason: 'no_open_id' }); throw new AmberError('no_open_id', '无法识别申请人'); }
      if (this.flow.reviewerOpenIds.length !== this.flow.reviewers.length) { this.store.updateListing(l.id, { status: 'canceled', reason: 'reviewers' }); throw new AmberError('no_reviewers', '审核人名单无法解析成飞书账号，暂时不能上架'); }
      const creator = (await this.deps.nameOf(who.unionId)) ?? '创建人';
      try {
        const doc = await review.createDoc(c, { creator, listing: true });
        const instance = await review.startApproval(c, openId, this.flow.reviewerOpenIds, doc.url, creator, undefined, true);
        this.store.updateListing(l.id, { approvalInstance: instance, docUrl: doc.url, docId: doc.docId });
        log('listing approval started', c.id, instance);
        return { listingId: l.id, docUrl: doc.url };
      } catch (e) {
        this.store.updateListing(l.id, { status: 'canceled', reason: 'approval_failed' });
        throw new AmberError('feishu_review_failed', `发起飞书审批失败：${(e as Error).message.slice(0, 200)}`);
      }
    }
    const ownerOpenId = await this.deps.openIdOf(c.ownerUnionId);
    for (const r of this.flow.reviewers) {
      try { await this.flow.send({ unionId: r }, listingReviewCard(c, l, ownerOpenId, { approved: 0, total: this.flow.reviewers.length, policy: this.flow.policy })); }
      catch (e: any) { log('listing review card failed', r.slice(0, 8), e?.response?.data?.code ?? e?.message); }
    }
    return { listingId: l.id };
  }

  /** Feishu approval result for a listing. Returns false when the instance is not a listing. */
  async onApprovalEvent(instance: string): Promise<boolean> {
    const l = this.store.listingByInstance(instance);
    if (!l) return false;
    const review = this.flow.review;
    if (l.status !== 'pending' || !review?.enabled) return true;
    const inst = await review.getInstance(instance);
    if (inst.approvalCode !== review.cfg.approval!.code) { log('listing approval code mismatch', instance); return true; }
    const note = async (md: string) => { if (l.docId) await review.appendMarkdown(l.docId, md).catch(e => log('doc append failed', (e as Error).message)); };
    if (inst.status === 'APPROVED') {
      const approved = new Set(inst.tasks.filter(t => t.status === 'APPROVED').map(t => t.openId));
      const all = reviewPassed(this.flow.policy, this.flow.reviewerOpenIds, approved);
      if (!all) { log('listing approved but not by all reviewers', l.id); this.store.audit(null, 'app.listing_check_failed', { listingId: l.id, instance }); return true; }
      await this.approve(l, 'feishu_approval');
      await note(`**${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC：飞书审批通过，已上架到 Amber Store。**`);
    } else if (['REJECTED', 'CANCELED', 'DELETED'].includes(inst.status)) {
      const why = inst.status === 'REJECTED' ? `审核人驳回${inst.comments.length ? `：${inst.comments.join('；')}` : ''}` : '审批已撤回';
      await this.reject(l, why);
      await note(`**${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC：${why}，没有上架。**`);
    }
    return true;
  }

  /** Card review of a listing (no Feishu approval configured): all reviewers must approve; one rejection ends it. */
  async onListingReview(action: string, listingId: string, reason: string, who: Who): Promise<object> {
    if (!this.flow.reviewers.includes(who.unionId)) throw new AmberError('not_reviewer', '你不在审核人名单里');
    const l = this.store.getListing(listingId);
    const c = l ? this.store.getCommand(l.commandId) : undefined;
    if (!l || !c) throw new AmberError('not_found', '上架申请不存在');
    if (l.status !== 'pending') return shell(`上架审核：${c.name}`, 'grey', [{ tag: 'markdown', content: '这张审核卡已失效（已上架、被驳回或已撤回）。' }]);
    const ownerOpenId = await this.deps.openIdOf(c.ownerUnionId);
    if (action === 'lst_no') {
      if (!reason.trim()) throw new AmberError('reason_required', '驳回请填写原因');
      this.store.audit(who.unionId, 'app.listing_reject', { listingId: l.id, reason: reason.trim() });
      await this.reject(l, `审核人驳回：${reason.trim()}`);
      return listingReviewCard(c, l, ownerOpenId, { approved: l.approvedBy.length, total: this.flow.reviewers.length, mine: 'reject', policy: this.flow.policy });
    }
    const approvedBy = [...new Set([...l.approvedBy, who.unionId])].filter(u => this.flow.reviewers.includes(u));
    this.store.updateListing(l.id, { approvedBy });
    this.store.audit(who.unionId, 'app.listing_approve', { listingId: l.id });
    if (reviewPassed(this.flow.policy, this.flow.reviewers, approvedBy)) await this.approve(this.store.getListing(l.id)!, 'card_review');
    return listingReviewCard(c, l, ownerOpenId, { approved: approvedBy.length, total: this.flow.reviewers.length, mine: 'approve', policy: this.flow.policy });
  }

  private async approve(l: ListingRow, via: string): Promise<void> {
    const c = this.store.getCommand(l.commandId);
    // The listed version must still be the live one.
    if (!c || c.status !== 'active' || c.specHash !== l.specHash || computeSpecHash(c) !== c.specHash) {
      await this.reject(l, '审核期间这个应用已更新或下线，没有上架；需要的话请重新申请');
      return;
    }
    if (this.appOfOriginal(c)) { this.store.updateListing(l.id, { status: 'canceled', reason: 'already_listed' }); return; }
    if (!this.store.updateListing(l.id, { status: 'approved' })) return;
    const app = this.store.insertApp({ id: randomUUID().slice(0, 8), name: c.name, description: c.description, maintainerUnionId: c.ownerUnionId, originChatId: c.chatId, originLine: c.line, status: 'listed' });
    const version = this.store.addAppVersion(app.id, c.id, c.specHash, l.docUrl);
    this.store.audit(null, 'app.listed', { appId: app.id, listingId: l.id, commandId: c.id, version, via });
    try { await this.flow.send({ unionId: c.ownerUnionId }, shell(`已上架：${c.name}`, 'green', [{ tag: 'markdown', content: `「${sanitizeMarkdown(c.name, 40)}」已通过上架审核，现在出现在 Amber Store 里，别人可以在网站上安装自己的一份。你的这个应用照常使用，标「已上架」；以后它审核通过的新版本，会成为 Store 里的新版本。` }])); }
    catch (e) { log('listed notice failed', (e as Error).message); }
  }

  private async reject(l: ListingRow, why: string): Promise<void> {
    if (!this.store.updateListing(l.id, { status: 'rejected', reason: why })) return;
    const c = this.store.getCommand(l.commandId);
    this.store.audit(null, 'app.listing_rejected', { listingId: l.id, reason: why });
    if (c) try { await this.flow.send({ unionId: l.requestedBy }, shell(`没有上架：${c.name}`, 'red', [{ tag: 'markdown', content: sanitizeMarkdown(why, 500) }])); }
    catch (e) { log('listing reject notice failed', (e as Error).message); }
  }

  /** The newest version of an app, with the command row holding its reviewed spec. */
  latest(app: AppRow): { version: number; cmd: CommandRow; docUrl: string | null } {
    const v = this.store.appVersions(app.id)[0];
    const cmd = v ? this.store.getCommand(v.commandId) : undefined;
    if (!v || !cmd || cmd.specHash !== v.specHash || computeSpecHash(cmd) !== v.specHash) throw new AmberError('app_broken', '这个应用的版本记录不完整，暂时不能安装');
    return { version: v.version, cmd, docUrl: v.docUrl };
  }

  /** Install an app: a new command in the target chat, owned by the installer, live at once (the code was reviewed
   *  when it was listed). `target`: 'p2p' (the installer's private chat with Amber) or 'group:<chat_id>'. */
  async install(appId: string, who: Who, target: string, name?: string, opts: { dev?: boolean } = {}): Promise<CommandRow> {
    const app = this.store.getApp(appId);
    if (!app || (app.status !== 'listed' && !opts.dev)) throw new AmberError('not_found', '没有这个应用，或它已经下架');
    if (opts.dev) this.checkDev(app, who.unionId);
    const { version, cmd: src } = this.latest(app);
    const n = (name ?? app.name).trim();
    if (!n || n.length > INSTALL_NAME_MAX || /\s/.test(n)) throw new AmberError('bad_name', '名称不能为空、不能有空格、最多 40 个字');
    let chatId: string, scopeType: 'group' | 'p2p';
    if (target === 'p2p') { chatId = `p2p:${who.unionId}`; scopeType = 'p2p'; }
    else {
      const m = /^group:(oc_[A-Za-z0-9]+)$/.exec(target);
      if (!m) throw new AmberError('bad_target', '安装位置不对');
      const member = await this.deps.isMember(m[1], who.unionId);
      if (member !== true) throw new AmberError('forbidden', member === undefined ? 'Amber 暂时无法确认你是否在这个群里' : '只能装到你所在的群');
      chatId = m[1]; scopeType = 'group';
    }
    // Re-read after the await: an app delisted meanwhile takes no new installations.
    const nowApp = this.store.getApp(app.id)!;
    if (opts.dev) this.checkDev(nowApp, who.unionId);
    else if (nowApp.status !== 'listed') throw new AmberError('not_found', '没有这个应用，或它已经下架');
    if (opts.dev) {
      // Development mode: this copy becomes the app's original. It takes the plain name as its line, so a new
      // version submitted in this group under that name is a new version of it (and of the app).
      if (scopeType !== 'group') throw new AmberError('bad_target', '开发模式只能装到群里');
      if (this.store.activeByName(chatId, n) || this.store.nameInProgress(chatId, n)) throw new AmberError('name_taken', `这个群里已经有一个叫「${n}」的应用（或它的新版本在审核中），请换个名字`);
      const other = this.store.appByOrigin(chatId, n);
      if (other && other.id !== app.id) throw new AmberError('name_taken', `这个群里的「${n}」是另一个应用的原版位置，请换个名字`);
    }
    // Names must stay unique among what this person sees there (their own commands and global ones).
    const seen = visibleCommands(this.store, { unionId: who.unionId, chatId, chatType: scopeType, channel: 'web' });
    if (seen.some(c => c.name === n)) throw new AmberError('name_taken', `你在这里已经有一个叫「${n}」的应用，请换个名字`);
    const row = this.store.insertCommand({
      scopeType, chatId, ownerUnionId: who.unionId, name: n, description: src.description,
      params: src.params, script: src.script, options: src.options, status: 'active', line: opts.dev ? n : `${n}#${randomUUID().slice(0, 8)}`,
    });
    this.store.setMeta(row.id, { ownerOpenId: who.openId ?? null, sqlFrom: this.store.getMeta(src.id).sqlFrom ?? src.id });
    if (opts.dev) {
      this.store.setAppOrigin(app.id, chatId, n, who.unionId);
      this.store.audit(who.unionId, 'app.dev_install', { appId: app.id, version, commandId: row.id, chatId, name: n, previousOrigin: { chatId: app.originChatId, line: app.originLine }, previousMaintainer: app.maintainerUnionId });
    } else {
      this.store.setInstall(row.id, app.id, version);
      this.store.audit(who.unionId, 'app.install', { appId: app.id, version, commandId: row.id, chatId, name: n });
    }
    return this.store.getCommand(row.id)!;
  }

  /** Is the app's original still live? While it is, it is where the app is developed. */
  originActive(app: AppRow): boolean { return !!this.store.activeByName(app.originChatId, app.originLine); }

  /** Development-mode install (#4 phase 3): once the original is gone, the maintainer (or an admin) installs a
   *  copy that becomes the new original, and its new versions become the app's. */
  private checkDev(app: AppRow, who: string): void {
    if (app.maintainerUnionId !== who && !this.deps.isAdmin(who)) throw new AmberError('forbidden', '只有应用的维护人或管理员可以用开发模式安装');
    if (this.originActive(app)) throw new AmberError('not_needed', '原版还在使用中：新版本请在原版所在的群里提交');
    if (this.store.nameInProgress(app.originChatId, app.originLine)) throw new AmberError('in_progress', '原版还有一个新版本在认领或审核中，请等它结束（或丢弃）后再用开发模式安装');
  }

  /** An admin hands an app to someone else to maintain (they then install it in development mode). */
  async setMaintainer(appId: string, email: string, actor: string): Promise<AppRow> {
    if (!this.deps.isAdmin(actor)) throw new AmberError('forbidden', '只有管理员可以更换维护人');
    const app = this.store.getApp(appId);
    if (!app) throw new AmberError('not_found', '没有这个应用');
    const u = await this.deps.resolveUser(email.trim());
    if (!u) throw new AmberError('not_found', `找不到 ${email.trim().slice(0, 80)}`);
    this.store.setAppMaintainer(app.id, u.unionId);
    this.store.audit(actor, 'app.maintainer', { appId: app.id, from: app.maintainerUnionId, to: u.unionId });
    return this.store.getApp(app.id)!;
  }

  /** No new installations; existing ones keep working. The maintainer or an admin. */
  delist(appId: string, actor: string): AppRow {
    const app = this.store.getApp(appId);
    if (!app) throw new AmberError('not_found', '没有这个应用');
    if (app.maintainerUnionId !== actor && !this.deps.isAdmin(actor)) throw new AmberError('forbidden', '只有应用的维护人或管理员可以下架');
    if (app.status === 'delisted') throw new AmberError('not_needed', '已经下架了');
    this.store.setAppStatus(app.id, 'delisted');
    this.store.audit(actor, 'app.delist', { appId: app.id });
    return this.store.getApp(app.id)!;
  }

  // ---- phase 2: new versions and upgrades

  /** A new version of a command went live (D38). When it is an app's original, it becomes the app's newest
   *  version, and everyone who installed the app is told (they upgrade when they choose to). */
  async onVersionLive(prev: CommandRow, next: CommandRow): Promise<void> {
    const app = this.store.appByOrigin(next.chatId, next.line);
    if (!app || app.status !== 'listed') return;
    const version = this.store.addAppVersion(app.id, next.id, next.specHash, this.store.getReview(next.id).docUrl ?? null);
    this.store.audit(null, 'app.version', { appId: app.id, version, commandId: next.id, specHash: next.specHash, replaces: prev.id });
    const owners = new Set(this.store.installsOf(app.id).map(c => c.ownerUnionId));
    for (const u of owners) {
      const card = shell(`有新版本：${app.name}`, 'blue', [
        { tag: 'markdown', content: `你从 Amber Store 安装的「${sanitizeMarkdown(app.name, 40)}」出了第 ${version} 版。不会自动升级：在网站上你的这个应用页面里可以看到改了什么，确认后点「升级」。新版本多了配置项或密钥时，升级后要补填。` },
        { tag: 'button', text: { tag: 'plain_text', content: '打开 Amber 网站' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: this.deps.webUrl }] },
      ]);
      try { await this.flow.send({ unionId: u }, card); } catch (e) { log('upgrade notice failed', (e as Error).message); }
    }
  }

  /** For an installation: the version it runs and the newest one, when newer. */
  upgradeOf(c: CommandRow): { appId: string; name: string; from: number; to: number } | undefined {
    const inst = this.store.installOf(c.id);
    const app = inst ? this.store.getApp(inst.appId) : undefined;
    if (!inst || !app || c.status !== 'active') return undefined;
    const newest = this.store.appVersions(app.id)[0];
    return newest && newest.version > inst.version ? { appId: app.id, name: app.name, from: inst.version, to: newest.version } : undefined;
  }

  /** What an upgrade would change: the code diff, and settings it would newly need. */
  upgradeDiff(c: CommandRow): object {
    const u = this.upgradeOf(c);
    if (!u) throw new AmberError('not_needed', '已经是最新版本');
    const { cmd: to } = this.latest(this.store.getApp(u.appId)!);
    const d = lineDiff(c.script.code, to.script.code);
    const had = new Set(configParams(c.params).map(p => p.name)), hadSec = new Set(c.script.secrets ?? []);
    return {
      ...u, diff: d === null ? null : d.text, stat: d?.stat ?? null,
      paramsChanged: JSON.stringify(c.params) !== JSON.stringify(to.params), optionsChanged: JSON.stringify(c.options) !== JSON.stringify(to.options),
      newConfig: configParams(to.params).filter(p => !had.has(p.name)).map(p => p.label ?? p.name),
      newSecrets: (to.script.secrets ?? []).filter(n => !hadSec.has(n)),
      network: !!to.script.network, services: to.script.services ? describeServices(to.script) : '', larkUser: !!to.script.larkUser, toAgent: !!to.script.toAgent,
    };
  }

  /** The owner upgrades their installation to the app's newest version: a new version of their command, live at
   *  once (that version was reviewed), on the same line, so its settings and schedules carry over. */
  upgrade(cmdId: string, who: Who): CommandRow {
    const c = this.store.getCommand(cmdId);
    if (!c || c.status !== 'active') throw new AmberError('not_found', '没有找到这个应用');
    if (c.ownerUnionId !== who.unionId) throw new AmberError('forbidden', '只有应用的创建人可以升级');
    const u = this.upgradeOf(c);
    if (!u) throw new AmberError('not_needed', '已经是最新版本');
    const { cmd: src, version } = this.latest(this.store.getApp(u.appId)!);
    // No await from here on: retire and insert happen together (one live version per line).
    this.store.setStatus(c.id, 'retired');
    const next = this.store.insertCommand({
      scopeType: c.scopeType, chatId: c.chatId, ownerUnionId: c.ownerUnionId, name: c.name, description: src.description,
      params: src.params, script: src.script, options: src.options, status: 'active', line: c.line,
    });
    const meta = this.store.getMeta(c.id);
    this.store.setMeta(next.id, { replaces: c.id, ownerOpenId: meta.ownerOpenId ?? who.openId ?? null, sqlFrom: this.store.getMeta(src.id).sqlFrom ?? src.id });
    this.store.setInstall(next.id, u.appId, version);
    // Its schedules move along when the new version may still be scheduled; otherwise they pause.
    for (const s of this.store.schedulesOfCommand(c.id)) {
      if (next.options.schedulable) this.store.rebindSchedule(s.id, next.id, next.specHash);
      else this.store.updateSchedule(s.id, { status: 'paused', pauseReason: '新版本不允许定时执行' });
    }
    this.store.audit(who.unionId, 'app.upgrade', { appId: u.appId, from: u.from, to: version, old: c.id, new: next.id });
    return this.store.getCommand(next.id)!;
  }

  /** Back in the Store after a delist (its versions were all reviewed). The maintainer or an admin. */
  relist(appId: string, actor: string): AppRow {
    const app = this.store.getApp(appId);
    if (!app) throw new AmberError('not_found', '没有这个应用');
    if (app.maintainerUnionId !== actor && !this.deps.isAdmin(actor)) throw new AmberError('forbidden', '只有应用的维护人或管理员可以重新上架');
    if (app.status === 'listed') throw new AmberError('not_needed', '已经在 Store 里了');
    this.latest(app);   // must still have an intact version
    this.store.setAppStatus(app.id, 'listed');
    this.store.audit(actor, 'app.relist', { appId: app.id });
    return this.store.getApp(app.id)!;
  }

  /** What the Store page shows about an app. */
  async view(app: AppRow, viewer: string): Promise<object> {
    let latest: ReturnType<AppStore['latest']> | undefined;
    try { latest = this.latest(app); } catch { /* shown as unavailable */ }
    const c = latest?.cmd;
    const s = c?.script;
    return {
      id: app.id, name: app.name, description: app.description, status: app.status,
      maintainer: (await this.deps.nameOf(app.maintainerUnionId)) ?? '', mine: app.maintainerUnionId === viewer,
      canDelist: app.status === 'listed' && (app.maintainerUnionId === viewer || this.deps.isAdmin(viewer)),
      canRelist: app.status === 'delisted' && (app.maintainerUnionId === viewer || this.deps.isAdmin(viewer)),
      originActive: this.originActive(app),
      canDevInstall: !this.originActive(app) && (app.maintainerUnionId === viewer || this.deps.isAdmin(viewer)),
      canSetMaintainer: this.deps.isAdmin(viewer),
      version: latest?.version ?? null, docUrl: latest?.docUrl ?? null, updatedAt: app.updatedAt,
      params: c ? runParams(c.params).map(p => ({ name: p.name, label: p.label ?? p.name, type: p.type, required: !!p.required })) : [],
      config: c ? configParams(c.params).map(p => ({ name: p.name, label: p.label ?? p.name, required: !!p.required, default: p.default ?? null })) : [],
      secrets: s?.secrets ?? [],
      network: !!s?.network, services: s?.services ? describeServices(s) : '', larkUser: !!s?.larkUser, toAgent: !!s?.toAgent,
      options: c?.options ?? null,
      installs: app.maintainerUnionId === viewer || this.deps.isAdmin(viewer) ? this.store.installsOf(app.id).length : undefined,
    };
  }

  /** The code of an app's newest version (anyone may read what they would install). */
  source(app: AppRow): object {
    const { cmd, version, docUrl } = this.latest(app);
    return { name: app.name, version, specHash: cmd.specHash, docUrl, code: cmd.script.code, lang: cmd.script.lang, timeoutMs: cmd.script.timeoutMs ?? null, timeoutLabel: timeoutLabel(cmd.script.timeoutMs, getLimits(this.store)), params: cmd.params, options: cmd.options };
  }
}
