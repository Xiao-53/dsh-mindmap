export const SVG_MAX_BYTES = 128 * 1024
export const SVG_MAX_ELEMENTS = 1000
export const SVG_MAX_DEPTH = 32
export const SVG_MAX_ATTRS = 48
export const SVG_MAX_ATTR_VALUE = 32768

export interface SvgSanitizeDiagnostic {
  code: string
  message: string
}

export type SvgSanitizeResult =
  | {
      ok: true
      svg: string
      viewBox: [number, number, number, number]
      titleFromSvg?: string
      plainText: string
    }
  | {
      ok: false
      error: string
      diagnostics: SvgSanitizeDiagnostic[]
    }

interface XmlElementNode {
  kind: 'element'
  tag: string
  attrs: Map<string, string>
  children: XmlNode[]
}

interface XmlTextNode {
  kind: 'text'
  value: string
}

type XmlNode = XmlElementNode | XmlTextNode

const ALLOWED_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'symbol',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'marker',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'use',
])

const TEXT_ELEMENTS = new Set(['text', 'tspan', 'title', 'desc'])
const HREF_ELEMENTS = new Set(['use', 'linearGradient', 'radialGradient', 'pattern'])

const COMMON_ATTRS = new Set([
  'id',
  'class',
  'style',
  'transform',
  'opacity',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'color',
  'visibility',
  'display',
  'paint-order',
  'vector-effect',
  'shape-rendering',
  'text-rendering',
  'clip-path',
  'clip-rule',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'word-spacing',
  'text-decoration',
  'role',
  'aria-label',
  'aria-hidden',
])

const ELEMENT_ATTRS: Record<string, ReadonlySet<string>> = {
  svg: new Set(['viewBox', 'preserveAspectRatio', 'xmlns', 'width', 'height']),
  path: new Set(['d', 'pathLength']),
  rect: new Set(['x', 'y', 'width', 'height', 'rx', 'ry']),
  circle: new Set(['cx', 'cy', 'r']),
  ellipse: new Set(['cx', 'cy', 'rx', 'ry']),
  line: new Set(['x1', 'y1', 'x2', 'y2']),
  polyline: new Set(['points']),
  polygon: new Set(['points']),
  text: new Set(['x', 'y', 'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust']),
  tspan: new Set(['x', 'y', 'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust']),
  marker: new Set(['viewBox', 'refX', 'refY', 'markerWidth', 'markerHeight', 'markerUnits', 'orient', 'preserveAspectRatio']),
  linearGradient: new Set(['x1', 'y1', 'x2', 'y2', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'href', 'xlink:href']),
  radialGradient: new Set(['cx', 'cy', 'r', 'fx', 'fy', 'fr', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'href', 'xlink:href']),
  stop: new Set(['offset', 'stop-color', 'stop-opacity']),
  clipPath: new Set(['clipPathUnits']),
  mask: new Set(['x', 'y', 'width', 'height', 'maskUnits', 'maskContentUnits']),
  pattern: new Set(['x', 'y', 'width', 'height', 'viewBox', 'preserveAspectRatio', 'patternUnits', 'patternContentUnits', 'patternTransform', 'href', 'xlink:href']),
  symbol: new Set(['viewBox', 'preserveAspectRatio', 'x', 'y', 'width', 'height']),
  use: new Set(['x', 'y', 'width', 'height', 'href', 'xlink:href']),
}

const IGNORED_ROOT_METADATA_ATTRS = new Set(['xmlns:xlink', 'version', 'baseProfile', 'xml:space', 'width', 'height'])
const IGNORED_GENERAL_METADATA_ATTRS = new Set(['xml:space'])

const SAFE_STYLE_PROPS = new Set([
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'color',
  'visibility',
  'display',
  'paint-order',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'word-spacing',
  'text-decoration',
])

const PAINT_ATTRS = new Set(['fill', 'stroke', 'stop-color', 'color'])
const LOCAL_URL_ONLY_ATTRS = new Set(['clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end'])
const TRANSFORM_ATTRS = new Set(['transform', 'gradientTransform', 'patternTransform'])
const LENGTH_ATTRS = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'fr',
  'width', 'height', 'dx', 'dy', 'refX', 'refY', 'markerWidth', 'markerHeight',
  'stroke-width', 'stroke-dashoffset', 'stroke-miterlimit', 'font-size',
  'letter-spacing', 'word-spacing', 'textLength', 'pathLength', 'offset', 'rotate',
])

const ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/
const TAG_NAME_RE = /^[A-Za-z][A-Za-z0-9:_-]*$/
const ATTR_NAME_RE = /^[A-Za-z][A-Za-z0-9:_-]*$/
const SAFE_CLASS_RE = /^[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)*$/
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const LENGTH_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:%|px|em|rem|pt|pc|mm|cm|in|ex|ch)?$/
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const FUNC_COLOR_RE = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.+%eE\s,/-]+\s*\)$/i
const NAMED_COLOR_RE = /^[a-zA-Z]{3,24}$/
const LOCAL_URL_RE = /^url\(\s*(?:['"])?#([A-Za-z_][A-Za-z0-9_:-]{0,63})(?:['"])?\s*\)$/
const ATLAS_VAR_RE = /^var\(\s*(--atlas-[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/
const PATH_D_RE = /^[0-9eE.+\-,\sMmZzLlHhVvCcSsQqTtAa]+$/
const POINTS_RE = /^[0-9eE.+\-,\s]+$/
const FONT_FAMILY_RE = /^[A-Za-z0-9\u4e00-\u9fff\s,'_-]{1,120}$/
const PRESERVE_ASPECT_RE = /^(?:none|(?:xMin|xMid|xMax)(?:YMin|YMid|YMax)(?:\s+(?:meet|slice))?)$/
const ORIENT_RE = /^(?:auto|auto-start-reverse|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:deg|rad|grad|turn)?)$/
const DANGEROUS_SCHEME_RE = /(?:javascript|vbscript|data)\s*:|(?:https?)\s*:|\/\/|@import|expression\s*\(|behavior\s*:|-moz-binding/i

function stableHash32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function decodeXmlEntities(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  if (!raw.includes('&')) return { ok: true, value: raw }
  let out = ''
  let cursor = 0
  while (cursor < raw.length) {
    const amp = raw.indexOf('&', cursor)
    if (amp < 0) {
      out += raw.slice(cursor)
      break
    }
    out += raw.slice(cursor, amp)
    const semi = raw.indexOf(';', amp + 1)
    if (semi < 0 || semi - amp > 12) {
      return { ok: false, error: 'SVG 存在未闭合或无效的 XML 实体引用' }
    }
    const entity = raw.slice(amp + 1, semi)
    if (entity === 'amp') out += '&'
    else if (entity === 'lt') out += '<'
    else if (entity === 'gt') out += '>'
    else if (entity === 'quot') out += '"'
    else if (entity === 'apos') out += "'"
    else if (/^#(\d+)$/.test(entity)) {
      const code = Number(entity.slice(1))
      if (!isValidXmlCodePoint(code)) return { ok: false, error: 'SVG 包含非法数字字符引用' }
      out += String.fromCodePoint(code)
    } else if (/^#[xX]([0-9a-fA-F]+)$/.test(entity)) {
      const code = Number.parseInt(entity.slice(2), 16)
      if (!isValidXmlCodePoint(code)) return { ok: false, error: 'SVG 包含非法十六进制字符引用' }
      out += String.fromCodePoint(code)
    } else {
      return { ok: false, error: `SVG 包含不支持的 XML 实体 &${entity};` }
    }
    cursor = semi + 1
  }
  return { ok: true, value: out }
}

function isValidXmlCodePoint(code: number): boolean {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return false
  if (code >= 0xd800 && code <= 0xdfff) return false
  if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false
  return true
}

function fail(code: string, message: string): SvgSanitizeResult {
  return { ok: false, error: message, diagnostics: [{ code, message }] }
}

function parseStrictXml(source: string): { ok: true; root: XmlElementNode } | { ok: false; code: string; message: string } {
  let cursor = 0
  if (source.startsWith('\uFEFF')) cursor = 1

  const skipSpaces = () => {
    while (cursor < source.length && /[ \t\r\n]/.test(source[cursor])) cursor++
  }

  skipSpaces()
  if (source.startsWith('<?xml', cursor)) {
    const endDecl = source.indexOf('?>', cursor + 5)
    if (endDecl < 0) return { ok: false, code: 'invalid_xml', message: 'SVG XML 声明未闭合' }
    cursor = endDecl + 2
  }

  const stack: XmlElementNode[] = []
  let root: XmlElementNode | undefined
  let elementCount = 0

  while (cursor < source.length) {
    if (source[cursor] === '<') {
      if (source.startsWith('<!--', cursor)) {
        const endComment = source.indexOf('-->', cursor + 4)
        if (endComment < 0) return { ok: false, code: 'invalid_xml', message: 'SVG 注释未闭合' }
        cursor = endComment + 3
        continue
      }
      if (source.startsWith('<!', cursor)) {
        return { ok: false, code: 'forbidden_xml_construct', message: 'SVG 禁止 DOCTYPE、ENTITY 或 CDATA 声明' }
      }
      if (source.startsWith('<?', cursor)) {
        return { ok: false, code: 'forbidden_xml_construct', message: 'SVG 禁止处理指令' }
      }
      if (source.startsWith('</', cursor)) {
        cursor += 2
        const nameStart = cursor
        while (cursor < source.length && !/[\s>]/.test(source[cursor])) cursor++
        const closeTag = source.slice(nameStart, cursor)
        skipSpaces()
        if (source[cursor] !== '>') {
          return { ok: false, code: 'invalid_xml', message: `SVG 结束标签 </${closeTag}> 格式无效` }
        }
        cursor++
        const open = stack.pop()
        if (!open || open.tag !== closeTag) {
          return { ok: false, code: 'invalid_xml', message: `SVG 标签闭合不匹配：期望 </${open?.tag ?? ''}>，实际 </${closeTag}>` }
        }
        continue
      }

      // Start tag
      cursor++
      const nameStart = cursor
      while (cursor < source.length && !/[\s/>]/.test(source[cursor])) cursor++
      const tag = source.slice(nameStart, cursor)
      if (!TAG_NAME_RE.test(tag)) {
        return { ok: false, code: 'invalid_xml', message: `SVG 标签名无效：<${tag}>` }
      }

      elementCount++
      if (elementCount > SVG_MAX_ELEMENTS) {
        return { ok: false, code: 'svg_element_limit', message: `SVG 元素数量超过上限（最多 ${SVG_MAX_ELEMENTS} 个）` }
      }
      if (stack.length + 1 > SVG_MAX_DEPTH) {
        return { ok: false, code: 'svg_depth_limit', message: `SVG 嵌套层级超过上限（最多 ${SVG_MAX_DEPTH} 层）` }
      }

      const attrs = new Map<string, string>()
      let selfClosing = false
      let tagClosed = false
      while (cursor < source.length) {
        skipSpaces()
        if (source.startsWith('/>', cursor)) {
          selfClosing = true
          tagClosed = true
          cursor += 2
          break
        }
        if (source[cursor] === '>') {
          tagClosed = true
          cursor++
          break
        }
        if (cursor >= source.length) break
        const attrStart = cursor
        while (cursor < source.length && !/[\s=/>]/.test(source[cursor])) cursor++
        const attrName = source.slice(attrStart, cursor)
        if (!ATTR_NAME_RE.test(attrName)) {
          return { ok: false, code: 'invalid_xml', message: `SVG 属性名无效：${attrName}` }
        }
        skipSpaces()
        if (source[cursor] !== '=') {
          return { ok: false, code: 'invalid_xml', message: `SVG 属性 ${attrName} 缺少等号或属性值` }
        }
        cursor++
        skipSpaces()
        const quote = source[cursor]
        if (quote !== '"' && quote !== "'") {
          return { ok: false, code: 'invalid_xml', message: `SVG 属性 ${attrName} 必须使用引号包裹` }
        }
        cursor++
        const valStart = cursor
        const valEnd = source.indexOf(quote, valStart)
        if (valEnd < 0) {
          return { ok: false, code: 'invalid_xml', message: `SVG 属性 ${attrName} 引号未闭合` }
        }
        const rawVal = source.slice(valStart, valEnd)
        cursor = valEnd + 1
        if (rawVal.length > SVG_MAX_ATTR_VALUE) {
          return { ok: false, code: 'svg_attr_limit', message: `SVG 属性 ${attrName} 长度超过上限` }
        }
        if (attrs.has(attrName)) {
          return { ok: false, code: 'duplicate_attribute', message: `SVG 元素 <${tag}> 重复声明属性 ${attrName}` }
        }
        if (attrs.size >= SVG_MAX_ATTRS) {
          return { ok: false, code: 'svg_attr_limit', message: `SVG 元素 <${tag}> 属性数超过上限` }
        }
        const decoded = decodeXmlEntities(rawVal)
        if (!decoded.ok) return { ok: false, code: 'invalid_xml', message: decoded.error }
        attrs.set(attrName, decoded.value)
      }

      if (!tagClosed) {
        return { ok: false, code: 'invalid_xml', message: `SVG 标签 <${tag}> 未闭合` }
      }

      const node: XmlElementNode = { kind: 'element', tag, attrs, children: [] }
      if (stack.length === 0) {
        if (root) return { ok: false, code: 'multiple_roots', message: 'SVG 只能包含单个根 <svg> 元素' }
        root = node
      } else {
        stack[stack.length - 1].children.push(node)
      }
      if (!selfClosing) stack.push(node)
      continue
    }

    // Text content
    const nextTag = source.indexOf('<', cursor)
    const textEnd = nextTag < 0 ? source.length : nextTag
    const rawText = source.slice(cursor, textEnd)
    cursor = textEnd
    if (stack.length === 0) {
      if (rawText.trim()) {
        return { ok: false, code: 'invalid_xml', message: 'SVG 根元素外部存在非空白文本' }
      }
      continue
    }
    const decoded = decodeXmlEntities(rawText)
    if (!decoded.ok) return { ok: false, code: 'invalid_xml', message: decoded.error }
    stack[stack.length - 1].children.push({ kind: 'text', value: decoded.value })
  }

  if (stack.length > 0) {
    return { ok: false, code: 'invalid_xml', message: `SVG 标签 <${stack[stack.length - 1].tag}> 未闭合` }
  }
  if (!root) {
    return { ok: false, code: 'empty_svg', message: 'SVG 正文为空，缺少 <svg> 根元素' }
  }
  return { ok: true, root }
}

function parseViewBox(raw: string | undefined): [number, number, number, number] | undefined {
  if (!raw) return undefined
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean)
  if (parts.length !== 4) return undefined
  const nums = parts.map(Number)
  if (nums.some(n => !Number.isFinite(n))) return undefined
  if (nums[2] <= 0 || nums[3] <= 0) return undefined
  return [nums[0], nums[1], nums[2], nums[3]]
}

function hasDangerousScheme(value: string): boolean {
  const collapsed = value.replace(/[\u0000-\u0020]+/g, '')
  return DANGEROUS_SCHEME_RE.test(value) || DANGEROUS_SCHEME_RE.test(collapsed)
}

function isSafeLeafColor(raw: string): boolean {
  const value = raw.trim()
  if (!value || hasDangerousScheme(value)) return false
  if (value === 'none' || value === 'currentColor' || value === 'transparent' || value === 'inherit') return true
  if (HEX_COLOR_RE.test(value)) return true
  if (FUNC_COLOR_RE.test(value)) return true
  if (NAMED_COLOR_RE.test(value)) return true
  return false
}

function sanitizePaintValue(
  raw: string,
  declaredIds: ReadonlySet<string>,
  prefix: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim()
  if (!value) return { ok: false, message: 'SVG 颜色或填充属性为空' }
  if (hasDangerousScheme(value)) {
    return { ok: false, message: `SVG 颜色/填充属性包含禁止协议或外部引用：${value.slice(0, 40)}` }
  }
  if (isSafeLeafColor(value)) return { ok: true, value }

  const varMatch = ATLAS_VAR_RE.exec(value)
  if (varMatch) {
    const [, tokenName, fallback] = varMatch
    if (fallback !== undefined && !isSafeLeafColor(fallback)) {
      return { ok: false, message: `SVG CSS 变量回退色无效：${value.slice(0, 40)}` }
    }
    return { ok: true, value: fallback !== undefined ? `var(${tokenName}, ${fallback.trim()})` : `var(${tokenName})` }
  }

  const urlMatch = LOCAL_URL_RE.exec(value)
  if (urlMatch) {
    const refId = urlMatch[1]
    if (!declaredIds.has(refId)) {
      return { ok: false, message: `SVG 引用了未在当前图块内声明的 #${refId}` }
    }
    return { ok: true, value: `url(#${prefix}${refId})` }
  }

  if (/url\s*\(/i.test(value)) {
    return { ok: false, message: 'SVG url(...) 仅允许引用当前图块内部声明的 #id' }
  }
  return { ok: false, message: `SVG 颜色/填充值不受支持：${value.slice(0, 40)}` }
}

function sanitizeLocalUrlValue(
  raw: string,
  declaredIds: ReadonlySet<string>,
  prefix: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim()
  if (value === 'none') return { ok: true, value: 'none' }
  if (hasDangerousScheme(value)) {
    return { ok: false, message: 'SVG 引用属性包含禁止协议或外部链接' }
  }
  const urlMatch = LOCAL_URL_RE.exec(value)
  if (!urlMatch) {
    return { ok: false, message: 'SVG clip-path/mask/marker 仅允许 none 或块内 url(#id)' }
  }
  const refId = urlMatch[1]
  if (!declaredIds.has(refId)) {
    return { ok: false, message: `SVG 引用了未在当前图块内声明的 #${refId}` }
  }
  return { ok: true, value: `url(#${prefix}${refId})` }
}

function isValidTransform(raw: string): boolean {
  const input = raw.trim()
  if (!input || hasDangerousScheme(input)) return false
  const fnRe = /(translate|scale|rotate|skewX|skewY|matrix)\s*\(([^)]*)\)/g
  let lastIndex = 0
  let count = 0
  for (const match of input.matchAll(fnRe)) {
    const gap = input.slice(lastIndex, match.index)
    if (gap.trim() && gap.trim() !== ',') return false
    const args = match[2].trim().split(/[\s,]+/).filter(Boolean)
    if (args.length === 0 || args.length > 6) return false
    if (args.some(arg => !NUMBER_RE.test(arg) || !Number.isFinite(Number(arg)))) return false
    lastIndex = (match.index ?? 0) + match[0].length
    count++
  }
  return count > 0 && !input.slice(lastIndex).trim()
}

function validateSafePresentationValue(
  prop: string,
  raw: string,
  declaredIds: ReadonlySet<string>,
  prefix: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim()
  if (!value) return { ok: false, message: `SVG 属性 ${prop} 不能为空` }
  if (hasDangerousScheme(value) || value.includes('\\')) {
    return { ok: false, message: `SVG 属性 ${prop} 包含禁止内容` }
  }
  if (PAINT_ATTRS.has(prop)) return sanitizePaintValue(value, declaredIds, prefix)
  if (LOCAL_URL_ONLY_ATTRS.has(prop)) return sanitizeLocalUrlValue(value, declaredIds, prefix)
  if (TRANSFORM_ATTRS.has(prop)) {
    return isValidTransform(value) ? { ok: true, value } : { ok: false, message: `SVG ${prop} 变换语法无效` }
  }
  if (prop === 'opacity' || prop === 'fill-opacity' || prop === 'stroke-opacity' || prop === 'stop-opacity') {
    if (!NUMBER_RE.test(value) && !/^\d+(?:\.\d+)?%$/.test(value)) {
      return { ok: false, message: `SVG 属性 ${prop} 必须为有限数值或百分比` }
    }
    return { ok: true, value }
  }
  if (prop === 'stroke-dasharray') {
    if (value === 'none') return { ok: true, value }
    const parts = value.split(/[\s,]+/).filter(Boolean)
    if (!parts.length || parts.some(part => !LENGTH_TOKEN_RE.test(part))) {
      return { ok: false, message: 'SVG stroke-dasharray 格式无效' }
    }
    return { ok: true, value }
  }
  if (prop === 'font-family') {
    return FONT_FAMILY_RE.test(value) ? { ok: true, value } : { ok: false, message: 'SVG font-family 包含不受支持的字符' }
  }
  if (prop === 'font-weight') {
    return /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG font-weight 无效：${value}` }
  }
  if (prop === 'font-style') {
    return /^(?:normal|italic|oblique)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG font-style 无效` }
  }
  if (prop === 'text-anchor') {
    return /^(?:start|middle|end)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG text-anchor 无效` }
  }
  if (prop === 'dominant-baseline' || prop === 'alignment-baseline') {
    return /^(?:auto|central|middle|hanging|mathematical|alphabetic|ideographic|text-before-edge|text-after-edge|baseline)$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG ${prop} 无效` }
  }
  if (prop === 'fill-rule' || prop === 'clip-rule') {
    return /^(?:nonzero|evenodd)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG ${prop} 无效` }
  }
  if (prop === 'stroke-linecap') {
    return /^(?:butt|round|square)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG stroke-linecap 无效` }
  }
  if (prop === 'stroke-linejoin') {
    return /^(?:miter|round|bevel|arcs|miter-clip)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG stroke-linejoin 无效` }
  }
  if (prop === 'visibility') {
    return /^(?:visible|hidden|collapse)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG visibility 无效` }
  }
  if (prop === 'display') {
    return /^(?:inline|block|none)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG display 无效` }
  }
  if (prop === 'paint-order') {
    return /^(?:normal|(?:fill|stroke|markers)(?:\s+(?:fill|stroke|markers)){0,2})$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG paint-order 无效` }
  }
  if (prop === 'vector-effect') {
    return /^(?:none|non-scaling-stroke)$/.test(value) ? { ok: true, value } : { ok: false, message: `SVG vector-effect 无效` }
  }
  if (prop === 'shape-rendering') {
    return /^(?:auto|optimizeSpeed|crispEdges|geometricPrecision)$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG shape-rendering 无效` }
  }
  if (prop === 'text-rendering') {
    return /^(?:auto|optimizeSpeed|optimizeLegibility|geometricPrecision)$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG text-rendering 无效` }
  }
  if (prop === 'text-decoration') {
    return /^(?:none|underline|overline|line-through)$/.test(value)
      ? { ok: true, value }
      : { ok: false, message: `SVG text-decoration 无效` }
  }
  if (LENGTH_ATTRS.has(prop)) {
    // dx / dy / x / y / rotate on text/tspan can hold space-separated list of lengths
    const parts = value.split(/[\s,]+/).filter(Boolean)
    if (!parts.length || parts.some(p => !LENGTH_TOKEN_RE.test(p))) {
      return { ok: false, message: `SVG 数值/长度属性 ${prop} 无效` }
    }
    return { ok: true, value }
  }
  return { ok: true, value }
}

