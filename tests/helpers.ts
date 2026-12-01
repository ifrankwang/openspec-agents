import { __setGitRunner, __setOpenspecCliRunner, type GitRunner } from "../src/core/git"
import { __setMustDoOverride, resolveStepMustDo } from "../src/core/tools/gate"
import { __setKnownStackTags } from "../src/skills/stacks"
import { __setSkillScanRootsForTest, __resetSkillCache } from "../src/skills/resolve"
import { __setContainerRunner, type ContainerRunner } from "../src/core/containers"
import { REPO_SKILL_SCAN_ROOTS } from "../src/skills/scan"
import { loadWorkflowFile, resolveWorkflowPath } from "../src/core/workflow/loader"
import { agent_submit } from "../src/adapters/opencode/tools"
import type { ToolContext } from "../src/core/tools/types"
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, cpSync } from "node:fs"
import { join } from "node:path"

// ─── 深冻结入参 ───

/**
 * 递归冻结对象与数组元素并返回同一引用，模拟宿主（DSH）在调用插件工具前把入参整份冻结为只读。
 * 不依赖 @deepseek-ai/dsh-util-values：本项目不安装该包。
 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

// ─── Fake Git ───

/**
 * 忽略基线守卫（ensureIgnoreBaseline）的 git 视图模拟。null = 不启用（既有命令行为不变）。
 * 按目标文件（.gitignore / .prettierignore）分别描述 index 与工作树状态。
 */
export interface GitignoreFileSim {
  /** `git status --porcelain -- <f>` 整行覆盖（如 "AM .gitignore"）；设置后优先于 untracked/userDirty。 */
  statusLine?: string
  /** 每次 status 调用按顺序返回一行，用于模拟“写盘前干净、写盘后变脏”；用尽后复用最后一项。 */
  statusSequence?: string[]
  /** statusSequence 内部游标（由 runner 写入，用例无需设置）。 */
  statusSeqIdx?: number
  /** 未纳入 index 跟踪：status 输出 "?? <f>"，commit --only 前必须先 add -N。 */
  untracked?: boolean
  /** 存在用户未提交改动：status 输出 " M <f>"。 */
  userDirty?: boolean
  /** 该文件 add -N 失败。 */
  forceAddNFail?: boolean
  /** 该文件 commit 失败。 */
  forceCommitFail?: boolean
  /** add -N 是否已执行（守卫侧写入，用例只读断言）。 */
  addNDone?: boolean
}

export interface GitignoreSim {
  /** 目标文件状态映射；缺省视为已跟踪且干净。 */
  files?: Record<string, GitignoreFileSim>
  /** `git check-ignore -v` 是否命中。 */
  checkIgnoreHit?: boolean
  /** 目标文件之外的已暂存路径（diff --cached --name-only）：非空 = 主仓库暂存区含其它改动。 */
  stagedOutside?: string[]
  /** 当前检出分支；缺省回落 FakeGitRunner.currentBranch。 */
  currentBranch?: string
  /** detached HEAD：true 时 rev-parse --abbrev-ref HEAD 返回 "HEAD"。 */
  detached?: boolean
  /** 是否模拟真实 git 的 pathspec 行为（未跟踪且未 add -N 时 commit 失败）；缺省 true。 */
  commitOnlyFailsWithoutAddN?: boolean
  /** 任意文件 commit 失败。 */
  forceCommitFail?: boolean
  /** commit 成功后 rev-parse --verify HEAD 返回的 oid；缺省回落 defaultBranchOid。 */
  commitOid?: string
  /** `git show --name-only --format= HEAD` 输出；缺省回落到本次 commit 的 pathspec。 */
  showNameOnly?: string
  /** 最近一次成功提交的 pathspec（守卫侧写入，供 show 缺省回落）。 */
  lastCommitPaths?: string[]
}

