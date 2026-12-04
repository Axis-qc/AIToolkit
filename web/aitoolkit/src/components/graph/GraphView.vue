<script setup lang="ts">
/**
 * 知识图谱关系网视图（三维）。
 *
 * 数据流：/api/graph 取全量节点与边 → 主干筛选 → 力导向内核 → three.js 渲染。
 * 本组件只负责编排：持有布局实例、三维场景、交互状态与面板开关。
 * 力计算在 layout/forceSim，场景与拾取在 layout/scene3d，标签避让在 layout/labels。
 */
import { ref, computed, onMounted, onUnmounted, shallowRef, watch } from 'vue'
import { fetchFullGraph, type GraphNode } from '@/api/graph'
import { ForceSimulation, type SimInputNode, type SimLink } from './layout/forceSim'
import { placeLabels, type LabelRequest, type PlacedLabel } from './layout/labels'
import { GraphScene3D, type SceneNode, SCENE_STYLE } from './layout/scene3d'
import { buildTypeLegend, isHierarchyRelation } from './graphTheme'
import GraphDetailPanel from './GraphDetailPanel.vue'
import GraphFilterPanel from './GraphFilterPanel.vue'
import GraphSearchBox from './GraphSearchBox.vue'

// ===== 原始数据 =====
const rawNodes = shallowRef<GraphNode[]>([])
const rawEdges = shallowRef<{ source: string; target: string; rel_type: string }[]>([])

const loading = ref(true)
const error = ref('')
/** 渲染层初始化失败原因。非空时三维视图不可用，但数据仍照常加载。 */
const renderError = ref('')
/** 布局是否还在算，用于显示进度提示。 */
const settling = ref(false)
const settlingProgress = ref(0)

// ===== 视图状态 =====
const containerRef = ref<HTMLDivElement>()
const canvasRef = ref<HTMLCanvasElement>()
const scene = shallowRef<GraphScene3D>()
const sim = shallowRef<ForceSimulation>()

/**
 * 全量节点的度数表，id → 度数。
 * 主干筛选与会话展开都依赖它，且必须按「全量」算——
 * 若按筛选后的子集算，度数为 1 的叶子永远进不了主干，就再也看不到它们。
 */
const degreeById = shallowRef<Map<string, number>>(new Map())

const selectedIndex = ref(-1)
const hoveredIndex = ref(-1)
const focusSet = ref<Set<number>>(new Set())
const renderedLabelCount = ref(0)

// 面板与显示选项
const showFilters = ref(true)
const labelScale = ref(1.1)
/** 筛选面板宽度，用于让自动全览的内容避开遮挡。与样式中的 224px 保持一致。 */
const PANEL_WIDTH = 224

// 交互临时状态
let orbiting = false
let frameHandle = 0
let running = false
/**
 * 本次按下后指针是否移动过。浏览器在拖动旋转相机后仍会派发 click，
 * 不区分的话每次转视角松手都会误判成单击而选中节点。
 */
let pointerMoved = false
let pressX = 0
let pressY = 0
/** 判定「移动过」的像素阈值，吸收手抖造成的微小位移。 */
const CLICK_MOVE_TOLERANCE = 4
/** 脉冲动画的时间累加器，只在交互或收敛时推进。 */
let pulseTime = 0
let lastFrameTime = 0
/** 标签容器的元素引用。模板 ref 只会填充响应式 ref，不能是普通变量。 */
const labelRoot = ref<HTMLDivElement | null>(null)

// ===== 主干筛选 =====
/**
 * 主干门槛：度数 ≥15 或重要度 ≥9。实测 199 节点 / 273 边。
 *
 * 门槛是量出来的，不是拍出来的。几档实测对比：
 *   度数≥10 或 重要度≥8   513 节点，其中 42% 是只拉一条线的叶子，布局呈放射状
 *   度数≥10 且 重要度≥8    62 节点，碎成 20 个互不相连的块，最大只有 15 个节点
 *   度数≥15 或 重要度≥9   199 节点，最大连通分量 131，结构最完整
 * 用「或」而非「且」：高重要度节点往往度数不大，高度数节点重要度又偏低，
 * 取交集会把中间层全砍掉，图就被切成碎片。
 */
const TRUNK_MIN_DEGREE = 15
const TRUNK_MIN_IMPORTANCE = 9

/** 度数超过该值的节点视为超级枢纽，可折叠其连线。 */
const HUB_DEGREE_THRESHOLD = 60
/** 是否折叠超级枢纽的连线。默认不折叠，保证数据完整。 */
const collapseHubs = ref(false)

