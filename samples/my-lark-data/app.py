# 我的飞书数据：以执行人本人的飞书身份只读地取数据，结果交给发起请求的 agent（amber read）。
# 只调用读接口；不发消息、不改文档、不动邮件。
import html, json, os, re, subprocess, sys, time
from datetime import datetime, timedelta, timezone

inp = json.load(sys.stdin)
P = inp.get("params") or {}
OP = (P.get("op") or "").strip()
Q = (P.get("q") or "").strip()
HOURS = int(P.get("hours") or 24)
LIMIT = int(P.get("limit") or 30)
LU = inp["larkUser"]
CLI = LU.get("cli") or "lark-cli"
ENV = {**os.environ, **LU["env"]}

MAX_OUT = 60000      # 交给 agent 的最多字数（读邮件、读文档、读妙记）
LIST_MAX = 25000     # 列表类操作的最多字数：agent 那边单次命令输出约 3 万字就会被截掉或折叠，超出的它多半看不到
ITEM_MAX = 2000      # 单条消息、单封邮件摘要的最多字数
REPLY_MAX = 500      # 搜消息带回的单条话题回复的最多字数
THREADS_MAX = 10     # 搜消息最多展开几个话题
REPLIES_MAX = 20     # 每个话题最多带几条回复
THREAD_BUDGET = int(os.environ.get("MLD_THREAD_BUDGET") or 140)  # 从脚本启动算，超过这么多秒不再展开话题（脚本整体超时 180 秒）
T0 = time.monotonic()
TZ = timezone(timedelta(hours=8))
now = datetime.now(TZ)
start = now - timedelta(hours=HOURS)


AUTH_HINT = "请私聊 Amber 发「授权飞书」（或点私聊菜单「授权飞书」）重新授权一次，再试"
MISSING = LU.get("missingScopes") or []   # Amber 新开通、但本人授权里还没有的权限


def parse_json(text):
    try:
        return json.loads(text)
    except Exception:
        i = (text or "").find("{")
        try:
            return json.JSONDecoder().raw_decode(text[i:])[0] if i >= 0 else None
        except Exception:
            return None


def fail(args, err):
    """A short, actionable reason: missing permissions say so (with what to do), the rest gives code and message."""
    e = err if isinstance(err, dict) else {}
    scopes = e.get("missing_scopes") or []
    text = json.dumps(e, ensure_ascii=False)
    if e.get("type") == "authorization" or scopes or "scope" in text.lower() or e.get("code") in (99991679, 99991672, 99991663):
        need = "、".join(scopes) or "、".join(MISSING)
        sys.exit("缺少飞书权限%s，读不了（%s）。%s" % ("（%s）" % need if need else "", " ".join(args[:2]), AUTH_HINT))
    msg = e.get("message") or e.get("msg") or text
    sys.exit("lark-cli %s 失败：%s %s" % (" ".join(args[:2]), e.get("code") or "", str(msg)[:300]))


def lark(args, timeout=150):
    r = subprocess.run([CLI] + args + ["--as", "user"], env=ENV, capture_output=True, text=True, timeout=timeout)
    out = parse_json(r.stdout)
    if not isinstance(out, dict):
        # lark-cli 出错时常把 JSON 写到 stderr：整段解析，不能只截尾巴
        err = parse_json(r.stderr)
        if isinstance(err, dict):
            fail(args, err.get("error") or err)
        sys.exit("lark-cli %s 失败：%s" % (" ".join(args[:2]), (r.stderr or r.stdout).strip()[-300:]))
    if r.returncode != 0 or out.get("ok") is False:
        fail(args, out.get("error") or out)
    return out.get("data", out)


def clean(text, limit=ITEM_MAX):
    t = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "[图片]", t or "")
    t = re.sub(r'<file [^>]*name="([^"]*)"[^>]*/?>', r"[文件 \1]", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:limit] + "…" if len(t) > limit else t


def first(d, *keys):
    for k in keys:
        v = d.get(k) if isinstance(d, dict) else None
        if v not in (None, "", [], {}):
            return v
    return None


def items(d, *keys):
    """The list in a lark-cli result, whichever key it is under."""
    if isinstance(d, list):
        return d
    for k in keys + ("items", "messages", "chats", "data"):
        v = d.get(k) if isinstance(d, dict) else None
        if isinstance(v, list):
            return v
    return []


