// v0.261：编辑历史栈（Impress 撤销/重做）。
//
// 纯逻辑，不碰 React / DOM / 产品模型，Node 侧可直接钉。三个取舍写在明面上：
//
// ① **存「上一份状态的引用」而不存深拷贝**。PptEditor 的 edit() 有一条写手纪律：
//    每次编辑都换引用（deck / slides / slide / shapes / master 逐层换新对象），
//    旧 deck 天然是一份不可变快照；图片是字符串，跨快照共享同一份字节。
//    代价是这条纪律一旦被破坏（原地改嵌套数组），历史快照会被一起改脏——
//    守卫测试因此专门钉「edit 只换引用、不原地 push/splice 旧数组」。
//
// ② **连续输入合并**。标题、备注、表格格、图表 CSV、拖动、取色这些通道一次操作
//    会打几十次 edit；同一枚 key 在 coalesceMs 内只留第一枚快照，撤销一次回到
//    整段输入之前。撤销/重做之后 lastKey 清空，下一次编辑一定新开一步。
//
// ③ **undo/redo 用「当前状态」入栈**，不在栈里存「撤销后的状态」——否则用户
//    在撤销之后接着编辑，两条时间线会交叉。分支语义照标准：撤销后再编辑，redo 清空。

export interface UndoStackOptions {
  /** 历史深度上限（步数，不是字节）；超出时丢最旧的一枚 */
  limit?: number
  /** 同 key 连续编辑的合并窗口（毫秒） */
  coalesceMs?: number
  /** 时钟注入口，只为夹具能把窗口拨快拨慢 */
  now?: () => number
}

export interface UndoDepth {
  undo: number
  redo: number
}

export interface UndoStack<T> {
  /**
   * 记一枚「编辑前」的快照。返回是否真的压栈了（false = 被合并窗口吃掉了）。
   * key 缺省表示这一步不参与合并（离散动作：加页/删页/切换属性）。
   */
  record(prev: T, key?: string): boolean
  /** 撤销：把 current 压进 redo 栈，返回上一份快照；没得撤时返回 undefined */
  undo(current: T): T | undefined
  /** 重做：把 current 压回 undo 栈，返回下一份快照；没得重做时返回 undefined */
  redo(current: T): T | undefined
  canUndo(): boolean
  canRedo(): boolean
  clear(): void
  depth(): UndoDepth
}

interface Snapshot<T> {
  state: T
  at: number
}

export function createUndoStack<T>(opts: UndoStackOptions = {}): UndoStack<T> {
  const limit = Math.max(1, Math.floor(opts.limit ?? 50))
  const coalesceMs = Math.max(0, opts.coalesceMs ?? 700)
  const now = opts.now ?? (() => Date.now())

  const undos: Snapshot<T>[] = []
  const redos: T[] = []
  let lastKey: string | undefined
  let lastAt = Number.NEGATIVE_INFINITY

  return {
    record(prev, key) {
      const at = now()
      // 同 key + 窗口内 ⇒ 吃掉这一枚（保留 burst 开始前那枚快照）。
      // 时钟往回调（at < lastAt）一律不合并：宁可多一步，也不能把两步缝成一步。
      if (key && key === lastKey && at >= lastAt && at - lastAt <= coalesceMs) {
        lastAt = at
        return false
      }
      undos.push({ state: prev, at })
      if (undos.length > limit) undos.shift()
      // 撤销之后又编辑 ⇒ 旧的重做时间线作废（标准分支语义）
      redos.length = 0
      lastKey = key
      lastAt = at
      return true
    },

    undo(current) {
      const top = undos.pop()
      if (!top) return undefined
      redos.push(current)
      // 撤销本身打断合并：下一次编辑必须新开一步
      lastKey = undefined
      lastAt = Number.NEGATIVE_INFINITY
      return top.state
    },

    redo(current) {
      if (!redos.length) return undefined
      const next = redos.pop() as T
      undos.push({ state: current, at: now() })
      if (undos.length > limit) undos.shift()
      lastKey = undefined
      lastAt = Number.NEGATIVE_INFINITY
      return next
    },

    canUndo: () => undos.length > 0,
    canRedo: () => redos.length > 0,

    clear() {
      undos.length = 0
      redos.length = 0
      lastKey = undefined
      lastAt = Number.NEGATIVE_INFINITY
    },

    depth: () => ({ undo: undos.length, redo: redos.length }),
  }
}
