# AIToolkit

本地运行的 AI 知识图谱工具集，包含后端、可视化前端与 DeepSeek Harness（DSH）记忆检索插件。

## 特性

- **知识图谱记忆系统**：SQLite 持久化实体、关系与事实，通过 MCP（Streamable HTTP / SSE）暴露给 DSH 等 AI 客户端，并提供 REST API。
- **DSH 记忆检索插件**：`integrations/dsh-memory-search/`，从模型思考流检索图谱记忆并注入上下文，随本仓库一起分发。
- **手机负载监控**：通过 SSH 只读采样手机 `/proc` 数据（CPU / 内存 / 磁盘 / 进程 / 负载），不执行进程操作。
- **Windows 服务器性能监控**：通过 SSH 只读采集 Windows 服务器性能数据。
- **MC 服务器控制台**：RCON 直连执行 `list`、`stop`、`spark tps` 等命令，需要网页访问密码。
- **主题系统**：前端主色一键切换并持久化到后端。
- **前端可视化控制台**：暗色主题、无 emoji，内置总览 / 手机监控 / Windows 监控 / 知识图谱 / 网页工具 / 小游戏 / 系统设置等页面。

```
后端 (FastAPI + SQLite)  ──MCP──►  DSH / 其他 AI 客户端
                             │
                             ├── /api/graph/*       知识图谱 REST 端点
                             ├── /api/phone/*       手机负载监控 REST 端点
                             ├── /api/win/*         Windows 性能监控 REST 端点
                             ├── /api/mc/*          MC 服务器控制台 REST 端点
                             ├── /api/theme/*       主题持久化 REST 端点
                             └── 前端 Vue3 可视化控制台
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

# 手机负载
curl http://127.0.0.1:18000/api/phone/status

# Windows 服务器性能
curl http://127.0.0.1:18000/api/win/status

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

脚本会把插件复制到当前 web profile 并在 `cordis.patch.yml` 中启用它。重启 DSH Web 后，插件会从模型思考流检索图谱记忆并注入上下文。插件的详细配置见 `integrations/dsh-memory-search/README.md`。

### 5. 前端页面

打开 `http://127.0.0.1:15173`：

| 路由 | 页面 | 说明 |
|------|------|------|
| `/` | 总览 | 本地节点运行概览 |
| `/phone-monitor` | 手机运行态势 | 手机 CPU / 内存 / 磁盘 / 进程实时曲线 |
| `/win-monitor` | Windows 服务器监控 | Windows 服务器性能曲线 |
| `/graph` | 知识图谱 | 图谱可视化与浏览 |
| `/tools` | 网页工具 | 工具中心与 MC 控制台 |
| `/games` | 小游戏 | 休闲模块 |
| `/settings` | 系统设置 | 主题主色切换（持久化） |

---

## 功能模块

### 知识图谱记忆系统

AI 的长期记忆，由 AI 自行维护更新。支持：

- 实体（含关系声明）、事实的增删改查
- 软删除 + 24h 自动物理清理，期间可恢复
- 本地 ONNX 向量嵌入与纯向量语义检索（Qwen3-Embedding-0.6B，1024 维）
- 固定注入（pinned）、根节点（is_root）、重要度排序
- 实体合并（去重）、邻域 BFS 查询、图谱体检、弱关联候选

### 手机负载监控

通过 SSH 只读读取手机 `/proc` 数据：

- CPU 使用率、内存 / 交换分区、磁盘占用、负载、运行时间、核心数
- 进程列表（CPU / 内存占用 Top）、历史曲线
- 连接失败自动重连，连不上时返回 `ok=false`，不影响任何进程

手机锁屏 / 后台时 Android 会限制读取全局 `/proc`（`stat` / `loadavg` / `net` 等），此时这些指标为空，内存 / 磁盘 / 进程表仍可用。

> SSH 凭据通过 `backend/.env` 的 `PHONE_*` 配置，见下文“配置”。

### Windows 服务器性能监控

通过 SSH + PowerShell 只读采集 Windows 服务器 CPU、内存、磁盘与进程数据，结果通过 `/api/win/status` 与 `/api/win/series` 提供。

### MC 服务器控制台

通过 Minecraft RCON 执行服务端命令。该入口可执行操作，访问密码通过 `backend/.env` 的 `MC_WEB_AUTH` 设置，请求需带 `X-MC-Auth` 头。

### 主题系统