/** 用户手动展开过的节点 id，其直接邻居一并加入可见集。 */
const expandedIds = ref<Set<string>>(new Set())

const hiddenTypes = ref<Set<string>>(new Set())
const minImportance = ref(1)
/** 是否显示全部节点。默认只显示主干，避免三千多个叶子糊成一团。 */
const showAllNodes = ref(false)

const legend = computed(() => buildTypeLegend(rawNodes.value.map(n => n.type)))

/**
 * 超级枢纽 id 集合。
 * 这类节点动辄连出两百多条边，它们的连线会把布局拉成放射状，
 * 让其余结构全被压到中心看不出层次。
 */
const hubIds = computed(() => {
  const result = new Set<string>()
  for (const [id, degree] of degreeById.value) {
    if (degree >= HUB_DEGREE_THRESHOLD) result.add(id)
  }
  return result
})

/**
 * 可见节点 id 集合。
 * 三层来源：全量模式、主干门槛、手动展开的节点及其邻居。
 */
const visibleIds = computed(() => {
  const degree = degreeById.value
  const ids = new Set<string>()

  if (showAllNodes.value) {
    for (const node of rawNodes.value) ids.add(node.id)
  } else {
    for (const node of rawNodes.value) {
      if ((degree.get(node.id) ?? 0) >= TRUNK_MIN_DEGREE
        || (node.importance || 1) >= TRUNK_MIN_IMPORTANCE) {
        ids.add(node.id)
      }
    }
  }

  // 手动展开的节点及其一跳邻居无条件加入。
  if (expandedIds.value.size > 0) {
    // 展开的节点本身先加入：孤立节点没有任何边，靠遍历边找不到它。
    for (const id of expandedIds.value) ids.add(id)
    for (const edge of rawEdges.value) {
      const sourceExpanded = expandedIds.value.has(edge.source)
      const targetExpanded = expandedIds.value.has(edge.target)
      if (!sourceExpanded && !targetExpanded) continue
      ids.add(edge.source)
      ids.add(edge.target)
    }
  }

  return ids
})

/**
 * 过滤结果：可见节点、以可见节点下标表示的边、每条边的类型。
 * 边的 source/target 直接落成布局数组下标，避免下游再查一次映射。
 */
const filtered = computed(() => {
  const visible = visibleIds.value
  const nodes: GraphNode[] = []
  const indexById = new Map<string, number>()

  for (const node of rawNodes.value) {
    if (!visible.has(node.id)) continue
    if (hiddenTypes.value.has(node.type)) continue
    if ((node.importance || 1) < minImportance.value) continue
    indexById.set(node.id, nodes.length)
    nodes.push(node)
  }

  const links: SimLink[] = []
  const linkTypes: string[] = []
  const hierarchy = new Set<number>()
  const degree = new Array<number>(nodes.length).fill(0)
  const hubs = hubIds.value
  const skipHubEdges = collapseHubs.value

  for (const edge of rawEdges.value) {
    const source = indexById.get(edge.source)
    const target = indexById.get(edge.target)
    if (source === undefined || target === undefined) continue
    if (source === target) continue
    // 折叠超级枢纽：不画它的连线，但节点本身保留，
    // 这样其余节点之间的结构关系才会显现出来。
    if (skipHubEdges && (hubs.has(edge.source) || hubs.has(edge.target))) continue
    links.push({ source, target })
    linkTypes.push(edge.rel_type)
    if (isHierarchyRelation(edge.rel_type)) hierarchy.add(links.length - 1)
    degree[source] = (degree[source] ?? 0) + 1
    degree[target] = (degree[target] ?? 0) + 1
  }

  const inputs: SimInputNode[] = nodes.map((node, i) => ({
    id: node.id,
    degree: degree[i] ?? 0,
    importance: node.importance || 1,
    isRoot: !!node.is_root,
  }))

  return { nodes, inputs, links, linkTypes, hierarchy, indexById }
})

// ===== 渲染节点视图 =====
/**
 * 构建本帧的渲染节点数组。
 * 不能用 computed：布局内核每帧原地修改坐标，不触发任何响应式依赖，
 * computed 会缓存首次结果导致画面冻结在初始位置。
 */
function buildSceneNodes(): SceneNode[] {
  const simulation = sim.value
  const nodes = filtered.value.nodes
  const result: SceneNode[] = new Array(nodes.length)
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    const positioned = simulation?.nodes[i]
    result[i] = {
      x: positioned?.x ?? 0,
      y: positioned?.y ?? 0,
      z: positioned?.z ?? 0,
      type: node.type,
      name: node.name,
      importance: node.importance || 1,
      isRoot: !!node.is_root,
    }
  }
  return result
}

