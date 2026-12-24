// Line differences between two versions of a text file, in the shape the website draws: only changed parts, with a few
// unchanged lines around them.
export interface DiffLine { t: ' ' | '+' | '-'; a?: number; b?: number; s: string }
export interface FileDiff { path: string; status: 'added' | 'removed' | 'changed'; added: number; removed: number; hunks: DiffLine[][]; note?: string }

const CONTEXT = 3, MAX_CELLS = 4_000_000, MAX_LINE = 400, MAX_LINES_SHOWN = 2000;
const TEXT = /\.(html?|css|js|mjs|json|txt|md|csv|svg)$/i;

const split = (s: string) => { const l = s.replace(/\r\n?/g, '\n').split('\n'); if (l.at(-1) === '') l.pop(); return l; };

export function diffLines(x: string[], y: string[]): DiffLine[] {
  let p = 0, q = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
  const m = x.length - p - q, n = y.length - p - q, out: DiffLine[] = [];
  const same = (i: number, j: number) => out.push({ t: ' ', a: i + 1, b: j + 1, s: x[i] });
  const del = (i: number) => out.push({ t: '-', a: i + 1, s: x[i] }), add = (j: number) => out.push({ t: '+', b: j + 1, s: y[j] });
  for (let i = 0; i < p; i++) same(i, i);
  if ((m + 1) * (n + 1) > MAX_CELLS) {   // too much changed to line up: all of it as replaced
    for (let i = 0; i < m; i++) del(p + i);
    for (let j = 0; j < n; j++) add(p + j);
  } else {
    const w = n + 1, lcs = new Uint32Array((m + 1) * w);
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) lcs[i * w + j] = x[p + i] === y[p + j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && x[p + i] === y[p + j]) { same(p + i, p + j); i++; j++; }
      else if (i < m && (j === n || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) del(p + i++);
      else add(p + j++);
    }
  }
  for (let k = q; k > 0; k--) same(x.length - k, y.length - k);
  return out;
}

/** Undefined = the file is the same in both. */
export function diffFile(path: string, before: Buffer | undefined, after: Buffer | undefined): FileDiff | undefined {
  if (before && after && before.equals(after)) return undefined;
  const base = { path, status: !before ? 'added' as const : !after ? 'removed' as const : 'changed' as const, added: 0, removed: 0, hunks: [] as DiffLine[][] };
  if (!TEXT.test(path)) return { ...base, note: '不是文本文件，不显示具体内容' };
  if ((before?.length ?? 0) + (after?.length ?? 0) > 2 * 1024 * 1024) return { ...base, note: '文件太大，不显示具体内容' };
  const lines = diffLines(split(before?.toString('utf8') ?? ''), split(after?.toString('utf8') ?? ''));
  const near = new Uint8Array(lines.length);
  lines.forEach((l, i) => { if (l.t !== ' ') for (let k = Math.max(0, i - CONTEXT); k <= Math.min(lines.length - 1, i + CONTEXT); k++) near[k] = 1; });
  let shown = 0;
  lines.forEach((l, i) => {
    if (l.t === '+') base.added++; else if (l.t === '-') base.removed++;
    if (!near[i] || ++shown > MAX_LINES_SHOWN) return;
    if (!i || !near[i - 1]) base.hunks.push([]);
    base.hunks.at(-1)!.push(l.s.length > MAX_LINE ? { ...l, s: l.s.slice(0, MAX_LINE) + ' …' } : l);
  });
  return { ...base, ...(shown > MAX_LINES_SHOWN ? { note: `改动太多，只显示前 ${MAX_LINES_SHOWN} 行` } : base.hunks.length ? {} : { note: '只有换行符不同' }) };
}
