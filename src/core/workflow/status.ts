import type { OrchestrateState, TaskGroupState, BlockerItem, ExecutionBoundary, Dimension } from "../types.ts"
import type { WorkItem, StepConfig, WorkflowCommon, MustDoCatalog } from "./types.ts"
import { stepAgentIds, EXEMPT_REQUEST_KEY } from "./types.ts"
import { EXEMPTED_HIT_KEY, matchesExemption, exemptionTargetOfChild, pathMatchesGlob } from "../exemptions.ts"
import type { ExemptionRecord } from "../exemptions.ts"
import { checkSuppressionConsistency, collectSuppressionSnapshot } from "../suppression.ts"
import type { LoadedWorkflow } from "./loader.ts"
import type { EngineRecommendation } from "./engine.ts"
import type { DetectChangesResult } from "../git.ts"
import { getStepVerdict, isTerminalPhase, isBlockingSeverity, isFinalTaskGroup, phaseStepMismatch, REVIEW_STEP_TO_LAYER, blockingStepChildren } from "./engine.ts"
import { agentToReviewDimension, agentToReviewLayer, readIssueSource } from "../constants.ts"
import { resolveChildIssueFields } from "./reset.ts"
import { taskListOf, issueChildrenOf } from "../task-children.ts"
import {
  renderSkillSuggestions, renderWorktreeSection,
  renderAgentSummaries, renderDevMustDoDeclaration, renderTaskItem, formatFilePath, formatSeverity,
  isWorktreeReady, renderWorktreeNotReady, interpolateText, renderStateMismatchDiagnostic,
  extractDeploymentNoteLines,
} from "../views.ts"
import { taskGroupFromWorkItem } from "../derive.ts"
import { resolveStepMustDo, SKIP_REASON_FORMAT } from "../tools/gate.ts"
import { shapeCoverageWarnings } from "../../skills/stacks.ts"

export interface WorkflowStatusViewOptions {
  state: OrchestrateState
  tg: TaskGroupState
  /** 主仓库 openspec 污染诊断结果（56ddfe9 意图），orchestrator 分派视图渲染。 */
  mainPollution?: { repoRoot: string; files: string[] } | null
  /** verify_tool 的 reviewer-tool 工作视图变更检测结果（检查点增量检测，A4）；缺省 undefined 走全量。 */
  toolChanges?: DetectChangesResult
  /** 历史存量口径：本 change 中仍带 `exempted_hit` 标记的存量 issue 数（新流程命中即抑制、不再写该标记，
   *  因此该计数只反映历史状态，不代表本轮判定结果；供「豁免与抑制」区块标注口径，不参与门禁）。 */
  exemptedHits?: number
  /** 项目级跨 change 豁免清单条目（statusExecute 渲染前异步读取一次传入；renderChildIssue 逐条提示数据源，纯只读）。 */
  exemptionItems?: ExemptionRecord[]
}

/** 状态视图调用者信息：agent 名用于渲染归属，orchestrator 表示编排视角（各 agent 主代理）路由。 */
export interface StatusViewCaller {
  agent: string
  orchestrator?: boolean
  /** 调用者 agent 身份是否显式声明（MCP 形态下为是否携带 `_agent` 参数）。
   *  false 且落入编排视角时，分派视图渲染补传 `_agent` 的身份提示（MCP 子代理首查死锁兜底）。 */
  identityDeclared?: boolean
}

/**
 * 新流动态视图：按调用者角色 + 引擎推荐（recommendForItem）渲染。
 * - 终态（done/cancelled）：呈现已完成/已取消状态（见 renderTerminalPhase）
 * - checkpoint：呈现检查点状态 + continue/giveup 决策入口（复用既有文案）
 * - suspended / blocked / terminal：分别呈现暂停原因 / 阻塞原因 / step 已通过
 * - recommend：
 *   - 编排视角 → 分派视图（阶段进展 + children 统计 + blocker 汇总 + 下一步分派）
 *   - 调用者 ∈ 推荐 agents → ✅ 执行视图（skill 加载清单 + 按 step 渲染 children/blocker/会话摘要 + 操作指引）
 *   - 否则 → ⛔ 阶段门禁（复用既有 gate 文案）
 */
/**
 * 新流动态视图入口：旧会话（state 无 stacks）在视图顶部追加项目栈补齐指引，随后渲染常规视图。
 * 未固化项目栈的会话只加载通用 skill（过滤层按 null 处理），指引告知如何补齐并恢复进度。
 */
export function renderWorkflowStatusView(
  item: WorkItem,
  workflow: LoadedWorkflow,
  rec: EngineRecommendation,
  caller: StatusViewCaller,
  options: WorkflowStatusViewOptions,
): string {
  const body = renderWorkflowStatusViewCore(item, workflow, rec, caller, options)
  const notices: string[] = []
  if (options.state.stacks) {
    for (const warning of shapeCoverageWarnings(options.state.stacks)) {
      notices.push(`> ⚠️ ${warning}`)
    }
  } else {
    notices.push(
      "> **旧会话未固化项目栈**：当前只加载通用 skill，技术栈配套 skill 与其必做项不参与。",
      "> 补齐方式：调用 `opx_orch_init` 并携带 `project_stacks` / `project_frameworks`（可用 `recovery` 恢复当前进度）。",
    )
  }
  if (notices.length === 0) return body
  return [...notices, "", body].join("\n")
}

function renderWorkflowStatusViewCore(
  item: WorkItem,
  workflow: LoadedWorkflow,
  rec: EngineRecommendation,
  caller: StatusViewCaller,
  options: WorkflowStatusViewOptions,
): string {
  const ctxAgent = caller.agent
  // 状态异常（phase ↔ step 归属错位）最高优先级：子代理一律拒绝执行；
  // 编排视角继续走分派视图，由 renderOrchestratorDispatch 渲染 ⚠️ 诊断。
  if (phaseStepMismatch(item, workflow)) {
    if (!caller.orchestrator) {
      return renderStateMismatch(item, workflow)
    }
  }
  if (item.metadata["_checkpoint"] === true || rec.status === "checkpoint") {
    return renderCheckpoint(rec, workflow, item, options.state)
  }
  if (rec.status === "suspended") {
    return renderSuspended(item)
  }
  if (item.phase === "done" || item.phase === "cancelled") {
    return renderTerminalPhase(item, options.state, caller)
  }
  if (rec.status === "blocked") {
    if (caller.orchestrator) {
      return renderOrchestratorDispatch(options.state, item, workflow, rec, options.tg, options.mainPollution, caller.identityDeclared)
    }
    return renderBlocked(rec, item, workflow, ctxAgent)
  }
  if (rec.status === "terminal") {
    if (caller.orchestrator) {
      return renderOrchestratorDispatch(options.state, item, workflow, rec, options.tg, options.mainPollution, caller.identityDeclared)
    }
    return renderTerminal(rec)
  }
  if (caller.orchestrator) {
    return renderOrchestratorDispatch(options.state, item, workflow, rec, options.tg, options.mainPollution, caller.identityDeclared)
  }
  if (rec.agents.includes(ctxAgent)) {
    const step = rec.stepId ? (workflow.stepMap.get(rec.stepId)?.step ?? null) : null
    return renderAgentWorking(item, rec, step, workflow.common, ctxAgent, options.state, options.tg, workflow.mustDoCatalog, options.toolChanges, options.exemptedHits, exemptionHintCtx(options.exemptionItems), options.exemptionItems)
  }
  return renderGate(rec, item, ctxAgent)
}

/** 渲染期豁免清单提示上下文（纯只读，不写状态）：items 原始清单，逐条 issue 渲染时按共享匹配函数查找。 */
interface ExemptionHintCtx {
  items: ExemptionRecord[]
}

/** 豁免清单为空时不构建提示上下文（渲染链零额外开销）。 */
function exemptionHintCtx(items: ExemptionRecord[] | undefined): ExemptionHintCtx | undefined {
  if (!items || items.length === 0) return undefined
  return { items }
}

function renderCheckpoint(rec: EngineRecommendation, workflow: LoadedWorkflow, item: WorkItem, state?: OrchestrateState): string {
  const round = rec.checkpoint?.retryCount ?? "?"
  const step = rec.stepId ?? "(无)"
  const lines = [
    `# ⛔ 审查重试达到检查点（第 ${round} 轮）`,
    "",
    "需要用户决策。",
    `唯一动作：调用 \`opx_agent_submit({ step_id: "${step}", checkpoint_decision: "continue" })\`（continue / giveup 二选一）推进。`,
    "",
  ]
  // giveup 指引按当前 step 的生效清单渲染（与门禁共用 resolveStepMustDo 单一解析入口）：
  // 有清单时列出本 step 必做项与未覆盖项的降级申报要求（操作指引层面，不解释门禁内部实现）。
  const entry = rec.stepId ? workflow.stepMap.get(rec.stepId) : undefined
  const mustDoItems = resolveStepMustDo(entry?.step, state?.stacks ?? null)
  if (mustDoItems.length > 0) {
    lines.push("## 当前 step 的必做清单", "")
    for (const id of mustDoItems) {
      const desc = workflow.mustDoCatalog[id]?.description
      lines.push(`- \`${id}\`${desc ? `：${desc}` : ""}`)
    }
    lines.push("")
    lines.push("## giveup 申报要求", "")
    lines.push(
      `未覆盖的必做项须经 \`checkpoint_skip_reasons\` 逐项申报结构化降级理由（格式：\`${SKIP_REASON_FORMAT}\`），` +
      `缺理由 giveup 不会被受理；已按 step 存档申报的项不需重复提供。`,
      "",
    )
  }
  return lines.join("\n")
}

function renderSuspended(item: WorkItem): string {
  const reason = (item.metadata["suspend_reason"] as string) || "suspended"
  return [
    "# ⏸ WorkItem 已暂停",
    "",
    `- **原因**: ${reason}`,
    `- **当前 step**: \`${item.currentStep ?? "(无)"}\``,
    "",
    "暂停期间跳过调度，请结束当前会话，不执行任何操作。",
    "",
  ].join("\n")
}

/** 终态渲染：done 区分已完成（completed_at 已写）与待收尾；cancelled 呈现已取消。
 *  独立审查会话（kind=review）待收口时渲染审查结果报告视图（issue 按严重级别/维度/文件位置归并，
 *  只审模式的交付物）——fix=none 下 issue 停留 todo 态、step tag=failed、item=done 为合法组合，
 *  报告视图不渲染豁免/复核操作提示（该通道在只审模式下是死路，无修复者消费裁定结论）。
 *  change 会话两形态在编排视角下追加「部署注意事项」区块（见 renderDeploymentNotesSection），
 *  子代理视角维持既有文案。done 文案按「是否最后一个收口任务组」（isFinalTaskGroup，与 complete
 *  收口判定单一事实源）分流：非最后组仅本组完成（代码尚未落基准，不得误导为已收尾）；
 *  最后组已完成即 change 收口已合并。 */
