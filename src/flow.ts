// Draft → claim → review → active.
// - A draft is submitted by an agent through the local API (machine credential). Nothing in it is trusted.
// - Claiming establishes the creator: the clicker on the claim card (identity from Feishu), who must
//   first run a successful trial with their own identity.
// - Every configured reviewer must approve the exact spec_hash (D16); any reject rejects.
import type * as lark from '@larksuiteoapi/node-sdk';
import { randomUUID } from 'node:crypto';
import type { Store, CommandRow, ParamDef, Script, CommandOptions, LiveHow } from './db.ts';
import { normalizeOptions, canSchedule } from './db.ts';
import { computeSpecHash, keptVersions } from './db.ts';
import { checkBase, devLabel, type CurrentVersion } from './base.ts';
import { validateScript, describeServices, describeRequires, missingRequires, parseEnv } from './runner.ts';
import { namedText, type Named } from './declares.ts';
import { getLimits, fmtDuration, LONG_RUN_MS } from './limits.ts';
import { describeSecrets } from './secrets.ts';
import type { FeishuReview } from './feishu-review.ts';
import { emitEvent, appEvent } from './events.ts';
import type { Caller, CallerFacts, Block } from './engine.ts';
import { runCommand, AmberError, dropOrphanSettings, executorHub, selfUseBlockers, DEV_MARK, ENV_NOT_GLOBAL } from './engine.ts';
import { sanitizeMarkdown, person, renderBlocks, buttonRow, cardFooter, withFooter } from './cards.ts';
import { lineDiff } from './diff.ts';
import { diffFile, type FileDiff } from './textdiff.ts';
import { normFolder, appFolderKey, foldersFor, isNewDir } from './folder.ts';

function log(...a: unknown[]): void { console.log(new Date().toISOString(), ...a); }

export interface DraftInput {
  chatId: string;
  chatType: 'group' | 'p2p';
  name: string;
  description?: string;
  params: ParamDef[];
  script: Script;
  /** Message to reply under (keeps the claim card in the thread where the work happened). */
  originMessageId?: string;
  /** Whether originMessageId lives in a thread (then the claim card is posted into that thread). */
  inThread?: boolean;
  /** p2p drafts: who must claim. Email or union_id. */
  claimer?: string;
  submittedBy?: string;
  /** Machine the draft came from (set by the API from the client address; audit only). */
  machine?: string;
  /** Proposed by the submitter; approved together with the code (D30). */
  options?: Partial<CommandOptions>;
  /** Drafts with script.env: HMAC (hex) of the environment and the code with the environment's key, which only
   *  something inside the environment can read (amber submit adds it). Checked by the executor on the trial run. */
  envProof?: string;
  /** Where to file a new app on the website ("财务/上账"). Display only; ignored for a new version of an app
   *  (that one stays where its owner filed it). */
  folder?: string;
  /** The version the agent started from (base.ts). */
  base?: unknown;
}

function shell(title: string, template: string, elements: unknown[]): object {
  return { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: title }, template }, body: { elements } };
}
function btn(text: string, value: Record<string, string>, type: 'primary' | 'default' | 'danger' = 'default', extra: Record<string, unknown> = {}): object {
  return { tag: 'button', text: { tag: 'plain_text', content: text }, type, behaviors: [{ type: 'callback', value }], ...extra };
}

function withMore(card: any, elements: unknown[]): object {
  return elements.length ? { ...card, body: { ...card.body, elements: [...card.body.elements, ...elements] } } : card;
}

/** Only what Amber understands: unknown scopes, and a configuration item that would take the caller's city, are refused. */
function checkParams(params: ParamDef[]): void {
  if (!Array.isArray(params)) throw new AmberError('bad_params', 'params 必须是数组');
  for (const p of params) {
    if (p.scope !== undefined && p.scope !== 'config') throw new AmberError('bad_params', `参数 ${p.name} 的 scope 只能是 "config"（配置项）或不写`);
    if (p.scope === 'config' && p.defaultFrom) throw new AmberError('bad_params', `配置项 ${p.name} 不能用 defaultFrom：配置项的值由负责人设置，不随执行人变化`);
  }
}

function scriptLabel(_k: string): string {
  return '脚本（沙盒运行）';
}

export function specSummary(c: CommandRow): string {
  const desc = (p: ParamDef) => `${p.label ?? p.name}（${p.type === 'integer' ? '整数' : '文本'}${p.defaultFrom === 'caller.city' ? '，默认办公城市' : p.default !== undefined ? `，默认 ${p.default}` : ''}${p.required ? '，必填' : ''}）`;
  const run = c.params.filter(p => p.scope !== 'config'), cfg = c.params.filter(p => p.scope === 'config');
  const params = run.length ? run.map(desc).join('、') : '无';
  const s = c.script;
  const how = `${scriptLabel(s.kind)}${s.network ? '，可访问外网' : ''}${s.services && Object.keys(s.services).length ? `，以执行人身份调用：${describeServices(s)}（不能访问外网）` : ''}${s.larkUser ? '，⚠️ 以执行人本人的飞书身份运行（可调用任意 lark-cli/飞书接口，网络只能到飞书）' : ''}${s.toAgent ? '，⚠️ 结果可以交给 agent（执行人在私聊卡片上允许后）' : ''}${s.timeoutMs !== undefined && s.timeoutMs > LONG_RUN_MS ? `，⚠️ 每次最长运行 ${fmtDuration(Math.round(s.timeoutMs / 1000))}` : ''}`;
  return [
    `**名称**：${sanitizeMarkdown(c.name, 40)}`,
    `**说明**：${sanitizeMarkdown(c.description || '（无）', 200)}`,
    `**范围**：${c.scopeType === 'p2p' ? '私聊（只有创建人）' : '本群'}`,
    `**参数**：${sanitizeMarkdown(params, 300)}`,
    ...(cfg.length ? [`**配置项**：${sanitizeMarkdown(cfg.map(desc).join('、'), 300)}（生效后由创建人或管理员在网站上设置，每次执行自动带上）`] : []),
    `**选项**：${c.options.confirm ? '<font color="red">执行前需要确认</font>' : '直接执行'}`,
    `**运行方式**：${how}`,
    ...(s.secrets?.length ? [`**密钥**：${sanitizeMarkdown(describeSecrets(c), 400)}`] : []),
    ...(s.interpreter ? [`**解释器**：${sanitizeMarkdown(s.interpreter, 200)}`] : []),
    s.env ? `**执行位置**：${sanitizeMarkdown(executorHub()?.describe(s.env) ?? s.env, 600)}` : '**执行位置**：Amber 本机，不访问任何业务数据（只能读写本次运行的临时目录）',
  ].join('\n');
}

const FENCE = '`'.repeat(3);

/** Full code, so reviewers see exactly what will run. */
export function codePanels(c: CommandRow): unknown[] {
  const body = c.script.code;
  const shown = body.length > 12000 ? body.slice(0, 12000) + '\n# ……（超过 12000 字符，完整内容见文档）' : body;
  return [{
    tag: 'collapsible_panel',
    expanded: false,
    header: { title: { tag: 'markdown', content: `代码（${body.length} 字符）` } },
    elements: [{ tag: 'markdown', content: FENCE + 'python\n' + shown.split(FENCE).join('``\u200b`') + '\n' + FENCE }],
  }];
}

/** What changed compared with the version this draft replaces (D38). */
function changePanels(c: CommandRow, prev: CommandRow): unknown[] {
  const changed: string[] = [];
  if (JSON.stringify(prev.params) !== JSON.stringify(c.params)) changed.push('参数');
  if (prev.options.confirm !== c.options.confirm) changed.push('选项');
  if (prev.description !== c.description) changed.push('说明');
  const { code: _a, ...prevRun } = prev.script; const { code: _b, ...nextRun } = c.script;
  if (JSON.stringify(prevRun) !== JSON.stringify(nextRun)) changed.push('运行方式（联网、服务、超时、密钥、解释器、执行位置）');
  const d = lineDiff(prev.script.code, c.script.code);
  const codeLine = d === null ? '代码改动太大，无法逐行比较，请看完整代码' : d.stat.added || d.stat.removed ? `代码：新增 ${d.stat.added} 行，删除 ${d.stat.removed} 行` : '代码没有变化';
  const els: unknown[] = [{ tag: 'markdown', content: `**与当前版本的差异**：${changed.length ? changed.join('、') + '有变化；' : ''}${codeLine}` }];
  if (d && d.text) {
    const shown = d.text.length > 8000 ? d.text.slice(0, 8000) + '\n……（差异太长，完整内容见文档）' : d.text;
    els.push({
      tag: 'collapsible_panel', expanded: true,
      header: { title: { tag: 'markdown', content: '代码差异（- 删除，+ 新增）' } },
      elements: [{ tag: 'markdown', content: FENCE + 'diff\n' + shown.split(FENCE).join('``\u200b`') + '\n' + FENCE }],
    });
  }
  return els;
}

