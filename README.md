# AIToolkit

本地运行的知识图谱记忆工具，包含 FastAPI + SQLite 后端、MCP 接口、Vue 3 可视化前端与 DeepSeek Harness（DSH）记忆检索插件。

## 接入前先看

- 在 DSH 中使用：仓库自带完整插件，按「快速开始 → 在 DSH 中启用记忆检索插件」安装即可，不需要自己写接入代码。
- 在其他客户端中使用：通过 MCP 连接 `http://127.0.0.1:18000/mcp-http`，需要自行编写接入，但请先读[插件说明](integrations/dsh-memory-search/README.md)与源码，沿用它的检索、注入和去重逻辑。
- 自行实现接入时不要同步等待检索结果，会阻塞对话；检索时机、注入条数和阈值直接参考插件，效果才接近内置插件。

## 特性

- **知识图谱记忆系统**：SQLite 持久化实体、关系与事实，通过 MCP（Streamable HTTP / SSE）暴露给 DSH 等 AI 客户端，并提供 REST API。
- **项目域白名单**：实体可标注 `match_keywords`、`scope`、`project_domain`；`semantic_search` 支持按项目域过滤；DSH 插件依据思考文本累计项目域评分，高置信锁定后过滤其他项目实体。
- **DSH 记忆检索插件**：`integrations/dsh-memory-search/`，从模型思考流检索图谱记忆并注入上下文。
- **图谱可视化前端**：Vue 3 + three.js 三维力导向关系网。
- **主题系统**：前端主色一键切换并持久化到后端。

```
后端 (FastAPI + SQLite)  ──MCP──►  DSH / 其他 AI 客户端
                             │
                             ├── /api/graph/*       知识图谱 REST 端点
                             ├── /api/theme/*       主题主色持久化
                             ├── /mcp-http、/mcp/sse、/mcp-direct
                             └── 前端 Vue 3 可视化控制台
```

---

## 快速开始

### 1. 启动

双击 `start.bat`，或命令行：

```bash
python start.py
```

启动脚本会自动创建虚拟环境、安装依赖并读取 `backend/.env`（不存在则从 `.env.example` 复制）。后端启动在 `http://127.0.0.1:18000`，前端在 `http://127.0.0.1:15173`。

### 2. 验证

```bash
# 健康检查
curl http://127.0.0.1:18000/api/health

# 图谱数据
curl http://127.0.0.1:18000/api/graph/roots

# 当前主题主色
curl http://127.0.0.1:18000/api/theme
```

### 3. 连接 MCP 客户端

推荐 DSH 等客户端使用 Streamable HTTP：

| 配置项 | 值 |
|--------|-----|
| 名称 | `knowledge-graph` |
| 传输方式 | Streamable HTTP |
| 地址 | `http://127.0.0.1:18000/mcp-http` |

旧客户端仍可使用 SSE：`http://127.0.0.1:18000/mcp/sse`。也支持无状态直调 `POST /mcp-direct`。

### 4. 在 DSH 中启用记忆检索插件

先在 DSH 的 MCP 配置中注册上面的 `knowledge-graph`（名称需与插件的 `toolPrefix` 一致），然后在 AIToolkit 根目录执行：

```bash
node integrations/dsh-memory-search/install.mjs
```

脚本会把插件复制到当前 web profile 并在 `cordis.patch.yml` 中启用它。重启 DSH Web 后，插件会从模型思考流检索图谱记忆并注入上下文。

项目域白名单由插件的 `domainWhitelistMode` 控制，默认 `off`。完整配置与门控行为见 [插件 README](integrations/dsh-memory-search/README.md)。

### 5. 前端页面

打开 `http://127.0.0.1:15173`：

| 路由 | 页面 | 说明 |
|------|------|------|
| `/` | 总览 | 知识图谱与主题外观入口 |
| `/graph` | 知识图谱 | 三维力导向图谱可视化与浏览 |
| `/settings` | 系统设置 | 主题主色切换（持久化） |

---

## 功能模块

### 知识图谱记忆系统

AI 的长期记忆，由 AI 自行维护更新。支持：

- 实体（含关系声明）、事实的增删改查，以及实体历史版本与回滚
- 软删除 + 24h 自动物理清理，期间可恢复
- 本地 ONNX 向量嵌入与纯向量语义检索（Qwen3-Embedding-0.6B，1024 维）
- 固定注入（pinned）、根节点（is_root）、重要度排序、过时标注与体检
- 实体合并（去重）、邻域 BFS 查询、图谱体检、弱关联候选