// ===== 标签 =====
/** 标签字体与度量，与样式中的 .graph-label 保持一致。 */
const LABEL_FONT = '11px system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
const LABEL_HEIGHT = 15
const MAX_LABEL_CHARS = 16
/** 普通标签在常规缩放下的基准预算。再多也读不过来，只会互相压。 */
const BASE_LABEL_BUDGET = 42
/** 只有相机到节点距离小于此值才显示标签，超出即隐藏。 */
const LABEL_MAX_DISTANCE = 500

const measureCtx = document.createElement('canvas').getContext('2d')
/** 文字宽度缓存。名称基本不变，每帧重新测量等于白白烧掉几千次 measureText。 */
const widthCache = new Map<string, number>()

function truncate(name: string): string {
  return name.length > MAX_LABEL_CHARS ? name.slice(0, MAX_LABEL_CHARS) + '…' : name
}

function labelWidth(text: string): number {
  const cached = widthCache.get(text)
  if (cached !== undefined) return cached
  if (measureCtx === null) return text.length * 7 + 6
  measureCtx.font = LABEL_FONT
  const width = measureCtx.measureText(text).width + 6
  widthCache.set(text, width)
  return width
}

/**
 * 计算本帧要显示的标签，并把结果写进 DOM。
 * 直接用 DOM 操作而不是 Vue 列表渲染：标签每帧都可能变，
 * 走响应式会让每一帧都触发组件更新，开销远大于直接改文本。
 */
function updateLabels(): void {
  const sceneRef = scene.value
  const root = labelRoot.value
  if (sceneRef === undefined || root === null) return

  const nodes = filtered.value.nodes
  const projected = sceneRef.projectNodes()
  const hasSelection = selectedIndex.value >= 0

  /** 相机距离越远，可见范围越大，按缩放放宽条数。 */
  const cameraDistance = sceneRef.camera.position.distanceTo(sceneRef.controls.target)
  const zoomFactor = Math.max(0.35, Math.min(1.8, 1200 / Math.max(120, cameraDistance)))
  const budget = Math.round(BASE_LABEL_BUDGET * labelScale.value * zoomFactor)

  const requests: LabelRequest[] = []
  const viewWidth = containerRef.value?.clientWidth ?? 0
  const viewHeight = containerRef.value?.clientHeight ?? 0

  for (let i = 0; i < nodes.length; i++) {
    const info = projected[i]
    if (info === undefined || !info.visible) continue

    const node = nodes[i]!
    const isFocus = focusSet.value.has(i) || i === selectedIndex.value
    const isHovered = i === hoveredIndex.value

    // 分级：焦点与悬停强制显示；其余只在相机够近时参与普通竞争。
    const forced = isFocus || isHovered
    if (!forced && hasSelection) continue

    // 远于阈值的节点一律不给标签，不论重要度：远景标签只会互相压成一团。
    if (!forced && info.distance > LABEL_MAX_DISTANCE) continue

    const text = truncate(node.name)
    requests.push({
      key: i,
      x: info.x,
      y: info.y,
      radius: Math.max(3, info.radius),
      width: labelWidth(text),
      height: LABEL_HEIGHT,
      text,
      // 数字越小越优先：焦点/悬停 > 近处 > 远处
      priority: forced ? 0 : info.distance / LABEL_MAX_DISTANCE,
      forced,
      kind: 'node',
    })
  }

  // 选中节点的关联边显示关系类型。
  if (selectedIndex.value >= 0) {
    const { links, linkTypes } = filtered.value
    for (let i = 0; i < links.length; i++) {
      const link = links[i]!
      if (link.source !== selectedIndex.value && link.target !== selectedIndex.value) continue
      const source = projected[link.source]
      const target = projected[link.target]
      if (source === undefined || target === undefined) continue
      if (!source.visible || !target.visible) continue
      const text = linkTypes[i] ?? ''
      if (text === '') continue
      const midX = (source.x + target.x) / 2
      const midY = (source.y + target.y) / 2
      requests.push({
        key: 100000 + i,
        x: midX,
        y: midY,
        radius: 0,
        width: labelWidth(text),
        height: LABEL_HEIGHT - 1,
        text,
        priority: 0,
        forced: true,
        kind: 'edge',
      })
    }
  }

  const placed = placeLabels(requests, viewWidth, viewHeight, budget)

  writeLabelsToDom(placed, nodes)
  renderedLabelCount.value = placed.length
}

