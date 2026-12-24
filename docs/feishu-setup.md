# 飞书应用配置

Amber 需要一个**自建应用**，通过它来收消息、发卡片、查用户、发起审批、写知识库文档。

所有事件都走**长连接**，飞书不用回调你的服务器，所以 Amber 部署在内网也没问题。网站登录也不走飞书 OAuth，用的是私聊 Amber 拿一次性链接（见 [identity.md](identity.md#2-网站登录)），因此**不需要配置任何回调地址或重定向地址**。

## 1. 创建应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，名称例如「Amber」，图标可以用 `web/logo.svg`。
2. 「添加应用能力」里开启**机器人**。
3. 在「凭证与基础信息」里拿到 App ID 和 App Secret，写进 `~/.config/amber/lark-app.env`（见 [install.md](install.md#31-lark-appenv飞书应用凭证权限设为-0600)）。**Secret 不要发到聊天里**，如果泄露了就在这里重置。

> ⚠️ **一个飞书应用只能连一套 Amber。** 新搭测试实例、灾备实例时，**必须新建一个飞书应用**，不要复用已有 Amber 的 App ID/Secret。长连接会把消息和卡片点击随机分给同时在线的各个连接：两套服务共用一个应用时，原来那套会随机收不到消息、点了卡片没反应，而且不会报错，很难排查。

## 2. 权限

在「权限管理」里开通下表中的权限。下面列的都是范围最小的选项；如果飞书报错里提示了几个可选权限，任选其一即可。

| 功能 | 权限 | 用途 |
|---|---|---|
| 收消息 | `im:message.p2p_msg:readonly` | 接收私聊消息 |
| | `im:message.group_at_msg:readonly` | 接收群里 @Amber 的消息 |
| 发消息 | `im:message:send_as_bot` | 以机器人身份发送、回复卡片 |
| | `im:message:update` | 原地更新卡片（执行结果、审批状态） |
| 群信息 | `im:chat:read`（或 `im:chat.group_info:readonly`） | 判断是群还是私聊，读取群名 |
| | `im:chat.members:read` | 判断某人是否在群里：定时任务创建人退群后自动暂停；网站只显示本人所在群的应用 |
| 通讯录 | `contact:user.id:readonly` | 通过邮箱查用户（管理员、审核人、私聊草稿的认领人、`--user`） |
| | `contact:user.base:readonly` | 读取姓名（卡片、网站显示用） |
| | `contact:user.employee:readonly` | 读取办公城市（参数可以默认取「执行人的办公城市」） |
| 审批 | `approval:instance` | 发起审批、查询审批状态 |
| | `approval:definition` | 读取审批定义 |
| | `approval:instance.comment` | 可选：在「申请查看页面」的审批单里写检查结果（第 5 节的 `commentAs`） |
| 知识库 | `wiki:node:create` | 在知识库里新建审核文档 |
| | `wiki:space:retrieve` | 读取知识库空间 |
| 文档 | `docx:document.block:convert` | 把 Markdown 转成文档内容 |
| | `docx:document:write_only` | 写入文档内容（代码、试运行结果、审批记录） |

缺权限的影响：

- 没有 `im:chat.members:read`：网站上看不到群应用，也不能执行群应用（Amber 宁可拒绝也不放行）；定时任务不再检查创建人是否还在群里。
- 没有审批和知识库的权限：退回到用卡片上的「通过 / 驳回」按钮审核。

## 3. 事件与回调

在「事件与回调」里：

1. 订阅方式选**使用长连接接收**（事件和回调两处都要选）。
2. 添加事件 `im.message.receive_v1`（接收消息）。
3. 添加回调 `card.action.trigger`（卡片回传交互）。**只把回调的订阅方式切成长连接还不够**，要在回调配置页下方的「已订阅的回调」列表里**看到 `card.action.trigger` 这一行**才算配好。漏了这一步，帮助卡片照样能发，但认领、试运行、执行、审核等所有按钮一点就提示「该应用尚未配置卡片回调」，而 Amber 日志里什么也收不到。
   - 保存「使用长连接接收」时，飞书会检查这个应用当前有没有长连接在线。所以**先把 Amber 启动起来再保存**，否则会提示检测不到连接。
4. 添加事件「机器人自定义菜单事件」`application.bot.menu_v6`，并在「应用能力 → 机器人 → 机器人自定义菜单」里开启菜单。菜单项选「推送事件」，事件 key 分别是 `amber_apps`（我的应用）、`amber_schedules`（定时任务）、`amber_auth`（授权飞书）、`amber_login`（打开网站：发一次性登录链接，点开即登录）。「打开网站」也可以用「跳转链接」直接填网站地址，但那样打开后还要自己登录：跳转链接对所有人都一样，带不了个人的登录凭证。Amber 不认识的 key 会回一句提示。不配菜单不影响其他功能。
5. 可选：添加审批事件「审批实例状态变更」。实测长连接收不到这个事件，所以 Amber 每 60 秒主动查一次待审批的实例；配不配这项都不影响结果。

## 4. 审批定义

在飞书「审批管理后台」新建一个审批，名称例如「Amber 应用上线」：

- **表单**：放一个「多行文本」控件，Amber 会在里面写入应用摘要和文档链接。
- **流程**：一个审批节点，审批人选**发起人自选**，多人审批方式选**会签**（所有人同意才通过）；`config.json` 里 `reviewPolicy` 设为 `"any"` 时改选**或签**（一人同意即通过）。审批人由 Amber 发起审批时按 `reviewers` 名单指定。不管这里怎么设，Amber 收到「审批通过」后都会按 `reviewPolicy` 自己核对审批人，审批定义被改了也绕不过去。
- 「可见范围 / 发起人」要包含认领应用的人：审批以认领人的名义发起。

建好后，从审批定义的链接里拿到 `approval_code`，再用接口查出节点 id 和控件 id：

```sh
set -a; . ~/.config/amber/lark-app.env; set +a
T=$(curl -s -X POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal \
  -H 'Content-Type: application/json' \
  -d "{\"app_id\":\"$AMBER_LARK_APP_ID\",\"app_secret\":\"$AMBER_LARK_APP_SECRET\"}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["tenant_access_token"])')
curl -s "https://open.feishu.cn/open-apis/approval/v4/approvals/<approval_code>" -H "Authorization: Bearer $T" \
  | python3 -c 'import json,sys;d=json.load(sys.stdin)["data"];print("nodes:",[(n["name"],n["node_id"]) for n in d["node_list"]]);print("form:",[(f["name"],f["id"],f["type"]) for f in json.loads(d["form"])])'
```

把结果填进 `config.json` 的 `approval`：

- `reviewNodeId`：审批节点的 `node_id`。不要填「提交」和「结束」节点。
- `formFieldId`：多行文本控件（`textarea`）的 `id`。

审批结果以接口查询为准：Amber 会重新读取审批实例，确认**每一位审核人都同意**、应用定义的哈希也没有变化，才让应用生效。

## 5. 可选：申请查看页面的审批

让同事在飞书里填一张审批，为自己或别人申请查看[页面应用](pages.md)。这张审批的流程和审批人完全由你在审批后台设置，谁都可以发起，Amber 不检查发起人是不是页面的创建人。

表单里要有两个必填控件（其他控件随意，Amber 不读）：

- **多行文本**：页面名称，和 Amber 网站上显示的一致。多个用逗号分开，或一行一个
- **联系人**：给谁看，可以选多人

用上一节的办法查出控件 id，填进 `config.json`：

```json
"pageRequests": { "code": "approval_code", "pagesField": "页面名称控件的 id", "peopleField": "联系人控件的 id", "commentAs": "ou_…" }
```

Amber 每 60 秒查一次新的审批单，找到页面和它们声明需要的内容（`requires`），按读到时的情况记下来，之后页面改版也不影响这份记录。有应用没声明时，这张单标为暂时不能办理，创建人补上声明后自动更新，不用重新提交。

服务开始要求声明之前就在用的应用，可以由管理员一次补齐，不用重新提交和审核。写一个文件，用 `amber cli declare 文件.json` 检查，加 `--apply` 导入：

```json
{ "batch": "2027-01 补录", "confirmedBy": "on_确认人的 union_id", "ref": "确认的消息或单号", "service": "stock",
  "apps": { "应用 id": { "specHash": "当前版本的哈希", "requires": ["demo.orders"] } } }
```

补的内容只用来处理这类审批单，不写进应用，也不写进调用服务的凭证，应用照常运行。它只对这一个版本有效，新版本要自己声明。文件里有一处不对就全部不导入；再导入一次可以更正，引用旧清单的审批单会停下，并在评论里要求重新提交，已通过的也一样。审批通过超过 7 天还没处理的，需要重新申请。每次导入都记审计：确认人、确认出处、执行人、文件摘要。

先在 `config.json` 给这个服务写上 `requiresPattern`（一项的格式，正则，整项匹配），例如 `"[\\p{L}\\p{N}_$]+\\.[\\p{L}\\p{N}_$]+"`（库名.表名，可以有中文），导入时按它检查。

名称找不到、重名、应用已下线时，会记下原因。

页面里嵌入了其他页面时，嵌入的页面也算在这张单里（每个页面有自己的访问名单，不一起开通就看不到那一块）。连同嵌入的，一张单最多 20 个页面。不调用应用的页面也可以申请：数据如果写在网页里，能打开就能看到，所以每条评论的开头都会提醒审批人。

`commentAs` 可选：把检查结果写到审批单的评论里。飞书的评论必须挂在一个人名下，这里填那个人的 open_id，先征得他同意。评论里有页面用到的内容（例如表名），发起人和审批人都能看到。不填就不写评论。

**默认只读取和检查，不会给任何人开通**：审批通过后，仍由页面的创建人或管理员在网站上设置谁能访问。

**让加人只能走这张审批**，再加这几项：

```json
"pageRequests": { "code": "…", "pagesField": "…", "peopleField": "…", "required": true, "handleNode": "办理", "handleNote": "把下面的清单发给数据管理员核对并开通" }
```

- `required`：网站上不能再直接加人（去掉人、改成仅自己、群里所有人不受影响）。审批通过后 Amber 自动把人加进页面名单，并通知发起人和看页面的人。有应用没审核、页面已删除时不加，会说明原因
- `handleNode`：审批最后一个节点的名称，由这个节点的人开通数据权限。轮到他们时 Amber 私信清单，没办理的在工作时间（周一到周五 9:30–18:30，北京时间）每小时提醒一次。没有经过这个节点的审批不会加人。如果办理时还没收到清单（例如 Amber 停机），或之后清单变了，要在卡片上再确认一次才加人
- `handleNote`：可选，写在清单上面的话
- `notifyTo`：可选，试用时只私信这些 open_id，不打扰节点上的其他人

**Amber 不检查数据权限是否已经开通**：节点上的人点通过，就代表已经开通。没开通时页面能打开，查询会被数据服务拒绝。

办理的人可以在私信卡片上点「停止这张单」，之后就算审批通过也不会加人。审批被拒绝或撤回时，Amber 会告诉办理过的人，由他们决定要不要收回数据权限；已经加上的人不会自动去掉。

## 6. 知识库

1. 新建一个知识空间，例如「Amber 应用库」，在里面建一个父页面，审核文档都放在它下面。
2. 把 **Amber 应用添加为知识空间成员，权限为可编辑**。
3. 把空间开放给需要看代码的人（审核人至少要能看）。
4. 填写 `config.json` 的 `wiki`：
   - `parentNodeToken`：父页面链接 `…/wiki/<token>` 里的 token；
   - `spaceId`：用 `GET /open-apis/wiki/v2/spaces/get_node?token=<父页面 token>` 查，返回结果里的 `space_id`；
   - `baseUrl`：你们租户的知识库链接前缀，例如 `https://xxx.feishu.cn/wiki/`。

每提交一次审核，Amber 就新建一篇文档「Amber 应用：<名称>（<版本哈希前 8 位>）」，内容包括说明、参数、完整代码和试运行输出，审批结果出来后会追加到文档末尾。

## 7. 发布

1. 「版本管理与发布」→ 创建版本。**可用范围**要包含所有会用 Amber 的人：不在范围内的人收不到私聊，也点不了卡片。
2. 提交发布。如果企业要求管理员审核，要等审核通过。

**每次新增权限或事件之后，都要重新创建版本并发布才会生效。**这是最常见的「明明加了权限还报错」的原因。

## 8. 检查清单

| 检查 | 期望 |
|---|---|
| 私聊 Amber 发「帮助」 | 回复应用列表卡片 |
| 把 Amber 拉进群，@Amber 发「帮助」 | 回复本群的应用列表 |
| 私聊 Amber 发「登录」 | 回复带「打开 Amber 网站」按钮的卡片 |
| 私聊 Amber，点菜单「我的应用」 | 回复应用列表卡片；没反应时看日志有没有 `menu`，没有就检查第 3 节的菜单事件和菜单配置，然后重新发布 |
| 在任意卡片上点一个按钮（比如帮助卡片里的「选择」，或认领卡上的「试运行」；新装还没有应用时帮助卡片里没有按钮，就用认领卡） | 卡片有响应。提示「该应用尚未配置卡片回调」时，回到第 3 节检查「已订阅的回调」里有没有 `card.action.trigger`，然后重新发布 |
| 提交一份草稿，认领、试运行、提交审核 | 知识库里出现文档，飞书审批里出现待办（没配审批时改为卡片上的「通过 / 驳回」按钮） |
| 日志里有 `member check unavailable` | 说明缺 `im:chat.members:read`，或者 Amber 不在那个群里 |
| 日志里有 `admin email not resolved`、`admins resolved N of M`（N 小于 M） | 某个管理员的邮箱查不到人：核对邮箱拼写，以及这个人是否在应用的可用范围内 |
| 日志里有 `admin email lookup failed` | 整批查询失败，通常是缺 `contact:user.id:readonly` 权限，或者加了权限还没重新发布 |
| 日志里有 `REVIEW DISABLED`，或 `reviewers resolved 0` | 审核人有邮箱查不到（或者根本没配审核人），提交审核会被拒绝：原因和上面两条一样 |
| 日志里有错误码 `99991672` | 应用缺权限。错误信息里会列出缺的是哪一项，按第 2 节补上并重新发布 |
