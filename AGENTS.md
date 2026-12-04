# 通用规则

本文件是 G:\games\AIToolkit 的工作区指令文件。通用规则正文以知识图谱为唯一存放处，本节只留要点短句并括注实体名，用 `get_entities` 取正文；项目专属规则见下一节。

## 全局技能

本机用户级 skill 的清单、加载时机与适用范围以图谱实体「全局技能清单」为准，本节按需同步：只列本工作区用得上的 skill，不要求与其他工作区一致。技能目录由 DSH 自动注入，本节只登记需要主动加载的入口。

写入记忆前必须先加载 `knowledge-graph-write`，不得凭印象直接调用 save_to_graph、update_memory、batch_update_memory 等写入工具。

改动文件、代码、配置前必须先加载 `requirement-workflow`。

写文档、写注释、写提交信息或工坊说明前必须先加载 `doc-and-comment-standards`。

## 中文思维

用中文思维完成所有任务：内部推理、对话回复、方案与汇报一律用中文，不先用英文想再翻译过来；仅用户明确使用其他语言、或需要引用特定技术术语时例外（实体：中文思维、对话使用中文）。

## 先查知识图谱

信息获取按四级通道排序：知识图谱记忆、询问用户、网络搜索、实际文件；前一条取不到所需答案才走下一条，记忆命中且表述确定就直接采用，现场证据与记忆冲突时以现场为准（实体：不猜测原则、已有记录直接采用原则、过时记忆现场更新原则）。本机已关闭固定记忆注入与用户输入触发的检索注入，任何环境都要主动检索，不要等自动注入。

规则入口是实体「记忆使用原则（合并）」，其中列出全部细则实体的实体名与各自管什么，按名用 `get_entities` 取正文。

动手写新文件、新功能、新脚本之前，先按任务关键词检索图谱、现有仓库与网络有没有现成实现，确认没有才自己写；命中已有实现时优先复用并在回复里说明来源（实体：先检索后动手原则）。

长期记忆与工作记录统一写入知识图谱，不使用每日日志 markdown 文件；写入的记忆开头标注环境前缀，取值四选一：【WorkBuddy】【DSH】【本机】【通用】。写入三条硬约束：一个事件写一个记忆，禁止多事件混装；正文总长不超 800 字且前 400 字必须是完整结论；禁止在正文里写「用户说 xxx」这类来源转述（实体：记忆存储偏好：统一写入知识图谱、知识图谱标注环境规范、一事一条：实体正文禁止多事件混装、记忆正文长度上限：前400字必须是完整结论、禁止在记忆正文里转述用户言行）。

## 工作流程

任何需求到手先问用途、需求边界与具体内容；提问频率不受限制，不得以「避免打扰」为由跳过确认（实体：需求前置确认原则、AI 提问不受限：不得以避免打扰为由跳过确认）。

文件、代码、配置的修改开工前先加载 `requirement-workflow` skill，按其中的五步流程执行：提出需求，先粗问一轮边界再调查，对齐需求并清除模糊点，给出修改方案，用户确认后开始任务。该 skill 是执行入口，流程真源为图谱实体 `workflow-before-edit`，本节不再复述流程细节；无 skill 机制的环境直接按该实体执行。用户确认是最低门槛。改动同时满足只落在已存在文件的已有内容上、不新建文件、不改变行为语义、不需跨文件联动四项时，可走精简路径，只用一句话说明再动手（实体：workflow-before-edit、requirement-workflow 用户级 skill）。

只读与当前任务直接相关的文件，禁止无目标遍历（实体：最小范围调查原则、读文件限制原则）。备份只在未受 git 跟踪且改动不可逆时才做，未受版本控制的工作区指令文件改写前必须原地留副本（实体：数据变更前先备份原则、未受版本控制的工作区指令文件改写前必须备份）。git commit 与 push 前必须做密钥泄漏检查（实体：Git 提交前安全检查规范）。

遇阻或能力不足时先停下来判断方向再开口，不闷头反复试错（实体：遇阻先问用户、共同工作与主动求助原则）。写入或删除文件、改写 git 历史、删除或合并图谱实体、改动规则类实体一律先问再执行（实体：先确认再动手原则）。

验收分两类：语法检查 0 ERROR、diff 只增不删、BOM 与行尾的字节级核对、文件能否被正确解析，由 AI 自证并给出证据；游戏内表现、error.log 实机结果、画面与手感、UI 布局一律不得由 AI 宣布验收通过，只能报「已实施，待你实机验收」（实体：workflow-before-edit）。汇报前必须核对实际落地内容，区分已落地与待验收（实体：汇报前核对实际改动）。

