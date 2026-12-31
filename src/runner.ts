// Runs a command's script. A command is parameters + one script (D23/D26/D28): no executor
// registry, no SQL step, no multi-step. One kind of script:
//   script      — Python code, run inside a macOS sandbox built from sandbox-policy.ts (D49): system
//                 dirs and language toolchains readable, credentials and Amber's keys never. A command
//                 declares no paths: on Amber's machine it sees only its per-run temp dir (also cwd,
//                 HOME and TMPDIR); with script.env it runs on an executor with that environment's
//                 access (D51). Network is one of: none (default), internet, or a list of
//                 registered local services. A script that talks to services gets a signed execution
//                 identity token per service (D27) but no internet, so query results cannot leave.
// The script's output is content: Markdown, optionally with ```vega-lite and ```table blocks (D24/D25).
import { SECRET_NAME, MAX_SECRETS } from './secrets.ts';
import { buildPolicy, compileToSeatbelt, normalizePath, hardDenyRoots } from './sandbox-policy.ts';
import { runSandboxed } from './sandbox-run.ts';
import { EXECUTOR_NAME, ENV_NAME } from './exec-proto.ts';
import { autoQuota, QUOTA_CEILING } from './quota.ts';

export type ScriptKind = 'script';
/** Per-service declaration: how many calls one run may make (D41). One token is issued per call.
 *  `requires`: what the app needs from the service, in the service's own words. Amber keeps it with the version, shows it
 *  to the reviewers and puts it in every token; what it means, and holding the app to it, is the service's business. */
export interface ServiceUse { calls: number; requires?: string[] }
export interface Script {
  kind: ScriptKind; lang: 'python'; code: string; network?: boolean; services?: Record<string, ServiceUse>; timeoutMs?: number;
  /** Names of the command secrets this script needs (D48). Reviewed with the code; values are set separately. */
  secrets?: string[];
  /** The secrets may be set only in part (a vault): a run gets those that are set; none is required. Reviewed with the code. */
  secretsOptional?: boolean;
  /** Absolute path of the Python interpreter to use (e.g. a venv with packages), reviewed with the code. Default: the system Python. */
  interpreter?: string;
  /** Where it runs (D50): "<executor>/<environment>" — an approved executor on the machine that holds the data. Default: on Amber's machine. */
  env?: string;
  /** Runs as the person who runs it on Feishu (D54): the run gets that person's user_access_token on stdin, for lark-cli
   *  or the Feishu OpenAPI. Reviewed with the code. No internet: the network reaches Feishu only. */
  larkUser?: boolean;
  /** The output may be handed to the agent that asked (`amber read`), after the person it runs as allows it on a card in
   *  their private chat with Amber (or has allowed that agent for a while). Reviewed with the code: it should only read. */
  toAgent?: boolean;
  /** What it declares to services it does not call, for those that want to know of every app (config `declares`): a list in
   *  the service's own words, or a sentence that there is nothing. Amber keeps and shows it, and does not know what it means. */
  declares?: Record<string, string[] | string>;
  /** Names it mentions that others declared to that service, and that it does not use. */
  notUsed?: Record<string, string[]>;
}

export type Declared = Pick<Script, 'declares' | 'notUsed'>;
/** `declares` and `notUsed` as written, in an app or a page's amber.json: only the form. What they may say is up to the
 *  service (declaresWrong), and is checked when they come in, never for what is live. */
