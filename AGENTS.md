# AGENTS.md — 开发、部署与 AI 协作指南

本文件面向**开发者、运维与 AI 编程助手**；面向使用者的功能说明与 API 见
[`README.md`](README.md)。动手改代码 / 部署前先读完本文件。

## 快速规则（先看这里）

- **运行环境**：Node.js `^22.19.0 || ^24.11.0 || >=26.0.0`（与 vite-plus 等依赖 engines 取交集；建议 24 LTS ≥24.11）；包管理器用 **pnpm 11**
  （`corepack enable` 即可，仓库含 `pnpm-lock.yaml`）。⚠️ **不要用 npm 安装**：上游
  `dsh-providers-hub` 是 git 依赖、自带 pnpm-lock 锁定 `@deepseek-ai/dsh-*`；npm 不读上游
  lock 会解析到最新版，导致上游 prepare 的 tsc 失败。
- **提交前自检**：`vp fmt`、`vp lint`、`vp check`、`pnpm run typecheck`、`vp test run`、`pnpm run build` 全绿。
- **前端构建产物 `dist/` 不入库**（`.gitignore` 排除）。**前端源码根是 `web/`**（Vite root：
  `web/index.html` + `main.tsx` + `pages/**`）；**后端源码在 `src/**/*.ts`**：`pnpm run build` 会把它
  编译到 `dist-server/`，**生产用 `node dist-server/index.js` 运行**；`vite-plus/register` 仅用于 `pnpm dev`。
- 改了前端后 `vp build` 验证打包（产出 `dist/`，后端 Express 托管 `/admin` + SPA 回退）。
- 上游契约（端点路径、RPC 信封、slot 名、inject 列表）集中在 `src/core/upstream.ts` 与
  `src/host/host.ts`，命中漂移时优先改这两处，而不是复制上游逻辑。
- 未经明确指示，**不要** `git commit` / `git push`。
- 本项目是**薄胶水**：不复制上游业务逻辑、不 fork 上游。遇到「上游怎么做的」先看上游，
  本项目只负责把宿主环境就位与对外接口。

## 架构

本仓库是**薄胶水**：全部实现都是「把上游需要的宿主环境就位」，业务逻辑一行都不复制。
前端在 `web/`（Vite+ 构建，产物 `dist/` 被 `.gitignore` 排除）；后端在 `src/**/*.ts`（Express）。
上游只通过 `package.json` 的 git 依赖引入，不复制其源码。

### 宿主依赖面

上游插件的入口是 `apply(ctx)`，宿主依赖面只有这五个服务 —— 把它们就位后即可直接
`ctx.plugin()` 装载：

| 服务          | 本项目怎么做                                      | 为什么                                                                                             |
| ------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `credentials` | **复用官方** `@deepseek-ai/dsh-credentials-local` | 写 `<home>/.credentials.yaml`；自实现要重担格式 / 权限 / 原子写 / 锁，偏差表现为**静默读不到凭据** |
| `attachments` | **复用官方** `@deepseek-ai/dsh-attachment-local`  | 图片输入的地基（入站落盘 + 出站内联）。插件用 `ctx.get` 取它，**缺了不报错**、只静默失去图片能力   |
| `commands`    | 空对象                                            | 插件把它列在 `inject` 里但代码零调用；缺了会永久 pending                                           |
| `connection`  | 自实现注册表（`src/core/connection.ts`）               | Jet Hub 管理端点经此接入，请求原样透传                                                             |
| `llm`         | **真实** `@deepseek-ai/dsh-llm` 的 `LlmRuntime`   | 网关与各渠道适配器都通过它发请求，不能替身                                                         |

> ⚠️ 凭据服务**必须走 `ctx.plugin()`**，不能 `new LocalCredentialProvider(...)`：载入既有
> 凭据的逻辑在它的 `[Service.init]` 生成器里，只有被 cordis 当作插件装载时才会执行 ——
> 手动 `new` 的实例**不会读磁盘上的既有凭据**且不报错（症状同样是「凭据未配置」）。

### 管理界面装配

前端是 `web/` 下的标准 Vite 应用：`main.tsx` 先装 `window.__ModuleLoader__.load` 垫片，再用
`?url` 动态加载上游浏览器产物（`dsh-providers-hub/client`），最后渲染 `<App/>`（BrowserRouter，
basename=`/admin`）。`web/api/upstream.tsx` 用**桩 ctx** 调上游 `apply()`，从 `slots` 里取
`JetHubPage` 渲染进「渠道管理」；模型面板用 portal 注入上游 `.dim-jh-panel`。外壳/导航/主题/
总览/调用方都是本仓库 React 组件（`web/pages/**`，显式路由见 `web/routes.tsx`）。**路由页面目前用
同步 `import`（不做 `React.lazy` 分包）**：页面数量少、首屏一次性加载更简单直接，`App` 仍保留 `<Suspense>`
占位；**将来页面变多时，只需把 `web/routes.tsx` 里的静态 import 改成 `React.lazy(() => import("./pages/xxx/index"))`
即可按路由异步拆分，其余无需改动**。**界面布局与
样式由本仓库维护**（全局壳 `App.less` + 组件 `*.module.less`），仅 `.dim-jh-*` 弹窗/按钮复用
上游注入的全局样式。生产由 `vp build` 产出 `dist/`，后端 Express 托管 `/admin`（SPA 200 回退）
与 `/admin/assets`。**登录界面在前端**（`web/components/Login` + `AuthGate`）：页面/静态资源公开，未登录由前端展示登录框；后端只提供 `POST /admin/login`、`GET /admin/api/session`，数据/动作 API 仍受管理密钥保护。

### 依赖划分

前端库（`react/react-dom/react-router-dom/clsx/zustand/dayjs` 等）在 **`devDependencies`**：`vp build`
会把它们内联进 `dist/`，Node 运行期不 `require`。运行期 `dependencies` 是 `express` 与
`@deepseek-ai/*`、`dsh-providers-hub`。详见文末「## 依赖划分（前端全部打进 dist）」。

### 渠道运维模块

- `src/modules/raccoon-proxy/`：Raccoon（商汤）代理池。`proxy-transport.ts` 负责 HTTP/HTTPS/
  SOCKS5/SOCKS5H 传输，`raccoon-balance-throttle.ts` 负责余额端点节流，`raccoon-proxy.service.ts`
  负责代理配置、健康判定与按账号分配；配置落在 `<home>/raccoon-proxy-pool.json`。
- `src/modules/credits-cache/`：积分查询缓存。默认 10 分钟 TTL，支持失败回退与全量/子集查询区分，
  缓存落在 `<home>/credits-cache.json`。
- `src/modules/auto-disable/auto-disable-502.service.ts`：连续 HTTP 502 后自动停用账号。默认阈值
  为 1，支持 `CODEARTS2API_AUTO_DISABLE_502_THRESHOLD`（1–10）与
  `CODEARTS2API_AUTO_DISABLE_502_ENABLED=0` 开关。
