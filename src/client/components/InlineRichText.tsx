import { Fragment, useMemo, type ReactNode } from 'react'
import type { Token, Tokens } from 'marked'
import { isFormula, lexInlineNote } from '../../shared/note-markdown.ts'
import { mathMarkup } from '../note-math.ts'
import { safeHref } from '../note-rich-text.ts'

function renderInlineTokens(tokens: Token[], interactiveLinks: boolean): ReactNode[] {
  return tokens.map((token, key) => {
    if (isFormula(token)) {
      const markup = mathMarkup(token.tex, false)
      return markup !== null ? (
        <span
          key={key}
          className="note-math"
          data-note-formula={token.source}
          dangerouslySetInnerHTML={{ __html: markup }}
        />
      ) : (
        <span
          key={key}
          className="note-math note-math-invalid"
          data-note-formula={token.source}
          title="公式无法预览"
          aria-label={`公式无法预览：${token.source}`}
        >
          {token.source}
        </span>
      )
    }
    const t = token as Token & { tokens?: Token[]; text?: string }
    const inner = t.tokens ? renderInlineTokens(t.tokens, interactiveLinks) : t.text
    switch (t.type) {
      case 'strong':
        return <strong key={key}>{inner}</strong>
      case 'em':
        return <em key={key}>{inner}</em>
      case 'del':
        return <del key={key}>{inner}</del>
      case 'br':
        return <br key={key} />
      case 'codespan':
        return <code key={key}>{t.text}</code>
      case 'link': {
        const link = t as Tokens.Link
        const href = safeHref(link.href)
        if (interactiveLinks && href) {
          return (
            <a
              key={key}
              className="note-rich-link"
              href={href}
              target={href.startsWith('#') ? undefined : '_blank'}
              rel={href.startsWith('#') ? undefined : 'noreferrer noopener'}
            >
              {inner}
            </a>
          )
        }
        return (
          <span key={key} className="note-rich-link">
            {inner}
          </span>
        )
      }
      case 'escape':
        return t.text === '$' ? (
          <span key={key} data-note-literal={t.raw}>
            {t.text}
          </span>
        ) : (
          <Fragment key={key}>{t.text ?? t.raw}</Fragment>
        )
      case 'text':
        return <Fragment key={key}>{inner}</Fragment>
      default:
        return <Fragment key={key}>{t.raw}</Fragment>
    }
  })
}

/** 同步渲染行内 Markdown 与行内 LaTeX 公式，兼容浏览器 DOM 与 SSR 测量。 */
export function InlineRichText({
  text,
  interactiveLinks = false,
}: {
  text: string
  interactiveLinks?: boolean
}) {
  const tokens = useMemo(() => lexInlineNote(text), [text])
  if (!text) return null
  return <>{renderInlineTokens(tokens, interactiveLinks)}</>
}
