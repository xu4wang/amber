// Page apps: a directory of static files (index.html, styles, scripts, images) an agent publishes for a person.
// Pages are not reviewed. They run in a locked frame on a separate origin: no network, no navigation away, and
// the only way to data is calling the apps bound to the page through Amber (Amber.run in the page). Each call runs
// that app as the person looking at the page, so a page can never see more than its viewer could themselves.
//   - Publishing: the agent uploads the files with the owner's email. A new page, or a change to the apps it
//     calls, waits for the owner to confirm on a Feishu card (the API cannot tell who is behind an agent); a
//     content-only update takes effect at once.
//   - Versions: once other people use a page (shared, in 报表中心, or embedded by another page) an upload becomes its
//     开发版 instead of going live. Only the owner opens it (/p/<id>/dev/), and publishes it on the website. The last
//     versions that were live are kept, and so are the last 开发版s; the owner can go back to one of either.
//   - Apps: a page calls the live version of its apps. Its owner's 开发版s run in the page's 开发版, and for an app that
//     has nothing live yet also on the page itself, for the owner alone. Publishing or sharing a page puts its apps in
//     front of others, so those not reviewed go to review first; when all have passed, apps and page switch together.
//   - Who may open it: the owner sets it on the website — only the owner (default), everyone in the group, chosen
//     members of the group, or chosen people anywhere in the company (also for a private-chat page). Checked on every
//     open and every call, with fresh group membership for the group options. Admins are no exception: they
//     see every page on the website to manage it (move, delete), but open it only when it is shared with them.
//   - 报表中心: admins may move a page into one of the 报表中心 folders they keep, for people outside the group to
//     find. It is then listed there instead of in its chat (moving it to a folder of its chat brings it back). While
//     it is there only admins set who may open it, move it or delete it; its owner still updates its content.
//   - Embeds: a page may show other pages inside it (amber.json "embeds"), each in a frame of its own. The embedded
//     page opts in ("embeddable"), the owner confirms the list like apps, and every open checks the viewer may open
//     each embedded page: one they may not shows a notice instead. An embedded page calls only its own apps, as the
//     viewer. Pages share one origin and cannot reach the network, so a page reading its embeds sees nothing its
//     viewer could not; shared parameters and click filters pass between the frames in the page SDK.
//   - Apps: bound by name when the owner confirms — the owner's own apps in that chat, or global apps. Viewers run
//     them as themselves; apps that use secrets run only for the owner (a viewer would otherwise use the owner's
//     credentials).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { binPage } from './trash.ts';
import { mkdirSync, writeFileSync, renameSync, rmSync, readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, relative } from 'node:path';
import type { Store, PageRow, PageApp, PageAccess, PagePending, PageRelease, PageVersion, PageDev, CommandRow, ScopeType } from './db.ts';
import { keptVersions } from './db.ts';
import { AmberError, findVisible, findUsable, ownDev, runCommand, type Caller, type CallerFacts, type RunOutcome } from './engine.ts';
import { sanitizeMarkdown, person, closedCard } from './cards.ts';
import { diffFile, type FileDiff } from './textdiff.ts';
import { emitEvent } from './events.ts';
import type { Flow, ClaimPages } from './flow.ts';
import { normFolder, pageFolderKey, CENTER, isNewDir } from './folder.ts';
import { mentioned, mustSay, readSources, type AskingService, type PageSources } from './page-sources.ts';
import { checkBase, devLabel, type CurrentVersion } from './base.ts';

export const MAX_PAGE_FILES = 200;
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PAGE_APPS = 20;
export const MAX_PAGE_EMBEDS = 10;
export const MAX_PAGE_DESCRIPTION = 1000;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const KEY = /^[A-Za-z0-9_-]{1,40}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH = /^[A-Za-z0-9_\-][A-Za-z0-9._\-]*(\/[A-Za-z0-9_\-][A-Za-z0-9._\-]*)*$/;
/** Static file types a page may contain, and how they are served. */
export const PAGE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};
/** How long a content link from the shell stays valid. Reloading the page gets a new one. */
const TOKEN_TTL_MS = 6 * 3600_000;
/** The viewer named in a link made for the confirmation card's screenshot (never a union_id: those start with on_). */
const PREVIEW = '#preview';
const PREVIEW_TTL_MS = 2 * 60_000;
const PUBLISH_PER_CHAT_10MIN = 20;

export interface PageFile { path: string; data: string /* base64 */ }
export interface PublishCtx { chatId: string; chatType: ScopeType; user: { unionId: string; openId?: string; email: string }; replyTo?: string; inThread: boolean; requestedBy: string; machine: string }

/** People on one page's list. */
const MAX_MEMBERS = 500;

/** Who may open a page: what a change of access would make of it, and what opening goes by. */
type AccessPlan = Pick<PageRow, 'access' | 'members' | 'direct'>;
/** The one rule for who may open a page. Undefined where it turns on being in the group and that is not known. */
async function opens(p: AccessPlan & Pick<PageRow, 'ownerUnionId' | 'chatType'>, viewer: string, inGroup: (u: string) => Promise<boolean | undefined>): Promise<boolean | undefined> {
  if (viewer === p.ownerUnionId) return true;
  if (p.access === 'people') return p.members.includes(viewer);
  if (p.chatType !== 'group' || p.access === 'owner') return false;
  if (p.access === 'group' && p.members.includes(viewer)) return true;   // added through a request, besides the group
  if (p.access === 'members' && !p.members.includes(viewer)) return false;
  if (p.access === 'members' && p.direct.includes(viewer)) return true;
  return inGroup(viewer);
}
const digest = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 24);
/** What is stored for a page set to `access` with `members`. */
const accessPlan = (p: PageRow, access: PageAccess, members: string[]): AccessPlan =>
  ({ access, members, direct: access === 'members' ? (p.access === 'group' ? p.members : p.direct).filter(u => members.includes(u)) : [] });
const accessVersion = (p: PageRow): string => digest([p.id, p.access, p.members, p.direct]);

/** What people taken off a page could still open inside it. `token` stands for the lists it was worked out from. */
export interface StillOpen {
  pages: { page: PageRow; people: string[] }[];
  /** There are pages inside whose access is someone else's to set: nothing more is said of them. */
  others: boolean;
  /** A group's members could not all be read, so there may be more people than those named. */
  unchecked: boolean;
  token: string;
}

interface GroupRoster { ids: Set<string>; whole: boolean }
/** Each group's members, the same throughout one piece of work. */
class Rosters {
  private read = new Map<string, { roster: Promise<GroupRoster | undefined>; held?: GroupRoster }>();
  private deps: Pick<PageDeps, 'rosterOf' | 'rosterNow'>;
  constructor(deps: Pick<PageDeps, 'rosterOf' | 'rosterNow'>) { this.deps = deps; }
  async of(chatId: string): Promise<GroupRoster | undefined> {
    let x = this.read.get(chatId);
    if (!x) {
      const e: { roster: Promise<GroupRoster | undefined>; held?: GroupRoster } = { roster: this.deps.rosterOf(chatId).then(r => { e.held = r ?? this.deps.rosterNow(chatId); return r; }) };
      this.read.set(chatId, x = e);
    }
    return x.roster;
  }
  /** Whether none of them has been read again since. */
  current(): boolean { return [...this.read].every(([c, x]) => this.deps.rosterNow(c) === x.held); }
}

export interface PageDeps {
  send(to: { chatId?: string; unionId?: string; replyTo?: string; inThread?: boolean }, card: object): Promise<string | undefined>;
  patch?(messageId: string, card: object): Promise<unknown>;
  isMember(chatId: string, unionId: string): Promise<boolean | undefined>;
  /** The members isMember goes by, and whether that is all of them. */
  rosterOf(chatId: string): Promise<GroupRoster | undefined>;
  /** The one held right now: another object once it has been read again. */
  rosterNow(chatId: string): GroupRoster | undefined;
  /** Amber admins set who may open a page in 报表中心 (they open pages only as anyone else would). */
  isAdmin?(unionId: string): boolean;
  cityOf(unionId: string): Promise<string | undefined>;
  facts: Pick<CallerFacts, 'signer'>;
  /** Services that ask apps to declare what they need: with any, a page says where data comes from that no such app brings. */
  asking?(): AskingService[];
  /** What this version of an app declared for a service, itself or filled in later. */
  declared?(c: CommandRow, service: string): string[] | undefined;
  /** Where the shell is (Amber's website), e.g. http://amber.example.com. */
  webUrl: () => string;
  /** Uploads a PNG for cards; returns its image key. */
  uploadImage?(png: Buffer): Promise<string | undefined>;
}

/** One file list, checked: safe relative paths, known types, size and count limits, index.html present. */
export function checkFiles(files: unknown): { path: string; bytes: Buffer }[] {
  if (!Array.isArray(files) || files.length === 0) throw new AmberError('bad_page', '页面没有文件');
  if (files.length > MAX_PAGE_FILES) throw new AmberError('bad_page', `页面最多 ${MAX_PAGE_FILES} 个文件`);
  let total = 0;
  const seen = new Set<string>();
  const out = files.map((f: any) => {
    const path = String(f?.path ?? '');
    if (path.length > 200 || !PATH.test(path)) throw new AmberError('bad_page', `文件名不对：${path.slice(0, 80)}（只能用字母、数字、. _ -，不能以点开头）`);
    if (!PAGE_TYPES[extname(path).toLowerCase()]) throw new AmberError('bad_page', `不支持的文件类型：${path}（支持 ${Object.keys(PAGE_TYPES).join(' ')}）`);
    if (seen.has(path)) throw new AmberError('bad_page', `文件重复：${path}`);
    seen.add(path);
    const bytes = Buffer.from(String(f?.data ?? ''), 'base64');
    total += bytes.length;
    if (total > MAX_PAGE_BYTES) throw new AmberError('bad_page', `页面总大小不能超过 ${MAX_PAGE_BYTES / 1024 / 1024}MB`);
    return { path, bytes };
  });
  if (!seen.has('index.html')) throw new AmberError('bad_page', '页面目录里要有 index.html');
  return out;
}

/** amber.json: {"apps": ["应用名", ...]} — the apps the page will call. Absent = none. */
export function appsOf(files: { path: string; bytes: Buffer }[]): string[] {
  const apps = manifestOf(files).apps ?? [];
  if (!Array.isArray(apps) || apps.length > MAX_PAGE_APPS || apps.some((a: unknown) => typeof a !== 'string' || !a.trim() || a.length > 40)) throw new AmberError('bad_page', `amber.json 的 apps 要是应用名数组（最多 ${MAX_PAGE_APPS} 个）`);
  return [...new Set(apps.map((a: string) => a.trim()))];
}

/** What a page lets others do when they embed it (amber.json "embeddable"); absent = it cannot be embedded. */
export interface Embeddable { title?: string; params: string[]; receive: string[]; emit: string[] }
/** One embedded page (amber.json "embeds"): `page` is a page id, or a page name in the same chat. `params` maps the
 *  embedded page's parameters to the host's ({"embedded": "host"}); `receive`/`emit` turn click filters on. */
export interface EmbedSpec { key: string; page: string; title?: string; params: Record<string, string>; follow: boolean; receive: boolean; emit: boolean }

function manifestOf(files: { path: string; bytes: Buffer }[]): any {
  const f = files.find(x => x.path === 'amber.json');
  if (!f) return {};
  try { return JSON.parse(f.bytes.toString('utf8')) ?? {}; } catch { throw new AmberError('bad_page', 'amber.json 不是合法的 JSON'); }
}
const fields = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 20 || v.some(x => typeof x !== 'string' || !FIELD.test(x))) throw new AmberError('bad_page', `amber.json 的 ${what} 要是字段名数组（字母、数字、下划线，最多 20 个）`);
  return [...new Set(v as string[])];
};
const title = (v: unknown, what: string): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 40) throw new AmberError('bad_page', `amber.json 的 ${what} 要是 40 字以内的文字`);
  return v.trim() || undefined;
};

/** amber.json "title": the page's display name (may be Chinese). `name` stays its identifier for agents and embeds. */
export function pageTitleOf(files: { path: string; bytes: Buffer }[]): string | undefined {
  return title(manifestOf(files).title, 'title')?.replace(/\s+/g, ' ');
}

/** amber.json "sources": see page-sources.ts. */
export const sourcesOf = (files: { path: string; bytes: Buffer }[], asking?: AskingService[]): PageSources | undefined => readSources(manifestOf(files).sources, asking);
const sourcesText = (s: PageSources): string => 'items' in s ? s.items.join('、') : `不含数仓数据（${s.none}）`;

/** amber.json "embeddable": {"title", "params": [...], "receive": [...], "emit": [...]} or true. */
export function embeddableOf(files: { path: string; bytes: Buffer }[]): Embeddable | undefined {
  const e = manifestOf(files).embeddable;
  if (e === undefined || e === null || e === false) return undefined;
  if (e === true) return { params: [], receive: [], emit: [] };
  if (typeof e !== 'object' || Array.isArray(e)) throw new AmberError('bad_page', 'amber.json 的 embeddable 要是 true 或对象');
  return { title: title(e.title, 'embeddable.title'), params: fields(e.params, 'embeddable.params'), receive: fields(e.receive, 'embeddable.receive'), emit: fields(e.emit, 'embeddable.emit') };
}