前端提供 9 种预设主色 + 自定义 hex，切换后实时派生全站配色并持久化到 `backend/data/theme.json`。

---

## 项目结构

```
AIToolkit/
├── start.bat / start.py          # 一键启动（后端 18000 + 前端 15173）
├── AGENTS.md                     # 项目开发记忆
├── BUGLOG.md                     # 已知坑记录
├── integrations/
│   └── dsh-memory-search/        # DSH 记忆检索插件源码与安装脚本
├── backend/
│   ├── .env / .env.example       # 配置（.env 不入库）
│   ├── requirements.txt
│   └── app/
│       ├── main.py               # FastAPI 入口：CORS、lifespan、路由挂载、MCP 端点
│       ├── mcp_server.py         # MCP 工具定义（Streamable HTTP / SSE / direct）
│       ├── api/
│       │   ├── graph.py          # 图谱 REST 端点（直调 core/graph）
│       │   ├── phone_monitor.py  # 手机负载监控（SSH 只读轮询，凭据读 .env）
│       │   ├── windows_monitor.py # Windows 服务器性能监控
│       │   ├── mc_rcon.py        # MC 服务器 RCON 控制台
│       │   └── theme.py          # 主题主色持久化
│       └── core/
│           ├── db.py             # SQLite 连接 + init_db + 自动清理
│           ├── graph.py          # Facade（re-export graph_crud/semantic_search/recall/view）
│           ├── graph_crud.py     # 实体/关系/事实 CRUD、软删除、合并、邻域 BFS、pinned 实体
│           ├── embedding.py      # 本地 ONNX 嵌入模型（Qwen3-Embedding-0.6B，1024 维）
│           ├── semantic_search.py # 纯向量语义检索（原始文本 → 全库余弦）
│           ├── recall.py         # 实体向量回填与自愈刷新
│           ├── graph_view.py     # 前端可视化专用查询
│           ├── memory.py         # 业务编排（直调 graph 子模块）
│           ├── config.py         # pydantic-settings 配置（加载 .env）
│           └── logger.py         # 日志
└── web/aitoolkit/
    ├── vite.config.ts            # proxy /api → 127.0.0.1:18000
    └── src/
        ├── api/                  # graph.ts / phoneMonitor.ts（REST 客户端）
        ├── components/
        │   ├── AppShell.vue      # 左侧栏导航 + 顶栏布局
        │   └── graph/            # 图谱可视化组件
        ├── stores/theme.ts       # 主题状态（主色持久化）
        └── views/                # Home / PhoneMonitor / GraphPage / Tools / Games / Settings
```

---

## 数据表结构

知识图谱存储在三张 SQLite 表中：

### `entities` — 实体主表

| 列名 | 类型 | 说明 |
|------|------|------|
| `name` | TEXT PK | 实体名称（唯一标识） |
| `type` | TEXT NOT NULL | 实体类型，如 `User` / `AI` / `Project` |
| `content` | TEXT | 实体描述/备注，参与搜索 |
| `relations` | TEXT | JSON 数组，关系声明 `[{"name":"目标","rel":"关系类型"}]` |
| `properties` | TEXT | JSON 对象，自定义属性 |
| `importance` | INTEGER | 排序权重 1–10 |
| `pinned` | INTEGER | 是否固定注入（搜索时置顶） |
| `is_root` | INTEGER | 根节点标记 |
| `created_at` | TEXT | 创建时间 |
| `updated_at` | TEXT | 最后更新时间 |
| `deprecated_at` | TEXT | 软删除时间，NULL=有效 |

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

### 关系说明

- **关系由发起者维护**：每个实体在自己的 `relations` JSON 中声明指向谁、什么关系。删除实体时其出边自动作废。
- **自动索引**：写入实体时 `refresh_relation_index()` 自动将 `relations` JSON 同步到 `relation_index` 表，查询不走 JSON 解析。
- **软删除联动**：实体被软删时，出边直接删除，入边标记 `deprecated_at`；恢复时入边清标记、出边从 JSON 重建。
- **24h 自动清理**：`cleanup_expired()` 定时物理删除过期数据。

---

## MCP 工具参考

通过 MCP 暴露 22 个知识图谱工具。

### 1. `get_entity`

精准匹配读取单个实体的完整字段。未找到返回 `null`。

| 参数 | 类型 | 说明 |
|------|------|------|
| `name` | string | 实体名称（精准匹配，必填） |

