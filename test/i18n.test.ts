// The website in English: every text marked with tr`…` has its English, and what the server says is translated too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describeRule, parseRule, formatAt } from '../src/schedule-rule.ts';
import { validateArgs } from '../src/engine.ts';

const web = (f: string) => readFileSync(join(import.meta.dirname, '..', 'web', f), 'utf8');
const EN: Record<string, string> = JSON.parse(web('en.json'));

/** The keys of all tr`…` in a script, those inside ${…} of another template too. */
function keys(src: string): Set<string> {
  const out = new Set<string>();
  const template = (i: number, marked: boolean): number => {   // i: after the opening `
    let key = '', n = 0;
    for (; src[i] !== '`'; i++) {
      if (src[i] === '\\') { key += src[i + 1] === 'n' ? '\n' : src[i + 1]; i++; }
      else if (src[i] === '$' && src[i + 1] === '{') { key += `{${n++}}`; i = code(i + 2, true) - 1; }
      else key += src[i];
    }
    if (marked) out.add(key);
    return i + 1;
  };
  const code = (i: number, inside: boolean): number => {
    for (let depth = 0; i < src.length;) {
      const c = src[i];
      if (c === '`') i = template(i + 1, /(^|[^\w$.])tr$/.test(src.slice(Math.max(0, i - 3), i)));
      else if ((c === "'" || c === '"') && !/[\w]/.test(src[i - 1] ?? '')) { for (i++; src[i] !== c && src[i] !== '\n'; i++) if (src[i] === '\\') i++; i++; }
      else if (c === '/' && src[i + 1] === '/' && src[i - 1] !== ':' && src[i - 1] !== '\\') while (src[i] !== '\n') i++;
      else if (c === '/' && /[(,=:[!&|?;{}]\s*$/.test(src.slice(Math.max(0, i - 3), i)) && src[i + 1] !== '*') { let cls = false; for (i++; (src[i] !== '/' || cls) && src[i] !== '\n'; i++) { if (src[i] === '\\') i++; else if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; } i++; }
      else { if (c === '{') depth++; else if (c === '}' && depth-- === 0 && inside) return i + 1; i++; }
    }
    return i;
  };
  code(0, false);
  return out;
}

const inEnglish = (lang: string) => {
  const c: any = vm.createContext({ navigator: { language: lang }, localStorage: { getItem: () => null } });
  vm.runInContext(`const EN = ${JSON.stringify(EN)};\n${web('i18n.js')}\nglobalThis.out = { LANG, tr, say };`, c);
  return c.out as { LANG: string; tr: (p: TemplateStringsArray, ...a: unknown[]) => string; say: (t: unknown, code?: string) => string };
};

test('every text of the website has its English', () => {
  for (const f of ['index.html', 'page-shell.html']) {
    const html = web(f), found = keys(html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>')));
    assert.ok(found.size > (f === 'index.html' ? 400 : 20), `${f}: ${found.size}`);
    assert.deepEqual([...found].filter(k => EN[k] === undefined), [], f);
  }
  for (const [zh, en] of Object.entries(EN)) {
    for (const x of en.match(/\{\d\}/g) ?? []) assert.ok(zh.includes(x), zh);
    // Chinese only as what to type to Amber: 「授权飞书」.
    assert.doesNotMatch(en.replace(/「[^」]*」/g, ''), /[　-〿一-鿿＀-￯]/, zh);
  }
});

test('the language follows the browser, and Chinese stays as it was', () => {
  assert.deepEqual(['zh-CN', 'zh-TW', 'en-US', 'th-TH'].map(l => inEnglish(l).LANG), ['zh', 'zh', 'en', 'en']);
  const zh = inEnglish('zh-CN'), en = inEnglish('en-US'), n = 3;
  assert.equal(zh.tr`共 ${n} 条`, '共 3 条');
  assert.equal(en.tr`共 ${n} 条`, '3 in total');
  assert.equal(zh.say('你不在这个群里', 'forbidden'), '你不在这个群里');
});

test('what the server writes in Chinese is translated: rules, times, errors', async () => {
  const { say } = inEnglish('en-US');
  for (const r of ['每天 9:00', '工作日 9:00', '每周一 9:00', '每月 1 号 9:00', '每月 31 号 9:00', '每小时', '每 2 小时', '每 15 分钟'])
    assert.doesNotMatch(say(describeRule(parseRule(r))), /[一-鿿]/, r);
  assert.equal(say(describeRule(parseRule('weekly mon 9:00', 'Asia/Bangkok'))).replace(/ \(.*/, ''), 'Every Mon 09:00');
  assert.match(say(formatAt(Date.UTC(2026, 11, 25, 2), 'Asia/Bangkok') + ' 失败'), /^Fri, Dec 25 09:00 Failed$/);
  assert.equal(say('连续失败 5 次'), 'failed 5 times in a row');
  const spec: any[] = [{ name: 'n', label: '数量', type: 'integer', required: true, max: 5 }];
  for (const args of [{}, { n: 'x' }, { n: '9' }]) {
    const e: any = await validateArgs(spec, args as any).then(() => null, x => x);
    assert.doesNotMatch(say(e.message, e.code).replace('数量', ''), /[一-鿿]/, e.message);
  }
  assert.equal(say('没见过的提示', 'forbidden'), 'You are not allowed to do this. Details (in Chinese): 没见过的提示');
  assert.equal(say('应用自己的输出'), '应用自己的输出');
});
