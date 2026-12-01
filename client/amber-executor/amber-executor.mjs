#!/usr/bin/env node
// Amber executor (D50): runs reviewed Amber commands on this machine, next to the data they need.
// No dependencies beyond Node ≥ 22. See docs/executor.md.
//
//   amber-executor init --name <name> [--amber <url>]     keys + config (once)
//   amber-executor init --name <name> --link --amber-key <key> [--listen 127.0.0.1:7350]
//                                                         link mode (D58): Amber connects to this machine (behind HTTPS)
//                                                         instead of the executor reaching Amber; <key> is Amber's
//                                                         public signing key (the JSON from <amber>/v1/keys, or its "x")
//   amber-executor env import <file.json> [--name <env>]  an environment from a definition file (D51): the one format,
//                                                         e.g. exported from a botmux bot by export-botmux-env.mjs
//   Environments are the files in ~/.config/amber-executor/envs/: <name>.json, one definition each (D51/D53).
//   The executor re-reads the folder every 5 minutes: a new file is a new environment (needs approval); changes
//   to an existing one's paths / vars / Python apply at once (admins notified); other changes need approval.
//   amber-executor env set <env> <dir> [--python <p>] [--readonly] [--print]   writes the simplest definition
//   amber-executor env import <file.json> [--name <env>]  checks a definition and puts it in the folder
//   amber-executor env export <env>                       prints an environment's file
//   amber-executor env show | env rm <env>
//   amber-executor status                                  register / show fingerprint and approval
//   amber-executor selftest                                checks this machine's sandbox (run after installing)
//   amber-executor run                                     long-poll Amber and run jobs (launchd runs this)
//   amber-executor install-launchd | uninstall-launchd   (macOS)
//   amber-executor install-systemd --user <user>        (Linux, as root: a system service running as <user>)
//
// Every job is signed by Amber (key pinned at init) and encrypted to this executor's key. Before
// running, the executor checks the signature, the addressee, the expiry, that it has not seen the job
// before, and recomputes the spec hash; then runs the code in a sandbox built from the environment's
// approved access (same rules as Amber, lib/ is generated from Amber's sources). Commands declare no paths.
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, renameSync, unlinkSync, realpathSync, statSync, readdirSync, lstatSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { newExecutorKeys, keyFromPem, pubB64, fingerprint, showFingerprint, signRequest, openJob, specHashOf, redact, verifyRelayResponse, verifyLinkRequest, parseAmberKey, REQUEST_SKEW_MS, EXECUTOR_NAME, ENV_NAME } from './lib/exec-proto.mjs';
import { createServer } from 'node:http';
import { randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { setSandboxContext, validateEnvAccess, buildPolicy, compileToSeatbelt, compileToBwrap, sandboxPlatform, normalizePath, hardDenyRoots, credentialGrants, describeAccess } from './lib/sandbox-policy.mjs';
import { runSandboxed } from './lib/sandbox-run.mjs';
import { validateHosts } from './lib/egress-proxy.mjs';
import { startRelayPorts } from './lib/relay-port.mjs';

export const VERSION = '1';
const DIR = process.env.AMBER_EXECUTOR_DIR ?? join(homedir(), '.config', 'amber-executor');
const ENV_DIR = join(DIR, 'envs');
const P = { envKeyMaster: join(DIR, 'env-key-master'), envCache: join(DIR, 'envs.last-good.json'), config: join(DIR, 'config.json'), sign: join(DIR, 'sign-key.pem'), box: join(DIR, 'box-key.pem'), amber: join(DIR, 'amber-key.json'), seen: join(DIR, 'seen-jobs.json') };
const DEFAULT_PYTHON = '/usr/bin/python3';
/** Jobs at once on this machine, unless config.json sets maxParallel (1–64). Amber also caps each executor;
 *  whichever is lower applies (a job over this one is refused here and fails at once). */
const MAX_PARALLEL_DEFAULT = 4;
const maxParallel = cfg => { const n = Number(cfg?.maxParallel); return Number.isInteger(n) && n >= 1 && n <= 64 ? n : MAX_PARALLEL_DEFAULT; };
const FOLLOW_MS = Number(process.env.AMBER_EXECUTOR_FOLLOW_MS) || 300_000;
const LABEL = 'com.amber.executor';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const die = m => { console.error(`amber-executor: ${m}`); process.exit(1); };
const isDir = p => { try { return statSync(p).isDirectory(); } catch { return false; } };
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const writePrivate = (p, s) => { const t = `${p}.tmp`; writeFileSync(t, s, { mode: 0o600 }); chmodSync(t, 0o600); renameSync(t, p); };

function loadConfig() {
  const c = readJson(P.config, null);
  if (!c) die(`还没初始化：先运行 amber-executor init --name <名称>（配置目录 ${DIR}）`);
  // Environments live in the envs/ folder, one definition file each (D53). Older configs kept them inside
  // config.json: move them out once, unchanged.
  if (c.envs && Object.keys(c.envs).length) {
    mkdirSync(ENV_DIR, { recursive: true, mode: 0o700 });
    for (const [name, v] of Object.entries(c.envs)) {
      const f = join(ENV_DIR, `${name}.json`);
      if (!existsSync(f)) writePrivate(f, JSON.stringify(toDef(name, v), null, 2) + '\n');
    }
    delete c.envs;
    writePrivate(P.config, JSON.stringify(c, null, 2));
  }
  c.envs = loadEnvs();
  return c;
}

/** The environments: every <name>.json in envs/. A file that does not pass the checks keeps its last good
 *  version (logged); a file that is gone removes its environment. Each entry records the file it came from. */
export function loadEnvs() {
  const cache = readJson(P.envCache, {});
  const out = {};
  let files = [];
  try { files = readdirSync(ENV_DIR).filter(f => f.endsWith('.json')).sort(); } catch { /* no folder yet */ }
  for (const f of files) {
    const name = f.slice(0, -5), file = join(ENV_DIR, f);
    if (!ENV_NAME.test(name)) { log('env file skipped (bad name)', f); continue; }
    try { out[name] = { ...buildEntry(JSON.parse(readFileSync(file, 'utf8'))), follow: file }; }
    catch (e) { log('env file not valid, keeping the last good version', f, e.message); if (cache[name]) out[name] = cache[name]; }
  }
  if (JSON.stringify(out) !== JSON.stringify(cache)) { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writePrivate(P.envCache, JSON.stringify(out)); }
  return out;
}

export function identity() {
  const sign = keyFromPem(readFileSync(P.sign, 'utf8')), box = keyFromPem(readFileSync(P.box, 'utf8'));
  const signPub = pubB64(createPublicKey(sign)), boxPub = pubB64(createPublicKey(box));
  const fp = fingerprint(signPub, boxPub);
  return { sign, box, signPub, boxPub, fp, id: fp.slice(0, 16) };
}

function amberKey() {
  const jwk = readJson(P.amber, null);
  if (!jwk) die('没有 Amber 的公钥：重新运行 init');
  return createPublicKey({ key: jwk, format: 'jwk' });
}

async function call(cfg, me, path, body, timeoutMs = 20_000) {
  if (cfg.mode === 'link') return linkCall(me, path, body, timeoutMs);
  const raw = JSON.stringify(body ?? {});
  const r = await fetch(cfg.amber + path, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', ...signRequest(me.sign, me.id, 'POST', path, raw) }, signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({ ok: false, message: `HTTP ${r.status}` }));
  if (!j.ok && r.status !== 200) throw new Error(j.message ?? j.error ?? `HTTP ${r.status}`);
  return j;
}

/** Waits before each new try to send a job's result. Exported for tests. */
export const RESULT_RETRY_MS = [2_000, 5_000, 15_000];

/** A job's result, sent again after a network blip: the script already ran, and it is not run again.
 *  Amber keeps the first answer; a repeat after that is ignored there. */
async function report(cfg, me, body) {
  for (let i = 0; ; i++) {
    try { return await call(cfg, me, '/v1/executor/result', body); } catch (e) {
      if (i >= RESULT_RETRY_MS.length) throw e;
      log('result not sent, retrying', body.jobId, e.message);
      await new Promise(r => setTimeout(r, RESULT_RETRY_MS[i]));
    }
  }
}

// ---------- link mode (D58): Amber connects here and carries our requests to its handlers

const LINK_WAIT_MS = 25_000;
const LINK_MAX_BODY = 16 * 1024 * 1024;
/** Requests waiting for Amber to take them, and those taken and waiting for Amber's answer. */
const outbox = [];
const pending = new Map();
let nextWaiters = [];
const linkNonces = new Map();
const linkState = { lastContact: 0, status: '' };

function flushNext() {
  const w = nextWaiters;
  nextWaiters = [];
  for (const f of w) f();
}

/** Same contract as call(): resolves with Amber's JSON answer, throws on a refusal. The request is signed when Amber
 *  takes it (so it is fresh however long it waited), with our own key, exactly as if we had sent it ourselves. */
function linkCall(me, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = randomBytes(12).toString('hex');
    const item = { id, path, raw: JSON.stringify(body ?? {}) };
    const timer = setTimeout(() => {
      pending.delete(id);
      const i = outbox.indexOf(item);
      if (i >= 0) outbox.splice(i, 1);
      reject(new Error(Date.now() - linkState.lastContact > 60_000 ? 'Amber 没有连上来（链接模式：检查 Amber 配置里的 executorLinks 和本机的 HTTPS 入口）' : 'Amber 没有在时限内答复'));
    }, timeoutMs);
    pending.set(id, { timer, resolve: (status, j) => {
      clearTimeout(timer);
      pending.delete(id);
      if (!j?.ok && status !== 200) reject(new Error(j?.message ?? j?.error ?? `HTTP ${status}`));
      else resolve(j);
    } });
    outbox.push(item);
    flushNext();
  });
}

