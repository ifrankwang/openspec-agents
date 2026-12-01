/**
 * 占位符插值 + common/step 语义渲染测试。
 *
 * 覆盖：
 * 1. interpolateText：白名单 key 替换（含 allowed_packages / notes）/ 未知 key 保留原文 / ctx 缺值降级不抛错
 * 2. step.id → 上下文渲染类型路由：5 类 step（analyze/implement/verify_tool/verify_task/verify_quality）渲染对应上下文
 * 3. common + step 约束合并渲染：common.constraints 在前、step.constraints 在后，经插值注入动态值
 * 4. implement 视图 allowed_directories + allowed_packages + notes 注入（有值替换 / 空值渲染为「无额外说明」）
 * 5. instructions 渲染：common.instructions 继承 + step.instructions 追加（编号步骤）
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { interpolateText } from "../src/core/views"
import { loadWorkflow } from "../src/core/workflow/loader"
import { renderWorkflowStatusView } from "../src/core/workflow/status"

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

function makeIssue(id: string, overrides: Record<string, unknown> = {}): any {
  return {
    id: `issue:${id}`,
    source: "openspec",
    type: "issue",
    title: `issue ${id}`,
    description: `issue ${id} 描述`,
    phase: "todo",
    suspended: false,
    currentStep: null,
    tags: {},
    metadata: { source_phase: "tool", dimension: "style" },
    children: [],
    labels: [],
    severity: "Low",
    ...overrides,
  }
}

function makeTask(id: string, title: string, overrides: Record<string, unknown> = {}): any {
  return {
    id,
    source: "openspec",
    type: "task",
    title,
    description: "d",
    phase: "review",
    suspended: false,
    currentStep: null,
    tags: {},
    metadata: { specTrace: "spec-a" },
    children: [],
    labels: [],
    ...overrides,
  }
}

/** 直接渲染 working 视图（默认读取仓库 task.yaml；simple 模式传 task-simple.yaml），聚焦 status 渲染逻辑。 */
function renderWorking(item: any, stepId: string, agent: string, workflowFile = "task.yaml"): string {
  const workflow = loadWorkflow(readFileSync(join(import.meta.dir, "../assets/workflows", workflowFile), "utf8"))
  const state = {
    changeId: "cid", isolationNamespace: "ns", taskGroupId: "1", baseBranch: "main",
    workItems: [item], createdAt: "", updatedAt: "",
  }
  const tg = { worktreePath: "/wt", branchName: "b", baseRef: "base" }
  return renderWorkflowStatusView(
    item,
    workflow,
    { status: "recommend", stepId, agents: [agent] },
    { agent, orchestrator: false },
    { state, tg } as any,
  )
}

// ═══════════════════════════════════════════════════
//  1. interpolateText 占位符插值
// ═══════════════════════════════════════════════════

describe("interpolateText 占位符插值", () => {
  test("白名单 key 替换为 ctx 值（含 allowed_packages / notes）", () => {
    expect(interpolateText("目录：{{allowed_directories}}｜包：{{allowed_packages}}｜notes：{{notes}}", {
      allowed_directories: "src, lib", allowed_packages: "com.t", notes: "坑位提醒",
    })).toBe("目录：src, lib｜包：com.t｜notes：坑位提醒")
    expect(
      interpolateText("{{worktree_path}}|{{change_id}}|{{step_id}}|{{phase}}|{{agent}}", {
        worktree_path: "/wt", change_id: "c1", step_id: "implement", phase: "in_progress", agent: "openspec-developer",
      })
    ).toBe("/wt|c1|implement|in_progress|openspec-developer")
  })

  test("未知 key 保留原文（不替换）", () => {
    expect(interpolateText("a {{secret}} b", { secret: "x" })).toBe("a {{secret}} b")
    expect(interpolateText("{{not_in_whitelist}}", {})).toBe("{{not_in_whitelist}}")
  })

  test("ctx 缺值降级不抛错，保留原文", () => {
    expect(interpolateText("允许目录：{{allowed_directories}}", {})).toBe("允许目录：{{allowed_directories}}")
    expect(interpolateText("{{worktree_path}}/{{change_id}}", { change_id: "c" })).toBe("{{worktree_path}}/c")
  })
})

