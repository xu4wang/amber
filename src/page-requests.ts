// Requests to open pages, made in a Feishu approval of their own (config `pageRequests`). Anyone may ask, for themselves or
// for others: the approval goes to the asker's own approvers, so Amber does not check who asks. Amber reads each request from Feishu, finds the pages it names and what
// their apps need from services (`requires`), and keeps that as it was when the request came in: later steps go by this
// record, not by what the pages have become. Only apps that declared nothing are looked at again, until their creator has.
// With `required`, people are added to pages no other way: once the approval has passed its last node, whose people gave them
// access to the data, Amber adds them. It does not check that access; without it the page opens and its queries are refused.
import type * as lark from '@larksuiteoapi/node-sdk';
import type { CommandRow, PageRow, Store } from './db.ts';
import { createHash } from 'node:crypto';
import { listed, type PageSources } from './page-sources.ts';
import { OWN_SOURCES, declaredFor } from './late-declarations.ts';
import { closedCard, pageRequestCard, sanitizeMarkdown } from './cards.ts';
import { AmberError } from './engine.ts';

export interface PageRequestConfig {
  /** approval_code of the approval definition. */
  code: string;
  /** Widget ids in its form: text (page names), contacts (who is to open them). */
  pagesField: string; peopleField: string;
  /** open_id of the person findings are posted as (Feishu has no comments by apps). Unset = nothing is posted. */
  commentAs?: string;
  /** People are added to pages only this way: once the approval has passed Amber adds them, and tells those concerned. */
  required?: boolean;
  /** With `required`: node_id of the approval's last node, whose people give the access to data. */
  handleNode?: string;
  /** What they are told to do, below what was asked for. */
  handleNote?: string;
  /** Feishu's own number of the approval (`id` or `pid` in the address of its edit page): the website links to the form with it, or
   *  else to the list of all forms. */
  formId?: string;
  /** chat_id: the list also goes to this group when it asks for data, with a note of its own on what to do there. */
  handleChat?: string; handleChatNote?: string;
  /** Text fields shown wherever the request is, as filled in: `title` says what it means for whoever handles it. Not shown when
   *  empty, or when the form left the field out. */
  notes?: { field: string; title: string }[];
  /** open_ids told instead of the people of that node (to try it out). */
  notifyTo?: string[];
}
/** What Amber did about a request. */
export interface PageRequestProgress {
  /** Whose turn it was at `handleNode`: open_ids. */
  handlers?: string[];
  /** Stopped by one of them (union_id): nobody is added, whatever becomes of the approval. */
  stopped?: { by: string; at: number };
  openedAt?: number;
  /** By open_id: the list (listOf) each was shown last, and when it had arrived. */
  listed?: Record<string, { list: string; at: number }>;
  /** Who finished the last node without having seen the list, and may confirm it; and the list one of them confirmed. */
  finishers?: string[]; confirmed?: string;
  /** Notices sent (or given up on), as kind:recipient; failed attempts by the same key. */
  told?: string[]; tries?: Record<string, number>;
  /** When the group was first to get a list, by list: tried again only while Feishu still knows a repeat (CHAT_RETRY_MS). */
  chat?: Record<string, number>;
}

export interface RequestedPage {
  id: string; name: string; label: string; version: number; ownerUnionId: string;
  /** `requires`: what each declared, by service; without one it asks for nothing or is in `undeclared`. */
  apps: { name: string; commandId: string; specHash: string; requires: Record<string, string[]> }[];
  /** The same for all of them together. */
  requires: Record<string, string[]>;
  /** Apps calling a service that asks for declarations, from before it did. */
  undeclared: { app: string; commandId: string; service: string }[];
  /** What the page itself says about data that comes from no app that declares, and whether it still has to (page-sources.ts). */
  sources?: PageSources; unsaid?: boolean;
  /** Items its files or apps name without declaring them: for people to look at. */
  mentioned?: string[];
  /** Requested pages showing this one inside them (ids): each page has its own access list, so it is needed as well. */
  embeddedIn: string[];
  /** Named in the request itself. Not recorded in older ones. */
  asked?: boolean;
}
export interface PageRequestData {
  initiator: string | null;
  people: string[];
  pages: RequestedPage[];
  /** Why the request cannot go on as filled in; it has to be submitted again. */
  problems: string[];
  /** What was written in the fields of `notes`. */
  notes?: { title: string; text: string }[];
  /** When it was handed in, by Feishu's clock. Amber reads it up to a minute later (longer after downtime). */
  submittedAt: number | null;
}
export interface PageRequestRow { instance: string; status: string; data: PageRequestData; commentedAt: number | null; progress: PageRequestProgress; /** Nothing left to do for it. */ done: boolean; createdAt: number; updatedAt: number }

export const PAGE_REQUEST_OPEN = 'PENDING';
const MAX_PAGES = 20, MAX_PEOPLE = 50;
const needsOf = (p: RequestedPage): string[] => [...new Set([...Object.values(p.requires).flat(), ...(p.sources ? listed(p.sources) : [])])];
/** What the pages of a request read, together. */
const listItems = (d: PageRequestData): string[] => [...new Set(d.pages.flatMap(needsOf))];
/** Whether it can be acted on at all: read in full, and every app says what it needs. */
export const ready = (d: PageRequestData): boolean => !d.problems.length && !d.pages.some(p => p.undeclared.length || p.unsaid);
/** How far back requests are looked for: long enough to catch up after Amber was down over a long weekend. */
const LOOKBACK_MS = 7 * 24 * 3600_000;
const COMMENT_MAX = 3000, NOTE_MAX = 800;