export function declaresFrom(x: { declares?: unknown; notUsed?: unknown }): Declared {
  const out: Declared = {};
  for (const key of ['declares', 'notUsed'] as const) {
    const all = x[key];
    if (all === undefined || all === null) continue;
    if (typeof all !== 'object' || Array.isArray(all)) throw new Error(`${key} 要写成 {"服务名": ["…"]}`);
    for (const [service, v] of Object.entries(all)) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(service)) throw new Error(`${key} 里的服务名不对：${service.slice(0, 40)}`);
      const text = key === 'declares' && typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
      let value: string[] | string;
      if (text && text.length <= 200) value = text;
      else if (Array.isArray(v) && v.length) value = requiresOf(service, v, key);
      else throw new Error(`${key} 里 ${service} 要写成文字的数组${key === 'declares' ? '，或者一句 200 字以内的说明' : ''}，不能写空的`);
      (out[key] ??= {} as any)[service] = value;
    }
  }
  return out;
}
/** Services that want to hear from every app and page, also those that do not call them (config `declares`). */
export const askingAll = (): string[] => Object.keys(SERVICES).filter(n => SERVICES[n].declares);
/** Of these, the ones an app says nothing to: it neither calls them nor declares. */
export const silentTo = (s: Pick<Script, 'services' | 'declares'>): string[] => askingAll().filter(n => !s.services?.[n] && !s.declares?.[n]);
/** What to write, in the services' own words. */
export const declaresHow = (services: string[]): string => services.map(n => `${n} 的要求：${SERVICES[n].declares!.how}`).join('；');
/** What a service would not take. */
export function declaresWrong(d: Declared): string | undefined {
  for (const n of new Set([...Object.keys(d.declares ?? {}), ...Object.keys(d.notUsed ?? {})])) {
    const def = SERVICES[n], v = d.declares?.[n];
    if (!def?.declares) return `declares 或 notUsed 里的服务 ${n} 不需要声明${askingAll().length ? `（需要的有：${askingAll().join('、')}）` : ''}`;
    if (typeof v === 'string' && !v.startsWith(def.declares.none)) return `declares 里 ${n} 写成一句话时，要以「${def.declares.none}」开头。${declaresHow([n])}`;
    const odd = def.requiresPattern ? [...(Array.isArray(v) ? v : []), ...(d.notUsed?.[n] ?? [])].filter(i => !new RegExp(`^(?:${def.requiresPattern})$`, 'u').test(i)) : [];
    if (odd.length) return `declares 或 notUsed 里 ${n} 的这些写法不对：${odd.slice(0, 5).join('、')}。${declaresHow([n])}`;
  }
  return undefined;
}

/** Splits script.env into executor and environment names. */
export function parseEnv(env: string): { executor: string; env: string } | undefined {
  const i = env.indexOf('/');
  if (i < 0) return undefined;
  const executor = env.slice(0, i), name = env.slice(i + 1);
  return EXECUTOR_NAME.test(executor) && ENV_NAME.test(name) ? { executor, env: name } : undefined;
}

export const MAX_SERVICE_CALLS = 80;
/** Names of the services a script declares. */
export function serviceNames(s: Pick<Script, 'services'>): string[] { return Object.keys(s.services ?? {}); }
/** Human-readable "name（N 次）" list for cards and review documents. */
export function describeServices(s: Pick<Script, 'services'>): string {
  // Data services: the number of calls is Amber's business (quota.ts), so it is not shown.
  return Object.entries(s.services ?? {}).map(([n, u]) => n === 'llm' ? `大模型 llm（把文字交给 Amber 的大模型处理，文字会发给大模型服务商；每次执行最多 ${u.calls} 次）` : autoQuota(n) ? n : `${n}（每次执行最多 ${u.calls} 次调用）`).join('、');
}

export const MAX_REQUIRES = 100;
/** Goes into a request header and onto a review page: one word each, nothing a page would read as markup. */
const REQUIRES_ITEM = /^[^\s\p{C}`<>|*[\]\\]{1,200}$/u;
const MAX_REQUIRES_BYTES = 8000;
export function requiresOf(name: string, v: unknown, key = 'requires'): string[] {
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`服务 ${name} 的 ${key} 要写成文字的数组`);
  const list = [...new Set(v as string[])];
  const bad = list.find(x => !REQUIRES_ITEM.test(x));
  if (bad !== undefined) throw new Error(`服务 ${name} 的 ${key} 里「${bad.slice(0, 40)}」不对：每项 1–200 个字符，不能有空格、换行和 \` < > | * [ ] \\`);
  if (list.length > MAX_REQUIRES || Buffer.byteLength(JSON.stringify(list)) > MAX_REQUIRES_BYTES) throw new Error(`服务 ${name} 的 ${key} 太长：最多 ${MAX_REQUIRES} 项，合计最多 ${MAX_REQUIRES_BYTES} 字节`);
  return list;
}

