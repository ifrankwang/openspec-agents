/**
 * 引擎状态视图测试：gate / checkpoint / terminal / blocked / blocked_agent / 终态 / worktree_not_ready /
 * dispatch_* / orchestrator_blockers 均回退为代码内硬编码文案（views 块已删除，不再走模板插值）。
 *
 * 覆盖：
 * 1. loader：views / agents 字段不再被识别（解析 undefined，不抛错）
 * 2. gate：硬编码门禁文案（含动态值）
 * 3. checkpoint / terminal：硬编码文案
 * 4. blocked：轮次 agent 用 blocked_agent 文案，非轮次 agent 用 blocked 文案
 * 5. 终态：done（已完成/待收尾）/ cancelled
 * 6. worktree_not_ready：未就绪拒绝执行
 * 7. orchestrator 分派视图：推进阻塞 / 主仓库污染 / 分派子代理 / 状态不一致
 * 8. orchestrator blocker 汇总
 */
import { describe, expect, test } from "bun:test"

import { loadWorkflow, loadWorkflowFile, TASK_WORKFLOW_PATH, SIMPLE_WORKFLOW_PATH } from "../src/core/workflow/loader"
import { renderWorkflowStatusView } from "../src/core/workflow/status"
import { renderDevMustDoDeclaration, extractDeploymentNoteLines } from "../src/core/views"

// ─── 基建 ───

function makeItem(overrides: Record<string, unknown> = {}): any {
  return {
    id: "task:1",
    source: "openspec",
    type: "task",
    title: "t",
    description: "d",
    phase: "todo",
    suspended: false,
    currentStep: "analyze",
    tags: {},
    metadata: {},
    children: [],
    labels: [],
    ...overrides,
  }
}

const BASE_YAML = `
id: x
name: X
max_retries: 1
phases:
  - name: todo
    steps:
      - id: analyze
        agents:
          - id: architect
            capability_tags: [architecture]
        transitions:
          on_pass: implement
          on_fail: analyze
  - name: in_progress
    steps:
      - id: implement
        agents:
          - id: developer
            capability_tags: [quality-gate]
        transitions:
          on_pass: verify
          on_fail: analyze
  - name: review
    steps:
      - id: verify
        agents:
          - id: reviewer
            capability_tags: [quality-gate]
        transitions:
          on_pass: done
          on_fail: implement
`

function render(item: any, workflow: ReturnType<typeof loadWorkflow>, rec: any, agent: string, opts: any = {}): string {
  const state = {
    changeId: "cid", isolationNamespace: "ns", taskGroupId: "1", baseBranch: "main",
    workItems: [item], createdAt: "", updatedAt: "",
  }
  const tg = { worktreePath: "/wt", branchName: "b", baseRef: "base", ...(opts.tg ?? {}) }
  return renderWorkflowStatusView(
    item,
    workflow,
    rec,
    { agent, orchestrator: opts.orchestrator ?? agent === "primary" },
    { state, tg, ...opts } as any,
  )
}

// ═══════════════════════════════════════════════════
//  1. loader：views / agents 不再被识别
// ═══════════════════════════════════════════════════

describe("loader：views / agents 字段不再识别", () => {
  test("普通 workflow 不含 views / agents 字段", () => {
    const wf = loadWorkflow(BASE_YAML)
    expect(wf.views).toBeUndefined()
    expect(wf.agents).toBeUndefined()
  })

  test("YAML 中仍写 views / agents 块 → 不再解析（静默忽略，不抛错）", () => {
    const wf = loadWorkflow(`
${BASE_YAML}
views:
  gate: "GATE {{phase}}"
agents:
  developer:
    role: 开发
`)
    expect(wf.views).toBeUndefined()
    expect(wf.agents).toBeUndefined()
    // 引擎状态文案仍走代码硬编码，不读 views 块
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "recommend", stepId: "verify", agents: ["reviewer"] }, "developer")
    expect(out).toContain("# ⛔ 阶段门禁")
    expect(out).not.toContain("GATE")
  })
})