/** amber.json "embeds": [{"key", "page", "title", "params": {...}, "follow", "receive", "emit"}]. */
export function embedsOf(files: { path: string; bytes: Buffer }[]): EmbedSpec[] {
  const list = manifestOf(files).embeds ?? [];
  if (!Array.isArray(list) || list.length > MAX_PAGE_EMBEDS) throw new AmberError('bad_page', `amber.json 的 embeds 要是数组（最多 ${MAX_PAGE_EMBEDS} 个）`);
  const seen = new Set<string>();
  return list.map((e: any, i: number) => {
    if (!e || typeof e !== 'object') throw new AmberError('bad_page', `amber.json 的 embeds 第 ${i + 1} 项要是对象`);
    const page = String(e.page ?? '').trim();
    if (!/^[0-9a-f]{8}$/.test(page) && !NAME.test(page)) throw new AmberError('bad_page', `embeds 第 ${i + 1} 项的 page 要写页面 id（8 位）或同一会话里的页面名`);
    const key = String(e.key ?? page);
    if (!KEY.test(key)) throw new AmberError('bad_page', `embeds 第 ${i + 1} 项的 key 只能用字母、数字、_ 和 -`);
    if (seen.has(key)) throw new AmberError('bad_page', `embeds 的 key 重复：${key}`);
    seen.add(key);
    const params: Record<string, string> = {};
    if (e.params !== undefined && e.params !== null) {
      if (typeof e.params !== 'object' || Array.isArray(e.params)) throw new AmberError('bad_page', `embeds「${key}」的 params 要写成 {"被嵌页面的参数": "本页的参数"}`);
      for (const [k, v] of Object.entries(e.params)) {
        if (!FIELD.test(k) || typeof v !== 'string' || !FIELD.test(v)) throw new AmberError('bad_page', `embeds「${key}」的 params 里有不合法的字段名`);
        params[k] = v;
      }
    }
    return { key, page, title: title(e.title, `embeds「${key}」的 title`), params, follow: e.follow !== false, receive: e.receive === true, emit: e.emit === true };
  });
}
const embedsKey = (l: EmbedSpec[]) => JSON.stringify(l.map(e => [e.key, e.page, e.title ?? '', Object.entries(e.params).sort(), e.follow, e.receive, e.emit]));

/** The output of a run, split for pages: text, tables (rows), charts (vega-lite specs) and ```json data. */
export function outputBlocks(markdown: string): { blocks: { kind: 'markdown' | 'table' | 'chart' | 'json'; text?: string; data?: unknown }[]; json?: unknown } {
  const blocks: { kind: 'markdown' | 'table' | 'chart' | 'json'; text?: string; data?: unknown }[] = [];
  const re = /```(vega-lite|table|json)\s*\n([\s\S]*?)```/g;
  let last = 0, m: RegExpExecArray | null, json: unknown;
  const text = (t: string) => { if (t.trim()) blocks.push({ kind: 'markdown', text: t.trim() }); };
  while ((m = re.exec(markdown))) {
    text(markdown.slice(last, m.index));
    last = m.index + m[0].length;
    let data: unknown;
    try { data = JSON.parse(m[2]); } catch { blocks.push({ kind: 'markdown', text: m[0] }); continue; }
    if (m[1] === 'json') { blocks.push({ kind: 'json', data }); if (json === undefined) json = data; }
    else blocks.push({ kind: m[1] === 'table' ? 'table' : 'chart', data });
  }
  text(markdown.slice(last));
  return { blocks, ...(json !== undefined ? { json } : {}) };
}

export class PageService {
  private store: Store;
  private deps: PageDeps;
  private root: string;
  private key: Buffer;
  private asked = new Map<string, number[]>();
  /** Reviews apps and makes them live (bot.ts). */
  flow!: Pick<Flow, 'submit' | 'reviewCopy' | 'goLiveTogether' | 'refreshClaimCard'>;
  /** Set when people are added to pages only through a request (page-requests.ts): where its form is. */
  requestUrl?: string;
  /** Takes a screenshot of a content path (/c/<link>/) on the page origin; set when a browser is configured. */
  shoot?: (path: string) => Promise<Buffer | undefined>;

  constructor(store: Store, dataDir: string, deps: PageDeps) {
    this.store = store;
    this.deps = deps;
    this.root = join(dataDir, 'pages');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    // Signs content links (shell → page origin). Kept across restarts so open pages keep working.
    store.setSettingIfAbsent('pages_token_key', randomBytes(32).toString('hex'));
    this.key = Buffer.from(store.getSetting('pages_token_key')!, 'hex');
  }

  private dir(id: string, version: number): string { return join(this.root, id, `v${version}`); }

  private writeVersion(id: string, version: number, files: { path: string; bytes: Buffer }[]): void {
    const final = this.dir(id, version), tmp = `${final}.tmp-${randomBytes(4).toString('hex')}`;
    for (const f of files) {
      const p = join(tmp, f.path);
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      writeFileSync(p, f.bytes, { mode: 0o600 });
    }
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
  }

  /** Keeps the live version, a pending one, the 开发版 and the versions one can go back to; older uploads go. */
  private prune(id: string): void {
    const p = this.store.getPage(id);
    if (!p) return;
    const keep = new Set([p.version, p.pending?.version, p.dev?.version, ...[...p.devs, ...p.history].map(h => h.version)].map(v => `v${v}`));
    const d = join(this.root, p.id);
    if (!existsSync(d)) return;
    for (const n of readdirSync(d)) if (!keep.has(n)) rmSync(join(d, n), { recursive: true, force: true });
  }

  url(p: PageRow): string { return `${this.deps.webUrl()}/p/${p.id}/`; }

  /** Numbers are never reused while a version with them is kept (going back makes an older number live). */
  private nextVersion(p?: PageRow): number { return Math.max(0, ...(p ? [p.version, p.pending?.version ?? 0, p.dev?.version ?? 0, ...[...p.devs, ...p.history].map(h => h.version)] : [])) + 1; }

  /** Versions that were live, the current one first. A page from before versions were kept has only the current one. */
  private historyOf(p: PageRow): PageVersion[] {
    return p.history.length || !p.version ? p.history : [{ version: p.version, apps: p.apps, at: p.updatedAt, by: null, how: 'publish' }];
  }
  /** What a version's files are, whatever its number. */
  private hashOf(id: string, version: number): string {
    const all = createHash('sha256');
    for (const [path, bytes] of [...this.filesOf(id, version)].sort(([a], [b]) => (a < b ? -1 : 1))) all.update(`${path}\n${createHash('sha256').update(bytes).digest('hex')}\n`);
    return all.digest('hex');
  }
  private filesOf(id: string, version: number): Map<string, Buffer> {
    const d = this.dir(id, version);
    return new Map(!existsSync(d) ? [] : readdirSync(d, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => { const full = join(f.parentPath, f.name); return [relative(d, full), readFileSync(full)] as const; }));
  }

  /** Makes a version live. */
  private goLive(p: PageRow, version: number, apps: PageApp[], by: string | null, how: PageVersion['how'], requestedBy: string | undefined, more: { dev?: null; ownerOpenId?: string | null } = {}): void {
    const history = keptVersions([{ version, apps, at: Date.now(), by, how, ...(requestedBy ? { requestedBy } : {}), hash: this.hashOf(p.id, version) }, ...this.historyOf(p).filter(h => h.version !== version)], h => h.at);
    this.store.updatePage(p.id, { version, apps, status: 'active', pending: null, history, ...more });
    this.prune(p.id);
  }

  /** Whether people other than the owner are using it: shared, in 报表中心, or shown inside another page. */
  inUse(p: PageRow): boolean {
    return p.status === 'active' && (p.access !== 'owner' || this.inCenter(p.id)
      || this.store.listPages().some(h => h.id !== p.id && this.liveEmbeds(h).some(e => this.embedTarget(h, e.page)?.id === p.id)));
  }

  /** Whether others use this app through a page. */
  usesApp(c: Pick<CommandRow, 'chatId' | 'line'>): boolean {
    return this.store.listPages().some(p => p.apps.some(a => !a.global && a.chatId === c.chatId && a.line === c.line) && this.inUse(p));
  }

  /** The published pages that call this app now. A 开发版 does not count: nobody else depends on it yet. */
  usedBy(c: CommandRow): PageRow[] {
    return this.store.listPages().filter(p => p.status === 'active' && p.apps.some(a => this.liveApp(a)?.id === c.id) && (c.global || c.ownerUnionId === p.ownerUnionId));
  }

  /** The apps a page names, bound as this person: their own apps in the page's chat (their 开发版 when nothing is live), or global ones. */
  private bind(p: PageRow, who: Pick<Caller, 'unionId' | 'openId'>, names: string[]): { bound: PageApp[]; missing: string[] } {
    const caller: Caller = { unionId: who.unionId, openId: who.openId, chatId: p.chatId, chatType: p.chatType, channel: 'web' };
    const bound: PageApp[] = [], missing: string[] = [];
    for (const name of names) {
      try {
        const c = findUsable(this.store, caller, name);
        bound.push({ name, commandId: c.id, chatId: c.chatId, line: c.line ?? c.name, global: c.global });
      } catch { missing.push(name); }
    }
    return { bound, missing };
  }
  /** What is wrong with the pages a version embeds: each must exist, allow it, and be one the person may open. */
  private async badEmbeds(p: PageRow, version: number, who: string): Promise<string[]> {
    const bad: string[] = [];
    for (const e of this.embedsIn(p, version)) {
      const t = this.embedTarget(p, e.page);
      if (!t) bad.push(`「${sanitizeMarkdown(e.page, 40)}」不存在`);
      else if (!this.embeddableIn(t)) bad.push(`「${sanitizeMarkdown(this.label(t), 40)}」没有在它的 amber.json 里允许被嵌入（embeddable）`);
      else if (!(await this.canView(t, who))) bad.push(`你没有「${sanitizeMarkdown(this.label(t), 40)}」的访问权限`);
    }
    return bad.length ? bad : this.tooDeep(p, version);
  }
  /** Pages are shown inside others one level deep (the SDK refuses more), so these cannot go live: a page showing one that
   *  shows others, and a page showing others that is itself shown somewhere. */
  private tooDeep(p: Pick<PageRow, 'id' | 'chatId'>, version: number): string[] {
    let embeddable = false;
    try { embeddable = !!embeddableOf(this.manifestFiles(p.id, version)); } catch { /* as if it did not allow it */ }
    return this.deepEmbeds(p, this.embedsIn(p, version), embeddable, t => this.label(t));
  }
  private deepEmbeds(p: Pick<PageRow, 'id' | 'chatId'>, embeds: EmbedSpec[], embeddable: boolean, nameOf: (t: PageRow, ref: string) => string): string[] {
    const bad: string[] = [], said = new Set<string>();
    for (const e of embeds) {
      const t = this.embedTarget(p, e.page);
      if (!t || said.has(t.id) || !this.embeddableIn(t) || !this.liveEmbeds(t).length) continue;
      said.add(t.id);
      bad.push(`「${sanitizeMarkdown(nameOf(t, e.page), 40)}」里引用了别的报表，不能再被引用（只支持一层引用）`);
    }
    if (embeds.length && embeddable && this.store.listPages().some(h => h.id !== p.id && this.liveEmbeds(h).some(e => this.embedTarget(h, e.page)?.id === p.id)))
      bad.push('这张报表已经被别的报表引用，不能再引用其他报表（只支持一层引用）');
    return bad;
  }

  // ---------- 开发版, publishing it, and going back

  devUrl(p: PageRow): string { return `${this.url(p)}dev/`; }

  /** The page as its 开发版 for its owner (undefined for anyone else, or without one): that version's files and apps.
   *  A page whose files have none still has one while an app it calls does. */
  devOf(p: PageRow, viewer: string): PageRow | undefined {
    if (p.status !== 'active' || viewer !== p.ownerUnionId) return undefined;
    if (!p.dev) return p.apps.some(a => this.devApp(p, a)) ? p : undefined;
    return { ...p, version: p.dev.version, apps: this.bind(p, { unionId: viewer }, p.dev.apps).bound };
  }

  /** The live app behind a binding, whoever it belongs to now. */
  private liveApp(b: PageApp): CommandRow | undefined {
    return b.global ? this.store.listActiveGlobal().find(g => g.name === b.name) : this.store.activeByName(b.chatId, b.line);
  }
  /** The page owner's own 开发版 of an app the page calls. */
  private devApp(p: PageRow, b: PageApp): CommandRow | undefined {
    const c = this.liveApp(b);
    return ownDev(this.store, p.ownerUnionId, c?.chatId ?? b.chatId, c?.line ?? b.line);
  }