/** What a submission must still declare: services that ask for `requires` (config) and did not get it. Asked of drafts
 *  only, when they come in and again when they are claimed: apps already live keep running as they are. */
export function missingRequires(s: Pick<Script, 'services' | 'declares' | 'notUsed'>): string | undefined {
  for (const [n, u] of Object.entries(s.services ?? {})) {
    const what = SERVICES[n]?.requires;
    if (what && !u.requires) return `服务 ${n} 要先声明：${what}。写在 script.services 里：{"${n}": {"requires": ["…"]}}；用不到就写 []`;
  }
  const silent = silentTo(s);
  if (silent.length) return `应用没有调用 ${silent.join('、')}，也要向它声明，写在 script.declares 里：{"${silent[0]}": …}。${declaresHow(silent)}`;
  return declaresWrong(s);
}

/** For reviewers: what the app declares it needs, per service. Against `prev`: marks what is new and names what is gone,
 *  also for a service the new version no longer uses or no longer declares for (`dropped`). */
export function describeRequires(s: Pick<Script, 'services' | 'declares'>, prev?: Pick<Script, 'services' | 'declares'>): { service: string; what?: string; items: { name: string; added: boolean }[]; removed: string[]; dropped: boolean }[] {
  // The same thing for a service it calls and for one it only declares to; an app may do both.
  const said = (x: Pick<Script, 'services' | 'declares'> | undefined, n: string) => { const r = x?.services?.[n]?.requires, d = x?.declares?.[n]; return r || d ? [...new Set([...(r ?? []), ...(Array.isArray(d) ? d : [])])] : undefined; };
  return [...new Set([s, prev ?? {}].flatMap(x => [...serviceNames(x), ...Object.keys(x.declares ?? {})]))].flatMap(service => {
    const now = said(s, service), was = said(prev, service), text = s.declares?.[service];
    if (!now && !was) return [];
    const what = s.declares?.[service] ? `没有核对，由提交的智能体填写${typeof text === 'string' ? `：${text}` : ''}` : SERVICES[service]?.requires;
    return [{ service, what, items: (now ?? []).map(name => ({ name, added: !!was && !was.includes(name) })), removed: (was ?? []).filter(x => !now?.includes(x)), dropped: !now }];
  });
}

/** Local services a script may call (config: services). Only these addresses are reachable from the sandbox. */
/** executor: may be called from scripts on executors, through Amber's relay (D52). */
/** builtin: answered by Amber itself (the llm service), not forwarded anywhere. */
/** requires: new submissions must declare what they need from it (ServiceUse.requires); the text says what to write. */
/** declares: every other app and page must declare to it as well (Script.declares). */
export interface ServiceDef { audience: string; tcpPort?: number; unixSocket?: string; executor?: boolean; links?: boolean; builtin?: boolean; requires?: string; requiresPattern?: string; declares?: { none: string; how: string; names?: boolean } }
let SERVICES: Record<string, ServiceDef> = {};
export function setServices(s: Record<string, ServiceDef>): void { SERVICES = s; }
export function knownServices(): string[] { return Object.keys(SERVICES); }
export function serviceDef(name: string): ServiceDef | undefined { return SERVICES[name]; }

export const MAX_CODE_BYTES = 64 * 1024;
const PYTHON = process.env.AMBER_PYTHON ?? '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/bin/python3.9';

/** The sandbox reaches no service directly: only the local ports it is given (the job's relay ports, the egress proxy). */
function profile(script: Script, runDir: string, localPorts: number[] = []): string {
  return compileToSeatbelt(buildPolicy({ runDir }), { all: !!script.network, tcpPorts: localPorts });
}