// ═══════════════════════════════════════════════════
//  2. gate / checkpoint / terminal 硬编码
// ═══════════════════════════════════════════════════

describe("引擎状态视图：gate / checkpoint / terminal 硬编码", () => {
  test("gate 硬编码门禁文案（含动态值）", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "recommend", stepId: "verify", agents: ["reviewer"] }, "developer")
    expect(out).toContain("# ⛔ 阶段门禁")
    expect(out).toContain("当前阶段为 **review**（step `verify`），未轮到你（**developer**）执行。")
    expect(out).toContain("当前预期角色为：`reviewer`")
  })

  test("checkpoint 硬编码（round / step_id 插值）", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify", metadata: { _checkpoint: true } })
    const out = render(item, wf, { status: "checkpoint", stepId: "verify", checkpoint: { retryCount: 3 } }, "reviewer")
    expect(out).toContain("检查点（第 3 轮）")
    expect(out).toContain('step_id: "verify"')
    expect(out).toContain("continue / giveup")
  })

  test("terminal 硬编码（message 缺省回退）", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "terminal", stepId: "verify", agents: [] }, "reviewer")
    expect(out).toContain("# 🏁 当前 step 已通过")
    expect(out).toContain("沿 transitions.on_pass 推进")
  })
})

// ═══════════════════════════════════════════════════
//  3. blocked / blocked_agent
// ═══════════════════════════════════════════════════

describe("blocked：轮次 agent 用 blocked_agent，非轮次 agent 用 blocked", () => {
  test("非轮次 agent → 通用 blocked 文案", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "blocked", stepId: "verify", agents: [], blockedReason: "门禁拦截" }, "someone")
    expect(out).toContain("# ⛔ 当前无法推进（blocked）")
    expect(out).toContain("**原因**: 门禁拦截")
  })

  test("轮次 agent → blocked_agent 文案", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "blocked", stepId: "verify", agents: [], blockedReason: "门禁拦截" }, "reviewer")
    expect(out).toContain("# ⛔ 当前 step 阻塞中，等待编排处理")
    expect(out).toContain("等待编排者解除阻塞")
  })
})

// ═══════════════════════════════════════════════════
//  4. 终态 + worktree_not_ready
// ═══════════════════════════════════════════════════

describe("终态与 worktree 未就绪硬编码", () => {
  test("done（已完成 / 待收尾）与 cancelled", () => {
    const wf = loadWorkflow(BASE_YAML)
    const done = render(makeItem({ phase: "done", currentStep: null, metadata: { completed_at: "2026-01-01" } }), wf, {}, "primary")
    expect(done).toContain("# ✅ 任务组已完成")
    expect(done).toContain("**完成时间**: 2026-01-01")

    const pending = render(makeItem({ phase: "done", currentStep: null }), wf, {}, "primary")
    expect(pending).toContain("任务组已完成，待收尾")
    expect(pending).toContain("opx_orch_complete_task_group")
    expect(pending).not.toContain("完成时间")

    const cancelled = render(makeItem({ phase: "cancelled", currentStep: null }), wf, {}, "primary")
    expect(cancelled).toContain("任务组已取消")
  })

  test("worktree_not_ready：未就绪拒绝执行", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "in_progress", currentStep: "implement" })
    const out = render(item, wf, { status: "recommend", stepId: "implement", agents: ["developer"] }, "developer", { tg: { worktreePath: "" } })
    expect(out).toContain("# ⛔ worktree 未就绪，当前拒绝执行")
    expect(out).toContain("opx_orch_set_worktree")
    expect(out).not.toContain("# ✅ 当前轮到你执行")
  })
})

// ═══════════════════════════════════════════════════
//  5. orchestrator 分派视图
// ═══════════════════════════════════════════════════

