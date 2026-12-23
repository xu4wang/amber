// Which warehouse tables a query reads, from its text (ClickHouse SQL). Used to work out, later, which tables a
// person needs before they can see a report. It reads the SQL that was really sent, so names a script puts together
// at run time are already filled in. Whatever it cannot be sure about goes into `unresolved` — never silently
// dropped, because a missing table would later read as "this person lacks nothing".

export interface SqlTables {
  /** `db.table`, in order of appearance, without duplicates. */
  tables: string[];
  /** What was read but could not be tied to a table: a name without its database, a table function, a dictionary. */
  unresolved: string[];
}

/** s, e: where it is in the SQL. */
interface Tok { t: 'id' | 'str' | 'num' | 'op'; v: string; quoted?: boolean; s: number; e: number }

function tokens(sql: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i], s = i;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' && (sql[i + 1] === ' ' || sql[i + 1] === '!') || c === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; } else if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; } else i++;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let v = '';
      i++;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) { v += sql[i + 1]; i += 2; continue; }
        if (sql[i] === c) { if (sql[i + 1] === c) { v += c; i += 2; continue; } break; }
        v += sql[i++];
      }
      i++;
      out.push(c === "'" ? { t: 'str', v, s, e: i } : { t: 'id', v, quoted: true, s, e: i });
      continue;
    }
    // Database and table names may be Chinese; a name may start with a digit only after a dot.
    let m = /^[\p{L}_$][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 256));
    if (!m && out.at(-1)?.v === '.' && out.at(-1)?.t === 'op') m = /^[\p{L}\p{N}_$]+/u.exec(sql.slice(i, i + 256));
    if (m) { out.push({ t: 'id', v: m[0], s, e: i + m[0].length }); i += m[0].length; continue; }
    m = /^\d[\p{L}\p{N}_]*(\.\d+)?/u.exec(sql.slice(i, i + 256));
    if (m) { out.push({ t: 'num', v: m[0], s, e: i + m[0].length }); i += m[0].length; continue; }
    out.push({ t: 'op', v: c, s, e: i + 1 });
    i++;
  }
  return out;
}

/** Table functions that read no stored table. */
const NO_TABLE = new Set(['numbers', 'numbers_mt', 'zeros', 'zeros_mt', 'values', 'generaterandom', 'generateseries', 'generate_series', 'null', 'view', 'format']);
/** Functions that read a dictionary or a join table named in their first argument. */
const LOOKUP = /^(dict(get|has|isin)|joinget)/i;
/** Words that may follow a table in FROM without being its alias. */
const AFTER_TABLE = new Set(['final', 'sample', 'prewhere', 'where', 'group', 'order', 'limit', 'having', 'union', 'intersect', 'except', 'settings', 'format', 'window', 'qualify', 'offset', 'fetch', 'array', 'join', 'inner', 'left', 'right', 'full', 'cross', 'global', 'any', 'all', 'asof', 'semi', 'anti', 'paste', 'on', 'using', 'with', 'into']);
/** Words that end the FROM part. OFFSET is not one: it also belongs to SAMPLE, and no comma that lists tables follows it otherwise. */
const ENDS_FROM = new Set(['prewhere', 'where', 'group', 'order', 'limit', 'having', 'union', 'intersect', 'except', 'settings', 'format', 'window', 'qualify', 'fetch', 'into', 'select']);
/** Table functions that take an address, an account or a key. */
const OUTSIDE = /^(remote|remotesecure|cluster|clusterallreplicas|mysql|postgresql|mongodb|redis|jdbc|odbc|sqlite|s3|s3cluster|gcs|oss|cosn|url|urlcluster|hdfs|hdfscluster|azureblobstorage\w*|deltalake\w*|iceberg\w*|hudi\w*|paimon\w*|file|filecluster|executable|input|ytsaurus|arrowflight|encrypt|decrypt|aes_\w+|trydecrypt|hmac)$/i;
/** Text that is a key by its looks: JWT, private key block, cloud and API key prefixes, long mixed strings. */
const KEY_SHAPE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|\beyJ[\w-]{8,}\.[\w-]+(\.[\w-]*)?|\b(AKIA|AKID|LTAI|ghp_|gho_|github_pat_|glpat-|sk-|xox[abp]-)[\w-]{12,}|(?<![\w+/=-])(?=[\w+/-]*[A-Za-z])(?=[\w+/-]*\d)[A-Za-z0-9+/_-]{40,}={0,2}(?![\w+/=-])/g;

