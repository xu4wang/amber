// Executors (D50): run a command on the machine that holds its data — a bot's ledger, an export
// directory — instead of on Amber's machine. Generic infrastructure: Amber knows nothing about the
// machine, the bot or the data format; a command names "<executor>/<environment>" in script.env, its
// sandbox policy uses {WORKDIR} for that environment's directory, and both are reviewed with the code.
//
// Lifecycle
//   register  once, when the executor is installed: it sends its name, its environments (name →
//             directory, optional Python) and two public keys, signed with the new key. Amber sends
//             every admin a card with the fingerprint; nothing is dispatched until one approves.
//             A new key pair, a changed environment list or a revocation needs a new approval.
//   poll      the executor keeps a long-poll open (this is also its heartbeat). Amber hands out jobs
//             signed with its own key and encrypted to the executor's key.
//   relay     a script's call to a registered service (D52): the executor forwards it, signed, to Amber,
//             which checks the job, the service and the call count and passes it to the local service.
//   result    the executor posts the output (already masked), Amber masks again, records and shows it.
// Amber's own machine (a command without script.env) is one more executor of the same kind, in process:
// runLocal() makes the same job, its script reaches services through the same relay port (relay-port.ts)
// and forward(), with the same checks and call counts — only dispatch and result need no network.
// An offline executor fails the run immediately; a job that is not picked up or answered in time
// fails too. Nothing is queued for later.
import { CONCURRENCY_BOUNDS } from './limits.ts';
import { validateHosts } from './egress-proxy.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Store, ExecutorRow, ExecutorEnv } from './db.ts';
import type { Signer } from './identity.ts';
import type { Script, ScriptInput, ScriptResult } from './runner.ts';
import { parseEnv, serviceDef, runScript } from './runner.ts';
import { startRelayPorts } from './relay-port.ts';
import type { LlmService } from './llm.ts';
import { request as httpRequest } from 'node:http';
import { EXECUTOR_NAME, ENV_NAME, fingerprint, verifyRequest, pubFromB64, showFingerprint, REQUEST_SKEW_MS, type JobEnvelope } from './exec-proto.ts';
import { AmberError } from './engine.ts';
import { recordSql, unrecorded } from './app-sql.ts';

export const POLL_WAIT_MS = 25_000;
/** Seen within this long (or polling right now) = online. */
export const ONLINE_MS = 60_000;
/** A job must be picked up within this long. */
export const PICKUP_MS = 30_000;
/** Extra time for a picked-up job beyond the script's own timeout. */
export const RESULT_GRACE_MS = 30_000;
const MAX_ENVS = 20;
const MAX_ACCESS_PATHS = 100;
const MAX_PENDING = 10;
const MAX_NONCES = 50_000;
/** Jobs waiting for or running on one executor; more fail at once instead of piling up. A backstop only: the run
 *  limits (limits.ts, set by an admin, at most CONCURRENCY_BOUNDS.max per executor) decide how many runs an executor gets; this must never be lower, or the configured limit would not be reachable. */
export const MAX_JOBS_PER_EXECUTOR = CONCURRENCY_BOUNDS.max;
const RELAY_MAX_REQUEST = 512 * 1024;
const RELAY_MAX_RESPONSE = 4 * 1024 * 1024;
const RELAY_TIMEOUT_MS = 60_000;

/** What changed in one followed environment (D53), for the admin notice. `removedEnv`: the whole environment went away. */
export interface FollowChange { env: string; added: Record<string, string[]>; removed: Record<string, string[]>; vars: [string, string | null, string | null][]; python?: [string | null, string | null]; removedEnv?: boolean;
  /** The network allow list: hosts added and removed (reached through the proxy). */
  hosts?: { added: string[]; removed: string[] } }

/** Changes allowed without a new approval (D53), or null when a new approval is needed:
 *  - a followed environment whose file changed only its paths, network allow list, variables or Python (same file, source, WORKDIR, HOME mode);
 *  - an environment removed (access only shrinks);
 *  - an environment that starts following its file with otherwise identical content (moving to the folder layout).
 *  New environments always need approval. Returns null when nothing changed at all. */
