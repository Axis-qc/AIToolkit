/**
 * 自研三维力导向布局内核。
 *
 * 面向本项目实测规模调参：3359 个实体、4457 条边、最大度数 266、度数中位数 1。
 * 布局目标不是层级排布，而是关系网——同类实体自然聚成团，
 * 连通分量彼此分开，孤立节点被推到外围。
 *
 * 三类力：
 *   斥力    Barnes-Hut 八叉树近似，按度数衰减，避免枢纽把邻居推得过远
 *   弹簧力  沿边把相连节点拉近，强度随两端度数衰减
 *   向心力  按度数反向加权把游离节点收拢，孤立节点权重最低故飘在外围
 *
 * 维度从二维扩到三维后，力参数沿用二维实测值：斥力与弹簧的作用形式与维度无关，
 * 只是多一个 z 分量。三维空间体积更大，同参数下节点自然分得更开。
 *
 * 内核不做任何绘制，只维护坐标与速度；渲染由 scene3d 负责。
 */

import { applyRepulsion3D, type OctBody } from './octree'

/** 传入内核的实体输入。 */
export interface SimInputNode {
  id: string
  /** 连边数量，用于力参数衰减与向心权重。 */
  degree: number
  /** 重要度。 */
  importance: number
  /** 是否固定根节点。 */
  isRoot: boolean
}

/** 渲染层直接读取的可变布局状态。 */
export interface SimNode {
  id: string
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  degree: number
  importance: number
  isRoot: boolean
}

export interface SimLink {
  source: number
  target: number
}

export interface ForceConfig {
  /** 斥力全局系数。 */
  repulsion: number
  /** 八叉树近似阈值。 */
  theta: number
  /** 理想弹簧长度。 */
  linkDistance: number
  /** 弹簧强度系数。 */
  linkStrength: number
  /** 向心力系数。 */
  centering: number
  /** 每帧速度保留比例。 */
  velocityDecay: number
  /** 单帧最大位移，防止局部力失衡时节点瞬移。 */
  maxVelocity: number
}

/**
 * 默认参数。斥力与理想边长沿用二维版对真实图谱的实测值，
 * theta 略放宽到 0.78：三维八叉树每层多一倍子节点，单帧成本比二维高，
 * 稍激进的近似把耗时压回可接受范围，视觉上无差别。
 */
export const DEFAULT_CONFIG: ForceConfig = {
  repulsion: 3200,
  theta: 0.78,
  linkDistance: 105,
  linkStrength: 0.42,
  centering: 0.06,
  velocityDecay: 0.62,
  maxVelocity: 36,
}

/** 位置安全上限，任何异常力都不会把节点推出可绘制范围。 */
const POSITION_LIMIT = 1e6

export class ForceSimulation {
  readonly nodes: SimNode[] = []
  readonly links: SimLink[] = []

  private config: ForceConfig
  private alpha = 1
  private alphaMin = 0.002
  private alphaDecay: number
  private bodies: OctBody[] = []
  private forceX: Float64Array = new Float64Array(0)
  private forceY: Float64Array = new Float64Array(0)
  private forceZ: Float64Array = new Float64Array(0)
  private adjacency: number[][] = []

  constructor(config: Partial<ForceConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    // 约 260 帧退火到 alphaMin。
    this.alphaDecay = 1 - Math.pow(this.alphaMin, 1 / 260)
  }

  /** 当前退火温度，0 表示已完全收敛。 */
  get temperature(): number {
    return this.alpha
  }

