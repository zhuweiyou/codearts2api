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

### 管理界面

`/admin`（登录后）顶栏是四个一级页面：

- **总览**（默认首页）：网关状态、今日用量、近 14 日趋势、渠道账号与余额、积分收支、
  模型分布、自动签到；
- **渠道管理**：上游 Jet Hub 设置页原样复用 —— 左侧为各渠道，页头「网关」按钮可查看
  对外地址、复制 API Key 与模型清单；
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
支持 SSE 流式与 base64 内联图片输入。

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