  /** For the bar above the page, seen by its owner only: what is not published yet. Undefined when nothing is. */
  draftOf(p: PageRow, viewer: string) {
    const dev = this.devOf(p, viewer);
    if (!dev) return null;
    const apps = dev.apps.map(a => this.devApp(p, a)).filter(c => c !== undefined);
    const rel = this.releaseOf(p);
    return {
      version: dev.version, at: Math.max(p.dev?.at ?? 0, ...apps.map(c => c.devAt ?? 0)), requestedBy: p.dev?.requestedBy ?? null,
      changes: [...(p.dev ? this.versions(p.id, viewer).dev!.changes : []), ...(apps.length ? [`应用更新：${apps.map(c => c.name).join('、')}`] : [])],
      /** The app versions this shows: publishing means these. */
      apps: apps.map(c => c.id),
      review: this.waiting(p, dev.apps, true, this.inUse(p)).filter(c => !c.approved).map(c => c.name),
      waiting: rel?.version !== undefined,
      /** Used on the published page as well, by its owner alone. */
      only: p.apps.filter(a => !this.liveApp(a) && this.devApp(p, a)).map(a => a.name),
    };
  }

  /** The page owner's apps that others would get by publishing (`dev`) or sharing the page, and that are not live yet, or
   *  live for their creator alone. */
  private waiting(p: PageRow, apps: PageApp[], dev: boolean, shared: boolean): CommandRow[] {
    const out = new Map<string, CommandRow>();
    for (const b of apps) {
      let c: CommandRow;
      try { c = this.resolveApp({ ...p, apps }, b.name, p.ownerUnionId, dev); } catch { continue; }
      if (c.status !== 'active' || (shared && c.selfApproved && c.ownerUnionId === p.ownerUnionId)) out.set(c.id, c);
    }
    return [...out.values()];
  }

  /** What waits for the review of the page's apps, if it still holds: the same 开发版, and none of the apps turned down. */
  releaseOf(p: PageRow): PageRelease | undefined {
    if (!p.release || p.status !== 'active') return undefined;
    const { version, ...r } = p.release;
    if (!r.commands.every(id => { const c = this.store.getCommand(id); return c && (c.status === 'active' || c.status === 'pending' || (c.status === 'dev' && c.approved)); })) return undefined;
    const same = version !== undefined && version === (p.dev?.version ?? p.version);
    return same ? { ...r, version } : r.access ? r : undefined;
  }

  /** Sends the apps to review and records what happens once all have passed. Returns the names sent. */
  private async submitApps(p: PageRow, cmds: CommandRow[], actor: { unionId: string; openId?: string }, what: Pick<PageRelease, 'version' | 'access' | 'members'>): Promise<string[]> {
    const ids: string[] = [], hold = what.version !== undefined, sent: string[] = [];
    for (const x of cmds) {
      // A self-use version is live already: a newer version of it, or a copy of it, goes to review.
      const newer = x.status === 'active' ? this.store.commandsInChatNamed(x.chatId, x.line).find(c => c.status === 'pending' && c.ownerUnionId === x.ownerUnionId) ?? ownDev(this.store, x.ownerUnionId, x.chatId, x.line) : x;
      const c = this.store.getCommand((newer ?? this.flow.reviewCopy(x)).id)!;
      if (c.status === 'pending') { if (hold) this.store.setHold(c.id, true); } else if (!c.approved) {
        try { await this.flow.submit(c, actor, hold); } catch (e) {
          if (!newer) this.store.setStatus(c.id, 'rejected');
          throw new AmberError(e instanceof AmberError ? e.code : 'review_failed', `${sent.length ? `「${sent.join('、')}」已提交审核。` : ''}「${c.name}」没有提交成功：${(e as Error).message}`);
        }
      }
      if (!c.approved) sent.push(c.name);
      ids.push(c.id);
    }
    const now = this.store.getPage(p.id)!, was = this.releaseOf(now);
    this.store.updatePage(p.id, { release: { ...was, ...what, commands: [...new Set([...(was?.commands ?? []), ...ids])], by: actor.unionId, ...(actor.openId ? { openId: actor.openId } : {}), at: Date.now() } });
    this.store.audit(actor.unionId, 'page.review_apps', { id: p.id, name: p.name, commands: ids, ...what });
    return sent;
  }

  /** Carries out a page's release once all its apps have passed. Returns why it could not, or undefined. */
  private async finish(id: string): Promise<{ done: boolean; why?: string }> {
    const p = this.store.getPage(id)!, r = this.releaseOf(p);
    if (!r) return { done: false };
    if (r.commands.some(c => this.store.getCommand(c)!.status === 'pending')) return { done: false };
    const fail = (why: string) => { this.store.updatePage(id, { release: null }); this.store.audit(null, 'page.release_failed', { id, name: p.name, why }); return { done: false, why }; };
    if (r.version !== undefined && p.dev) {
      const bad = await this.badEmbeds(p, r.version, r.by);
      if (bad.length) return fail(`嵌入的页面有问题，${bad.join('；')}`);
    }
    // The checks above may wait: carry on only if nothing changed.
    const now = this.store.getPage(id)!;
    if (JSON.stringify(this.releaseOf(now)) !== JSON.stringify(r)) return { done: false };
    let changed = false;
    try {
      await this.flow.goLiveTogether(r.commands.map(c => this.store.getCommand(c)!).filter(c => c.status !== 'active'), r.by, () => {
        if (r.version !== undefined) {
          let apps = now.apps;
          if (now.dev) {
            const { bound, missing } = this.bind(now, { unionId: r.by, openId: r.openId }, now.dev.apps);
            if (missing.length) throw new AmberError('not_found', `找不到你能用的应用${missing.map(n => `「${n}」`).join('、')}。页面只能调用你自己在这里的应用，或者全局应用`);
            apps = bound;
            changed = !sameApps(now.apps.map(a => a.name), now.dev.apps);
            this.goLive(now, r.version, bound, r.by, 'publish', now.dev.requestedBy, { dev: null, ownerOpenId: r.openId ?? now.ownerOpenId });
          }
          this.store.audit(r.by, 'page.publish', { id, name: now.name, version: r.version, from: now.version, apps: apps.map(a => ({ name: a.name, commandId: this.liveApp(a)?.id ?? a.commandId })) });
        }
        if (r.access && this.canGrant(now, r.by, !!this.deps.isAdmin?.(r.by))) this.grant(now, r.by, r.access, r.members ?? []);
        this.store.updatePage(id, { release: null });
      });
    } catch (e) { return fail((e as Error).message); }
    if (changed) emitEvent('page.apps_changed', { pageId: id, name: p.name, chatId: p.chatId, chatType: p.chatType, ownerUnionId: p.ownerUnionId });
    return { done: true };
  }

  /** An app passed review: pages waiting for it go ahead, and their owners hear how it went. */
  async onAppApproved(c: CommandRow): Promise<void> {
    for (const p of this.heldFor(c, c.ownerUnionId)) {
      if (!p.pending!.ok || this.draftsOf(p, p.pending!.apps).length || this.reviewing(p).length) continue;
      const { why } = await this.confirm(p, { unionId: p.ownerUnionId, openId: p.pending!.ok.openId });
      if (why) this.cancel(p, null);
      await this.tell(p, { by: p.ownerUnionId }, why ? '没有发布' : '已发布', why ? 'red' : 'green', why ? `应用已通过审核，但${why}。改好后让 agent 重新发布。` : '应用已通过审核，页面和应用一起生效了。', !why || p.status === 'active');
    }
    for (const p of this.store.listPages()) {
      const r = p.release?.commands.includes(c.id) ? this.releaseOf(p) : undefined;
      if (!r) continue;
      const { done, why } = await this.finish(p.id);
      if (done) await this.tell(p, r, '已生效', 'green', `应用都已通过审核，${[...(r.version !== undefined ? ['页面和应用已经一起发布'] : []), ...(r.access ? ['分享已经生效'] : [])].join('，')}。`);
      else if (why) await this.tell(p, r, '没有生效', 'red', `应用都已通过审核，但${r.version !== undefined ? '没有发布' : '分享没有生效'}：${why}。处理后请在网站上再点一次。`);
    }
  }
  /** …or did not pass: what waited for it is off. */
  async onAppRejected(c: CommandRow, why: string): Promise<void> {
    for (const p of this.heldFor(c, c.ownerUnionId)) {
      await this.release(p, null);
      await this.tell(p, { by: p.ownerUnionId }, '没有发布', 'red', `应用「${sanitizeMarkdown(c.name, 40)}」没有通过审核（${sanitizeMarkdown(why, 300)}）。改好后让 agent 重新提交应用，并重新发布页面。`, p.status === 'active');
    }
    for (const p of this.store.listPages()) {
      if (!p.release?.commands.includes(c.id)) continue;
      const r = p.release;
      this.store.updatePage(p.id, { release: null });
      await this.tell(p, r, '没有生效', 'red', `应用「${sanitizeMarkdown(c.name, 40)}」没有通过审核（${sanitizeMarkdown(why, 300)}），${r.version !== undefined ? '页面没有发布' : '分享没有生效'}，仍是原来的样子。`);
    }
  }
  private async tell(p: PageRow, r: Pick<PageRelease, 'by'>, what: string, color: string, text: string, link = true): Promise<void> {
    try { await this.deps.send({ unionId: r.by }, closedCard(`页面「${this.label(p)}」${what}`, color, link ? `${text}\n[打开页面](${this.url(p)})` : text)); }
    catch (e: any) { console.log(new Date().toISOString(), 'page notice failed', p.id, e?.response?.data?.code ?? e?.message); }
  }

  private owned(id: string, actor: string): PageRow {
    const p = this.store.getPage(id);
    if (!p || p.status !== 'active') throw new AmberError('not_found', '页面不存在');
    if (actor !== p.ownerUnionId) throw new AmberError('forbidden', '只有页面的创建人可以管理版本');
    return p;
  }

  /** For the owner: the 开发版 with what publishing it changes besides content, and the versions to go back to. */
  versions(id: string, actor: string) {
    const p = this.owned(id, actor);
    const embeds = (v: number) => this.embedsIn(p, v).map(e => { const t = this.embedTarget(p, e.page); return t ? this.label(t) : e.page; });
    const minus = (a: string[], b: string[]) => a.filter(x => !b.includes(x));
    const live = p.apps.map(a => a.name);
    const said = (v: number) => { const s = this.sourcesIn(p, v); return s ? sourcesText(s) : ''; };
    const line = (what: string, names: string[]) => names.length ? [`${what}：${names.join('、')}`] : [];
    return {
      dev: p.dev && { version: p.dev.version, at: p.dev.at, requestedBy: p.dev.requestedBy, url: `/p/${p.id}/dev/`,
        changes: [...line('新增调用应用', minus(p.dev.apps, live)), ...line('不再调用应用', minus(live, p.dev.apps)),
          ...line('新增嵌入页面', minus(embeds(p.dev.version), embeds(p.version))), ...line('不再嵌入页面', minus(embeds(p.version), embeds(p.dev.version))),
          ...(said(p.dev.version) !== said(p.version) ? [`数据来源改为：${said(p.dev.version) || '没有声明'}`] : [])] },
      devs: p.devs.map(d => {
        const live = d.version === p.version, current = d.n === p.dev?.n;
        return { no: d.n, at: d.at, requestedBy: d.requestedBy, current, ...(current ? { state: this.inReview(p) ? 'pending' : 'dev' } : {}), ...(live ? { live } : {}), ...(live || p.history.some(h => h.version === d.version) ? { published: d.version } : {}) };
      }),
      history: this.historyOf(p).map(h => ({ version: h.version, at: h.at, how: h.how, requestedBy: h.requestedBy ?? null, live: h.version === p.version })),
    };
  }

  /** The 开发版 is what its apps are being reviewed for. */
  private inReview(p: PageRow): boolean { return this.releaseOf(p)?.version !== undefined; }

  /** What changed in the page's files from one of its versions to another, for the owner: "3" = V3, "d3" = 开发版 3. */
  compare(id: string, actor: string, from: string, to: string): { files: FileDiff[] } {
    const p = this.owned(id, actor);
    const read = (key: string) => {
      const n = Number(key.replace(/^d/, '')), dev = key.startsWith('d');
      const v = dev ? p.devs.find(d => d.n === n)?.version : [p.version, ...p.history.map(h => h.version)].find(x => x === n);
      if (v === undefined || !existsSync(this.dir(id, v))) throw new AmberError('not_found', `${dev ? devLabel(n) : `V${n}`} 已经不在了`);
      return this.filesOf(id, v);
    };
    const a = read(from), b = read(to);
    return { files: [...new Set([...a.keys(), ...b.keys()])].sort().map(f => diffFile(f, a.get(f), b.get(f))).filter(f => f !== undefined) };
  }