返回值：`dict`，包含 `name`、`type`、`content`、`relations`、`properties`、`importance`、`pinned`、`is_root`、`created_at`、`updated_at`、`deprecated_at`。

### 2. `semantic_search`

语义检索。把原始文本直接交给本地嵌入模型（Qwen3-Embedding-0.6B，1024 维），与全库实体向量算余弦，按相似度降序返回。不切词、不做字面包含匹配。

| 参数 | 类型 | 说明 |
|------|------|------|
| `query` | string | 用户原始文本，不做预处理（必填） |
| `top_k` | int | 返回结果数（默认 10） |
| `min_cosine` | float | 最低余弦，默认 0.0 不过滤；阈值档位随模型变过，换模型后须重新标定，不要沿用 bge 时代的 0.45/0.52/0.60 |
| `with_diagnostics` | bool | 是否返回 `arms` 与 `vector_arm` 摘要（默认 true） |

返回值：`list[dict]`，每个元素包含 `entity`、`type`、`importance`、`pinned`、`cosine`。模型不可用时返回带 `model_available: false` 的错误项，不返回空数组。

### 3. `backfill_embeddings`

回填或刷新实体向量，供语义检索使用。只对正文指纹变化的实体重算，因此可重复调用。无参数。

返回值：`dict`，包含 `checked`、`updated`、`failed`、`skipped_empty` 统计。

### 4. `save_to_graph`

保存实体（含关系声明）和事实到知识图谱。关系嵌入在 `GraphNode.relations` 中，无需单独传参。

| 参数 | 类型 | 说明 |
|------|------|------|
| `nodes` | GraphNode[] | 新增/更新的实体列表（可含 content/relations/summary/keywords） |
| `facts` | GraphFact[] | 关联事实 |
| `importance` | int(1-10) | 重要度 |
| `pinned` | bool | 是否固定注入 |

### 5. `list_memory`

分层浏览知识图谱。无参数时返回类型概览；传入 type 列出该类型下所有实体。

| 参数 | 类型 | 说明 |
|------|------|------|
| `type` | string | （可选）实体类型，如 `User`/`AI`/`Project`。不传则返回类型概览 |

### 6. `delete_from_graph`

软删除实体或事实。标记为作废，24 小时后自动物理删除，期间可用 `restore_memory` 恢复。

| 参数 | 类型 | 说明 |
|------|------|------|
| `target_type` | string | `entity` / `fact` / `fact_by_content` |
| `target` | string | 目标标识 |

### 7. `update_memory`

原地修改已有记忆，无需删除重建。

| target_type | target | updates 可用字段 |
|-------------|--------|------------------|
| `fact` | 事实数字 ID | `content`, `type`, `about_entities` |
| `entity` | 实体名称 | `name`, `type`, `properties`, `content`, `relations` |
| `entity_importance` | 实体名称 | `importance`(1-10) |
| `entity_pinned` | 实体名称 | `pinned`(true/false) |

### 8. `merge_entities`

将源实体合并到目标实体：迁移所有关系、事实、属性，然后软删除源实体。

| 参数 | 类型 | 说明 |
|------|------|------|
| `source` | string | 源实体名称（合并后被删除） |
| `target` | string | 目标实体名称（接收所有数据） |

### 9. `restore_memory`

恢复已软删除的实体或事实。软删除后 24 小时内可恢复。

| 参数 | 类型 | 说明 |
|------|------|------|
| `target_type` | string | `entity`（按名称）/ `fact`（按 ID） |
| `target` | string | 实体名称或事实数字 ID |

### 10. `list_deprecated`

列出所有已软删除待清理的实体和事实（24 小时后自动物理删除）。无参数。

其他工具包括 `list_pinned`、`get_entities`、`graph_health_check`、`weak_links`、`list_entities`、`mark_verified`、`batch_update_memory`、`list_tombstones`、`entity_history`、`rollback_entity`。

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
| GET | `/api/graph/health` | 图谱体检（重复、过时、类型、悬空关系、lint） |
| GET | `/api/graph/entities/history` | 实体历史版本（只读） |
| GET | `/api/graph/weak-links` | 弱关联候选干跑（只读） |

### 手机监控（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/phone/status` | 最新负载快照 + 历史曲线（纯只读，连不上返回 `ok=false`） |
| GET | `/api/phone/series` | 历史采样序列 |

### Windows 监控（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/win/status` | 最新性能快照 |
| GET | `/api/win/series` | 历史采样序列 |

