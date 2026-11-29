import { useLayoutEffect, useRef } from 'react'
import { Compartment, EditorState, StateEffect, StateField, Transaction, type Range } from '@codemirror/state'
import { Decoration, EditorView, keymap, placeholder, type DecorationSet } from '@codemirror/view'
import { defaultKeymap } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { inlineFormulaSpans, type FormulaToken } from '../../shared/note-markdown.ts'
import type { EditSession } from '../edit-session.ts'
import {
  exactNoteSource,
  noteSourceField,
  NoteEditorSource,
  publishExactNoteSource,
} from '../note-editor-source.ts'
import { NoteEditorHistory } from '../note-editor-history.ts'
import {
  noteComposing,
  noteFormatExtension,
  notePresentation,
  notePresentationChanged,
  setNoteComposition,
} from '../note-editor-format.ts'
import { decorateFormula, revealFormulaInEditor } from '../note-editor-math.ts'

export type InlineMarkdownFieldProps = {
  session: EditSession
  nodeId: string
  className: string
  ariaLabel: string
  placeholder: string
  value: string
  disabled: boolean
  singleLine?: boolean
  onChange: (value: string, composing: boolean) => void
  onSubmit?: () => void
}

type FormulaSpan = { start: number; end: number; from: number; to: number; token: FormulaToken }

const refreshWidgets = StateEffect.define<null>()
const spanCache = new WeakMap<NoteEditorSource, FormulaSpan[]>()

function formulaSpansFor(source: NoteEditorSource): FormulaSpan[] {
  let cached = spanCache.get(source)
  if (!cached) {
    cached = inlineFormulaSpans(source.markdown).flatMap(span => {
      const from = source.editorAt(span.start)
      const to = source.editorAt(span.end)
      return from === undefined || to === undefined ? [] : [{ ...span, from, to }]
    })
    spanCache.set(source, cached)
  }
  return cached
}

function readOnlyExtensions(disabled: boolean) {
  return [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)]
}