  /** The owner publishes the 开发版 they looked at (`version`, and `apps`: the app versions in it): everyone who may open
   *  the page gets it. With apps that are not reviewed: `submit` sends them to review, and all of it goes live after. */
  async publishDev(id: string, actor: { unionId: string; openId?: string }, version: number, o: { submit?: boolean; apps?: unknown } = {}): Promise<{ page: PageRow; submitted: string[] }> {
    const look = () => {
      const p = this.owned(id, actor.unionId), draft = this.draftOf(p, actor.unionId);
      if (!draft) throw new AmberError('closed', '这个页面没有开发版，可能已经发布过了');
      if (draft.version !== version || (Array.isArray(o.apps) && [...o.apps].map(String).sort().join() !== [...draft.apps].sort().join())) throw new AmberError('closed', '开发版刚刚又更新了，请刷新看过新的内容再发布');
      return { p, draft };
    };
    let { p } = look();
    if (p.dev) {
      const { missing } = this.bind(p, actor, p.dev.apps);
      if (missing.length) throw new AmberError('not_found', `没有发布：找不到你能用的应用${missing.map(n => `「${n}」`).join('、')}。页面只能调用你自己在这里的应用，或者全局应用`);
      const bad = await this.badEmbeds(p, version, actor.unionId);
      if (bad.length) throw new AmberError('bad_page', `没有发布：嵌入的页面有问题，${bad.join('；')}`);
    }
    // The checks above may wait: publish only if it is still the same page and 开发版.
    let draft;
    ({ p, draft } = look());
    if (draft.review.length && !o.submit) throw new AmberError('needs_review', `应用${draft.review.map(n => `「${n}」`).join('、')}还没有审核，要先提交审核`);
    const cmds = this.waiting(p, this.devOf(p, actor.unionId)!.apps, true, this.inUse(p));
    const submitted = await this.submitApps(p, cmds, actor, { version });
    const { done, why } = await this.finish(id);
    if (why) throw new AmberError('not_published', `没有发布：${why}`);
    if (!done && !submitted.length) throw new AmberError('closed', '开发版刚刚又更新了，请刷新看过新的内容再发布');
    return { page: this.store.getPage(id)!, submitted: done ? [] : submitted };
  }

  /** The owner goes back to a version that was live, with the apps confirmed for it. Returns those that are gone since. */
  rollback(id: string, actor: string, version: number): { version: number; missing: string[] } {
    const p = this.owned(id, actor);
    const h = this.historyOf(p).find(x => x.version === version);
    if (!h || !existsSync(this.dir(id, version))) throw new AmberError('not_found', '这个版本已经不在了');
    if (version === p.version) throw new AmberError('bad_request', '现在用的就是这个版本');
    const deep = this.tooDeep(p, version);
    if (deep.length) throw new AmberError('bad_page', `不能回到这个版本：${deep.join('；')}`);
    const changed = !sameApps(p.apps.map(a => a.name), h.apps.map(a => a.name));
    this.goLive(p, version, h.apps, actor, 'rollback', h.requestedBy);
    this.store.audit(actor, 'page.rollback', { id, name: p.name, version, from: p.version });
    if (changed) emitEvent('page.apps_changed', { pageId: id, name: p.name, chatId: p.chatId, chatType: p.chatType, ownerUnionId: p.ownerUnionId });
    const now = this.store.getPage(id)!;
    return { version, missing: h.apps.filter(a => { try { this.resolveApp(now, a.name); return false; } catch { return true; } }).map(a => a.name) };
  }

  /** The owner goes back to one of their 开发版s: only they see it, so nothing changes for anyone else until they publish.
   *  One that is the live version again leaves no 开发版. */
  rollbackDev(id: string, actor: string, no: number): { dev: number | null } {
    const p = this.owned(id, actor), d = p.devs.find(x => x.n === no);
    if (!d || !existsSync(this.dir(id, d.version))) throw new AmberError('not_found', '这个开发版已经不在了');
    if (d.n === p.dev?.n) throw new AmberError('bad_request', '现在用的就是这个开发版');
    if (this.inReview(p)) throw new AmberError('in_review', '开发版正在审核，等审核结束后再换');
    const dev = d.version === p.version ? null : d;
    this.store.updatePage(id, { dev });
    this.store.audit(actor, 'page.dev_rollback', { id, name: p.name, dev: no, from: p.dev?.n ?? null });
    return { dev: dev && dev.n };
  }

  /** What an agent should go on from, and whether the owner went back to it (base.ts). */
  private current(p: PageRow): { cur: CurrentVersion; wentBack: boolean; used: (hash: string) => boolean } | undefined {
    if (p.status !== 'active') return undefined;
    const d = p.dev, h = this.historyOf(p)[0];
    return {
      cur: { version: d ? devLabel(d.n) : `V${p.version}`, hash: this.hashOf(p.id, d?.version ?? p.version), at: d?.at ?? h?.at ?? p.updatedAt, by: (d ?? h)?.requestedBy ?? null, dev: !!d },
      wentBack: d ? p.devs.some(x => x.n > d.n) : h?.how === 'rollback',
      used: x => [...p.devs, ...p.history].some(v => v.hash === x),
    };
  }
  /** For `amber page current`. */
  currentOf(chatId: string, name: string, person: string): CurrentVersion & { pageId: string } {
    const p = this.store.pageByName(chatId, name), r = p && p.ownerUnionId === person ? this.current(p) : undefined;
    if (!r) throw new AmberError('not_found', `这里没有这个人的页面「${name}」，或者它还没有发布过`);
    return { ...r.cur, pageId: p!.id };
  }

  /** The agent publishes or updates a page for `ctx.user`. Returns what happened, for the agent to tell the person. */
  /** rawFolder: where to file the page on the website ("财务/上账", '' = top level); undefined keeps it where it is. */
  async publish(ctx: PublishCtx, rawName: string, rawFiles: unknown, rawFolder?: unknown, base?: unknown): Promise<object> {
    const was = this.store.pageByName(ctx.chatId, String(rawName ?? '').trim()), now = was && was.ownerUnionId === ctx.user.unionId ? this.current(was) : undefined;
    if (now) checkBase(base, now.cur, { ...now, what: `页面「${was!.name}」`, how: `amber page current ${was!.name} --out <新目录>` });
    const folder = normFolder(rawFolder), fresh = isNewDir(this.store, ctx.chatId, ctx.chatType, ctx.user.unionId, folder) && !(was && this.inCenter(was.id));
    const r = await this.upload(ctx, rawName, rawFiles, rawFolder);
    return { ...r, base: now?.cur.hash ?? null, ...(fresh ? { newFolder: folder } : {}) };
  }
  private async upload(ctx: PublishCtx, rawName: string, rawFiles: unknown, rawFolder?: unknown): Promise<object> {
    const name = String(rawName ?? '').trim();
    if (!NAME.test(name)) throw new AmberError('bad_page', '页面名只能用小写字母、数字和 -，以字母或数字开头，最多 40 个字符');
    const folder = rawFolder === undefined ? undefined : normFolder(rawFolder);
    const files = checkFiles(rawFiles);
    const apps = appsOf(files);
    const embeds = embedsOf(files);
    const embeddable = !!embeddableOf(files);   // checked now, read when another page embeds this one
    const existing = this.store.pageByName(ctx.chatId, name);
    if (existing && existing.ownerUnionId !== ctx.user.unionId) throw new AmberError('conflict', `这里已经有别人的页面叫「${name}」，换个名字`);
    // Told to the agent, which can change it, before its owner is asked. Pages by what the agent called them: no names it does not know.
    const deep = this.deepEmbeds({ id: existing?.id ?? '', chatId: ctx.chatId }, embeds, embeddable, (_, ref) => ref);
    if (deep.length) throw new AmberError('bad_page', `不能发布：${deep.join('；')}`);
    const { sources, note } = this.uploadSources(ctx, files, apps, existing);
    const label = existing?.title ?? pageTitleOf(files) ?? name;
    // The agent may believe it renamed the page: the name set on the website stays.
    const kept = existing?.title && pageTitleOf(files) && pageTitleOf(files) !== existing.title ? `\n显示名仍是网站上设置的「${existing.title}」，amber.json 里的 title 不会显示；要改名，请在网站的「页面信息」里编辑，或清空那里的显示名。` : '';
    const bytes = files.reduce((n, f) => n + f.bytes.length, 0);
    // Other people use it: they keep what they have, and this waits as the 开发版 (the previous one is replaced, and so
    // is an upload still waiting for confirmation from before the page was shared).
    if (existing && this.inUse(existing)) {
      const version = this.nextVersion(existing);
      this.writeVersion(existing.id, version, files);
      const dev: PageDev = { n: Math.max(0, ...existing.devs.map(d => d.n)) + 1, version, apps, requestedBy: ctx.requestedBy, machine: ctx.machine, at: Date.now(), hash: this.hashOf(existing.id, version) };
      this.store.updatePage(existing.id, { dev, pending: null });
      this.store.setPageDevs(existing.id, keptVersions([dev, ...existing.devs], d => d.at));
      if (folder !== undefined && !this.inCenter(existing.id)) this.fileInChat(existing.chatId, existing.id, folder);
      this.prune(existing.id);
      this.store.audit(null, 'page.dev_save', { id: existing.id, name, version, apps, files: files.length, bytes, requestedBy: ctx.requestedBy, machine: ctx.machine, claimedUser: ctx.user.email });
      return { status: 'dev_saved', pageId: existing.id, url: this.url(existing), devUrl: this.devUrl(existing), version, dev: dev.n, hash: dev.hash, ...libNote(files),
        message: `已存为${devLabel(dev.n)}，别人还看不到，他们用的仍是原来的版本。请 ${ctx.user.email} 打开开发版查看，没问题就点页面顶部的「发布」：${this.devUrl(existing)}${note}${libNote(files).warning ?? ''}${kept}` };
    }
    // Content-only update of a live page: no confirmation needed (the apps it may call did not change).
    if (existing?.status === 'active' && !existing.pending && sameApps(existing.apps.map(a => a.name), apps) && embedsKey(this.liveEmbeds(existing)) === embedsKey(embeds)) {
      const version = this.nextVersion(existing);
      this.writeVersion(existing.id, version, files);
      this.goLive(existing, version, existing.apps, null, 'update', ctx.requestedBy, { dev: null });
      if (folder !== undefined && !this.inCenter(existing.id)) this.fileInChat(existing.chatId, existing.id, folder);
      this.store.audit(null, 'page.update', { id: existing.id, name, version, files: files.length, bytes, requestedBy: ctx.requestedBy, machine: ctx.machine, claimedUser: ctx.user.email });
      return { status: 'updated', pageId: existing.id, url: this.url(existing), version, hash: this.hashOf(existing.id, version), ...libNote(files), message: `页面已更新（第 ${version} 版），刷新页面就能看到：${this.url(existing)}${note}${libNote(files).warning ?? ''}${kept}` };
    }
    // Agents are not trusted: cap how many confirmation cards they can make Amber post into one chat.
    const recent = (this.asked.get(ctx.chatId) ?? []).filter(t => Date.now() - t < 10 * 60_000);
    if (recent.length >= PUBLISH_PER_CHAT_10MIN) throw new AmberError('rate_limited', '这个会话 10 分钟内发布页面的次数太多了，请稍后再试');
    this.asked.set(ctx.chatId, [...recent, Date.now()]);
    // New page, or the apps it calls changed: the owner confirms on a card (identity from the click).
    // From reading the version to recording it as pending there is no await: concurrent uploads get distinct versions.
    const id = existing?.id ?? randomBytes(4).toString('hex');
    const version = this.nextVersion(existing);
    this.writeVersion(id, version, files);
    const pending: PagePending = { version, apps, ...(embeds.length ? { embeds: embeds.map(e => e.key) } : {}), requestedBy: ctx.requestedBy, machine: ctx.machine, at: Date.now(), files: files.length, bytes };
    if (existing) this.store.updatePage(id, { pending });
    else this.store.insertPage({ id, name, chatId: ctx.chatId, chatType: ctx.chatType, ownerUnionId: ctx.user.unionId, ownerOpenId: ctx.user.openId ?? null, pending });
    if (folder !== undefined) this.fileInChat(ctx.chatId, id, folder);
    const hash = this.hashOf(id, version);
    const imageKey = await this.preview(id, version);
    const embedNames = this.embedNames({ id, chatId: ctx.chatId }, version);
    // Apps it calls are still to be claimed by the same person: one card for both, the app's.
    const drafts = this.draftsOf({ chatId: ctx.chatId, ownerUnionId: ctx.user.unionId }, apps);
    if (drafts.length && this.store.getPage(id)?.pending?.version === version) {
      this.store.updatePage(id, { pending: { ...pending, imageKey, held: true } });
      this.store.audit(null, 'page.publish_request', { id, name, version, apps, files: files.length, bytes, chatId: ctx.chatId, requestedBy: ctx.requestedBy, machine: ctx.machine, target: ctx.user.unionId, with: drafts.map(c => c.id) });
      for (const c of drafts) await this.flow.refreshClaimCard(c.id);
      return { status: 'awaiting', pageId: id, hash, ...libNote(files), message: `页面已放进应用${drafts.map(c => `「${c.name}」`).join('、')}的认领卡，没有另外发卡片。${ctx.user.email} 在那张卡片上试运行后点「直接生效（仅自己用）」或「提交审核」，页面会和应用一起生效。${note}${libNote(files).warning ?? ''}${kept}` };
    }
    const card = publishCard({ id, version, imageKey, name, label, apps, embeds: embedNames, ...(sources ? { sources: sourcesText(sources) } : {}), requestedBy: ctx.requestedBy, ownerOpenId: ctx.user.openId, files: files.length, bytes, update: !!existing });
    const to = ctx.chatType === 'p2p' ? { unionId: ctx.user.unionId } : ctx.replyTo ? { replyTo: ctx.replyTo, inThread: ctx.inThread } : { chatId: ctx.chatId };
    let messageId: string | undefined;
    try { messageId = await this.deps.send(to, card); } catch (e: any) {
      const code = e?.response?.data?.code;
      throw new AmberError('card_failed', code === 230002 || code === 232011 ? 'Amber 机器人不在这个群里，请先把 Amber 拉进群' : `确认卡片发送失败：${code ?? e?.message}`);
    }
    if (this.store.getPage(id)?.pending?.version === version) this.store.updatePage(id, { pending: { ...pending, imageKey, messageId: messageId ?? null } });
    this.store.audit(null, 'page.publish_request', { id, name, version, apps, files: files.length, bytes, chatId: ctx.chatId, requestedBy: ctx.requestedBy, machine: ctx.machine, target: ctx.user.unionId });
    return { status: 'awaiting', pageId: id, hash, ...libNote(files), message: `已在飞书发出确认卡片，等 ${ctx.user.email} 点「确认发布」。${apps.length ? `页面会调用：${apps.join('、')}。` : ''}${embedNames.length ? `页面嵌入：${embedNames.join('、')}。` : ''}${note}${libNote(files).warning ?? ''}${kept}` };
  }