/** The link API: only Amber (its signature, pinned at init, bound to our name) can take our requests or answer them. */
export function startLinkServer(cfg, me, amberPub) {
  const [host, port] = String(cfg.listen ?? '127.0.0.1:7350').split(/:(?=\d+$)/);
  const fresh = nonce => {
    const now = Date.now();
    for (const [k, t] of linkNonces) if (now - t > 2 * REQUEST_SKEW_MS) linkNonces.delete(k);
    if (linkNonces.has(nonce) || linkNonces.size > 50_000) return false;
    linkNonces.set(nonce, now);
    return true;
  };
  const server = createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    // Public: who this is (for the admin comparing fingerprints), nothing else.
    if (req.method === 'GET' && path === '/amber-link/hello') return send(200, { ok: true, service: 'amber-executor', name: cfg.name, id: me.id, fingerprint: me.fp, version: VERSION, amberConnected: Date.now() - linkState.lastContact < 60_000 });
    if (req.method !== 'POST' || (path !== '/amber-link/next' && path !== '/amber-link/reply')) return send(404, { ok: false, error: 'not_found' });
    // Bodies are read before the signature can be checked: keep them small (a reply carries a relay answer, up to 16MB).
    const limit = path === '/amber-link/next' ? 4096 : LINK_MAX_BODY;
    if (Number(req.headers['content-length'] ?? 0) > limit) { res.setHeader('connection', 'close'); return send(413, { ok: false, error: 'too_large' }); }
    const chunks = [];
    let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const nonce = verifyLinkRequest(amberPub, cfg.name, req.headers, 'POST', path, raw);
        if (!fresh(nonce)) throw new Error('重复的请求');
      } catch (e) { return send(401, { ok: false, error: 'unauthorized', message: e.message }); }
      linkState.lastContact = Date.now();
      if (path === '/amber-link/reply') {
        let b;
        try { b = JSON.parse(raw); } catch { return send(400, { ok: false, error: 'bad_json' }); }
        const p = pending.get(String(b?.id ?? ''));
        if (!p) return send(200, { ok: false });
        let j;
        try { j = JSON.parse(String(b.body ?? '')); } catch { j = { ok: false, message: '无法解析 Amber 的答复' }; }
        p.resolve(Number(b.status) || 0, j);
        return send(200, { ok: true });
      }
      // next: hand out what is waiting, or wait for something (Amber keeps several of these open).
      const take = () => {
        const items = outbox.splice(0, 8);
        // Not delivered (the connection dropped): back in line for the next one.
        res.on('close', () => { if (!res.writableFinished) outbox.unshift(...items.filter(it => pending.has(it.id))); });
        send(200, { ok: true, requests: items.map(it => ({ id: it.id, path: it.path, body: it.raw, headers: signRequest(me.sign, me.id, 'POST', it.path, it.raw) })) });
      };
      if (outbox.length) return take();
      let done = false;
      const timer = setTimeout(() => { if (done) return; done = true; nextWaiters = nextWaiters.filter(f => f !== wake); send(200, { ok: true, requests: [] }); }, LINK_WAIT_MS);
      const wake = () => { if (done) return; if (!outbox.length) { nextWaiters.push(wake); return; } done = true; clearTimeout(timer); take(); };
      nextWaiters.push(wake);
      res.on('close', () => { if (!done) { done = true; clearTimeout(timer); nextWaiters = nextWaiters.filter(f => f !== wake); } });
    });
  });
  // A public endpoint (behind HTTPS): slow or idle clients are cut off; Amber's long polls fit well inside these.
  server.headersTimeout = 10_000;
  server.requestTimeout = LINK_WAIT_MS + 30_000;
  server.maxConnections = 256;
  server.listen(Number(port), host, () => log(`link mode: listening on ${host}:${port} for Amber`));
  return server;
}