export function pageRequestsOf(v: unknown): PageRequestConfig {
  const o = (v ?? {}) as Record<string, unknown>;
  const need = ['code', 'pagesField', 'peopleField'];
  const bad = need.filter(k => typeof o[k] !== 'string' || !(o[k] as string).trim());
  if (bad.length) throw new Error(`config.json: pageRequests needs ${bad.join(', ')}`);
  if (o.commentAs !== undefined && (typeof o.commentAs !== 'string' || !/^ou_[A-Za-z0-9]+$/.test(o.commentAs))) throw new Error('config.json: pageRequests.commentAs must be an open_id');
  if (o.required !== undefined && typeof o.required !== 'boolean') throw new Error('config.json: pageRequests.required must be true or false');
  if (o.required && (typeof o.handleNode !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(o.handleNode))) throw new Error('config.json: pageRequests.required needs handleNode: the node_id of the last node, not its name');
  if (o.handleNote !== undefined && typeof o.handleNote !== 'string') throw new Error('config.json: pageRequests.handleNote must be text');
  if (o.formId !== undefined && !(typeof o.formId === 'string' && /^\d{6,30}$/.test(o.formId))) throw new Error('config.json: pageRequests.formId must be the number in the address of the edit page (id=…), as text');
  if (o.handleChat !== undefined && !(typeof o.handleChat === 'string' && /^oc_[A-Za-z0-9]+$/.test(o.handleChat))) throw new Error('config.json: pageRequests.handleChat must be a chat_id');
  if (o.handleChatNote !== undefined && typeof o.handleChatNote !== 'string') throw new Error('config.json: pageRequests.handleChatNote must be text');
  if (o.notes !== undefined && !(Array.isArray(o.notes) && o.notes.every(n => n && [n.field, n.title].every(x => typeof x === 'string' && x.trim())))) throw new Error('config.json: pageRequests.notes must be [{ field, title }]');
  if (o.notifyTo !== undefined && !(Array.isArray(o.notifyTo) && o.notifyTo.length && o.notifyTo.every(x => /^ou_[A-Za-z0-9]+$/.test(String(x))))) throw new Error('config.json: pageRequests.notifyTo must be open_ids');
  return o as unknown as PageRequestConfig;
}

/** Page names as typed: separated by commas (either kind) or line breaks. */
export const splitNames = (text: string): string[] => [...new Set(text.split(/[，,\r\n]+/).map(s => s.trim()).filter(Boolean))];

export interface PageRequestDeps {
  /** What people see the page called. */
  label(p: PageRow): string;
  resolveApp(p: PageRow, name: string): CommandRow;
  /** Pages shown inside this one; no `page` = it cannot be shown any more. */
  embedded(p: PageRow): { ref: string; page?: PageRow }[];
  /** Where the page's own data comes from, with these versions of its apps. */
  sources(p: PageRow, apps: CommandRow[]): { sources: PageSources; missing: boolean; mentioned: string[] };
  /** Services that ask apps to declare what they need. */
  declaring(): string[];
  /** Adds people to the pages, all or none; says why not. `still` is asked right before. */
  open(pages: string[], people: string[], by: { instance: string; still: () => boolean }): Promise<{ why: string; wait: boolean; page?: PageRow } | undefined>;
  url(p: { id: string }): string;
  nameOf(unionId: string): Promise<string | undefined>;
  /** With `once`, Feishu posts the same uuid only once within an hour, and the request is broken off at the timeout. */
  send(to: { unionId?: string; openId?: string; chatId?: string }, card: object, once?: { uuid: string; timeoutMs: number }): Promise<unknown>;
}

/** Feishu's approval app: the form (it knows them by number only, not by code), and one request, whoever looks at it. */
const APPROVAL_APP = 'https://applink.feishu.cn/client/mini_program/open?appId=cli_9cb844403dbb9108';
export const requestFormUrl = (formId?: string): string => `${APPROVAL_APP}&mode=appCenter&width=1136&height=750&path=${encodeURIComponent(formId ? `pc/pages/create-form/index?id=${formId}` : 'pc/pages/create/index')}`;
const requestUrl = (instance: string): string => `${APPROVAL_APP}&mode=sidebar-semi&path=${encodeURIComponent(`pages/detail/index?instanceId=${instance}`)}`;
const MAX_TRIES = 5;
/** Feishu drops a repeat (same uuid) for an hour: a send still under way when this is over must land within that. */
const CHAT_RETRY_MS = 50 * 60_000, CHAT_TIMEOUT_MS = 20_000;

const log = (...a: unknown[]) => console.log(new Date().toISOString(), '[page-requests]', ...a);

/** The same items in any order; undefined = none of that service. */
const same = (a?: string[], b?: string[]) => JSON.stringify(a && [...a].sort()) === JSON.stringify(b && [...b].sort());

export class PageRequests {
  private client: lark.Client;
  private store: Store;
  private cfg: PageRequestConfig;
  private deps: PageRequestDeps;
  private busy = new Map<string, Promise<void>>();

  constructor(client: lark.Client, store: Store, cfg: PageRequestConfig, deps: PageRequestDeps) {
    this.client = client; this.store = store; this.cfg = cfg; this.deps = deps;
  }

  private async req(method: string, url: string, params?: Record<string, unknown>, data?: unknown, timeout?: number): Promise<any> {
    try { return (await (this.client as any).request({ method, url, params, data, ...(timeout ? { timeout } : {}) }))?.data ?? {}; }
    catch (e: any) { const d = e?.response?.data; throw new Error(`${url} → ${d?.code ?? ''} ${d?.msg ?? e?.message}`); }
  }

