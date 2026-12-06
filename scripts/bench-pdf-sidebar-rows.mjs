// v0.280 PDF 侧栏行缓存微基准。
//
// 场景：2300 页，缩略图与页列表都开着过一遍，连续跨 100 页（curPage 变化）。
// 旧 JSX 每次变化都重建两份 2300 行元素；新接线只在页数/尺寸/选中集变化时建行，
// 换页只改旧/新各两枚 active class。
// 只量行元素构建与 class 更新，不含 React reconciliation、布局与 FPS。

import { createElement } from 'react'

const PAGES = 2300
const CHANGES = 100

const dims = { w: 595, h: 842 }

function pageRow(n, active, selected) {
  return createElement(
    'div',
    {
      key: n,
      'data-page-row': n,
      className: `pdf-page-row${active ? ' active' : ''}${selected ? ' sel' : ''}`,
    },
    createElement('input', { type: 'checkbox', checked: selected, readOnly: true }),
    createElement('button', { className: 'pdf-page-jump', title: '滚到此页' }, `第 ${n} 页`),
    createElement('span', { className: 'pdf-page-dim' }, `${dims.w}×${dims.h}`),
  )
}

function thumbRow(n, active) {
  return createElement(
    'div',
    {
      key: n,
      'data-thumb': n,
      className: `pdf-thumb${active ? ' active' : ''}`,
      style: { height: Math.floor((120 * dims.h) / dims.w) },
    },
    createElement('canvas'),
    createElement('span', { className: 'pdf-thumb-no' }, n),
  )
}

function buildRows(active) {
  const pages = []
  const thumbs = []
  for (let n = 1; n <= PAGES; n++) {
    pages.push(pageRow(n, n === active, false))
    thumbs.push(thumbRow(n, n === active))
  }
  return { pages, thumbs }
}

function oldPath() {
  let rows = 0
  for (let i = 0; i < CHANGES; i++) {
    const built = buildRows(i + 1)
    rows += built.pages.length + built.thumbs.length
  }
  return rows
}

function newPath() {
  const built = buildRows(1)
  const pageClass = new Array(PAGES).fill('pdf-page-row')
  const thumbClass = new Array(PAGES).fill('pdf-thumb')
  pageClass[0] = 'pdf-page-row active'
  thumbClass[0] = 'pdf-thumb active'
  let rows = built.pages.length + built.thumbs.length
  let classes = 0
  for (let i = 0; i < CHANGES; i++) {
    const prev = i
    const next = i + 1
    if (prev < PAGES) {
      pageClass[prev] = 'pdf-page-row'
      thumbClass[prev] = 'pdf-thumb'
      classes += 2
    }
    if (next < PAGES) {
      pageClass[next] = 'pdf-page-row active'
      thumbClass[next] = 'pdf-thumb active'
      classes += 2
    }
  }
  return { rows, classes }
}

function median(xs) {
  const a = [...xs].sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}

function time(fn, rounds = 5) {
  for (let i = 0; i < 2; i++) fn()
  return median(Array.from({ length: rounds }, () => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }))
}

const oldRows = oldPath()
const newResult = newPath()
const oldMs = time(oldPath)
const newMs = time(newPath)
const reduction = ((oldMs - newMs) / oldMs) * 100

console.log(`文档：${PAGES} 页；侧栏缩略图 + 页列表；跨页 ${CHANGES} 次`)
console.log(`旧接线：建行 ${oldRows.toLocaleString('en-US')} 个（${(oldRows / 1000).toFixed(0)}k）`)
console.log(`新接线：建行 ${newResult.rows.toLocaleString('en-US')} 个 + class 更新 ${newResult.classes} 次`)
console.log(`行元素构建：旧 ${oldMs.toFixed(1)} ms / 新 ${newMs.toFixed(1)} ms（${reduction.toFixed(1)}%）`)
console.log('说明：只量行元素构建与两枚 class 更新；不含 React reconciliation、布局与 FPS。')