export class FakeGitRunner implements GitRunner {
  worktrees = new Map<string, { branch: string; path: string }>()
  baseRef = "base000000000000000000000000000000000001"
  dirtyPaths = new Set<string>()
  mergedBranches: string[] = []
  mergeConflictOnNext = false
  forceMergeFailure = false
  revListCount = 0
  currentBranch = "main"
  callLog: string[] = []
  pollutionFiles = new Map<string, string[]>()
  worktreeOpenspecDirty = new Set<string>()
  cachedDiffOut = ""
  diffOut = ""
  /** 收尾合并「合并将写入文件清单」输出（diff --name-only --no-renames <ref> <treeOid> 形态）。 */
  mergeWrittenOut = ""
  /** 收口无害漂移直通判定用三点区间漂移清单（diff --name-only --no-renames <src>...<tgt> 形态）。
   *  默认空 = 基准侧无净变化 = 无害直通；需要回退语义的用例须显式注入非无害文件。 */
  driftDiffOut = ""
  /** 收口 version-only 内容判定输出（diff --no-renames <src>...<tgt> -- <file> 形态）：按文件路径配置；
   *  仅含 "version" 行变化 → 无害直通，含其他变更行 → 回退。未按路径命中时回退 versionOnlyDiffDefault。 */
  versionOnlyDiffByFile = new Map<string, string>()
  versionOnlyDiffDefault = ""
  /** 强制 version-only 内容判定查询失败（内容查询保守回退测试用；不影响漂移清单查询）。 */
  failVersionOnlyDiff = false
  /** 暂存-工作区差异输出（diff --name-only -- <paths> 形态；非空 = 部分暂存）。 */
  unstagedDeltaOut = ""
  treeShas: string[] = []
  commitShas: string[] = []
  mainAheadCount = 0
  private treeCount = 0
  private commitCount = 0
  /** rev-parse HEAD 的可配置 sha 序列（工具检查点增量检测用）：非空时按调用顺序逐次返回，耗尽后停留末位。 */
  headShas: string[] = []
  private headIdx = 0
  /** diff --name-only <range>..HEAD 按 range 配置输出（key 为完整 "<range>..HEAD" 字符串）。 */
  diffNameOnlyByRange = new Map<string, string>()
  /** diff --name-only 未按 range 命中时的缺省输出。 */
  diffNameOnlyDefault = ""
  /** 强制 diff 失败（git 不可用降级测试用）。 */
  failDiff = false
  /** status --porcelain 按 worktree 配置输出（detectChanges 未提交变更测试用）。 */
  statusPorcelainOutput = new Map<string, string>()
  /** 仅作用于 `status --porcelain openspec`（带 openspec 路径前缀参数）查询的脏标记：
   *  收口归档「CLI 成功后 openspec 有变化 → 归档 commit」用例注入用，不影响全量 porcelain 查询。 */
  openspecScopedDirty = new Set<string>()
  /** 强制 status 失败（git 不可用降级测试用）。 */
  failStatus = false
  /** 强制 runChecked 侧 add 失败（自动提交失败路径测试用）。 */
  failAdd = false
  /** 强制 runChecked 侧 commit 失败（自动提交失败路径测试用）。 */
  failCommit = false
  /** 强制 runChecked 侧 worktree remove 失败（收尾清理补救链测试用）。 */
  failWorktreeRemove = false
  /** merge-base --is-ancestor 结果：未按 (source,target) 参数对命中时的全局兜底值。 */
  sourceIsAncestor = false
  /** merge-base --is-ancestor 结果按 (source, target) 参数对配置：key 为 `${source} ${target}`（已去 refs/heads/ 前缀）。
   *  支持收口重试序列（漂移检查 base→change 与合并幂等检查 change→base 分别配置）；
   *  未命中时按 branchParents fork 链推导（worktree add -b / git branch 建分支时登记），仍无结论回退 sourceIsAncestor。 */
  isAncestorPairs = new Map<string, boolean>()
  /** 分支 fork 源登记（branch -> fork 源 ref）：建分支动作（worktree add -b / git branch）时写入，供 is-ancestor 推导。 */
  branchParents = new Map<string, string>()
  /** merge-tree 冲突注入（一次性）：true 时下一次 merge-tree 返回退出码 1。 */
  mergeTreeConflictOnNext = false
  /** 分支 tip oid（rev-parse <branch> 与 update-ref CAS 旧值校验共用）；未配置时取 defaultBranchOid。 */
  branchOids = new Map<string, string>()
  defaultBranchOid = "abc123def456"
  /** update-ref 成功记录（含 CAS 旧值），收尾合并推进断言用。 */
  refUpdates: { ref: string; newOid: string; oldOid: string }[] = []
  /** commit-tree 调用记录（tree/parents/message），合并提交双父断言用。 */
  commitTreeCalls: { tree: string; parents: string[]; message: string }[] = []
  /** commit-tree 消息命中 "Merge branch '<branch>'" 时记录分支名，收尾合并断言用。 */
  mergeCommitBranches: string[] = []
  /** 结构化调用记录（run/runChecked 通用），断言某命令是否以特定目录为目标。 */
  callSites: { dir: string; args: string[]; checked: boolean }[] = []
  /** 本地分支集合（rev-parse --verify refs/heads/<name> 与 for-each-ref refs/heads 判定源）。 */
  localBranches = new Set<string>(["main", "master"])

  /** 生成目录忽略守卫测试专用：null = 不启用（既有测试行为完全不变）。启用后按下列字段模拟
   *  .gitignore 在版本库 / index / 工作树中的视图，供 ensureGeneratedDirsIgnored 的提交路径断言。 */
  gitignoreSim: GitignoreSim | null = null

