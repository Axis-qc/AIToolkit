/**
 * three.js 三维图谱场景层。
 *
 * 视觉按神经网络组织：
 *   节点  发光神经元，重要度高的带更紧实的核心，低的只有柔光晕
 *   连线  突触，层级关系略亮，选中节点的关联边用主色加亮
 *   脉冲  沿边流动的信号，只在交互时推进时间，静止即停
 *
 * 性能要点：节点是一个 Points、边是一个 LineSegments，各一次绘制调用；
 * 高亮与淡化靠逐顶点属性，不重建几何体。3359 节点下渲染不是瓶颈，
 * 瓶颈在 CPU 侧的力导向计算。
 *
 * 本模块只负责三维显示与拾取，不持有动画循环，由视图层驱动。
 */

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  LineSegments,
  PerspectiveCamera,
  Points,
  Raycaster,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { nodeColor } from '../graphTheme'

/** 场景需要的节点字段，来自布局内核的当前状态。 */
export interface SceneNode {
  x: number
  y: number
  z: number
  type: string
  name: string
  importance: number
  isRoot: boolean
}

/** 只需坐标的最小结构，布局内核的节点可直接传入。 */
export interface Point3 {
  x: number
  y: number
  z: number
}

export interface SceneLink {
  source: number
  target: number
}

/** 屏幕投影结果，供标签层与命中判定使用。 */
export interface ProjectedNode {
  /** CSS 像素坐标，原点在画布左上角。 */
  x: number
  y: number
  /** 节点在屏幕上的半径（CSS 像素）。 */
  radius: number
  /** 到相机的距离，用于深度排序与淡化。 */
  distance: number
  /** 是否在视锥内且位于相机前方。 */
  visible: boolean
}

export const SCENE_STYLE = {
  background: '#08080b',
  edgeColor: '#3a3529',
  edgeHierarchyColor: '#6d6450',
  edgeHighlightColor: '#e8c878',
  /** 普通边的基线透明度。调低会让关系网退化成一片星点，不要低于 0.3。 */
  edgeAlpha: 0.34,
  /** 层级边比普通边更亮，用于区分包含/归属关系。 */
  edgeHierarchyAlpha: 0.52,
  /** 非焦点元素的透明度系数。 */
  dimOpacity: 0.1,
  /**
   * 节点基线透明度。加入式混合下多个节点重叠会累加亮度，
   * 取 0.62 让 2-3 个节点重叠时仍能分辨个体，而不是糊成一团白斑。
   */
  baseOpacity: 0.62,
  /** 点的最大屏幕尺寸（设备像素），防止靠近相机的节点膨胀成大光球。 */
  maxPointSize: 30,
} as const

const VERTEX_SHADER = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  attribute float aAlpha;
  attribute float aCore;

  uniform float uPixelScale;
  uniform float uMaxSize;
  uniform float uFogNear;
  uniform float uFogFar;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vCore;

  void main() {
    vColor = aColor;
    vCore = aCore;

    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    // 透视尺寸衰减：远处的点按距离缩小，近距离线性放大。
    // 必须夹上限，否则贴近相机的节点会膨胀成遮挡整屏的光球。
    gl_PointSize = clamp(
      aSize * (uPixelScale / max(1.0, -mvPosition.z)),
      1.0,
      uMaxSize
    );

    /*
     * 深度衰减。Scene.fog 只对内置材质生效，自定义着色器要自己实现，
     * 否则雾设置完全不产生视觉效果。这里按视距把远处节点压暗，
     * 透视深度感由它提供，同时能抑制远端节点在投影上挤成一片。
     */
    float depth = -mvPosition.z;
    float fogFactor = smoothstep(uFogNear, uFogFar, depth);
    vAlpha = aAlpha * (1.0 - fogFactor * 0.72);

    gl_Position = projectionMatrix * mvPosition;
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vCore;

  void main() {
    // 把方形点贴图坐标折成半径 0..1 的圆盘，越界直接丢弃。
    vec2 offset = gl_PointCoord - vec2(0.5);
    float radius = length(offset) * 2.0;
    if (radius > 1.0) discard;

    // 外圈柔光晕。指数取大值让光集中在中心，
    // 否则每颗星都糊成一大片，邻近节点叠起来就是一团白。
    float halo = pow(1.0 - radius, 3.4);

    // 内核：重要度越高，亮核越紧实越亮，低重要度的节点几乎只有光晕。
    float coreWidth = mix(0.18, 0.42, clamp(vCore, 0.0, 1.0));
    float core = smoothstep(coreWidth, 0.0, radius * 0.85);

    // 核心提亮并轻微向白偏移，模拟发光体过曝。偏移量刻意压小，
    // 加入式混合下过强的白偏移会把高重要度节点烧成纯白光斑。
    vec3 color = mix(vColor, vec3(1.0), core * 0.22) * (0.8 + core * 0.9);

    float alpha = halo * vAlpha + core * vAlpha * 0.55;
    if (alpha <= 0.001) discard;

    gl_FragColor = vec4(color, alpha);
  }
`

const EDGE_VERTEX_SHADER = /* glsl */ `
  attribute float aT;
  attribute vec3 aColor;
  attribute float aAlpha;

  uniform float uTime;
  uniform float uRepeats;
  uniform float uPulse;
  uniform float uFogNear;
  uniform float uFogFar;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vPulse;

  void main() {
    vColor = aColor;

    // 脉冲位置随时间沿 aT 方向前进，重复 uRepeats 次形成一串信号。
    float phase = fract(aT * uRepeats - uTime);
    vPulse = pow(phase, 7.0) * uPulse;

    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);

    // 与节点同样的深度衰减，否则远处的边会和近处一样亮，整屏线糊成一片。
    float depth = -mvPosition.z;
    float fogFactor = smoothstep(uFogNear, uFogFar, depth);
    vAlpha = aAlpha * (1.0 - fogFactor * 0.78);

    gl_Position = projectionMatrix * mvPosition;
  }
