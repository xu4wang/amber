import { DatabaseSync } from 'node:sqlite';
import type { PageRequestData, PageRequestProgress, PageRequestRow } from './page-requests.ts';
import type { LateDeclaration } from './late-declarations.ts';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export type ScopeType = 'group' | 'p2p';
export type CommandStatus = 'draft' | 'pending' | 'dev' | 'active' | 'rejected' | 'retired';

export interface ParamDef {
  name: string;
  label?: string;
  type: 'string' | 'integer';
  required?: boolean;
  default?: string;
  /** Use a value Amber knows about the caller when the user leaves the field empty, e.g. their office city. Falls back to `default`. */
  defaultFrom?: 'caller.city';
  maxLength?: number;
  pattern?: string;
  min?: number;
  max?: number;
  /** "config" (#3): a configuration item, not asked at each run. The person in charge sets its value once on the
   *  website; every run gets it. Name and type are reviewed with the code, the value is not. */
  scope?: 'config';
}

export type { Script } from './runner.ts';
import type { Script } from './runner.ts';

export interface CommandOptions {
  /** Only runnable from the form card with a red confirm button; the one-line shortcut opens the form. */
  confirm: boolean;
  /** Not used any more (12-30): whether an app may be scheduled follows from `confirm`, see canSchedule. Kept because
   *  it is part of the spec hash of every version approved so far. */
  schedulable: boolean;
}

/** A schedule runs with nobody there to confirm, so an app that asks for a confirmation cannot have one; any other can. */
export function canSchedule(o: Pick<CommandOptions, 'confirm'>): boolean { return !o.confirm; }

export function normalizeOptions(o: unknown): CommandOptions {
  const x = (o ?? {}) as Record<string, unknown>;
  return { confirm: x.confirm === true, schedulable: x.schedulable === true };
}

export interface CommandRow {
  id: string;
  scopeType: ScopeType;
  chatId: string;
  ownerUnionId: string;
  name: string;
  description: string;
  params: ParamDef[];
  script: Script;
  /** Set by the submitter, approved together with the code (D30). */
  options: CommandOptions;
  status: CommandStatus;
  specHash: string;
  createdAt: number;
  /** true = usable in every chat Amber is in (promoted by an admin); false = only where it was created. */
  global: boolean;
  /** The command's line in its chat (#4): its versions share it, and so do its secrets and configuration.
   *  A submitted command's line is its name; a Store installation gets its own, so several people can install
   *  the same app in one chat without sharing anything. */
  line: string;
  /** Went live without review, for its creator's own use (self-use): only its creator may run it, and it cannot be
   *  shared (global, copy, reassign) until a reviewed version replaces it. */
  selfApproved: boolean;
  /** 开发版 (status 'dev'): claimed and trial-run, not live; its creator alone runs it, by hand. Set since then; a
   *  version submitted for review from there (status 'pending') keeps it, and comes back to 'dev' when rejected. */
  devAt?: number;
  /** Its number among its creator's 开发版s of this app, kept after it was published, replaced or dropped. */
  devNo?: number;
  /** A 开发版 that passed review and waits to be published (with a page, or on its own). */
  approved?: boolean;
  /** Submitted for review through a page: once approved it waits for the page instead of going live alone. */
  hold?: boolean;
  /** When and how it last went live (absent for versions from before this was recorded). */
  liveAt?: number; liveHow?: LiveHow;
}
export type LiveHow = 'review' | 'self' | 'rollback';