/** The SQL without what may be a credential: text arguments of functions that reach outside systems or encrypt, and key-like text. */
export function hideCredentials(sql: string): string {
  const T = tokens(sql);
  let out = '', at = 0, inside = 0;
  for (let i = 0; i < T.length; i++) {
    const open = T[i].t === 'op' && T[i].v === '(', close = T[i].t === 'op' && T[i].v === ')';
    if (inside) { if (open) inside++; else if (close) inside--; else if (T[i].t === 'str') { out += sql.slice(at, T[i].s) + "'***'"; at = T[i].e; } }
    else if (open && T[i - 1]?.t === 'id' && OUTSIDE.test(T[i - 1].v)) inside = 1;
  }
  // A long name (quoted or not) is a name, not a key: only text and comments are searched for the last, loose shape.
  const rest = out + sql.slice(at);
  return rest.replace(KEY_SHAPE, (m, ...a) => {
    const pos = a.at(-2) as number;
    return /^[\p{L}\p{N}_]+$/u.test(m) && m.includes('_') && rest[pos - 1] !== "'" ? m : '***';
  });
}

export function sqlTables(sql: string): SqlTables {
  const T = tokens(sql);
  const tables = new Set<string>(), unresolved = new Set<string>();
  const is = (i: number, w: string) => T[i]?.t === 'id' && !T[i].quoted && T[i].v.toLowerCase() === w;
  const op = (i: number, v: string) => T[i]?.t === 'op' && T[i].v === v;
  /** Index just past the bracket that opens at i. */
  const past = (i: number) => {
    let d = 0;
    for (let k = i; k < T.length; k++) { if (op(k, '(')) d++; else if (op(k, ')') && --d === 0) return k + 1; }
    return T.length;
  };

  // WITH name AS (SELECT …): the name stands for that subquery inside the query (and brackets) it belongs to.
  // WITH (SELECT …) AS name and WITH expr AS name are values, not tables, and are never read with FROM.
  const ctes: { name: string; from: number; to: number }[] = [];
  const opens: number[] = [];
  for (let i = 0; i < T.length; i++) {
    if (op(i, '(')) opens.push(i);
    else if (op(i, ')')) opens.pop();
    else if (T[i].t === 'id' && is(i + 1, 'as') && op(i + 2, '(') && (is(i + 3, 'select') || is(i + 3, 'with') || op(i + 3, '('))) {
      // Visible from its definition on (a CTE named like the table it reads still reads that table inside).
      ctes.push({ name: T[i].v, from: past(i + 2), to: opens.length ? past(opens.at(-1)!) : T.length });
    }
  }
  const recursive = T.some((_, i) => is(i, 'with') && is(i + 1, 'recursive'));
  const isCte = (name: string, at: number) => ctes.some(c => c.name === name && at < c.to && (at >= c.from || recursive));

  /** Reads one table expression at i; returns the index after it (alias not consumed). */
  const source = (i: number, depth: number): number => {
    if (op(i, '(')) {
      // Brackets around a table, a join or another bracket are read here; a subquery is found by the main loop.
      if (depth > 100) unresolved.add('(');
      else if (!is(i + 1, 'select') && !is(i + 1, 'with') && !is(i + 1, 'from')) list(i + 1, depth + 1);
      return past(i);
    }
    if (T[i]?.t !== 'id') { if (T[i]) unresolved.add(T[i].v.slice(0, 80)); return i + 1; }
    const parts = [T[i].v];
    let k = i + 1;
    while (op(k, '.') && T[k + 1]?.t === 'id') { parts.push(T[k + 1].v); k += 2; }
    if (op(k, '(')) {
      const f = parts.join('.');
      if (!NO_TABLE.has(f.toLowerCase())) unresolved.add(`${f}(…)`);
      return past(k);
    }
    if (parts.length === 2) tables.add(parts.join('.'));
    else if (parts.length > 2) unresolved.add(parts.join('.'));
    else if (!isCte(parts[0], i)) unresolved.add(parts[0]);
    return k;
  };
  /** Everything FROM reads, up to WHERE or whatever ends it: tables joined by commas and JOINs, in any mix, with
   *  SAMPLE, ON and USING in between. Words it does not know are stepped over, never taken for the end. */
  function list(i: number, depth: number): void {
    let k = i, table = true;   // table: a table expression is due at k
    let columns = false;       // after ARRAY JOIN and a USING without brackets, commas separate columns
    let d = 0;
    while (k < T.length) {
      if (table) {
        k = source(k, depth);
        table = columns = false;
        if (is(k, 'as')) k += 2;
        else if (T[k]?.t === 'id' && (T[k].quoted || !AFTER_TABLE.has(T[k].v.toLowerCase()))) k++;
        continue;
      }
      if (T[k].t === 'op') {
        const v = T[k].v;
        if (v === '(' || v === '[' || v === '{') d++;
        else if (v === ')' || v === ']' || v === '}') { if (--d < 0) return; }
        else if (d === 0 && v === ';') return;
        else if (d === 0 && v === ',' && !columns) table = true;
      } else if (d === 0 && T[k].t === 'id' && !T[k].quoted && !op(k - 1, '.')) {
        const w = T[k].v.toLowerCase();
        if (w === 'join') { if (is(k - 1, 'array')) columns = true; else table = true; }
        else if (w === 'using') columns = !op(k + 1, '(');
        // A column may be called `format` or `window`: then an operator follows it.
        else if (ENDS_FROM.has(w) && (T[k + 1]?.t !== 'op' || /^[({[*'\-]$/.test(T[k + 1].v))) return;
      }
      k++;
    }
  }

  // FROM also appears inside function calls: extract(day FROM d), trim(BOTH ' ' FROM s), substring(s FROM 2).
  const stack: boolean[] = [];   // per open bracket: does it hold a query?
  for (let i = 0; i < T.length; i++) {
    if (op(i, '(')) { stack.push(is(i + 1, 'select') || is(i + 1, 'with') || is(i + 1, 'from') || op(i + 1, '(')); continue; }
    if (op(i, ')')) { stack.pop(); continue; }
    if (T[i].t !== 'id' || T[i].quoted || op(i - 1, '.')) continue;
    const w = T[i].v.toLowerCase();
    if (w === 'from' && (stack.length === 0 || stack.at(-1))) list(i + 1, 0);
    // ARRAY JOIN unrolls a column; it reads no table.
    else if (w === 'join' && !is(i - 1, 'array') && T[i + 1]) source(i + 1, 0);
    // x IN db.table reads the table; x IN (…) is a list or a subquery, and a single name may be an array column.
    else if (w === 'in' && T[i + 1]?.t === 'id' && !op(i + 2, '(') && !isCte(T[i + 1].v, i + 1)) {
      const name = op(i + 2, '.') && T[i + 3]?.t === 'id' ? `${T[i + 1].v}.${T[i + 3].v}` : T[i + 1].v;
      unresolved.add(`IN ${name}`);
    } else if (w === 'in' && T[i + 1]?.t === 'id' && op(i + 2, '(') && OUTSIDE.test(T[i + 1].v)) unresolved.add(`${T[i + 1].v}(…)`);
    else if (LOOKUP.test(w) && op(i + 1, '(')) unresolved.add(`${T[i].v}(${T[i + 2]?.t === 'str' ? `'${T[i + 2].v.slice(0, 80)}'` : '…'})`);
  }
  // DESCRIBE, SHOW, EXISTS … name tables in ways not read here.
  const first = T.find(t => t.t !== 'op' || t.v !== '(');
  if (first && !(first.t === 'id' && /^(select|with|from)$/i.test(first.v))) unresolved.add(first.v.slice(0, 80));
  return { tables: [...tables], unresolved: [...unresolved] };
}