- `src/modules/dumate/`：**第三方渠道** DuMate（百度搭子）。渠道本身由 npm 包
  `dsh-dumate-provider` 提供（上游 `dsh-providers-hub` 里没有这一家），本模块只做两件事：
  ① 把插件的 `/api/dumate-provider` 前缀 API 接到管理端（`dumate.controller.ts`）；
  ② 把插件 `GET /state` 折成前端直接能渲染的视图（`dumate.service.ts`，字段对齐上游
  `AccountCard` 的「凭据 / 有效期 / 积分」）。**不复制任何协议**。
  状态在 `<home>/dumate-provider/state.json`（插件自己维护），本模块自己的附加配置
  （分档窗口、渠道总开关快照）在 `<home>/dumate-provider/dumate-admin.json`。

  > ⚠️ 三个已踩过的坑，改这个模块前先读 `dumate.service.ts` 的注释：
  > ① 插件的 `handler` **必须每次现取**（`options.prefixes.get(...)`），缓存成常量会在
  > `reloadDumate()` 之后指向已 dispose 的旧实例 —— 症状是「磁盘改对了、`/state` 还是旧的」；
  > ② 直接写 `state.json` 时插件的写盘队列会用旧内存覆盖回去，必须 `写 → reload → 再写`
  > 并回读校验（`writeAndReload`）；
  > ③ 插件只有 `POST /account/update`（认 `name` / `enabled`），**没有** reorder 端点 ——
  > 顺序的唯一真相是 `state.json` 里每个账号的 `priority`。

> ⚠️ `@deepseek-ai/dsh-commands` 是**故意**钉在依赖里的（`commands` 服务是空对象，几乎不 import），
> 作用只是挡住包管理器的自动 peer 安装：DSH 基础包之间是**精确** peer，新旧混装会在 `pnpm install` 直接
> ERESOLVE。规矩是 **`@deepseek-ai/dsh-*` 必须整族同版本**。

## 目录结构

```
web/                       # 前端（Vite root，源码根）
  index.html  main.tsx  App.tsx  App.less  vite-env.d.ts
  api/                     # rpc / auth / callers / providers / upstream（装载上游 JetHubPage）
  hooks/                   # useOverviewData / useCallersData / useAdminAuthVisible / useMeasureGutter
  store/theme.ts           # zustand 主题
  utils/                   # time(dayjs, zh-cn) / callers-format / callers-prefs / clipboard / oauth-relay
  routes.tsx               # 显式路由表（react-router useRoutes；/ → /overview 重定向在这里）
  components/              # 全局组件（OAuthRelayFix、Login、AuthGate）
  pages/                   # 页面组件（仅 index.tsx 为页面，页面私有组件与 index 同级内聚）
    overview/   index.tsx · sections.tsx · Card/Cards/Section/ProviderHead.tsx · format.ts · Overview.module.less
    callers/    index.tsx · Section · GroupsTab/KeysTab/UsageTab/RecordsTab · DaysDropdown/FormModal/SecretModal · Callers.module.less
    channels/   index.tsx · ModelsPanel · ModelsPanelHost · RaccoonProxyPool · CreditsStaleBadge · MobileProviderPicker

src/                       # 后端（Node / Express，TypeScript，按职责分层）
  index.ts                 进程入口：配置 → 装配 → 监听 → 信号退出
  server.ts                Express 应用装配（路由挂载）
  config/env.ts            核心进程配置解析（PORT/HOST/PROXY_GATEWAY/ADMIN_AUTH；C2A_* 由上游处理）
  core/                    home · logger · upstream(契约) · connection · errors · types · fs-store
  host/host.ts             上游宿主装配（五服务 + 装插件 + 契约核对）★核心
  http/                    body · security · request · respond · error（HTTP 基础设施/适配）
  modules/                 领域模块（controller=HTTP 适配，service=业务）
    auth/                  auth.service · login.controller
    auto-disable/          auto-disable-502.service.ts
    callers/               callers.service · callers.controller
    caller-gate/           caller-gate.service（鉴权/白名单） · usage-recorder.service（用量记账）
    credits-cache/         credits-cache.service.ts
    dashboard/             dashboard.service · dashboard.controller
    models/                models.service · models.controller
    oauth-relay/           oauth-relay.service · oauth-relay.controller
    raccoon-proxy/         proxy-transport · raccoon-balance-throttle · controller/service
    gateway/               gateway.service · gateway.controller · gateway-key.service
    frontend/              frontend.controller

tests/                     # 行为/UI 测试（Vitest，*.test.{ts,tsx}；组件用 jsdom）
vite.config.ts             # vp 配置：root=web、全局 fmt/lint/test/build、alias（路由为显式 routes.tsx）
tsconfig.json
scripts/                   升级上游等脚本
Dockerfile  Dockerfile.browser  docker/  README.md  AGENTS.md
```

## 安装、配置与运行

### 环境与命令

```bash
pnpm install                                   # 从 GitHub 拉取上游并现场编译 lib/
pnpm run build                                 # 构建前端(vp build→dist/) + 后端(tsc→dist-server/)，后端会做类型检查
pnpm run build:web                             # 仅前端
pnpm run build:server                          # 仅后端（tsc 类型检查 + 产出 dist-server/）
pnpm start                                     # = node dist-server/index.js（需先 build），默认 http://127.0.0.1:8080/admin
pnpm dev                                       # 开发：node --watch --import vite-plus/register src/index.ts
pnpm test                                      # = vp test run（Vitest）
pnpm run dev:web                               # = vp dev（前端 dev server + proxy）
pnpm run lint                                  # = vp lint（Oxlint）
pnpm run format                                # = vp fmt --write .
pnpm run format:check                          # = vp fmt --check .
# 类型检查用 pnpm run typecheck（tsc）；vp check = 格式 + lint
```

> ⚠️ **必须用 pnpm 安装**：上游 `dsh-providers-hub` 是 git 依赖，其自带 `pnpm-lock.yaml`
> 锁定 `@deepseek-ai/dsh-*`（尤其 `dsh-llm`）到它编译验证过的版本。npm 不读上游 lock，
> 会按宽松版本范围解析到 registry 上最新版，常导致上游 `prepare` 的 `tsc` 大面积失败。
> 详见「升级流程」与 `pnpm-workspace.yaml` 里的 `allowBuilds` 说明。

### 环境变量

