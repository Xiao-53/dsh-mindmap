import { posix } from 'node:path'
import { workspaceComparisonKey } from './workspace-path.ts'

export const DATA_ROOT = 'dsh-knowledge-maps'
export const DRAFTS_DIR = '.drafts'
export const DRAFTS_ROOT = `${DATA_ROOT}/${DRAFTS_DIR}`
export const DRAFT_DSL_FILENAME = 'map.atlas.md'
export const DRAFT_NOTES_SUBDIR = 'notes'

const MAX_TOPIC_LENGTH = 40
const FORBIDDEN_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/g
const FORBIDDEN_CHARS_TEST_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const DRAFT_DIR_RE = /^(\d{8})-(.+?)(?:-([2-9]\d{0,3}))?$/
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export function formatDateStamp(date: Date = new Date()): string {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

function isValidCalendarDate(stamp: string): boolean {
  if (!/^\d{8}$/.test(stamp)) return false
  const year = Number(stamp.slice(0, 4))
  const month = Number(stamp.slice(4, 6))
  const day = Number(stamp.slice(6, 8))
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const d = new Date(Date.UTC(year, month - 1, day))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

function findRandomTopicReason(topic: string): string | null {
  if (UUID_RE.test(topic)) {
    return '草稿子目录名禁止包含 UUID 随机标识'
  }
  for (const segment of topic.split('-')) {
    if (!segment) continue
    if (segment.length >= 12 && /^[0-9a-f]+$/i.test(segment)) {
      return `草稿子目录名包含疑似随机十六进制串（${segment}），请使用可读主题名`
    }
    if (
      segment.length >= 16 &&
      /^[A-Za-z0-9]+$/.test(segment) &&
      /[A-Za-z]/.test(segment) &&
      /\d/.test(segment)
    ) {
      return `草稿子目录名包含疑似随机字母数字串（${segment}），请使用可读主题名`
    }
  }
  return null
}

export function sanitizeDraftTopic(rawTopic: string): string {
  let cleaned = rawTopic
    .replace(FORBIDDEN_CHARS_RE, '-')
    .replace(/[\s·•]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')

  const chars = [...cleaned]
  if (chars.length > MAX_TOPIC_LENGTH) {
    cleaned = chars.slice(0, MAX_TOPIC_LENGTH).join('').replace(/[.-]+$/g, '')
  }

  if (!cleaned || WINDOWS_RESERVED_RE.test(cleaned) || findRandomTopicReason(cleaned)) {
    return 'untitled'
  }
  return cleaned
}

export function formatDraftDirName(
  topic: string,
  date: Date = new Date(),
  existingNames: Iterable<string> = [],
): string {
  const stamp = formatDateStamp(date)
  const cleanTopic = sanitizeDraftTopic(topic)
  const base = `${stamp}-${cleanTopic}`
  const taken = new Set<string>()
  for (const name of existingNames) {
    taken.add(name.toLowerCase())
  }
  if (!taken.has(base.toLowerCase())) return base
  let suffix = 2
  while (taken.has(`${base}-${suffix}`.toLowerCase())) {
    suffix++
  }
  return `${base}-${suffix}`
}

export type DraftDirValidation =
  | { ok: true; date: string; topic: string; suffix?: number }
  | { ok: false; reason: string }

export function validateDraftDirName(name: string): DraftDirValidation {
  if (!name || name !== name.trim() || FORBIDDEN_CHARS_TEST_RE.test(name) || /[.\s]$/.test(name)) {
    return { ok: false, reason: `草稿子目录名包含非法字符或首尾空白：${name}` }
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return { ok: false, reason: `草稿子目录名不能包含路径分隔符：${name}` }
  }
  const match = DRAFT_DIR_RE.exec(name)
  if (!match) {
    return {
      ok: false,
      reason: `草稿子目录名必须符合 YYYYMMDD-<主题>[-n] 规范：${name}`,
    }
  }
  const [, date, topic, rawSuffix] = match
  if (!isValidCalendarDate(date)) {
    return { ok: false, reason: `草稿子目录日期前缀无效：${date}` }
  }
  const fullBody = name.slice(9)
  const bodyRandomReason = findRandomTopicReason(fullBody)
  if (bodyRandomReason) {
    return { ok: false, reason: bodyRandomReason }
  }
  const topicChars = [...topic]
  if (topicChars.length < 1 || topicChars.length > MAX_TOPIC_LENGTH) {
    return { ok: false, reason: `草稿子目录主题名长度须在 1–${MAX_TOPIC_LENGTH} 字符内：${name}` }
  }
  if (WINDOWS_RESERVED_RE.test(topic)) {
    return { ok: false, reason: `草稿子目录主题名不能为系统保留名：${topic}` }
  }
  const randomReason = findRandomTopicReason(topic)
  if (randomReason) {
    return { ok: false, reason: randomReason }
  }
  return {
    ok: true,
    date,
    topic,
    ...(rawSuffix ? { suffix: Number(rawSuffix) } : {}),
  }
}

export interface ParsedDraftPath {
  relativePath: string
  draftDir: string
  subdir: string
  innerPath: string
}

export type ParseDraftPathResult =
  | { ok: true; value: ParsedDraftPath }
  | { ok: false; code: 'path_outside_map' | 'invalid_data'; message: string }

function isAbsoluteAnyPlatform(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || /^\\\\/.test(path) || /^\/\//.test(path)
}

export function parseDraftRelativePath(rawPath: string, workspaceRoot: string): ParseDraftPathResult {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, code: 'invalid_data', message: '草稿路径不能为空或包含非法字符' }
  }

  let relInput = trimmed.replaceAll('\\', '/')

  if (isAbsoluteAnyPlatform(trimmed)) {
    const wsKey = workspaceComparisonKey(workspaceRoot)
    const rawKey = workspaceComparisonKey(trimmed)
    const wsPrefix = wsKey.endsWith('/') ? wsKey : `${wsKey}/`
    if (!wsKey || !rawKey.startsWith(wsPrefix)) {
      return {
        ok: false,
        code: 'path_outside_map',
        message: `草稿路径必须位于当前工作区的 ${DRAFTS_ROOT}/ 目录下：${rawPath}`,
      }
    }
    // 保留原始大小写提取工作区相对部分
    const normalizedWs = workspaceRoot.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '')
    const normalizedRaw = trimmed.replaceAll('\\', '/').replace(/\/+/g, '/')
    if (normalizedRaw.slice(0, normalizedWs.length).toLowerCase() !== normalizedWs.toLowerCase()) {
      return {
        ok: false,
        code: 'path_outside_map',
        message: `草稿路径必须位于当前工作区的 ${DRAFTS_ROOT}/ 目录下：${rawPath}`,
      }
    }
    relInput = normalizedRaw.slice(normalizedWs.length).replace(/^\/+/, '')
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(relInput)) {
    return {
      ok: false,
      code: 'path_outside_map',
      message: `草稿路径不允许使用协议前缀：${rawPath}`,
    }
  }

  const normalized = posix.normalize(relInput).replace(/^\/+/, '')
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return {
      ok: false,
      code: 'path_outside_map',
      message: `草稿路径越界：${rawPath}`,
    }
  }

  const parts = normalized.split('/')
  if (parts.length < 4 || parts[0] !== DATA_ROOT || parts[1] !== DRAFTS_DIR) {
    return {
      ok: false,
      code: 'path_outside_map',
      message: `草稿路径必须位于 ${DRAFTS_ROOT}/<YYYYMMDD-主题>/ 内：${rawPath}`,
    }
  }

  const subdir = parts[2]
  const innerParts = parts.slice(3).filter(Boolean)
  if (innerParts.length === 0 || innerParts.some(p => p === '.' || p === '..')) {
    return {
      ok: false,
      code: 'path_outside_map',
      message: `草稿路径必须指向 ${DRAFTS_ROOT}/${subdir}/ 内的具体文件或目录：${rawPath}`,
    }
  }

  const valid = validateDraftDirName(subdir)
  if (!valid.ok) {
    return {
      ok: false,
      code: 'invalid_data',
      message: valid.reason,
    }
  }

  return {
    ok: true,
    value: {
      relativePath: `${DRAFTS_ROOT}/${subdir}/${innerParts.join('/')}`,
      draftDir: `${DRAFTS_ROOT}/${subdir}`,
      subdir,
      innerPath: innerParts.join('/'),
    },
  }
}

export function extractDslTopic(dslText: string, fallback = 'untitled'): string {
  const normalized = dslText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) continue
    if (/^#\s+/.test(trimmed) && !/^##/.test(trimmed)) {
      const title = trimmed.replace(/^#\s+/, '').trim()
      if (title) return title
    }
  }
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim()
    const viewMatch = /^##\s+view\s+[A-Za-z0-9_-]+\s*\|\s*(.+?)(?:\s*\([^()]+\))?$/i.exec(trimmed)
    if (viewMatch && viewMatch[1].trim()) {
      return viewMatch[1].trim()
    }
  }
  return fallback
}