/**
 * 把标签写入 DOM。
 * 复用已有元素，只更新文本与位置；数量变化时才增删节点。
 */
function writeLabelsToDom(
  placed: PlacedLabel[],
  nodes: GraphNode[],
): void {
  const root = labelRoot.value
  if (root === null) return

  // 需要显示的总条数一定不超过放置结果数。
  while (root.childElementCount > placed.length) {
    root.lastElementChild?.remove()
  }
  while (root.childElementCount < placed.length) {
    const el = document.createElement('div')
    el.className = 'graph-label'
    root.appendChild(el)
  }

  for (let i = 0; i < placed.length; i++) {
    const label = placed[i]!
    const el = root.children[i] as HTMLDivElement
    const node = label.kind === 'node' ? nodes[label.key] : undefined
    const isEdge = label.kind === 'edge'

    el.textContent = label.text
    el.style.transform = `translate(${Math.round(label.x)}px, ${Math.round(label.y)}px) translateY(-50%)`
    el.style.fontSize = isEdge ? '10px' : '11px'

    const isSelected = !isEdge && label.key === selectedIndex.value
    const isFocus = !isEdge && (focusSet.value.has(label.key) || isSelected)
    el.classList.toggle('is-focus', isFocus)
    el.classList.toggle('is-edge', isEdge)

    if (node !== undefined && isFocus) {
      el.style.color = SCENE_STYLE.edgeHighlightColor
    } else {
      el.style.color = ''
    }
  }
}

// ===== 绘制一帧 =====
function draw(): void {
  const sceneRef = scene.value
  if (sceneRef === undefined) return
  sceneRef.render()
  updateLabels()
}

/**
 * 每帧同步坐标与脉冲。
 * 重点显示（透明度/配色）只在选中或焦点变化时推一次，不必逐帧重算。
 */
function syncScene(pulseStrength: number): void {
  const sceneRef = scene.value
  const simulation = sim.value
  if (sceneRef === undefined || simulation === undefined) return

  // 布局内核的节点已含 x/y/z，直接传引用，不再每帧复制一份。
  sceneRef.updatePositions(simulation.nodes)
  sceneRef.advancePulse(pulseTime, pulseStrength)
}

/** 选中或焦点集合变化时调用，重算逐顶点透明度与配色。 */
function syncHighlight(): void {
  scene.value?.setHighlight(selectedIndex.value, focusSet.value)
}

// ===== 动画循环 =====
function frame(now: number): void {
  const simulation = sim.value
  const sceneRef = scene.value
  if (simulation === undefined || sceneRef === undefined) {
    running = false
    frameHandle = 0
    return
  }

  const delta = lastFrameTime === 0 ? 16 : Math.min(64, now - lastFrameTime)
  lastFrameTime = now

  const alive = simulation.step()

  // 脉冲只在布局活动或用户操作时推进，静止时不动，避免无意义的重绘。
  const interacting = orbiting || alive
  if (interacting) pulseTime += delta * 0.00042

  syncScene(interacting ? 1 : 0)

  const cameraMoving = sceneRef.render()
  updateLabels()

  // 收敛、相机静止、无操作时停帧，静止状态不占用 CPU。
  if (!alive && !cameraMoving && !orbiting) {
    running = false
    frameHandle = 0
    lastFrameTime = 0
    return
  }

  frameHandle = requestAnimationFrame(frame)
}

function startLoop(): void {
  if (running) return
  running = true
  lastFrameTime = 0
  frameHandle = requestAnimationFrame(frame)
}

function stopLoop(): void {
  if (frameHandle !== 0) {
    cancelAnimationFrame(frameHandle)
    frameHandle = 0
  }
  running = false
  lastFrameTime = 0
}

// ===== 尺寸 =====
function resizeCanvas(): void {
  const container = containerRef.value
  const sceneRef = scene.value
  if (!container || sceneRef === undefined) return

  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  sceneRef.resize(container.clientWidth, container.clientHeight, dpr)
}

/**
 * 同步跑完布局首帧并适配相机。
 * 主干规模（500 前后）实测 250ms 内收敛，可以同步做完，
 * 避免打开页面时看到一团从中心炸开的中间态。
 */
function settleAndFit(): void {
  const simulation = sim.value
  if (simulation === undefined) return
  let guard = 0
  while (simulation.step() && guard < 600) guard++
  stopLoop()

  const sceneRef = scene.value
  if (sceneRef !== undefined) {
    // 布局节点已含 x/y/z，直接传引用。
    sceneRef.updatePositions(simulation.nodes)
    // 首屏与每次重建直接定位到位，不做过渡，否则会看到镜头从旧位置飞过来。
    sceneRef.fitToContent(false)
  }
  draw()
}