| 变量                         | 默认              | 说明                                                                              |
| ---------------------------- | ----------------- | --------------------------------------------------------------------------------- |
| `CODEARTS2API_HOME`          | `~/.codearts2api` | **本程序自己的状态目录**：账号池、凭据、网关 Key、管理密钥全在这里                |
| `PORT`                       | `8080`            | 本服务端口（管理界面 + RPC + 反代）                                               |
| `HOST`                       | `0.0.0.0`         | 监听地址                                                                          |
| `PROXY_GATEWAY`              | **开**            | 把 `/v1/*` 反代到插件网关；置 `0/false/off/no` 关闭（直连 `8326` 仍可用）         |
| `CODEARTS2API_ADMIN_KEY`     | 自动生成          | **管理后台访问密钥**（与网关 Key 是两把，见[安全边界](#安全边界)）                |
| `CODEARTS2API_ADMIN_AUTH`    | **开**            | 置 `0` **关闭**管理端鉴权（仅限本机；启动日志会显著告警）                         |
| `DSH_OPENAI_GATEWAY_PORT`    | `8326`            | 插件网关端口（只绑 `127.0.0.1`，见下）                                            |
| `DSH_OPENAI_GATEWAY_ENABLED` | `1`               | 置 `0/false/off/no` 则**强制停用**网关（面板开关会显示被 env 阻止，且无法再打开） |
| `DSH_OPENAI_GATEWAY_API_KEY` | 自动生成          | 网关 Bearer Key，优先于文件                                                       |
| `C2A_NETWORK_CONFIG`         | `<home>/network.yaml` | 渠道级网络与代理配置文件路径（主推挂卷到 `/data/network.yaml`）               |
| `C2A_PROXY_DEFAULT`          | 留空（直连）      | 全局默认代理（支持 `http`/`https`/`socks5`/`socks5h`/`direct`）                  |
| `C2A_PROXY_<CHANNEL>`        | 留空（继承默认）  | 覆盖指定支持渠道的代理（如 `C2A_PROXY_GEMINI=socks5://192.168.1.10:7897`）        |
| `C2A_PROXY_<CHANNEL>_ACCOUNT_<ID>` | 留空（继承渠道） | 覆盖指定账号的代理；目前按上游支持范围生效                                      |
| `C2A_NO_PROXY`               | 内置回环          | 额外直连例外（逗号分隔域名/后缀/IPv4 CIDR，内置回环始终生效）                     |
| `C2A_HTTP_CONNECT_TIMEOUT_MS` | `15000`          | 网络代理连接超时（毫秒）                                                          |
| `C2A_HTTP_TLS_TIMEOUT_MS`    | `15000`           | TLS 握手超时（毫秒）                                                              |
| `C2A_HTTP_KEEPALIVE_TIMEOUT_MS` | `30000`        | 连接池 keep-alive 超时（毫秒）                                                    |
| `C2A_HTTP_MAX_CONNECTIONS`   | `32`              | 每个代理连接池最大连接数                                                          |
| `CODEARTS2API_CREDITS_CACHE_TTL_MS` | `600000`    | 积分查询缓存 TTL（毫秒，默认 10 分钟）                                            |
| `CODEARTS2API_AUTO_DISABLE_502_ENABLED` | `1`      | 是否在连续 HTTP 502 后自动停用账号（`0/false/off/no` 关闭）                       |
| `CODEARTS2API_AUTO_DISABLE_502_THRESHOLD` | `1`    | 连续 502 次数阈值（1–10）                                                         |
| `LOG_LEVEL`                  | `info`            | `silent` / `error` / `info` / `debug`                                             |

### 状态目录

状态全放在自己的目录（默认 `~/.codearts2api`），**不读写** `~/.dsh`，可以与 DSH 共存。
账号池/凭据/网关 Key 分别使用 `jet-hub/state.json`、`.credentials.yaml`、`openai-gateway/api-key`；
Raccoon 代理池与积分缓存分别是 `raccoon-proxy-pool.json`、`credits-cache.json`。

### 从 DSH 或旧版本迁移账号

新版本用的是空目录，第一次跑看不到原有账号。两种搬法：

**方式 A：直接拷文件（推荐）** —— 存储格式与 DSH **完全一致**
（`jet-hub/state.json` + `.credentials.yaml`），直接拷两个文件即可：

```bash
mkdir -p ~/.codearts2api/jet-hub
cp ~/.dsh/jet-hub/state.json       ~/.codearts2api/jet-hub/state.json
cp ~/.dsh/.credentials.yaml        ~/.codearts2api/.credentials.yaml
chmod 600 ~/.codearts2api/.credentials.yaml      # 权限校验要求，否则启动即报错
```

> ⚠️ 别整目录拷：`~/.dsh` 里还有 DSH 自己的缓存与 records 段，只需上面两个文件。

**方式 B：走界面备份** —— `/admin` 的「备份」导出 → 目标实例「恢复」导入
（自包含 JSON，凭据一并带走）。导入模式的区别见[远程部署的登录隧道](#远程部署的登录隧道)。

> ⚠️ 无论哪种，**不要再让两个程序共用同一个目录**：它们对同一份状态各有假设，
> 互相覆盖时很难排查。

## 部署

### 本机直跑

```bash
pnpm run build && PORT=8080 CODEARTS2API_HOME=/var/lib/codearts2api node dist-server/index.js
```

一个端口同时提供 `/admin`（带登录页）与 `/v1/*`（反代默认已开）。首次启动会在日志里
打印一次管理密钥。

> 只想本机随便看看、不想每次输密钥：加 `CODEARTS2API_ADMIN_AUTH=0`。
> **绝不要**在公网可达的机器上这么设。

### Docker

```bash
docker build -t codearts2api .
docker run -d --name codearts2api \
  -p 8080:8080 \
  -v codearts2api-data:/data \
  codearts2api
```

`CODEARTS2API_HOME=/data` 已由镜像设好并声明为 `VOLUME`；**不挂卷则容器重建后账号会丢**。

> ✅ **管理接口自带鉴权**，`-p 8080:8080` 不会把后台暴露给公网。
> 首次启动自动生成管理密钥到 `/data/admin-key`，打开 `/admin` 用登录页进入即可，
> **不需要**配 nginx Basic Auth / OAuth / IP 白名单。详见[安全边界](#安全边界)。
> 仍需自行解决 TLS，否则密钥与对话内容在链路上是明文。

查看自动生成的管理密钥：

```bash
docker exec codearts2api cat /data/admin-key
```

> 想固定一把（比如写进密码管理器）就加 `-e CODEARTS2API_ADMIN_KEY=你的密钥`，
> 此后不再生成文件。⚠️ 别把它写进公开的 compose / 脚本里。

#### GHCR 预构建镜像

仓库启用 GitHub Actions 后，`Publish image` 工作流会发布 `linux/amd64` 与
`linux/arm64` 镜像到
[`ghcr.io/zhuweiyou/codearts2api`](https://github.com/zhuweiyou/codearts2api/pkgs/container/codearts2api)
（仓库路径自动转为小写，fork 无需改配置）。各标签、各架构的拉取命令也可以直接在
上面那个包页面的 **Installation** 标签页里复制。

```bash
# 拉取最新镜像（latest 始终跟随默认分支的最新一次成功发布）
docker pull ghcr.io/zhuweiyou/codearts2api:latest

docker run -d --name codearts2api \
  -p 8080:8080 \
  -v codearts2api-data:/data \
  ghcr.io/zhuweiyou/codearts2api:latest
```

| 触发方式                    | 镜像标签与行为                                               |
| --------------------------- | ------------------------------------------------------------ |
| 推送到默认分支 / Release    | 由 release-tag 在打 tag 后调用；发布 `latest`、`0.1.N`、`0.1` 与 `sha-<完整提交 SHA>`，全部指向同一个 digest |
| Pull request                | 仅构建 amd64 验证 Dockerfile，不登录 GHCR、不发布镜像         |
| Actions 页手动运行          | 构建所选 ref 的 `sha-<sha>` 镜像；只有 tag ref 的正式版本才生成版本 / minor 标签，`latest` 需勾选 `publish_latest` 且版本合法 |
| 自动升级依赖并成功推送      | 统一走 release-tag → publish-image；无更新或升级失败则跳过   |

> 手动运行 `workflow_dispatch` 时，要生成 `0.1.N` / `0.1` 标签，请把 `ref` 填成对应的 `v0.1.N` tag；从普通分支输入版本号只生成 `sha-...` 镜像。

发布使用内置 `GITHUB_TOKEN`，无需额外 Secret。首次发布后，如需匿名拉取，
在仓库的 **Packages → 镜像包 → Package settings** 中将可见性设为 **Public**。

#### `PROXY_GATEWAY` 默认开启

插件网关的监听地址在上游是**硬编码**的 `127.0.0.1`（`DEFAULT_GATEWAY_HOST` 不可经环境
变量修改 —— 那是上游刻意的安全边界，避免被误暴露成公网服务）。所以容器外**无法**直接
访问 `8326`。本服务因此**默认**把 `/v1/*` 透明转发到回环上的网关，对外只需暴露 8080。

需要关闭时设 `PROXY_GATEWAY=0`（网关照旧监听 8326，仍可直连）。

反代**不碰 `Authorization`**：客户端仍须带网关的 Bearer Key，鉴权判定权始终只在插件
网关一处，不存在两套鉴权。

### 反向代理（现在只为 TLS / 限流，不为鉴权）

```nginx
server {
  listen 443 ssl;
  server_name your-host;

  # 管理界面：**不需要**再加 Basic Auth —— 本服务自己有登录页
  location / {
    proxy_pass http://127.0.0.1:8080;
  }

  # OpenAI 兼容接口：流式，必须关闭缓冲
  location /v1/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_buffering off;          # 否则 SSE 被攒起来再吐，客户端会超时
    proxy_read_timeout 600s;
    proxy_set_header Connection '';
    proxy_http_version 1.1;
  }
}
```

> 反代挂在前面时，登录限速会按反代自己的地址统一计算（因为服务只认 TCP 对端地址），
> 粒度会变粗。

## 安全边界

1. **管理端数据/动作 API 受管理密钥保护**（`/admin/*/api`、`/api/jet-hub`、`/relay/*`；页面与静态资源公开，未登录时前端展示登录框）。它能看到并操作
   你的全部账号凭据，也会**明文回传网关 API Key** —— 所以密钥务必当作密码保管，
   不要写进公开的 compose 文件或截图。
   - 密钥在 `<CODEARTS2API_HOME>/admin-key`（`0600`）或 `CODEARTS2API_ADMIN_KEY`；
   - 浏览器侧用 **HttpOnly 会话 Cookie**（XSS 拿不到），令牌是派生值、不是明文密钥 ——
     拿到 Cookie 也推不回密钥；
   - 登录失败按来源 IP 限速（10 次 / 10 分钟）；
   - 想关闭登录（**仅限本机**）：`CODEARTS2API_ADMIN_AUTH=0`，启动日志会告警。
2. **网关密钥**以明文存在 `<CODEARTS2API_HOME>/openai-gateway/api-key`（`0600`）。
   文件被改坏时上游会**明确报错**而不是悄悄换一个 —— 因为静默换钥会让所有已配置的
   客户端同时 401。恢复办法：删掉该文件重启（会重建），或改用
   `DSH_OPENAI_GATEWAY_API_KEY` 环境变量。
   > 这把是**发给调用方**的，与上面的管理密钥刻意分开 —— 否则你把网关 Key 给朋友，
   > 朋友就同时拿到了后台权限。
3. **调用方 Key 只存哈希。** `<CODEARTS2API_HOME>/caller-keys.json` 里是 `sha256`，
   比对用常量时间；明文只在新建那次的响应里出现一次，之后任何接口都取不回来。
   这份文件**不是**密钥库 —— 就算泄漏也推不回任何一把可用的 Key（但能看出谁在用、
   能调什么模型，仍按敏感文件对待，默认 `0600`）。
4. **`/healthz` 刻意不含密钥**（只回开关、地址、模型数），可以安全地给监控用。
5. **TLS 不在本服务范围内**：鉴权解决「谁能进」，不解决「链路上谁看得见」。
   公网部署请让反代终结 TLS，或用 Cloudflare Tunnel / Tailscale 这类隧道。

## 常见问题

### 远程部署的登录隧道

上游所有**回调式**登录（CodeArts / LobsterAI / TRAE / Loomy / Raccoon）都硬编码绑
`127.0.0.1`、端口随机且 ≥10000。所以在**远程服务器**上部署时，浏览器授权后的回调打到
的是**你本机**、不是服务器 —— 服务器会一直等不到回调。

**工作流**：① `/admin` 点「+ 新建账号」，从返回的 `loginUrl` 读出端口（形如
`...:19283/...`）；② **在本机**建隧道
`ssh -L 19283:127.0.0.1:19283 user@your-server`；③ 打开那个 `loginUrl` 完成授权。

也可以用顶栏的 **「回调修复」**：把浏览器里报「无法访问」的那条完整回调地址粘进去，
由服务器在本机重放一次，适合不方便开 SSH 隧道的情况。

**无需隧道**的渠道：`qoder` / `qodercn` / `cline`（设备码轮询）、`opencode`
（可直接粘贴 `sk-` key）、`astudio`（导入本机桌面端会话，见下）。

#### AStudio 的特殊之处：登录靠**导入本机会话**，不是 OAuth

`astudio`（讯飞 astronautStudio 桌面端）的登录是**微信扫码**，且授权页与回调都在
**它自己的 Electron 客户端**里，第三方无从走完 —— 所以上游不造 PKCE，而是
**读本机桌面端已经登录好的会话文件**：

```
%LOCALAPPDATA%\Programs\AStudio Data\userdata\astron-session.json
```

⇒ 两个必然结论：

1. **必须先在本机装 AStudio 桌面端并扫码登录过一次**，否则 `/admin` 里没有东西可导入。
2. **远程服务器部署时这条天然不通** —— 服务器上没有那个文件。用界面上的
   「+ 新建账号 → AStudio → 打开认证页」再自己把会话内容贴进去，或者用
   `DSH_ASTUDIO_SESSION_FILE=<路径>` 指到一份拷过去的会话文件。

**更省事的替代方案**：在本地登录好，再用 `/admin` 的「备份」导出 → 在服务器「恢复」导入。
导入有两种模式：

| 模式                 | 行为                                                 | 适用                     |
| -------------------- | ---------------------------------------------------- | ------------------------ |
| **整体还原**（默认） | 用备份内容**覆盖**整个账号池与模型黑名单             | 「恢复」按钮、整机迁移   |
| **单独导入**         | **只追加**账号，已存在的跳过，**不碰**黑名单与锁定表 | 从别人的备份里挑一个账号 |

> ⚠️ **「整体还原」会覆盖现有状态**：若备份里没有 OpenCode 匿名通道条目，导入后它会消失、
> `/v1/models` 随之变空。**重启一次即可恢复**（插件启动时会自动补一条）。只想加账号、
> 不想动现有配置时请选**「单独导入」**。

### 出不去墙外服务（Gemini / 出口代理）

`gemini`（Gemini Code Assist）是本项目里需要过墙访问 Google 的核心渠道：授权登录
（`accounts.google.com`）、OAuth 换取/刷新 token（`oauth2.googleapis.com`）、用户信息
（`www.googleapis.com`）与 Cloud Code 配额/项目/推理端点（`daily-cloudcode-pa*.googleapis.com`）
全部在境外。

**根因与隔离原则**：Node 插件内建的 `undici` 默认不读系统代理，容器内直连通常报
`UND_ERR_CONNECT_TIMEOUT` / `fetch failed`。同时**严禁在容器中使用全局 `HTTP_PROXY` /
`HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` / `NODE_USE_ENV_PROXY`**，否则会把国内渠道（如 `codearts`、`doubao`）一并拖入代理链路。
插件与宿主采用按 `(channel, accountId)` 维度隔离的独立 HTTP 连接池架构：

1. **三级继承与默认值（无同类账号借用兜底）**：**账号级** > **渠道级** > **全局级**。
   - 全局级默认为空（直连）；渠道级与账号级默认留空并向上继承，全空时直连；
   - 不再从池内其它已登录账号借用代理；首个海外账号在面板配好全局或渠道级代理即可直接完成登录。
2. **三态语义与面板热更新**：支持在 `/admin` 面板进行全局级（渠道管理 → 设置 → 网络与代理，含影响面确认「保存（仅应用到未配置项）」与「保存并覆盖全部配置」）、渠道级（页头「渠道代理」，含「测试当前连接」与草稿「测试连接」）和账号级（账号卡片「代理」）可视化配置；修改后立即热生效（运行期换池通过 `close()` 等待在途流与长连接 SSE 自然排空，仅宿主卸载或临时探测保留超时兜底 `destroy()`），且优先级高于 `network.yaml` 与环境变量：
   - 填写合法代理 URL（`http://` / `https://` / `socks5://` / `socks5h://`，支持 `user:pass@`）：走该代理；
   - 填写 `direct`：强制直连，忽略上一级配置；
   - 留空 / 清除覆盖：回到继承上一级默认（总览页有提示条，`/settings` 自动跳转至 `/channels?openSettings=network`）。
3. **支持渠道边界**：本期支持独立连接池与三级代理的渠道仅限于
   `gemini`、`opencode`、`minimaxintl`、`qoder`、`monkeycodeintl`、`workbuddy`、
   `agnescodeintl`、`todayintl`、`magicrewintl` 共 9 个海外渠道（侧栏与账号卡实时标注当前模式及层级徽标）。其中账号级面板「代理」按钮目前仅覆盖 `gemini`、`opencode`、`qoder`、`minimaxintl` 4 个渠道，其余支持渠道可通过 `network.yaml` / `C2A_PROXY_<CH>_ACCOUNT_<ID>` 配置。国内渠道
   （`codearts`、`doubao`、`qodercn`、`monkeycode`、`minimax`、`buddy`、
   `agnescode`、`today`、`magicrew` 等）及未改造冷门渠道（如 `cline`、`trae`、`loomy` 等）
   **保持固定直连且不继承全局代理**，若在配置中填写会打印明确 `WARN` 日志并忽略。
4. **Docker 容器内配置代理注意事项（重点排查清单）**：
   - **避开容器 `127.0.0.1` 回环陷阱**：bridge 模式下容器内的 `127.0.0.1` / `localhost` 指向容器自身而非宿主机。请填 Docker 网桥宿主机网关（如 `http://172.17.0.1:7890`）、在 Compose 配 `extra_hosts: ["host.docker.internal:host-gateway"]` 后填 `http://host.docker.internal:7890`，或局域网旁路由/代理机 IP；
   - **代理客户端与防火墙放行**：Clash / v2rayN 等须开启「允许局域网连接（`allow-lan: true`）」，宿主机防火墙须放行 Docker 网段对代理端口的访问；若 NAS 主机（如群晖启用 Open vSwitch）下容器直访宿主机 LAN IP 丢包，改填 Docker 网桥网关（如 `172.17.0.1`）即可绕过；
   - **生效时机差异**：管理面板保存即刻热生效；`/data/network.yaml` 改动需 `docker compose restart`；Compose 环境变量（`C2A_*`）改动必须 `docker compose up -d` 重建容器才会重新载入；
   - **协议与端口建议**：Clash / mihomo 优先使用混合端口（Mixed Port），SOCKS5 代理优先用 `socks5h://`（远端 DNS 解析，防容器 DNS 污染），配好后直接在面板点「测试连接」验证。
5. **启动期加载与内置例外**：`/data/network.yaml`（可用 `C2A_NETWORK_CONFIG` 覆盖）与 `C2A_*` 环境变量在进程启动时仅做语法/URL/CIDR/整数范围 fail-fast 校验（错误日志自动脱敏），**不做启动期连通性探测**避免代理晚启动导致容器循环重启。`127.0.0.1`、`localhost`、`::1` 始终内置直连；可通过 `defaults.noProxy` / `C2A_NO_PROXY` 追加内网 CIDR 或域名后缀；部署后可通过 `POST /api/jet-hub` 调用 `network.settings.*` 或 `network.probeExit`（探测目标固定为 `https://api.ipify.org?format=json`，禁止外部传入 `probeUrl`）分别验证代理出口与直连出口 IP。
6. **MonkeyCode（`monkeycode` / `monkeycodeintl`）迁移说明**：旧版曾读取进程级 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`；现已彻底移除对该组全局变量的读取，且国内版 `monkeycode` 固定保持直连。原本依赖它们为国际版 MonkeyCode 配代理的部署请迁移至管理面板、`/data/network.yaml` 的 `channels.monkeycodeintl.proxy` 或 `C2A_PROXY_MONKEYCODEINTL`（及 `C2A_NO_PROXY`）。
### 图片输入

- 只接受 **base64 内联的 `data:` URL**；外部 http(s) 链接**明确拒绝**（上游刻意的 SSRF
  防护，报 `unsupported_content`；设计取舍与将来方案见
  [设计决策：外部图片 URL 为什么被拒](#设计决策外部图片-url-为什么被拒)）。
- 媒体类型按**字节硬校验**：声明 `image/jpeg` 而内容是 png 会被拒。
- 图片落 `<CODEARTS2API_HOME>/attachments/`，**内容寻址**（文件名 = sha256），重复发只存一份。
- 沿用官方限制：单张 ≤ 20MB、单条消息 ≤ 20 张 / 200MB、边长 ≤ 8192，支持
  `png` / `jpeg` / `webp` / `gif`。

发图**必须选声明了图片能力的模型**（`GET /v1/models` 的 `input` 含 `image`，例如
`opencode/mimo-v2.6-flash-free`）；用不支持的模型发图会被上游拒，与网关无关。

### 已知边界

- **网关关闭后**：`/v1/*` 会回 `502 gateway_unreachable` 并提示去 `/admin` 检查，
  而不是挂起或回 HTML 错误页。
- **`DSH_OPENAI_GATEWAY_ENABLED=0` 时**面板开关会被禁用并提示「已被环境变量停用」
  —— 这是上游的优先级设计（env > 面板），不是开关坏了。
- **端口冲突**（8326 被占用）：网关只记日志、跳过启动，不影响 `/admin`。

## 开发

### 测试与规范

代码风格统一由 **vp（Oxfmt + Oxlint）** 管理；类型检查用 `pnpm run typecheck`，配置在 `vite.config.ts` 的 `fmt`/`lint`/`test` 段：

- `vp fmt`：双引号 / 无分号 / 120 宽；忽略 `dist/`、`node_modules/`、以及文档/配置/脚本（`*.md/*.yml/*.json/.github/docs/scripts`）。
- `vp lint`：Oxlint；忽略 `dist/`、`node_modules/`。
- `vp test`：Vitest（`tests/**/*.test.{ts,tsx}`；全局 `environment: node`，组件测试文件内用 `// @vitest-environment jsdom`）；`hookTimeout`/`testTimeout` = 30s。
- `vp check`：格式 + lint（Oxlint，非类型感知）；**类型检查**单独用 `pnpm run typecheck`（`tsc -p tsconfig.json --noEmit`，覆盖 web）。
- 前端源码全 `.ts/.tsx`；组件样式为 `*.module.less`（`styles.驼峰` + `clsx`），全局壳在 `App.less`（前缀 `c2a-`）。
- 组件/交互测试用 `// @vitest-environment jsdom`（全局 `test.environment` 仍是 `node`）；测试期依赖（jsdom、@testing-library 等）只在 devDependencies。
- 类型检查：web 用 `pnpm run typecheck`（tsc）；**后端由 `pnpm run build:server`（tsc）覆盖**。

> ⚠️ 前端产物 `dist/` 由 `vp build` 生成、被 `.gitignore` 排除，**不要**提交。

### 测试覆盖

宿主装配（provider 路由注册与双向比对、端点挂载）、`/admin` 真实渲染、账号增删改查、
备份往返、网关启停（含端口真实释放）、模型 / 供应商开关、`/v1/*` 反代（含鉴权不被绕过、
网关不可达时的错误信封）、SSE 流式、状态目录隔离（不污染 `~/.dsh`）、凭据可读性、
关闭后无残留文件监听、**图片输入**（附件服务装配、落盘往返与内容寻址、mime 硬校验、
外部链接被拒、坏图报可读错）。
**前端 UI（jsdom + @testing-library）**：OAuth 中继改写（window.open / anchor href / `.dim-jh-loginLink` 文本 /
addedNode / characterData / 端口越界 / 幂等）、「回调修复」交互（loopback 提交、relay→loopback 还原、
越界端口禁用、Esc 关闭、busy 时 Esc 不关）、日期下拉外部点击关闭、「查询」不吞点击、FormModal（Esc / 遮罩 / 首焦）、
SecretModal（Esc 不关且 onClose 不被调用）、主题与调用方偏好的 localStorage 读写（旧 c2 key 不再迁移）；以及 callers/overview 格式化纯逻辑测试；
Raccoon 代理池/代理传输、积分缓存、HTTP 502 自动禁用；`caller-gate.test.ts` 覆盖用量日志耗时从请求进入时算起。

### 设计决策：外部图片 URL 为什么被拒

**现状：拒绝**（`unsupported_content`）。这是**上游硬编码**的行为，本项目无法通过配置
打开 —— 见 `dsh-providers-hub/src/openai-gateway/images.ts`：

```ts
if (typeof url === "string" && !url.trim().startsWith("data:")) {
  throw new Error("网关暂不支持 http(s) 图片链接：出于安全考虑（避免 SSRF），" + "只接受 base64 内联的 data URL 图片。")
}
```

**为什么先不改（2026-10-03 的决定）**

- 大多数客户端拖图进对话框时**本来就转 base64**，URL 形态并不常见 —— 先观察。
- 让网关去下载外部 URL 是一个真实的 **SSRF** 面（能打环回、内网服务、云元数据端点
  `169.254.169.254`），且**响应内容会被模型看到** —— 等于把内网返回泄露给模型 / 日志。
- 本项目是**自用网关**，风险比上游设想的小；但风险取决于**部署形态**（是否被反代到公网、
  同机是否跑着别的内部服务），而不是「自用」这个词本身。

**将来若要支持（方案 B）**：在本项目的 `/v1/*` 反代层拦一道
（`src/modules/gateway/gateway.controller.ts` 的 `proxyToGateway`）—— 检测 http(s) `image_url` → 下载 → 转 base64
data URL → 重写请求体再转发，**不改上游**。必须带的防护：

| 防护                                                                                  | 原因                    |
| ------------------------------------------------------------------------------------- | ----------------------- |
| 只允许 `https`                                                                        | 明文传输 + 降级攻击     |
| 解析 DNS 后拒绝私有 / 保留地址（`10.` / `192.168.` / `127.` / `169.254.` / `::1` 等） | SSRF 的核心防线         |
| 每次重定向都重新校验                                                                  | 否则一个 302 就绕到内网 |
| 超时 + 大小上限（≤20MB，与附件一致）                                                  | 防止挂死与内存打爆      |
| 环境变量开关（默认**关**）+ 文档写明风险                                              | SSRF 风险属运维决策     |

环境变量建议：`ALLOW_IMAGE_URL=1`（默认关，打开后 `/healthz` 回显该状态），
另可加 `ALLOW_IMAGE_URL_HOSTS=` 只放行受信任图床。

## 变更记录与发版

历次变更记录在 [GitHub Releases](https://github.com/zhuweiyou/codearts2api/releases)
（不再维护 `CHANGELOG.md`）。本节说明发版方式、与上游的耦合面，以及升级流程。

「上游升级」记录的是 [`dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub)
依赖的更新。本项目的核心特色是**薄胶水** —— 上游改业务逻辑时我们通常 **0 行代码改动**，
每次自动升级即是一次验证。

### 自动发版（每次进 main 就发一个小版本）

工作流：`.github/workflows/release-tag.yml`。**每次 `main` 有新提交**（直接 push、PR 合并后的 push，
或自动同步上游）都会：

> 只修改 `**/*.md` 或 `.github/**` 的提交不会触发 `release-tag`，因此不会创建 tag、Release 或镜像；
> 下一次代码 / 构建相关变更会按正常版本号发布。

1. 先跑测试门禁（`vp lint` / `typecheck` / `build:web` / `vp test`）—— **绿了才继续**；
2. 计算下一个版本号 `v0.1.<N+1>`（现有最大 `v0.1.N` 加一；首版 `v0.1.1`），给该提交打 tag 并创建 GitHub Release；
3. 在同一个 workflow 内调用 `publish-image.yml`，用 tag 推导出的版本构建双架构镜像；`latest` / `:0.1.N` / `:0.1` / `sha-...` 指向同一个 digest；
4. 自动同步上游（`upgrade-upstream.yml`）通过 `workflow_call` 走同一条发布链。

> ⚠️ 推 tag 使用仓库 Secret **`RELEASE_PAT`**（PAT）以保证独立写权限；镜像发布不再依赖 tag push 触发，
> 而是由 `release-tag.yml` 的 `publish` job 直接调用 `publish-image.yml`。
>
> 想补充某次发布的说明，直接到 GitHub 编辑那条 Release 的正文即可。

### 升级时需要改多少代码

我们与上游的**代码**耦合只有一处：

```js
import * as plugin from "dsh-providers-hub" // src/host/host.ts 唯一的一行
```

其余全靠 cordis 的注入机制与 HTTP 转发。因此上游常见的改动类型（新增渠道、修协议、
改额度逻辑、加模型、改 UI 布局）**都不需要动本仓库**：

| 上游改了什么                      | 我们要改                          | 为什么                                                    |
| --------------------------------- | --------------------------------- | --------------------------------------------------------- |
| 新增一个渠道（provider）          | **0 行**                          | 我们不含任何渠道名单，界面与 `provider.status` 都是动态的 |
| 改某个渠道的协议/登录             | **0 行**                          | 逻辑全在上游                                              |
| 改界面布局 / 样式                 | **0 行**（只需 `pnpm run build`） | 界面是上游产物的原样复用                                  |
| 改网关行为（/v1/\*）              | **0 行**                          | 网关是上游的，我们只转发                                  |
| 加 RPC 方法                       | **0 行**                          | 我们的转发是通用透传，不枚举方法                          |
| **改管理端点路径**                | 1 个常量                          | `src/core/upstream.ts`                                         |
| **改 RPC 信封 / 线协议**          | 1 个函数                          | `src/core/upstream.ts` 的 `rpcEnvelope()`                      |
| **改客户端 loader 形态**          | 可能 1~2 处                       | `web/index.html` + `web/api/upstream.tsx`                     |
| **改 slot 名 `settings.section`** | 1 个常量                          | `src/core/upstream.ts`                                         |
| **改插件 `inject` 列表**          | `src/host/host.ts` 的 provide          | 少了服务插件会永久 pending                                |

### 自动升级（GitHub Actions）

工作流：`.github/workflows/upgrade-upstream.yml`。

| 项       | 值                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------- |
| 定时     | 每天 **北京时间 08:08**（cron 写的是 `8 0 * * *` —— GitHub 用 UTC 且按小时错开）                                |
| 手动触发 | Actions 页 → 该工作流 → **Run workflow**                                                                        |
| 提交身份 | `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`（标准 GitHub Actions 机器人身份） |
| 产物     | `package.json` / `pnpm-lock.yaml` 的上游 hash 变更（并自动发一个小版本，见上一节）                            |
| 失败     | 步骤非零退出 ⇒ 工作流变红 ⇒ **GitHub 发失败通知邮件**；失败原因还会写进 Actions 的 Summary                      |

> ⚠️ **失败通知要自己开**：GitHub 默认只给「订阅了通知」的人发邮件。若没收到，
> 在仓库的 **Settings → Notifications** 里把 Actions 的邮件打开，或在
> **Settings → Actions → General → Notifications** 里添加自己的邮箱。
>
> 失败时不必担心仓库被改坏 —— 脚本的每一步要么不落地，要么落地了就是对的：
> 依赖装不上会**回滚** `package.json` 与 `pnpm-lock.yaml`；测试不过就**不提交**。

**为什么定时任务不会误伤仓库**：上游没更新时脚本**直接退出**，工作区一个字节都不动，
推送步骤也会检测到「没有改动」而跳过。

### 升级流程

> ⚠️ **本仓库已把上游升级脚本化**：日常升级由
> [`scripts/upgrade-upstream.mjs`](scripts/upgrade-upstream.mjs) 完成，
> GitHub Actions 每天北京时间 **08:08** 自动跑一次（也可在 Actions 页手动触发）。
> 下面这一节保留**手工流程**，用于「脚本跑挂了要人工兜底」或「想手动看每一步」。
>
> ```bash
> node scripts/upgrade-upstream.mjs            # 查上游 → 有更新才继续 → 安装 → 构建 → 测试 → 提交
> node scripts/upgrade-upstream.mjs --dry-run  # 只查不装，看上游有没有新 commit
> ```

脚本的行为：上游 hash **没变就直接跳过**（不装、不构建、不改文件、不提交）；变了就
跑完整条链路，并把上游这一段的 commit 标题写进自动升级 commit 的 message body
（只取标题，不取正文），然后 `git commit`。任何一步失败都会**非零退出**并留下详细日志 ——
GitHub Actions 因此会发失败通知邮件。

自动升级跑完后，**测试不需要改**：provider 名单的断言是「期望 ⊆ 实际」
（**只防删、不防增**），渠道总数与渠道文案都**不写死**。上游新增渠道时，
本仓库的测试与文档**零改动**（这正是当初把它们改成单向断言的原因）。

| 脚本步骤                               | 失败时说明                                                         | 怎么办                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `pnpm install`                         | 上游拉取或编译出错                                                 | 看日志（早期 commit 才可能遇到 pnpm 新包冷却期）                                            |
| `pnpm install`（ERESOLVE / peer 冲突） | DSH 基础包**新旧混装**：某包没在根依赖钉住，被装成与其它不同的版本 | 把没钉的基础包补进 `dependencies` 并钉到**与其它基础包同一版本**（见[依赖划分](#依赖划分)） |
| `DSH 基础包整族同版本` 自检            | 装了两套不同版本（版本不一致）                                     | 同上；修完 `rm -rf node_modules pnpm-lock.yaml && pnpm install`                             |
| `pnpm-lock.yaml` 核对                  | lock 未更新到新 commit                                             | 脚本会自动回滚，重跑 `pnpm install --no-frozen-lockfile`                                    |
| `pnpm run build`                       | 上游产物形态变了（`./client` 导出路径不同）                        | 对照[升级时需要改多少代码](#升级时需要改多少代码) 的契约表                                  |
| `pnpm test`                            | 上游改了契约（端点路径 / 删了渠道 / 新外部依赖）                   | 按报错改 `src/core/upstream.ts` 的常量或 `web/api/upstream.tsx` 的 shim                                 |
| `pnpm run lint` / `format`             | 本仓库代码风格问题                                                 | `pnpm run format` 修                                                                        |
| `git commit`                           | 权限或并发冲突                                                     | 看 Actions 日志                                                                             |

**回滚**：自动升级的 commit 是**一个** commit（依赖变更都在里面），
`git revert <那个 commit>` 即可整体回退；也可以照下面的手工流程装回旧 commit。

### 手工流程（脚本跑挂了要人工兜底时用）

**1. 查上游最新 commit**

```bash
git ls-remote https://github.com/iJetLi/dsh-providers-hub.git refs/heads/master
# 输出形如：<40 位 commit hash>  refs/heads/master
```

> ⚠️ 上游默认分支叫 **`master`**（这仓库没有 `main`）。写错分支名时 `git ls-remote`
> 会**成功但输出空**，升级脚本于是报「上游 ls-remote 没有返回 … 分支」。

本地有 clone 的话，也可以 `git fetch origin` 后
`git log --oneline <当前锁的commit>..origin/master` 看这次改了什么。

**2. 更新依赖（⚠️ 别只改 package.json）**

```bash
NEW=<第 1 步拿到的 commit>
# 先把 pnpm-workspace.yaml 里 allowBuilds 的 dsh-providers-hub URL 换成新 commit，
# 再安装；否则新 commit 的 prepare 会被 pnpm 的构建白名单拦下。
pnpm add "dsh-providers-hub@github:iJetLi/dsh-providers-hub#$NEW"
```

> ⚠️ 用 `pnpm add <包名@spec>`（不是 `pnpm install <spec>`，后者不接受包参数）。
> pnpm 会遵循上游自带的 pnpm-lock 编译其 `prepare`，装回正确的基础包版本。
> 升级后核对：`grep -c "$NEW" pnpm-lock.yaml`（应 > 0），并确认 `node_modules/dsh-providers-hub/lib` 已生成。
>
> ⚠️ pnpm 11 有「新包冷却期」，刚发布的基础包可能被拒；安装前置
> `PNPM_CONFIG_MINIMUM_RELEASE_AGE=0`（升级脚本与 CI 已自动带上）。

**3. 重建前端产物（必做）** —— 界面的 JS 是上游产物的拷贝，不重建就还是旧界面：

```bash
pnpm run build
```

**4. 测试与规范**

```bash
pnpm test              # 行为测试
pnpm run lint          # 上游若改了产物形态，这里能发现我们的代码跟不上了
pnpm run format:check  # 确认代码风格一致
```

按失败信息处理：

| 失败的是                                               | 说明                     | 怎么办                                                    |
| ------------------------------------------------------ | ------------------------ | --------------------------------------------------------- |
| `host.test.ts` 的「provider 不见了」                  | 上游**删除/改名**了渠道  | 按报错给出的实际列表更新 `EXPECTED_PROVIDERS`（只改测试） |
| 前端测试报「只请求我们 shim 能提供的模块」 | 上游引入**新的外部依赖** | 在 `web/api/upstream.tsx` 的 `captured.factory()` 里补上该模块   |
| `home-isolation.test.ts`                              | 存储格式/隔离被改坏      | 看具体断言，通常与 `src/core/home.ts` 或凭据服务有关           |
| `format:check` 报**已有文件**（不是本次改的）          | 工作区行尾漂移           | 见下方「行尾」；**不要**用 `format` 去「修」代码          |
| 其它                                                   | 契约漂移                 | 对照 `src/core/upstream.ts` 顶部契约表                         |

> ⚠️ **行尾陷阱**：Git `core.autocrlf=true` 时工作区会被检成 CRLF，而 vp fmt（Oxfmt）默认 LF
> ⇒ 一批**本来没动过**的文件也会报格式错误（`vp fmt` 还会把它们整份重写）。先确认是不是这个原因：
>
> ```powershell
> git ls-files --eol | Select-String 'w/crlf'
> ```
>
> 有输出就是行尾问题，把这些文件转回 LF 即可，**不要**去改内容。

**5. 启动确认契约（关键一步）**

```bash
pnpm start
```

启动日志里必须有这一行：

```
[codearts2api] 上游契约核对通过：/api/jet-hub, /api/jet-hub/captcha-carrier
```

**没有这行、或直接抛错**，就说明上游改了端点路径或装配方式 —— 错误信息会告诉你去
`src/core/upstream.ts` 改哪个常量。

**6. 真机点一下（建议）** —— 打开 `/admin`，确认：左侧导航里各个渠道都在、账号列表能读出
source、页头「网关」开关能开关。

**回滚**

```bash
pnpm add "dsh-providers-hub@github:iJetLi/dsh-providers-hub#<旧commit>"
pnpm run build && pnpm test
```

> 💡 升级只改 `package.json` / `pnpm-lock.yaml` / `dist/`（前端产物）。
> **账号数据在 `~/.codearts2api`，与升级无关**。想稳妥可以升级前在 `/admin` 里导出一份备份。

查当前锁定版本：

```bash
node -e "console.log(require('./package.json').dependencies['dsh-providers-hub'])"
```

## 依赖划分（前端全部打进 dist）

前端相关依赖一律放 **devDependencies**：它们只在**构建期**使用，`vp build` 会把
`react / react-dom / react-router-dom / clsx / zustand / dayjs` 等**内联进 `dist/`**，
Node 进程运行期只读取 `dist/` 静态产物，**不会 `require`** 这些包。

- **devDependencies（构建/测试期）**：`react` `react-dom` `react-router-dom` `clsx` `zustand` `dayjs`
  `vite-plus` `@vitejs/plugin-react` `less` `typescript` `@types/react(-dom)` `@types/node`
  `jsdom` `@testing-library/react` `@testing-library/dom`。
- **dependencies（运行期，Node 真正 import）**：`express`（HTTP）、`@deepseek-ai/*`、`dsh-providers-hub`。

判定标准：`src/**` 里 `import` 的 → dependencies；只在 `web/**` 被 Vite 打进产物、或仅构建/测试用的 → devDependencies。

> ✅ **运行期不再依赖 `vite-plus`**：后端由 `pnpm run build:server`（`tsc`）编译到 `dist-server/`，
> 生产用 `node dist-server/index.js` 运行（只需 `dependencies`）。`vite-plus/register` 仅用于 `pnpm dev`。
> 因此生产镜像可 `pnpm install --prod`（前提：在含 devDependencies 的环境先完成 `pnpm run build`）。