  /** Feishu does not push approval changes over the long connection, so Amber looks: new requests, and open ones. */
  async poll(now = Date.now()): Promise<void> {
    const codes = new Set(this.store.openPageRequests());   // approved ones too: they can still be taken back
    let token: string | undefined;
    for (let i = 0; i < 50; i++) {
      const d = await this.req('GET', '/open-apis/approval/v4/instances', { approval_code: this.cfg.code, start_time: String(now - LOOKBACK_MS), end_time: String(now), page_size: 100, ...(token ? { page_token: token } : {}) });
      for (const c of d.instance_code_list ?? []) if (!this.store.getPageRequest(String(c))) codes.add(String(c));
      if (!d.has_more || !d.page_token) break;
      token = d.page_token;
    }
    for (const c of codes) await this.sync(c).catch(e => log('request not finished, will retry', c, (e as Error).message));
  }

  /** Reads one request from Feishu. One at a time per request: a slow read and the next poll must not both record it. */
  sync(instance: string): Promise<void> {
    const running = this.busy.get(instance);
    if (running) return running;
    const p = this.syncOne(instance).finally(() => this.busy.delete(instance));
    this.busy.set(instance, p);
    return p;
  }

  private async syncOne(instance: string): Promise<void> {
    const d = await this.req('GET', `/open-apis/approval/v4/instances/${encodeURIComponent(instance)}`, { user_id_type: 'open_id' });
    if (d.approval_code !== this.cfg.code) { log('not a page request', instance); return; }
    let row = this.store.getPageRequest(instance);
    // Approved too long ago by Feishu's own clock (or without saying when): it takes a new request, and stays that way.
    const late = row?.status === 'EXPIRED' || (d.status === 'APPROVED' && !(Number(d.end_time) >= Date.now() - LOOKBACK_MS));
    const status = d.reverted ? 'REVERTED' : late ? 'EXPIRED' : String(d.status ?? '');
    if (!row) {
      // Anything Feishu fails to answer throws and is read again; only what the request itself says is recorded.
      const data = await this.read(d);
      this.store.insertPageRequest(instance, status, data);
      this.store.audit(data.initiator, 'page.request', { instance, status, people: data.people, pages: data.pages.map(p => ({ id: p.id, name: p.name, version: p.version })), problems: data.problems });
      row = this.store.getPageRequest(instance)!;
      if (this.cfg.required && (status === PAGE_REQUEST_OPEN || status === 'APPROVED')) this.store.setPageRequestDone(instance, false);
    } else if (row.status !== status) {
      this.store.setPageRequestStatus(instance, status);
      this.store.audit(null, 'page.request_status', { instance, from: row.status, to: status });
      row = { ...row, status };
    }
    if (!row.data.problems.length && (row.status === PAGE_REQUEST_OPEN || row.status === 'APPROVED')) row = this.corrected(row);
    if (row.status === PAGE_REQUEST_OPEN && !row.data.problems.length && !ready(row.data)) row = this.declaredSince(row);
    if (this.cfg.commentAs && !row.commentedAt && (row.status === PAGE_REQUEST_OPEN || (row.status === 'APPROVED' && row.data.problems.length))) {
      const text = findings(row.data);
      // A post that timed out may have arrived: what is on the approval counts, not what Amber remembers.
      const there = (d.comment_list ?? []).some((c: any) => c?.open_id === this.cfg.commentAs && String(c?.comment ?? '').trim() === text);
      if (!there) await this.req('POST', `/open-apis/approval/v4/instances/${encodeURIComponent(instance)}/comments`, { user_id_type: 'open_id', user_id: this.cfg.commentAs }, { content: JSON.stringify({ text, files: [] }) });
      this.store.setPageRequestCommented(instance);
    }
    const last = this.store.getPageRequest(instance)!;
    if (this.cfg.required && !last.done && await this.follow(last, d) && row.status !== PAGE_REQUEST_OPEN && row.status !== 'APPROVED') this.store.setPageRequestDone(instance, true);
  }

  // ---------- from the last node on: telling people, and adding them

  /** Read again right before it is changed: someone may have stopped the request meanwhile. */
  private mark(instance: string, f: (p: PageRequestProgress) => void): void {
    const p = this.store.getPageRequest(instance)!.progress;
    f(p);
    this.store.setPageRequestProgress(instance, p);
  }

  private readonly chatting = new Set<string>();
  /** The list for the group, on its own: following the requests never waits for it, and nothing depends on it. */
  private async tellChat(row: PageRequestRow, serial: string, list: string): Promise<void> {
    const { instance } = row, chat = this.cfg.handleChat!, key = `chat ${list}:${chat}`, busy = `${instance} ${key}`;
    if (row.progress.told?.includes(key) || this.chatting.has(busy)) return;
    this.chatting.add(busy);
    try {
      const card = await this.chatCard(row, serial);
      // As it is now, first in Feishu (it may have gone back to an earlier node, or on), then here (stopped, or changed).
      const d = await this.req('GET', `/open-apis/approval/v4/instances/${encodeURIComponent(instance)}`, { user_id_type: 'open_id' }, undefined, CHAT_TIMEOUT_MS);
      if (d.status !== PAGE_REQUEST_OPEN || d.reverted || !(d.task_list ?? []).some((t: any) => t?.node_id === this.cfg.handleNode && t.status === 'PENDING')) return;
      const now = this.store.getPageRequest(instance);
      if (!now || now.status !== PAGE_REQUEST_OPEN || now.progress.stopped || now.progress.told?.includes(key) || listOf(now.data) !== list) return;
      const first = now.progress.chat?.[key] ?? Date.now();
      if (Date.now() - first >= CHAT_RETRY_MS) {
        log('group not told, given up', instance);
        return this.mark(instance, p => { (p.told ??= []).push(key); });
      }
      this.mark(instance, p => { (p.chat ??= {})[key] = first; });
      const uuid = createHash('sha1').update(busy).digest('hex');
      const id = await this.deps.send({ chatId: chat }, card, { uuid, timeoutMs: CHAT_TIMEOUT_MS });
      if (!id) throw new Error('no message id');
      this.mark(instance, p => { (p.told ??= []).push(key); });
    } catch (e) { log('group not told', instance, (e as Error).message); }
    finally { this.chatting.delete(busy); }
  }