### 实体匹配关键词与项目域白名单

- 实体新增三个字段：`match_keywords`（字符串数组，最多 16 个、每个 2-48 字）、`scope`（`general` / `project` / `unknown`）、`project_domain`（仅 `scope=project` 时非空）。
- 受控项目域由 `PROJECT_DOMAINS` 配置，默认：`stellaris,staraxis,qqbot,dsh_aitoolkit,blender,mc,starsector`。
- `score_project_domains(text)` 扫描活跃的 `scope=project` 实体的 `match_keywords`，按项目域统计命中关键词数并返回命中的词。同一关键词出现在多个项目域时视为歧义，不参与任何域计分；ASCII 标识符按词边界匹配，中文按子串匹配，大小写不敏感。
- `semantic_search` 新增 `project_domain` 与 `include_unknown`：传入 `project_domain` 后只保留 `scope=general`、`include_unknown=true` 时的 `scope=unknown`，以及 `project_domain` 匹配的 `scope=project` 实体；过滤发生在 `top_k` 截断之前。
- DSH 插件的白名单模式由 `domainWhitelistMode` 控制：`off`（默认，不评分不过滤）、`log`（评分并记日志，不传过滤参数）、`enforce`（高置信锁定后传过滤参数）。
- 插件在每步用上一步思考文本调用 `score_project_domains`，把各域命中数累加到 `domainScores`。`purity = top / total`，`margin = (top - second) / total`。
- 默认 `high` 门槛为 `top >= 10`、`purity >= 0.85`、`margin >= 0.70`；`medium` 门槛为 `top >= 3`、`purity >= 0.60`、`margin >= 0.30`。达到 high 后锁定 `activeDomain`，锁定后保持；只有另一域连续 `domainSwitchConfirmSteps`（默认 2）步达到 high 且成为 top 才切换。
- 没有思考文本的步骤保留已有累计与锁定；评分调用失败时该步按未过滤处理。

### 主题系统

前端提供 9 种预设主色 + 自定义 hex，切换后实时派生全站配色并持久化到 `backend/data/theme.json`。

---

## 项目结构

```
AIToolkit/
├── start.bat / start.py          # 一键启动（后端 18000 + 前端 15173）
├── README.md
├── AGENTS.md / BUGLOG.md         # 项目开发约定与已知坑
├── integrations/
│   └── dsh-memory-search/        # DSH 记忆检索插件（安装脚本、源码、自测）
├── backend/
│   ├── .env / .env.example       # 配置（.env 不入库）
│   ├── requirements.txt
│   └── app/
│       ├── main.py               # FastAPI 入口：CORS、lifespan、路由挂载、MCP 端点
│       ├── mcp_server.py         # MCP 工具定义（Streamable HTTP / SSE / direct）
│       ├── api/
│       │   ├── graph.py          # 图谱 REST 端点（直调 core/graph）
│       │   └── theme.py          # 主题主色持久化
│       └── core/
│           ├── db.py             # SQLite 连接 + init_db + 自动清理
│           ├── graph.py          # Facade（re-export graph_crud/semantic_search/recall/view 等）
│           ├── graph_crud.py     # 实体/关系/事实 CRUD、软删除、合并、邻域、历史
│           ├── graph_health.py   # 图谱体检
│           ├── weak_link.py      # 弱关联候选
│           ├── domain_match.py   # 项目域关键词匹配与计分
│           ├── embedding.py      # 本地 ONNX 嵌入模型（Qwen3-Embedding-0.6B，1024 维）
│           ├── semantic_search.py # 纯向量语义检索与项目域过滤
│           ├── recall.py         # 实体向量回填与自愈刷新
│           ├── graph_view.py     # 前端可视化专用查询
│           ├── memory.py         # 业务编排与字段校验
│           ├── config.py         # pydantic-settings 配置（加载 .env）
│           └── logger.py         # 日志
└── web/aitoolkit/
    ├── vite.config.ts            # proxy /api → 127.0.0.1:18000
    └── src/
        ├── api/graph.ts          # 图谱 REST 客户端
        ├── components/
        │   ├── AppShell.vue      # 左侧栏导航 + 内容布局
        │   └── graph/            # 图谱可视化组件（three.js）
        ├── stores/theme.ts       # 主题状态（主色持久化）
        ├── router/index.ts       # /、/graph、/settings
        └── views/                # HomeView / GraphPageView / SettingsView
```