const register = (cfg, me) => call(cfg, me, '/v1/executor/register', { name: cfg.name, envs: cfg.envs, signPub: me.signPub, boxPub: me.boxPub, version: VERSION });

// ---------- jobs

/** Jobs already accepted (jobId → expiry), so a replayed envelope never runs twice, even across restarts. */
export function firstSeen(jobId, exp) {
  const now = Date.now();
  const seen = Object.fromEntries(Object.entries(readJson(P.seen, {})).filter(([, e]) => e > now));
  if (seen[jobId]) return false;
  seen[jobId] = exp;
  writePrivate(P.seen, JSON.stringify(seen));
  return true;
}

/** Everything a job must satisfy before it runs. Returns how to run it, or throws with the reason. */
export function prepare(cfg, payload) {
  if (specHashOf(payload.spec) !== payload.specHash) throw new Error('规格哈希不符（代码与审核通过的版本不一致）');
  const s = payload.spec?.script;
  if (s?.kind !== 'script' || s.lang !== 'python' || typeof s.code !== 'string') throw new Error('不支持的脚本类型');
  if (s.env !== `${cfg.name}/${payload.env}`) throw new Error(`任务的执行位置 ${s.env} 不是本执行端的环境`);
  const env = cfg.envs?.[payload.env];
  if (!env) throw new Error(`本执行端没有环境「${payload.env}」`);
  if (s.sandbox !== undefined) throw new Error('应用不再声明 sandbox：访问权限由运行环境决定');
  // Amber refuses this combination too; here it also keeps a service's port away from a script with full network.
  if (s.network && s.services && Object.keys(s.services).length) throw new Error('调用服务的应用不能同时开放外网');
  const workdir = normalizePath(env.workdir);
  if (!isDir(workdir)) throw new Error(`环境的 workdir 不是已存在的目录：${workdir}`);
  // The environment's approved access, re-checked here against this machine's protected dirs.
  const access = validateEnvAccess(env.access ?? { readWrite: [workdir] }, { workdir });
  const python = normalizePath(s.interpreter ?? env.interpreter ?? DEFAULT_PYTHON);
  if (hardDenyRoots().some(r => python === r || python.startsWith(r + '/'))) throw new Error('解释器在受保护的目录里');
  if (!/\/python(3(\.\d+)?)?$/.test(python)) throw new Error('解释器要是 Python（以 python、python3 或 python3.x 结尾）');
  const vars = checkVars(env.vars);
  // Amber sends the limit for this run (the admin's run limits applied); older Amber did not, so fall back to the app's own.
  const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs ?? s.timeoutMs) || 30000, 1000), 1_800_000);
  // The network allow list (reached through a local proxy); scripts with full internet access don't need it.
  // Amber's global list (every environment; Feishu by default) plus this environment's own.
  const hosts = [...new Set([...validateHosts(payload.allowHosts ?? []), ...validateHosts(env.allowHosts ?? [])])];
  const egress = !s.network && hosts.length ? hosts : undefined;
  return { code: s.code, python, timeoutMs, workdir, vars, egress, realHome: env.realHome === true, network: !!s.network,
    profileFor: (dir, tcpPorts = []) => compileToSeatbelt(buildPolicy({ runDir: dir, access }), { all: !!s.network, tcpPorts }),
    // Linux (D58): the same policy as bubblewrap arguments; the allowed local ports are bridged into the sandbox.
    bwrapFor: dir => compileToBwrap(buildPolicy({ runDir: dir, access }), { all: !!s.network }) };
}

const RESERVED_VARS = /^(PATH|HOME|TMPDIR|WORKDIR|LANG|PYTHON.*|DYLD_.*|LD_.*|NODE_OPTIONS)$/;
function checkVars(v) {
  const out = {};
  if (v === undefined || v === null) return out;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('vars 要写成 {"名字": "值"}');
  const entries = Object.entries(v);
  if (entries.length > 20) throw new Error('环境变量最多 20 个');
  for (const [k, x] of entries) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k) || RESERVED_VARS.test(k)) throw new Error(`环境变量 ${k} 不能设置`);
    if (typeof x !== 'string' || x.length > 1024 || /[\0\n\r]/.test(x)) throw new Error(`环境变量 ${k} 的值要是字符串，最多 1024 个字符，不能含换行`);
    out[k] = x;
  }
  return out;
}

