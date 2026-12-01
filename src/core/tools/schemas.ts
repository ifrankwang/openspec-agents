/**
 * 6 个 opx_* 工具的纯 JSON Schema 参数定义（内核契约，agent 无关）。
 * 语义与 OpenCode 适配层既有链式 schema 逐一对齐（含嵌套 object/array 校验）；
 * OpenCode 适配层消费本文件后做链式 API 转换，MCP Server 直接按本文件暴露参数。
 */
import type { JSONSchema } from "../provider.ts"
import { SEVERITY_LEVELS } from "../constants.ts"
import { CODE_DIMENSIONS } from "../types.ts"
import { SKIP_REASON_FORMAT } from "./gate.ts"

export const executionBoundarySchema: JSONSchema = {
  type: "object",
  description: "developer 的执行边界",
  properties: {
    allowed_directories: {
      type: "array",
      description: "developer 只能修改/创建文件的目录列表（含实施与验证所需的测试代码目录）",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    allowed_packages: {
      type: "array",
      description: "developer 只能新增/修改代码的包路径列表（含对应的测试包路径）",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    notes: {
      type: "string",
      description:
        "实施建议：关键坑位提醒、组件复用指引、设计约束边缘场景、框架应用说明（如对象映射框架使用要点）；不含目录/包路径（见 allowed_directories/allowed_packages），无则留空",
    },
  },
  required: ["allowed_directories", "allowed_packages", "notes"],
  additionalProperties: false,
}

export const boundaryExpansionSchema: JSONSchema = {
  type: "object",
  description: "reviewer 声明的执行边界扩展",
  properties: {
    allowed_directories: {
      type: "array",
      description: "reviewer 声明的额外允许目录",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    allowed_packages: {
      type: "array",
      description: "reviewer 声明的额外允许包路径",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
  },
  additionalProperties: false,
}

export const taskVerifyItem: JSONSchema = {
  type: "object",
  description: "验证失败的子任务项",
  properties: {
    task_id: { type: "string", minLength: 1, description: "子任务 ID（task 清单中 task 项的 id）" },
    reason: { type: "string", minLength: 1, description: "失败理由" },
  },
  required: ["task_id", "reason"],
  additionalProperties: false,
}

export const mustDoCheckSchema: JSONSchema = {
  type: "object",
  description: "本 step 必做项的单条申报结果（必做清单由 workflow step 声明，见视图「本 step 必做清单」区块）",
  properties: {
    step: {
      type: "string",
      minLength: 1,
      description: "必做项 id，对应视图「本 step 必做清单」区块的条目（首段 id 后可附冒号说明，如 `deep_scan: 核验申报`）",
    },
    completed: { type: "boolean", description: "是否完成" },
    evidence: {
      type: "string",
      description: "完成时必须提供：执行命令/方式 + 结果摘要（含关键输出指标），供审查者分级复验对照",
    },
    skip_reason: {
      type: "string",
      description:
        `未完成时必填：结构化降级理由 JSON，格式：${SKIP_REASON_FORMAT}；` +
        `adjudication 取值：user_response=用户答复 / unattended_auto=无人值守自动降级 / env_unavailable=环境不可用（须附尝试记录）`,
    },
  },
  required: ["step", "completed"],
  additionalProperties: false,
}

export const blockerItem: JSONSchema = {
  type: "object",
  description: "阻塞项",
  properties: {
    source_role: { type: "string", minLength: 1 },
    task_id: { type: "string", minLength: 1 },
    category: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    evidence: { type: "string", minLength: 1 },
    attempted_actions: { type: "string", minLength: 1 },
    options: { type: "array", items: { type: "string", minLength: 1 } },
  },
  required: ["source_role", "category", "description", "evidence", "attempted_actions"],
  additionalProperties: false,
}

export const exemptAdjudicationItem: JSONSchema = {
  type: "object",
  description: "豁免申请裁定项",
  properties: {
    issue_id: { type: "string", minLength: 1, description: "申请豁免的 issue ID" },
    action: {
      type: "string",
      enum: ["dismissed", "rejected"],
      description: "dismissed=豁免成立（issue 置 cancelled）；rejected=驳回（issue 回 todo 继续修复）",
    },
  },
  required: ["issue_id", "action"],
  additionalProperties: false,
}

export const recheckAdjudicationItem: JSONSchema = {
  type: "object",
  description: "待复核 issue 复核项",
  properties: {
    issue_id: { type: "string", minLength: 1, description: "已修复待复核（review 态）的 issue ID" },
    verdict: {
      type: "string",
      enum: ["passed", "rejected"],
      description: "passed=复核通过（issue 置 done）；rejected=复核驳回（issue 回 todo 继续修复）",
    },
    reject_reason: { type: "string", description: "复核驳回原因（verdict=rejected 必填，供 developer 修复参考）" },
  },
  required: ["issue_id", "verdict"],
  additionalProperties: false,
}

export const checkpointSkipReasonItem: JSONSchema = {
  type: "object",
  description: "giveup 决策的必做项结构化降级理由",
  properties: {
    item: { type: "string", minLength: 1, description: "对应的必做项（workflow step 声明的必做清单项，见视图区块）" },
    category: { type: "string", minLength: 1, description: "降级类别，如环境不可用 / 用户裁定豁免 / 无人值守自动降级" },
    adjudication: {
      type: "string",
      enum: ["user_response", "unattended_auto", "env_unavailable"],
      description: "裁定方式：user_response=用户答复 / unattended_auto=无人值守自动降级 / env_unavailable=环境不可用（须附尝试记录）",
    },
    note: { type: "string", description: "降级说明" },
  },
  required: ["item", "category", "adjudication"],
  additionalProperties: false,
}

export const newChildIssueItem: JSONSchema = {
  type: "object",
  description: "提交时新增的 issue child",
  properties: {
    id: { type: "string", minLength: 1, description: "新 issue 的唯一 id（不可为空）" },
    title: { type: "string", minLength: 1, description: "issue 标题（不可为空）" },
    description: { type: "string", minLength: 1, description: "issue 描述（不可为空，参与去重 key）" },
    severity: { type: "string", enum: SEVERITY_LEVELS },
    dimension: {
      type: "string",
      enum: CODE_DIMENSIONS,
      description:
        "issue 归因维度：quality reviewer 报 issue 时由报源自动推断、无需填写（显式填写须与报源维度一致）；tool/task reviewer 报 issue 时必须显式填写",
    },
    file: {
      type: "string",
      description:
        "问题所在文件路径（相对于 worktree），用于精确到单个文件；问题覆盖一类路径时用 path_pattern，二者可同时给出",
    },
    path_pattern: {
      type: "string",
      description:
        "路径 glob（如 src/generated/**），用于表达「这一类路径」；精确单文件用 file，二者可同时给出",
    },
    line: { type: "integer", minimum: 0, description: "问题所在行号（0=整文件/待新建文件）" },
    suggestion: { type: "string", description: "修复建议" },
    rule: {
      type: "string",
      description: "单条规则键（规则标识），无则省略；表达一组规则时用 rule_keys，二者可同时给出",
    },
    rule_keys: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "一组规则键，用于表达「这一组规则」；单条规则用 rule，二者可同时给出",
    },
    root_cause_guess: { type: "string", description: "根因猜测（仅特定维度需要）" },
    tool_eligible: { type: "boolean", description: "是否属于可工具化问题：为 true 时必须附 rule_draft 与 verify_command" },
    rule_draft: { type: "string", description: "可工具化问题的规则草案（lint / 静态分析 / 架构检查规则）" },
    verify_command: { type: "string", description: "验证该规则草案的机器检查命令" },
  },
  required: ["id", "title", "description"],
  additionalProperties: false,
}

export const recoverySchema: JSONSchema = {
  type: "object",
  description: "进度恢复参数。提供后按 phase 恢复阶段状态，< phase 为 completed，== phase 为 in_progress，> phase 为 not_started。",
  properties: {
    phase: {
      type: "string",
      enum: ["task_analysis", "dev_impl", "review"],
      description:
        "恢复到哪个阶段。task_analysis 在 full 下等同 dev_impl（重置本组任务进度并从 implement 开始），仍用于重制任务组与模式切换窗口",
    },
    review_layer: {
      type: "string",
      enum: ["tool", "task", "quality"],
      description:
        "恢复到 review 内某子层（仅 phase=review 时有效）。tool→从 tool 层开始（默认），task→tool 层标记完成从 task 层开始，quality→tool+task 层完成从 quality 层开始。已通过（passed）的审查层标记在恢复时保留，恢复自动跳到第一个未全部通过的子层",
    },
    reopenIssues: {
      type: "boolean",
      default: false,
      description:
        "完成后继续修 issue：将目标任务组全部非 verified issue 置为 rejected，重置 review 进度，回到 dev_impl 阶段。目标组必须为 completed。与 review_layer 互斥。",
    },
    reset_steps: {
      type: "array",
      description:
        "重置指定审查 step 的通过标记为 pending（仅 phase=review 时有效，与 review_layer 互斥）。用于已 passed 但被本层遗漏复核/裁定/任务验证阻塞的 review step 强制重新审查；恢复后 currentStep 落在第一个未全部通过的审查 step，可能早于被重置的 step。值按模式生效：full 模式合法值为 verify_tool/verify_task/verify_quality，simple 模式合法值为 quality_review；传入不属于当前模式的值会在运行时报错。",
      items: { type: "string", enum: ["verify_tool", "verify_task", "verify_quality", "quality_review"] },
    },
  },
  required: ["phase"],
  additionalProperties: false,
}

export const orchInitSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "OpenSpec 变更 ID（change 会话入口；与 review_scope 二选一）" },
    task_group_id: {
      type: "string",
      minLength: 1,
      description: "要初始化的任务组 ID（change 会话入口）。无 recovery 重复调用当前组时保留进度；切换任务组时仅初始化目标组。独立审查会话恢复时可不传。",
    },
    base_branch: {
      type: "string",
      description: "基准分支名（如 main、develop），作为 change 分支（change/{changeId}）的 fork 源与收口合并目标。须为已存在的本地分支（远端引用不支持）；未传则自动从当前 git 分支推导。基准分支在 init 时固化，重入传不同值会被拒绝；主仓库检出分支不需要切换。仅 change 会话入口有效。",
    },
    recovery: recoverySchema,
    project_stacks: {
      type: "array",
      description: "项目形态栈（必传，两入口均需）：每个值必须是当前 skill 索引中某个 skill frontmatter 声明的 stacks 标签（动态校验，无硬编码值域），否则拒绝执行。按项目实际形态声明：前后端同仓时把前后端形态都写进本字段。存入编排会话状态，作为 skill 加载清单过滤、忽略基线与 must_do 门禁的形态过滤基准。",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    project_frameworks: {
      type: "array",
      description: "项目框架栈（必传，两入口均需）：每个值必须是当前 skill 索引中某个 skill frontmatter 声明的 frameworks 标签（动态校验，无硬编码值域），否则拒绝执行。按项目实际框架声明并取并集：前后端同仓时把两端框架都写进本字段，且须与 project_stacks 声明的形态对应。存入编排会话状态，作为 skill 加载清单过滤、忽略基线与 must_do 门禁的框架过滤基准。",
      items: { type: "string", minLength: 1 },
      minItems: 1,
    },
    mode: {
      type: "string",
      enum: ["full", "simple"],
      description:
        "流程模式选择（仅 change 会话入口有效，独立审查会话不使用）：full=完整流程（implement→三重审查+收尾验证）；simple=精简流程（implement→quality_review→done，verify_cleanup 仅作收口漂移/冲突回退落点，正常流转不经过，缺省）。首次新建编排状态时固化；已开始的变更仅在允许窗口内可更新：切换任务组（其他任务组均已完成或从未激活）或 recovery.phase=task_analysis 重制当前组（其他任务组同样须已完成或从未激活）；其余场景传不同 mode 将报错。",
    },
    review_scope: {
      type: "object",
      description:
        "独立审查会话入口（不绑定 OpenSpec change）：与 change_id/task_group_id 互斥——同传报错、都不传报错，两种入口二选一。会话 id 由审查范围确定性推导并在返回体回传，后续所有工具以 change_id 形式传入该会话 id。",
      properties: {
        scope_type: {
          type: "string",
          enum: ["pr", "full"],
          description: "审查范围：pr=按 base_ref..head_ref 本地分支区间审查；full=全量代码库审查",
        },
        base_ref: {
          type: "string",
          minLength: 1,
          description: "pr 形态的基准本地分支。缺省自动推导（优先 main、其次 master）。须为本地分支（origin/* 等远端 ref 不受支持——收尾合并只推进本地分支引用）",
        },
        head_ref: {
          type: "string",
          minLength: 1,
          description: "pr 形态的头部本地分支（审查目标分支，pr 必传）。须为本地分支（origin/* 等远端 ref 不受支持）",
        },
        granularity: {
          type: "string",
          enum: ["simple", "thorough"],
          description: "审查颗粒度：simple=单层合并审查；thorough=三层审查（工具检查→回归验证→五维度质量审查）",
        },
        fix: {
          type: "string",
          enum: ["none", "fix"],
          description: "修复策略：none=只审不修（issue 报告即交付物，审查失败直接收口出报告）；fix=审并修（审查失败回退修复，修复后重审）",
        },
      },
      required: ["scope_type", "granularity", "fix"],
      additionalProperties: false,
    },
  },
  required: ["project_stacks", "project_frameworks"],
  additionalProperties: false,
}

export const setWorktreeSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "change ID" },
    worktree_path: { type: "string", description: "git worktree 的绝对路径（可选，不传则按规范自动生成 .worktree/{changeId}/ws）" },
    branch_name: { type: "string", description: "worktree 对应的分支名（可选，不传则按 change 模型确定性派生：change/{changeId}，整个 change 串行复用同一分支与常驻 worktree）" },
  },
  required: ["change_id"],
  additionalProperties: false,
}