---

## 数据表结构

知识图谱数据存放在 `backend/data/graph.db`（SQLite）。核心表包括 `entities`、`relation_index`、`facts` 与 `entity_history`。

### `entities` — 实体主表

字段作用、限制与 MCP 写入方式统一见[实体字段说明](#实体字段说明)，表内只列存储类型。

| 列名 | 类型 |
|------|------|
| `id` | INTEGER PK |
| `name` | TEXT UNIQUE |
| `type` | TEXT NOT NULL |
| `content` | TEXT |
| `summary` | TEXT |
| `keywords` | TEXT |
| `relations` | TEXT |
| `properties` | TEXT |
| `importance` | INTEGER |
| `pinned` | INTEGER |
| `is_root` | INTEGER |
| `stale_check` | INTEGER |
| `match_keywords` | TEXT NOT NULL DEFAULT '[]' |
| `scope` | TEXT NOT NULL DEFAULT 'unknown' |
| `project_domain` | TEXT |
| `created_at` / `updated_at` | TEXT |
| `deprecated_at` | TEXT |
| `stale_marked_at` / `verified_until` | TEXT |
| `embedding` | TEXT |

### `relation_index` — 关系索引（由 `entities.relations` 自动派生）

| 列名 | 类型 | 说明 |
|------|------|------|
| `entity_name` | TEXT | 关系发出者 |
| `target_name` | TEXT | 关系接收者 |
| `rel_type` | TEXT | 关系类型，如 "包含"、"了解"、"依赖" |
| `deprecated_at` | TEXT | NULL=有效，有值=目标实体已被软删 |

主键 `(entity_name, target_name, rel_type)`。索引 `idx_ri_target` / `idx_ri_dep`。

### `facts` — 独立事实（可关联多个实体）

| 列名 | 类型 | 说明 |
|------|------|------|
| `id` | INTEGER PK | 自增 ID |
| `content` | TEXT | 事实内容 |
| `type` | TEXT | 事实类型，默认 `"fact"` |
| `ts` | TEXT | 创建时间戳 |
| `about_entities` | TEXT | JSON 数组，关联的实体名称列表 |
| `deprecated_at` | TEXT | 软删除时间，NULL=有效 |

### `entity_history` — 实体历史快照

每个实体默认保留最近 5 版就地修改前的文本快照（`ENTITY_HISTORY_VERSIONS` 可调），不存向量。`entity_history` 查看各版摘要或全文，`rollback_entity` 回滚；回滚前会先把当前状态再存一版，`facts` 的归属不随回滚还原。

### 关系说明

- **关系由发起者维护**：每个实体在自己的 `relations` JSON 中声明指向哪个实体、什么关系，存储时只保存目标 id 与关系类型。
- **自动索引**：写入实体时 `refresh_relation_index()` 自动将关系同步到按名字存储的 `relation_index` 表，查询不走 JSON 解析。
- **软删除联动**：实体被软删时，出边直接删除，入边标记 `deprecated_at`；恢复时入边清标记、出边重建。
- **24h 自动清理**：`cleanup_expired()` 定时物理删除过期数据，清除前写入 `tombstones` 供追溯。

---

## MCP 工具参考

通过 MCP 暴露 21 个知识图谱工具。

| 工具 | 作用 |
|------|------|
| `get_entity` | 按名称读取单个实体的完整字段 |
| `get_entities` | 批量读取实体（命中与缺失名单） |
| `semantic_search` | 纯向量语义检索，可按项目域过滤 |
| `score_project_domains` | 按实体 `match_keywords` 给文本按项目域计分 |
| `save_to_graph` | 写入或更新实体、事实 |
| `list_memory` | 类型骨架浏览 |
| `list_pinned` | 列出固定注入实体 |
| `list_entities` | 分页列出实体 |
| `update_memory` | 原地更新实体或事实 |
| `batch_update_memory` | 批量改类型、重要度、过时标注、软删除 |
| `delete_from_graph` | 软删除实体或事实 |
| `restore_memory` | 恢复软删除内容 |
| `list_deprecated` | 列出待清理的软删除内容 |
| `list_tombstones` | 查看已物理清除的墓碑记录 |
| `merge_entities` | 合并重复实体（支持 `preview` 干跑） |
| `graph_health_check` | 图谱体检（重复、过时、类型、悬空关系、lint） |
| `weak_links` | 弱关联候选干跑（只读报告，不写关系） |
| `mark_verified` | 批量写入或清除过时标注 |
| `entity_history` | 查看实体历史版本 |
| `rollback_entity` | 回滚实体到历史版本 |
| `backfill_embeddings` | 回填或刷新实体向量 |

### 实体字段说明

实体共 21 个字段。下表汇总每个字段的作用、限制与写入方式；「进检索编码」指是否参与 `semantic_search` 的向量文本。

| 字段 | 作用与限制 | 进检索编码 | MCP 写入 |
|------|------------|------------|----------|
| `id` | 自增主键，关系内部按 id 指向目标实体；改名不换 id | 否 | 系统生成 |
| `name` | 唯一标识，`get_entity` 与关系按它定位；软删除的实体仍占用名称 | 是（重复 2 次加权） | `save_to_graph` 按名新增或更新；`update_memory` 传 `name` 改名 |
| `type` | 实体类型，如 `User` / `Project` / `AI` | 是（附一次，弱信号） | 可写 |
| `content` | 正文，长度不限，仅作命中后的阅读原料 | 否；`summary` 为空时取前 400 字兜底 | 可写（`save_to_graph` 必填；`update_memory` 整体覆盖或 `content_replace`） |
| `summary` | 检索摘要，开头写结论；只取前 800 字，超出部分不参与编码且不报错；新实体不传时自动取正文首段，已有实体不传保留原摘要 | 是（主料，最多 800 字） | 可写 |
| `keywords` | 检索别名与口语说法，只写正文里没有的说法；最多 8 个、每个 24 字内 | 是 | 可写 |
| `relations` | 关系声明，入参 `[{name, rel}]`，库内存 `{id, rel}`；传空数组清空 | 是（目标名与关系类型） | 可写（`save_to_graph`；`update_memory` 全量替换，增删用 `add_relations` / `remove_relations`） |
| `properties` | 自定义附加属性（JSON 对象） | 否 | 可写（`save_to_graph`；`update_memory` 按键合并，删键用 `remove_property_keys`，整体覆盖用 `replace_properties`） |
| `importance` | 重要度 1–10；不参与语义检索排序，用于固定注入排序与前端视觉；写入不传时每次 +1 | 否 | 可写（`save_to_graph` 节点或顶层；`update_memory` 用 `entity_importance`） |
| `pinned` | 固定记忆标记，`true` 的实体进入 DSH 插件的固定注入通道；不参与语义检索排序 | 否 | 可写（`save_to_graph` 顶层；`update_memory` 用 `entity_pinned`） |
| `is_root` | 根节点标记，`/api/graph/roots` 据此列出 | 否 | 可写（`save_to_graph` 节点或顶层；`update_memory` 用 `entity_root`） |
| `stale_check` | 是否参与过时检查，默认 true；置 false 的实体永不标注过时 | 否 | 可写（`save_to_graph` 节点；`update_memory` 用 `entity_stale_check`） |
| `match_keywords` | 项目域计分（`score_project_domains`）的匹配词；默认最多 16 个、每个 2–48 字 | 否 | 可写（`save_to_graph`、`update_memory`；空数组清空） |
| `scope` | 适用范围：`general` / `project` / `unknown`（默认 `unknown`）；决定按 `project_domain` 过滤时是否保留该实体 | 否 | 可写 |
| `project_domain` | 受控项目域，只在 `scope=project` 时非空；列表由 `.env` 的 `PROJECT_DOMAINS` 配置 | 否 | 可写 |
| `created_at` | 创建时间 | 否 | 系统维护 |
| `updated_at` | 最后修改时间 | 否 | 系统维护 |
| `deprecated_at` | 软删除时间，NULL 表示有效；超过保留窗口后物理清理 | 否 | 系统维护（`delete_from_graph` 软删、`restore_memory` 恢复） |
| `stale_marked_at` | 过时标注时间 | 否 | 系统维护（`mark_verified`、`batch_update_memory` 写入或清除） |
| `verified_until` | 核实有效期，过时判定优先按它 | 否 | 系统维护（同上） |
| `embedding` | 实体向量与内容指纹（1024 维 JSON） | 向量本身 | 系统维护（不能直接写；`backfill_embeddings` 回填刷新） |

向量指纹只覆盖 `name`、`type`、`summary`（为空时是兜底取用的 `content` 前 400 字）、`keywords`、`relations`，改写这些字段会在下次检索时按需重算该实体的向量。其余字段不参与编码，改了不会重算，也不影响检索排序；`content` 在 `summary` 非空时不进编码，改正文只改命中后的阅读内容。

### `get_entity` / `get_entities`

- `get_entity(name)`：返回实体的全部字段（见[实体字段说明](#实体字段说明)），另带 `stale`（达到过时阈值才有）。
- `get_entities(names)`：返回 `found` 与 `missing` 两份名单，每条命中含完整字段。

### `semantic_search`

| 参数 | 类型 | 说明 |
|------|------|------|
| `query` | string | 用户原始文本，不做预处理（必填） |
| `top_k` | int | 返回结果数（默认 10） |
| `min_cosine` | float | 最低余弦，默认 0.0 不过滤；阈值随嵌入模型标定 |
| `with_diagnostics` | bool | 是否返回 `arms` 与 `vector_arm` 摘要（默认 true） |
| `project_domain` | string | 可选项目域白名单；传值时只留 `general`、允许的 `unknown` 与匹配域 `project` 实体 |
| `include_unknown` | bool | 传 `project_domain` 时是否保留 `scope=unknown`（默认 true） |

返回 `list[dict]`，每项包含 `entity`、`type`、`importance`、`pinned`、`cosine`。带 `project_domain` 时，`vector_arm` 包含 `whitelist_domain`、`include_unknown`、`filtered_by_scope`。模型不可用时返回带 `model_available: false` 的错误项。

### `score_project_domains`

| 参数 | 类型 | 说明 |
|------|------|------|
| `text` | string | 要判断归属项目域的原始文本（必填） |

输入 `StarAxis UE 5.9 RTS 客户端镜头与单位框选移动开发` 时返回：

```json
{
  "counts": {"stellaris": 0, "staraxis": 2, "qqbot": 0, "dsh_aitoolkit": 0, "blender": 0, "mc": 0, "starsector": 0},
  "matched": {"stellaris": [], "staraxis": ["rts", "staraxis"], "qqbot": [], "dsh_aitoolkit": [], "blender": [], "mc": [], "starsector": []}
}
```

`counts` 与 `matched` 始终包含全部受控项目域。只统计 `scope=project` 且 `project_domain` 受控的活跃实体；歧义关键词不参与计分。ASCII/标识符按词边界匹配，中文按子串匹配，大小写不敏感。只读。

### `save_to_graph`

| 参数 | 类型 | 说明 |
|------|------|------|
| `nodes` | GraphNode[] | 要新增/更新的实体 |
| `facts` | GraphFact[] | 要关联的事实 |
| `importance` | int(1-10) | 统一重要度；节点自带 `importance` 时以节点为准 |
| `pinned` | bool | 是否固定注入 |
| `is_root` | bool | 是否设为根节点 |

`GraphNode` 的字段含义、限制与写入方式见[实体字段说明](#实体字段说明)，其中 `name`、`type`、`content` 必填。不传或传 `None` 的字段保留旧值；`match_keywords` 传空数组清空。`scope=project` 必须同时给受控的 `project_domain`，`general`/`unknown` 时 `project_domain` 必须为空。

### `update_memory`

| `target_type` | `target` | `updates` 可用字段 |
|---------------|----------|--------------------|
| `fact` | 事实数字 ID | `content`、`type`、`about_entities` |
| `entity` | 实体名称 | `type`、`properties`、`content`、`relations`、`summary`、`keywords`、`match_keywords`、`scope`、`project_domain`、`name` |
| `entity_importance` | 实体名称 | `importance`（1-10） |
| `entity_pinned` | 实体名称 | `pinned`（true/false） |
| `entity_root` | 实体名称 | `is_root`（true/false） |
| `entity_stale_check` | 实体名称 | `stale_check`（true/false） |

`target_type=entity` 时还支持部分修改：`properties` 按键合并、`remove_property_keys` 删键、`replace_properties` 整体覆盖；`relations` 全量替换、`add_relations` / `remove_relations` 增删；`content_replace={old, new}` 只改正文中唯一命中的一段。字段是否参与检索编码见[实体字段说明](#实体字段说明)。

### `merge_entities` / `entity_history` / `rollback_entity`

- `merge_entities(source, target, preview=false)`：把源实体的关系、事实关联和属性迁移到目标实体，然后软删除源实体。`preview=true` 只干跑并报告冲突。
- `entity_history(name, version=null, limit=null)`：不传 `version` 列出历史版本摘要；传 `version` 返回该版全文。
- `rollback_entity(name, version, dry_run=true, new_name=null)`：默认只输出 diff，不写库；确认后传 `dry_run=false` 执行。

---

## REST API 端点

### 图谱查询（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/graph` | 全量图谱（节点+边） |
| GET | `/api/graph/roots` | 根实体列表（is_root=1） |
| GET | `/api/graph/children?type=&name=` | 子节点 |
| GET | `/api/graph/facts?type=&name=` | 实体关联事实 |
| GET | `/api/graph/orphans` | 无关联的孤岛实体 |
| GET | `/api/graph/entities` | 分页列出实体（offset / limit / type / include_content） |
| GET | `/api/graph/health` | 图谱体检（可用 `checks` 只跑部分检查） |
| GET | `/api/graph/entities/history` | 实体历史版本（只读） |
| GET | `/api/graph/weak-links` | 弱关联候选干跑（只读） |

### 主题（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/theme` | 当前主题主色 `{"accent":"#d4af37"}` |
| PUT | `/api/theme` | 保存主色，body `{"accent":"#rgb|#rrggbb"}`，持久化到 `backend/data/theme.json` |

### 服务健康

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 返回 `{"status":"ok"}` |

### MCP 端点

| 路径 | 协议 | 说明 |
|------|------|------|
| `POST /mcp-http` | Streamable HTTP | DSH 等客户端推荐端点 |
| `GET /mcp/sse` | SSE | 长连接入口 |
| `POST /mcp/messages/?session_id=xxx` | JSON-RPC | SSE 会话消息 |
| `POST /mcp-direct` | JSON-RPC | 无状态单次调用（不依赖 SSE 连接） |

---

## 配置（backend/.env）

`.env` 不会提交到 Git，缺失时 `start.py` 会自动从 `.env.example` 复制。后端配置见 `backend/app/core/config.py` 与 `backend/.env.example`：

| 变量 | 说明 |
|------|------|
| `FILE_TOOL_WHITELIST` | 文件操作工具白名单（逗号分隔） |
| `DEPRECATED_RETENTION_HOURS` | 软删除内容保留窗口，默认 24 小时 |
| `ENTITY_HISTORY_VERSIONS` | 每个实体保留的历史版本数，默认 5 |
| `DUP_SIMILARITY_THRESHOLD` / `DUP_WATCH_THRESHOLD` | 体检重复候选阈值，默认 0.85 / 0.80 |
| `STALE_DAYS_WARN` / `STALE_DAYS_ALERT` | 体检过时阈值，默认 90 / 180 天 |
| `WEAK_LINK_TOP_K` / `WEAK_LINK_MIN_COSINE` / `WEAK_LINK_AUTO_COSINE` / `WEAK_LINK_DEGREE_CAP` | 弱关联候选的最近邻数、余弦下限、自动写入阈值、度数上限 |
| `WEAK_LINK_DUP_CONTENT_COSINE` / `WEAK_LINK_DUP_NAME_SIMILARITY` | 弱关联里疑似重复的分流阈值 |
| `MATCH_KEYWORDS_MAX_COUNT` / `MATCH_KEYWORDS_MAX_CHARS` / `MATCH_KEYWORDS_MIN_CHARS` | 匹配关键词条数与长度限制，默认 16 / 48 / 2 |
| `PROJECT_DOMAINS` | 受控项目域，逗号分隔，默认 `stellaris,staraxis,qqbot,dsh_aitoolkit,blender,mc,starsector` |

插件的检索阈值、`domainWhitelistMode` 等配置在 DSH profile 的 `cordis.patch.yml` 的 `memory-search` 块中，说明见 [插件 README](integrations/dsh-memory-search/README.md)。

---

## 数据流

- **MCP 路径**：`mcp_server.py` → `core/memory` → `core/graph.crud|semantic_search|recall|view` 与 `core/domain_match` → `core/db` → SQLite
- **REST 路径**：`api/graph.py` → `core/memory` → 同上
- **前端可视化**：`api/graph.py` → `core/graph_view` → `core/db` → SQLite
- **主题**：`stores/theme.ts` → `/api/theme` → `backend/data/theme.json`
- **记忆检索插件**：DSH 思考流 → `semantic_search` / `score_project_domains` → MCP → 知识图谱

---

## 注意事项

- 所有地址用 `127.0.0.1`，不用 `localhost`（Windows IPv6 问题）
- 详情见 `BUGLOG.md`