export function followDiff(prev: Record<string, ExecutorEnv>, next: Record<string, ExecutorEnv>): FollowChange[] | null {
  if (Object.keys(next).some(k => !(k in prev))) return null;
  const out: FollowChange[] = [];
  let changed = false;
  for (const k of Object.keys(prev).sort()) {
    const o = prev[k], n = next[k];
    if (!n) { out.push({ env: k, added: {}, removed: {}, vars: [], removedEnv: true }); changed = true; continue; }
    if (JSON.stringify(o) === JSON.stringify(n)) continue;
    changed = true;
    if (!o.follow && n.follow) {
      // Same content, now read from its file (compare the effective form: no access = {WORKDIR} read-write).
      const { follow: _f, ...rest } = n;
      const norm = (x: ExecutorEnv) => JSON.stringify(Object.fromEntries(Object.entries({ ...x, access: effectiveAccess(x) }).sort(([a], [b]) => a.localeCompare(b))));
      if (norm(rest) === norm(o)) continue;
      return null;
    }
    if (!o.follow || n.follow !== o.follow || (n.source ?? null) !== (o.source ?? null) || n.workdir !== o.workdir || !!n.realHome !== !!o.realHome) return null;
    const ea = effectiveAccess(o), eb = effectiveAccess(n);
    const added: Record<string, string[]> = {}, removed: Record<string, string[]> = {};
    for (const key of ['readWrite', 'readOnly', 'deny'] as const) {
      const x = new Set(ea[key] ?? []), y = new Set(eb[key] ?? []);
      const plus = [...y].filter(p => !x.has(p)).sort(), minus = [...x].filter(p => !y.has(p)).sort();
      if (plus.length) added[key] = plus;
      if (minus.length) removed[key] = minus;
    }
    const ov = o.vars ?? {}, nv = n.vars ?? {};
    // Values are shown to admins: environment variables are configuration (credentials go through command secrets).
    const vars = [...new Set([...Object.keys(ov), ...Object.keys(nv)])].filter(v => ov[v] !== nv[v]).sort().map(v => [v, ov[v] ?? null, nv[v] ?? null] as [string, string | null, string | null]);
    const oh = new Set(o.allowHosts ?? []), nh = new Set(n.allowHosts ?? []);
    const hAdded = [...nh].filter(h => !oh.has(h)).sort(), hRemoved = [...oh].filter(h => !nh.has(h)).sort();
    out.push({ env: k, added, removed, vars, ...((o.interpreter ?? null) !== (n.interpreter ?? null) ? { python: [o.interpreter ?? null, n.interpreter ?? null] as [string | null, string | null] } : {}),
      ...(hAdded.length || hRemoved.length ? { hosts: { added: hAdded, removed: hRemoved } } : {}) });
  }
  return changed ? out : null;
}

export const envsHash = (name: string, envs: Record<string, ExecutorEnv>) => createHash('sha256').update(JSON.stringify({ name, envs })).digest('hex').slice(0, 16);

interface Relayed { ok: boolean; status?: number; contentType?: string; body?: string; error?: string; message?: string }
interface Waiter { resolve: (jobs: JobEnvelope[]) => void; timer: NodeJS.Timeout }
/** A run's identity for its service calls (D27/D41). The script holds `tickets` (one per declared call); when a call
 *  passes forward(), Amber takes the ticket out of its Authorization header and puts in a token signed right then by
 *  `issue` — so a token's lifetime is one call's, not the run's. */
export interface CallGrant { tickets: Record<string, string[]>; issue(service: string, callIndex: number): string;
  /** Hides the values of the run's secrets, in what is kept of its requests. */
  mask?: (s: string) => string }

/** executorId null: a job on Amber's own machine (runLocal), never dispatched to an executor. */
interface PendingJob { runId?: string; grant?: CallGrant; usedTickets?: Set<string>; executorId: string | null; picked: boolean; resolve: (r: ScriptResult) => void; timer: NodeJS.Timeout;
  /** Service requests in flight for this job; cancelled when the job ends (D52). */
  inflight?: Set<import('node:http').ClientRequest>;
  /** Service requests whose outcome is not recorded yet (app-sql.ts). */
  relays?: Set<Promise<unknown>>;
  /** Built-in service calls (llm) in flight; aborted when the job ends. */
  aborts?: Set<AbortController>;
  /** Relay calls left per declared service (D52): one per ticket the run was given (quota.ts), else the declared count. */
  calls: Record<string, number> }

export class ExecutorHub {
  private store: Store;
  private signer: Signer;
  /** Sends a card to every admin. */
  notifyAdmins: (card: object) => Promise<void> = async () => {};
  approvalCard: (e: ExecutorRow, h: string) => object = () => ({});
  followCard: (e: ExecutorRow, changes: FollowChange[]) => object = () => ({});
  private nonces = new Map<string, number>();
  private waiters = new Map<string, Waiter>();
  private queues = new Map<string, JobEnvelope[]>();
  private jobs = new Map<string, PendingJob>();
  pollWaitMs = POLL_WAIT_MS;
  pickupMs = PICKUP_MS;
  onlineMs = ONLINE_MS;
  maxJobs = MAX_JOBS_PER_EXECUTOR;
  /** The built-in large-model service, when configured (src/llm.ts). */
  llm?: LlmService;

  constructor(store: Store, signer: Signer) {
    this.store = store;
    this.signer = signer;
  }

  private fresh(nonce: string): boolean {
    const now = Date.now();
    for (const [k, t] of this.nonces) if (now - t > 2 * REQUEST_SKEW_MS) this.nonces.delete(k);
    if (this.nonces.has(nonce)) return false;
    // Bounded: registration requests from any allowed IP with a fresh key also land here. Full = refuse (fail closed).
    if (this.nonces.size >= MAX_NONCES) throw new AmberError('busy', '请求太多，请稍后再试');
    this.nonces.set(nonce, now);
    return true;
  }

  private check(signPub: string, h: Record<string, string | undefined>, method: string, path: string, body: string): void {
    try { verifyRequest(signPub, h, method, path, body); } catch (e) { throw new AmberError('unauthorized', (e as Error).message); }
    if (!this.fresh(String(h['x-amber-nonce']))) throw new AmberError('unauthorized', '重复的请求');
  }

  /** A signed request from a registered executor (any status). */
  authenticate(h: Record<string, string | undefined>, method: string, path: string, body: string): ExecutorRow {
    const e = this.store.getExecutor(String(h['x-amber-executor'] ?? ''));
    if (!e) throw new AmberError('unauthorized', '未登记的执行端');
    this.check(e.signPub, h, method, path, body);
    this.store.touchExecutor(e.id);
    return e;
  }

