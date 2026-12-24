// Requests to open pages, made in a Feishu approval of their own (config `pageRequests`). Anyone may ask, for themselves or
// for others: the approval goes to the asker's own approvers, so Amber does not check who asks. Amber reads each request from Feishu, finds the pages it names and what
// their apps need from services (`requires`), and keeps that as it was when the request came in: later steps go by this
// record, not by what the pages have become. Only apps that declared nothing are looked at again, until their creator has. Nothing here gives anyone access.
import type * as lark from '@larksuiteoapi/node-sdk';
import type { CommandRow, PageRow, Store } from './db.ts';
import { declaredFor } from './late-declarations.ts';

export interface PageRequestConfig {
  /** approval_code of the approval definition. */
  code: string;
  /** Widget ids in its form: text (page names), contacts (who is to open them). */
  pagesField: string; peopleField: string;
  /** open_id of the person findings are posted as (Feishu has no comments by apps). Unset = nothing is posted. */
  commentAs?: string;
}

export interface RequestedPage {
  id: string; name: string; label: string; version: number; ownerUnionId: string;
  /** `requires`: what each declared, by service; without one it asks for nothing or is in `undeclared`. */
  apps: { name: string; commandId: string; specHash: string; requires: Record<string, string[]> }[];
  /** The same for all of them together. */
  requires: Record<string, string[]>;
  /** Apps calling a service that asks for declarations, from before it did. */
  undeclared: { app: string; commandId: string; service: string }[];
  /** Requested pages showing this one inside them (ids): each page has its own access list, so it is needed as well. */
  embeddedIn: string[];
}
export interface PageRequestData {
  initiator: string | null;
  people: string[];
  pages: RequestedPage[];
  /** Why the request cannot go on as filled in; it has to be submitted again. */
  problems: string[];
  /** When it was handed in, by Feishu's clock. Amber reads it up to a minute later (longer after downtime). */
  submittedAt: number | null;
}
export interface PageRequestRow { instance: string; status: string; data: PageRequestData; commentedAt: number | null; createdAt: number; updatedAt: number }

export const PAGE_REQUEST_OPEN = 'PENDING';
const MAX_PAGES = 20, MAX_PEOPLE = 50;
/** Whether it can be acted on at all: read in full, and every app says what it needs. */
export const ready = (d: PageRequestData): boolean => !d.problems.length && !d.pages.some(p => p.undeclared.length);
/** How far back requests are looked for: long enough to catch up after Amber was down over a long weekend. */
const LOOKBACK_MS = 7 * 24 * 3600_000;
const COMMENT_MAX = 3000;

