// Amber page SDK: load it in a page app with <script src="/sdk/amber-page.js"></script>.
//   const r = await Amber.run('应用名', { 参数: '值' });   // runs the app as the person looking at the page
//   r.markdown  the app's output; r.blocks  [{kind:'markdown',text} | {kind:'table',data} | {kind:'chart',data} | {kind:'json',data}]
//   r.json      the first ```json block's data, when the app prints one
//   Amber.render(element, r)   shows the result the way Amber's cards do (text, tables, charts), with the module tools (below)
//   Amber.open(url)            opens a link on the network allow list (Feishu by default) in a new tab
//   Amber.me()                 { name, page, embedded, dev }
// Embedding other pages (amber.json "embeds"; the embedded page allows it with "embeddable"):
//   const h = await Amber.embed(element, 'key', { height, tools })   the embedded page; clicking a blank spot of it shows
//                                           icons at its left: click filter on/off, open the original page, plus your own
//                                           tools [{ icon: '<svg…>', title, onClick(h) }]
//   Amber.setParams({ date: '2026-11' })    shared parameters: embeds get theirs (mapped in amber.json; "follow": false opts out)
//   Amber.setFilter({ region: '泰国' })      click filter: every embed with filtering on that receives the field; null clears
//   Amber.onFilter(fn)                      fn(filter) when the filter changes (from this page or an embed)
//   Amber.filterBar(element, { region: '区域' })   shows 「联动筛选：区域=泰国 ×」 while a filter is on
// In an embedded page:
//   Amber.embedded                          true when shown inside another page
//   Amber.onParams(fn)                      fn(params, { follow }): params from the host, or null when not following (show your own)
//   Amber.onFilter(fn)                      fn(filter) from the host (only the fields this page declared in "receive")
//   Amber.emit({ region: '泰国' })           a click here filters the host and its other embeds (fields declared in "emit")
//   Amber.onExport(fn)                      fn() → { name, columns, rows } or { sheets: [...] } for the host's 导出 Excel (default: the page's tables)
// Report modules (charts, tables, KPI groups; not the filter bar): clicking a blank spot shows the same icons at the left.
//   const m = Amber.module(element, { title, export: () => data, link: true, onLink(on) })   or <div data-amber-module="标题">
//   m.link / m.filter() / m.emit({ region })   click filtering for the module, honouring its 点击联动 switch
// Anywhere: Amber.exportExcel('文件名', { columns: [{ name, label }], rows }) downloads an .xlsx file.
// Standard report components (ECharts with the Amber theme; use these instead of other chart libraries):
//   Amber.filters(el, [{ name, label, options | type, value }], onChange)   the filter bar
//   Amber.kpis(el, [{ label, value, format, delta, trend, icon, explain }])  KPI cards; explain: { app, args } adds a 「归因」 button
//   Amber.explain({ title, app, args })        runs an app that says where a change came from, and shows it at the right (also for own cards)
//   Amber.chart(el, { type, title, data, x, y, labels, format, link, option })  line/area/bar/stack/hbar/pie/combo/funnel/heatmap/gauge/scatter
//   Amber.table(el, { title, columns: [{ name, label, format, bar }], rows, pageSize, link })  sorting, pages, 跳至
// Titles and places: the page's creator double-clicks a card's title to change it, and drags a card onto another one to change
// places, for everyone (no new version needed).
// Widths: whoever looks at the page can drag the right or bottom edge or a corner of a card (kept in their browser; a double click resets it).
// Calls go through Amber (the window around the page); the page itself cannot reach the network.
(function () {
  const AMBER = __AMBER_ORIGIN__;
  // Amber's window is always the top one; an embedded page sits in a frame inside its host page.
  // Amber's shell is the first frame above the pages (all on the page origin): the page's own parent, or for an
  // embedded page the host page's parent. The shell may itself sit inside the Amber website, so not the top window.
  let host = window;
  try { while (host.parent !== host && host.parent.location.origin === location.origin) host = host.parent; } catch (e) { /* the shell: another origin */ }
  const SHELL = host.parent;
  const EMBEDDED = host !== window;
  const PAGE_ID = (/^\/c\/([0-9a-f]{8})\./.exec(location.pathname) || [])[1] || '';
  let seq = 0;
  const waiting = new Map();
  window.addEventListener('message', ev => {
    if (ev.source !== SHELL || ev.origin !== AMBER) return;
    const m = ev.data || {};
    if (m.amber !== 1 || !waiting.has(m.id)) return;
    const { ok, fail } = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.ok) ok(m.result); else fail(Object.assign(new Error(m.message || '执行失败'), { code: m.error }));
  });
  const ask = msg => new Promise((ok, fail) => {
    const id = ++seq;
    waiting.set(id, { ok, fail });
    SHELL.postMessage(Object.assign({ amber: 1, id, page: PAGE_ID }, msg), AMBER);
  });

  // What the page's creator changed on the open page: card titles and places; `edit`: it is them looking.
  const custom = SHELL !== window ? ask({ type: 'custom' }) : Promise.resolve({});
  // On a 开发版 exported files say so, not to be taken for the published page's.
  let isDev = false;
  if (!EMBEDDED && SHELL !== window) ask({ type: 'me' }).then(m => { isDev = !!m.dev; }, () => {});

  // A small status line Amber shows while an app runs, and when it fails (the page may hide it: Amber.quiet = true).
  let tip;
  const status = (text, bad) => {
    if (Amber.quiet) return;
    if (!tip) {
      tip = document.createElement('div');
      tip.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:360px;padding:8px 14px;font:13px/1.6 -apple-system,"PingFang SC",system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.18);transition:opacity .3s';
      document.body.appendChild(tip);
    }
    tip.textContent = text;
    tip.style.background = bad ? '#fdecea' : '#fff7e8';
    tip.style.color = bad ? '#b42318' : '#5c3b00';
    tip.style.opacity = text ? '1' : '0';
  };
  let busy = 0, hideTimer;

  const loaded = {};
  const lib = src => loaded[src] || (loaded[src] = new Promise((ok, fail) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => fail(new Error('加载失败：' + src)); document.head.appendChild(s); }));

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // How Amber.render draws tables unless the page styles them: :where() gives way to any rule of the page.
  const renderCss = () => {
    if (document.getElementById('amber-render-css')) return;
    const st = document.createElement('style');
    st.id = 'amber-render-css';
    st.textContent = `:where(.amber-block){overflow-x:auto}
:where(.amber-block table){width:100%;border-collapse:collapse;font-size:14px;line-height:1.5}
:where(.amber-block th,.amber-block td){padding:8px 12px;border:1px solid rgba(128,136,150,.3);text-align:left}
:where(.amber-block th){font-weight:600;white-space:nowrap;background:rgba(128,136,150,.12)}
:where(.amber-block td){font-variant-numeric:tabular-nums}`;
    document.head.prepend(st);
  };

  const Amber = {
    quiet: false,
    async run(app, args) {
      busy++;
      clearTimeout(hideTimer);
      status(`正在执行「${app}」……`);
      const t0 = Date.now();
      try {
        const r = await ask({ type: 'run', app: String(app), args: args || {} });
        if (r.dev) isDev = true;   // an app that has only a 开发版
        if (!r.ok) throw Object.assign(new Error(r.error || '执行失败'), { code: 'failed', result: r });
        status(`「${app}」完成 · 以你的身份执行 · ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
        hideTimer = setTimeout(() => { if (!busy) status(''); }, 2500);
        return r;
      } catch (e) {
        if (e.code !== 'canceled') status(`「${app}」没有执行成功：${e.message}`, true);
        throw e;
      } finally { busy--; }
    },
    open(url) { return ask({ type: 'open', url: String(url) }); },
    me() { return ask({ type: 'me' }); },
    /** Shows a result like Amber's cards: Markdown text, tables and vega-lite charts. */
    async render(el, r) {
      await lib('/vendor/marked.min.js'); await lib('/vendor/purify.min.js');
      renderCss();
      el.innerHTML = '';
      for (const b of (r && r.blocks) || []) {
        const box = document.createElement('div');
        box.className = 'amber-block amber-' + b.kind;
        if (b.kind === 'markdown') box.innerHTML = window.DOMPurify.sanitize(window.marked.parse(b.text || ''));
        else if (b.kind === 'table') {
          const t = b.data || {}, cols = Array.isArray(t.columns) ? t.columns : [], rows = Array.isArray(t.rows) ? t.rows : [];
          box.innerHTML = `<table><thead><tr>${cols.map(c => `<th${c.type === 'number' ? ' style="text-align:right"' : ''}>${esc(c.label || c.name)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${cols.map(c => `<td${c.type === 'number' ? ' style="text-align:right"' : ''}>${esc(row[c.name])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
            + (t.total > rows.length ? `<p>共 ${esc(t.total)} 行，这里显示 ${rows.length} 行</p>` : '');
        } else if (b.kind === 'chart') {
          await lib('/vendor/vega.min.js'); await lib('/vendor/vega-lite.min.js'); await lib('/vendor/vega-embed.min.js');
          box.style.cssText = 'display:block;width:100%';   // vega-embed makes it inline-block, which measures 0 wide
          el.appendChild(box);   // in the page first: a "container" width is measured from it
          const spec = Object.assign({ width: 'container' }, b.data || {});
          await window.vegaEmbed(box, spec, { actions: false, renderer: 'svg' }).catch(() => { box.textContent = '（图表无法显示）'; });
          continue;
        } else continue;   // json: data for the page, not shown
        el.appendChild(box);
      }
      renderTools(el, (r && r.blocks) || []);
    },
  };

  // ---------- embeds (host side)
  const ME = location.origin;
  const embeds = new Map();          // key -> { e, frame, follow, link, bar }
  let shared = {}, filter = {};
  const filterFns = [], paramFns = [], bars = [];
  let infoP;
  const store = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem(k) || 'null'); localStorage.setItem(k, JSON.stringify(v)); } catch (_) { return null; } };
  const pick = (o, keys) => { const r = {}; for (const k of keys || []) if (o[k] !== undefined && o[k] !== null && o[k] !== '') r[k] = o[k]; return r; };
  const css = () => {
    if (document.getElementById('amber-embed-css')) return;
    const st = document.createElement('style');
    st.id = 'amber-embed-css';
    st.textContent = `:where(.amber-mod){position:relative}
.amber-mod.tools-on{outline:1px dashed #f0b45e;outline-offset:2px;border-radius:6px}
.amber-embed{border-radius:6px;min-width:0}
.amber-embed iframe{border:0;width:100%;display:block;min-height:120px;background:transparent}
.amber-drop{position:fixed;z-index:2147483001;pointer-events:none;box-sizing:border-box;border:3px solid #d49b45;border-radius:10px}.amber-drop[hidden]{display:none}
.amber-grab body{cursor:grab}[data-amber-title]:hover{background:rgba(128,136,150,.12);border-radius:4px}.amber-title-edit{min-width:2em;padding:0 4px;background:#fff;color:#1f2329;border-radius:3px;outline:2px solid #3370ff;cursor:text;user-select:text}.amber-moving,.amber-moving *{cursor:grabbing!important;user-select:none!important}
.amber-tools{position:absolute;left:0;top:0;z-index:99;display:none;flex-direction:column;gap:2px;padding:3px;background:#fff;border:1px solid #e5e6eb;border-radius:8px;box-shadow:0 4px 16px rgba(31,35,41,.12)}
.amber-tools.show{display:flex}.amber-tools.row{flex-direction:row}
.amber-tools button{all:unset;box-sizing:border-box;position:relative;width:30px;height:32px;display:flex;align-items:center;justify-content:center;border-radius:8px;cursor:pointer;color:#4e5969;transition:background .12s,color .12s}
.amber-tools button:hover{background:#f2f3f5;color:#1f2329}
.amber-tools button.on{background:#e8efff;color:#3370ff}
.amber-tools button.on:hover{background:#d9e5ff}
.amber-tools button.off{color:#c9cdd4;cursor:not-allowed}.amber-tools button.off:hover{background:none;color:#c9cdd4}
.amber-tools button svg{width:18px;height:18px;display:block}
.amber-tools button[data-tip]:hover::after{content:attr(data-tip);position:absolute;right:38px;top:50%;transform:translateY(-50%);white-space:nowrap;background:#1f2329;color:#fff;font:12px/1.5 -apple-system,"PingFang SC",system-ui,sans-serif;padding:4px 8px;border-radius:4px;pointer-events:none;z-index:4}
.amber-tools.tip-r button[data-tip]:hover::after{right:auto;left:38px}
.amber-tools.row button[data-tip]:hover::after{right:0;left:auto;top:auto;bottom:38px;transform:none}
.amber-tools.row.tip-r button[data-tip]:hover::after{right:auto;left:0}
.amber-tools.row.tip-b button[data-tip]:hover::after{bottom:auto;top:38px}
.amber-focus{position:fixed;inset:0;z-index:1000;background:#f5f6f8;overflow:auto}
.amber-focus-back{height:36px;display:flex;align-items:center;padding:0 16px;font:13px -apple-system,"PingFang SC",system-ui,sans-serif}
.amber-focus-back a{color:#646a73;text-decoration:none;cursor:pointer;display:flex;align-items:center;gap:4px;white-space:nowrap}.amber-focus-back svg{width:14px;height:14px;flex:none;display:block}.amber-focus-back a:hover{color:#1f2329}
.amber-focus-body{max-width:1200px;margin:0 auto;padding:8px 56px 32px}
.amber-focus-sheet{background:#fff;border:1px solid #e5e6eb;border-radius:8px;padding:16px 20px}
.amber-focus-sheet>h2{margin:0 0 12px;font:600 17px/1.5 -apple-system,"PingFang SC",system-ui,sans-serif;color:#1f2329}
.amber-embed-deny{padding:40px 16px;text-align:center;color:#646a73;font:13px/1.7 -apple-system,"PingFang SC",system-ui,sans-serif;background:#fafbfc;border-radius:6px}
.amber-embed-deny::before{content:"🔒";display:block;font-size:22px;margin-bottom:4px}
.amber-filter{display:none;align-items:center;gap:8px;flex-wrap:wrap;font:13px/1.6 -apple-system,"PingFang SC",system-ui,sans-serif;color:#3370ff}
.amber-filter.on{display:flex}.amber-filter span{background:#fff;border:1px solid #c6d6ff;border-radius:12px;padding:0 10px}
.amber-filter a{margin-left:6px;cursor:pointer;color:#d83931}
.amber-edge{position:fixed;z-index:101;width:10px;cursor:col-resize;touch-action:none}
.amber-edge::after{content:"";position:absolute;top:0;bottom:0;left:3.5px;width:3px;border-radius:2px;background:#d49b45}
.amber-edge.flat{cursor:row-resize}.amber-edge.flat::after{top:3.5px;bottom:auto;left:0;right:0;width:auto;height:3px}
.amber-edge-cover{position:fixed;inset:0;z-index:102;cursor:col-resize}.amber-edge-cover.flat{cursor:row-resize}
.amber-edge.corner,.amber-edge-cover.corner{cursor:nwse-resize}.amber-edge.corner.up,.amber-edge-cover.corner.up{cursor:nesw-resize}
.amber-edge.corner::after{inset:4px;width:auto;height:auto;background:#fff;border:2px solid #d49b45;border-radius:3px}
.amber-edge i{position:fixed;box-sizing:border-box;border:2px solid #d49b45;border-radius:8px;pointer-events:none}.amber-edge i[hidden]{display:none}
@media print{.amber-edge{display:none}}`;
    document.head.appendChild(st);
  };
  const stateFor = x => {
    const params = {};
    for (const [mine, theirs] of Object.entries(x.e.params || {})) if (shared[theirs] !== undefined) params[mine] = shared[theirs];
    return { amberEmbed: 1, type: 'state', follow: x.follow, params: x.follow ? params : null, link: x.link, filter: x.link ? pick(filter, x.e.receive) : {} };
  };
  const push = x => { if (x.frame && x.frame.contentWindow) x.frame.contentWindow.postMessage(stateFor(x), ME); };
  const pushAll = () => embeds.forEach(push);
  const drawBars = () => bars.forEach(b => {
    const keys = Object.keys(filter);
    b.el.classList.toggle('on', keys.length > 0);
    b.el.innerHTML = keys.length ? '联动筛选：' + keys.map(k => `<span>${esc(b.labels[k] || k)}=${esc(filter[k])}<a data-k="${esc(k)}" title="取消">×</a></span>`).join('') : '';
  });
  const setFilter = f => {
    filter = f === null ? {} : pick(Object.assign({}, filter, f), Object.keys(Object.assign({}, filter, f)));
    filterFns.forEach(fn => { try { fn(Object.assign({}, filter)); } catch (e) { console.error(e); } });
    drawBars();
    pushAll();
  };
  window.addEventListener('message', ev => {
    if (ev.origin !== ME) return;
    const m = ev.data || {};
    if (m.amberEmbed !== 1) return;
    if (EMBEDDED && ev.source === window.parent) return embeddedState(m);
    for (const x of embeds.values()) {
      if (!x.frame || ev.source !== x.frame.contentWindow) continue;
      if (m.type === 'reply' && x.waiting && x.waiting.has(m.rid)) { x.waiting.get(m.rid)(m.data); x.waiting.delete(m.rid); }
      else if (m.type === 'hello') push(x);
      else if (m.type === 'tap') x.toggleTools && x.toggleTools();
      else if (m.type === 'height' && !x.fixed) {
        const h = Math.max(120, Math.min(4000, Number(m.h) || 0)) + 'px', own = tall.get(x.frame);
        if (own && own.props.height) own.props.height = [h, '']; else x.frame.style.height = h;   // dragged to a height: that one stays
      }
      else if (m.type === 'emit' && x.link) {
        // Declared fields only; a field set to null clears it.
        const f = {}, got = m.filter || {};
        for (const k of x.e.emit || []) if (Object.prototype.hasOwnProperty.call(got, k)) f[k] = got[k];
        if (Object.keys(f).length) setFilter(f);
      }
    }
  });

  let rseq = 0;
  /** Asks an embedded page for something (export data); undefined after 5 s without an answer. */
  const askEmbed = (x, what) => new Promise(ok => {
    if (!x.frame || !x.frame.contentWindow) return ok(undefined);
    const rid = ++rseq;
    (x.waiting = x.waiting || new Map()).set(rid, ok);
    x.frame.contentWindow.postMessage({ amberEmbed: 1, type: 'ask', what, rid }, ME);
    setTimeout(() => { if (x.waiting.has(rid)) { x.waiting.delete(rid); ok(undefined); } }, 5000);
  });

  // ---------- Excel export: a small .xlsx writer (stored zip, inline strings), no libraries
  const sheetsOf = d => {
    const list = Array.isArray(d) ? d : d && Array.isArray(d.sheets) ? d.sheets : d && d.rows ? [d] : [];
    return list.map((sh, i) => {
      const rows = Array.isArray(sh.rows) ? sh.rows : [];
      const cols = Array.isArray(sh.columns) && sh.columns.length ? sh.columns.map(c => typeof c === 'string' ? { name: c, label: c } : { name: c.name, label: c.label || c.name })
        : Array.isArray(rows[0]) ? rows[0].map((_, j) => ({ name: j, label: '' })) : Object.keys(rows[0] || {}).map(k => ({ name: k, label: k }));
      return { name: String(sh.name || `Sheet${i + 1}`), cols, rows: rows.map(r => cols.map(c => Array.isArray(r) ? r[c.name] : r[c.name])), header: cols.some(c => c.label) };
    });
  };
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const zip = files => {
    const enc = new TextEncoder(), parts = [], dir = [];
    let off = 0;
    const u16 = v => [v & 255, (v >>> 8) & 255], u32 = v => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    for (const [name, text] of files) {
      const nb = enc.encode(name), data = enc.encode(text), crc = crc32(data);
      const common = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nb.length), ...u16(0)];
      const head = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...common]);
      parts.push(head, nb, data);
      dir.push(new Uint8Array([0x50, 0x4b, 0x01, 0x02, ...u16(20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off)]), nb);
      off += head.length + nb.length + data.length;
    }
    const size = dir.reduce((n, p) => n + p.length, 0);
    return new Blob([...parts, ...dir, new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, ...u16(files.length), ...u16(files.length), ...u32(size), ...u32(off), 0, 0])], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };
  const xe = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  const colName = i => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
  const cell = (v, ref, bold) => {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'number' && isFinite(v)) return `<c r="${ref}"${bold ? ' s="1"' : ''}><v>${v}</v></c>`;
    return `<c r="${ref}" t="inlineStr"${bold ? ' s="1"' : ''}><is><t xml:space="preserve">${xe(v)}</t></is></c>`;
  };
  /** Downloads data as an .xlsx file: { columns: [{ name, label }], rows: [...] }, or { sheets: [{ name, columns, rows }] }. */
  Amber.exportExcel = (filename, data) => {
    filename = titleNow(filename) || filename;   // as it is called on the page
    const sheets = sheetsOf(data);
    if (!sheets.length) throw new Error('没有可导出的数据');
    const used = new Set();
    const names = sheets.map((sh, i) => { let n = sh.name.replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31) || `Sheet${i + 1}`; while (used.has(n)) n = (n.slice(0, 28) + '_' + i); used.add(n); return n; });
    const files = [
      ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
      ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xe(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
      ['xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
      ...sheets.map((sh, i) => {
        const rows = (sh.header ? [sh.cols.map(c => c.label)] : []).concat(sh.rows);
        const xml = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => cell(v, colName(ci) + (ri + 1), sh.header && ri === 0)).join('')}</row>`).join('');
        return [`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xml}</sheetData></worksheet>`];
      }),
    ];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(zip(files));
    a.download = ((isDev ? '【开发版】' : '') + String(filename || '导出')).replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80) + '.xlsx';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  };

  // ---------- the tool column: icons at a report module's left, shown when the viewer clicks a blank spot of it
  const mods = [];
  const hideTools = except => mods.forEach(m => m !== except && m.show(false));
  const INTERACTIVE = 'a,button,input,select,textarea,label,summary,[role=button],[data-amber-action],.bar,tr.click';
  const isControl = (t, stop) => { for (let n = t; n && n !== stop && n !== document; n = n.parentNode) if (n.onclick || (n.matches && n.matches(INTERACTIVE))) return true; return false; };
  /** How much text, chart or control a w×h box at (x, y) would hide: 0 when only blank. */
  const covered = (x, y, w, h, self) => {
    const seen = new Set();
    let n = 0;
    for (let px = x + 2; px <= x + w; px += (w - 4) / 4) for (let py = y + 2; py <= y + h; py += (h - 4) / 8) {
      const e = document.elementsFromPoint(px, py).find(q => !self.contains(q));
      if (!e || seen.has(e)) continue;
      seen.add(e);
      if (e.closest('svg,canvas,img,iframe,button,input,select,textarea')) { n++; continue; }
      for (const t of e.childNodes) if (t.nodeType === 3 && t.data.trim()) {
        const g = document.createRange(); g.selectNodeContents(t);
        if ([...g.getClientRects()].some(q => q.left < x + w && q.right > x && q.top < y + h && q.bottom > y)) { n++; break; }
      }
    }
    return n;
  };
  /** Tools for one module: add({ tip, title, icon, on, off, when, onClick(button) }), greyed out with the reason `off` (while when() is false, if given); the column stands beside the box. */
  const toolKit = box => {
    css();
    box.classList.add('amber-mod');
    const col = document.createElement('div');
    col.className = 'amber-tools';
    // A row's tips are above it, or below where the top of the page would cut them off (the page may have scrolled since).
    col.addEventListener('mouseenter', () => col.classList.toggle('tip-b', col.getBoundingClientRect().top < 40));
    const items = [];
    const m = {
      box,
      drop() { mods.splice(mods.indexOf(m), 1); box.classList.remove('tools-on'); window.removeEventListener('resize', again); document.removeEventListener('scroll', again, true); if (seen) seen.disconnect(); col.remove(); },
      add(t) {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('aria-label', t.title || t.tip);
        b.setAttribute('data-tip', t.tip || t.title);
        b.innerHTML = t.icon;
        if (t.on !== undefined) b.classList.toggle('on', !!t.on);
        b.onclick = ev => { ev.stopPropagation(); if (!b.classList.contains('off')) t.onClick(b); };
        col.appendChild(b);
        items.push([b, t]);
        return b;
      },
      show(on) {
        const want = on === undefined ? !box.classList.contains('tools-on') : on;
        if (want) {
          hideTools(m);
          for (const [b, t] of items) if (t.off) {
            const off = !t.when || !t.when();
            b.classList.toggle('off', off);
            b.setAttribute('aria-disabled', String(off));
            b.setAttribute('data-tip', off ? `${t.tip}（${t.off}）` : t.tip);
          }
          box.classList.add('amber-mod');
        }
        const on2 = want && items.length > 0;
        box.classList.toggle('tools-on', on2);
        col.classList.toggle('show', on2);
        if (on2) { (box.closest('.amber-focus') || document.body).appendChild(col); place(); } else col.remove();
      },
    };
    // Beside the module, not in it: nothing the page does to the box cuts the column off or takes it away.
    const place = () => {
      const b = box.getBoundingClientRect(), W = document.documentElement.clientWidth, H = window.innerHeight;
      if (!box.isConnected || !b.width) return m.show(false);
      const mid = (Math.max(b.top, 0) + Math.min(b.bottom, H)) / 2, gap = 6;
      const at = side => {
        col.classList.toggle('row', side !== 'left' && side !== 'right');
        const w = col.offsetWidth, h = col.offsetHeight, y = Math.max(b.top, Math.min(b.bottom - h, mid - h / 2));
        const [x, t] = side === 'left' ? [b.left - gap - w, y] : side === 'right' ? [b.right + gap, y] : [Math.min(b.right, W) - 4 - w, side === 'top' ? b.top - gap - h : side === 'in' ? b.top + 4 : b.bottom + gap];
        const fits = x >= 2 && x + w <= W - 2 && t >= 0 && t + h <= H;
        return { side, x, t, w, bad: (fits ? 0 : 1000) + covered(x, t, w, h, col) };
      };
      // The first place where it hides nothing (in: the module's own top right corner); else the one where it hides least.
      let best = null;
      for (const side of ['left', 'right', 'top', 'in', 'bottom']) { const c = at(side); if (!best || c.bad < best.bad) best = c; if (!best.bad) break; }
      at(best.side);
      col.classList.toggle('tip-r', best.side === 'right' ? best.x + best.w + 200 < W : best.x < 200);
      col.style.left = col.style.top = '0px';
      const o = col.getBoundingClientRect();
      col.style.left = best.x - o.left + 'px'; col.style.top = best.t - o.top + 'px';
    };
    const again = ev => { if (box.classList.contains('tools-on') && !(ev && ev.target === document)) place(); };
    window.addEventListener('resize', again);
    document.addEventListener('scroll', again, true);   // a scrolling box inside the page; the page's own scroll moves both
    const seen = window.ResizeObserver && new ResizeObserver(() => again());
    if (seen) seen.observe(box);
    mods.push(m);
    return m;
  };
  // A table or chart the page drew itself, in no module: it becomes one at the first click on it or on the blank around it.
  const PLAIN = 'table,canvas,svg,[_echarts_instance_],.vega-embed';
  /** An <svg> is a chart when it is drawn large; the small ones are icons. */
  const isPlain = x => { if (!x.matches(PLAIN)) return false; if (x.tagName !== 'svg') return true; const r = x.getBoundingClientRect(); return r.width >= 160 && r.height >= 80; };
  const plainAbove = x => { let top = null; for (let n = x; n; n = n.parentElement) if (isPlain(n)) top = n; return top; };
  const plainIn = n => [...n.querySelectorAll(PLAIN)].filter(x => isPlain(x) && plainAbove(x) === x);
  const isPage = n => !n || n === document.body || n === document.documentElement || n.tagName === 'MAIN';
  /** The box around el when it holds nothing else but headings (what people see as the report), or el. */
  const boxOf = el => { const up = el.parentElement; return !isPage(up) && [...up.children].every(c => c === el || /^H[1-6]$/.test(c.tagName)) ? up : el; };
  const plainReport = target => {
    let box = plainAbove(target);
    if (box) box = boxOf(box);
    else for (let n = target; n && n.querySelectorAll && !isPage(n) && !box; n = n.parentElement) {
      const found = plainIn(n);
      if (found.length > 1) return null;   // the blank between several reports
      const known = found.length && mods.find(x => x.box.contains(found[0]));
      if (known) return known.auto ? known : null;
      // With the filters or the page's title in it too, n is more than the report.
      if (found.length) box = n.querySelector('h1,input,select,textarea') ? boxOf(found[0]) : boxOf(n);
    }
    if (!box || box.querySelector('.amber-mod')) return null;
    for (const m of mods.filter(x => x.auto && !x.box.isConnected)) m.drop();   // redrawn by the page since
    // What a page exports when embedded is this report, when it is the only one.
    const own = () => exportFn && plainIn(document.body).length === 1;
    Amber.module(box, { auto: true, export: () => own() ? exportFn() : { sheets: scrapeTables(box) }, canExport: () => own() || !!box.querySelector('table') || box.tagName === 'TABLE' });
    return mods.find(x => x.box === box) || null;
  };
  if (!EMBEDDED) document.addEventListener('click', ev => {
    let m = null;
    for (let n = ev.target; n && n !== document && !m; n = n.parentNode) m = mods.find(x => x.box === n) || null;
    // Tools Amber.render added give way to a module the page made around it.
    if (m && m.auto) m = mods.find(x => !x.auto && x.box.contains(m.box)) || m;
    if (!m && !ev.defaultPrevented) m = plainReport(ev.target);
    if (!m) return hideTools();
    if (ev.defaultPrevented || isControl(ev.target, m.box)) return;
    m.show();
  });
  // A module on its own: the page is covered by it, with 返回 at the top left (Esc also goes back).
  let focused = null;
  const unfocus = () => {
    if (!focused) return;
    const f = focused; focused = null;
    hideTools();
    if (f.ph.parentNode) f.ph.parentNode.replaceChild(f.el, f.ph);
    f.ov.remove();
    document.documentElement.style.overflow = f.overflow;
    applySizes();
    window.dispatchEvent(new Event('resize'));
  };
  const focusOn = (el, title) => {
    unfocus();
    hideTools();
    unsize('', shifted); seats = [];
    const ph = document.createComment('amber-module');
    el.parentNode.insertBefore(ph, el);
    const ov = document.createElement('div');
    ov.className = 'amber-focus';
    ov.innerHTML = '<div class="amber-focus-back"><a href="#"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>返回</a></div><div class="amber-focus-body"><div class="amber-focus-sheet"></div></div>';
    const body = ov.querySelector('.amber-focus-sheet');
    if (title && !el.querySelector('h1,h2,h3,h4')) { const h = document.createElement('h2'); h.textContent = title; body.appendChild(h); }
    body.appendChild(el);
    ov.querySelector('a').onclick = ev => { ev.preventDefault(); unfocus(); };
    document.body.appendChild(ov);
    focused = { el, ph, ov, overflow: document.documentElement.style.overflow };
    document.documentElement.style.overflow = 'hidden';
    window.dispatchEvent(new Event('resize'));
  };
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape') unfocus(); });
  // ---------- widths: the viewer drags the right edge of a card. A card with others at its right shares the width with
  // the next one; else the page's content as a whole gets wider or narrower, so that everything stays aligned.
  // Its bottom edge changes the height, of the cards beside it too where they end on the same line. A corner changes both.
  // Kept in the viewer's browser, for this page; a double click on the edge brings the page's own width back.
  const SIZE_KEY = `amber-size:${PAGE_ID}`, NARROW = 860, MIN_CARD = 120, MIN_PAGE = 480;
  let sizes = null;                 // { path: { n, r: [shares of the row] }, 'path|w': { w }, 'path|h': { h } }
  const sized = new Map();          // element -> { path, props: the inline styles it had, at: the window width }
  const wide = new Map();           // the same for the width of the page's content: it may be a row as well
  const tall = new Map();           // the same for heights; on the card also `body`, what grows in it
  const px = v => parseFloat(v) || 0;
  const pathOf = el => { const p = []; for (let n = el; n && n !== document.body; n = n.parentElement) p.unshift(`${n.tagName}:${[...n.parentElement.children].filter(c => c.tagName === n.tagName).indexOf(n) + 1}`); return ['BODY', ...p].join('>'); };
  const atPath = path => { let n = document.body; for (const s of path.split('>').slice(1)) { const [tag, i] = s.split(':'); n = n && [...n.children].filter(c => c.tagName === tag)[i - 1]; } return n || null; };
  const setStyle = (el, path, css, map = sized) => {
    let s = map.get(el);
    if (!s) map.set(el, s = { path, props: {} });
    for (const [k, v] of Object.entries(css)) {
      if (!(k in s.props)) s.props[k] = [el.style.getPropertyValue(k), el.style.getPropertyPriority(k)];
      el.style.setProperty(k, v, 'important');
    }
    s.at = window.innerWidth;
    return s;
  };
  const unsize = (path, map = !path ? sized : path.endsWith('|h') ? tall : path.endsWith('|w') ? wide : sized) => { for (const [el, s] of map) if (!path || s.path === path) { for (const [k, [v, p]] of Object.entries(s.props)) if (v) el.style.setProperty(k, v, p); else el.style.removeProperty(k); map.delete(el); } };
  const inFlow = el => { const s = getComputedStyle(el); return s.display !== 'none' && s.position !== 'absolute' && s.position !== 'fixed' && el.getClientRects().length > 0; };
  const inner = el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return { left: r.left + px(s.borderLeftWidth) + px(s.paddingLeft), width: r.width - px(s.borderLeftWidth) - px(s.borderRightWidth) - px(s.paddingLeft) - px(s.paddingRight) }; };
  /** The row a cell stands in, when its parent lays its children out side by side. */
  const rowOf = cell => {
    const el = cell.parentElement, s = el && getComputedStyle(el), r = seatBox(cell);
    if (!el || !inFlow(cell)) return null;
    if (/^(inline-)?grid$/.test(s.display)) {
      const tracks = s.gridTemplateColumns.split(' ').map(px), gap = px(s.columnGap), left = inner(el).left;
      if (!tracks.every(t => t > 0) || tracks.length < 2 && !sized.has(el)) return null;
      const edges = tracks.map((t, i) => left + tracks.slice(0, i + 1).reduce((a, b) => a + b, 0) + gap * i);
      // Empty columns at the end that a card has been dragged over are left out of the grid: they count as 0 wide.
      const was = sized.has(el) && sizes[sized.get(el).path];
      while (was && was.n > tracks.length) { tracks.push(0); edges.push(edges[edges.length - 1]); }
      return { el, grid: true, gap, sizes: tracks, edges };
    }
    if (/^(inline-)?flex$/.test(s.display) && s.flexDirection === 'row') {
      const items = [...el.children].filter(c => { const q = seatBox(c); return inFlow(c) && q.top < r.bottom - 2 && q.bottom > r.top + 2; });
      return items.length < 2 ? null : { el, items, first: [...el.children].indexOf(items[0]), gap: px(s.columnGap), sizes: items.map(c => seatBox(c).width), edges: items.map(c => seatBox(c).right) };
    }
    return null;
  };
  const rowKey = row => pathOf(row.el) + (row.grid ? '' : `|${row.first}`);
  const setRow = (row, key, shares) => {
    if (row.grid) return setStyle(row.el, key, { 'grid-template-columns': shares.filter((x, i) => shares.slice(i).some(v => v > 0)).map(x => `minmax(0,${x.toFixed(3)}fr)`).join(' ') });
    const sum = shares.reduce((a, b) => a + b, 0), n = shares.length;
    const margins = row.items.reduce((a, c) => { const s = getComputedStyle(c); return a + px(s.marginLeft) + px(s.marginRight); }, 0);
    // Shares of what the gaps leave: the row stays one row, whatever the width.
    row.items.forEach((c, i) => setStyle(c, key, { flex: `0 1 calc((100% - ${row.gap * (n - 1) + margins + 0.5}px) * ${(shares[i] / sum).toFixed(5)})`, width: 'auto', 'min-width': '0', 'max-width': 'none', 'box-sizing': 'border-box' }));
  };
  /** What holds the page's content to its width: the outermost box narrower than the space it is in, or with a width limit. */
  const contentOf = card => {
    const up = [];
    for (let n = card; n && n !== document.documentElement; n = n.parentElement) up.unshift(n);
    const cell = up.findIndex(n => rowOf(n));   // from there on, a column of the page: narrower because of the others
    if (cell > 0) up.length = cell;
    const limited = n => { const s = getComputedStyle(n), p = n.parentElement; return /px$/.test(s.maxWidth) || n.getBoundingClientRect().width + px(s.marginLeft) + px(s.marginRight) < inner(p).width - 2 || px(s.marginLeft) > 40 && Math.abs(px(s.marginLeft) - px(s.marginRight)) < 2; };
    // Once dragged, the same one again: it may have no limit any more.
    return up.find(n => wide.has(n) && sizes[wide.get(n).path]) || up.find(n => limited(n)) || up.find(n => n.tagName === 'MAIN') || up[1] || up[0];
  };
  /** With the boxes beside it in the page that stand exactly as wide, e.g. a header over the main part. */
  const alike = el => { const r = el.getBoundingClientRect(); return el === document.body ? [el] : [...el.parentElement.children].filter(c => { const q = c.getBoundingClientRect(); return c === el || inFlow(c) && Math.abs(q.left - r.left) < 1 && Math.abs(q.width - r.width) < 1; }); };
  const setWidth = (els, key, w) => els.forEach(el => {
    const s = getComputedStyle(el), p = getComputedStyle(el.parentElement);
    setStyle(el, key, { 'max-width': w ? w + 'px' : 'none', width: /flex|grid/.test(p.display) || /^(inline|table)/.test(s.display) ? '100%' : 'auto', 'box-sizing': 'border-box' }, wide);
  });
  // ---------- places: the page's creator drags a card onto another one and the two change places, for everyone. The page's own elements stay
  // where they are in the document, its scripts and styles go on as before: a card is only shown in the other's seat. It
  // takes the size of that seat, and its margins make up the difference, so that around it nothing notices.
  let moves = {}, seats = [], lastMoves = '';   // { path of a seat: path of the card shown there }; [[card, seat]]
  const shifted = new Map();
  const seatOf = card => (seats.find(s => s[0] === card) || [0, card])[1];
  const shownIn = seat => (seats.find(s => s[1] === seat) || [seat])[0];
  let home = false;
  const seatBox = el => (home ? el : shownIn(el)).getBoundingClientRect();
  /** What the style sheets say, not what it came to: `auto` and percentages are seen only while it is not shown. */
  const saidOf = el => { const was = el.style.cssText; el.style.setProperty('display', 'none', 'important'); const h = getComputedStyle(el).height; el.style.cssText = was; return h; };
  const seated = () => {
    if (EMBEDDED || focused || window.innerWidth <= NARROW) return [];
    const found = Object.entries(moves).map(([seat, card]) => [atPath(card), atPath(seat)]);
    // All of them or none: a card without a seat would lie over another.
    return found.every(([c, s]) => c && s && inFlow(c) && inFlow(s)) ? found : [];
  };
  const arrange = () => {
    const found = seats = seated();
    if (!found.length) return '';
    const put = (el, css) => setStyle(el, '', css, shifted), x = window.scrollX, y = window.scrollY;
    const all = new Map(found.map(([c]) => {
      const s = getComputedStyle(c), q = c.getBoundingClientRect(), said = saidOf(c);
      return [c, { w: q.width, h: q.height, m: [px(s.marginTop), px(s.marginRight), px(s.marginBottom), px(s.marginLeft)], align: s.alignSelf, part: /%$/.test(said), fixed: c.tagName === 'IFRAME' || isPlain(c) || tall.has(c) || /px$/.test(said) }];
    }));
    for (const [c, s] of found) {
      const a = all.get(c), w = all.get(s).w;
      put(c, { 'box-sizing': 'border-box', width: w + 'px', 'min-width': '0', 'max-width': 'none', flex: 'none', 'justify-self': 'start', 'align-self': 'start', 'margin-left': a.m[3] + 'px', 'margin-right': a.m[1] + a.w - w + 'px', ...(a.fixed ? {} : { height: 'auto' }) });
      // Boxes on the way that would cut it off outside of them.
      for (let n = c.parentElement; n && n !== document.body && !n.contains(s); n = n.parentElement) if (/hidden|clip/.test(getComputedStyle(n).overflow) || /auto|scroll/.test(getComputedStyle(n).overflow) && n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1) put(n, { overflow: 'visible' });
    }
    // How high each is at its new width; then how high each seat gets with that in it, its neighbours counted.
    for (const [c, a] of all) a.n = heightOf(c);
    // One that holds its height by itself lets go of it for this, to show how far its neighbours reach.
    for (const [c, s] of found) { const a = all.get(s); if (a.fixed && !all.get(c).fixed && !/^(IFRAME|CANVAS|svg|TABLE)$/.test(s.tagName)) { a.fixed = false; a.part = false; put(s, { height: 'auto', 'min-height': '0', 'max-height': 'none' }); a.auto = heightOf(s); } }
    for (const [c, s] of found) { const a = all.get(s); a.add = all.get(c).n - (a.auto ?? a.n); a.free = !all.get(c).fixed; put(s, { 'margin-bottom': a.m[2] + a.add + 'px', 'align-self': a.align, ...(a.part && !a.fixed ? { height: '100%' } : {}) }); }
    for (const [c, a] of all) a.seat = a.free && !a.fixed ? Math.max((a.auto ?? a.n) + a.add, heightOf(c) + (a.part ? 0 : a.add)) : a.n + a.add;
    for (const [c, s] of found) { const a = all.get(c), h = all.get(s).seat; put(c, { height: h + 'px', 'min-height': '0', 'max-height': 'none', 'align-self': 'start', 'margin-bottom': a.m[2] + a.seat - h + 'px' }); }
    for (const [c, a] of all) { const q = c.getBoundingClientRect(); a.x = q.left; a.y = q.top; }
    for (const [c, s] of found) { const a = all.get(c), b = all.get(s); put(c, { position: 'relative', left: b.x - a.x + 'px', top: b.y - a.y + 'px', right: 'auto', bottom: 'auto' }); }
    if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
    return found.map(([c, s]) => { const q = c.getBoundingClientRect(); return [pathOf(c), pathOf(s), Math.round(q.width), Math.round(q.height)]; }).join();
  };
  /** Runs fn while every card is in its own seat; the sizes are worked out and set that way. */
  const atHome = fn => {
    const x = window.scrollX, y = window.scrollY;
    unsize('', shifted); seats = seated(); home = true;
    let res;
    try { res = fn(); } finally { home = false; }
    const sig = arrange();
    if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
    return { res, sig };
  };
  const heightOf = el => el.getBoundingClientRect().height;
  /** What takes a card's extra height: its largest chart, embedded page or scrolling table; null when the card itself scrolls. */
  const bodyOf = card => {
    let best = null;
    for (const x of [...plainIn(card), ...card.querySelectorAll('iframe')]) {
      let el = x;
      if (x.tagName === 'TABLE') { el = x.parentElement; while (el !== card && !/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement; if (el === card) el = null; }
      else if (x.tagName === 'CANVAS' || x.classList.contains('vega-embed') || x.tagName === 'svg' && !x.hasAttribute('viewBox')) el = null;   // would not be drawn anew
      const h = heightOf(x);
      if (!best || h > best.h) best = { h, el };
    }
    return best && best.el;
  };
  const cssHeight = (el, h) => { const s = getComputedStyle(el); return Math.max(0, s.boxSizing === 'border-box' ? h : h - px(s.paddingTop) - px(s.paddingBottom) - px(s.borderTopWidth) - px(s.borderBottomWidth)) + 'px'; };
  const FIX = h => ({ height: h, 'min-height': '0', 'max-height': 'none' });
  /** What a card needs besides its body: measured without the room a taller neighbour in the row gives it. */
  const around = (card, body) => {
    const was = card.style.cssText;
    card.style.setProperty('height', 'auto', 'important'); card.style.setProperty('min-height', '0', 'important'); card.style.setProperty('align-self', 'start', 'important');
    const h = heightOf(card) - heightOf(body);
    card.style.cssText = was;
    return h;
  };
  /** Gives a card a height, from its own one (measured without what was set before). */
  const setHeight = (card, key, h) => {
    unsize(key);
    const body = card.tagName === 'IFRAME' || isPlain(card) ? null : bodyOf(card);
    if (body) {
      const rest = around(card, body);
      setStyle(body, key, { ...FIX(cssHeight(body, Math.max(40, h - rest))), flex: 'none' }, tall);
      for (let n = body.parentElement; n && n !== card; n = n.parentElement) setStyle(n, key, FIX('auto'), tall);
    }
    setStyle(card, key, { ...FIX(cssHeight(card, h)), ...(body || card.tagName === 'IFRAME' || isPlain(card) ? {} : { overflow: 'auto' }) }, tall).body = body;
  };
  const isCard = n => {
    if (n.tagName === 'IFRAME') return true;
    if (n.closest('svg,button,a,label,input,select,textarea,.amber-tools,.amber-focus')) return false;
    const r = n.getBoundingClientRect(), s = getComputedStyle(n);
    if (r.width < MIN_CARD || r.height < 40 || /^(fixed|sticky|absolute)$/.test(s.position)) return false;
    if (n.__amberModule || isPlain(n)) return true;
    return !/^(rgba\(.*, 0\)|transparent)$/.test(s.backgroundColor) || px(s.borderRightWidth) > 0 || s.boxShadow !== 'none';
  };
  /** The cards of a row that end on the same line as this one, itself included. */
  const level = card => {
    const end = seatBox(card).bottom, out = [card];
    for (let c = card; c && !isPage(c); c = c.parentElement) {
      if (Math.abs(seatBox(c).bottom - end) > 2) break;
      const row = rowOf(c);
      if (!row) continue;
      const top = seatBox(c);
      for (const cell of row.grid ? [...row.el.children] : row.items) {
        const q = seatBox(cell);
        if (cell === c || !inFlow(cell) || q.top >= top.bottom - 2 || Math.abs(q.bottom - end) > 2) continue;
        const it = [cell, ...cell.querySelectorAll('*')].find(n => { const e = seatBox(n); return Math.abs(e.bottom - end) < 2 && e.width > q.width * .8 && isCard(n) && n.tagName !== 'TABLE'; });
        if (it) out.push(it);
      }
      break;
    }
    return out;
  };
  const keepSizes = () => store(SIZE_KEY, sizes);
  let echoes = [];
  /** Charts whose page does not redraw them when their box changes. */
  const fit = () => { if (window.echarts) document.querySelectorAll('[_echarts_instance_]').forEach(el => { const c = window.echarts.getInstanceByDom(el), w = el.clientWidth, h = el.clientHeight; if (c && w && h && (c.getWidth() !== w || c.getHeight() !== h)) c.resize(); }); };
  const echo = () => { window.dispatchEvent(new Event('resize')); fit(); };
  /** The saved widths on what is in the page now; a row is left alone where the page itself lays it out in other columns. */
  const applySizes = () => {
    if (EMBEDDED || !sizes || focused) return;
    const now = atHome(sizeAll), moved = lastMoves !== (lastMoves = now.sig);
    // A page may draw itself anew each time it hears of a new size, which brings us here again: not for ever.
    const t0 = Date.now();
    echoes = echoes.filter(t => t0 - t < 2000);
    if (now.res && echoes.length < 4 || moved && echoes.length < 4) { echoes.push(t0); echo(); } else if (now.res || moved) fit();
  };
  const sizeAll = () => {
    let changed = false;
    for (const map of [sized, wide, tall]) for (const el of [...map.keys()]) if (!el.isConnected) map.delete(el);
    if (window.innerWidth <= NARROW) { const any = sized.size + wide.size + tall.size > 0; [sized, wide, tall].forEach(m => unsize('', m)); return any; }
    for (const [key, v] of Object.entries(sizes)) {
      const [path, first] = key.split('|'), el = atPath(path);
      if (!el) continue;
      if (first === 'h') {
        const it = shownIn(el), s = tall.get(it);
        // Drawn since, or drawn anew: another chart or table takes the height now.
        if (s && s.path === key && s.body === (it.tagName === 'IFRAME' || isPlain(it) ? null : bodyOf(it))) continue;
        setHeight(it, key, v.h); changed = true;
        continue;
      }
      if (v.w !== undefined) {
        const els = alike(el);
        if (!wide.has(el)) { setWidth(els, key, v.w); changed = true; }
        continue;
      }
      const cell = el.children[first || 0], done = first === undefined ? el : cell;
      if (!cell || sized.has(done) && sized.get(done).at === window.innerWidth && (first === undefined || [...el.children].slice(+first, +first + v.n).every(c => sized.has(c)))) continue;
      unsize(key);
      const row = rowOf(cell);
      if (row && row.sizes.length === v.n && !row.grid === (first !== undefined)) { setRow(row, key, v.r); changed = true; }
    }
    return changed;
  };
  if (!EMBEDDED) {
    sizes = store(SIZE_KEY) || {};
    for (const [k, v] of Object.entries(sizes)) if (v.w !== undefined && !k.endsWith('|w')) { delete sizes[k]; sizes[k + '|w'] = v; }   // as kept on the first day
    let bar = null, frameOf = null, at = null, drag = null, busy = false, width = window.innerWidth;
    const soon = () => { if (busy || drag || !Object.keys(sizes).length && !Object.keys(moves).length) return; busy = true; setTimeout(() => { busy = false; if (!drag) { applySizes(); watch(); } }, 30); };
    const start = () => { soon(); new MutationObserver(soon).observe(document.body, { childList: true, subtree: true }); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
    /** The boundary with the card's neighbour at its right (1) or left (-1): between the cells i and i + 1 of a row. */
    const beside = (card, side) => {
      const at = q => side > 0 ? q.right : q.left, edge = at(seatBox(card));
      for (let c = card; c && !isPage(c); c = c.parentElement) {
        const q = at(seatBox(c));
        if (Math.abs(q - edge) > 24) break;
        const row = rowOf(c);
        if (!row) continue;
        const i = side > 0 ? row.edges.findIndex(v => Math.abs(v - q) < 2) : row.edges.findIndex((v, k) => k + 1 < row.sizes.length && Math.abs(v + (row.grid ? row.gap : seatBox(row.items[k + 1]).left - v) - q) < 2);
        if (i < 0 || i >= row.sizes.length - 1) continue;
        return { cell: c, row, i, gap: Math.max(0, row.grid ? (row.sizes[i + 1] ? row.gap : 0) : seatBox(row.items[i + 1]).left - row.edges[i]) };
      }
      return null;
    };
    const noForm = n => n.tagName === 'IFRAME' || isPlain(n) || plainIn(n).length > 0 || !n.querySelector('input,select,textarea');
    /** The card with a corner at (x, y): dragged there, width and height change together. */
    const findCorner = (x, y) => {
      for (const d of [9, 14]) for (const sx of [1, -1]) for (const sy of [1, -1]) for (let n = document.elementsFromPoint(x - sx * d, y - sy * d).find(q => q !== bar); n && !isPage(n); n = n.parentElement) {
        if (n.closest('.amber-tools,.amber-focus') || /^(fixed|absolute)$/.test(getComputedStyle(n).position)) break;
        const top = plainAbove(n), q = n.getBoundingClientRect();
        if (top && top !== n || n.tagName === 'TABLE') continue;
        const ox = sx * (x - (sx > 0 ? q.right : q.left)), oy = sy * (y - (sy > 0 ? q.bottom : q.top));   // how far outside
        if (ox >= -10 && ox <= 8 && oy >= -10 && oy <= 8 && isCard(n) && noForm(n)) return { card: seatOf(n), corner: [sx, sy] };
      }
      return null;
    };
    /** The card with its right edge at (x, y), and what dragging it changes. */
    const find = (x, y) => {
      const corner = findCorner(x, y);
      if (corner) return corner;
      for (const d of [0, 6, 12, 18]) {
        let card = null;
        for (let n = document.elementsFromPoint(x - d, y).find(q => q !== bar); n && !isPage(n); n = n.parentElement) {
          if (n.closest('.amber-tools,.amber-focus') || /^(fixed|absolute)$/.test(getComputedStyle(n).position)) { card = null; break; }
          const gone = plainAbove(n);
          if (gone && gone !== n) continue;   // inside a table or a chart
          const e = n.getBoundingClientRect().right;
          // The outermost one, unless one in it has a neighbour or free columns at its right.
          if (x - e >= -5 && x - e <= 20 && isCard(n) && !(card && beside(seatOf(card), 1))) card = n;
        }
        if (!card) continue;
        const e = card.getBoundingClientRect(), n = beside(seatOf(card), 1);
        if (n) return x - e.right > n.gap + 5 ? findBottom(x, y) : { card: n.cell, row: n.row, i: n.i, x: n.row.edges[n.i] + n.gap / 2 };
        if (x - e.right > 8) return findBottom(x, y);
        // Its own scroll bar stays free to use.
        const scrolls = card.scrollHeight > card.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(card).overflowY);
        return { card: seatOf(card), x: e.right + (scrolls ? 5 : 0) };
      }
      return findBottom(x, y);
    };
    /** The card with its bottom edge at (x, y): one with a report in it, or at least no form. */
    const findBottom = (x, y) => {
      for (const d of [0, 6, 12]) for (let n = document.elementsFromPoint(x, y - d).find(q => q !== bar); n && !isPage(n); n = n.parentElement) {
        if (n.closest('.amber-tools,.amber-focus') || /^(fixed|absolute)$/.test(getComputedStyle(n).position)) break;
        const top = plainAbove(n), off = y - n.getBoundingClientRect().bottom;
        if (top && top !== n || n.tagName === 'TABLE' || off < -5 || off > 8 || !isCard(n)) continue;
        if (!noForm(n)) continue;
        return { card: seatOf(n), y: n.getBoundingClientRect().bottom };
      }
      return null;
    };
    const place = () => {
      frameOf.hidden = !at.corner;
      if (at.corner) {
        const q = seatBox(at.card), [sx, sy] = at.corner;
        bar.style.cssText = `left:${(sx > 0 ? q.right : q.left) - 9}px;top:${(sy > 0 ? q.bottom : q.top) - 9}px;width:18px;height:18px`;
        frameOf.style.cssText = `left:${q.left - 1}px;top:${q.top - 1}px;width:${q.width + 2}px;height:${q.height + 2}px`;
        return;
      }
      if (at.y !== undefined) {
        const r = seatBox(at.card), left = Math.max(0, r.left);
        bar.style.cssText = `left:${left}px;top:${Math.min(at.y, window.innerHeight - 5) - 5}px;width:${Math.max(0, Math.min(document.documentElement.clientWidth, r.right) - left)}px;height:10px`;
        return;
      }
      const r = seatBox(at.card), top = Math.max(0, r.top), end = Math.min(window.innerHeight, r.bottom);
      bar.style.cssText = `left:${Math.min(at.x, document.documentElement.clientWidth - 5) - 5}px;top:${top}px;height:${Math.max(0, end - top)}px`;
    };
    const hide = () => { if (bar && !drag) { bar.remove(); at = null; } };
    const show = found => {
      css();
      at = found;
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'amber-edge';
        frameOf = document.createElement('i');   // the card's outline, while a corner is used
        bar.appendChild(frameOf);
        bar.addEventListener('pointerleave', hide);
        bar.addEventListener('pointerdown', grab);
        bar.addEventListener('click', ev => ev.stopPropagation());
        bar.addEventListener('dblclick', ev => {
          ev.stopPropagation();
          if (!at) return;
          const n = at.corner ? beside(at.card, at.corner[0]) : at.row && at;
          const high = level(at.card).map(c => pathOf(c) + '|h');
          atHome(() => {
          const wide = [n ? rowKey(n.row) : pathOf(contentOf(at.card)) + '|w'];
          for (const key of at.corner ? [...wide, ...high] : at.y !== undefined ? high : wide) { delete sizes[key]; unsize(key); }
          });
          keepSizes(); hide(); echo();
        });
      }
      bar.classList.toggle('flat', at.y !== undefined);
      bar.classList.toggle('corner', !!at.corner); bar.classList.toggle('up', !!at.corner && at.corner[0] !== at.corner[1]);
      document.body.appendChild(bar);
      place();
    };
    function grab(ev) {
      // The page may have drawn its cards again since.
      if (at && !(at.card.isConnected && (!at.row || at.row.el.isConnected))) at = find(ev.clientX, ev.clientY);
      if (ev.button || !at) return;
      ev.preventDefault();
      hideTools();
      const g = at, [sx, sy] = g.corner || [1, 1], cardPath = pathOf(g.card), x0 = ev.clientX, y0 = ev.clientY;
      const flat = g.y !== undefined, n = g.corner ? beside(g.card, sx) : g.row && g, first = flat ? null : atHome(() => wider(g.card, n, sx)).res, second = flat || g.corner ? higher(g.card) : null;
      const g0 = flat ? g.y : g.x;
      let frame = 0, last = null;
      const cover = document.createElement('div');   // the cursor stays the same wherever the pointer goes
      cover.className = 'amber-edge-cover' + (flat ? ' flat' : g.corner ? ' corner' + (sx !== sy ? ' up' : '') : '');
      bar.setPointerCapture(ev.pointerId);
      drag = true; bar.classList.add('on');
      const move = () => {
        const [dx, dy] = atHome(() => [first ? first.move(last[0] - x0) : 0, second ? second.move((last[1] - y0) * sy) : 0]).res;
        if (flat) at.y = g0 + dy; else if (!g.corner) at.x = g0 + dx;
      };
      // A page that draws its cards again when its size changes: the new ones take the size, and the edge follows them.
      const redrawn = () => { if (at.card.isConnected) return; at.card = atPath(cardPath) || at.card; atHome(() => [first, second].forEach(p => p && p.keys.forEach(k => unsize(k)))); applySizes(); };
      const go = m => {
        if (last === null) { if (flat ? m.clientY === y0 : m.clientX === x0 && (!g.corner || m.clientY === y0)) return; document.body.appendChild(cover); }
        last = [m.clientX, m.clientY];
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!drag) return; move(); echo(); redrawn(); place(); });
      };
      const end = () => {
        document.removeEventListener('pointermove', go, true); document.removeEventListener('pointerup', end, true); document.removeEventListener('pointercancel', end, true);
        cancelAnimationFrame(frame);
        drag = null; bar.classList.remove('on'); cover.remove();
        if (last === null) { if (first) atHome(first.undo); return; }   // only a click: the edge stays, the next one may make it a double click
        move(); keepSizes(); hide(); echo(); applySizes();
      };
      document.addEventListener('pointermove', go, true); document.addEventListener('pointerup', end, true); document.addEventListener('pointercancel', end, true);
    }
    /** Changing a card's height by dy, with the ones level with it. */
    function higher(card) {
      const cards = level(card), from = seatBox(card).height, keys = cards.map(c => pathOf(c) + '|h');
      const min = Math.min(from, Math.max(...cards.map(shownIn).map(c => { const b = c.tagName === 'IFRAME' || isPlain(c) ? null : bodyOf(c); return b ? around(c, b) + Math.min(80, heightOf(b)) : 60; })));
      return { keys, move: dy => {
        const h = Math.round(Math.max(min, Math.min(4000, from + dy)));
        keys.forEach((k, i) => { sizes[k] = { h }; const c = cards[i].isConnected ? cards[i] : atPath(k.split('|')[0]); if (c) setHeight(shownIn(c), k, h); });
        return h - from;
      } };
    }
    /** Moving a card's right (side 1) or left (-1) edge by dx: against its neighbour there (n), or the page's content as a whole. */
    function wider(card, n, side) {
      if (n) {
        const { row, i } = n, from = row.sizes.slice(), both = from[i] + from[i + 1], min = Math.min(MIN_CARD, both / 4), key = rowKey(row);
        // Nothing in the columns after it: the card may take them all, up to the end of the grid.
        const start = row.edges[i] - from[i], end = row.edges[row.edges.length - 1];
        if (row.grid && ![...row.el.children].some(c => inFlow(c) && seatBox(c).right > row.edges[i] + 2)) return { keys: [key], undo: () => {}, move: dx => {
          const w = Math.max(Math.min(MIN_CARD, from[i]), from[i] + dx), left = end - start - w - row.gap, full = left < 24;
          const now = from.map((v, k) => k < i ? v : k === i ? (full ? end - start : w) : k === i + 1 && !full ? left : 0);
          setRow(row, key, now);
          sizes[key] = { n: now.length, r: now.map(v => Math.round(v * 100) / 100) };
          return now[i] - from[i];
        } };
        return { keys: [key], undo: () => {}, move: dx => {
          const now = from.slice();
          now[i] = Math.max(min, Math.min(both - min, from[i] + dx)); now[i + 1] = both - now[i];
          setRow(row, key, now);
          sizes[key] = { n: now.length, r: now.map(v => Math.round(v * 100) / 100) };
          return now[i] - from[i];
        } };
      }
      const el = contentOf(card), els = alike(el), from = el.getBoundingClientRect().width, key = pathOf(el) + '|w';
      const edge = () => { const q = card.getBoundingClientRect(); return side > 0 ? q.right : -q.left; };
      // How far the edge goes when the width changes by 20: half of it when the content is centred. And how wide it can be.
      setWidth(els, key, 0);
      const room = el.getBoundingClientRect().width;
      setWidth(els, key, room - 20); const a = edge(); setWidth(els, key, room - 40); const b = edge();
      setWidth(els, key, from);
      // An edge that stays where it is (the left one of content that is not centred): the width follows the pointer.
      const goes = (a - b) / 20, rate = goes < .1 ? 1 : Math.max(.25, Math.min(1, goes)), min = Math.min(MIN_PAGE, room);
      return { keys: [key], undo: () => { if (!sizes[key]) unsize(key); }, move: dx => {
        const w = Math.round(Math.max(min, Math.min(room, from + side * dx / rate)));
        setWidth(els, key, w >= room ? 0 : w);
        sizes[key] = { w: w >= room ? 0 : w };   // 0: all the room there is, also in a wider window
        return side * (w - from) * rate;
      } };
    }
    // ---------- a card is held anywhere but on what is used by itself: a table, a link, a field, a chart that is dragged
    // Whoever made the page; the others see the cards where they were put.
    let mayMove = false;
    custom.then(r => { moves = r.places || {}; mayMove = !!r.edit; if (!Object.keys(moves).length) return; if (document.body) applySizes(); soon(); }, () => {});
    const HANDS_OFF = 'table,a,button,input,select,textarea,label,summary,iframe,video,audio,[contenteditable],[draggable=true],[role=button],[role=slider],.amber-edge,.amber-tools,.amber-filter,.amber-filters,.amber-focus';
    const inside = n => [...n.children].flatMap(c => /^(TABLE|IFRAME|CANVAS|svg|SCRIPT|STYLE)$/.test(c.tagName) ? [] : isCard(c) && !isPlain(c) ? [c] : inside(c));
    const full = c => c.classList.contains('amber-kpi') || plainIn(c).length > 0 || !!c.querySelector('iframe');
    /** The page's cards. A box that holds several of them, such as a white page, is not one itself. */
    const deckOf = n => [...n.children].flatMap(c => {
      if (/^(SCRIPT|STYLE|TABLE|HEADER|NAV|FOOTER)$/.test(c.tagName) || c.matches('.amber-edge,.amber-tools,.amber-focus,.amber-filter,.amber-filters') || !c.getClientRects().length || /^(fixed|absolute|sticky)$/.test(getComputedStyle(c).position)) return [];
      if (c.matches('.amber-embed')) return [c];   // with its heading
      if (!isCard(c)) return deckOf(c);
      const has = inside(c);
      if (has.filter(full).length > 1 || has.length > 1 && heightOf(c) > document.body.scrollHeight * .6) return deckOf(c);
      return noForm(c) ? [c] : [];
    });
    let deck = [], deckAt = 0;
    const cardAt = el => {
      if (Date.now() - deckAt > 500 || deck.some(c => !c.isConnected)) { deck = deckOf(document.body); deckAt = Date.now(); }
      return deck.length > 1 && el ? deck.find(c => c.contains(el)) : null;
    };
    /** Zooming, panning and brushing in a chart go on working. */
    const ownDrag = el => {
      const box = window.echarts && el.closest('[_echarts_instance_]'), chart = box && window.echarts.getInstanceByDom(box), o = chart && chart.getOption();
      return !!o && [].concat(o.dataZoom || [], o.brush || []).length + [].concat(o.series || [], o.geo || []).filter(v => v && (v.roam || v.draggable)).length + [].concat(o.visualMap || []).filter(v => v && v.calculable).length > 0;
    };
    const holdable = ev => {
      const el = ev.target;
      if (!mayMove || !el || !el.closest || ev.pointerType === 'touch' || window.innerWidth <= NARROW || focused || el.closest(HANDS_OFF)) return null;
      const q = el.getBoundingClientRect();
      if (el.clientWidth && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) && (ev.clientX > q.left + el.clientLeft + el.clientWidth || ev.clientY > q.top + el.clientTop + el.clientHeight)) return null;   // its scroll bar
      const card = cardAt(el);
      return card && !ownDrag(el) ? card : null;
    };
    let held = null;
    const onSelect = ev => ev.preventDefault();
    // A double click selects a word as ever, to copy it.
    document.addEventListener('mousedown', ev => { if (ev.detail > 1 && held && !held.on) held.end(false); });
    document.addEventListener('pointerdown', ev => {
      if (ev.button || held || drag) return;
      const card = holdable(ev);
      if (!card) return;
      const x0 = ev.clientX, y0 = ev.clientY, root = document.documentElement, lift = new Map(), sx = window.scrollX, sy = window.scrollY;
      let to = null, mark = null, last = [x0, y0], timer = 0;
      const show = () => {
        if (!held || !held.on) return;
        if (!card.isConnected) return held.end(false);
        const [x, y] = last, edge = y < 40 ? -12 : y > window.innerHeight - 40 ? 12 : 0;
        if (edge) window.scrollBy(0, edge);
        setStyle(card, '', { transform: `translate(${x - x0 + window.scrollX - sx}px,${y - y0 + window.scrollY - sy}px)` }, lift);
        const over = cardAt(document.elementFromPoint(x, y));
        to = over && over !== card ? over : null;
        mark.hidden = !to;
        if (to) { const q = to.getBoundingClientRect(); mark.style.cssText = `left:${q.left - 2}px;top:${q.top - 2}px;width:${q.width + 4}px;height:${q.height + 4}px`; }
      };
      const go = m => {
        last = [m.clientX, m.clientY];
        if (!held.on) {
          if (Math.hypot(last[0] - x0, last[1] - y0) < 5) return;
          held.on = drag = true;
          getSelection().removeAllRanges(); css(); hideTools(); if (bar) { bar.remove(); at = null; }
          try { root.setPointerCapture(ev.pointerId); } catch { /* released since */ }
          mark = document.createElement('div'); mark.className = 'amber-drop'; mark.hidden = true; document.body.appendChild(mark);
          root.classList.add('amber-moving');
          setStyle(card, '', { opacity: '.85', 'z-index': '2147483000', position: 'relative', 'pointer-events': 'none', 'box-shadow': '0 10px 28px rgba(0,0,0,.2)', transition: 'none' }, lift);
          timer = setInterval(show, 30);   // also while the pointer rests at the edge and the page scrolls
        }
        show();
      };
      const up = () => held.end(true), off = () => held.end(false), esc = k => { if (k.key === 'Escape') held.end(false); };
      const on = { pointermove: go, pointerup: up, pointercancel: off, selectstart: onSelect, dragstart: onSelect, keydown: esc };
      held = { on: false, end: ok => {
        const was = held.on;
        held = null;
        for (const [k, f] of Object.entries(on)) document.removeEventListener(k, f, true);
        if (!was) return;
        clearInterval(timer); drag = null; unsize('', lift); mark.remove(); root.classList.remove('amber-moving');
        // The release is no click on what lies there.
        const stop = e => { e.stopPropagation(); e.preventDefault(); };
        document.addEventListener('click', stop, true); setTimeout(() => document.removeEventListener('click', stop, true));
        if (!ok || !to || !to.isConnected || !card.isConnected) return soon();
        const before = Object.assign({}, moves), a = seatOf(card), b = seatOf(to), [pa, pb, ca, cb] = [a, b, card, to].map(pathOf);
        for (const [seat, it] of [[pb, ca], [pa, cb]]) if (seat === it) delete moves[seat]; else moves[seat] = it;
        ask({ type: 'setPlaces', places: moves }).catch(e => {
          moves = before; atHome(() => unsize('', tall)); applySizes();
          status('卡片位置没有保存成功：' + e.message, true); setTimeout(() => status(''), 5000);
        });
        // A height set by hand belongs to the seat.
        atHome(() => unsize('', tall));
        applySizes(); watch();
      } };
      for (const [k, f] of Object.entries(on)) document.addEventListener(k, f, true);
    });
    // Something in a card that was moved got higher or lower: its seat goes with it.
    let watched = '';
    const grown = window.ResizeObserver && new ResizeObserver(() => soon());
    const watch = () => { if (!grown) return; const list = seats.flatMap(([c]) => c.isConnected ? [...c.children] : []), key = list.map(pathOf).join(); if (key === watched && list.every(c => c.__amberSeen)) return; watched = key; grown.disconnect(); list.forEach(c => { c.__amberSeen = true; grown.observe(c); }); };
    let pending = null;
    document.addEventListener('pointermove', ev => {
      if (drag || ev.buttons || ev.pointerType === 'touch' || window.innerWidth <= NARROW || focused || (bar && bar.contains(ev.target))) return;
      if (!pending) requestAnimationFrame(() => { const p = pending; pending = null; if (drag || !document.body) return; const f = find(p.clientX, p.clientY); if (f) show(f); else hide(); document.documentElement.classList.toggle('amber-grab', !f && !!holdable(p)); });
      pending = ev;
    });
    document.addEventListener('scroll', hide, true);
    // On paper everything is there, nothing is scrolled away.
    window.addEventListener('beforeprint', () => atHome(() => unsize('', tall))); window.addEventListener('afterprint', () => applySizes());
    window.addEventListener('resize', () => { if (window.innerWidth !== width) { width = window.innerWidth; hide(); soon(); } });
  }
  // ---------- titles: whoever made the page double-clicks a card's title to change it, for everyone who looks at the page.
  // Kept by the text the page itself gives it: when the page changes that, the page's own title shows again.
  const TITLES = '.amber-card-h>span,.amber-kpi>.k,h1,h2,h3,h4,h5,h6', tidy = s => s.replace(/\s+/g, ' ').trim();
  let titles = {}, mayTitle = false, typing = null;
  const titleNow = k => Object.prototype.hasOwnProperty.call(titles, k) && titles[k] || '';
  const titleAs = new WeakMap();   // text node -> { own: the page's text, shown }
  /** The text of a title: the only one in it, beside icons. */
  const titleText = el => {
    if (el.closest('table,a,button,.amber-tools,.amber-focus-back')) return null;
    const texts = [...el.childNodes].filter(n => n.nodeType === 3 && n.data.trim());
    return texts.length === 1 && [...el.children].every(c => c.tagName === 'BR' || !c.textContent.trim()) ? texts[0] : null;
  };
  const applyTitles = () => {
    const seen = new Map();
    for (const el of document.querySelectorAll(TITLES)) {
      if (typing && el.contains(typing)) { const own = typing.amberOwn; seen.set(own, (seen.get(own) || 0) + 1); continue; }
      const n = titleText(el);
      if (!n) continue;
      const was = titleAs.get(n), own = was && was.shown === n.data ? was.own : tidy(n.data), nth = (seen.get(own) || 0) + 1, key = nth > 1 ? `${own}|${nth}` : own;
      seen.set(own, nth);
      const to = titleNow(key) || own;
      if (tidy(n.data) !== to) n.data = to;
      titleAs.set(n, { own, key, shown: n.data });
      if (mayTitle) el.setAttribute('data-amber-title', '');
    }
  };
  const editTitle = el => {
    const n = titleText(el), t = n && titleAs.get(n);
    if (!t) return;
    const box = typing = document.createElement('span'), was = n.data;
    box.amberOwn = t.own;
    box.className = 'amber-title-edit'; box.textContent = tidy(was); box.contentEditable = 'plaintext-only';
    n.replaceWith(box); box.focus(); getSelection().selectAllChildren(box);
    let done = false;
    const end = async ok => {
      if (done) return;
      done = true;
      const to = tidy(box.textContent).slice(0, 60);
      typing = null; getSelection().removeAllRanges(); box.replaceWith(n);
      if (!ok || to === tidy(was)) return;
      const before = titles;
      titles = Object.assign({}, titles, { [t.key]: to }); applyTitles();
      try { titles = (await ask({ type: 'setTitle', key: t.key, title: to })).titles; }
      catch (e) { titles = before; status('标题没有保存成功：' + e.message, true); setTimeout(() => status(''), 5000); }
      applyTitles();
    };
    box.addEventListener('blur', () => end(true));
    box.addEventListener('keydown', ev => { ev.stopPropagation(); if (ev.isComposing) return; if (ev.key === 'Enter') { ev.preventDefault(); end(true); } else if (ev.key === 'Escape') end(false); });
    for (const k of ['click', 'dblclick']) box.addEventListener(k, ev => ev.stopPropagation());
  };
  custom.then(r => {
    titles = r.titles || {}; mayTitle = !!r.edit;
    if (!mayTitle && !Object.keys(titles).length) return;
    const start = () => { if (mayTitle) css(); applyTitles(); new MutationObserver(applyTitles).observe(document.body, { childList: true, subtree: true, characterData: true }); };
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
    if (mayTitle) document.addEventListener('dblclick', ev => { const el = ev.target && ev.target.closest && ev.target.closest(TITLES); if (el && !typing) editTitle(el); });
  }, () => {});
  // 20px line icons: link (two chain links), open (box with an arrow out), download (arrow into a tray).
  const NO_LINK = '这个报表没有设置', NO_DATA = '没有可导出的数据';
  const ICON = {
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13.5a4.5 4.5 0 006.4.4l2.6-2.6a4.5 4.5 0 00-6.4-6.4l-1.4 1.4"/><path d="M14 10.5a4.5 4.5 0 00-6.4-.4l-2.6 2.6a4.5 4.5 0 006.4 6.4l1.4-1.4"/></svg>',
    open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v4.5A1.5 1.5 0 0116.5 20h-11A1.5 1.5 0 014 18.5v-11A1.5 1.5 0 015.5 6H10"/></svg>',
    excel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M4 15.5v3A1.5 1.5 0 005.5 20h13a1.5 1.5 0 001.5-1.5v-3"/></svg>',
  };
  Amber.setParams = p => { shared = Object.assign({}, shared, p || {}); pushAll(); };
  Amber.setFilter = f => setFilter(f);
  Amber.onFilter = fn => { filterFns.push(fn); if (Object.keys(filter).length) fn(Object.assign({}, filter)); };
  Amber.filterBar = (el, labels) => {
    css();
    el = typeof el === 'string' ? document.querySelector(el) : el;
    el.classList.add('amber-filter');
    el.addEventListener('click', ev => { const k = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-k'); if (k) setFilter({ [k]: null }); });
    bars.push({ el, labels: labels || {} });
    drawBars();
  };
  Amber.embed = async (el, key, opts) => {
    if (EMBEDDED) throw new Error('嵌入的页面里不能再嵌入页面');
    opts = opts || {};
    el = typeof el === 'string' ? document.querySelector(el) : el;
    const all = await (infoP || (infoP = ask({ type: 'embeds' })));
    const e = all[key];
    if (!e) throw new Error(`amber.json 的 embeds 里没有「${key}」`);
    css();
    const box = document.createElement('div');
    box.className = 'amber-embed';
    const saved = store(`amber-embed:${PAGE_ID}:${key}`) || {};
    const canFollow = !e.denied && Object.keys(e.params || {}).length > 0;
    const canLink = !e.denied && ((e.receive || []).length + (e.emit || []).length) > 0;
    // Parameters follow the host's as amber.json says (no switch for viewers); filtering can be switched off per viewer.
    const x = { e, follow: canFollow && e.follow !== false, link: canLink && (saved.link !== undefined ? saved.link : true), fixed: !!opts.height };
    const kit = toolKit(box);
    const tool = t => kit.add(t);
    if (canLink) {
      const fields = [(e.receive || []).length ? '接收：' + e.receive.join('、') : '', (e.emit || []).length ? '发出：' + e.emit.join('、') : ''].filter(Boolean).join('；');
      const tip = () => `点击联动：${x.link ? '已打开' : '已关闭'}（${fields}），点一下${x.link ? '关闭' : '打开'}`;
      const short = () => x.link ? '点击联动：开' : '点击联动：关';
      tool({ title: tip(), tip: short(), icon: ICON.link, on: x.link, onClick: b => {
        x.link = !x.link;
        store(`amber-embed:${PAGE_ID}:${key}`, { link: x.link });
        b.classList.toggle('on', x.link); b.setAttribute('aria-label', tip()); b.setAttribute('data-tip', short());
        push(x);
      } });
    } else if (e.src) tool({ tip: '点击联动', icon: ICON.link, off: NO_LINK });
    if (e.page) tool({ tip: e.owner ? `打开原页面 · ${e.owner} 维护` : '打开原页面', title: `打开原页面：${opts.title || e.title}${e.name ? `（${e.name}${e.owner ? '，' + e.owner + ' 维护' : ''}）` : ''}`, icon: ICON.open, onClick: () => ask({ type: 'openEmbed', key, state: { params: stateFor(x).params, filter: stateFor(x).filter } }) });
    if (e.src) tool({ tip: '导出 Excel', title: '导出 Excel：这个报表当前的数据', icon: ICON.excel, onClick: async () => {
      try {
        const data = await askEmbed(x, 'export');
        if (!data || !sheetsOf(data).some(sh => sh.rows.length)) return alert('这个报表没有可导出的数据');
        // One table taken from the page: name its sheet after the report.
        if (Array.isArray(data.sheets) && data.sheets.length === 1 && /^表\d+$/.test(data.sheets[0].name || '')) data.sheets[0].name = opts.title || e.title;
        Amber.exportExcel(data.name || opts.title || e.title, data);
      } catch (err) { alert('导出失败：' + (err && err.message || err)); }
    } });
    for (const t of opts.tools || []) tool({ title: String(t.title || ''), icon: t.icon || esc(String(t.title || '?').slice(0, 1)), onClick: () => t.onClick && t.onClick(handle) });
    x.toggleTools = on => kit.show(on);
    if (e.src) {
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-downloads allow-modals');
      f.setAttribute('referrerpolicy', 'no-referrer');
      if (opts.height) f.style.height = typeof opts.height === 'number' ? opts.height + 'px' : opts.height;
      f.src = e.src;
      x.frame = f;
      box.appendChild(f);
    } else {
      const d = document.createElement('div');
      d.className = 'amber-embed-deny';
      d.textContent = e.message || '无法显示这个页面';
      box.appendChild(d);
    }
    el.innerHTML = '';
    el.appendChild(box);
    embeds.set(key, x);
    const handle = { key, info: e, frame: x.frame || null, element: box, get follow() { return x.follow; }, get link() { return x.link; }, refresh: () => push(x), showTools: on => x.toggleTools(on !== false) };
    return handle;
  };

  // ---------- embedded side
  let lastParams = null, lastFilter = '{}', got = false, follow = false;
  let exportFn = null;
  /** The tables on the page, for export when it registered nothing: header from <th>, numbers kept as numbers. */
  const scrapeTables = (root) => [...(root && root.tagName === 'TABLE' ? [root] : (root || document).querySelectorAll('table'))].map((t, i) => {
    const rows = [...t.rows].map(r => [...r.cells].map(c => { const v = c.innerText.trim(); return /^-?[\d,]+(\.\d+)?$/.test(v) ? Number(v.replace(/,/g, '')) : v; }));
    const head = t.tHead && t.tHead.rows.length ? rows.shift() : null;
    return { name: (t.caption && t.caption.innerText) || `表${i + 1}`, columns: head ? head.map((h, j) => ({ name: j, label: String(h) })) : undefined, rows };
  }).filter(sh => sh.rows.length);
  Amber.onExport = fn => { exportFn = fn; };
  /** A report module of this page gets the same tools as an embedded report: 点击联动 (when opts.link), on its own, 导出 Excel. */
  Amber.module = (el, opts) => {
    opts = opts || {};
    el = typeof el === 'string' ? document.querySelector(el) : el;
    if (!el) throw new Error('Amber.module：找不到这个元素');
    if (el.__amberModule && (!el.__amberModule.auto || opts.auto)) return el.__amberModule;
    if (el.__amberModule) el.__amberModule.drop();
    const title = opts.title || el.getAttribute('data-amber-module') || ((el.querySelector('h1,h2,h3,h4') || {}).textContent || '').trim() || document.title || '报表';
    const st = { link: true };
    let kit = null;
    const h = {
      element: el, title,
      get link() { return st.link; },
      filter: () => st.link ? Object.assign({}, filter) : {},
      emit: f => { if (!st.link) return false; if (EMBEDDED) return Amber.emit(f); setFilter(f); return true; },
      showTools: on => kit && kit.show(on !== false),
    };
    h.auto = !!opts.auto;
    h.drop = () => { if (kit) kit.drop(); delete el.__amberModule; };
    el.__amberModule = h;
    // Inside another page the host shows the tools for the whole page.
    if (EMBEDDED) return h;
    kit = toolKit(el);
    kit.auto = !!opts.auto;
    if (opts.link) {
      const k = `amber-module:${PAGE_ID}:${opts.key || title}`;
      const saved = store(k);
      if (saved && saved.link === false) st.link = false;
      const short = () => st.link ? '点击联动：开' : '点击联动：关';
      kit.add({ tip: short(), title: '点击联动', icon: ICON.link, on: st.link, onClick: b => {
        st.link = !st.link;
        store(k, { link: st.link });
        b.classList.toggle('on', st.link); b.setAttribute('data-tip', short());
        if (opts.onLink) try { opts.onLink(st.link); } catch (e) { console.error(e); }
      } });
    } else kit.add({ tip: '点击联动', icon: ICON.link, off: NO_LINK });
    kit.add({ tip: '单独查看', title: `单独查看：${title}`, icon: ICON.open, onClick: () => focusOn(el, title) });
    kit.add({ tip: '导出 Excel', title: `导出 Excel：${title}`, icon: ICON.excel, off: NO_DATA, when: () => opts.canExport ? opts.canExport() : !!opts.export || !!el.querySelector('table'), onClick: async () => {
      try {
        const data = opts.export ? await opts.export() : { sheets: scrapeTables(el) };
        if (!data || !sheetsOf(data).some(sh => sh.rows.length)) return alert('这个报表没有可导出的数据');
        if (Array.isArray(data.sheets) && data.sheets.length === 1 && /^表\d+$/.test(data.sheets[0].name || '')) data.sheets[0].name = title;
        Amber.exportExcel(data.name || title, data);
      } catch (err) { alert('导出失败：' + (err && err.message || err)); }
    } });
    return h;
  };
  /** What Amber.render drew gets the tools too, unless the page made a module of it (or does later: that one counts).
   *  The box around it, when it holds nothing else but a heading: that is the report people see and click. */
  const renderTools = (el, blocks) => {
    el.__amberBlocks = blocks;
    if (EMBEDDED || !el.parentElement || !blocks.some(b => b.kind === 'table' || b.kind === 'chart')) return;
    if (el.closest('.amber-mod') || el.querySelector('.amber-mod')) return;
    const box = boxOf(el);
    const sheets = () => (el.__amberBlocks || []).map(b => {
      const d = b.data || {}, rows = b.kind === 'table' ? d.rows : b.kind === 'chart' && d.data && d.data.values;
      return Array.isArray(rows) && rows.length ? { name: typeof d.title === 'string' ? d.title : '', columns: b.kind === 'table' ? d.columns : undefined, rows } : null;
    }).filter(Boolean).map((sh, i) => Object.assign(sh, { name: sh.name || `表${i + 1}` }));
    Amber.module(box, { auto: true, export: () => ({ sheets: sheets() }) });
  };
  const autoModules = () => document.querySelectorAll('[data-amber-module]').forEach(el => { try { Amber.module(el); } catch (e) { console.error(e); } });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoModules); else setTimeout(autoModules, 0);
  async function embeddedAsk(m) {
    let data;
    try { data = m.what === 'export' ? (exportFn ? await exportFn() : { sheets: scrapeTables() }) : undefined; } catch (e) { console.error(e); }
    window.parent.postMessage({ amberEmbed: 1, type: 'reply', rid: m.rid, data: data === undefined ? null : JSON.parse(JSON.stringify(data)) }, ME);
  }
  function embeddedState(m) {
    if (m.type === 'ask') return embeddedAsk(m);
    if (m.type !== 'state') return;
    const p = JSON.stringify(m.params), f = JSON.stringify(m.filter || {});
    if (!got || p !== JSON.stringify(lastParams) || follow !== !!m.follow) { lastParams = m.params; follow = !!m.follow; paramFns.forEach(fn => { try { fn(m.params, { follow }); } catch (e) { console.error(e); } }); }
    if (!got || f !== lastFilter) { lastFilter = f; filter = m.filter || {}; filterFns.forEach(fn => { try { fn(Object.assign({}, filter)); } catch (e) { console.error(e); } }); }
    got = true;
  }
  Amber.embedded = EMBEDDED;
  Amber.onParams = fn => { paramFns.push(fn); if (got) fn(lastParams, { follow }); };
  Amber.emit = f => { if (!EMBEDDED) return false; window.parent.postMessage({ amberEmbed: 1, type: 'emit', filter: f || {} }, ME); return true; };
  // Opened from a host page (打开原页面): start from the host's parameters and filter, with its own controls shown.
  if (!EMBEDDED && /^#amber=/.test(location.hash)) {
    try {
      const st = JSON.parse(decodeURIComponent(location.hash.slice(7)));
      lastParams = st.params || null; filter = st.filter || {}; lastFilter = JSON.stringify(filter); got = true; follow = false;
    } catch (_) {}
  }
  if (EMBEDDED) {
    const hello = () => window.parent.postMessage({ amberEmbed: 1, type: 'hello' }, ME);
    hello();
    let lastH = 0;
    // The content's own height (the document's scrollHeight never drops below the frame it is in).
    const size = () => { const b = document.body; if (!b) return; const cs = getComputedStyle(b); const h = Math.ceil(b.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom)); if (Math.abs(h - lastH) > 2) { lastH = h; window.parent.postMessage({ amberEmbed: 1, type: 'height', h }, ME); } };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { hello(); size(); }); else size();
    if (window.ResizeObserver) { const watch = () => document.body && new ResizeObserver(size).observe(document.body); if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch); }
    window.addEventListener('load', size);
    // A click on a blank spot (not a link, control or something the page handles) shows the host's tools for this report.
    document.addEventListener('click', ev => {
      if (ev.defaultPrevented || isControl(ev.target)) return;
      window.parent.postMessage({ amberEmbed: 1, type: 'tap' }, ME);
    });
  }

  // ---------- Standard report components (ECharts, one Amber theme): every page's charts, tables and KPI cards look alike.
  const PALETTE = ['#3370ff', '#14c0ff', '#f2a23a', '#00b42a', '#7b61ff', '#f53f3f', '#ff7d00', '#0fc6c2', '#8a8f99'];
  const MUTED = '#646a73', LINE = '#e5e6eb';
  const uiCss = () => {
    if (document.getElementById('amber-ui-css')) return;
    const st = document.createElement('style');
    st.id = 'amber-ui-css';
    st.textContent = `
.amber-card{background:#fff;border:1px solid ${LINE};border-radius:6px;padding:12px 14px;min-width:0;box-sizing:border-box}
.amber-card-h{display:flex;align-items:center;gap:6px;margin:0 0 8px;font-size:14px;font-weight:600;color:#1f2329}
.amber-card-h svg{width:16px;height:16px;flex:none;color:#3370ff}
.amber-chart{width:100%;height:300px}
.amber-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.amber-kpi .k{display:flex;align-items:center;gap:6px;color:${MUTED};font-size:13px}
.amber-kpi .k svg{width:16px;height:16px;flex:none;color:#3370ff}
.amber-kpi .v{font-size:24px;font-weight:600;color:#1f2329;margin:4px 0 2px;font-variant-numeric:tabular-nums}
.amber-kpi .d{font-size:12px;color:${MUTED}}.amber-kpi .up{color:#00b42a}.amber-kpi .down{color:#f53f3f}
.amber-kpi .s{height:34px;margin-top:6px}
.amber-filters{display:flex;flex-wrap:wrap;align-items:center;gap:10px 18px;background:#fff;border:1px solid ${LINE};border-radius:6px;padding:10px 14px;font-size:13px}
.amber-filters label{display:flex;align-items:center;gap:8px;color:${MUTED}}
.amber-filters select,.amber-filters input{border:1px solid ${LINE};border-radius:4px;padding:4px 8px;font:inherit;color:#1f2329;background:#fff}
.amber-filters .go{margin-left:auto;border:0;border-radius:4px;padding:5px 16px;background:#3370ff;color:#fff;cursor:pointer;font:inherit}
.amber-explain-btn{margin-left:auto;border:1px solid ${LINE};border-radius:4px;background:#fff;color:#3370ff;font:inherit;font-size:12px;line-height:20px;padding:0 8px;cursor:pointer}
.amber-explain-btn:hover{background:#eaf0ff}
.amber-explain{position:fixed;top:0;right:0;bottom:0;z-index:2147483000;width:min(560px,100vw);box-sizing:border-box;overflow:auto;background:#fff;color:#1f2329;border-left:1px solid ${LINE};box-shadow:-6px 0 24px rgba(0,0,0,.12);padding:16px 18px;font-size:13px;line-height:1.65}
.amber-explain header{position:sticky;top:-16px;z-index:1;display:flex;align-items:center;gap:8px;margin:-16px -18px 0;padding:12px 14px 10px 18px;background:#fff;border-bottom:1px solid ${LINE};font-size:16px;font-weight:600}
.amber-explain header button{flex:none;display:flex;align-items:center;gap:4px;height:36px;margin-left:auto;padding:0 12px 0 8px;border:1px solid ${LINE};border-radius:6px;background:#fff;font:inherit;font-size:14px;font-weight:500;color:#1f2329;cursor:pointer}
.amber-explain header button svg{width:20px;height:20px}.amber-explain header button:hover{background:#f5f6f8}.amber-explain .b{margin-top:12px}
.amber-explain:focus{outline:none}
.amber-explain h4{margin:16px 0 6px;font-size:13px}.amber-explain p{margin:6px 0}.amber-explain .m{color:${MUTED};font-size:12px}
.amber-explain .c{white-space:pre-line;background:#f5f6f8;border-radius:6px;padding:10px 12px;margin-top:12px}
.amber-explain .h{margin-top:10px}.amber-explain .bad{color:#b42318}.amber-explain ul{margin:4px 0;padding-left:18px}
.amber-explain table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.amber-explain th,.amber-explain td{padding:6px 4px;border-bottom:1px solid ${LINE};text-align:right}.amber-explain th:first-child,.amber-explain td:first-child{text-align:left}
.amber-explain th{color:${MUTED};font-weight:500}.amber-explain .up{color:#00b42a}.amber-explain .down{color:#f53f3f}
.amber-table{overflow-x:auto}
.amber-table table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
.amber-table th,.amber-table td{padding:8px 10px;border-bottom:1px solid ${LINE};text-align:left;white-space:nowrap}
.amber-table th{background:#f5f6f8;color:${MUTED};font-weight:500;cursor:pointer;user-select:none}
.amber-table .num{text-align:right}
.amber-table tbody tr:hover{background:#f5f6f8}
.amber-table tr.sel{background:#eaf0ff}.amber-table.has-sel tbody tr:not(.sel){opacity:.35}
.amber-table .bar{display:inline-flex;align-items:center;gap:8px;justify-content:flex-end}
.amber-table .bar i{display:block;height:6px;border-radius:3px;background:#3370ff;opacity:.7}
.amber-pager{display:flex;justify-content:flex-end;align-items:center;gap:6px;margin-top:10px;color:${MUTED};font-size:13px}
.amber-pager button{min-width:28px;height:28px;border:1px solid ${LINE};background:#fff;border-radius:4px;cursor:pointer;color:#1f2329}
.amber-pager button.on{background:#3370ff;border-color:#3370ff;color:#fff}.amber-pager button:disabled{opacity:.4;cursor:default}
.amber-pager input{width:44px;height:28px;border:1px solid ${LINE};border-radius:4px;text-align:center}
@media (max-width:900px){.amber-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.amber-filters .go{margin-left:0}}`;
    document.head.appendChild(st);
  };
  // Title icons for report modules (16px line icons).
  const UI_ICON = {
    line: '<path d="M3 17l5-5 4 3 8-8"/><path d="M3 21h18"/>', area: '<path d="M3 18l5-6 4 3 8-8v13H3z"/>',
    bar: '<path d="M5 20V10M10 20V4M15 20v-8M20 20v-5"/>', stack: '<rect x="4" y="12" width="5" height="8"/><rect x="4" y="6" width="5" height="6"/><rect x="14" y="9" width="5" height="11"/><rect x="14" y="4" width="5" height="5"/>',
    hbar: '<path d="M4 6h14M4 12h10M4 18h6"/>', pie: '<circle cx="12" cy="12" r="8"/><path d="M12 4v8l6 5"/>',
    combo: '<path d="M5 20v-6M10 20V10M15 20v-4M20 20V8"/><path d="M4 9l6-3 5 4 5-5"/>', funnel: '<path d="M3 4h18l-7 8v7l-4 2v-9z"/>',
    heatmap: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
    gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/>', scatter: '<circle cx="6" cy="16" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="15" cy="13" r="1.5"/><circle cx="18" cy="6" r="1.5"/>',
    table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>', money: '<circle cx="12" cy="12" r="9"/><path d="M15 9h-4a2 2 0 0 0 0 4h2a2 2 0 0 1 0 4H9M12 6v2M12 16v2"/>',
    count: '<path d="M4 7h16M4 12h16M4 17h10"/>', user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>', out: '<path d="M12 4v12M7 11l5 5 5-5M5 20h14"/>',
    in: '<path d="M12 20V8M7 13l5-5 5 5M5 4h14"/>', rate: '<path d="M5 19 19 5"/><circle cx="7" cy="7" r="2"/><circle cx="17" cy="17" r="2"/>', time: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  const uiIcon = n => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${UI_ICON[n] || UI_ICON.bar}</svg>`;
  const numFmt = (v, f) => {
    if (v == null || v === '' || isNaN(v)) return v == null ? '' : String(v);
    const n = Number(v);
    if (f === 'pct') return (n * 100).toFixed(1) + '%';
    if (f === 'short') { const a = Math.abs(n); return a >= 1e8 ? (n / 1e8).toFixed(2) + '亿' : a >= 1e4 ? (n / 1e4).toFixed(a >= 1e6 ? 0 : 1) + '万' : n.toLocaleString(); }
    if (f === 'money') return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  };
  let themed = false;
  const echartsReady = async () => {
    await lib('/vendor/echarts.min.js');
    if (themed) return window.echarts;
    themed = true;
    window.echarts.registerTheme('amber', {
      color: PALETTE, backgroundColor: 'transparent', textStyle: { fontFamily: getComputedStyle(document.body).fontFamily, color: '#1f2329' },
      grid: { left: 8, right: 16, top: 32, bottom: 8, containLabel: true },
      legend: { top: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, textStyle: { color: MUTED } },
      tooltip: { backgroundColor: '#fff', borderColor: LINE, textStyle: { color: '#1f2329', fontSize: 12 }, axisPointer: { lineStyle: { color: LINE } } },
      categoryAxis: { axisLine: { lineStyle: { color: LINE } }, axisTick: { show: false }, axisLabel: { color: MUTED }, splitLine: { show: false } },
      valueAxis: { axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: MUTED }, splitLine: { lineStyle: { color: LINE, type: 'dashed' } } },
      line: { smooth: true, symbol: 'circle', symbolSize: 5, showSymbol: false, lineStyle: { width: 2 } },
      bar: { barMaxWidth: 28 }, pie: { itemStyle: { borderColor: '#fff', borderWidth: 2 } },
    });
    return window.echarts;
  };
  const merge = (a, b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return b === undefined ? a : b;
    const o = Object.assign({}, a && typeof a === 'object' && !Array.isArray(a) ? a : {});
    for (const k of Object.keys(b)) o[k] = merge(o[k], b[k]);
    return o;
  };
  const asList = v => v == null ? [] : Array.isArray(v) ? v : [v];
  const fieldsOf = s => asList(s.y).map(f => typeof f === 'string' ? { name: f } : f);
  const label = (s, f) => (s.labels && s.labels[f]) || f;
  /** A card with a title and icon around the body; a module (tools, export, click filter) when it has a title. */
  const uiCard = (el, s, kind, exportData) => {
    uiCss();
    el = typeof el === 'string' ? document.querySelector(el) : el;
    if (!el) throw new Error(`Amber.${kind}：找不到这个元素`);
    let body = el;
    if (s.title) {
      el.classList.add('amber-card');
      el.innerHTML = `<div class="amber-card-h">${uiIcon(s.icon || s.type || kind)}<span>${esc(s.title)}</span></div><div></div>`;
      body = el.lastChild;
    }
    // Without a title it may be a part of the page's own module: that one's tools are shown then.
    const m = Amber.module(el, { auto: !s.title && !s.link, title: s.title, key: s.key, link: !!s.link, onLink: () => el.__amberRedraw && el.__amberRedraw(), export: exportData });
    return { el, body, m };
  };
  const selected = (m, field) => { const f = m ? m.filter() : {}; return field && f[field] != null ? String(f[field]) : null; };

  /**
   * A chart in the Amber style. Amber.chart(element, {
   *   type: 'line'|'area'|'bar'|'stack'|'hbar'|'pie'|'combo'|'funnel'|'heatmap'|'gauge'|'scatter',
   *   title, icon, data: [{…}], x: '日期字段', y: '数值字段' | ['字段1', '字段2'], labels: { 字段: '显示名' },
   *   format: 'int'|'money'|'pct'|'short', right: '右轴字段'(combo), value / name(heatmap, scatter), max(gauge),
   *   link: true (clicking a bar/slice filters the linked modules by x), onClick(row), height, option: {…ECharts 原生配置，覆盖默认} })
   * Returns { update(newSpec), chart (the ECharts instance), module }.
   */
  Amber.chart = (el, spec) => {
    let s = Object.assign({}, spec);
    const rowsOut = () => {
      const cols = [s.x, s.name, ...fieldsOf(s).map(f => f.name), s.right, s.value].filter((c, i, a) => c && a.indexOf(c) === i);
      return { name: s.title, columns: cols.map(c => ({ name: c, label: label(s, c) })), rows: asList(s.data) };
    };
    const { el: box, body, m } = uiCard(el, s, 'chart', () => rowsOut());
    const div = document.createElement('div');
    div.className = 'amber-chart';
    if (s.height) div.style.height = typeof s.height === 'number' ? s.height + 'px' : s.height;
    body.appendChild(div);
    let chart = null;
    const fmt = v => numFmt(v, s.format);
    const axisFmt = v => numFmt(v, s.format === 'pct' ? 'pct' : 'short');
    // The first and last point lie on the chart's edges: their labels go inwards, or they would be cut off.
    const ENDS = { showMinLabel: true, showMaxLabel: true, alignMinLabel: 'left', alignMaxLabel: 'right' };
    const build = () => {
      const data = asList(s.data), t = s.type || 'bar', ys = fieldsOf(s), sel = s.link ? selected(m, s.x) : null;
      const dim = (v, i) => sel == null || String(v) === sel ? i : Object.assign({}, typeof i === 'object' ? i : { value: i }, { itemStyle: { opacity: .35 } });
      const cats = data.map(r => r[s.x]);
      const tip = { trigger: 'axis', valueFormatter: fmt };
      const legend = ys.length > 1 || t === 'combo' ? {} : { show: false };
      const series = (type, extra = {}) => ys.map((f, k) => merge({ name: f.label || label(s, f.name), type, data: data.map(r => dim(r[s.x], r[f.name])) }, typeof extra === 'function' ? extra(k) : extra));
      // Long lines are thinned (LTTB) instead of drawing every point.
      const big = data.length > 2000 ? { sampling: 'lttb' } : {};
      let o;
      if (t === 'line' || t === 'area') o = { tooltip: tip, legend, xAxis: { type: 'category', data: cats, boundaryGap: false, axisLabel: ENDS }, yAxis: { type: 'value', axisLabel: { formatter: axisFmt } }, series: series('line', Object.assign({}, big, t === 'area' ? { areaStyle: { opacity: .15 } } : {})) };
      else if (t === 'bar' || t === 'stack') o = { tooltip: Object.assign({ axisPointer: { type: 'shadow' } }, tip), legend, xAxis: { type: 'category', data: cats }, yAxis: { type: 'value', axisLabel: { formatter: axisFmt } },
        series: series('bar', k => Object.assign(t === 'stack' ? { stack: 'all' } : {}, { itemStyle: { borderRadius: t === 'stack' && k < ys.length - 1 ? 0 : [3, 3, 0, 0] } })) };
      else if (t === 'hbar') { const rows = data.slice().reverse(); o = { tooltip: Object.assign({ axisPointer: { type: 'shadow' } }, tip), legend, grid: { left: 8, right: 24, top: ys.length > 1 ? 32 : 8, bottom: 8, containLabel: true },
        xAxis: { type: 'value', axisLabel: { formatter: axisFmt } }, yAxis: { type: 'category', data: rows.map(r => r[s.x]) },
        series: ys.map(f => ({ name: f.label || label(s, f.name), type: 'bar', barMaxWidth: 16, itemStyle: { borderRadius: [0, 3, 3, 0] }, data: rows.map(r => dim(r[s.x], r[f.name])) })) }; }
      else if (t === 'combo') o = { tooltip: tip, legend: {}, xAxis: { type: 'category', data: cats }, yAxis: [{ type: 'value', axisLabel: { formatter: axisFmt } }, { type: 'value', axisLabel: { formatter: axisFmt }, splitLine: { show: false } }],
        series: [...series('bar', { itemStyle: { borderRadius: [3, 3, 0, 0] } }), { name: label(s, s.right), type: 'line', yAxisIndex: 1, showSymbol: true, data: data.map(r => r[s.right]) }] };
      else if (t === 'pie') { const v = ys[0] ? ys[0].name : s.value; o = { tooltip: { trigger: 'item', formatter: p => `${esc(p.name)}<br>${fmt(p.value)}（${p.percent}%）` }, legend: { orient: 'vertical', top: 'middle', right: 0, type: 'scroll' },
        series: [{ type: 'pie', radius: ['48%', '72%'], center: ['40%', '52%'], label: { formatter: '{d}%', color: MUTED }, data: data.map(r => ({ name: String(r[s.x]), value: r[v], itemStyle: sel != null && String(r[s.x]) !== sel ? { opacity: .35 } : undefined })) }] }; }
      else if (t === 'funnel') { const v = ys[0] ? ys[0].name : s.value; o = { tooltip: { trigger: 'item', formatter: p => `${esc(p.name)}：${fmt(p.value)}` },
        series: [{ type: 'funnel', left: '10%', width: '80%', top: 8, bottom: 8, sort: 'descending', gap: 3, minSize: '24%', label: { position: 'inside', color: '#fff', formatter: p => `${p.name}  ${fmt(p.value)}` }, data: data.map(r => ({ name: String(r[s.x]), value: r[v] })) }] }; }
      else if (t === 'heatmap') { const xs = [...new Set(data.map(r => r[s.x]))], yv = [...new Set(data.map(r => r[s.y]))], vals = data.map(r => Number(r[s.value]) || 0);
        o = { tooltip: { trigger: 'item', formatter: p => `${esc(yv[p.value[1]])} ${esc(xs[p.value[0]])}：${fmt(p.value[2])}` }, grid: { left: 8, right: 8, top: 8, bottom: 40, containLabel: true },
          xAxis: { type: 'category', data: xs }, yAxis: { type: 'category', data: yv },
          visualMap: { min: Math.min(...vals, 0), max: Math.max(...vals, 1), orient: 'horizontal', left: 'center', bottom: 0, itemHeight: 120, itemWidth: 10, textStyle: { color: MUTED }, inRange: { color: ['#eaf0ff', '#3370ff'] } },
          series: [{ type: 'heatmap', data: data.map(r => [xs.indexOf(r[s.x]), yv.indexOf(r[s.y]), r[s.value]]) }] }; }
      else if (t === 'gauge') { const v = Number(s.value) || 0, max = Number(s.max) || 1;
        o = { series: [{ type: 'gauge', startAngle: 210, endAngle: -30, min: 0, max: 100, radius: '90%', center: ['50%', '58%'], progress: { show: true, width: 14, roundCap: true }, axisLine: { lineStyle: { width: 14 } },
          axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false }, pointer: { show: false }, anchor: { show: false },
          title: { offsetCenter: [0, '30%'], color: MUTED, fontSize: 13 }, detail: { offsetCenter: [0, '-5%'], fontSize: 30, fontWeight: 600, formatter: '{value}%' },
          data: [{ value: Math.round(v / max * 1000) / 10, name: s.name || '' }] }] }; }
      else if (t === 'scatter') { const yf = ys[0] ? ys[0].name : s.y; o = { tooltip: { trigger: 'item', formatter: p => `${esc(p.data[2] || '')}<br>${esc(label(s, s.x))}：${fmt(p.data[0])}<br>${esc(label(s, yf))}：${fmt(p.data[1])}` },
        grid: { left: 8, right: 16, top: 32, bottom: 28, containLabel: true }, xAxis: { type: 'value', name: label(s, s.x), nameLocation: 'middle', nameGap: 26, axisLabel: { formatter: axisFmt } }, yAxis: { type: 'value', name: label(s, yf), axisLabel: { formatter: axisFmt } },
        series: [{ type: 'scatter', symbolSize: 10, data: data.map(r => [r[s.x], r[yf], s.name ? r[s.name] : '']) }] }; }
      else throw new Error('Amber.chart：不支持的图表类型 ' + t);
      return merge(o, s.option);
    };
    const draw = async () => {
      const ec = await echartsReady();
      if (!chart) {
        chart = ec.init(div, 'amber', { renderer: 'svg' });
        if (window.ResizeObserver) new ResizeObserver(() => chart && chart.resize()).observe(div);
        chart.on('click', p => {
          const row = p.dataIndex != null ? asList(s.data)[s.type === 'hbar' ? asList(s.data).length - 1 - p.dataIndex : p.dataIndex] : null;
          if (!row || !(s.link || s.onClick)) return;
          if (p.event && p.event.event) p.event.event.preventDefault();   // a data click, not a blank one (no tool icons)
          if (s.onClick) try { s.onClick(row); } catch (e) { console.error(e); }
          if (s.link && m) { const cur = selected(m, s.x), v = row[s.x]; m.emit({ [s.x]: cur === String(v) ? null : v }); }
        });
      }
      chart.setOption(build(), true);
    };
    box.__amberRedraw = () => draw();
    if (s.link) Amber.onFilter(() => draw());
    // Drawn when it scrolls into view: a page full of charts opens fast.
    let shown = false;
    const start = () => { if (!shown) { shown = true; draw().catch(e => { div.textContent = '（图表无法显示：' + e.message + '）'; }); } };
    if (window.IntersectionObserver) new IntersectionObserver((es, ob) => { if (es.some(e => e.isIntersecting)) { ob.disconnect(); start(); } }, { rootMargin: '200px' }).observe(div); else start();
    return {
      update: ns => { s = Object.assign({}, s, ns); if (shown) return draw(); },
      get chart() { return chart; }, module: m, element: box,
    };
  };

  /**
   * A table in the Amber style: sorting, a bar in numeric cells (bar: true), pages of 10 with 「跳至 [ ] 页」.
   * Amber.table(element, { title, icon, columns: [{ name, label, format: 'int'|'money'|'pct'|'short', bar }], rows, pageSize: 10, sort: '字段', desc: true,
   *   link: '字段' (clicking a row filters the linked modules by it), onClick(row) })
   */
  Amber.table = (el, spec) => {
    let s = Object.assign({ pageSize: 10 }, spec);
    const { el: box, body, m } = uiCard(el, s, 'table', () => ({ name: s.title, columns: s.columns.map(c => ({ name: c.name, label: c.label || c.name })), rows: asList(s.rows) }));
    let page = 1, sortBy = s.sort, desc = s.desc !== false;
    const wrap = document.createElement('div'); wrap.className = 'amber-table';
    const pager = document.createElement('div'); pager.className = 'amber-pager';
    body.appendChild(wrap); body.appendChild(pager);
    const isNum = c => c.format || c.bar || c.type === 'number';
    const draw = () => {
      const rows = asList(s.rows).slice(), cols = s.columns || [];
      if (sortBy) rows.sort((a, b) => { const x = a[sortBy], y = b[sortBy]; return (x == null ? -1 : y == null ? 1 : x > y ? 1 : x < y ? -1 : 0) * (desc ? -1 : 1); });
      const per = s.pageSize, pages = Math.max(1, Math.ceil(rows.length / per)); page = Math.min(Math.max(1, page), pages);
      const max = {}; for (const c of cols) if (c.bar) max[c.name] = Math.max(1, ...rows.map(r => Math.abs(Number(r[c.name]) || 0)));
      const sel = s.link ? selected(m, s.link) : null;
      wrap.classList.toggle('has-sel', sel != null);
      wrap.innerHTML = `<table><thead><tr>${cols.map(c => `<th class="${isNum(c) ? 'num' : ''}" data-amber-action data-sort="${esc(c.name)}">${esc(c.label || c.name)}${sortBy === c.name ? (desc ? ' ↓' : ' ↑') : ''}</th>`).join('')}</tr></thead><tbody>`
        + rows.slice((page - 1) * per, page * per).map((r, i) => `<tr data-i="${(page - 1) * per + i}"${s.link || s.onClick ? ' class="click' + (sel != null && String(r[s.link]) === sel ? ' sel' : '') + '"' : ''}>${cols.map(c => {
          const v = isNum(c) ? numFmt(r[c.name], c.format) : esc(r[c.name] == null ? '' : r[c.name]);
          return c.bar ? `<td class="num"><span class="bar"><i style="width:${Math.round(Math.abs(Number(r[c.name]) || 0) / max[c.name] * 80)}px"></i>${v}</span></td>` : `<td class="${isNum(c) ? 'num' : ''}">${v}</td>`;
        }).join('')}</tr>`).join('') + '</tbody></table>';
      wrap.__rows = rows;
      pager.innerHTML = pages < 2 ? '' : `共 ${rows.length} 条 <button data-p="${page - 1}"${page === 1 ? ' disabled' : ''}>‹</button>`
        + pageList(page, pages).map(p => p === '…' ? '<span>…</span>' : `<button data-p="${p}" class="${p === page ? 'on' : ''}">${p}</button>`).join('')
        + `<button data-p="${page + 1}"${page === pages ? ' disabled' : ''}>›</button> 跳至 <input data-jump> 页`;
    };
    const pageList = (p, n) => { const out = []; for (let i = 1; i <= n; i++) if (i === 1 || i === n || Math.abs(i - p) <= 2) out.push(i); else if (out[out.length - 1] !== '…') out.push('…'); return out; };
    wrap.addEventListener('click', ev => {
      const th = ev.target.closest('th[data-sort]');
      if (th) { const k = th.getAttribute('data-sort'); desc = sortBy === k ? !desc : true; sortBy = k; return draw(); }
      const tr = ev.target.closest('tr[data-i]');
      if (!tr || !(s.link || s.onClick)) return;
      const row = wrap.__rows[Number(tr.getAttribute('data-i'))];
      if (s.onClick) try { s.onClick(row); } catch (e) { console.error(e); }
      if (s.link && m) { const cur = selected(m, s.link); m.emit({ [s.link]: cur === String(row[s.link]) ? null : row[s.link] }); }
    });
    pager.addEventListener('click', ev => { const b = ev.target.closest('button[data-p]'); if (b && !b.disabled) { page = Number(b.getAttribute('data-p')); draw(); } });
    pager.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.matches('[data-jump]')) { page = Number(ev.target.value) || 1; draw(); } });
    box.__amberRedraw = draw;
    if (s.link) Amber.onFilter(() => draw());
    draw();
    return { update: ns => { s = Object.assign({}, s, ns); page = 1; draw(); }, module: m, element: box };
  };

  /**
   * KPI cards: Amber.kpis(element, [{ label: '上账金额（THB）', value: 986804, format, delta: 0.11 (较上期, 比例), trend: [数字…], icon }])
   * 涨绿跌红; a trend draws a small line under the number. Every card is a module (tools, export); so is the group.
   */
  Amber.kpis = (el, items, opts) => {
    opts = opts || {};
    let list = asList(items);
    uiCss();
    el = typeof el === 'string' ? document.querySelector(el) : el;
    if (!el) throw new Error('Amber.kpis：找不到这个元素');
    el.classList.add('amber-kpis');
    const sheet = (name, l) => ({ name, columns: [{ name: 'label', label: '指标' }, { name: 'value', label: '数值' }, { name: 'delta', label: '较上期' }], rows: l.map(k => ({ label: k.label, value: k.value, delta: k.delta })) });
    const m = Amber.module(el, { title: opts.title || '指标', export: () => sheet(opts.title || '指标', list) });
    let cards = [];
    const draw = async () => {
      // The same cards while their labels stay the same: one may be open on its own, or showing its tools.
      if (cards.length !== list.length || cards.some((c, i) => c.__label !== list[i].label)) {
        cards.forEach(c => c.__amberModule && c.__amberModule.drop());
        el.innerHTML = '';
        cards = list.map((k, i) => {
          const c = document.createElement('div');
          c.className = 'amber-card amber-kpi'; c.__label = k.label;
          el.appendChild(c);
          Amber.module(c, { title: k.label || '指标', export: () => sheet(list[i].label || '指标', [list[i]]) });
          return c;
        });
      }
      list.forEach((k, i) => {
        const d = k.delta == null ? '' : `<div class="d">较上期 <b class="${k.delta >= 0 ? 'up' : 'down'}">${k.delta >= 0 ? '▲' : '▼'} ${Math.abs(k.delta * 100).toFixed(1)}%</b></div>`;
        cards[i].innerHTML = `<div class="k">${uiIcon(k.icon || 'count')}${esc(k.label)}${k.explain ? '<button type="button" class="amber-explain-btn">归因</button>' : ''}</div><div class="v">${esc(numFmt(k.value, k.format))}</div>${d}${k.trend ? `<div class="s" data-k="${i}"></div>` : ''}`;
      });
      cards.forEach((c, i) => {
        const b = c.querySelector('.amber-explain-btn');
        if (b) b.onclick = ev => { ev.stopPropagation(); Amber.explain(Object.assign({ title: list[i].label, format: list[i].format }, list[i].explain)); };
      });
      if (!list.some(k => k.trend)) return;
      const ec = await echartsReady();
      cards.forEach(c => c.querySelectorAll('.s').forEach(div => {
        const k = list[Number(div.getAttribute('data-k'))], c = k.delta != null && k.delta < 0 ? '#f53f3f' : '#3370ff';
        const chart = ec.init(div, 'amber', { renderer: 'svg' });
        if (window.ResizeObserver) new ResizeObserver((_, ob) => { if (!div.isConnected) { ob.disconnect(); chart.dispose(); } else if (div.clientWidth) chart.resize(); }).observe(div);
        chart.setOption({ grid: { left: 0, right: 0, top: 2, bottom: 2 }, xAxis: { type: 'category', show: false, boundaryGap: false, data: k.trend.map((_, i) => i) }, yAxis: { type: 'value', show: false, scale: true },
          series: [{ type: 'line', data: k.trend, showSymbol: false, smooth: true, lineStyle: { width: 1.5, color: c }, areaStyle: { opacity: .08, color: c } }] });
      }));
    };
    draw();
    return { update: ns => { list = asList(ns); return draw(); }, module: m, element: el };
  };

  /**
   * 归因: Amber.explain({ title: '上账金额', app: '指标归因', args: { metric: 'bill' }, format }) runs the app as the viewer and shows, at the
   * right, where the change came from. The app prints a ```json block:
   *   { cur, prev, curLabel, prevLabel, format, conclusion, normal, breakdowns: [{ name: '业务类型', rows: [{ name, cur, prev }] }], check: ['…'],
   *     highlights: ['周末…'], trend: [{ label: '12-17 周四', cur, prev }] }   (both optional: points worked out by the app, and a line for each period)
   * Every number comes from the app; `conclusion` is text (shown as it is, never as HTML), `check` what a person should look into.
   */
  let explainBox, explainNo = 0, explainKey;
  const closeExplain = () => {
    explainNo++;   // what is still running is not shown any more
    if (explainBox) { explainBox.remove(); explainBox = null; }
    document.removeEventListener('keydown', explainKey);
  };
  Amber.explain = async o => {
    if (!o || !o.app) throw new Error('Amber.explain：要写 app（归因用的应用名）');
    uiCss();
    closeExplain();
    const no = explainNo, from = document.activeElement, box = explainBox = document.createElement('aside');
    box.className = 'amber-explain'; box.tabIndex = -1;
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', `归因：${o.title || ''}`);
    box.innerHTML = `<header><span>归因：${esc(o.title || '')}</span><button type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>关闭</button></header><div class="b" aria-live="polite"><p class="m">正在用你的权限取数和分析，可能要几十秒……</p></div>`;
    document.body.appendChild(box);
    const close = () => { closeExplain(); if (from && from.focus) from.focus(); };
    box.querySelector('header button').onclick = close;
    explainKey = ev => { if (ev.key === 'Escape') close(); };
    document.addEventListener('keydown', explainKey);
    box.focus();
    const body = box.querySelector('.b'), n = v => typeof v === 'number' && isFinite(v) ? v : null;
    const failed = why => { body.innerHTML = `<p class="bad">没有分析出来：${esc(why)}</p><button type="button" class="amber-explain-btn">重试</button>`; body.querySelector('button').onclick = () => Amber.explain(o); };
    let r;
    try { r = await Amber.run(o.app, o.args); } catch (e) { if (no === explainNo) failed(e.message); return null; }
    if (no !== explainNo) return null;   // closed, or another one was opened
    const d = r.json;
    if (!d || typeof d !== 'object' || n(d.cur) === null || n(d.prev) === null) { failed('归因应用没有返回本期和对比期的数值'); return null; }
    const f = d.format || o.format, num = v => esc(numFmt(v, f)), cls = v => v > 0 ? 'up' : v < 0 ? 'down' : '';
    const signed = v => `<span class="${cls(v)}">${v > 0 ? '+' : ''}${num(v)}</span>`, rate = (a, b) => b ? `${a - b > 0 ? '+' : ''}${((a - b) / Math.abs(b) * 100).toFixed(1)}%` : '—';
    const part = b => {
      const rows = asList(b.rows).map(x => ({ name: x.name, cur: n(x.cur) || 0, prev: n(x.prev) || 0 })).sort((x, y) => Math.abs(y.cur - y.prev) - Math.abs(x.cur - x.prev)), top = rows.slice(0, 8), rest = rows.slice(8);
      if (rest.length) top.push(rest.reduce((a, x) => ({ name: a.name, cur: a.cur + x.cur, prev: a.prev + x.prev }), { name: `其余 ${rest.length} 项`, cur: 0, prev: 0 }));
      return `<h4>按${esc(b.name)}</h4><table><thead><tr><th>${esc(b.name)}</th><th>${esc(d.prevLabel || '对比期')}</th><th>${esc(d.curLabel || '本期')}</th><th>变化</th></tr></thead><tbody>${top.map(x => `<tr><td>${esc(x.name)}</td><td>${num(x.prev)}</td><td>${num(x.cur)}</td><td>${signed(x.cur - x.prev)}</td></tr>`).join('')}</tbody></table>`;
    };
    body.innerHTML = `<p>${esc(d.prevLabel || '对比期')} ${num(d.prev)} → ${esc(d.curLabel || '本期')} <b>${num(d.cur)}</b>，${signed(d.cur - d.prev)}（${rate(d.cur, d.prev)}）</p>
      <div class="c">${d.normal ? '<b>在正常波动范围内。</b> ' : ''}${esc(d.conclusion || '')}</div>
      ${asList(d.highlights).length ? `<ul class="h">${asList(d.highlights).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${asList(d.trend).length ? '<h4>每日走势</h4><div class="t"></div>' : ''}${asList(d.breakdowns).map(part).join('')}
      ${asList(d.check).length ? `<h4>需要人工核实</h4><ul>${asList(d.check).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <p class="m">数字由程序计算，结论文字由大模型写，只说明变化出在哪里，不代表原因。</p>`;
    if (asList(d.trend).length) Amber.chart(body.querySelector('.t'), { type: 'line', data: d.trend, x: 'label', y: ['cur', 'prev'], labels: { cur: d.curLabel || '本期', prev: d.prevLabel || '对比期' }, format: f, height: 200 });
    return d;
  };

  /**
   * The filter bar (no module tools): Amber.filters(element, [{ name, label, type: 'select'|'text'|'date'|'month', options: ['近 7 天', …] | [{ value, label }], value }], onChange)
   * onChange(values) on 查询 (and when a select changes). Returns { values() , set(values) }.
   */
  Amber.filters = (el, fields, onChange) => {
    uiCss();
    el = typeof el === 'string' ? document.querySelector(el) : el;
    if (!el) throw new Error('Amber.filters：找不到这个元素');
    el.classList.add('amber-filters');
    const opt = o => typeof o === 'object' ? o : { value: o, label: o };
    el.innerHTML = asList(fields).map(f => `<label>${esc(f.label || f.name)} ${f.type === 'select' || f.options
      ? `<select data-f="${esc(f.name)}">${asList(f.options).map(o => `<option value="${esc(opt(o).value)}"${String(opt(o).value) === String(f.value) ? ' selected' : ''}>${esc(opt(o).label)}</option>`).join('')}</select>`
      : `<input data-f="${esc(f.name)}" type="${f.type === 'date' ? 'date' : f.type === 'month' ? 'month' : 'text'}" value="${esc(f.value == null ? '' : f.value)}" placeholder="${esc(f.placeholder || '')}">`}</label>`).join('')
      + '<button class="go" type="button">查询</button>';
    const values = () => { const v = {}; el.querySelectorAll('[data-f]').forEach(i => { v[i.getAttribute('data-f')] = i.value; }); return v; };
    const fire = () => { if (onChange) try { onChange(values()); } catch (e) { console.error(e); } };
    el.querySelector('.go').onclick = fire;
    el.addEventListener('change', ev => { if (ev.target.tagName === 'SELECT') fire(); });
    el.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.tagName === 'INPUT') fire(); });
    return { values, set: v => { for (const [k, x] of Object.entries(v || {})) { const i = el.querySelector(`[data-f="${CSS.escape(k)}"]`); if (i) i.value = x; } } };
  };
  Amber.theme = { palette: PALETTE.slice(), echarts: echartsReady };

  window.Amber = Amber;
})();