// ═══════════════════════════════════════════════════
//  2. step.id 路由：5 类 step 渲染对应上下文
// ═══════════════════════════════════════════════════

describe("renderStepContext step.id 路由", () => {
  test("analyze（step.id=analyze）：渲染 Blocker 区块", () => {
    const item = makeItem({
      phase: "todo",
      currentStep: "analyze",
      metadata: {
        blockers: [{
          id: "b1", sourceRole: "openspec-architect", taskId: null, category: "architecture_design",
          description: "接口契约未定", evidence: "E", attemptedActions: "A", options: [],
          status: "awaiting_user", userResponse: null, architectConclusion: null,
        }],
      },
    })
    const out = renderWorking(item, "analyze", "openspec-architect")
    expect(out).toContain("## Blocker")
    expect(out).toContain("接口契约未定")
    expect(out).toContain("blocker_updates")
  })

  test("implement（step.id=implement）：渲染约束区块 + 待修复 children", () => {
    const item = makeItem({
      phase: "in_progress",
      currentStep: "implement",
      metadata: { execution_boundary: { allowed_directories: ["src"], allowed_packages: ["com.t"], notes: "" } },
      children: [makeIssue("1", { severity: "Medium" })],
    })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("## 约束")
    expect(out).toContain("允许变更目录范围：src")
    expect(out).toContain("Issue (待修复 · Low 及以上，必办)")
    expect(out).toContain("实施前识别 spec 描述的一并操作行为组")
  })

  test("verify_tool（step.id=verify_tool → review_tool）：渲染 tool 层 children 清单", () => {
    const item = makeItem({
      phase: "review",
      currentStep: "verify_tool",
      children: [
        makeIssue("1", { phase: "review", metadata: { source: "openspec-reviewer-tool", source_phase: "tool", dimension: "style" } }),
        makeIssue("2", { metadata: { source: "openspec-reviewer-tool", source_phase: "tool", dimension: "style", exempt_request: { requestedBy: "developer" } } }),
      ],
    })
    const out = renderWorking(item, "verify_tool", "openspec-reviewer-tool")
    expect(out).toContain("Issue (待复核)")
    expect(out).toContain("Issue (待裁定是否可豁免)")
  })

  test("verify_task（step.id=verify_task → review_task）：渲染待验证 Task 清单 + task 层 Issue 主区块", () => {
    const item = makeItem({
      phase: "review",
      currentStep: "verify_task",
      children: [
        makeTask("1", "Task one"),
        makeIssue("2", { phase: "review", metadata: { source: "openspec-reviewer-task", source_phase: "task", dimension: "style" } }),
      ],
    })
    const out = renderWorking(item, "verify_task", "openspec-reviewer-task")
    expect(out).toContain("Task (待验证)")
    expect(out).toContain("Task one")
    expect(out).toContain("## Issue (待复核)")
    expect(out).toContain("issue 2 描述")
  })

  test("verify_quality（step.id=verify_quality → review_quality）：按 ctxAgent 维度过滤渲染本维 children", () => {
    const item = makeItem({
      phase: "review",
      currentStep: "verify_quality",
      children: [
        makeIssue("1", { phase: "review", metadata: { source: "openspec-reviewer-style", source_phase: "quality", dimension: "style", file: "src/c.ts", line: 5 } }),
        makeIssue("2", { phase: "review", severity: "Critical", metadata: { source: "openspec-reviewer-architecture", source_phase: "quality", dimension: "architecture" } }),
      ],
    })
    const out = renderWorking(item, "verify_quality", "openspec-reviewer-style")
    expect(out).toContain("## Issue (待复核)")
    expect(out).toContain("issue 1 描述")
    // architecture 维度 child 不可见
    expect(out).not.toContain("issue 2 描述")
  })
})

// ═══════════════════════════════════════════════════
//  3. common + step 语义渲染（constraints / instructions）
// ═══════════════════════════════════════════════════