def addr(v):
    """Mail addresses as 「名字 <邮箱>」, whatever shape lark-cli returns (string, object, or a list of them)."""
    if isinstance(v, str):
        return v
    if isinstance(v, dict):
        a = v.get("mail_address") or v.get("address") or v.get("email") or ""
        n = v.get("name") or v.get("display_name") or ""
        return ("%s <%s>" % (n, a)) if n and a else (a or n)
    if isinstance(v, list):
        return "、".join(x for x in (addr(i) for i in v) if x)
    return str(v)


def item_text(x, *keys):
    """The text of a list item that may be a string or an object (todos, chapters)."""
    if isinstance(x, dict):
        x = first(x, *keys) or ""
    return x if isinstance(x, str) else ""


def walk(o):
    if isinstance(o, dict):
        yield o
        for v in o.values():
            yield from walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from walk(v)


def minute_items(data):
    """Minutes in a minutes +search result: token, title, time line and link (same parsing as the 拉前采妙记 app)."""
    out = {}
    for o in walk(data):
        meta = o.get("meta_data") if isinstance(o.get("meta_data"), dict) else {}
        link = meta.get("app_link") if isinstance(meta.get("app_link"), str) else ""
        tok = o.get("token") if isinstance(o.get("token"), str) else (re.search(r"/minutes/([a-z0-9]{20,})", link) or [None, None])[1]
        raw = o.get("display_info") if isinstance(o.get("display_info"), str) else ""
        info = html.unescape(re.sub(r"<[^>]+>", "", html.unescape(raw)))
        if not tok or not info:
            continue
        lines_ = [x.strip() for x in info.split("\n") if x.strip()]
        when = next((x for x in lines_ if "时间" in x), "")
        out[tok] = {"title": lines_[0] if lines_ else tok, "when": when, "url": link or ""}
    return out


def who(m):
    s = m.get("sender") or {}
    name = s.get("name") or s.get("sender_name") or m.get("sender_name") or "?"
    return name + ("(机器人)" if s.get("sender_type") == "app" else "")


def msg_line(m, indent="", limit=ITEM_MAX):
    if m.get("deleted") or m.get("msg_type") in ("system", "sticker"):
        return None
    chat = first(m, "chat_name") or (m.get("chat") or {}).get("name") or ""
    t = (m.get("create_time") or "")[:16]
    return "%s- %s %s%s：%s" % (indent, t, ("[%s] " % chat) if chat else "", who(m), clean(m.get("content"), limit))


def thread_lines(tid, hit_id, shown, timeout):
    """The other messages in a hit's thread (the root and its replies), indented under the hit.
    Search only returns messages that contain the keyword; a reply like 「给 Wade」 under 「要加白名单」 would be lost."""
    try:
        d = lark(["im", "+threads-messages-list", "--thread", tid, "--order", "asc", "--no-reactions", "--page-size", str(REPLIES_MAX + 1)], timeout=timeout)
    except SystemExit as e:
        return ["  ↳ （话题回复没读到：%s）" % clean(str(e.code), 200)]
    except subprocess.TimeoutExpired:
        return ["  ↳ （话题回复没读到：超时）"]
    rs = [r for r in items(d) if r.get("message_id") != hit_id]
    more = len(rs) > REPLIES_MAX or (isinstance(d, dict) and d.get("has_more"))
    out = []
    for r in rs[:REPLIES_MAX]:
        shown.add(r.get("message_id"))
        y = msg_line(r, "  ↳ ", REPLY_MAX)
        if y:
            out.append(y)
    if more:
        out.append("  ↳ （话题里还有更多回复没显示，可以用「会话记录」查这个群）")
    return out

# ---------- 飞书任务
TASK_RE = re.compile(r"^[0-9a-fA-F-]{20,64}$")


def due_dt(t):
    """截止时间：get-related 给原始 due.timestamp（毫秒），其他命令给 due_at 字符串；没有截止时间返回 None。"""
    d = t.get("due")
    try:
        if isinstance(d, dict) and str(d.get("timestamp") or "0") not in ("", "0"):
            return datetime.fromtimestamp(int(d["timestamp"]) / 1000, TZ)
        if isinstance(t.get("due_at"), str) and t["due_at"]:
            return datetime.fromisoformat(t["due_at"].replace("Z", "+00:00")).astimezone(TZ)
    except (ValueError, TypeError, OverflowError):
        pass
    return None


