/**
 * 验证编排 agent 通过 opx_status 能否正确获取到下一环节指引（新流 renderWorkflowStatusView）。
 *
 * 10 个场景，每个驱动状态推进到节点后调 opx_status(ctx) 断言渲染内容：
 * S1  未初始化 → 提示
 * S2  analyze（blocker 回退落点）→ architect ✅ 视图 + skill 名
 * S3  implement → developer ✅ 视图
 * S4  verify_tool → reviewer-tool ✅ 视图 + skill 名
 * S5  verify_task → reviewer-task ✅ 视图
 * S6  verify_quality → style 维度 ✅ 视图
 * S7  门禁：developer 在 review 阶段被门禁
 * S8  orchestrator 分派视图：verify_quality 5 维并排分派
 * S9  检查点 → opx_agent_submit({checkpoint_decision}) 指引
 * S10 负断言：非检查点态不含 checkpoint_decision / gate 视图不含提交指引
 */
import { describe, expect, test, afterAll } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"

import { __setGitRunner } from "../src/core/git"
import { status, agent_submit } from "../src/adapters/opencode/tools"
import { FakeGitRunner, setupWithFakeGit, teardown, makeCtx, makeOrchCtx } from "./helpers"
import {
  driveToImplement, driveToVerifyTool,
  driveToVerifyTask, driveToQuality, readItem,
} from "./helpers-workflow"

const CID = "test-orch-next"

afterAll(() => { __setGitRunner(null) })