  /** Each recipient hears each thing once. A notice that keeps failing is given up on. Returns whether all are settled. */
  private async tell(instance: string, kind: string, to: (string | null)[], card: () => Promise<object>, sent?: (p: PageRequestProgress, who: string) => void): Promise<boolean> {
    let settled = true;
    for (const who of new Set(to)) {
      const key = `${kind}:${who}`;
      if (!who || this.store.getPageRequest(instance)!.progress.told?.includes(key)) continue;
      let ok = false;
      try {
        ok = !!(await this.deps.send(who.startsWith('ou_') ? { openId: who } : { unionId: who }, await card()));
        if (!ok) throw new Error('no message id');
      }
      catch (e) { log('notice failed', instance, kind, (e as Error).message); }
      this.mark(instance, p => {
        const tries = ok ? 0 : (p.tries?.[key] ?? 0) + 1;
        if (ok) sent?.(p, who);
        if (tries) (p.tries ??= {})[key] = tries; else if (p.tries) delete p.tries[key];
        if (ok || tries >= MAX_TRIES) (p.told ??= []).push(key); else settled = false;
      });
    }
    return settled;
  }

  /** Returns whether nothing is left to do for the state it is in. */
  private async follow(row: PageRequestRow, d: any): Promise<boolean> {
    const { instance, data, progress } = row, serial = String(d.serial_number ?? '');
    // By id alone: names may be shared, also with a node this request never came to.
    const tasks: any[] = (d.task_list ?? []).filter((t: any) => t?.node_id === this.cfg.handleNode);
    const list = listOf(data);
    if (progress.stopped) return this.tell(instance, 'stopped', [data.initiator], async () => this.card(row, serial, '管理员停止了这张单', 'red', '不会把人加进报表名单。需要的话，请核对后重新提交。'));

    if (row.status === PAGE_REQUEST_OPEN) {
      const turn = tasks.filter(t => t.status === 'PENDING').map(t => String(t.open_id));
      if (!turn.length) return true;
      const to = this.cfg.notifyTo ?? turn;
      if (to.some(o => !progress.handlers?.includes(o))) this.mark(instance, p => { p.handlers = [...new Set([...(p.handlers ?? []), ...to])]; });
      // Sent again when it says something else, e.g. an app has declared what it uses since.
      await this.tell(instance, `turn ${list}`, to, () => this.handleCard(row, serial, 'turn'), (p, who) => { p.listed = { ...(typeof p.listed === 'object' ? p.listed : {}), [who]: { list, at: Date.now() } }; });
      // Only for those who give access there: being in the group is no proof that whoever finishes has seen it.
      if (this.cfg.handleChat && ready(data) && listItems(data).length) void this.tellChat(row, serial, list);
      return true;
    }

    const handlers = progress.handlers ?? [];
    // Who finished the last node, and when: a person's own PASS on a task of it. The status alone does not say: tasks of
    // others, or passed by a rule (AUTO_PASS), may read DONE or APPROVED as well.
    const finished = (d.timeline ?? []).filter((e: any) => e?.type === 'PASS' && e.open_id && e.task_id
      && tasks.some(t => t.id === e.task_id && t.open_id === e.open_id && (t.status === 'APPROVED' || t.status === 'DONE'))) as any[];
    if (row.status === 'APPROVED' && !progress.openedAt) {
      const off = data.problems.length ? '单子有问题，见审批单的评论' : !ready(data) ? '有报表还没有声明数据来源' : !finished.length || tasks.some(t => t.status === 'PENDING' || t.status === 'REJECTED') ? '审批没有经过管理员办理' : undefined;
      if (off && !finished.length) log('nobody finished the last node', instance, tasks.map(t => t.status).join(), (d.timeline ?? []).map((e: any) => e?.type).join());
      if (off) return this.tell(instance, 'refused', [...handlers, data.initiator], async () => this.card(row, serial, '没有加进报表名单', 'red', `审批已通过，但${off}。请处理后重新提交一张单。`));
      // Whoever finished it must have had this very list before that (Amber may have been away, the list may have changed,
      // or the task may have been handed on just before). Otherwise they confirm it here.
      const saw = (t: any) => { const l = progress.listed?.[String(t.open_id)], end = Number(t.create_time ?? 0); return l?.list === list && end > 0 && l.at <= end; };
      if (progress.confirmed !== list && !finished.every(saw)) {
        const to = this.cfg.notifyTo ?? finished.map(t => String(t.open_id));
        this.mark(instance, p => { p.handlers = [...new Set([...(p.handlers ?? []), ...to])]; p.finishers = to; });
        await this.tell(instance, `confirm ${list}`, to, () => this.handleCard(row, serial, 'confirm'));
        return false;
      }
      const r = await this.deps.open(data.pages.map(p => p.id), data.people, { instance, still: () => {
        const now = this.store.getPageRequest(instance)!;
        if (now.status !== 'APPROVED' || now.progress.stopped || now.progress.openedAt) return false;
        this.mark(instance, p => { p.openedAt = Date.now(); });
        this.store.audit(null, 'page.request_opened', { instance, people: data.people, pages: data.pages.map(p => p.id) });
        return true;
      } });
      if (r) return this.tell(instance, `waiting ${r.why}`, [...handlers, data.initiator, ...(r.page ? [r.page.ownerUnionId] : [])], async () => this.card(row, serial, '还没有加进报表名单', 'orange', `审批已通过，但${clean(r.why)}。${r.wait ? '处理好以后 Amber 会自动加上，不用重新提交。' : '请处理后重新提交一张单。'}`));
    }
    const opened = this.store.getPageRequest(instance)!.progress.openedAt;
    if (opened && row.status === 'APPROVED') {
      return this.tell(instance, 'opened', [data.initiator, ...data.people], async () => this.card(row, serial, '报表已经可以看了', 'green', '审批已通过，人员已加进报表名单。如果查数时提示没有权限，请联系办理的管理员。', true));
    }

    if (row.status === 'REJECTED') {
      const why = [...(d.timeline ?? [])].reverse().find((t: any) => t?.type === 'REJECT')?.comment;
      const a = await this.tell(instance, 'rejected', [data.initiator], async () => this.card(row, serial, '审批没有通过', 'red', `${why ? `原因：${clean(String(why))}\n` : ''}可以修改后重新提交。`));
      return await this.withdrawn(row, serial, '被拒绝') && a;
    }
    if (row.status === 'EXPIRED') return opened ? true : this.tell(instance, 'expired', [...handlers, data.initiator], async () => this.card(row, serial, '没有加进报表名单', 'red', '审批通过已经超过 7 天，仍没有加上。请重新提交一张单。'));
    return this.withdrawn(row, serial, '被撤回');
  }

