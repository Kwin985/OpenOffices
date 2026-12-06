// v0.281 PDF 页壳缓存微基准。
//
// 场景：2300 页、全是空页（没有标注/表单/草稿），连续跨 100 页。
// 旧接线每个 curPage 都把 2300 个 div+canvas+textlayer 重新建成 React 元素；
// 新接线第一帧建 2300 个 memo 页壳，之后每帧只建 2300 个轻量组件元素，
// 页壳 props 不变时 React.memo 跳过子树。
// 只量宿主页壳元素构建与 memo props 比较，不含 PDF 位图渲染、布局与 FPS。

import { createElement, memo } from 'react'

const PAGES = 2300
const CHANGES = 100

const PageShell = memo(function PageShell({ n, width, height, tool }) {
  return createElement(
    'div',
    {
      key: n,
      'data-page': n,
      className: `pdf-page${tool === 'anno' ? ' anno-mode' : ''}`,
      style: { width, height },
    },
    createElement('canvas', { className: 'pdf-canvas' }),
    createElement('div', { className: 'pdf-textlayer' }),
  )
})

const propsOf = (n) => ({
  key: n,
  n,
  width: 595,
  height: 842,
  tool: 'text',
  onTextPick: null,
  children: null,
})

function sameShell(a, b) {
  return (
    a.n === b.n &&
    a.width === b.width &&
    a.height === b.height &&
    a.tool === b.tool &&
    a.onTextPick === b.onTextPick &&
    a.children === b.children
  )
}

function oldPath() {
  let host = 0
  for (let frame = 0; frame < CHANGES; frame++) {
    for (let n = 1; n <= PAGES; n++) {
      createElement(
        'div',
        {
          key: n,
          'data-page': n,
          className: 'pdf-page',
          style: { width: 595, height: 842 },
        },
        createElement('canvas', { className: 'pdf-canvas' }),
        createElement('div', { className: 'pdf-textlayer' }),
      )
      host += 3
    }
  }
  return host
}

function newPath() {
  // 第一帧：2300 个 memo 页壳各展开一次（div + canvas + textlayer）
  let host = PAGES * 3
  let wrappers = PAGES
  const prev = new Array(PAGES + 1)
  for (let n = 1; n <= PAGES; n++) {
    const p = propsOf(n)
    prev[n] = p
    createElement(PageShell, p)
  }
  // 之后每帧：父组件仍会建 2300 个组件元素，但 props 相同，memo 跳过子树
  for (let frame = 1; frame < CHANGES; frame++) {
    for (let n = 1; n <= PAGES; n++) {
      const p = propsOf(n)
      createElement(PageShell, p)
      wrappers++
      if (!sameShell(prev[n], p)) {
        prev[n] = p
        host += 3
      }
    }
  }
  return { host, wrappers }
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

const oldHost = oldPath()
const nw = newPath()
const oldMs = time(oldPath)
const newMs = time(newPath)
const reduction = ((oldMs - newMs) / oldMs) * 100

console.log(`文档：${PAGES} 页空页；跨页 ${CHANGES} 次`)
console.log(`旧接线：宿主页壳元素 ${oldHost.toLocaleString('en-US')} 个`)
console.log(`新接线：宿主页壳元素 ${nw.host.toLocaleString('en-US')} 个（首帧）+ 组件元素 ${nw.wrappers.toLocaleString('en-US')} 个`)
console.log(`页壳构建：旧 ${oldMs.toFixed(1)} ms / 新 ${newMs.toFixed(1)} ms（${reduction.toFixed(1)}%）`)
console.log('说明：只量宿主页壳元素构建与 memo props 比较；不含 React reconciliation、PDF 位图、布局与 FPS。')