def task_done(t):
    if isinstance(t.get("completed"), bool):
        return t["completed"]
    return t.get("status") == "done" or str(t.get("completed_at") or "0") not in ("", "0")


def task_roles(t, me):
    """我在这个任务里的角色：负责 / 关注 / 创建（可能同时有几个）。"""
    roles = []
    for m in t.get("members") or []:
        if isinstance(m, dict) and me and m.get("id") == me:
            roles.append({"assignee": "负责", "follower": "关注"}.get(m.get("role"), m.get("role") or "成员"))
    if me and isinstance(t.get("creator"), dict) and t["creator"].get("id") == me:
        roles.append("创建")
    order = {"负责": 0, "关注": 1, "创建": 2}
    return sorted(set(roles), key=lambda r: (order.get(r, 9), r)) or ["相关"]


TASKLIST_NAMES = {}


def my_open_id():
    """本人的 open_id（分角色、分「我提交的」用）；取不到返回 None，不影响其余结果。"""
    try:
        r = subprocess.run([CLI, "api", "GET", "/open-apis/authen/v1/user_info", "--as", "user"], env=ENV, capture_output=True, text=True, timeout=30)
        return ((parse_json(r.stdout) or {}).get("data") or {}).get("open_id")
    except Exception:
        return None


def tasklist_name(guid):
    if guid in TASKLIST_NAMES:
        return TASKLIST_NAMES[guid]
    name = guid[:8]
    if TASK_RE.match(guid) and len(TASKLIST_NAMES) < 30:
        try:
            r = subprocess.run([CLI, "api", "GET", "/open-apis/task/v2/tasklists/%s" % guid, "--as", "user"], env=ENV, capture_output=True, text=True, timeout=30)
            d = parse_json(r.stdout) or {}
            name = first((d.get("data") or d).get("tasklist") or {}, "name") or name
        except Exception:
            pass
    TASKLIST_NAMES[guid] = name
    return name


def task_line(t, me):
    due = due_dt(t)
    lists = [tasklist_name(x.get("tasklist_guid")) for x in (t.get("tasklists") or []) if isinstance(x, dict) and x.get("tasklist_guid")]
    bits = ["完成" if task_done(t) else "未完成", "/".join(task_roles(t, me))]
    bits.append("截止 " + due.strftime("%Y-%m-%d %H:%M") if due else "无截止")
    if lists:
        bits.append("清单：" + "、".join(lists))
    if t.get("created_at"):
        bits.append("创建 " + str(t["created_at"])[:10])
    return "- %s（%s）%s" % (clean(t.get("summary") or t.get("guid"), 200), "；".join(bits), ("  " + t["url"]) if t.get("url") else "")