/** Pages on a claim card: what to say about them, and which uploads that shows (`seen` comes back with the click). */
export interface ClaimPages { elements: unknown[]; seen: string }

export function claimCard(c: CommandRow, trial?: { by?: string; blocks?: Block[]; error?: string; selfUse?: boolean; whyDev?: string }, submittedBy?: string, prev?: CommandRow, notifyOpenId?: string, pages?: ClaimPages): object {
  const who = (submittedBy ? `**${sanitizeMarkdown(submittedBy, 80)}**` : 'agent') + (notifyOpenId ? `（替 ${person(notifyOpenId)}）` : '');
  const intro = prev
    ? `${who} 提交了「${sanitizeMarkdown(c.name, 40)}」的**新版本**，等待认领。审核通过后会替换当前版本（${prev.specHash.slice(0, 8)}）。只有原创建人可以认领。\n<font color="grey">请确认这是你让 agent 做的；不认识的草稿直接点「丢弃」。</font>`
    : `${who} 提交了一个新应用，等待认领。认领人会成为这个应用的创建人，提交后由审核人审核。\n<font color="grey">请确认这是你让 agent 做的；不认识的草稿直接点「丢弃」。</font>`;
  const els: unknown[] = [
    { tag: 'markdown', content: intro },
    { tag: 'markdown', content: specSummary(c) },
    ...(prev ? changePanels(c, prev) : []),
    ...codePanels(c),
    ...(pages?.elements ?? []),
  ];
  const seen: Record<string, string> = pages ? { pv: pages.seen } : {};
  if (trial?.error) els.push({ tag: 'markdown', content: `❌ 试运行失败：${sanitizeMarkdown(trial.error, 300)}` });
  if (trial?.blocks) {
    els.push({ tag: 'markdown', content: `**试运行结果**（由 ${person(trial.by)} 执行）` });
    els.push(...renderBlocks(trial.blocks));
  }
  els.push({ tag: 'markdown', content: '<font color="grey">试运行就是以你的身份真实执行一次。</font>' });
  // data-mcp answers trial runs with at most 500 rows per query (DATA_MCP_AMBER_TRIAL_MAX_ROWS, raised from 20 on 2026-12-13), and does not always say so (truncated stays false).
  if (c.script.services?.['data-mcp']) els.push({ tag: 'markdown', content: '<font color="grey">试运行时数据服务每次查询最多返回 500 行，结果可能不全（脚本输入里 trial 为 true）；正式执行不限行数，单次返回最多 16MB（链接模式的执行端 4MB）。</font>' });
  if (c.script.secrets?.length) els.push({ tag: 'markdown', content: c.script.secretsOptional ? '<font color="grey">这个应用的密钥可以只填一部分，也可以先不填：点「设置密钥」，Amber 会私聊你填写。</font>' : '<font color="grey">这个应用需要密钥：先点「设置密钥」，Amber 会私聊你填写，再试运行。</font>' });
  const buttons: unknown[] = [];
  // Both choices are always there. 直接生效: an app that reaches nothing beyond what its creator's agent already can, and
  // that nobody else uses, goes live for its creator alone; any other is saved as their 开发版.
  if (trial?.blocks) {
    if (!trial.selfUse) els.push({ tag: 'markdown', content: `<font color="grey">点「直接生效（仅自己用）」会存为**开发版**：只有你本人能手动执行，操作的是真实数据，别人看不到。${trial.whyDev ? `原因：${sanitizeMarkdown(trial.whyDev, 200)}。` : ''}点「提交审核」，通过后正式生效。</font>` });
    else els.push({ tag: 'markdown', content: (c.script.env ? `<font color="grey">执行位置 ${sanitizeMarkdown(c.script.env, 80)} 是提交它的 agent 自己的环境（试运行时已验证），不算扩权。</font>\n` : '') + '<font color="grey">这个应用没有用到个人飞书身份、密钥、外网或其他需要审核的服务，可以「直接生效（仅自己用）」：只有你本人能执行，不能设为全局、上架、复制或转给别人。要给别人用就「提交审核」。</font>' });
    buttons.push(btn('直接生效（仅自己用）', { a: 'claim_self', c: c.id, ...seen }, 'primary'));
    buttons.push(btn('提交审核', { a: 'claim_submit', c: c.id, ...seen }));
  }
  // Secrets are typed in the clicker's private chat with Amber, never on this card (D48).
  if (c.script.secrets?.length) buttons.push(btn('设置密钥', { a: 'sec_form', c: c.id }));
  buttons.push(btn('丢弃', { a: 'claim_drop', c: c.id }, 'danger'));
  if (c.params.length) {
    // Commands with parameters: the trial run takes its inputs from a small form. The other buttons
    // become submit buttons too so all of them sit on one line inside the form.
    const asSubmit = (b: any, name: string) => ({ ...b, form_action_type: 'submit', name });
    els.push({
      tag: 'form', name: 'trial', elements: [
        ...c.params.map(p => ({
          tag: 'input', name: p.name, label: { tag: 'plain_text', content: p.scope === 'config' ? `${p.label ?? p.name}（配置项）` : p.label ?? p.name }, label_position: 'left',
          placeholder: { tag: 'plain_text', content: p.defaultFrom === 'caller.city' ? '不填则用你的办公城市' : p.default !== undefined ? `默认：${p.default}` : (p.required ? '必填' : '可不填') },
        })),
        buttonRow([
          btn('试运行', { a: 'claim_try', c: c.id }, trial?.blocks ? 'default' : 'primary', { form_action_type: 'submit', name: 'try' }),
          ...buttons.map((b, i) => asSubmit(b, `b${i}`)),
        ]),
      ],
    });
  } else {
    els.push(buttonRow([btn('试运行', { a: 'claim_try', c: c.id }, trial?.blocks ? 'default' : 'primary'), ...buttons]));
  }
  return shell(prev ? `待认领（新版本）：${c.name}` : `待认领：${c.name}`, 'orange', els);
}

/** After 「直接生效」 saved a 开发版: what it is, and what can be done with it. */
export function devSavedCard(c: CommandRow, o: { by?: string; hasLive: boolean; note?: string; approved?: boolean; webUrl?: string }): object {
  return shell(`已存为开发版：${c.name}`, 'orange', [
    { tag: 'markdown', content: `${o.note ? `${o.note}\n\n` : ''}${DEV_MARK}「${sanitizeMarkdown(c.name, 40)}」别人还看不到${o.hasLive ? '，别人和定时任务用的仍是原来的版本' : ''}。只有 ${person(o.by)} 能手动执行，操作的是真实数据。` },
    buttonRow([btn('打开开发版', { a: 'dev_open', c: c.id }, 'primary'), ...(o.approved ? [] : [btn('提交审核', { a: 'claim_submit', c: c.id })]), btn('丢弃', { a: 'claim_drop', c: c.id }, 'danger')]),
  ]);
}

export function reviewCard(c: CommandRow, creatorOpenIdForReviewer: string | undefined, state: { approved: number; total: number; mine?: string; policy?: 'all' | 'any' }): object {
  const els: unknown[] = [
    { tag: 'markdown', content: `请审核这个应用。需要 **${reviewRuleText(state.policy ?? 'all', state.total)}**通过才生效，目前已通过 ${state.approved} 位。` },
    { tag: 'markdown', content: specSummary(c) },
    ...describeRequires(c.script).map(r => ({ tag: 'markdown', content: `**${r.service} 声明**：${r.items.length ? sanitizeMarkdown(r.items.map(i => i.name).join('、'), 1500) : '无'}` })),
    ...codePanels(c),
    { tag: 'markdown', content: `**创建人**：${person(creatorOpenIdForReviewer)}　**spec**：\`${c.specHash.slice(0, 12)}\`` },
  ];
  if (state.mine === 'approve') els.push({ tag: 'markdown', content: '✅ 你已通过' });
  else if (state.mine === 'reject') els.push({ tag: 'markdown', content: '❌ 你已驳回' });
  else {
    els.push({
      tag: 'form', name: 'review', elements: [
        { tag: 'input', name: 'reason', label: { tag: 'plain_text', content: '驳回原因' }, label_position: 'left', placeholder: { tag: 'plain_text', content: '驳回时填写' } },
        { tag: 'column_set', flex_mode: 'flow', columns: [
          { tag: 'column', width: 'auto', elements: [btn('通过', { a: 'review_ok', c: c.id, h: c.specHash }, 'primary', { form_action_type: 'submit', name: 'ok' })] },
          { tag: 'column', width: 'auto', elements: [btn('驳回', { a: 'review_no', c: c.id, h: c.specHash }, 'danger', { form_action_type: 'submit', name: 'no' })] },
        ] },
      ],
    });
  }
  return shell(`审核：${c.name}`, 'purple', els);
}

/** What it takes to pass review, in words: for cards and notices. */
export function reviewRuleText(policy: 'all' | 'any', total: number): string {
  return policy === 'any' && total > 1 ? `任意 1 位审核人（共 ${total} 位）` : `全部 ${total} 位审核人`;
}

