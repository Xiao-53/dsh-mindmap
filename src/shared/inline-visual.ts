import { inlineFormulaSpans } from './note-markdown.ts'

const WIDE_CHAR_RE =
  /[\u3001-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60\uFFE0-\uFFE6]/

function readBracedGroup(source: string, start: number): { content: string; end: number } | undefined {
  let cursor = start
  while (cursor < source.length && /\s/.test(source[cursor])) cursor++
  if (source[cursor] !== '{') return undefined
  let depth = 0
  const bodyStart = cursor + 1
  for (let i = cursor; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        return { content: source.slice(bodyStart, i), end: i + 1 }
      }
    }
  }
  return undefined
}

function replaceLatexCommandWithArgs(tex: string): string {
  let out = tex
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    let next = ''
    for (let i = 0; i < out.length; ) {
      if (out.startsWith('\\frac', i) && !/[A-Za-z]/.test(out[i + 5] ?? '')) {
        const num = readBracedGroup(out, i + 5)
        const den = num ? readBracedGroup(out, num.end) : undefined
        if (num && den) {
          next += `${num.content}/${den.content}`
          i = den.end
          changed = true
          continue
        }
      }
      if (out.startsWith('\\sqrt', i) && !/[A-Za-z]/.test(out[i + 5] ?? '')) {
        let pos = i + 5
        while (pos < out.length && /\s/.test(out[pos])) pos++
        if (out[pos] === '[') {
          const closeBracket = out.indexOf(']', pos + 1)
          if (closeBracket >= 0) pos = closeBracket + 1
        }
        const arg = readBracedGroup(out, pos)
        if (arg) {
          next += `√${arg.content}`
          i = arg.end
          changed = true
          continue
        }
      }
      next += out[i]
      i++
    }
    out = next
    if (!changed) break
  }
  return out
}

function normalizeFormulaForVisual(tex: string): string {
  let s = replaceLatexCommandWithArgs(tex)
  s = s.replace(/\\(?:lvert|rvert|mid)\b/g, '|')
  s = s.replace(/\\(?:lVert|rVert)\b/g, '‖')
  s = s.replace(
    /\\(?:left|right|big|Big|bigg|Bigg|bigl|bigr|Bigl|Bigr|text|textrm|textbf|textit|mathrm|mathbf|mathit|mathcal|mathbb|mathsf|mathtt|operatorname)\b/g,
    '',
  )
  s = s.replace(/\\[A-Za-z]+/g, 'x')
  s = s.replace(/\\[^A-Za-z\s]/g, 'x')
  s = s.replace(/[{}_^]/g, '')
  return s
}

function stripInlineMarkdownForVisual(segment: string): string {
  return segment
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\*/g, '')
    .replace(/(^|[\s(\[{"'‘“，。；：！？、])_|_(?=$|[\s)\]}"'’”，。；：！？、])/g, '$1')
}

/** 将含行内 Markdown 与行内 LaTeX 的文本归一化为近似可视纯文本，用于宽度估算与悬停提示。 */
export function inlineVisualText(text: string): string {
  if (!text) return ''
  const spans = inlineFormulaSpans(text)
  let rendered = ''
  if (spans.length === 0) {
    rendered = stripInlineMarkdownForVisual(text)
  } else {
    let cursor = 0
    for (const span of spans) {
      if (span.start > cursor) {
        rendered += stripInlineMarkdownForVisual(text.slice(cursor, span.start))
      }
      rendered += normalizeFormulaForVisual(span.token.tex)
      cursor = span.end
    }
    if (cursor < text.length) {
      rendered += stripInlineMarkdownForVisual(text.slice(cursor))
    }
  }
  return rendered.replace(/\s+/g, ' ').trim()
}

/**
 * 计算行内文本（含 Markdown 与行内 LaTeX）的视觉等效汉字宽度：
 * CJK/全角字符计 1.0，ASCII/半角计 0.5，连续空白折叠计 0.5。
 */
export function visualCharWidth(text: string): number {
  const collapsed = inlineVisualText(text)
  if (!collapsed) return 0
  let width = 0
  for (const ch of collapsed) {
    if (ch === ' ') width += 0.5
    else if (WIDE_CHAR_RE.test(ch)) width += 1
    else width += 0.5
  }
  return width
}
