# agent 接入：命令行、skill 与接口

日常使用时，人只跟自己的 agent（botmux、Claude Code、cc-connect 等）说话，agent 通过 `amber` 命令行调用 Amber。`amber` 是一个单文件脚本（[`client/amber`](../client/amber)），只依赖 Python 3 标准库。

> **这篇装的是客户端**，每台跑 agent 的机器都要装，不需要部署服务端。Amber 服务端一个组织只部署一套，见 [安装与部署](install.md)。

## 安装

在每台跑 agent 的机器上执行：

```sh
mkdir -p ~/.local/bin
curl -fsSL https://raw.githubusercontent.com/xu4wang/amber/main/client/amber -o ~/.local/bin/amber
chmod 755 ~/.local/bin/amber
```

**要确认装的是哪一版**（比如多台机器要保持一致）：把上面地址里的 `main` 换成具体的 commit，按 commit 下载，再算哈希：

```sh
C=345e22ab743c607e35d57a58c6fd952b101e6931     # 换成你要装的完整 commit
curl -fsSL "https://raw.githubusercontent.com/xu4wang/amber/${C}/client/amber" -o /tmp/amber.new
shasum -a 256 /tmp/amber.new
# 和仓库里同一个 commit 的文件比对（在有仓库的机器上执行）：
git show "${C}:client/amber" | shasum -a 256
```

变量要写成 `"${C}"` 的形式：macOS 默认的 zsh 会把 `$C:client` 里的 `:c` 当成变量修饰符，得到错误的路径。

升级时也照这个办法：先下载到临时文件、核对哈希，再覆盖。

如果机器上网要走代理，也可以从 Amber 所在的机器用 scp 拷过去。有的机器 `~/.local/bin` 不在 PATH 里，这时用完整路径调用。

**skill**：把 [`skills/amber/SKILL.md`](../skills/amber/SKILL.md) 放到 agent 的 skills 目录下：

| agent | 位置 |
|---|---|
| Claude Code（默认配置） | `~/.claude/skills/amber/SKILL.md` |
| Codex（默认配置） | `~/.codex/skills/amber/SKILL.md` |
| botmux 里每个 bot 自己的 Claude 配置 | `~/.botmux/bots/<appId>/claude/skills/amber/SKILL.md` |
| botmux 里每个 bot 自己的 Codex 配置 | `~/.botmux/bots/<appId>/codex/skills/amber/SKILL.md` |

做报表看板的 agent 还要装 [`skills/amber-dashboard/SKILL.md`](../skills/amber-dashboard/SKILL.md)（报表看板的功能和设计规范），放在同一个 skills 目录下的 `amber-dashboard/SKILL.md`。

**先确认 bot 实际用的是哪个配置目录，再决定装到哪里。** botmux 里每个 bot 可能是 Claude 也可能是 Codex（看 `~/.botmux/bots.json` 里该 bot 的 `cliId`），也可能没有自己的配置目录、直接用全局配置。判断办法：`~/.botmux/bots/<appId>/claude` 或 `…/codex` 存在并且有配置文件（Codex 是 `config.toml` 或 `auth.json`），才说明这个 bot 用它自己的目录；否则装到全局目录就行，**不要凭空新建一个 bot 专属目录**，建了也不会被加载。

skill 在 agent 开新会话时加载，已经在跑的会话看不到。

**服务地址**：命令行和 skill 里都不写死地址，每台机器装好后配置一次：

```sh
amber config set-url http://amber.example.com    # 写入 ~/.config/amber-client.json，并在 amber 命令所在目录放一份
amber info                                        # 检查：显示服务地址、网站地址、本机在 Amber 里的名字
```