  /** A screenshot of an upload waiting for confirmation, for its card. Best effort: no browser, no picture. */
  private async preview(id: string, version: number): Promise<string | undefined> {
    if (!this.shoot || !this.deps.uploadImage) return undefined;
    try {
      const png = await this.shoot(`/c/${this.token({ id, version }, PREVIEW, PREVIEW_TTL_MS)}/`);
      return png ? await this.deps.uploadImage(png) : undefined;
    } catch (e: any) {
      console.log(new Date().toISOString(), 'page preview failed', e?.message ?? e);
      return undefined;
    }
  }

  /** The owner clicked 确认发布 / 取消 on the card. */
  async onClick(ok: boolean, id: string, version: number, clicker: Caller, cardChatId: string): Promise<object> {
    const p = this.store.getPage(id);
    if (!p || p.status === 'deleted' || !p.pending) throw new AmberError('closed', '这个发布请求已经处理过了');
    // The card approves the upload it shows: a newer upload has a card of its own.
    if (p.pending.version !== version) throw new AmberError('closed', '这个页面又发布了新的版本，请在最新的确认卡片上操作');
    if (clicker.unionId !== p.ownerUnionId) throw new AmberError('forbidden', '只有页面的创建人可以确认');
    if (p.chatType === 'group' && cardChatId !== p.chatId) throw new AmberError('forbidden', '请在原来的群里操作');
    const pending = p.pending;
    if (pending.held) throw new AmberError('closed', '这个页面会和它要用的应用一起生效，请在应用的认领卡上操作');
    const label = this.label(p, pending.version);
    if (!ok) {
      this.cancel(p, clicker.unionId);
      return closedCard(`已取消：${label}`, 'grey', `${person(clicker.openId)} 取消了发布${p.status === 'active' ? '，页面保持原来的版本' : ''}。`);
    }
    const { why, bound, first } = await this.confirm(p, clicker);
    if (why) return closedCard(`没有发布：${label}`, 'red', `${why}。改好后让 agent 重新发布。`);
    return {
      schema: '2.0', config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: `Amber · 页面已发布：${label}` }, template: 'green' },
      body: { elements: [
        { tag: 'markdown', content: `由 ${person(clicker.openId)} 确认发布（第 ${pending.version} 版）。${bound.length ? `页面会调用：${bound.map(a => `「${sanitizeMarkdown(a.name, 40)}」`).join('、')}。` : ''}${first ? '\n\n现在只有你能打开。要让群里的人用，在网站上打开这个页面的设置，修改「谁能访问」。' : ''}` },
        this.openButtons(p),
      ] },
    };
  }
  private openButtons(p: PageRow): object {
    return { tag: 'column_set', flex_mode: 'flow', columns: [
      { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '打开页面' }, type: 'primary', behaviors: [{ type: 'open_url', default_url: this.url(p) }] }] },
      // Not logged in on the website: a one-time link in your private chat logs you in and opens the page.
      { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '私聊我免登录链接' }, type: 'default', behaviors: [{ type: 'callback', value: { a: 'pg_open', p: p.id } }] }] },
    ] };
  }

  /** Makes the upload its owner confirmed live. Returns why it could not. */
  private async confirm(p: PageRow, by: { unionId: string; openId?: string }): Promise<{ why?: string; bound: PageApp[]; first: boolean }> {
    const pending = p.pending!, no = (why: string) => ({ why, bound: [], first: false });
    // Bind the apps as the owner: their own apps in this chat, or global ones.
    const { bound, missing } = this.bind(p, by, pending.apps);
    if (missing.length) return no(`找不到你能用的应用：${missing.map(n => `「${sanitizeMarkdown(n, 40)}」`).join('、')}。页面只能调用你自己在这里的应用，或者全局应用`);
    // Embedded pages: each must exist, allow embedding, and be one the owner may open.
    const bad = await this.badEmbeds(p, pending.version, by.unionId);
    if (bad.length) return no(`嵌入的页面有问题：${bad.join('；')}`);
    // The check above may wait: only what was confirmed, once.
    const now = this.store.getPage(p.id)!;
    if (now.status === 'deleted' || now.pending?.version !== pending.version) return no('页面刚刚又更新了，或者已经处理过了');
    const first = now.status === 'pending';
    this.goLive(now, pending.version, bound, by.unionId, 'publish', pending.requestedBy, { dev: null, ownerOpenId: by.openId ?? now.ownerOpenId });
    this.store.audit(by.unionId, 'page.publish', { id: p.id, name: p.name, version: pending.version, apps: bound.map(a => ({ name: a.name, commandId: a.commandId })) });
    emitEvent(first ? 'page.published' : 'page.apps_changed', { pageId: p.id, name: p.name, chatId: p.chatId, chatType: p.chatType, ownerUnionId: p.ownerUnionId });
    return { bound, first };
  }
  /** Drops the upload waiting for confirmation, and the page itself if it was never live. */
  private cancel(p: PageRow, by: string | null): void {
    this.store.updatePage(p.id, { pending: null, ...(p.status === 'pending' ? { status: 'deleted' as const } : {}) });
    this.prune(p.id);
    this.store.audit(by, 'page.publish_cancel', { id: p.id, name: p.name, version: p.pending!.version });
  }

  // ---------- one card for a new app and the page that calls it: the app's claim card (flow.ts)

  /** Apps a page names that its owner has still to claim. */
  private draftsOf(p: Pick<PageRow, 'chatId' | 'ownerUnionId'>, apps: string[]): CommandRow[] { return apps.flatMap(a => this.store.draftsFor(p.chatId, a, p.ownerUnionId)); }
  /** Uploads that wait for this app of `owner`. */
  private heldFor(c: CommandRow, owner: string | undefined): PageRow[] {
    return this.store.listPages().filter(p => p.status !== 'deleted' && !!p.pending?.held && p.ownerUnionId === owner && p.chatId === c.chatId && p.pending.apps.includes(c.name));
  }
  private embedNames(p: Pick<PageRow, 'id' | 'chatId'>, version: number): string[] {
    return this.embedsIn(p, version).map(e => { const t = this.store.getPage(e.page) ?? this.store.pageByName(p.chatId, e.page); return t ? this.label(t) : e.page; });
  }

  /** What an app's claim card says about the pages that go live with it. */
  onClaimCard(c: CommandRow): ClaimPages | undefined {
    const held = c.status === 'draft' ? this.heldFor(c, this.store.getMeta(c.id).submittedFor) : [];
    if (!held.length) return undefined;
    return {
      seen: held.map(p => `${p.id}:${p.pending!.version}`).join(),
      elements: held.flatMap(p => {
        const u = p.pending!, label = this.label(p, u.version), others = this.draftsOf(p, u.apps).filter(d => d.id !== c.id).map(d => d.name);
        const names = (l: string[]) => l.map(n => `「${sanitizeMarkdown(n, 40)}」`).join('、'), rest = u.apps.filter(a => a !== c.name), embeds = this.embedNames(p, u.version), sources = this.sourcesIn(p, u.version);
        return [
          { tag: 'hr' },
          { tag: 'markdown', content: `**同时${p.status === 'pending' ? '发布' : '更新'}页面**：${sanitizeMarkdown(label, 40)}（${label === p.name ? '' : `英文名 ${p.name}，`}${u.files} 个文件，${sizeText(u.bytes ?? 0)}）\n`
            + `点「直接生效」或「提交审核」后，页面和应用一起生效${others.length ? `（还要等${names(others)}也认领）` : ''}。${p.status === 'pending' ? '页面只有你能打开，之后可以在网站上设置谁能访问。' : ''}`
            + (rest.length ? `\n页面还会调用：${names(rest)}。` : '') + (embeds.length ? `\n页面会嵌入：${names(embeds)}。` : '') + (sources ? `\n数据来源：${sanitizeMarkdown(sourcesText(sources), 1000)}。` : '') },
          ...(u.imageKey ? [previewImage(u.imageKey)] : []),
        ];
      }),
    };
  }

  /** A draft came after a page that calls it: the page's own card gives way to the app's. */
  async join(c: CommandRow): Promise<void> {
    const owner = this.store.getMeta(c.id).submittedFor;
    const pages = this.store.listPages().filter(p => p.status !== 'deleted' && p.pending && !p.pending.held && p.ownerUnionId === owner && p.chatId === c.chatId && p.pending.apps.includes(c.name));
    if (!pages.length) return;
    for (const p of pages) this.store.updatePage(p.id, { pending: { ...p.pending!, held: true, messageId: null } });
    await this.flow.refreshClaimCard(c.id);
    for (const p of pages) if (p.pending!.messageId) await this.deps.patch?.(p.pending!.messageId, closedCard(`已合并：${this.label(p, p.pending!.version)}`, 'grey', `这个页面要用的应用「${sanitizeMarkdown(c.name, 40)}」还没认领，请在它的认领卡上操作，页面会和应用一起生效。`));
  }

  /** The app was claimed or dropped, from a card that showed these pages. Returns what to add to that card. */
  async onAppClaimed(c: CommandRow, by: { unionId: string; openId?: string }, how: 'live' | 'review' | 'drop'): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const p of this.heldFor(c, this.store.getMeta(c.id).submittedFor)) {
      const name = `页面「${sanitizeMarkdown(this.label(p, p.pending!.version), 40)}」`, say = (content: string) => out.push({ tag: 'markdown', content });
      const off = async (why: string) => { await this.release(p, by.unionId); say(`${name}没有发布：${why}`); };
      if (how === 'drop') { await off('它要用的应用已丢弃。'); continue; }
      if (by.unionId !== p.ownerUnionId) { await off('应用不是由页面的创建人认领的。'); continue; }
      this.store.updatePage(p.id, { pending: { ...p.pending!, ok: { openId: by.openId } } });
      const drafts = this.draftsOf(p, p.pending!.apps).map(d => d.name), review = this.reviewing(p);
      if (drafts.length || review.length) {
        const names = (l: string[]) => l.map(n => `「${sanitizeMarkdown(n, 40)}」`).join('、');
        say(`${name}会在应用${[...(drafts.length ? [`${names(drafts)}认领`] : []), ...(review.length ? [`${names(review)}通过审核`] : [])].join('、')}后自动发布。`);
        continue;
      }
      const { why } = await this.confirm(this.store.getPage(p.id)!, by);
      if (why) await off(`${why}。改好后让 agent 重新发布。`);
      else { say(`✅ ${name}已发布，只有${p.access === 'owner' ? '你能打开。要给别人用，在网站上设置「谁能访问」。' : '原来能访问的人能打开。'}`); out.push(this.openButtons(p)); }
    }
    return out;
  }
  private reviewing(p: PageRow): string[] { return p.pending!.apps.filter(a => this.store.inReview(p.chatId, a, p.ownerUnionId)); }
  /** Drops an upload and takes it off the claim cards that still show it. */
  private async release(p: PageRow, by: string | null): Promise<void> {
    this.cancel(p, by);
    for (const d of this.draftsOf(p, p.pending!.apps)) await this.flow.refreshClaimCard(d.id);
  }

  // ---------- where the data comes from (page-sources.ts)

  /** What the live version (or `version`) says, if it says anything Amber can read. */
  sourcesIn(p: Pick<PageRow, 'id' | 'version'>, version = p.version): PageSources | undefined { try { return sourcesOf(this.manifestFiles(p.id, version)); } catch { return undefined; } }
  /** For a page and the versions of its apps: whether it still has to say, and what its files or their code name besides. */
  sourceCheck(p: Pick<PageRow, 'id' | 'version'>, apps: CommandRow[]): { sources?: PageSources; missing: boolean; mentioned: string[] } {
    const asking = this.deps.asking?.() ?? [], sources = this.sourcesIn(p);
    return { ...(sources ? { sources } : {}), missing: !sources && mustSay(apps, asking), mentioned: this.mentions([...this.filesOf(p.id, p.version)].map(([path, bytes]) => ({ path, bytes })), apps, sources) };
  }
  private mentions(files: { path: string; bytes: Buffer }[], apps: CommandRow[], sources: PageSources | undefined): string[] {
    const asking = this.deps.asking?.() ?? [];
    if (!asking.length) return [];
    const of = (c: CommandRow) => asking.flatMap(a => (c.script.services?.[a.name] && this.deps.declared?.(c, a.name)) || []);
    const said = (s: PageSources | undefined) => s && 'items' in s ? s.items : [];
    const known = new Set([...this.store.listAllActive().flatMap(of), ...this.store.listPages().filter(p => p.status === 'active').flatMap(p => said(this.sourcesIn(p)))]);
    // An app that declares is held to it by the service: only the code of the others tells something.
    const code = apps.filter(c => mustSay([c], asking)).map(c => c.script.code);
    return mentioned([...files.filter(f => f.path !== 'amber.json' && /\.(html?|m?js|json|csv|txt|md)$/i.test(f.path)).map(f => f.bytes.toString('utf8')), ...code], known, [...said(sources), ...apps.flatMap(of)]);
  }
  /** An upload: refused when it has to say and does not. A page from before this was asked goes on being updated, and is told. */
  private uploadSources(ctx: PublishCtx, files: { path: string; bytes: Buffer }[], names: string[], existing: PageRow | undefined): { sources?: PageSources; note: string } {
    const asking = this.deps.asking?.() ?? [], sources = sourcesOf(files, asking);
    if (!asking.length) return { ...(sources ? { sources } : {}), note: '' };
    const { bound, missing } = this.bind({ chatId: ctx.chatId, chatType: ctx.chatType } as PageRow, ctx.user, names);
    const drafts = this.draftsOf({ chatId: ctx.chatId, ownerUnionId: ctx.user.unionId }, names);
    const apps = [...bound.filter(b => !drafts.some(d => d.name === b.name)).map(b => this.store.getCommand(b.commandId)!), ...drafts];
    // Apps that cannot be found stop the page when it is confirmed; nothing is known of them here.
    const must = mustSay(apps, asking) && (apps.length > 0 || !missing.length);
    const how = `请在 amber.json 里写 "sources"：用到数仓数据（包括直接写在网页里的、从提前生成的文件里读的）就列出全部来源表 ["库名.表名", …]，先查清生成数据的代码再写；确实不含，就写一句说明，例如 "sources": "数据来自飞书多维表格，不含数仓数据"`;
    if (must && !sources) {
      if (existing?.status !== 'active' || this.sourcesIn(existing)) throw new AmberError('no_sources', `不能发布：没有声明数据来源。${apps.length ? '页面用到的应用没有全部通过数据服务查数' : '页面不调用任何应用'}，看不出数据从哪来。${how}`);
      return { note: `\n注意：这个页面还没有声明数据来源，声明前不能通过审批给新的人授权。${how}，然后重新发布。` };
    }
    const extra = this.mentions(files, apps, sources);
    return { ...(sources ? { sources } : {}), note: (sources ? `\n数据来源：${sourcesText(sources)}。` : '') + (extra.length ? `\n注意：页面或应用代码里出现了这些表，但没有声明：${extra.slice(0, 20).join('、')}。请核对，用到了就补进 ${sources || must ? 'amber.json 的 sources' : '应用的 requires（直接写在网页里的数据，写进 amber.json 的 sources）'} 后重新发布。` : '') };
  }

  // ---------- embeds: read from the amber.json of the version in question

  private manifestFiles(id: string, version: number): { path: string; bytes: Buffer }[] {
    const f = join(this.dir(id, version), 'amber.json');
    return existsSync(f) ? [{ path: 'amber.json', bytes: readFileSync(f) }] : [];
  }
  private embedsIn(p: Pick<PageRow, 'id'>, version: number): EmbedSpec[] { try { return embedsOf(this.manifestFiles(p.id, version)); } catch { return []; } }
  private liveEmbeds(p: PageRow): EmbedSpec[] { return p.status === 'active' ? this.embedsIn(p, p.version) : []; }
  /** What people see the page called: the name set on the website, else what its files say. */
  label(p: PageRow, version?: number): string { return p.title ?? this.fileTitle(p, version); }
  /** The title in the amber.json of its live version (or `version`), else its name. */
  fileTitle(p: PageRow, version = p.version || p.pending?.version || 0): string {
    try { return pageTitleOf(this.manifestFiles(p.id, version)) ?? p.name; } catch { return p.name; }
  }
  embeddableIn(p: PageRow): Embeddable | undefined {
    if (p.status !== 'active') return undefined;
    try { return embeddableOf(this.manifestFiles(p.id, p.version)); } catch { return undefined; }
  }
  /** An embed's page: by id, or by name in the host's chat. */
  private embedTarget(host: Pick<PageRow, 'id' | 'chatId'>, ref: string): PageRow | undefined {
    const t = /^[0-9a-f]{8}$/.test(ref) ? this.store.getPage(ref) : this.store.pageByName(host.chatId, ref);
    return t && t.status !== 'deleted' && t.id !== host.id ? t : undefined;
  }

  /** The pages shown inside this one, as `embedsFor` finds them; `page` is unset where nobody would see anything. One
   *  level: a page shown inside another is not told about embeds of its own. */
  embedded(p: PageRow): { ref: string; page?: PageRow }[] {
    return this.liveEmbeds(p).map(e => { const t = this.embedTarget(p, e.page); return { ref: e.title ?? (t ? this.label(t) : e.page), page: t && this.embeddableIn(t) ? t : undefined }; });
  }

  /** The published pages this one is shown inside: a part of each goes empty without it. */
  shownIn(p: PageRow): PageRow[] {
    return this.store.listPages().filter(h => h.id !== p.id && this.embedded(h).some(e => e.page?.id === p.id));
  }
  /** What the shell tells a page about its embeds, for one viewer: a content link for each page they may open,
   *  a reason for the others. The page SDK draws the frames, title bars and switches from this. */
  async embedsFor(p: PageRow, viewer: string, origin: string, nameOf: (u: string) => Promise<string | undefined>): Promise<Record<string, object>> {
    const out: Record<string, object> = {};
    for (const e of this.liveEmbeds(p)) {
      const t = this.embedTarget(p, e.page);
      const decl = t ? this.embeddableIn(t) : undefined;
      const base = { key: e.key, follow: e.follow, title: e.title ?? decl?.title ?? (t ? this.label(t) : e.page) };
      if (!t || t.status !== 'active') { out[e.key] = { ...base, denied: 'gone', message: '嵌入的页面已不存在' }; continue; }
      const info = { ...base, page: t.id, name: t.name, owner: (await nameOf(t.ownerUnionId)) ?? '', url: this.url(t) };
      if (!decl) { out[e.key] = { ...info, denied: 'not_embeddable', message: `「${this.label(t)}」不再允许被嵌入` }; continue; }
      if (!(await this.canView(t, viewer))) { out[e.key] = { ...info, denied: 'forbidden', message: `你没有「${this.label(t)}」的访问权限，可以联系它的创建人开通` }; continue; }
      // Only what both sides allow: parameters the embedded page takes, filters it declared.
      const params = Object.fromEntries(Object.entries(e.params).filter(([k]) => decl.params.includes(k)));
      out[e.key] = { ...info, params, receive: e.receive ? decl.receive : [], emit: e.emit ? decl.emit : [], src: `${origin}/c/${this.token(t, viewer)}/` };
    }
    return out;
  }

  /** Whether `viewer` may open the page and call its apps right now: by its access setting alone, admins included. */
  async canView(p: PageRow, viewer: string): Promise<boolean> {
    if (p.status !== 'active') return false;
    return (await opens(p, viewer, u => this.deps.isMember(p.chatId, u))) === true;
  }

  /** The command behind a bound app, as it is now (a new version of the same app is picked up). The page's owner gets their
   *  own 开发版 of it with `dev`, and where nothing is live. */
  resolveApp(p: PageRow, name: string, viewer?: string, dev = false): CommandRow {
    const b = p.apps.find(a => a.name === name);
    if (!b) throw new AmberError('not_bound', `这个页面不能调用「${name}」（amber.json 里没有）`);
    const c = this.liveApp(b);
    const mine = viewer === p.ownerUnionId && (dev || !c) ? this.devApp(p, b) : undefined;
    if (mine) return mine;
    if (!c) throw new AmberError('not_found', `应用「${name}」已下线`);
    // The owner's own app, still theirs (reassigned apps stop working here), or a global one.
    if (!c.global && c.ownerUnionId !== p.ownerUnionId) throw new AmberError('not_found', `应用「${name}」已经不属于页面的创建人`);
    return c;
  }

  /** A viewer's page called an app. Runs it as the viewer. */
  async run(id: string, viewer: { unionId: string; openId?: string }, app: string, args: Record<string, string>, confirmed: boolean, dev?: { allowNew: boolean }): Promise<RunOutcome & { dev?: true }> {
    const live = this.store.getPage(id);
    if (!live || !(await this.canView(live, viewer.unionId))) throw new AmberError('forbidden', '你没有这个页面的访问权限');
    const p = dev ? this.devOf(live, viewer.unionId) : live;
    if (!p) throw new AmberError('forbidden', '开发版只有页面的创建人能用，或者它已经发布了，请刷新页面');
    // An app the owner has not confirmed for this page yet (publishing does): the 开发版 asks before its first run.
    if (dev && !dev.allowNew && p.apps.some(a => a.name === app) && !live.apps.some(a => a.name === app)) throw new AmberError('needs_new_app', `开发版新增了「${app}」，运行前需要你同意`);
    const cmd = this.resolveApp(p, app, viewer.unionId, !!dev), devApp = cmd.status !== 'active';
    if (cmd.script.secrets?.length && viewer.unionId !== p.ownerUnionId) throw new AmberError('forbidden', `「${cmd.name}」用到了创建人的密钥，只有页面创建人自己能通过页面调用`);
    if (cmd.options.confirm && !confirmed) throw new AmberError('needs_confirm', `「${cmd.name}」需要确认后执行`);
    const caller: Caller = { unionId: viewer.unionId, openId: viewer.openId, chatId: p.chatId, chatType: p.chatType, channel: 'page', pageId: p.id };
    this.store.audit(viewer.unionId, 'page.call', { id, page: p.name, app: cmd.name, commandId: cmd.id, ...(dev ? { dev: p.version } : {}), ...(devApp ? { devApp: true } : {}) });
    const r = await runCommand(this.store, cmd, args, caller, { city: () => this.deps.cityOf(viewer.unionId), signer: this.deps.facts.signer }, { viaForm: true, dev: devApp });
    return devApp ? { ...r, dev: true } : r;
  }

  /** Who may open it. Sharing a page that calls apps nobody reviewed: `submit` sends those to review, and the page is
   *  shared once they have passed. */
  async setAccess(id: string, actor: { unionId: string; openId?: string }, access: unknown, members: unknown, { submit = false, confirmed, version: based }: { submit?: boolean; confirmed?: string; version?: string } = {}): Promise<{ page: PageRow; submitted: string[]; still?: StillOpen; told?: string[] }> {
    const p = this.store.getPage(id);
    if (!p || p.status === 'deleted') throw new AmberError('not_found', '页面不存在');
    if (!this.canGrant(p, actor.unionId, !!this.deps.isAdmin?.(actor.unionId))) throw new AmberError('forbidden', this.inCenter(id) ? '报表中心的页面只有管理员可以授权' : '只有页面的创建人可以设置谁能访问');
    // `version`: the list the change was made on. Someone added since is not on it, and must not be taken off by it.
    const version = accessVersion(p), changed = () => new AmberError('conflict', '名单刚刚有变化，请刷新后再改');
    if (based !== undefined && based !== version) throw changed();
    if (access !== 'owner' && access !== 'group' && access !== 'members' && access !== 'people') throw new AmberError('bad_request', '访问范围只能是 owner / group / members / people');
    if (p.chatType === 'p2p' && access !== 'owner' && access !== 'people') throw new AmberError('bad_request', '私聊里的页面只能给指定的人访问');
    // The whole group at once, whoever joins later too: nobody would be asked. A page already shared so stays until it is changed.
    if (this.requestUrl && access === 'group' && p.access !== 'group') throw new AmberError('needs_request', '不能再按群授权：请选「指定的人」，加人走飞书审批');
    const chosen = access === 'members' || access === 'people';
    const list = Array.isArray(members) ? [...new Set(members.map(String).filter(u => /^on_[A-Za-z0-9]+$/.test(u) && u !== p.ownerUnionId))].slice(0, MAX_MEMBERS) : [];
    if (chosen && !list.length) throw new AmberError('bad_request', '请至少选一个人');
    // People added to a page the whole group may open stay (or are taken off here).
    // Turned into 'people', those who leave the group would keep the page: nobody approved that.
    const to = this.requestUrl && (p.access === 'members' || p.access === 'group') && access === 'people' ? 'members' : access as PageAccess, who = chosen ? list : access === 'group' && p.access === 'group' ? p.members.filter(u => list.includes(u)) : [];
    if (this.requestUrl && chosen) {
      for (const u of who) if (!(p.access === 'members' && to === 'members' && p.members.includes(u)) && !(await this.canView(p, u))) throw new AmberError('needs_request', '加人要先提交飞书审批，通过后 Amber 自动加上');
      if (accessVersion(this.store.getPage(id)!) !== version) throw changed();
    }
    if (to !== 'owner' && p.access === 'owner' && p.status === 'active') {
      const cmds = this.waiting(p, p.apps, false, true), names = cmds.filter(c => !c.approved).map(c => c.name);
      if (names.length && actor.unionId !== p.ownerUnionId) throw new AmberError('needs_review', `应用${names.map(n => `「${n}」`).join('、')}还没有审核，请页面的创建人先提交审核`);
      if (names.length && !submit) throw new AmberError('needs_review', `应用${names.map(n => `「${n}」`).join('、')}还没有审核，要先提交审核，通过后分享才生效`);
      if (cmds.length) {
        const submitted = await this.submitApps(p, cmds, actor, { access: to, members: who });
        const { done, why } = await this.finish(id);
        if (why) throw new AmberError('not_shared', `分享没有生效：${why}`);
        return { page: this.store.getPage(id)!, submitted: done ? [] : submitted };
      }
    }
    // `confirmed`: the token of what was shown. What is new since is shown first. Nothing is awaited between the last look and the write.
    if (confirmed !== undefined && confirmed.split('.')[0] !== version) throw changed();
    const plan = accessPlan(p, to, who), admin = () => !!this.deps.isAdmin?.(actor.unionId);
    const inside = (x: PageRow) => digest(this.insidePages(x).map(e => [accessVersion(e), this.canGrant(e, actor.unionId, admin())]));
    for (let i = 0; i < 4; i++) {
      const seen = inside(p), rosters = new Rosters(this.deps);
      const still = await this.leftOpen(p, actor.unionId, plan, rosters), off = await this.takenOff(p, plan);
      const now = this.store.getPage(id)!;
      if (now.status !== p.status || accessVersion(now) !== version || !this.canGrant(now, actor.unionId, admin())) throw changed();
      if (inside(now) !== seen || !rosters.current()) continue;   // worked out from what is no longer so
      if (still && still.token !== confirmed) return { page: now, submitted: [], still };
      this.store.atomically(() => {
        this.grant(now, actor.unionId, plan.access, plan.members, off.length ? { told: off } : {}, plan.direct);
        for (const u of off) this.store.addMessage({ unionId: u, kind: 'page_removed', pageId: id, title: this.label(now), actor: actor.unionId });
      });
      return { page: this.store.getPage(id)!, submitted: [], told: off };
    }
    throw changed();
  }

  /** What `actor` may be told of `still` right now: pages whose access is no longer theirs to set are among the others. */
  tellable(id: string, actor: string, still: StillOpen): Pick<StillOpen, 'pages' | 'others'> {
    const admin = !!this.deps.isAdmin?.(actor), may = (x: string) => { const p = this.store.getPage(x); return !!p && p.status !== 'deleted' && this.canGrant(p, actor, admin); };
    if (!may(id)) throw new AmberError('forbidden', '你不能再设置这个页面谁能访问');
    const pages = still.pages.filter(x => may(x.page.id));
    return { pages, others: still.others || pages.length < still.pages.length };
  }
  accessVersion(p: PageRow): string { return accessVersion(p); }

  /** What a change of access leaves open: who may open this page now and could not afterwards, and which pages shown inside
   *  it they may still open (each has a list of its own, and an approval adds people to all of them). Names and people only
   *  for the pages `actor` may set the access of; of the others it says no more than that there are some. */
  private async leftOpen(p: PageRow, actor: string, plan: AccessPlan, rosters: Rosters): Promise<StillOpen | null> {
    const inside = this.insidePages(p);
    if (p.status !== 'active' || !inside.length || p.access === 'owner') return null;
    let unchecked = false;
    const inGroup = (chatId: string) => async (u: string) => { const r = await rosters.of(chatId); return r?.ids.has(u) || (r?.whole ? false : undefined); };
    const roster = p.access === 'group' && plan.access !== 'group' ? await rosters.of(p.chatId) : null;
    if (roster !== null && !roster?.whole) unchecked = true;
    const lost: string[] = [];
    for (const u of new Set([...p.members, ...(roster?.ids ?? [])])) {
      const before = await opens(p, u, inGroup(p.chatId)), after = await opens({ ...p, ...plan }, u, inGroup(p.chatId));
      if (before === undefined || after === undefined) { if (before !== after) unchecked = true; }
      else if (before && !after) lost.push(u);
    }
    if (!lost.length && !unchecked) return null;
    const mine = inside.filter(e => this.canGrant(e, actor, !!this.deps.isAdmin?.(actor))), others = mine.length < inside.length, pages: StillOpen['pages'] = [];
    for (const e of mine) {
      const people: string[] = [];
      for (const u of lost) {
        const can = u !== e.ownerUnionId && await opens(e, u, inGroup(e.chatId));
        if (can === undefined) unchecked = true; else if (can) people.push(u);
      }
      if (people.length) pages.push({ page: e, people: people.sort() });
    }
    if (!pages.length && !others && !unchecked) return null;
    return { pages, others, unchecked, token: `${accessVersion(p)}.${digest([plan, pages.map(x => [x.page.id, x.people]), unchecked, others ? lost.sort() : null])}` };
  }
  /** Named on the page's list, could open it, and cannot after this: they find a message on the website. Members of a group
   *  that loses it as a whole are not told one by one, nor is anyone whose being in the group cannot be told right now. */
  private async takenOff(p: PageRow, plan: AccessPlan): Promise<string[]> {
    if (p.status !== 'active' || p.access === 'owner') return [];
    const inGroup = (u: string) => this.deps.isMember(p.chatId, u), out: string[] = [];
    for (const u of p.members) if (u !== p.ownerUnionId && !plan.members.includes(u) && await opens(p, u, inGroup) && await opens({ ...p, ...plan }, u, inGroup) === false) out.push(u);
    return out;
  }
  private insidePages(p: PageRow): PageRow[] { return [...new Map(this.embedded(p).flatMap(e => e.page ? [[e.page.id, e.page] as const] : [])).values()]; }

  /** Sends the page's apps that nobody reviewed to review, so that people can be added once a request has passed. */
  async review(id: string, actor: { unionId: string; openId?: string }): Promise<string[]> {
    const p = this.owned(id, actor.unionId), cmds = this.waiting(p, p.apps, false, true);
    return cmds.length ? await this.submitApps(p, cmds, actor, {}) : [];
  }
  /** What to call it in a request: what people see it called; its name or its id where that would not lead to it alone. */
  requestName(p: PageRow): string {
    const live = this.store.listPages().filter(x => x.status === 'active');
    const alone = (n: string) => n === n.trim() && !/[，,\r\n]/.test(n) && !live.some(x => x.id !== p.id && (x.id === n || x.name === n || this.label(x) === n));
    return [this.label(p), p.name].find(alone) ?? p.id;
  }
  /** Apps of the page that others could not use yet. */
  unreviewed(p: PageRow): string[] { return this.waiting(p, p.apps, false, true).map(c => c.name); }

  /** Adds people to several pages, to all of them or none. Returns why it cannot be done now (`wait`: it may be later). */
  async open(ids: string[], people: string[], by: { instance: string; still: () => boolean }): Promise<{ why: string; wait: boolean; page?: PageRow } | undefined> {
    const plan: { p: PageRow; access: PageAccess; members: string[]; direct: string[] }[] = [];
    for (const id of ids) {
      const p = this.store.getPage(id);
      if (p?.status !== 'active') return { why: `报表「${p ? this.label(p) : id}」已经删除`, wait: false };
      const names = this.unreviewed(p);
      if (names.length) return { why: `报表「${this.label(p)}」的应用${names.map(n => `「${n}」`).join('、')}还没有审核，请创建人先提交审核`, wait: true, page: p };
      const add = people.filter(u => u !== p.ownerUnionId);
      const members = [...new Set([...(p.access === 'owner' ? [] : p.members), ...add])];
      if (members.length > MAX_MEMBERS) return { why: `报表「${this.label(p)}」的名单最多 ${MAX_MEMBERS} 人`, wait: false };
      // On the older 'members' only those let in now may be outside the group: the others were not asked for.
      if (add.length) plan.push({ p, access: p.access === 'group' || p.access === 'members' ? p.access : 'people', members, direct: [...new Set([...p.direct, ...add])] });
    }
    this.store.atomically(() => {
      if (!by.still()) return;
      for (const { p, access, members, direct } of plan) {
        const now = this.store.getPage(p.id)!;
        if (now.status !== 'active' || now.access !== p.access || JSON.stringify(now.members) !== JSON.stringify(p.members)) throw new Error(`page ${p.id} changed meanwhile`);
        this.grant(now, null, access, members, { request: by.instance }, direct);
      }
    });
    return undefined;
  }

  /** Sets it, in place of a sharing still waiting for review. */
  private grant(p: PageRow, by: string | null, access: PageAccess, members: string[], more: object = {}, direct = p.direct): void {
    const r = this.releaseOf(this.store.getPage(p.id)!);
    this.store.updatePage(p.id, { access, members, direct: access === 'members' ? direct.filter(u => members.includes(u)) : [], release: r?.version !== undefined ? { ...r, access: undefined, members: undefined } : null });
    this.store.audit(by, 'page.access', { id: p.id, name: p.name, access, members, ...more });
  }

  /** 报表权限 (admins): takes people off anyone's pages, all of them or none. Adding stays with approvals. */
  async takeOff(items: { page: string; person: string }[], actor: string, reason: string): Promise<{ told: number }> {
    const may = () => !!this.deps.isAdmin?.(actor);
    if (!may()) throw new AmberError('forbidden', '只有管理员可以在这里移除权限');
    if (!items.length || items.length > 500) throw new AmberError('bad_request', '请选要移除的权限，一次最多 500 条');
    const plans: { p: PageRow; plan: AccessPlan; told: string[] }[] = [], off = new Map<string, Set<string>>();
    for (const x of items) off.set(x.page, (off.get(x.page) ?? new Set()).add(x.person));
    const changed = () => new AmberError('conflict', '名单刚刚有变化，请刷新后再改');
    for (const [id, people] of off) {
      const p = this.store.getPage(id);
      if (!p || p.status !== 'active') throw new AmberError('not_found', '报表已经不在了，请刷新后再试');
      if (p.access === 'owner' || [...people].some(u => !p.members.includes(u))) throw changed();
      const members = p.members.filter(u => !people.has(u));
      // Nobody left on the list of a page shared by name: the owner's alone.
      const plan = accessPlan(p, members.length || p.access === 'group' ? p.access : 'owner', members);
      plans.push({ p, plan, told: (await this.takenOff(p, plan)).filter(u => people.has(u)) });
    }
    this.store.atomically(() => {
      for (const { p } of plans) {
        const now = this.store.getPage(p.id);
        if (!now || now.status !== 'active' || accessVersion(now) !== accessVersion(p) || !may()) throw changed();
      }
      for (const { p, plan, told } of plans) {
        this.grant(p, actor, plan.access, plan.members, { ...(reason ? { reason } : {}), ...(told.length ? { told } : {}) }, plan.direct);
        for (const u of told) this.store.addMessage({ unionId: u, kind: 'page_removed', pageId: p.id, title: this.label(p), actor });
      }
    });
    return { told: new Set(plans.flatMap(x => x.told)).size };
  }

  /** The display name ('' = back to amber.json's) and description people see on the website. At once, also for a page
   *  others use: neither touches its files or what it may call. */
  edit(id: string, actor: string, isAdmin: boolean, rawTitle: unknown, rawDescription: unknown): PageRow {
    const p = this.store.getPage(id);
    if (!p || p.status !== 'active') throw new AmberError('not_found', '页面不存在');
    if (!this.canManage(p, actor, isAdmin)) throw new AmberError('forbidden', this.inCenter(id) ? '报表中心的页面只有管理员可以编辑' : '只有页面的创建人或管理员可以编辑');
    const title = String(rawTitle ?? '').replace(/\s+/g, ' ').trim(), description = String(rawDescription ?? '').replace(/\r\n?/g, '\n').trim();
    if (title.length > 40) throw new AmberError('bad_request', '显示名最多 40 个字');
    if (description.length > MAX_PAGE_DESCRIPTION) throw new AmberError('bad_request', `说明最多 ${MAX_PAGE_DESCRIPTION} 个字`);
    this.store.updatePage(id, { title: title || null, description });
    this.store.audit(actor, 'page.edit', { id, name: p.name, title: title || null, ...(p.title !== (title || null) ? { from: p.title } : {}), description });
    return this.store.getPage(id)!;
  }

  /** The owner names a card on the open page; everyone sees it at once. `key` is its title in the page's files: when a new
   *  version changes that, the new title shows. An empty one brings the page's own back. */
  setCardTitle(id: string, actor: string, rawKey: unknown, rawTitle: unknown): Record<string, string> {
    const p = this.store.getPage(id);
    if (!p || p.status !== 'active') throw new AmberError('not_found', '页面不存在');
    if (actor !== p.ownerUnionId) throw new AmberError('forbidden', '只有页面的创建人可以修改卡片标题');
    const tidy = (v: unknown) => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim(), key = tidy(rawKey), title = tidy(rawTitle);
    if (!key || key.length > 220) throw new AmberError('bad_request', '这个标题太长，不能修改');
    if (title.length > 60) throw new AmberError('bad_request', '标题最多 60 个字');
    const all = new Map(Object.entries(p.cardTitles)), from = all.get(key);
    if (title && title !== key.replace(/\|\d+$/, '')) all.set(key, title); else all.delete(key);
    if (all.size > 200) throw new AmberError('bad_request', '一个页面最多修改 200 个标题');
    if (all.get(key) !== from) {
      this.store.updatePage(id, { cardTitles: Object.fromEntries(all) });
      this.store.audit(actor, 'page.card_title', { id, name: p.name, card: key, title: all.get(key) ?? null, ...(from ? { from } : {}) });
    }
    return Object.fromEntries(all);
  }

  /** The owner changed places of cards on the open page: which card each seat shows, for everyone. {} = as in the files. */
  setPlaces(id: string, actor: string, raw: unknown): Record<string, string> {
    const p = this.store.getPage(id);
    if (!p || p.status !== 'active') throw new AmberError('not_found', '页面不存在');
    if (actor !== p.ownerUnionId) throw new AmberError('forbidden', '只有页面的创建人可以移动卡片');
    const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : null;
    const isPath = (v: unknown) => typeof v === 'string' && v.length <= 500 && /^BODY(>[A-Za-z][A-Za-z0-9-]*:[1-9]\d{0,4})+$/.test(v);
    // Every card has exactly one seat, or one would cover another.
    if (!all || all.length > 200 || !all.every(e => e.every(isPath)) || new Set(all.map(e => e[1])).size !== all.length || !all.every(e => all.some(o => o[1] === e[0]))) throw new AmberError('bad_request', '卡片位置不正确，请刷新后再试');
    const places = Object.fromEntries(all) as Record<string, string>;
    this.store.updatePage(id, { places });
    this.store.audit(actor, 'page.places', { id, name: p.name, moved: all.length });
    return places;
  }

  /** Files the page under a folder on the website (display only). */
  setFolder(id: string, actor: string, isAdmin: boolean, raw: unknown): string {
    const p = this.store.getPage(id);
    if (!p || p.status === 'deleted') throw new AmberError('not_found', '页面不存在');
    if (!this.canManage(p, actor, isAdmin)) throw new AmberError('forbidden', this.inCenter(id) ? '报表中心的页面只有管理员可以移动' : '只有页面的创建人或管理员可以修改目录');
    const folder = normFolder(raw);
    this.fileInChat(p.chatId, id, folder);
    this.store.audit(actor, 'page.folder', { id, name: p.name, folder });
    return folder;
  }

  inCenter(id: string): boolean { return !!this.store.folderOf(CENTER, pageFolderKey(id)); }
  /** Who may move or delete it: its owner or an admin; only admins while it is in 报表中心. */
  canManage(p: PageRow, actor: string, isAdmin: boolean): boolean { return isAdmin || (actor === p.ownerUnionId && !this.inCenter(p.id)); }
  /** Who may set who opens it: its owner; only admins while it is in 报表中心. */
  canGrant(p: PageRow, actor: string, isAdmin: boolean): boolean { return this.inCenter(p.id) ? isAdmin : actor === p.ownerUnionId; }

  /** A page is filed either in its chat or in 报表中心, not both. */
  private fileInChat(chatId: string, id: string, folder: string): void {
    this.store.setFolder(chatId, pageFolderKey(id), folder);
    this.store.setFolder(CENTER, pageFolderKey(id), '');
  }

  /** Moves the page into a 报表中心 folder, out of its chat's folders ('' moves it back to the top of its chat).
   *  Only folders admins made there. */
  setCenter(id: string, actor: string, isAdmin: boolean, raw: unknown): string {
    const p = this.store.getPage(id);
    if (!p || p.status === 'deleted') throw new AmberError('not_found', '页面不存在');
    if (!isAdmin) throw new AmberError('forbidden', '只有管理员可以把页面移进报表中心');
    const folder = normFolder(raw);
    if (folder && !this.store.dirsOf(CENTER).includes(folder)) throw new AmberError('bad_folder', `报表中心没有「${folder}」这个目录，请管理员先建`);
    this.store.setFolder(CENTER, pageFolderKey(id), folder);
    this.store.setFolder(p.chatId, pageFolderKey(id), '');
    this.store.audit(actor, 'page.center', { id, name: p.name, folder });
    return folder;
  }

  remove(id: string, actor: string, isAdmin: boolean): void {
    const p = this.store.getPage(id);
    if (!p || p.status === 'deleted') throw new AmberError('not_found', '页面不存在');
    if (!this.canManage(p, actor, isAdmin)) throw new AmberError('forbidden', this.inCenter(id) ? '报表中心的页面只有管理员可以删除' : '只有页面的创建人或管理员可以删除');
    const used = this.shownIn(p).length;   // admins too: a part of each would go empty
    if (used) throw new AmberError('in_use', `不能删除「${this.label(p)}」：有 ${used} 张报表还在引用它，请先处理`);
    const bin = p.status === 'active';   // one never published has nothing to come back to
    if (bin) binPage(this.store, p, this.label(p), actor);
    this.store.updatePage(id, { status: 'deleted', pending: null, dev: null, history: [], release: null });
    this.store.setFolder(p.chatId, pageFolderKey(id), '');
    this.store.setFolder(CENTER, pageFolderKey(id), '');
    if (!bin) rmSync(join(this.root, id), { recursive: true, force: true });
    this.store.audit(actor, 'page.delete', { id, name: p.name });
  }
  /** Out of the recycle bin (trash.ts): back on the website, or gone for good. */
  restored(id: string): void { this.prune(id); }
  erase(id: string): void {
    if (this.store.getPage(id)?.status !== 'deleted') return;
    rmSync(join(this.root, id), { recursive: true, force: true });
  }

  // ---------- content links: the shell (Amber's origin) frames the page from the page origin

  token(p: Pick<PageRow, 'id' | 'version'>, viewer: string, ttlMs = TOKEN_TTL_MS): string {
    const body = `${p.id}.${p.version}.${Date.now() + ttlMs}`;
    const sig = createHmac('sha256', this.key).update(`${body}.${viewer}`).digest('base64url').slice(0, 32);
    return `${body}.${Buffer.from(viewer).toString('base64url')}.${sig}`;
  }

  /** The file a content link points to, or undefined (bad/expired link, page gone, no such file). */
  async file(token: string, path: string): Promise<{ bytes: Buffer; type: string } | undefined> {
    const m = /^([0-9a-f]{8})\.(\d+)\.(\d+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{32})$/.exec(token);
    if (!m || Number(m[3]) < Date.now()) return undefined;
    const viewer = Buffer.from(m[4], 'base64url').toString();
    const want = createHmac('sha256', this.key).update(`${m[1]}.${m[2]}.${m[3]}.${viewer}`).digest('base64url').slice(0, 32);
    if (!timingSafeEqual(Buffer.from(want), Buffer.from(m[5]))) return undefined;
    const p = this.store.getPage(m[1]);
    if (!p) return undefined;
    if (viewer === PREVIEW) {
      // The card's screenshot: only the upload waiting for confirmation.
      if (p.status === 'deleted' || p.pending?.version !== Number(m[2])) return undefined;
    } else if (!(await this.canView(p, viewer))) return undefined;   // the link's viewer must still be allowed
    else if (p.dev?.version === Number(m[2]) && viewer !== p.ownerUnionId) return undefined;
    const rel = path === '' ? 'index.html' : path;
    if (!PATH.test(rel) || !PAGE_TYPES[extname(rel).toLowerCase()]) return undefined;
    const f = join(this.dir(p.id, Number(m[2])), rel);
    if (!existsSync(f) || !statSync(f).isFile()) return undefined;
    return { bytes: readFileSync(f), type: PAGE_TYPES[extname(rel).toLowerCase()] };
  }
}

