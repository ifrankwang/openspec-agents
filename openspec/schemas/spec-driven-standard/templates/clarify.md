## Decisions（决策结论）

<!-- One entry per resolved doubt, recording only the FINAL conclusion with a
     one-line rationale when needed. The clarify record is a snapshot of final
     decisions, not an interview transcript: when a later decision supersedes
     an earlier one on the same point, rewrite the entry in place — do not
     append a superseded round or keep the superseded conclusion. Cover the
     dimensions below: problem & intent, users & scenarios, scope,
     related-surface survey, data model, business rules, rule boundary,
     integration boundaries, architecture direction. Evidence-backed findings
     are labelled [fact] (with evidence) and are not treated as user decisions;
     any conclusion that changes the contract or key business semantics carries
     a source label ([user-decided] / [user-delegated] / [fact] /
     [agent-inferred]); [agent-inferred] items are not settled and must return
     to the confirmation gate. Division of labour with
     Architecture Direction:
     this section records the per-question interview conclusions, while
     Architecture Direction records only the plan summary the user explicitly
     confirmed — the same architecture decision is never written to both. -->

- <!-- decision -->

## Users & Scenarios（用户与场景）

<!-- Required when the change touches a user-visible interface: who uses it,
     in which scenario, how often, what they are most afraid of doing wrong,
     and what they should be able to tell at a glance after the change. When
     no user-visible interface is involved, one line stating that is enough.
     Interface confirmation conclusions are recorded in the Confirmation Log,
     not repeated in this section. -->

- <!-- 谁用 · 什么场景 · 多久一次 · 最怕误操作什么 · 改动后该一眼看出什么 -->

## Confirmation Log（确认记录）

<!-- Two independent anchors: 契约增量确认 and 界面确认. Each entry records
     what was confirmed (key points) and how it was confirmed
     ([user-decided] / [user-delegated] / unattended 自决 + a one-line reason).
     When one conversation covers both gates, still write two entries; a
     missing anchor means that gate is not confirmed. -->

| 确认对象 | 确认要点 | 确认方式 | 确认结论 |
|---|---|---|---|
| <!-- 接口数据 / 界面 --> | <!-- one sentence --> | <!-- [user-decided] / [user-delegated] / unattended 自决 + reason --> | <!-- conclusion --> |

## Related-Surface Survey

<!-- 关联场景清点：every consumer of the capability being changed, grounded in
     code evidence (file/class/method): functional entry points (API endpoints,
     import/export entries, scheduled jobs, message consumers, frontend calls),
     shared processing logic reused by multiple entry points, and downstream
     data consumers (readers/writers of the tables, fields, events, or export
     artifacts involved). Every entry carries a scoping verdict (adapted in
     this change, or excluded with a reason) confirmed by the user during the
     interview — the frontier is not empty until every entry has one. When a
     scoping verdict flips (included ↔ excluded), update the entry in place.
     When shared processing logic changes, every consuming
     entry point must be adapted in the SAME change; splitting into separate
     changes requires an explicit boundary rationale confirmed by the user. -->

- <!-- entry point / shared logic / downstream consumer + code evidence + scoping verdict -->

## 字段归属结论（Field Placement）

<!-- 响应字段新增/修改时逐字段记录用户裁定的归属端点与理由（仅列表 /
     仅详情 / 两者）；两者附展示/筛选/排序必要性与 payload 成本。判定基准、
     默认落点与例外论证以能力类别规范为准，此处只记结论；同一字段被后续
     裁定取代时原地更新，不保留历史轮次。改变对外契约或关键业务语义的归属
     结论须带来源标签（[user-decided] / [user-delegated] / [fact] /
     [agent-inferred]）；标 [agent-inferred] 的项未拍板，不得作为已定结论，
     须回确认门。 -->

| 字段 | 归属端点（仅列表/仅详情/两者） | 理由 | 若两者：必要性与 payload 成本 |
|---|---|---|---|
| <field> | <仅列表 / 仅详情 / 两者> | <one-line reason> | <necessity + payload cost, or 不适用> |

## Architecture Direction

<!-- The crystallized approach: chosen direction, key decisions, 2-3 alternatives
     considered with tradeoffs, and the plan summary the user explicitly confirmed
     (interview answers alone do not count as confirmation; the summary must be
     structured per the seven elements of the plan confirmation gate — including
     the itemized plain-language change list, the plain-language
     implementation outline, the related-surface verdicts and
     the rule-boundary verdicts —
     presented as a plain message listing the key points, never a question-tool
     prompt, and only AFTER the interview was exhausted: presenting the plan or
     asking for its confirmation mid-interview is forbidden, and the recommended
     answer attached to a question is not the plan). When the direction is
     reconfirmed, rewrite this section in place — the superseded direction is
     not kept. The complete summary stays here as one piece with source labels
     inline ([user-decided] / [user-delegated] / [fact] / [agent-inferred]);
     only [user-decided] and [user-delegated] items are confirmed decisions,
     while [fact] and [agent-inferred] items remain inline but are not settled —
     do not physically split the summary out of this section. Attach a one-line
     confirmation anchor (the gate plus a short quote of the user's own words),
     not a transcript of the exchange. This is
     the HARD-GATE output — proposal, specs, design, and tasks must stay consistent
     with what is recorded here. -->

## Authoring Tier

<!-- SIMPLE or COMPLEX, with a one-line rationale (criteria in the clarify
     instruction's Phase 2). SIMPLE: orchestrating agent writes proposal →
     specs → design → tasks in one pass. COMPLEX: one generation subagent may
     write in segments (A proposal+specs / B design / C tasks), pausing at
     confirmation gates and resuming per the instruction. Recorded here for
     auditability before Phase 2 starts. -->

- Tier: <!-- SIMPLE / COMPLEX -->
- Rationale: <!-- one line -->

## 执行边界

<!-- 由提案阶段 Phase 3 架构审查产出，主代理在复核 PASS 后写入。按任务组列出
     实施范围，机器可读：本小节内第一个 yaml 围栏由实施流程初始化时解析。
     结构：顶层 task_groups，其下以任务组 id（如 "1"）为键，每项包含
       allowed_directories — 非空字符串数组，相对仓库根的允许改动目录
       allowed_packages    — 非空字符串数组，允许新增/修改的包路径
       notes               — 可空，实施建议
     只列该任务组必须改动的目录与包（含其测试），默认不放开整个仓库。
     写法示例（说明用，非真实数据；实际写入时用 yaml 围栏承载）：
       task_groups:
         "1":
           allowed_directories: ["src/core"]
           allowed_packages: ["src/core/x"]
           notes: "可选实施建议"
     本小节缺失或解析失败时，实施流程按整个 worktree 处理。 -->

## Initial Capabilities

<!-- Preliminary guess of which specs will be created or modified (kebab-case names).
     Finalized in proposal.md Capabilities section. -->

- `<name>`: <!-- what this capability covers -->