function sanitizeInlineStyle(
  rawStyle: string,
  declaredIds: ReadonlySet<string>,
  prefix: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (hasDangerousScheme(rawStyle) || /url\s*\(/i.test(rawStyle) || rawStyle.includes('\\')) {
    return { ok: false, message: 'SVG 内联 style 禁止包含 url()、@import、外部链接或危险表达式' }
  }
  const kept: string[] = []
  for (const decl of rawStyle.split(';')) {
    const trimmed = decl.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) return { ok: false, message: 'SVG 内联 style 声明语法无效' }
    const prop = trimmed.slice(0, colon).trim().toLowerCase()
    const val = trimmed.slice(colon + 1).trim()
    if (!SAFE_STYLE_PROPS.has(prop)) {
      return { ok: false, message: `SVG 内联 style 包含不受支持的 CSS 属性：${prop}` }
    }
    const checked = validateSafePresentationValue(prop, val, declaredIds, prefix)
    if (!checked.ok) return checked
    kept.push(`${prop}:${checked.value}`)
  }
  return { ok: true, value: kept.join(';') }
}

function detectUseCycles(root: XmlElementNode): boolean {
  const idToNode = new Map<string, XmlElementNode>()
  const collectIds = (node: XmlElementNode) => {
    const id = node.attrs.get('id')
    if (id) idToNode.set(id, node)
    for (const child of node.children) {
      if (child.kind === 'element') collectIds(child)
    }
  }
  collectIds(root)

  const refsInside = (node: XmlElementNode, out: Set<string>) => {
    const href = node.attrs.get('href') ?? node.attrs.get('xlink:href')
    if (href?.startsWith('#')) out.add(href.slice(1))
    for (const child of node.children) {
      if (child.kind === 'element') refsInside(child, out)
    }
  }

  const graph = new Map<string, Set<string>>()
  for (const [id, node] of idToNode) {
    const refs = new Set<string>()
    refsInside(node, refs)
    graph.set(id, refs)
  }

  const state = new Map<string, 1 | 2>()
  const hasCycle = (id: string): boolean => {
    const current = state.get(id)
    if (current === 1) return true
    if (current === 2) return false
    state.set(id, 1)
    for (const next of graph.get(id) ?? []) {
      if (idToNode.has(next) && hasCycle(next)) return true
    }
    state.set(id, 2)
    return false
  }
  for (const id of idToNode.keys()) {
    if (hasCycle(id)) return true
  }
  return false
}

