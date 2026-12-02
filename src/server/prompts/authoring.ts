import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { GUIDE_TOPICS, type GuideTopic } from '../../shared/authoring-policy.ts'

export interface MindmapSkillBundle {
  router: string
  guides: Record<GuideTopic, string>
}

export interface GuideDocument {
  topic: GuideTopic
  title: string
  content: string
}

declare const __MINDMAP_SKILL_BUNDLE__: MindmapSkillBundle | undefined

const skillDirUrl = new URL('./mindmap/', import.meta.url)
export const mindmapSkillDirectory = fileURLToPath(skillDirUrl)

function normalizeMarkdown(source: string): string {
  return source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
}

function loadSkillBundle(): MindmapSkillBundle {
  if (typeof __MINDMAP_SKILL_BUNDLE__ === 'object' && __MINDMAP_SKILL_BUNDLE__ !== null) {
    return __MINDMAP_SKILL_BUNDLE__
  }
  return {
    router: readFileSync(new URL('SKILL.md', skillDirUrl), 'utf8'),
    guides: {
      create: readFileSync(new URL('references/create.md', skillDirUrl), 'utf8'),
      edit: readFileSync(new URL('references/edit.md', skillDirUrl), 'utf8'),
      plots: readFileSync(new URL('references/plots.md', skillDirUrl), 'utf8'),
    },
  }
}

function parseSkillMarkdown(source: string): {
  name: string
  description: string
  whenToUse?: string
  content: string
} {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('src/server/prompts/mindmap/SKILL.md 缺少标准 YAML frontmatter')
  }
  const fields: Record<string, string> = {}
  for (const line of match[1].split('\n')) {
    const entry = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.+?)\s*$/.exec(line)
    if (entry) fields[entry[1]] = entry[2].replace(/^['"]|['"]$/g, '')
  }
  if (!fields.name || !fields.description) {
    throw new Error('src/server/prompts/mindmap/SKILL.md frontmatter 必须包含 name 与 description')
  }
  return {
    name: fields.name,
    description: fields.description,
    ...(fields.whenToUse ? { whenToUse: fields.whenToUse } : {}),
    content: match[2].trim(),
  }
}

function extractTitle(content: string, fallback: string): string {
  const firstHeading = /^#\s+(.+)$/m.exec(content)
  return firstHeading ? firstHeading[1].trim() : fallback
}

const bundle = loadSkillBundle()
const parsed = parseSkillMarkdown(bundle.router)

export const mindmapSkillName = parsed.name
export const mindmapDescription = parsed.description
export const mindmapWhenToUse = parsed.whenToUse
export const mindmapAuthoring = parsed.content

export const mindmapGuides: Readonly<Record<GuideTopic, GuideDocument>> = Object.freeze(
  Object.fromEntries(
    GUIDE_TOPICS.map(topic => {
      const content = normalizeMarkdown(bundle.guides[topic])
      return [topic, { topic, title: extractTitle(content, topic), content }]
    }),
  ) as Record<GuideTopic, GuideDocument>,
)

/**
 * MCP `initialize.instructions` 仅保留极短路由提示，不再向外部模型上下文注入全量规则，
 * 避免与用户外部 Skill 产生双脑冲突。详细规则统一通过 `atlas_guide` 按需读取。
 */
export const externalMindmapInstructions =
  '操作当前工作区思维导图前，请先按任务调用 `atlas_guide` 按需读取对应手册（`topics` 可选 `create`、`edit`、`plots`），再通过 `atlas_list` / `atlas_read` / `atlas_create` / `atlas_preview` / `atlas_apply` / `atlas_cleanup_create` 执行；仅咨询思路或暂不建图时直接文字回复，不调用写工具。'

export function readAuthoringGuides(topics: readonly GuideTopic[]): {
  status: 'success'
  topics: GuideTopic[]
  guides: GuideDocument[]
} {
  const unique: GuideTopic[] = []
  const seen = new Set<GuideTopic>()
  for (const topic of topics) {
    if (seen.has(topic)) continue
    seen.add(topic)
    unique.push(topic)
  }
  return {
    status: 'success',
    topics: unique,
    guides: unique.map(topic => mindmapGuides[topic]),
  }
}
