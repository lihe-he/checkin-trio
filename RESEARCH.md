# 开源项目检索与选型记录

- 检索日期：2026-12-21（北京时间）
- 检索入口：GitHub Search API（仓库搜索）与各仓库 `README.md` / 源码浅克隆
- 目标：WorkBuddy、豆包、ZCode 的每日自动签到 / 领额度，希望优先基于开源项目二改

## 结论

在检索时**没有发现一个同时覆盖 WorkBuddy + 豆包 + ZCode、仍在更新、许可证清晰、可以直接作为轻量 CLI 使用的项目**。因此选用：

1. `AIcivilization/dsh-checkin-all` 作为主项目（已覆盖 WorkBuddy 国内 / 国际、豆包）；
2. `L0NE-6/ZCode-Daily` 的 ZCode 协议与边界处理，移植成主项目的 `zcode` / `zcode-intl` provider；
3. `L0NE-6/DoubaoWork-Daily` 的较新豆包协议，用于修正主项目的豆包 provider。

只复用 MIT 许可的项目。`luoyechenfei/ai-checkin` 虽然 README 描述了 WorkBuddy 与 ZCode，但克隆的默认分支里没有发现 LICENSE 文件，因此没有复制其代码。

## 候选仓库对比

星标数为检索当天 GitHub 返回的近似值，只用于判断社区关注度，不代表现在或以后不变。

