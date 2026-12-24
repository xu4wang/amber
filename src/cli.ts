// Operator CLI. Until the claim/review flow exists, operators can register an
// already-reviewed command directly. Every such action is written to the audit log.
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.ts';
import { Store } from './db.ts';
import type { ParamDef, Script, ScopeType } from './db.ts';
import { setServices, validateScript } from './runner.ts';
import { importDeclarations, planDeclarations } from './late-declarations.ts';
import { exportPublicKeys } from './identity.ts';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

const [, , cmd, ...rest] = process.argv;

// `keys` is read-only and handled before anything else: no config/Feishu credentials needed, no
// database opened, no key generated (D42). It writes no audit row; the export is recorded in the
// deployment record together with the kid.
if (cmd === 'keys') {
  try {
    const { kid, jwks } = exportPublicKeys(process.env.AMBER_CONFIG_DIR ?? join(homedir(), '.config', 'amber'));
    console.log(JSON.stringify(jwks));
    console.error(`kid ${kid}`);
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

const cfg = loadConfig();
// Checking a file must leave the database as it is: no tables added, nothing migrated.
const store = new Store(cfg.dataDir, { readOnly: cmd === 'declare' && !rest.includes('--apply') });
setServices(cfg.services);

function usage(): never {
  console.error(`usage:
  amber cli list
  amber cli add <command.json>     # { scopeType, chatId, ownerUnionId, name, description, params, script, options }
  amber cli retire <id>
  amber cli declare <file.json> [--apply]   # what older apps need from a service, for requests to open pages; without --apply only checks
  amber cli submit <draft.json>    # submit a draft to the running service (prints the claim info)
  amber cli keys                   # print Amber's public key set (JWKS) read straight from the signing key file`);
  process.exit(2);
}

if (cmd === 'list') {
  for (const c of store.listAll()) console.log(`${c.id}  ${c.status.padEnd(8)} ${c.scopeType.padEnd(5)} ${c.chatId}  ${c.name}`);
} else if (cmd === 'add') {
  if (!rest[0]) usage();
  const j = JSON.parse(readFileSync(rest[0], 'utf8')) as {
    scopeType: ScopeType; chatId: string; ownerUnionId: string; name: string; description?: string;
    params: ParamDef[]; script: Script; options?: { confirm?: boolean; schedulable?: boolean };
  };
  const row = store.insertCommand({ ...j, script: validateScript(j.script), description: j.description ?? '', options: { confirm: !!j.options?.confirm, schedulable: !!j.options?.schedulable }, status: 'active' });
  store.audit(null, 'operator.add_active', { id: row.id, name: row.name, chatId: row.chatId, specHash: row.specHash });
  console.log('added', row.id, row.name);
} else if (cmd === 'retire') {
  if (!rest[0]) usage();
  store.setStatus(rest[0], 'retired');
  store.audit(null, 'operator.retire', { id: rest[0] });
  console.log('retired', rest[0]);
} else if (cmd === 'declare') {
  if (!rest[0] || (rest[1] && rest[1] !== '--apply')) usage();
  const text = readFileSync(rest[0], 'utf8');
  const plan = rest[1] ? importDeclarations(store, text, cfg.services, userInfo().username) : planDeclarations(store, text, cfg.services);
  for (const r of plan.rows) console.log(`${r.commandId}  ${r.name}\n  ${r.requires.join(', ') || '(nothing)'}${r.was ? `\n  was: ${r.was.join(', ') || '(nothing)'}` : ''}`);
  for (const e of plan.errors) console.error(`✗ ${e}`);
  if (plan.errors.length) { console.error('nothing imported'); process.exit(1); }
  console.log(rest[1] ? `imported ${plan.rows.length}` : `${plan.rows.length} ok, nothing imported (add --apply)`);
} else if (cmd === 'submit') {
  const base = `http://127.0.0.1:${process.env.AMBER_API_PORT ?? 7341}`;
  const r = await fetch(`${base}/v1/drafts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: readFileSync(rest[0] ?? usage(), 'utf8') });
  console.log(r.status, JSON.stringify(await r.json(), null, 2));
  if (!r.ok) process.exit(1);
} else {
  usage();
}
