---
name: openspec-standard
description: OpenSpec 提案标准初始化与升级——把标准版提案规则（openspec/config.yaml + spec-driven-standard schema 全套）安装到当前项目，统一后续提 change 的质量门槛（关联场景清点、规则边界推演、契约变更详列、人话变更清单与实施逻辑、结构化方案摘要、设计决策来源标注、动笔前访谈与用户确认）。当用户要求初始化、升级或标准化 openspec 提案标准/提案规范时使用。
capabilities: ["openspec-standard"]
---

## 职责

把本 skill 目录 `templates/` 下的标准文件安装到当前项目的 `openspec/` 目录（项目尚未初始化 openspec 时先以 Core Profile 初始化），使该项目此后用 openspec 提 change 时自动遵循统一标准：关联场景清点（共享处理逻辑的变更须与其全部消费入口同一 change 统一适配，同一数据多条落库路径的校验一致性为访谈必问分支）、规则边界推演（新增/修改规则须推演该拦条件、该放的合法例外与反例、同一业务意图的等价执行路径与判定挂载点）、跨接口业务链路场景（牵涉跨接口链路时须写成一条可测试的完整链路，WHEN 写清操作顺序、THEN 写清后续查询的字段内容）、响应字段归属论证与声明（提案逐端点论证归属，spec 逐字段声明，列表默认最小集、详情专属不进列表）、契约变更详列、实施逻辑人话分步（proposal 单列实施逻辑小节，禁代码级名词）、结构化方案摘要（访谈穷尽后才给出，一句话做什么、变更内容人话逐条列明并禁代码级名词，以普通消息确认）、设计决策来源标注（访谈先分清现有事实与待定设计决定，只有后者拿来问用户，禁止把「跟现有能力一样」当事实跳过确认；摘要每条结论标来源，影响契约或业务语义且标为 agent 推断的项须回确认门，架构审查逐条核对来源无来源按 High 报 issue）、动笔前访谈门与用户确认门、任务组实质变更主体、测试随实现同组（禁为测试单开任务组）、单仓变更范围（分仓的前后端默认互不纳入，除非用户明确要求）等。幂等：重跑即把标准升级到插件当前版本，项目自定义内容按下方合并策略保留。

## 前置检查

- `openspec` CLI 不可用（`openspec --version` 失败）→ 提示先安装 `npm install -g @fission-ai/openspec`，终止，不写任何文件。
- CLI 版本检查（非阻断）：用 `openspec version --json` 读取当前版本，再用只读命令 `npm view @fission-ai/openspec version --json` 读取最新发布版本；两者都读到且当前版本落后时，给出升级提示 `npm install -g @fission-ai/openspec@latest`，但继续后续流程、不阻断。任一命令失败或读不到版本时静默跳过本检查，不提示、不阻断。
- 项目根已存在 `openspec/` 目录 → 跳过初始化，直接进入安装/升级流程。
- 项目根不存在 `openspec/` 目录 → 在项目根执行 `openspec init --profile core --tools agents` 完成初始化：建立 `openspec/` 基础结构（config.yaml、changes/、specs/），并在 `.agents/skills/` 下生成 Core Profile 的六个 workflow skill（propose、explore、apply、update、sync、archive）。命令报错 → 原样反馈错误并终止，不继续写标准文件。

## 安装/升级流程

1. 读取本 skill 目录 `templates/` 下全部文件。
2. `openspec/config.yaml`：
   - 项目尚无该文件 → 直接写入模板内容；
   - 已存在 → 合并升级：`schema:` 一律改为 `spec-driven-standard`；`context:` 保留项目已有内容（无则用模板内容）；`rules.*` / `operations.*` 各小节中，与标准条目同源的条目替换为模板最新文本，项目自定义条目（模板中不存在的）原样保留并追加在同小节标准条目之后。删除目标项目 config 中的 `rules.prototype` 节（原型工件已移除，残留会触发未知工件告警）——这是唯一允许从项目侧删除的条目。
3. `openspec/schemas/spec-driven-standard/`：整目录写入（schema.yaml、README.md、`templates/` 下五个文档模板 clarify / proposal / spec / design / tasks）；该目录为标准自有内容，已存在时直接覆盖。升级时若目标项目存在旧副本 `openspec/schemas/spec-driven-standard/agents/architecture-review.md`，删除该文件；若其 `agents/` 目录因此变空，一并删除空目录。同时删除目标项目的 `templates/prototype.md`（幂等，不存在跳过）。
4. 项目既有其它 schema 目录一律不动（既有 change 的 `.openspec.yaml` 可能引用）；在汇报中说明：确认没有 change 再引用旧 schema 后，可手动删除旧目录。
5. 汇报：本次是否新建了 `openspec/` 初始化（Core Profile，及生成的 workflow skill 清单）；本次新建/更新/保留的文件与 config.yaml 条目清单（含升级时删除的旧 `agents/architecture-review.md`，如有）；如项目此前使用其它 schema，说明此后新 change 将使用 spec-driven-standard。

## 约束

- 项目根无 `openspec/` 时由本 skill 自身初始化（`openspec init --profile core --tools agents`）；初始化会创建 `openspec/` 基础结构与 `.agents/skills/` 下的 workflow skill，除此之外只允许写 `openspec/config.yaml` 与 `openspec/schemas/spec-driven-standard/` 下的文件，不修改项目其它任何文件。
- `--profile core` 只对本次初始化生效：profile 存放在 openspec 全局配置里，本机全局 profile 为 custom 时，之后执行 `openspec update` 仍会按 custom 重新生成 workflow skill。
- 标准文本原样落盘，不自行改写；项目特化约束（技术栈、分层架构、质量门工具等）属于项目 AGENTS.md，不在本 skill 范围。