export interface ScriptInput {
  params: Record<string, string>;
  caller: { unionId: string; chatId: string; channel: string; city?: string };
  runId: string;
  /** A trial run (claim card, new version): services return fewer rows (data-mcp: 20 per query), so a script can tell a
   *  short result from a real one. Absent in inputs built before this field existed; treat as false. */
  trial?: boolean;
  /** service name -> { tokens, tcpPort }, only for services the script declared. One single-use token per declared call.
   *  tcpPort is the job's relay port for that service (relay-port.ts), on Amber's machine and on executors alike. */
  services?: Record<string, { tokens: string[]; tcpPort?: number }>;
  /** Command secret name -> value, only the names the script declared (D48). */
  secrets?: Record<string, string>;
  /** Only for scripts that declare larkUser (D54): the caller's own Feishu user token, valid for the whole run.
   *  `env` is ready to pass to lark-cli (user identity); `cli` is lark-cli's absolute path on this machine. */
  larkUser?: { accessToken: string; appId: string; expiresAt: number; env: Record<string, string>; cli?: string; missingScopes?: string[] };
}

/** envProven: the executor checked the job's envProof (self-use without review) and it held. */
/** `unreachable`: the job never reached the executor (offline, not picked up, or full): the script did not run, so a
 *  schedule does not count it as the command failing (scheduler.ts). */
export interface ScriptResult { ok: boolean; content: string; error?: string; envProven?: boolean; unreachable?: boolean }

