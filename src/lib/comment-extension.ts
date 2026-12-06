import { Mark, mergeAttributes, type Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'

// 批注锚点标记：cid 关联 DocMeta.comments 里的批注条目，docx 往返用 span[data-oo-comment] 承载
export const Comment = Mark.create({
  name: 'comment',
  addAttributes() {
    return {
      cid: {
        default: 0,
        parseHTML: (el) => Number(el.getAttribute('data-oo-comment') ?? 0),
        renderHTML: (attrs) => ({ 'data-oo-comment': attrs.cid }),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'span[data-oo-comment]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes), 0]
  },
})

export function addCommentMark(editor: Editor, cid: number): boolean {
  if (editor.state.selection.empty) return false
  return editor.chain().setMark('comment', { cid }).run()
}

export function removeCommentMark(editor: Editor, cid: number): boolean {
  const mark = editor.state.schema.marks.comment?.create({ cid })
  if (!mark) return false
  const tr = editor.state.tr
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.marks.some((m) => m.type.name === 'comment' && Number(m.attrs.cid) === cid)) {
      tr.removeMark(pos, pos + node.nodeSize, mark)
    }
  })
  if (!tr.docChanged) return false
  editor.view.dispatch(tr)
  return true
}

export interface CommentAnchor {
  pos: number
  end: number
  text: string
}

export function findCommentAnchor(editor: Editor, cid: number): CommentAnchor | null {
  let found: CommentAnchor | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found) return false
    if (node.isText && node.marks.some((m) => m.type.name === 'comment' && Number(m.attrs.cid) === cid)) {
      found = { pos, end: pos + node.nodeSize, text: node.text ?? '' }
      return false
    }
    return true
  })
  return found
}

/**
 * v0.279：一次遍历收齐所有批注的首个锚点。
 *
 * 侧栏排序此前在每个比较器里调 findCommentAnchor，每条批注再查一次；N 条批注
 * 每次重渲染要扫 O(N log N) 遍全文。这里只扫一遍：同一 cid 只记第一个文字节点，
 * 与 findCommentAnchor 的「找到即停」口径一致。
 */
export function commentAnchorsIn(doc: PMNode): Map<number, CommentAnchor> {
  const anchors = new Map<number, CommentAnchor>()
  doc.descendants((node, pos) => {
    if (!node.isText) return
    for (const m of node.marks) {
      if (m.type.name !== 'comment') continue
      const cid = Number(m.attrs.cid)
      if (!Number.isFinite(cid) || anchors.has(cid)) continue
      anchors.set(cid, { pos, end: pos + node.nodeSize, text: node.text ?? '' })
    }
  })
  return anchors
}

/**
 * 按锚点位置稳定排序；找不到锚点的批注（原文已删除）排在最后，彼此保持原顺序。
 * 比较器只读预扫好的 Map，不再碰全文。
 */
export function orderCommentsByAnchor<T extends { id: number }>(
  comments: readonly T[],
  anchors: ReadonlyMap<number, { pos: number }>,
): T[] {
  const at = (id: number) => anchors.get(id)?.pos ?? Number.MAX_SAFE_INTEGER
  return [...comments].sort((a, b) => at(a.id) - at(b.id))
}

export function usedCommentCids(editor: Editor): Set<number> {
  const used = new Set<number>()
  editor.state.doc.descendants((node) => {
    for (const m of node.marks) {
      if (m.type.name === 'comment') used.add(Number(m.attrs.cid))
    }
  })
  return used
}