/**
 * 严格白名单净化声明式 SVG 源码：
 * - 零浏览器 DOM 依赖，Node/MCP/DSH/离线 HTML 共用同一实现
 * - 强制静态 SVG 标签与属性白名单，拒绝 script/foreignObject/iframe/image/style/animate/on* 与一切外部协议引用
 * - 仅允许块内本地 #id 引用，并自动加图块专属命名空间前缀防止同页多图冲突
 * - 强制有限正尺寸 viewBox 与体积/元素数上限
 */
export function sanitizeSvg(rawSvg: string, options: { blockId: string; ariaLabel?: string }): SvgSanitizeResult {
  const trimmed = rawSvg.trim()
  if (!trimmed) return fail('empty_svg', 'SVG 图块正文为空')
  if (trimmed.length > SVG_MAX_BYTES || new TextEncoder().encode(trimmed).length > SVG_MAX_BYTES) {
    return fail('svg_size_limit', 'SVG 源码超过 128 KiB 上限')
  }

  const parsed = parseStrictXml(trimmed)
  if (!parsed.ok) return fail(parsed.code, parsed.message)

  const { root } = parsed
  if (root.tag !== 'svg') {
    return fail('invalid_root', `dsh-svg 根元素必须为 <svg>，实际为 <${root.tag}>`)
  }

  const viewBox = parseViewBox(root.attrs.get('viewBox'))
  if (!viewBox) {
    return fail('invalid_viewbox', 'SVG 根节点必须声明合法有限的 viewBox="minX minY width height"（宽高须大于 0）')
  }

  // Pass 1: 元素白名单检查 + 收集块内全部声明 id
  const declaredIds = new Set<string>()
  const inspectTree = (node: XmlElementNode): SvgSanitizeResult | undefined => {
    if (!ALLOWED_ELEMENTS.has(node.tag)) {
      return fail('forbidden_element', `SVG 包含禁止元素 <${node.tag}>`)
    }
    const id = node.attrs.get('id')
    if (id !== undefined) {
      if (!ID_RE.test(id)) {
        return fail('invalid_id', `SVG 内部 id 无效：${id.slice(0, 40)}`)
      }
      if (declaredIds.has(id)) {
        return fail('duplicate_id', `SVG 内部重复声明了 id="${id}"`)
      }
      declaredIds.add(id)
    }
    for (const child of node.children) {
      if (child.kind === 'element') {
        const err = inspectTree(child)
        if (err) return err
      }
    }
    return undefined
  }
  const treeError = inspectTree(root)
  if (treeError) return treeError

  if (detectUseCycles(root)) {
    return fail('cyclic_use', 'SVG 存在循环的 <use> / #id 引用')
  }

  const prefix = `dshv-${stableHash32(options.blockId + '\0' + trimmed)}-`
  let titleFromSvg: string | undefined
  const textSnippets: string[] = []

  // Pass 2: 严格属性校验、命名空间重写与规范化序列化
  const serializeNode = (
    node: XmlElementNode,
    isRoot: boolean,
  ): { ok: true; markup: string } | { ok: false; result: SvgSanitizeResult } => {
    const allowedExtra = ELEMENT_ATTRS[node.tag]
    const outAttrs: Array<[string, string]> = []

    if (isRoot) {
      outAttrs.push(['xmlns', 'http://www.w3.org/2000/svg'])
      outAttrs.push(['viewBox', viewBox.join(' ')])
      outAttrs.push(['class', 'note-plot-svg note-visual-svg'])
      outAttrs.push(['role', 'img'])
    }

    let ariaLabel = isRoot ? options.ariaLabel?.trim() : undefined

    for (const [rawName, rawValue] of node.attrs) {
      const lower = rawName.toLowerCase()
      if (lower.startsWith('on')) {
        return { ok: false, result: fail('forbidden_event', `SVG 禁止事件属性 ${rawName}`) }
      }
      if (isRoot && (rawName === 'viewBox' || rawName === 'xmlns' || rawName === 'class' || rawName === 'role')) {
        if (rawName === 'xmlns' && rawValue.trim() !== 'http://www.w3.org/2000/svg') {
          return { ok: false, result: fail('invalid_xmlns', 'SVG xmlns 仅允许 http://www.w3.org/2000/svg') }
        }
        continue
      }
      if (isRoot && IGNORED_ROOT_METADATA_ATTRS.has(rawName)) continue
      if (IGNORED_GENERAL_METADATA_ATTRS.has(rawName)) continue

      if (lower === 'src' || lower === 'srcdoc' || lower === 'formaction' || lower === 'action') {
        return { ok: false, result: fail('forbidden_attribute', `SVG 禁止外部资源属性 ${rawName}`) }
      }
      if (rawName === 'href' || rawName === 'xlink:href') {
        if (!HREF_ELEMENTS.has(node.tag)) {
          return { ok: false, result: fail('forbidden_href', `SVG 元素 <${node.tag}> 禁止使用 ${rawName}`) }
        }
        const trimmedHref = rawValue.trim()
        if (!trimmedHref.startsWith('#')) {
          return { ok: false, result: fail('external_reference', `SVG ${rawName} 仅允许引用当前图块内部声明的 #id`) }
        }
        const refId = trimmedHref.slice(1)
        if (!ID_RE.test(refId) || !declaredIds.has(refId)) {
          return { ok: false, result: fail('dangling_reference', `SVG ${rawName} 引用了未声明的 #${refId}`) }
        }
        outAttrs.push(['href', `#${prefix}${refId}`])
        continue
      }
      if (rawName.includes(':')) {
        return { ok: false, result: fail('forbidden_attribute', `SVG 禁止命名空间属性 ${rawName}`) }
      }

      if (!COMMON_ATTRS.has(rawName) && !allowedExtra?.has(rawName)) {
        if (hasDangerousScheme(rawValue)) {
          return { ok: false, result: fail('forbidden_attribute', `SVG 属性 ${rawName} 包含禁止协议`) }
        }
        // 剥离非白名单的未知扩展属性
        continue
      }

      if (rawName === 'id') {
        outAttrs.push(['id', `${prefix}${rawValue}`])
        continue
      }
      if (rawName === 'class') {
        const cleaned = rawValue.trim()
        if (cleaned && SAFE_CLASS_RE.test(cleaned)) outAttrs.push(['class', cleaned])
        continue
      }
      if (rawName === 'style') {
        const styled = sanitizeInlineStyle(rawValue, declaredIds, prefix)
        if (!styled.ok) return { ok: false, result: fail('forbidden_style', styled.message) }
        if (styled.value) outAttrs.push(['style', styled.value])
        continue
      }
      if (rawName === 'd') {
        if (!PATH_D_RE.test(rawValue)) {
          return { ok: false, result: fail('invalid_path', 'SVG <path d="..."> 包含无效路径指令') }
        }
        outAttrs.push(['d', rawValue.trim()])
        continue
      }
      if (rawName === 'points') {
        if (!POINTS_RE.test(rawValue)) {
          return { ok: false, result: fail('invalid_points', `SVG <${node.tag} points="..."> 包含无效坐标`) }
        }
        outAttrs.push(['points', rawValue.trim()])
        continue
      }
      if (rawName === 'viewBox') {
        const innerVb = parseViewBox(rawValue)
        if (!innerVb) return { ok: false, result: fail('invalid_viewbox', `SVG <${node.tag}> 的 viewBox 无效`) }
        outAttrs.push(['viewBox', innerVb.join(' ')])
        continue
      }
      if (rawName === 'preserveAspectRatio') {
        const cleaned = rawValue.trim()
        if (!PRESERVE_ASPECT_RE.test(cleaned)) {
          return { ok: false, result: fail('invalid_attribute', 'SVG preserveAspectRatio 无效') }
        }
        outAttrs.push(['preserveAspectRatio', cleaned])
        continue
      }
      if (rawName === 'orient') {
        const cleaned = rawValue.trim()
        if (!ORIENT_RE.test(cleaned)) {
          return { ok: false, result: fail('invalid_attribute', 'SVG marker orient 无效') }
        }
        outAttrs.push(['orient', cleaned])
        continue
      }
      if (rawName === 'markerUnits') {
        if (!/^(?:strokeWidth|userSpaceOnUse)$/.test(rawValue.trim())) {
          return { ok: false, result: fail('invalid_attribute', 'SVG markerUnits 无效') }
        }
        outAttrs.push([rawName, rawValue.trim()])
        continue
      }
      if (rawName === 'gradientUnits' || rawName === 'clipPathUnits' || rawName === 'maskUnits' ||
          rawName === 'maskContentUnits' || rawName === 'patternUnits' || rawName === 'patternContentUnits') {
        if (!/^(?:userSpaceOnUse|objectBoundingBox)$/.test(rawValue.trim())) {
          return { ok: false, result: fail('invalid_attribute', `SVG ${rawName} 无效`) }
        }
        outAttrs.push([rawName, rawValue.trim()])
        continue
      }
      if (rawName === 'spreadMethod') {
        if (!/^(?:pad|reflect|repeat)$/.test(rawValue.trim())) {
          return { ok: false, result: fail('invalid_attribute', 'SVG spreadMethod 无效') }
        }
        outAttrs.push([rawName, rawValue.trim()])
        continue
      }
      if (rawName === 'lengthAdjust') {
        if (!/^(?:spacing|spacingAndGlyphs)$/.test(rawValue.trim())) {
          return { ok: false, result: fail('invalid_attribute', 'SVG lengthAdjust 无效') }
        }
        outAttrs.push([rawName, rawValue.trim()])
        continue
      }
      if (rawName === 'aria-label') {
        const cleanLabel = rawValue.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim().slice(0, 160)
        if (isRoot) {
          ariaLabel ||= cleanLabel
        } else if (cleanLabel) {
          outAttrs.push(['aria-label', cleanLabel])
        }
        continue
      }
      if (rawName === 'aria-hidden') {
        if (rawValue === 'true' || rawValue === 'false') outAttrs.push(['aria-hidden', rawValue])
        continue
      }
      if (rawName === 'role') {
        if (/^(?:img|presentation|none|group)$/.test(rawValue.trim())) outAttrs.push(['role', rawValue.trim()])
        continue
      }

      const checked = validateSafePresentationValue(rawName, rawValue, declaredIds, prefix)
      if (!checked.ok) return { ok: false, result: fail('invalid_attribute', checked.message) }
      outAttrs.push([rawName, checked.value])
    }

    const childParts: string[] = []
    for (const child of node.children) {
      if (child.kind === 'text') {
        if (TEXT_ELEMENTS.has(node.tag)) {
          childParts.push(escapeXmlText(child.value))
          const cleanText = child.value.replace(/\s+/g, ' ').trim()
          if (cleanText) {
            if (node.tag === 'title' && isRoot === false) {
              // handled below for direct child of root
            }
            textSnippets.push(cleanText)
          }
        }
      } else {
        if (isRoot && child.tag === 'title' && titleFromSvg === undefined) {
          const rawTitle = child.children
            .filter((item): item is XmlTextNode => item.kind === 'text')
            .map(item => item.value)
            .join('')
            .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
            .trim()
          if (rawTitle) titleFromSvg = rawTitle.slice(0, 120)
        }
        const serializedChild = serializeNode(child, false)
        if (!serializedChild.ok) return serializedChild
        childParts.push(serializedChild.markup)
      }
    }

    if (isRoot) {
      const label = (ariaLabel || titleFromSvg || '矢量图').slice(0, 160)
      outAttrs.push(['aria-label', label])
    }

    const attrString = outAttrs.map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join('')
    if (childParts.length === 0) {
      return { ok: true, markup: `<${node.tag}${attrString}/>` }
    }
    return { ok: true, markup: `<${node.tag}${attrString}>${childParts.join('')}</${node.tag}>` }
  }

  const serialized = serializeNode(root, true)
  if (!serialized.ok) return serialized.result

  if (serialized.markup.length > SVG_MAX_BYTES || new TextEncoder().encode(serialized.markup).length > SVG_MAX_BYTES) {
    return fail('svg_size_limit', '净化后的 SVG 超过 128 KiB 上限')
  }

  const dedupedText: string[] = []
  const seenText = new Set<string>()
  for (const snippet of textSnippets) {
    if (seenText.has(snippet)) continue
    seenText.add(snippet)
    dedupedText.push(snippet)
  }

  return {
    ok: true,
    svg: serialized.markup,
    viewBox,
    titleFromSvg,
    plainText: dedupedText.join('\n'),
  }
}