### MC 控制台（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/mc/auth` | 网页密码认证 |
| GET | `/api/mc/status` | 服务端状态 |
| POST | `/api/mc/cmd` | 执行 RCON 命令（需 `X-MC-Auth` 头） |

### 主题（REST）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/theme` | 当前主题主色 `{"accent":"#d4af37"}` |
| PUT | `/api/theme` | 保存主色，body `{"accent":"#rgb|#rrggbb"}`，持久化到 `data/theme.json` |

### MCP 端点

| 路径 | 协议 | 说明 |
|------|------|------|
| `POST /mcp-http` | Streamable HTTP | DSH 等客户端推荐端点 |
| `GET /mcp/sse` | SSE | 长连接入口 |
| `POST /mcp/messages/?session_id=xxx` | JSON-RPC | SSE 会话消息 |
| `POST /mcp-direct` | JSON-RPC | 无状态单次调用（不依赖 SSE 连接） |

---

## 配置（backend/.env）

`.env` 不会提交到 Git，缺失时 `start.py` 会自动从 `.env.example` 复制。后端配置见 `backend/app/core/config.py` 与 `backend/.env.example`，主要分组如下：

| 变量 | 说明 |
|------|------|
| `FILE_TOOL_WHITELIST` | 文件操作工具白名单（逗号分隔） |
| `DEPRECATED_RETENTION_HOURS` | 软删除内容保留窗口，默认 24 小时 |
| `ENTITY_HISTORY_VERSIONS` | 每个实体保留的历史版本数，默认 5 |
| `DUP_SIMILARITY_THRESHOLD` / `DUP_WATCH_THRESHOLD` | 体检重复候选阈值，默认 0.85 / 0.80 |
| `STALE_DAYS_WARN` / `STALE_DAYS_ALERT` | 体检过时阈值，默认 90 / 180 天 |
| `WEAK_LINK_*` | 弱关联候选阈值、自动写入阈值与度数上限 |
| `PHONE_HOST` / `PHONE_PORT` / `PHONE_USER` / `PHONE_PASS` | 手机 SSH 连接（默认端口 8022） |
| `PHONE_POLL_INTERVAL` | 手机采样间隔秒数（默认 3.0） |
| `MC_RCON_HOST` / `MC_RCON_PORT` / `MC_RCON_PASS` | MC 服务器 RCON 连接 |
| `MC_WEB_AUTH` | MC 控制台网页访问密码 |
| `WIN_*` | Windows 服务器 SSH 连接与采样间隔 |
| `PREHEAT_*` | 预热白名单，格式 `path[:ext1,ext2,...]` |

旧 `.env.example` 中的 `CHAT_PROVIDER` 与各模型 provider 配置仍保留在模板中，后端知识图谱功能不依赖这些项。

---

## 数据流

```
AI 客户端 / 前端           后端                            SQLite
    │                      │                               │
    ├── save_to_graph ────►│ api/graph.py                  │
    │                      │──► memory.save ──────────────►│
    │                      │                               │
    ├── semantic_search ──►│──► memory.semantic_search      │
    │                      │    └► semantic_search         │
    │                      │       (embedding ── cosine) ──►│
    │                      │◄─── 原始结果 ◄───────────────│
    │                      │                               │
    ├── list_memory ──────►│──► memory.list_memory ────────►│
    │                      │                               │
    └── delete_from_graph ►│──► memory.delete_memory ─────►│
```

- **MCP 路径**：`mcp_server.py` → `core/memory` → `core/graph.crud|semantic_search|recall|view` → `core/db` → SQLite
- **REST 路径**：`api/graph.py` → `core/memory` → 同上
- **前端可视化**：`api/graph.py` → `core/graph_view` → `core/db` → SQLite
- **手机监控**：`phone_monitor.py` 后台线程 → SSH 只读 `/proc` → 内存快照 → `/api/phone/status`
- **Windows 监控**：`windows_monitor.py` 后台线程 → SSH + PowerShell 只读采集 → 内存快照 → `/api/win/status`
- **MC 控制台**：`mc_rcon.py` → RCON 协议 → Minecraft 服务端
- **主题**：`theme.ts` → `/api/theme` → `data/theme.json`

---

## 注意事项

- 所有地址用 `127.0.0.1`，不用 `localhost`（Windows IPv6 问题）
- 详情见 `BUGLOG.md`
