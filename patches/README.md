# 上游补丁说明（过渡方案）

> ⚠️ **这是过渡手段，不是最终形态。** 本目录的补丁在**构建期**对
> `node_modules/dsh-providers-hub/lib/*.js` 执行 `git apply`（见
> `scripts/apply-upstream-patches.mjs`），用于在上游尚未提供对应能力时快速止血。
>
> 它与「薄胶水」原则有冲突：上游一旦修改这些文件，补丁可能失效或上下文漂移。
> 因此每条补丁都标注了**归属**与**迁移目标**，后续应逐步迁走（见文末「迁移路线」）。

## 补丁清单与归属

| 补丁 | 作用 | 归属 | 迁移目标 |
| --- | --- | --- | --- |
| `model-visibility.patch` | 新增上游 RPC `gateway.modelVisibility`（本仓库 `readModelVisibility` 调用它） | **应提上游**（客户端直连该 RPC，代理层无法替代） | 上游提供等价 RPC |
| `model-rate-route.patch` | `/v1/models` 展示费率后仍能按原 ID 路由 | 本仓库可在代理层实现 | 迁到 `src/modules/gateway`（已部分如此） |
| `developer-role.patch` | 兼容 `developer` 角色 | 本仓库可在代理层改写 | 迁到请求体规范化层 |
| `buddy-access.patch` | Buddy/WorkBuddy 会员模型可见 | **应提上游** | 上游模型能力声明 |
| `trae-access.patch` | TRAE 会员模型可见/可用 | **应提上游** | 上游模型能力声明 |
| `raccoon-refresh.patch` | Raccoon 续期串行化与失效标记 | **应提上游** | 上游账号池/续期逻辑 |
| `refreshable-self-heal.patch` | 账号池 `refreshable` 误标自愈（cline/lobsterai/qoder/trae） | **应提上游** | 上游 `refreshAll` 判据 |
| `callback-login-sweep.patch` | 登录中止占位收口（三态保护，防幽灵卡片） | **应提上游** | 上游登录生命周期 |
| `expiry-priority.patch` | 直连选号临期/当日优先 + 耗尽换号 | **应提上游** | 上游 `AccountPool` 选号策略 |

## 应用与校验纪律

- 顺序由 `scripts/apply-upstream-patches.mjs` 固定；脚本**幂等**（已应用则跳过），
  应用失败即 `throw`，构建不通过。
- `pretest`/`prebuild`/`prestart`、Dockerfile、CI（`publish-image.yml`）都**显式**调用它——
  不依赖 pnpm 的 pre/post 钩子（实测钩子在某些 pnpm 配置下不执行）。
- 升级上游后必须验证：`pnpm run build`（构建期会重打补丁）+ `vp test run`，
  重点看 `tests/upstream-*.test.ts`（锁定补丁行为契约）。

## 迁移路线（消除本目录）

1. **代理层能解决的**（visible / rate-route / developer-role）：迁到 `src/modules/*`，
   删掉对应补丁。
2. **账号与凭据核心逻辑**（refresh 串行化、占位收口、选号策略）：向上游
   `dsh-providers-hub` 提交 PR；上游合入后升级依赖、删补丁。
3. 过渡期若必须保留：改为**带源码的 pinned fork**（可 review、可复现），
   而不是对 `node_modules` 产物 `git apply`。

> 新增补丁前请先问：能不能在本仓库的代理层 / `web/` 层做？只有确实需要改变
> 上游内部行为（账号池、续期、选号、登录生命周期）时才落到这里，并同步更新本表。