也可以用环境变量 `AMBER_URL`，它的优先级高于配置文件。命令行依次读 `AMBER_URL`、`~/.config/amber-client.json`、`amber` 命令所在目录里的 `amber-client.json`。后一份是给跑在沙盒里的 agent 用的：沙盒常常不让读 `~/.config`，但一定能读它运行的命令所在的目录。所以要在沙盒外运行一次 `set-url`（两处都会写）；只是读不到时，命令行会提示「读不到配置文件（权限被拒）」，而不是「还没配置」。只有 Amber 配置里 `machines` 列出的 IP 能访问。网站地址由服务端的 `webBaseUrl` 决定，agent 通过 `amber info` 获取，不需要另外配置。

公司网络外的 agent 经[外网网关](gateway.md)使用 Amber：地址设成网关的 https 地址，再用 `amber config set-token <令牌>`（或环境变量 `AMBER_TOKEN`）设上网关发的令牌，命令和接口都不变。

## 命令

```text
amber list                                   这个会话里能用的应用
amber show <应用>                            参数，以及 run 会直接执行还是要确认
amber run <应用> [参数名=值 ...] [--dev]     执行（或者发确认卡片）；--dev 执行创建人的开发版，每次都要创建人点卡片
amber wait <请求编号> [--timeout 秒]         等确认卡片的结果（默认最多 600 秒）
amber schedule add <应用> --at "每天 09:00" [--tz <时区>] [参数名=值 ...]
amber schedule list
amber schedule pause <编号>                  立即暂停
amber schedule resume <编号>                 恢复，需要创建人在卡片上确认
amber schedule delete <编号>                 删除，需要创建人在卡片上确认
amber submit draft.json                      提交新应用草稿（同名即新版本）；文件里可以不写会话和认领人（用当前会话和 --user），
                                             代码可以放在单独文件里（"codeFile": "app.py"），比如 amber submit samples/weather/app.json --user 邮箱
amber retire <应用>                          下线应用，需要创建人或管理员在卡片上确认
amber global <应用>                          设为全局，需要管理员在卡片上确认
amber local <应用>                           取消全局，需要管理员在卡片上确认
amber envs [--mine]                          已批准的运行环境（草稿里 env 写第一列）；--mine 只看从本机器人导出的
amber folders                                列出这里在网站上已有的目录，用 --folder 之前先看
amber current <应用> --out <新目录>          改之前用：当前是哪一版，并取出本机留的那一份（页面用 amber page current <名字>）；
                                             不是在当前版本上改的，提交会被拒绝，--replace 跳过检查
amber page publish <目录> [--name 名字] [--folder 财务/上账]
                                             发布或更新页面应用，必须带 --user；--folder 放到网站上的这个目录；见下面「页面应用」
amber trigger add --on 事件 [--app 应用] [--to me|here] [--mention 机器人]
                                             某件事发生时通知 --user；见下面「触发器」
amber trigger list                           --user 的触发器
amber secret get <应用> <密钥名> --out 文件    把 --user 某个应用的一个密钥写进本机文件（600），值不打印；
                                             每次都要创建人在私聊卡片上允许，见下面「读取密钥」
amber trigger pause <编号>                   立即暂停（恢复、删除在网站上做）
amber read <应用> [参数名=值 ...] [--out 文件]  以 --user 的身份执行声明了 toAgent 的应用，把结果打印出来（或写进文件）；
                                             只能在 --user 和 agent 的私聊里用，他在私聊卡片上允许，见下面「读取个人数据」
amber info                                   本机连的 Amber 服务、网站地址
amber config set-url <地址>                  设置本机的 Amber 服务地址
```

通用选项：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `--chat oc_…` | `$BOTMUX_CHAT_ID` | 当前会话（群或私聊） |
| `--chat-type group\|p2p` | `$BOTMUX_CHAT_TYPE` | 会话类型 |
| `--user 邮箱` | 无 | agent 正在为谁工作。**只有这个人能点确认卡片**；私聊里必须填 |
| `--reply-to om_…` | 话题里取 `$BOTMUX_ROOT_MESSAGE_ID` | 确认卡片发进这个话题 |
| `--label 名字` | `$AMBER_LABEL` | agent 的名字（用户认识的那个，比如 bot 名），显示在认领卡和确认卡上；不填显示「你的 agent」。机器名只记审计，不显示 |
| `--json` | 关 | 输出原始 JSON |