describe("common + step 语义渲染", () => {
  test("implement：common/step 约束合并（allowed_directories / allowed_packages / notes 有值替换）", () => {
    const item = makeItem({
      phase: "in_progress",
      currentStep: "implement",
      metadata: { execution_boundary: { allowed_directories: ["src", "lib"], allowed_packages: ["com.t"], notes: "坑位提醒" } },
    })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("## 约束")
    // common.constraints 在前（worktree_path 已插值）
    expect(out).toContain("所有 edit/write 操作限定在 /wt 内，严禁修改主仓库路径下的文件")
    expect(out).toContain("不跳步骤、不自行推断阶段流转，next-step 以 opx_status 为准")
    // step.constraints 在后（allowed_directories / allowed_packages / notes 注入）
    expect(out).toContain("允许变更目录范围：src, lib")
    expect(out).toContain("允许引用包范围：com.t")
    expect(out).toContain("实施前请注意遵守：坑位提醒")
    expect(out).not.toContain("{{allowed_directories}}")
    expect(out).not.toContain("{{allowed_packages}}")
    expect(out).not.toContain("{{notes}}")
    // 去重：opx_orch_* 禁令仅 common 一次（step 级重复短语已删除）
    expect(out.match(/opx_orch_\*/g)?.length).toBe(1)
  })

  test("implement：notes 留空 → 约束渲染为「无额外说明」，不出现字面 {{notes}}", () => {
    const item = makeItem({
      phase: "in_progress",
      currentStep: "implement",
      metadata: { execution_boundary: { allowed_directories: ["src"], allowed_packages: ["com.t"], notes: "" } },
    })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("实施前请注意遵守：无额外说明")
    expect(out).not.toContain("{{notes}}")
  })

  test("implement：执行边界缺失 → 渲染「整个 worktree」默认文案，不出现字面占位符", () => {
    const item = makeItem({ phase: "in_progress", currentStep: "implement" })
    const out = renderWorking(item, "implement", "openspec-developer")
    // 边界由提案阶段产出到 clarify.md、init 解析后落 metadata；缺失时按「整个 worktree」降级
    expect(out).toContain("允许变更目录范围：整个 worktree（未从 clarify.md 解析到执行边界）")
    expect(out).toContain("允许引用包范围：不适用（未产出执行边界）")
    expect(out).toContain("实施前请注意遵守：无额外说明")
    expect(out).not.toContain("{{allowed_directories}}")
    expect(out).not.toContain("{{allowed_packages}}")
    expect(out).not.toContain("{{notes}}")
    // common.constraints 中 worktree_path 有值 → 已插值
    expect(out).toContain("所有 edit/write 操作限定在 /wt 内")
    // 指令层同步给出边界来源与降级口径
    expect(out).toContain("执行边界以视图为准（来源 clarify.md，未解析到时默认整个 worktree）")
  })

  test("task-simple：implement 约束边界占位符按 clarify.md 边界插值，缺失时回落默认文案", () => {
    const withBoundary = makeItem({
      phase: "in_progress",
      currentStep: "implement",
      metadata: { execution_boundary: { allowed_directories: ["src"], allowed_packages: ["com.t"], notes: "坑位提醒" } },
    })
    const out = renderWorking(withBoundary, "implement", "openspec-developer", "task-simple.yaml")
    expect(out).toContain("允许变更目录范围：src")
    expect(out).toContain("允许引用包范围：com.t")
    expect(out).toContain("实施前请注意遵守：坑位提醒")
    expect(out).not.toContain("{{allowed_directories}}")
    expect(out).not.toContain("{{allowed_packages}}")
    expect(out).not.toContain("{{notes}}")

    // 未解析到 clarify.md 边界：两种模式共用 status.ts 缺省回落，不出现字面占位符
    const withoutBoundary = makeItem({ phase: "in_progress", currentStep: "implement" })
    const out2 = renderWorking(withoutBoundary, "implement", "openspec-developer", "task-simple.yaml")
    expect(out2).toContain("允许变更目录范围：整个 worktree（未从 clarify.md 解析到执行边界）")
    expect(out2).toContain("允许引用包范围：不适用（未产出执行边界）")
    expect(out2).toContain("实施前请注意遵守：无额外说明")
    expect(out2).not.toMatch(/\{\{allowed_(directories|packages)\}\}|\{\{notes\}\}/)
  })

  test("instructions：common 继承 + step 追加（编号步骤）", () => {
    const item = makeItem({ phase: "in_progress", currentStep: "implement" })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("## 操作指引")
    // common.instructions 继承（worktree_path 插值）
    expect(out).toContain("调用 opx_status 获取动态上下文（/wt、变更范围、上轮会话摘要）")
    expect(out).toContain("按 Skill 加载清单逐项加载列出的 skill（不可跳步）并遵循其全部规范")
    expect(out).toContain("完成后调用 opx_agent_submit 提交裁决或失败上报")
    // step.instructions 追加
    expect(out).toContain("按 Task 项顺序逐个实现，聚焦当前子任务，不超出执行边界")
    // 修复闭环指引（P1）：fixed_issue_ids 上报进入待复核 + blocking issue 全覆盖门禁
    expect(out).toContain("修复完成的 issue 经 fixed_issue_ids 上报后进入待复核（review）状态，终态由报源 reviewer 复核裁定")
    // blocker 消费闭环指引：resolved 由架构裁决者在 analyze 回退步骤处理，dev 凭留痕重新申报
    expect(out).toContain("blocker 上报后：有人值守经 question 向用户确认处理方式；无人值守按视图「确认模式」标识自行裁决")
    expect(out).toContain("blocker 的 resolved 由架构裁决者在 analyze 回退步骤处理，你无需自行 resolve")
    expect(out).toContain("人工执行任务凭视图 Blocker 留痕（resolved 且 user_response 记录确认/裁决结论）列入 completed_task_ids 重新提交")
    expect(out).toContain("提交 opx_agent_submit：passed 提交前须将全部已完成（含被驳回后修复的）子任务列入 completed_task_ids（数字 id 如 1、2，或任务编号如 1.1）申报，全部子任务已验证时可省略；无法完成或人工执行的任务不得虚报，应经 verdict=failed + blocker 上报后凭留痕申报；不可修 issue 申请豁免（exempt_issue_ids）")
    // 提交引导步骤仍在（硬编码收尾步骤）
    expect(out).toContain("全部完成 → commit →")
  })

  test("analyze：blocker 裁决 + 边界修订语义（不做文档复核）+ constraints", () => {
    const item = makeItem({ phase: "todo", currentStep: "analyze" })
    const out = renderWorking(item, "analyze", "openspec-architect")
    // analyze 有自己的 constraints（与 common 合并）
    expect(out).toContain("## 约束")
    expect(out).toContain("只处理当前任务组的 blocker 与执行边界修订，不做全量文档复核")
    expect(out).toContain("所有 edit/write 操作限定在 /wt 内")
    // instructions：common 继承 + blocker 回退落点职责（裁决 / 确认 / 边界修订）
    expect(out).toContain("处理 implement 上报的 blocker：逐条核对 category / description / evidence")
    expect(out).toContain("需用户拍板的问题由你直接确认：有人值守时用 question 工具向用户提问")
    expect(out).toContain("经 blocker_updates 逐条置 resolved（user_response 填确认/裁决结论与处理方式）")
    expect(out).toContain("需要调整实施范围时修订执行边界：经 execution_boundary 提交（仅在需要变更时提交，未变更不提交）")
    // 文档复核/架构模式审查已前移到提案阶段，analyze 不再承担
    expect(out).toContain("本步骤不做文档一致性复核与架构模式审查（已前移到提案阶段架构审查）")
    expect(out).not.toContain("必传参数 execution_boundary")
    expect(out).not.toContain("按评估维度逐项审查 design.md")
    // 确认模式在 analyze 视图渲染（有人值守/无人值守）
    expect(out).toContain("## 确认模式")
    // 构建验证句不对 analyze 渲染
    expect(out).not.toContain("构建验证")
  })
})