规则冲突以更具体、更严格者为准，仍无法判定问用户（实体：规则冲突裁决：以更严格者为准，仍无法判定问用户）。

# 项目规则

## 启动
- 双击 `start.bat`（后端 18000 + 前端 15173 一起启动）

## 语法检查
本项目未配置 ESLint / Prettier / Ruff，校验靠类型检查与构建，两项都要 0 ERROR 才算通过。

- 类型检查：`cmd /c "npx vue-tsc --build --noEmit"`（workdir: `web\aitoolkit`）
- 构建检查：`cmd /c "npx vite build"`（workdir: `web\aitoolkit`）
- 后端导入检查：`python -c "import app"`（workdir: `backend`，用 `backend\.venv\Scripts\python`）
- 安装依赖：pip 用 `backend\.venv\Scripts\pip`，npm 用 `cmd /c npm`（Windows 下 subprocess 调 npm/npx 必须走 `cmd /c`，见 BUGLOG.md 第 2 条）
- 已知误报：暂无记录

## 项目结构
```
AIToolkit/
├── start.bat / start.py       # 单终端启动
├── AGENTS.md                  # Reasonix 项目记忆
├── BUGLOG.md                  # 已知坑记录
├── backend/
│   ├── .env                   # 配置
│   ├── app/
│   │   ├── main.py            # FastAPI 入口，CORS，lifespan
│   │   ├── mcp_server.py      # MCP SSE 端点，直调 core/memory
│   │   ├── api/graph.py       # 图谱 REST 端点，直调 core/memory
│   │   ├── core/
│   │   │   ├── db.py          # SQLite 连接 + init_db + 自动清理
│   │   │   ├── graph.py       # Facade（re-export graph_crud/semantic_search/recall/view）
│   │   │   ├── graph_crud.py  # 实体/关系/事实 CRUD、软删除、合并、邻域 BFS、pinned 实体
│   │   │   ├── embedding.py   # 本地 ONNX 嵌入模型（Qwen3-Embedding-0.6B，1024 维）
│   │   │   ├── semantic_search.py # 纯向量语义检索（原始文本 → 全库余弦）
│   │   │   ├── recall.py      # 实体向量回填与自愈刷新
│   │   │   ├── graph_view.py  # 前端可视化专用查询
│   │   │   ├── memory.py      # 业务编排（格式化 + 调 graph 子模块）
│   │   │   ├── config.py      # pydantic-settings 配置
│   │   │   ├── config_loader.py # graph_config.yaml 加载器
│   │   │   ├── graph_config.yaml # 图谱配置
│   │   │   └── logger.py      # 日志
│   │   └── models/
│   │       └── graph_tool.py  # 请求/响应 Pydantic 模型
│   └── requirements.txt
└── web/aitoolkit/
    ├── vite.config.ts          # proxy /api → 127.0.0.1:18000
    └── src/
        ├── api/graph.ts        # 图谱 API 客户端
        └── components/graph/   # 图谱可视化（三维力导向关系网，three.js 渲染）
            ├── GraphView.vue        # 编排：主干筛选、交互、面板开关
            ├── GraphDetailPanel.vue # 实体详情（双击节点打开）
            ├── GraphFilterPanel.vue # 类型与重要度筛选
            ├── GraphSearchBox.vue   # 搜索定位（Ctrl+F）
            ├── graphTheme.ts        # 类型配色、图例汇总、层级关系判定
            └── layout/
                ├── forceSim.ts      # 三维力导向内核（斥力/弹簧/向心 + 退火）
                ├── octree.ts        # Barnes-Hut 八叉树，斥力 O(n log n)
                ├── labels.ts        # 标签分级与屏幕矩形避让
                └── scene3d.ts       # three.js 场景：神经元光点、突触连线、信号脉冲、拾取与投影
```