  /**
   * 用新数据整体重建布局。
   * 同名节点若已在上一轮存在则沿用坐标，避免筛选或重载后整张图跳变。
   */
  setGraph(inputNodes: SimInputNode[], links: SimLink[], previous?: SimNode[]): void {
    const prevById = new Map<string, SimNode>()
    if (previous) for (const node of previous) prevById.set(node.id, node)

    const count = inputNodes.length

    this.nodes.length = 0
    this.links.length = 0
    this.adjacency = new Array<number[]>(count)
    this.bodies = new Array<OctBody>(count)
    this.forceX = new Float64Array(count)
    this.forceY = new Float64Array(count)
    this.forceZ = new Float64Array(count)

    /*
     * 初始位置用球面斐波那契螺旋铺开，近似均匀分布在球壳内，
     * 比随机撒点收敛更快、结果更稳定，也比平面螺旋更适合三维——
     * 平面螺旋会让所有节点起始共面，斥力方向退化成一团薄片。
     */
    for (let i = 0; i < count; i++) {
      const input = inputNodes[i]!
      this.adjacency[i] = []

      const prev = prevById.get(input.id)
      let x: number
      let y: number
      let z: number
      if (prev) {
        x = prev.x
        y = prev.y
        z = prev.z
      } else {
        // 黄金角螺旋在球面上的三维推广。
        const t = (i + 0.5) / count
        const polar = Math.acos(1 - 2 * t)
        const azimuth = i * 2.399963
        const radius = 14 * Math.cbrt(i + 1)
        const sinPolar = Math.sin(polar)
        x = sinPolar * Math.cos(azimuth) * radius
        y = sinPolar * Math.sin(azimuth) * radius
        z = Math.cos(polar) * radius
      }

      this.nodes.push({
        id: input.id,
        x,
        y,
        z,
        vx: 0,
        vy: 0,
        vz: 0,
        degree: input.degree,
        importance: input.importance,
        isRoot: input.isRoot,
      })

      this.bodies[i] = { x, y, z, charge: 1 + Math.sqrt(input.degree) * 0.5 }
    }

    // links 的 source/target 已经是 inputNodes 的下标（由调用方映射好），
    // 这里只做边界校验，不能再按 id 重新查表。
    for (const link of links) {
      const source = link.source
      const target = link.target
      if (source < 0 || target < 0) continue
      if (source >= count || target >= count) continue
      if (source === target) continue
      this.links.push({ source, target })
      this.adjacency[source]!.push(target)
      this.adjacency[target]!.push(source)
    }

    this.alpha = 1
  }

