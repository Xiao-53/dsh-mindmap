import { readFileSync } from 'node:fs'

declare const __MINDMAP_SKILL_MD__: string | undefined

const rawSkillMarkdown = typeof __MINDMAP_SKILL_MD__ === 'string'
  ? __MINDMAP_SKILL_MD__
  : readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')

function parseSkillMarkdown(source: string): {
  name: string
  description: string
  whenToUse?: string
  content: string
} {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('src/server/prompts/SKILL.md 缺少标准 YAML frontmatter')
  }
  const fields: Record<string, string> = {}
  for (const line of match[1].split('\n')) {
    const entry = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.+?)\s*$/.exec(line)
    if (entry) fields[entry[1]] = entry[2].replace(/^['"]|['"]$/g, '')
  }
  if (!fields.name || !fields.description) {
    throw new Error('src/server/prompts/SKILL.md frontmatter 必须包含 name 与 description')
  }
  return {
    name: fields.name,
    description: fields.description,
    ...(fields.whenToUse ? { whenToUse: fields.whenToUse } : {}),
    content: match[2].trim(),
  }
}

const parsed = parseSkillMarkdown(rawSkillMarkdown)

export const mindmapSkillName = parsed.name
export const mindmapDescription = parsed.description
export const mindmapWhenToUse = parsed.whenToUse
export const mindmapAuthoring = parsed.content

const externalOpening =
  '通过当前工作区绑定的思维导图 MCP 工具（`atlas_list` / `atlas_read` / `atlas_create` / `atlas_preview` / `atlas_apply` / `atlas_cleanup_create`）创建、读取和维护地图。收到用户的导图任务后按以下规则执行；仅询问能力或尚未给出具体任务时，简短说明可新建、补充或修改导图，等待具体需求，不创建空图。'
const firstParagraphBreak = mindmapAuthoring.indexOf('\n\n')
export const externalMindmapInstructions = firstParagraphBreak >= 0
  ? `${externalOpening}${mindmapAuthoring.slice(firstParagraphBreak)}`
  : `${externalOpening}\n\n${mindmapAuthoring}`
