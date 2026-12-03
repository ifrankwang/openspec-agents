## Context

<!-- Background and current state -->

## Goals / Non-Goals

**Goals:**
<!-- What this design aims to achieve -->

**Non-Goals:**
<!-- What is explicitly out of scope -->

## Decisions

<!-- Key design decisions and rationale. For each: the choice, why, and alternatives considered. Any decision that changes the contract or key business semantics must carry a source label ([user-decided] / [user-delegated] / [fact] / [agent-inferred]); [agent-inferred] items are not settled and must go back to the confirmation gate. -->

## Data Model

<!-- MANDATORY when the change involves persistence. Complete DDL: CREATE TABLE with
     columns, types, constraints; field descriptions; indexes; audit fields.
     Follow the project's persistence conventions (AGENTS.md / openspec/config.yaml
     rules: table prefix, primary key strategy, logical delete, audit columns).
     If no persistence, state that explicitly. -->

## Rule Boundary Attachment

<!-- Required when this change adds or alters a business rule, validation or
     blocking check, or introduces/reorders an execution path; otherwise state
     「不适用」 with a one-line reason. State which action or layer the check is
     mounted on, and why no other flow reusing that action can trip it. -->

## Interface Design（界面设计）

<!-- 涉及用户可见界面的视觉、交互或状态呈现时必填；不涉及界面的纯逻辑变更写
     「不适用」+ 一句理由，不强行画屏。

     逐屏写清：
     - 用户动作与承载需求；
     - 每屏字段的必填/可选/禁用/只读，以及用户可辨认的线索（不是只写属性名）；
     - 空、加载、错误三态各自的表现；
     - 视觉规范来源：项目已有 DESIGN.md 则对齐；没有则在本节写清来源或标注
       待定，不新建项目级文档。

     映射表：界面/组件 → 路由/接口 → 触发动作。状态标识与校验同源（与 spec
     的行为要求对应，不重复定义）。字段含义与取值以接口确认为准，本节只描述
     这些值如何被看见。 -->

### 逐屏说明

| 屏 / 入口 | 用户动作 | 承载需求 |
| --- | --- | --- |
| <!-- 屏 --> | <!-- 用户要完成什么 --> | <!-- spec 需求 --> |

### 字段状态与可辨认线索

| 屏 | 字段 | 必填/可选/禁用/只读 | 用户可辨认的线索 |
| --- | --- | --- | --- |
| <!-- 屏 --> | <!-- 字段 --> | <!-- 状态 --> | <!-- 用户看到的提示/样式/文案，不是属性名 --> |

### 状态呈现

| 屏 | 空 | 加载 | 错误 |
| --- | --- | --- | --- |
| <!-- 屏 --> | <!-- 表现 --> | <!-- 表现 --> | <!-- 表现与提示文案 --> |

- 视觉规范来源：<!-- 对齐项目 DESIGN.md / 节内来源 / 待定 -->

### 映射表

| 界面 / 组件 | 路由 / 接口 | 触发动作 |
| --- | --- | --- |
| <!-- 组件 --> | <!-- 路由 / 接口 --> | <!-- 动作 --> |

状态标识与校验同源：<!-- 与 spec 行为要求对应；不重复定义 -->

### 界面确认

<!-- 设计写完后，把逐屏说明用普通人话（布局、交互、状态呈现）列给用户确认，
     结论记入 clarify 的 Confirmation Log「界面确认」锚点；确认后才写 tasks。
     无人值守时按 clarify 指令 Phase 2 规则自决并标注 unattended 自决 + 理由。 -->

## Risks / Trade-offs

<!-- Known risks and trade-offs. Format: [Risk] → Mitigation -->

## Migration Plan

<!-- Steps to deploy, rollback strategy (if applicable). Omit if not applicable. -->

## Open Questions

<!-- Outstanding decisions or unknowns to resolve -->
