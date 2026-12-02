export type VisualFenceKind = 'plot' | 'svg'

export interface VisualFenceHeader {
  id?: string
  title?: string
  error?: string
}

export interface VisualBlockToken {
  kind: VisualFenceKind
  id?: string
  title?: string
  header: string
  headerError?: string
  body: string
  source: string
  startLine: number
  endLine: number
  startOffset: number
  endOffset: number
  bodyStartOffset: number
  bodyEndOffset: number
  closed: boolean
  fenceLength: number
  indented: boolean
  snippet: string
}

interface SourceLine {
  lineNumber: number
  start: number
  end: number
  nextStart: number
  text: string
}

export function hasVisualFence(source: string): boolean {
  return source.includes('dsh-plot') || source.includes('dsh-svg')
}

function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = []
  let lineNumber = 1
  let cursor = 0
  while (cursor <= source.length) {
    let end = cursor
    while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++
    let nextStart = end
    if (end < source.length) {
      if (source[end] === '\r' && source[end + 1] === '\n') nextStart = end + 2
      else nextStart = end + 1
    }
    lines.push({
      lineNumber,
      start: cursor,
      end,
      nextStart,
      text: source.slice(cursor, end),
    })
    if (end === source.length) break
    cursor = nextStart
    lineNumber++
  }
  return lines
}

function readNextLine(source: string, cursor: number, lineNumber: number): SourceLine {
  let end = cursor
  while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++
  let nextStart = end
  if (end < source.length) {
    if (source[end] === '\r' && source[end + 1] === '\n') nextStart = end + 2
    else nextStart = end + 1
  }
  return {
    lineNumber,
    start: cursor,
    end,
    nextStart,
    text: source.slice(cursor, end),
  }
}

