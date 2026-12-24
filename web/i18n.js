// Chinese is the source language; English comes from web/en.json (EN, put in front of this by the server).
// English unless this browser chose otherwise or prefers Chinese.
const LANG = (() => {
  let v = null;
  try { v = localStorage.getItem('amber-lang'); } catch {}
  return v === 'zh' || v === 'en' ? v : /^zh/i.test(navigator.language || 'zh') ? 'zh' : 'en';
})();
const fillIn = (t, args) => t.replace(/\{(\d)\}/g, (m, i) => args[i] ?? '');
/** tr`共 ${n} 条`: this text in the language in use. Its English is EN['共 {0} 条']; without one the Chinese is shown. */
function tr(parts, ...args) {
  const zh = parts.reduce((a, p, i) => `${a}{${i - 1}}${p}`);
  return fillIn(LANG === 'en' ? EN[zh] ?? zh : zh, args);
}
let sayPatterns;
/** A text the server wrote in Chinese (an error, a schedule's rule or status), in the language in use. With an error code,
 *  a text that has no English gets a line in English in front of it. */
function say(text, code) {
  if (LANG !== 'en' || typeof text !== 'string' || !/[\u4e00-\u9fff]/.test(text)) return text;
  if (EN[text] !== undefined) return EN[text];
  const rule = sayRule(text);
  if (rule) return rule;
  sayPatterns ??= Object.keys(EN).filter(k => /\{\d\}/.test(k) && k.replace(/\{\d\}/g, '').replace(/[^\u4e00-\u9fff]/g, '').length >= 3).sort((a, b) => b.length - a.length)
    .map(k => [new RegExp('^' + k.split(/(\{\d\})/).map(x => /^\{\d\}$/.test(x) ? '([\\s\\S]*?)' : x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + '$'), k, [...k.matchAll(/\{(\d)\}/g)].map(m => +m[1])]);
  for (const [re, k, at] of sayPatterns) {
    const m = re.exec(text);
    if (m) { const args = []; at.forEach((n, i) => { args[n] = m[i + 1].replace(/、/g, ', '); }); return fillIn(EN[k], args); }
  }
  if (!code) return text;
  const what = { forbidden: 'You are not allowed to do this', not_found: 'Not found', conflict: 'It conflicts with something that exists', closed: 'This was already handled', rate_limited: 'Too many requests, please try again later', invalid_args: 'A parameter is not valid', needs_confirm: 'Please confirm first' }[code] || 'It did not work';
  return `${what}. Details (in Chinese): ${text}`;
}
/** Times and rules as schedule-rule.ts writes them: 每周一 09:00（曼谷）, 12月25日 周四 09:00 成功. */
function sayRule(text) {
  const D = '一二三四五六日', W = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let m;
  if ((m = /^(\d+)月(\d+)日 周(.) (\d\d:\d\d)(?: (.+))?$/.exec(text))) return `${W[D.indexOf(m[3])]}, ${M[m[1] - 1]} ${m[2]} ${m[4]}${m[5] ? ' ' + say(m[5]) : ''}`;
  if ((m = /^(?:(\d+) 分钟?)? ?(?:(\d+) 秒)?$/.exec(text))) return [m[1] && m[1] + ' min', m[2] && m[2] + ' s'].filter(Boolean).join(' ');
  if (!(m = /^(.+?)（(.+?)(；.+)?）$/.exec(text))) return '';
  const tz = ` (${say(m[2])}${m[3] ? '; shorter months run on their last day' : ''})`, r = m[1];
  if ((m = /^每天 (\S+)$/.exec(r))) return `Daily ${m[1]}${tz}`;
  if ((m = /^工作日 (\S+)$/.exec(r))) return `Weekdays ${m[1]}${tz}`;
  if ((m = /^每周(.) (\S+)$/.exec(r))) return `Every ${W[D.indexOf(m[1])]} ${m[2]}${tz}`;
  if ((m = /^每月 (\d+) 号 (\S+)$/.exec(r))) return `Monthly on day ${m[1]}, ${m[2]}${tz}`;
  if ((m = /^每(?: (\d+) )?小时的第 (\d+) 分$/.exec(r))) return `Every ${m[1] ? m[1] + ' hours' : 'hour'} at minute ${m[2]}${tz}`;
  if ((m = /^每 (\d+) 分钟$/.exec(r))) return `Every ${m[1]} minutes${tz}`;
  return '';
}