## 图谱可视化约定
- 维度为三维，渲染用 three.js；节点是一个 Points，边是一个 LineSegments，各一次绘制调用
- 视觉按神经网络组织：节点为发光神经元（重要度驱动核心紧实度与亮度），边为突触，交互时沿边流动信号脉冲；静止时脉冲归零且停帧
- 默认只显示结构主干（度数 ≥15 或重要度 ≥9，实测 199 个节点），其余为挂载在主干上的叶子，按需展开；切换按钮为「主干 / 全量」
- 主干门槛是量出来的，几档实测：度数≥10 或 重要度≥8 得 513 节点但 42% 是单边叶子、布局呈放射状；度数≥10 且 重要度≥8 得 62 节点但碎成 20 个孤立块；度数≥15 或 重要度≥9 得 199 节点、最大连通分量 131，取这一档。门槛用「或」不用「且」，取交集会砍掉中间层把图切碎
- 图谱存在度数 266 的超级枢纽（`stellaris_godie MOD`），它的连线会把布局拉成放射状。工具栏「折叠枢纽」可隐藏度数 ≥60 的节点的连线，只改显示不改数据；真正的数据层分层需要新建中间子系统节点再改挂，单纯删直连只能解决 20 条（见图谱实体「stellaris_godie hub 剪枝」）
- 度数必须按全量数据算。若按筛选后的子集算，叶子永远进不了主干，就再也看不到了
- 交互分层：悬停只改光标形状，不做任何高亮或淡化；单击用于拖拽；双击才进入重点显示（高亮一跳邻域与关联边、打开详情面板）
- 布局参数经真实数据（3359 节点 / 4457 条边）实测选定，调参须复验：节点视觉重叠为 0、各规模下弹簧力方向正常、主干单帧远低于 16.7ms
- 弹簧力的距离上限只与理想边长挂钩，绝不与节点数挂钩，否则筛选到少量节点时弹簧力会整体反转成推远（详见 BUGLOG.md 第 10 条）
- 力导向图按度数衰减弹簧强度、按度数加权向心力，孤立节点自然落在外围，不做单独处理
- 布局内核的力参数不随节点数缩放。三维下斥力按平方反比累计，节点越多边长越长；实测全量规模下边长约为理想值的 1.7 倍、主干约 1.45 倍，仍在可读范围，故不做归一化
- 收敛方式按规模分流：1400 节点以下同步跑完直接出图；以上交给动画循环分帧推进并显示进度，避免主线程白屏数秒
- `/api/graph` 只返回 nodes 与 edges；事实详情由 `/api/graph/facts` 按实体查询
- 筛选后重建布局沿用已有坐标，避免整张图跳变

## 架构约定
- 知识图谱记忆 = MCP 工具（function call），非外部 pipeline
- MCP 端点直调 `core/memory`，REST 端点直调 `core/memory`
- `core/graph.py` 是 facade，实际逻辑拆分在 `graph_crud/semantic_search/recall/view/db` 五个模块；字面检索引擎（graph_search.py）与生成式抽词链已删除，检索只走向量
- 前端仅用于知识图谱可视化，无 LLM 聊天功能
- 所有地址用 `127.0.0.1`，不用 `localhost`（Windows IPv6 问题）
- 前端无 emoji，暗色主题，左侧栏悬停展开，`v-text` 不用 `v-html`

## 数据流原则
- **点到点直通**：MCP/REST 端点 → `core/memory` 编排 → `core/graph.crud|semantic_search|recall|view` → `core/db` → SQLite
- 前端仅用于知识图谱可视化，直接消费 `/api/graph/*` REST 数据

## 已知坑
见 BUGLOG.md，重点：
- Windows subprocess 调 npm/npx 必须走 `cmd /c`
- Vite proxy target 写 `127.0.0.1` 不写 `localhost`

## 路径约定
- 工作区根目录：`G:\games\AIToolkit`；前端子目录：`web\aitoolkit`；后端子目录：`backend`
- 后端服务：`http://127.0.0.1:18000`，REST 前缀 `/api/graph/*`，MCP 端点为 streamable HTTP `/mcp-http`
- 前端服务：`http://127.0.0.1:15173`，Vite proxy 把 `/api` 转发到 127.0.0.1:18000
- Python 解释器与 pip 固定在虚拟环境内：`backend\.venv\Scripts\python`、`backend\.venv\Scripts\pip`
- 日志：`logs\backend.log`、`logs\frontend.log`、`logs\backend_restart.log`、`logs\backend_restart_err.log`
- 所有地址一律写 `127.0.0.1`，不写 `localhost`（Windows IPv6 问题，见 BUGLOG.md 第 1 条）
- 调用示例：`cmd /c "npx vue-tsc --build --noEmit"`，workdir 为 `web\aitoolkit`
- 调用示例：`.venv\Scripts\python -c "import app"`，workdir 为 `backend`