/** Enough approvals under the policy: every reviewer, or any one of them. */
export function reviewPassed(policy: 'all' | 'any', reviewers: string[], approved: Set<string> | string[]): boolean {
  const has = (r: string) => (approved instanceof Set ? approved.has(r) : approved.includes(r));
  return reviewers.length > 0 && (policy === 'any' ? reviewers.some(has) : reviewers.every(has));
}

export class Flow {
  private client: lark.Client;
  private store: Store;
  private reviewerEmails: string[];
  reviewers: string[] = [];
  /** all: every reviewer must approve; any: one approval is enough. */
  policy: 'all' | 'any' = 'all';
  isAdmin: (unionId: string) => boolean = () => false;
  signer?: import('./identity.ts').Signer;
  review?: FeishuReview;
  reviewerOpenIds: string[] = [];
  nameOf: (unionId: string) => Promise<string | undefined> = async () => undefined;
  /** The name as it is now, not a remembered one. */
  nameNow: (unionId: string) => Promise<string | undefined> = async () => undefined;

  constructor(client: lark.Client, store: Store, reviewerEmails: string[]) {
    this.client = client;
    this.store = store;
    this.reviewerEmails = reviewerEmails;
  }

  async resolveEmails(entries: string[]): Promise<{ ids: string[]; missing: string[] }> {
    const ids: string[] = [];
    const emails: string[] = [];
    for (const e of entries) (e.startsWith('on_') ? ids.push(e) : emails.push(e));
    const missing: string[] = [];
    if (emails.length) {
      try {
        const r = await (this.client as any).contact.v3.user.batchGetId({ params: { user_id_type: 'union_id' }, data: { emails } });
        const list: any[] = r?.data?.user_list ?? [];
        for (const e of emails) {
          const hit = list.find(u => u.email === e && u.user_id);
          if (hit) ids.push(hit.user_id); else missing.push(e);
        }
      } catch {
        missing.push(...emails);
      }
    }
    return { ids: [...new Set(ids)], missing };
  }

  async openIdOf(unionId: string): Promise<string | undefined> {
    try {
      const r = await (this.client as any).contact.v3.user.get({ path: { user_id: unionId }, params: { user_id_type: 'union_id' } });
      return r?.data?.user?.open_id || undefined;
    } catch { return undefined; }
  }

  /** D19: any unresolved reviewer disables review entirely instead of silently shrinking the list. */
  async loadReviewers(): Promise<void> {
    const { ids, missing } = await this.resolveEmails(this.reviewerEmails);
    if (missing.length) {
      this.reviewers = [];
      log('REVIEW DISABLED: reviewer emails not resolved', missing.join(','));
      return;
    }
    this.reviewers = ids;
    // Approval needs open_ids. Map every reviewer (configured by email or union_id) from its union_id,
    // so a union_id entry works too; any failure leaves the list short and submitting stays blocked.
    const openIds: string[] = [];
    for (const u of ids) {
      const o = await this.openIdOf(u);
      if (o) openIds.push(o); // left out on failure: review stays blocked
    }
    this.reviewerOpenIds = openIds;
    log('reviewers resolved', ids.length, 'open_ids', this.reviewerOpenIds.length);
  }

  async send(receive: { chatId?: string; unionId?: string; openId?: string; replyTo?: string; inThread?: boolean }, card: object, once?: { uuid: string; timeoutMs: number }): Promise<string | undefined> {
    const content = JSON.stringify(withFooter(card, cardFooter(this.store)));
    if (receive.replyTo) {
      const r = await this.client.im.v1.message.reply({ path: { message_id: receive.replyTo }, data: { msg_type: 'interactive', content, reply_in_thread: !!receive.inThread } }) as any;
      return r?.data?.message_id;
    }
    // The generated method takes no timeout; this one ends the request itself.
    if (once) {
      const r = await this.client.request({ method: 'POST', url: '/open-apis/im/v1/messages', params: { receive_id_type: receive.unionId ? 'union_id' : receive.openId ? 'open_id' : 'chat_id' },
        data: { receive_id: receive.unionId ?? receive.openId ?? receive.chatId!, msg_type: 'interactive', content, uuid: once.uuid }, timeout: once.timeoutMs }) as any;
      return r?.data?.message_id;
    }
    const r = await this.client.im.v1.message.create({
      params: { receive_id_type: receive.unionId ? 'union_id' : receive.openId ? 'open_id' : 'chat_id' },
      data: { receive_id: receive.unionId ?? receive.openId ?? receive.chatId!, msg_type: 'interactive', content },
    }) as any;
    return r?.data?.message_id;
  }