export function validateScript(s: unknown): Script {
  const x = s as Record<string, unknown>;
  if (x?.kind === 'script') {
    if (x.lang !== 'python') throw new Error('脚本目前只支持 python');
    if (typeof x.code !== 'string' || !x.code.trim()) throw new Error('脚本缺少代码');
    if (Buffer.byteLength(x.code) > MAX_CODE_BYTES) throw new Error('代码不能超过 64KB');
    // The hard bound (limits.ts TIMEOUT_BOUNDS). What a run really gets is capped again by the admin's maximum at run time.
    const timeoutMs = x.timeoutMs === undefined ? undefined : Math.min(Math.max(Number(x.timeoutMs) || 0, 1000), 1_800_000);
    if (Array.isArray(x.services)) throw new Error(`services 要写成 {"服务名": {"calls": 次数}}（data-mcp 不用写次数，由 Amber 自动调整）`);
    const services: Record<string, ServiceUse> = {};
    if (x.services !== undefined) {
      if (!x.services || typeof x.services !== 'object') throw new Error('services 格式不对');
      for (const [name, u] of Object.entries(x.services as Record<string, unknown>)) {
        if (!SERVICES[name]) throw new Error(`未知的服务 ${name}（可用：${knownServices().join('、') || '无'}）`);
        // Data services (quota.ts): calls may be left out — Amber sets each run's allowance itself. Written, it is a floor.
        const given = (u as { calls?: unknown })?.calls;
        const calls = given === undefined && autoQuota(name) ? 1 : given;
        const max = autoQuota(name) ? QUOTA_CEILING : MAX_SERVICE_CALLS;
        if (!Number.isInteger(calls) || (calls as number) < 1 || (calls as number) > max) throw new Error(`服务 ${name} 的 calls 必须是 1–${max} 的整数`);
        const requires = (u as { requires?: unknown })?.requires;
        services[name] = { calls: calls as number, ...(requires === undefined ? {} : { requires: requiresOf(name, requires) }) };
      }
    }
    const declared = Object.keys(services).length > 0;
    if (declared && x.network) throw new Error('调用内部服务的脚本不能同时开放外网（防止数据外传）');
    let secrets: string[] = [];
    if (x.secrets !== undefined) {
      if (!Array.isArray(x.secrets)) throw new Error('secrets 要写成密钥名称的数组，例如 ["GITLAB_TOKEN"]');
      secrets = x.secrets.map(String);
      for (const n of secrets) if (!SECRET_NAME.test(n)) throw new Error(`密钥名称 ${n} 不对：只能用大写字母、数字和下划线，以字母开头，最多 64 个字符`);
      if (new Set(secrets).size !== secrets.length) throw new Error('secrets 里有重复的名称');
      if (secrets.length > MAX_SECRETS) throw new Error(`一个应用最多声明 ${MAX_SECRETS} 个密钥`);
    }
    if (x.secretsOptional !== undefined && x.secretsOptional !== true && x.secretsOptional !== false) throw new Error('secretsOptional 只能写 true 或 false');
    if (x.secretsOptional === true && !secrets.length) throw new Error('secretsOptional 要和 secrets 一起用');
    const secretsOptional = x.secretsOptional === true;
    let env: string | undefined;
    if (x.env !== undefined) {
      env = String(x.env).trim();
      if (!parseEnv(env)) throw new Error('env 要写成 "执行端名/环境名"，例如 "ledger-mac/台账"（执行端名：小写字母、数字、连字符）');
      for (const name of Object.keys(services)) if (SERVICES[name]?.executor !== true) throw new Error(`服务 ${name} 不允许在执行端上调用（管理员可以在 Amber 配置里为它打开 executor）`);
    }
    if (x.larkUser !== undefined && x.larkUser !== true && x.larkUser !== false) throw new Error('larkUser 只能写 true 或 false');
    const larkUser = x.larkUser === true;
    // The token works on Feishu only if it can reach nothing else (D54).
    if (larkUser && x.network) throw new Error('以执行人飞书身份运行的脚本不能开放外网（令牌只能在飞书上用）');
    // Executors merge their environment's own allow list into the run's; v1 keeps the token on Amber's machine.
    if (larkUser && env) throw new Error('以执行人飞书身份运行的脚本目前只能在 Amber 本机运行，不能指定 env');
    if (x.toAgent !== undefined && x.toAgent !== true && x.toAgent !== false) throw new Error('toAgent 只能写 true 或 false');
    const toAgent = x.toAgent === true;
    if (x.sandbox !== undefined) throw new Error('应用不再声明 sandbox：能访问哪些文件由运行环境决定。需要访问数据时，用 env 选择一个运行环境');
    let interpreter: string | undefined;
    if (x.interpreter !== undefined) {
      const p = normalizePath(String(x.interpreter));
      if (hardDenyRoots().some(r => p === r || p.startsWith(r + '/'))) throw new Error(`解释器不能放在受保护的目录里：${x.interpreter}`);
      if (!/\/python(3(\.\d+)?)?$/.test(p)) throw new Error('interpreter 只能是 Python 解释器（路径以 python、python3 或 python3.x 结尾）');
      interpreter = String(x.interpreter).trim();
    }
    return { kind: 'script', lang: 'python', code: x.code, network: !!x.network, ...(declared ? { services } : {}), ...(timeoutMs ? { timeoutMs } : {}), ...(secrets.length ? { secrets } : {}), ...(secretsOptional ? { secretsOptional } : {}), ...(interpreter ? { interpreter } : {}), ...(env ? { env } : {}), ...(larkUser ? { larkUser } : {}), ...(toAgent ? { toAgent } : {}), ...declaresFrom(x) };
  }
  throw new Error('脚本类型只能是 script');
}

/** The sandboxed run on Amber's machine. Commands go through ExecutorHub.runLocal, which gives the script its relay ports.
 *  `egress`: Amber's own network allow list (admin, on the website) — the hosts a script without full internet
 *  access may still reach, through a local proxy. Scripts with "network": true reach everything anyway.
 *  `localPorts`: the job's relay ports, the only service addresses the sandbox may reach. */
export async function runScript(script: Script, input: ScriptInput, opts: { egress?: string[]; localPorts?: number[] } = {}): Promise<ScriptResult> {
  // Only sandboxed scripts exist; anything else never runs.
  if (script.kind !== 'script') return { ok: false, content: '', error: '脚本类型只能是 script' };
  // Remote commands are dispatched by the engine; never run one here without its environment.
  if (script.env) return { ok: false, content: '', error: '这个应用要在执行端上运行' };
  return runSandboxed({ code: script.code, python: script.interpreter ? normalizePath(script.interpreter) : PYTHON, profileFor: (dir, ports) => profile(script, dir, [...(opts.localPorts ?? []), ...ports]), input, timeoutMs: script.timeoutMs,
    ...(!script.network && opts.egress?.length ? { egress: opts.egress } : {}) });
}
