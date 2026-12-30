# dsh-memory-search

DeepSeek Harness（DSH）记忆检索插件。后端由 AIToolkit 提供，通过名称为 `knowledge-graph` 的 MCP 服务器调用 `semantic_search`，在模型思考流中检索相关记忆并注入上下文。

插件不自建 MCP 连接，也不调模型。连接与重连由 DSH 的 MCP 插件托管，本插件经 `ctx.tools.get()` 取得工具定义后直接调用。

## 安装

启动 AIToolkit 后端，并在 DSH 的 MCP 配置中注册 `knowledge-graph`（Streamable HTTP，`http://127.0.0.1:18000/mcp-http`），然后在 AIToolkit 根目录执行：

```bash
node integrations/dsh-memory-search/install.mjs
```

脚本会把 `package.json`、`index.js`、`client.js`、`README.md` 复制到 `$DSH_HOME/profiles/web/node_modules/dsh-memory-search`，在 profile 的 `package.json` 登记依赖，并把 `cordis.patch.yml` 里 `memory-search` 实例的 `name` 指向 `dsh-memory-search`。可重复执行。

完成后重启 DSH Web 生效。插件的代码改动需要重启 DSH，配置改动可热重载。

## 检索与注入

插件监听 `assistant-stream` 的 `reasoning-delta`，把增量思考文本切成句子，逐句调用 MCP 的 `semantic_search`。命中结果进入候选池，按票数与余弦提交，经 `systemPrompt.context` 提供给模型。每步注入条数上限为本步句数乘以 `injectPerSentence`，并有 `injectTotalChars` 兜底。

默认 `minCosine` 为 `0.45`，`minVotes` 为 `2`，`detailLimit` 为 `0`。阈值按 Qwen3-Embedding-0.6B 在本库上的分布选定；更换嵌入模型后需重新标定。

固定记忆（`pinned`）通道由 `alwaysInject` 控制，schema 默认开启。`minCosine` 设为 `0` 时不过滤，会让闲聊输入也带进低余弦条目。

## 项目域白名单

`domainWhitelistMode` 控制是否按项目域过滤检索：

- `off`（默认）：不调用评分，不向 `semantic_search` 传过滤参数。
- `log`：每步调用 `score_project_domains` 并记录域状态，不传过滤参数。
- `enforce`：累计评分达到 high 后锁定 `activeDomain`，之后向 `semantic_search` 传 `project_domain=activeDomain` 与 `include_unknown`。

插件在每步用上一步思考文本调用 `score_project_domains`，把各项目域返回的 `counts` 累加到 `domainScores`。`top` 为当前最高域，`total` 为各域命中数之和，`purity = top / total`，`margin = (top - second) / total`。

默认 `high` 门槛为 `top >= 10`、`purity >= 0.85`、`margin >= 0.70`，`medium` 门槛为 `top >= 3`、`purity >= 0.60`、`margin >= 0.30`。达到 high 后锁定 `activeDomain`，锁定后保持；只有另一域连续 `domainSwitchConfirmSteps`（默认 2）步达到 high 且成为 top 才切换。没有思考文本的步骤保留已有累计与锁定；评分调用失败时该步按未过滤处理。

## 配置项

常用注入项在 DSH Web 的「记忆检索」设置页；项目域白名单等未进入设置页的项写入 `cordis.patch.yml` 的 `memory-search.config`。patcher 按 `id` 命中后整体替换 `config`，漏写的键会回落到 schema 默认值。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `toolPrefix` | `mcp__knowledge-graph__` | MCP 工具的模型侧前缀，需与 MCP 服务器名一致 |
| `toolName` | `semantic_search` | 检索工具名 |
| `topK` | `5` | 单次检索返回条数 |
| `minCosine` | `0.45` | 余弦下限，服务端过滤；`0` 为不过滤 |
| `minVotes` | `2` | 同一步内同一实体被多少句命中才进候选池 |
| `domainWhitelistMode` | `off` | 项目域白名单模式：`off` / `log` / `enforce` |
| `domainToolName` | `score_project_domains` | 项目域评分工具名 |
| `domainGateMinTop` | `10` | high 门槛：top 域最少命中数 |
| `domainGateMinPurity` | `0.85` | high 门槛：top 域占比下限 |
| `domainGateMinMargin` | `0.70` | high 门槛：领先幅度下限 |
| `domainMediumMinTop` | `3` | medium 门槛：top 域最少命中数 |
| `domainMediumMinPurity` | `0.60` | medium 门槛：top 域占比下限 |
| `domainMediumMinMargin` | `0.30` | medium 门槛：领先幅度下限 |
| `domainSwitchConfirmSteps` | `2` | 另一域连续达到 high 多少步才切换锁定域 |
| `domainIncludeUnknown` | `true` | 按项目域过滤时是否保留 `scope=unknown` 实体 |
| `domainScoreMaxChars` | `20000` | 每步送入评分工具的文本最大字符数 |
| `sentenceMinChars` | `24` | 可作为检索 query 的最短句长 |
| `sentenceMaxChars` | `300` | 单句最大长度 |
| `injectPerSentence` | `3` | 单步注入上限 = 本步句数 × 本值 |
| `injectMinEntities` | `3` | 单步注入下限 |
| `injectEntityChars` | `250` | 单条实体正文截断长度 |
| `injectTotalChars` | `20000` | 注入段总长度上限 |
| `dedupeTurns` | `1` | 同一实体注入后隔几轮可再次注入 |
| `stripSeenNames` | `true` | 检索前从句子中删掉冷却期内的实体名 |
| `recallOnReasoning` | `true` | 是否由思考流触发检索注入 |
| `alwaysInject` | `true` | 是否固定注入 `pinned` 记忆 |
| `alwaysInjectMaxChars` | `3000` | 固定注入段长度上限 |
| `alwaysInjectEveryNTurns` | `1` | 固定记忆注入间隔 |
| `injectIntoSubagents` | `false` | 是否向子代理注入记忆 |
| `timeoutMs` | `8000` | 单次检索超时（毫秒） |
| `apiPath` | `/memory-search/api` | 对话卡片读取注入清单的只读接口；留空则不注册 |
| `diagFile` | 空 | 诊断 JSONL 路径，留空不写 |
| `sessionOverrides` | `{}` | 按会话关闭记忆：`sessionId -> false` |

## 依赖

运行时由 DSH 安装根提供 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`，见 `package.json` 的 `peerDependencies`。MCP 连接由 DSH 的 MCP 插件托管。

## 测试

测试脚本依赖 DSH 安装目录提供的 `@deepseek-ai/*` peer 依赖，直接在源码目录运行会因 ESM 无法解析这些包而失败。运行时需将 `index.js`、`client.js` 与测试脚本复制到临时目录，并在自定义入口中用 `node:module` 的 `registerHooks` 把裸包导入解析到 DSH 安装目录的 `node_modules` 后再导入测试脚本。

`selftest.mjs` 是离线逻辑测试；`integration.mjs` 会调用本机 `http://127.0.0.1:18000/mcp-http`，需先启动 AIToolkit 后端。