  async register(h: Record<string, string | undefined>, method: string, path: string, raw: string, machine: string): Promise<{ id: string; status: string; fingerprint: string }> {
    let b: any;
    try { b = JSON.parse(raw); } catch { throw new AmberError('bad_json', '请求不是合法的 JSON'); }
    const name = String(b?.name ?? '');
    if (!EXECUTOR_NAME.test(name)) throw new AmberError('invalid', '执行端名称只能用小写字母、数字和连字符，最多 32 个字符');
    const envs = validateEnvs(b?.envs);
    const signPub = String(b?.signPub ?? ''), boxPub = String(b?.boxPub ?? '');
    try { pubFromB64(signPub, 'ed25519'); pubFromB64(boxPub, 'x25519'); } catch (e) { throw new AmberError('invalid', `公钥不对：${(e as Error).message}`); }
    // Proof of possession: the request is signed with the key being registered.
    this.check(signPub, h, method, path, raw);
    const fp = fingerprint(signPub, boxPub);
    const id = fp.slice(0, 16);
    if (h['x-amber-executor'] !== id) throw new AmberError('unauthorized', '执行端 id 与公钥不符');
    const version = String(b?.version ?? '').slice(0, 40);
    const prev = this.store.getExecutor(id);
    const same = prev && prev.name === name && envsHash(prev.name, prev.envs) === envsHash(name, envs);
    // Asking again with the same content changes nothing (a rejected or revoked key stays so: a new key is a new request).
    if (prev && (same || prev.status === 'rejected' || prev.status === 'revoked')) {
      this.store.touchExecutor(id);
      return { id, status: prev.status, fingerprint: fp };
    }
    // Followed environments (D53): changes within what was approved take effect at once; admins are told.
    if (prev && prev.status === 'approved' && prev.name === name) {
      const diff = followDiff(prev.envs, envs);
      if (diff) {
        this.store.updateExecutorEnvs(id, envs, machine, version);
        this.store.touchExecutor(id);
        this.store.audit(null, 'executor.follow', { id, name, changes: diff });
        // An empty list: only moved to the folder layout, nothing for admins to look at.
        if (diff.length) await this.notifyAdmins(this.followCard(this.store.getExecutor(id)!, diff)).catch(() => {});
        return { id, status: 'approved', fingerprint: fp };
      }
    }
    if (this.store.listExecutors().filter(x => x.status === 'pending').length >= MAX_PENDING) throw new AmberError('busy', '等待批准的执行端太多，请先让管理员处理');
    // A changed environment list loses the approval until an admin approves the new one.
    if (prev) this.dropQueue(id, true);
    this.store.putExecutor({ id, name, fingerprint: fp, signPub, boxPub, envs, machine, version });
    this.store.touchExecutor(id);
    this.store.audit(null, 'executor.register', { id, name, machine, envs: Object.keys(envs), fingerprint: fp, replaces: prev ? prev.status : null });
    const row = this.store.getExecutor(id)!;
    await this.notifyAdmins(this.approvalCard(row, envsHash(name, envs))).catch(() => {});
    return { id, status: 'pending', fingerprint: fp };
  }

  /** An admin's decision on the card. `h` binds it to what the card showed. */
  decide(id: string, h: string, approve: boolean, admin: string): { ok: boolean; message: string; row?: ExecutorRow } {
    const e = this.store.getExecutor(id);
    if (!e) return { ok: false, message: '这个执行端不存在' };
    if (e.status !== 'pending') return { ok: false, message: `这个执行端已经${statusText(e.status)}`, row: e };
    if (envsHash(e.name, e.envs) !== h) return { ok: false, message: '执行端的登记内容已经变了，请看新的卡片', row: e };
    if (approve) {
      // One approved key pair per name: the new one replaces the old.
      const old = this.store.approvedExecutor(e.name);
      if (old && old.id !== id) { this.store.setExecutorStatus(old.id, 'revoked', admin); this.dropQueue(old.id); this.store.audit(admin, 'executor.revoke', { id: old.id, name: old.name, replacedBy: id }); }
    }
    this.store.setExecutorStatus(id, approve ? 'approved' : 'rejected', admin);
    this.wake(id);
    this.store.audit(admin, approve ? 'executor.approve' : 'executor.reject', { id, name: e.name, fingerprint: e.fingerprint, envs: e.envs });
    if (!approve) this.dropQueue(id);
    return { ok: true, message: approve ? '已批准' : '已拒绝', row: this.store.getExecutor(id) };
  }

  revoke(name: string, admin: string): ExecutorRow | undefined {
    const e = this.store.approvedExecutor(name);
    return e ? this.revokeId(e.id, admin) : undefined;
  }

  /** Only an approved executor can be revoked. */
  revokeId(id: string, admin: string): ExecutorRow | undefined {
    const e = this.store.getExecutor(id);
    if (!e || e.status !== 'approved') return undefined;
    this.store.setExecutorStatus(e.id, 'revoked', admin);
    this.store.audit(admin, 'executor.revoke', { id: e.id, name: e.name });
    this.dropQueue(e.id);
    return this.store.getExecutor(e.id);
  }