/** 单行/摘要行内 Markdown 与行内公式编辑器，与正文编辑器共用原位排版与公式预览逻辑。 */
export function InlineMarkdownField(props: InlineMarkdownFieldProps) {
  const latest = useRef(props)
  latest.current = props
  const root = useRef<HTMLDivElement>(null)
  const mountedView = useRef<EditorView>()
  const compartment = useRef(new Compartment()).current
  const placeholderCompartment = useRef(new Compartment()).current

  useLayoutEffect(() => {
    if (!root.current) return
    const history = new NoteEditorHistory()
    let compositionStart: { markdown: string; selection: EditorState['selection'] } | undefined
    let endCompositionTimer: ReturnType<typeof setTimeout> | undefined

    const isBlocked = () =>
      latest.current.disabled || ['conflict', 'recovery_required', 'readonly'].includes(latest.current.session.status)
    const composing = (view: EditorView) => noteComposing(view.state) || view.compositionStarted || view.composing
    const canAct = (view: EditorView) => !isBlocked() && !composing(view) && mountedView.current === view
    const cursorState = (state: EditorState) => ({ markdown: state.field(noteSourceField).markdown, selection: state.selection })

    const traverse = (view: EditorView, redo: boolean) => {
      if (canAct(view)) {
        const target = history.travel(view.state.field(noteSourceField).markdown, redo)
        if (target) publishExactNoteSource(view, new NoteEditorSource(target.markdown), 'history', target.selection)
      }
      return true
    }

    const activate = (view: EditorView, element: HTMLElement) => {
      if (!canAct(view) || !view.dom.contains(element)) return
      const at = view.posAtDOM(element)
      const spans = formulaSpansFor(view.state.field(noteSourceField))
      const span = spans.find(item => item.token.source === element.dataset.noteFormula && item.from === at)
        ?? spans.find(item => item.token.source === element.dataset.noteFormula && item.from <= at && item.to >= at)
      revealFormulaInEditor(view, span)
    }

    const decorationState = (state: EditorState): DecorationSet => {
      const ranges: Range<Decoration>[] = []
      for (const { from, to, token } of formulaSpansFor(state.field(noteSourceField))) {
        decorateFormula(ranges, state, token, from, to, activate)
      }
      return Decoration.set(ranges, true)
    }

    const widgets = StateField.define<DecorationSet>({
      create: decorationState,
      update(previous, tr) {
        if (noteComposing(tr.state)) return tr.docChanged ? previous.map(tr.changes) : previous
        if (tr.docChanged || tr.selection || tr.annotation(exactNoteSource) ||
          notePresentationChanged(tr.startState, tr.state) || tr.effects.some(effect => effect.is(refreshWidgets))) {
          return decorationState(tr.state)
        }
        return previous
      },
      provide: field => EditorView.decorations.from(field),
    })

    const filterInput = EditorState.transactionFilter.of(tr => {
      const controlled = tr.annotation(exactNoteSource)
      if (!tr.docChanged && !controlled) return tr
      if (controlled?.kind !== 'sync' && isBlocked()) return []
      if (!latest.current.singleLine || controlled?.kind === 'sync' || tr.newDoc.lines <= 1) return tr
      const clean = tr.newDoc.toString().replaceAll('\n', ' ')
      const head = Math.min(clean.length, tr.newSelection.main.head)
      return [tr.startState.update({
        changes: { from: 0, to: tr.startState.doc.length, insert: clean },
        selection: { anchor: head },
        userEvent: tr.annotation(Transaction.userEvent),
      })]
    })

    const view = new EditorView({
      parent: root.current,
      state: EditorState.create({
        doc: new NoteEditorSource(props.value).text,
        extensions: [
          noteSourceField.init(() => new NoteEditorSource(props.value)),
          notePresentation,
          widgets,
          filterInput,
          markdown({ base: markdownLanguage, addKeymap: false, completeHTMLTags: false, pasteURLAsLink: false }),
          noteFormatExtension(
            state => formulaSpansFor(state.field(noteSourceField)).map(span => ({ from: span.from, to: span.to })),
            { inlineOnly: true },
          ),
          EditorView.lineWrapping,
          placeholderCompartment.of(placeholder(props.placeholder)),
          compartment.of(readOnlyExtensions(props.disabled)),
          EditorView.contentAttributes.of({
            'aria-label': props.ariaLabel,
            'aria-multiline': props.singleLine ? 'false' : 'true',
          }),
          keymap.of([
            ...(props.singleLine ? [{
              key: 'Enter',
              run: (editor: EditorView) => {
                if (!composing(editor)) {
                  editor.contentDOM.blur()
                  latest.current.onSubmit?.()
                }
                return true
              },
            }] : []),
            { key: 'Mod-z', run: editor => traverse(editor, false), preventDefault: true },
            { key: 'Mod-y', run: editor => traverse(editor, true), preventDefault: true },
            { key: 'Mod-Shift-z', run: editor => traverse(editor, true), preventDefault: true },
            ...defaultKeymap,
          ]),
          EditorView.domEventHandlers({
            beforeinput(event, editor) {
              if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
                return traverse(editor, event.inputType === 'historyRedo')
              }
              return false
            },
            compositionstart(_event, editor) {
              if (!compositionStart) compositionStart = cursorState(editor.state)
              clearTimeout(endCompositionTimer)
              latest.current.session.composition(true)
              editor.dispatch({ effects: setNoteComposition.of(true) })
              return false
            },
            compositionend(_event, editor) {
              clearTimeout(endCompositionTimer)
              endCompositionTimer = setTimeout(() => {
                if (mountedView.current !== editor) return
                const after = cursorState(editor.state)
                if (compositionStart) history.record(compositionStart, after, 'composition')
                compositionStart = undefined
                editor.dispatch({ effects: setNoteComposition.of(false) })
                latest.current.session.composition(false)
              }, 0)
              return false
            },
          }),
          EditorView.updateListener.of(update => {
            for (const tr of update.transactions) {
              const before = cursorState(tr.startState), after = cursorState(tr.state)
              if (before.markdown === after.markdown) continue
              const controlled = tr.annotation(exactNoteSource)?.kind
              if (controlled === 'sync') { history.clear(); continue }
              const inComposition = noteComposing(tr.state)
              const type = tr.annotation(Transaction.userEvent) ?? 'input'
              if (controlled !== 'history' && !inComposition) history.record(before, after, type)
              latest.current.onChange(after.markdown, inComposition)
            }
          }),
        ],
      }),
    })
    mountedView.current = view
    return () => {
      clearTimeout(endCompositionTimer)
      if (compositionStart) props.session.composition(false)
      mountedView.current = undefined
      view.destroy()
    }
  }, [props.session, props.nodeId])

  useLayoutEffect(() => {
    const view = mountedView.current
    if (!view) return
    if (view.state.readOnly !== props.disabled) {
      view.dispatch({ effects: [compartment.reconfigure(readOnlyExtensions(props.disabled)), refreshWidgets.of(null)] })
    }
  }, [props.disabled, compartment])

  useLayoutEffect(() => {
    mountedView.current?.dispatch({ effects: placeholderCompartment.reconfigure(placeholder(props.placeholder)) })
  }, [props.placeholder, placeholderCompartment])

  useLayoutEffect(() => {
    const view = mountedView.current
    if (view && view.state.field(noteSourceField).markdown !== props.value && !noteComposing(view.state)) {
      publishExactNoteSource(view, new NoteEditorSource(props.value), 'sync')
    }
  }, [props.value, props.nodeId, props.session])

  return (
    <div
      className={`${props.className} note-live-editor note-live-field${props.disabled ? ' note-live-readonly' : ''}`}
      ref={root}
    />
  )
}