export const statusSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "change ID" },
    dispatch_sessions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          agent: { type: "string", minLength: 1, description: "角色标识" },
          kind: {
            type: "string",
            minLength: 1,
            description: "复用句柄种类，由当前 harness 决定（如 name / session_id / agentId / task_id）；自由字符串，不内置枚举以免绑死具体工具",
          },
          handle: {
            type: "string",
            minLength: 1,
            description: "该角色本次执行者的复用句柄值，由编排者按当前 harness 传实际能用的值",
          },
        },
        required: ["agent", "kind", "handle"],
        additionalProperties: false,
      },
      description: "编排视角在子代理回报后登记本任务组该角色的执行者复用句柄（种类+值，由编排者按当前 harness 决定）；不传则纯只读",
    },
  },
  required: ["change_id"],
  additionalProperties: false,
}

export const completeTaskGroupSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "change ID" },
  },
  required: ["change_id"],
  additionalProperties: false,
}

export const setUnattendedSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "change ID" },
    enabled: { type: "boolean", default: true, description: "true=开启；false=关闭" },
  },
  required: ["change_id"],
  additionalProperties: false,
}

export const agentSubmitSchema: JSONSchema = {
  type: "object",
  properties: {
    change_id: { type: "string", minLength: 1, description: "change ID" },
    step_id: { type: "string", minLength: 1, description: "workflow step 的 id" },
    verdict: { type: "string", enum: ["passed", "failed"], description: "裁决结果" },
    fixed_issue_ids: {
      type: "array",
      description: "声明已修复的 issue child id",
      items: { type: "string" },
    },
    exempt_issue_ids: {
      type: "array",
      description: "声明申请豁免的 issue child id",
      items: { type: "string" },
    },
    exempt_adjudications: {
      type: "array",
      description: "裁定的豁免申请列表：dismissed→cancelled，rejected→回 todo",
      items: exemptAdjudicationItem,
    },
    recheck_adjudications: {
      type: "array",
      description:
        "复核已修复待复核（review 态）issue 的结论列表：passed→done，rejected→回 todo + refix_count 递增 + 写 reject_reason（谁提谁裁定）",
      items: recheckAdjudicationItem,
    },
    checkpoint_decision: {
      type: "string",
      enum: ["continue", "giveup"],
      description: "重试检查点决策：continue=重置该 step tag 并回退 parent；giveup=未解决 children 强制 cancelled 并将 step 标记 completed",
    },
    checkpoint_skip_reasons: {
      type: "array",
      description: "giveup 决策配套：对当前 step 必做清单未覆盖项的结构化降级理由（未覆盖项缺理由则拒绝 giveup）",
      items: checkpointSkipReasonItem,
    },
    new_children: {
      type: "array",
      description: "提交时新增的 issue child",
      items: newChildIssueItem,
    },
    execution_boundary: {
      ...executionBoundarySchema,
      description: "analyze 回退（blocker 裁决）时的执行边界修订（可选）",
    },
    blockers: { type: "array", description: "analyze step：新增 blocker 列表", items: blockerItem },
    blocker_updates: {
      type: "array",
      description: "analyze / implement step：按 blocker_id 置 resolved 并记录用户答复（implement 下人工执行任务凭留痕重新申报的依据）",
      items: {
        type: "object",
        properties: {
          blocker_id: { type: "string", minLength: 1, description: "blocker ID" },
          user_response: { type: "string", minLength: 1, description: "用户答复" },
        },
        required: ["blocker_id", "user_response"],
        additionalProperties: false,
      },
    },
    blocker: {
      ...blockerItem,
      description: "implement step：outcome=blocked 等价，须配合 verdict=failed",
    },
    deployment_notes: {
      type: "array",
      description:
        "implement step：规划文档未记载、实施时新发现的部署注意点（数据/结构变更脚本执行、中间件配置调整、新增配置项或功能开关、外部接口契约变化、依赖清单/构建配置变更）；无则省略",
      items: { type: "string", minLength: 1 },
    },
    completed_task_ids: {
      type: "array",
      description: "implement step：已完成的 task id（覆盖门禁：全部 open/rejected task 必须被覆盖）",
      items: { type: "string" },
    },
    must_do_checks: {
      type: "array",
      description:
        "本 step 必做项申报（implement / review step 通用）：按视图「本 step 必做清单」区块的生效清单逐项申报，passed 提交时遗漏必做项会被门禁拒绝",
      items: mustDoCheckSchema,
    },
    boundary_expansion: {
      ...boundaryExpansionSchema,
      description: "review step：执行边界扩展（仅 verdict=failed 有效）",
    },
    verified_tasks: {
      type: "array",
      description:
        "verify_task / quality_review step（任务验证归属层）：逐项确认验证通过的 task id；passed 提交时 submitted task 必须被 verified_tasks/failed_tasks 全覆盖（工具强制门禁），漏带会被拒绝",
      items: { type: "string" },
    },
    failed_tasks: {
      type: "array",
      description: "verify_task / quality_review step：验证失败的 task 列表（含原因）",
      items: taskVerifyItem,
    },
  },
  required: ["change_id", "step_id", "verdict"],
  additionalProperties: false,
}

/** 6 个 opx_* 工具的 JSON Schema 注册表（工具名 → 参数 schema）。 */
export const TOOL_SCHEMAS: Record<string, JSONSchema> = {
  opx_orch_init: orchInitSchema,
  opx_orch_set_worktree: setWorktreeSchema,
  opx_status: statusSchema,
  opx_orch_complete_task_group: completeTaskGroupSchema,
  opx_orch_set_unattended: setUnattendedSchema,
  opx_agent_submit: agentSubmitSchema,
}