  /** Ends a waiting poll early, so the executor sees a new status at once. */
  private wake(id: string): void {
    const w = this.waiters.get(id);
    if (w) { clearTimeout(w.timer); this.waiters.delete(id); w.resolve([]); }
  }

  /** `waiting`: its registration changed and waits for an admin; a job it had not picked up yet never ran (unreachable). */
  private dropQueue(id: string, waiting = false): void {
    this.wake(id);
    this.queues.delete(id);
    for (const [jobId, j] of this.jobs) if (j.executorId === id) {
      this.finish(jobId, waiting && !j.picked
        ? { ok: false, unreachable: true, content: '', error: '执行端的登记有变化，正在等管理员批准，这次没有执行' }
        : { ok: false, content: '', error: waiting ? '执行端的登记有变化，任务已中断' : '执行端已被撤销' });
    }
  }

  online(e: ExecutorRow): boolean { return this.waiters.has(e.id) || (e.lastSeen !== null && Date.now() - e.lastSeen < this.onlineMs); }

  /** Long poll: returns with jobs, or empty after the wait; a pending executor is woken by the admin's decision. */
  async poll(e: ExecutorRow): Promise<{ status: string; jobs?: JobEnvelope[] }> {
    if (e.status === 'rejected' || e.status === 'revoked') return { status: e.status };
    if (e.status === 'approved') {
      const ready = (this.queues.get(e.id) ?? []).filter(j => this.markPicked(j));
      this.queues.delete(e.id);
      if (ready.length) return { status: 'approved', jobs: ready };
    }
    const prev = this.waiters.get(e.id);
    if (prev) { clearTimeout(prev.timer); prev.resolve([]); }
    const jobs = await new Promise<JobEnvelope[]>(resolve => {
      const timer = setTimeout(() => { if (this.waiters.get(e.id)?.timer === timer) this.waiters.delete(e.id); resolve([]); }, this.pollWaitMs);
      this.waiters.set(e.id, { resolve, timer });
    });
    this.store.touchExecutor(e.id);
    const now = this.store.getExecutor(e.id)!;
    if (now.status !== 'approved') return { status: now.status };
    return { status: 'approved', jobs: jobs.filter(j => this.markPicked(j)) };
  }

  private markPicked(env: JobEnvelope): boolean {
    const j = this.jobs.get(env.jobId);
    if (!j || j.picked) return false;
    j.picked = true;
    return true;
  }

  result(e: ExecutorRow, raw: string): { ok: boolean } {
    let b: any;
    try { b = JSON.parse(raw); } catch { throw new AmberError('bad_json', '请求不是合法的 JSON'); }
    const j = this.jobs.get(String(b?.jobId ?? ''));
    // Late, unknown or someone else's: ignored (the run has already failed or belongs elsewhere).
    if (!j || j.executorId !== e.id || !j.picked) return { ok: false };
    const content = typeof b.content === 'string' ? b.content.slice(0, 300 * 1024) : '';
    this.finish(b.jobId, b.ok === true ? { ok: true, content, ...(b.envProven === true ? { envProven: true } : {}) } : { ok: false, content, error: `执行端：${String(b.error ?? '失败').slice(0, 1000)}` });
    return { ok: true };
  }

  /** A script's call to a registered service, relayed by the executor running its job (D52).
   *  Amber does not read the request body or the response (except to keep the SQL of a trial run, app-sql.ts); it only swaps the ticket in Authorization for a token signed now (CallGrant). */
  async relay(e: ExecutorRow, raw: string): Promise<{ ok: boolean; status?: number; contentType?: string; body?: string; error?: string; message?: string; sig?: string }> {
    let b: any;
    try { b = JSON.parse(raw); } catch { throw new AmberError('bad_json', '请求不是合法的 JSON'); }
    const reqId = String(b?.reqId ?? '');
    if (!/^[0-9a-f]{32}$/.test(reqId)) throw new AmberError('invalid', '缺少 reqId');
    const r = await this.forward(b, e.id);
    // Signed, so the executor can tell the response really comes from Amber for this very request.
    return { ...r, sig: this.signer.signRelayResponse(String(b.jobId), reqId, r) };
  }