  /** The people handling it may have given access to data already: what to do about that is theirs to decide. */
  private withdrawn(row: PageRequestRow, serial: string, what: string): Promise<boolean> {
    const opened = row.progress.openedAt;
    return this.tell(row.instance, 'withdrawn', row.progress.handlers ?? [], async () => this.card(row, serial, `审批单${what}`, 'orange', `${opened ? '人员已经加进报表名单，不会自动去掉。' : '不会把人加进报表名单。'}如果已经开通了数据权限，请决定要不要收回。`));
  }

  /** By whoever finished the last node: they have checked the list on the card, after the approval had passed. */
  confirm(instance: string, who: { unionId: string; openId?: string }, list: string): void {
    const row = this.store.getPageRequest(instance);
    if (!row || !who.openId || !row.progress.finishers?.includes(who.openId)) throw new AmberError('forbidden', '只有点了「已办理」的管理员可以确认');
    if (row.progress.stopped) throw new AmberError('stopped', '这张单已经停止');
    if (list !== listOf(row.data)) throw new AmberError('conflict', '清单已经变了，请看最新的那张卡片');
    this.mark(instance, p => { p.confirmed = list; });
    this.store.audit(who.unionId, 'page.request_confirmed', { instance, list });
  }

  /** By someone whose turn it was, or an admin of Amber. The approval itself goes on in Feishu. */
  stop(instance: string, who: { unionId: string; openId?: string }, isAdmin: boolean): void {
    const row = this.store.getPageRequest(instance);
    if (!row || (!isAdmin && !(who.openId && row.progress.handlers?.includes(who.openId)))) throw new AmberError('forbidden', '只有办理这张单的管理员可以停止');
    if (row.progress.openedAt) throw new AmberError('too_late', '人员已经加进报表名单，请到网站上去掉');
    if (row.progress.stopped) return;
    this.mark(instance, p => { p.stopped = { by: who.unionId, at: Date.now() }; });
    this.store.setPageRequestDone(instance, false);
    this.store.audit(who.unionId, 'page.request_stopped', { instance });
  }