// ═══════════════════════════════════════════════════
//  4. 操作层指引补全：文档读取 / 工具调用边界 / verdict 门禁
// ═══════════════════════════════════════════════════

describe("step 操作层指引补全", () => {
  test("common：文档读取路径 / AGENTS.md / opx_orch_* 禁令 / 变更范围命令", () => {
    const item = makeItem({ phase: "in_progress", currentStep: "implement" })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("读取 `/wt/openspec/changes/cid/` 下的相关文档：tasks.md")
    expect(out).toContain("按行内 `[spec:xxx]` 溯源定位 specs/ 下相关 spec.md")
    expect(out).toContain("阅读 `/wt/AGENTS.md` 项目规范")
    expect(out).toContain("禁止调用任何 opx_orch_* 工具（编排者专属）")
    expect(out).toContain("以视图「变更范围」命令产出的文件清单作为本次实施/修改范围；审查/报告范围按各 step 指令执行")
    expect(out).not.toContain("<baseRef>")
    expect(out).toContain("git -C /wt diff --name-only")
  })

  test("analyze：blocker 裁决职责 / 用户确认模式 / 工具调用边界 / 不做全量文档复核", () => {
    const item = makeItem({ phase: "todo", currentStep: "analyze" })
    const out = renderWorking(item, "analyze", "openspec-architect")
    expect(out).toContain("blocker 属方案/设计缺口时，判断是否需回提案流程修订规划文档")
    expect(out).toContain("不得在本步骤重写 design.md / proposal.md / specs（规划文档修改归提案流程）")
    expect(out).toContain("工具调用边界：仅可调用 opx_status、opx_agent_submit、question（需用户拍板时使用）")
    expect(out).toContain("只处理当前任务组的 blocker 与执行边界修订，不做全量文档复核")
    // 文档一致性复核 / 架构模式审查 / 规则边界推演已前移到提案阶段，不再渲染到 analyze 指引
    expect(out).not.toContain("校验 design.md 与 tasks.md、specs/ 下相关 spec.md 的一致性")
    expect(out).not.toContain("校验设计文档与任务前提的一致性，评估架构模式合规性")
    expect(out).not.toContain("notes 仅填实施建议（关键坑位/组件复用/边缘场景/框架应用/通用做法），不重复目录与包路径，无补充时留空")
  })

  test("implement：文档读取 / 环境问题代码层解决 / issue 修复范围 / blocker 字段", () => {
    const item = makeItem({
      phase: "in_progress",
      currentStep: "implement",
      metadata: { execution_boundary: { allowed_directories: ["src"], allowed_packages: ["com.t"], notes: "" } },
    })
    const out = renderWorking(item, "implement", "openspec-developer")
    expect(out).toContain("tasks.md 当前任务组任务项 + `[spec:xxx]` 溯源 specs/ 下相关 spec.md（需求细节与验收标准）")
    expect(out).toContain("存在时读取 clarify.md（架构方向结论）")
    expect(out).toContain("环境/基础设施问题（schema 缺失、DDL 未执行、依赖未安装）应通过 migration/初始化脚本等代码层面解决")
    expect(out).toContain("仅生产级凭据、真实第三方资源、人工运维才走 blocker/豁免")
    expect(out).toContain("issue 指向文件的目录已并入执行边界，修复这些文件（含回归引入问题）不算越界；issue 的 file 字段指向 openspec/changes/ 下文档时，按该 issue 要求修复对应文档同样不算越界（仅限该 issue 指定文件，不得扩大范围）")
    expect(out).toContain("reviewer 的 boundary_expansion 已并入边界")
    expect(out).toContain("以 verdict=failed 提交 blocker（含 source_role、task_id、category、description、evidence、attempted_actions、options）")
    // 禁改设计文档（step 级仅保留该专属约束，opx_orch_* 禁令已在 common）；唯一例外：issue 指向 openspec/changes/ 下文档
    expect(out).toContain("禁用 edit/write 修改 `/wt/openspec/changes/` 下任何文档（spec/design/tasks/clarify）")
    expect(out).toContain("唯一例外：所提交 fixed_issue_ids 中某 issue 的 file 字段指向该目录下文档时，仅允许按该 issue 的要求修改对应文档，不得扩大范围")
    expect(out).toContain("本约束为提示词级约束，工具层不校验实际改动的文件")
    expect(out).not.toContain("禁止调用任何 opx_orch_* 工具（编排者专属）；禁用")
  })

  test("verify_tool：工具检查全量 / 跨维归因 / 待裁定 / 工具边界 / passed 门禁", () => {
    const item = makeItem({ phase: "review", currentStep: "verify_tool" })
    const out = renderWorking(item, "verify_tool", "openspec-reviewer-tool")
    expect(out).toContain("全部确定性工具检查（代码格式/架构约束/静态分析/单元测试编译/深度扫描——按必做清单中的对应项逐项执行并逐项申报）")
    expect(out).toContain("报 issue 时必须显式声明归因维度 dimension（style/architecture/performance/security/maintainability）")
    expect(out).toContain("当发现修复需要调整 openspec/changes/ 下文档时，所报 issue 的 file 字段必须指向目标文档")
    expect(out).toContain("有实质变更时，工具检查及 issue 报告覆盖全量代码；非本轮变更文件的工具违规同样必须映射为 issue（提报前先对照项目级豁免清单：命中清单且规则、文件、行号均未变化的存量问题不得重复提报；规则变更、位置移动或新引入的仍按原严重级别上报），不得以不在变更清单或未越界修改为由丢弃")
    expect(out).toContain("对视图「待裁定是否可豁免」区块中的豁免申请经 exempt_adjudications 裁定（dismissed/rejected）")
    expect(out).toContain("工具调用边界：仅可调用 opx_status、opx_agent_submit、question（需要用户协助处理时）")
    expect(out).not.toContain("；禁止 opx_orch_*")
    expect(out).toContain("即使无 issue 也必须提交 verdict=passed（不通过必须有至少一个 Low+ issue 作为理由）")
    expect(out).toContain("Info 级 issue 的 description/suggestion 禁止阶段/时机表述（如'可后续处理'）")
  })

  test("implement / verify_tool：压制手段约束与判定指引渲染", () => {
    const implOut = renderWorking(makeItem({ phase: "in_progress", currentStep: "implement" }), "implement", "openspec-developer")
    // implement：不得静默压制，确需压制须附理由并申报豁免（新增 instruction + constraint bullet 渲染）
    expect(implOut).toContain("确定性质量工具检查出的问题不得以压制手段（压制注解/注释抑制/规则排除配置/平台状态标注/构建跳过开关等）静默规避")
    expect(implOut).toContain("禁止以压制手段静默规避确定性质量工具问题：压制必须附明确理由并经豁免申请流程裁定")

    const vtOut = renderWorking(makeItem({ phase: "review", currentStep: "verify_tool" }), "verify_tool", "openspec-reviewer-tool")
    // verify_tool：压制视为豁免申请，判定门槛与理由要求（新增 instruction + constraint bullet 渲染）
    expect(vtOut).toContain("审查「本次变更证据」的区间 diff 与 git log，识别变更中新增的压制手段")
    expect(vtOut).toContain("视为豁免申请")
    expect(vtOut).toContain("压制类 issue 严重级别至少 Low")
  })

  test("verify_task：六项验证 / failed_tasks 上报 / 待裁定豁免 / 资源缺失 Low", () => {
    const item = makeItem({ phase: "review", currentStep: "verify_task" })
    const out = renderWorking(item, "verify_task", "openspec-reviewer-task")
    expect(out).toContain("逐项验证：①task 产出完整性 ②启动服务并检查健康 ③按 change 业务链路清单逐条执行测试并核验（接口测试或端到端测试，按会话技术栈对应；每条链路由真实入口起步、按业务顺序串联、末端断言后续查询字段内容与写入值逐字段一致，链路为空集时核验其声明依据）并审查质量（测试数据贴近业务语义，禁止无意义占位值） ④审查测试代码质量")
    expect(out).toContain("⑤业务行为真实性")
    // 仅测试代码变更豁免②③：instructions 追加的豁免 bullet 正常渲染（skip_reason 须结构化申报）
    expect(out).toContain("本次变更仅含测试代码（判定：视图「变更范围」文件清单全部命中已加载技术栈 skill 定义的测试代码路径，且无生产代码、接口契约、构建与测试配置等非测试文件）时，豁免②启动服务并检查健康与③按业务链路清单执行测试，仅验证①④；豁免时 must_do_checks 中②③置 completed=false，并以结构化 skip_reason 申报（格式：{\"item\":\"<对应验证项>\",\"category\":\"<降级类别>\",\"adjudication\":\"user_response|unattended_auto|env_unavailable\",\"note\":\"<说明>\"}），note 注明「本次变更仅含测试代码，豁免启动服务与测试执行」及判定依据")
    expect(out).toContain("有 task 未通过时必须 verdict=failed 并经 failed_tasks 上报（task_id + reason）；passed 时不允许提供 failed_tasks")
    expect(out).toContain("当发现修复需要调整 openspec/changes/ 下文档时，所报 issue 的 file 字段必须指向目标文档")
    expect(out).toContain("对视图「待裁定是否可豁免」区块中的豁免申请经 exempt_adjudications 裁定")
    expect(out).toContain("design.md 的 API 定义（请求/响应结构、数据模型）")
    expect(out).toContain("specs/ 下相关 spec.md（需求细节、验收标准与数据产出要求），用于准备测试数据与对照 API 合约")
    expect(out).toContain("工具调用边界：仅可调用 opx_status、opx_agent_submit；可 bash 启动服务/执行检查；禁止 edit/write 影响代码运行的内容；文档/注释等不影响代码运行的内容发现不一致/过时问题时直接修正，不为此报 issue")
    // 严重级别判例归属 agent.md，约束中不重复
    expect(out).not.toContain("缺少验证所需真实资源时最低记 Low")
    expect(out).not.toContain("；禁止 opx_orch_*")
    expect(out).toContain("即使无 issue / 无待验证 task 也必须提交 verdict=passed（不通过必须有至少一个 Low+ issue 作为理由）")
  })

  test("verify_quality：拓展审查 / 既有 issue 去重 / 禁确定性工具 / passed=false 需本维 Low+", () => {
    const item = makeItem({
      phase: "review",
      currentStep: "verify_quality",
      children: [
        makeIssue("1", { metadata: { source_phase: "quality", dimension: "style", file: "src/c.ts", line: 5 } }),
      ],
    })
    const out = renderWorking(item, "verify_quality", "openspec-reviewer-style")
    expect(out).toContain("以本轮 diff/变更文件为锚点结合 skill 规范与领域知识做拓展审查（skill 仅为最低基准）")
    expect(out).toContain("顺带发现的非本轮缺陷按本维度严重级别标准报 issue，禁止静默丢弃")
    expect(out).toContain("审查新 issue 前先查看视图「待复核」区块中的既有 issue（仅本维度报源），避免语义重复")
    expect(out).toContain("当发现修复需要调整 openspec/changes/ 下文档时，所报 issue 的 file 字段必须指向目标文档")
    // 豁免裁定指引：verify_quality 新增与 tool/task 同口径
    expect(out).toContain("对视图「待裁定是否可豁免」区块中的豁免申请经 exempt_adjudications 裁定（dismissed/rejected）")
    // 工具化反思步骤：报 issue 前先判断能否经确定性扫描工具配置收敛
    expect(out).toContain("报本维度新 issue 前先判断该问题能否通过调整确定性质量扫描工具配置")
    expect(out).toContain("可工具化")
    expect(out).toContain("工具改进 issue")
    expect(out).toContain("填 tool_eligible=true 并附 rule_draft 与 verify_command")
    expect(out).toContain("禁止运行确定性工具检查（包括但不限于 linter/formatter/静态分析/编译/测试/架构约束检查等）")
    // 追加澄清句不破坏原文匹配（运行权归 tool review 层）
    expect(out).toContain("运行权归 tool review 层，本约束不排斥基于已加载 skill 做工具化可行性判断并提交工具改进 issue")
    expect(out).toContain("工具调用边界：仅可调用 opx_status、opx_agent_submit；禁止 edit/write 影响代码运行的内容，仅输出审查报告；文档/注释等不影响代码运行的内容发现不一致/过时问题时直接修正，不为此报 issue")
    expect(out).not.toContain("；禁止 opx_orch_*")
    expect(out).toContain("即使无 issue 也必须提交 verdict=passed；passed=false 时必须有至少一个归属本维度的 Low+ issue 作为理由")
  })
})