export async function handle(cfg, me, amberPub, envelope) {
  let payload, secrets = {}, relays = { ports: [], close() {} };
  try {
    payload = openJob(amberPub, me.id, me.box, envelope);
    if (!firstSeen(envelope.jobId, envelope.exp)) return log('job replayed, ignored', envelope.jobId);
    secrets = payload.input?.secrets ?? {};
    const job = prepare(cfg, payload);
    log('job start', envelope.jobId, payload.spec.name, payload.env, `run ${payload.runId}`);
    // Declared services (D52): a local port per service, relayed to Amber; the script only reaches these ports.
    relays = await startRelays(cfg, me, amberPub, envelope.jobId, payload.input?.services);
    const input = relays.services ? { ...payload.input, services: relays.services } : payload.input;
    const sandbox = sandboxPlatform() === 'linux'
      ? { bwrapFor: job.bwrapFor, bwrapNetwork: job.network, localPorts: relays.ports }
      : { profileFor: (dir, ports) => job.profileFor(dir, [...relays.ports, ...ports]) };
    const r = await runSandboxed({ code: job.code, python: job.python, ...sandbox, input, timeoutMs: job.timeoutMs, env: { ...job.vars, WORKDIR: job.workdir }, ...(job.egress ? { egress: job.egress } : {}), ...(job.realHome ? { home: homedir() } : {}) });
    // The log never sees a secret: the error text can contain one (e.g. an exception message).
    log('job done', envelope.jobId, r.ok ? 'ok' : `failed: ${redact(r.error ?? '', secrets)}`);
    await report(cfg, me, { jobId: envelope.jobId, ok: r.ok, content: redact(r.content, secrets), ...(r.error ? { error: redact(r.error, secrets) } : {}),
      ...(payload.envProof !== undefined ? { envProven: checkEnvProof(cfg, payload) } : {}) })
      // Still unreachable after the retries: sending a failure instead would not get through either.
      .catch(e => log('result not sent', envelope.jobId, e.message));
  } catch (e) {
    log('job refused', envelope?.jobId, redact(e.message, secrets));
    // Only answer jobs that were really for us (signature checked); anything else is dropped.
    if (payload) await report(cfg, me, { jobId: envelope.jobId, ok: false, error: redact(e.message, secrets) }).catch(() => {});
  } finally {
    relays.close();
  }
}

/** One local HTTP port per declared service (lib/relay-port.mjs, the same as on Amber's own machine). Each request
 *  is passed, signed and unchanged, to Amber's relay for this job; Amber checks it and forwards it to the
 *  registered service. The script's code is the same as on Amber's own machine: services[name].tcpPort is this port. */
export function startRelays(cfg, me, amberPub, jobId, services) {
  const fail = (error, message) => ({ status: 502, contentType: 'application/json', body: Buffer.from(JSON.stringify({ error, message })) });
  return startRelayPorts(services, async req => {
    const reqId = randomBytes(16).toString('hex');
    let r;
    try {
      r = await call(cfg, me, '/v1/executor/relay', { jobId, reqId, service: req.service, method: req.method, path: req.path, headers: req.headers, body: req.body.toString('base64') }, req.service === 'llm' ? 300_000 : 75_000);   // the large model can take minutes
    } catch (e) {
      // Amber's refusals are not signed: keep their text in our log, give the script a fixed message only.
      log('relay refused', jobId, req.service, e.message);
      throw new Error('Amber 拒绝了这次转发（原因见执行端日志）');
    }
    // Only a response Amber signed for this request reaches the script (nothing on the way can alter it).
    if (!verifyRelayResponse(amberPub, jobId, reqId, r)) return fail('relay_unverified', '转发的响应签名不对');
    if (!r.ok) return fail(r.error ?? 'relay_failed', r.message ?? '');
    return { status: r.status, contentType: r.contentType, body: Buffer.from(r.body ?? '', 'base64') };
  });
}

/** Refuses a job because this executor is full; only for jobs really addressed to it. */
export async function handleBusy(cfg, me, amberPub, envelope) {
  try { openJob(amberPub, me.id, me.box, envelope); } catch { return; }
  await call(cfg, me, '/v1/executor/result', { jobId: envelope.jobId, ok: false, error: `执行端繁忙（同时最多执行 ${maxParallel(cfg)} 个任务），这次没有执行` }).catch(() => {});
}

async function runLoop() {
  const cfg = loadConfig();
  const me = identity();
  const amberPub = amberKey();
  setSandboxContext({ configDir: DIR });
  log(`amber-executor ${cfg.name} (${me.id}) → ${cfg.mode === 'link' ? 'link mode, Amber connects here' : cfg.amber}; environments: ${Object.keys(cfg.envs ?? {}).join(', ') || 'none'}`);
  if (cfg.mode === 'link') startLinkServer(cfg, me, amberPub);
  let running = 0, lastStatus = '', lastFollow = Date.now();
  refreshEnvs(cfg);
  /** Starts every job in a poll answer, whatever state we thought we were in. */
  const take = r => {
    for (const job of r?.jobs ?? []) {
      // Full: answer at once so the run fails now, not after the result timeout.
      if (running >= maxParallel(cfg)) { log('busy, job refused', job.jobId); handleBusy(cfg, me, amberPub, job); continue; }
      running++;
      handle(cfg, me, amberPub, job).finally(() => { running--; });
    }
  };
  for (;;) {
    try {
      // Followed files are re-read in every state, so a pending request carries the latest content.
      if (Date.now() - lastFollow > FOLLOW_MS) { lastFollow = Date.now(); refreshEnvs(cfg); }
      const reg = await register(cfg, me);
      if (reg.status !== 'approved') {
        if (reg.status !== lastStatus) log(`status: ${reg.status}; fingerprint ${showFingerprint(me.fp)}`);
        lastStatus = reg.status;
        // Pending: wait on Amber (it answers as soon as an admin decides). Rejected / revoked: idle.
        // The approval can land between our register and this poll; the poll then answers as approved and
        // may carry jobs — those are ours (already marked picked up on Amber's side), never drop them.
        if (reg.status === 'pending') take(await call(cfg, me, '/v1/executor/poll', {}, 60_000));
        else await new Promise(r => setTimeout(r, 600_000));
        continue;
      }
      if (lastStatus !== 'approved') log('approved; waiting for jobs');
      lastStatus = 'approved';
      for (;;) {
        const r = await call(cfg, me, '/v1/executor/poll', {}, 60_000);
        take(r);
        if (r.status !== 'approved') break;
        // Followed files: re-read now and then; a change goes back through register (Amber applies or asks).
        if (Date.now() - lastFollow > FOLLOW_MS) { lastFollow = Date.now(); if (refreshEnvs(cfg)) break; }
      }
    } catch (e) {
      log('error', e.message);
      await new Promise(r => setTimeout(r, 5_000));
    }
  }
}