function fresh(): { wt: string; root: string } {
  const root = `/tmp/osn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const { worktree } = setupWithFakeGit(root, CID)
  __setGitRunner(new FakeGitRunner())
  return { wt: worktree, root }
}

/** 直接改写 state（注入检查点标记等）。 */
function mutateState(wt: string, fn: (item: any) => void): void {
  const p = join(wt, "openspec", "states", `${CID}.json`)
  const state = JSON.parse(readFileSync(p, "utf-8"))
  fn(state.workItems.find((w: any) => w.id === "task:1"))
  writeFileSync(p, JSON.stringify(state, null, 2))
}

// ═══════════════════════════════════════════════════
//  场景 1: 未初始化 → 提示
// ═══════════════════════════════════════════════════

describe("S1: 未初始化", () => {
  test("status 输出提示未初始化", async () => {
    const { wt, root } = fresh()
    try {
      // 不调 init，直接查 status
      const out = await status.execute({ change_id: CID }, makeOrchCtx(wt))
      expect(out).toContain("尚未初始化")
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 2: analyze step → architect ✅ 视图
// ═══════════════════════════════════════════════════

describe("S2: analyze step（blocker 回退落点）", () => {
  test("architect 视角输出 ✅ 视图 + skill 名", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToImplement(wt, CID)
      // 首轮为 implement；analyze 仅作为 implement 上报 blocker 后的回退落点执行
      await agent_submit.execute(
        {
          change_id: CID, step_id: "implement", verdict: "failed",
          blocker: { source_role: "developer", category: "external_dependency", description: "缺外部地址", evidence: "spec 未提供", attempted_actions: "检查 spec" },
        },
        ctx.dev,
      )
      const out = await status.execute({ change_id: CID }, ctx.arch)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).toContain("**必须**调用 `opx_agent_submit()` 提交")
      expect(out).toContain("## Skill 加载清单")
      expect(out).toContain("## 操作指引")
      expect(out).toContain(`opx_agent_submit({ step_id: "analyze"`)
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 3: implement step → developer ✅ 视图
// ═══════════════════════════════════════════════════

describe("S3: implement step", () => {
  test("developer 视角输出 ✅ 视图 + 提交指引", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToImplement(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.dev)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).toContain("**阶段**: in_progress | **step**: `implement`")
      expect(out).toContain(`opx_agent_submit({ step_id: "implement", verdict: "passed" })`)
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 4: verify_tool step → reviewer-tool ✅ 视图 + skill 名
// ═══════════════════════════════════════════════════

describe("S4: verify_tool step", () => {
  test("reviewer-tool 视角输出 ✅ 视图 + skill 名（quality-gate）", async () => {
    const { wt, root } = fresh()
    try {
      // 检查点增量检测下 reviewer-tool 视图会按「检查点→HEAD」变更分流；配置代码变更使该用例走全量分支
      const fake = new FakeGitRunner()
      fake.diffNameOnlyDefault = "src/main.ts"
      __setGitRunner(fake)
      const { ctx } = await driveToVerifyTool(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.toolR)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).toContain("## Skill 加载清单")
      expect(out).toContain("`quality-gate`")
      expect(out).not.toContain("`code-efficiency`")
      expect(out).toContain(`opx_agent_submit({ step_id: "verify_tool"`)
      // 不泄露旧流专属提交工具
      expect(out).not.toContain("opx_tool_review_submit")
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 5: verify_task step → reviewer-task ✅ 视图
// ═══════════════════════════════════════════════════

describe("S5: verify_task step", () => {
  test("reviewer-task 视角输出 ✅ 视图", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToVerifyTask(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.taskR)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).toContain("**阶段**: review | **step**: `verify_task`")
      expect(out).toContain(`opx_agent_submit({ step_id: "verify_task"`)
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 6: verify_quality step → style 维度 ✅ 视图
// ═══════════════════════════════════════════════════

describe("S6: verify_quality step", () => {
  test("style 维度 reviewer 视角输出 ✅ 视图", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToQuality(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.dims["style"] as any)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).toContain("**阶段**: review | **step**: `verify_quality`")
      expect(out).toContain(`opx_agent_submit({ step_id: "verify_quality"`)
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 7: 门禁——developer 在 review 阶段被拦截
// ═══════════════════════════════════════════════════

describe("S7: 门禁", () => {
  test("developer 在 verify_tool 阶段被门禁，预期角色来自 step.agents", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToVerifyTool(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.dev)
      expect(out).toContain("# ⛔ 阶段门禁")
      expect(out).toContain("当前预期角色为：`openspec-reviewer-tool`")
      expect(out).toContain("请立即结束当前会话")
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 8: orchestrator 分派视图——verify_quality 5 维并排分派
// ═══════════════════════════════════════════════════

describe("S8: orchestrator 分派视图", () => {
  test("verify_quality 阶段 → 5 维 quality reviewer 并排分派", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToQuality(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.orch)
      expect(out).toContain("# 编排进度")
      expect(out).toContain("## 下一步")
      expect(out).toContain("分派子代理：`openspec-reviewer-style`")
      expect(out).toContain("`openspec-reviewer-architecture`")
      expect(out).toContain("`openspec-reviewer-performance`")
      expect(out).toContain("`openspec-reviewer-security`")
      expect(out).toContain("`openspec-reviewer-maintainability`")
      expect(out).toContain("并排分派")
      // 身份显式声明的编排视角（测试直调壳显式构造 ctx）：不渲染 MCP 专属的 `_agent` 身份提示
      expect(out).not.toContain("_agent")
    } finally { teardown(root) }
  })

  test("有记录时回显复用句柄种类+值；无记录时输出中性未登记提示（不复用）", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToQuality(wt, CID)
      const out0 = await status.execute({ change_id: CID }, ctx.orch)
      expect(out0).not.toContain("上次执行者的复用句柄")
      // 无有效句柄 → 中性未登记提示（不判断本组是否新组）
      expect(out0).toContain("尚未登记")
      // 登记一个待分派维度的复用句柄 → 视图回显种类+值，不生成实例名、不声称工具自动复用
      await status.execute(
        { change_id: CID, dispatch_sessions: [{ agent: "openspec-reviewer-style", kind: "name", handle: "style-runner-1" }] },
        ctx.orch
      )
      const out = await status.execute({ change_id: CID }, ctx.orch)
      expect(out).toContain("`openspec-reviewer-style` 上次执行者的复用句柄是 `name=style-runner-1`")
      expect(out).toContain("按当前工具支持的方式接续；不支持则固定同一角色并带上轮要点")
      expect(out).not.toContain("自动复用")
      expect(out).not.toContain("developer-1")
      // 兼容旧格式（纯字符串值）→ 直接回显值
      mutateState(wt, (item) => { item.metadata["_dispatch_owners"] = { "openspec-reviewer-style": "legacy-sess" } })
      const legacy = await status.execute({ change_id: CID }, ctx.orch)
      expect(legacy).toContain("`openspec-reviewer-style` 上次执行者的复用句柄是 `legacy-sess`")
      // 记录与待分派 agents 无关 → 不提示
      mutateState(wt, (item) => { item.metadata["_dispatch_owners"] = { "openspec-developer": { kind: "name", handle: "dev-1" } } })
      const notInAgents = await status.execute({ change_id: CID }, ctx.orch)
      expect(notInAgents).not.toContain("上次执行者的复用句柄")
      // 无记录 → 不提示
      mutateState(wt, (item) => { item.metadata["_dispatch_owners"] = {} })
      const noRecord = await status.execute({ change_id: CID }, ctx.orch)
      expect(noRecord).not.toContain("上次执行者的复用句柄")
    } finally { teardown(root) }
  })

  test("同组无 owners → 中性未登记提示 + 补登记指引，不回显复用句柄", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToQuality(wt, CID)
      // 模拟本组没有登记执行者句柄（不声称此前一定分派过）
      mutateState(wt, (item) => { item.metadata["_dispatch_owners"] = {} })
      const out = await status.execute({ change_id: CID }, ctx.orch)
      expect(out).toContain("尚未登记")
      expect(out).toContain("若本组此前已分派过，请先带 `dispatch_sessions` 补登记")
      expect(out).not.toContain("上次执行者的复用句柄")
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 9: 检查点 → opx_agent_submit({checkpoint_decision}) 指引
// ═══════════════════════════════════════════════════

describe("S9: 检查点", () => {
  test("metadata._checkpoint → 检查点文案 + continue/giveup 决策指引", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToVerifyTool(wt, CID)
      mutateState(wt, (item) => {
        item.metadata["_retryCount"] = 5
        item.metadata["_checkpoint"] = true
      })
      const out = await status.execute({ change_id: CID }, ctx.toolR)
      expect(out).toContain("检查点")
      expect(out).toContain("opx_agent_submit")
      expect(out).toContain("checkpoint_decision")
      expect(out).toContain("continue / giveup")
    } finally { teardown(root) }
  })
})

// ═══════════════════════════════════════════════════
//  场景 10: 负断言
// ═══════════════════════════════════════════════════

describe("S10: 负断言", () => {
  test("非检查点态（正常 verify_tool）不含 checkpoint_decision 决策指引", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToVerifyTool(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.toolR)
      expect(out).toContain("# ✅ 当前轮到你执行")
      expect(out).not.toContain("checkpoint_decision")
      expect(out).not.toContain("continue / giveup")
    } finally { teardown(root) }
  })

  test("gate 视图不含提交指引（未轮到该 agent 执行）", async () => {
    const { wt, root } = fresh()
    try {
      const { ctx } = await driveToVerifyTool(wt, CID)
      const out = await status.execute({ change_id: CID }, ctx.dev)
      expect(out).toContain("# ⛔ 阶段门禁")
      expect(out).not.toContain("opx_agent_submit(")
      expect(out).not.toContain("## Skill 加载清单")
    } finally { teardown(root) }
  })
})