/**
 * 大图分帧收敛：全量节点下单帧十几毫秒、总量数百帧，
 * 同步跑完会白屏数秒，因此让动画循环逐步推进并回报进度。
 * 收敛过程中相机跟随整体缩放，结束时再精确框住全部内容。
 */
function settleAsync(): void {
  settling.value = true
  settlingProgress.value = 0
  startLoop()

  const tickProgress = (): void => {
    const simulation = sim.value
    const sceneRef = scene.value
    if (simulation === undefined) {
      settling.value = false
      return
    }
    settlingProgress.value = Math.round((1 - simulation.temperature) * 100)

    if (simulation.temperature > 0 && running) {
      requestAnimationFrame(tickProgress)
      return
    }

    settling.value = false
    settlingProgress.value = 100
    // 布局已收敛，用最终坐标框住全部内容。
    if (sceneRef !== undefined) {
      sceneRef.updatePositions(simulation.nodes)
      sceneRef.fitToContent(true)
    }
  }
  requestAnimationFrame(tickProgress)
}

function rebuild(preservePositions: boolean, fit = true): void {
  const { inputs, links, hierarchy } = filtered.value
  const previous = preservePositions ? sim.value?.nodes : undefined

  let simulation = sim.value
  if (simulation === undefined) {
    simulation = new ForceSimulation()
    sim.value = simulation
  }
  simulation.setGraph(inputs, links, previous)
  selectedIndex.value = -1
  hoveredIndex.value = -1
  focusSet.value = new Set()

  const sceneRef = scene.value
  if (sceneRef !== undefined) {
    // 场景必须先拿到新几何体，才能跟随布局更新坐标。
    sceneRef.setGraph(buildSceneNodes(), links, hierarchy)
    sceneRef.setHighlight(-1, focusSet.value)
  }

  // 规模小就同步收敛，规模大就交给分帧，避免卡死主线程。
  const heavy = inputs.length > 1400
  if (!fit) {
    startLoop()
  } else if (heavy) {
    // 大图先按初始坐标定位到位，再让布局逐帧收敛，避免镜头乱飞。
    const sceneRef2 = scene.value
    if (sceneRef2 !== undefined) sceneRef2.fitToContent(false)
    settleAsync()
  } else {
    settleAndFit()
  }

  // 因展开而触发的重建：把发起展开的那个节点重新选中。
  if (pendingSelectId !== null) {
    const id = pendingSelectId
    pendingSelectId = null
    const index = filtered.value.nodes.findIndex(n => n.id === id)
    if (index >= 0) applySelection(index)
  }
}

// 过滤变化时重建，沿用已有坐标避免整张图跳变。
watch([hiddenTypes, minImportance, showAllNodes, collapseHubs], () => {
  rebuild(true)
})

// 展开某个节点会改变可见集，同样需要重建。
watch(expandedIds, () => {
  rebuild(true, false)
})

// 标签密度只影响绘制，不必重跑布局。
watch(labelScale, () => {
  draw()
})

// 筛选面板开合会改变可用视口宽度，重新全览一次让内容保持居中。
watch(showFilters, () => {
  const sceneRef = scene.value
  if (sceneRef !== undefined) {
    sceneRef.fitToContent()
    draw()
  }
})

// ===== 生命周期 =====
async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const data = await fetchFullGraph()
    rawNodes.value = data.nodes
    rawEdges.value = data.edges
  } catch (e) {
    console.error(e)
    error.value = '加载图谱数据失败'
    loading.value = false
    return
  }

  // 度数按全量算：主干门槛与展开都依赖它。
  const degree = new Map<string, number>()
  for (const edge of rawEdges.value) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
  }
  degreeById.value = degree

  loading.value = false
  if (rawNodes.value.length === 0) return
  // 渲染层没起来就没有画布可画，也没有 scene 可供布局回填顶点，到此为止。
  if (scene.value === undefined) return

  // 等一帧让容器拿到实际尺寸。
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  resizeCanvas()
  rebuild(false)
}

function onResize(): void {
  if (scene.value === undefined) return
  resizeCanvas()
  draw()
}

let resizeTimer = 0
function onWindowResize(): void {
  if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
  resizeTimer = window.setTimeout(onResize, 150)
}

