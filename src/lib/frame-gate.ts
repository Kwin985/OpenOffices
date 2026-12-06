// v0.272：把高频 pointermove 合并到一帧一次。
//
// 标注拖动每个 pointermove 都 setAnnos 会让 React 按事件频率重渲染（高刷鼠标/高回报率
// 触控板可远高于 60Hz）。本工具只保留最后一次位置，每帧最多交一次；抬手前必须 flush，
// 否则最后一小段位移会丢。依赖注入 request/cancel，便于用假调度器做守卫测试。

export interface FrameGate<T> {
  /** 记下最新值；本帧已有排期时不重复排。 */
  push(value: T): void
  /** 立刻提交待处理值（没有则什么都不做），并取消已排的帧。 */
  flush(): void
  /** 丢弃待处理值并取消排期。 */
  cancel(): void
  /** 是否有尚未提交的值。 */
  pending(): boolean
}

export interface FrameGateOptions {
  request?: (cb: () => void) => number
  cancel?: (id: number) => void
}

export function createFrameGate<T>(
  apply: (value: T) => void,
  opts: FrameGateOptions = {},
): FrameGate<T> {
  const request = opts.request ?? ((cb: () => void) => requestAnimationFrame(cb))
  const cancel = opts.cancel ?? ((id: number) => cancelAnimationFrame(id))
  let frame = 0
  let has = false
  let latest!: T

  const run = () => {
    frame = 0
    if (!has) return
    has = false
    apply(latest)
  }

  return {
    push(value) {
      latest = value
      has = true
      if (!frame) frame = request(run)
    },
    flush() {
      if (frame) {
        cancel(frame)
        frame = 0
      }
      run()
    },
    cancel() {
      if (frame) {
        cancel(frame)
        frame = 0
      }
      has = false
    },
    pending() {
      return has
    },
  }
}
