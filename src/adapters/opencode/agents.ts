/**
 * 子代理定义投放：assets/agents/*.md 转成 OpenCode V2 原生 agent 文件，写入目标项目
 * `.opencode/agents/<名>.md`——V2 发现项目级 agent 的位置。
 *
 * V2 插件接口的 agent 编辑器只提供 update/remove，没有新增能力，而 V2 也不从插件包目录发现
 * agent，因此新增子代理只能走文件投放，与 codex 适配器把 agent 写进目标仓库 `.codex/agents/`
 * 的做法同构。
 *
 * frontmatter 按 V2 字段落地：mode/steps/hidden 沿用同名，permission 对象展开为 permissions
 * 有序数组（见 permissions.ts）。文件正文首行带生成标记：已存在且带标记的文件随插件版本刷新，
 * 用户手工改写过的同名文件保留不动。
 *
 * 存量清理：投放清单记录本插件实际写入的目标文件名；下次投放时清理清单里已不在当前投放集合、
 * 且仍带生成标记的旧文件。清单缺失时（兼容清单引入前已安装的项目）按生成标记 + 当前源 basename
 * 集合做一次迁移清理，随后写入清单。清单按实际投放的目标文件名记录，不靠源 basename 反推，
 * 避免 frontmatter name 与源文件名不同时误删。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import * as yaml from "js-yaml"
import { parseAgentMd, resolve } from "../agent-md.ts"
import { toV2Permissions } from "./permissions.ts"

const AGENTS_ROOT = resolve("assets", "agents")

/** 生成标记：正文首行。用于识别「本文件由插件生成、允许随版本刷新」。 */
const GENERATED_MARKER = "<!-- generated-by: openspec-agents -->"

/** 投放清单：放在投放目录内，非 .md，不会被当作 agent 发现。 */
const MANIFEST_FILE = ".openspec-agents-manifest.json"

interface DeployManifest {
  version: 1
  files: string[]
}

/** 项目内 agent 投放目录（V2 发现位置）。 */
export function agentsTargetDir(projectRoot: string): string {
  return join(projectRoot, ".opencode", "agents")
}

/**
 * 把随包分发的子代理写入目标项目，返回本次实际写入的 agent 名列表。
 * assets/agents 缺失（分发形态裁剪）时返回空列表，不阻断插件启动。
 */
export function writeAgents(projectRoot: string): string[] {
  const written: string[] = []
  if (!existsSync(AGENTS_ROOT)) return written
  const targetDir = agentsTargetDir(projectRoot)
  const deployedFiles: string[] = []
  const sourceBasenames = new Set<string>()
  for (const file of readdirSync(AGENTS_ROOT)) {
    if (!file.endsWith(".md")) continue
    sourceBasenames.add(file)
    const { frontmatter, body } = parseAgentMd(readFileSync(join(AGENTS_ROOT, file), "utf-8"))
    const name = (frontmatter.name as string) ?? file.replace(/\.md$/, "")
    if (!name) continue
    const target = join(targetDir, `${name}.md`)
    if (!isOverwritable(target)) continue
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(target, renderAgentFile(frontmatter, body), "utf-8")
    written.push(name)
    deployedFiles.push(`${name}.md`)
  }

  // 清单优先；清单缺失时做一次迁移清理（兼容清单引入前已安装的项目）。
  mkdirSync(targetDir, { recursive: true })
  const manifestPath = join(targetDir, MANIFEST_FILE)
  const manifest = readManifest(manifestPath)
  const keep = new Set([...deployedFiles, ...sourceBasenames])
  if (manifest) {
    for (const stale of manifest.files) {
      if (!keep.has(stale)) removeIfGenerated(join(targetDir, stale))
    }
  } else {
    for (const file of readdirSync(targetDir)) {
      if (!file.endsWith(".md") || keep.has(file)) continue
      removeIfGenerated(join(targetDir, file))
    }
  }
  const nextManifest: DeployManifest = { version: 1, files: deployedFiles }
  writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2), "utf-8")
  return written
}

/** 未投放过、或上次由本插件生成的文件可覆盖；用户手工维护的文件一律保留。 */
function isOverwritable(target: string): boolean {
  if (!existsSync(target)) return true
  try {
    return readFileSync(target, "utf-8").includes(GENERATED_MARKER)
  } catch {
    return false
  }
}

/** 清单存在且结构合法时返回，否则按「无清单」处理。 */
function readManifest(path: string): DeployManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"))
    if (
      parsed?.version === 1 &&
      Array.isArray(parsed.files) &&
      parsed.files.every((file: unknown) => typeof file === "string")
    ) {
      return parsed as DeployManifest
    }
  } catch {}
  return null
}

/** 仅删除仍带生成标记的旧投放文件；用户手写的同名文件保留。 */
function removeIfGenerated(target: string): void {
  try {
    if (existsSync(target) && readFileSync(target, "utf-8").includes(GENERATED_MARKER)) {
      rmSync(target)
    }
  } catch {}
}

function renderAgentFile(fm: Record<string, unknown>, body: string): string {
  const frontmatter: Record<string, unknown> = {}
  if (fm.description !== undefined) frontmatter.description = fm.description
  if (fm.mode !== undefined) frontmatter.mode = fm.mode
  if (fm.hidden !== undefined) frontmatter.hidden = fm.hidden
  const steps = (fm.steps ?? fm.maxSteps) as number | undefined
  if (steps !== undefined) frontmatter.steps = steps
  const permissions = toV2Permissions(fm.permission)
  if (permissions.length > 0) frontmatter.permissions = permissions
  return `---\n${yaml.dump(frontmatter)}---\n\n${GENERATED_MARKER}\n\n${body.trim()}\n`
}