export function pageRequestsOf(v: unknown): PageRequestConfig {
  const o = (v ?? {}) as Record<string, unknown>;
  const need = ['code', 'pagesField', 'peopleField'];
  const bad = need.filter(k => typeof o[k] !== 'string' || !(o[k] as string).trim());
  if (bad.length) throw new Error(`config.json: pageRequests needs ${bad.join(', ')}`);
  if (o.commentAs !== undefined && (typeof o.commentAs !== 'string' || !/^ou_[A-Za-z0-9]+$/.test(o.commentAs))) throw new Error('config.json: pageRequests.commentAs must be an open_id');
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
  /** Services that ask apps to declare what they need. */
  declaring(): string[];
}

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

  private async req(method: string, url: string, params?: Record<string, unknown>, data?: unknown): Promise<any> {
    try { return (await (this.client as any).request({ method, url, params, data }))?.data ?? {}; }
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
      const now = p.undeclared.length ? this.store.getPage(p.id) : undefined;
      if (now?.status !== 'active') return p;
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
      for (const n of names) {
        const hits = live.filter(p => p.name === n || this.deps.label(p) === n);
        if (!hits.length) problems.push(`没有找到报表「${short(n)}」，请核对名称`);
        else if (hits.length > 1) problems.push(`有 ${hits.length} 张报表都叫「${short(n)}」，分不出是哪一张`);
        else this.include(hits[0], null, pages, problems);
      }
      for (const host of [...pages]) {
        for (const e of this.deps.embedded(this.store.getPage(host.id)!)) {
          if (e.page) this.include(e.page, host.id, pages, problems);
          else problems.push(`报表「${short(host.label)}」里嵌入的「${short(e.ref)}」已经不可用，请联系创建人`);
        }
      }
      if (pages.length > MAX_PAGES) problems.push(`一张单最多 ${MAX_PAGES} 张报表，连同嵌入的共有 ${pages.length} 张，请分开提交`);
    }
    return { initiator, people, pages, problems, submittedAt: Number(d.start_time) || null };
  }

  private include(p: PageRow, host: string | null, pages: RequestedPage[], problems: string[]): void {
    let r = pages.find(x => x.id === p.id);
    if (!r) pages.push(r = this.describe(p, problems));
    if (host && !r.embeddedIn.includes(host)) r.embeddedIn.push(host);
  }

  private describe(p: PageRow, problems: string[]): RequestedPage {
    const out: RequestedPage = { id: p.id, name: p.name, label: this.deps.label(p), version: p.version, ownerUnionId: p.ownerUnionId, apps: [], requires: {}, undeclared: [], embeddedIn: [] };
    for (const a of p.apps) {
      let c: CommandRow;
      try { c = this.deps.resolveApp(p, a.name); } catch { problems.push(`报表「${short(out.label)}」用到的应用「${short(a.name)}」已经不可用，请联系创建人`); continue; }
      const app: RequestedPage['apps'][number] = { name: c.name, commandId: c.id, specHash: c.specHash, requires: {} };
      out.apps.push(app);
      for (const s of this.deps.declaring()) {
        if (!c.script.services?.[s]) continue;
        const needs = declaredFor(this.store, c, s);
        if (!needs) out.undeclared.push({ app: c.name, commandId: c.id, service: s });
        else { app.requires[s] = needs; out.requires[s] = [...new Set([...(out.requires[s] ?? []), ...needs])]; }
      }
    }
    return out;
  }
}

/** Typed by people and echoed into an approval others read: one line, not too long. */
const short = (s: string) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 60 ? `${t.slice(0, 60)}…` : t; };

/** The comment on the approval: what was found, for the people deciding. */
export function findings(d: PageRequestData): string {
  const lines: string[] = [];
  if (d.problems.length) lines.push('【Amber 检查】这张单不能按现在的内容处理，请重新提交。');
  else if (!ready(d)) lines.push('【Amber 检查】暂时不能办理：有应用没有声明用到的表，请报表创建人补上声明。补好后会自动更新检查结果，不用重新提交。');
  else lines.push('【Amber 检查】报表和人员都已核对。');
  // Amber cannot tell what a page carries in its own files, so this is said of every page, where a long comment is not cut.
  if (d.pages.length) lines.push('注意：直接写在网页里的数据，能打开报表就能看到，不受数据权限限制。');
  if (d.problems.length) lines.push('', '问题：', ...d.problems.map(p => `- ${p}`));
  for (const p of d.pages) {
    const names = [...new Set(Object.values(p.requires).flat())];
    const hosts = d.pages.filter(h => p.embeddedIn?.includes(h.id)).map(h => `「${short(h.label)}」`);
    lines.push('', `报表「${short(p.label)}」${hosts.length ? `（嵌在${hosts.join('、')}里，会一起开通）` : ''}`);
    if (names.length) lines.push(`用到的表：${names.join('、')}`);
    if (p.undeclared.length) lines.push(`没有声明的应用：${[...new Set(p.undeclared.map(u => short(u.app)))].join('、')}`);
    if (!names.length && !p.undeclared.length) lines.push('打开时不查数据库');
  }
  const text = lines.join('\n');
  return text.length > COMMENT_MAX ? `${text.slice(0, COMMENT_MAX)}\n……（内容太长，后面的省略）` : text;
}