  /** `executorId` null: a call from a job on Amber's own machine (runLocal). */
  private async forward(b: any, executorId: string | null): Promise<{ ok: boolean; status?: number; contentType?: string; body?: string; error?: string; message?: string }> {
    const j = this.jobs.get(String(b?.jobId ?? ''));
    // Only the executor this job went to, only while it is running.
    if (!j || j.executorId !== executorId || !j.picked) throw new AmberError('forbidden', '没有这个正在运行的任务');
    const name = String(b?.service ?? '');
    const d = serviceDef(name);
    // Services that do not allow executors are still reachable from Amber's own machine, as they always were.
    if (!(name in j.calls) || !d || (executorId !== null && d.executor !== true)) throw new AmberError('forbidden', `这个应用没有声明服务 ${name}，或这个服务不允许在执行端上调用`);
    // Link-mode executors (D58) are outside the network: a service's data goes there only when the service says so.
    if (executorId !== null && d.links !== true && this.store.getExecutor(executorId)?.machine.startsWith('link:')) throw new AmberError('forbidden', `服务 ${name} 不允许在外部执行环境（链接模式的执行端）上调用`);
    if (j.calls[name] <= 0) throw new AmberError('forbidden', `服务 ${name} 的调用次数已用完`);
    const method = String(b?.method ?? '');
    const path = String(b?.path ?? '');
    if (!['GET', 'POST'].includes(method)) throw new AmberError('invalid', '只支持 GET / POST');
    if (!/^\/[\x21-\x7e]*$/.test(path) || path.length > 2048 || /(^|\/)\.\.(\/|\?|$)/.test(path)) throw new AmberError('invalid', '请求路径不对');
    const body = Buffer.from(typeof b?.body === 'string' ? b.body : '', 'base64');
    if (body.length > RELAY_MAX_REQUEST) throw new AmberError('too_large', '请求太大');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(b?.headers ?? {})) {
      const key = k.toLowerCase();
      if (['authorization', 'content-type', 'accept'].includes(key) && typeof v === 'string' && v.length < 8192 && !/[\r\n]/.test(v)) headers[key] = v;
    }
    if (j.grant) {
      // The ticket must be one of this run's for this service, not used yet; the service gets a fresh token in its place.
      const auth = headers.authorization ?? '';
      const used = j.usedTickets ?? (j.usedTickets = new Set());
      const list = j.grant.tickets[name] ?? [];
      // Exactly `Amber <ticket>`: nothing else is signed for, and the service always gets `Amber <token>`.
      const i = list.findIndex(t => !used.has(t) && auth === `Amber ${t}`);
      if (i < 0) throw new AmberError('forbidden', '请求没有带这次运行未用过的凭证');
      used.add(list[i]);
      headers.authorization = `Amber ${j.grant.issue(name, i + 1)}`;
    }
    j.calls[name]--;
    const inflight = j.inflight ?? (j.inflight = new Set());
    this.store.audit(null, 'executor.relay', { jobId: b.jobId, ...(j.runId ? { runId: j.runId } : {}), executor: executorId ?? 'amber', service: name, method, path: path.split('?')[0] });
    // Amber's own service: answered here. The audit has sizes and the outcome, never the text.
    if (d.builtin) {
      if (!this.llm) return { ok: false, error: 'service_unavailable', message: `服务 ${name} 没有配置` };
      const ac = new AbortController();
      const aborts = j.aborts ?? (j.aborts = new Set());
      aborts.add(ac);
      const t0 = Date.now();
      try {
        const r = await this.llm.handle(method, path, body, ac.signal);
        this.store.audit(null, 'llm.call', { ...(j.runId ? { runId: j.runId } : {}), executor: executorId ?? 'amber', status: r.status, inBytes: body.length, outChars: typeof r.body.text === 'string' ? r.body.text.length : 0, ms: Date.now() - t0, ...(r.body.persist === true ? { persist: true, sessionId: r.body.sessionId ?? null } : {}), ...(r.status !== 200 ? { error: r.body.error } : {}) });
        return { ok: true, status: r.status, contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(r.body)).toString('base64') };
      } finally { aborts.delete(ac); }
    }
    const relays = j.relays ?? (j.relays = new Set());
    const answer = this.request(d, name, method, path, headers, body, inflight).then(a => { recordSql(this.store, j.runId, name, method, path, body, a, j.grant?.mask); return a; });
    relays.add(answer);
    try { return await answer; } finally { relays.delete(answer); }
  }

  /** A query of Amber's own to a data service, with a token already signed for it. The answer's JSON. */
  async ask(name: string, token: string, path: string, data: unknown): Promise<any> {
    const d = serviceDef(name);
    if (!d || d.builtin) throw new Error(`service ${name} is not configured`);
    const a = await this.request(d, name, 'POST', path, { authorization: `Amber ${token}`, 'content-type': 'application/json' }, Buffer.from(JSON.stringify(data)), new Set());
    if (!a.ok || a.status !== 200) throw new Error(`${name}: ${a.error ?? a.status}`);
    return JSON.parse(Buffer.from(a.body ?? '', 'base64').toString('utf8'));
  }

  private request(d: NonNullable<ReturnType<typeof serviceDef>>, name: string, method: string, path: string, headers: Record<string, string>, body: Buffer, inflight: Set<import('node:http').ClientRequest>): Promise<Relayed> {
    return new Promise(resolve => {
      const req = httpRequest({ ...(d.unixSocket ? { socketPath: d.unixSocket } : { host: '127.0.0.1', port: d.tcpPort }), method, path, headers: { ...headers, 'content-length': String(body.length) }, timeout: RELAY_TIMEOUT_MS }, res => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (c: Buffer) => { n += c.length; if (n > RELAY_MAX_RESPONSE) { req.destroy(); resolve({ ok: false, error: 'too_large', message: `服务 ${name} 的单次返回超过 ${RELAY_MAX_RESPONSE / 1024 / 1024}MB，这次查询没有拿到数据。请分页查：SQL 加 ORDER BY 和 LIMIT/OFFSET，每页控制在 ${RELAY_MAX_RESPONSE / 1024 / 1024}MB 以内；能在 SQL 里汇总的先汇总，不要把明细全部取回再算` }); } else chunks.push(c); });
        // Cut off halfway: neither `end` nor the request's `error` comes. After either, this changes nothing.
        res.on('close', () => resolve({ ok: false, error: 'service_unavailable', message: `服务 ${name} 的返回中断了` }));
        res.on('error', () => { /* `close` follows */ });
        res.on('end', () => { if (n <= RELAY_MAX_RESPONSE) resolve({ ok: true, status: res.statusCode ?? 502, contentType: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('base64') }); });
      });
      inflight.add(req);
      req.on('close', () => inflight.delete(req));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', err => resolve({ ok: false, error: 'service_unavailable', message: `服务 ${name} 不可用：${err.message}` }));
      req.end(body);
    });
  }

  private finish(jobId: string, r: ScriptResult): void {
    const j = this.jobs.get(jobId);
    if (!j) return;
    clearTimeout(j.timer);
    this.jobs.delete(jobId);
    // A job that ended (result, timeout, revocation) stops its service requests too.
    for (const req of j.inflight ?? []) req.destroy(new Error('job ended'));
    for (const ac of j.aborts ?? []) ac.abort();
    if (!j.relays?.size) { j.resolve(r); return; }
    // What those requests came to is recorded before the run counts as ended.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>(res => { timer = setTimeout(() => { if (j.runId) unrecorded(j.runId); res(); }, 5000); });
    void Promise.race([Promise.allSettled([...j.relays]), late]).then(() => { clearTimeout(timer); j.resolve(r); });
  }

  /** For agents choosing script.env (`amber envs`): approved executors and their environments. Names, where
   *  they run and where they come from — not the full path lists (those are for admins). */
  agentList(): { name: string; machine: string; online: boolean; envs: { env: string; ref: string; workdir: string; source: string | null; realHome: boolean }[] }[] {
    return this.store.listExecutors().filter(e => e.status === 'approved').map(e => ({
      name: e.name, machine: e.machine, online: this.online(e),
      envs: Object.entries(e.envs).map(([k, v]) => ({ env: k, ref: `${e.name}/${k}`, workdir: v.workdir, source: v.source ?? null, realHome: v.realHome === true })),
    }));
  }

  /** Where a command's script.env points, for cards and review documents. */
  describe(env: string): string {
    const p = parseEnv(env);
    if (!p) return env;
    const e = this.store.approvedExecutor(p.executor);
    if (!e) return `执行端 ${p.executor} 的环境「${p.env}」（这个执行端还没有登记或没有批准）`;
    const d = e.envs[p.env];
    if (!d) return `执行端 ${p.executor} 的环境「${p.env}」（这个执行端没有这个环境）`;
    return `执行端 ${p.executor}（${e.machine}）的环境「${p.env}」${d.source ? `（${d.source}）` : ''}：${describeEnvAccess(d)}${d.interpreter ? `；Python ${d.interpreter}` : ''}`;
  }

  /** Runs a remote command: never on Amber's machine. */
  /** `allowHosts`: the global network allow list (every environment); the executor adds the environment's own. */
  async run(script: Script, spec: { name: string; params: unknown; script: unknown; options: unknown }, specHash: string, input: ScriptInput, opts: { allowHosts?: string[]; grant?: CallGrant; envProof?: string } = {}): Promise<ScriptResult> {
    const p = parseEnv(script.env ?? '');
    if (!p) return { ok: false, content: '', error: '执行位置（env）写得不对' };
    const e = this.store.approvedExecutor(p.executor);
    if (!e) {
      // Waiting for an admin (11-23: an environment was added and moved, the approval lapsed for 3 minutes): temporary.
      if (this.store.listExecutors().some(x => x.name === p.executor && x.status === 'pending')) return { ok: false, unreachable: true, content: '', error: `执行端 ${p.executor} 还没有被管理员批准（正在等批准，比如登记的环境刚有变化），这次没有执行` };
      return { ok: false, content: '', error: `执行端 ${p.executor} 还没有登记或没有被管理员批准` };
    }
    if (!e.envs[p.env]) return { ok: false, content: '', error: `执行端 ${p.executor} 没有环境「${p.env}」` };
    if (!this.online(e)) return { ok: false, unreachable: true, content: '', error: `执行端 ${p.executor} 离线（最后在线：${e.lastSeen ? new Date(e.lastSeen).toISOString() : '从未'}），这次没有执行` };
    if ([...this.jobs.values()].filter(j => j.executorId === e.id).length >= this.maxJobs) return { ok: false, unreachable: true, content: '', error: `执行端 ${p.executor} 正在处理的任务太多，这次没有执行，请稍后再试` };
    const jobId = randomUUID();
    // script.timeoutMs is already the effective limit for this run (engine.ts); the executor is told it too.
    const timeoutMs = (script.timeoutMs ?? 60000) + RESULT_GRACE_MS;
    // Services: only the tokens travel (engine.ts); the executor gives the script a relay port and relays the calls here.
    const envelope = this.signer.sealJob(e.id, e.boxPub, jobId, this.pickupMs * 2, { jobId, runId: input.runId, env: p.env, spec, specHash, input, timeoutMs: script.timeoutMs, allowHosts: opts.allowHosts ?? [], ...(opts.envProof ? { envProof: opts.envProof } : {}) });
    this.store.audit(input.caller.unionId, 'executor.dispatch', { runId: input.runId, executor: e.id, name: e.name, env: p.env, jobId });
    return await new Promise<ScriptResult>(resolve => {
      const calls = Object.fromEntries(Object.entries(script.services ?? {}).map(([n, u]) => [n, opts.grant?.tickets[n]?.length ?? u.calls]));
      const job: PendingJob = { runId: input.runId, executorId: e.id, picked: false, resolve, timer: setTimeout(() => {}, 0), calls, ...(opts.grant ? { grant: opts.grant } : {}) };
      const fail = (msg: string, unreachable = false) => this.finish(jobId, { ok: false, content: '', error: msg, ...(unreachable ? { unreachable } : {}) });
      job.timer = setTimeout(() => {
        if (!job.picked) return fail(`执行端 ${p.executor} 没有取走任务（可能刚刚离线），这次没有执行`, true);
        job.timer = setTimeout(() => fail(`执行端 ${p.executor} 没有在时限内返回结果`), timeoutMs);
      }, this.pickupMs);
      this.jobs.set(jobId, job);
      const w = this.waiters.get(e.id);
      if (w) { clearTimeout(w.timer); this.waiters.delete(e.id); w.resolve([envelope]); }
      else this.queues.set(e.id, [...(this.queues.get(e.id) ?? []), envelope]);
    });
  }

  /** Runs a command on Amber's own machine (no script.env) as a job like any other: the script's service calls
   *  reach the service only through its relay ports and forward(), within the declared call counts.
   *  `egress`: Amber's own network allow list (runner.ts). */
  async runLocal(script: Script, input: ScriptInput, opts: { egress?: string[]; grant?: CallGrant } = {}): Promise<ScriptResult> {
    if (script.env) return { ok: false, content: '', error: '这个应用要在执行端上运行' };
    const jobId = randomUUID();
    const calls = Object.fromEntries(Object.entries(script.services ?? {}).map(([n, u]) => [n, opts.grant?.tickets[n]?.length ?? u.calls]));
    const done = new Promise<ScriptResult>(resolve => {
      // The sandbox kills the script at its own timeout; this only covers a run that never comes back.
      const timer = setTimeout(() => this.finish(jobId, { ok: false, content: '', error: '运行没有在时限内结束' }), (script.timeoutMs ?? 60000) + RESULT_GRACE_MS);
      this.jobs.set(jobId, { runId: input.runId, executorId: null, picked: true, resolve, timer, calls, ...(opts.grant ? { grant: opts.grant } : {}) });
    });
    let relays: { ports: number[]; services?: ScriptInput['services']; close(): void } = { ports: [], close() {} };
    try {
      relays = await startRelayPorts(input.services, async req => {
        const r = await this.forward({ jobId, service: req.service, method: req.method, path: req.path, headers: req.headers, body: req.body.toString('base64') }, null);
        if (!r.ok) return { status: 502, contentType: 'application/json', body: Buffer.from(JSON.stringify({ error: r.error ?? 'relay_failed', message: r.message ?? '' })) };
        return { status: r.status ?? 502, contentType: r.contentType ?? '', body: Buffer.from(r.body ?? '', 'base64') };
      });
      runScript(script, relays.services ? { ...input, services: relays.services } : input, { egress: opts.egress, localPorts: relays.ports })
        .then(r => this.finish(jobId, r), err => this.finish(jobId, { ok: false, content: '', error: `运行失败：${(err as Error).message}` }));
    } catch (err) {
      this.finish(jobId, { ok: false, content: '', error: `运行失败：${(err as Error).message}` });
    }
    try { return await done; } finally { relays.close(); }
  }

  close(): void {
    for (const [id, w] of this.waiters) { clearTimeout(w.timer); w.resolve([]); this.waiters.delete(id); }
    for (const id of [...this.jobs.keys()]) this.finish(id, { ok: false, content: '', error: 'Amber 正在重启' });
  }
}