export function computeSpecHash(c: Pick<CommandRow, 'name' | 'params' | 'script' | 'options'>): string {
  const canonical = JSON.stringify({ name: c.name, params: c.params, script: c.script, options: c.options });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Something that happened in Amber (src/triggers.ts lists the types); data holds who and what, never run output. */
export interface EventRow { id: number; type: string; at: number; data: Record<string, unknown> }
export type TriggerStatus = 'pending' | 'active' | 'paused';
/** Where a trigger's notice goes: the owner's private chat, or a chat (optionally a thread), @-ing bots or people there. */
export type TriggerAction = { kind: 'notify'; to: 'me' } | { kind: 'notify'; to: 'chat'; chatId: string; chatName?: string; rootId?: string; mentions: { openId: string; name: string }[] };
export interface TriggerRow {
  id: string; ownerUnionId: string; ownerOpenId: string | null; name: string; eventType: string;
  filter: { app?: string; chatId?: string }; action: TriggerAction; status: TriggerStatus; pauseReason: string | null;
  createdAt: number; confirmMessageId: string | null; requestedBy: string | null;
}
export interface DeliveryRow { triggerId: string; eventId: number; status: 'pending' | 'done' | 'failed' | 'skipped'; attempts: number; nextAt: number; error: string | null; at: number; doneAt: number | null }

export type ExecutorStatus = 'pending' | 'approved' | 'rejected' | 'revoked';
/** An environment on an executor: the directory {WORKDIR} stands for, and the Python to use there. */
export interface ExecutorEnv {
  workdir: string; interpreter?: string;
  /** What scripts in this environment may access (D51). Absent = {WORKDIR} read-write. */
  access?: { readOnly?: string[]; readWrite?: string[]; deny?: string[] };
  /** Extra environment variables for scripts, e.g. LARKSUITE_CLI_CONFIG_DIR for a bot's lark-cli identity. */
  vars?: Record<string, string>;
  /** Hosts scripts may reach through the local proxy (no direct network). "*.a.com" = any subdomain; ":port" (default 443). */
  allowHosts?: string[];
  /** Where the definition came from, e.g. "botmux:cli_xxx". Shown to admins. */
  source?: string;
  /** HOME is the user's real home (as in the bot's own sessions) instead of the run dir. */
  realHome?: boolean;
  /** The definition file this environment follows (D53): once approved, changes to its paths, variables or
   *  Python take effect without a new approval (admins are notified and can revoke). */
  follow?: string;
}
/** An app a page may call, fixed when the owner confirms: a global app by name, or the owner's own by chat + line. */
export interface PageApp { name: string; commandId: string; chatId: string; line: string; global: boolean }
/** members = chosen people in the page's group (must still be in it); people = chosen people anywhere in the company. */
export type MessageKind = 'page_removed';
/** `title`: what the page was called then. */
export interface MessageRow { id: number; kind: MessageKind; pageId: string; title: string; actor: string; at: number; read: boolean }
export type PageAccess = 'owner' | 'group' | 'members' | 'people';
export interface PageRow {
  id: string; name: string; chatId: string; chatType: ScopeType; ownerUnionId: string; ownerOpenId: string | null;
  access: PageAccess; members: string[];
  /** With access 'members': those of them who were let in by a request, and need not be in the group. */
  direct: string[];
  apps: PageApp[]; version: number; status: 'pending' | 'active' | 'deleted';
  /** An upload waiting for the owner's confirmation (new page, or the apps it calls changed). */
  pending: PagePending | null;
  /** 开发版: an upload to a page other people use, seen by its owner only until they publish it. */
  dev: PageDev | null;
  /** Every 开发版 saved lately, the latest first; `dev` is one of them, or null once published. */
  devs: PageDev[];
  /** Versions that have been live (the current one included), the latest to go live first. */
  history: PageVersion[];
  /** What happens to the page once apps it uses pass review. */
  release: PageRelease | null;
  /** Set on the website: a display name that wins over amber.json's title (null = that one), and a description. */
  title: string | null; description: string;
  /** Titles its owner changed on the open page: the title in the files (with `|2` for the second one of the same text) -> shown. */
  cardTitles: Record<string, string>;
  /** Cards its owner changed places of: where a card stands in the page's document -> the card shown there (page-sdk.js). */
  places: Record<string, string>;
  createdAt: number; updatedAt: number;
}
/** `version`: publish that 开发版 (or, without one, the page as it is) together with `commands`; `access`: share the page.
 *  Checked again when it is carried out (pages.ts releaseOf). */
export interface PageRelease { version?: number; access?: PageAccess; members?: string[]; commands: string[]; by: string; openId?: string; at: number }
/** `held`: no card of its own. It is on the claim cards of the apps it calls that are not claimed yet, and goes live with
 *  them; `ok` = the owner has claimed one of them from a card that showed this upload. */
export interface PagePending { version: number; apps: string[]; embeds?: string[]; requestedBy: string; machine: string; messageId?: string | null; at: number;
  files?: number; bytes?: number; imageKey?: string; held?: boolean; ok?: { openId?: string } }
/** Versions one can go back to (pages and apps, newest first): those that went live in the last 30 days, and at least the latest 10. */
export function keptVersions<T>(list: T[], at: (v: T) => number, now = Date.now()): T[] {
  return list.filter((v, i) => i < 10 || (i < MAX_KEPT_VERSIONS && at(v) > now - KEEP_VERSIONS_MS));
}
export const KEEP_VERSIONS_MS = 30 * 86400_000;
/** …and never more than this: each version of a page keeps its files. */
export const MAX_KEPT_VERSIONS = 100;

/** A 开发版 from before they were numbered is the first. */
function pageDevs(r: Record<string, unknown>): { dev: PageDev | null; devs: PageDev[] } {
  const one = r.dev_json ? JSON.parse(String(r.dev_json)) as PageDev : null, devs = r.devs_json ? JSON.parse(String(r.devs_json)) as PageDev[] : [];
  const dev = one && { ...one, n: one.n ?? 1 };
  return { dev, devs: dev && !devs.length ? [dev] : devs };
}
/** `n` = its number among the page's 开发版s (`version` numbers its files, as for any upload). */
export interface PageDev { n: number; version: number; apps: string[]; requestedBy: string; machine: string; at: number; hash?: string }
/** `apps` is what the owner confirmed for that version; `by` null = an agent's content-only update; `requestedBy` = the
 *  agent that uploaded it (not known for pages from before versions were kept). */
export interface PageVersion { version: number; apps: PageApp[]; at: number; by: string | null; how: 'publish' | 'update' | 'rollback'; requestedBy?: string; hash?: string }

/** Usage of one page app: calls through it (runs) and opens of it. */
export interface PageUsage { calls: number; ok: number; failed: number; callers: number; lastCallAt: number | null; opens: number; openers: number; lastOpenAt: number | null }

export interface ExecutorRow {
  id: string; name: string; fingerprint: string; signPub: string; boxPub: string; envs: Record<string, ExecutorEnv>;
  machine: string; version: string; status: ExecutorStatus; createdAt: number; decidedBy: string | null; decidedAt: number | null; lastSeen: number | null;
}

export interface RunRow {
  id: string; commandId: string; channel: string; callerUnionId: string; chatId: string; args: Record<string, string>;
  status: string; result: string | null; error: string | null; startedAt: number; finishedAt: number | null;
}

export interface AppRow {
  id: string; name: string; description: string;
  /** The original's creator: may delist it; their new versions become the app's new versions (phase 2). */
  maintainerUnionId: string;
  /** The original command (chat + line) the app was listed from. */
  originChatId: string; originLine: string;
  status: 'listed' | 'delisted';
  createdAt: number; updatedAt: number;
}

export interface ListingRow {
  id: string; commandId: string; specHash: string; requestedBy: string;
  status: 'pending' | 'approved' | 'rejected' | 'canceled';
  approvalInstance: string | null; docUrl: string | null; docId: string | null;
  /** Card review (no Feishu approval configured): reviewers who approved so far. */
  approvedBy: string[];
  reason: string | null; createdAt: number;
}

export type RequestKind = 'run' | 'schedule' | 'schedule_resume' | 'schedule_delete' | 'retire' | 'scope_global' | 'scope_local' | 'reassign' | 'clone' | 'secret_read' | 'agent_read';
export type RequestStatus = 'awaiting' | 'running' | 'done' | 'failed' | 'canceled' | 'expired';
export interface RequestRow {
  id: string; kind: RequestKind; commandId: string | null; specHash: string | null; chatId: string; chatType: ScopeType;
  /** Only this person may click (union_id); null = anyone in the chat. */
  targetUnionId: string | null;
  args: Record<string, string>; rule: unknown | null; scheduleId: string | null;
  requestedBy: string; replyTo: string | null; inThread: boolean; messageId: string | null; status: RequestStatus;
  runId: string | null; actorUnionId: string | null; error: string | null; createdAt: number; finishedAt: number | null;
  /** The API caller (machine name) that made it; unset for requests Amber made itself. */
  machine?: string | null;
}

/** Something in the recycle bin (trash.ts): `by` put it there; `data` is what coming back needs. */
export interface TrashRow {
  kind: 'app' | 'page'; id: string; name: string; chatId: string; chatType: ScopeType; ownerUnionId: string; by: string; at: number;
  data: { config?: { name: string; value: string; setBy: string }[]; folder?: string; center?: string; dev?: PageDev | null; history?: PageRow['history'] };
}
export type ScheduleStatus = 'active' | 'paused' | 'deleted';
export interface ScheduleRow {
  id: string; commandId: string; specHash: string; chatId: string; chatType: ScopeType; replyTo: string | null; inThread: boolean;
  creatorUnionId: string; creatorOpenId: string | null; args: Record<string, string>; rule: import('./schedule-rule.ts').Rule;
  status: ScheduleStatus; pauseReason: string | null; nextRunAt: number; lastRunId: string | null; lastRunAt: number | null;
  lastStatus: string | null; failCount: number; requestedBy: string | null; createdAt: number;
  /** Where results go: HOME (its own chat, chatId above) and/or chat_ids of other groups. null = HOME only. */
  targets: string[] | null;
}
/** In a schedule's targets: the chat the schedule lives in. */
export const HOME = 'home';

export class Store {
  db: DatabaseSync;

  /** readOnly: to look at a database without creating or changing anything in it, older ones included. */
  constructor(dataDir: string, o: { readOnly?: boolean } = {}) {
    this.db = new DatabaseSync(join(dataDir, 'amber.db'), { readOnly: !!o.readOnly });
    if (o.readOnly) return;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        owner_union_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        params_json TEXT NOT NULL,
        script_json TEXT NOT NULL,
        side_effect TEXT NOT NULL,
        status TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      DROP INDEX IF EXISTS commands_scope_name;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        channel TEXT NOT NULL,
        caller_union_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        args_json TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        result TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (
        at INTEGER NOT NULL,
        actor_union_id TEXT,
        action TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor_union_id);
      CREATE INDEX IF NOT EXISTS audit_page_open ON audit(at) WHERE action = 'page.open';
      CREATE INDEX IF NOT EXISTS audit_page_access ON audit(at) WHERE action = 'page.access';
    `);
    let cols = (this.db.prepare(`PRAGMA table_info(commands)`).all() as { name: string }[]).map(c => c.name);
    if (cols.includes('steps_json')) this.migrateStepsToScript();
    cols = (this.db.prepare(`PRAGMA table_info(commands)`).all() as { name: string }[]).map(c => c.name);
    if (!cols.includes('options_json')) this.migrateSideEffectToOptions();
    if (!cols.includes('global')) this.db.exec(`ALTER TABLE commands ADD COLUMN global INTEGER NOT NULL DEFAULT 0`);
    for (const [col, ddl] of [
      ['expected_claimer', 'TEXT'],      // union_id that must claim (p2p drafts), or NULL
      ['trial_by', 'TEXT'],              // union_id whose trial run succeeded on this revision
      ['claim_message_id', 'TEXT'],      // message id of the claim card
      ['origin_message_id', 'TEXT'],     // message the draft should reply to (thread placement)
      ['submitted_by', 'TEXT'],          // machine / submitter label
      ['owner_open_id', 'TEXT'],         // creator's open_id in the Amber app (for display only)
      ['approval_instance', 'TEXT'],     // Feishu approval instance code for the pending revision
      ['review_doc_url', 'TEXT'],        // wiki doc with the full code of the pending revision
      ['review_doc_id', 'TEXT'],
      ['replaces', 'TEXT'],              // id of the active command this draft is a new version of (D38)
      ['line', 'TEXT'],                  // the command's line (#4); NULL = its name
      ['app_id', 'TEXT'],                // a Store installation: the app and version it was installed from (#4)
      ['app_version', 'INTEGER'],
      ['self_approved', 'INTEGER NOT NULL DEFAULT 0'],   // live without review, for its creator only (self-use)
      ['env_proof', 'TEXT'],             // draft's HMAC proving it came from inside its environment (self-use)
      ['dev_at', 'INTEGER'], ['approved_at', 'INTEGER'], ['hold', 'INTEGER'],   // 开发版 (CommandRow)
      ['live_at', 'INTEGER'], ['live_how', 'TEXT'],
      ['dev_no', 'INTEGER'],             // its number among its creator's 开发版s of the app; kept when it is one no more
      ['submitted_for', 'TEXT'],         // union id of the person the agent submitted the draft for, if it said so
      ['env_proven', 'TEXT'],            // '1' = the executor confirmed env_proof on the latest successful trial
    ] as const) if (!cols.includes(col)) this.db.exec(`ALTER TABLE commands ADD COLUMN ${col} ${ddl}`);
    // 开发版s from before they were numbered: a replaced one still has the time it was saved.
    if (!cols.includes('dev_no')) this.db.exec(`UPDATE commands SET dev_no = x.n FROM (SELECT id i, ROW_NUMBER() OVER (PARTITION BY chat_id, COALESCE(line, name), owner_union_id ORDER BY created_at, rowid) n
      FROM commands WHERE dev_at IS NOT NULL) x WHERE commands.id = x.i`);
    // One active command per line per chat (#4; a submitted command's line is its name). A new version
    // (draft/pending) may exist next to it (D38). Store installations have lines of their own.
    this.db.exec(`DROP INDEX IF EXISTS commands_active_name;
      CREATE UNIQUE INDEX IF NOT EXISTS commands_active_line ON commands(chat_id, COALESCE(line, name)) WHERE status = 'active';`);
    // Command secrets (D48): encrypted values, keyed by the command's lineage (chat + name) so a new version keeps them.
    this.db.exec(`CREATE TABLE IF NOT EXISTS command_secrets (
      chat_id TEXT NOT NULL,
      cmd_name TEXT NOT NULL,
      name TEXT NOT NULL,
      cipher TEXT NOT NULL,
      last4 TEXT NOT NULL DEFAULT '',
      set_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, cmd_name, name)
    )`);
    // Who submitted a version for review: the account, and the name it had then (people leave, names change).
    // Taken back when the submission did not go through.
    this.db.exec(`CREATE TABLE IF NOT EXISTS submissions (
      command_id TEXT PRIMARY KEY,
      union_id TEXT NOT NULL,
      name TEXT,
      at INTEGER NOT NULL
    )`);
    // Amber Store (#4): listed apps, their versions (each one an approved command spec), and listing requests.
    this.db.exec(`CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      maintainer_union_id TEXT NOT NULL,
      origin_chat_id TEXT NOT NULL,
      origin_line TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS app_versions (
      app_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      command_id TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      doc_url TEXT,
      listed_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, version)
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS app_listings (
      id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL,
      approval_instance TEXT,
      doc_url TEXT,
      doc_id TEXT,
      approved_by TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    )`);
    // Configuration items (#3): plain values, keyed like secrets by the command's lineage (chat + name).
    this.db.exec(`CREATE TABLE IF NOT EXISTS command_config (
      chat_id TEXT NOT NULL,
      cmd_name TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      set_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, cmd_name, name)
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS reviews (
      command_id TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      reviewer_union_id TEXT NOT NULL,
      decision TEXT NOT NULL,
      reason TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (command_id, spec_hash, reviewer_union_id)
    )`);
    // Agent-initiated actions that need a person's click in Feishu (D33): run as that person,
    // create / resume / delete a schedule. The click establishes the identity, never the agent.
    this.db.exec(`CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      command_id TEXT,
      spec_hash TEXT,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      target_union_id TEXT,
      args_json TEXT NOT NULL DEFAULT '{}',
      rule_json TEXT,
      schedule_id TEXT,
      requested_by TEXT NOT NULL,
      reply_to TEXT,
      in_thread INTEGER NOT NULL DEFAULT 0,
      message_id TEXT,
      status TEXT NOT NULL,
      run_id TEXT,
      actor_union_id TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      reply_to TEXT,
      in_thread INTEGER NOT NULL DEFAULT 0,
      creator_union_id TEXT NOT NULL,
      creator_open_id TEXT,
      args_json TEXT NOT NULL,
      rule_json TEXT NOT NULL,
      status TEXT NOT NULL,
      pause_reason TEXT,
      next_run_at INTEGER NOT NULL,
      last_run_id TEXT,
      last_run_at INTEGER,
      last_status TEXT,
      fail_count INTEGER NOT NULL DEFAULT 0,
      requested_by TEXT,
      created_at INTEGER NOT NULL
    )`);
    // Website login through a chat with Amber (D34). Only hashes of tokens are stored.
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_logins (
      token_hash TEXT PRIMARY KEY,
      union_id TEXT NOT NULL,
      open_id TEXT,
      message_id TEXT,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
      session_hash TEXT PRIMARY KEY,
      union_id TEXT NOT NULL,
      open_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    )`);
    // Executors (D50): one row per key pair. Only an admin's approval lets Amber send it jobs.
    this.db.exec(`CREATE TABLE IF NOT EXISTS executors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      sign_pub TEXT NOT NULL,
      box_pub TEXT NOT NULL,
      envs_json TEXT NOT NULL,
      machine TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      decided_by TEXT,
      decided_at INTEGER,
      last_seen INTEGER
    )`);
    // Page apps: a directory of static files an agent publishes; it calls the apps bound to it (apps_json).
    this.db.exec(`CREATE TABLE IF NOT EXISTS trash (
      kind TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, chat_id TEXT NOT NULL, chat_type TEXT NOT NULL, owner_union_id TEXT NOT NULL,
      by_union_id TEXT NOT NULL, at INTEGER NOT NULL, data_json TEXT NOT NULL, PRIMARY KEY (kind, id))`);
    // Where a page or an app is filed on the website, per chat: key = page:<id> or line:<line> (folder.ts).
    this.db.exec(`CREATE TABLE IF NOT EXISTS folders (chat_id TEXT NOT NULL, key TEXT NOT NULL, folder TEXT NOT NULL, PRIMARY KEY (chat_id, key))`);
    // Folders an admin made on the website, so they show while nothing is filed in them yet.
    this.db.exec(`CREATE TABLE IF NOT EXISTS folder_dirs (chat_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (chat_id, path))`);
    // Who made it (union id): null for those made before this was kept, and for levels nobody made by hand.
    if (!(this.db.prepare('PRAGMA table_info(folder_dirs)').all() as { name: string }[]).some(c => c.name === 'created_by')) this.db.exec('ALTER TABLE folder_dirs ADD COLUMN created_by TEXT');
    this.db.exec(`CREATE TABLE IF NOT EXISTS pages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      owner_union_id TEXT NOT NULL,
      owner_open_id TEXT,
      access TEXT NOT NULL DEFAULT 'owner',
      members_json TEXT NOT NULL DEFAULT '[]',
      apps_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      pending_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    const pageCols = (this.db.prepare('PRAGMA table_info(pages)').all() as { name: string }[]).map(c => c.name);
    if (!pageCols.includes('dev_json')) this.db.exec('ALTER TABLE pages ADD COLUMN dev_json TEXT');
    if (!pageCols.includes('devs_json')) this.db.exec('ALTER TABLE pages ADD COLUMN devs_json TEXT');
    if (!pageCols.includes('history_json')) this.db.exec('ALTER TABLE pages ADD COLUMN history_json TEXT');
    if (!pageCols.includes('direct_json')) this.db.exec(`ALTER TABLE pages ADD COLUMN direct_json TEXT NOT NULL DEFAULT '[]'`);
    if (!pageCols.includes('release_json')) this.db.exec('ALTER TABLE pages ADD COLUMN release_json TEXT');
    if (!pageCols.includes('title')) this.db.exec('ALTER TABLE pages ADD COLUMN title TEXT');
    if (!pageCols.includes('description')) this.db.exec(`ALTER TABLE pages ADD COLUMN description TEXT NOT NULL DEFAULT ''`);
    if (!pageCols.includes('card_titles_json')) this.db.exec(`ALTER TABLE pages ADD COLUMN card_titles_json TEXT NOT NULL DEFAULT '{}'`);
    if (!pageCols.includes('places_json')) this.db.exec(`ALTER TABLE pages ADD COLUMN places_json TEXT NOT NULL DEFAULT '{}'`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS pages_chat_name ON pages(chat_id, name) WHERE status != 'deleted'`);
    // Requests to open pages (page-requests.ts), as they were when Amber first read them; only the approval's status changes.
    this.db.exec(`CREATE TABLE IF NOT EXISTS page_requests (
      instance TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      data_json TEXT NOT NULL,
      commented_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    // What came of it, and whether anything is left to do once the approval has ended.
    const pageReqCols = (this.db.prepare('PRAGMA table_info(page_requests)').all() as { name: string }[]).map(c => c.name);
    if (!pageReqCols.includes('progress_json')) this.db.exec('ALTER TABLE page_requests ADD COLUMN progress_json TEXT');
    if (!pageReqCols.includes('done')) this.db.exec('ALTER TABLE page_requests ADD COLUMN done INTEGER NOT NULL DEFAULT 1');
    // What apps from before a service asked for `requires` need, filled in by an operator (late-declarations.ts).
    this.db.exec(`CREATE TABLE IF NOT EXISTS late_declarations (
      command_id TEXT NOT NULL,
      service TEXT NOT NULL,
      spec_hash TEXT NOT NULL,
      requires_json TEXT NOT NULL,
      confirmed_by TEXT NOT NULL,
      batch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (command_id, service)
    )`);
    // The website's message box: what happened to someone without their doing, e.g. taken off a page.
    this.db.exec(`CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      union_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      page_id TEXT NOT NULL,
      title TEXT NOT NULL,
      actor TEXT NOT NULL,
      at INTEGER NOT NULL,
      read_at INTEGER
    )`);
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_of ON messages(union_id, id)');
    // Triggers: events are written first, then each matching trigger gets a delivery that is retried until done.
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS triggers (
      id TEXT PRIMARY KEY,
      owner_union_id TEXT NOT NULL,
      owner_open_id TEXT,
      name TEXT NOT NULL,
      event_type TEXT NOT NULL,
      filter_json TEXT NOT NULL,
      action_json TEXT NOT NULL,
      status TEXT NOT NULL,
      pause_reason TEXT,
      created_at INTEGER NOT NULL,
      confirm_message_id TEXT,
      requested_by TEXT
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS trigger_deliveries (
      trigger_id TEXT NOT NULL,
      event_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      error TEXT,
      at INTEGER NOT NULL,
      done_at INTEGER,
      PRIMARY KEY (trigger_id, event_id)
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS trigger_deliveries_due ON trigger_deliveries(status, next_at)`);
    // Feishu user identity (D54): one authorization per person; only the refresh token, encrypted (src/lark-user.ts).
    // refresh_cipher '' = dead (Feishu rejected it): the row stays for the once-a-day reminder.
    this.db.exec(`CREATE TABLE IF NOT EXISTS lark_user_auth (
      union_id TEXT PRIMARY KEY,
      open_id TEXT,
      scopes TEXT NOT NULL,
      refresh_cipher TEXT NOT NULL,
      refresh_expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      reminded_at INTEGER
    )`);
    if (!(this.db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).some(c => c.name === 'targets_json')) this.db.exec('ALTER TABLE schedules ADD COLUMN targets_json TEXT');
    const runCols = (this.db.prepare(`PRAGMA table_info(runs)`).all() as { name: string }[]).map(c => c.name);
    if (!runCols.includes('schedule_id')) this.db.exec('ALTER TABLE runs ADD COLUMN schedule_id TEXT');
    // Which page app a run came from (channel 'page'). Runs from before the column: matched once to their page.call
    // record (same person and app, started within 10 seconds after it).
    if (!runCols.includes('page_id')) {
      this.db.exec('ALTER TABLE runs ADD COLUMN page_id TEXT');
      this.db.exec(`UPDATE runs SET page_id = (
        SELECT json_extract(a.detail, '$.id') FROM audit a
        WHERE a.action = 'page.call' AND a.actor_union_id = runs.caller_union_id AND json_extract(a.detail, '$.commandId') = runs.command_id
          AND runs.started_at BETWEEN a.at AND a.at + 10000
        ORDER BY a.at DESC LIMIT 1)
      WHERE channel = 'page'`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS runs_page ON runs(page_id, started_at)');
    this.db.exec('CREATE INDEX IF NOT EXISTS runs_schedule ON runs(schedule_id, started_at)');
    // Where a login link lands (a page app it was sent for); fixed server side, never taken from the URL.
    const loginCols = (this.db.prepare(`PRAGMA table_info(web_logins)`).all() as { name: string }[]).map(c => c.name);
    if (!loginCols.includes('next')) this.db.exec('ALTER TABLE web_logins ADD COLUMN next TEXT');
    // Which API caller made a request: status lookups through an API link only see their own (api-link.ts).
    const reqCols = (this.db.prepare(`PRAGMA table_info(requests)`).all() as { name: string }[]).map(c => c.name);
    if (!reqCols.includes('machine')) this.db.exec('ALTER TABLE requests ADD COLUMN machine TEXT');
  }

  /** D28: commands used to hold a list of steps. One-step commands become a single script (same code,
   *  new representation, so the spec hash is recomputed and audited); anything else is retired. */
  private migrateStepsToScript(): void {
    this.db.exec('ALTER TABLE commands RENAME COLUMN steps_json TO script_json');
    const rows = this.db.prepare('SELECT id, name, params_json, script_json, side_effect, status, spec_hash FROM commands').all() as Record<string, string>[];
    for (const r of rows) {
      const v = JSON.parse(r.script_json);
      if (!Array.isArray(v)) continue;
      const one = v.length === 1 && v[0] && typeof v[0].code === 'string' ? v[0] : null;
      if (!one) {
        this.db.prepare('UPDATE commands SET script_json = ?, status = ? WHERE id = ?').run(JSON.stringify({ kind: 'script', lang: 'python', code: '# 已停用：多步骤应用不再支持' }), r.status === 'retired' || r.status === 'rejected' ? r.status : 'retired', r.id);
        continue;
      }
      const script = { ...one };
      const hash = computeSpecHash({ name: r.name, params: JSON.parse(r.params_json), script, options: { confirm: r.side_effect === 'write', schedulable: false } });
      this.db.prepare('UPDATE commands SET script_json = ?, spec_hash = ? WHERE id = ?').run(JSON.stringify(script), hash, r.id);
      this.db.prepare('INSERT INTO audit (at, actor_union_id, action, detail) VALUES (?,?,?,?)').run(Date.now(), null, 'migrate.single_script', JSON.stringify({ id: r.id, oldSpec: r.spec_hash, newSpec: hash }));
    }
  }

  /** D30: the read/write declaration becomes two plain options. A former "write" command keeps the
   *  extra confirmation (confirm = true); nothing is schedulable until reviewed again. */
  private migrateSideEffectToOptions(): void {
    this.db.exec('ALTER TABLE commands ADD COLUMN options_json TEXT');
    const rows = this.db.prepare('SELECT id, name, params_json, script_json, side_effect, spec_hash FROM commands').all() as Record<string, string>[];
    for (const r of rows) {
      const options = { confirm: r.side_effect === 'write', schedulable: false };
      let hash = r.spec_hash;
      try {
        hash = computeSpecHash({ name: r.name, params: JSON.parse(r.params_json), script: JSON.parse(r.script_json), options });
      } catch { /* unreadable legacy row: keep as is */ }
      this.db.prepare('UPDATE commands SET options_json = ?, spec_hash = ? WHERE id = ?').run(JSON.stringify(options), hash, r.id);
      this.db.prepare('INSERT INTO audit (at, actor_union_id, action, detail) VALUES (?,?,?,?)').run(Date.now(), null, 'migrate.options', JSON.stringify({ id: r.id, oldSpec: r.spec_hash, newSpec: hash, options }));
    }
  }

  private toRow(r: Record<string, unknown>): CommandRow {
    return {
      id: String(r.id),
      scopeType: r.scope_type as ScopeType,
      chatId: String(r.chat_id),
      ownerUnionId: String(r.owner_union_id),
      name: String(r.name),
      description: String(r.description ?? ''),
      params: JSON.parse(String(r.params_json)),
      script: JSON.parse(String(r.script_json)),
      options: normalizeOptions(r.options_json ? JSON.parse(String(r.options_json)) : { confirm: r.side_effect === 'write' }),
      status: r.status as CommandStatus,
      specHash: String(r.spec_hash),
      createdAt: Number(r.created_at),
      global: Number(r.global ?? 0) === 1,
      line: r.line ? String(r.line) : String(r.name),
      selfApproved: Number(r.self_approved ?? 0) === 1,
      ...(r.dev_at ? { devAt: Number(r.dev_at) } : {}), ...(r.approved_at ? { approved: true } : {}), ...(r.hold ? { hold: true } : {}), ...(r.dev_no ? { devNo: Number(r.dev_no) } : {}),
      ...(r.live_at ? { liveAt: Number(r.live_at), liveHow: r.live_how as LiveHow } : {}),
    };
  }

  /** Saves a claimed version as its creator's 开发版: the next number, or `no` for one they go back to. */
  setDev(id: string, no?: number): void {
    this.db.prepare(`UPDATE commands SET status = 'dev', dev_at = ?, approved_at = NULL, hold = NULL,
      dev_no = COALESCE(dev_no, ?, (SELECT COALESCE(MAX(o.dev_no), 0) + 1 FROM commands o WHERE o.chat_id = commands.chat_id AND COALESCE(o.line, o.name) = COALESCE(commands.line, commands.name) AND o.owner_union_id = commands.owner_union_id))
      WHERE id = ?`).run(Date.now(), no ?? null, id);
  }
  /** Passed review, but waits to be published. */
  setApproved(id: string): void { this.db.prepare(`UPDATE commands SET status = 'dev', approved_at = ?, hold = NULL WHERE id = ?`).run(Date.now(), id); }
  setHold(id: string, v: boolean): void { this.db.prepare('UPDATE commands SET hold = ? WHERE id = ?').run(v ? 1 : null, id); }
  setLive(id: string, how: LiveHow): void { this.db.prepare(`UPDATE commands SET status = 'active', live_at = ?, live_how = ?, dev_at = NULL, approved_at = NULL, hold = NULL WHERE id = ?`).run(Date.now(), how, id); }
  /** One person's 开发版s (those under review included), oldest first. */
  devVersions(owner: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE owner_union_id = ? AND (status = 'dev' OR (status = 'pending' AND dev_at IS NOT NULL)) ORDER BY created_at, rowid`).all(owner) as Record<string, unknown>[]).map(r => this.toRow(r));
  }
  /** The app changed hands or went offline: nobody keeps running its 开发版 (one under review only loses that). */
  dropDevs(chatId: string, line: string): string[] {
    const ids = (this.db.prepare(`SELECT id FROM commands WHERE chat_id = ? AND COALESCE(line, name) = ? AND (status = 'dev' OR (status = 'pending' AND dev_at IS NOT NULL))`).all(chatId, line) as { id: string }[]).map(r => r.id);
    for (const id of ids) this.db.prepare(`UPDATE commands SET status = CASE status WHEN 'dev' THEN 'rejected' ELSE status END, dev_at = NULL, approved_at = NULL, hold = NULL WHERE id = ?`).run(id);
    return ids;
  }

  insertCommand(c: Omit<CommandRow, 'id' | 'specHash' | 'createdAt' | 'global' | 'line' | 'selfApproved'> & { line?: string }): CommandRow {
    c = { ...c, options: normalizeOptions(c.options) };
    const row: CommandRow = { ...c, id: randomUUID().slice(0, 8), specHash: computeSpecHash(c), createdAt: Date.now(), global: false, line: c.line ?? c.name, selfApproved: false };
    this.db.prepare(`INSERT INTO commands (id, scope_type, chat_id, owner_union_id, name, description, params_json, script_json, side_effect, status, spec_hash, created_at, line)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.scopeType, row.chatId, row.ownerUnionId, row.name, row.description,
      JSON.stringify(row.params), JSON.stringify(row.script), 'n/a', row.status, row.specHash, row.createdAt, row.line === row.name ? null : row.line);
    this.db.prepare('UPDATE commands SET options_json = ? WHERE id = ?').run(JSON.stringify(row.options), row.id);
    return row;
  }

  getCommand(id: string): CommandRow | undefined {
    const r = this.db.prepare('SELECT * FROM commands WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.toRow(r) : undefined;
  }

  listActiveByChat(chatId: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE chat_id = ? AND status = 'active' ORDER BY name`).all(chatId) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  listActiveP2pByOwner(unionId: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE scope_type = 'p2p' AND owner_union_id = ? AND status = 'active' ORDER BY name`).all(unionId) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  /** Live (not retired/rejected) commands whose stored script fails `check` — the same validation a
   *  new draft gets. Reported at startup; runCommand refuses them anyway. */
  listInvalidScripts(check: (script: unknown) => void): { id: string; name: string; status: string; reason: 'invalid_script'; error: string }[] {
    const rows = this.db.prepare(`SELECT id, name, status, script_json FROM commands WHERE status NOT IN ('retired', 'rejected')`).all() as Record<string, string>[];
    const out: { id: string; name: string; status: string; reason: 'invalid_script'; error: string }[] = [];
    for (const r of rows) {
      try { check(JSON.parse(r.script_json)); } catch (e) { out.push({ id: r.id, name: r.name, status: r.status, reason: 'invalid_script', error: (e as Error).message }); }
    }
    return out;
  }

  listAllActive(): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE status = 'active'`).all() as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  listActiveGlobal(): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE global = 1 AND status = 'active' ORDER BY name`).all() as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  setSelfApproved(id: string, v: boolean): void {
    this.db.prepare('UPDATE commands SET self_approved = ? WHERE id = ?').run(v ? 1 : 0, id);
  }

  setGlobal(id: string, global: boolean): void {
    this.db.prepare('UPDATE commands SET global = ? WHERE id = ?').run(global ? 1 : 0, id);
  }

  listAll(): CommandRow[] {
    return (this.db.prepare('SELECT * FROM commands ORDER BY created_at').all() as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  getMeta(id: string): { expectedClaimer?: string; submittedFor?: string; trialBy?: string; claimMessageId?: string; originMessageId?: string; ownerOpenId?: string; submittedBy?: string; replaces?: string; envProof?: string; envProven?: string } {
    const r = this.db.prepare('SELECT expected_claimer, trial_by, claim_message_id, origin_message_id, owner_open_id, submitted_by, replaces, env_proof, env_proven, submitted_for FROM commands WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return {
      envProof: (r?.env_proof as string) || undefined,
      envProven: (r?.env_proven as string) || undefined,
      replaces: (r?.replaces as string) || undefined,
      expectedClaimer: (r?.expected_claimer as string) || undefined,
      submittedFor: (r?.submitted_for as string) || undefined,
      trialBy: (r?.trial_by as string) || undefined,
      claimMessageId: (r?.claim_message_id as string) || undefined,
      originMessageId: (r?.origin_message_id as string) || undefined,
      ownerOpenId: (r?.owner_open_id as string) || undefined,
      submittedBy: (r?.submitted_by as string) || undefined,
    };
  }

  setMeta(id: string, m: { expectedClaimer?: string | null; submittedFor?: string | null; trialBy?: string | null; claimMessageId?: string | null; originMessageId?: string | null; submittedBy?: string | null; ownerUnionId?: string; ownerOpenId?: string | null; replaces?: string | null; envProof?: string | null; envProven?: string | null }): void {
    const map: Record<string, string> = { envProof: 'env_proof', envProven: 'env_proven', replaces: 'replaces', expectedClaimer: 'expected_claimer', submittedFor: 'submitted_for', trialBy: 'trial_by', claimMessageId: 'claim_message_id', originMessageId: 'origin_message_id', submittedBy: 'submitted_by', ownerUnionId: 'owner_union_id', ownerOpenId: 'owner_open_id' };
    for (const [k, v] of Object.entries(m)) {
      if (v === undefined) continue;
      this.db.prepare(`UPDATE commands SET ${map[k]} = ? WHERE id = ?`).run(v, id);
    }
  }

  setReview(id: string, r: { instance?: string | null; docUrl?: string | null; docId?: string | null }): void {
    if (r.instance !== undefined) this.db.prepare('UPDATE commands SET approval_instance = ? WHERE id = ?').run(r.instance, id);
    if (r.docUrl !== undefined) this.db.prepare('UPDATE commands SET review_doc_url = ? WHERE id = ?').run(r.docUrl, id);
    if (r.docId !== undefined) this.db.prepare('UPDATE commands SET review_doc_id = ? WHERE id = ?').run(r.docId, id);
  }

  getReview(id: string): { instance?: string; docUrl?: string; docId?: string } {
    const r = this.db.prepare('SELECT approval_instance, review_doc_url, review_doc_id FROM commands WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return { instance: (r?.approval_instance as string) || undefined, docUrl: (r?.review_doc_url as string) || undefined, docId: (r?.review_doc_id as string) || undefined };
  }

  pendingApprovalInstances(): string[] {
    return (this.db.prepare(`SELECT approval_instance FROM commands WHERE status = 'pending' AND approval_instance IS NOT NULL`).all() as { approval_instance: string }[]).map(r => r.approval_instance);
  }

  commandByApprovalInstance(instance: string): string | undefined {
    const r = this.db.prepare('SELECT id FROM commands WHERE approval_instance = ?').get(instance) as { id?: string } | undefined;
    return r?.id;
  }

  /** All of it or nothing. Not to be nested. */
  atomically<T>(f: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = f(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
  }

  /** `by`: the account; null takes the submission back. */
  setSubmission(commandId: string, by: string | null): void {
    if (!by) this.db.prepare('DELETE FROM submissions WHERE command_id = ?').run(commandId);
    else this.db.prepare('INSERT OR REPLACE INTO submissions (command_id, union_id, at) VALUES (?,?,?)').run(commandId, by, Date.now());
  }

  nameSubmission(commandId: string, name: string): void {
    this.db.prepare('UPDATE submissions SET name = ? WHERE command_id = ?').run(name, commandId);
  }

  getSubmission(commandId: string): { unionId: string; name: string | null; at: number } | undefined {
    const r = this.db.prepare('SELECT * FROM submissions WHERE command_id = ?').get(commandId) as { union_id: string; name: string | null; at: number } | undefined;
    return r && { unionId: r.union_id, name: r.name, at: Number(r.at) };
  }

  lastTrialResult(commandId: string): string | undefined {
    const r = this.db.prepare(`SELECT result FROM runs WHERE command_id = ? AND channel LIKE '%.trial' AND status = 'ok' ORDER BY started_at DESC LIMIT 1`).get(commandId) as { result?: string } | undefined;
    return r?.result ?? undefined;
  }

  recentDraftsFor(claimer: string, windowMs: number): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM commands WHERE expected_claimer = ? AND created_at > ?`).get(claimer, Date.now() - windowMs) as { n: number };
    return Number(r.n);
  }

  /** A draft or a revision under review with this name (only one version may be in progress at a time). */
  nameInProgress(chatId: string, line: string, except: string[] = []): boolean {
    return (this.db.prepare(`SELECT id FROM commands WHERE chat_id = ? AND COALESCE(line, name) = ? AND status IN ('pending','draft')`).all(chatId, line) as { id: string }[]).some(r => !except.includes(r.id));
  }

  /** Whether any version (a 开发版 included) holds this line: it is not free for another app, and its settings stay. */
  lineTaken(chatId: string, line: string, except: string[] = []): boolean {
    return (this.db.prepare(`SELECT id FROM commands WHERE chat_id = ? AND COALESCE(line, name) = ? AND status IN ('pending','draft','dev','active')`).all(chatId, line) as { id: string }[]).some(r => !except.includes(r.id));
  }

  /** A draft or a revision under review with this name here, whatever its line. */
  nameDraftInProgress(chatId: string, name: string, except: string[] = []): boolean {
    return (this.db.prepare(`SELECT id FROM commands WHERE chat_id = ? AND name = ? AND status IN ('pending','draft')`).all(chatId, name) as { id: string }[]).some(r => !except.includes(r.id));
  }

  /** Unclaimed drafts with this name here that only this person may claim (p2p drafts). */
  draftsForClaimer(chatId: string, name: string, claimer: string): string[] {
    return (this.db.prepare(`SELECT id FROM commands WHERE chat_id = ? AND name = ? AND status = 'draft' AND expected_claimer = ?`).all(chatId, name, claimer) as { id: string }[]).map(r => r.id);
  }

  /** Drafts of this name here that an agent submitted for this person, not claimed yet. */
  draftsFor(chatId: string, name: string, person: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE chat_id = ? AND name = ? AND status = 'draft' AND submitted_for = ?`).all(chatId, name, person) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  /** Whether a version of this name of theirs is under review here. */
  inReview(chatId: string, name: string, owner: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM commands WHERE chat_id = ? AND name = ? AND status = 'pending' AND owner_union_id = ?`).get(chatId, name, owner);
  }

  /** Draft → rejected, only if nobody has claimed it meanwhile. */
  supersedeDraft(id: string): boolean {
    return this.db.prepare(`UPDATE commands SET status = 'rejected' WHERE id = ? AND status = 'draft'`).run(id).changes > 0;
  }

  /** Undo supersedeDraft when the replacement could not be delivered. */
  restoreDraft(id: string): void {
    this.db.prepare(`UPDATE commands SET status = 'draft' WHERE id = ? AND status = 'rejected'`).run(id);
  }

  /** Active apps in a chat with this name, whatever their line (several people may each have one). */
  activeByChatName(chatId: string, name: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE chat_id = ? AND name = ? AND status = 'active' ORDER BY created_at`).all(chatId, name) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  /** The active version of a line in a chat. For a submitted command the line is its name, so this is also
   *  "the active command with this name" — never a Store installation, which has a line of its own. */
  /** Every version under one name in a chat, whatever its status. */
  commandsInChatNamed(chatId: string, line: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE chat_id = ? AND COALESCE(line, name) = ?`).all(chatId, line) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  activeByName(chatId: string, line: string): CommandRow | undefined {
    const r = this.db.prepare(`SELECT * FROM commands WHERE chat_id = ? AND COALESCE(line, name) = ? AND status = 'active'`).get(chatId, line) as Record<string, unknown> | undefined;
    return r ? this.toRow(r) : undefined;
  }

  /** Earlier versions: commands this one (transitively) replaced, newest first. */
  versionsOf(id: string): CommandRow[] {
    const out: CommandRow[] = [];
    let cur = this.getMeta(id).replaces;
    while (cur && out.length < 50) {
      const c = this.getCommand(cur);
      if (!c) break;
      if (c.status !== 'rejected' && c.status !== 'dev') out.push(c);   // a 开发版 that was never live is not a version
      cur = this.getMeta(cur).replaces;
    }
    return out;
  }

  recordReview(commandId: string, specHash: string, reviewer: string, decision: 'approve' | 'reject', reason: string | null): void {
    this.db.prepare(`INSERT OR REPLACE INTO reviews (command_id, spec_hash, reviewer_union_id, decision, reason, at) VALUES (?,?,?,?,?,?)`)
      .run(commandId, specHash, reviewer, decision, reason, Date.now());
  }

  clearReviews(commandId: string): void {
    this.db.prepare('DELETE FROM reviews WHERE command_id = ?').run(commandId);
    this.setReview(commandId, { instance: null, docUrl: null, docId: null });
  }

  reviewsFor(commandId: string, specHash: string): { reviewer: string; decision: string; reason: string | null }[] {
    return (this.db.prepare('SELECT reviewer_union_id, decision, reason FROM reviews WHERE command_id = ? AND spec_hash = ?').all(commandId, specHash) as Record<string, unknown>[])
      .map(r => ({ reviewer: String(r.reviewer_union_id), decision: String(r.decision), reason: (r.reason as string) ?? null }));
  }

  setStatus(id: string, status: CommandStatus): void {
    this.db.prepare('UPDATE commands SET status = ? WHERE id = ?').run(status, id);
  }

  startRun(r: { commandId: string; specHash: string; channel: string; callerUnionId: string; chatId: string; args: Record<string, string>; pageId?: string }): string {
    // Full random id: run and request ids are printed on cards, and must not be enumerable.
    const id = randomUUID();
    this.db.prepare(`INSERT INTO runs (id, command_id, spec_hash, channel, caller_union_id, chat_id, args_json, status, started_at, page_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id, r.commandId, r.specHash, r.channel, r.callerUnionId, r.chatId, JSON.stringify(r.args), 'running', Date.now(), r.pageId ?? null);
    return id;
  }

  /** Runs left 'running' by a previous process (it was stopped mid-run): mark them failed. */
  failInterruptedRuns(): string[] {
    const ids = (this.db.prepare(`SELECT id FROM runs WHERE status = 'running'`).all() as { id: string }[]).map(r => r.id);
    for (const id of ids) this.finishRun(id, 'failed', null, 'Amber 重启，执行被中断，请重新执行');
    return ids;
  }

  finishRun(id: string, status: 'ok' | 'failed', result: string | null, error: string | null): void {
    this.db.prepare('UPDATE runs SET status = ?, result = ?, error = ?, finished_at = ? WHERE id = ?').run(status, result, error, Date.now(), id);
  }

  getRun(id: string): RunRow | undefined {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id), commandId: String(r.command_id), channel: String(r.channel), callerUnionId: String(r.caller_union_id), chatId: String(r.chat_id),
      args: JSON.parse(String(r.args_json)), status: String(r.status), result: (r.result as string) ?? null, error: (r.error as string) ?? null,
      startedAt: Number(r.started_at), finishedAt: r.finished_at ? Number(r.finished_at) : null,
    };
  }

  /** Recent runs started with this person's identity (any channel). */
  runsByCaller(unionId: string, limit: number): (RunRow & { commandName: string; scheduleId: string | null })[] {
    return (this.db.prepare(`SELECT r.*, c.name AS command_name FROM runs r LEFT JOIN commands c ON c.id = r.command_id WHERE r.caller_union_id = ? ORDER BY r.started_at DESC LIMIT ?`).all(unionId, limit) as Record<string, unknown>[])
      .map(r => ({ ...this.getRun(String(r.id))!, commandName: String(r.command_name ?? r.command_id), scheduleId: (r.schedule_id as string) ?? null }));
  }

  /** A person's latest finished run of any of these versions, started by themselves or by their schedule (not by a page or an agent). */
  lastRunOf(unionId: string, commandIds: string[]): RunRow | undefined {
    const r = this.db.prepare(`SELECT id FROM runs WHERE caller_union_id = ? AND command_id IN (${commandIds.map(() => '?').join(',')}) AND channel IN ('web','bot','schedule') AND status IN ('ok','failed') ORDER BY started_at DESC LIMIT 1`).get(unionId, ...commandIds) as { id: string } | undefined;
    return r && this.getRun(r.id);
  }

  setRunSchedule(runId: string, scheduleId: string): void {
    this.db.prepare('UPDATE runs SET schedule_id = ? WHERE id = ?').run(scheduleId, runId);
  }

  /** The runs of a schedule, newest first, one page of them; `status` '' for all. What a run gave is not in it. */
  scheduleRuns(scheduleId: string, status: string, limit: number, offset: number): { id: string; status: string; error: string | null; startedAt: number; elapsedMs: number | null }[] {
    return (this.db.prepare(`SELECT id, status, error, started_at, finished_at FROM runs WHERE schedule_id = ? AND (? = '' OR status = ?) ORDER BY started_at DESC, id LIMIT ? OFFSET ?`).all(scheduleId, status, status, limit, offset) as Record<string, unknown>[])
      .map(r => ({ id: String(r.id), status: String(r.status), error: (r.error as string) ?? null, startedAt: Number(r.started_at), elapsedMs: r.finished_at == null ? null : Number(r.finished_at) - Number(r.started_at) }));
  }
  scheduleUsage(scheduleId: string): { runs: number; ok: number; failed: number; avgMs: number | null; lastAt: number | null } {
    const r = this.db.prepare(`SELECT COUNT(*) n, SUM(status = 'ok') ok, SUM(status = 'failed') failed, AVG(CASE WHEN status = 'ok' THEN finished_at - started_at END) ms, MAX(started_at) last FROM runs WHERE schedule_id = ?`).get(scheduleId) as Record<string, unknown>;
    return { runs: Number(r.n), ok: Number(r.ok ?? 0), failed: Number(r.failed ?? 0), avgMs: r.ms == null ? null : Math.round(Number(r.ms)), lastAt: r.last == null ? null : Number(r.last) };
  }

  // ---------- requests (D33)

  insertRequest(r: Omit<RequestRow, 'id' | 'status' | 'createdAt' | 'messageId' | 'runId' | 'actorUnionId' | 'error' | 'finishedAt'>): RequestRow {
    const row: RequestRow = { ...r, id: randomUUID(), status: 'awaiting', createdAt: Date.now(), messageId: null, runId: null, actorUnionId: null, error: null, finishedAt: null };
    this.db.prepare(`INSERT INTO requests (id, kind, command_id, spec_hash, chat_id, chat_type, target_union_id, args_json, rule_json, schedule_id, requested_by, reply_to, in_thread, status, created_at, machine)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.kind, row.commandId, row.specHash, row.chatId, row.chatType, row.targetUnionId,
      JSON.stringify(row.args), row.rule ? JSON.stringify(row.rule) : null, row.scheduleId, row.requestedBy, row.replyTo, row.inThread ? 1 : 0, row.status, row.createdAt, row.machine ?? null);
    return row;
  }

  /** Offers of a given kind still waiting for a click. */
  awaitingOffers(kind: RequestKind, commandId: string): RequestRow[] {
    return (this.db.prepare(`SELECT id FROM requests WHERE kind = ? AND command_id = ? AND status = 'awaiting'`).all(kind, commandId) as { id: string }[]).map(r => this.getRequest(r.id)!);
  }

  /** Reassignments of a command still waiting for the new owner's click. */
  awaitingReassigns(commandId: string): RequestRow[] {
    return (this.db.prepare(`SELECT id FROM requests WHERE kind = 'reassign' AND command_id = ? AND status = 'awaiting'`).all(commandId) as { id: string }[]).map(r => this.getRequest(r.id)!);
  }

  getRequest(id: string): RequestRow | undefined {
    const r = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id), kind: r.kind as RequestKind, commandId: (r.command_id as string) ?? null, specHash: (r.spec_hash as string) ?? null,
      chatId: String(r.chat_id), chatType: r.chat_type as ScopeType, targetUnionId: (r.target_union_id as string) ?? null,
      args: JSON.parse(String(r.args_json)), rule: r.rule_json ? JSON.parse(String(r.rule_json)) : null, scheduleId: (r.schedule_id as string) ?? null,
      requestedBy: String(r.requested_by), replyTo: (r.reply_to as string) ?? null, inThread: Number(r.in_thread) === 1,
      messageId: (r.message_id as string) ?? null, status: r.status as RequestStatus, runId: (r.run_id as string) ?? null,
      actorUnionId: (r.actor_union_id as string) ?? null, error: (r.error as string) ?? null, createdAt: Number(r.created_at), finishedAt: r.finished_at ? Number(r.finished_at) : null,
      machine: (r.machine as string) ?? null,
    };
  }

  /** Moves a request from one status to another; false when someone else got there first (double click). */
  transitionRequest(id: string, from: RequestStatus, to: RequestStatus, f: { actorUnionId?: string; runId?: string; error?: string; scheduleId?: string; messageId?: string } = {}): boolean {
    const done = to !== 'awaiting' && to !== 'running';
    const r = this.db.prepare(`UPDATE requests SET status = ?, actor_union_id = COALESCE(?, actor_union_id), run_id = COALESCE(?, run_id), error = COALESCE(?, error),
      schedule_id = COALESCE(?, schedule_id), message_id = COALESCE(?, message_id), finished_at = ? WHERE id = ? AND status = ?`)
      .run(to, f.actorUnionId ?? null, f.runId ?? null, f.error ?? null, f.scheduleId ?? null, f.messageId ?? null, done ? Date.now() : null, id, from);
    return Number(r.changes) === 1;
  }

  setRequestMessage(id: string, messageId: string): void {
    this.db.prepare('UPDATE requests SET message_id = ? WHERE id = ?').run(messageId, id);
  }

  recentRequestsInChat(chatId: string, windowMs: number): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE chat_id = ? AND created_at > ?').get(chatId, Date.now() - windowMs) as { n: number };
    return Number(r.n);
  }

  // ---------- schedules (D32)

  insertSchedule(s: Omit<ScheduleRow, 'id' | 'createdAt' | 'status' | 'pauseReason' | 'lastRunId' | 'lastRunAt' | 'lastStatus' | 'failCount' | 'targets'> & { targets?: string[] | null }): ScheduleRow {
    const row: ScheduleRow = { ...s, targets: s.targets ?? null, id: randomUUID().slice(0, 8), createdAt: Date.now(), status: 'active', pauseReason: null, lastRunId: null, lastRunAt: null, lastStatus: null, failCount: 0 };
    this.db.prepare(`INSERT INTO schedules (id, command_id, spec_hash, chat_id, chat_type, reply_to, in_thread, creator_union_id, creator_open_id, args_json, rule_json, status, next_run_at, requested_by, created_at, targets_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.commandId, row.specHash, row.chatId, row.chatType, row.replyTo, row.inThread ? 1 : 0,
      row.creatorUnionId, row.creatorOpenId, JSON.stringify(row.args), JSON.stringify(row.rule), row.status, row.nextRunAt, row.requestedBy, row.createdAt, row.targets && JSON.stringify(row.targets));
    return row;
  }

  /** Where a schedule's results go from now on; null = its own chat only. */
  setScheduleTargets(id: string, targets: string[] | null): void {
    this.db.prepare('UPDATE schedules SET targets_json = ? WHERE id = ?').run(targets && JSON.stringify(targets), id);
  }

  private toSchedule(r: Record<string, unknown>): ScheduleRow {
    return {
      id: String(r.id), commandId: String(r.command_id), specHash: String(r.spec_hash), chatId: String(r.chat_id), chatType: r.chat_type as ScopeType,
      replyTo: (r.reply_to as string) ?? null, inThread: Number(r.in_thread) === 1, creatorUnionId: String(r.creator_union_id), creatorOpenId: (r.creator_open_id as string) ?? null,
      args: JSON.parse(String(r.args_json)), rule: JSON.parse(String(r.rule_json)), status: r.status as ScheduleStatus, pauseReason: (r.pause_reason as string) ?? null,
      nextRunAt: Number(r.next_run_at), lastRunId: (r.last_run_id as string) ?? null, lastRunAt: r.last_run_at ? Number(r.last_run_at) : null,
      lastStatus: (r.last_status as string) ?? null, failCount: Number(r.fail_count), requestedBy: (r.requested_by as string) ?? null, createdAt: Number(r.created_at),
      targets: r.targets_json ? JSON.parse(String(r.targets_json)) : null,
    };
  }

  getSchedule(id: string): ScheduleRow | undefined {
    const r = this.db.prepare(`SELECT * FROM schedules WHERE id = ? AND status != 'deleted'`).get(id) as Record<string, unknown> | undefined;
    return r ? this.toSchedule(r) : undefined;
  }

  schedulesInChat(chatId: string): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules WHERE chat_id = ? AND status != 'deleted' ORDER BY created_at`).all(chatId) as Record<string, unknown>[]).map(r => this.toSchedule(r));
  }

  schedulesByCreator(unionId: string): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules WHERE creator_union_id = ? AND status != 'deleted' ORDER BY created_at`).all(unionId) as Record<string, unknown>[]).map(r => this.toSchedule(r));
  }

  schedulesOfCommand(commandId: string): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules WHERE command_id = ? AND status != 'deleted' ORDER BY created_at`).all(commandId) as Record<string, unknown>[]).map(r => this.toSchedule(r));
  }

  rebindSchedule(id: string, commandId: string, specHash: string): void {
    this.db.prepare('UPDATE schedules SET command_id = ?, spec_hash = ? WHERE id = ?').run(commandId, specHash, id);
  }

  allSchedules(): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules WHERE status != 'deleted' ORDER BY created_at`).all() as Record<string, unknown>[]).map(r => this.toSchedule(r));
  }

  dueSchedules(now: number): ScheduleRow[] {
    return (this.db.prepare(`SELECT * FROM schedules WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at`).all(now) as Record<string, unknown>[]).map(r => this.toSchedule(r));
  }

  updateSchedule(id: string, f: Partial<Pick<ScheduleRow, 'status' | 'pauseReason' | 'nextRunAt' | 'lastRunId' | 'lastRunAt' | 'lastStatus' | 'failCount'>>): void {
    const map: Record<string, string> = { status: 'status', pauseReason: 'pause_reason', nextRunAt: 'next_run_at', lastRunId: 'last_run_id', lastRunAt: 'last_run_at', lastStatus: 'last_status', failCount: 'fail_count' };
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue;
      this.db.prepare(`UPDATE schedules SET ${map[k]} = ? WHERE id = ?`).run(v as string | number | null, id);
    }
  }

  // ---------- website login (D34)

  insertWebLogin(tokenHash: string, unionId: string, openId: string | null, next: string | null = null): void {
    this.db.prepare('INSERT INTO web_logins (token_hash, union_id, open_id, created_at, next) VALUES (?,?,?,?,?)').run(tokenHash, unionId, openId, Date.now(), next);
  }

  setWebLoginMessage(tokenHash: string, messageId: string): void {
    this.db.prepare('UPDATE web_logins SET message_id = ? WHERE token_hash = ?').run(messageId, tokenHash);
  }

  /** Marks a login link used; returns it only if it was unused and younger than maxAgeMs. */
  consumeWebLogin(tokenHash: string, maxAgeMs: number): { unionId: string; openId: string | null; messageId: string | null; next: string | null } | undefined {
    const r = this.db.prepare('UPDATE web_logins SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND created_at > ?').run(Date.now(), tokenHash, Date.now() - maxAgeMs);
    if (Number(r.changes) !== 1) return undefined;
    const x = this.db.prepare('SELECT union_id, open_id, message_id, next FROM web_logins WHERE token_hash = ?').get(tokenHash) as Record<string, string | null>;
    return { unionId: String(x.union_id), openId: x.open_id, messageId: x.message_id, next: x.next };
  }

  recentWebLogins(unionId: string, windowMs: number): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM web_logins WHERE union_id = ? AND created_at > ?').get(unionId, Date.now() - windowMs) as { n: number };
    return Number(r.n);
  }

  insertWebSession(sessionHash: string, unionId: string, openId: string | null, ttlMs: number): void {
    this.db.prepare('INSERT INTO web_sessions (session_hash, union_id, open_id, created_at, expires_at) VALUES (?,?,?,?,?)').run(sessionHash, unionId, openId, Date.now(), Date.now() + ttlMs);
  }

  webSession(sessionHash: string): { unionId: string; openId: string | null } | undefined {
    const x = this.db.prepare('SELECT union_id, open_id FROM web_sessions WHERE session_hash = ? AND revoked = 0 AND expires_at > ?').get(sessionHash, Date.now()) as Record<string, string | null> | undefined;
    return x ? { unionId: String(x.union_id), openId: x.open_id } : undefined;
  }

  revokeWebSession(sessionHash: string): void {
    this.db.prepare('UPDATE web_sessions SET revoked = 1 WHERE session_hash = ?').run(sessionHash);
  }

  revokeWebSessionsOf(unionId: string): number {
    return Number(this.db.prepare('UPDATE web_sessions SET revoked = 1 WHERE union_id = ? AND revoked = 0').run(unionId).changes);
  }

  /** Group chats that have active commands or schedules (candidates for "chats this person is in"). */
  /** Group chats that have or had apps (any status), for filtering the audit log. */
  groupChatsWithApps(): string[] {
    return (this.db.prepare(`SELECT DISTINCT chat_id FROM commands WHERE scope_type = 'group' ORDER BY chat_id`).all() as { chat_id: string }[]).map(r => r.chat_id);
  }

  groupChatsWithContent(): string[] {
    return (this.db.prepare(`SELECT DISTINCT chat_id FROM commands WHERE (status IN ('active','dev') OR (status = 'pending' AND dev_at IS NOT NULL)) AND scope_type = 'group'
      UNION SELECT DISTINCT chat_id FROM schedules WHERE status != 'deleted' AND chat_type = 'group'`).all() as { chat_id: string }[]).map(r => r.chat_id);
  }

  putSecret(chatId: string, cmdName: string, name: string, cipher: string, last4: string, by: string): void {
    this.db.prepare(`INSERT INTO command_secrets (chat_id, cmd_name, name, cipher, last4, set_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (chat_id, cmd_name, name) DO UPDATE SET cipher = excluded.cipher, last4 = excluded.last4, set_by = excluded.set_by, updated_at = excluded.updated_at`)
      .run(chatId, cmdName, name, cipher, last4, by, Date.now());
  }

  secretRows(chatId: string, cmdName: string): { name: string; cipher: string; last4: string; setBy: string; updatedAt: number }[] {
    return (this.db.prepare(`SELECT name, cipher, last4, set_by, updated_at FROM command_secrets WHERE chat_id = ? AND cmd_name = ? ORDER BY name`).all(chatId, cmdName) as Record<string, unknown>[])
      .map(r => ({ name: String(r.name), cipher: String(r.cipher), last4: String(r.last4), setBy: String(r.set_by), updatedAt: Number(r.updated_at) }));
  }

  deleteSecret(chatId: string, cmdName: string, name: string): boolean {
    return Number(this.db.prepare(`DELETE FROM command_secrets WHERE chat_id = ? AND cmd_name = ? AND name = ?`).run(chatId, cmdName, name).changes) > 0;
  }

  deleteSecretsOf(chatId: string, cmdName: string): number {
    return Number(this.db.prepare(`DELETE FROM command_secrets WHERE chat_id = ? AND cmd_name = ?`).run(chatId, cmdName).changes);
  }

  // ---- Amber Store (#4)

  insertApp(a: Omit<AppRow, 'createdAt' | 'updatedAt'>): AppRow {
    const now = Date.now();
    this.db.prepare(`INSERT INTO apps (id, name, description, maintainer_union_id, origin_chat_id, origin_line, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(a.id, a.name, a.description, a.maintainerUnionId, a.originChatId, a.originLine, a.status, now, now);
    return this.getApp(a.id)!;
  }

  private appRow(r: Record<string, unknown> | undefined): AppRow | undefined {
    return r ? { id: String(r.id), name: String(r.name), description: String(r.description), maintainerUnionId: String(r.maintainer_union_id), originChatId: String(r.origin_chat_id),
      originLine: String(r.origin_line), status: r.status as AppRow['status'], createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) } : undefined;
  }

  getApp(id: string): AppRow | undefined { return this.appRow(this.db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as Record<string, unknown> | undefined); }

  appByOrigin(chatId: string, line: string): AppRow | undefined {
    return this.appRow(this.db.prepare('SELECT * FROM apps WHERE origin_chat_id = ? AND origin_line = ?').get(chatId, line) as Record<string, unknown> | undefined);
  }

  listApps(status?: AppRow['status']): AppRow[] {
    return (this.db.prepare(`SELECT * FROM apps ${status ? 'WHERE status = ?' : ''} ORDER BY name`).all(...(status ? [status] : [])) as Record<string, unknown>[]).map(r => this.appRow(r)!);
  }

  setAppOrigin(id: string, chatId: string, line: string, maintainer: string): void {
    this.db.prepare('UPDATE apps SET origin_chat_id = ?, origin_line = ?, maintainer_union_id = ?, updated_at = ? WHERE id = ?').run(chatId, line, maintainer, Date.now(), id);
  }

  setAppMaintainer(id: string, maintainer: string): void { this.db.prepare('UPDATE apps SET maintainer_union_id = ?, updated_at = ? WHERE id = ?').run(maintainer, Date.now(), id); }

  setAppStatus(id: string, status: AppRow['status']): void { this.db.prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id); }

  addAppVersion(appId: string, commandId: string, specHash: string, docUrl: string | null): number {
    const v = Number((this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM app_versions WHERE app_id = ?').get(appId) as { v: number }).v) + 1;
    this.db.prepare('INSERT INTO app_versions (app_id, version, command_id, spec_hash, doc_url, listed_at) VALUES (?,?,?,?,?,?)').run(appId, v, commandId, specHash, docUrl, Date.now());
    this.db.prepare('UPDATE apps SET updated_at = ? WHERE id = ?').run(Date.now(), appId);
    return v;
  }

  appVersions(appId: string): { version: number; commandId: string; specHash: string; docUrl: string | null; listedAt: number }[] {
    return (this.db.prepare('SELECT * FROM app_versions WHERE app_id = ? ORDER BY version DESC').all(appId) as Record<string, unknown>[])
      .map(r => ({ version: Number(r.version), commandId: String(r.command_id), specHash: String(r.spec_hash), docUrl: (r.doc_url as string) ?? null, listedAt: Number(r.listed_at) }));
  }

  setInstall(commandId: string, appId: string, version: number): void { this.db.prepare('UPDATE commands SET app_id = ?, app_version = ? WHERE id = ?').run(appId, version, commandId); }

  installOf(commandId: string): { appId: string; version: number } | undefined {
    const r = this.db.prepare('SELECT app_id, app_version FROM commands WHERE id = ?').get(commandId) as Record<string, unknown> | undefined;
    return r?.app_id ? { appId: String(r.app_id), version: Number(r.app_version) } : undefined;
  }

  installsOf(appId: string): CommandRow[] {
    return (this.db.prepare(`SELECT * FROM commands WHERE app_id = ? AND status = 'active'`).all(appId) as Record<string, unknown>[]).map(r => this.toRow(r));
  }

  insertListing(l: { commandId: string; specHash: string; requestedBy: string }): ListingRow {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO app_listings (id, command_id, spec_hash, requested_by, status, created_at) VALUES (?,?,?,?, 'pending', ?)`).run(id, l.commandId, l.specHash, l.requestedBy, Date.now());
    return this.getListing(id)!;
  }

  private listingRow(r: Record<string, unknown> | undefined): ListingRow | undefined {
    return r ? { id: String(r.id), commandId: String(r.command_id), specHash: String(r.spec_hash), requestedBy: String(r.requested_by), status: r.status as ListingRow['status'],
      approvalInstance: (r.approval_instance as string) ?? null, docUrl: (r.doc_url as string) ?? null, docId: (r.doc_id as string) ?? null,
      approvedBy: JSON.parse(String(r.approved_by ?? '[]')), reason: (r.reason as string) ?? null, createdAt: Number(r.created_at) } : undefined;
  }

  getListing(id: string): ListingRow | undefined { return this.listingRow(this.db.prepare('SELECT * FROM app_listings WHERE id = ?').get(id) as Record<string, unknown> | undefined); }

  listingByInstance(instance: string): ListingRow | undefined {
    return this.listingRow(this.db.prepare('SELECT * FROM app_listings WHERE approval_instance = ?').get(instance) as Record<string, unknown> | undefined);
  }

  pendingListingFor(commandId: string): ListingRow | undefined {
    return this.listingRow(this.db.prepare(`SELECT * FROM app_listings WHERE command_id = ? AND status = 'pending'`).get(commandId) as Record<string, unknown> | undefined);
  }

  pendingListingInstances(): string[] {
    return (this.db.prepare(`SELECT approval_instance FROM app_listings WHERE status = 'pending' AND approval_instance IS NOT NULL`).all() as { approval_instance: string }[]).map(r => r.approval_instance);
  }

  updateListing(id: string, f: { approvalInstance?: string; docUrl?: string; docId?: string; approvedBy?: string[]; status?: ListingRow['status']; reason?: string | null }, onlyIfPending = true): boolean {
    const cur = this.getListing(id);
    if (!cur || (onlyIfPending && cur.status !== 'pending')) return false;
    const n = { ...cur, ...f };
    this.db.prepare(`UPDATE app_listings SET approval_instance = ?, doc_url = ?, doc_id = ?, approved_by = ?, status = ?, reason = ?, decided_at = ? WHERE id = ? AND status = ?`)
      .run(n.approvalInstance, n.docUrl, n.docId, JSON.stringify(n.approvedBy), n.status, n.reason, n.status === 'pending' ? null : Date.now(), id, cur.status);
    return true;
  }

  putConfig(chatId: string, cmdName: string, name: string, value: string, by: string): void {
    this.db.prepare(`INSERT INTO command_config (chat_id, cmd_name, name, value, set_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (chat_id, cmd_name, name) DO UPDATE SET value = excluded.value, set_by = excluded.set_by, updated_at = excluded.updated_at`)
      .run(chatId, cmdName, name, value, by, Date.now());
  }

  configRows(chatId: string, cmdName: string): { name: string; value: string; setBy: string; updatedAt: number }[] {
    return (this.db.prepare(`SELECT name, value, set_by, updated_at FROM command_config WHERE chat_id = ? AND cmd_name = ? ORDER BY name`).all(chatId, cmdName) as Record<string, unknown>[])
      .map(r => ({ name: String(r.name), value: String(r.value), setBy: String(r.set_by), updatedAt: Number(r.updated_at) }));
  }

  deleteConfig(chatId: string, cmdName: string, name: string): boolean {
    return Number(this.db.prepare(`DELETE FROM command_config WHERE chat_id = ? AND cmd_name = ? AND name = ?`).run(chatId, cmdName, name).changes) > 0;
  }

  deleteConfigOf(chatId: string, cmdName: string): number {
    return Number(this.db.prepare(`DELETE FROM command_config WHERE chat_id = ? AND cmd_name = ?`).run(chatId, cmdName).changes);
  }

  private executorRow(r: Record<string, unknown> | undefined): ExecutorRow | undefined {
    if (!r) return undefined;
    return { id: String(r.id), name: String(r.name), fingerprint: String(r.fingerprint), signPub: String(r.sign_pub), boxPub: String(r.box_pub),
      envs: JSON.parse(String(r.envs_json)), machine: String(r.machine), version: String(r.version), status: r.status as ExecutorStatus,
      createdAt: Number(r.created_at), decidedBy: r.decided_by ? String(r.decided_by) : null, decidedAt: r.decided_at ? Number(r.decided_at) : null, lastSeen: r.last_seen ? Number(r.last_seen) : null };
  }

  getExecutor(id: string): ExecutorRow | undefined { return this.executorRow(this.db.prepare('SELECT * FROM executors WHERE id = ?').get(id) as Record<string, unknown> | undefined); }

  /** The approved executor with this name, if any (at most one). */
  approvedExecutor(name: string): ExecutorRow | undefined { return this.executorRow(this.db.prepare(`SELECT * FROM executors WHERE name = ? AND status = 'approved'`).get(name) as Record<string, unknown> | undefined); }

  listExecutors(): ExecutorRow[] { return (this.db.prepare(`SELECT * FROM executors ORDER BY name, created_at`).all() as Record<string, unknown>[]).map(r => this.executorRow(r)!); }

  /** New registration, or a known key pair asking again (environments changed): back to pending. */
  putExecutor(e: Pick<ExecutorRow, 'id' | 'name' | 'fingerprint' | 'signPub' | 'boxPub' | 'envs' | 'machine' | 'version'>): void {
    this.db.prepare(`INSERT INTO executors (id, name, fingerprint, sign_pub, box_pub, envs_json, machine, version, status, created_at) VALUES (?,?,?,?,?,?,?,?, 'pending', ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, envs_json = excluded.envs_json, machine = excluded.machine, version = excluded.version, status = 'pending', decided_by = NULL, decided_at = NULL`)
      .run(e.id, e.name, e.fingerprint, e.signPub, e.boxPub, JSON.stringify(e.envs), e.machine, e.version, Date.now());
  }

  setExecutorStatus(id: string, status: ExecutorStatus, by: string | null): void {
    this.db.prepare('UPDATE executors SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, by, Date.now(), id);
  }

  /** An approved executor's environments changed within what it is allowed to follow (D53): status unchanged. */
  updateExecutorEnvs(id: string, envs: Record<string, ExecutorEnv>, machine: string, version: string): void {
    this.db.prepare('UPDATE executors SET envs_json = ?, machine = ?, version = ? WHERE id = ?').run(JSON.stringify(envs), machine, version, id);
  }

  touchExecutor(id: string): void { this.db.prepare('UPDATE executors SET last_seen = ? WHERE id = ?').run(Date.now(), id); }

  /** Site-wide settings an admin changes on the website (e.g. the card footer). Missing = default. */
  getSetting(k: string): string | undefined {
    const r = this.db.prepare('SELECT v FROM settings WHERE k = ?').get(k) as { v: string } | undefined;
    return r?.v;
  }

  /** How long each schedule's runs since then took on average: schedule id → { n, avgMs }. */
  scheduleRunTimes(since: number): Map<string, { n: number; avgMs: number }> {
    const rows = this.db.prepare('SELECT schedule_id AS id, COUNT(*) AS n, AVG(finished_at - started_at) AS ms FROM runs WHERE schedule_id IS NOT NULL AND started_at >= ? AND finished_at IS NOT NULL GROUP BY schedule_id').all(since) as { id: string; n: number; ms: number }[];
    return new Map(rows.map(r => [String(r.id), { n: Number(r.n), avgMs: Number(r.ms) }]));
  }

  // ---------- pages
  private pageRow(r: Record<string, unknown> | undefined): PageRow | undefined {
    if (!r) return undefined;
    return {
      id: String(r.id), name: String(r.name), chatId: String(r.chat_id), chatType: r.chat_type as ScopeType, ownerUnionId: String(r.owner_union_id), ownerOpenId: (r.owner_open_id as string) ?? null,
      access: r.access as PageAccess, members: JSON.parse(String(r.members_json)), direct: JSON.parse(String(r.direct_json ?? '[]')), apps: JSON.parse(String(r.apps_json)), version: Number(r.version), status: r.status as PageRow['status'],
      pending: r.pending_json ? JSON.parse(String(r.pending_json)) : null,
      ...pageDevs(r), history: r.history_json ? JSON.parse(String(r.history_json)) : [],
      release: r.release_json ? JSON.parse(String(r.release_json)) : null,
      title: (r.title as string) ?? null, description: String(r.description ?? ''), cardTitles: JSON.parse(String(r.card_titles_json ?? '{}')), places: JSON.parse(String(r.places_json ?? '{}')),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
  addTrash(t: TrashRow): void {
    this.db.prepare('INSERT OR REPLACE INTO trash (kind, id, name, chat_id, chat_type, owner_union_id, by_union_id, at, data_json) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(t.kind, t.id, t.name, t.chatId, t.chatType, t.ownerUnionId, t.by, t.at, JSON.stringify(t.data));
  }
  /** Latest first. */
  listTrash(): TrashRow[] {
    return (this.db.prepare('SELECT * FROM trash ORDER BY at DESC, rowid DESC').all() as Record<string, unknown>[]).map(r => ({ kind: r.kind as TrashRow['kind'], id: String(r.id), name: String(r.name), chatId: String(r.chat_id),
      chatType: r.chat_type as ScopeType, ownerUnionId: String(r.owner_union_id), by: String(r.by_union_id), at: Number(r.at), data: JSON.parse(String(r.data_json)) }));
  }
  removeTrash(kind: string, id: string): void { this.db.prepare('DELETE FROM trash WHERE kind = ? AND id = ?').run(kind, id); }
  folderOf(chatId: string, key: string): string { return ((this.db.prepare('SELECT folder FROM folders WHERE chat_id = ? AND key = ?').get(chatId, key) as { folder?: string } | undefined)?.folder) ?? ''; }
  /** '' removes the entry (back to the top level). */
  setFolder(chatId: string, key: string, folder: string): void {
    if (folder) this.db.prepare('INSERT INTO folders (chat_id, key, folder) VALUES (?, ?, ?) ON CONFLICT(chat_id, key) DO UPDATE SET folder = excluded.folder').run(chatId, key, folder);
    else this.db.prepare('DELETE FROM folders WHERE chat_id = ? AND key = ?').run(chatId, key);
  }
  /** Everything filed in a chat: key → folder. */
  filedIn(chatId: string): Map<string, string> { return new Map((this.db.prepare('SELECT key, folder FROM folders WHERE chat_id = ?').all(chatId) as { key: string; folder: string }[]).map(r => [r.key, r.folder])); }
  /** The folders made on the website in a chat (filed ones come from what is in them). */
  dirsOf(chatId: string): string[] { return (this.db.prepare('SELECT path FROM folder_dirs WHERE chat_id = ? ORDER BY path').all(chatId) as { path: string }[]).map(r => r.path); }
  /** path → who made it, or null. */
  dirMakers(chatId: string): Map<string, string | null> { return new Map((this.db.prepare('SELECT path, created_by AS by FROM folder_dirs WHERE chat_id = ?').all(chatId) as { path: string; by: string | null }[]).map(r => [r.path, r.by])); }
  /** What is filed in a chat, with whose it is (deleted pages and retired apps left out). */
  filedItems(chatId: string): { folder: string; owner: string }[] {
    return (this.db.prepare(`SELECT f.folder AS folder, p.owner_union_id AS owner FROM folders f JOIN pages p ON f.key = 'page:' || p.id AND p.status != 'deleted' WHERE f.chat_id = ?
      UNION ALL SELECT f.folder, c.owner_union_id FROM folders f JOIN commands c ON c.chat_id = f.chat_id AND f.key = 'line:' || COALESCE(NULLIF(c.line, ''), c.name) AND c.status IN ('active','dev','pending') WHERE f.chat_id = ?`)
      .all(chatId, chatId) as { folder: string; owner: string }[]).map(r => ({ ...r }));
  }
  /** The private chats (one per bot) where this person has pages or apps. */
  p2pChatsOf(unionId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT chat_id FROM pages WHERE chat_type = 'p2p' AND owner_union_id = ? UNION SELECT DISTINCT chat_id FROM commands WHERE scope_type = 'p2p' AND owner_union_id = ?`).all(unionId, unionId) as { chat_id: string }[]).map(r => r.chat_id);
  }
  addDir(chatId: string, path: string, by: string | null = null): void { this.db.prepare('INSERT OR IGNORE INTO folder_dirs (chat_id, path, created_by) VALUES (?, ?, ?)').run(chatId, path, by); }
  removeDir(chatId: string, path: string): void { this.db.prepare('DELETE FROM folder_dirs WHERE chat_id = ? AND path = ?').run(chatId, path); }
  /** Rewrites every folder path in a chat with `move` (folder.ts movedPath), filed entries and made folders alike, in one go.
   *  Returns how many pages and apps moved. */
  moveFolders(chatId: string, move: (f: string) => string): number {
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of this.db.prepare('SELECT key, folder FROM folders WHERE chat_id = ?').all(chatId) as { key: string; folder: string }[]) {
        const to = move(r.folder);
        if (to === r.folder) continue;
        n++;
        this.setFolder(chatId, r.key, to);
      }
      for (const r of this.db.prepare('SELECT path, created_by AS by FROM folder_dirs WHERE chat_id = ?').all(chatId) as { path: string; by: string | null }[]) {
        const to = move(r.path);
        if (to === r.path) continue;
        this.db.prepare('DELETE FROM folder_dirs WHERE chat_id = ? AND path = ?').run(chatId, r.path);
        if (to) this.addDir(chatId, to, r.by);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return n;
  }
  getPage(id: string): PageRow | undefined { return this.pageRow(this.db.prepare('SELECT * FROM pages WHERE id = ?').get(id) as Record<string, unknown> | undefined); }
  pageByName(chatId: string, name: string): PageRow | undefined { return this.pageRow(this.db.prepare(`SELECT * FROM pages WHERE chat_id = ? AND name = ? AND status != 'deleted'`).get(chatId, name) as Record<string, unknown> | undefined); }
  listPages(): PageRow[] { return (this.db.prepare(`SELECT * FROM pages WHERE status != 'deleted' ORDER BY updated_at DESC`).all() as Record<string, unknown>[]).map(r => this.pageRow(r)!); }
  /** How each page has been used: calls made through it (runs) and opens (page.open records, kept since they were added). */
  pageUsage(): Map<string, PageUsage> {
    const out = new Map<string, PageUsage>();
    const get = (id: string) => { if (!out.has(id)) out.set(id, { calls: 0, ok: 0, failed: 0, callers: 0, lastCallAt: null, opens: 0, openers: 0, lastOpenAt: null }); return out.get(id)!; };
    for (const r of this.db.prepare(`SELECT page_id, COUNT(*) n, SUM(status = 'ok') ok, SUM(status = 'failed') failed, COUNT(DISTINCT caller_union_id) callers, MAX(started_at) last
      FROM runs WHERE page_id IS NOT NULL GROUP BY page_id`).all() as Record<string, unknown>[]) {
      Object.assign(get(String(r.page_id)), { calls: Number(r.n), ok: Number(r.ok ?? 0), failed: Number(r.failed ?? 0), callers: Number(r.callers), lastCallAt: r.last == null ? null : Number(r.last) });
    }
    for (const r of this.db.prepare(`SELECT json_extract(detail, '$.id') id, COUNT(*) n, COUNT(DISTINCT actor_union_id) openers, MAX(at) last
      FROM audit WHERE action = 'page.open' GROUP BY 1`).all() as Record<string, unknown>[]) {
      if (r.id == null) continue;
      Object.assign(get(String(r.id)), { opens: Number(r.n), openers: Number(r.openers), lastOpenAt: r.last == null ? null : Number(r.last) });
    }
    return out;
  }
  /** The latest calls made through a page, newest first. */
  pageRuns(pageId: string, limit: number): { id: string; app: string; callerUnionId: string; status: string; error: string | null; startedAt: number; finishedAt: number | null }[] {
    return (this.db.prepare(`SELECT r.id, COALESCE(c.name, r.command_id) app, r.caller_union_id, r.status, r.error, r.started_at, r.finished_at FROM runs r LEFT JOIN commands c ON c.id = r.command_id
      WHERE r.page_id = ? ORDER BY r.started_at DESC LIMIT ?`).all(pageId, limit) as Record<string, unknown>[])
      .map(r => ({ id: String(r.id), app: String(r.app), callerUnionId: String(r.caller_union_id), status: String(r.status), error: (r.error as string) ?? null, startedAt: Number(r.started_at), finishedAt: r.finished_at == null ? null : Number(r.finished_at) }));
  }
  /** Every change of who may open a page, oldest first. */
  accessRecords(): { at: number; actor: string | null; detail: string }[] {
    return (this.db.prepare(`SELECT at, actor_union_id u, detail FROM audit WHERE action = 'page.access' ORDER BY at, rowid`).all() as Record<string, unknown>[])
      .map(r => ({ at: Number(r.at), actor: r.u == null ? null : String(r.u), detail: String(r.detail) }));
  }
  /** When each person last opened each page: 'page person' -> time. */
  lastOpens(): Map<string, number> {
    return new Map((this.db.prepare(`SELECT json_extract(detail, '$.id') id, actor_union_id u, MAX(at) last FROM audit WHERE action = 'page.open' AND actor_union_id IS NOT NULL GROUP BY 1, 2`).all() as Record<string, unknown>[])
      .map(r => [`${r.id} ${r.u}`, Number(r.last)]));
  }
  /** Who opened a page and when they last did, most recent first. */
  pageOpeners(pageId: string, limit: number): { unionId: string; opens: number; lastAt: number }[] {
    return (this.db.prepare(`SELECT actor_union_id u, COUNT(*) n, MAX(at) last FROM audit WHERE action = 'page.open' AND json_extract(detail, '$.id') = ? AND actor_union_id IS NOT NULL
      GROUP BY actor_union_id ORDER BY last DESC LIMIT ?`).all(pageId, limit) as Record<string, unknown>[])
      .map(r => ({ unionId: String(r.u), opens: Number(r.n), lastAt: Number(r.last) }));
  }
  /** The 开发版s kept for the page (`dev`, the one in use, is set with updatePage). */
  setPageDevs(id: string, devs: PageDev[]): void { this.db.prepare('UPDATE pages SET devs_json = ? WHERE id = ?').run(JSON.stringify(devs), id); }
  insertPage(p: Pick<PageRow, 'id' | 'name' | 'chatId' | 'chatType' | 'ownerUnionId' | 'ownerOpenId' | 'pending'>): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO pages (id, name, chat_id, chat_type, owner_union_id, owner_open_id, status, pending_json, created_at, updated_at) VALUES (?,?,?,?,?,?,'pending',?,?,?)`)
      .run(p.id, p.name, p.chatId, p.chatType, p.ownerUnionId, p.ownerOpenId, p.pending ? JSON.stringify(p.pending) : null, now, now);
  }
  updatePage(id: string, f: Partial<Pick<PageRow, 'access' | 'members' | 'direct' | 'apps' | 'version' | 'status' | 'pending' | 'dev' | 'history' | 'release' | 'title' | 'description' | 'cardTitles' | 'places' | 'ownerOpenId'>>): void {
    const cols: string[] = [], args: (string | number | null)[] = [];
    const set = (c: string, v: string | number | null) => { cols.push(`${c} = ?`); args.push(v); };
    if (f.access !== undefined) set('access', f.access);
    if (f.members !== undefined) set('members_json', JSON.stringify(f.members));
    if (f.direct !== undefined) set('direct_json', JSON.stringify(f.direct));
    if (f.apps !== undefined) set('apps_json', JSON.stringify(f.apps));
    if (f.version !== undefined) set('version', f.version);
    if (f.status !== undefined) set('status', f.status);
    if (f.pending !== undefined) set('pending_json', f.pending ? JSON.stringify(f.pending) : null);
    if (f.dev !== undefined) set('dev_json', f.dev ? JSON.stringify(f.dev) : null);
    if (f.release !== undefined) set('release_json', f.release ? JSON.stringify(f.release) : null);
    if (f.history !== undefined) set('history_json', JSON.stringify(f.history));
    if (f.title !== undefined) set('title', f.title);
    if (f.description !== undefined) set('description', f.description);
    if (f.cardTitles !== undefined) set('card_titles_json', JSON.stringify(f.cardTitles));
    if (f.places !== undefined) set('places_json', JSON.stringify(f.places));
    if (f.ownerOpenId !== undefined) set('owner_open_id', f.ownerOpenId);
    // Saving a 开发版 changes nothing for the people using the page.
    if (Object.keys(f).some(k => k !== 'dev' && k !== 'pending' && k !== 'release')) set('updated_at', Date.now());
    this.db.prepare(`UPDATE pages SET ${cols.join(', ')} WHERE id = ?`).run(...args, id);
  }

  // ---------- message box

  addMessage(m: { unionId: string; kind: MessageKind; pageId: string; title: string; actor: string }): void {
    this.db.prepare('INSERT INTO messages (union_id, kind, page_id, title, actor, at) VALUES (?,?,?,?,?,?)').run(m.unionId, m.kind, m.pageId, m.title, m.actor, Date.now());
  }
  /** Someone's own, newest first. */
  listMessages(unionId: string, limit = 100): MessageRow[] {
    return (this.db.prepare('SELECT * FROM messages WHERE union_id = ? ORDER BY id DESC LIMIT ?').all(unionId, limit) as Record<string, unknown>[]).map(r => ({
      id: Number(r.id), kind: r.kind as MessageKind, pageId: String(r.page_id), title: String(r.title), actor: String(r.actor), at: Number(r.at), read: r.read_at !== null,
    }));
  }
  unreadMessages(unionId: string): number {
    return Number((this.db.prepare('SELECT count(*) n FROM messages WHERE union_id = ? AND read_at IS NULL').get(unionId) as { n: number }).n);
  }
  /** One of someone's own, or all of them, those that came a moment ago too. */
  readMessages(unionId: string, id?: number): void {
    this.db.prepare(`UPDATE messages SET read_at = ? WHERE union_id = ? AND read_at IS NULL${id === undefined ? '' : ' AND id = ?'}`).run(Date.now(), unionId, ...(id === undefined ? [] : [id]));
  }

  // ---------- requests to open pages

  getPageRequest(instance: string): PageRequestRow | undefined {
    const r = this.db.prepare('SELECT * FROM page_requests WHERE instance = ?').get(instance) as Record<string, unknown> | undefined;
    return r && { instance: String(r.instance), status: String(r.status), data: JSON.parse(String(r.data_json)), commentedAt: r.commented_at == null ? null : Number(r.commented_at), progress: r.progress_json ? JSON.parse(String(r.progress_json)) : {}, done: !!r.done, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) };
  }
  /** Still being approved, approved and not too long ago (page-requests.ts says when that ends), or with people still to be told. */
  openPageRequests(): string[] { return (this.db.prepare(`SELECT instance FROM page_requests WHERE status IN ('PENDING', 'APPROVED') OR done = 0`).all() as { instance: string }[]).map(r => r.instance); }
  /** `done`: nothing left to do for it once its approval has ended. */
  setPageRequestProgress(instance: string, progress: PageRequestProgress): void { this.db.prepare('UPDATE page_requests SET progress_json = ?, updated_at = ? WHERE instance = ?').run(JSON.stringify(progress), Date.now(), instance); }
  setPageRequestDone(instance: string, done: boolean): void { this.db.prepare('UPDATE page_requests SET done = ? WHERE instance = ?').run(done ? 1 : 0, instance); }
  insertPageRequest(instance: string, status: string, data: PageRequestData): void {
    const now = Date.now();
    this.db.prepare('INSERT INTO page_requests (instance, status, data_json, created_at, updated_at) VALUES (?,?,?,?,?)').run(instance, status, JSON.stringify(data), now, now);
  }
  setPageRequestStatus(instance: string, status: string): void { this.db.prepare('UPDATE page_requests SET status = ?, updated_at = ? WHERE instance = ?').run(status, Date.now(), instance); }
  /** New findings, not posted yet. */
  setPageRequestData(instance: string, data: PageRequestData): void { this.db.prepare('UPDATE page_requests SET data_json = ?, commented_at = NULL, updated_at = ? WHERE instance = ?').run(JSON.stringify(data), Date.now(), instance); }
  setPageRequestCommented(instance: string): void { const now = Date.now(); this.db.prepare('UPDATE page_requests SET commented_at = ?, updated_at = ? WHERE instance = ?').run(now, now, instance); }

  getLateDeclaration(commandId: string, service: string): LateDeclaration | undefined {
    // Read-only on a database from before this table: nothing was filled in there.
    if (!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'late_declarations'`).get()) return undefined;
    const r = this.db.prepare('SELECT * FROM late_declarations WHERE command_id = ? AND service = ?').get(commandId, service) as Record<string, unknown> | undefined;
    return r && { commandId, service, specHash: String(r.spec_hash), requires: JSON.parse(String(r.requires_json)), confirmedBy: String(r.confirmed_by), batch: String(r.batch) };
  }
  setLateDeclaration(r: LateDeclaration): void {
    this.db.prepare('INSERT OR REPLACE INTO late_declarations (command_id, service, spec_hash, requires_json, confirmed_by, batch, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(r.commandId, r.service, r.specHash, JSON.stringify(r.requires), r.confirmedBy, r.batch, Date.now());
  }

  // ---------- events and triggers

  insertEvent(type: string, data: Record<string, unknown>): number {
    return Number(this.db.prepare('INSERT INTO events (type, at, data) VALUES (?,?,?)').run(type, Date.now(), JSON.stringify(data)).lastInsertRowid);
  }
  getEvent(id: number): EventRow | undefined {
    const r = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? { id: Number(r.id), type: String(r.type), at: Number(r.at), data: JSON.parse(String(r.data)) } : undefined;
  }
  /** Old events and their deliveries go; triggers stay. */
  pruneEvents(before: number): void {
    this.db.prepare('DELETE FROM trigger_deliveries WHERE event_id IN (SELECT id FROM events WHERE at < ?)').run(before);
    this.db.prepare('DELETE FROM events WHERE at < ?').run(before);
  }
  private triggerRow(r: Record<string, unknown> | undefined): TriggerRow | undefined {
    if (!r) return undefined;
    return {
      id: String(r.id), ownerUnionId: String(r.owner_union_id), ownerOpenId: (r.owner_open_id as string) ?? null, name: String(r.name), eventType: String(r.event_type),
      filter: JSON.parse(String(r.filter_json)), action: JSON.parse(String(r.action_json)), status: r.status as TriggerStatus, pauseReason: (r.pause_reason as string) ?? null,
      createdAt: Number(r.created_at), confirmMessageId: (r.confirm_message_id as string) ?? null, requestedBy: (r.requested_by as string) ?? null,
    };
  }
  insertTrigger(t: Omit<TriggerRow, 'createdAt' | 'confirmMessageId' | 'pauseReason'>): void {
    this.db.prepare('INSERT INTO triggers (id, owner_union_id, owner_open_id, name, event_type, filter_json, action_json, status, created_at, requested_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(t.id, t.ownerUnionId, t.ownerOpenId, t.name, t.eventType, JSON.stringify(t.filter), JSON.stringify(t.action), t.status, Date.now(), t.requestedBy);
  }
  getTrigger(id: string): TriggerRow | undefined { return this.triggerRow(this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) as Record<string, unknown> | undefined); }
  /** One person's triggers, or everyone's (owner undefined), newest first. */
  listTriggers(owner?: string): TriggerRow[] {
    const rows = owner === undefined ? this.db.prepare('SELECT * FROM triggers ORDER BY created_at DESC').all() : this.db.prepare('SELECT * FROM triggers WHERE owner_union_id = ? ORDER BY created_at DESC').all(owner);
    return (rows as Record<string, unknown>[]).map(r => this.triggerRow(r)!);
  }
  activeTriggersFor(eventType: string): TriggerRow[] {
    return (this.db.prepare(`SELECT * FROM triggers WHERE event_type = ? AND status = 'active' ORDER BY created_at`).all(eventType) as Record<string, unknown>[]).map(r => this.triggerRow(r)!);
  }
  updateTrigger(id: string, f: Partial<Pick<TriggerRow, 'status' | 'pauseReason' | 'confirmMessageId' | 'ownerOpenId'>>): void {
    const cols: string[] = [], args: (string | number | null)[] = [];
    if (f.status !== undefined) { cols.push('status = ?'); args.push(f.status); }
    if (f.pauseReason !== undefined) { cols.push('pause_reason = ?'); args.push(f.pauseReason); }
    if (f.confirmMessageId !== undefined) { cols.push('confirm_message_id = ?'); args.push(f.confirmMessageId); }
    if (f.ownerOpenId !== undefined) { cols.push('owner_open_id = ?'); args.push(f.ownerOpenId); }
    if (cols.length) this.db.prepare(`UPDATE triggers SET ${cols.join(', ')} WHERE id = ?`).run(...args, id);
  }
  deleteTrigger(id: string): void {
    this.db.prepare('DELETE FROM trigger_deliveries WHERE trigger_id = ?').run(id);
    this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
  }
  /** False when this trigger already has a delivery for this event (each event is handled once). */
  insertDelivery(triggerId: string, eventId: number, status: DeliveryRow['status'] = 'pending', error: string | null = null): boolean {
    const now = Date.now();
    return Number(this.db.prepare('INSERT OR IGNORE INTO trigger_deliveries (trigger_id, event_id, status, attempts, next_at, error, at, done_at) VALUES (?,?,?,0,?,?,?,?)')
      .run(triggerId, eventId, status, now, error, now, status === 'pending' ? null : now).changes) > 0;
  }
  private deliveryRow(r: Record<string, unknown>): DeliveryRow {
    return { triggerId: String(r.trigger_id), eventId: Number(r.event_id), status: r.status as DeliveryRow['status'], attempts: Number(r.attempts), nextAt: Number(r.next_at), error: (r.error as string) ?? null, at: Number(r.at), doneAt: r.done_at == null ? null : Number(r.done_at) };
  }
  dueDeliveries(now: number, limit = 50): DeliveryRow[] {
    return (this.db.prepare(`SELECT * FROM trigger_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?`).all(now, limit) as Record<string, unknown>[]).map(r => this.deliveryRow(r));
  }
  updateDelivery(triggerId: string, eventId: number, f: { status: DeliveryRow['status']; attempts: number; nextAt?: number; error?: string | null }): void {
    this.db.prepare('UPDATE trigger_deliveries SET status = ?, attempts = ?, next_at = COALESCE(?, next_at), error = ?, done_at = ? WHERE trigger_id = ? AND event_id = ?')
      .run(f.status, f.attempts, f.nextAt ?? null, f.error ?? null, f.status === 'pending' ? null : Date.now(), triggerId, eventId);
  }
  deliveriesOf(triggerId: string, limit = 10): (DeliveryRow & { type: string })[] {
    return (this.db.prepare('SELECT d.*, e.type FROM trigger_deliveries d JOIN events e ON e.id = d.event_id WHERE d.trigger_id = ? ORDER BY d.at DESC LIMIT ?').all(triggerId, limit) as Record<string, unknown>[])
      .map(r => ({ ...this.deliveryRow(r), type: String(r.type) }));
  }
  /** Deliveries sent (or being sent) for a trigger since a moment: the rate limit counts these. */
  countDeliveriesSince(triggerId: string, since: number): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM trigger_deliveries WHERE trigger_id = ? AND at >= ? AND status != 'skipped'`).get(triggerId, since) as { n: number }).n);
  }

  /** Writes only when the key is not there yet (atomic); true when it wrote. */
  setSettingIfAbsent(k: string, v: string): boolean {
    return Number(this.db.prepare('INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)').run(k, v).changes) > 0;
  }

  setSetting(k: string, v: string | null): void {
    if (v === null) this.db.prepare('DELETE FROM settings WHERE k = ?').run(k);
    else this.db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  /** Newest first. `before`: continue below this id. `prefixes`: actions starting with any of these. `q`: text in
   *  the action or the detail. `actor`: one person's union_id. */
  /** `chat`: rows about an app in that group chat, or 'p2p' for private-chat apps — found by the row's commandId/command,
   *  or its runId's run. `trigger`: rows of runs started by a schedule, or of one-off runs. Rows that are neither about an
   *  app nor part of a run (and relay records that have only a jobId) never match these two. */
  listAudit(o: { before?: number; limit?: number; prefixes?: string[]; q?: string; actor?: string; chat?: string; trigger?: 'schedule' | 'once' } = {}): { id: number; at: number; actor: string | null; action: string; detail: string }[] {
    const where: string[] = [], args: (string | number)[] = [];
    const run = `(SELECT r.%s FROM runs r WHERE r.id = json_extract(audit.detail, '$.runId'))`;
    if (o.chat) {
      // Any of the row's app references counts: a value that is not an app id simply matches nothing.
      const refs = [`json_extract(audit.detail, '$.commandId')`, `json_extract(audit.detail, '$.command')`, run.replace('%s', 'command_id')];
      const apps = o.chat === 'p2p' ? `SELECT id FROM commands WHERE scope_type = 'p2p'` : `SELECT id FROM commands WHERE scope_type = 'group' AND chat_id = ?`;
      where.push('(' + refs.map(r => `${r} IN (${apps})`).join(' OR ') + ')');
      if (o.chat !== 'p2p') args.push(o.chat, o.chat, o.chat);
    }
    if (o.trigger) {
      const scheduled = `(SELECT r.schedule_id IS NOT NULL OR r.channel = 'schedule' FROM runs r WHERE r.id = json_extract(audit.detail, '$.runId'))`;
      where.push(o.trigger === 'schedule' ? `${scheduled} = 1` : `${scheduled} = 0`);
    }
    if (o.before) { where.push('audit.rowid < ?'); args.push(o.before); }
    if (o.prefixes?.length) { where.push('(' + o.prefixes.map(() => "action LIKE ? ESCAPE '\\'").join(' OR ') + ')'); args.push(...o.prefixes.map(p => p.replace(/[\\%_]/g, c => '\\' + c) + '%')); }
    if (o.q) { where.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')"); const q = '%' + o.q.replace(/[\\%_]/g, c => '\\' + c) + '%'; args.push(q, q); }
    if (o.actor) { where.push('actor_union_id = ?'); args.push(o.actor); }
    const sql = `SELECT audit.rowid AS id, at, actor_union_id AS actor, action, detail FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY audit.rowid DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, Math.min(Math.max(o.limit ?? 50, 1), 200)) as any[]).map(r => ({ id: Number(r.id), at: Number(r.at), actor: r.actor ?? null, action: String(r.action), detail: String(r.detail) }));
  }

  /** The runs executor jobs belonged to, from their dispatch records (relay records before they carried runId). One query for a page. */
  runIdsOfJobs(jobIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const ids = [...new Set(jobIds)].slice(0, 200);
    if (!ids.length) return out;
    const rows = this.db.prepare(`SELECT json_extract(detail, '$.jobId') AS job, json_extract(detail, '$.runId') AS run FROM audit
      WHERE action = 'executor.dispatch' AND json_extract(detail, '$.jobId') IN (${ids.map(() => '?').join(',')})`).all(...ids) as { job?: string; run?: string }[];
    for (const r of rows) if (r.job && r.run) out.set(r.job, r.run);
    return out;
  }

  // Feishu user identity (D54). Only src/lark-user.ts reads or writes these.
  larkUserRow(unionId: string): { union_id: string; open_id: string | null; scopes: string; refresh_cipher: string; refresh_expires_at: number | null; updated_at: number; reminded_at: number | null } | undefined {
    return this.db.prepare('SELECT union_id, open_id, scopes, refresh_cipher, refresh_expires_at, updated_at, reminded_at FROM lark_user_auth WHERE union_id = ?').get(unionId) as any;
  }
  upsertLarkUser(r: { unionId: string; openId: string | null; scopes: string; refreshCipher: string; refreshExpiresAt: number | null; at: number }): void {
    this.db.prepare(`INSERT INTO lark_user_auth (union_id, open_id, scopes, refresh_cipher, refresh_expires_at, created_at, updated_at, reminded_at) VALUES (?,?,?,?,?,?,?,NULL)
      ON CONFLICT(union_id) DO UPDATE SET open_id = excluded.open_id, scopes = excluded.scopes, refresh_cipher = excluded.refresh_cipher,
        refresh_expires_at = excluded.refresh_expires_at, updated_at = excluded.updated_at, reminded_at = NULL`)
      .run(r.unionId, r.openId, r.scopes, r.refreshCipher, r.refreshExpiresAt, r.at, r.at);
  }
  updateLarkUserRefresh(unionId: string, refreshCipher: string, refreshExpiresAt: number | null, at: number): void {
    this.db.prepare(`UPDATE lark_user_auth SET refresh_cipher = ?, refresh_expires_at = ?, updated_at = ? WHERE union_id = ? AND refresh_cipher != ''`).run(refreshCipher, refreshExpiresAt, at, unionId);
  }
  markLarkUserDead(unionId: string): void {
    this.db.prepare(`UPDATE lark_user_auth SET refresh_cipher = '', updated_at = ? WHERE union_id = ?`).run(Date.now(), unionId);
  }
  deleteLarkUser(unionId: string): boolean {
    const r = this.larkUserRow(unionId);
    this.db.prepare('DELETE FROM lark_user_auth WHERE union_id = ?').run(unionId);
    return !!r && r.refresh_cipher !== '';
  }
  /** Takes the reminder slot when the last reminder is older than `everyMs` (or there was none). Only dead authorizations are reminded. */
  claimLarkUserReminder(unionId: string, everyMs: number): boolean {
    const now = Date.now();
    return this.db.prepare(`UPDATE lark_user_auth SET reminded_at = ? WHERE union_id = ? AND refresh_cipher = '' AND (reminded_at IS NULL OR reminded_at < ?)`)
      .run(now, unionId, now - everyMs).changes > 0;
  }

  audit(actorUnionId: string | null, action: string, detail: Record<string, unknown>): void {
    this.db.prepare('INSERT INTO audit (at, actor_union_id, action, detail) VALUES (?,?,?,?)').run(Date.now(), actorUnionId, action, JSON.stringify(detail));
  }
}