lines = []
if OP == "搜消息":
    if not Q:
        sys.exit("搜消息要在「内容」里写关键词")
    d = lark(["im", "+messages-search", "--query", Q, "--start", start.isoformat(timespec="seconds"), "--end", now.isoformat(timespec="seconds"),
              "--no-reactions", "--page-size", str(min(LIMIT, 50))] + (["--page-limit", str((LIMIT + 49) // 50)] if LIMIT > 50 else []))
    ms = items(d)[:LIMIT]
    lines.append("# 搜消息「%s」（过去 %d 小时，%d 条；命中的消息在话题里时，话题里的其他消息缩进列在下面）" % (Q, HOURS, len(ms)))
    threads, shown = set(), set()
    for m in ms:
        if m.get("message_id") in shown:   # 已经作为前面某个话题的回复列出过
            continue
        x = msg_line(m)
        if not x:
            continue
        lines.append(x + ("  `%s`" % m["message_id"] if m.get("message_id") else ""))
        tid = m.get("thread_id")
        if not tid or tid in threads:
            continue
        threads.add(tid)
        left_s = THREAD_BUDGET - (time.monotonic() - T0)
        if len(threads) > THREADS_MAX or left_s < 5:
            lines.append("  ↳ （这条在话题里，回复没展开：可以用「会话记录」查这个群，或换更具体的关键词）")
            continue
        lines += thread_lines(tid, m.get("message_id"), shown, min(30, left_s))
elif OP == "会话记录":
    if not re.match(r"^(oc|ou)_[A-Za-z0-9]+$", Q):
        sys.exit("会话记录要在「内容」里写群的 oc_… 或私聊对方的 ou_…（可以先用「找会话」查）")
    d = lark(["im", "+chat-messages-list", "--chat-id" if Q.startswith("oc_") else "--user-id", Q, "--start", start.isoformat(timespec="seconds"),
              "--end", now.isoformat(timespec="seconds"), "--order", "desc", "--no-reactions", "--page-size", str(min(LIMIT, 50))]
             + (["--page-all", "--page-limit", str((LIMIT + 49) // 50)] if LIMIT > 50 else []), timeout=170)
    ms = list(reversed(items(d)[:LIMIT]))
    lines.append("# 会话记录 %s（过去 %d 小时，最近 %d 条，按时间正序）" % (Q, HOURS, len(ms)))
    for m in ms:
        x = msg_line(m)
        if x:
            lines.append(x)
        for r in m.get("thread_replies") or []:
            if r.get("message_id") != m.get("message_id"):
                y = msg_line(r, "  ↳ ")
                if y:
                    lines.append(y)
elif OP == "找会话":
    if Q:
        d = lark(["im", "+chat-search", "--query", Q, "--page-size", str(min(LIMIT, 50))])
    else:
        d = lark(["im", "+chat-list", "--types", "group,p2p", "--page-size", str(min(LIMIT, 100))])
    cs = items(d)[:LIMIT]
    lines.append("# 会话（%s，%d 个）" % ("名称含「%s」" % Q if Q else "我参与的", len(cs)))
    for c in cs:
        lines.append("- %s `%s`%s" % (first(c, "name", "chat_name") or "（未命名）", first(c, "chat_id") or "?", "（外部）" if c.get("external") else ""))
elif OP == "搜邮件":
    d = lark(["mail", "+triage", "--format", "json", "--max", str(LIMIT)] + (["--query", Q[:50]] if Q else []))
    ms = items(d)[:LIMIT]
    lines.append("# 邮件%s（%d 封）" % ("「%s」" % Q if Q else "（收件箱最近）", len(ms)))
    for m in ms:
        lines.append("- %s · %s · %s  `%s`" % (m.get("date") or "", clean(addr(m.get("from") or ""), 120), clean(m.get("subject") or "（无主题）", 200), m.get("message_id") or "?"))
elif OP == "读邮件":
    if not Q:
        sys.exit("读邮件要在「内容」里写邮件 id（可以先用「搜邮件」查）")
    d = lark(["mail", "+message", "--message-id", Q, "--html=false"])
    m = d.get("message", d) if isinstance(d, dict) else {}
    lines.append("# 邮件：%s" % clean(first(m, "subject") or "（无主题）", 300))
    for k, label in (("from", "发件人"), ("to", "收件人"), ("cc", "抄送"), ("date", "时间")):
        v = first(m, k, k + "_address", k + "_addresses")
        if v:
            lines.append("- %s：%s" % (label, clean(addr(v), 500)))
    body = first(m, "body_plain_text", "body_text", "plain_text", "text", "body", "content")
    lines.append("")
    lines.append(clean(body, MAX_OUT) if body else "（没有正文）")
    att = first(m, "attachments")
    if att:
        lines.append("\n附件：" + "、".join(clean(first(a, "filename", "name") or "?", 100) for a in att if isinstance(a, dict)))
elif OP == "搜妙记":
    # 我拥有的和我参与的，分开查再合并（接口对两个条件同时给的语义不确定）。
    found = {}
    for flag in ("--owner-ids", "--participant-ids"):
        page = None
        for _ in range(4):   # 每页最多 30 条，翻到够「最多条数」为止
            args = ["minutes", "+search", flag, "me", "--start", start.isoformat(timespec="seconds"), "--end", now.isoformat(timespec="seconds"), "--page-size", "30"]
            if Q:
                args += ["--query", Q[:50]]
            if page:
                args += ["--page-token", page]
            d = lark(args)
            found.update(minute_items(d))
            page = d.get("page_token") if isinstance(d, dict) and d.get("has_more") else None
            if not page or len(found) >= LIMIT:
                break
    items = list(found.items())[:LIMIT]
    lines.append("# 妙记%s（过去 %d 小时，%d 条）" % ("「%s」" % Q if Q else "", HOURS, len(items)))
    for tok, v in items:
        lines.append("- %s · %s  `%s`%s" % (clean(v["title"], 200), v["when"], tok, ("  " + v["url"]) if v["url"] else ""))
elif OP == "读妙记":
    # 只认整个妙记 token，或链接里 /minutes/ 后面那一段（只有小写字母和数字，拼进接口路径也安全）。
    m = re.fullmatch(r"([a-z0-9]{20,64})", Q or "") or re.search(r"/minutes/([a-z0-9]{20,64})(?:[/?#].*)?$", Q or "")
    if not m:
        sys.exit("读妙记要在「内容」里写妙记链接或 token（可以先用「搜妙记」查）")
    tok = m.group(1)
    d = lark(["minutes", "+detail", "--minute-tokens", tok, "--summary", "--todo", "--chapter"])
    mm = next((x for x in walk(d) if isinstance(x, dict) and x.get("minute_token") == tok), {})
    art = mm.get("artifacts") or {}
    lines.append("# 妙记：%s\n" % clean(mm.get("title") or tok, 300))
    if isinstance(art.get("summary"), str) and art["summary"].strip():
        lines.append("## 总结\n" + clean(art["summary"], 8000))
    todos = [t for t in (item_text(x, "content", "text", "title") for x in art["todos"]) if t] if isinstance(art.get("todos"), list) else []
    chapters = [c for c in (item_text(x, "title", "content", "summary") for x in art["chapters"]) if c] if isinstance(art.get("chapters"), list) else []
    if todos:
        lines.append("## 待办\n" + "\n".join("- " + clean(t, 500) for t in todos))
    if chapters:
        lines.append("## 章节\n" + "\n".join("- " + clean(c, 300) for c in chapters))
    # 逐字稿：落到本次运行的临时目录再读（同「拉前采妙记」），读完删掉。
    name = "transcript-%s.txt" % tok
    try:
        r = subprocess.run([CLI, "api", "GET", "/open-apis/minutes/v1/minutes/%s/transcript" % tok, "--params",
                            json.dumps({"need_speaker": True, "need_timestamp": False, "file_format": "txt"}), "-o", name, "--as", "user"],
                           env=ENV, capture_output=True, text=True, timeout=150)
        if os.path.exists(name):
            with open(name, encoding="utf-8", errors="replace") as f:
                text = f.read().strip()
            lines.append("## 逐字稿\n" + (text or "（空）"))
        else:
            lines.append("## 逐字稿\n（读取失败：%s）" % clean(r.stdout or r.stderr, 300))
    finally:
        if os.path.exists(name):
            os.remove(name)
elif OP in ("我的任务", "搜任务"):
    me = my_open_id()
    if OP == "搜任务":
        if not Q:
            sys.exit("搜任务要在「内容」里写关键词")
        tasks = items(lark(["task", "+search", "--query", Q[:100], "--page-limit", "3"]))
        lines.append("# 搜任务「%s」（%d 条%s）" % (Q, len(tasks), "，只列前 %d 条" % LIMIT if len(tasks) > LIMIT else ""))
        lines += [task_line(t, me) for t in tasks[:LIMIT] if isinstance(t, dict)]
    else:
        # 与我相关的全部任务（负责、关注、创建），统计全量，明细按状态列。
        tasks, seen = [], set()
        for t in items(lark(["task", "+get-related-tasks", "--page-all"], timeout=170)):
            if isinstance(t, dict) and t.get("guid") not in seen:
                seen.add(t.get("guid"))
                tasks.append(t)
        want = Q if Q in ("未完成", "已完成", "全部") else "未完成"
        kw = "" if Q in ("未完成", "已完成", "全部") else Q
        if kw:
            tasks = [t for t in tasks if kw.lower() in str(t.get("summary") or "").lower()]
        todo = [t for t in tasks if not task_done(t)]
        overdue = [t for t in todo if due_dt(t) and due_dt(t) < now]
        soon = [t for t in todo if due_dt(t) and now <= due_dt(t) <= now + timedelta(days=7)]
        nodue = [t for t in todo if not due_dt(t)]
        roles, months, lists = {}, {}, {}
        for t in tasks:
            for x in task_roles(t, me):
                roles[x] = roles.get(x, 0) + 1
            m = str(t.get("created_at") or "")[:7] or "未知"
            months[m] = months.get(m, 0) + 1
            for x in (t.get("tasklists") or []) or [{}]:
                g = x.get("tasklist_guid") if isinstance(x, dict) else None
                k = tasklist_name(g) if g else "（不在清单里）"
                lists[k] = lists.get(k, 0) + 1
        lines.append("# 我的飞书任务%s（与我相关的共 %d 个）" % ("「%s」" % kw if kw else "", len(tasks)))
        lines.append("- 状态：未完成 %d，已完成 %d" % (len(todo), len(tasks) - len(todo)))
        lines.append("- 未完成的截止情况：已逾期 %d，7 天内到期 %d，无截止 %d，其他 %d" % (len(overdue), len(soon), len(nodue), len(todo) - len(overdue) - len(soon) - len(nodue)))
        lines.append("- 我的角色（一个任务可能有几个）：" + "，".join("%s %d" % kv for kv in sorted(roles.items(), key=lambda kv: -kv[1])))
        lines.append("- 按创建月份：" + "，".join("%s %d" % kv for kv in sorted(months.items(), reverse=True)))
        lines.append("- 按任务清单：" + "，".join("%s %d" % kv for kv in sorted(lists.items(), key=lambda kv: -kv[1])))
        pick = todo if want == "未完成" else ([t for t in tasks if task_done(t)] if want == "已完成" else tasks)
        far = datetime(9999, 1, 1, tzinfo=TZ)
        pick = sorted(pick, key=lambda t: (task_done(t), due_dt(t) or far))
        lines.append("\n## %s明细（%d 个%s，按截止时间排）" % (want, len(pick), "，只列前 %d 个" % LIMIT if len(pick) > LIMIT else ""))
        lines += [task_line(t, me) for t in pick[:LIMIT]]
        if not me:
            lines.append("\n（没取到你的飞书 open_id，角色显示为「相关」）")
elif OP == "汇报":
    # 飞书汇报：用个人身份时，接口只返回本人提交的和本人收到的汇报（看不到别人之间的）。q 是汇报规则名（写一部分也行），不写就是全部规则。
    me = my_open_id()
    t_end, t_start = int(now.timestamp()), int(start.timestamp())
    reports, seen, token = [], set(), ""
    for _ in range(50):
        d = lark(["api", "POST", "/open-apis/report/v1/tasks/query", "--data", json.dumps(
            {"commit_start_time": t_start, "commit_end_time": t_end, "page_size": 20, "page_token": token})])
        for t in items(d):
            if isinstance(t, dict) and t.get("task_id") not in seen:
                seen.add(t.get("task_id"))
                reports.append(t)
        token = d.get("page_token") if isinstance(d, dict) and d.get("has_more") else ""
        if not token:
            break
    if Q:
        reports = [t for t in reports if Q in str(t.get("rule_name") or "")]
    reports.sort(key=lambda t: -int(t.get("commit_time") or 0))
    mine = [t for t in reports if me and t.get("from_user_id") == me]
    rules, people = {}, {}
    for t in reports:
        rules[t.get("rule_name") or "?"] = rules.get(t.get("rule_name") or "?", 0) + 1
        people[t.get("from_user_name") or "?"] = people.get(t.get("from_user_name") or "?", 0) + 1
    lines.append("# 飞书汇报%s（最近 %d 小时提交的，共 %d 份%s）" % (
        "「%s」" % Q if Q else "", HOURS, len(reports), "：我提交的 %d，我收到的 %d" % (len(mine), len(reports) - len(mine)) if me else ""))
    lines.append("只包括你本人提交的和你收到的汇报。")
    if reports:
        lines.append("- 按规则：" + "，".join("%s %d" % kv for kv in sorted(rules.items(), key=lambda kv: -kv[1])))
        lines.append("- 按提交人：" + "，".join("%s %d" % kv for kv in sorted(people.items(), key=lambda kv: -kv[1])))
    lines.append("\n## 明细（%d 份%s，新的在前）" % (len(reports), "，只列前 %d 份" % LIMIT if len(reports) > LIMIT else ""))
    for t in reports[:LIMIT]:
        when = datetime.fromtimestamp(int(t.get("commit_time") or 0), TZ).strftime("%Y-%m-%d %H:%M")
        to = "、".join(t.get("to_user_names") or []) or "?"
        lines.append("- %s · %s（%s） · %s 提交 · 汇报给 %s  `%s`" % (
            t.get("rule_name") or "?", t.get("from_user_name") or "?", t.get("department_name") or "?", when, to, t.get("task_id") or ""))
        for f in t.get("form_contents") or []:
            if isinstance(f, dict):
                v = clean(f.get("field_value") or "")
                lines.append("  %s：%s" % (f.get("field_name") or "?", v or "（空，或是附件 / 图片）"))
    if not me:
        lines.append("\n（没取到你的飞书 open_id，分不出哪些是你提交的）")
elif OP == "搜文档":
    # 云文档、知识库、表格等，按关键词搜本人能看到的（docs +search 每页最多 20 条，翻页到够「最多条数」）。
    if not Q:
        sys.exit("搜文档要在「内容」里写关键词")
    found, page, total = [], None, None
    for _ in range(5):
        args = ["docs", "+search", "--query", Q[:50], "--page-size", "20"]
        if page:
            args += ["--page-token", page]
        d = lark(args)
        if total is None and isinstance(d, dict):
            total = d.get("total")
        found += [u for u in items(d, "results", "res_units") if isinstance(u, dict)]
        page = d.get("page_token") if isinstance(d, dict) and d.get("has_more") else None
        if not page or len(found) >= LIMIT:
            break
    lines.append("# 文档「%s」（%d 条%s）" % (Q, min(len(found), LIMIT), "，共约 %s 条" % total if isinstance(total, int) and total > min(len(found), LIMIT) else ""))
    lines.append("只包括你本人有权限看的文档；要看全文用「读文档」，内容写下面的链接。")
    for u in found[:LIMIT]:
        meta = u.get("result_meta") if isinstance(u.get("result_meta"), dict) else {}
        title = html.unescape(re.sub(r"</?h>", "", str(first(u, "title_highlighted", "title") or "（无标题）")))
        kind = first(meta, "doc_types") or first(u, "entity_type") or ""
        owner = first(meta, "owner_name") or first(u, "owner_name") or ""
        when = str(first(meta, "update_time_iso") or "")[:16].replace("T", " ")
        bits = [x for x in (str(kind) if kind else "", ("所有者 " + str(owner)) if owner else "", ("更新 " + when) if when else "") if x]
        lines.append("- %s%s%s" % (clean(title, 200), "（%s）" % "；".join(bits) if bits else "", ("  " + meta["url"]) if isinstance(meta.get("url"), str) and meta["url"] else ""))
        summary = first(u, "summary_highlighted", "summary")
        if isinstance(summary, str) and summary.strip():
            lines.append("  " + clean(html.unescape(re.sub(r"</?h>", "", summary)), 300))
elif OP == "读文档":
    if not Q:
        sys.exit("读文档要在「内容」里写文档链接或 token")
    d = lark(["docs", "+fetch", "--doc", Q, "--doc-format", "markdown"])
    doc = d.get("document", d) if isinstance(d, dict) else {}
    title = first(doc, "title") or first(d, "title") or Q
    text = first(doc, "content", "markdown") or first(d, "content", "markdown") or ""
    lines.append("# 文档：%s\n" % title)
    lines.append(text if isinstance(text, str) else json.dumps(text, ensure_ascii=False))

out = "\n".join(lines)
if OP in ("搜消息", "会话记录", "找会话", "搜邮件", "搜文档", "搜妙记", "我的任务", "搜任务", "汇报") and len(out) > LIST_MAX:
    # 按整行截，并说清还剩几条，不让 agent 以为看到的就是全部。
    n, size = 0, 0
    while n < len(lines) and size + len(lines[n]) + 1 <= LIST_MAX:
        size += len(lines[n]) + 1
        n += 1
    left = sum(1 for x in lines[n:] if x.startswith("- "))
    replies = sum(1 for x in lines[n:] if x.startswith("  ↳ - "))
    out = "\n".join(lines[:n]) + "\n\n（输出已到 %d 字上限，后面还有 %d 条%s没显示。换更具体的关键词、缩短回看小时数或减少条数再查）" % (
        LIST_MAX, left, "和 %d 条话题回复" % replies if replies else "")
elif len(out) > MAX_OUT:
    out = out[:MAX_OUT] + "\n\n（超过 %d 字，后面的已截断；可以缩小时间范围、条数，或换更具体的关键词）" % MAX_OUT
print(out)