onMounted(async () => {
  const canvas = canvasRef.value
  if (canvas !== undefined) {
    // 拿不到 WebGL 时 new GraphScene3D 会抛异常，若任其冒泡会中断 onMounted，
    // 下面的 await load() 就不执行，界面停在「加载图谱」且无任何提示。
    try {
      scene.value = new GraphScene3D(canvas)
      // 相机转动期间需要持续出帧，转完自动停。
      scene.value.controls.addEventListener('change', startLoop)
    } catch (e) {
      console.error(e)
      scene.value = undefined
      renderError.value = '当前浏览器无法创建 WebGL 上下文，三维图谱不可用。请检查浏览器硬件加速设置与显卡驱动。'
    }
  }
  await load()
  window.addEventListener('resize', onWindowResize)
})

onUnmounted(() => {
  stopLoop()
  scene.value?.dispose()
  if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
  window.removeEventListener('resize', onWindowResize)
})

// ===== 交互 =====
function onPointerDown(event: PointerEvent): void {
  const sceneRef = scene.value
  if (sceneRef === undefined) return

  // 记下起点，松手时据此判断这次到底是单击还是拖动旋转。
  pointerMoved = false
  pressX = event.clientX
  pressY = event.clientY

  // 按下即标记交互动画，左右键是否旋转/平移都由 OrbitControls 决定。
  orbiting = true
  startLoop()
}

function onPointerMove(event: PointerEvent): void {
  const sceneRef = scene.value
  if (sceneRef === undefined) return

  if (!pointerMoved) {
    const dx = event.clientX - pressX
    const dy = event.clientY - pressY
    if (dx * dx + dy * dy > CLICK_MOVE_TOLERANCE * CLICK_MOVE_TOLERANCE) {
      pointerMoved = true
    }
  }

  // 悬停只改变光标形状，不做任何高亮或淡化。
  // 重点显示统一由双击触发，避免鼠标扫过就把整张图压暗。
  const hit = sceneRef.pick(event.clientX, event.clientY)
  if (hit !== hoveredIndex.value) {
    hoveredIndex.value = hit
    // 悬停变化会改变强制标签集合，立即重画一次。
    if (!running) draw()
  }
  const canvas = canvasRef.value
  if (canvas) canvas.style.cursor = hit >= 0 ? 'pointer' : 'grab'
}

function onPointerUp(event: PointerEvent): void {
  const canvas = canvasRef.value
  if (canvas && canvas.hasPointerCapture(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId)
  }
  orbiting = false
}

/** 滚轮缩放交给 OrbitControls 的 dolly，本组件不介入。 */
function onWheel(): void {
  startLoop()
}

/** 单击：命中节点即进入重点显示，空白处退出。拖动旋转后的松手不算单击。 */
function onCanvasClick(event: MouseEvent): void {
  if (pointerMoved) return
  const hit = scene.value?.pick(event.clientX, event.clientY) ?? -1
  if (hit < 0) {
    clearSelection()
    return
  }
  selectNode(hit)
}

/**
 * 双击：进入重点显示。
 * 打开详情面板、高亮该节点的一跳邻域并把其余元素压暗。
 * 若该节点还不在可见集里（属于未展开的叶子），先把它展开出来。
 */
function onCanvasDblClick(event: MouseEvent): void {
  if (pointerMoved) return
  const hit = scene.value?.pick(event.clientX, event.clientY) ?? -1
  if (hit < 0) {
    clearSelection()
    return
  }
  // 相机对准与循环启动都由 selectNode → applySelection 负责。
  selectNode(hit)
}

// ===== 选中 =====
/**
 * 重建后要重新定位的节点 id。
 * 展开邻居会触发重建，而重建过程会清空选中，
 * 因此把「展开后仍要点中的那个节点」记下来，等重建完成再选中。
 */
let pendingSelectId: string | null = null

function selectNode(index: number): void {
  const node = filtered.value.nodes[index]
  if (node === undefined) return

  // 选中一个有未显示邻居的节点时，把这些邻居一并展开。
  const neighbors = neighborIds(node.id)
  const visible = visibleIds.value
  if (neighbors.some(id => !visible.has(id))) {
    pendingSelectId = node.id
    const next = new Set(expandedIds.value)
    next.add(node.id)
    expandedIds.value = next
    return
  }

  applySelection(index)
}

/** 真正落地选中状态：高亮、打开详情、相机对准。 */
function applySelection(index: number): void {
  selectedIndex.value = index
  updateFocus(index)
  syncHighlight()
  // 相机过渡由动画循环推进，这里只需保证循环在跑。
  scene.value?.focusOn(index)
  startLoop()
}

