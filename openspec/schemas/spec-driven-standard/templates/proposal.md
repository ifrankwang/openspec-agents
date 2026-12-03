## Why

<!-- Explain the motivation for this change. What problem does this solve? Why now? -->

## What Changes

<!-- Describe what will change. Be specific about new capabilities, modifications, or removals. -->

## Related Surface

<!-- 关联场景：survey conclusions from clarify.md — each entry point / shared
     processing logic / downstream consumer with code evidence and its scoping
     verdict (adapted in this change, or explicitly justified out with a boundary
     rationale confirmed by the user). Verdicts must match the user-confirmed
     verdicts from the clarify.md interview. Shared processing logic changes must
     cover all consuming entry points in this change. A bare "no related impact"
     without search evidence counts as an incomplete proposal. -->

## Interface Impact（界面影响）

<!-- 本变更是否改动用户可见界面；涉及哪些屏幕 / 入口（没有就写「不涉及」）。
     每屏写清：用户要完成什么动作、对应哪条需求。
     判定规则：关联场景清点中「纳入范围」的前端调用入口或界面消费方存在时，
     不得声明「不涉及」；确有排除的入口必须写明排除理由，否则按 High 报。 -->

- 涉及屏幕 / 入口：
- 每屏用户动作与对应需求：

## 契约变更点（Contract Changes）

<!-- DDL 逐表逐列给全表名、列名、类型、可空性、默认值与用途；不涉及写
     「不涉及 DDL」+ 一句理由。API 逐端点给出方法 + 路径、请求/响应结构变化、
     新增/修改标记与兼容性影响。凡响应结构新增/修改字段，逐字段标注归属
     端点（仅列表 / 仅详情 / 两者）与理由，两者附展示/筛选/排序必要性与
     payload 成本。判定基准、默认落点与例外论证以能力类别规范为准，此处
     只记结论与理由。泛写「有契约变更」不逐条展开视为 proposal 未完成。
      改变对外契约或关键业务语义的每项变更须带来源标签（[user-decided] /
      [user-delegated] / [fact] / [agent-inferred]），与 clarify.md 已确认方案
      一致；标 [agent-inferred] 的项未拍板，不得作为已定结论，须回确认门。 -->

DDL（逐表逐列）：<!-- 表名 / 列名 / 类型 / 可空性 / 默认值 / 用途 -->

| 端点（方法 + 路径） | 请求/响应结构变化 | 新增/修改 | 兼容性影响 |
|---|---|---|---|
| <method + path> | <change> | <新增/修改> | <impact> |

响应字段归属（逐字段）：

| 字段 | 归属端点（仅列表/仅详情/两者） | 理由 | 若两者：必要性与 payload 成本 |
|---|---|---|---|
| <field> | <仅列表 / 仅详情 / 两者> | <reason> | <necessity + payload cost, or 不适用> |

## Implementation Outline

<!-- 实施逻辑：how the change plays out, step by step, in plain business
     language (人话) — where the data comes from, what validation and processing
     it goes through, where it lands, and how each related path scoped in above
     is adapted. Numbered steps. No code-level identifiers (class/method/function
     names) unless the user explicitly asked for technical depth; contract facts
     (table/column/endpoint names) are exempt and stay precise. -->

## Rule Boundary

<!-- 规则边界：required when this change adds or alters a business rule,
     validation or blocking check, or introduces/reorders an execution path;
     otherwise write 「不适用」 + a one-line reason. One table row per rule, plus
     the equivalent-path list. The table form is required so each conclusion can
     be checked item by item. The reasoning method lives in the Rule boundary
     branch of the clarify instruction in schema.yaml - point there, do not
     restate it here. Rule-boundary conclusions that change the contract or key
     business semantics carry a source label ([user-decided] / [user-delegated]
     / [fact] / [agent-inferred]) matching clarify.md; [agent-inferred] items
     must go back to the confirmation gate.

     | 规则 | 该拦的条件 | 该放的例外与合法反例（附应有处理） | 判定挂载点 |
     |---|---|---|---|
     | <rule> | <minimal condition that blocks> | <exception / legitimate counter-example + intended handling> | <business-intent action the check sits on> |

     Equivalent execution paths: one line per path - the intent, the path, and
     whether the check fires correctly on it. -->

## Capabilities

### New Capabilities
<!-- Capabilities being introduced. Replace <name> with kebab-case identifier (e.g., user-auth, data-export, api-rate-limiting). Each creates specs/<name>/spec.md -->
- `<name>`: <brief description of what this capability covers>

### Modified Capabilities
<!-- Existing capabilities whose REQUIREMENTS are changing (not just implementation).
     Only list here if spec-level behavior changes. Each needs a delta spec file.
     Use existing spec names from openspec/specs/. Leave empty if no requirement changes. -->
- `<existing-name>`: <what requirement is changing>

## Impact

<!-- Affected code, APIs, dependencies, systems -->