function renderTerminalPhase(item: WorkItem, state?: OrchestrateState, caller?: StatusViewCaller): string {
  if (item.phase === "cancelled") {
    return [
      "# 🚫 任务组已取消",
      "",
      "- **说明**: 该 WorkItem 已取消，编排停止，请结束当前会话。",
      "",
    ].join("\n")
  }
  if (state?.kind === "review") {
    if (item.metadata["completed_at"] !== undefined) {
      return [
        "# ✅ 独立审查会话已完成",
        "",
        `- **完成时间**: ${item.metadata["completed_at"]}`,
        "",
        "审查结果摘要见收尾返回体（opx_orch_complete_task_group）。",
        "",
      ].join("\n")
    }
    const lines = [
      "# 🏁 独立审查已完成，待收尾",
      "",
      renderReviewReport(item),
      "",
      "全部审查层已收口。调用 `opx_orch_complete_task_group` 完成收尾（只审模式销毁 worktree 不合并，审并修模式合并回目标分支）。",
      "",
    ]
    return lines.join("\n")
  }
  const finalGroup = state ? isFinalTaskGroup(state, item) : true
  if (item.metadata["completed_at"] !== undefined) {
    return [
      "# ✅ 任务组已完成",
      "",
      `- **完成时间**: ${item.metadata["completed_at"]}`,
      "",
      finalGroup
        ? "本任务组为最后一个收口任务组，change 收口已完成：变更分支已合并回基准分支，编排已完成并收尾。"
        : `本任务组已完成，变更保留在 change 分支上，待全部任务组完成后统一收口合并。${cancelTaskGroupNote(state)}`,
      "",
      ...renderDeploymentNotesSection(state, item, caller),
    ].join("\n")
  }
  return [
    "# 🏁 任务组已完成，待收尾",
    "",
    "全部审核层已通过。",
    finalGroup
      ? "调用 `opx_orch_complete_task_group` 完成 change 收口（把变更分支合并回基准分支并清理）。"
      : "调用 `opx_orch_complete_task_group` 完成任务组收尾（变更保留在 change 分支，统一收口时合并）。",
    "",
    ...renderDeploymentNotesSection(state, item, caller),
  ].join("\n")
}

/** 非最后组收口文案的取消限制事实说明（与 complete 非最后组返回体同措辞）：当前版本无取消任务组
 *  的工具入口，弃做组须人工置 cancelled 后收口合并才会触发。无 state（理论不可达）返回空串。 */
function cancelTaskGroupNote(state: OrchestrateState | undefined): string {
  if (!state) return ""
  return `若某任务组已确认不再执行，当前版本不支持取消任务组，须人工编辑编排 state 文件（openspec/states/${state.changeId}.json）将该任务组的 phase 改为 "cancelled"，收口合并才会触发。`
}

/** 终态视图的「部署注意事项」区块（仅编排视角、change 会话渲染）：指引编排者读主仓库规划文档提取
 *  部署要点，并聚合各任务组 deployment_notes 申报的实施补充点（编排者纯转述）。
 *  渲染前提：当前组为最后一个收口任务组（isFinalTaskGroup，其余组均终态且渲染到终态时当前组必已
 *  终态），尚有未收口组时不渲染（两形态维持既有文案）。全部组无实施补充点时省略补充点段（不渲染空段）。 */
function renderDeploymentNotesSection(state: OrchestrateState | undefined, item: WorkItem, caller: StatusViewCaller | undefined): string[] {
  if (!caller?.orchestrator || !state || state.kind === "review") return []
  if (!isFinalTaskGroup(state, item)) return []
  const taskGroups = state.workItems.filter((w) => w.id.startsWith("task:"))
  const lines = [
    "## 部署注意事项汇报",
    "",
    "向用户汇报本次变更的部署注意事项：",
    "",
    `- 阅读主仓库 \`openspec/changes/${state.changeId}/\` 下规划文档（design.md、tasks.md、proposal.md、specs/）提取部署要点：数据/结构变更脚本执行、消息队列/缓存等中间件配置调整、新增配置项或功能开关、外部接口契约变化、依赖清单/构建配置变更（合并后需在主仓库重装依赖、重新构建）。该目录在收口时会被 openspec archive 归档，归档后文档位于 \`openspec/changes/archive/\` 下`,
    "- 无规划文档时跳过文档提取，仅转述下方实施补充点",
    "",
  ]
  const supplementary = taskGroups.flatMap((g) => {
    const notes = extractDeploymentNoteLines(g.metadata)
    if (notes.length === 0) return []
    const tg = taskGroupFromWorkItem(g)
    return [`- ${tg.name}(${tg.id}):`, ...notes.map((n) => `  - ${n}`)]
  })
  if (supplementary.length > 0) {
    lines.push("实施补充点（开发者实施时申报，原样转述）：", "")
    lines.push(...supplementary)
    lines.push("")
  }
  return lines
}

/** 独立审查报告视图：issue 按严重级别/维度/文件位置归并的最终报告形态（views 同构渲染共享）。 */
function renderReviewReport(item: WorkItem): string {
  const issues = issueChildrenOf(item)
  if (issues.length === 0) return "未报出任何 issue。"
  const bySeverity = new Map<string, number>()
  const byDimension = new Map<string, number>()
  for (const c of issues) {
    const sev = c.severity ?? "Info"
    const f = resolveChildIssueFields(c)
    bySeverity.set(sev, (bySeverity.get(sev) ?? 0) + 1)
    byDimension.set(f.dimension, (byDimension.get(f.dimension) ?? 0) + 1)
  }
  const lines = [
    "## 审查结果报告",
    "",
    `- **issue 总数**: ${issues.length}`,
    `- **按严重级别**: ${[...bySeverity.entries()].map(([k, v]) => `${k}=${v}`).join("、")}`,
    `- **按维度**: ${[...byDimension.entries()].map(([k, v]) => `${k}=${v}`).join("、")}`,
    "",
  ]
  for (const sev of ["Critical", "High", "Medium", "Low", "Info"]) {
    const group = issues.filter((c) => (c.severity ?? "Info") === sev)
    if (group.length === 0) continue
    lines.push(`### ${sev}（${group.length} 个）`, "")
    for (const c of group) {
      const id = c.externalId ?? c.id.replace(/^issue:/, "")
      const f = resolveChildIssueFields(c)
      lines.push(`- Issue #${id} | 维度:${f.dimension}${f.file ? ` | \`${formatFilePath(f.file, f.line)}\`` : ""}`)
      lines.push(`  - 描述：${c.description}`)
      if (typeof c.metadata["suggestion"] === "string") lines.push(`  - 建议：${c.metadata["suggestion"]}`)
    }
    lines.push("")
  }
  return lines.join("\n")
}

/** blocked 视图：调用者若为当前 step 轮次 agent 用 blocked_agent 文案，否则用通用 blocked 文案。
 *  verify_* 层当前 agent 且存在本层待复核（review 态）blocking issue 时，列出待复核清单并给出
 *  recheck_adjudications 自助恢复指引（上次提交漏带复核导致门禁阻塞的可补交解除）；
 *  存在本层调用者可裁定的豁免申请（待裁定）时同样列出并给出 exempt_adjudications 自助恢复指引
 *  （rejected 须配 verdict=failed、dismissed 配 verdict=passed），两条阻塞解除路径均只对本层报源可见。 */
function renderBlocked(rec: EngineRecommendation, item: WorkItem, workflow: LoadedWorkflow, ctxAgent: string): string {
  const step = rec.stepId ? (workflow.stepMap.get(rec.stepId)?.step ?? null) : null
  const isCurrentAgent = step ? stepAgentIds(step).includes(ctxAgent) : false
  const reason = rec.blockedReason ?? "(未知)"
  if (isCurrentAgent) {
    const layer = step ? REVIEW_STEP_TO_LAYER[step.id] : undefined
    const children = issueChildrenOf(item)
    const pendingRecheck = layer
      ? children.filter((c) => isAgentOwnedIssue(c, ctxAgent) && isBlockingSeverity(c.severity))
      : []
    const pendingExempt = layer
      ? children.filter((c) => isAdjudicableExempt(c, layer, ctxAgent) && isBlockingSeverity(c.severity))
      : []
    const lines = [
      "# ⛔ 当前 step 阻塞中，等待编排处理",
      "",
      `- **原因**: ${reason}`,
      "",
    ]
    if (pendingRecheck.length > 0 && step) {
      lines.push(
        ...renderBlockedAdjudicationBlock(
          "本层待复核 issue",
          pendingRecheck,
          `调用 \`opx_agent_submit({ step_id: "${step.id}", verdict: "passed", recheck_adjudications: [{ issue_id: "<上述 issue id>", verdict: "passed" }] })\` 补带复核结论重提；` +
            `复核通过后自动推进。复核不通过则传 verdict=rejected 并附 reject_reason 驳回（issue 回待修复并累计修复未过次数）。`,
        ),
      )
    }
    if (pendingExempt.length > 0 && step) {
      lines.push(
        ...renderBlockedAdjudicationBlock(
          "本层待裁定豁免申请",
          pendingExempt,
          `调用 \`opx_agent_submit({ step_id: "${step.id}", verdict: "passed", exempt_adjudications: [{ issue_id: "<上述 issue id>", action: "dismissed" }] })\` 补交豁免裁定解除阻塞；` +
            `裁定 dismissed（认可豁免）时 verdict 配 passed，裁定 rejected（驳回=需修复）时 verdict 必须配 failed（审查不能判定通过）。`,
        ),
      )
    }
    if (pendingRecheck.length === 0 && pendingExempt.length === 0) {
      lines.push("你属于当前轮次角色，请勿自行推进，等待编排者解除阻塞后重新查询状态。")
    }
    lines.push("")
    return lines.join("\n")
  }
  return [
    "# ⛔ 当前无法推进（blocked）",
    "",
    `- **原因**: ${reason}`,
    "",
  ].join("\n")
}

/** blocked 视图裁定区块渲染：清单（Issue #id | severity）+ 自助恢复指引，children 为空时返回空数组。 */
function renderBlockedAdjudicationBlock(title: string, children: WorkItem[], guidance: string): string[] {
  const lines = [`- **${title}（${children.length} 个）**:`]
  for (const c of children) {
    const id = c.externalId ?? c.id.replace(/^issue:/, "")
    lines.push(`  - Issue #${id} | ${formatSeverity(c.severity ?? "Info")}`)
  }
  lines.push("", `**自助恢复**：${guidance}`, "")
  return lines
}

function renderTerminal(rec: EngineRecommendation): string {
  return [
    "# 🏁 当前 step 已通过",
    "",
    `- **说明**: ${rec.message ?? "step 已通过，沿 transitions.on_pass 推进（由 submit 工具执行状态迁移）。"}`,
    "",
  ].join("\n")
}