function clearSelection(): void {
  selectedIndex.value = -1
  updateFocus(-1)
  syncHighlight()
  draw()
}

/** 某个节点 id 在全量数据里的直接邻居 id。 */
function neighborIds(id: string): string[] {
  const result: string[] = []
  for (const edge of rawEdges.value) {
    if (edge.source === id) result.push(edge.target)
    else if (edge.target === id) result.push(edge.source)
  }
  return result
}

function updateFocus(index: number): void {
  const simulation = sim.value
  if (simulation === undefined || index < 0) {
    focusSet.value = new Set()
    return
  }
  const set = new Set<number>([index])
  for (const neighbor of simulation.neighborsOf(index)) set.add(neighbor)
  focusSet.value = set
}

const selectedNode = computed<GraphNode | null>(() => {
  const node = filtered.value.nodes[selectedIndex.value]
  return node ?? null
})

// ===== 搜索命中 =====
/**
 * 搜索定位。命中主干外的节点时先展开它，
 * 记下待选中 id，等重建完成再真正选中并对准相机。
 */
function onSearchSelect(nodeId: string): void {
  const index = filtered.value.nodes.findIndex(n => n.id === nodeId)
  if (index >= 0) {
    selectNode(index)
    return
  }

  // 不在可见集：把该节点与其邻居一起放进可见集，重建后选中。
  pendingSelectId = nodeId
  const next = new Set(expandedIds.value)
  next.add(nodeId)
  expandedIds.value = next
}

function resetView(): void {
  scene.value?.fitToContent()
  startLoop()
}

function toggleType(type: string): void {
  const next = new Set(hiddenTypes.value)
  if (next.has(type)) next.delete(type)
  else next.add(type)
  hiddenTypes.value = next
}

function resetFilters(): void {
  hiddenTypes.value = new Set()
  minImportance.value = 1
  expandedIds.value = new Set()
  showAllNodes.value = false
}

const visibleCount = computed(() => filtered.value.nodes.length)
const totalCount = computed(() => rawNodes.value.length)
</script>

<template>
  <div class="graph-view">
    <div ref="containerRef" class="canvas-wrap">
      <canvas
        v-show="!loading && !error"
        ref="canvasRef"
        class="graph-canvas"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @wheel="onWheel"
        @click="onCanvasClick"
        @dblclick="onCanvasDblClick"
      />

      <!-- 标签层：内容由脚本直接写入，避免每帧触发响应式更新 -->
      <div ref="labelRoot" class="label-layer" />

      <!-- 加载 -->
      <div v-if="loading" class="status-view">
        <div class="orbit-loader">
          <div class="orbit-ring o-1" /><div class="orbit-ring o-2" /><div class="orbit-ring o-3" />
          <div class="orbit-core" />
        </div>
        <span class="status-text">加载图谱</span>
      </div>

      <!-- 错误 -->
      <div v-else-if="error" class="status-view">
        <span class="status-text">{{ error }}</span>
      </div>

      <!-- 渲染层不可用：数据已取到，但画不出来 -->
      <div v-else-if="renderError" class="status-view">
        <span class="status-text">{{ renderError }}</span>
      </div>

      <!-- 空 -->
      <div v-else-if="totalCount === 0" class="status-view">
        <span class="status-text">暂无图谱数据</span>
      </div>

      <!-- 收敛进度 -->
      <div v-else-if="settling" class="status-view progress-view">
        <span class="status-text">布局收敛 {{ settlingProgress }}%</span>
      </div>

      <!-- 工具栏 -->
      <div v-else class="toolbar">
        <GraphSearchBox :nodes="filtered.nodes" @select="onSearchSelect" />
        <button
          class="tool-btn"
          :class="{ active: !showAllNodes }"
          title="只显示结构主干（高度数或高重要度的节点）"
          @click="showAllNodes = false"
        >
          主干
        </button>
        <button
          class="tool-btn"
          :class="{ active: showAllNodes }"
          title="显示全部节点"
          @click="showAllNodes = true"
        >
          全量
        </button>
        <button
          class="tool-btn"
          :class="{ active: collapseHubs }"
          title="隐藏超级枢纽（度数 60 以上）的连线，让其余结构关系显现"
          @click="collapseHubs = !collapseHubs"
        >
          折叠枢纽
        </button>
        <button
          class="tool-btn"
          :class="{ active: showFilters }"
          title="显示或隐藏筛选面板"
          @click="showFilters = !showFilters"
        >
          筛选
        </button>
        <button class="tool-btn" title="缩放到全部内容" @click="resetView">全览</button>
      </div>

      <!-- 统计 -->
      <div v-if="!loading && !error && !renderError && totalCount > 0" class="stats">
        <span v-text="visibleCount + ' / ' + totalCount + ' 节点'" />
        <span class="stats-sep">·</span>
        <span v-text="renderedLabelCount + ' 标签'" />
      </div>

      <!-- 提示 -->
      <div v-if="!loading && !error && !renderError && totalCount > 0" class="hint">
        拖动旋转 · 滚轮缩放 · 右键平移 · 单击选中 · 双击查看关系
      </div>

      <!-- 筛选面板 -->
      <GraphFilterPanel
        v-if="!loading && !error && totalCount > 0 && showFilters"
        :legend="legend"
        :hidden-types="hiddenTypes"
        :min-importance="minImportance"
        :label-scale="labelScale"
        :visible-count="visibleCount"
        :total-count="totalCount"
        @toggle-type="toggleType"
        @update:min-importance="minImportance = $event"
        @update:label-scale="labelScale = $event"
        @reset="resetFilters"
        @close="showFilters = false"
      />

      <!-- 详情面板 -->
      <GraphDetailPanel
        v-if="selectedNode"
        :node="selectedNode"
        @close="clearSelection"
      />
    </div>
  </div>
