/**
 * DuMate（搭子）管理 REST 控制器（挂在 `/admin/dumate/api` 下）。
 *
 * 每个端点对应上游「渠道管理」页里的一个真实按钮 —— 映射关系写在各自注释里。
 * 业务全在 `dumate.service.ts`（它再把动作转给第三方插件自己的 HTTP API）。
 */
import express from "express"

import { sendJson } from "../../http/respond.ts"
import type { DumateService } from "./dumate.service.ts"

export function createDumateController({ service }: { service: DumateService }) {
  const router = express.Router()
  router.use(express.json({ limit: "1mb", type: () => true }))

  /** 一条请求的错误处理：插件抛的文案直接给前端（都是可读中文）。 */
  const fail = (response: any, error: any) => {
    sendJson(response, Number(error?.status) >= 400 ? Number(error.status) : 400, {
      error: error?.message ?? String(error),
    })
  }

  /** 完整视图：账号 + 模型 + 设置 + 分档窗口（前端一次拉齐，取代旧的 /accounts）。 */
  router.get("/state", async (_request, response) => {
    sendJson(response, 200, await service.state())
  })

  /** 兼容旧前端的 /accounts（只返回账号部分）。 */
  router.get("/accounts", async (_request, response) => {
    const state = await service.state()
    sendJson(response, 200, {
      accounts: state.accounts,
      statePath: state.statePath,
      desktopPath: service.desktopDir(),
      count: state.accounts.length,
      live: state.live,
    })
  })

  /** 新建账号：粘贴 `www.dumate.cn` 的 Cookie（须含 BDUSS）。 */
  router.post("/accounts", async (request, response) => {
    try {
      sendJson(response, 200, await service.addAccount({ cookie: request.body?.cookie, name: request.body?.name }))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 启停 / 改名（卡片右上角状态徽章点一下走这里）。 */
  router.patch("/accounts/:id", async (request, response) => {
    try {
      sendJson(response, 200, await service.updateAccount(request.params.id, request.body ?? {}))
    } catch (error: any) {
      fail(response, error)
    }
  })

  router.delete("/accounts/:id", async (request, response) => {
    try {
      sendJson(response, 200, await service.removeAccount(request.params.id))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 卡片「重测」：验 Cookie 还能换 token（不烧对话额度）。 */
  router.post("/accounts/:id/retest", async (request, response) => {
    try {
      sendJson(response, 200, await service.retestAccount(request.params.id))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 卡片级签到。 */
  router.post("/accounts/:id/checkin", async (request, response) => {
    try {
      sendJson(response, 200, await service.checkinOne(request.params.id))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 页头「一键领取积分」：插件的 `checkin/all`。 */
  router.post("/checkin-all", async (_request, response) => {
    try {
      sendJson(response, 200, await service.checkinAll())
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 页头「刷新积分」：插件回源拉余额 + 签到状态。 */
  router.post("/balance-refresh", async (_request, response) => {
    try {
      sendJson(response, 200, await service.refreshBalance())
    } catch (error: any) {
      fail(response, error)
    }
  })

  /**
   * 「重置」/「重置所有」：清冷却。
   * 搭子的限流是**账号级 429 冷却**（插件 `src/pool.js`），与上游「模型级限流
   * 标记」不是一回事，但用户看到的按钮位置与语义一致（点了就该恢复可用）。
   */
  router.post("/cooldown/clear", async (request, response) => {
    try {
      const id = typeof request.body?.id === "string" ? request.body.id : undefined
      sendJson(response, 200, await service.clearCooldown(id))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 模型开关：逐条（前端把开关的 id 传进来）。 */
  router.patch("/models", async (request, response) => {
    try {
      sendJson(
        response,
        200,
        await service.setModels({
          modelIds: request.body?.modelIds ?? request.body?.modelId,
          disabled: request.body?.disabled,
        }),
      )
    } catch (error: any) {
      fail(response, error)
    }
  })

  /** 分档窗口（临期 / 短期天数）。 */
  router.post("/window", async (request, response) => {
    try {
      sendJson(
        response,
        200,
        await service.setWindow({
          expiryDays: request.body?.expiryDays,
          imminentDays: request.body?.imminentDays,
        }),
      )
    } catch (error: any) {
      fail(response, error)
    }
  })

  /**
   * 渠道总开关（页头标题行右侧那个开关）。
   *
   * ⚠️ 不走上游 `provider.setEnabled`：它只认自己注册表里的渠道，对 dumate 直接
   * 回「未知供应商」。关闭 = 全部模型下架并记下快照；打开 = 按快照恢复
   * （用户手工关掉的仍关着）。账号与 Cookie 一律不动。
   */
  router.post("/channel", async (request, response) => {
    try {
      sendJson(response, 200, await service.setChannelEnabled({ enabled: request.body?.enabled }))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /**
   * 账号排序（卡片拖动排序的落点）。
   *
   * 插件没有 reorder 端点，顺序唯一来源是 `state.json` 里每个账号的 `priority`，
   * 服务层据此整表重写并 reload。`orderedIds` 必须是当前**全部**账号的完整顺序。
   */
  router.post("/accounts/reorder", async (request, response) => {
    try {
      sendJson(response, 200, await service.reorderAccounts({ orderedIds: request.body?.orderedIds }))
    } catch (error: any) {
      fail(response, error)
    }
  })

  /**
   * 演示账号（模拟多账号环境用）。
   *
   * ⚠️ 只增删 `id` 以 `demo-` 开头的记录，真实账号一个不动；Cookie 是假的，
   * 换不到 token，`priority` 排在全部真实账号之后。用完记得 `DELETE`。
   */
  router.post("/demo", async (request, response) => {
    try {
      sendJson(response, 200, await service.addDemoAccounts({ count: request.body?.count }))
    } catch (error: any) {
      fail(response, error)
    }
  })

  router.delete("/demo", async (_request, response) => {
    try {
      sendJson(response, 200, await service.removeDemoAccounts())
    } catch (error: any) {
      fail(response, error)
    }
  })

  return { router }
}