  private async names(ids: string[]): Promise<string[]> { return Promise.all(ids.map(async u => clean((await this.deps.nameOf(u).catch(() => undefined)) ?? '（没有取到姓名）'))); }
  private async lines(row: PageRequestRow, serial: string, links = false): Promise<string[]> {
    const { data } = row;
    return [
      `**单号**：${clean(serial) || '（没有取到）'}`,
      `**看报表的人**：${(await this.names(data.people)).join('、') || '（没有读到）'}`,
      `**报表**：${data.pages.map(p => links ? `[${clean(p.label)}](${this.deps.url(p)})` : clean(p.label)).join('、') || '（没有找到）'}`,
    ];
  }
  private async card(row: PageRequestRow, serial: string, title: string, color: string, text: string, links = false): Promise<object> {
    return closedCard(title, color, [...await this.lines(row, serial, links), '', text, `[打开审批单](${requestUrl(row.instance)})`].join('\n'));
  }
  private async listText(data: PageRequestData): Promise<string[]> {
    const names = await this.names(data.people);
    return ['看报表的人：', ...data.people.map((u, i) => `${names[i]} ${u}`), '用到的表：', ...listItems(data), ...cardNotes(data)];
  }
  /** The list for the group. Nothing to click: the request is handled in Feishu, by the people of the last node. */
  private async chatCard(row: PageRequestRow, serial: string): Promise<object> {
    const text = [...(this.cfg.handleChatNote ? [this.cfg.handleChatNote] : []), '```', ...await this.listText(row.data), '```'].join('\n');
    return this.card(row, serial, '有一张报表审批要核对数据权限', 'blue', text);
  }
  /** For the people of the last node: everything they need, with a list to pass on. */
  private async handleCard(row: PageRequestRow, serial: string, why: 'turn' | 'confirm'): Promise<object> {
    const { data } = row, ok = !data.problems.length && ready(data);
    const items = listItems(data), list = await this.listText(data);
    const md = [...await this.lines(row, serial), `**发起人**：${data.initiator ? (await this.names([data.initiator]))[0] : '（没有读到）'}`];
    if (!ok || !items.length) md.push(...cardNotes(data));   // else they are in the list
    if (!ok) md.push('', '**先不要办理**：', ...(data.problems.length ? data.problems.map(p => `- ${clean(p)}`) : ['- 有报表没有声明用到的表，要等创建人补上']), '');
    else if (!items.length) md.push('', `这些报表没有用到要授权的表，不用开通数据权限${data.pages.some(p => p.sources) ? '（声明见审批单的评论）' : ''}。核对后${why === 'confirm' ? '点下面的按钮' : '在审批单里点「已办理」'}，Amber 就把人加进报表名单。`);
    else md.push('', ...(this.cfg.handleNote ? [this.cfg.handleNote] : []), '```', ...list, '```', why === 'confirm' ? '审批已经办理，但办理前没有收到这份清单。**确认每个人的权限都开通后，再点下面的按钮**，Amber 就把人加进报表名单。' : '**确认每个人的权限都开通后，再点「已办理」**：Amber 不会再核对，会直接把人加进报表名单。');
    md.push(`[打开审批单](${requestUrl(row.instance)})`);
    return pageRequestCard(why === 'confirm' ? '有一张报表审批等你核对清单' : ok ? '有一张报表审批等你办理' : '有一张报表审批暂时不能办理', ok ? 'blue' : 'red', md.join('\n'), row.instance, why === 'confirm' ? listOf(data) : undefined);
  }

  /** A version never changes what it declares, but an operator may correct what was filled in for it: a request going by the
   *  earlier list stops, for people to decide on the right one. */
  private corrected(row: PageRequestRow): PageRequestRow {
    const problems = row.data.pages.flatMap(p => p.apps.filter(a => {
      const c = this.store.getCommand(a.commandId);
      return c && Object.entries(a.requires).some(([s, was]) => !same(was, declaredFor(this.store, c, s)));
    }).map(a => `报表「${short(p.label)}」的应用「${short(a.name)}」补录的声明已经更正`));
    return problems.length ? this.update(row, { ...row.data, problems }) : row;
  }

  private update(row: PageRequestRow, data: PageRequestData): PageRequestRow {
    this.store.setPageRequestData(row.instance, data);
    this.store.audit(null, 'page.request_declared', { instance: row.instance, pages: data.pages.map(p => ({ id: p.id, name: p.name, version: p.version })), problems: data.problems });
    return { ...row, data, commentedAt: null };
  }

  /** The creator was asked to declare what an app needs. Only those apps are read again: what the others declared stays as
   *  recorded, whatever they have become. A page is updated once none of its apps is missing, and the new findings are posted.
   *  This stops, for another request, when the page now uses another app under that name, or when the new version also
   *  changes what the app had declared before. */
  private declaredSince(row: PageRequestRow): PageRequestRow {
    let changed = false;
    const problems: string[] = [];
    const pages = row.data.pages.map(p => {
      const now = p.undeclared.length || p.unsaid ? this.store.getPage(p.id) : undefined;
      if (now?.status !== 'active') return p;
      if (p.unsaid) {
        // Nothing was known of it before, so it is read again as a whole; only what an app had declared must still hold.
        const lost: string[] = [], next = { ...this.describe(now, lost), embeddedIn: p.embeddedIn, ...(p.asked ? { asked: true } : {}) };
        if (lost.length || next.unsaid || next.undeclared.length) return p;
        changed = true;
        const off = p.apps.find(a => Object.entries(a.requires).some(([s, was]) => !same(was, next.apps.find(x => x.name === a.name)?.requires[s])));
        if (off) { problems.push(`报表「${short(p.label)}」的应用「${short(off.name)}」补声明时，原来声明的内容也变了`); return p; }
        return next;
      }
      const next: RequestedPage = { ...p, apps: [...p.apps], requires: { ...p.requires }, undeclared: [] };
      const ids = new Map<string, string>();
      for (const u of p.undeclared) {
        let c: CommandRow;
        try { c = this.deps.resolveApp(now, u.app); } catch { return p; }
        if (c.id !== u.commandId && !this.store.versionsOf(c.id).some(v => v.id === u.commandId)) {
          problems.push(`报表「${short(p.label)}」的应用「${short(u.app)}」已经换成另一个应用`);
          changed = true;
          return p;
        }
        // Against what was recorded with the request, service by service.
        const rec = next.apps.find(a => a.commandId === u.commandId)!;
        const missing = p.undeclared.filter(x => x.commandId === u.commandId).map(x => x.service);
        if (this.deps.declaring().some(s => !missing.includes(s) && !same(rec.requires[s], c.script.services?.[s] && (declaredFor(this.store, c, s) ?? ['?'])))) {
          problems.push(`报表「${short(p.label)}」的应用「${short(u.app)}」补声明时，原来声明的内容也变了`);
          changed = true;
          return p;
        }
        const use = c.script.services?.[u.service];
        const needs = declaredFor(this.store, c, u.service);
        if (use && !needs) return p;
        ids.set(u.commandId, c.id);
        if (use && needs) next.requires[u.service] = [...new Set([...(next.requires[u.service] ?? []), ...needs])];
        next.apps = next.apps.map(a => a.commandId === u.commandId ? { name: c.name, commandId: u.commandId, specHash: c.specHash, requires: { ...a.requires, ...(use && needs ? { [u.service]: needs } : {}) } } : a);
      }
      // Only now under the new version's id: the loop above finds them by the recorded one.
      next.apps = next.apps.map(a => { const v = ids.get(a.commandId); return v ? { ...a, commandId: v } : a; });
      changed = true;
      return next;
    });
    if (!changed) return row;
    const data = problems.length ? { ...row.data, problems: [...new Set(problems)] } : { ...row.data, pages };
    return this.update(row, data);
  }

