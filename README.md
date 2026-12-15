# dsh-connect-scnet

把 **超算互联网（SCNet）** 的 OpenAI 兼容模型接入 DeepSeek Harness（DSH），并在每天首次启动时自动领取 **3000 万 SCNet-Max Tokens**。

插件参考了 [bbingz/scnet-auth](https://github.com/bbingz/scnet-auth) 的“控制台 Cookie + Token”思路，但主路径改为复用本机 **SCNet 桌面客户端** 的登录态：不保存账号密码，不破解浏览器 Cookie，直接调用客户端自己的签到 store。

## 功能

- `scnet` provider：OpenAI Chat Completions 协议，支持流式输出、reasoning_content、工具调用、用量统计。
- 模型目录：从 `https://api.scnet.cn/api/llm/v1/models` 动态读取，失败时回退内置列表。
- 每日签到：默认定时检查（每 5 分钟一次，进程内节流），每天 0 点后自动领取 `8pL1aTrZ` 活动的 3000 万 Tokens。
- 签到方式：
  - `client`（默认）：通过 SCNet 客户端 CLI 拿到 CDP，调用渲染层 Pinia 的 `activity-benefits.claim()`，完全复用官方客户端逻辑。
  - `cookie`：使用控制台 Cookie + JWT 直接调用 `/acx` 接口，客户端没开也能签到。
  - `off`：关闭自动签到，仍可手动点。
- 额度看板：展示 SCNet-Max 可用额度、各模型资源、账号、客户端运行状态、今日签到状态。
- 多账号池：可导入本机账号、手动添加多个 SCNet Key；每个账号独立签到、独立读额度。
- 自动轮换：可用账号按额度到期时间、余额排序；遇到 401/402/429/5xx 或网络错误自动换号，400 这类请求体错误不会无意义地遍历账号。
- API Key 自动导入：从客户端 CDP 捕获会话，读取控制台里已有的 `sk-` key，不需要手工找。
- 设置卡片：DSH 设置 → SCNet；同时注册插件详情页卡片。
- 自动续登：控制台会话失效时自动从客户端抓一次实时会话并重试，客户端账号还会直接改读客户端额度，不再卡在「用户未登录」。

## 环境要求

- Windows（SCNet 桌面客户端目前只有 Windows 版）。
- DSH `0.2.2-rc.5` 起，含 `0.3.0-rc.2`（`engines.dsh` 声明为 `^0.2.2-rc.5 || ^0.3.0-rc.1`，已用 `dsh plugin list` 在 rc.2 上确认不再报不兼容）。
- Node.js 22.19+ 或 24+（DSH 自带运行时即可）。
- 已安装并登录 SCNet 桌面客户端（默认路径 `D:\scn\scnet-client\计算服务.exe`，可在插件高级设置里改）。

## 安装

```powershell
cd E:\work\dsh-connect-scnet
npm install
dsh plugin --profile desktop add "link:E:/work/dsh-connect-scnet"
```

然后把包名加入 desktop profile 的 `dsh.profile.bundles`（如果安装器没有自动加入）：

```json
"bundles": [
  "...",
  "dsh-connect-scnet"
]
```

重启 DSH 后，打开 **设置 → SCNet**。

## 首次使用

1. 确保 SCNet 客户端已登录，并至少运行过一次。
2. 打开 DSH 设置 → SCNet，点 **导入本机账号**。插件会：
   - 启动/连接 SCNet 客户端；
   - 通过 CDP 捕获控制台 Cookie 与 JWT；
   - 调用控制台 API 找到可用的 `sk-` key；
   - 写入 `C:\Users\<你>\.dsh\.scnet-connect.json`。
3. 点 **立即签到**。如果当天已经领过，会显示“今日已签到”。
4. 在 DSH 模型选择器里打开“模型”子菜单，选择 **SCNet 超算互联网 → SCNet-Max**（或其它 SCNet 模型）。插件同时会在 DSH 的 **设置 → 模型** 页注册 `SCNet 超算互联网` 提供商，方便在 Agent 预设 / 子代理默认模型里选用。
5. 需要第二个账号时，在 **多账号池 → 添加另一个账号** 里粘贴另一个账号的 `sk-` Key；如果填了该账号的控制台 Cookie + Token，就能独立读额度和自动签到。

> 每日 3000 万 Tokens 只适用于 `SCNet-Max`，领取后 7 天内有效。其它模型使用账号本身的资源额度。

## 会话与自动续登

SCNet 控制台会话是 Cookie + `Token` 头，服务端没有 refresh token：旧会话过期后无法换出新会话，只能重新登录。插件因此不“续”旧值，而是**从客户端重读**：

- 额度或签到遇到 `401`、「用户未登录」、「登录失效」时，自动附着 SCNet 客户端抓一次实时会话；
- 抓到后先用它查一次账号 id，和当前账号一致才写回，避免把客户端上另一个账号的会话盖到这条账号上；
- 写回后重试一次原请求；同一账号 10 分钟内只尝试一次，客户端没开也不会反复拉起；
- 客户端当前登录的账号，即使控制台会话失效，额度也会直接改读客户端，不再整块报错；
- 卡片会显示「会话已过期，下次刷新自动从客户端续登」或「需重新登录一次」，并带上最近一次续登失败的原因。

限制：客户端只持有一个登录态，所以只有**客户端当前登录的账号**能无感续登；网页登录添加的其它账号过期后仍需各自登录一次。客户端自己掉登录时，也要在客户端里登一次（扫码或验证码），这一步插件替不了。

## 配置

配置文件：`%USERPROFILE%\.dsh\.scnet-connect.json`
状态文件：`%USERPROFILE%\.dsh\.scnet-connect-state.json`

主要字段：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKey` | 空 | SCNet `sk-` key；设置卡片只显示掩码 |
| `baseUrl` | `https://api.scnet.cn/api/llm/v1` | OpenAI 兼容端点 |
| `preferredModel` | `SCNet-Max` | 看板主卡片展示的模型 |
| `autoCheckin` | `true` | 每天自动签到 |
| `checkinMode` | `client` | `client` / `cookie` / `off` |
| `checkinRetryMinutes` | `30` | 失败后重试间隔（分钟） |
| `autoLaunchClient` | `true` | 需要时自动启动 SCNet 客户端 |
| `clientExe` | 空 | 自定义客户端路径 |
| `consoleCookie` | 空 | 旧版单账号控制台 Cookie（新配置请写进 `accounts`） |
| `consoleToken` | 空 | 旧版单账号控制台 JWT（新配置请写进 `accounts`） |
| `accounts` | `[]` | 账号数组：`{ id, label, apiKey, consoleCookie, consoleToken, accountId, enabled }` |
| `accountPool` | `true` | `true` 自动轮换；`false` 只用手动选中的账号 |
| `activeAccountId` | 空 | 手动模式下使用的账号 id |
| `models` | `[]` | 手工覆盖模型目录 |
| `hiddenModels` | `[]` | 从选择器隐藏的模型 |
| `contextWindow` | `1048576` | 上下文窗口 |
| `maxTokens` | `8192` | 默认最大输出 |

### 多账号与轮换

旧版单 Key 会自动被视为 `legacy` 账号，不需要手动迁移。点「导入本机账号」后，这个账号会被写入 `accounts`，之后可以继续添加别的账号。

轮换只影响模型请求；签到和额度读取按账号逐条执行：

- 优先使用 3 天内到期且余额较多的账号，避免浪费即将过期的额度；
- 遇到 401/403（Key 失效）、402（额度耗尽）、429（限流）、5xx 或网络错误，标记当前账号并尝试下一个；
- 400 等请求体错误不切换账号，避免把同一份错误请求发给所有账号；
- 流式响应开始后不会重试，避免把已经输出的内容重复拼接；
- 每个账号行有独立的「重新登录」：会打开该账号自己的 Edge/Chrome profile，在官网登录后只更新这一条账号的 API Key、控制台 Cookie 和 Token；不会覆盖其他账号。
- 顶部「网页登录新账号」用于添加新账号；登录成功后 profile 会从临时的 `pending-*` 目录迁到账号 id 目录。
- 网页登录资料保存在 `~/.dsh/scnet-browser-profiles/<账号 id>`，每个账号互相隔离；旧的共享 `~/.dsh/scnet-browser-profile` 不再使用，升级后需要各账号重新登录一次。
- 关闭「自动轮换」后，只使用「当前账号」，适合手动指定小号或排查问题。
- 免费额度卡片只显示当前账号的额度；账号池列表不再逐个显示每个账号的余额，切换账号后再看上方卡片。
- 账号被标记为「凭据失效 / 额度用尽」后会暂停使用；修好 Key 或充值后点该账号的「重试」清除失败状态。

## 工作原理

### 签到

客户端模式下，插件执行：

```text
scnet attach --target installed
  → CDP ws://127.0.0.1:9644/...
  → Runtime.evaluate
  → Pinia store `activity-benefits`
  → store.refresh()
  → store.claim(activity)
```

只针对活动 `8pL1aTrZ`（“客户端每日领取Token活动”），不会误领其它活动。

Cookie 模式直接调用：

```text
POST https://www.scnet.cn/acx/market/coupon/redeem-status
POST https://www.scnet.cn/acx/market/coupon/claim-and-redeem
```

请求同时带 `Cookie` 和 `Token` 头，两者缺一不可。

### 模型调用

`scnet` provider 实现 DSH 的 `LlmAdapter` 协议：

- `GET /models` 拉目录；
- `POST /chat/completions` 流式请求；
- 把 `reasoning_content` → `reasoning-delta`；
- 把 `content` → `text-delta`；
- 把 `tool_calls` 按 `index` 聚合成 `tool-call` block；
- 把最终 usage chunk 转成 DSH `usage`；
- 把 `finish_reason` 转成 `stop` / `max-tokens` / `tool-calls`。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 设置页提示“未找到 SCNet 客户端 CLI” | 确认客户端安装路径；在高级设置里填写 `计算服务.exe` 的完整路径 |
| 自动获取 Key 失败 | 先手动打开 SCNet 客户端并确认已登录；再点“自动获取” |
| 签到提示“未找到每日 Token 活动” | 客户端活动可能已下线或账号不符合条件；打开客户端首页确认活动入口 |
| 签到提示 Cookie 失效 | 点「自动获取」重新捕获会话；或切到 `client` 模式 |
| 卡片提示「会话已过期，下次刷新自动从客户端续登」 | 正常：下一次额度刷新会自动从客户端换新会话；保持客户端登录即可 |
| 卡片提示「需重新登录一次」 | 该账号不是客户端当前账号，或客户端没登录；点该账号的「重新登录」 |
| 模型 402 | 该模型额度耗尽；切到 `SCNet-Max` 使用每日签到额度 |
| 模型列表为空 | 检查 API Key 是否有效；插件会回退内置列表 |

## 安全说明

- 不保存 SCNet 账号密码。
- API Key 只写入用户目录下的配置文件；设置页只显示每个账号的掩码。
- 多个账号的 Key、Cookie 和 JWT 都只在本机配置与内存中使用，不上传。
- 控制台 Cookie/JWT 仅在本机内存与用户配置文件里使用，不上传。
- 所有 HTTP 响应只返回掩码：API Key、Cookie、Token 不出现在设置页接口或状态接口里；真实 `accountId` 也按掩码返回。错误提示和状态里的上游报错会先脱敏。
- `%USERPROFILE%\.dsh\.scnet-connect.json` 是本机明文凭据文件，**不要提交、截图或发给别人**；只应在自己的用户目录里由插件读写。
- 网页登录使用每个账号独立的 profile `%USERPROFILE%\.dsh\scnet-browser-profiles\<账号 id>`，里面是登录 Cookie；不用时可以直接删除对应目录，不影响已保存的 Key 或其他账号。
- 插件不修改 SCNet 客户端文件，只通过其官方 CLI 和渲染层 store 操作。

## 开发

```powershell
npm test
node scripts/probe.mjs
node scripts/probe.mjs bridge
node scripts/probe.mjs adapter
```

`scripts/probe.mjs` 不会执行领取动作，只读状态；需要真实 API Key 时可设 `SCNET_API_KEY`。