// ---------- setup

/** Amber's public signing key given by hand (link mode: this machine may not reach Amber). */
function amberKeyArg(s) {
  try { return parseAmberKey(s); } catch (e) { die(e.message); }
}

async function initLink(args, name) {
  const key = flag(args, '--amber-key');
  if (!key) die('链接模式要用 --amber-key 给出 Amber 的签名公钥（Amber 的 /v1/keys 返回的 JSON，或其中的 x；向 Amber 管理员要）');
  const listen = flag(args, '--listen') ?? '127.0.0.1:7350';
  if (!/^[\w.:[\]-]+:\d{2,5}$/.test(listen)) die('--listen 要写成 地址:端口，例如 127.0.0.1:7350');
  const jwk = amberKeyArg(existsSync(key) ? readFileSync(key, 'utf8') : key);
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);
  if (!existsSync(P.sign) || !existsSync(P.box)) { const k = newExecutorKeys(); writePrivate(P.sign, k.signKey); writePrivate(P.box, k.boxKey); }
  const prev = readJson(P.amber, null);
  if (prev && prev.x !== jwk.x && !args.includes('--repin')) die('Amber 的公钥和之前记下的不一样。确认 Amber 换过签名密钥后，加 --repin 重新记录');
  writePrivate(P.amber, JSON.stringify(jwk));
  const { amber: _a, ...rest } = readJson(P.config, {});
  writePrivate(P.config, JSON.stringify({ ...rest, name, mode: 'link', listen }, null, 2));
  const me = identity();
  console.log(`已初始化 ${DIR}（链接模式）\n执行端：${name}\n监听：${listen}（用 nginx 等把一个 HTTPS 地址转发到这里）\nAmber 签名公钥：已记录\n公钥指纹：${showFingerprint(me.fp)}\n\n下一步：amber-executor env set <环境名> <目录>；启动服务（Linux：amber-executor install-systemd --user <用户>）；请 Amber 管理员在配置的 executorLinks 里加上 {"name": "${name}", "url": "https://<你的地址>"}，再核对上面的指纹批准。`);
}

async function init(args) {
  const name = flag(args, '--name');
  if (args.includes('--link')) {
    if (!name || !EXECUTOR_NAME.test(name)) die('要用 --name 给执行端起名：小写字母、数字、连字符');
    return initLink(args, name);
  }
  let url = flag(args, '--amber') ?? process.env.AMBER_URL ?? readJson(join(homedir(), '.config', 'amber-client.json'), {}).url;
  if (!name || !EXECUTOR_NAME.test(name)) die('要用 --name 给执行端起名：小写字母、数字、连字符，例如 --name ledger-mac');
  if (!url) die('要用 --amber 指定 Amber 的地址（和 amber 命令用的地址相同）');
  url = String(url).replace(/\/+$/, '').replace(/\/v1\/drafts$/, '');
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);
  if (!existsSync(P.sign) || !existsSync(P.box)) {
    const k = newExecutorKeys();
    writePrivate(P.sign, k.signKey);
    writePrivate(P.box, k.boxKey);
  }
  const r = await fetch(`${url}/v1/keys`, { signal: AbortSignal.timeout(10_000) }).then(x => x.json()).catch(e => die(`连不上 Amber（${url}）：${e.message}`));
  const jwk = r?.keys?.[0];
  if (jwk?.kty !== 'OKP' || jwk?.crv !== 'Ed25519') die('Amber 返回的公钥不对');
  const prev = readJson(P.amber, null);
  if (prev && prev.x !== jwk.x && !args.includes('--repin')) die('Amber 的公钥和之前记下的不一样。确认 Amber 换过签名密钥后，加 --repin 重新记录');
  writePrivate(P.amber, JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x }));
  const cfg = { ...readJson(P.config, {}), amber: url, name };
  writePrivate(P.config, JSON.stringify(cfg, null, 2));
  const me = identity();
  console.log(`已初始化 ${DIR}\n执行端：${name}\nAmber：${url}（签名公钥 ${jwk.kid ?? ''} 已记录）\n公钥指纹：${showFingerprint(me.fp)}\n\n下一步：amber-executor env set <环境名> <目录>，然后 amber-executor status 申请登记。`);
}

/** The one way an environment gets into the config: a definition in the JSON format (D51), whatever made it.
 *  Throws with a message for the person (or the follow loop, which keeps the old entry). */
export function buildEntry(def) {
  if (!def || typeof def !== 'object') throw new Error('定义要是 JSON 对象');
  if (def.format !== undefined && def.format !== 'amber-env/1') throw new Error(`不认识的格式版本：${def.format}（只支持 amber-env/1）`);
  if (!def.workdir || typeof def.workdir !== 'string') throw new Error('定义缺少 workdir');
  if (/(^|\/)\.\.(\/|$)/.test(def.workdir)) throw new Error(`workdir 不能含 ..：${def.workdir}`);
  const workdir = normalizePath(def.workdir);
  if (!isDir(workdir)) throw new Error(`workdir 不是已存在的目录：${workdir}`);
  const access = validateEnvAccess(def.access ?? { readWrite: [workdir] }, { workdir });
  checkVars(def.vars);
  const python = def.python ?? def.interpreter;
  let interpreter;
  if (python !== undefined) {
    interpreter = normalizePath(String(python));
    if (!/\/python(3(\.\d+)?)?$/.test(interpreter)) throw new Error(`python 要是 Python 解释器的绝对路径（文件名是 python、python3 或 python3.x）：${python}`);
  }
  if (def.realHome !== undefined && typeof def.realHome !== 'boolean') throw new Error('realHome 只能是 true 或 false');
  if (def.source !== undefined && typeof def.source !== 'string') throw new Error('source 要是字符串');
  const allowHosts = def.allowHosts === undefined ? [] : validateHosts(def.allowHosts);
  return { workdir, ...(interpreter ? { interpreter } : {}), access, ...(def.vars && Object.keys(def.vars).length ? { vars: def.vars } : {}), ...(allowHosts.length ? { allowHosts } : {}), ...(def.source ? { source: def.source.slice(0, 200) } : {}), ...(def.realHome === true ? { realHome: true } : {}) };
}