export function parseVisualFenceHeader(rawHeader: string): VisualFenceHeader {
  const input = rawHeader.trim()
  if (!input) return {}
  let id: string | undefined
  let title: string | undefined
  let cursor = 0

  while (cursor < input.length) {
    while (cursor < input.length && (input[cursor] === ' ' || input[cursor] === '\t')) cursor++
    if (cursor >= input.length) break
    const keyMatch = /^(id|title)=/.exec(input.slice(cursor))
    if (!keyMatch) {
      return { id, title, error: `dsh-svg 围栏头参数无效（仅支持 id="..." 与 title="..."）` }
    }
    const key = keyMatch[1] as 'id' | 'title'
    cursor += keyMatch[0].length
    if (cursor >= input.length) {
      return { id, title, error: `dsh-svg 围栏头缺少 ${key} 参数值` }
    }
    const quote = input[cursor]
    let value = ''
    if (quote === '"' || quote === "'") {
      cursor++
      let closed = false
      while (cursor < input.length) {
        const ch = input[cursor++]
        if (ch === '\\' && cursor < input.length) {
          const next = input[cursor++]
          if (next === quote || next === '\\') value += next
          else value += '\\' + next
          continue
        }
        if (ch === quote) {
          closed = true
          break
        }
        value += ch
      }
      if (!closed) {
        return { id, title, error: `dsh-svg 围栏头 ${key} 引号未闭合` }
      }
    } else {
      const bareEnd = input.slice(cursor).search(/[ \t]/)
      const end = bareEnd < 0 ? input.length : cursor + bareEnd
      value = input.slice(cursor, end)
      cursor = end
      if (!value || /['"`]/.test(value)) {
        return { id, title, error: `dsh-svg 围栏头 ${key} 参数值无效` }
      }
    }
    if (cursor < input.length && input[cursor] !== ' ' && input[cursor] !== '\t') {
      return { id, title, error: `dsh-svg 围栏头参数间须以空格分隔` }
    }
    if (key === 'id') {
      if (id !== undefined) return { id, title, error: 'dsh-svg 围栏头重复声明 id' }
      id = value
    } else {
      if (title !== undefined) return { id, title, error: 'dsh-svg 围栏头重复声明 title' }
      title = value
    }
  }
  return { id, title }
}

interface OpeningMatch {
  kind: VisualFenceKind
  fenceLength: number
  header: string
  headerParsed: VisualFenceHeader
}

function matchOpeningDescriptor(descriptor: string): OpeningMatch | undefined {
  const plotMatch = /^(`{3,})dsh-plot[ \t]*$/.exec(descriptor)
  if (plotMatch) {
    return {
      kind: 'plot',
      fenceLength: plotMatch[1].length,
      header: '',
      headerParsed: {},
    }
  }
  const svgMatch = /^(`{3,})dsh-svg(?:[ \t]+([^`]*)|[ \t]*)$/.exec(descriptor)
  if (svgMatch) {
    const header = (svgMatch[2] ?? '').trim()
    return {
      kind: 'svg',
      fenceLength: svgMatch[1].length,
      header,
      headerParsed: parseVisualFenceHeader(header),
    }
  }
  return undefined
}

function isClosingBacktickFence(text: string, minLength: number): boolean {
  const match = /^ {0,3}(`{3,})[ \t]*$/.exec(text)
  return Boolean(match && match[1].length >= minLength)
}

/**
 * 匹配从 `offset` 开始的顶层视觉围栏（`dsh-plot` 或 `dsh-svg`）。
 * 支持围栏正文内包含任意多行空行，仅在遇到同长度及以上的顶层闭合反引号围栏或 EOF 时结束。
 */
export function matchVisualFenceAt(source: string, offset = 0): VisualBlockToken | undefined {
  if (offset < 0 || offset >= source.length) return undefined
  const firstLine = readNextLine(source, offset, 1)
  const leading = /^ {0,3}/.exec(firstLine.text)?.[0] ?? ''
  const opening = matchOpeningDescriptor(firstLine.text.slice(leading.length))
  if (!opening) return undefined

  const bodyLines: string[] = []
  const bodyStartOffset = firstLine.nextStart
  let bodyEndOffset = firstLine.nextStart
  let endOffset = firstLine.end
  let endLine = 1
  let closed = false

  let cursor = firstLine.nextStart
  let lineNumber = 2
  while (cursor < source.length) {
    const line = readNextLine(source, cursor, lineNumber)
    if (isClosingBacktickFence(line.text, opening.fenceLength)) {
      closed = true
      endOffset = line.end
      endLine = line.lineNumber
      break
    }
    bodyLines.push(line.text)
    bodyEndOffset = line.end
    endOffset = line.end
    endLine = line.lineNumber
    if (line.end === source.length) break
    cursor = line.nextStart
    lineNumber++
  }

  return {
    kind: opening.kind,
    id: opening.headerParsed.id,
    title: opening.headerParsed.title,
    header: opening.header,
    headerError: opening.headerParsed.error,
    body: bodyLines.join('\n'),
    source: source.slice(offset, endOffset),
    startLine: 1,
    endLine,
    startOffset: offset,
    endOffset,
    bodyStartOffset,
    bodyEndOffset: bodyLines.length > 0 ? bodyEndOffset : bodyStartOffset,
    closed,
    fenceLength: opening.fenceLength,
    indented: false,
    snippet: firstLine.text.trim().slice(0, 60),
  }
}

function leadingSpaceWidth(line: string): number {
  let width = 0
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') width += 1
    else if (line[i] === '\t') width += 4
    else break
  }
  return width
}

function stripContainerPrefix(line: string): string {
  return line.replace(/^(?:[ \t>]+|(?:[-+*]|\d{1,9}[.)])[ \t]+)+/, '')
}

/**
 * 扫描整篇 Markdown 中的所有视觉围栏（`dsh-plot` 与 `dsh-svg`）。
 * 自动跳过非视觉外层代码块（如 ````markdown / ~~~markdown），支持多行空行正文，
 * 并精确标记位于列表项、引用块或缩进内的视觉围栏及 1-based 行号。
 */
export function scanVisualFences(source: string): VisualBlockToken[] {
  if (!source || !hasVisualFence(source)) return []
  const lines = splitSourceLines(source)
  const blocks: VisualBlockToken[] = []

  let outerFence: { char: '`' | '~'; len: number } | null = null
  let activeListIndent: number | null = null
  let consecutiveBlankLines = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const text = line.text

    if (outerFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(text)
      if (closeMatch && closeMatch[1][0] === outerFence.char && closeMatch[1].length >= outerFence.len) {
        outerFence = null
      }
      continue
    }

    if (!text.trim()) {
      consecutiveBlankLines++
      if (consecutiveBlankLines >= 2) activeListIndent = null
      continue
    }
    consecutiveBlankLines = 0

    const indent = leadingSpaceWidth(text)
    if (activeListIndent !== null && indent < activeListIndent) {
      activeListIndent = null
    }

    // 检查是否进入非视觉顶层代码围栏或顶层视觉围栏
    const topFenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text)
    if (topFenceMatch) {
      const fenceChar = topFenceMatch[1][0] as '`' | '~'
      const fenceLen = topFenceMatch[1].length
      const info = topFenceMatch[2]
      const descriptor = topFenceMatch[1] + info
      const visualOpening = fenceChar === '`' ? matchOpeningDescriptor(descriptor) : undefined

      if (visualOpening) {
        const indentedInList = activeListIndent !== null && indent >= activeListIndent
        const bodyLines: string[] = []
        const bodyStartOffset = line.nextStart
        let bodyEndOffset = line.nextStart
        let endOffset = line.end
        let endLine = line.lineNumber
        let closed = false

        let j = i + 1
        for (; j < lines.length; j++) {
          const nextLine = lines[j]
          const closeCheck = indentedInList
            ? /^(`{3,})[ \t]*$/.exec(stripContainerPrefix(nextLine.text))
            : /^ {0,3}(`{3,})[ \t]*$/.exec(nextLine.text)
          if (closeCheck && closeCheck[1].length >= visualOpening.fenceLength) {
            closed = true
            endOffset = nextLine.end
            endLine = nextLine.lineNumber
            break
          }
          bodyLines.push(nextLine.text)
          bodyEndOffset = nextLine.end
          endOffset = nextLine.end
          endLine = nextLine.lineNumber
        }

        blocks.push({
          kind: visualOpening.kind,
          id: visualOpening.headerParsed.id,
          title: visualOpening.headerParsed.title,
          header: visualOpening.header,
          headerError: visualOpening.headerParsed.error,
          body: bodyLines.join('\n'),
          source: source.slice(line.start, endOffset),
          startLine: line.lineNumber,
          endLine,
          startOffset: line.start,
          endOffset,
          bodyStartOffset,
          bodyEndOffset: bodyLines.length > 0 ? bodyEndOffset : bodyStartOffset,
          closed,
          fenceLength: visualOpening.fenceLength,
          indented: indentedInList,
          snippet: text.trim().slice(0, 60),
        })
        i = closed ? j : lines.length - 1
        if (!indentedInList) activeListIndent = null
        continue
      }

      // 普通顶层代码块（非视觉围栏）：进入 outerFence 跳过其内部示例内容
      if (!(fenceChar === '`' && info.includes('`'))) {
        const indentedInList = activeListIndent !== null && indent >= activeListIndent
        if (!indentedInList) {
          outerFence = { char: fenceChar, len: fenceLen }
          activeListIndent = null
          continue
        }
      }
    }

    // 检查列表项、引用块或深缩进中的视觉围栏
    const stripped = stripContainerPrefix(text)
    if (stripped !== text) {
      const indentedOpening = matchOpeningDescriptor(stripped)
      if (indentedOpening) {
        const bodyLines: string[] = []
        const bodyStartOffset = line.nextStart
        let bodyEndOffset = line.nextStart
        let endOffset = line.end
        let endLine = line.lineNumber
        let closed = false

        let j = i + 1
        for (; j < lines.length; j++) {
          const nextLine = lines[j]
          const strippedNext = stripContainerPrefix(nextLine.text)
          const closeCheck = /^(`{3,})[ \t]*$/.exec(strippedNext)
          if (closeCheck && closeCheck[1].length >= indentedOpening.fenceLength) {
            closed = true
            endOffset = nextLine.end
            endLine = nextLine.lineNumber
            break
          }
          // 若遇到无容器前缀的顶层非空行，说明缩进围栏已结束或未闭合
          if (nextLine.text.trim() && strippedNext === nextLine.text && leadingSpaceWidth(nextLine.text) === 0) {
            j--
            break
          }
          bodyLines.push(nextLine.text)
          bodyEndOffset = nextLine.end
          endOffset = nextLine.end
          endLine = nextLine.lineNumber
        }

        blocks.push({
          kind: indentedOpening.kind,
          id: indentedOpening.headerParsed.id,
          title: indentedOpening.headerParsed.title,
          header: indentedOpening.header,
          headerError: indentedOpening.headerParsed.error,
          body: bodyLines.join('\n'),
          source: source.slice(line.start, endOffset),
          startLine: line.lineNumber,
          endLine,
          startOffset: line.start,
          endOffset,
          bodyStartOffset,
          bodyEndOffset: bodyLines.length > 0 ? bodyEndOffset : bodyStartOffset,
          closed,
          fenceLength: indentedOpening.fenceLength,
          indented: true,
          snippet: text.trim().slice(0, 60),
        })
        i = closed ? j : Math.min(j, lines.length - 1)
        continue
      }
    }

    // 追踪列表项内容缩进深度，用于识别紧随列表项的 2–3 空格缩进视觉围栏
    const listMatch = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/.exec(text)
    if (listMatch) {
      activeListIndent = leadingSpaceWidth(listMatch[1]) || listMatch[1].length
    } else if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|>)/.test(text)) {
      activeListIndent = null
    }
  }

  return blocks
}