const sameApps = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

const sizeText = (bytes: number) => bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(bytes / 1024))}KB`;
const previewImage = (key: string) => ({ tag: 'img', img_key: key, alt: { tag: 'plain_text', content: '页面预览' }, preview: true, scale_type: 'fit_horizontal' });

function publishCard(o: { id: string; version: number; imageKey?: string; name: string; label: string; apps: string[]; embeds: string[]; sources?: string; requestedBy: string; ownerOpenId?: string; files: number; bytes: number; update: boolean }): object {
  return {
    schema: '2.0', config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: `Amber · ${o.update ? '页面要调用新的应用或嵌入新的页面' : '发布页面'}：${o.label}` }, template: 'orange' },
    body: { elements: [
      { tag: 'markdown', content: `${sanitizeMarkdown(o.requestedBy, 40)} 要以 ${person(o.ownerOpenId)} 的名义${o.update ? '更新' : '发布'}页面「${sanitizeMarkdown(o.label, 40)}」（${o.label === o.name ? '' : `英文名 ${o.name}，`}${o.files} 个文件，${sizeText(o.bytes)}）。\n\n`
        + (o.apps.length ? `页面会调用这些应用：${o.apps.map(a => `「${sanitizeMarkdown(a, 40)}」`).join('、')}。每次调用都以打开页面的人自己的身份执行。` : '页面不调用任何应用。')
        + (o.embeds.length ? `\n\n页面会嵌入这些页面：${o.embeds.map(a => `「${sanitizeMarkdown(a, 40)}」`).join('、')}。打开的人没有某个页面的权限时，那一块显示无权限提示。` : '')
        + (o.sources ? `\n\n数据来源：${sanitizeMarkdown(o.sources, 1000)}。请核对是否写全，别人申请看这个页面时按它开通权限。` : '')
        + (o.update ? '' : '\n\n确认后只有你能打开，之后可以在网站上设置群里谁能访问。') },
      ...(o.imageKey ? [previewImage(o.imageKey)] : []),
      { tag: 'column_set', flex_mode: 'flow', columns: [
        { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '确认发布' }, type: 'primary', behaviors: [{ type: 'callback', value: { a: 'pg_ok', p: o.id, v: String(o.version) } }] }] },
        { tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: '取消' }, type: 'default', behaviors: [{ type: 'callback', value: { a: 'pg_no', p: o.id, v: String(o.version) } }] }] },
      ] },
    ] },
  };
}

// Charts and tables come from the SDK's standard components (Amber.chart / Amber.table / Amber.kpis), so every page looks
// alike. A page that brings its own chart library is published anyway; the agent is told to switch.
const OWN_CHART_LIB = /<script[^>]+src\s*=\s*["'][^"']*(echarts|chart\.js|chart\.umd|chartjs|highcharts|apexcharts|\bd3(\.v\d+)?(\.min)?\.js|vega|plotly|antv|g2plot)[^"']*["']|\bnew\s+Chart\s*\(|\bvegaEmbed\s*\(|\bPlotly\.newPlot\s*\(/i;
export function ownChartLibs(files: { path: string; bytes: Buffer }[]): string[] {
  return files.filter(f => /\.(html?|js|mjs)$/i.test(f.path) && OWN_CHART_LIB.test(f.bytes.toString('utf8'))).map(f => f.path);
}
function libNote(files: { path: string; bytes: Buffer }[]): { warning?: string } {
  const own = ownChartLibs(files);
  return own.length ? { warning: `\n注意：${own.join('、')} 自己引入了图表库或自己画图。Amber 的页面要用统一的组件画图表和表格（Amber.chart / Amber.table / Amber.kpis / Amber.filters，见 amber-dashboard skill），请改用它们后重新发布。` } : {};
}