function renderOrchestratorDispatch(
  state: OrchestrateState,
  item: WorkItem,
  workflow: LoadedWorkflow,
  rec: EngineRecommendation,
  tg: TaskGroupState,
  mainPollution?: { repoRoot: string; files: string[] } | null,
  identityDeclared?: boolean,
): string {
  const lines = [
    "# 编排进度",
    "",
    `**变更**: ${state.changeId}`,
    `**当前阶段**: ${item.phase}（step \`${rec.stepId ?? "(无)"}\`）`,
    "",
  ]
  // 状态异常（phase ↔ step 归属错位）诊断：错位态禁止分派，提示 recovery 恢复。
  if (phaseStepMismatch(item, workflow)) {
    const entry = item.currentStep ? workflow.stepMap.get(item.currentStep) : undefined
    lines.push("## ⚠️ 状态异常（phase ↔ step 归属不一致）", "")
    lines.push(...renderStateMismatchDiagnostic(item.phase, item.currentStep, entry?.phase.name ?? null))
    lines.push("")
    lines.push("WorkItem 阶段与当前 step 归属错位，禁止分派任何子代理执行；请调用 `opx_orch_init(recovery=...)` 重置异常状态后重新调度。")
    lines.push("")
  }
  // 推进被拦时附阻塞原因（优先取 submit 工具写入 metadata 的实际原因，次取引擎 blocked 推荐原因），
  // 编排者据此决策（修复 / recovery / 收尾）
  const metaReason = item.metadata["_advance_block_reason"]
  const advanceBlockReason =
    typeof metaReason === "string" && metaReason !== "" ? metaReason : rec.blockedReason
  if (advanceBlockReason) {
    lines.push(`**推进阻塞**: ${advanceBlockReason}`)
    lines.push("")
  }
  lines.push(...renderProgressSection(item, workflow))
  lines.push(...renderOrchestratorBlockers(item))
  if (mainPollution && mainPollution.files.length > 0) {
    lines.push("## ⚠️ 主仓库 openspec 污染", "")
    lines.push(`检测到主仓库 \`${mainPollution.repoRoot}\` 下 openspec 文档存在未提交变更（修改/新增）：`)
    lines.push("")
    for (const f of mainPollution.files) lines.push(`- \`${f}\``)
    lines.push("")
    lines.push("子代理文件操作应限定在 worktree 内，主仓库路径出现变更通常由误改主分支路径造成，请人工核对处理。")
    lines.push("")
  }
  lines.push(...renderWorktreeSection(state, tg))
  lines.push("## 下一步", "")
  const agents = rec.agents
  if (agents.length > 0) {
    if (!isWorktreeReady(tg)) {
      // 分派前置门禁：worktree 未就绪时不给出分派指令，指引编排者先补齐 worktree 再回来查状态分派
      lines.push("分派前置条件未满足：当前存在待分派子代理，但 worktree 未就绪，暂不给出分派指令。")
      lines.push("请先调用 `opx_orch_set_worktree` 确保 worktree 就绪，再回来查 `opx_status` 获取分派指令。")
    } else {
      const agentList = agents.map((a) => `\`${a}\``).join("、")
      lines.push(`分派子代理：${agentList}。`)
      if (agents.length > 1) {
        lines.push("（多子代理相互独立，可在单条消息中并排分派，无需串行等待）")
      }
      // 执行者接续提示（强制要求/编排约定）：本任务组上次登记过该角色的执行者时，回显其复用句柄（种类+值），
      // 由编排者按当前工具支持的方式接续；不绑 verdict / step 状态——来回修改时都要保留上下文。
      // 句柄种类由编排者登记（如 name / session_id / agentId / task_id），工具不探测 harness、不生成实例名。
      const owners =
        typeof item.metadata["_dispatch_owners"] === "object" && item.metadata["_dispatch_owners"] !== null
          ? (item.metadata["_dispatch_owners"] as Record<string, unknown>)
          : {}
      // 先逐个解析有效句柄：对象格式与旧纯字符串格式并存时统一归一，未解析出有效句柄的角色记为未登记。
      const handleByAgent = new Map<string, string>()
      const missingAgents: string[] = []
      for (const a of agents) {
        const owner = owners[a]
        let handleText = ""
        if (owner && typeof owner === "object" && !Array.isArray(owner)) {
          const o = owner as { kind?: unknown; handle?: unknown }
          if (typeof o.handle === "string" && o.handle !== "") {
            handleText = typeof o.kind === "string" && o.kind !== "" ? `${o.kind}=${o.handle}` : o.handle
          }
        } else if (typeof owner === "string" && owner !== "") {
          // 兼容旧格式（仅存会话标识）：无种类信息，直接回显值
          handleText = owner
        }
        if (handleText) handleByAgent.set(a, handleText)
        else missingAgents.push(a)
      }
      for (const a of agents) {
        const handleText = handleByAgent.get(a)
        if (handleText) {
          lines.push(
            `♻️ \`${a}\` 上次执行者的复用句柄是 \`${handleText}\`（按当前工具支持的方式接续；不支持则固定同一角色并带上轮要点）。`
          )
        }
      }
      // 未登记提示（组级只输出一次，中性表述）：不判断「本组是否新组」，只说明缺记录及补登记方式；
      // 独立审查会话（kind=review）无任务组切换语义，不渲染。
      if (missingAgents.length > 0 && state.kind !== "review") {
        const missingList = missingAgents.map((a) => `\`${a}\``).join("、")
        lines.push(
          `🆕 本任务组尚未登记以下角色的执行者：${missingList}。组切换后的首轮必须新建，不得沿用上一任务组的执行者（仅用户当轮明确要求沿用时例外）；若本组此前已分派过，请先带 \`dispatch_sessions\` 补登记，再按同组接续。`
        )
      }
    }
  } else {
    // 防御出口：当前 step 存在 failed 残留 tag 但无待分派项 → 状态不一致。
    // 引擎已按「全部非 pending 时回退 failed 维度」自愈重派，此处兜底提示编排者走 recovery
    // 而非盲目回退，避免 failed tag 残留（如历史 state 报源缺失导致归因无法反推到对应维）静默死锁。
    const failed = failedAgentsOnStep(item, workflow, rec.stepId)
    if (failed.length > 0) {
      lines.push("⚠️ 状态不一致：存在 failed 裁决残留但无待分派项，下一步无法正常推进。")
      lines.push(`  - 失败维度：${failed.map((a) => `\`${a}\``).join("、")}`)
      lines.push("  建议：调用 `opx_orch_init(recovery=...)` 重置对应层审查进度后重新验证，勿盲目回退 dev。")
    } else if (rec.status === "blocked") {
      // blocked 且无可推导 reviewer（全部为 todo/in_progress 态或报源缺失）：输出阻塞 children 诊断清单，
      // 替代信息量为零的占位文案，编排者据此判断是派 dev 修复还是走 recovery。
      // 无阻塞 issue children（如跨 phase 门禁拦截的 task child 场景）回退占位文案，避免空区块。
      const diag = renderBlockedChildrenDiagnostic(item, workflow, rec.stepId)
      if (diag.length > 0) lines.push(...diag)
      else lines.push("（无待分派项，请检查状态）")
    } else {
      lines.push("（无待分派项，请检查状态）")
    }
  }
  lines.push("")
  // MCP 形态兜底（身份未显式声明时）：分派视图追加补传 `_agent` 的身份提示。提示正文直接复用
  // workflow 配置 common 块中的 `_agent` 指引原文（单一文案来源，避免双源）；配置缺失该条时静默降级。
  // 覆盖场景：MCP 子代理未按分派 prompt 携带 `_agent` 首查状态，落入编排视角视图时能获得自救指引。
  if (identityDeclared === false) {
    const agentGuidance = workflow.common?.instructions?.find((i) => i.includes("_agent"))
    if (agentGuidance) {
      lines.push(`> **身份提示**：${interpolateText(agentGuidance, {})}`, "")
    }
  }
  return lines.join("\n")
}

/** 当前 step 中 verdict=failed 的 agent 列表（无待分派项时的状态不一致诊断）。 */
function failedAgentsOnStep(item: WorkItem, workflow: LoadedWorkflow, stepId: string | null): string[] {
  if (!stepId) return []
  const step = workflow.stepMap.get(stepId)?.step
  if (!step) return []
  return step.agents.filter((a) => getStepVerdict(item, stepId, a.id) === "failed").map((a) => a.id)
}

/** blocked 且无可推导 reviewer 时的阻塞 children 诊断清单（归属/报源/阶段 + 处理建议）。 */
function renderBlockedChildrenDiagnostic(item: WorkItem, workflow: LoadedWorkflow, stepId: string | null): string[] {
  if (!stepId) return []
  const step = workflow.stepMap.get(stepId)?.step
  if (!step) return []
  const children = blockingStepChildren(item, step)
  if (children.length === 0) return []
  const lines = [
    "⚠️ 当前 step 已全 passed 但存在阻塞 children，且无可补交裁定的 reviewer：",
    "",
  ]
  for (const c of children) {
    const id = c.externalId ?? c.id.replace(/^issue:/, "")
    const f = resolveChildIssueFields(c)
    const source = readIssueSource(c) ?? "(报源缺失)"
    const state =
      c.metadata[EXEMPT_REQUEST_KEY] !== undefined ? "豁免申请中" : c.phase === "review" ? "待复核" : `待处理(${c.phase})`
    lines.push(`- Issue #${id} | ${formatSeverity(c.severity ?? "Info")} | 归属:${f.dimension} | 报源:${source} | ${state}`)
  }
  lines.push("")
  lines.push("处理建议：待复核/豁免申请中条目需报源 reviewer 补交裁定（recheck_adjudications / exempt_adjudications）；")
  lines.push("待处理条目需 developer 修复；报源缺失时核对 state 文件后按需 `opx_orch_init(recovery=...)` 恢复。")
  lines.push("")
  return lines
}

/** orchestrator 阶段进展/审核进度：各 step:agent:verdict 汇总 + children 统计。
 *  analyze 已瘦身为 blocker 回退落点，首轮不执行——行内标注说明，避免其长期显示 pending 造成误解。 */
function renderProgressSection(item: WorkItem, workflow: LoadedWorkflow): string[] {
  const lines = ["## 阶段进展 / 审核进度", ""]
  lines.push("| step | agent | verdict |")
  lines.push("|------|-------|---------|")
  for (const phase of workflow.phases) {
    if (isTerminalPhase(phase.name)) continue
    for (const step of phase.steps) {
      const stepLabel = step.id === "analyze"
        ? `\`${step.id}\`（提案期已替代；仅 blocker 回退时执行）`
        : `\`${step.id}\``
      for (const agent of stepAgentIds(step)) {
        lines.push(`| ${stepLabel} | \`${agent}\` | ${getStepVerdict(item, step.id, agent)} |`)
      }
    }
  }
  lines.push("")
  const counts = childStatusCounts(item)
  lines.push("**children 统计**：", "")
  lines.push(`- 待处理 ${counts.todo} · 待复核 ${counts.review} · 已验证 ${counts.done} · 已豁免 ${counts.cancelled}`)
  if (counts.exempt > 0) lines.push(`- 豁免申请中 ${counts.exempt}`)
  lines.push("")
  return lines
}

/** children 状态统计：todo=待处理、review=待复核、done=已验证、cancelled=已豁免、exempt_request=豁免申请中。
 *  待裁定豁免项（review 态 + exempt_request）只计入豁免申请中，不重复计入待复核/待处理。 */
function childStatusCounts(item: WorkItem): { todo: number; review: number; done: number; cancelled: number; exempt: number } {
  const counts = { todo: 0, review: 0, done: 0, cancelled: 0, exempt: 0 }
  // 仅统计 issue child（task child 不计入——子任务进度由 task 语义承载）
  for (const c of issueChildrenOf(item)) {
    const isExemptRequest = c.metadata[EXEMPT_REQUEST_KEY] !== undefined
    if (isExemptRequest) counts.exempt++
    switch (c.phase) {
      case "todo": if (!isExemptRequest) counts.todo++; break
      case "review": if (!isExemptRequest) counts.review++; break
      case "done": counts.done++; break
      case "cancelled": counts.cancelled++; break
    }
  }
  return counts
}