退出码：`0` 完成，`1` 出错，`2` 用法错误，`3` 还在等人点卡片。

## 三档行为

接口按 IP 放行，**分不清 agent 背后是哪个人**，所以接口本身从不代表任何人执行。按应用的情况分三档：

| 档位 | 什么时候 | 怎么执行 | 身份 |
|---|---|---|---|
| ① 查询 | `list`、`show`、`schedule list`、`wait` | 直接返回 | 不涉及 |
| ② 直接执行 | 应用不调用任何服务，也没开「执行前确认」 | `amber run` 当场执行，Markdown 直接打印出来 | 记为 `agent:<机器名>`，不签发任何凭证 |
| ③ 确认卡片 | 应用要调用服务（需要某人的身份）、开了「执行前确认」，或者要创建、恢复、删除定时任务 | Amber 在原来的群或话题里发一张预填好的确认卡片；私聊则发到那个人和 Amber 的私聊。**执行结果只显示在这张卡片上（完整内容在网站），不返回给 agent**：`amber wait` 只告诉你完成、取消还是失败 | **点卡片的人**，身份取自飞书的卡片事件 |

第 ③ 档的典型流程：

```sh
$ amber run 注册商户数 days=30 --user zhang@example.com
已在飞书发出确认卡片，等 zhang@example.com 点「执行」。用 amber wait <request> 查看是否完成；结果只显示在飞书卡片上，不返回给 agent。
request: 4f0c…（完整随机编号）
# agent 先告诉用户：「请在卡片上点一下」
$ amber wait 4f0c…
已执行（以点确认的人的身份）。结果只显示在飞书的确认卡片上（完整内容在 Amber 网站），不会返回给 agent。
```

为什么不把结果给 agent：这类应用是**以点卡片的人的身份**查数据的，结果属于这个人。确认卡片和请求编号对群里所有人可见，结果如果能通过接口取回，知道编号的人就能读到别人的数据。所以结果只留在飞书卡片和网站（网站只给本人看自己的运行记录）。 运行编号和请求编号都是完整的随机串；按运行编号读结果的接口 `/v1/runs/` 已关闭（返回 410）。

确认卡片 24 小时内有效，只能处理一次，重复点击无效。点「取消」或过期时，`wait` 会说明原因。每个会话 10 分钟内最多发 10 张确认卡片，防止 agent 刷屏。

## 定时任务