  /**
   * 推进一帧。返回 false 表示已收敛，调用方可停掉动画帧。
   */
  step(): boolean {
    const nodes = this.nodes
    const count = nodes.length
    if (count === 0) return false

    const config = this.config

    // 弹簧力的距离截断上限。必须严格大于理想边长，否则 bias 会恒为负、
    // 弹簧力整体反转成推远——筛选到少量节点时就会节点飞散、长线横穿画面。
    // 因此上限只与理想边长挂钩，绝不与节点数挂钩。
    const maxDistance = config.linkDistance * 4

    this.forceX.fill(0)
    this.forceY.fill(0)
    this.forceZ.fill(0)

    // 1) 斥力：Barnes-Hut 八叉树近似
    for (let i = 0; i < count; i++) {
      const node = nodes[i]!
      const body = this.bodies[i]!
      body.x = node.x
      body.y = node.y
      body.z = node.z
    }
    applyRepulsion3D(
      this.bodies, config.theta, config.repulsion,
      this.forceX, this.forceY, this.forceZ,
    )

    // 2) 弹簧力：只沿真实边施力，强度随两端度数衰减。
    // 符号约定：d = target - source。距离大于理想长度时把两端拉近，
    // 因此 target 沿 -d、source 沿 +d 受力。
    for (const link of this.links) {
      const source = nodes[link.source]!
      const target = nodes[link.target]!
      const dx = target.x - source.x
      const dy = target.y - source.y
      const dz = target.z - source.z
      let distance = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (distance < 1) distance = 1
      if (distance > maxDistance) distance = maxDistance

      const bias = (distance - config.linkDistance) / distance
      // 度数越高，单条边的影响力越低，避免枢纽把所有邻居硬拽到一起。
      const scale = config.linkStrength / Math.min(source.degree + 1, target.degree + 1)

      const fx = dx * bias * scale
      const fy = dy * bias * scale
      const fz = dz * bias * scale
      this.forceX[link.target] = this.forceX[link.target]! - fx
      this.forceY[link.target] = this.forceY[link.target]! - fy
      this.forceZ[link.target] = this.forceZ[link.target]! - fz
      this.forceX[link.source] = this.forceX[link.source]! + fx
      this.forceY[link.source] = this.forceY[link.source]! + fy
      this.forceZ[link.source] = this.forceZ[link.source]! + fz
    }

    // 3) 向心力：度数越高权重越大，枢纽锚在中心，叶子与孤立节点留在外围。
    // 这里只算力，不乘 alpha——alpha 在积分阶段统一施加，保证三类力
    // 按同一比例退火，不会出现斥力恒强而向心衰减的失衡。
    const strength = config.centering
    for (let i = 0; i < count; i++) {
      const node = nodes[i]!
      const weight = 0.35 + Math.min(1, node.degree / 8) * 0.65
      this.forceX[i] = this.forceX[i]! - node.x * strength * weight
      this.forceY[i] = this.forceY[i]! - node.y * strength * weight
      this.forceZ[i] = this.forceZ[i]! - node.z * strength * weight
    }

    // 4) 积分：所有力统一乘 alpha 后退火，再施加速度阻尼与位移上限。
    const decay = config.velocityDecay
    const alphaScale = this.alpha
    let moved = false
    for (let i = 0; i < count; i++) {
      const node = nodes[i]!

      let vx = (node.vx + this.forceX[i]! * alphaScale) * decay
      let vy = (node.vy + this.forceY[i]! * alphaScale) * decay
      let vz = (node.vz + this.forceZ[i]! * alphaScale) * decay

      const speed = Math.sqrt(vx * vx + vy * vy + vz * vz)
      if (speed > config.maxVelocity) {
        const clamp = config.maxVelocity / speed
        vx *= clamp
        vy *= clamp
        vz *= clamp
      }

      node.vx = vx
      node.vy = vy
      node.vz = vz
      node.x += vx
      node.y += vy
      node.z += vz

      // 兜底：任何异常都不让坐标溢出到不可绘制区域。
      if (!Number.isFinite(node.x) || Math.abs(node.x) > POSITION_LIMIT) {
        node.x = Number.isFinite(node.x) ? Math.sign(node.x) * POSITION_LIMIT : 0
        node.vx = 0
      }
      if (!Number.isFinite(node.y) || Math.abs(node.y) > POSITION_LIMIT) {
        node.y = Number.isFinite(node.y) ? Math.sign(node.y) * POSITION_LIMIT : 0
        node.vy = 0
      }
      if (!Number.isFinite(node.z) || Math.abs(node.z) > POSITION_LIMIT) {
        node.z = Number.isFinite(node.z) ? Math.sign(node.z) * POSITION_LIMIT : 0
        node.vz = 0
      }

      if (!moved && (vx * vx + vy * vy + vz * vz) > 0.01) moved = true
    }

    // 5) 退火
    this.alpha += (0 - this.alpha) * this.alphaDecay
    if (this.alpha < this.alphaMin) this.alpha = 0

    return moved || this.alpha > 0
  }

  /** 某个节点的一跳邻居下标，用于高亮邻域。 */
  neighborsOf(index: number): number[] {
    return this.adjacency[index] ?? []
  }

  /** 全部节点的轴对齐包围盒，用于自动适配相机。 */
  bounds(): {
    minX: number; minY: number; minZ: number
    maxX: number; maxY: number; maxZ: number
  } {
    if (this.nodes.length === 0) {
      return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 }
    }
    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxZ = -Infinity
    for (const node of this.nodes) {
      if (node.x < minX) minX = node.x
      if (node.y < minY) minY = node.y
      if (node.z < minZ) minZ = node.z
      if (node.x > maxX) maxX = node.x
      if (node.y > maxY) maxY = node.y
      if (node.z > maxZ) maxZ = node.z
    }
    return { minX, minY, minZ, maxX, maxY, maxZ }
  }
}
