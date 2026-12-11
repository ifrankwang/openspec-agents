# 会话证据

主代理有会话 id 时，直接调用本 skill 自带的 `scripts/session-evidence.mjs`：按产品类型解析会话、建本地索引、按层下钻。脚本的 `export` 只回一行摘要，细节用 `show` 按需取；不整段打印原始会话。

## 调用方式

分三段，全部由主代理在本机执行：

1. `export`：解析会话、去重、脱敏，把索引与内容写入系统临时目录，stdout 只输出一行摘要（`exportId=... harness=... session=... turns=... events=... children=... anomalies=... redacted=... cache=...`）。
2. `show --layer 0`：读索引里的轮次清单与辅助会话一行，判断要看哪一轮。
3. `show --turn` / `show --item`：按 ID 下钻到单轮或单条，只输出需要的内容。

错误一律走 stderr 且非零退出；stdout 不混入警告或日志。

## 输入契约

- `--harness` 必填，只接受 `dsh`、`opencode`。其它产品直接报错，不跨产品混查。
- `--session-id` 与 `--file` 二选一，同时传或都不传都报错。
- 不默认当前会话；必须显式给出会话标识或文件。
- `dsh --session-id`：在 `DSH_HOME`（默认 `~/.dsh`）的 `sessions/<bucket>/<会话目录>/` 下查找，优先 `session.v4.jsonl.zstd`，依次回退 `session.v4.jsonl`、`session.jsonl.zstd`、`session.jsonl`。`--file` 直接读上述任一格式。
- `opencode --session-id`：调用 `opencode export <id>` 取 JSON；命令不可用或失败时报错并提示改用 `--file`，不把空结果当完整会话。
- `opencode --file`：读 OpenCode 导出的 JSON，顶层必须是对象且 `messages` 为数组。

## 命令

```
node scripts/session-evidence.mjs export --harness dsh --session-id <id> [--no-redact] [--no-auto-clean] [--clean-older-than 7]
node scripts/session-evidence.mjs export --harness dsh --file <path> [...]
node scripts/session-evidence.mjs export --harness opencode --session-id <ses_id> [...]
node scripts/session-evidence.mjs export --harness opencode --file <path> [...]
node scripts/session-evidence.mjs show --export <exportId> --layer 0
node scripts/session-evidence.mjs show --export <exportId> --turn <turnId>
node scripts/session-evidence.mjs show --export <exportId> --item <itemId> [--max-chars N] [--tail N | --offset N]
node scripts/session-evidence.mjs clean --export <exportId>
node scripts/session-evidence.mjs clean --older-than 7
node scripts/session-evidence.mjs --self-test
```

`--tail` 与 `--offset` 互斥（同传报错）。`--tail N` 取该条内容末尾 N 字符，`--offset N` 从开头第 N 个字符起；实际输出长度取 `min(N, max-chars)`，内容短于请求长度时返回全部。

## 三层与 ID

ID 规则：

- `s1` 根会话，`s2` 起的辅助会话；轮次 `s1.t1`。
- 条目 `s1.t1.u1`（用户）、`a1`（助手）、`c1`（工具或 opx 调用）、`n1`（注入、命令、任务、标题等）；PTC 子调用为 `c1.1`。

| 层 | 输出 | 用途 |
|---|---|---|
| L0 | 根会话逐轮一行：用户意图前 120 字、助手结论前 160 字、工具计数、opx 计数、异常；辅助会话一行（无则写“无”）；`unrenderedEvents` 与 `itemsOverDefaultCap` 提示 | 判断该看哪一轮，不展开全文 |
| L1 | 用户前 1200 字；助手文本前 1200 字加内部思考前 200 字；opx 给结构化字段、参数不超过 2000 字、结果不超过 1000 字；普通工具一行（名字 + 参数不超过 200 字 + 状态/错误首行） | 单轮内定位条目 |
| L2 | 条目全文，默认上限 20 万字符，标题标注“全量（脱敏处为 [REDACTED]）” | 核对某条实际内容 |

`itemsOverDefaultCap` 记录 L1 预览被截断的条目，L2 再报实际截断区间。

## DSH 与 OpenCode 差异

| 方面 | DSH | OpenCode |
|---|---|---|
| 存储 | 每行一个事件（`type/seq/time/data`），整文件 zstd 多帧 | 单个 JSON，`messages[].parts[]` |
| 轮次 | 有 `turn/start`、`turn/end`、`step/start`、`step/end` | 无轮次字段，每条 user 消息开新轮，assistant/tool 跟随 |
| 工具结果 | `tool/call` 与 `tool/result` 按 `callId` 配对；PTC 按 `rootCallId/parentCallId/subCallId` 挂回 | `tool` part 的 `state.input/output` 或顶层 `input/output` |
| 注入 | `agent/inbox/spliced` 的 `inserted[]`，按 user 消息 id 去重 | 无对应结构 |
| 子会话 | `parentSession` 与 `subagent/catalog.childId` 递归解析，深度上限 5，防环；找不到标 `childMissing` | 单文件不发现子会话，L0 标 `childrenNotAvailable=true`，仅提示 `ses_` 引用 |
| 版本 | v4 支持；v0 报“不支持 version 0” | 无版本概念 |

