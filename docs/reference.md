# 参考手册

面向需要深入配置、排障或二次开发的读者。快速了解与安装见 [README](../README.md)。

> 版本：0.9.15。核心版本由 `package.json` 的 `dsh.core.version`（当前 `0.12.3`，最低要求 `0.12.0`）固定。

## 目录

- [它需要什么 / 它访问哪里 / 它不上传什么](#它需要什么--它访问哪里--它不上传什么)
- [配置](#配置)
- [两个工具](#两个工具)
- [错误码](#错误码)
- [榜单预览与按周期回看](#榜单预览与按周期回看)
- [用量（token）](#用量token)
- [订阅（`releases` 阶段）](#订阅releases-阶段)
- [更新插件](#更新插件)
- [与本地 CLI 共存](#与本地-cli-共存)
- [实现说明](#实现说明)

## 它需要什么 / 它访问哪里 / 它不上传什么

**需要什么**

- DSH `0.2.1-rc.3` 以上（`engines.dsh`），Node.js `^22.20.0 || >=24.0.0`（`.nvmrc` 钉 22 线；CI 与发布跑 22）
- 一个本地 **git 仓库**（提交目标）与可写的远端
- 模型：provider + 模型 ID + 密钥（或用宿主已配置的 provider；OAuth 类凭据不需要密钥）
- Git 与 GitHub 凭据（本机 `gh` 登录态 / PAT），仅 push 与开 PR 需要
- 核心二进制：首次运行从 `github.com/morehao/trendradar/releases` 下载（按 `os/arch`，sha256 校验后缓存）；之后离线复用。开发/排障时可用 `TRENDING_DIGEST_CORE`（或设置里的「核心路径」）指向一个可执行的 `trendradar`，此时完全不下载

**访问哪里**

- 本地核心进程（一次性的 `run` 子进程）
- `github.com/morehao/trendradar/releases`：仅首次运行（或点「下载核心」）时下载二进制与其 `checksums.txt`；之后不再联网
- 你配置的模型端点（由**核心**发起，插件不代发）
- `api.github.com`（push / PR 由**核心**发起；插件只在「测试认证」与登录成功后取 `login` 时读 `/user`）
- `github.com/login/oauth/*` 与 `github.com/login/device`（仅在你点「用 GitHub 登录」时；浏览器登录的授权 / 换 token / 设备码）
- 本机 `127.0.0.1` 上的临时回环代理（仅当宿主 provider 的凭据不可导出时，端口随机、一次性 token、运行结束即关闭）

**不上传什么**

- 不向作者控制的任何服务器发送数据；插件没有遥测、没有云端账号
- 不读取、不上传与你配置无关的仓库内容；核心只在目标仓库里写 `output.dir` 下的文件；**插件不读用户仓库**——预览正文由核心随 `RunResult.digest` 回传（见下文），插件只写自己的数据目录
- 密钥与 token 只经 `ctx.credentials` 解析、只经运行时通道交给核心：**不写配置文件、不进日志、不进 argv**

## 配置

设置写在 `$DSH_HOME/github-trending/settings.json`（0600），**不含任何密钥**。

| 键 | 默认 | 说明 |
|---|---|---|
| `model.provider` | `deepseek` | `deepseek` / `openai-compatible`（以核心 `version --json` 的 `supportedProviders` 为准） |
| `model.mode` | `direct` | `direct` = 密钥直传核心；`proxy` = 本机回环代理转发宿主模型 |
| `model.baseURL` | 空 | 空则用 provider 默认端点；代理模式由插件注入 |
| `model.model` | 空 | 必填，不设隐式默认 |
| `model.apiKeyRef` | `TRENDING_MODEL_KEY` | 指向 `ctx.credentials` 的引用名 |
| `model.temperature` / `maxTokens` | `0.2` / `2048` | 单次调用参数 |
| `model.allowDegraded` | `true` | 模型失败时核心是否退回原文（会标记 degraded）。注意：它**不能**阻止「模型不可用仍产出降级推送」——那由运行前预检（全挂即拒绝运行）兜底 |
| `repo.path` | 空 | 本地仓库绝对路径，必填 |
| `repo.baseBranch` | 读取仓库默认分支 | 只读展示，不允许手改（以 `origin/HEAD` 为准） |
| `repo.remote` | `origin` | 固定 `origin`，界面不展示 |
| `repo.commitMode` | `branch` | `branch`（分支 + PR）/ `direct` |
| `pr.enabled` / `autoMerge` | `true` / `true` | |
| `pr.titleTemplate` | `chore(trending): add {date} digest` | 默认规则，界面不展示 |
| `github.authMode` | `gh` | `gh`（本机 gh 登录态）/ `pat` / `browser`（OAuth 授权得到的 token，存 `ctx.credentials`） |
| `github.tokenRef` | `GITHUB_TOKEN` | `ctx.credentials` 引用名（`pat` 用） |
| `trending.since` / `languages` / `topN` | `daily` / `all,typescript,python,go,rust` / `25` | `since` 是单次运行周期（`daily`/`weekly`/`monthly`，抓取窗口=标的周期由核心保证）；实际支持范围由核心决定 |
| `summarize.batchSize` / `maxRetries` | `10` / `1` | 摘要批量与失败重试（映射核心 `summarize.*`） |
| `summarize.enrich` | `none` | `none` / `repo` / `readme`：是否抓取 GitHub topics / README 作为增强上下文；`repo`/`readme` 建议配只读 `GITHUB_READ_TOKEN` |
| `summarize.readmeChars` | `800` | README 摘录长度（enrich=readme 时） |
| `outputLanguage` | `''` | 摘要输出语言：`''`=跟随宿主（宿主 locale → 中英外回落 `zh`）、`zh`、`en`（主标签在支持集内即合法，如 `en-US`）；需核心 ≥ 0.12.0，写入核心 `language.outputLanguage` |
| `releases.includePrerelease` / `includeDrafts` | `false` / `false` | 是否含预发布 / 草稿（订阅阶段常开，不提供 `enabled` 开关） |
| `releases.fallbackToTags` / `baselineOnFirstRun` | `true` / `true` | 无 Release 时回退 Tag / 首次只记基线 |
| `releases.backfillLatest` | `3` | 首次订阅仓库基线补发最近 N 个版本（摘要进文档作为起点；`0`=只记基线、不补发→首次变更分析为空） |
| `releases.perRepoLimit` / `maxNotesChars` | `10` / `4000` | 文档列出的版本条数（1–20）/ notes 截断（500–20000） |
| `releases.summaryMaxChars` / `docMaxLines` | `1200` / `600` | 每仓每周摘要字数（500–2000）/ 文档行数预算（100–2000，超了开新卷） |
| `releases.concurrency` / `budgetSeconds` | `auto` / `auto` | 订阅并发（`auto` 或 1–8）/ 模型预算秒（`auto` 或 1–300）；`auto` 由插件按订阅数解析 |
| `releases.period` | `weekly` | 只支持 `weekly`（每个 ISO 周一条摘要） |
| `releases.schedule.enabled` / `weekday` / `time` / `timezone` | `true` / `1` / `08:00:00` / `Asia/Shanghai` | 每周订阅行程（插件自己的 tick；`weekday` 为 ISO 1=周一…7=周日）；**不写进核心 YAML** |
| `output.dir` | `trending` | 仓库内相对目录 |
| `schedule.enabled` / `time` / `timezone` | `true` / `08:30:00` / `Asia/Shanghai` | 插件自己的 60 s tick 驱动 |
| `schedule.weekday` | `7` | 周榜触发星期（ISO 1=周一…7=周日），默认周日；日榜/月榜不受影响 |
| `schedule.periods` | `daily,weekly,monthly` | 定时自动产出的周期，可在设置页勾选（至少一项）：日=每天、周=`weekday`、月=月末触发；字段缺失（旧配置无该键）时回退三周期全产出；显式清空会在保存时报错 |
| `corePath` | 空 | 等价于 `TRENDING_DIGEST_CORE`（仅开发/排障，界面不提供入口，用环境变量或直接改 `settings.json`；设了就完全不下载） |
| `coreAutoDownload` | `true` | 缓存缺失时是否自动下载核心；关掉后只报 `CORE_NOT_DOWNLOADED`，由你在设置页点「下载核心」 |

插件自身还有三个「安装形态」配置（profile 补丁的 `config`，不在 `settings.json`，界面不提供入口）：

| 键 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `$DSH_HOME/github-trending` | 状态目录（等价于 `TRENDING_DIGEST_HOME`） |
| `corePath` | 空 | 本地核心可执行文件（等价于 `TRENDING_DIGEST_CORE`） |
| `githubClientId` | 内置 client_id | GitHub OAuth App 的公开 client_id（device flow 用）；缺省用内置默认，一般无需配置 |

## 两个工具

| 工具 | 参数 | 返回 |
|---|---|---|
| `trending_run` | `{ dryRun?: boolean, date?: string, period?: 'daily'\|'weekly'\|'monthly', force?: boolean }` | 结构化摘要：文件数、commit/分支、PR、内容哈希、错误码与下一步 |
| `trending_history` | `{ limit?: number }` | 上次/下次运行、最近 N 条记录、核心版本、模型、未合并 PR |

工具名是稳定对外接口：**只新增不改名**。

## 错误码

| 码 | 含义 | 下一步 |
|---|---|---|
| `CORE_NOT_DOWNLOADED` | 核心还没下载（缓存为空，且自动下载被关或尚未触发） | 设置页点「下载核心」，或指向可执行的 `trendradar` |
| `CORE_CHECKSUM_MISMATCH` | 下载内容的 sha256 与 `checksums.txt` 不符（已被丢弃） | 重试；仍失败则手动下载放到缓存目录（代理可能改写内容） |
| `CORE_UNAVAILABLE` | 下载失败 / 版本还没发布（404）/ 平台不在矩阵 / 覆盖路径无效 | 按提示里的 URL 与发布顺序处理 |
| `CORE_INCOMPATIBLE` | 核心 `ipcSchema`/`digestSchema` 与插件不一致 | 升级插件（含平台包）到同一版本 |
| `CORE_TIMEOUT` / `CORE_CANCELLED` | 超时 / 用户取消 | 不提交任何状态，也留不下半成品 |
| `IPC_INVALID` | 核心 stdout 不是约定的结果信封 | 升级插件与核心 |
| `MODEL_KEY_MISSING` / `MODEL_UNAUTHORIZED` / `MODEL_NOT_FOUND` / `MODEL_RATE_LIMITED` / `MODEL_UNAVAILABLE` | 模型侧。`MODEL_UNAVAILABLE` 表示运行前预检判定主模型与全部备选都不可达，已拒绝本次运行以免产出降级内容 | 设置页「模型」区红字 + 重新选择可用模型（或修复密钥/网络） |
| `GIT_NOT_INSTALLED` / `REPO_NOT_GIT` / `REPO_DIRTY` | 本机 git / 仓库状态 | 装 git ≥ 2.30、换仓库、先提交改动 |
| `GIT_OPERATION_FAILED` | 核心执行 git 失败（含 push 被拒） | 核心对 `trending/` 日期分支只追加提交、普通 fast-forward 推送；被拒时自动 fetch + rebase 重试一次。若报 `stale info`：在仓库执行 `git fetch --prune origin` 后重试（升级核心后不再出现） |
| `GITHUB_AUTH` / `PUSH_FAILED` / `PR_FAILED` / `NOT_MERGEABLE` | 推送与 PR | 本地 commit 已保留，修好后重试即可复用 |
| `FETCH_FAILED` / `FETCH_RATE_LIMITED` | 抓取 | 检查网络/代理或稍后重试 |

核心只在 stderr 给出 `error: <CODE>: ...` 文本；插件优先取核心自己的码，取不到时按稳定文本特征归类，并在结果里标 `inferred: true`（界面会注明「错误码由插件推断」）。

运行结果还会带 `skipReason`（`merged` / `pr-closed` / `unchanged`）与 push 失败的 `reason`（`stale-lease` / `non-fast-forward` / `auth` / `protected` / `hook` / `pathspec`）。定时运行（`TRENDRADAR_TRIGGER=schedule`）尊重人工关闭的 PR，不重建分支；手动运行才会重开。

## 榜单预览与按周期回看

- 运行成功后，Host 把核心随 `RunResult.digest`（ipc v3）回传的 `path / bytes / sha256 / text` 写到 `$DSH_HOME/github-trending/previews/<runId>.md`。`text` 的字节数与 sha256 必须和 `files` 里同路径条目一致（Host 在解析信封时交叉校验，不一致按 `IPC_INVALID` 失败），且不超过 512 KB、不含 NUL；失败不阻断运行，只是这次没有预览。插件**不再读工作树**：核心合并 PR 后会切回 base 并删分支，事后读文件只会读到旧版或空。
- 预览副本 0600、临时文件 + rename、按保留上限滚动清理；`state.json` / `history.json` 只存 `file` / `bytes` / `sha256` 元数据，不存正文。
- `GET /preview?id=<runId>` 只接受历史里出现过的 id、不接路径参数；返回 `{ text, truncated }`。客户端渲染 Markdown 子集（标题 / 段落 / 列表 / 引用 / 代码块 / 表格（GFM 管道表，含列对齐）/ 粗体 / 行内代码 / 链接 / 分隔线），**只生成 React 文本节点**，链接仅放行 http(s)，不渲染图片或原始 HTML；也可以切「原文」。
- 榜单视图按周期分三段（日榜 / 周榜 / 月榜），各周期一条独立时间线：日榜列最近 30 天有记录的日期、每天一条；周榜按 ISO 周、月榜按月。同一期多次运行只保留一条（优先成功且有预览的）。默认打开当前周期最近一期有预览的期数；失败 / 无变更 / 试跑 / 旧记录 / 副本被清理都有各自的空状态，不用示例内容兜底。
- 预览是运行结束时从结果里取的派生副本：你在仓库里事后编辑 canonical 文件，不会改变这次记录。
- 工作台顶部第一行是插件身份条：名称 / 版本 / 完整包名（点击打开「关于」）/ 检查更新与 GitHub 外链（两个图标紧跟包名，不加分隔线；有新版时版本徽标排在 GitHub 之后）；第二行是横向 tab（概览 / 榜单 / 订阅 / 运行记录 / 设置），右侧常驻下次运行与就绪 N/4。包名 / 版本 / GitHub 来自 `/state.plugin`（`repository` 由 `package.json` 规范化），仓库缺失时隐藏外链。关于弹层内以「包名@版本」（如 `@morehao/dsh-github-trending@0.8.6`）展示，点击即复制（不额外放复制按钮），复制成功后整行转绿并显示「已复制」；GitHub 仓库只展示 `owner/repo`，核心展示 `owner/repo@版本` 并带 GitHub 图标。

## 用量（token）

- **每次运行的 token 总量**与**历史累计总量**都会记录。**只展示总用量，不拆** prompt / completion / cached 等维度。
- 「本次任务总量」= 榜单摘要阶段（`usage.totalTokens`）+ 订阅阶段（`releases.usage.totalTokens`），**订阅消耗计入总量**。
- 累计 = 历史里全部运行 `tokens` 之和，**读时求和、不落盘**（`history.json` 只存每次的 `tokens`）。
- 插件**不做费用估算、不内置定价表**（价格随 provider / 区域变动，易过期）：只展示核心回报的 token 真值。
- 展示位置：概览速览块（本次 / 累计 / 新版本 / 订阅仓库数）、运行记录（每行本次 tokens、展开明细、页脚累计）、历史。数据来自契约 `Usage`。旧核心无 `usage` / `releases` 时对应速览块整体隐藏（不铺「—」、不伪造 0）。

## 订阅（`releases` 阶段）

- 订阅一组仓库，之后**每周一次**把每个仓库这一周「**新增的 Release**（无 Release 时回退 Tag）」合成一段中文总结，写到 `<output.dir>/releases/<owner>/<repo>-01.md`（每册都带两位序号，超出行数预算后下一次写入开 `-02.md`，最新一周在最上面），与榜单**同分支、同 PR** 一起提交。订阅阶段**常开**；没有订阅时不产出，既有榜单产物逐字节不变。跨仓的周汇总（`releases/_weekly/<年>/<ISO周>.{md,json}`）继续生成，供外部 Web 服务的 `GET /api/v2/releases*` 消费。
- **订阅列表随数据仓版本化**：文件在 `<repo>/<OutputRoot(output.dir)>/subscriptions.yaml`，随产物同一次 commit / PR，可审计、可复现。
- **插件不直接写仓**：列表经核心 `subscribe` IPC 命令读改——`add` / `remove` 只写 `.git/trendradar-subscriptions.pending`，下一次 `run` 切分支后落盘并随 artifact 提交。插件侧的子进程只做一次 stdin 交互：`RunRequest{command:"subscribe", action, repo?, volume?, configPath}`；核心把 payload 放进结果信封（`subscriptions` / `subscriptionDoc`），旧核心把 `list` 结果逐行打到信封前，插件两种都认。`configPath` 由插件生成（与 `run` 同源的临时配置），保证 `subscribe` 与 `run` 解析到同一个订阅文件；代理模式下 `model.baseURL` 为空，临时配置补一个回环占位端点以通过核心 `config.Load`（订阅命令不调用模型）。
- 界面：「订阅」页管理列表（增删 + 逐仓库状态），行内可删；展开某仓库的变更文档（`GET /subscriptions/releases?repo=&volume=`），文档若含 `##` 标题会在抽屉里生成**本册目录（TOC）**、正文中的版本号与 `owner/repo` 做等宽高亮（纯表现、不改写原文）。抽屉里「重新生成」按 `POST /releases/run {repo, force:true}` **忽略摘要缓存、强制重新生成**这一卷（会重新调用模型，可能产生新提交 / PR）。订阅页**不提供多选模式**：单删走行内，「变更分析 / 重新生成」是逐仓库粒度。「设置 → 订阅」分区放行为参数与每周触发节奏。
- **置灰（禁用）依据**：任一运行在跑（`/state.status.running`，含定时 / 榜单 run，随 store 每 5 s 轮询）时，所有「发起分析」「改订阅」「重新生成」按钮禁用；本页增删/分析在途时亦禁用防重复。单仓「变更分析」/「重新生成」另有一个真实前置——该仓库必须已落盘到订阅文档（`items` 里有明细）：只写进 `.git/pending`、尚未随 `run` 落盘的新加仓库，核心 `--stages releases` 会报 `repo ... is not in the subscription list`，故该行禁用并提示「待纳入订阅（提交后）才能单独分析」。`baseline`（已落盘、该周无 section）**可以**正常单仓分析，不据此置灰；旧核心整包不回 `items` 时无法区分「未纳入」与「无明细」，不据此置灰、退回点击后错误兜底。一次运行结束（运行态由真转假）会自动重新拉取列表，pending 已落盘的行随之解除置灰。
- 周期：0.7.0 起只支持**每周**（`releases.period=weekly`）——每个 ISO 周、每仓库一条中文摘要，文档按周累积并按行数预算自动分卷；填 `daily`/`monthly` 会被校验拦下并说明原因。
- 每周订阅行程与榜单调度**互相独立**：`releases.schedule`（`enabled` / `weekday`（ISO 1=周一…7=周日）/ `time` / `timezone`）驱动 `run --stages releases`——只跑订阅阶段，不抓榜单、不渲染 digest、不合并订阅 pending；成功后按 ISO 周（如 `2026-W44`）去重。
- 历史里每条运行记录带 `releases` 摘要（仓库数 / 新版本 / 已摘要 / 降级 / 失败 / 跳过）与本次 `tokens`；旧核心没有 `releases` 块时缺省。记录还带 `forced`（本次是否为「重新生成」强制重跑）、`scopeRepo`（单仓触发的仓库）；调度触发永不设置 `force`。

## 更新插件

- 顶部身份条的「检查更新」显示当前版本与 npm 上的最新版：首次挂载静默检查一次（Host 侧缓存 5 分钟），也可以点「检查更新」强制重查；有新版时刷新图标变琥珀色，GitHub 之后出现 vX 版本徽标，点图标或徽标弹确认气泡。只跟随 npm 的 `latest` 稳定版。关于弹层只展示包名@版本、仓库、核心仓库、许可与运行环境，不承载更新操作。
- 确认后由宿主 `pluginManager` 重装本插件（`installBundle`；已装同 spec 时走 `removeBundle → installBundle`，失败会尝试装回原版本），完成后需要重启 DSH 生效。
- 本地安装（`link:` / `file:` / `workspace:`）**不提供一键更新**：那会把开发链接换成 npm 版。此时只显示 `dsh plugin --profile <name> add @morehao/dsh-github-trending@latest` 供复制。
- 更新引擎来自共享包 [`@morehao/dsh-plugin-kit`](https://www.npmjs.com/package/@morehao/dsh-plugin-kit)（`./update` + `./update/client`），本仓只做上下文与 `execCapture` 接线；`GET /update` / `POST /update` 与其它路由一样要求自定义头、`no-store`，业务失败返回 409 + `UPDATE_FAILED` + `updateCode`。

## 与本地 CLI 共存

- 插件**永远使用自带的平台包**，不从 `PATH` 解析核心
- 运行前探测 `PATH` 上的 `trendradar`，版本/协议不一致只**提示**，不切换、不接管它的 cron/launchd
- 首次可在设置页「从本机 CLI 导入」一次性导入非敏感字段；**密钥不导入**
- 别让两套定时同时开着：内容侧靠 `contentHash` 与 PR 复用兜底，模型消耗无法兜底

## 实现说明

1. **结果信封**：核心 `run --config <path> --json` 输出契约 v2 `RunResult`（`ipcSchema=2`，可选 `branch/commit/prUrl/contentHash`）；插件只解析这一种形状，旧核心的 `runOutput` 不再兼容。
2. **密钥传输**：POSIX 上配置经 **FIFO** 交给核心（文件系统里不出现明文）；Windows 无 FIFO，退化为 0600 临时文件并在读完后立即删除。
3. **GitHub token** 经子进程环境变量传给核心（核心只认 `GITHUB_TOKEN`/`GH_TOKEN`）；不进 argv、不进配置、不进日志。
4. **调度**用插件自己的 60 s tick（宿主 `schedule` 是会话本地提醒，覆盖不到无人值守场景）。按 `schedule.periods` 分别触发：日榜每天、周榜 `schedule.weekday`（默认周日）、月榜月末。**判定用业务期键高水位**：每周期取「最近一个已到点 slot」的期键（日=本地日、周=ISO 周、月=年月），与 `state.confirmedThrough` 比较，候选期键 ≤ 水位即跳过——因此错过当天、隔几天开机也能补**最近一期**，且同一期（同一天 / 同一 ISO 周 / 同一月）内改时刻或换星期**不会重复投递**。`state.enabledSince` 挡住启用前的历史期不追补。补跑按该期本地日期作为核心 `--date` 归档（内容为补跑时抓取的榜单，非历史快照），并只跑 `trending,digest` 阶段、不带发版订阅，避免历史日期污染订阅归档。
5. **二进制改为下载**（2026-10-30 决策 B）：不再随包发 npm 平台分包。首次运行需要能访问 GitHub Release；断网环境请用 `TRENDING_DIGEST_CORE` 指向本地核心。插件要求核心 ≥ `0.12.0`（低于此判 `CORE_INCOMPATIBLE` 并给下载引导）；核心版本由 `package.json` 的 `dsh.core.version` 固定（用 `node scripts/set-core-version.mjs <x.y.z>` 写入）。
6. **核心版本固定**：`package.json` 的 `dsh.core.version` 是首次运行下载哪个核心 Release 的唯一来源；下载失败会给出下载地址与错误码，不会退回旧内容。
7. **预览副本是派生数据**：不是第二份真相；仓库里的 canonical 文件才是。它来自核心回传的 `RunResult.digest`，不是插件二次读取仓库。旧记录没有 `preview` 元数据，日报里只能看到对应的空状态；升级到 ipc v3 后重跑对应期数即可刷新（不承诺自动回填）。
