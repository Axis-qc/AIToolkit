/**
 * Barnes-Hut 八叉树 —— 三维力导向斥力的近似加速结构。
 *
 * 二维版用四叉树把一整簇节点折叠成质心；多一维就是八叉树，原理相同：
 * 簇的尺寸与距离之比小于 theta 时用质心近似，复杂度 O(n log n)。
 *
 * 实现要点：树节点全部从对象池复用，构建阶段不产生新分配，
 * 避免每帧 GC 抖动导致的掉帧。三维下节点数比二维多出数倍，
 * 池化带来的收益也更明显。
 */

/** 参与排斥的物体，坐标为世界坐标。 */
export interface OctBody {
  x: number
  y: number
  z: number
  /** 斥力电荷，越大对周围推得越远。 */
  charge: number
}

interface OctNode {
  /** 该子树所有 body 的质心。 */
  cx: number
  cy: number
  cz: number
  /** 该子树所有 body 的电荷总和。 */
  mass: number
  /** 覆盖范围的立方体。 */
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
  /** 叶子持有的 body 下标；-1 表示这是内部节点。 */
  body: number
  /** 八个子节点，下标按 x/y/z 是否处于较大半边编码。 */
  children: (OctNode | null)[]
}

/** 低于此尺寸不再细分，避免重合点导致无限递归。 */
const MIN_SIZE = 0.5

/**
 * 距离平方软化下限。d2 被夹到不低于该值后，力 = dx * rep * q * m / d2
 * 在近距离退化为与 dx 成正比的有界量（Plummer 软化），
 * 既不会因除零爆成 Infinity，重合点也不会被弹飞。
 */
const SOFTENING2 = 1.0

const pool: OctNode[] = []
let poolUsed = 0

function createNode(): OctNode {
  return {
    cx: 0, cy: 0, cz: 0, mass: 0,
    x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0,
    body: -1,
    children: [null, null, null, null, null, null, null, null],
  }
}

function acquire(
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
): OctNode {
  let node = pool[poolUsed]
  if (node === undefined) {
    node = createNode()
    pool[poolUsed] = node
  }
  poolUsed++
  node.cx = 0
  node.cy = 0
  node.cz = 0
  node.mass = 0
  node.x0 = x0
  node.y0 = y0
  node.z0 = z0
  node.x1 = x1
  node.y1 = y1
  node.z1 = z1
  node.body = -1
  for (let i = 0; i < 8; i++) node.children[i] = null
  return node
}

/** 象限编码：x/y/z 各自处于较大半边记 1，拼成 0-7。 */
function octantOf(node: OctNode, x: number, y: number, z: number): number {
  const mx = (node.x0 + node.x1) / 2
  const my = (node.y0 + node.y1) / 2
  const mz = (node.z0 + node.z1) / 2
  return (x >= mx ? 1 : 0) + (y >= my ? 2 : 0) + (z >= mz ? 4 : 0)
}

function childAt(node: OctNode, index: number): OctNode {
  const existing = node.children[index]
  if (existing !== undefined && existing !== null) return existing

  const mx = (node.x0 + node.x1) / 2
  const my = (node.y0 + node.y1) / 2
  const mz = (node.z0 + node.z1) / 2
  const xLow = (index & 1) === 0
  const yLow = (index & 2) === 0
  const zLow = (index & 4) === 0

  const child = acquire(
    xLow ? node.x0 : mx, yLow ? node.y0 : my, zLow ? node.z0 : mz,
    xLow ? mx : node.x1, yLow ? my : node.y1, zLow ? mz : node.z1,
  )
  node.children[index] = child
  return child
}

/** 把一个 body 下沉到合适的孩子节点，并把它的电荷并入当前节点的质心。 */
function pushDown(node: OctNode, index: number, bodies: OctBody[]): void {
  const body = bodies[index]!
  const child = childAt(node, octantOf(node, body.x, body.y, body.z))
  insert(child, index, bodies)

  const mass = node.mass + body.charge
  if (mass > 0) {
    node.cx = (node.cx * node.mass + body.x * body.charge) / mass
    node.cy = (node.cy * node.mass + body.y * body.charge) / mass
    node.cz = (node.cz * node.mass + body.z * body.charge) / mass
  }
  node.mass = mass
}