  async patch(messageId: string, card: object): Promise<void> {
    try { await this.client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(withFooter(card, cardFooter(this.store))) } }); }
    catch (e: any) { log('patch failed', messageId, e?.response?.data?.code ?? e?.message); }
  }

  async submitDraft(d: DraftInput): Promise<{ id: string; claimMessageId?: string; hash: string; base: string | null }> {
    if (!/^oc_[A-Za-z0-9]+$/.test(d.chatId)) throw new AmberError('bad_chat', 'chatId 格式不对');
    if (!d.submittedBy || d.submittedBy.length > 120) throw new AmberError('bad_submitter', '缺少提交来源');
    if (!d.name || d.name.length > 40 || /\s/.test(d.name)) throw new AmberError('bad_name', '名称不能为空、不能有空格、最多 40 个字');
    if ((d as any).steps !== undefined) throw new AmberError('bad_script', '应用不再有「步骤」：请提交一段 script（参数 + 一段脚本）');
    try { d.script = validateScript(d.script); } catch (e) { throw new AmberError('bad_script', (e as Error).message); }
    const undeclared = missingRequires(d.script);
    if (undeclared) throw new AmberError('requires_missing', undeclared);
    const named = this.namesIn(d.script);
    if (Object.keys(named).length) throw new AmberError('declares_incomplete', namedText('应用代码', named, 'script'));
    // An app may ask for at most the maximum run time the admin set (it would be cut short anyway).
    const lim = getLimits(this.store);
    if (d.script.timeoutMs !== undefined && d.script.timeoutMs > lim.maxTimeoutSec * 1000) throw new AmberError('bad_script', `timeoutMs 最多 ${lim.maxTimeoutSec * 1000}（管理员设置的最长运行时间是 ${fmtDuration(lim.maxTimeoutSec)}）`);
    checkParams(d.params ?? []);
    const folder = normFolder(d.folder);
    // Who the agent is working for, if it says so: it decides which same-named app this is a new version of.
    let claimerId: string | undefined;
    if (d.claimer) {
      const { ids } = await this.resolveEmails([d.claimer]);
      if (!ids[0]) throw new AmberError('claimer_unresolved', `找不到认领人 ${d.claimer}`);
      claimerId = ids[0];
    }
    // Same name as an active app here = a new version of it (D38). Several people may each have an app of that
    // name in one chat (clones, #4 visibility): the claimer's own one; without a claimer, the only one there is.
    // Store installations are never replaced by a submission: they are upgraded from the Store.
    const same = this.store.activeByChatName(d.chatId, d.name).filter(c => !this.store.installOf(c.id));
    let prev: CommandRow | undefined;
    if (claimerId) prev = same.find(c => c.ownerUnionId === claimerId);
    else if (same.length === 1) prev = same[0];
    else if (same.length > 1) throw new AmberError('ambiguous', `这里有好几个叫「${d.name}」的应用，提交时请带上 claimer（让你固化的那个人的邮箱），Amber 才知道是谁的那个的新版本`);
    // Nothing live yet, only the claimer's 开发版: the next version of that.
    if (!prev && claimerId) prev = this.store.devVersions(claimerId).filter(c => c.chatId === d.chatId && c.name === d.name && !this.store.activeByName(c.chatId, c.line)).at(-1);
    const now = prev && this.current(prev.status === 'active' ? prev : undefined, claimerId, prev.status === 'active' ? undefined : prev);
    if (now) checkBase(d.base, now.cur, { ...now, what: `应用「${d.name}」`, how: `amber current ${d.name} --out <新目录>` });
    // The claimer's own unclaimed drafts of this name here give way to the new submission. Only drafts
    // that this one person may claim (p2p): a group draft may be anyone's, and one under review stays.
    const supersedes = claimerId && d.chatType === 'p2p' ? this.store.draftsForClaimer(d.chatId, d.name, claimerId) : [];
    // A brand-new app takes its name as its line when that is free here; otherwise a line of its own.
    const line = prev ? prev.line : this.store.lineTaken(d.chatId, d.name, supersedes) ? `${d.name}#${randomUUID().slice(0, 8)}` : d.name;
    if (prev && this.store.nameInProgress(d.chatId, line, supersedes)) throw new AmberError('name_taken', `「${d.name}」已有一个版本在认领或审核中，请等它结束（或在认领卡上丢弃）后再提交`);
    // A brand-new app: one in progress per name here at a time.
    if (!prev && this.store.nameDraftInProgress(d.chatId, d.name, supersedes)) throw new AmberError('name_taken', `「${d.name}」已有一个版本在认领或审核中，请等它结束（或在认领卡上丢弃）后再提交`);
    if ((d as any).sideEffect !== undefined) throw new AmberError('bad_options', '已不区分读写：请用 options.confirm（执行前确认）');
    // Older agents still send options.schedulable: ignored, `confirm` alone decides (canSchedule).
    const confirm = normalizeOptions(d.options).confirm;
    const options = { confirm, schedulable: canSchedule({ confirm }) };
    let expectedClaimer: string | undefined;
    if (d.chatType === 'p2p') {
      if (!claimerId) throw new AmberError('claimer_required', '私聊草稿需要指定认领人（email）');
      expectedClaimer = claimerId;
      if (prev && prev.ownerUnionId !== expectedClaimer) throw new AmberError('not_owner', `「${d.name}」的新版本只能由原创建人认领`);
      // Anti-spam: an agent picks the claimer for p2p drafts, so cap how many claim cards one person can receive.
      if (this.store.recentDraftsFor(expectedClaimer, 3600_000) >= 5) throw new AmberError('rate_limited', '这位认领人一小时内已收到 5 张认领卡，请稍后再提交');
    }
    // Group drafts: an optional claimer (the person who asked the agent) is only @-mentioned on the
    // claim card so they notice it (D46). It grants nothing: any group member may still claim.
    let notifyOpenId: string | undefined;
    if (d.chatType !== 'p2p' && claimerId) notifyOpenId = await this.openIdOf(claimerId);
    // Replace them now, in the same tick as the name checks above: a claim click handled while the claim
    // card is being sent must not find them still claimable next to the new draft.
    const superseded = supersedes.filter(id => this.store.supersedeDraft(id));
    const row = this.store.insertCommand({
      scopeType: d.chatType, chatId: d.chatId, ownerUnionId: expectedClaimer ?? '', name: d.name, description: d.description ?? '',
      params: d.params ?? [], script: d.script, options, status: 'draft', line,
    });
    if (d.envProof !== undefined && (typeof d.envProof !== 'string' || !/^[0-9a-f]{64}$/.test(d.envProof))) throw new AmberError('bad_env_proof', 'envProof 格式不对');
    if (d.script.env && d.envProof) this.store.setMeta(row.id, { envProof: d.envProof });
    // A brand-new app has a line of its own: filing it moves nobody else's app.
    const newFolder = !prev && isNewDir(this.store, d.chatId, d.chatType, claimerId, folder) ? folder : undefined;
    if (folder && !prev) this.store.setFolder(d.chatId, appFolderKey(row), folder);
    this.store.setMeta(row.id, { expectedClaimer: expectedClaimer ?? null, submittedFor: claimerId ?? null, originMessageId: d.originMessageId ?? null, submittedBy: d.submittedBy ?? null, replaces: prev?.id ?? null });
    this.store.audit(null, 'draft.submit', { id: row.id, name: row.name, chatId: row.chatId, chatType: d.chatType, submittedBy: d.submittedBy, machine: d.machine ?? null, specHash: row.specHash, replaces: prev?.id ?? null });
    // Group: claim card in the group (only members can click). p2p: Amber can't enter the agent's DM, so the claim card goes to the claimer's DM with Amber.
    let claimMessageId: string | undefined;
    try {
      claimMessageId = d.chatType === 'p2p'
        ? await this.send({ unionId: expectedClaimer }, this.claimCardOf(row))
        : await this.send(d.originMessageId ? { replyTo: d.originMessageId, inThread: !!d.inThread } : { chatId: d.chatId }, this.claimCardOf(row, undefined, notifyOpenId));
    } catch (e: any) {
      const code = e?.response?.data?.code;
      this.store.setStatus(row.id, 'rejected');
      for (const id of superseded) this.store.restoreDraft(id);
      throw new AmberError('claim_card_failed', code === 230002 || code === 232011 ? 'Amber 机器人不在这个群里，请先把 Amber 拉进群' : `认领卡发送失败：${code ?? e?.message}`);
    }
    if (claimMessageId) this.store.setMeta(row.id, { claimMessageId });
    await this.pages.join(row).catch(e => log('page not joined', row.id, (e as Error).message));
    for (const id of superseded) {
      this.store.audit(null, 'draft.superseded', { id, by: row.id, submittedBy: d.submittedBy });
      const old = this.store.getMeta(id).claimMessageId;
      if (old) await this.patch(old, shell(`已被新版本替换：${row.name}`, 'grey', [{ tag: 'markdown', content: '这份草稿已被重新提交的版本替换，请在新的认领卡上操作。' }]));
    }
    log('draft submitted', row.id, row.name, d.chatType, d.chatId, superseded.length ? `supersedes ${superseded.join(',')}` : '');
    return { id: row.id, claimMessageId, hash: row.specHash, base: now?.cur.hash ?? null, ...(newFolder ? { newFolder } : {}) };
  }

  /** Feishu approval status changed. Re-reads the instance from the API; never trusts the event body. */
  async onApprovalEvent(instanceCode: string): Promise<void> {
    if (!this.review?.enabled) return;
    const id = this.store.commandByApprovalInstance(instanceCode);
    if (!id) return;
    const c = this.store.getCommand(id);
    if (!c || c.status !== 'pending') return;
    const inst = await this.review.getInstance(instanceCode);
    if (inst.approvalCode !== this.review.cfg.approval!.code) { log('approval code mismatch', instanceCode); return; }
    const meta = this.store.getMeta(c.id);
    const rv = this.store.getReview(c.id);
    const note = async (md: string) => { if (rv.docId) await this.review!.appendMarkdown(rv.docId, md).catch(e => log('doc append failed', (e as Error).message)); };
    if (inst.status === 'APPROVED') {
      const approved = new Set(inst.tasks.filter(t => t.status === 'APPROVED').map(t => t.openId));
      // Amber checks the approvers itself, whatever the approval definition says (all, or any one, by reviewPolicy).
      const passed = reviewPassed(this.policy, this.reviewerOpenIds, approved);
      if (!passed || computeSpecHash(c) !== c.specHash) {
        log('approval APPROVED but checks failed', c.id, { passed, policy: this.policy });
        this.store.audit(null, 'review.feishu_check_failed', { id: c.id, instanceCode, passed, policy: this.policy });
        return;
      }
      for (const o of approved) this.store.recordReview(c.id, c.specHash, o, 'approve', null);
      const { replaced, live } = await this.approved(c, { via: 'feishu_approval', instanceCode });
      const where = c.scopeType === 'p2p' ? '在你和 Amber 的私聊里' : '在本群 @Amber';
      if (meta.claimMessageId) await this.patch(meta.claimMessageId, !live ? this.approvedCard(c) : shell(`已生效：${c.name}`, 'green', [
        { tag: 'markdown', content: `✅ 飞书审批已通过（${approved.size} 位审核人同意），应用「${sanitizeMarkdown(c.name, 40)}」现已生效${replaced ? `，已替换旧版本（${replaced.specHash.slice(0, 8)}）` : ''}。${where}发「${sanitizeMarkdown(c.name, 40)}」即可使用。${rv.docUrl ? `\n\n[查看代码文档](${rv.docUrl})` : ''}` },
      ]));
      await note(`**${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC：飞书审批通过，${live ? '应用已生效' : '等待发布'}。**`);
    } else if (inst.status === 'REJECTED' || inst.status === 'CANCELED' || inst.status === 'DELETED') {
      const back = this.rejected(c, null);
      const why = inst.status === 'REJECTED' ? `审核人驳回${inst.comments.length ? `：${inst.comments.join('；')}` : ''}` : '审批已撤回';
      this.store.audit(null, 'review.feishu_closed', { id: c.id, instanceCode, status: inst.status });
      emitEvent('app.rejected', appEvent(c, { reason: why }));
      if (meta.claimMessageId) await this.patch(meta.claimMessageId, back ? this.devCard(c, `❌ 没有通过审核：${sanitizeMarkdown(why, 500)}`) : shell(`未通过：${c.name}`, 'red', [{ tag: 'markdown', content: sanitizeMarkdown(why, 500) }]));
      await this.onRejected(c, why).catch(e => log('onRejected failed', (e as Error).message));
      await note(`**${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC：${why}。**`);
    }
  }

  /** Fast pre-check used before answering a card callback. */
  checkClaimer(cmdId: string, caller: Caller): void {
    const c = this.store.getCommand(cmdId);
    if (!c || c.status !== 'draft') throw new AmberError('stale', '这张认领卡已失效');
    const meta = this.store.getMeta(c.id);
    if (meta.expectedClaimer && meta.expectedClaimer !== caller.unionId) throw new AmberError('not_claimer', '只有指定的认领人可以操作');
    if (c.scopeType === 'group' && caller.chatId !== c.chatId) throw new AmberError('wrong_chat', '只能在草稿所属的群里认领');
    this.checkOwnerForNewVersion(c, caller);
  }

  /** A draft from before a service began to ask for `requires`: it is not live yet, so it has to declare like a new one. */
  checkDeclared(c: CommandRow): void {
    const undeclared = missingRequires(c.script);
    if (undeclared) throw new AmberError('requires_missing', `这个${c.status === 'draft' ? '草稿缺少声明，请先点「丢弃」，再' : '版本缺少声明，不能提交审核。请'}让 agent 补上后重新提交。${undeclared}`);
  }

  /** What an app's code names without declaring it (pages.ts). */
  namesIn: (s: Script) => Named = () => ({});

  /** Page uploads that call an app still to be claimed: shown on its claim card and settled with it (pages.ts). */
  pages: { on(c: CommandRow): ClaimPages | undefined; join(c: CommandRow): Promise<void>; claimed(c: CommandRow, by: Pick<Caller, 'unionId' | 'openId'>, how: 'live' | 'review' | 'drop'): Promise<unknown[]> } =
    { on: () => undefined, join: async () => {}, claimed: async () => [] };
  /** A trial run of this draft is under way: its card is replaced when it ends (bot.ts). */
  trying: (id: string) => boolean = () => false;

  private claimCardOf(c: CommandRow, trial?: Parameters<typeof claimCard>[1], notifyOpenId?: string): object {
    return claimCard(c, trial, this.store.getMeta(c.id).submittedBy, this.prevOf(c.id), notifyOpenId, this.pages.on(c));
  }
  /** The claim card as it should look now, with the latest successful trial. */
  private async claimCardNow(c: CommandRow): Promise<object> {
    const m = this.store.getMeta(c.id), out = m.trialBy ? this.store.lastTrialResult(c.id) : undefined;
    return this.claimCardOf(c, out === undefined ? undefined : { by: await this.openIdOf(m.trialBy!), blocks: [{ kind: 'markdown', text: out }], ...this.selfUseView(c) },
      c.scopeType === 'group' && m.submittedFor ? await this.openIdOf(m.submittedFor) : undefined);
  }
  /** What a claim card shows besides the app has changed. */
  async refreshClaimCard(id: string): Promise<void> {
    const c = this.store.getCommand(id), to = this.store.getMeta(id).claimMessageId;
    if (!c || c.status !== 'draft' || !to || this.trying(id)) return;
    const card = await this.claimCardNow(c);
    if (this.store.getCommand(id)!.status === 'draft' && !this.trying(id)) await this.patch(to, card);
  }

  /** Claim card for a trial run that was refused before it could run: the buttons stay, so the draft can still be dropped. */
  trialRefusedCard(id: string, error: string): object {
    const c = this.store.getCommand(id);
    if (!c || c.status !== 'draft') return shell('Amber', 'grey', [{ tag: 'markdown', content: error }]);
    return this.claimCardOf(c, { error });
  }

  /** Claim card for a trial run whose result card Feishu refused to show: keeps the buttons, drops the results. */
  trialUnshownCard(id: string, caller: Caller): object {
    const c = this.store.getCommand(id);
    if (!c || c.status !== 'draft') return shell('Amber', 'grey', [{ tag: 'markdown', content: '这张认领卡已失效（草稿已提交、丢弃或不存在）。' }]);
    const meta = this.store.getMeta(c.id);
    const trial = meta.trialBy === caller.unionId
      ? { by: caller.openId, blocks: [{ kind: 'markdown' as const, text: '⚠️ 试运行成功了，但结果在飞书卡片里显示不了（飞书拒收了这张卡）。提交审核时，完整结果会写进审核文档。' }], ...this.selfUseView(c) }
      : { error: '试运行结果在飞书卡片里显示不了（飞书拒收了这张卡）' };
    return this.claimCardOf(c, trial);
  }

  /** The live version of the same app, which this one replaces when it goes live. Not only the one it was submitted
   *  against: going back to an earlier version changes which one is live. */
  prevOf(id: string): CommandRow | undefined {
    const c = this.store.getCommand(id), r = this.store.getMeta(id).replaces;
    const p = c ? this.store.activeByName(c.chatId, c.line) : undefined;
    return p && p.id !== id && (p.id === r || p.ownerUnionId === c!.ownerUnionId || (!!r && this.store.getCommand(r)?.ownerUnionId === p.ownerUnionId)) ? p : undefined;
  }

  /** A new version keeps the command's secrets and configuration: only its creator may claim (and trial-run) it.
   *  Not an admin either (#4): claiming would make them the owner, running it with the creator's settings. */
  private checkOwnerForNewVersion(c: CommandRow, caller: Caller): void {
    // The version it was submitted to replace, even if that one has been retired since: its creator's secrets
    // and configuration stay while this draft is in progress.
    const r = this.store.getMeta(c.id).replaces;
    const prev = r ? this.store.getCommand(r) : undefined;
    if (prev && prev.ownerUnionId !== caller.unionId) {
      throw new AmberError('not_owner', `这是「${c.name}」的新版本，只有原创建人可以认领`);
    }
  }

  /** Self-use without review (config selfUse): the services such an app may use. undefined = off. */
  selfUseServices: string[] | undefined;

  /** Do people other than its creator use this app: global, listed, or called by a page others use? (bot.ts) */
  inUse: (c: CommandRow) => boolean = () => false;

  /** May this draft go live without review, for its claimer's own use? Not when others use the app: they keep the live
   *  version until a new one is reviewed. */
  selfUseAllowed(c: CommandRow): boolean {
    return !!this.selfUseServices && !selfUseBlockers(c.script, this.selfUseServices, { envProven: this.envProvenFor(c) }).length && !this.inUse(c);
  }
  /** For the claim card: what 「直接生效」 will do, and why it only saves a 开发版. */
  private selfUseView(c: CommandRow): { selfUse: boolean; whyDev?: string } {
    if (this.selfUseAllowed(c)) return { selfUse: true };
    if (this.inUse(c)) return { selfUse: false, whyDev: '这个应用有别人在用' };
    const why = this.selfUseServices ? selfUseBlockers(c.script, this.selfUseServices, { envProven: this.envProvenFor(c) }) : [];
    return { selfUse: false, ...(why.length ? { whyDev: why.join('、') } : {}) };
  }

  /** The draft runs in an environment it proved it came from (its executor confirmed the proof on the latest successful
   *  trial), and that environment is a botmux bot's exported sandbox on an approved executor: the agent's own reach. */
  envProvenFor(c: CommandRow): boolean {
    const p = c.script.env ? parseEnv(c.script.env) : undefined;
    if (!p || !this.store.getMeta(c.id).envProven) return false;
    const env = this.store.approvedExecutor(p.executor)?.envs[p.env];
    return typeof env?.source === 'string' && env.source.startsWith('botmux:');
  }

  /** Called after a version is activated: retire the version it replaced and hand over (D38). */
  onReplaced: (prev: CommandRow, next: CommandRow) => Promise<void> = async () => {};
  /** Amber Store (#4): is this command an app's original (its new versions become the app's)? */
  isListed: (c: CommandRow) => boolean = () => false;

  /** A version was approved: it may be what a page waits for (pages.ts). */
  onApproved: (c: CommandRow) => Promise<void> = async () => {};
  onRejected: (c: CommandRow, why: string) => Promise<void> = async () => {};

  /** Makes a version live in place of the current one. No waiting in here, so several can switch in one go. */
  private swap(c: CommandRow, how: LiveHow, via: Record<string, unknown>): CommandRow | undefined {
    const prev = this.prevOf(c.id);
    if (prev) {
      // Retire first: only one active command per name per chat.
      this.store.setStatus(prev.id, 'retired');
      this.store.audit(null, 'command.replace', { old: prev.id, oldSpec: prev.specHash, new: c.id, newSpec: c.specHash });
    }
    // A new version stays global, unless it now runs in an executor environment (ENV_NOT_GLOBAL).
    this.store.setGlobal(c.id, !!prev?.global && !c.script.env);
    // An older 开发版 is overtaken; a newer one stays.
    for (const d of this.store.devVersions(c.ownerUnionId)) {
      if (d.id !== c.id && d.status === 'dev' && d.chatId === c.chatId && d.line === c.line && d.createdAt <= c.createdAt) this.store.setStatus(d.id, 'rejected');
    }
    this.store.setLive(c.id, how);
    this.store.audit(null, 'command.active', { id: c.id, specHash: c.specHash, ...via });
    return prev;
  }
  private async handOver(prev: CommandRow | undefined, id: string): Promise<void> {
    if (prev) await this.onReplaced(prev, this.store.getCommand(id)!).catch(e => log('onReplaced failed', (e as Error).message));
  }

  private async activate(c: CommandRow, via: Record<string, unknown>, how: LiveHow = 'review'): Promise<CommandRow | undefined> {
    const prev = this.swap(c, how, via);
    emitEvent('app.approved', appEvent(this.store.getCommand(c.id)!, { newVersion: !!prev }));
    await this.handOver(prev, c.id);
    return prev;
  }

  /** Review passed: live now — or, submitted through a page, once that page is published. */
  private async approved(c: CommandRow, via: Record<string, unknown>): Promise<{ replaced?: CommandRow; live: boolean }> {
    let replaced: CommandRow | undefined;
    if (this.store.getCommand(c.id)!.hold) {
      this.store.setApproved(c.id);
      this.store.audit(null, 'command.approved', { id: c.id, specHash: c.specHash, ...via });
    } else replaced = await this.activate(c, via);
    await this.onApproved(this.store.getCommand(c.id)!).catch(e => log('onApproved failed', (e as Error).message));
    return { replaced, live: this.store.getCommand(c.id)!.status === 'active' };
  }

  /** Not approved: a 开发版 is one again (true); anything else ends here. */
  private rejected(c: CommandRow, actor: string | null): boolean {
    if (this.store.getCommand(c.id)!.devAt) { this.store.setDev(c.id); return true; }
    this.store.setStatus(c.id, 'rejected');
    dropOrphanSettings(this.store, c.chatId, c.line, actor);
    return false;
  }

  private devCard(c: CommandRow, note?: string, approved = false): object {
    return devSavedCard(c, { by: this.store.getMeta(c.id).ownerOpenId, hasLive: !!this.prevOf(c.id), note, approved });
  }
  private approvedCard(c: CommandRow): object { return this.devCard(c, '✅ 已通过审核，发布后生效。', true); }

  /** Approved 开发版s go live at the same moment, together with `alongside` (the page that needs them). */
  async goLiveTogether(cmds: CommandRow[], by: string, alongside: () => void = () => {}): Promise<void> {
    const done: { prev?: CommandRow; id: string }[] = [];
    this.store.atomically(() => {
      for (const { id } of cmds) {
        const c = this.store.getCommand(id);
        if (!c || c.status !== 'dev' || !c.approved) throw new AmberError('changed', `应用「${c?.name ?? id}」还没有通过审核，或者刚刚又更新了`);
        if (computeSpecHash(c) !== c.specHash) throw new AmberError('spec_mismatch', `应用「${c.name}」的定义与审核通过的版本不一致`);
        done.push({ prev: this.swap(c, 'review', { via: 'publish', by }), id });
      }
      alongside();
    });
    for (const d of done) emitEvent('app.approved', appEvent(this.store.getCommand(d.id)!, { newVersion: !!d.prev }));
    for (const d of done) await this.handOver(d.prev, d.id);
  }

  /** A self-use version (live, never reviewed) to be reviewed as it is: a copy goes through review and takes its place. */
  reviewCopy(live: CommandRow): CommandRow {
    const c = this.store.insertCommand({ scopeType: live.scopeType, chatId: live.chatId, ownerUnionId: live.ownerUnionId, name: live.name, description: live.description,
      params: live.params, script: live.script, options: live.options, status: 'draft', line: live.line });
    const m = this.store.getMeta(live.id);
    this.store.setMeta(c.id, { ownerOpenId: m.ownerOpenId ?? null, submittedBy: m.submittedBy ?? null, trialBy: live.ownerUnionId, replaces: live.id, expectedClaimer: live.ownerUnionId });
    return this.store.getCommand(c.id)!;
  }

  // ---------- the versions of an app that were live, for its creator

  /** Numbered in the order they were made; the 开发版 comes next. */
  numbered(c: CommandRow): Map<string, number> {
    const before = new Set(this.store.versionsOf(c.id).map(v => v.id));   // from a former creator, for an app that changed hands
    const live = this.store.commandsInChatNamed(c.chatId, c.line).filter(v => (v.ownerUnionId === c.ownerUnionId || before.has(v.id)) && (v.status === 'active' || v.status === 'retired')).sort((a, b) => a.createdAt - b.createdAt);
    return new Map(live.map((v, i) => [v.id, i + 1]));
  }
  private lives(c: CommandRow): { v: CommandRow; n: number }[] {
    return keptVersions([...this.numbered(c)].map(([id, n]) => ({ v: this.store.getCommand(id)!, n })).filter(x => x.v.ownerUnionId === c.ownerUnionId).sort((a, b) => Number(b.v.status === 'active') - Number(a.v.status === 'active') || (b.v.liveAt ?? b.v.createdAt) - (a.v.liveAt ?? a.v.createdAt)), x => x.v.liveAt ?? x.v.createdAt);
  }
  private currentDev(c: Pick<CommandRow, 'ownerUnionId' | 'chatId' | 'line'>): CommandRow | undefined {
    return this.store.devVersions(c.ownerUnionId).filter(d => d.chatId === c.chatId && d.line === c.line).at(-1);
  }
  /** Every 开发版 its creator saved lately, the latest first. Going back to one makes a copy with the same number, so a
   *  number may have several rows: the one in use counts, else the last. */
  private devs(c: CommandRow): { v: CommandRow; no: number; at: number; current: boolean; published?: number }[] {
    const cur = this.currentDev(c), nums = this.numbered(c), by = new Map<number, CommandRow[]>();
    for (const v of this.store.commandsInChatNamed(c.chatId, c.line).filter(v => v.devNo && v.ownerUnionId === c.ownerUnionId).sort((a, b) => a.createdAt - b.createdAt)) by.set(v.devNo!, [...(by.get(v.devNo!) ?? []), v]);
    const all = [...by].map(([no, l]) => {
      const published = l.map(v => nums.get(v.id)).filter(n => n !== undefined).at(-1);
      return { v: l.find(v => v.id === cur?.id) ?? l.at(-1)!, no, at: l[0].createdAt, current: l.some(v => v.id === cur?.id), ...(published ? { published } : {}) };
    }).sort((a, b) => b.no - a.no);
    return keptVersions(all, x => x.at);
  }
  versions(c: CommandRow) {
    const by = (v: CommandRow) => this.store.getMeta(v.id).submittedBy ?? null;
    return {
      devs: this.devs(c).map(({ v, ...d }) => ({ ...d, requestedBy: by(v), ...(d.current ? { state: v.status === 'pending' ? 'pending' : v.approved ? 'approved' : 'dev' } : {}), ...(!d.current && v.status === 'active' ? { live: true } : {}) })),
      history: this.lives(c).map(({ v, n }) => ({ version: n, at: v.liveAt ?? v.createdAt, requestedBy: by(v), how: v.liveHow ?? (v.selfApproved ? 'self' : 'review'), live: v.status === 'active',
        ...(v.status !== 'active' && this.needsReview(v) ? { review: true } : {}) })),
    };
  }
  /** Code and definition, from one version to another: "3" = the third that was live, "d3" = 开发版 3. */
  compare(c: CommandRow, from: string, to: string): { files: FileDiff[] } {
    const files = (key: string) => {
      const n = Number(key.replace(/^d/, ''));
      const v = key.startsWith('d') ? this.devs(c).find(x => x.no === n)?.v : this.lives(c).find(x => x.n === n)?.v;
      if (!v) throw new AmberError('not_found', `${key.startsWith('d') ? devLabel(n) : `V${n}`} 已经不在了`);
      const { code, ...run } = v.script;
      return [Buffer.from(code), Buffer.from(JSON.stringify({ 说明: v.description, 参数: v.params, 选项: { confirm: v.options.confirm }, 运行方式: run }, null, 2))];
    };
    const a = files(from), b = files(to);
    return { files: ['代码', '设置'].map((f, i) => { const d = diffFile(f + '.txt', a[i], b[i]); return d && { ...d, path: f }; }).filter(f => f !== undefined) };
  }
  /** What an agent should go on from, and whether the person went back to it (base.ts). */
  current(live: CommandRow | undefined, owner: string | undefined, dev = live && this.currentDev({ ...live, ownerUnionId: owner ?? live.ownerUnionId })): { cur: CurrentVersion; wentBack: boolean; used: (hash: string) => boolean } | undefined {
    const c = dev ?? live;
    if (!c) return undefined;
    const line = this.store.commandsInChatNamed(c.chatId, c.line).filter(v => v.ownerUnionId === c.ownerUnionId);
    return {
      cur: { version: dev?.devNo ? devLabel(dev.devNo) : `V${this.numbered(c).get(c.id) ?? 1}`, hash: c.specHash, at: c.devAt ?? c.liveAt ?? c.createdAt, by: this.store.getMeta(c.id).submittedBy ?? null, dev: !!dev },
      wentBack: dev ? line.some(v => (v.devNo ?? 0) > (dev.devNo ?? 0)) : c.liveHow === 'rollback',
      used: h => line.some(v => v.specHash === h && (v.devNo || v.status === 'active' || v.status === 'retired')),
    };
  }
  /** For `amber current`: the app of this name here, as submitting a new version would find it. */
  folders(chatId: string, chatType: string, person?: string): string[] { return foldersFor(this.store, chatId, chatType, person); }
  currentOf(chatId: string, name: string, person?: string): CurrentVersion {
    const same = this.store.activeByChatName(chatId, name).filter(c => !this.store.installOf(c.id) && (!person || c.ownerUnionId === person));
    const dev = person ? this.store.devVersions(person).filter(c => c.chatId === chatId && c.name === name && (!same[0] || same[0].line === c.line)).at(-1) : undefined;
    const r = !person && same.length > 1 ? undefined : this.current(same[0], person, dev);
    if (!r) throw new AmberError('not_found', same.length > 1 ? `这里有好几个叫「${name}」的应用，请用 --user 指明是谁的` : `这里没有${person ? '这个人的' : ''}应用「${name}」`);
    return r.cur;
  }
  /** It was live for its creator alone, and may not be live now without review (others use the app). */
  private needsReview(v: CommandRow): boolean { return v.selfApproved && !this.selfUseAllowed(v); }

  /** The creator goes back to a version that was live. Code only: settings, configuration and data stay as they are.
   *  One that needs review first (`submit`: the creator agreed) goes there as their 开发版, and is live once it passes. */
  async rollback(c: CommandRow, by: Pick<Caller, 'unionId' | 'openId'>, version: number, submit = false): Promise<{ cmd: CommandRow; submitted: boolean }> {
    const actor = by.unionId;
    if (c.ownerUnionId !== actor) throw new AmberError('forbidden', '只有应用的创建人可以回滚');
    if (c.status !== 'active') throw new AmberError('bad_request', '还没有生效的版本，不能回滚');
    if (this.store.installOf(c.id)) throw new AmberError('bad_request', '从 Amber Store 安装的应用不能回滚');
    const t = this.lives(c).find(x => x.n === version)?.v;
    if (!t) throw new AmberError('not_found', '这个版本已经不在了');
    if (t.id === c.id) throw new AmberError('bad_request', '现在用的就是这个版本');
    if (computeSpecHash(t) !== t.specHash) throw new AmberError('spec_mismatch', '这个版本的定义和当时生效的不一致，不能回滚');
    try { validateScript(t.script); } catch (e) { throw new AmberError('invalid_script', `这个版本不符合现在的要求，不能回滚：${(e as Error).message}`); }
    if (c.global && t.script.env) throw new AmberError('env_not_global', ENV_NOT_GLOBAL);
    if (this.needsReview(t)) {
      if (!submit) throw new AmberError('review_required', '这个版本没有审核过，要先提交审核，通过后才能回滚到它');
      if (this.store.devVersions(actor).some(d => d.chatId === c.chatId && d.line === c.line)) throw new AmberError('has_dev', '这个应用已经有一个开发版。先发布或丢弃它，再回滚到没审核过的版本');
      const copy = this.reviewCopy(t);
      this.store.setDev(copy.id);
      try { await this.submit(this.store.getCommand(copy.id)!, by); } catch (e) { this.store.setStatus(copy.id, 'rejected'); throw e; }
      this.store.audit(actor, 'command.rollback', { id: copy.id, name: t.name, from: c.id, version, review: true });
      return { cmd: c, submitted: true };
    }
    const prev = this.swap(t, 'rollback', { via: 'rollback', by: actor });
    this.store.audit(actor, 'command.rollback', { id: t.id, name: t.name, from: c.id, version });
    await this.handOver(prev, t.id);
    return { cmd: this.store.getCommand(t.id)!, submitted: false };
  }

  /** The creator goes back to one of their 开发版s: theirs alone, so nobody reviews it (publishing it asks for that, as
   *  always). A copy, so that what was published or reviewed from the old one stays as it is recorded. */
  rollbackDev(c: CommandRow, actor: string, no: number): CommandRow {
    if (c.ownerUnionId !== actor) throw new AmberError('forbidden', '只有应用的创建人可以回滚');
    const cur = this.currentDev(c), t = this.devs(c).find(x => x.no === no);
    if (!t) throw new AmberError('not_found', '这个开发版已经不在了');
    if (t.current) throw new AmberError('bad_request', '现在用的就是这个开发版');
    if (t.v.status === 'active') throw new AmberError('bad_request', '它就是现在的生产版。要回到它，丢弃开发版就行');
    if (this.store.commandsInChatNamed(c.chatId, c.line).some(v => v.ownerUnionId === actor && v.status === 'pending')) throw new AmberError('in_review', '有一个版本正在审核，等审核结束后再换');
    if (computeSpecHash(t.v) !== t.v.specHash) throw new AmberError('spec_mismatch', '这个版本的定义和当时保存的不一致，不能回滚');
    try { validateScript(t.v.script); } catch (e) { throw new AmberError('invalid_script', `这个版本不符合现在的要求，不能回滚：${(e as Error).message}`); }
    return this.store.atomically(() => {
      const copy = this.reviewCopy(t.v);
      if (cur) this.store.setStatus(cur.id, 'rejected');
      this.store.setDev(copy.id, no);
      this.store.audit(actor, 'command.dev_rollback', { id: copy.id, name: c.name, dev: no, from: cur?.devNo ?? null });
      return this.store.getCommand(copy.id)!;
    });
  }

  /** Claim-card actions. `caller.chatId` is the chat where the card was clicked. */
  async onClaimAction(action: string, cmdId: string, caller: Caller, facts: CallerFacts, form: Record<string, string> = {}, seen = ''): Promise<object> {
    const c = this.store.getCommand(cmdId);
    // A 开发版 can still be submitted for review or dropped, by its creator.
    const dev = c?.status === 'dev' && (action === 'claim_submit' || action === 'claim_drop');
    if (!c || (c.status !== 'draft' && !dev)) return shell('Amber', 'grey', [{ tag: 'markdown', content: '这张认领卡已失效（草稿已提交、丢弃或不存在）。' }]);
    if (dev && c.ownerUnionId !== caller.unionId) throw new AmberError('forbidden', '开发版只有创建人可以操作');
    if (dev && action === 'claim_submit' && c.approved) throw new AmberError('approved', '已经通过审核了，请在网站上发布');
    const meta = this.store.getMeta(c.id);
    if (meta.expectedClaimer && meta.expectedClaimer !== caller.unionId) throw new AmberError('not_claimer', '只有指定的认领人可以操作');
    if (c.scopeType === 'group' && caller.chatId !== c.chatId) throw new AmberError('wrong_chat', '只能在草稿所属的群里认领');
    if (action === 'claim_drop') {
      this.store.setStatus(c.id, 'rejected');
      this.store.audit(caller.unionId, 'draft.drop', { id: c.id });
      dropOrphanSettings(this.store, c.chatId, c.line, caller.unionId);
      return shell(`已丢弃：${c.name}`, 'grey', [{ tag: 'markdown', content: `由 ${person(caller.openId)} 丢弃。` }, ...(dev ? [] : await this.pages.claimed(c, caller, 'drop'))]);
    }
    if (action !== 'claim_drop') this.checkOwnerForNewVersion(c, caller);
    this.checkDeclared(c);
    if (action === 'claim_try') {
      // Only the latest trial counts: a failed one takes back an earlier success, so the submit button
      // (and the fallback card when Feishu refuses the result card) follow the current attempt.
      this.store.setMeta(c.id, { trialBy: null, envProven: null });
      try {
        const r = await runCommand(this.store, c, form, caller, facts, { trial: true, envProof: meta.envProof });
        if (!r.ok) return this.claimCardOf(c, { error: r.error });
        this.store.setMeta(c.id, { trialBy: caller.unionId, envProven: r.envProven ? '1' : null });
        return this.claimCardOf(c, { by: caller.openId, blocks: r.blocks, ...this.selfUseView(c) });
      } catch (e) {
        return this.claimCardOf(c, { error: e instanceof AmberError ? e.message : (e as Error).message });
      }
    }
    // The click also publishes the pages on the card: only as this person saw them.
    if (!dev && (this.pages.on(c)?.seen ?? '') !== seen) return this.claimCardNow(c);
    if (action === 'claim_self') {
      if (meta.trialBy !== caller.unionId) throw new AmberError('trial_first', '请先由你本人试运行成功');
      if (computeSpecHash(c) !== c.specHash) throw new AmberError('spec_mismatch', '定义已变化，请重新提交');
      if (!this.selfUseAllowed(c)) {
        const pending = this.store.devVersions(caller.unionId).some(d => d.chatId === c.chatId && d.line === c.line && d.status === 'pending');
        if (pending) throw new AmberError('in_review', `「${c.name}」有一个版本正在审核，等它结束后再存开发版`);
        this.store.atomically(() => {
          for (const d of this.store.devVersions(caller.unionId)) if (d.chatId === c.chatId && d.line === c.line) this.store.setStatus(d.id, 'rejected');
          this.store.setMeta(c.id, { ownerUnionId: caller.unionId, ownerOpenId: caller.openId ?? null });
          this.store.setDev(c.id);
          this.store.audit(caller.unionId, 'draft.claim', { id: c.id, specHash: c.specHash, dev: true });
        });
        return withMore(this.devCard(c), await this.pages.claimed(c, caller, 'live'));
      }
      this.store.setMeta(c.id, { ownerUnionId: caller.unionId, ownerOpenId: caller.openId ?? null });
      this.store.audit(caller.unionId, 'draft.claim', { id: c.id, specHash: c.specHash, selfUse: true });
      this.store.setSelfApproved(c.id, true);
      await this.activate(c, { via: 'self_use', by: caller.unionId }, 'self');
      const where = c.scopeType === 'p2p' ? '在你和 Amber 的私聊里' : '在本群 @Amber';
      return shell(`已生效（仅自己用）：${c.name}`, 'green', [
        { tag: 'markdown', content: `✅ ${person(caller.openId)} 已认领，应用「${sanitizeMarkdown(c.name, 40)}」已生效，**只有你本人能执行**（未经审核）。${where}发「${sanitizeMarkdown(c.name, 40)}」即可使用。\n<font color="grey">要设为全局、上架、复制或转给别人，请让 agent 重新提交并选「提交审核」。</font>` },
        ...await this.pages.claimed(c, caller, 'live'),
      ]);
    }
    if (action === 'claim_submit') {
      const card = await this.submit(c, caller);
      return dev ? card : withMore(card, await this.pages.claimed(c, caller, 'review'));
    }
    throw new AmberError('unknown', '未知操作');
  }

  /** Sends a claimed version to review. `hold`: once approved it waits for a page to be published with it. */
  async submit(c: CommandRow, caller: Pick<Caller, 'unionId' | 'openId'>, hold = false): Promise<object> {
    const before = c.status, meta = this.store.getMeta(c.id);
    if (this.store.commandsInChatNamed(c.chatId, c.line).some(v => v.id !== c.id && v.status === 'pending')) throw new AmberError('in_review', `「${c.name}」已有一个版本在审核中，请等它结束后再提交`);
    if (meta.trialBy !== caller.unionId) throw new AmberError('trial_first', '请先由你本人试运行成功，再提交审核');
    if (computeSpecHash(c) !== c.specHash) throw new AmberError('spec_mismatch', '定义已变化，请重新提交');
    this.checkDeclared(c);   // here as well, for every way in: an old version sent to review by a rollback or a page
    if (this.reviewers.length === 0) throw new AmberError('no_reviewers', '审核人名单未配置或无法解析，暂时不能提交审核');
    // Checked before anything changes: a draft that cannot be submitted stays a draft.
    if (this.review?.enabled) {
      if (!caller.openId) throw new AmberError('no_open_id', '无法识别认领人');
      if (this.reviewerOpenIds.length !== this.reviewers.length) throw new AmberError('no_reviewers', '审核人名单无法解析成飞书账号，暂时不能提交审核');
    }
    // All or nothing: a draft whose submission could not be recorded in full stays a draft.
    this.store.atomically(() => {
      this.store.setMeta(c.id, { ownerUnionId: caller.unionId, ownerOpenId: caller.openId ?? null });
      this.store.setStatus(c.id, 'pending');
      this.store.setHold(c.id, hold);
      // Submitted before and turned down: that round no longer counts.
      this.store.clearReviews(c.id);
      this.store.setSubmission(c.id, caller.unionId);
      this.store.audit(caller.unionId, 'draft.claim', { id: c.id, specHash: c.specHash });
    });
    // Asked only now: before the status changed, another trial could have started meanwhile.
    const name = await this.nameNow(caller.unionId).catch(() => undefined);
    if (name) try { this.store.nameSubmission(c.id, name); } catch (e) { log('submitter not named', c.id, (e as Error).message); }
    const fresh = this.store.getCommand(c.id)!;
    if (this.review?.enabled) {
      try {
        const creator = name ?? (await this.nameOf(caller.unionId)) ?? '认领人';
        const prevC = this.prevOf(c.id);
        const doc = await this.review.createDoc(fresh, { creator, submittedBy: meta.submittedBy, trial: this.store.lastTrialResult(c.id) ?? (meta.replaces && this.store.getCommand(meta.replaces)?.specHash === c.specHash ? this.store.lastTrialResult(meta.replaces) : undefined), prev: prevC, listed: !!prevC && this.isListed(prevC) });
        const instance = await this.review.startApproval(fresh, caller.openId!, this.reviewerOpenIds, doc.url, creator, this.prevOf(c.id));
        this.store.setReview(c.id, { instance, docUrl: doc.url, docId: doc.docId });
        this.store.audit(caller.unionId, 'review.feishu_started', { id: c.id, instance, doc: doc.url });
        log('feishu review started', c.id, instance);
        emitEvent('app.review_started', appEvent(fresh, { newVersion: !!prevC }));
        return shell(`审核中：${c.name}`, 'yellow', [
          { tag: 'markdown', content: `${person(caller.openId)} 已认领并提交审核。\n已发起飞书审批「Amber命令申请」，需要${reviewRuleText(this.policy, this.reviewers.length)}同意后生效。\n\n**完整代码与试运行结果**：[查看文档](${doc.url})` },
        ]);
      } catch (e) {
        // Back to what it was, so the claimer can retry.
        this.store.atomically(() => { this.store.setStatus(c.id, before); this.store.setHold(c.id, false); this.store.setSubmission(c.id, null); });
        log('feishu review failed', (e as Error).message);
        throw new AmberError('feishu_review_failed', `发起飞书审批失败：${(e as Error).message.slice(0, 200)}`);
      }
    }
    for (const r of this.reviewers) {
      try { await this.send({ unionId: r }, reviewCard(fresh, caller.openId, { approved: 0, total: this.reviewers.length, policy: this.policy })); }
      catch (e: any) { log('review card send failed', r.slice(0, 8), e?.response?.data?.code ?? e?.message); }
    }
    emitEvent('app.review_started', appEvent(fresh, { newVersion: !!this.prevOf(c.id) }));
    return shell(`审核中：${c.name}`, 'yellow', [
      { tag: 'markdown', content: `${person(caller.openId)} 已认领并提交审核。需要${reviewRuleText(this.policy, this.reviewers.length)}通过后生效。` },
    ]);
  }

  async onReviewAction(action: string, cmdId: string, specHash: string, reason: string, caller: Caller): Promise<object> {
    if (!this.reviewers.includes(caller.unionId)) throw new AmberError('not_reviewer', '你不在审核人名单里');
    const c = this.store.getCommand(cmdId);
    if (!c) throw new AmberError('not_found', '应用不存在');
    if (c.status !== 'pending' || c.specHash !== specHash) {
      return shell(`审核：${c.name}`, 'grey', [{ tag: 'markdown', content: '这张审核卡已失效（应用已生效、被驳回，或审核期间被修改）。' }]);
    }
    if (action === 'review_no' && !reason.trim()) throw new AmberError('reason_required', '驳回请填写原因');
    const decision = action === 'review_ok' ? 'approve' : 'reject';
    this.store.recordReview(c.id, c.specHash, caller.unionId, decision, decision === 'reject' ? reason.trim() : null);
    this.store.audit(caller.unionId, `review.${decision}`, { id: c.id, specHash: c.specHash, reason: decision === 'reject' ? reason.trim() : undefined });
    const reviews = this.store.reviewsFor(c.id, c.specHash).filter(r => this.reviewers.includes(r.reviewer));
    const approved = reviews.filter(r => r.decision === 'approve').length;
    const meta = this.store.getMeta(c.id);
    if (decision === 'reject') {
      const back = this.rejected(c, caller.unionId);
      emitEvent('app.rejected', appEvent(c, { reason: reason.trim() }));
      await this.onRejected(c, reason.trim()).catch(e => log('onRejected failed', (e as Error).message));
      if (meta.claimMessageId) await this.patch(meta.claimMessageId, back ? this.devCard(c, `❌ 没有通过审核：${sanitizeMarkdown(reason.trim(), 300)}`) : shell(`已驳回：${c.name}`, 'red', [{ tag: 'markdown', content: `审核人驳回：${sanitizeMarkdown(reason.trim(), 300)}` }]));
    } else if (reviewPassed(this.policy, this.reviewers, reviews.filter(r => r.decision === 'approve').map(r => r.reviewer))) {
      const { live } = await this.approved(c, { via: 'card_review' });
      const where = c.scopeType === 'p2p' ? '在你和 Amber 的私聊里' : '在本群 @Amber';
      if (meta.claimMessageId) await this.patch(meta.claimMessageId, !live ? this.approvedCard(c) : shell(`已生效：${c.name}`, 'green', [
        { tag: 'markdown', content: `✅ 应用「${sanitizeMarkdown(c.name, 40)}」已通过审核（${reviewRuleText(this.policy, this.reviewers.length)}），现已生效。${where}发「${sanitizeMarkdown(c.name, 40)}」即可使用。` },
      ]));
    } else if (meta.claimMessageId) {
      await this.patch(meta.claimMessageId, shell(`审核中：${c.name}`, 'yellow', [{ tag: 'markdown', content: `已提交审核，**${approved} / ${this.reviewers.length}** 位审核人已通过（需要${reviewRuleText(this.policy, this.reviewers.length)}）。` }]));
    }
    return reviewCard(c, meta.ownerOpenId, { approved, total: this.reviewers.length, mine: decision, policy: this.policy });
  }
}