DSH 解码：`zlib.zstdDecompressSync` 一次解多帧；抛错时回退 `zstd -dc`，并把 `tailTruncated=true`；中段损坏报错并给帧数或行号/字节偏移（能定位时），不伪装完整。

## 去重

- 先建 `user/message.data.id` 集合，并记录每条内容的 hash。
- 逐条匹配 `agent/inbox/spliced.inserted[]`：id 命中且内容 hash 相同则跳过；id 命中但 hash 不同则保留为 inbox 条目并标 `dedupeConflict`；id 未命中保留为 inbox。
- `inserted: []` 且 `removedCount > 0` 的事件保留为 inbox 元数据，不参与去重。
- `inserted[].id` 缺失时不做全局 hash 去重，保留原样。

## 脱敏

默认开启，在写 store/index 之前统一递归处理所有字符串，不是字段白名单。字段名大小写不敏感、精确匹配：

`authorization`、`proxy-authorization`、`cookie`、`set-cookie`、`password`、`passwd`、`secret`、`token`、`access_token`、`refresh_token`、`apiKey`/`api_key`/`api-key`/`x-api-key`、`credential`/`credentials`。

文本模式覆盖常见凭证形态：`Bearer <token>`、`sk-`、`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`、`AKIA`、`xox`、PEM 私钥块、JWT。

替换为 `[REDACTED]`；`redacted` 计替换次数，L0 显示 `redacted=N`，L2 标题标注脱敏。`--no-redact` 关闭脱敏并在 stderr 打印风险提示，摘要输出 `redaction=off`。

覆盖范围：tool 参数与结果、PTC、error/meta、command、system/developer、spliced、job、user/assistant 文本与 reasoning、session/title 等所有进入缓存的文本。

## 缓存与清理

- 只写系统临时目录 `opx-session-evidence/exports/<exportId>/`，不写项目目录；目录 0700、文件 0600。
- 原子写 + lock 文件，进程中断不产生半份索引。
- 默认清理 7 天前的导出；`--no-auto-clean` 关闭自动清理，`--clean-older-than N` 调整天数；`clean --export` 删除单份。
- 索引记录源文件路径、mtime、size；`show` 前核对，源文件变了报“索引过期，请重新 export”。

## 错误与退出

非零退出并说明改法的情况：

- 缺 `--harness`、缺 `--session-id`/`--file`、两者同传、`--tail` 与 `--offset` 同传。
- 不支持的 harness。
- 会话 id 找不到、多个候选、产品类型与文件结构不符（列出候选或原因）。
- `show` 的 exportId 不存在、索引过期、turn/item 不存在（提示重新 export）。
- `--self-test` 断言失败（打印失败断言）。

## 支持的会话产品

| 产品 | 是否支持 | 判定 |
|---|---|---|
| DSH | 纳入 | 已实测解析与冒烟 |
| OpenCode | 纳入 | 已实现；合成 JSON 已验证，真实 CLI 与真实导出样本未验证 |
| Claude Code | 本轮排除 | 未要求，也未实现与验证 |
| Codex | 本轮排除 | 未要求，也未实现与验证 |
| ZCode | 本轮排除 | 未要求，也未实现与验证 |

不跨产品混查：一次导出只解析一种产品的会话。

## 读取与比对

1. `export` 拿到 `exportId`，记下 `harness`、`cache`、是否含辅助会话。
2. `show --layer 0` 找目标轮次；辅助会话单独一层行，需要时同样从 L0 下钻。
3. `show --turn` 定位条目；opx 看结构化字段与参数/结果，普通工具只看一行。
4. 只对需要核对的条目 `show --item`；大输出用 `--tail`/`--offset` 分段取，不重复整读。
5. 把条目内容与当前代码、agent 定义、skill 定义、治理原则比对，识别偏差点；来源行写人话（产品、日期、是否含辅助会话），不写路径或 exportId 到用户可见正文。

## 已知限制

- OpenCode 真实 CLI 导出未验证，只有合成 JSON 与文件路径覆盖；CLI 不可用时按错误提示改用 `--file`。
- 脱敏是 best-effort：覆盖常见凭证形态与敏感字段名，不保证识别所有自定义编码或业务字段里的秘密。
- OpenCode 单文件没有子会话发现，`childrenNotAvailable=true` 时辅助会话信息不完整。
- DSH 中段损坏只报位置，不修复；`tailTruncated=true` 表示回退命令行解码，尾部可能缺失。
