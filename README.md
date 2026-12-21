# Checkin Trio（签到三件套）

> GitHub: [lihe-he/checkin-trio](https://github.com/lihe-he/checkin-trio) · fork 并扩展自 [AIcivilization/dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all)

一个本地 CLI + 本地 Web 控制台，以 **腾讯 WorkBuddy**、**豆包「天天领额度」**、**ZCode 限时套餐领取** 为核心，并接入更多 AI 应用与开发 Agent：

- WorkBuddy 国内版 + 国际版
- 豆包个人账号（网页 / 电脑版活动）
- ZCode 国内版 + 国际版（领限时套餐，不是每日积分签到）
- 每个平台支持多账号、只保存登录凭据、不收集密码
- 干跑、退出码、历史状态、系统计划任务示例
- **本地 Web 控制台**：在浏览器里登录、配置账号、查看状态、干跑和签到
- **更多平台**：v1.7.0 新增 AutoClaw 国内/国际、Loomy、库库 AI（KukuAI）、CodeBuddy International 每日活跃；完整面板共 **22 个内置入口**

> 这是基于 MIT 开源项目修改的本地工具，不是官方客户端。使用的是社区从官方客户端观察到的接口；接口、活动规则和风控会变。请只用于自己的账号，并自行评估是否符合服务条款。

## 先说清楚：我检索到了什么

检索和对比记录见 [RESEARCH.md](./RESEARCH.md)。结论是：**没有找到一个同时覆盖这三家、仍在维护、许可证清晰且适合直接拿来做的轻量项目**。最接近的情况是：

| 项目 | 覆盖情况 | 许可证 | 结论 |
| --- | --- | --- | --- |
| [AIcivilization/dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all) | WorkBuddy（国内 / 国际）、豆包，**没有 ZCode** | MIT | **选为主项目**，保留它成熟的 CLI、多账号、锁、台账和测试 |
| [L0NE-6/ZCode-Daily](https://github.com/L0NE-6/ZCode-Daily) | ZCode 国内 / 国际套餐领取、OAuth、活动双来源 | MIT | **移植 ZCode 适配器** |
| [L0NE-6/DoubaoWork-Daily](https://github.com/L0NE-6/DoubaoWork-Daily) | 豆包签到，含较新的活动组发现、确认回读和 UA | MIT | **用于修正主项目里较旧的豆包协议** |
| [BorisSun0424-boop/zaoba](https://github.com/BorisSun0424-boop/zaoba) | WorkBuddy、豆包工作、智谱清言；没有 ZCode | MIT | 偏 macOS / 桌面 CDP，没有选 |
| [luoyechenfei/ai-checkin](https://github.com/luoyechenfei/ai-checkin) | WorkBuddy、ZCode；没有豆包 | 未发现 LICENSE 文件 | 许可证不明确，没有复制它的代码 |
| [ThedoRap/free-riding-agent](https://github.com/ThedoRap/free-riding-agent) | 三家都在一个 51 渠道的 API 网关里 | 需单独核对 | 体量远大于签到需求，没有选 |

主项目固定在上游提交 `c680c3c`（v1.5.10）；ZCode 参考提交 `66441a2`；豆包参考提交 `a49420b`。来源、修改点和许可证保留说明在 [RESEARCH.md](./RESEARCH.md) 和 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 这个 fork 改了什么

1. **新增 ZCode 适配器**（`lib/providers/zcode.js` + `lib/zcode-ledger.js`）
   - 国内版 `zcode`、国际版 `zcode-intl`，两边的 JWT / 授权入口互相隔离。
   - 同时读取 `billing/preview` 和 `marketing/touch`，按 `plan_id` 合并、按活动时间窗和优先级领取。
   - 支持 `ZCODE_PLAN_ID` 指定套餐；`ZCODE_APP_VERSION` 覆盖客户端版本。
   - 领取前补报 `app_launch` / `app_daily_active`；不想发可设 `ZCODE_ACTIVATION=0`。
   - 台账只记录服务端确认的结果；`code=1003` 表示本期已领取，按成功处理。
   - `code=3007` 明确提示需要抓取 `X-Aliyun-Captcha-Verify-Param`；不会自动破解验证码。
   - 支持 `login zcode` / `login zcode intl` 的浏览器 OAuth 流程。
2. **更新豆包适配器**（`lib/providers/doubao.js`）
   - 先 `/alice/user/launch` 找当前活动组，再查 v3 详情，不再把活动组写死。
   - 用 `daily_checkin` 状态对象识别签到任务，不再只认 `task_kind=daily_signin`。
   - 请求 UA 带 `SamanthaDoubao/2.33.5`，请求参数对齐 2026-12 的公开实现。
   - 领取后必须回读 `checked_in_today=true` 才算成功；未确认只记待回查，不重复提交领取。
   - 上游要求活动页 SDK 签名时（`710010702`）给出明确的手动处理提示，不伪造成功。
3. **统一入口**：`status trio`、`checkin trio [--dry]`、`cron trio`；也支持 `set doubao`、`set zcode`、`login zcode`。
4. **新增独立 Web 控制台**（`lib/trio-web.js` + `web/trio.*`）
   - 不用安装 DSH：`node bin/dsh-checkin-all.js web`（或 `npm run web`）启动，默认 <http://127.0.0.1:7788>。
   - 页面只展示 WorkBuddy / 豆包 / ZCode 的五个入口，可管理账号、浏览器登录、粘贴 Cookie / JWT、单个签到、全部干跑和全部签到。
   - API 复用上游 `createHandler` 并通过 `onlyIds` 限制服务范围；只监听 127.0.0.1，带 Host 校验、CSRF 头和 CSP；账号列表只返回脱敏信息。
   - 新增 `/api/zcode` 脱敏账号路由，供网页管理 ZCode 国内 / 国际账号；前端不会回显已保存的凭据原文。
5. **Windows 兼容**：让测试里的 POSIX 权限断言在 Windows 上跳过（Windows 不按 POSIX mode 位实现 chmod），修正测试的 `pkgRoot` 路径；权限语义本身请见下面“凭据存放”。修复 `openBrowser()` 在 Windows 使用 `cmd /c start` 时的引号转义 bug（会把授权链接变成 `\https://...` 并弹「找不到文件」），改用 `rundll32.exe url.dll,FileProtocolHandler <url>`，并只接受 http/https 地址。WorkBuddy / ZCode 登录授权页和 `web` 自动打开控制台都走这个公共函数。
6. 其余上游服务仍保留在注册表中，但 `trio` 命令**只跑已配置的 WorkBuddy / 豆包 / ZCode**。
7. **更多平台接入（v1.7.0）**
   - **AutoClaw 国内版 / 国际版**：每日任务 `daily_signin`、桌面签到卡、登录活动奖励和 token 续期；协议层来自 MIT 的 `lin2670/magpie-plugins`（vendored 到 `vendor/magpie/autoclaw`）。
   - **Loomy（讯飞）**：每日赠送积分刷新（`points/first-login`），首次会一并领取新手任务；协议层来自 MIT 的 `magpie-plugins/packages/loomy-auth`。
   - **库库 AI（百度文库 GenFlowPro）**：`kukuai30` 每日签到；vendored MIT Python 脚本，只调用 `--no-tasks --no-lottery`，不额外执行任务中心 / 抽奖。需要 Python 3.8+（仅标准库）。
   - **CodeBuddy International**：每日活跃会话（web console 创建一次极短会话，不是传统“点签到”）；需要 `codebuddy.ai` 的独立 access_token，不能与 WorkBuddy International 混用。
   - **CodeBuddy 国内版**沿用现有 `buddy` 腾讯入口（同一套国内 CodeBuddy/WorkBuddy 后端与凭据）；**Trae Work / TRAE SOLO** 沿用现有 `trae` 入口，不重复加卡。
   - **修正**：`CatPaw` 实查没有每日签到活动（magpie 的 CatPaw 适配器明确写明无签到）；**StepCode** 是限时、限量、需实名的额度活动，不等同每日签到，两者都没有伪造签到适配器。
   - 完整面板右上角入口变为 **「全部服务」→ `/all`**，展示所有 22 个内置入口；主控制台首页仍聚焦 WorkBuddy / 豆包 / ZCode 的 5 个入口。新增平台在完整面板里用「配置凭据」手动粘贴，也可以用 CLI `set`。

## 环境要求

- Node.js **≥ 20**（本机验证：Windows，Node 24.18）
- 无需 `npm install`：CLI 和测试只用 Node 内置模块
- 库库 AI 适配器需要 **Python 3.8+**（只用标准库）；不在 PATH 时用 `CHECKIN_TRIO_PYTHON` 指向 Python 可执行文件
- Windows 10/11、macOS 或 Linux 均可；`trio` 的日期口径固定为北京时间
- WorkBuddy / ZCode 的浏览器 OAuth 需要能打开浏览器并访问对应站点

在项目目录运行（下文的 `dsh-checkin-all` 是保留的上游命令名）：

```powershell
node .\bin\dsh-checkin-all.js status trio
```

也可以把它看成“三件套”命令：

```bash
npm run status      # = status trio
npm run dry         # = checkin trio --dry
npm run checkin     # = checkin trio
```

## 可视化控制台（推荐）

![Checkin Trio 本地控制台](./docs/web-console.png)

在项目目录运行：

```powershell
node .\bin\dsh-checkin-all.js web
# 或者
npm run web
```

启动后会自动打开 <http://127.0.0.1:7788/>（默认只监听 127.0.0.1，不会暴露到局域网；按 Ctrl+C 停止）。端口被占用时：

```powershell
node .\bin\dsh-checkin-all.js web --port 7790
node .\bin\dsh-checkin-all.js web --no-open   # 不自动开浏览器
```

页面里可以：

- 查看 5 个入口的登录状态、最近一次结果和最近记录；
- WorkBuddy / ZCode 点「浏览器登录」走官方授权页；豆包点「配置 Cookie」粘贴 Cookie，也可以试「从本机豆包读取」；
- 点「管理账号」查看脱敏账号列表、手动添加、删除账号；多账号会分别列出；
- 单个入口签到 / 领取套餐，或者「全部干跑」「全部签到」（只处理已配置的账号）。
- 右上角 **「全部服务」** 打开 `/all` 完整面板：那里列出全部 22 个入口（原有 11 个内置签到服务、AutoClaw 国内/国际、Loomy、库库 AI、CodeBuddy International，以及 Epic 免费游戏），可给新平台配置手动凭据、看状态、签到和执行原有的登录流程。

控制台是**手动操作面板**，不会启动内置定时器，也不会替你创建系统任务；定时仍用下一节的 Windows 任务计划或 cron。它不需要 DSH，不会把已保存的 JWT / Cookie / access_token 原文回传到页面。

> 如果更新前在 Windows 点「浏览器登录」弹出「Windows 找不到文件 `\https://...`」，这是旧版 `openBrowser()` 的 `cmd /c start` 引号转义问题（不是链接失效）。**v1.6.1 起已修复**；请关闭旧控制台 / 旧进程，重新启动 `web` 后再试，当前版本徽标应为 `v1.7.0`。

## 第一次使用：逐平台登录

所有命令都在 `checkin-trio` 目录执行；把 `node .\bin\dsh-checkin-all.js` 记成 `CHECKIN` 会更短。

### 1) WorkBuddy（推荐 OAuth）

```powershell
node .\bin\dsh-checkin-all.js login buddy
```

会打印授权地址并在本机打开浏览器，等你在浏览器里完成腾讯登录后自动保存令牌。国际版：

```powershell
node .\bin\dsh-checkin-all.js login buddy-intl
# 兼容写法：node .\bin\dsh-checkin-all.js login buddy intl
```

手动备用（把 access_token 换成自己的）：

```powershell
node .\bin\dsh-checkin-all.js set buddy "<access_token>" --name "主号"
node .\bin\dsh-checkin-all.js set buddy-intl "<access_token>" --name "国际号"
```

### 2) 豆包（Cookie）

豆包没有公开的 OAuth 登录接口，适配器需要网页登录 Cookie（至少包含 `sessionid` 或 `sessionid_ss`）：

1. 用**自己的账号**在浏览器登录 <https://www.doubao.com>；
2. F12 → Network → 选一个发往 doubao.com 的请求 → Request Headers → 复制 `Cookie` 的整串值；
3. 保存到本机（PowerShell 里 Cookie 用单引号包住）：

```powershell
node .\bin\dsh-checkin-all.js set doubao 'sessionid=你的值; sessionid_ss=你的值' --name "主号"
```

同一个 `uid_tt` 的账号再次 `set` 会更新 Cookie，不会重复添加。只支持个人版“天天领额度”活动；企业 / 工作版账号多数没有这个签到任务，会报告 `no_task` 而不是假装成功。

### 3) ZCode（推荐 OAuth）

```powershell
node .\bin\dsh-checkin-all.js login zcode        # 国内版
node .\bin\dsh-checkin-all.js login zcode intl   # 国际版（等价 login zcode-intl）
```

浏览器里完成授权后，CLI 会轮询 OAuth 状态并保存 JWT 与固定的 `device_mid`。国内版与国际版是两套账号体系，JWT 不通用。

手动备用（`device_mid`、`captcha` 都可省略；`captcha` 仅在服务端要求验证码时需要）：

```powershell
node .\bin\dsh-checkin-all.js set zcode "<jwt>|device_mid|captcha" --name "主号"
node .\bin\dsh-checkin-all.js set zcode "<jwt>" --region intl --name "国际号"
```

ZCode 的手动 JWT 通常从已登录 ZCode 客户端的 `Authorization: Bearer ...` 请求头取得；不确定时优先用上面的 `login zcode`。

> ⚠️ Token / Cookie 等同于账号凭据。不要贴进聊天、Issue、Commit 或公开日志。`set` 命令会把参数留在你的命令历史里，在意的话登录后清理历史即可。

## 更多平台（v1.7.0）

启动 `web` 后打开 <http://127.0.0.1:7788/all>，或点首页右上角 **「全部服务」**。完整面板与 CLI 共用凭据和状态，共 **22 个入口**；首页的 5 个三件套入口仍是专用快速面板。完整面板里新平台用「配置凭据」粘贴，CLI 等价命令如下：

```powershell
node .\bin\dsh-checkin-all.js set autoclaw "<access>|<refresh>|<deviceId>" --name "Auto 主号"
node .\bin\dsh-checkin-all.js set autoclaw-intl "<access>|<refresh>|<deviceId>" --name "Auto 国际"
node .\bin\dsh-checkin-all.js set loomy "<session>" --name "Loomy 主号"
node .\bin\dsh-checkin-all.js set kukuai "<完整 Cookie，至少含 BDUSS>" --name "库库主号"
node .\bin\dsh-checkin-all.js set codebuddy-intl "<access_token>" --name "CB 国际"
```

- **AutoClaw**：国内 / 国际分别存账号，`access` 必填，`refresh` 和 `deviceId` 建议一起给；会做每日任务、桌面签到卡和登录活动奖励，并自动写回续期后的 token。
- **Loomy**：`session` 来自 Loomy 登录态；调用每日赠送积分刷新，首次还会一并处理新手任务。这个入口是活动 / 积分逻辑，不是传统签到按钮。
- **库库 AI**：完整浏览器 Cookie（`BDUSS` 必填，最好保留 `PTOKEN`、`BAIDUID` 等整段 Cookie）；需要 Python 3.8+（标准库即可，`CHECKIN_TRIO_PYTHON` 可指定解释器），只调用 `--no-tasks --no-lottery` 做每日 `kukuai30` 签到。
- **CodeBuddy International**：需要 `www.codebuddy.ai` 的独立 access_token，不是 WorkBuddy International 的 token。它没有传统签到按钮，会创建一次很短的 “Hi” 会话点亮每日活跃。国内 CodeBuddy 使用现有 **WorkBuddy 国内版** `buddy` 入口（同一套腾讯 CodeBuddy 国内后端），不要重复配置。
- **原有 11 个内置签到服务**：`minimax`、`qoder`、`trae`、`codearts`、`xiaohuanxiong`、`teleagent`、`officeace`、`lobsterai`、`lingxi`、`dumate`、`astudio`，例如 `node .\bin\dsh-checkin-all.js status trae` / `checkin qoder`；完整面板里也都可见。`epic` 是免费游戏，不算签到。
- **没有伪造的适配器**：`CatPaw` 的 magpie 适配器明确写「无签到：CatPaw 没有每日签到活动」，所以不接；`StepCode` 是限时、限量、需实名的额度活动（社区资料见 free-riding-agent），不是每日签到，暂时也不当作签到接入。

## 日常使用

```powershell
node .\bin\dsh-checkin-all.js status trio          # 只读：登录状态 + 今天状态（会查询接口）
node .\bin\dsh-checkin-all.js checkin trio --dry   # 干跑：不请求签到/领取接口
node .\bin\dsh-checkin-all.js checkin trio         # 正式签到 / 领取
node .\bin\dsh-checkin-all.js status zcode          # 只看一个服务
node .\bin\dsh-checkin-all.js checkin buddy        # 只跑 WorkBuddy 国内版
node .\bin\dsh-checkin-all.js checkin zcode-intl   # 只跑 ZCode 国际版
```

`trio` 是 `buddy`、`doubao`、`zcode`、`zcode-intl` 的已配置账号合集；`--dry` 是**跳过所有网络请求**的演练，不验证 token/cookie 是否仍有效。要检查登录态用 `status trio`。

退出码：`0` 表示本轮没有失败（含已领取 / 无任务 / 等待下一轮），`1` 表示有失败或需要你处理（如验证码、手动签到），`2` 表示命令用法/参数错误。

### 结果语义

| outcome | 含义 | 是否会记成今天已完成 |
| --- | --- | --- |
| `claimed` | 本次领取 / 签到被服务端确认 | 是 |
| `already_claimed` | 今天 / 本期已领取 | 是 |
| `not_yet` | 活动窗口没到、详情暂未确认 | 否，稍后重试 |
| `no_task` | 这个账号今天没有该活动 | 否，但不算故障 |
| `needs_login` | 登录失效、ZCode 验证码 / 设备校验需要你处理 | 否 |
| `to_claim` | 豆包要求客户端页面处理，需要你手动签到 | 否 |
| `dry-run` | 演练，没有发签到请求 | 否 |
| `failed` | 真失败，按上游重试策略重试 | 否 |

## 定时运行

**Windows**（脚本会创建当前用户的每日任务，默认每天 08:10；没有自动执行，需要你主动运行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-trio-task.ps1 -Time 08:10
```

脚本创建的任务名是 `CheckinTrioDaily`，执行 `node.exe bin\dsh-checkin-all.js cron trio`。可用 `Get-ScheduledTask -TaskName CheckinTrioDaily | Get-ScheduledTaskInfo` 查看下次运行时间。
运行日志在 `%LOCALAPPDATA%\checkin-trio\cron.log`（由 `scripts\run-trio.ps1` 追加，超过 5 MB 会轮转为 `cron.log.1`）。任务以当前用户交互登录方式运行，锁屏仍可执行，但需要你处于已登录状态。

**Linux / macOS cron**（路径换成你的实际位置；cron 时间按系统本地时区）：

```cron
10 8 * * * /usr/bin/node /path/to/checkin-trio/bin/dsh-checkin-all.js cron trio >> "$HOME/.checkin-trio-cron.log" 2>&1
```

`cron trio` 只处理已配置且未单独关闭的三家账号，并遵守全局 `on` / `off`。`checkin trio` 是手动立即执行，不受开关限制。

> `time 08:30` 是上游 DSH 插件内调度器的时间，**不会**修改 Windows 任务计划或 crontab。CLI 定时请直接改计划任务 / cron。

## 凭据与状态放在哪

默认目录：`%USERPROFILE%\.dsh\dsh-checkin-all`（macOS/Linux：`~/.dsh/dsh-checkin-all`）。可用 `CHECKIN_TRIO_HOME` 改到别处（上游 `DSH_CHECKIN_ALL_HOME` 仍兼容）。主要文件：

- `secrets.json`：WorkBuddy access_token、豆包 Cookie、ZCode JWT / captcha 等，**明文 JSON**；在 POSIX 上尽力设 0600，Windows 上由用户目录 ACL 保护，不额外加密。
- `state.json`：尝试记录和每日状态（不含凭据）
- `zcode-ledger.json`：ZCode 已确认领取台账（不含 JWT，只存身份哈希和套餐 / 时间）
- `config.json`：上游的开关、时间等设置

不要提交这些文件；它们默认不在项目目录里。共享代码或截图前先检查有没有 token / cookie。若怀疑泄露，立刻在对应平台退出登录 / 撤销会话。

## 测试与验证边界

```powershell
npm test
# 或
node --test "test/*.test.js"
```

本机验证结果：**363 个测试，358 通过，5 个在 Windows 上因 POSIX 权限 / 路径断言跳过**，0 失败。测试覆盖：ZCode 套餐解析与优先级、活动时间窗、台账去重、领取 / 1003 / 3007 / 401、OAuth init→poll→保存、干跑零请求；豆包 launch→detail→claim→回读、pending 不重复 POST、SDK 手动提示、CLI 的凭据落盘；独立 Web 控制台的页面、静态资源、Host 防护、CSRF、`onlyIds` 范围限制、ZCode / WorkBuddy 脱敏账号 API；Windows `openBrowser()` 的 `rundll32` 回归；以及 AutoClaw 已签到映射、Loomy 每日积分刷新、CodeBuddy International 401 / 每日活跃会话、KukuAI 输出解析、CLI `set` 新凭据、`/all` 全量面板和 22 个入口的状态范围。

另外用本机 Chrome 无头模式实际打开了控制台并检查了空状态、豆包 Cookie 弹窗、浏览器授权弹窗（登录接口用 mock，不会访问真实 OAuth）；还在页面里通过 UI 添加 / 删除过一个**演示用 WorkBuddy token**（仅存在于临时测试数据目录，不是真实账号）。控制台截图在 [docs/web-console.png](./docs/web-console.png)。

Windows 浏览器启动的真实回归：用修复后的 `openBrowser()` 打开一个临时本地测试地址，本机默认浏览器发出了对该地址的 GET 请求（`/__open-browser-smoke__?platform=ide&x=1`），没有出现文件找不到弹窗。

**没有用真实账号做线上签到验证**（本机没有你的凭据）。协议来自 2026-12-18～21 仍在更新的公开项目，测试通过 mock HTTP 验证；上线前请先用 `status trio` 检查登录态，再执行一次 `checkin trio` 并观察结果。

## 已知边界

- 这是非官方自动化。接口或活动规则变更后会失效；请更新 fork 或按 `lib/providers/*.js` 的注释修改。
- 豆包领取若被要求活动页 SDK 签名，会返回需要手动处理，不会伪造 `biz_params`，也不会反复提交领取。
- ZCode 是领取限时套餐活动，不是每天固定发积分；当前没有可领套餐是正常结果。验证码不会被自动破解。
- ZCode `login` 要求浏览器能访问 `zcode.z.ai`；在无图形界面的 Linux 服务器上可能只能复制脚本打印的授权地址到别的机器打开，或先手动 `set`。
- 本工具不会上传凭据到我们的服务器。它直接访问各平台接口；本仓库不包含遥测。
- WorkBuddy 国际版与国内版是独立账号；豆包只覆盖网页活动「天天领额度」。
- Web 控制台只在启动它的终端进程存活期间可用，不是多用户托管服务，也没有登录保护；它默认只监听本机回环地址，请不要把端口直接暴露到公网。
- 新接入平台多数使用手动 token / Cookie（完整面板「配置凭据」或 CLI `set`）；KukuAI 需要本机 Python 3.8+；CodeBuddy International 每日活跃会创建一次真实对话；所有接口和活动规则都可能改版。
- 没有接入 `CatPaw`（无每日签到）和 `StepCode`（限时 / 限量 / 实名额度活动，不是每日签到）；没有把 Cursor / Copilot / Claude Code / Codex 等没有签到机制的产品硬加进来。

## 许可证 / 来源

- 主项目：[AIcivilization/dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all)，MIT，Copyright (c) 2026 AIcivilization。
- ZCode 协议移植自 [L0NE-6/ZCode-Daily](https://github.com/L0NE-6/ZCode-Daily)，MIT，Copyright (c) 2026 L0NE-6。
- 豆包修正参考 [L0NE-6/DoubaoWork-Daily](https://github.com/L0NE-6/DoubaoWork-Daily)，MIT，Copyright (c) 2026 L0NE-6。
- 新增平台协议：`lin2670/magpie-plugins`（MIT，vendored AutoClaw 与 Loomy 模块）、`L0NE-6/KukuAI-Daily`（MIT，vendored Python 脚本）。CodeBuddy International 的每日活跃请求形态参考公开社区资料；详细归属见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
- 保留上游 `LICENSE`、上游原版说明 [README.upstream.md](./README.upstream.md) 以及 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。L0NE-6 的来源与转载边界也请一并阅读，不要用作者身份或该品牌做误导性宣传。
