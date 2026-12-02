import { Annotation, StateField, type ChangeSet, type EditorSelection, type EditorState, type Transaction } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { noteVisuals } from '../shared/note-markdown.ts'
import { hasVisualFence } from '../shared/visual-fence.ts'

const newline = /\r\n|\r|\n/
export const normalizeMarkdown = (source: string) => source.replace(/\r\n?/g, '\n')
export type ControlledNoteChange = { source: NoteEditorSource; kind: 'sync' | 'history' | 'plot' | 'image' }
export const exactNoteSource = Annotation.define<ControlledNoteChange>()
const sourceCache = new WeakMap<Transaction, NoteEditorSource>()

export function noteSourceAfter(transaction: Transaction): NoteEditorSource {
  const controlled = transaction.annotation(exactNoteSource)
  if (controlled) return controlled.source
  let source = sourceCache.get(transaction)
  if (!source) {
    source = new NoteEditorSource(transaction.startState.field(noteSourceField).apply(transaction.changes))
    sourceCache.set(transaction, source)
  }
  return source
}

export const noteSourceField: StateField<NoteEditorSource> = StateField.define({
  create: state => new NoteEditorSource(state.doc.toString()),
  update: (source, transaction) => transaction.docChanged || transaction.annotation(exactNoteSource) ? noteSourceAfter(transaction) : source,
})

export function publishExactNoteSource(
  view: EditorView,
  source: NoteEditorSource,
  kind: ControlledNoteChange['kind'],
  selection?: EditorState['selection'],
) {
  const current = view.state.field(noteSourceField)
  view.dispatch({
    changes: replaceNoteDocument(current.text, source.text),
    selection,
    annotations: exactNoteSource.of({ source, kind }),
    userEvent: kind === 'history' ? 'input.history' : 'input.' + kind,
    scrollIntoView: kind === 'history',
  })
}

function countAtOrBefore(sorted: readonly number[], offset: number) {
  let low = 0, high = sorted.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (sorted[middle] <= offset) low = middle + 1
    else high = middle
  }
  return low
}

/** CodeMirror uses one character per logical line ending. Keep exact source at the persistence boundary. */
export class NoteEditorSource {
  readonly text: string
  private readonly endings: number[] = []
  private readonly logicalEndings: number[] = []
  private readonly insertedEol: string

  constructor(readonly markdown: string) {
    this.text = normalizeMarkdown(markdown)
    this.insertedEol = newline.exec(markdown)?.[0] ?? '\n'
    for (const match of markdown.matchAll(/\r\n/g)) {
      this.logicalEndings.push(match.index + 1 - this.endings.length)
      this.endings.push(match.index + 2)
    }
  }

  originalAt(offset: number) {
    return offset + countAtOrBefore(this.logicalEndings, offset)
  }

  editorAt(offset: number) {
    if (offset < 0 || offset > this.markdown.length) return
    if (this.markdown[offset - 1] === '\r' && this.markdown[offset] === '\n') return
    return offset - countAtOrBefore(this.endings, offset)
  }

  referenceAt(offset: number) {
    if (offset < 0 || offset > this.text.length) return
    const at = this.originalAt(offset)
    if (/[\uD800-\uDBFF]/.test(this.markdown[at - 1] ?? '') &&
        /[\uDC00-\uDFFF]/.test(this.markdown[at] ?? '')) return
    return at
  }

  apply(changes: ChangeSet) {
    let previous = 0
    const pieces: string[] = []
    const append = (part: string) => {
      if (!part) return
      // A splice may put a lone CR and LF next to one another. Keep both logical breaks.
      if (pieces.at(-1)?.endsWith('\r') && part.startsWith('\n')) pieces.push('\n')
      pieces.push(part)
    }
    changes.iterChanges((from, to, _fromNew, _toNew, inserted) => {
      append(this.markdown.slice(previous, this.originalAt(from)))
      append(inserted.sliceString(0, inserted.length, this.insertedEol))
      previous = this.originalAt(to)
    })
    append(this.markdown.slice(previous))
    return pieces.join('')
  }
}

/** A targeted CodeMirror change retains unaffected line and widget identities on history and host updates. */
export function replaceNoteDocument(oldText: string, newText: string) {
  let from = 0
  const length = Math.min(oldText.length, newText.length)
  while (from < length && oldText[from] === newText[from]) from++
  if (from === oldText.length && from === newText.length) return []
  let oldEnd = oldText.length, newEnd = newText.length
  while (oldEnd > from && newEnd > from && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  return { from, to: oldEnd, insert: newText.slice(from, newEnd) }
}

export function copyEditorSelection(source: NoteEditorSource, state: EditorState) {
  const visuals = hasVisualFence(source.markdown) ? noteVisuals(source.markdown) : []
  const ranged = state.selection.ranges.filter(range => !range.empty)
  const ranges = ranged.length ? ranged : state.selection.ranges.map(range => state.doc.lineAt(range.from))
  return ranges.map(range => {
    const start = source.originalAt(range.from), end = source.originalAt(range.to)
    let from = start, text = ''
    for (const visual of visuals) {
      if (visual.end <= from) continue
      if (visual.start >= end) break
      text += source.markdown.slice(from, Math.max(from, visual.start))
      from = Math.min(end, visual.end)
    }
    return text + source.markdown.slice(from, end)
  }).join('\n')
}

type BodyState = { markdown: string; selection: EditorSelection }
type BodyAction = { before: BodyState; after: BodyState; kind: string; at: number }

export class NoteEditorHistory {
  private entries: BodyAction[] = []
  private cursor = 0

  record(before: BodyState, after: BodyState, kind: string) {
    if (before.markdown === after.markdown) return
    this.entries.splice(this.cursor)
    const previous = this.entries.at(-1)
    const at = performance.now()
    if (kind === 'input.type' && previous?.kind === kind && at - previous.at < 650 &&
        previous.after.selection.eq(before.selection) && before.selection.main.empty) {
      previous.after = after
      previous.at = at
    } else {
      this.entries.push({ before, after, kind, at })
      if (this.entries.length > 30) this.entries.shift()
    }
    this.cursor = this.entries.length
  }

  travel(markdown: string, redo: boolean) {
    const entry = this.entries[redo ? this.cursor : this.cursor - 1]
    if (!entry || markdown !== (redo ? entry.before.markdown : entry.after.markdown)) return
    this.cursor += redo ? 1 : -1
    return redo ? entry.after : entry.before
  }

  clear() {
    this.entries = []
    this.cursor = 0
  }
}
