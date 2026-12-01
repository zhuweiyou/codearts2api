import assert from "node:assert/strict"

import { test } from "vite-plus/test"

import { checkinTone } from "../web/pages/overview/sections"

test("领取成功和今天已领显示绿色", () => {
  assert.equal(checkinTone("1 个领取成功"), "ok")
  assert.equal(checkinTone("1 个 +100积分"), "ok")
  assert.equal(checkinTone("1 个 +100Mtoken"), "ok")
  assert.equal(checkinTone("2 个今天已领"), "ok")
  assert.equal(checkinTone("已完成"), "ok")
})

test("混合结果中只要存在失败就显示红色", () => {
  assert.equal(checkinTone("1 个失败"), "bad")
  assert.equal(checkinTone("1 个领取成功，1 个失败"), "bad")
  assert.equal(checkinTone("1 个渠道出错"), "bad")
})

test("活动等待状态显示黄色", () => {
  assert.equal(checkinTone("活动未开启"), "warn")
  assert.equal(checkinTone("1 个未开启"), "warn")
  assert.equal(checkinTone("活动未开放"), "warn")
  assert.equal(checkinTone("无资格"), "warn")
  assert.equal(checkinTone("未开始"), "warn")
  assert.equal(checkinTone("活动结束"), "warn")
  assert.equal(checkinTone("暂不可领"), "warn")
  assert.equal(checkinTone("1 个 +100积分，非今日轮次"), "warn")
})

test("无需或无法自动签到的状态显示灰色而不是红色", () => {
  assert.equal(checkinTone("无签到接口"), "off")
  assert.equal(checkinTone("1 个渠道不支持签到"), "off")
  assert.equal(checkinTone("需手动签到"), "off")
  assert.equal(checkinTone("自动签到已关闭"), "off")
  assert.equal(checkinTone("本轮已处理"), "off")
  assert.equal(checkinTone("无可领"), "off")
  assert.equal(checkinTone("没有需要领取的账号"), "off")
})

test("未知状态提示关注但不冒充失败", () => {
  assert.equal(checkinTone("等待上游确认"), "warn")
})
