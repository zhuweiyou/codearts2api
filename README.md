# codearts2api

把 [`dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) 的
**Jet Hub 多渠道账号管理**与**本机 OpenAI 网关**搬到独立后端运行，**不依赖 DSH 宿主**，
面向自建服务与容器部署。

它不 fork 上游代码，而是直接把上游的插件装载起来 —— 所以**渠道、模型、协议、界面
都跟着上游走**，本项目自己只负责鉴权、状态隔离与对外接口。

<img width="1277" height="919" alt="总览界面" src="https://github.com/user-attachments/assets/b3fc1739-37b5-43b1-a927-78c4b706fec7" />

<img width="1920" height="1031" alt="Jet Hub 管理界面（上游设置页原样复用）" src="https://github.com/user-attachments/assets/0fc7e323-2830-49e0-898f-88e28c631a71" />

## 使用方法

### Docker 部署

推荐用镜像跑。`CODEARTS2API_HOME=/data` 已由镜像设好并声明为 `VOLUME`，**不挂卷则容器
重建后账号会丢**。

```bash
docker pull ghcr.io/zhuweiyou/codearts2api:latest
docker run -d --name codearts2api \
  -p 8080:8080 \
  -v codearts2api-data:/data \
  ghcr.io/zhuweiyou/codearts2api:latest
```

也可以在仓库根目录自行构建：`docker build -t codearts2api .`，再把上面的镜像名换成
`codearts2api` 运行。

首次启动会在 `/data/admin-key` 生成管理密钥，用它登录后台：

```bash
docker exec codearts2api cat /data/admin-key
```

打开 `http://<主机>:8080/admin` 进入。管理接口自带鉴权，`-p 8080:8080` 不会把后台直接
暴露给公网；公网部署仍需自行终结 TLS（见 [`AGENTS.md`](AGENTS.md)）。

### 容器里跑浏览器链路（豆包扫码登录 / 每日签到 / zcode captcha）

官方镜像**不含浏览器**（只为网关用法优化体积与冷启动），所以依赖浏览器产出的渠道
（豆包扫码登录、豆包签到、zcode captcha、百智云 / magicrew / marvis / monkeycode 网页
登录）在默认镜像里**必然失败**。这不是配置问题，是三条环境事实叠加：

1. 镜像里没有 chromium ⇒ 上游报「未找到 Chromium」；
2. 镜像默认以 **root** 运行 ⇒ 即使装上 chromium，它也会以
   `Running as root without --no-sandbox is not supported` 立刻退出；
3. 豆包登录是 **headful**（页面上弹二维码）⇒ 容器里没有 X server，
   报 `Missing X server or $DISPLAY`；另外 Docker 默认 `/dev/shm` 只有 64MB，
   渲染进程会崩 tab。

为此仓库提供一份**可选的浏览器镜像** `Dockerfile.browser`，在官方镜像上补
chromium + 中文字体 + Xvfb，并用一个包装器按运行时判据补
`--no-sandbox` / `--disable-dev-shm-usage`：

```bash
# 从官方镜像派生（会拉 ghcr.io/zhuweiyou/codearts2api:latest）
docker build -f Dockerfile.browser -t codearts2api:browser .

# 也可以在本地构建的基础镜像上派生
# docker build -f Dockerfile.browser --build-arg BASE=codearts2api -t codearts2api:browser .

docker run -d --name codearts2api \
  -p 8080:8080 -p 5900:5900 \
  -v codearts2api-data:/data \
  -e C2A_VNC=1 \
  codearts2api:browser
```

`-e C2A_VNC=1` 会在 5900 起一个 x11vnc，用任意 VNC 客户端连上去**就能看见那个登录
窗口**（点「+ 新建账号」后弹出的豆包二维码在虚拟屏上）。不设这个变量时窗口仍然存在
（在 Xvfb 里），只是看不到。

⚠️ **安全**：x11vnc 这里不设密码，只适用于可信内网。暴露到公网请自行加
`-rfbauth`，或把端口藏在反向代理 + 鉴权后面。

⚠️ **代价**：浏览器版镜像大约多 300MB；每个账号的浏览器进程约 200–400MB 内存，
豆包签到按账号串行执行（不会并发起 N 个）。

### 本机直跑

**要求**：Node.js `^22.19.0 || ^24.11.0 || >=26.0.0`（建议 24 LTS ≥24.11），包管理器用 **pnpm 11**
（`corepack enable` 即可；项目已含 `pnpm-lock.yaml`）。

```bash
pnpm install
pnpm run build   # 前端(dist/) + 后端(dist-server/) 一起构建
pnpm start       # 运行后端编译产物 dist-server/index.js
```

启动后打开 <http://127.0.0.1:8080/admin>。首次启动会在日志里打印一次管理密钥
（默认状态目录 `~/.codearts2api`，可用 `CODEARTS2API_HOME` 指定），用它在登录页进入后台。

### 网络与代理（三级代理：账号 > 渠道 > 全局）

针对 NAS Docker 等容器部署场景，本服务支持**按全局 / 渠道 / 账号三级配置并隔离连接池**：可以让 `gemini` 等境外渠道的登录授权、OAuth 换取/刷新 token、配额查询与模型推理全链路走代理，同时让 `codearts`、`doubao` 等国内渠道保持固定直连、互不干扰。服务**严禁也不读取**容器级 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` / `NODE_USE_ENV_PROXY`。

- **三级继承与默认值**：`账号级 > 渠道级 > 全局级`。全局级默认为空（即默认直连）；渠道级与账号级默认留空并跟随上级配置，全空时直连；任意一级填 `direct`（不区分大小写）可强制直连并忽略上级配置。
- **推荐方式一：在 `/admin` 管理面板可视化配置（改完即时生效，无需重启，且优先于文件/环境变量）**：
  - **全局级（渠道管理 → 设置 → 网络与代理）**：填写全局代理 URL 与 `noProxy` 直连例外，支持「设为直连」「清空」与「测试连接」；保存时弹出影响面确认弹窗，提供 **「保存（仅应用到未配置项）」**（保留渠道/账号独立覆盖）与 **「保存并覆盖全部配置」**（原子覆盖面板、文件及环境变量层的渠道与账号覆盖并统一跟随本次全局设置）。
  - **渠道级（海外渠道页头「渠道代理」）**：支持本地端口预设 / HTTP(S) / SOCKS5，「测试当前连接」（未编辑时实测当前生效链路）与草稿「测试连接」、「强制直连」和「清除渠道覆盖」。
  - **账号级（账号卡片「代理」按钮）**：按账号单独覆盖出口或强制直连，修改后立即热更新（旧连接池等待在途请求/SSE 流自然排空并关闭，仅在宿主关闭/销毁或临时探测时设有限兜底超时）。
  - **状态与层级徽标**：总览页顶部会在启用全局代理时提示当前全局代理状态并可一键跳转至设置弹窗（直接访问 `/settings` 也会自动跳转到 `/channels?openSettings=network`）；渠道管理侧栏标签与账号卡片会实时标注当前代理连接模式及层级（`全局` / `渠道` / `直连`、`账号代理` / `渠道代理` / `全局代理` 等）。
- **方式二：挂载 `/data/network.yaml`（修改后执行 `docker compose restart` 生效）**：

```yaml
defaults:
  noProxy:
    - 127.0.0.1
    - localhost
    - 192.168.0.0/16
    - 10.0.0.0/8
    - .lan
  connectTimeoutMs: 15000
  tlsHandshakeTimeoutMs: 15000
  keepAliveTimeoutMs: 30000
  maxConnections: 32

channels:
  gemini:
    proxy: http://172.17.0.1:7890   # 支持 http / https / socks5 / socks5h
  workbuddy:
    proxy: http://172.16.0.10:7897  # 按需为海外渠道单独指定代理
  # codearts / doubao / qodercn / monkeycode / minimax 等国内渠道固定直连，误配会在启动时打印 WARN 并忽略
```

- **方式三：环境变量配置**（`C2A_NETWORK_CONFIG`、`C2A_PROXY_DEFAULT`、`C2A_PROXY_GEMINI`、`C2A_NO_PROXY`、`C2A_HTTP_CONNECT_TIMEOUT_MS` 等；env 会覆盖同名 YAML 字段，但面板内保存的值优先级最高）。
- **支持范围说明**：本期支持代理的海外渠道为 `gemini`、`opencode`、`minimaxintl`、`qoder`、`monkeycodeintl`、`workbuddy`、`agnescodeintl`、`todayintl`、`magicrewintl`；国内渠道（`codearts`、`doubao`、`qodercn`、`monkeycode`、`minimax`、`buddy`、`agnescode`、`today`、`magicrew` 等）及未改造冷门渠道保持固定直连且不会继承全局配置。其中账号级面板「代理」按钮目前仅覆盖 `gemini`、`opencode`、`qoder`、`minimaxintl` 4 个渠道，其余支持渠道可通过 `network.yaml` / `C2A_PROXY_<CH>_ACCOUNT_<ID>` 配置。
- **MonkeyCode 迁移提示（重要）**：旧版 `monkeycode` / `monkeycodeintl` 曾读取进程环境变量 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，现已彻底移除且国内版 `monkeycode` 固定直连；如需为国际版配代理，请改用管理面板、`/data/network.yaml` 的 `channels.monkeycodeintl.proxy` 或 `C2A_PROXY_MONKEYCODEINTL`。
- **启动行为与自测**：启动期仅做 YAML/URL/CIDR 格式校验（fail-fast，报错文案不回显原始代理输入并做凭据脱敏），不做代理连通性探测。部署后除面板内「测试连接」外，也可通过 `/api/jet-hub` 调用 `network.settings.*` 或 `network.probeExit`（探测目标固定为 `https://api.ipify.org?format=json`，禁止外部传 URL）核对出口 IP。

#### Docker 容器内配置代理注意事项（重点）

1. **不要在 bridge 容器内填写 `127.0.0.1` 或 `localhost`**：Docker 桥接模式下容器内的 `127.0.0.1` 指向容器自身，即使宿主机已启动 Clash / v2rayN 也会连接失败。请改填：
   - Docker 默认网桥的宿主机网关（Linux/NAS 常见为 `http://172.17.0.1:<代理端口>`）；或
   - 在 `docker-compose.yml` 添加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后填写 `http://host.docker.internal:<代理端口>`；或
   - 局域网中独立旁路由 / 代理机的内网 IP（如 `http://192.168.1.10:7897`）。
2. **开启代理客户端「允许局域网连接」并放行防火墙**：宿主机上的 Clash / mihomo / v2rayN 必须开启 `allow-lan: true`，且宿主机系统防火墙需放行对应代理端口对 Docker 网段（如 `172.17.0.0/16`）的入站连接。
3. **群晖 / NAS 等开启 Open vSwitch（虚拟交换机）的注意点**：在部分 NAS 主机上，bridge 容器直接访问宿主机自身的局域网 IP 可能被虚拟交换机丢包或拦截；若遇到直连宿主机 LAN IP 超时，请优先改用 Docker 桥接网关（例如 `http://172.17.0.1:7890`）或在 Compose 中显式映射 `host.docker.internal:host-gateway`。
4. **切勿依赖容器全局 `HTTP_PROXY` / `HTTPS_PROXY`**：镜像会刻意忽略这组全局环境变量，避免把国内直连渠道一起拖入代理；请在面板「设置 → 网络与代理」、`/data/network.yaml` 或 `C2A_PROXY_*` 中配置。
5. **三种配置方式的生效时机不同**：
   - **Web 管理面板**（推荐）：保存后**立即热生效**，无需重启容器；
   - **`/data/network.yaml`**：修改后执行 `docker compose restart` 重启生效；
   - **`C2A_*` 环境变量 / Compose `.env`**：必须执行 `docker compose up -d` 重建容器才会重新读取（`restart` 不会刷新 env）。
6. **端口与 DNS 选择建议**：Clash / mihomo 推荐优先使用 Mixed 混合端口（HTTP/SOCKS 通用）；若使用 SOCKS5 代理，建议填写 `socks5h://` 让代理端完成域名解析，避免容器内部 DNS 污染；配置完成后请直接在面板点击「测试连接」确认实际出口 IP 与延迟。

### 管理界面

`/admin`（登录后）顶栏是四个一级页面：

- **总览**（默认首页）：网关状态、网络代理生效提示条、今日用量、近 14 日趋势、渠道账号与余额、积分收支、
  模型分布、自动签到；
- **渠道管理**：上游 Jet Hub 设置页 —— 左侧为各渠道（海外渠道实时展示 `全局` / `渠道` / `直连` 徽标），页头「网关」按钮可查看
  对外地址、复制 API Key 与模型清单，海外渠道可点击「渠道代理」独立配置出网方式，底部「设置 → 网络与代理」可管理全局代理与 `noProxy`（访问 `/settings` 会自动跳转至此弹窗）；
- **调用方**：多把 Key 与分组授权（见下）；
- **版本与更新**：当前版本、最新 Release、更新日志、更新代理与源码在线更新。

顶栏右侧显示当前版本号，并在发现新版本时显示提示点。另有 **「回调修复」**（远程部署时第三方登录跳回
`127.0.0.1` 打不开，可让服务器本机重放）与**主题切换**（跟随系统 / 浅色 / 深色）。

### 版本与在线更新

打开 `/admin/update`（或点击顶栏版本号）可检查 GitHub 最新稳定版 Release、查看发布说明并应用更新。
默认通过 `https://gh-proxy.com/` 访问 GitHub API 与 Git 仓库，可在页面里改成其它 HTTP(S) 代理；
Git 依赖也会走同一代理。更新只下载**已发布的稳定版**，不会自动安装 beta 或草稿。

- **源码部署**：在独立目录下载、安装依赖并构建，不覆盖正在运行的目录。
- **Docker / 运行时镜像**：仍可检查版本和查看日志，但在线更新按钮禁用；请拉取新镜像后重建容器。
- **版本来源**：构建时优先使用 `CODEARTS2API_VERSION`，其次使用 Git tag，最后回退到 `package.json`。
  CI 发布版本镜像时会把 tag 注入构建；本地构建镜像可传
  `--build-arg CODEARTS2API_VERSION=v0.1.17`。

#### 启用一键更新与重启

一键切换需要 root 部署 Hook。先把 systemd 服务的 `ExecStart` 指向新版本的
`dist-server/index.js`（旧部署可能还在直接运行 `src/index.ts` 或 `src/index.js`），然后在仓库根目录执行：

```bash
sudo install -o root -g root -m 0755 scripts/codearts2api-update-apply.sh \
  /usr/local/libexec/codearts2api-update-apply
sudo install -o root -g root -m 0600 scripts/codearts2api-update.env.example \
  /etc/codearts2api-update.env
sudoedit /etc/codearts2api-update.env
```

按实际部署修改配置中的应用目录、状态目录、服务名、端口、Node 路径与运行用户；`CODEARTS2API_USER`
必填，root Hook 会通过它降权接管任务锁。不要把账号凭据或密钥
放进这个配置文件。只授权 Hook 本身，不开放任意 root 命令（下面以 `www` 用户为例）：

```bash
echo 'www ALL=(root) NOPASSWD: /usr/local/libexec/codearts2api-update-apply' \
  | sudo tee /etc/sudoers.d/codearts2api-update
sudo chmod 0440 /etc/sudoers.d/codearts2api-update
sudo visudo -cf /etc/sudoers.d/codearts2api-update
```

Hook 会先进入独立 systemd scope，避免停止业务服务时把自己一起终止；随后停止服务、保留
`<appRoot>/data`、切换已构建目录、重启并轮询本机 `/healthz`。健康检查失败会自动恢复旧目录与数据并再次
重启。更新状态写入 `<home>/update-state.json`，当前任务写入 `<home>/update-job.json`，暂存版本位于
`<home>/updates/`。

未安装 Hook 时，可把 `CODEARTS2API_UPDATE_HOOK` 设为空字符串，更新只构建并停在“等待手动切换”，不会
尝试 `sudo`。Hook 默认通过 `sudo -n` 调用；已以 root 运行时可设 `CODEARTS2API_UPDATE_SUDO=0`。

### 版本与在线更新

打开 `/admin/update`（或点击顶栏版本号）可检查 GitHub 最新稳定版 Release、查看发布说明并应用更新。
默认通过 `https://gh-proxy.com/` 访问 GitHub API 与 Git 仓库，可在页面里改成其它 HTTP(S) 代理；
Git 依赖也会走同一代理。更新只下载**已发布的稳定版**，不会自动安装 beta 或草稿。

- **源码部署**：在独立目录下载、安装依赖并构建，不覆盖正在运行的目录。
- **Docker / 运行时镜像**：仍可检查版本和查看日志，但在线更新按钮禁用；请拉取新镜像后重建容器。
- **版本来源**：构建时优先使用 `CODEARTS2API_VERSION`，其次使用 Git tag，最后回退到 `package.json`。
  CI 发布版本镜像时会把 tag 注入构建；本地构建镜像可传
  `--build-arg CODEARTS2API_VERSION=v0.1.17`。

#### 启用一键更新与重启

一键切换需要 root 部署 Hook。先把 systemd 服务的 `ExecStart` 指向新版本的
`dist-server/index.js`（旧部署可能还在直接运行 `src/index.ts` 或 `src/index.js`），然后在仓库根目录执行：

```bash
sudo install -o root -g root -m 0755 scripts/codearts2api-update-apply.sh \
  /usr/local/libexec/codearts2api-update-apply
sudo install -o root -g root -m 0600 scripts/codearts2api-update.env.example \
  /etc/codearts2api-update.env
sudoedit /etc/codearts2api-update.env
```

按实际部署修改配置中的应用目录、状态目录、服务名、端口、Node 路径与运行用户；`CODEARTS2API_USER`
必填，root Hook 会通过它降权接管任务锁。不要把账号凭据或密钥
放进这个配置文件。只授权 Hook 本身，不开放任意 root 命令（下面以 `www` 用户为例）：

```bash
echo 'www ALL=(root) NOPASSWD: /usr/local/libexec/codearts2api-update-apply' \
  | sudo tee /etc/sudoers.d/codearts2api-update
sudo chmod 0440 /etc/sudoers.d/codearts2api-update
sudo visudo -cf /etc/sudoers.d/codearts2api-update
```

Hook 会先进入独立 systemd scope，避免停止业务服务时把自己一起终止；随后停止服务、保留
`<appRoot>/data`、切换已构建目录、重启并轮询本机 `/healthz`。健康检查失败会自动恢复旧目录与数据并再次
重启。更新状态写入 `<home>/update-state.json`，当前任务写入 `<home>/update-job.json`，暂存版本位于
`<home>/updates/`。

未安装 Hook 时，可把 `CODEARTS2API_UPDATE_HOOK` 设为空字符串，更新只构建并停在“等待手动切换”，不会
尝试 `sudo`。Hook 默认通过 `sudo -n` 调用；已以 root 运行时可设 `CODEARTS2API_UPDATE_SUDO=0`。

### 多把调用方 Key（分组授权）

默认只有一把网关 Key。要「按人发 Key、按人限模型、按人看用量」时，用顶栏「调用方」页：

- **一把 Key 一个人**，可单独停用 / 删除；
- **分组决定能调哪些模型**（白名单）；
- **用量按人按模型记账**，只记元数据，不落 prompt / 回复正文。

在「分组」页建分组、勾白名单，在「Key」页新建并发给对方（明文只显示一次）。
`<home>/caller-keys.json` 不存在时该功能不生效，删掉即回滚。

## API

### HTTP 接口

| 路径                                                                | 说明                                             |
| ------------------------------------------------------------------- | ------------------------------------------------ |
| `GET /admin`                                                        | 管理界面（登录页 → 默认「总览」；渠道页复用上游 Jet Hub） |
| `POST /api/jet-hub`                                                 | Jet Hub 管理 RPC（上游实现原样透传，需管理密钥） |
| `GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses` | OpenAI 兼容接口（上游网关，需网关 Key）          |
| `GET /admin/update/api`、`POST /admin/update/api/check`、`POST /admin/update/api/apply`、`PUT /admin/update/api/proxy` | 版本与在线更新（需管理会话） |
| `GET /healthz`                                                      | 健康检查（含版本号，不含密钥，可给监控用） |

### 鉴权

两把钥匙，别混用：

| 密钥         | 位置                            | 给谁       | 权限                             |
| ------------ | ------------------------------- | ---------- | -------------------------------- |
| **管理密钥** | `<home>/admin-key`              | 只有你自己 | 进后台、改配置、导出全部账号凭据 |
| **网关 Key** | `<home>/openai-gateway/api-key` | 调用方     | 只能调 `/v1/*` 推理接口          |

脚本 / curl 直接带 `Authorization: Bearer <admin-key>` 访问 `/api/jet-hub`。

### OpenAI 兼容接口

登录 `/admin` → 页头「网关」按钮 → 拿实际地址、API Key 与模型清单。客户端把 `base_url`
指向网关、`api_key` 填网关 Key。模型 ID 形如 `provider/模型名`（如
`codearts/deepseek-v4.1-flash`），**必须带渠道前缀**，可用模型以 `GET /v1/models` 为准。
`GET /v1/models` 只返回至少有一个启用且凭据可解析的账号的渠道；全部账号停用或未添加账号的渠道不会列出，
但模型暂时限流不会影响目录可见性。聚合路由在至少一个真实渠道可用时保留。支持 SSE 流式与 base64 内联图片输入。

### 聚合路由

| 路由                     | 行为                                                                     |
| ------------------------ | ------------------------------------------------------------------------ |
| `aggregate/<规范模型名>` | 把同一模型在各渠道的条目归一化，按额度临期顺序选号，失败时切换下一个候选 |
| `jet-hub-auto/auto`      | 在候选渠道中自动挑选可用者与模型                                         |

需先配置好对应渠道的账号，否则目录为空；可在 `/admin` 的「聚合 (跨渠道)」面板设置轮换。

---

🛠 完整的镜像标签、环境变量、状态目录、账号迁移、反向代理、安全边界、常见问题，以及
架构 / 测试 / 上游升级流程等开发内容，见 [`AGENTS.md`](AGENTS.md)。历次变更见
[GitHub Releases](https://github.com/zhuweiyou/codearts2api/releases)。
