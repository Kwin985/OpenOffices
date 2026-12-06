// Writer 字数统计（v0.268）。
//
// 状态栏只显示「字数 / 字符」两枚数；用户选中一段想核对字数时没有入口。这里把
// 统计口径收成纯函数，面板与状态栏共用同一套算法：
//   · 字数：与 Tiptap CharacterCount 一致——按空白切分；中文连续文本按一段计
//   · 字符：textBetween 的可见字符（块间不额外插分隔符，与扩展同口径）
//   · 非空白字符：去掉所有空白后的字符数
//   · 汉字：CJK 统一表意文字（含扩展 A）
//   · 段落/文本块：ProseMirror 里的 isTextblock 节点数（段落、标题、表格单元格等）
//
// 纯函数不碰 editor 实例；组件只把 doc 与选区传进来。

import type { Node as PMNode } from '@tiptap/pm/model'

export interface TextStats {
  /** 按空白切分的词数（与 CharacterCount 的 words() 同口径） */
  words: number
  /** 字符数（可见文字，块间不额外插分隔符，与 CharacterCount 的 characters() 同口径） */
  chars: number
  /** 去掉所有空白后的字符数 */
  nonSpace: number
  /** 汉字数（CJK 统一表意文字，含扩展 A） */
  cjk: number
  /** 段落/文本块数；rangeStats 不填（为 0） */
  blocks: number
}

const EMPTY: TextStats = { words: 0, chars: 0, nonSpace: 0, cjk: 0, blocks: 0 }

/** 字数口径与 Tiptap CharacterCount 一致：按空格切分、丢空串。 */
export function wordCount(text: string): number {
  return text.split(' ').filter((w) => w !== '').length
}

/** 汉字数：只数 CJK 统一表意文字，标点/假名/西文不算。 */
export function cjkCount(text: string): number {
  return (text.match(/[\u3400-\u9fff]/g) ?? []).length
}

/** 文本级统计（不含 blocks）。 */
export function textStats(text: string): TextStats {
  return {
    words: wordCount(text),
    chars: text.length,
    nonSpace: text.replace(/\s/g, '').length,
    cjk: cjkCount(text),
    blocks: 0,
  }
}

/** 全文统计：字数/字符走 CharacterCount 同一组 textBetween 参数，blocks 数 isTextblock。 */
export function fullDocStats(doc: PMNode): TextStats {
  const size = doc.content.size
  const wordText = doc.textBetween(0, size, ' ', ' ')
  const charText = doc.textBetween(0, size, undefined, ' ')
  let blocks = 0
  doc.descendants((node) => {
    if (node.isTextblock) blocks += 1
  })
  return {
    words: wordCount(wordText),
    chars: charText.length,
    nonSpace: charText.replace(/\s/g, '').length,
    cjk: cjkCount(charText),
    blocks,
  }
}

/** 选区统计：空选区给全 0；字符口径与全文一致（可见文字，不加块间分隔符）。 */
export function rangeStats(doc: PMNode, from: number, to: number): TextStats {
  if (!(to > from)) return { ...EMPTY }
  const wordText = doc.textBetween(from, to, ' ', ' ')
  const charText = doc.textBetween(from, to, undefined, ' ')
  return {
    words: wordCount(wordText),
    chars: charText.length,
    nonSpace: charText.replace(/\s/g, '').length,
    cjk: cjkCount(charText),
    blocks: 0,
  }
}