  private async unionOf(openId: string): Promise<string> {
    const r = await (this.client as any).contact.v3.user.get({ path: { user_id: openId }, params: { user_id_type: 'open_id' } });
    const u = r?.data?.user?.union_id;
    if (!u) throw new Error(`no union_id for ${openId}`);
    return u;
  }

  private async read(d: any): Promise<PageRequestData> {
    const problems: string[] = [];
    let form: any[] = [];
    try { const f = JSON.parse(d.form ?? '[]'); if (Array.isArray(f)) form = f; } catch { /* reported as missing fields below */ }
    const field = (id: string) => form.find(w => w?.id === id);

    const initiator = d.open_id ? await this.unionOf(String(d.open_id)) : null;
    if (!initiator) problems.push('没有读到发起人');

    const picked = field(this.cfg.peopleField)?.open_ids;
    const openIds = Array.isArray(picked) ? [...new Set(picked.map(String))] : [];
    const people: string[] = [];
    if (!openIds.length) problems.push('没有读到被授权的人员');
    else if (openIds.length > MAX_PEOPLE) problems.push(`一张单最多加 ${MAX_PEOPLE} 个人`);
    else for (const o of openIds) people.push(await this.unionOf(o));

    const typed = field(this.cfg.pagesField)?.value;
    const names = splitNames(typeof typed === 'string' ? typed : '');
    const pages: RequestedPage[] = [];
    if (!names.length) problems.push('没有读到报表名称');
    else if (names.length > MAX_PAGES) problems.push(`一张单最多填 ${MAX_PAGES} 张报表`);
    else {
      const live = this.store.listPages().filter(p => p.status === 'active');
      const missing: string[] = [];
      for (const n of names) {
        const byId = live.filter(p => p.id === n), hits = byId.length ? byId : live.filter(p => p.name === n || this.deps.label(p) === n);
        if (!hits.length) missing.push(`没有找到报表「${short(n)}」`);
        else if (hits.length > 1) problems.push(`有 ${hits.length} 张报表都叫「${short(n)}」，分不出是哪一张`);
        else this.include(hits[0], null, pages, problems);
      }
      // First what to do: Feishu tells whoever asked about the comment, and shows only how it begins.
      if (missing.length) problems.unshift('报表名称有误，请核对。多张报表用中文逗号「，」分开', ...missing);
      for (const host of [...pages]) {
        for (const e of this.deps.embedded(this.store.getPage(host.id)!)) {
          if (e.page) this.include(e.page, host.id, pages, problems);
          else problems.push(`报表「${short(host.label)}」里嵌入的「${short(e.ref)}」已经不可用，请联系创建人`);
        }
      }
      if (pages.length > MAX_PAGES) problems.push(`一张单最多 ${MAX_PAGES} 张报表，连同嵌入的共有 ${pages.length} 张，请分开提交`);
    }
    // Shown as it is, never interpreted: what people write there is for whoever handles the request.
    const notes = (this.cfg.notes ?? []).flatMap(n => { const v = field(n.field)?.value, text = typeof v === 'string' ? v.trim() : ''; return text ? [{ title: n.title, text }] : []; });
    return { initiator, people, pages, problems, ...(notes.length ? { notes } : {}), submittedAt: Number(d.start_time) || null };
  }

  private include(p: PageRow, host: string | null, pages: RequestedPage[], problems: string[]): void {
    let r = pages.find(x => x.id === p.id);
    if (!r) pages.push(r = this.describe(p, problems));
    if (!host) r.asked = true;
    else if (!r.embeddedIn.includes(host)) r.embeddedIn.push(host);
  }

  private describe(p: PageRow, problems: string[]): RequestedPage {
    const out: RequestedPage = { id: p.id, name: p.name, label: this.deps.label(p), version: p.version, ownerUnionId: p.ownerUnionId, apps: [], requires: {}, undeclared: [], embeddedIn: [] };
    const used: CommandRow[] = [];
    for (const a of p.apps) {
      let c: CommandRow;
      try { c = this.deps.resolveApp(p, a.name); } catch { problems.push(`报表「${short(out.label)}」用到的应用「${short(a.name)}」已经不可用，请联系创建人`); continue; }
      const app: RequestedPage['apps'][number] = { name: c.name, commandId: c.id, specHash: c.specHash, requires: {} };
      out.apps.push(app);
      used.push(c);
      const own = declaredFor(this.store, c, OWN_SOURCES);
      if (own) { app.requires[OWN_SOURCES] = own; out.requires[OWN_SOURCES] = [...new Set([...(out.requires[OWN_SOURCES] ?? []), ...own])]; }
      for (const s of this.deps.declaring()) {
        if (!c.script.services?.[s]) continue;
        const needs = declaredFor(this.store, c, s);
        if (!needs) out.undeclared.push({ app: c.name, commandId: c.id, service: s });
        else { app.requires[s] = needs; out.requires[s] = [...new Set([...(out.requires[s] ?? []), ...needs])]; }
      }
    }
    // With an app gone the request cannot go on anyway.
    if (used.length === p.apps.length) {
      const { sources, missing, mentioned } = this.deps.sources(p, used);
      Object.assign(out, Object.keys(sources).length ? { sources } : {}, missing ? { unsaid: true } : {}, mentioned.length ? { mentioned } : {});
    }
    return out;
  }
}

