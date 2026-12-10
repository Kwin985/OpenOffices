/** 扩展名与路径展示：只依赖字符串，不碰 Tauri 文件 API。
 *  首页、打开文件、四个编辑器都从这里取，避免把整个 fs.ts 拉进入口。 */
import type { DocKind } from '../store'

const SHEET_EXTS = ['xlsx', 'xls', 'ods', 'csv']
const DOC_EXTS = ['docx', 'odoc', 'odt']
const PPT_EXTS = ['pptx', 'ppt', 'opd']
const PDF_EXTS = ['pdf']

export function kindOfPath(path: string): DocKind | undefined {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if (SHEET_EXTS.includes(ext)) return 'sheet'
  if (DOC_EXTS.includes(ext)) return 'doc'
  if (PPT_EXTS.includes(ext)) return 'ppt'
  if (PDF_EXTS.includes(ext)) return 'pdf'
  return undefined
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}