- 执行前需要确认（`options.confirm`）的应用不能定时，其他应用都可以，不用另外审核。旧草稿里的 `options.schedulable` 已不起作用，写了也不会报错。
- 时间写法：`每天 09:00`、`工作日 09:00`、`每周一 09:00`、`每月 1 号 09:00`（1–31 号；没有这一天的月份在最后一天运行）、`每小时`、`每 2 小时`、`每 2 小时 15 分`、`每 5 分钟`（分钟间隔只能是 5、10、15、20、30，最短 5 分钟），英文写法 `daily 9:00` / `weekdays 9:00` / `weekly mon 9:00` / `monthly 1 9:00` / `every 2h` / `every 15m` 也可以。不加 `--tz` 时用 Amber 服务器配置的默认时区（见安装文档里的 `timezones`），需要时用 `--tz` 指定其他 IANA 时区。
- 人在卡片上点了「创建定时任务」才生效，之后每次都以**创建人**的身份执行，结果发到原来的群、话题或私聊。要发到更多的群，由创建人在网站上修改「发送到」，见[发到多个群](web.md#发到多个群)；命令行不能设置。
- **脚本没有输出就不发消息**。所以监控类的需求应该写成：正常时什么都不打印，出问题时才输出。
- 失败时私聊通知创建人，连续失败 3 次自动暂停。脚本以非 0 退出码结束时（脚本自己判断失败了），它打印的内容也照样发到原来的群或话题，卡片标红「运行失败」，里面的 @ 照常生效；超时等其他失败仍然只私聊创建人。Amber 服务端自己的问题（比如服务器上暂时找不到 lark-cli）导致这次没有执行的，不算失败、不会因此暂停，创建人只收到一次通知。执行端暂时连不上（离线、没取走任务、任务已满、登记有变化正在等管理员批准）也不算失败：频繁的任务持续 30 分钟才通知一次，每天一次这类任务马上通知一次；连不上超过 24 小时任务自动暂停。同时运行的应用已满（每人上限、Amber 本机或执行端的上限）也不算失败：每隔 3 分钟排队重试，最多 5 次，仍没轮到就跳过这一次并私聊通知创建人；任务列表里显示「排队中」或「跳过」。以下情况也会自动暂停并私聊通知创建人：应用下线、换了新版本（包括新版本改成执行前需要确认），或者创建人已经不在群里（群成员名单缓存 10 分钟，创建人退群后最多约 10 分钟内任务仍可能按其身份运行）。
- 每个会话最多 20 个定时任务，全局同时运行的个数由管理员在「运行限制」里设置（初始 6 个），超过的排队；上一次还在排队时，新到点的这一次跳过。Amber 停机期间错过的运行不会补跑。

## 提交新应用

草稿格式和脚本约定见[脚本约定](script.md)（agent 用的版本在 [skills/amber/SKILL.md](../skills/amber/SKILL.md#把跑通的操作提交成新应用)）。每次都一样的值用配置项（参数加 `"scope": "config"`），由人在网站上设置；需要 token、密码的应用在 `script.secrets` 里声明密钥名字；值由人在私聊或网站上填写，agent 拿不到（见[主要场景](scenarios.md#3-需要外部系统的-token密码)和[常见问题](faq.md)）。

**修改已有应用**：在同一个会话里用同一个名字提交草稿，就是这个应用的新版本。认领卡和审核文档会附上和当前版本的代码差异；新版本只能由原创建人认领；同一个应用同时只能有一个版本在认领或审核中。审核通过后旧版本自动下线，挂在旧版本上的定时任务暂停，并私聊创建人确认换绑；新版本是「仅自己用」直接生效的，创建人自己的定时任务自动换绑到新版本（原来暂停的仍然暂停），只私聊通知一声。提交后，由人在认领卡上试运行、提交审核，审核人在飞书审批里同意后应用生效。agent 不能认领或审核。

## 页面应用

用户要一个能交互的网页（查数、看图表、写飞书）时，agent 写一个目录发布成[页面应用](pages.md)：

```bash
amber page publish ./shanghu --name shanghu --user zhangsan@example.com
```

- 目录里要有 `index.html`；`amber.json` 写明页面会调用哪些应用：`{"apps": ["注册商户数"]}`，加 `"title"` 可以给页面起中文显示名。点开头的文件和 `node_modules` 不会上传。最多 200 个文件、共 10MB
- `--name` 是页面名：小写字母、数字和 `-`，以字母或数字开头，最多 40 个字符；不填就用目录名（转成小写）
- 第一次发布，或者 `amber.json` 里的应用变了，会在会话里发确认卡片（附页面首屏截图），`--user` 那个人点「确认发布」后生效；命令返回 `awaiting`。只改页面内容直接生效，返回 `updated`，告诉用户刷新页面。页面已经有别人在用（分享了、在报表中心、被别的页面嵌入）时不会生效，而是存成开发版，返回 `dev_saved` 和 `devUrl`，把链接给用户，由他打开看过后点「发布」。页面要用的应用还是新提交、没认领的草稿时（提交时带了同一个 `--user`），不另外发卡片：页面写在应用的认领卡上，用户在那一张卡上操作就行。先提交应用，再发布页面，中间不用等用户点
- 页面里怎么调用应用（`Amber.run`、`Amber.render` 等）见[页面应用](pages.md#给写页面的-agent)

## 触发器

想在某件事发生时被叫醒，而不是隔一段时间查一次，就建一个[触发器](triggers.md)：

```bash
# 有应用提交审核时，在当前群（在话题里运行就是当前话题）发通知并 @Beta
amber trigger add --on app.review_started --to here --mention Beta --user zhangsan@example.com
# 自己的应用执行失败时私聊通知自己
amber trigger add --on run.failed --app 注册商户数 --user zhangsan@example.com
```

- `--on`：事件，可选 `app.review_started` `app.approved` `app.rejected` `app.retired` `run.failed` `run.output` `schedule.paused` `executor.offline` `executor.online` `page.published` `page.apps_changed`
- `--app`：只看当前会话里的这个应用。不是审核人或管理员时，应用事件必须指定自己的应用
- `--to`：`me`（默认，私聊 `--user`）或 `here`（当前群；在话题里运行就发到这个话题）
- `--mention`：发到群里时同时 @的机器人，按群里的名字，多个用逗号分隔
- 会发确认卡片，`--user` 本人点「确认」后生效；命令返回 `awaiting`
- 通知最后一行是 `amber-event <事件> event=… command=… …`，agent 被 @ 后按这些编号去查

## 接口（给不想用命令行的 agent）

所有接口都在 `/v1/` 下，只放行白名单 IP。除标注 GET 的以外都是 POST，请求体为 JSON。会话上下文字段是 `chatId`、`chatType`、`user`、`replyTo`、`inThread`、`label`。

| 方法 | 路径 | 请求体（除上下文外） |
|---|---|---|
| POST | `/v1/commands/list` | 无 |
| POST | `/v1/commands/show` | `command` |
| POST | `/v1/runs` | `command`、`args` |
| GET | `/v1/requests/<请求编号>?wait=秒` | 无（最多等 50 秒） |
| POST | `/v1/schedules` | `command`、`args`、`at`、`tz` |
| POST | `/v1/schedules/list` | 无 |
| POST | `/v1/schedules/<编号>/pause\|resume\|delete` | 无 |
| POST | `/v1/commands/retire` | `command` |
| POST | `/v1/commands/scope` | `command`、`global`（true 设为全局，false 取消全局） |
| POST | `/v1/drafts` | 草稿 JSON |
| POST | `/v1/triggers` | `on`、`app`、`to`（`me`/`here`）、`mention`、`name`，必须带 `user` |
| POST | `/v1/triggers/list` | 无，必须带 `user` |
| POST | `/v1/triggers/<编号>/pause` | 无，必须带 `user` |
| POST | `/v1/pages` | `name`、`files`（`[{"path": "index.html", "data": "<base64>"}, …]`），必须带 `user`；请求体最大 16MB |
| POST | `/v1/reads` | `command`、`args`、`publicKey`（32 字节 X25519 公钥的 base64）、`session`（可选，agent 的会话编号），必须带 `user`，`chatType` 必须是 `p2p` |
| POST | `/v1/reads/fetch` | `requestId`（不带会话上下文）：取回加密的结果，只能取一次，必须由发起请求的机器来取 |
| GET | `/v1/info` | 无，返回网站地址 `webUrl` 和本机名字 |
| GET | `/v1/keys` | 无，返回公钥，见 [identity.md](identity.md) |

## 读取密钥

agent 需要把某个密钥放到自己机器上时（比如用户的 gitlab 令牌存在他的「密钥保管箱」应用里），用：

```text
amber secret get 密钥保管箱 KEY1 --user 用户邮箱 --out ./secrets/gitlab_token
```

- `--user` 写**应用创建人**的邮箱。Amber 私聊他发一张确认卡，写明哪台机器、哪个 agent（`--label`）、读哪个应用的哪个密钥；他点「允许」才放行，**每次都要确认**，10 分钟内有效。别人（包括管理员）点不了。
- 命令行为这次请求临时生成一对 X25519 密钥，只把公钥交给 Amber；Amber 用它把值加密后交回，只有这个进程能解开。所以值不经过飞书、不出现在网络上（哪怕是 http）、也不进 agent 的对话。拿到后写进 `--out` 指定的文件（权限 600，已存在要加 `--force`），只打印路径和字节数。
- 只能取一次；必须由发起请求的那台机器来取；命令最多等 300 秒（`--timeout` 可改），等不到就重新运行（私钥只在那个进程里）。
- 审计记录谁允许、哪台机器、读了哪个应用的哪个密钥，不记值。
- 想知道哪个密钥是什么：`amber show <应用>` 会列出配置项，比如保管箱的「说明」。

## 读取个人数据

共用的 agent 只有机器人的身份，读不到某个人的私聊、邮件这类个人数据；而以本人飞书身份运行的应用，结果平时只显示在飞书卡片上，不交给 agent（见上面「三档行为」）。声明了「结果可以交给 agent」（`"toAgent": true`）的应用是例外：agent 可以用 `amber read` 以用户的身份执行它，拿回结果接着处理。示例见[我的飞书数据](samples.md#我的飞书数据)。

```text
amber read 我的飞书数据 op=搜邮件 q=合同 --user 用户邮箱
```

- **只在私聊里**：只能在用户和 agent 的私聊里发起（`--chat-type p2p`），群里发起会被拒绝。数据读出来后会进入 agent 的对话，在群里就等于给了群里的每个人。
- **用户确认**：Amber 私聊 `--user` 发一张确认卡，写明哪台机器、哪个 agent（`--label`）、哪个会话、执行哪个应用、参数是什么。他可以：
  - **允许本次**：执行一次。
  - **允许一段时间**：在卡上选 30 分钟、2 小时（默认）、8 小时或 24 小时。期间**同一个 agent 会话**（同一台机器、同名 agent、同一个私聊、同一个会话编号）用这个应用读取不再询问。确认后的卡片上有「撤销授权」按钮；Amber 重启时授权也会结束。
  - **拒绝**。
  确认卡 10 分钟内有效，只有 `--user` 本人能点。
- **会话编号**：命令行自动带上 agent 的会话编号，依次取 `--session`、`$CLAUDE_CODE_SESSION_ID`（Claude Code）、`$CODEX_THREAD_ID` / `$CODEX_SESSION_ID`（Codex）。都没有时，授权按「机器 + agent 名 + 私聊」绑定，卡片上会注明。机器由 Amber 按来源 IP 判断；私聊编号、agent 名和会话编号都是 agent 自己报的（Amber 核实不了），卡片上都会列出来。所以「只在私聊里」防的是 agent 用错地方，防不了故意谎报的 agent；授权只放宽「不用每次点」，不放宽「读什么」：读什么由审核过的应用代码决定。只对你信任的 agent 选「允许一段时间」。
- **加密回传**：命令行为这次请求临时生成一对 X25519 密钥，只把公钥交给 Amber。执行完，Amber 把结果加密后放 10 分钟，只有发起请求的那台机器能取、只能取一次、只有这个进程能解开。结果打印到标准输出，或用 `--out` 写进文件（权限 600）。命令最多等 600 秒（`--timeout` 可改）。
- **记录**：每次执行都在用户自己的运行记录里（网站上可查）；审计记录谁允许、授权多久、哪台机器、哪个会话、每次读取，不记结果内容。每人 10 分钟内最多读取 30 次。
- **应用要求**：只有草稿里声明了 `"toAgent": true` 并通过审核的应用能这样读，审核文档会醒目标出。这类应用应当只读，输出只包含完成任务需要的内容。

