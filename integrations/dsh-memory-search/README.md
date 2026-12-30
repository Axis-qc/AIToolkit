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

固定记忆（`pinned`）通道默认关闭，可在配置中开启 `alwaysInject`。`minCosine` 设为 `0` 时不过滤，会让闲聊输入也带进低余弦条目。

## 配置项

主要配置在 DSH Web 的「记忆检索」设置页，全部配置也可写入 `cordis.patch.yml` 的 `memory-search.config`。patcher 按 `id` 命中后整体替换 `config`，漏写的键会回落到 schema 默认值。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `toolPrefix` | `mcp__knowledge-graph__` | MCP 工具的模型侧前缀，需与 MCP 服务器名一致 |
| `toolName` | `semantic_search` | 检索工具名 |
| `topK` | `5` | 单次检索返回条数 |
| `minCosine` | `0.45` | 余弦下限，服务端过滤；`0` 为不过滤 |
| `minVotes` | `2` | 同一步内同一实体被多少句命中才进候选池 |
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

```bash
node integrations/dsh-memory-search/selftest.mjs
node integrations/dsh-memory-search/integration.mjs
```

`integration.mjs` 会调用本机 `http://127.0.0.1:18000/mcp-http`，需先启动 AIToolkit 后端。