export function statusText(s: string): string {
  return ({ pending: '等待管理员批准', approved: '批准', rejected: '被拒绝', revoked: '被撤销' } as Record<string, string>)[s] ?? s;
}

function validateEnvs(x: unknown): Record<string, ExecutorEnv> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AmberError('invalid', 'envs 要写成 {"环境名": {"workdir": "/绝对路径"}}');
  const out: Record<string, ExecutorEnv> = {};
  const entries = Object.entries(x as Record<string, any>);
  if (!entries.length || entries.length > MAX_ENVS) throw new AmberError('invalid', `执行端要有 1–${MAX_ENVS} 个环境`);
  for (const [k, v] of entries) {
    if (!ENV_NAME.test(k)) throw new AmberError('invalid', `环境名不对：${k}`);
    const workdir = String(v?.workdir ?? '');
    if (!workdir.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(workdir) || workdir === '/' || /[\0\n\r]/.test(workdir)) throw new AmberError('invalid', `环境「${k}」的 workdir 要是绝对路径，不能是根目录：${workdir}`);
    const interpreter = v?.interpreter === undefined ? undefined : String(v.interpreter);
    if (interpreter !== undefined && (!interpreter.startsWith('/') || !/\/python(3(\.\d+)?)?$/.test(interpreter))) throw new AmberError('invalid', `环境「${k}」的 interpreter 要是 Python 的绝对路径`);
    const access = v?.access === undefined ? undefined : validateRemoteAccess(k, v.access);
    const vars = v?.vars === undefined ? undefined : validateVars(k, v.vars);
    const source = v?.source === undefined ? undefined : String(v.source).slice(0, 200);
    if (v?.realHome !== undefined && typeof v.realHome !== 'boolean') throw new AmberError('invalid', `环境「${k}」的 realHome 只能是 true/false`);
    const follow = v?.follow === undefined ? undefined : String(v.follow);
    if (follow !== undefined && (!follow.startsWith('/') || follow.length > 1024 || /[\0\n\r]/.test(follow))) throw new AmberError('invalid', `环境「${k}」的 follow 要是定义文件的绝对路径`);
    let allowHosts: string[] | undefined;
    try { allowHosts = v?.allowHosts === undefined ? undefined : validateHosts(v.allowHosts, `环境「${k}」的 allowHosts`); } catch (e) { throw new AmberError('invalid', (e as Error).message); }
    out[k] = { workdir, ...(interpreter ? { interpreter } : {}), ...(access ? { access } : {}), ...(vars ? { vars } : {}), ...(allowHosts?.length ? { allowHosts } : {}), ...(source ? { source } : {}), ...(v?.realHome === true ? { realHome: true } : {}), ...(follow ? { follow } : {}) };
  }
  return out;
}