`

const EDGE_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vPulse;

  void main() {
    // 基础突触线条加脉冲提亮；脉冲本身带一点白，像冲动过处闪一下。
    vec3 color = mix(vColor, vec3(1.0), vPulse * 0.55);
    float alpha = vAlpha * (1.0 + vPulse * 3.2);
    if (alpha <= 0.001) discard;
    gl_FragColor = vec4(color, alpha);
  }
`

/** 节点世界半径，按重要度放大并限制在可读范围内。 */
export function nodeWorldRadius(importance: number): number {
  const base = 4.2 + Math.sqrt(Math.max(1, importance)) * 2.0
  return Math.min(base, 13)
}

/** 命中判定半径，比视觉半径宽容一点便于点中。 */
function nodeHitWorldRadius(importance: number): number {
  return nodeWorldRadius(importance) + 5
}

export class GraphScene3D {
  readonly scene: Scene
  readonly camera: PerspectiveCamera
  readonly controls: OrbitControls

  private renderer: WebGLRenderer
  private canvas: HTMLCanvasElement

  private nodePoints: Points | null = null
  private nodeGeometry: BufferGeometry | null = null
  private nodeSizes: Float64Array = new Float64Array(0)
  private nodePositions: Float32Array = new Float32Array(0)
  private nodeAlphas: Float32Array = new Float32Array(0)
  private nodeColors: Float32Array = new Float32Array(0)

  private edgeLines: LineSegments | null = null
  private edgeGeometry: BufferGeometry | null = null
  private edgePositions: Float32Array = new Float32Array(0)
  private edgeAlphas: Float32Array = new Float32Array(0)
  private edgeColors: Float32Array = new Float32Array(0)
  /** 每条边的层级标记，用于恢复默认配色。 */
  private edgeIsHierarchy: boolean[] = []

  private nodeMaterial: ShaderMaterial | null = null
  private edgeMaterial: ShaderMaterial | null = null

  private nodes: SceneNode[] = []
  private links: SceneLink[] = []
  /** 节点下标 → 关联边下标，用于高亮时只改这些边。 */
  private incidentEdges: number[][] = []

  private width = 1
  private height = 1
  private dpr = 1
  private pixelScale = 1
  /** 深度衰减区间，由 fitToContent 按内容规模设定。 */
  private fogNear = 1000
  private fogFar = 6000

  /** 当前选中节点与其一跳邻域，用于淡出其余元素。 */
  private focus: Set<number> = new Set()
  private selected = -1

  private raycaster = new Raycaster()
  private pointer = new Vector2()
  private tmpVec = new Vector3()
  private tmpVec2 = new Vector3()
  /** 投影结果的复用数组，避免每帧为每个节点新建对象。 */
  private projectedCache: ProjectedNode[] = []