  async run(worktree: string, args: string[]): Promise<string> {
    this.callLog.push(args.join(" "))
    this.callSites.push({ dir: worktree, args, checked: false })
    const cmd = args[0]
    const rest = args.slice(1)

    if (cmd === "worktree") {
      if (rest[0] === "list") {
        // porcelain 形态（收尾合并检出检测用）：主仓库条目始终存在，检出分支取 currentBranch；
        // linked worktree 条目取 worktrees map。非 porcelain 形态保持旧输出（discoverDiskWorktrees 解析用）。
        if (rest.includes("--porcelain")) {
          const blocks = [
            `worktree ${worktree}\nHEAD ${this.defaultBranchOid}\nbranch refs/heads/${this.currentBranch}`,
          ]
          for (const [p, info] of this.worktrees) {
            blocks.push(`worktree ${p}\nHEAD ${this.defaultBranchOid}\nbranch refs/heads/${info.branch}`)
          }
          return blocks.join("\n\n")
        }
        return Array.from(this.worktrees.entries())
          .map(([p, info]) => `${p} abc123 [${info.branch}]`)
          .join("\n")
      }
      if (rest[0] === "add") {
        const branchIdx = rest.indexOf("-b")
        // 两种形态：`add -b <branch> <path> <fork>`（建分支并检出）与 `add <path> <branch>`（检出既有分支）
        const branch = branchIdx >= 0 ? rest[branchIdx + 1] : rest[2] ?? ""
        const wtPath = branchIdx >= 0 ? rest[branchIdx + 2] : rest[1] ?? ""
        const fork = branchIdx >= 0 ? rest[branchIdx + 3] ?? null : null
        if (branch && wtPath) {
          this.worktrees.set(wtPath, { branch, path: wtPath })
          this.localBranches.add(branch)
          if (fork) this.branchParents.set(branch, fork.replace(/^refs\/heads\//, ""))
          mkdirSync(wtPath, { recursive: true })
          const srcOpenspec = join(worktree, "openspec")
          const destOpenspec = join(wtPath, "openspec")
          if (existsSync(srcOpenspec)) {
            cpSync(srcOpenspec, destOpenspec, { recursive: true })
          }
        }
        return ""
      }
      if (rest[0] === "remove") {
        this.worktrees.delete(rest[1])
        return ""
      }
    }

    if (cmd === "merge-base") return this.baseRef
    if (cmd === "for-each-ref" && rest.some((a) => a.includes("refs/heads"))) {
      return Array.from(this.localBranches).join("\n")
    }
    // 忽略基线守卫专用分流（gitignoreSim 启用时才生效，null = 既有逻辑完全不变）
    if (this.gitignoreSim !== null) {
      const sim = this.gitignoreSim
      const fileSim = (path: string): GitignoreFileSim => sim.files?.[path] ?? {}
      // check-ignore -v -- <entry>：命中 → ".gitignore:2:<entry>\t<entry>"；未命中 → ""（真实 git 退出码 1，run 侧空串即未命中）
      if (cmd === "check-ignore" && rest[0] === "-v" && rest[1] === "--") {
        const entry = rest[2] ?? ""
        return sim.checkIgnoreHit === true ? `.gitignore:2:${entry}\t${entry}` : ""
      }
      // rev-parse --abbrev-ref HEAD：detached → "HEAD"；否则 sim 分支优先，缺省回落 runner 分支
      if (cmd === "rev-parse" && rest[0] === "--abbrev-ref" && rest[1] === "HEAD") {
        return sim.detached === true ? "HEAD" : sim.currentBranch ?? this.currentBranch
      }
      // status --porcelain -- <f>：按文件模拟 index / 工作树状态
      if (cmd === "status" && rest[0] === "--porcelain" && rest[1] === "--" && rest[2]) {
        const target = rest[2]
        const st = fileSim(target)
        if (st.statusSequence !== undefined && st.statusSequence.length > 0) {
          const idx = Math.min(st.statusSeqIdx ?? 0, st.statusSequence.length - 1)
          st.statusSeqIdx = idx + 1
          return st.statusSequence[idx]
        }
        if (st.statusLine !== undefined) return st.statusLine
        if (st.untracked === true) return `?? ${target}`
        if (st.userDirty === true) return ` M ${target}`
        return ""
      }
      // rev-parse --verify HEAD：返回 commitOid（缺省回落 defaultBranchOid）
      if (cmd === "rev-parse" && rest[0] === "--verify" && rest[1] === "HEAD") {
        return sim.commitOid ?? this.defaultBranchOid
      }
      // diff --cached --name-only：stagedOutside 非空 = 主仓库暂存区含目标文件之外的已暂存改动
      if (cmd === "diff" && rest[0] === "--cached" && rest[1] === "--name-only") {
        return (sim.stagedOutside ?? []).join("\n")
      }
      // show --name-only --format= HEAD：缺省返回本次提交 path
      if (cmd === "show" && rest[0] === "--name-only" && rest.includes("HEAD")) {
        if (sim.showNameOnly !== undefined) return sim.showNameOnly
        return (sim.lastCommitPaths ?? []).join("\n")
      }
      // add -N -- <f>：登记到 sim（intent-to-add），供 commit --only 分流判定
      if (cmd === "add" && rest[0] === "-N" && rest[1] === "--" && rest[2]) {
        fileSim(rest[2]).addNDone = true
        return ""
      }
    }
    if (cmd === "rev-list" && rest[0] === "--count") {
      if (rest[1] && /^[0-9a-f]{7,}\.\./.test(rest[1])) return String(this.mainAheadCount)
      return String(this.revListCount)
    }
    if (cmd === "rev-parse") {
      if (rest[0] === "--abbrev-ref" && rest[1] === "HEAD") return this.currentBranch
      if (rest[0] === "HEAD" && this.headShas.length > 0) {
        const sha = this.headShas[Math.min(this.headIdx, this.headShas.length - 1)]
        this.headIdx++
        return sha
      }
      // 分支/ref 名直查（收尾合并 CAS 旧值与源 tip 解析）；未配置回退缺省 oid
      const refName = rest[0] && !rest[0].startsWith("-") ? rest[0].replace(/^refs\/heads\//, "") : ""
      if (refName && this.branchOids.has(refName)) return this.branchOids.get(refName)!
      return this.defaultBranchOid
    }

    if (cmd === "write-tree") {
      const sha = `tree${String(this.treeCount++).padStart(4, "0")}0000000000000000000000000000`
      this.treeShas.push(sha)
      return sha
    }
    if (cmd === "commit-tree") {
      const sha = `poll${String(this.commitCount++).padStart(4, "0")}0000000000000000000000000000`
      this.commitShas.push(sha)
      const parents: string[] = []
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "-p") parents.push(rest[i + 1])
      }
      const msgIdx = rest.indexOf("-m")
      const message = msgIdx >= 0 ? rest[msgIdx + 1] : ""
      this.commitTreeCalls.push({ tree: rest[0], parents, message })
      const merged = message.match(/^Merge branch '(.+)'$/)
      if (merged) this.mergeCommitBranches.push(merged[1])
      return sha
    }
    if (cmd === "diff") {
      if (rest[0] === "--cached") return this.cachedDiffOut
      // 收尾合并两个新形态独立匹配（不误撞 diffOut 恒返回，也不误撞 reconcileMainPollution
      // 的 `diff --name-only <ref> <ref> -- <files>` 两 ref 带 -- 尾参形态）：
      // - 合并写入清单：--name-only --no-renames <ref> <treeOid>（无 .. 区间、无 -- 尾参、恰两个位置 ref）
      // - 暂存-工作区差异：--name-only -- <paths>（-- 前无位置 ref）
      const dashIdx = rest.indexOf("--")
      const posArgs = rest.filter((a) => !a.startsWith("-"))
      const refsBeforeDash = dashIdx >= 0 ? rest.slice(0, dashIdx).filter((a) => !a.startsWith("-")) : posArgs
      if (rest.includes("--name-only") && dashIdx === -1 && posArgs.length === 2 && !rest.some((a) => a.includes(".."))) {
        return this.mergeWrittenOut
      }
      if (rest.includes("--name-only") && dashIdx >= 0 && refsBeforeDash.length === 0) {
        return this.unstagedDeltaOut
      }
      return this.diffOut
    }

    if (cmd === "status" && rest[0] === "--porcelain") {
      const scopeArg = rest.find((r) => r.startsWith("openspec"))
      if (scopeArg) {
        if (this.openspecScopedDirty.has(worktree)) return "M  openspec/changes/cid/tasks.md"
        const changeMatch = scopeArg.match(/^openspec\/changes\/([^/]+)/)
        if (changeMatch) {
          const key = `${worktree}-${changeMatch[1]}`
          const files = this.pollutionFiles.get(key)
          if (files && files.length > 0) return files.map((f) => `M  ${f}`).join("\n")
        }
        if (this.dirtyPaths.has(`${worktree}-openspec`)) return "M  openspec/changes/foo/tasks.md"
        return ""
      }
      if (this.worktreeOpenspecDirty.has(worktree)) return "M  openspec/changes/cid/tasks.md"
      return this.dirtyPaths.has(worktree) ? "M  some-file.txt" : ""
    }

    if (cmd === "add" || cmd === "commit" || cmd === "checkout") return ""
    if (cmd === "branch" && rest[0] === "-D") return ""

    return ""
  }

  async runChecked(
    worktree: string,
    args: string[]
  ): Promise<{ success: boolean; stdout: string; stderr: string; exitCode: number }> {
    this.callLog.push(`checked:${args.join(" ")}`)
    this.callSites.push({ dir: worktree, args, checked: true })
    const cmd = args[0]

    // 本地分支存在性校验（独立审查入口）：refs/heads/<name> 命中 localBranches 才算存在
    if (cmd === "rev-parse" && args[1] === "--verify") {
      const branch = args[2]?.replace(/^refs\/heads\//, "") ?? ""
      return this.localBranches.has(branch)
        ? { success: true, stdout: this.defaultBranchOid, stderr: "", exitCode: 0 }
        : { success: false, stdout: "", stderr: `fatal: refs/heads/${branch}: not a valid ref`, exitCode: 128 }
    }

    // 忽略基线守卫专用分流（runChecked 侧）：add -N / commit --only / reset 回滚
    if (this.gitignoreSim !== null) {
      const sim = this.gitignoreSim
      const fileSim = (path: string): GitignoreFileSim => sim.files?.[path] ?? {}
      if (cmd === "add" && args[1] === "-N" && args[2] === "--" && args[3]) {
        if (fileSim(args[3]).forceAddNFail === true) {
          return { success: false, stdout: "", stderr: "fatal: add -N 失败", exitCode: 128 }
        }
        fileSim(args[3]).addNDone = true
        return { success: true, stdout: "", stderr: "", exitCode: 0 }
      }
      const dashIdx = args.indexOf("--")
      if (cmd === "commit" && args.includes("--only") && dashIdx >= 0) {
        const committed = args.slice(dashIdx + 1)
        if (sim.forceCommitFail === true || committed.some((f) => fileSim(f).forceCommitFail === true)) {
          return { success: false, stdout: "", stderr: "fatal: commit --only 失败", exitCode: 1 }
        }
        const pending = committed.find(
          (f) => fileSim(f).untracked === true && fileSim(f).addNDone !== true,
        )
        if (pending !== undefined && sim.commitOnlyFailsWithoutAddN !== false) {
          return {
            success: false,
            stdout: "",
            stderr: `error: pathspec '${pending}' did not match any file(s) known to git`,
            exitCode: 1,
          }
        }
        sim.lastCommitPaths = committed
        for (const f of committed) {
          const st = fileSim(f)
          st.untracked = false
          st.statusLine = undefined
        }
        return { success: true, stdout: "", stderr: "", exitCode: 0 }
      }
      if (cmd === "reset" && args[1] === "--") {
        for (const f of args.slice(2)) fileSim(f).addNDone = false
        return { success: true, stdout: "", stderr: "", exitCode: 0 }
      }
    }

    if (cmd === "diff") {
      if (this.failDiff) return { success: false, stdout: "", stderr: "fatal: diff 失败", exitCode: 1 }
      // 工具检查点增量检测（detectChanges）走 `<range>..HEAD` 形态；避免误撞既有 diffOut 恒返回逻辑
      const rangeArg = args.find((a) => a.endsWith("..HEAD"))
      if (args.includes("--name-only") && rangeArg) {
        const out = this.diffNameOnlyByRange.get(rangeArg) ?? this.diffNameOnlyDefault
        return { success: true, stdout: out, stderr: "", exitCode: 0 }
      }
      // 收口漂移清单（listBranchDriftFiles）：--name-only + 恰一个含 `...` 的三点区间位置参数。
      // 与既有形态互不误撞：`..HEAD` 形态用 endsWith("..HEAD") 匹配、run 侧 mergeWrittenOut 形态显式
      // 排除含 `..` 的参数，三点区间（target 为分支名，不会以 "..HEAD" 结尾）均不会命中二者，防回归。
      const driftArgs = args.filter((a) => a.includes("..."))
      if (args.includes("--name-only") && driftArgs.length === 1) {
        return { success: true, stdout: this.driftDiffOut, stderr: "", exitCode: 0 }
      }
      // 收口 version-only 内容判定（isVersionOnlyDrift）：无 --name-only + 恰一个三点区间 + `--` 尾参
      // 单文件路径。与漂移清单形态以 --name-only 互斥区分，不误撞。
      if (!args.includes("--name-only") && driftArgs.length === 1 && args.includes("--")) {
        if (this.failVersionOnlyDiff) return { success: false, stdout: "", stderr: "fatal: diff 失败", exitCode: 1 }
        const file = args[args.indexOf("--") + 1] ?? ""
        const out = this.versionOnlyDiffByFile.get(file) ?? this.versionOnlyDiffDefault
        return { success: true, stdout: out, stderr: "", exitCode: 0 }
      }
      return { success: true, stdout: this.diffOut, stderr: "", exitCode: 0 }
    }
    if (cmd === "status" && args.includes("--porcelain")) {
      if (this.failStatus) return { success: false, stdout: "", stderr: "fatal: status 失败", exitCode: 1 }
      if (this.statusPorcelainOutput.has(worktree)) {
        return { success: true, stdout: this.statusPorcelainOutput.get(worktree)!, stderr: "", exitCode: 0 }
      }
      // openspec 前缀限定查询（收口归档 porcelain 检查用）：独立于全量 statusPorcelainOutput 配置
      if (this.openspecScopedDirty.has(worktree) && args.some((a) => a.startsWith("openspec"))) {
        return { success: true, stdout: "M  openspec/changes/cid/tasks.md", stderr: "", exitCode: 0 }
      }
    }

    if (cmd === "check-ref-format") {
      // 支持两种形态：`check-ref-format refs/heads/<name>` 与 `check-ref-format --branch <name>`。
      // --branch 形态拒绝前导 `-`（git branch 创建亦拒绝），plain ref 形态放行（贴近真实 git）。
      const useBranchFlag = args.includes("--branch")
      const ref = args[args.length - 1]
      const branch = useBranchFlag ? ref : ref.replace(/^refs\/heads\//, "")
      const invalid =
        branch.length === 0 ||
        /\s/.test(branch) ||
        /[~^:?*[\\]/.test(branch) ||
        /[\u0000-\u001f\u007f]/.test(branch) ||
        /\.\./.test(branch) ||
        branch.startsWith(".") || branch.endsWith(".") ||
        branch.startsWith("/") || branch.endsWith("/") || branch.includes("//") ||
        branch.split("/").some((c) => c.endsWith(".lock")) ||
        (useBranchFlag && branch.startsWith("-")) ||
        /@{/.test(branch)
      return invalid
        ? { success: false, stdout: "", stderr: `fatal: '${ref}' is not a valid branch name`, exitCode: 1 }
        : { success: true, stdout: "", stderr: "", exitCode: 0 }
    }

    // 收尾裸合并三件套（mergeBranchToTarget）：is-ancestor 幂等检查 / merge-tree 内存试算 / update-ref CAS 推进
    if (cmd === "merge-base" && args[1] === "--is-ancestor") {
      const source = (args[2] ?? "").replace(/^refs\/heads\//, "")
      const target = (args[3] ?? "").replace(/^refs\/heads\//, "")
      const pair = this.isAncestorPairs.get(`${source} ${target}`)
      let isAncestor: boolean
      if (pair !== undefined) {
        isAncestor = pair
      } else if (source === target) {
        isAncestor = true
      } else {
        // fork 链推导：从 target 沿建分支登记的 parent 上溯，命中 source 即祖先
        let p = target
        isAncestor = false
        for (let i = 0; i < 32 && this.branchParents.has(p); i++) {
          p = this.branchParents.get(p)!
          if (p === source) { isAncestor = true; break }
        }
        if (!isAncestor) isAncestor = this.sourceIsAncestor
      }
      return isAncestor
        ? { success: true, stdout: "", stderr: "", exitCode: 0 }
        : { success: false, stdout: "", stderr: "", exitCode: 1 }
    }
    if (cmd === "merge-tree") {
      if (this.mergeTreeConflictOnNext) {
        this.mergeTreeConflictOnNext = false
        return { success: false, stdout: "", stderr: "CONFLICT (content): Merge conflict in stub.txt", exitCode: 1 }
      }
      const sha = `tree${String(this.treeCount++).padStart(4, "0")}0000000000000000000000000000`
      this.treeShas.push(sha)
      return { success: true, stdout: sha, stderr: "", exitCode: 0 }
    }
    if (cmd === "update-ref") {
      const ref = args[1]
      const newOid = args[2]
      const oldOid = args[3]
      const branch = ref.replace(/^refs\/heads\//, "")
      const current = this.branchOids.get(branch) ?? this.defaultBranchOid
      if (oldOid !== current) {
        return { success: false, stdout: "", stderr: `cannot lock ref '${ref}': is at ${current} but expected ${oldOid}`, exitCode: 1 }
      }
      this.branchOids.set(branch, newOid)
      this.refUpdates.push({ ref, newOid, oldOid })
      // 合并成功登记祖先关系（源分支此后已并入目标）：commit-tree 消息携带源分支名
      const lastMerge = this.commitTreeCalls[this.commitTreeCalls.length - 1]
      const merged = lastMerge?.message.match(/^Merge branch '(.+)'$/)
      if (merged) this.isAncestorPairs.set(`${merged[1]} ${branch}`, true)
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }

    if (cmd === "merge") {
      if (this.forceMergeFailure) {
        return { success: false, stdout: "", stderr: "merge failed", exitCode: 1 }
      }
      if (this.mergeConflictOnNext) {
        this.mergeConflictOnNext = false
        return { success: false, stdout: "", stderr: "merge conflict", exitCode: 1 }
      }
      const source = args[args.length - 1]
      this.mergedBranches.push(source)
      // 真实合并成功登记祖先关系（源分支此后已并入目标分支=当前检出分支）
      if (source && !source.startsWith("-")) {
        this.isAncestorPairs.set(`${source} ${this.currentBranch}`, true)
      }
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }

    if (cmd === "status") {
      if (args.some((a) => a.startsWith("openspec"))) {
        return { success: true, stdout: this.worktreeOpenspecDirty.has(worktree) ? "M  openspec/changes/cid/tasks.md" : "", stderr: "", exitCode: 0 }
      }
      return { success: true, stdout: this.dirtyPaths.has(worktree) ? "M  some-file.txt" : "", stderr: "", exitCode: 0 }
    }
    if (cmd === "commit") {
      if (this.failCommit) return { success: false, stdout: "", stderr: "fatal: commit 失败", exitCode: 1 }
      // 模拟真实 git：commit 成功清空该 worktree 的脏状态，防止「测试绿但真实行为已变」的假阴性
      this.worktreeOpenspecDirty.delete(worktree)
      this.dirtyPaths.delete(worktree)
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }
    if (cmd === "add") {
      if (this.failAdd) return { success: false, stdout: "", stderr: "fatal: add 失败", exitCode: 1 }
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }
    if (cmd === "checkout" || cmd === "restore") return { success: true, stdout: "", stderr: "", exitCode: 0 }

    // 建分支（不检出）：`branch <name> <start-point>`——登记本地分支与 fork 源（is-ancestor 推导用）
    if (cmd === "branch" && args[1] !== "-D") {
      const name = args[1] ?? ""
      const start = (args[2] ?? "").replace(/^refs\/heads\//, "")
      if (name) {
        this.localBranches.add(name)
        if (start) this.branchParents.set(name, start)
      }
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }

    if (cmd === "worktree" && args[1] === "remove") {
      if (this.failWorktreeRemove) return { success: false, stdout: "", stderr: "fatal: worktree remove 失败", exitCode: 1 }
      this.worktrees.delete(args[2])
      return { success: true, stdout: "", stderr: "", exitCode: 0 }
    }

    if (cmd === "worktree" && args[1] === "prune") return { success: true, stdout: "", stderr: "", exitCode: 0 }

    if (cmd === "branch" && args[1] === "-D") return { success: true, stdout: "", stderr: "", exitCode: 0 }

    return { success: true, stdout: "", stderr: "", exitCode: 0 }
  }
}

export function createFakeGit(): FakeGitRunner {
  return new FakeGitRunner()
}

// ─── 会话项目栈入参 / 形态与框架标签词汇（测试共享） ───

/**
 * opx_orch_init 必传的会话项目栈入参（change 与 review_scope 两入口均必传）。
 * 测试统一取值，避免逐处重复字面量；取值落在 {@link TEST_STACKS} / {@link TEST_FRAMEWORKS}
 * 内使分字段动态校验可通过。
 */
export const INIT_PROJECT_STACKS: { project_stacks: string[]; project_frameworks: string[] } = {
  project_stacks: ["backend"],
  project_frameworks: ["java"],
}

/**
 * 测试注入的形态/框架标签词汇（opx_orch_init 分字段动态校验的值域）：与真实 skill 索引解耦，
 * 使用例不依赖 assets/skills 下的标签声明。门禁/过滤用例按需覆盖注入验证真实规则。
 */
export const TEST_STACKS = ["backend", "frontend"]
export const TEST_FRAMEWORKS = ["java", "vue", "react"]

/**
 * 离线容器运行器：两个运行时都按「命令不存在」失败，compose 探测也拿不到产物。
 * 默认注入它，避免每个 init/set_worktree 用例真实起 docker/podman 子进程（单次最多等 2s）。
 */
export const OFFLINE_CONTAINER_RUNNER: ContainerRunner = {
  async run(cmd) {
    return { stdout: "", stderr: `${cmd}: not found`, exitCode: 127 }
  },
}

/**
 * 统一安装测试环境，供各测试文件自建 fixture 复用：分字段标签词汇注入（init 动态校验可通过）
 * + 必做项申报自动补申（见 installAutoMustDoChecks）+ 离线容器探测注入。
 * 需要真实门禁拒绝行为的用例显式构造申报；需要容器命中场景的用例自行覆盖运行器注入。
 */
export function installTestSkillEnv(): void {
  __setSkillScanRootsForTest(REPO_SKILL_SCAN_ROOTS)
  __setKnownStackTags({ stacks: TEST_STACKS, frameworks: TEST_FRAMEWORKS })
  __setContainerRunner(OFFLINE_CONTAINER_RUNNER)
  installAutoMustDoChecks()
}

// ─── 必做项申报自动补申（存量用例免逐处构造） ───

/** 自动补申的固定证据文案（值本身不被断言，只用于满足 evidence 最小校验：非空、非占位、≥15 字、含制品线索）。 */
export const AUTO_MUST_DO_EVIDENCE = "测试自动申报：bun test 通过 1387 例（拒绝路径用例显式构造申报）"

/** 补申豁免形态：提交内容只有单一「补交类」参数（只带 verified_tasks 或只带裁定参数），且该 agent
 *  在该 step 已经 passed。这类严格补交靠「无其他实质参数」成立（isSupplementOnly /
 *  isTaskVerificationSupplement 要求 must_do_checks 为空），自动补申会破坏其形态判定，
 *  故跳过补申交回用例显式控制；首次提交（step 尚未 passed）不属补交，照常补申。 */
const SUPPLEMENT_KEYS = ["verified_tasks", "recheck_adjudications", "exempt_adjudications"] as const
const NON_CONTENT_KEYS = new Set(["change_id", "step_id", "verdict", "_agent", "checkpoint_decision"])

function isStrictSupplement(params: Record<string, any>, state: Record<string, unknown>): boolean {
  const contentKeys = Object.keys(params).filter((k) => !NON_CONTENT_KEYS.has(k))
  if (contentKeys.length !== 1 || !(SUPPLEMENT_KEYS as readonly string[]).includes(contentKeys[0])) return false
  const workItems = Array.isArray(state["workItems"]) ? (state["workItems"] as any[]) : []
  const item = workItems.find((w) => w.id === `task:${state["taskGroupId"] ?? "1"}`)
  const tag = item?.tags?.[`${params.step_id}:${params._agent ?? ""}`]
  return tag === "passed"
}

/** ctx.agent 落到 params._agent 供补交判定使用（工具真实入参不要求，仅测试装饰器内部判定）。 */
function supplementProbeParam(params: Record<string, any>, ctx: ToolContext): Record<string, any> {
  return { ...params, _agent: ctx.agent }
}

/**
 * 按「当前 step 的生效必做清单 + 会话项目栈」自动补申 must_do_checks（completed=true + 固定证据），
 * 让存量用例不必逐处构造申报；门禁仍走真实 workflow 声明（不再依赖整体豁免）。
 * 不补申的三种情况：显式携带 must_do_checks（含空数组——拒绝路径用例用它构造遗漏）、
 * 严格补交形态（见 isStrictSupplement）、检查点决策（giveup/continue 不走申报）。
 */
function withAutoMustDoChecks<T extends Record<string, any>>(params: T, ctx: ToolContext): T {
  if (params === null || typeof params !== "object") return params
  if (Object.prototype.hasOwnProperty.call(params, "must_do_checks")) return params
  if (params.checkpoint_decision !== undefined) return withAutoGiveupReasons(params, ctx)
  if (typeof params.change_id !== "string" || typeof params.step_id !== "string") return params
  const state = readState(ctx.worktree, params.change_id)
  if (!state) return params
  if (isStrictSupplement(supplementProbeParam(params, ctx), state)) return params
  let items: string[] = []
  try {
    const workflow = loadWorkflowFile(resolveWorkflowPath(state as never))
    const step = workflow.stepMap.get(params.step_id)?.step
    items = resolveStepMustDo(step, (state.stacks as never) ?? null)
  } catch {
    return params
  }
  if (items.length === 0) return params
  return {
    ...params,
    must_do_checks: items.map((id) => ({ step: id, completed: true, evidence: AUTO_MUST_DO_EVIDENCE })),
  }
}

/**
 * giveup 决策的降级理由自动补申：giveup 须对当前 step 生效清单的未覆盖项逐项提供结构化理由，
 * 存量用例不逐处构造；门禁逻辑本身不变（本函数只是替用例填齐材料）。
 * 显式携带 checkpoint_skip_reasons（含空数组）时不补，供拒绝路径用例构造缺理由场景。
 */
function withAutoGiveupReasons<T extends Record<string, any>>(params: T, ctx: ToolContext): T {
  if (params.checkpoint_decision !== "giveup") return params
  if (Object.prototype.hasOwnProperty.call(params, "checkpoint_skip_reasons")) return params
  if (typeof params.change_id !== "string") return params
  const state = readState(ctx.worktree, params.change_id)
  if (!state) return params
  try {
    const workflow = loadWorkflowFile(resolveWorkflowPath(state as never))
    const workItems = Array.isArray(state["workItems"]) ? (state["workItems"] as any[]) : []
    const item = workItems.find((w) => w.id === `task:${state["taskGroupId"] ?? "1"}`)
    const stepId = item?.currentStep
    if (typeof stepId !== "string") return params
    const items = resolveStepMustDo(workflow.stepMap.get(stepId)?.step, (state.stacks as never) ?? null)
    if (items.length === 0) return params
    return {
      ...params,
      checkpoint_skip_reasons: items.map((id) => ({
        item: id, category: "env_unavailable", adjudication: "env_unavailable",
        note: "测试自动补申：giveup 降级材料",
      })),
    }
  } catch {
    return params
  }
}

/** 按当前 step 生效清单生成完整申报（completed=true + 指定证据），供用例在完整申报上做局部改写
 *  （如把某一项置 completed=false + skip_reason）而不用手抄清单。 */
export function fullMustDoChecks(
  wt: string,
  changeId: string,
  stepId: string,
  evidence = AUTO_MUST_DO_EVIDENCE,
): Array<{ step: string; completed: boolean; evidence: string }> {
  const state = readState(wt, changeId)
  if (!state) return []
  const workflow = loadWorkflowFile(resolveWorkflowPath(state as never))
  const items = resolveStepMustDo(workflow.stepMap.get(stepId)?.step, (state.stacks as never) ?? null)
  return items.map((id) => ({ step: id, completed: true, evidence }))
}

let autoMustDoInstalled = false

/** 在 agent_submit.execute 入口安装自动补申装饰器（进程内幂等；fixture 每次 setup 调用亦不重复包装）。 */
export function installAutoMustDoChecks(): void {
  if (autoMustDoInstalled) return
  autoMustDoInstalled = true
  const original = agent_submit.execute as (p: any, c: ToolContext) => Promise<string>
  agent_submit.execute = ((params: any, ctx: ToolContext) => {
    const enriched = withAutoMustDoChecks(params, ctx)
    // _agent 仅测试装饰器内部判定用：落库前剥离，避免污染真实参数面
    if (enriched && typeof enriched === "object" && "_agent" in enriched) delete (enriched as any)._agent
    return original(enriched, ctx)
  }) as never
}

// ─── Workspace Setup ───

export function setupWorkspace(tmpRoot: string, changeId: string): string {
  const dir = join(tmpRoot, "workspace")
  mkdirSync(join(dir, "openspec", "changes", changeId), { recursive: true })

  // 标签词汇注入 + 必做项自动补申（见 installTestSkillEnv）。
  installTestSkillEnv()
  // openspec CLI 桩统一注入：测试进程不真实外呼 openspec CLI（收口归档路径触达时走 Fake 行为）。
  installFakeOpenSpecCli()

  const tasksMd = `## 1. First Task Group

- [ ] 1.1 Task one [spec:spec-a]
- [ ] 1.2 Task two [spec:spec-b]
- [ ] 1.3 Task three [spec:spec-a#section-1]

## 2. Second Task Group

- [ ] 2.1 Another task [spec:spec-b]
- [ ] 2.2 Yet another [spec:spec-c]

## 3. Third Task Group

- [ ] 3.1 Final task [spec:spec-a]
`
  writeFileSync(join(dir, "openspec", "changes", changeId, "tasks.md"), tasksMd, "utf-8")
  return dir
}

// ─── clarify.md 执行边界夹具 ───

export interface ClarifyBoundaryFixture {
  allowed_directories: string[]
  allowed_packages: string[]
  notes?: string
}

/**
 * 生成 clarify.md 内容：「执行边界」小节内 task_groups 映射（结构与 src/core/clarify-md.ts
 * 的 parseExecutionBoundary 同构）。opx_orch_init 在初始化时解析该小节并写入 metadata.execution_boundary。
 */
export function clarifyMdText(boundaries: Record<string, ClarifyBoundaryFixture>): string {
  const lines = ["# 需求澄清", "", "## 执行边界", "", "```yaml", "task_groups:"]
  for (const [groupId, b] of Object.entries(boundaries)) {
    lines.push(`  "${groupId}":`)
    lines.push(`    allowed_directories: ${JSON.stringify(b.allowed_directories)}`)
    lines.push(`    allowed_packages: ${JSON.stringify(b.allowed_packages)}`)
    if (b.notes !== undefined) lines.push(`    notes: ${JSON.stringify(b.notes)}`)
  }
  lines.push("```", "")
  return lines.join("\n")
}

/** 在 change 目录写入 clarify.md 执行边界夹具（须在 init 之前写入，init 才可解析到）。 */
export function writeClarifyMd(
  worktree: string,
  changeId: string,
  boundaries: Record<string, ClarifyBoundaryFixture>,
): string {
  const dir = join(worktree, "openspec", "changes", changeId)
  mkdirSync(dir, { recursive: true })
  const p = join(dir, "clarify.md")
  writeFileSync(p, clarifyMdText(boundaries), "utf-8")
  return p
}

// ─── Context Factory ───

export function makeCtx(
  agent: string,
  worktree: string,
  overrides?: Partial<ToolContext>
): ToolContext {
  return {
    agent,
    worktree,
    ...overrides,
  }
}

/** 编排视角上下文：各 agent 主代理承担编排者职责（替代旧 openspec-orchestrator 独立角色）。 */
export function makeOrchCtx(
  worktree: string,
  overrides?: Partial<ToolContext>
): ToolContext {
  return makeCtx("primary", worktree, { orchestrator: true, ...overrides })
}

// ─── State Reader ───

export function readState(worktree: string, changeId: string): Record<string, unknown> | null {
  const p = join(worktree, "openspec", "states", `${changeId}.json`)
  if (!existsSync(p)) return null
  return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>
}

/**
 * 将除 excludeGroupId 外的全部任务组置为终态（phase=done + completed_at）：
 * 构造「当前组是最后一个收口任务组」前置，供断言收口合并路径的用例在 complete 前调用
 * （避免逐用例复制粘贴改 state）。已终态的组保持原样（幂等）。
 */
export function settleOtherGroups(worktree: string, changeId: string, excludeGroupId: string): void {
  const p = join(worktree, "openspec", "states", `${changeId}.json`)
  const state = JSON.parse(readFileSync(p, "utf-8"))
  for (const item of state.workItems) {
    if (item.id !== `task:${excludeGroupId}`) {
      item.phase = "done"
      if (item.metadata?.["completed_at"] === undefined) {
        item.metadata["completed_at"] = new Date().toISOString()
      }
    }
  }
  writeFileSync(p, JSON.stringify(state, null, 2))
}

// ─── Test Fixture Setup ───

export function setupWithFakeGit(tmpRoot: string, changeId: string): { worktree: string; fakeGit: FakeGitRunner } {
  const worktree = setupWorkspace(tmpRoot, changeId)
  const fakeGit = createFakeGit()
  __setGitRunner(fakeGit)
  return { worktree, fakeGit }
}

/** Fake openspec CLI runner：记录调用（cwd + args），按用例注入成功/失败/ENOENT 行为。 */
export class FakeOpenSpecCli {
  calls: { cwd: string; args: string[] }[] = []
  /** 强制返回 ENOENT（CLI 未安装）。 */
  failEnoent = false
  /** 强制 CLI 非零退出（stderr 用 failWithStderr，为空时用缺省文案）。 */
  failCli = false
  failWithStderr = "openspec archive 校验失败：spec delta 格式错误"

  run = async (cwd: string, args: string[]): Promise<{ success: boolean; stdout: string; stderr: string }> => {
    this.calls.push({ cwd, args })
    if (this.failEnoent) return { success: false, stdout: "", stderr: "ENOENT" }
    if (this.failCli) return { success: false, stdout: "", stderr: this.failWithStderr }
    return { success: true, stdout: "{}", stderr: "" }
  }
}

/** 安装 Fake openspec CLI 为全局 runner（模块级注入缝），并返回该实例供用例断言。 */
export function installFakeOpenSpecCli(): FakeOpenSpecCli {
  const cli = new FakeOpenSpecCli()
  __setOpenspecCliRunner(cli.run)
  return cli
}

export function teardown(tmpRoot: string): void {
  __setGitRunner(null)
  __setOpenspecCliRunner(null)
  __setMustDoOverride(null)
  __setKnownStackTags(null)
  // 复位为生产默认 roots 并清缓存，避免全局注入泄漏到后续测试文件
  __setSkillScanRootsForTest(null)
  __resetSkillCache()
  __setContainerRunner(null)
  if (existsSync(tmpRoot)) {
    for (const entry of readdirSync(tmpRoot)) {
      try { rmSync(join(tmpRoot, entry), { recursive: true, force: true }) } catch {}
    }
  }
}

// ─── Simple 模式构造 ───

/**
 * simple 模式一次性构造（变更组 2+ 流程测试共用，避免重复样板）：
 * opx_orch_init(mode: "simple") 固化 mode → opx_orch_set_worktree。
 * 注：lifecycle 的初始 step 模式感知（组 3.1）落地后，init 直接把活跃 task WorkItem 落为
 * simple 初始态（phase=in_progress、currentStep=implement），无需再手工改写。
 */
export async function initSimpleWorktree(
  wt: string,
  changeId: string,
  taskGroupId = "1",
): Promise<void> {
  const { init, set_worktree } = await import("../src/adapters/opencode/tools")
  const orch = makeOrchCtx(wt)
  await init.execute({ ...INIT_PROJECT_STACKS, change_id: changeId, task_group_id: taskGroupId, mode: "simple" }, orch)
  await set_worktree.execute({ change_id: changeId }, orch)
}