function insert(node: OctNode, index: number, bodies: OctBody[]): void {
  const body = bodies[index]!

  // 空叶子：直接安放。
  if (node.body === -1 && node.mass === 0) {
    node.body = index
    node.mass = body.charge
    node.cx = body.x
    node.cy = body.y
    node.cz = body.z
    return
  }

  // 尺寸已达下限，无法再细分：并入质心做近似，视觉上这些点已重合。
  if (node.x1 - node.x0 < MIN_SIZE) {
    const mass = node.mass + body.charge
    if (mass > 0) {
      node.cx = (node.cx * node.mass + body.x * body.charge) / mass
      node.cy = (node.cy * node.mass + body.y * body.charge) / mass
      node.cz = (node.cz * node.mass + body.z * body.charge) / mass
    }
    node.mass = mass
    return
  }

  // 叶子已有一个 body：把它和新 body 一起下沉，自己转为内部节点。
  if (node.body !== -1) {
    const existing = node.body
    node.body = -1
    node.mass = 0
    node.cx = 0
    node.cy = 0
    node.cz = 0
    pushDown(node, existing, bodies)
  }

  pushDown(node, index, bodies)
}

function accumulate(
  node: OctNode,
  index: number,
  bodies: OctBody[],
  theta2: number,
  repulsion: number,
  outX: Float64Array,
  outY: Float64Array,
  outZ: Float64Array,
): void {
  if (node.mass === 0) return

  // 这个叶子就是自己，不产生自斥力。
  if (node.body === index) return

  const body = bodies[index]!
  let dx = body.x - node.cx
  let dy = body.y - node.cy
  let dz = body.z - node.cz
  let d2 = dx * dx + dy * dy + dz * dz

  // 完全重合时方向为零，靠斥力永远分不开，用下标做确定性抖动打破对称。
  if (d2 < 1e-12) {
    const angle = index * 2.399963
    dx = Math.cos(angle)
    dy = Math.sin(angle) * 0.618
    dz = Math.sin(angle * 1.618)
    d2 = 1
  } else if (d2 < SOFTENING2) {
    // 极近时抬高距离，保证力有界且连续。
    d2 = SOFTENING2
  }

  const size = node.x1 - node.x0
  const isLeaf = node.body !== -1

  // 叶子直接算；内部节点若相对距离足够远，用质心近似。
  if (isLeaf || (size * size) / d2 < theta2) {
    const force = (repulsion * body.charge * node.mass) / d2
    const inv = 1 / Math.sqrt(d2)
    outX[index] = outX[index]! + dx * inv * force
    outY[index] = outY[index]! + dy * inv * force
    outZ[index] = outZ[index]! + dz * inv * force
    return
  }

  const children = node.children
  for (let i = 0; i < 8; i++) {
    const child = children[i]
    if (child !== undefined && child !== null) {
      accumulate(child, index, bodies, theta2, repulsion, outX, outY, outZ)
    }
  }
}

/**
 * 计算所有 body 受到的斥力，结果累加进 outX / outY / outZ。
 * theta 越大近似越激进。
 */
export function applyRepulsion3D(
  bodies: OctBody[],
  theta: number,
  repulsion: number,
  outX: Float64Array,
  outY: Float64Array,
  outZ: Float64Array,
): void {
  const count = bodies.length
  if (count === 0) return
  if (count === 1) return

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const body of bodies) {
    if (body.x < minX) minX = body.x
    if (body.y < minY) minY = body.y
    if (body.z < minZ) minZ = body.z
    if (body.x > maxX) maxX = body.x
    if (body.y > maxY) maxY = body.y
    if (body.z > maxZ) maxZ = body.z
  }

  // 撑成立方体，避免细长分布时八分划分退化。
  const size = Math.max(maxX - minX, maxY - minY, maxZ - minZ, MIN_SIZE)
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const cz = (minZ + maxZ) / 2
  const half = size / 2 + 1

  poolUsed = 0
  const root = acquire(
    cx - half, cy - half, cz - half,
    cx + half, cy + half, cz + half,
  )

  for (let i = 0; i < count; i++) insert(root, i, bodies)

  const theta2 = theta * theta
  for (let i = 0; i < count; i++) {
    accumulate(root, i, bodies, theta2, repulsion, outX, outY, outZ)
  }
}