  /** 相机过渡状态。相机变换走插值，避免双击或全览时画面硬跳。 */
  private camTween: {
    fromPos: Vector3
    toPos: Vector3
    fromTarget: Vector3
    toTarget: Vector3
    start: number
    duration: number
  } | null = null

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas

    this.renderer = new WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    })
    this.renderer.setClearColor(new Color(SCENE_STYLE.background), 1)

    this.scene = new Scene()
    this.scene.background = new Color(SCENE_STYLE.background)

    this.camera = new PerspectiveCamera(52, 1, 1, 12000)
    this.camera.position.set(0, 260, 900)

    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    this.controls.rotateSpeed = 0.85
    this.controls.zoomSpeed = 0.9
    this.controls.panSpeed = 0.8
    this.controls.minDistance = 20
    this.controls.maxDistance = 9000
    // 不做自动旋转：画面静止时应当完全静止。
    this.controls.autoRotate = false
  }

  /** 画布尺寸变化时同步相机与渲染器。尺寸单位为 CSS 像素。 */
  resize(width: number, height: number, dpr: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.dpr = dpr

    this.renderer.setPixelRatio(dpr)
    this.renderer.setSize(this.width, this.height, false)

    this.camera.aspect = this.width / this.height
    // 像素尺度：世界长度 → 屏幕像素的换算系数（在 z 距离为 1 时）。
    this.pixelScale = (this.height * dpr) / (2 * Math.tan((this.camera.fov * Math.PI) / 360))
    this.camera.updateProjectionMatrix()

    if (this.nodeMaterial !== null) {
      this.nodeMaterial.uniforms.uPixelScale!.value = this.pixelScale
    }
  }

  /**
   * 用新数据重建几何体。
   * 节点与边的数量变化时必须重建；仅坐标变化走 updatePositions。
   */
  setGraph(nodes: SceneNode[], links: SceneLink[], hierarchy: Set<number>): void {
    this.nodes = nodes
    this.links = links
    this.disposeObjects()

    const nodeCount = nodes.length
    const edgeCount = links.length

    // ── 节点 ──
    const positions = new Float32Array(nodeCount * 3)
    const colors = new Float32Array(nodeCount * 3)
    const alphas = new Float32Array(nodeCount)
    const sizes = new Float32Array(nodeCount)
    const cores = new Float32Array(nodeCount)
    const nodeSizes = new Float64Array(nodeCount)
    const color = new Color()

    for (let i = 0; i < nodeCount; i++) {
      const node = nodes[i]!
      positions[i * 3] = node.x
      positions[i * 3 + 1] = node.y
      positions[i * 3 + 2] = node.z

      color.set(nodeColor(node.type))
      colors[i * 3] = color.r
      colors[i * 3 + 1] = color.g
      colors[i * 3 + 2] = color.b

      alphas[i] = SCENE_STYLE.baseOpacity
      const radius = nodeWorldRadius(node.importance)
      nodeSizes[i] = radius
      // 点的尺寸属性是直径。
      sizes[i] = radius * 2
      // 重要度归一化到 0..1，驱动核心亮度和紧实度。
      cores[i] = Math.max(0, Math.min(1, ((node.importance || 1) - 1) / 9))
    }

    const nodeGeometry = new BufferGeometry()
    nodeGeometry.setAttribute('position', new BufferAttribute(positions, 3))
    nodeGeometry.setAttribute('aColor', new BufferAttribute(colors, 3))
    nodeGeometry.setAttribute('aAlpha', new BufferAttribute(alphas, 1))
    nodeGeometry.setAttribute('aSize', new BufferAttribute(sizes, 1))
    nodeGeometry.setAttribute('aCore', new BufferAttribute(cores, 1))
    // 关闭视锥剔除的自动包围球计算成本，但保留剔除本身。
    nodeGeometry.computeBoundingSphere()

    const nodeMaterial = new ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uPixelScale: { value: this.pixelScale },
        uMaxSize: { value: SCENE_STYLE.maxPointSize * this.dpr },
        uFogNear: { value: this.fogNear },
        uFogFar: { value: this.fogFar },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    })

    this.nodePoints = new Points(nodeGeometry, nodeMaterial)
    this.nodePoints.frustumCulled = true
    this.scene.add(this.nodePoints)

    // ── 边 ──
    const edgePositions = new Float32Array(edgeCount * 6)
    const edgeColors = new Float32Array(edgeCount * 6)
    const edgeAlphas = new Float32Array(edgeCount * 2)
    const edgeT = new Float32Array(edgeCount * 2)
    const edgeIsHierarchy: boolean[] = new Array<boolean>(edgeCount)
    const edgeBase = new Color()
    const edgeHierarchy = new Color(SCENE_STYLE.edgeHierarchyColor)
    edgeBase.set(SCENE_STYLE.edgeColor)

    for (let i = 0; i < edgeCount; i++) {
      const link = links[i]!
      const source = nodes[link.source]
      const target = nodes[link.target]
      const isHierarchy = hierarchy.has(i)
      edgeIsHierarchy[i] = isHierarchy

      const edgeColor = isHierarchy ? edgeHierarchy : edgeBase
      for (let v = 0; v < 2; v++) {
        const base = i * 6 + v * 3
        edgeColors[base] = edgeColor.r
        edgeColors[base + 1] = edgeColor.g
        edgeColors[base + 2] = edgeColor.b
        const alphaIndex = i * 2 + v
        // 层级边的基线更亮，让它们在整体暗调里可辨识。
        edgeAlphas[alphaIndex] = isHierarchy
          ? SCENE_STYLE.edgeHierarchyAlpha
          : SCENE_STYLE.edgeAlpha
        edgeT[alphaIndex] = v
      }

      if (source !== undefined && target !== undefined) {
        edgePositions[i * 6] = source.x
        edgePositions[i * 6 + 1] = source.y
        edgePositions[i * 6 + 2] = source.z
        edgePositions[i * 6 + 3] = target.x
        edgePositions[i * 6 + 4] = target.y
        edgePositions[i * 6 + 5] = target.z
      }
    }

    const edgeGeometry = new BufferGeometry()
    edgeGeometry.setAttribute('position', new BufferAttribute(edgePositions, 3))
    edgeGeometry.setAttribute('aColor', new BufferAttribute(edgeColors, 3))
    edgeGeometry.setAttribute('aAlpha', new BufferAttribute(edgeAlphas, 1))
    edgeGeometry.setAttribute('aT', new BufferAttribute(edgeT, 1))
    edgeGeometry.computeBoundingSphere()

    const edgeMaterial = new ShaderMaterial({
      vertexShader: EDGE_VERTEX_SHADER,
      fragmentShader: EDGE_FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
        uRepeats: { value: 3 },
        uPulse: { value: 0 },
        uFogNear: { value: this.fogNear },
        uFogFar: { value: this.fogFar },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: AdditiveBlending,
    })

    this.edgeLines = new LineSegments(edgeGeometry, edgeMaterial)
    this.edgeLines.frustumCulled = true
    this.scene.add(this.edgeLines)

    // 缓存引用，避免每帧从 attribute 里取。
    this.nodeGeometry = nodeGeometry
    this.nodeMaterial = nodeMaterial
    this.nodePositions = positions
    this.nodeAlphas = alphas
    this.nodeColors = colors
    this.nodeSizes = nodeSizes

    this.edgeGeometry = edgeGeometry
    this.edgeMaterial = edgeMaterial
    this.edgePositions = edgePositions
    this.edgeAlphas = edgeAlphas
    this.edgeColors = edgeColors
    this.edgeIsHierarchy = edgeIsHierarchy

    // 邻接表：高亮时只改动选中节点相关的边。
    const incident = new Array<number[]>(nodeCount)
    for (let i = 0; i < nodeCount; i++) incident[i] = []
    for (let i = 0; i < edgeCount; i++) {
      const link = links[i]!
      incident[link.source]?.push(i)
      incident[link.target]?.push(i)
    }
    this.incidentEdges = incident

    this.selected = -1
    this.focus = new Set()
    this.applyHighlight()
  }

  /**
   * 每帧把布局内核的最新坐标写回显卡缓冲。
   * 直接接收布局节点数组，避免视图层每帧重新构造一份节点副本。
   */
  updatePositions(positions: readonly Point3[]): void {
    const count = Math.min(positions.length, this.nodeSizes.length)
    const buffer = this.nodePositions

    for (let i = 0; i < count; i++) {
      const node = positions[i]!
      buffer[i * 3] = node.x
      buffer[i * 3 + 1] = node.y
      buffer[i * 3 + 2] = node.z

      // projectNodes 读 this.nodes 算屏幕投影，坐标必须同步回写，
      // 否则渲染用新坐标、标签用 setGraph 时的初始坐标，标签会堆在原点。
      const stored = this.nodes[i]
      if (stored !== undefined) {
        stored.x = node.x
        stored.y = node.y
        stored.z = node.z
      }
    }

    const nodeAttr = this.nodeGeometry?.getAttribute('position')
    if (nodeAttr) nodeAttr.needsUpdate = true

    // 包围球只在 setGraph 算过一次，坐标被布局改掉后必须重算。
    // Points.raycast 会先用 geometry.boundingSphere 整体剔除，球停在初始
    // 范围时射线直接返回、不检测任何点，表现为只有画面中心附近能选中。
    this.nodeGeometry?.computeBoundingSphere()

    // 边端点跟随节点移动。两端一起写，避免半个线段错位。
    const edgePositions = this.edgePositions
    for (let i = 0; i < this.links.length; i++) {
      const link = this.links[i]!
      const source = positions[link.source]
      const target = positions[link.target]
      if (source === undefined || target === undefined) continue
      const base = i * 6
      edgePositions[base] = source.x
      edgePositions[base + 1] = source.y
      edgePositions[base + 2] = source.z
      edgePositions[base + 3] = target.x
      edgePositions[base + 4] = target.y
      edgePositions[base + 5] = target.z
    }

    const edgeAttr = this.edgeGeometry?.getAttribute('position')
    if (edgeAttr) edgeAttr.needsUpdate = true
    this.edgeGeometry?.computeBoundingSphere()
  }

  /**
   * 设置重点显示：选中节点及其一跳邻域保持明亮，其余压暗。
   * 传 -1 表示退出重点显示。
   */
  setHighlight(selected: number, focus: Set<number>): void {
    this.selected = selected
    this.focus = focus
    this.applyHighlight()
  }

  /** 按当前选中状态重算逐顶点透明度与颜色。 */
  private applyHighlight(): void {
    const hasFocus = this.focus.size > 0
    const nodes = this.nodes

    for (let i = 0; i < nodes.length; i++) {
      const inFocus = !hasFocus || this.focus.has(i)
      this.nodeAlphas[i] = inFocus ? SCENE_STYLE.baseOpacity : SCENE_STYLE.dimOpacity
    }
    const nodeAlphaAttr = this.nodeGeometry?.getAttribute('aAlpha')
    if (nodeAlphaAttr) nodeAlphaAttr.needsUpdate = true

    // 边：默认回到基线，选中节点的关联边改为高亮色并加亮。
    const highlightColor = new Color(SCENE_STYLE.edgeHighlightColor)
    const baseColor = new Color(SCENE_STYLE.edgeColor)
    const hierarchyColor = new Color(SCENE_STYLE.edgeHierarchyColor)

    for (let i = 0; i < this.links.length; i++) {
      const link = this.links[i]!
      const isHighlight = this.selected >= 0
        && (link.source === this.selected || link.target === this.selected)

      let color: Color
      let alpha: number
      if (isHighlight) {
        color = highlightColor
        // 不取满透明度：加入式混合下满亮度会盖掉节点本身。
        alpha = 0.82
      } else {
        color = this.edgeIsHierarchy[i] ? hierarchyColor : baseColor
        const inFocus = !hasFocus
          || this.focus.has(link.source)
          || this.focus.has(link.target)
        const baseline = this.edgeIsHierarchy[i]
          ? SCENE_STYLE.edgeHierarchyAlpha
          : SCENE_STYLE.edgeAlpha
        alpha = inFocus ? baseline : baseline * 0.22
      }

      for (let v = 0; v < 2; v++) {
        const base = i * 6 + v * 3
        this.edgeColors[base] = color.r
        this.edgeColors[base + 1] = color.g
        this.edgeColors[base + 2] = color.b
        this.edgeAlphas[i * 2 + v] = alpha
      }
    }

    const edgeColorAttr = this.edgeGeometry?.getAttribute('aColor')
    if (edgeColorAttr) edgeColorAttr.needsUpdate = true
    const edgeAlphaAttr = this.edgeGeometry?.getAttribute('aAlpha')
    if (edgeAlphaAttr) edgeAlphaAttr.needsUpdate = true
  }

  /**
   * 推进脉冲动画。time 由视图层按交互状态累加，
   * 静止时视图层不再推进，脉冲自然停住，不消耗任何计算。
   */
  advancePulse(time: number, strength: number): void {
    if (this.edgeMaterial === null) return
    this.edgeMaterial.uniforms.uTime!.value = time
    this.edgeMaterial.uniforms.uPulse!.value = strength
  }

  /**
   * 绘制一帧，返回是否还需要继续出帧（相机过渡中或阻尼滑动中）。
   * 视图层据此判断要不要继续：都停了就可以停。
   */
  render(now = performance.now()): boolean {
    const tweening = this.updateCameraTween(now)
    // 相机过渡期间 updateCameraTween 已自行推进 controls，这里不能再调一次：
    // OrbitControls 的 damping 会按内部球面状态重算相机位置，与手工插值
    // 互相覆盖，表现为选中节点时画面持续小幅抖动。
    const damping = tweening ? false : this.controls.update()
    this.renderer.render(this.scene, this.camera)
    return tweening || damping
  }

  /**
   * 拾取屏幕坐标下的节点。
   * 命中阈值随相机距离放大，保证远近节点都容易点中。
   */
  pick(clientX: number, clientY: number): number {
    if (this.nodePoints === null || this.nodes.length === 0) return -1
    const rect = this.canvas.getBoundingClientRect()
    this.pointer.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1
    this.pointer.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
    this.raycaster.setFromCamera(this.pointer, this.camera)

    // 阈值取当前视口内典型节点半径的世界长度，近距离不糊、远距离也能点中。
    const distanceToTarget = this.camera.position.distanceTo(this.controls.target)
    this.raycaster.params.Points = {
      threshold: Math.max(12, distanceToTarget * 0.028),
    }

    const hits = this.raycaster.intersectObject(this.nodePoints, false)
    // Points 的命中结果已按距离升序，取最近的一个。
    const first = hits[0]
    if (first === undefined) return -1
    const index = first.index
    return index === undefined ? -1 : index
  }

  /**
   * 把所有节点投影到屏幕空间。
   * 标签层与光标反馈都用这份结果，避免各自重复算一遍矩阵。
   * 返回内部复用的数组，调用方不要长期持有。
   */
  projectNodes(): ProjectedNode[] {
    const count = this.nodes.length

    // 复用已有对象，只在数量增加时补建，避免每帧产生数百个临时对象。
    while (this.projectedCache.length < count) {
      this.projectedCache.push({ x: 0, y: 0, radius: 0, distance: 0, visible: false })
    }

    const result = this.projectedCache
    const halfWidth = this.width / 2
    const halfHeight = this.height / 2
    const inverse = this.camera.matrixWorldInverse
    this.camera.updateMatrixWorld()

    for (let i = 0; i < count; i++) {
      const node = this.nodes[i]!
      const out = result[i]!

      // 先在相机空间取 z：负值表示在相机前方。这一步不能覆盖 tmpVec，
      // 后面还要用它算投影后的归一化坐标。
      this.tmpVec2.set(node.x, node.y, node.z).applyMatrix4(inverse)
      const cameraZ = this.tmpVec2.z

      this.tmpVec.set(node.x, node.y, node.z).project(this.camera)

      const distance = Math.abs(cameraZ)
      const inFront = cameraZ < -this.camera.near
      const onScreen = this.tmpVec.z <= 1
        && Math.abs(this.tmpVec.x) <= 1.08
        && Math.abs(this.tmpVec.y) <= 1.08

      out.x = this.tmpVec.x * halfWidth + halfWidth
      out.y = -this.tmpVec.y * halfHeight + halfHeight
      out.radius = Math.min(
        (this.nodeSizes[i]! * this.pixelScale) / (2 * Math.max(1, distance)),
        90,
      )
      out.distance = distance
      out.visible = inFront && onScreen
    }

    result.length = count
    return result
  }

  /** 把镜头对准某个节点，保持当前观察方向与距离。过渡 450ms。 */
  focusOn(index: number): void {
    const node = this.nodes[index]
    if (node === undefined) return
    const toTarget = new Vector3(node.x, node.y, node.z)
    const offset = this.camera.position.clone().sub(this.controls.target)
    this.startCameraTween(toTarget.clone().add(offset), toTarget, 450)
  }

  /** 把相机拉到刚好框住全部内容。过渡 600ms。 */
  fitToContent(animate = true): void {
    if (this.nodes.length === 0) return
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

    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const cz = (minZ + maxZ) / 2
    const radius = Math.max(
      1,
      Math.sqrt((maxX - minX) ** 2 + (maxY - minY) ** 2 + (maxZ - minZ) ** 2) / 2,
    )

    // 按垂直视角折算距离，留 1.35 倍余量给标签与光晕。
    const fitHeightDistance = radius / Math.sin((this.camera.fov * Math.PI) / 360)
    const fitWidthDistance = fitHeightDistance / Math.max(0.4, this.camera.aspect)
    const distance = Math.max(fitHeightDistance, fitWidthDistance) * 1.35

    // 保持一个略带俯角的观察方向，比正对更易看出三维分布。
    const direction = new Vector3(0.42, 0.55, 1).normalize()
    const toTarget = new Vector3(cx, cy, cz)
    const toPos = toTarget.clone().addScaledVector(direction, distance)

    this.camera.far = Math.max(12000, distance * 4)
    this.camera.updateProjectionMatrix()

    /*
     * 深度衰减区间跟随实际观察距离设定。
     * 以相机到内容中心的距离为基准：0.55 倍处开始压暗，2.2 倍处压到底。
     * 若写死具体数值，小图会被整片压暗、大图则完全不起作用。
     */
    this.fogNear = distance * 0.55
    this.fogFar = distance * 2.2
    if (this.nodeMaterial !== null) {
      this.nodeMaterial.uniforms.uFogNear!.value = this.fogNear
      this.nodeMaterial.uniforms.uFogFar!.value = this.fogFar
      this.nodeMaterial.uniforms.uMaxSize!.value = SCENE_STYLE.maxPointSize * this.dpr
    }
    if (this.edgeMaterial !== null) {
      this.edgeMaterial.uniforms.uFogNear!.value = this.fogNear
      this.edgeMaterial.uniforms.uFogFar!.value = this.fogFar
    }

    if (animate) this.startCameraTween(toPos, toTarget, 600)
    else {
      this.camera.position.copy(toPos)
      this.controls.target.copy(toTarget)
      this.controls.update()
    }
  }

  private startCameraTween(
    toPos: Vector3,
    toTarget: Vector3,
    duration: number,
  ): void {
    this.camTween = {
      fromPos: this.camera.position.clone(),
      toPos: toPos.clone(),
      fromTarget: this.controls.target.clone(),
      toTarget: toTarget.clone(),
      start: performance.now(),
      duration,
    }
  }

  /** 推进相机过渡。返回 true 表示这一帧相机位置有变化。 */
  private updateCameraTween(now: number): boolean {
    const tween = this.camTween
    if (tween === null) return false

    const t = Math.min(1, (now - tween.start) / tween.duration)
    // easeInOutCubic：起步和收尾都缓，中段快，观感比线性自然。
    const e = t < 0.5
      ? 4 * t * t * t
      : 1 - Math.pow(-2 * t + 2, 3) / 2

    // 过渡期间直接写相机，不调 controls.update()：OrbitControls 的 damping
    // 会按内部球面状态重算位置，与这里的插值互相覆盖，表现为画面持续抖动。
    // 过渡结束后下一次 update() 会以最终位置重建球面状态，不会回跳。
    this.camera.position.lerpVectors(tween.fromPos, tween.toPos, e)
    this.controls.target.lerpVectors(tween.fromTarget, tween.toTarget, e)

    if (t >= 1) this.camTween = null
    return true
  }

  private disposeObjects(): void {
    if (this.nodePoints !== null) {
      this.scene.remove(this.nodePoints)
      this.nodeGeometry?.dispose()
      this.nodeMaterial?.dispose()
      this.nodePoints = null
      this.nodeGeometry = null
      this.nodeMaterial = null
    }
    if (this.edgeLines !== null) {
      this.scene.remove(this.edgeLines)
      this.edgeGeometry?.dispose()
      this.edgeMaterial?.dispose()
      this.edgeLines = null
      this.edgeGeometry = null
      this.edgeMaterial = null
    }
  }

  dispose(): void {
    this.disposeObjects()
    this.controls.dispose()
    this.renderer.dispose()
  }
}