/** Writes a definition into envs/ after checking it (the running executor picks it up). */
function writeDef(def, name) {
  if (!name || !ENV_NAME.test(name)) die('环境名不对：用 --name 指定，或写在定义里的 name');
  let entry;
  try { entry = buildEntry(def); } catch (e) { die(e.message); }
  mkdirSync(ENV_DIR, { recursive: true, mode: 0o700 });
  writePrivate(join(ENV_DIR, `${name}.json`), JSON.stringify({ ...def, name }, null, 2) + '\n');
  const cred = credentialGrants(entry.access);
  console.log(`环境「${name}」：${describeAccess(entry.access)}${cred.length ? `\n注意：含凭证路径 ${cred.join('、')}` : ''}\n已写入 ${join(ENV_DIR, `${name}.json`)}`);
}

// Environment keys (self-use without review): an environment exported from a botmux bot (source "botmux:…") is that
// bot's own sandbox. Its key sits in its workdir, so whatever can read the workdir — the bot's agent — can prove a
// draft comes from inside the environment: `amber submit` puts an HMAC of the environment and the code in the draft,
// and the executor checks it on the trial run. The keys derive from a master secret in this config dir, which no
// environment can open; nothing secret goes over the network.
export const envKeyEligible = env => typeof env?.source === 'string' && env.source.startsWith('botmux:');
function envKeyMaster() {
  try { const k = readFileSync(P.envKeyMaster, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(k)) return k; } catch { /* first use */ }
  const k = randomBytes(32).toString('hex');
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writePrivate(P.envKeyMaster, k);
  return k;
}
export const envKeyOf = name => createHmac('sha256', envKeyMaster()).update(`amber-env-key:v1\n${name}`).digest('hex');
export const envKeyFile = (env, name) => join(normalizePath(env.workdir), '.amber', `env-${name}.key`);

const real = p => { try { return realpathSync(p); } catch { return p; } };
const inside = (p, root) => p === root || p.startsWith(root === '/' ? '/' : `${root}/`);
/** Could a script in another environment of this executor read this environment's key? Then the key would prove
 *  nothing about who submitted (that environment could sign for this one), so there is no key at all. */
export function envKeyExposed(cfg, name) {
  const f = real(join(normalizePath(cfg.envs[name].workdir), '.amber'));
  for (const [other, o] of Object.entries(cfg.envs ?? {})) {
    if (other === name) continue;
    // That environment's whole sandbox policy, baseline grants included (the same rules a run gets).
    let rules;
    try { const w = normalizePath(o.workdir); rules = buildPolicy({ runDir: join(DIR, 'no-run'), access: validateEnvAccess(o.access ?? { readWrite: [w] }, { workdir: w }) }).rules; } catch { return true; }
    // The deepest rule covering .amber decides (as in the sandbox); any readable rule below it opens part of it.
    const cover = rules.filter(r => inside(f, real(r.path))).sort((x, y) => y.path.length - x.path.length)[0];
    if (cover && cover.access !== 'deny') return true;
    if (rules.some(r => r.access !== 'deny' && inside(real(r.path), f) && real(r.path) !== f)) return true;
  }
  return false;
}
const keyUsable = (cfg, name) => envKeyEligible(cfg.envs?.[name]) && !envKeyExposed(cfg, name);

/** Writes a new file without following a link someone put at its name (the workdir belongs to the bot). */
function writeFresh(p, s) {
  const t = `${p}.tmp`;
  try { unlinkSync(t); } catch { /* not there */ }
  writeFileSync(t, s, { mode: 0o600, flag: 'wx' });
  renameSync(t, p);
}

/** Puts each eligible environment's key in its workdir (again, if someone deleted or changed it). */
export function writeEnvKeys(cfg) {
  for (const [name, env] of Object.entries(cfg.envs ?? {})) {
    if (!envKeyEligible(env)) continue;
    const f = envKeyFile(env, name), d = join(f, '..');
    try {
      if (envKeyExposed(cfg, name)) {
        // Another environment reaches this workdir: take back a key written earlier.
        try { if (lstatSync(d).isDirectory()) unlinkSync(f); } catch { /* none */ }
        log('environment key not written: another environment can read', d);
        continue;
      }
      // The bot controls its workdir: .amber must be a real directory there, not a link to somewhere else.
      if (!existsSync(d)) mkdirSync(d, { mode: 0o700 });
      const st = lstatSync(d);
      if (!st.isDirectory() || st.isSymbolicLink() || real(d) !== join(real(normalizePath(env.workdir)), '.amber')) throw new Error(`${d} 不是 workdir 里的目录`);
      let madeIgnore = false;
      try { writeFileSync(join(d, '.gitignore'), '*\n', { flag: 'wx' }); madeIgnore = true; } catch { /* there already */ }
      const k = `${envKeyOf(name)}\n`;
      let cur = '';
      try { if (lstatSync(f).isFile()) cur = readFileSync(f, 'utf8'); } catch { /* not there yet */ }
      const wrote = cur !== k;
      if (wrote) writeFresh(f, k);
      // The bot could swap .amber for a link between the check and the writes: whatever landed elsewhere is removed.
      if (real(d) !== join(real(normalizePath(env.workdir)), '.amber')) {
        // Only what this pass created there (never a file that was already in that directory).
        for (const x of [...(wrote ? [f] : []), ...(madeIgnore ? [join(d, '.gitignore')] : [])]) try { unlinkSync(x); } catch { /* gone */ }
        throw new Error(`${d} 在写入时被换成了链接`);
      }
    } catch (e) { log('environment key not written', name, e.message); }
  }
}