describe("orchestrator 分派视图硬编码", () => {
  test("推进阻塞 + 分派子代理（多子代理行）+ 状态不一致", () => {
    const wf = loadWorkflow(BASE_YAML)
    // 推进阻塞 + 分派子代理
    const item = makeItem({ phase: "review", currentStep: "verify", metadata: { _advance_block_reason: "原因A" } })
    const out = render(item, wf, { status: "recommend", stepId: "verify", agents: ["reviewer", "other"] }, "primary")
    expect(out).toContain("**推进阻塞**: 原因A")
    expect(out).toContain("分派子代理：`reviewer`、`other`。")
    expect(out).toContain("多子代理相互独立")

    // 状态不一致：rec.agents 空 + failed 残留 tag
    const item2 = makeItem({ phase: "review", currentStep: "verify", tags: { "verify:reviewer": "failed" } })
    const out2 = render(item2, wf, { status: "recommend", stepId: "verify", agents: [] }, "primary")
    expect(out2).toContain("⚠️ 状态不一致")
    expect(out2).toContain("失败维度：`reviewer`")
  })

  test("主仓库污染渲染", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(
      item, wf,
      { status: "recommend", stepId: "verify", agents: ["reviewer"] },
      "primary",
      { mainPollution: { repoRoot: "/repo", files: ["a.md", "b.md"] } },
    )
    expect(out).toContain("## ⚠️ 主仓库 openspec 污染")
    expect(out).toContain("检测到主仓库 `/repo` 下 openspec 文档存在未提交变更")
    expect(out).toContain("- `a.md`")
    expect(out).toContain("- `b.md`")
  })

  test("orchestrator blocker 汇总（含状态）", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({
      phase: "review", currentStep: "verify",
      metadata: {
        blockers: [
          { id: "b1", sourceRole: "architect", taskId: null, category: "cat", description: "d1", status: "resolved", userResponse: "ok" },
          { id: "b2", sourceRole: "developer", taskId: "1", category: "cat2", description: "d2", status: "awaiting_user", userResponse: null },
        ],
      },
    })
    const out = render(item, wf, { status: "recommend", stepId: "verify", agents: ["reviewer"] }, "primary")
    expect(out).toContain("## Blocker")
    expect(out).toContain("- Blocker #b1 | ✓ 已解决 | cat")
    expect(out).toContain("- Blocker #b2 | ⏳ 待处理 | cat2")
    expect(out).toContain("用户答复：ok")
    expect(out).toContain("Task #1")
  })

  test("分派前置：worktree 未就绪时不给出分派指令", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "review", currentStep: "verify" })
    const out = render(item, wf, { status: "recommend", stepId: "verify", agents: ["reviewer"] }, "primary", { tg: { worktreePath: "" } })
    expect(out).toContain("分派前置条件未满足")
    expect(out).not.toContain("分派子代理：")
  })
})

// ═══════════════════════════════════════════════════════════════
//  6. 执行视图：baseRef 为空时省略「变更范围」指引（status.ts:389-391 分支）
// ═══════════════════════════════════════════════════════════════

describe("执行视图：baseRef 分支控制「变更范围」指引", () => {
  test("tg.baseRef 为空/undefined → 不含变更范围文案；有 baseRef → 包含", () => {
    const wf = loadWorkflow(BASE_YAML)
    const item = makeItem({ phase: "in_progress", currentStep: "implement" })
    const rec = { status: "recommend", stepId: "implement", agents: ["developer"] } as any
    // baseRef undefined → status.ts:389 `if (tg.worktreePath && tg.baseRef)` 分支省略该指引步骤
    const noBase = render(item, wf, rec, "developer", { tg: { worktreePath: "/wt", baseRef: undefined } })
    expect(noBase).toContain("# ✅ 当前轮到你执行")
    expect(noBase).not.toContain("变更范围")
    // baseRef 有值 → 指引步骤与 Worktree 区块变更范围命令均渲染
    const withBase = render(item, wf, rec, "developer")
    expect(withBase).toContain("变更范围")
    expect(withBase).toContain("diff --name-only")
  })
})

// ═══════════════════════════════════════════════════════════════
//  7. 开发者必做项申报渲染单元（simple 验证分流：quality_review 视图证据锚点）
// ═══════════════════════════════════════════════════════════════