/** The executor resolves and checks paths against its own protected dirs; here: shape, absolute, no `..`, not `/`. */
function validateRemoteAccess(env: string, x: any): NonNullable<ExecutorEnv['access']> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AmberError('invalid', `环境「${env}」的 access 格式不对`);
  const out: NonNullable<ExecutorEnv['access']> = {};
  let n = 0;
  for (const key of Object.keys(x)) if (!['readOnly', 'readWrite', 'deny'].includes(key)) throw new AmberError('invalid', `环境「${env}」的 access 里不认识的字段：${key}`);
  for (const key of ['readOnly', 'readWrite', 'deny'] as const) {
    if (x[key] === undefined) continue;
    if (!Array.isArray(x[key])) throw new AmberError('invalid', `环境「${env}」的 access.${key} 要是路径数组`);
    const list = x[key].map(String);
    for (const p of list) if (!p.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(p) || /[\0\n\r]/.test(p) || (key !== 'deny' && p === '/')) throw new AmberError('invalid', `环境「${env}」的路径不对：${p}`);
    n += list.length;
    if (list.length) out[key] = list;
  }
  if (n > MAX_ACCESS_PATHS) throw new AmberError('invalid', `环境「${env}」的路径太多（最多 ${MAX_ACCESS_PATHS} 条）`);
  return out;
}