/** Typed by people and echoed into an approval others read: one line, not too long. */
const short = (s: string) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 60 ? `${t.slice(0, 60)}…` : t; };

/** Whom and what a request is for, as its list shows it: to tell whether that is still what someone saw. */
const listOf = (d: PageRequestData) => createHash('sha256').update(JSON.stringify([d.people, d.pages.map(p => [p.id, p.requires, p.undeclared, ...(p.sources || p.unsaid ? [p.sources ?? null] : [])]), d.problems])).digest('hex').slice(0, 12);
const clean = (s: string) => sanitizeMarkdown(s.replace(/\s+/g, ' ').trim(), 200);

/** The lines after the first are set in, so that none passes for a line of Amber's own. */
const noteLines = (d: PageRequestData): string[] => (d.notes ?? []).flatMap(n => [n.title, `发起人的说明：${(n.text.length > NOTE_MAX ? `${n.text.slice(0, NOTE_MAX)}……（太长，全文见审批单）` : n.text).split(/[\r\n\u2028\u2029]+/).map(l => l.trim()).filter(Boolean).join('\n　　')}`]);
const cardNotes = (d: PageRequestData): string[] => { const l = noteLines(d); return l.length ? ['', ...l.map(x => sanitizeMarkdown(x).replace(/`/g, "'"))] : []; };
/** 1 to 99 as written in Chinese: 三, 十, 十二, 二十. */
const zhNumber = (n: number) => { const c = '零一二三四五六七八九', t = Math.floor(n / 10), u = n % 10; return t ? `${t > 1 ? c[t] : ''}十${u ? c[u] : ''}` : c[u]; };
/** The comment on the approval: what was found, for the people deciding. */
export function findings(d: PageRequestData): string {
  const lines: string[] = [], asked = d.pages.filter(p => p.asked ?? !p.embeddedIn?.length);
  if (d.problems.length) lines.push('【Amber 检查】这张单不能按现在的内容处理，请重新提交。');
  else if (!ready(d)) lines.push('【Amber 检查】暂时不能办理：有报表没有声明用到的表，请报表创建人补上声明。补好后会自动更新检查结果，不用重新提交。');
  else lines.push(`【Amber 检查】报表和人员都已核对，共 ${asked.length} 张报表。`);
  // Amber cannot tell what a page carries in its own files, so this is said of every page, where a long comment is not cut.
  if (d.pages.length) lines.push('注意：直接写在网页里的数据，能打开报表就能看到，不受数据权限限制。');
  const notes = noteLines(d);
  if (notes.length) lines.push('', ...notes);
  if (d.problems.length) lines.push('', '问题：', ...d.problems.map(p => `- ${p}`));
  const needs = (p: RequestedPage) => {
    const names = needsOf(p);
    if (names.length) lines.push(`- 用到的表：${names.join('、')}`);
    if (p.undeclared.length) lines.push(`- 没有声明的应用：${[...new Set(p.undeclared.map(u => short(u.app)))].join('、')}`);
    if (p.unsaid) lines.push(`- 数据来源：未声明。${p.apps.length ? '有应用没有写明数据从哪来' : '页面不调用应用，看不出数据从哪来'}，请创建人让智能体补上声明后重新发布`);
    if (typeof p.sources?.sources === 'string') lines.push(`- 智能体声明：${short(p.sources.sources)}`);
    else if (!names.length && !p.undeclared.length && !p.unsaid) lines.push('- 用到的表：无，应用声明了不涉及查询数仓表');
    if (p.sources?.sourcesNotUsed) lines.push(`- 智能体写明没有用到：${p.sources.sourcesNotUsed.slice(0, 10).join('、')}${p.sources.sourcesNotUsed.length > 10 ? ` 等 ${p.sources.sourcesNotUsed.length} 张` : ''}`);
    if (p.mentioned?.length) lines.push(`- 请核对：页面或应用代码里出现了没有声明的表 ${p.mentioned.slice(0, 10).join('、')}${p.mentioned.length > 10 ? ` 等 ${p.mentioned.length} 张` : ''}`);
  };
  // What was asked for, and under each what is shown inside it (which is opened with it).
  for (const [i, p] of asked.entries()) {
    lines.push('', `${i + 1}. 报表${zhNumber(i + 1)}：${short(p.label)}`);
    needs(p);
    for (const [k, e] of d.pages.filter(e => e.embeddedIn?.includes(p.id)).entries()) {
      lines.push(`${i + 1}.${k + 1} 嵌套子报表${zhNumber(k + 1)}：${short(e.label)}`);
      needs(e);
    }
  }
  const text = lines.join('\n');
  return text.length > COMMENT_MAX ? `${text.slice(0, COMMENT_MAX)}\n……（内容太长，后面的省略）` : text;
}