</template>

<style scoped>
.graph-view {
  width: 100%;
  height: 100%;
  position: relative;
  background: #08080b;
}

.canvas-wrap {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
}

.graph-canvas {
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
  cursor: grab;
}

/* 标签层：覆盖在画布上方，不接收鼠标事件 */
.label-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 2;
}

.label-layer :deep(.graph-label) {
  position: absolute;
  top: 0;
  left: 0;
  white-space: nowrap;
  color: #b8b0a0;
  letter-spacing: 0.01em;
  line-height: 1;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.95), 0 0 8px rgba(0, 0, 0, 0.8);
  will-change: transform;
}

.label-layer :deep(.graph-label.is-focus) {
  font-weight: 500;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 1), 0 0 10px rgba(0, 0, 0, 0.9);
}

.label-layer :deep(.graph-label.is-edge) {
  color: #8d8471;
  letter-spacing: 0.04em;
}

/* 状态 */
.status-view {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1rem;
  pointer-events: none;
}
.status-text { color: var(--muted); font-size: 0.85rem; letter-spacing: 0.06em; }
.progress-view { z-index: 5; }

.orbit-loader {
  position: relative; width: 60px; height: 60px;
  display: flex; align-items: center; justify-content: center;
}
.orbit-core {
  width: 6px; height: 6px; border-radius: 50%; background: var(--accent);
  box-shadow: 0 0 12px color-mix(in srgb, var(--accent) 50%, transparent);
  z-index: 1;
}
.orbit-ring {
  position: absolute; inset: 0; border-radius: 50%;
  border: 1px solid transparent; opacity: 0.5;
}
.o-1 { border-color: color-mix(in srgb, var(--accent) 30%, transparent); animation: orbit-spin 2.4s linear infinite; }
.o-2 { inset: 8px; border-color: rgba(126, 226, 168, 0.25); animation: orbit-spin 1.8s linear infinite reverse; }
.o-3 { inset: 16px; border-color: rgba(243, 189, 104, 0.2); animation: orbit-spin 3s linear infinite; }
@keyframes orbit-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

/* 工具栏 */
.toolbar {
  position: absolute; top: 14px; left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 6px; z-index: 12;
  background: rgba(10, 10, 13, 0.92);
  backdrop-filter: blur(12px);
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 4px 6px;
  box-shadow: 0 12px 35px rgba(0, 0, 0, 0.25);
}

.tool-btn {
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 0.72rem;
  font-family: inherit;
  padding: 5px 12px;
  border-radius: 14px;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.18s;
}
.tool-btn:hover {
  color: var(--text);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}
.tool-btn.active {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  box-shadow: inset 0 0 0 1px var(--line-strong);
}

/* 统计 */
.stats {
  position: absolute; top: 16px; right: 18px; z-index: 11;
  display: flex; align-items: center; gap: 6px;
  font-size: 0.68rem; color: var(--muted);
  background: rgba(10, 10, 13, 0.86);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 5px 12px;
  pointer-events: none;
}
.stats-sep { opacity: 0.5; }

/* 提示 */
.hint {
  position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%);
  font-size: 0.64rem; color: var(--muted);
  letter-spacing: 0.04em;
  background: rgba(10, 10, 13, 0.84);
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 3px 14px;
  pointer-events: none;
  z-index: 2;
}
</style>