/** Does the job's envProof show its draft came from inside the environment? (see writeEnvKeys) */
export function checkEnvProof(cfg, payload) {
  const env = cfg.envs?.[payload.env], s = payload.spec?.script;
  if (!env || !keyUsable(cfg, payload.env) || typeof payload.envProof !== 'string' || !/^[0-9a-f]{64}$/.test(payload.envProof) || typeof s?.code !== 'string') return false;
  const msg = `amber-env-proof:v1\n${s.env}\n${createHash('sha256').update(s.code, 'utf8').digest('hex')}`;
  const want = createHmac('sha256', envKeyOf(payload.env)).update(msg).digest();
  return timingSafeEqual(want, Buffer.from(payload.envProof, 'hex'));
}

/** Re-reads envs/; true when anything changed (the caller re-registers; Amber applies or asks for approval). */
export function refreshEnvs(cfg) {
  writeEnvKeys(cfg);
  const next = loadEnvs();
  if (JSON.stringify(next) === JSON.stringify(cfg.envs ?? {})) return false;
  log('environments changed:', Object.keys(next).join(', ') || 'none');
  cfg.envs = next;
  writeEnvKeys(cfg);
  return true;
}

/** A stored environment as a definition (the same JSON format; re-importable). */
function toDef(name, v) {
  return { format: 'amber-env/1', name, workdir: v.workdir, ...(v.interpreter ? { python: v.interpreter } : {}), access: v.access ?? { readWrite: [v.workdir] },
    ...(v.vars ? { vars: v.vars } : {}), ...(v.allowHosts ? { allowHosts: v.allowHosts } : {}), ...(v.realHome ? { realHome: true } : {}), ...(v.source ? { source: v.source } : {}) };
}

function envCmd(args) {
  const cfg = loadConfig();
  const [op, name, dir] = args;
  if (op === 'set') {
    // Shorthand for the simplest definition: one directory, read-write (or read-only).
    if (!name || !ENV_NAME.test(name) || !dir) die('用法：amber-executor env set <环境名> <目录> [--python <解释器>] [--readonly] [--print]');
    const python = flag(args, '--python');
    const def = { format: 'amber-env/1', name, workdir: normalizePath(dir), ...(python ? { python: normalizePath(python) } : {}),
      access: args.includes('--readonly') ? { readOnly: ['{WORKDIR}'] } : { readWrite: ['{WORKDIR}'] } };
    if (args.includes('--print')) return void console.log(JSON.stringify(def, null, 2));
    writeDef(def, name);
  } else if (op === 'import') {
    if (!name || !existsSync(name)) die('用法：amber-executor env import <定义文件.json> [--name <环境名>]');
    let def;
    try { def = JSON.parse(readFileSync(name, 'utf8')); } catch (e) { die(`定义文件不是合法的 JSON：${e.message}`); }
    writeDef(def, flag(args, '--name') ?? def?.name);
  } else if (op === 'export') {
    const f = join(ENV_DIR, `${name}.json`);
    if (!name || !existsSync(f)) die(`没有环境「${name}」`);
    return void console.log(readFileSync(f, 'utf8').trimEnd());
  } else if (op === 'show') {
    console.log(`环境文件夹：${ENV_DIR}`);
    for (const [k, v] of Object.entries(cfg.envs ?? {})) console.log(`${k}：{WORKDIR} = ${v.workdir}；${describeAccess(v.access ?? { readWrite: [v.workdir] })}${v.vars ? `；变量 ${Object.keys(v.vars).join('、')}` : ''}${v.source ? `（${v.source}）` : ''}`);
    return;
  } else if (op === 'rm') {
    const f = join(ENV_DIR, `${name}.json`);
    if (!name || !existsSync(f)) die(`没有环境「${name}」`);
    unlinkSync(f);
    console.log(`已删除 ${f}`);
  } else die('用法：amber-executor env set|import|export|show|rm …');
  console.log(`环境文件夹 ${ENV_DIR} 里的文件就是全部环境。正在运行的执行端 5 分钟内会自动读到变化；要马上生效，重启它：${process.platform === 'linux' ? 'sudo systemctl restart amber-executor' : `launchctl kickstart -k gui/${process.getuid()}/${LABEL}`}。新增的环境和超出范围的修改要管理员批准。`);
}