describe("renderDevMustDoDeclaration 开发者必做项申报渲染", () => {
  const archive = (checks: unknown) => ({ must_do_checks_by_step: { implement: checks } })

  test("多项申报（完成 + 未完成）→ 逐项渲染必做项、状态与证据/降级理由", () => {
    const out = renderDevMustDoDeclaration(archive([
      { step: "compile", completed: true, evidence: "mvn compile 执行通过" },
      { step: "coverage", completed: false, skip_reason: '{"item":"coverage","category":"env_unavailable","adjudication":"env_unavailable","note":"平台不可用"}' },
    ])).join("\n")
    expect(out).toContain("## 开发者必做项申报（implement）")
    expect(out).toContain("**compile**：已完成 — mvn compile 执行通过")
    expect(out).toContain("**coverage**：未完成 — 降级理由：")
    expect(out).toContain("平台不可用")
  })

  test("step 名带说明（compile: ...）按首段 token 渲染", () => {
    const out = renderDevMustDoDeclaration(archive([
      { step: "deep_scan: 核验 dev 申报", completed: true, evidence: "抽验 2 条命中项真实存在" },
    ])).join("\n")
    expect(out).toContain("**deep_scan**：已完成")
  })

  test("completed=true 但 evidence 缺失 → 标注未附证据（不静默留空）", () => {
    const out = renderDevMustDoDeclaration(archive([{ step: "compile", completed: true }])).join("\n")
    expect(out).toContain("(未附证据)")
  })

  test("无存档 / 空数组 / 非法形态 → 返回空数组（不渲染空区块）", () => {
    expect(renderDevMustDoDeclaration({})).toEqual([])
    expect(renderDevMustDoDeclaration(archive([]))).toEqual([])
    expect(renderDevMustDoDeclaration({ must_do_checks_by_step: "bad" })).toEqual([])
    expect(renderDevMustDoDeclaration({ must_do_checks_by_step: { verify_tool: [{ step: "x", completed: true }] } })).toEqual([])
  })
})

// ═══════════════════════════════════════════════════════════════
//  8. 部署注意点提取（终态视图「部署注意事项」区块的实施补充点数据源）
// ═══════════════════════════════════════════════════════════════

describe("extractDeploymentNoteLines 部署注意点提取", () => {
  test("从 metadata.deployment_notes 逐条提取（顺序保持，首尾空白去除）", () => {
    expect(
      extractDeploymentNoteLines({
        deployment_notes: ["  新增配置项 deploy.switch 需在部署前开启  ", "数据结构变更脚本须先于服务发布执行"],
      }),
    ).toEqual(["新增配置项 deploy.switch 需在部署前开启", "数据结构变更脚本须先于服务发布执行"])
  })

  test("空串 / 非字符串条目跳过（不产生空行）", () => {
    expect(extractDeploymentNoteLines({ deployment_notes: ["", "   ", 42, "有效条目"] })).toEqual(["有效条目"])
  })

  test("无该字段 / 空数组 / 非数组 → 返回空数组", () => {
    expect(extractDeploymentNoteLines({})).toEqual([])
    expect(extractDeploymentNoteLines({ deployment_notes: [] })).toEqual([])
    expect(extractDeploymentNoteLines({ deployment_notes: "不是数组" })).toEqual([])
    // 旧字段（self_check_results 行前缀约定）已废弃，不再参与提取
    expect(extractDeploymentNoteLines({ self_check_results: "部署注意点: 旧约定行" })).toEqual([])
  })

  test("申报契约防漂移：两模式 workflow 的 implement instructions 均以 deployment_notes 参数申报部署注意点", () => {
    // 申报端（workflow 配置）与提取端（views.ts 的 metadata.deployment_notes）同源，任一侧改名会在此失败
    for (const path of [TASK_WORKFLOW_PATH, SIMPLE_WORKFLOW_PATH]) {
      const impl = loadWorkflowFile(path).stepMap.get("implement")
      expect(impl).toBeDefined()
      const declared = (impl!.step.instructions ?? []).filter(
        (i) => i.includes("部署注意点") && i.includes("deployment_notes"),
      )
      expect(declared.length).toBeGreaterThanOrEqual(1)
    }
  })
})