| 仓库 | 当时星标 | 许可证 | 实际能力与不选原因 |
| --- | ---: | --- | --- |
| [AIcivilization/dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all) | 22 | MIT | **主项目**。单 Node 项目，WorkBuddy 国内 / 国际 + 豆包，CLI 可脱离 DSH 运行；有多账号、并发锁、失败退避、干跑、状态台账与大量测试。没有 ZCode。 |
| [L0NE-6/ZCode-Daily](https://github.com/L0NE-6/ZCode-Daily) | 8 | MIT | **ZCode 参考**。v1.1.2，Python；国内 / 国际两套 JWT，billing + marketing 双来源，OAuth CLI 授权，90 天领取台账，验证码边界明确；47 个测试本地全过。 |
| [L0NE-6/DoubaoWork-Daily](https://github.com/L0NE-6/DoubaoWork-Daily) | 35 | MIT | **豆包参考**。v1.4.0，使用 `alice/user/launch` 发现活动组、识别 `daily_checkin`、回读 `checked_in_today`；主项目的旧豆包实现写死活动组且只认 `task_kind=daily_signin`，据此修正。 |
| [L0NE-6/WorkBuddy-Daily](https://github.com/L0NE-6/WorkBuddy-Daily) | 881 | MIT | 很完整，但功能面更大（成长中心、旅行、盲盒等）；本次只需要每日签到，因此保留主项目较聚焦的 WorkBuddy 适配器。 |
| [BorisSun0424-boop/zaoba](https://github.com/BorisSun0424-boop/zaoba) | 236 | MIT | WorkBuddy / 豆包工作 / 智谱清言，带本地控制台和桌面 CDP；但 README 的「智谱清言」不是 ZCode，且依赖常驻客户端 / 浏览器，不如 HTTP token 方案适合无桌面服务器。 |
| [luoyechenfei/ai-checkin](https://github.com/luoyechenfei/ai-checkin) | 5 | **未发现 LICENSE 文件** | WorkBuddy、ZCode 等，但没有豆包；许可证不明确，不复制源码。 |
| [ThedoRap/free-riding-agent](https://github.com/ThedoRap/free-riding-agent) | 13 | 仓库根许可证需复核 | 51 渠道 API 网关，含 ZCode 5 档、豆包工作、WorkBuddy 的自动任务；规模、部署复杂度和凭据面都远超一个本地签到工具。 |
| [hulibuld/dsh-get-it-for-free](https://github.com/hulibuld/dsh-get-it-for-free) | 37 | MIT（README 末） | 可接 WorkBuddy / ZCode / 豆包渠道，但 ZCode 在能力表中没有签到；是模型接入插件，不是独立签到 CLI。 |
| [smart-open/TraeWorkAssistant](https://github.com/smart-open/TraeWorkAssistant) | 671 | MIT | 桌面 / Docker 多账号助手，支持 WorkBuddy、豆包；能力表明确写 ZCode 暂不支持。 |
| [DewellNaa/ai-token-checkin-workers](https://github.com/DewellNaa/ai-token-checkin-workers) | 12 | MIT | Cloudflare Worker；WorkBuddy 自动任务较全，ZCode 是 CLI 状态守护 / 活动雷达，未覆盖本次需要的 ZCode 套餐领取主链路。 |

实际 GitHub 搜索词包括：`workbuddy 签到`、`豆包 签到`、`zcode 签到`、`workbuddy checkin`、`zcode checkin`、`workbuddy 自动签到`、`zcode 自动签到`。部分查询受 API 速率限制；之后改用仓库 README、源码浅克隆和参考测试继续核对，没有依赖 README 的宣传语直接下结论。

## 二改的具体边界

### 1. ZCode：移植到 Node provider

- 入口：`lib/providers/zcode.js`、`lib/zcode-ledger.js`
- 保留的协议：
  - `GET /api/v1/zcode-plan/billing/preview`
  - `GET /api/v1/marketing/touch?seq=0`
  - `POST /api/v1/zcode-plan/billing/claim`（1003 已领取、1005 本轮未领到、3007 验证码、3001 设备校验）
  - `POST /api/v1/marketing/touch/action`（确认营销回执）
  - `POST /api/v1/oauth/cli/init`、`GET /api/v1/oauth/cli/poll/{flow_id}`
  - `POST /api/v1/event/report`（`app_launch` / `app_daily_active`，可用 `ZCODE_ACTIVATION=0` 关闭）
- 保留的取值与边界：活动组、套餐 `plan_id` / 优先级 / 时间窗、按账号哈希隔离的 90 天台账、`1003` 成功语义、`3007` 不自动解题、查询来源失败不误判。
- 与原 Python 版的差异：作为主项目的 provider 接入多账号存储与统一结果模型；台账放在 `pluginHome` 下的 `zcode-ledger.json`，不放在脚本目录；对外命令为 `set zcode` / `login zcode` / `checkin zcode`。
- 参考测试 47 个全部在本地跑过。移植后新增了 Node 侧的套餐解析、营销嵌套 action、台账、claim 成功 / 1003 / 3007 / 401、干跑、OAuth 测试。

### 2. 豆包：按新参考修正旧 provider

主项目原 `lib/providers/doubao.js` 的问题及修正：

| 旧行为 | 新参考 / 本 fork |
| --- | --- |
| 直接请求写死的 `pc_incentive_task_mvp_v3` 详情 | 先 `POST /alice/user/launch` 从 `data.ug_campaign_info.campaign_group_code` 取当前活动组，再查 v3 / legacy 详情 |
| `tasks.find(task_kind === 'daily_signin')` | 递归找带 `daily_checkin.checked_in_today` 布尔值的任务；多个任务拒绝猜 |
| 领取回执 `code=0` / `idempotent=true` 立即算成功 | 必须回读详情 `checked_in_today=true`；未确认返回 pending，且不重复 POST |
| `710010702` 当无任务 | 作为「需要活动页 SDK / 需手动处理」，提示去豆包电脑版，不伪造 `biz_params` |
| 旧 UA / 旧平台参数 | `SamanthaDoubao/2.33.5`、当前参考的 `client_platform=pc_client`、`aid=1044603` 等参数 |
| 每日面板把未签统一当可领 | 用真实状态区分已签 / 可领 / 无任务 / 查询失败，已签不再显示可领 |

### 3. CLI / 工程改动

- `status trio`、`checkin trio`、`cron trio`：只选择已配置的三家账号；开启 `--dry` 时不发网络请求。
- `set doubao`、`set zcode` / `set zcode-intl`：本 fork 新增，原上游 CLI 没有豆包或 ZCode 的手动配置入口。
- `unset zcode-intl` 只删国际版账号；`unset zcode` 删 ZCode 账本里全部区域（与上游 `unset buddy` 的既有语义一致）。
- `CHECKIN_TRIO_HOME` 作为数据目录覆盖变量（旧 `DSH_CHECKIN_ALL_HOME` 仍兼容）。
- Windows 下测试不再按 POSIX `chmod` mode 断言；`README.upstream.md` 保留上游说明，本 README 只讲三件套用法。
- **修复 Windows 授权链接打开失败**：上游 `openBrowser()` 用 `spawn('cmd', ['/c','start','""','"<url>"'])`，Node 的 Windows 参数转义使内层引号变成反斜杠，Windows 把链接当文件查找（用户截图 `\https://copilot.tencent.com/login?platform=ide`）；改由 `rundll32.exe url.dll,FileProtocolHandler <url>` 打开，限制 http/https，并新增 3 个注入式回归测试。用本机默认浏览器实际打开本地测试 URL 验证收到 GET 请求。

### 4. 更多平台接入（v1.7.0）

- **实际新增的签到 / 活跃入口**：AutoClaw 国内版、AutoClaw 国际版、Loomy、库库 AI（KukuAI）、CodeBuddy International（每日活跃）。共新增 5 个 provider，内置入口从 17 个变为 22 个（三件套 5 + 原有其他 12 + 新增 5）。
- **复用 MIT 实现**：`lin2670/magpie-plugins` 的 `autoclaw-cn-auth`、`loomy-auth` 两个纯 JS 模块原样 vendored 到 `vendor/magpie/`，由本 fork 的 `lib/providers/autoclaw.js`、`lib/providers/loomy.js` 桥接凭据存储与统一结果模型。AutoClaw 会做每日任务、桌面签到卡、活动奖励和 token 续期；Loomy 是每日赠送积分刷新（含一次性新手任务）。
- **库库 AI**：`L0NE-6/KukuAI-Daily` 的 MIT、仅标准库 Python 脚本 vendored 到 `vendor/kukuai/`；只调用 `--no-tasks --no-lottery`，并把 STOKEN 缓存改为数据目录（新增 `KUKU_STOKEN_CACHE` 环境变量）。Node 侧需要 Python 3.8+，可用 `CHECKIN_TRIO_PYTHON` 指定解释器。
- **CodeBuddy 国际版**：不是传统签到按钮，而是 `www.codebuddy.ai/console/as/conversations/` 创建一次极短的 “Hi” 会话点亮每日活跃；只接受 codebuddy.ai 的独立 token。CodeBuddy 国内版沿用现有 `buddy` 入口（同一个 Tencent CodeBuddy 国内后端），Trae Work / TRAE SOLO 沿用现有 `trae` 入口，所以没有重复加卡。
- **更正上一轮**：`CatPaw` 的 magpie 适配器 README 明确写出「无签到：CatPaw 没有每日签到活动」，故不接入；`StepCode` 是限时、限量、需实名的额度活动（ThedoRap/free-riding-agent 的自述），不是每日签到，未作为签到接入。无签到机制的 Cursor / Copilot / Claude Code / Codex / Cline / Antigravity 等也未硬加。
- **Web 全量面板**：`web` 启动后 `/all` 挂载上游完整面板（含全部 22 个入口），首页右上角「全部服务」可进入；API 同时支持 `/api-dsh-checkin-all/*`（全量）和 `/api/*`（三件套专用）。新增 `autoclaw`/`autoclaw-intl`/`loomy`/`kukuai`/`codebuddy-intl` 的 CLI `set` 和面板手动凭据配置。
- **独立本地 Web 控制台**（`lib/trio-web.js`、`web/trio.*`、`bin/trio-web.js`）：复用上游 `createHandler` 并新增 `onlyIds` 范围限制；新增 `/zcode` 脱敏账号路由；只绑定 127.0.0.1，Host 校验 + CSP + 现有 CSRF 头；提供页面登录弹窗、账号管理、干跑和签到。页面不启动额外调度器，也不回显凭据原文。

## 验证与未验证

- 上游 Node 基线（修正前）：336 个测试，本机 Windows 330 通过、6 失败；6 个均是 Windows 下 POSIX 权限 / 路径断言和测试自身 `pkgRoot` 用 URL pathname 的问题，不是新适配器引入。
- 增加更多平台后：`node --test "test/*.test.js"` → 363 个测试，358 通过，5 个因 Windows 不适用 POSIX 权限 / 路径断言跳过，0 失败。
- 参考 Python ZCode 套件：47 个测试全过。
- 浏览器验证：用本机 Chrome 无头模式打开控制台，确认五个入口正常渲染、豆包 Cookie 弹窗、授权登录弹窗（登录接口用页面内 mock，不访问真实 OAuth）；并通过 UI 添加 / 删除演示 WorkBuddy token（只写临时测试目录，不是真实账号）。空状态截图见 `docs/web-console.png`。
- **未使用真实账号验证线上签到**。没有可用的 WorkBuddy / 豆包 / ZCode / AutoClaw / Loomy / KukuAI / CodeBuddy 登录态；新增平台的 HTTP 测试均为 mock，不证明平台当前一定接受请求。KukuAI 只验证了 Python 脚本 `--version` 与输出解析；真实 cookie 还需用户本机测试。首次使用时以 `status` 和一次受控 `checkin` 的真实返回为准；若接口改版，先看对应 provider 注释和参考仓库。
- 自动化风险：这些是社区逆向 / 观察到的内部接口，不是官方开放 API；可能触发验证码、风控或违反服务条款。不要用别人的 Cookie，不要绕过验证码，不要把 Token 发到公开 Issue。