async function status() {
  const cfg = loadConfig();
  const me = identity();
  if (cfg.mode === 'link') {
    // Link mode: only the running service talks to Amber; ask it.
    const h = await fetch(`http://${cfg.listen}/amber-link/hello`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(() => null);
    return void console.log(`执行端：${cfg.name}（${me.id}，链接模式）\n监听：${cfg.listen}${h ? '' : '（服务没有在运行）'}\n环境：${Object.entries(cfg.envs ?? {}).map(([k, v]) => `${k} = ${v.workdir}`).join('；') || '（无）'}\n公钥指纹：${showFingerprint(me.fp)}\nAmber：${h?.amberConnected ? '已连上' : '还没连上（等 Amber 管理员在 executorLinks 里加上本机地址）'}\n批准状态在服务日志里（status: …），或问 Amber 管理员。`);
  }
  const r = await register(cfg, me).catch(e => die(e.message));
  const text = { pending: '等待管理员批准（管理员会收到 Amber 的卡片，请让对方核对下面的指纹）', approved: '已批准', rejected: '已被拒绝（要重新申请：删除配置目录里的两个密钥文件后重新 init）', revoked: '已被撤销（同上）' }[r.status] ?? r.status;
  console.log(`执行端：${cfg.name}（${me.id}）\nAmber：${cfg.amber}\n环境：${Object.entries(cfg.envs ?? {}).map(([k, v]) => `${k} = ${v.workdir}`).join('；') || '（无）'}\n公钥指纹：${showFingerprint(me.fp)}\n状态：${text}`);
}

function launchd(install) {
  const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  try { execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
  // bootout returns before the job is gone; bootstrapping too early fails with "5: Input/output error".
  for (let i = 0; i < 50; i++) {
    try { execFileSync('launchctl', ['print', `${domain}/${LABEL}`], { stdio: 'ignore' }); } catch { break; }
    execFileSync('sleep', ['0.2']);
  }
  if (!install) { if (existsSync(plist)) unlinkSync(plist); return console.log('已停止并移除'); }
  loadConfig();
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const self = fileURLToPath(import.meta.url);
  // A stable path for node: process.execPath is the versioned Cellar path, which disappears when Homebrew upgrades node.
  const node = ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find(p => { try { return realpathSync(p) === realpathSync(process.execPath); } catch { return false; } }) ?? process.execPath;
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${esc(node)}</string><string>${esc(self)}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>AMBER_EXECUTOR_DIR</key><string>${esc(DIR)}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(join(DIR, 'executor.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(join(DIR, 'executor.log'))}</string>
</dict></plist>
`);
  execFileSync('launchctl', ['bootstrap', domain, plist]);
  console.log(`已安装并启动（${plist}）。日志：${join(DIR, 'executor.log')}`);
}

/** Runs a few scripts in this machine's sandbox and checks what they can and cannot reach. Exit code 1 when any
 *  protection does not hold (or the sandbox cannot start: on Linux, bubblewrap and unprivileged user namespaces). */
async function selftest() {
  const { mkdtempSync, rmSync: rm } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'amber-selftest-')));
  writeFileSync(join(work, 'data.txt'), 'ok');
  const outside = realpathSync(mkdtempSync(join(homedir(), '.amber-selftest-')));
  writeFileSync(join(outside, 'x.txt'), 'x');
  const access = validateEnvAccess({ readWrite: ['{WORKDIR}'] }, { workdir: work });
  const linux = sandboxPlatform() === 'linux';
  const run = (code, egress) => runSandboxed({ code, python: DEFAULT_PYTHON, input: {}, timeoutMs: 20000, env: { WORKDIR: work }, ...(egress ? { egress } : {}),
    ...(linux ? { bwrapFor: dir => compileToBwrap(buildPolicy({ runDir: dir, access }), { all: false }) } : { profileFor: (dir, ports) => compileToSeatbelt(buildPolicy({ runDir: dir, access }), { all: false, tcpPorts: ports }) }) });
  const tryRead = p => `try:\n    open(${JSON.stringify(p)}).read(); print("READ")\nexcept Exception as e:\n    print("blocked", type(e).__name__)`;
  const checks = [
    ['运行环境里的文件能读', tryRead(join(work, 'data.txt')), o => o.includes('READ')],
    ['环境以外的文件读不到', tryRead(join(outside, 'x.txt')), o => o.includes('blocked')],
    ['执行端自己的密钥读不到', tryRead(P.sign), o => o.includes('blocked')],
    ['SSH 密钥目录读不到', tryRead(join(homedir(), '.ssh', 'authorized_keys')), o => o.includes('blocked')],
    ['不能直接联网', 'import socket\ntry:\n    socket.create_connection(("1.1.1.1", 443), timeout=5); print("CONNECTED")\nexcept Exception as e:\n    print("blocked", type(e).__name__)', o => o.includes('blocked')],
    ['经代理只能访问白名单（open.feishu.cn 可以，example.com 不行）', 'import urllib.request\ndef t(h):\n    try:\n        return urllib.request.urlopen("https://%s/" % h, timeout=10).status\n    except Exception as e:\n        return type(e).__name__\nprint(t("open.feishu.cn"), t("example.com"))', o => /^\d{3} /.test(o.trim()) && !/^\d{3} \d{3}$/.test(o.trim()), ['open.feishu.cn']],
  ];
  let bad = 0;
  for (const [name, code, okIf, egress] of checks) {
    const r = await run(code, egress);
    const o = r.ok ? r.content : `ERROR ${r.error}`;
    const pass = r.ok && okIf(o);
    if (!pass) bad++;
    console.log(`${pass ? '✓' : '✗'} ${name}：${o.trim().slice(0, 200)}`);
  }
  rm(work, { recursive: true, force: true });
  rm(outside, { recursive: true, force: true });
  console.log(bad ? `\n${bad} 项没有通过` : '\n全部通过');
  process.exit(bad ? 1 : 0);
}

/** Linux: a systemd service running the executor as `user` (never root: the sandbox relies on an ordinary account). */
function systemd(args) {
  const user = flag(args, '--user');
  if (process.getuid() !== 0) die('要用 root 运行（写 /etc/systemd/system）');
  if (!user || user === 'root') die('要用 --user 指定运行执行端的普通用户（不能是 root），例如 --user amber-runner');
  const home = execFileSync('getent', ['passwd', user]).toString().split(':')[5];
  if (!home) die(`没有用户 ${user}`);
  const dir = process.env.AMBER_EXECUTOR_DIR ?? join(home, '.config', 'amber-executor');
  const unit = '/etc/systemd/system/amber-executor.service';
  writeFileSync(unit, `[Unit]
Description=Amber executor (${user})
After=network-online.target
Wants=network-online.target

[Service]
User=${user}
Environment=AMBER_EXECUTOR_DIR=${dir}
Environment=HOME=${home}
ExecStart=${process.execPath} ${fileURLToPath(import.meta.url)} run
Restart=always
RestartSec=5
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`);
  execFileSync('systemctl', ['daemon-reload']);
  execFileSync('systemctl', ['enable', '--now', 'amber-executor.service']);
  console.log(`已安装并启动 ${unit}（以 ${user} 运行，配置目录 ${dir}）。日志：journalctl -u amber-executor -f`);
}

function flag(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; }

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...args] = process.argv.slice(2);
  // Our own config dir is protected in every command, not only while running jobs.
  setSandboxContext({ configDir: DIR });
  const run = { init: () => init(args), env: () => envCmd(args), status, run: runLoop, 'install-launchd': () => launchd(true), 'uninstall-launchd': () => launchd(false), 'install-systemd': () => systemd(args), selftest }[cmd];
  if (!run) { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(cmd ? 1 : 0); }
  await run();
}