const RESERVED_VARS = /^(PATH|HOME|TMPDIR|WORKDIR|LANG|PYTHON.*|DYLD_.*|LD_.*|NODE_OPTIONS)$/;
function validateVars(env: string, x: any): Record<string, string> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new AmberError('invalid', `环境「${env}」的 vars 格式不对`);
  const out: Record<string, string> = {};
  const entries = Object.entries(x);
  if (entries.length > 20) throw new AmberError('invalid', `环境「${env}」的环境变量太多（最多 20 个）`);
  for (const [k, v] of entries) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k) || RESERVED_VARS.test(k)) throw new AmberError('invalid', `环境「${env}」不能设置环境变量 ${k}`);
    if (typeof v !== 'string') throw new AmberError('invalid', `环境「${env}」的环境变量 ${k} 的值要是字符串`);
    const s = v;
    if (s.length > 1024 || /[\0\n\r]/.test(s)) throw new AmberError('invalid', `环境「${env}」的环境变量 ${k} 的值不对`);
    out[k] = s;
  }
  return out;
}

/** An environment's effective access: absent = {WORKDIR} read-write. */
export const effectiveAccess = (e: ExecutorEnv): NonNullable<ExecutorEnv['access']> => e.access ?? { readWrite: [e.workdir] };

/** Paths in a credential store, recognised by name on any machine (for the warning on approval cards). */
const CRED_NAMES = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.docker|\.kube|\.password-store|\.1password|\.lark-cli|\.lark-cli-bots|\.botmux|\.claude|\.claude\.json|\.codex|Keychains|Cookies|lark-cli|gh|glab-cli|gcloud|1Password)(\/|$)/;
/** Credential files inside otherwise readable toolchain dirs (denied by the sandbox baseline). */
const CRED_FILES = /\/(\.cargo\/credentials(\.toml)?|\.gem\/credentials|\.m2\/settings(-security)?\.xml|\.gradle\/gradle\.properties)$/;
export function credentialPaths(e: ExecutorEnv): string[] {
  const a = effectiveAccess(e);
  return [...(a.readWrite ?? []), ...(a.readOnly ?? [])].filter(p => CRED_NAMES.test(p) || CRED_FILES.test(p));
}

/** One line: what scripts in this environment can access. */
export function describeEnvAccess(e: ExecutorEnv): string {
  const a = effectiveAccess(e);
  const parts = [a.readWrite?.length ? `读写 ${a.readWrite.join('、')}` : '', a.readOnly?.length ? `只读 ${a.readOnly.join('、')}` : '', a.deny?.length ? `禁止 ${a.deny.join('、')}` : ''].filter(Boolean);
  return (parts.join('；') || '不能访问任何数据') + `（{WORKDIR} = ${e.workdir}）` + (e.allowHosts?.length ? `；网络白名单（经代理）：${e.allowHosts.join('、')}` : '');
}

export { showFingerprint };
