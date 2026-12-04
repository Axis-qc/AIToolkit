/**
 * 标签分级显示与屏幕矩形避让。
 *
 * 三维里标签不能再用世界坐标算：节点位置经相机投影后才是屏幕位置，
 * 遮挡关系也由相机决定。因此本模块只接受「已经是屏幕坐标」的候选，
 * 负责两件事——分级取预算、矩形避让。
 *
 * 分三级：
 *   强制级  选中/悬停节点及其一跳邻居，无条件参与且不被预算砍掉
 *   普通级  受预算限制，按优先级（重要度、到相机距离）依次占位
 *
 * 每帧重建占用网格，避免候选间两两比较。
 */

/** 待放置的标签请求，坐标已折算到屏幕空间。 */
export interface LabelRequest {
  /** 调用方用于回查对应节点或边的稳定标识。 */
  key: number
  /** 屏幕上的锚点（节点中心）。 */
  x: number
  y: number
  /** 节点在屏幕上的半径，用于让文字避开圆点本身。 */
  radius: number
  /** 文字宽度与高度（屏幕像素）。 */
  width: number
  height: number
  text: string
  /** 越小越优先占位。 */
  priority: number
  /** 强制放置：两个方向都冲突时仍然绘制。 */
  forced: boolean
  /** 节点标签还是边标签，绘制样式不同。 */
  kind: 'node' | 'edge'
}

export interface PlacedLabel {
  key: number
  /** 文字左边界（side 为 1）或右边界（side 为 -1）。 */
  x: number
  y: number
  /** 绘制方向：右或左，用于减少同侧拥堵。 */
  side: 1 | -1
  text: string
  kind: 'node' | 'edge'
}

/** 屏幕空间矩形，避让全部在屏幕坐标下判定。 */
interface ScreenRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** 网格单元边长（屏幕像素），用于加速重叠查询。 */
const CELL = 64

class RectGrid {
  private cells = new Map<number, ScreenRect[]>()

  private key(cx: number, cy: number): number {
    // 坐标已限制在合理范围，用位移打包成单一整数键。
    return ((cx + 4096) << 13) ^ (cy + 4096)
  }

  insert(rect: ScreenRect): void {
    const cx0 = Math.floor(rect.x0 / CELL)
    const cy0 = Math.floor(rect.y0 / CELL)
    const cx1 = Math.floor(rect.x1 / CELL)
    const cy1 = Math.floor(rect.y1 / CELL)
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = this.key(cx, cy)
        let bucket = this.cells.get(key)
        if (bucket === undefined) {
          bucket = []
          this.cells.set(key, bucket)
        }
        bucket.push(rect)
      }
    }
  }

  intersects(rect: ScreenRect): boolean {
    const cx0 = Math.floor(rect.x0 / CELL)
    const cy0 = Math.floor(rect.y0 / CELL)
    const cx1 = Math.floor(rect.x1 / CELL)
    const cy1 = Math.floor(rect.y1 / CELL)
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const bucket = this.cells.get(this.key(cx, cy))
        if (bucket === undefined) continue
        for (const other of bucket) {
          if (
            rect.x0 < other.x1 && rect.x1 > other.x0 &&
            rect.y0 < other.y1 && rect.y1 > other.y0
          ) {
            return true
          }
        }
      }
    }
    return false
  }
}

/**
 * 计算本帧应绘制的标签。返回按优先级排定的结果，调用方直接绘制即可。
 * budget 为普通级（非强制）标签的条数上限，由调用方按缩放档位决定。
 */
export function placeLabels(
  requests: LabelRequest[],
  viewWidth: number,
  viewHeight: number,
  budget: number,
): PlacedLabel[] {
  const forced = requests.filter(r => r.forced)
  const normal = requests.filter(r => !r.forced)

  // 普通级按优先级取前 budget 条；同级按屏幕位置排序，保证不闪。
  normal.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.y !== b.y) return a.y - b.y
    return a.x - b.x
  })
  const selected = normal.slice(0, Math.max(0, budget))

  // 强制级内部同样按优先级排，重要者优先占位。
  forced.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.y !== b.y) return a.y - b.y
    return a.x - b.x
  })

  const grid = new RectGrid()
  const placed: PlacedLabel[] = []

  function rectFor(request: LabelRequest, side: 1 | -1): ScreenRect {
    const left = side === 1
      ? request.x + request.radius + 5
      : request.x - request.radius - 5 - request.width
    return {
      x0: left,
      y0: request.y - request.height / 2,
      x1: left + request.width,
      y1: request.y + request.height / 2,
    }
  }

  function insideView(rect: ScreenRect): boolean {
    if (rect.x1 < 0 || rect.x0 > viewWidth) return false
    if (rect.y1 < 0 || rect.y0 > viewHeight) return false
    return true
  }

  /**
   * 尝试放置。优先默认方向（按屏幕左右侧选），被占则翻到另一侧；
   * 仍被占则放弃，除非是强制级。
   */
  function tryPlace(request: LabelRequest): void {
    const primarySide: 1 | -1 = request.x > viewWidth * 0.62 ? -1 : 1
    const primary = rectFor(request, primarySide)
    if (insideView(primary) && !grid.intersects(primary)) {
      grid.insert(primary)
      placed.push({
        key: request.key, x: primary.x0, y: request.y,
        side: primarySide, text: request.text, kind: request.kind,
      })
      return
    }

    const flipSide: 1 | -1 = primarySide === 1 ? -1 : 1
    const secondary = rectFor(request, flipSide)
    if (insideView(secondary) && !grid.intersects(secondary)) {
      grid.insert(secondary)
      placed.push({
        key: request.key, x: secondary.x0, y: request.y,
        side: flipSide, text: request.text, kind: request.kind,
      })
      return
    }

    if (request.forced) {
      const chosen = insideView(primary) ? primary : secondary
      grid.insert(chosen)
      placed.push({
        key: request.key, x: chosen.x0, y: request.y,
        side: chosen === primary ? primarySide : flipSide,
        text: request.text, kind: request.kind,
      })
    }
  }

  for (const request of forced) tryPlace(request)
  for (const request of selected) tryPlace(request)

  return placed
}