/** orchestrator blocker 汇总（含状态）。 */
function renderOrchestratorBlockers(item: WorkItem): string[] {
  const blockers = readBlockers(item)
  if (blockers.length === 0) return []
  const lines = ["## Blocker", ""]
  for (const b of blockers) {
    const status = b.status === "resolved" ? "✓ 已解决" : "⏳ 待处理"
    lines.push(`- Blocker #${b.id} | ${status} | ${b.category}`)
    lines.push(`  - 来源：${b.sourceRole}${b.taskId ? `；Task #${b.taskId}` : ""}`)
    lines.push(`  - 描述：${b.description}`)
    if (b.userResponse) lines.push(`  - 用户答复：${b.userResponse}`)
  }
  lines.push("")
  return lines
}

function renderGate(rec: EngineRecommendation, item: WorkItem, ctxAgent: string): string {
  const expected = rec.agents.join(", ") || "(无)"
  return [
    "# ⛔ 阶段门禁",
    "",
    `当前阶段为 **${item.phase}**（step \`${rec.stepId ?? "(无)"}\`），未轮到你（**${ctxAgent}**）执行。`,
    `当前预期角色为：\`${expected}\``,
    "",
    "请立即结束当前会话，不要执行任何操作。",
    "",
  ].join("\n")
}

/** 状态异常拒绝视图：phase ↔ step 归属错位时拒绝 agent 执行（复用 renderWorktreeNotReady 拒绝模式），指引 recovery 恢复。 */
function renderStateMismatch(item: WorkItem, workflow: LoadedWorkflow): string {
  const entry = item.currentStep ? workflow.stepMap.get(item.currentStep) : undefined
  return [
    "# ⛔ 状态异常，当前拒绝执行",
    "",
    "WorkItem 阶段与当前 step 归属不一致（phase ↔ step 错位），状态异常：",
    ...renderStateMismatchDiagnostic(item.phase, item.currentStep, entry?.phase.name ?? null),
    "",
    "请立即结束当前会话，不执行任何操作、不调用任何 `opx_*` 变更工具。",
    "请报告编排者调用 `opx_orch_init(recovery=...)` 重置异常状态后重新调度。",
    "",
  ].join("\n")
}

function renderAgentWorking(
  item: WorkItem,
  rec: EngineRecommendation,
  step: StepConfig | null,
  common: WorkflowCommon | undefined,
  ctxAgent: string,
  state: OrchestrateState,
  tg: TaskGroupState,
  mustDoCatalog: MustDoCatalog,
  toolChanges?: DetectChangesResult,
  exemptedHits?: number,
  exemptionCtx?: ExemptionHintCtx,
  exemptionItems?: ExemptionRecord[],
): string {
  // worktree 就绪阻断（置于顶部）：未就绪时拒绝执行，渲染 ⛔ 视图，不输出 ✅ 执行视图内容
  if (!isWorktreeReady(tg)) {
    return [
      "# ⛔ worktree 未就绪，当前拒绝执行",
      "",
      ...renderWorktreeNotReady(),
      "",
      "请立即结束当前会话，不执行任何操作、不调用 `opx_agent_submit`。",
      "报告编排者先调用 `opx_orch_set_worktree`，就绪后再回来执行。",
      "",
    ].join("\n")
  }

  // 本 step 必做清单区块：与门禁共用 resolveStepMustDo 单一解析入口（按会话项目栈分组取并集），
  // 逐项渲染 id + 词表 description + evidence 要求，并给出 must_do_checks 提交示例。
  const mustDoItems = resolveStepMustDo(step ?? undefined, state.stacks ?? null)

  // 豁免与抑制区块上下文（单一渲染入口的数据源）：清单按本次变更过滤、本轮抑制留痕与历史存量口径、
  // 配置一致性核对三段共用一份数据。配置一致性核对仅在 config_check 进入本 step 生效清单时渲染
  // （full 的 verify_tool、simple 的 quality_review 都覆盖），不按 step id 字面量判断。
  const exemptionSection = buildExemptionSectionContext(
    item,
    tg,
    state,
    mustDoItems.includes("config_check"),
    toolChanges,
    exemptionItems,
    exemptedHits,
  )

  // tool review 检查点增量三分支（A4）：仅 verify_tool 的 reviewer-tool 且提供了变更检测结果时生效；
  // toolChanges 缺省（未预计算）时维持既有全量渲染，不误伤其他 agent/step 的通用渲染。
  // 独立审查 full 形态（scopeFull 哨兵）不走三分支——审查锚点为全量代码库，非「未检出变更」。
  if (step?.id === "verify_tool" && agentToReviewLayer(ctxAgent) === "tool" && toolChanges && !toolChanges.scopeFull) {
    const { active, pending } = toolPendingChildren(item, ctxAgent)
    if (!toolChanges.hasNonDocChange && active.length === 0 && pending.length === 0) {
      return renderToolDirectSubmit(exemptionSection)
    }
    if (!toolChanges.hasNonDocChange) {
      return renderToolAdjudicateOnly(item, rec, ctxAgent, exemptionCtx, exemptionSection)
    }
  }
  // skill 加载清单按当前调用者 agent 声明的 capability_tags 过滤（step 内各 agent 独立声明，互不相同）
  const caps = step?.agents.find((a) => a.id === ctxAgent)?.capability_tags ?? []
  // step 语义占位符插值上下文：动态值来源见各 key（缺值保留占位符原文，不阻断渲染）
  const stepCtx: Record<string, string> = {}
  if (tg.worktreePath) stepCtx["worktree_path"] = tg.worktreePath
  stepCtx["change_id"] = state.changeId
  if (rec.stepId) stepCtx["step_id"] = rec.stepId
  stepCtx["phase"] = item.phase
  stepCtx["agent"] = ctxAgent
  stepCtx["base_branch"] = state.baseBranch
  // 执行边界缺省回落：边界由提案阶段产出到 clarify.md、init 解析后写入 metadata；
  // simple 模式、旧会话与未产出边界的提案下该字段缺失。缺失时按「整个 worktree」语义给出默认值，
  // 不得让视图渲染字面 {{allowed_directories}} / {{allowed_packages}} / {{notes}} 占位符。
  const boundary = readExecutionBoundary(item)
  const boundaryDirs = boundary?.allowed_directories ?? []
  const boundaryPkgs = boundary?.allowed_packages ?? []
  stepCtx["allowed_directories"] = boundaryDirs.length > 0
    ? boundaryDirs.join(", ")
    : boundary
      ? "整个 worktree（执行边界未限定目录）"
      : "整个 worktree（未从 clarify.md 解析到执行边界）"
  stepCtx["allowed_packages"] = boundaryPkgs.length > 0
    ? boundaryPkgs.join(", ")
    : boundary
      ? "不适用（执行边界未限定包）"
      : "不适用（未产出执行边界）"
  // notes 留空（边界无补充说明）时渲染为「无额外说明」，避免视图中出现空值
  stepCtx["notes"] = boundary?.notes?.trim() ? boundary.notes : "无额外说明"
  const lines = [
    "# ✅ 当前轮到你执行",
    "",
    "完成本职工作后**必须**调用 `opx_agent_submit()` 提交。",
    "按结果提交 `verdict=passed` 或 `verdict=failed`。",
    "",
    "---",
    "",
    "# 当前任务上下文",
    "",
    `**变更**: ${state.changeId}`,
    `**阶段**: ${item.phase} | **step**: \`${rec.stepId ?? "(无)"}\``,
    "",
  ]
  lines.push(...renderStepSemantics(step, common, stepCtx))
  lines.push(...renderMustDoChecklist(mustDoItems, mustDoCatalog, rec.stepId))
  lines.push(...renderWorktreeSection(state, tg, { showNamespace: true, showPort: true }))
  // 证据区块注入：展示检查点增量口径的本次变更证据（文件清单 + 区间 diff 命令），与 Worktree 区块
  // 「变更范围」（baseRef..HEAD 本任务组累计口径）区分，供审查者审查变更内容后按操作指引裁量是否可免
  // 全量工具检查（裁量语义由 workflow 配置单源承载，此处仅渲染事实证据）。
  // - verify_tool（full 分支③有变更 → 全量路径）：仅 reviewer-tool + 已预计算变更检测结果
  //   （hasNonDocChange=true）时渲染；分支①②提前返回、toolChanges 缺省路径不经过此处，不误伤其他 agent/step。
  // - quality_review（simple 合并审查）：toolChanges 已预计算即渲染，不判 hasNonDocChange——simple 无
  //   三分支替换式视图，无变更时也渲染区块（文件清单处显式「未检出」），给「无变更直提」分流显式视觉信号。
  if (step?.id === "verify_tool" && agentToReviewLayer(ctxAgent) === "tool" && toolChanges?.hasNonDocChange) {
    lines.push(...renderToolChangesEvidence(item, tg, toolChanges, "tool_review"))
  }
  if (step?.id === "quality_review" && toolChanges) {
    lines.push(...renderToolChangesEvidence(item, tg, toolChanges, "merged_review"))
  }
  // simple 合并审查（quality_review）证据注入：渲染 implement 阶段按 step 存档的必做项申报
  // （metadata.must_do_checks_by_step["implement"]），作为分级复验的证据锚点——低成本实跑对照、
  // 高成本项核验申报+抽样重放均以该申报为证据源。仅 quality_review step 渲染（消费方是 reviewer）；
  // implement 视图与其余 step 视图不受影响（dev 自己刚产出该申报，无需回显）。
  // 该区块仅 change 会话渲染（simple 模式 quality_review 的分级复验事实输入）；
  // 独立审查会话无该数据源（无 dev 实施申报语义），不渲染空区块。
  if (step?.id === "quality_review" && state.kind !== "review") {
    lines.push(...renderDevMustDoDeclaration(item.metadata))
  }
  lines.push(...renderAgentSummaries(readAgentSummaries(item), ctxAgent))
  lines.push(...renderStepContext(item, step, ctxAgent, state, exemptionCtx, exemptionSection))
  lines.push(...renderSkillSuggestions(ctxAgent, caps, state.stacks ?? null))
  lines.push("## 操作指引", "")
  let n = 0
  if (tg.worktreePath && tg.baseRef) {
  lines.push(`${n++}. 用上方「变更范围」命令获取本任务组的已提交变更文件清单，作为本次实施/修改范围；审查/报告范围以当前 step 指令为准`)
  }
  lines.push(`${n++}. 执行当前 step（\`${rec.stepId}\`）职责范围内的全部工作——遵循所有已加载 skill 的全部规范与约束`)
  // 通用指引（common.instructions）→ step 专属指引（step.instructions）合并渲染为编号步骤
  for (const instruction of common?.instructions ?? []) {
    lines.push(`${n++}. ${interpolateText(instruction, stepCtx)}`)
  }
  for (const instruction of step?.instructions ?? []) {
    lines.push(`${n++}. ${interpolateText(instruction, stepCtx)}`)
  }
  if (mustDoItems.length > 0) {
    lines.push(`${n++}. 提交前逐项申报「本 step 必做清单」处理结果（\`must_do_checks\`）：completed=true 须附证据，无法执行的项置 completed=false + 结构化 skip_reason`)
  }
  lines.push(`${n++}. 全部完成 → commit → \`opx_agent_submit({ step_id: "${rec.stepId}", verdict: "passed" })\``)
  lines.push(`${n++}. 遇阻塞无法继续 → \`opx_agent_submit({ step_id: "${rec.stepId}", verdict: "failed" })\``)
  lines.push("")
  return lines.join("\n")
}

/**
 * 「本 step 必做清单」区块：逐项渲染必做项 id + 词表 description + evidence 要求，并给出 must_do_checks
 * 提交示例。清单来源由调用方经 resolveStepMustDo 解析后传入（与门禁单一解析入口同源，禁止各算一遍）。
 * 清单为空（该 step 无必做项）时不渲染区块。
 */
function renderMustDoChecklist(
  items: string[],
  catalog: MustDoCatalog,
  stepId: string | null,
): string[] {
  if (items.length === 0) return []
  const lines = ["## 本 step 必做清单", ""]
  lines.push("本 step 的必做项由 workflow 声明、按会话项目形态栈过滤；提交时必须逐项申报处理结果。", "")
  for (const id of items) {
    const meta = catalog[id]
    const desc = meta?.description ?? "(词表缺失该条目)"
    lines.push(`- \`${id}\`：${desc}`)
    if (meta?.evidence) lines.push(`  - 证据要求：${meta.evidence}`)
  }
  lines.push("")
  lines.push("**提交申报示例**（`must_do_checks`，逐项对齐上方清单，口径按必做项类型分三类）：", "")
  lines.push("```json")
  lines.push('"must_do_checks": [')
  const sample = items.slice(0, 2)
  sample.forEach((id, i) => {
    const sep = i === sample.length - 1 && items.length <= sample.length ? "" : ","
    lines.push(`  { "step": "${id}", "completed": true, "evidence": "<按申报口径填写>" }${sep}`)
  })
  if (items.length > sample.length) lines.push("  …（其余必做项同上逐项申报）")
  lines.push("]")
  lines.push("```")
  lines.push("")
  lines.push(
    "申报口径三类：①工具实跑申报——低成本必做项，evidence 填执行命令 + 结果摘要；" +
    "②核验申报——仅限 workflow 指令白名单限定的高成本必做项，evidence 填核验方式 + 抽验样本；" +
    "③人工核对申报——核对类必做项，evidence 填核对对象 + 结论记录。",
  )
  lines.push("")
  lines.push(
    `无法执行的必做项置 \`completed=false\` 并附结构化 \`skip_reason\`（格式：\`${SKIP_REASON_FORMAT}\`）；` +
    `遗漏必做项或缺少证据/降级理由的 passed 提交会被门禁拒绝。`,
  )
  if (stepId === "implement") {
    lines.push(
      "implement 侧 \`no_change\` 整体豁免仅在本轮确无代码/配置变更时成立，工具会按变更检测核对事实；" +
      "部署注意点（规划文档未记载、实施时新发现）经 \`deployment_notes\` 逐条申报。",
    )
  }
  lines.push("")
  return lines
}

/** step.id → 上下文渲染类型映射：verify_* / review_* / quality_review 语义一一对应，渲染路由由 step.id 推导。 */
type StepContextKind = "analyze" | "implement" | "review_tool" | "review_task" | "review_quality" | "review_cleanup" | "review_merged"

const STEP_ID_TO_CONTEXT_KIND: Record<string, StepContextKind> = {
  analyze: "analyze",
  implement: "implement",
  verify_tool: "review_tool",
  verify_task: "review_task",
  verify_quality: "review_quality",
  verify_cleanup: "review_cleanup",
  // simple 合并审查 step：单审查者合并承担工具检查/任务验证/质量审查，渲染三区块合并视图（review_merged）
  quality_review: "review_merged",
}

/** step.id 推导上下文渲染类型，未命中返回 undefined（优雅降级不渲染该区块）。 */
function stepContextKind(stepId: string): StepContextKind | undefined {
  return STEP_ID_TO_CONTEXT_KIND[stepId]
}

/** 按 step 渲染动态上下文：由 step.id 推导渲染类型（未命中优雅降级返回空数组）。 */
function renderStepContext(
  item: WorkItem,
  step: StepConfig | null,
  ctxAgent: string,
  state: OrchestrateState,
  exemptionCtx?: ExemptionHintCtx,
  exemptionSection?: ExemptionSectionCtx,
): string[] {
  if (!step) return []
  const lines: string[] = []
  switch (stepContextKind(step.id)) {
    case "analyze":
      lines.push(...renderConfirmMode(state))
      lines.push(...renderAnalyzeBlockers(item))
      break
    case "implement":
      // 首轮即落 implement（analyze 仅作 blocker 回退落点）：确认模式同样要在实施视图给出，
      // 开发者据此判断遇阻塞时是向用户提问还是自行裁决。
      lines.push(...renderConfirmMode(state))
      lines.push(...renderDeveloperChildren(item, ctxAgent, exemptionCtx))
      break
    case "review_tool":
      lines.push(...renderToolChildren(item, ctxAgent, exemptionCtx, exemptionSection))
      break
    case "review_task":
      lines.push(...renderTaskChildren(item, ctxAgent, exemptionCtx))
      break
    case "review_quality":
      lines.push(...renderQualityChildren(item, ctxAgent, exemptionCtx, exemptionSection))
      break
    case "review_merged":
      lines.push(...renderMergedChildren(item, ctxAgent, exemptionCtx, exemptionSection))
      break
    case "review_cleanup":
      lines.push(...renderCleanupChildren(item, ctxAgent, exemptionCtx))
      break
  }
  return lines
}

/** step 语义字段渲染：constraints（common.constraints 与 step.constraints 合并，经占位符插值注入动态值，缺值保留原文）。 */
function renderStepSemantics(step: StepConfig | null, common: WorkflowCommon | undefined, ctx: Record<string, string>): string[] {
  if (!step) return []
  const lines: string[] = []
  const constraints = [...(common?.constraints ?? []), ...(step.constraints ?? [])]
  if (constraints.length > 0) {
    lines.push("## 约束", "")
    for (const c of constraints) lines.push(`- ${interpolateText(c, ctx)}`)
    lines.push("")
  }
  return lines
}

// ─── children / blockers 渲染 ───

function readBlockers(item: WorkItem): BlockerItem[] {
  const raw = item.metadata["blockers"]
  return Array.isArray(raw) ? (raw as BlockerItem[]) : []
}

function readTasks(item: WorkItem): ReturnType<typeof taskListOf> {
  return taskListOf(item)
}

function readAgentSummaries(item: WorkItem): Record<string, string> | undefined {
  const raw = item.metadata["agent_summaries"]
  return typeof raw === "object" && raw !== null ? (raw as Record<string, string>) : undefined
}

function readExecutionBoundary(item: WorkItem): ExecutionBoundary | null {
  const raw = item.metadata["execution_boundary"]
  return typeof raw === "object" && raw !== null ? (raw as ExecutionBoundary) : null
}

/** analyze / implement step 共用：确认模式渲染（有人值守/无人值守），执行者据此判断需用户拍板时直接提问还是自行裁决。 */
function renderConfirmMode(state: OrchestrateState): string[] {
  const unattended = state.unattended === true
  return [
    "## 确认模式",
    "",
    unattended
      ? "- 当前：**无人值守**——不向用户提问，自行选择最优解继续"
      : "- 当前：**有人值守**——可直接向用户确认（需用户拍板时）",
    "",
  ]
}

/** analyze step：blocker 清单（awaiting_user/resolved）+ 处理指引。 */
function renderAnalyzeBlockers(item: WorkItem): string[] {
  const blockers = readBlockers(item)
  if (blockers.length === 0) return []
  const lines = ["## Blocker", ""]
  for (const b of blockers) {
    const status = b.status === "resolved" ? "✓ 已解决" : "⏳ 待用户答复"
    lines.push(`- Blocker #${b.id} | ${status} | ${b.category}`)
    lines.push(`  - 来源：${b.sourceRole}${b.taskId ? `；Task #${b.taskId}` : ""}`)
    lines.push(`  - 描述：${b.description}`)
    if (b.evidence) lines.push(`  - 证据：${b.evidence}`)
    if (b.attemptedActions) lines.push(`  - 已尝试：${b.attemptedActions}`)
    if (b.options.length > 0) lines.push(`  - 可选方案：${b.options.join("；")}`)
    if (b.userResponse) lines.push(`  - 用户答复：${b.userResponse}`)
    if (b.architectConclusion) lines.push(`  - 架构结论：${b.architectConclusion}`)
  }
  lines.push("")
  if (blockers.some((b) => b.status !== "resolved")) {
    lines.push("> 存在未解决 blocker：analyze step 无法以 passed 提交。请先经 blocker_updates 逐条置 resolved（user_response 填确认/裁决结论）后再提交。", "")
  }
  return lines
}

/** implement step：developer 待修复 children（仅 todo 态：review 态由对应 reviewer 复核、豁免申请走待裁定区块）。 */
function renderDeveloperChildren(item: WorkItem, ctxAgent: string, exemptionCtx?: ExemptionHintCtx): string[] {
  const lines: string[] = []
  // 已处理 blocker 的用户确认留痕：dev 凭该记录将人工执行/环境不可验证任务重新列入
  // completed_task_ids 申报（full 模式下 architect 代为 resolve 后，dev 在 implement 视图
  // 读取用户确认内容——凭留痕申报的依据链在此闭合）。置于待修复清单早退之前，无待修复
  // issue 时留痕仍渲染。
  lines.push(...renderBlockerTrail(item, BLOCKER_TRAIL_TITLE_DEV))
  // 仅 issue child 进入修复清单（task child 不得混入 issue 渲染）
  const toFix = issueChildrenOf(item).filter((c) => isAgentOwnedIssue(c, ctxAgent))
  if (toFix.length === 0) return lines
  renderTodoFixBlocks(lines, toFix, exemptionCtx)
  const highRefix = toFix.filter((c) => typeof c.metadata["refix_count"] === "number" && (c.metadata["refix_count"] as number) >= 2)
  if (highRefix.length > 0) {
    lines.push("## ⚠️ 修复多次未过的 issue", "")
    for (const c of highRefix) {
      const id = c.externalId ?? c.id.replace(/^issue:/, "")
      lines.push(`- Issue #${id}（已 ${c.metadata["refix_count"]} 次修复未过）`)
    }
    lines.push("")
  }
  return lines
}

/** 调用者可裁定的豁免申请（谁提谁裁定）：tool 层由报源反推层命中 tool。 */
function isToolAdjudicable(child: WorkItem): boolean {
  return child.metadata[EXEMPT_REQUEST_KEY] !== undefined && agentToReviewLayer(readIssueSource(child)) === "tool"
}

/** 调用者可裁定的豁免申请（谁提谁裁定）：task 层由报源反推层命中 task。 */
function isTaskAdjudicable(child: WorkItem): boolean {
  return child.metadata[EXEMPT_REQUEST_KEY] !== undefined && agentToReviewLayer(readIssueSource(child)) === "task"
}

/** 调用者可裁定的豁免申请（谁提谁裁定）：quality 层报源维度等于调用者维度；无维度调用者
 * （simple 审查者 openspec-reviewer）报源 === 调用者即可裁定（与 blocked 视图 isAdjudicableExempt 口径一致）。 */
function isQualityAdjudicable(child: WorkItem, dimension: Dimension | undefined, ctxAgent?: string): boolean {
  if (child.metadata[EXEMPT_REQUEST_KEY] === undefined) return false
  if (dimension) return agentToReviewDimension(readIssueSource(child) ?? "") === dimension
  if (ctxAgent) return readIssueSource(child) === ctxAgent
  return false
}

/** blocked 视图待裁定豁免判定：按当前 step 层路由到「谁提谁裁定」判定（tool/task 按报源层、quality 按报源维度）。
 *  与 isAgentOwnedIssue 互补：带 exempt_request 标记的 review 态项被主区块排除（isAgentOwnedIssue 返回 false），
 *  但仍是本层调用者可裁定的豁免申请（blocked 补交路径，blockedSupplementAgents 据此派发报源 reviewer）。 */
function isAdjudicableExempt(child: WorkItem, layer: string, ctxAgent: string): boolean {
  if (layer === "quality") return isQualityAdjudicable(child, agentToDimension(ctxAgent), ctxAgent)
  if (layer === "tool") return isToolAdjudicable(child)
  if (layer === "task") return isTaskAdjudicable(child)
  return false
}

/** issue 主区块归属判定（单一事实源）：某 agent 该看到哪些 issue。
 *  - developer（implement step）：仅 todo 态（排除已交复核的 review 态与豁免申请 exempt_request）
 *  - reviewer-tool / reviewer-task（verify_tool / verify_task step）：仅本层报源（sourcePhase）的 review 态
 *  - reviewer-{dim}（verify_quality step）：quality 报源且报源维度与调用者维度一致，仅 review 态
 *  - openspec-reviewer（quality_review step，simple 合并审查者）：quality 层但无固定维度，
 *    归属判据 = 报源（metadata.source）=== 调用者且 review 态（谁提谁裁定，非名下 issue 不可见）
 * 层归属一律经 resolveChildIssueFields(sourcePhase) 推导（内部含 source_phase 历史兜底），不裸用报源反推。
 * exempt_request issue 归「待裁定」区块管，主区块收紧为 review-only 后天然不重复展示。 */
function isAgentOwnedIssue(child: WorkItem, ctxAgent: string): boolean {
  const f = resolveChildIssueFields(child)
  const layer = agentToReviewLayer(ctxAgent)
  if (!layer) {
    return child.phase === "todo" && child.metadata[EXEMPT_REQUEST_KEY] === undefined
  }
  // 待裁定豁免项（exempt_request 标记）归「待裁定」区块管：即使已进入 review 态也排除出主区块，
  // 避免与待裁定区块重复展示；recheck 复核带标记项亦被工具层守卫拒绝（须走 exempt_adjudications 裁定）。
  if (child.phase !== "review" || child.metadata[EXEMPT_REQUEST_KEY] !== undefined) return false
  if (f.sourcePhase !== layer) return false
  if (layer === "quality") {
    const dim = agentToReviewDimension(ctxAgent)
    if (!dim) {
      // quality 层调用者但无维度（simple 审查者 openspec-reviewer）：归属判据 = 报源 === 调用者
      return readIssueSource(child) === ctxAgent
    }
    return agentToReviewDimension(readIssueSource(child) ?? "") === dim
  }
  return true
}

/** verify_tool 的 reviewer-tool 视角 children 收敛（单一事实源）：active=本层待复核主区块、
 *  pending=本层待裁定豁免，二者口径均不分 severity（与 renderBlockedAdjudicationBlock 一致）。
 *  三分支判定（A4）与 renderToolChildren 共用本函数，避免口径分叉。 */
function toolPendingChildren(item: WorkItem, ctxAgent: string): { active: WorkItem[]; pending: WorkItem[] } {
  const issues = issueChildrenOf(item)
  return {
    active: issues.filter((c) => isAgentOwnedIssue(c, ctxAgent)),
    pending: issues.filter((c) => isToolAdjudicable(c)),
  }
}

/** verify_tool step：reviewer-tool 视角本层报源 review 态 issue + 调用者可裁定的豁免申请（待裁定）。
 *  「豁免与抑制」区块（段一清单 / 段二本轮抑制 / 段三配置一致性）统一从此处挂载，不另设独立挂载点。 */
function renderToolChildren(
  item: WorkItem,
  ctxAgent: string,
  exemptionCtx?: ExemptionHintCtx,
  exemptionSection?: ExemptionSectionCtx,
): string[] {
  const { active, pending } = toolPendingChildren(item, ctxAgent)
  const lines: string[] = []
  lines.push(...renderChildrenSection("Issue (待复核)", active, exemptionCtx))
  lines.push(...renderChildrenSection("Issue (待裁定是否可豁免)", pending, exemptionCtx))
  lines.push(...renderExemptionSection(exemptionSection, { list: true, consistency: true }))
  return lines
}

/** 变更证据区块的检查点口径措辞：tool_review=verify_tool（full，「工具检查」）、
 *  merged_review=quality_review（simple 合并审查，「合并审查」）。verify_tool 文案保持既有原文。 */
type ChangesEvidenceKind = "tool_review" | "merged_review"

const EVIDENCE_KIND_LABELS: Record<ChangesEvidenceKind, { title: string; lastCheck: string }> = {
  tool_review: { title: "自上次工具检查", lastCheck: "上次工具检查" },
  merged_review: { title: "自上次合并审查", lastCheck: "上次合并审查" },
}

/** 证据区块：检查点增量口径的本次变更证据（文件清单 + 区间 diff 命令）。verify_tool 分支③（全量路径）
 *  与 quality_review（simple 合并审查）共用，经 kind 区分口径措辞（「自上次工具检查」/「自上次合并审查」）。
 *  有检查点时标注「本次为自上次审查（checkpoint..HEAD）增量区间」，与 Worktree 区块「变更范围」
 *  （baseRef..HEAD 本任务组累计口径）区分；无检查点（首次进入）时标注基线兜底口径，与变更范围一致；
 *  无检查点亦无基线基准时不渲染 diff 命令（无法界定区间）。仅渲染事实证据，不做变更性质判定——
 *  裁量语义由 workflow 配置操作指引单源承载。 */
function renderToolChangesEvidence(
  item: WorkItem,
  tg: TaskGroupState,
  toolChanges: DetectChangesResult,
  kind: ChangesEvidenceKind,
): string[] {
  const label = EVIDENCE_KIND_LABELS[kind]
  const checkpoint =
    typeof item.metadata["_tool_review_checkpoint"] === "string" ? item.metadata["_tool_review_checkpoint"] : undefined
  const baseRef = tg.baseRef ?? undefined
  const rangeRef = checkpoint ?? baseRef
  const lines = [`## 本次变更证据（${label.title}）`, ""]
  // 独立审查 full 形态哨兵：审查锚点为全量代码库（无区间可界定），不渲染「未检出变更」误报
  if (toolChanges.scopeFull) {
    lines.push(
      "- **口径**: 全量代码库审查（独立审查 full 形态）——无区间界定，工具检查与审查覆盖整个代码库",
      "",
    )
    return [lines.join("\n")]
  }
  if (checkpoint) {
    lines.push(
      `- **口径**: 本次为「${label.title}（${checkpoint}..HEAD）」的增量区间（含已提交与未提交的非 openspec 变更）；` +
        `与上方「变更范围」（${baseRef ?? "(无)"}..HEAD 本任务组累计口径）不同`,
      "",
    )
  } else if (baseRef) {
    lines.push(
      `- **口径**: 本次区间以基线（${baseRef}..HEAD）兜底，与上方「变更范围」一致（首次进入，无${label.lastCheck}记录；` +
        "含已提交与未提交的非 openspec 变更）",
      "",
    )
  } else {
    lines.push("- **口径**: 无检查点且无基线基准，无法界定已提交变更区间；本次变更仅按检出文件与未提交变更提示", "")
  }
  if (toolChanges.files.length > 0) {
    lines.push("- **变更文件清单**:", "")
    for (const f of toolChanges.files) lines.push(`  - \`${f}\``)
    lines.push("")
  } else {
    lines.push("- **变更文件清单**: （本区间未检出非 openspec 变更文件）", "")
  }
  if (rangeRef) {
    lines.push(`- **查看本次区间 diff**: \`git -C ${tg.worktreePath} diff ${rangeRef}..HEAD\``)
    lines.push("  - 该命令仅覆盖已提交区间；若存在未提交变更，另用 `git status` / `git diff` 查看工作区改动")
    lines.push("")
  }
  lines.push("")
  return lines
}

// ─── 豁免与抑制区块：段一已豁免清单 / 段二本轮已抑制 + 历史存量 / 段三配置一致性核对 ───

/** 已豁免清单明细上限：超出上限不再逐条列出，必须显式提示截断（大仓库清单可达数百条，全量铺开会淹掉视图）。 */
const EXEMPTION_LIST_LIMIT = 50

/** 历史存量 issue 的口径标注（区块汇总行与逐条标注共用同一表述，禁止另写一份）：
 *  新流程命中即抑制、不再降级入库，存量只表示该 issue 来自历史状态、未参与本轮判定。 */
const STOCK_EXEMPTION_NOTE = "历史存量，未参与本轮判定"

/** 本轮抑制留痕条目（工具层命中清单即抑制、不入库时写入 item.metadata["exemption_suppressed"]）。 */
interface SuppressedExemptionEntry {
  rule?: string
  file?: string
  line?: number
  key?: string
  severity: string
  description: string
  /** 本轮提报全部被抑制、自动按通过收口时由工具层写入。 */
  verdict?: "passed_auto"
}

/** 「豁免与抑制」区块渲染上下文：渲染前构建一次，各审查视图按需取段。纯只读，不写任何状态。 */
interface ExemptionSectionCtx {
  /** 项目级跨 change 豁免清单（statusExecute 渲染前异步读取一次后传入）。 */
  items: ExemptionRecord[]
  /** 本次变更检测结果：段一按 files 过滤清单，缺省退化为摘要行。 */
  toolChanges?: DetectChangesResult
  /** 本轮抑制留痕（段二）。 */
  suppressed: SuppressedExemptionEntry[]
  /** 历史存量条数（段二口径标注）：仍带 exempted_hit 标记的存量 issue。 */
  stockCount: number
  /** 段三数据源：repoRoot 缺省时不渲染该段。 */
  repoRoot: string | null
  stacks: OrchestrateState["stacks"] | null
  /** config_check 是否进入本 step 生效清单：不满足时不渲染段三。 */
  consistencyEnabled: boolean
}

/** 读取本轮抑制留痕（工具层字段可能不完整：渲染侧只读消费并做缺省兜底，不因脏数据中断视图）。 */
function readSuppressedExemptions(item: WorkItem): SuppressedExemptionEntry[] {
  const raw = item.metadata["exemption_suppressed"]
  if (!Array.isArray(raw)) return []
  return raw.filter((e): e is SuppressedExemptionEntry => typeof e === "object" && e !== null)
}

/** 历史存量计数（口径：item.children 中仍带 exempted_hit 标记的 issue，与逐条标注同源）。 */
function countStockExemptions(item: WorkItem): number {
  return item.children.filter((c) => c.type === "issue" && c.metadata[EXEMPTED_HIT_KEY] !== undefined).length
}

/** 构建「豁免与抑制」区块上下文：各视图挂载时复用同一份数据，避免各自判断清单过滤与存量口径。 */
function buildExemptionSectionContext(
  item: WorkItem,
  tg: TaskGroupState,
  state: OrchestrateState,
  consistencyEnabled: boolean,
  toolChanges: DetectChangesResult | undefined,
  exemptionItems: ExemptionRecord[] | undefined,
  exemptedHits: number | undefined,
): ExemptionSectionCtx {
  return {
    items: exemptionItems ?? [],
    toolChanges,
    suppressed: readSuppressedExemptions(item),
    // 调用方已按历史存量口径统计时直接采用；直接调用渲染层（无该参数）时按同一口径自算
    stockCount: exemptedHits ?? countStockExemptions(item),
    repoRoot: tg.worktreePath ?? null,
    stacks: state.stacks ?? null,
    consistencyEnabled,
  }
}

/**
 * 「豁免与抑制」单一渲染入口（替代原先散落的多处提示）：调用方按视图挂载对应段。
 * - 段一「已豁免清单（命中以下条目不要再提报）」：按本次 change 的变更文件过滤，最多列 EXEMPTION_LIST_LIMIT 条；
 * - 段二「本轮已抑制」：本轮提报命中清单后被抑制的留痕，另附历史存量口径汇总；
 * - 段三「配置一致性核对」：配置忽略条目 ↔ 豁免记录双向核对结论（纯展示，不参与门禁判定）。
 * 三段均无内容时返回空数组，不渲染空区块。
 */
function renderExemptionSection(
  ctx: ExemptionSectionCtx | undefined,
  opts: { list?: boolean; consistency?: boolean } = {},
): string[] {
  if (!ctx) return []
  const body: string[] = []
  if (opts.list) body.push(...renderExemptionListSegment(ctx))
  body.push(...renderSuppressedSegment(ctx))
  if (opts.consistency) {
    const consistency = renderConsistencySegment(ctx)
    if (consistency.length > 0) body.push("### 配置一致性核对", "", ...consistency)
  }
  if (body.length === 0) return []
  return ["## 豁免与抑制", "", ...body]
}

/** 段一：已豁免清单（按本次变更过滤 + 超限截断提示）。 */
function renderExemptionListSegment(ctx: ExemptionSectionCtx): string[] {
  const total = ctx.items.length
  if (total === 0) return []
  const lines = ["### 已豁免清单（命中以下条目不要再提报）", ""]
  const changes = ctx.toolChanges
  // 未预计算变更检测结果：只给总数，不列明细（无法判断哪些条目与本次变更相关）
  if (!changes) {
    lines.push(`- 项目级跨 change 豁免清单共 ${total} 条（本次未预计算变更检测结果，不展示明细）。`, "")
    return lines
  }
  // 全量代码库审查（独立审查 full 形态）：files 为空是设计内语义，单独走全量分支
  if (changes.scopeFull) {
    lines.push(`- 全量代码库审查：项目级跨 change 豁免清单共 ${total} 条。`, "")
    for (const record of ctx.items.slice(0, EXEMPTION_LIST_LIMIT)) lines.push(renderExemptionListLine(record))
    lines.push(...renderExemptionTruncation(total))
    return lines
  }
  if (changes.files.length === 0) {
    lines.push(`- 本次未检出变更文件：项目级跨 change 豁免清单共 ${total} 条，不展开明细。`, "")
    return lines
  }
  const matched = ctx.items.filter((record) => exemptionCoversFiles(record, changes.files))
  lines.push(`- 与本次变更文件相关的豁免条目共 ${matched.length} 条（清单总计 ${total} 条）。`, "")
  if (matched.length === 0) return lines
  for (const record of matched.slice(0, EXEMPTION_LIST_LIMIT)) lines.push(renderExemptionListLine(record))
  lines.push(...renderExemptionTruncation(matched.length))
  return lines
}

/** 豁免记录是否覆盖本次变更文件：pathPattern 走 glob、file 走精确相等（与 matchesExemption 路径维度同序）。
 *  无路径维度的记录（仅规则名/规则键）对任意文件生效，一并保留——否则这类记录永远不会出现在任何变更的清单里。 */
function exemptionCoversFiles(record: ExemptionRecord, files: readonly string[]): boolean {
  const pattern = record.pathPattern
  if (pattern) return files.some((f) => pathMatchesGlob(pattern, f))
  if (record.file) return files.some((f) => f === record.file)
  return true
}

/** 单条豁免记录渲染：定位（file:line 或路径模式）+ 规则 + 严重级别 + 描述，供评审员对照避免重复提报。 */
function renderExemptionListLine(record: ExemptionRecord): string {
  const location = record.pathPattern
    ? `\`${record.pathPattern}\`（路径模式）`
    : record.file
      ? `\`${record.line !== undefined && record.line > 0 ? `${record.file}:${record.line}` : record.file}\``
      : "（无路径限定）"
  const rule =
    record.rule ?? (record.ruleKeys && record.ruleKeys.length > 0 ? record.ruleKeys.join(",") : "（无规则名）")
  return `- ${location} | ${rule} | ${record.severity || "Info"} | ${record.description}`
}

/** 截断提示：超过上限必须显式说明条数，禁止静默截断。 */
function renderExemptionTruncation(total: number): string[] {
  if (total <= EXEMPTION_LIST_LIMIT) return [""]
  return [`> 已截断，共 ${total} 条（仅列出前 ${EXEMPTION_LIST_LIMIT} 条）。`, ""]
}

/** 段二：本轮已抑制（工具层留痕）+ 历史存量口径汇总。 */
function renderSuppressedSegment(ctx: ExemptionSectionCtx): string[] {
  const lines: string[] = []
  if (ctx.suppressed.length > 0) {
    // 全部留痕都带 passed_auto：本轮提报全部被抑制、无剩余问题，由工具层自动按通过收口
    const autoSettled = ctx.suppressed.every((e) => e.verdict === "passed_auto")
    lines.push("### 本轮已抑制", "")
    lines.push(`以下 ${ctx.suppressed.length} 条提报命中「已豁免清单」，已抑制、不入库：`, "")
    for (const entry of ctx.suppressed) {
      const location = entry.file
        ? `（\`${entry.line !== undefined && entry.line > 0 ? `${entry.file}:${entry.line}` : entry.file}\`）`
        : ""
      const rule = entry.rule ? ` | ${entry.rule}` : ""
      lines.push(`- [${entry.severity || "Info"}] ${entry.description}${location}${rule}`)
    }
    if (autoSettled) lines.push("", "> 本轮无剩余问题，已按通过收口。")
    lines.push("")
  }
  if (ctx.stockCount > 0) {
    lines.push(
      `> 历史存量 ${ctx.stockCount} 条：仍带 \`${EXEMPTED_HIT_KEY}\` 标记的存量 issue（${STOCK_EXEMPTION_NOTE}）。`,
      "",
    )
  }
  return lines
}

/** 段三正文：配置忽略条目 ↔ 豁免记录双向核对；两侧一致时给出条目计数（标题由 renderExemptionSection
 *  统一加，保持单一挂载点）。纯只读渲染，不改变任何门禁判定——config_check 仍是必做项，本段结果供其证据对照。 */
function renderConsistencySegment(ctx: ExemptionSectionCtx): string[] {
  if (!ctx.consistencyEnabled || !ctx.repoRoot) return []
  const lines: string[] = []
  const session = ctx.stacks
  // 会话未固化项目栈（旧会话）：形态无法解析，抑制配置读不出来。此时必须显式说「未核对」，
  // 不能把「一条都没读到」渲染成「一致（0 条）」——那会让缺失看起来像通过。
  if (!session || session.project_stacks.length === 0) {
    lines.push("未核对（会话未固化项目栈）。", "")
    return lines
  }
  const { entries, skippedDeclarations } = collectSuppressionSnapshot(ctx.repoRoot, session)
  const { unmatchedConfig, unmatchedExemptions } = checkSuppressionConsistency(entries, ctx.items)
  const skipLine =
    skippedDeclarations > 0 ? `已跳过 ${skippedDeclarations} 条未识别声明（format 不在枚举、缺 key 或非数组）。` : ""
  if (unmatchedConfig.length === 0 && unmatchedExemptions.length === 0) {
    if (entries.length === 0 && skipLine !== "") {
      lines.push(skipLine, "")
      return lines
    }
    lines.push(`配置忽略条目与豁免记录一致（${entries.length} 条）。`, "")
    if (skipLine !== "") lines.push(skipLine, "")
    return lines
  }
  lines.push(
    "配置忽略条目与豁免记录必须成对：每条配置忽略要有对应豁免记录，每条豁免记录也要在配置里找到落点。",
    "",
  )
  if (skipLine !== "") lines.push(skipLine, "")
  if (unmatchedConfig.length > 0) {
    lines.push("配置里有但豁免记录缺失：", "")
    for (const entry of unmatchedConfig) {
      lines.push(`- ${entry.file} → ${entry.pattern}（来源：${entry.source}）`)
    }
    lines.push("")
    lines.push("模板基线排除项首次写入时需登记对应豁免记录，登记后本区块才会显示为一致。", "")
  }
  if (unmatchedExemptions.length > 0) {
    lines.push("豁免记录声称配置抑制但配置里无对应忽略：", "")
    for (const record of unmatchedExemptions) {
      const dimensions = [
        record.pathPattern ? `path_pattern=${record.pathPattern}` : "",
        record.ruleKeys && record.ruleKeys.length > 0 ? `rule_keys=${record.ruleKeys.join(",")}` : "",
        record.file ? `file=${record.file}` : "",
      ].filter((s) => s !== "")
      lines.push(`- 豁免记录：${dimensions.join(" · ")}（change=${record.changeId}）`)
    }
    lines.push("")
  }
  return lines
}

/** verify_tool 三分支①（直提）：自上次工具检查后无代码/配置变更且本层无待复核/待裁定项。
 *  替换式最小视图：不渲染 worktree/变更范围区块（避免与既有 baseRef..HEAD 累计口径提示冲突），
 *  文案只给结论，不展示检查点 hash。豁免区块只取段二（本轮抑制 + 历史存量）与段三（配置一致性），
 *  不列段一清单——本视图没有待提报的问题，清单无可对照的动作。 */
function renderToolDirectSubmit(exemptionSection?: ExemptionSectionCtx): string {
  const lines = [
    "# ✅ 当前轮到你执行",
    "",
    "自上次工具检查后，worktree 无代码/配置变更（仅 openspec 文档变更或无变更），本层亦无待复核/待裁定 issue。",
    "",
  ]
  lines.push("无需运行全量工具检查。", "")
  lines.push(...renderExemptionSection(exemptionSection, { consistency: true }))
  lines.push(
    "## 操作指引",
    "",
    "1. 提交前须申报本轮必做清单处理结果：以一条 `step` 名首段为 `no_change` 的 `must_do_checks` 条目声明本轮整体豁免必做清单（completed=false，并附结构化 skip_reason 注明判定依据），或按视图「本 step 必做清单」逐项申报（completed=true 附执行结果；无法执行项置 completed=false + 结构化 skip_reason）",
    `2. 结构化 skip_reason 格式：\`${SKIP_REASON_FORMAT}\``,
    `3. 调用 \`opx_agent_submit({ step_id: "verify_tool", verdict: "passed", must_do_checks: <必做清单申报结果> })\` 提交通过后结束会话。`,
    "",
  )
  return lines.join("\n")
}

/** verify_tool 三分支②（仅处理待复核项）：无代码/配置变更但有本层待复核/待裁定项 →
 *  仅复核/裁定待处理项，不跑全量工具扫描，处理完成后提交。豁免区块（含段一清单）由
 *  renderToolChildren 统一挂载，本函数不重复渲染。 */
function renderToolAdjudicateOnly(
  item: WorkItem,
  rec: EngineRecommendation,
  ctxAgent: string,
  exemptionCtx?: ExemptionHintCtx,
  exemptionSection?: ExemptionSectionCtx,
): string {
  const lines = [
    "# ✅ 当前轮到你执行",
    "",
    "自上次工具检查后，worktree 无代码/配置变更，无需运行全量工具检查。",
    "",
  ]
  lines.push("仅处理以下本层待复核 / 待裁定项，处理完成后提交：", "")
  lines.push(...renderToolChildren(item, ctxAgent, exemptionCtx, exemptionSection))
  lines.push("## 操作指引", "")
  lines.push(
    "1. 逐项复核/裁定上方各项：待复核 issue 经 `recheck_adjudications` 复核（通过置 done、不通过驳回并附驳回原因）；待裁定豁免经 `exempt_adjudications` 裁定（dismissed/rejected）",
  )
  lines.push(
    "2. 提交前须申报本轮必做清单处理结果：以一条 `step` 名首段为 `no_change` 的 `must_do_checks` 条目声明本轮整体豁免必做清单（completed=false + 结构化 skip_reason 注明判定依据），或按视图「本 step 必做清单」逐项申报",
  )
  lines.push(`3. 结构化 skip_reason 格式：\`${SKIP_REASON_FORMAT}\``)
  lines.push(`4. 全部处理完成 → commit → \`opx_agent_submit({ step_id: "${rec.stepId}", verdict: "passed", must_do_checks: <必做清单申报结果> })\``)
  lines.push("")
  return lines.join("\n")
}

/** blocker 留痕区块标题（审查者视角）：任务验证视图的申报核验依据口径。 */
const BLOCKER_TRAIL_TITLE_REVIEW = "## Blocker 留痕（人工/不可验证任务的申报依据）"
/** blocker 留痕区块标题（开发者视角）：已处理 blocker 的用户确认记录，dev 凭记录重新申报完成。 */
const BLOCKER_TRAIL_TITLE_DEV = "## Blocker 留痕（已处理 blocker 的用户确认，凭记录申报完成）"

/** blocker 留痕区块（任务验证视图 verify_task / quality_review 与 developer implement 视图共用同一实现）：
 *  渲染已 resolved 且带用户答复留痕的 blocker 摘要（task_id / 描述 / 用户确认）——「人工执行/
 *  环境不可验证」任务经 blocker 上报、用户确认留痕后由开发者凭记录重新申报，审查者核验该留痕
 *  后方可经 verified_tasks 确认（人工任务协议的申报依据）。复用 readBlockers 读取，无留痕不渲染；
 *  经 title 参数区分视角措辞（审查者核验申报 / 开发者凭记录申报）。 */
function renderBlockerTrail(item: WorkItem, title: string): string[] {
  const resolved = readBlockers(item).filter((b) => b.status === "resolved" && b.userResponse)
  if (resolved.length === 0) return []
  const lines = [title, ""]
  for (const b of resolved) {
    lines.push(`- Blocker #${b.id}${b.taskId ? ` | Task #${b.taskId}` : ""} | ${b.category}`)
    lines.push(`  - 描述：${b.description}`)
    lines.push(`  - 用户确认：${b.userResponse}`)
  }
  lines.push("")
  return lines
}

/** verify_task step：task children 待验证列表 + task 层 issue 主区块 + 调用者可裁定的豁免申请（待裁定）。 */
function renderTaskChildren(item: WorkItem, ctxAgent: string, exemptionCtx?: ExemptionHintCtx): string[] {
  const lines: string[] = []
  const pendingTasks = readTasks(item).filter((t) => t.status === "submitted")
  if (pendingTasks.length > 0) {
    lines.push("## Task (待验证)", "")
    for (const t of pendingTasks) lines.push(renderTaskItem(t))
    lines.push("")
  }
  lines.push(...renderBlockerTrail(item, BLOCKER_TRAIL_TITLE_REVIEW))
  const issues = issueChildrenOf(item)
  const own = issues.filter((c) => isAgentOwnedIssue(c, ctxAgent))
  lines.push(...renderChildrenSection("Issue (待复核)", own, exemptionCtx))
  const pending = issues.filter((c) => isTaskAdjudicable(c))
  lines.push(...renderChildrenSection("Issue (待裁定是否可豁免)", pending, exemptionCtx))
  return lines
}

/** verify_quality step：各维度 reviewer 渲染本维度报源 review 态 issue + 本维度豁免申请（待裁定）。
 *  维度审查者不挂段一清单与段三配置核对，只保留段二（本轮抑制 + 历史存量）摘要。 */
function renderQualityChildren(
  item: WorkItem,
  ctxAgent: string,
  exemptionCtx?: ExemptionHintCtx,
  exemptionSection?: ExemptionSectionCtx,
): string[] {
  const dimension = agentToDimension(ctxAgent)
  if (!dimension) return []
  // task child 无 dimension 归因（resolveChildIssueFields 缺省 style），必须按 type 排除
  const issues = issueChildrenOf(item)
  const own = issues.filter((c) => isAgentOwnedIssue(c, ctxAgent))
  const lines: string[] = []
  lines.push(...renderChildrenSection("Issue (待复核)", own, exemptionCtx))
  const pending = issues.filter((c) => isQualityAdjudicable(c, dimension, ctxAgent))
  lines.push(...renderChildrenSection("Issue (待裁定是否可豁免)", pending, exemptionCtx))
  lines.push(...renderExemptionSection(exemptionSection, { list: false, consistency: false }))
  return lines
}

/** quality_review step：simple 合并审查者（openspec-reviewer）三区块合并视图——
 *  Task(待验证)（任务验证语义来自 verify_task 的 submitted 列表）+ Issue(待复核) + Issue(待裁定是否可豁免)，
 *  issue 归属来自 quality 层口径（openspec-reviewer 无固定维度：待复核按报源 === 调用者、
 *  待裁定按报源 === 调用者，见 isAgentOwnedIssue / isQualityAdjudicable）。 */
function renderMergedChildren(
  item: WorkItem,
  ctxAgent: string,
  exemptionCtx?: ExemptionHintCtx,
  exemptionSection?: ExemptionSectionCtx,
): string[] {
  const lines: string[] = []
  const pendingTasks = readTasks(item).filter((t) => t.status === "submitted")
  if (pendingTasks.length > 0) {
    lines.push("## Task (待验证)", "")
    for (const t of pendingTasks) lines.push(renderTaskItem(t))
    lines.push("")
  }
  lines.push(...renderBlockerTrail(item, BLOCKER_TRAIL_TITLE_REVIEW))
  const issues = issueChildrenOf(item)
  const own = issues.filter((c) => isAgentOwnedIssue(c, ctxAgent))
  lines.push(...renderChildrenSection("Issue (待复核)", own, exemptionCtx))
  const pending = issues.filter((c) => isQualityAdjudicable(c, agentToDimension(ctxAgent), ctxAgent))
  lines.push(...renderChildrenSection("Issue (待裁定是否可豁免)", pending, exemptionCtx))
  // simple 合并审查同样提报问题：挂完整豁免区块（段一清单 + 段二抑制 + 段三配置一致性）
  lines.push(...renderExemptionSection(exemptionSection, { list: true, consistency: true }))
  return lines
}

/** verify_cleanup step：developer 收尾视角。
 *  - 待修复：todo 态 issue（isAgentOwnedIssue 对 developer 仅命中 todo 态且非豁免申请）
 *  - 自报待复核：报源为当前 agent（openspec-developer）的 review 态 issue——收尾阶段自报自裁，
 *    经 recheck_adjudications 自行复核收敛（isAgentOwnedIssue 只命中 todo 态，此处显式补充）
 *  - 自报待裁定豁免：报源为当前 agent 且带 exempt_request 标记——经 exempt_adjudications 自行裁定
 */
function renderCleanupChildren(item: WorkItem, ctxAgent: string, exemptionCtx?: ExemptionHintCtx): string[] {
  const issues = issueChildrenOf(item)
  const lines: string[] = []
  const toFix = issues.filter((c) => isAgentOwnedIssue(c, ctxAgent))
  renderTodoFixBlocks(lines, toFix, exemptionCtx)
  const ownReview = issues.filter(
    (c) => readIssueSource(c) === ctxAgent && c.phase === "review" && c.metadata[EXEMPT_REQUEST_KEY] === undefined,
  )
  lines.push(...renderChildrenSection("Issue (自报待复核 · 本 step 自行复核裁定)", ownReview, exemptionCtx))
  const ownPending = issues.filter(
    (c) => readIssueSource(c) === ctxAgent && c.metadata[EXEMPT_REQUEST_KEY] !== undefined,
  )
  lines.push(...renderChildrenSection("Issue (自报豁免申请 · 待自行裁定)", ownPending, exemptionCtx))
  return lines
}

/** 调用者 agent → 审查维度（DIMENSION_AGENT_MAP 反查）。 */
function agentToDimension(agent: string): Dimension | undefined {
  return agentToReviewDimension(agent)
}

/** 渲染 children 区块：标题 + 逐条列表，空列表返回空数组。 */
function renderChildrenSection(title: string, children: WorkItem[], exemptionCtx?: ExemptionHintCtx): string[] {
  if (children.length === 0) return []
  const lines = [`## ${title}`, ""]
  for (const c of children) lines.push(renderChildIssue(c, exemptionCtx))
  lines.push("")
  return lines
}

/** 待修复 issue 区块渲染（implement 与 verify_cleanup 两处待修复清单共用）：blocking/info 拆分后渲染同标题区块。 */
function renderTodoFixBlocks(lines: string[], toFix: WorkItem[], exemptionCtx?: ExemptionHintCtx): void {
  const blocking = toFix.filter((c) => isBlockingSeverity(c.severity))
  const info = toFix.filter((c) => !isBlockingSeverity(c.severity))
  if (blocking.length > 0) {
    lines.push(...renderChildrenSection("Issue (待修复 · Low 及以上，必办)", blocking, exemptionCtx))
  }
  if (info.length > 0) {
    lines.push(...renderChildrenSection("Issue (待修复 · Info，建议修复，不阻塞提交)", info, exemptionCtx))
  }
}

/** 逐条 issue 的豁免相关只读提示（a：tool 层无规则名提示；b：疑似行号漂移提示）。纯渲染，不写任何状态。
 *  b 仅提示「(rule+file) 命中清单但 line 不同」的条目；已命中降级（exempted_hit 标记，
 *  即 (rule+file+line) 完全命中）的 issue 不重复提示漂移。 */
function appendExemptionHints(
  lines: string[],
  child: WorkItem,
  f: ReturnType<typeof resolveChildIssueFields>,
  exemptionCtx: ExemptionHintCtx | undefined,
): void {
  const rule = typeof child.metadata["rule"] === "string" ? child.metadata["rule"] : ""
  if (f.sourcePhase === "tool" && rule === "") {
    lines.push("  - 无规则名：豁免结论不会写入跨 change 清单，下个 change 将重新报此问题")
  }
  if (exemptionCtx && f.file !== "" && child.metadata[EXEMPTED_HIT_KEY] === undefined) {
    // 忽略行号后再匹配一次（共享匹配函数，覆盖精确三元组与路径模式/规则键豁免），
    // 命中但行号不同 → 疑似行号漂移。整文件/整类命中（line=0）是设计内语义，不提示漂移。
    const target = exemptionTargetOfChild(child)
    const record = exemptionCtx.items.find((it) =>
      matchesExemption({ ...target, line: undefined }, { ...it, line: undefined }),
    )
    const recordLine = record?.line ?? 0
    if (record && recordLine > 0 && recordLine !== f.line) {
      lines.push(`  - 疑似行号漂移：豁免清单记录 line=${recordLine}，当前报 line=${f.line}，请核对是否同一问题`)
    }
  }
}

/** 单个 issue child 渲染（参考 views.renderIssueItem 风格，字段来自 WorkItem.metadata）。 */
function renderChildIssue(child: WorkItem, exemptionCtx?: ExemptionHintCtx): string {
  const f = resolveChildIssueFields(child)
  const id = child.externalId ?? child.id.replace(/^issue:/, "")
  const rule = typeof child.metadata["rule"] === "string" ? ` | ${child.metadata["rule"]}` : ""
  const lines = [
    `- Issue #${id}${rule ? ` | ${rule}` : ""}`,
  ]
  if (f.file) lines.push(`  - 文件：${formatFilePath(f.file, f.line)}`)
  lines.push(`  - 描述：${child.description}`)
  appendExemptionHints(lines, child, f, exemptionCtx)
  if (child.metadata[EXEMPTED_HIT_KEY] !== undefined) {
    const rule = typeof child.metadata[EXEMPTED_HIT_KEY] === "string" ? child.metadata[EXEMPTED_HIT_KEY] : ""
    // 历史存量逐条标注：新流程不再产生降级，措辞只说明「来自历史状态、不参与本轮判定」，
    // 与「豁免与抑制」区块段二汇总行共用 STOCK_EXEMPTION_NOTE 单一表述。
    lines.push(`  - ⚠️ ${STOCK_EXEMPTION_NOTE}（命中项目级豁免清单${rule ? ` rule=${rule}` : ""}）`)
  }
  if (typeof child.metadata["suggestion"] === "string") lines.push(`  - 建议：${child.metadata["suggestion"]}`)
  if (typeof child.metadata["reject_reason"] === "string") lines.push(`  - 驳回原因：${child.metadata["reject_reason"]}`)
  if (typeof child.metadata["refix_count"] === "number") lines.push(`  - 修复未过次数：${child.metadata["refix_count"]}`)
  if (child.metadata[EXEMPT_REQUEST_KEY] !== undefined) lines.push("  - 豁免申请中：等待裁定")
  return lines.join("\n")
}
