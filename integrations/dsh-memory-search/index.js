/**
 * dsh-memory-search — 强制记忆检索插件
 *
 * 在每个轮次的第一步（用户消息进入模型之前）拦截 `agent/pre-step`，
 * 注入两类记忆上下文：
 *
 * 1. 固定记忆（pinned）：调用 MCP `list_pinned` 工具获取知识图谱中
 *    `pinned=true` 的置顶实体（规则、决策等），按 alwaysInjectEveryNTurns 间隔注入，
 *    不依赖向量检索；旧版服务器无该工具时回退到逐类型枚举 [固定] 标记。
 * 2. 向量检索：把用户原话交给服务端工具 `semantic_search`，由服务端的本地嵌入
 *    模型把原话与全库实体向量算余弦，按相似度降序取 topK，低于 minCosine
 *    （默认 0.45）的命中由服务端过滤掉。不切词、不由任何模型挑选条目。插件只
 *    负责渲染，不做本地处理、不调模型。为余弦最高的若干实体补充 `get_entity` 详情。
 *
 * 设计要点：
 * - 经 ctx.tools 取工具定义、直调 definition.execute 调 MCP：连接由 DSH 的 MCP
 *   插件（本机是 dsh-mcp-stable）托管，图谱重启后的重连、换 session 由它负责；
 *   调 execute 而不是走 batch 管线，是为了避免每步注入触发审批弹窗。
 * - pinned 列表在插件激活后后台枚举（list_memory 概览 → 逐类型清单 → 提取
 *   [固定] → get_entity 详情），按重要性排序缓存，定时静默刷新；枚举失败
 *   保留旧缓存，不阻塞对话。
 * - 向量检索按消息 id 去重缓存：同一消息被重新领取（如取消后重放）不再
 *   重复检索。
 * - 启动期依赖、配置或激活失败直接阻止插件激活；MCP 请求、超时等运行期
 *   故障才记录 warn 并跳过当前轮注入，不阻塞对话。
 * - 检索有超时（默认 8s），与轮次取消信号融合。
 *
 * 部署：源码树 _plugins/dsh-memory-search/，install.mjs 单向部署到 profile 的
 * node_modules 并在 cordis.patch.yml 里把 memory-search 实例的 name 指向本项目
 * （'dsh-memory-search' 包名，由 profile package.json 的 file: 依赖解析）。
 *
 * 配置：插件接入 settings 命名空间 `memory-search`，composition 里的 config 作为
 * base，用户在 Web 设置页（Settings → 记忆检索）改写的 volatile 字段经
 * `ctx.settingsScope.bind` 的 scope.set() 落盘，目标是 dsh-settings 的
 * configEditor.documentPath，即 profile 的 cordis.patch.yml（不是 settings.yaml；
 * settings.yaml 是旧版位置的兼容迁移路径）。改动触发 live reload，所有读数经
 * `current()` 取当前合并值。
 *
 * 注意 cordis.patch.yml 里本插件的 config 以顶层 `- id: memory-search` 块为准：
 * patcher 按 id 命中条目后整体替换 config，不做深合并，漏写的键会直接回落 schema
 * 默认值（maxEntityChars 默认 300 会把固定记忆总表截断）。顶部 insert 块只留
 * id/name，不要在那里再写一份 config。
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { appendFileSync } from "node:fs";
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/cordis";

/** 本插件在活动 profile Cordis patch 中拥有的 settings 命名空间。 */
export const SETTINGS_NAMESPACE = "memory-search";

/** Cordis 插件名，用于 loader 诊断与消息来源标注。 */
export const name = "dsh-memory-search";

/**
 * 本插件通过 DSH 的工具注册表调用 MCP 工具，因此必须在 ctx.tools 就绪后激活。
 * 连接本身由上层的 MCP 插件（本机是 dsh-mcp-stable）托管并负责重连。
 */
export const inject = ["tools"];

/**
 * 注入消息的 source.kind：固定记忆与向量检索各注入一条独立消息，
 * 前端按 kind 区分并渲染成两张可展开卡片（对话流轮次尾部）。
 * 旧版把两段拼在一条消息里（kind = name），前端按「记忆注入」单卡降级显示。
 */
export const PINNED_SOURCE_KIND = "dsh-memory-search-pinned";

/** 向量检索注入消息的 source.kind。字符串保持不变，前端按此渲染卡片。 */
export const RECALL_SOURCE_KIND = "dsh-memory-search-recall";

/** 项目域白名单模式：off 不评分，log 只评分并记录，enforce 将锁定域传给服务端过滤。 */
export const DOMAIN_WHITELIST_MODES = ["off", "log", "enforce"];

/** 插件配置 schema（全部带默认值，可直接零配置使用）。 */
export const Config = z.object({
	/**
	 * 知识图谱 MCP 工具的模型侧名字前缀。
	 *
	 * 工具由 DSH 的 MCP 插件注册成 `mcp__<serverName>__<rawName>`，本机 serverName
	 * 是 knowledge-graph（cordis.patch.yml 的 mcp-knowledge-graph-stable）。改
	 * serverName 或改用别的 MCP 服务器时改这一项即可。
	 */
	toolPrefix: z.string().default("mcp__knowledge-graph__"),
	/**
	 * MCP 检索工具名。插件只调这一个工具：把用户原话发过去，服务端用自己的
	 * 本地嵌入模型与全库实体向量算余弦，按相似度降序返回。插件不做本地处理、
	 * 不调模型。
	 *
	 * 默认 semantic_search（纯向量）：不过阈值、不截断、不由任何模型挑选条目，
	 * 排序完全由余弦决定。曾经的默认值 recall_for_turn 是「意向检索」——服务端
	 * 先把全部条目名当选项交给模型挑选，插件无法控制也看不到这个过程；现已不用。
	 */
	toolName: z.string().default("semantic_search"),
	/** 检索返回条数上限。 */
	topK: z.number().default(5).volatile(),
	/**
	 * 余弦相似度下限：低于此值的命中不注入，0 表示不过滤。
	 *
	 * 默认 0.45 是按本库实测分布选的：闲聊类输入最高余弦基本在 0.38 以下
	 * （「今天天气不错」0.3740、「讲个笑话吧」0.2949、「晚上吃什么好呢」0.2516），
	 * 0.45 能把「你好啊」（最高 0.4410）整条挡掉；而工作类输入的最高余弦多在
	 * 0.50 以上（「模型贴图通道怎么对应」0.6336、「帮我看看这个动画为什么卡住」
	 * 0.5209），不会误杀。0.40 太松，无意义输入仍能带进 7-9 条；0.50 太紧，
	 * 会把「这个报错怎么修」（最高 0.4585）削成 0 条。
	 *
	 * 注意阈值随嵌入模型变，换模型后必须重新标定，不要沿用本值。旧 bge 时代的
	 * 三档是 0.45/0.52/0.60，不可直接套到 Qwen3-Embedding-0.6B 上。
	 */
	minCosine: z.number().default(0.45).volatile(),
	/**
	 * 单步票数门槛：同一实体在本步内被多少句思考命中才允许进候选池。
	 *
	 * 默认 2。噪音的共性是偶然撞字——一句里撞上某个实体，后续句子不再命中它；
	 * 真需求会在整段排查里被反复提到。本库两个会话实测（acf01 219 句、945f 315 句），
	 * 门槛 1 时噪音占注入 6.9%-9.9%，门槛 2 降到 1.0%-4.1%。
	 *
	 * 代价是思考很短的步（拆不出 2 句）不注入任何检索结果。这是预期行为：
	 * 没被反复提到就说明本步不需要记忆。设 1 恢复旧的无门槛行为。
	 */
	minVotes: z.number().default(2).volatile(),
	/**
	 * 项目域白名单模式：off 不评分；log 评分并记录日志但不传过滤参数；
	 * enforce 在最近一次评分有效且已有锁定域时，把 project_domain/include_unknown
	 * 传给 semantic_search，由服务端做白名单过滤。
	 */
	domainWhitelistMode: z.string().default("off").volatile(),
	/** 项目域判分 MCP 工具名（与 toolPrefix 拼成模型侧工具全名）。 */
	domainToolName: z.string().default("score_project_domains").volatile(),
	/** high 档门槛：累计 domainScores 的 top 域命中数、纯度（top/total）、领先幅度（(top-second)/total）。 */
	domainGateMinTop: z.number().min(0).default(10).volatile(),
	domainGateMinPurity: z.number().min(0).max(1).default(0.85).volatile(),
	domainGateMinMargin: z.number().min(0).max(1).default(0.70).volatile(),
	/** medium 档门槛（同样按累计 domainScores 计算）：只记录档位，不触发锁定或切换。 */
	domainMediumMinTop: z.number().min(0).default(3).volatile(),
	domainMediumMinPurity: z.number().min(0).max(1).default(0.60).volatile(),
	domainMediumMinMargin: z.number().min(0).max(1).default(0.30).volatile(),
	/** 已锁定后，另一域连续多少步累计 gate=high 且累计 top 指向该域才切换。 */
	domainSwitchConfirmSteps: z.number().min(1).default(2).volatile(),
	/** enforce 过滤时是否保留 scope=unknown 的实体（透传 include_unknown）。 */
	domainIncludeUnknown: z.boolean().default(true).volatile(),
	/** 单步送评 reasoning 文本的最大字符数，超出截断。 */
	domainScoreMaxChars: z.number().min(1).default(20000).volatile(),
	/** 对命中结果中前 N 个实体补充 get_entity 详情（0 表示不补充）。 */
	detailLimit: z.number().default(2),
	/** 查询文本最大长度（超出截断）。 */
	maxQueryChars: z.number().default(500),
	/** 查询文本最短长度（过短跳过检索，如 "hi"）。 */
	minQueryChars: z.number().default(1),
	/** 单次检索超时（毫秒）。 */
	timeoutMs: z.number().default(8000).volatile(),
	/** 无命中时也注入一行“未找到相关记忆”，让模型知道已检索。 */
	injectWhenEmpty: z.boolean().default(true),
	/** 注入文本总长度上限（字符）。 */
	maxRecallChars: z.number().default(4000),
	/** 单条实体内容截断长度（字符）。 */
	maxEntityChars: z.number().default(300),
	/** 是否固定注入 pinned（置顶）记忆实体。 */
	alwaysInject: z.boolean().default(true).volatile(),
	/** 固定注入段总长度上限（字符）。 */
	alwaysInjectMaxChars: z.number().default(3000).volatile(),
	/** 固定记忆注入间隔：每 N 轮注入一次（1 = 每轮，默认；设为 3/5 即每 3/5 轮注入）。向量检索不受影响。 */
	alwaysInjectEveryNTurns: z.number().min(1).default(1).volatile(),
	/**
	 * 是否向子代理（subagent）注入记忆，默认 false。
	 * 子代理的每一步同样会触发 `agent/pre-step`，因此默认也会被注入记忆（固定记忆 + 向量检索），
	 * 既消耗子代理的上下文预算，也让子代理的任务聚焦被记忆文本干扰。默认关闭后，
	 * 子代理只拿到自己的任务提示词；需要让子代理也能读记忆时，把本项改为 true。
	 * 该开关只影响子代理，主对话的记忆注入不受影响（主对话用 sessionOverrides 单独控制）。
	 */
	injectIntoSubagents: z.boolean().default(false).volatile(),
	/** 后台刷新 pinned 列表的间隔（毫秒）。 */
	pinnedRefreshMs: z.number().default(600000).volatile(),
	/** pinned 枚举时的并发调用数。 */
	pinnedConcurrency: z.number().default(12),

	/** 思考流切句检索：可作为 query 的最短句长（字符），更短的丢弃（"Let me check." 这类）。 */
	sentenceMinChars: z.number().default(24),
	/** 思考流切句检索：单句最长（字符），超出截断，避免长段落退化成整段检索。 */
	sentenceMaxChars: z.number().default(300),
	/**
	 * 单步注入上限 = 本步拆出的句数 × 本倍数。
	 *
	 * 不设固定条数：长思考里 42 句能带出 25 个不同实体，86 句能带出 58 个，
	 * 固定 3 条只能覆盖到余弦最高的那几条，其余全丢。实测 58 条实体正文
	 * 各截 250 字合计约 12000 字，与读一个源文件同量级，不值得为省这点而漏内容。
	 */
	injectPerSentence: z.number().default(3),
	/** 注入时单条实体正文截断长度（字符）。 */
	injectEntityChars: z.number().default(250),
	/** 注入段总长度上限（字符），硬兜底，防止异常步数把上下文撑爆。 */
	injectTotalChars: z.number().default(20000),
	/**
	 * 单步注入条数下限。口语句数少时也至少给这么多条，避免一句话的轮次拿到 0 条。
	 * 上限仍是「本步句数 × injectPerSentence」，本项只管下限。
	 */
	injectMinEntities: z.number().default(3).volatile(),
	/**
	 * 同一实体注入后隔几轮才允许再次注入。
	 * 1 = 每轮都可重注；2 = 第 1 轮给过之后，第 2 轮跳过、第 3 轮恢复。
	 */
	dedupeTurns: z.number().default(1).volatile(),
	/**
	 * 检索前把冷却期内的实体名从句子里删掉，断开「注入 → 思考复述 → 再命中」的回环。
	 * 实测回声句余弦能到 0.87 以上，句子内容就是实体名本身。
	 */
	stripSeenNames: z.boolean().default(true).volatile(),
	/** 候选池保留条数 = injectPerSentence × 本值（超出按余弦截断）。 */
	poolKeepPerSentence: z.number().default(40),
	/** 候选池保留条数下限。 */
	poolKeepMin: z.number().default(200),
	/** 待检句队列上限 = maxConcurrentSearches × 本值（超出丢最旧的句子）。 */
	queueCapPerSearch: z.number().default(8),
	/** 待检句队列上限下限。 */
	queueCapMin: z.number().default(8),
	/** 固定记忆段预算里给首行标题预留的字符数。 */
	pinnedHeaderReserve: z.number().default(16),
	/** 固定记忆段可用预算地板，防止预留吃掉全部额度。 */
	pinnedBudgetMin: z.number().default(64),
	/** 同时进行的单句检索数上限（超出排队）。 */
	maxConcurrentSearches: z.number().default(4),
	/** 拉取实体正文的并发上限。提交时对尚未取过正文的候选并发 get_entity。 */
	maxParallelFetch: z.number().default(8),
	/** 是否由思考流触发检索注入（关闭后只剩固定记忆那一层）。 */
	recallOnReasoning: z.boolean().default(true).volatile(),
	/**
	 * 诊断日志：把检索/注入的关键记录提升到 warn 级。
	 *
	 * 起因：dsh-app-boot 的启动日志 exporter 配的是 `levels: { default: 2 }`，
	 * 只收 warn 与 error，info 根本不会写进日志文件。默认 info 级时注入行为
	 * 在日志里完全不可见，验收只能靠肉眼读模型上下文。排查完记得关掉。
	 */
	verboseLog: z.boolean().default(false).volatile(),
	/**
	 * 诊断日志文件路径（JSONL，每行一条记录）。留空不写。
	 *
	 * 存在的理由：dsh-app-boot 的 ctx.logger  exporter 只把 warn/error 收进
	 * 内存里的 startupLogs，正常运行时根本不落盘，插件行为在 dsh-server.log
	 * 里查不到。要核对「哪一步、哪一句触发了什么命中、余弦多少」，只能自己写文件。
	 * 排查完清空本项即可。
	 */
	diagFile: z.string().default("").volatile(),
	/** 按会话关闭记忆：sessionId -> false（该会话不注入记忆）。默认空 = 全部开启。 */
	sessionOverrides: z.dict(z.boolean()).default({}).volatile(),
	/**
	 * 注入清单接口路径。前端卡片按轮次拉取「本轮注入了哪些实体」，只读内存，
	 * 不碰图谱。留空则不注册该路由，卡片随之不显示。
	 */
	apiPath: z.string().default("/memory-search/api"),
});

/** 从消息内容块中提取纯文本。 */
function textOf(message) {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/** 截断字符串到上限（保留尾部省略号）。 */
function clip(text, max) {
	if (typeof text !== "string") return "";
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/**
 * 从工具结果里取 structured 数据。
 *
 * 失败不再用 isError 标记：托管连接的 MCP 插件在工具报错时直接抛异常，错误
 * 由各调用点自己的 catch 处理。这里保留 isError 判断只为兼容返回该标记的实现。
 */
function structuredOf(result) {
	if (result && result.isError) return null;
	return result?.structuredContent ?? null;
}

/**
 * 按累计 domainScores 计算项目域门控：top/total 得纯度，top-second 比 total 得领先幅度。
 * 计数为 0 或非数字的项不参与排序；并列时按域名排序保证 top 选择确定。
 * @param {Record<string, number>} counts - 累计 domainScores（不是单步 counts）。
 * @param {object} limits - 含 high / medium 两档门槛的配置对象。
 * @returns {{topDomain: string|null, top: number, second: number, total: number, purity: number, margin: number, gate: "high"|"medium"|"low"}}
 */
export function evaluateDomainGate(counts, limits) {
	const entries = Object.entries(counts ?? {})
		.filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const topDomain = entries.length > 0 ? entries[0][0] : null;
	const top = entries.length > 0 ? entries[0][1] : 0;
	const second = entries.length > 1 ? entries[1][1] : 0;
	const total = entries.reduce((sum, [, value]) => sum + value, 0);
	const purity = total > 0 ? top / total : 0;
	const margin = total > 0 ? (top - second) / total : 0;
	let gate = "low";
	if (
		top >= limits.domainGateMinTop &&
		purity >= limits.domainGateMinPurity &&
		margin >= limits.domainGateMinMargin
	) {
		gate = "high";
	} else if (
		top >= limits.domainMediumMinTop &&
		purity >= limits.domainMediumMinPurity &&
		margin >= limits.domainMediumMinMargin
	) {
		gate = "medium";
	}
	return { topDomain, top, second, total, purity, margin, gate };
}

/**
 * 项目域锁定状态机。首次 gate=high 锁定 top 域；锁定后 gate 降到 medium/low
 * 仍保持（sticky）；只有另一域连续 confirmSteps 步 gate=high 且 top 指向该域才切换。
 * 任何不构成同域连续挑战的步骤都会重置挑战计数。
 * @param {{activeDomain: string|null, challengerDomain: string|null, challengerStreak: number}} state
 * @param {{topDomain: string|null, gate: string}} evaluation - evaluateDomainGate 的结果。
 * @param {number} confirmSteps - 连续 high 步数门槛。
 * @returns {{activeDomain: string|null, challengerDomain: string|null, challengerStreak: number, switched: boolean}} 新状态；switched 表示锁定域发生变化（含首次锁定）。
 */
export function transitionDomain(state, evaluation, confirmSteps) {
	const active = typeof state.activeDomain === "string" && state.activeDomain !== "" ? state.activeDomain : null;
	const topDomain = evaluation?.topDomain ?? null;
	const gate = evaluation?.gate ?? "low";
	const unchanged = { activeDomain: active, challengerDomain: null, challengerStreak: 0, switched: false };
	if (topDomain === null) return unchanged;
	if (active === null) {
		if (gate !== "high") return unchanged;
		return { activeDomain: topDomain, challengerDomain: null, challengerStreak: 0, switched: true };
	}
	if (gate !== "high" || topDomain === active) return unchanged;
	const streak = state.challengerDomain === topDomain ? Math.max(0, Number(state.challengerStreak) || 0) + 1 : 1;
	if (streak >= confirmSteps) {
		return { activeDomain: topDomain, challengerDomain: null, challengerStreak: 0, switched: true };
	}
	return { activeDomain: active, challengerDomain: topDomain, challengerStreak: streak, switched: false };
}

/**
 * 把一步 counts 累加进 domainScores，再用累计 domainScores 计算 gate 并推进锁定状态机。
 * counts 参数只用于累加（本步命中）；门控与诊断里的 top/purity/margin 都是累计值。
 * @param {object} state - 含 domainScores/activeDomain/domainGate/challengerDomain/challengerStreak 的状态对象。
 * @param {Record<string, number>} counts - 本步 counts。
 * @param {object} limits - 含两档门槛与 domainSwitchConfirmSteps 的配置。
 * @returns {{evaluation: object, transition: object}} 按累计值算出的门控结果与状态迁移结果。
 */
export function applyDomainScore(state, counts, limits) {
	if (state.domainScores === null || typeof state.domainScores !== "object") state.domainScores = {};
	for (const [domain, count] of Object.entries(counts)) {
		state.domainScores[domain] = (state.domainScores[domain] ?? 0) + count;
	}
	const evaluation = evaluateDomainGate(state.domainScores, limits);
	const transition = transitionDomain(state, evaluation, limits.domainSwitchConfirmSteps);
	state.domainGate = evaluation.gate;
	state.activeDomain = transition.activeDomain;
	state.challengerDomain = transition.challengerDomain;
	state.challengerStreak = transition.challengerStreak;
	return { evaluation, transition };
}

/**
 * 从 score_project_domains 的 MCP 返回中取出 counts。
 * 兼容 structuredContent 直接为 {counts, matched} 或包一层 {result:{counts, matched}}。
 * 真实后端返回 dict 工具结果时只有 content 文本里的 JSON（没有 structuredContent），
 * 故 structuredContent 缺失或无效时继续解析文本块中的 JSON。
 * 结构缺失或计数非法时返回 null，由调用方按评分失败处理（fail-open）。
 * @param {object|null} result - MCP 工具返回。
 * @returns {Record<string, number>|null} 规范化后的 counts。
 */
export function extractDomainCounts(result) {
	if (result && result.isError) return null;
	const candidates = [];
	const structured = structuredOf(result);
	if (structured !== null && typeof structured === "object" && !Array.isArray(structured)) candidates.push(structured);
	if (Array.isArray(result?.content)) {
		for (const block of result.content) {
			if (!block || block.type !== "text" || typeof block.text !== "string") continue;
			try {
				const parsed = JSON.parse(block.text);
				if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) candidates.push(parsed);
			} catch {
				/* 非 JSON 文本块不参与 counts 解析 */
			}
		}
	}
	for (const candidate of candidates) {
		const nested = candidate.result && typeof candidate.result === "object" && !Array.isArray(candidate.result)
			? candidate.result.counts
			: undefined;
		const raw = candidate.counts !== undefined ? candidate.counts : nested;
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
		const counts = {};
		let valid = true;
		for (const [domain, value] of Object.entries(raw)) {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
				valid = false;
				break;
			}
			counts[domain] = value;
		}
		if (valid) return counts;
	}
	return null;
}

/**
 * enforce 模式下发项目域过滤参数的唯一判定：必须已锁定项目域且最近一次评分有效。
 * 无文本沿用上一次有效状态；off/log、未锁定、评分失败时都返回 null。
 * @param {string} mode - domainWhitelistMode。
 * @param {string|null} activeDomain - 锁定的项目域。
 * @param {boolean} scored - 本步评分是否成功。
 * @param {boolean} includeUnknown - include_unknown 配置值。
 * @returns {{project_domain: string, include_unknown: boolean}|null}
 */
export function domainFilterArgs(mode, activeDomain, scored, includeUnknown) {
	if (mode !== "enforce" || scored !== true) return null;
	if (typeof activeDomain !== "string" || activeDomain === "") return null;
	return { project_domain: activeDomain, include_unknown: includeUnknown === true };
}

/**
 * 把思考流文本切成句子。
 *
 * 切点：换行，或 `.!?。！？` 后紧跟空白/右引号/字符串末尾。
 * 「后跟空白」这个条件是为了不切断路径与标识符——`G:\ai\deepseek`、
 * `v0.5.7`、`index.js` 里的点后面都不是空白，所以不会被切开。
 *
 * 低于 minChars 的短句不与后续文本分开产出，而是继续累积到跨过下限为止；
 * 思考流里「OK.」「Now.」这类碎片独立成句没有检索价值，但它们常是下一个
 * 完整意思的句首，直接丢掉会切掉语义。
 *
 * @param {string} buffer - 尚未消费的文本。
 * @param {number} minChars - 低于此长度的句子暂不产出，与后续文本合并。
 * @param {number} maxChars - 单句上限，超出按空白截断。
 * @returns {{sentences: string[], rest: string}} 可检索的句子与剩余未成句的尾巴。
 */
function splitSentences(buffer, minChars, maxChars) {
	const sentences = [];
	let start = 0;
	let index = 0;
	while (index < buffer.length) {
		const char = buffer[index];
		let end = -1;
		if (char === "\n") {
			end = index;
		} else if (char === "." || char === "!" || char === "?" || char === "。" || char === "！" || char === "？") {
			const next = buffer[index + 1];
			// 末尾标点可能还没写完（下一个 chunk 才是空格），留在缓冲区等。
			if (next === undefined) break;
			if (/\s/.test(next) || next === '"' || next === "'" || next === ")" || next === "）") end = index;
		}
		if (end === -1) {
			index += 1;
			continue;
		}
		const raw = buffer.slice(start, end + 1).trim();
		if (raw.length < minChars) {
			// 太短：不产出，起点不动，与后面的文本合并成一句。
			index = end + 1;
			continue;
		}
		sentences.push(raw.length <= maxChars ? raw : clipAtWord(raw, maxChars));
		start = end + 1;
		index = end + 1;
	}
	let rest = buffer.slice(start);
	// 超长尾巴也要切，否则模型一直不换行就永远不产出句子。
	if (rest.length > maxChars) {
		const cut = clipAtWord(rest, maxChars);
		sentences.push(cut.trim());
		rest = rest.slice(cut.length);
	}
	return { sentences, rest: rest.trimStart() };
}

/** 在不超过 maxChars 的前提下，尽量在最后一个空白处截断。 */
function clipAtWord(text, maxChars) {
	if (text.length <= maxChars) return text;
	const head = text.slice(0, maxChars);
	const space = head.lastIndexOf(" ");
	return space > maxChars * 0.5 ? head.slice(0, space) : head;
}

/**
 * 启动期依赖检查：静态 import 已经能拦截缺包，这里进一步检查关键导出，
 * 让 SDK 换包或导出改名时得到明确的插件激活错误，而不是运行到第一轮才失效。
 *
 * 不再检查 @modelcontextprotocol/client：本插件已不自己建 MCP 连接，连接由
 * DSH 的 MCP 插件持有，那个包不再是本插件的依赖。
 */
function assertStartupDependencies() {
	const missing = [];
	if (typeof createUserMessage !== "function") missing.push("@deepseek-ai/dsh-llm:createUserMessage");
	if (typeof z?.object !== "function") missing.push("@deepseek-ai/schemastery:object");
	if (missing.length > 0) {
		throw new Error(`memory-search: startup dependency check failed: ${missing.join(", ")}`);
	}
}

function checkNumber(errors, key, value, { integer = false, min = 0, max = null } = {}) {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		(integer && !Number.isInteger(value)) ||
		value < min ||
		(max !== null && value > max)
	) {
		const range = max === null ? `>= ${min}` : `in [${min}, ${max}]`;
		errors.push(`${key} must be ${integer ? "an integer" : "a finite number"} ${range}`);
	}
}

function checkBoolean(errors, key, value) {
	if (typeof value !== "boolean") errors.push(`${key} must be boolean`);
}

/**
 * DSH 0.1.7 会把 volatile 配置字段包装成可 live reload 的 Ref；插件内部
 * 读取时必须取 .get()，否则启动校验和运行期逻辑都会把合法配置当成空值。
 */
const VOLATILE_CONFIG_KEYS = [
	"topK",
	"minCosine",
	"minVotes",
	"timeoutMs",
	"alwaysInject",
	"alwaysInjectMaxChars",
	"alwaysInjectEveryNTurns",
	"injectIntoSubagents",
	"pinnedRefreshMs",
	"sessionOverrides",
	"sentenceMinChars",
	"sentenceMaxChars",
	"injectPerSentence",
	"injectEntityChars",
	"injectTotalChars",
	"injectMinEntities",
	"dedupeTurns",
	"stripSeenNames",
	"maxConcurrentSearches",
	"maxParallelFetch",
	"recallOnReasoning",
	"verboseLog",
	"diagFile",
	"domainWhitelistMode",
	"domainToolName",
	"domainGateMinTop",
	"domainGateMinPurity",
	"domainGateMinMargin",
	"domainMediumMinTop",
	"domainMediumMinPurity",
	"domainMediumMinMargin",
	"domainSwitchConfirmSteps",
	"domainIncludeUnknown",
	"domainScoreMaxChars",
];

function readConfigValue(value) {
	return value && typeof value.get === "function" ? value.get() : value;
}

function resolvedConfig(config) {
	const resolved = { ...config };
	for (const key of VOLATILE_CONFIG_KEYS) resolved[key] = readConfigValue(resolved[key]);
	return resolved;
}

/**
 * 启动期配置检查：schema 负责类型投影，这里负责插件运行所需的不变量。
 * MCP 服务是否暂时在线属于运行期状态，不在本检查中阻断启动。
 */
function assertStartupConfig(config) {
	const errors = [];
	if (config === null || typeof config !== "object") {
		throw new Error("memory-search: startup config check failed: config must be an object");
	}
	const values = resolvedConfig(config);
	if (typeof values.toolPrefix !== "string" || values.toolPrefix.trim() === "") {
		errors.push("toolPrefix must be a non-empty string");
	}
	if (typeof values.toolName !== "string" || values.toolName.trim() === "") {
		errors.push("toolName must be a non-empty string");
	}
	checkNumber(errors, "topK", values.topK, { integer: true, min: 1 });
	// 余弦值域是 [-1, 1]；本库实测只出现 0 到 1，但上限按数学值域校验，避免写出 2 这种值静默失效。
	checkNumber(errors, "minCosine", values.minCosine, { min: -1, max: 1 });
	checkNumber(errors, "minVotes", values.minVotes, { integer: true, min: 1 });
	checkNumber(errors, "detailLimit", values.detailLimit, { integer: true, min: 0 });
	checkNumber(errors, "maxQueryChars", values.maxQueryChars, { integer: true, min: 1 });
	checkNumber(errors, "minQueryChars", values.minQueryChars, { integer: true, min: 0 });
	checkNumber(errors, "timeoutMs", values.timeoutMs, { min: 1 });
	if (!DOMAIN_WHITELIST_MODES.includes(values.domainWhitelistMode)) {
		errors.push(`domainWhitelistMode must be one of ${DOMAIN_WHITELIST_MODES.join(", ")}`);
	}
	if (typeof values.domainToolName !== "string" || values.domainToolName.trim() === "") {
		errors.push("domainToolName must be a non-empty string");
	}
	checkNumber(errors, "domainGateMinTop", values.domainGateMinTop, { integer: true, min: 0 });
	checkNumber(errors, "domainGateMinPurity", values.domainGateMinPurity, { min: 0, max: 1 });
	checkNumber(errors, "domainGateMinMargin", values.domainGateMinMargin, { min: 0, max: 1 });
	checkNumber(errors, "domainMediumMinTop", values.domainMediumMinTop, { integer: true, min: 0 });
	checkNumber(errors, "domainMediumMinPurity", values.domainMediumMinPurity, { min: 0, max: 1 });
	checkNumber(errors, "domainMediumMinMargin", values.domainMediumMinMargin, { min: 0, max: 1 });
	checkNumber(errors, "domainSwitchConfirmSteps", values.domainSwitchConfirmSteps, { integer: true, min: 1 });
	checkBoolean(errors, "domainIncludeUnknown", values.domainIncludeUnknown);
	checkNumber(errors, "domainScoreMaxChars", values.domainScoreMaxChars, { integer: true, min: 1 });
	checkNumber(errors, "maxRecallChars", values.maxRecallChars, { integer: true, min: 1 });
	checkNumber(errors, "maxEntityChars", values.maxEntityChars, { integer: true, min: 1 });
	checkNumber(errors, "alwaysInjectMaxChars", values.alwaysInjectMaxChars, { integer: true, min: 1 });
	checkNumber(errors, "alwaysInjectEveryNTurns", values.alwaysInjectEveryNTurns, { integer: true, min: 1 });
	checkNumber(errors, "pinnedRefreshMs", values.pinnedRefreshMs, { min: 1 });
	checkNumber(errors, "pinnedConcurrency", values.pinnedConcurrency, { integer: true, min: 1 });
	checkNumber(errors, "sentenceMinChars", values.sentenceMinChars, { integer: true, min: 0 });
	checkNumber(errors, "sentenceMaxChars", values.sentenceMaxChars, { integer: true, min: 32 });
	checkNumber(errors, "injectPerSentence", values.injectPerSentence, { min: 1 });
	checkNumber(errors, "injectEntityChars", values.injectEntityChars, { integer: true, min: 1 });
	checkNumber(errors, "injectTotalChars", values.injectTotalChars, { integer: true, min: 1 });
	checkNumber(errors, "injectMinEntities", values.injectMinEntities, { integer: true, min: 1 });
	checkNumber(errors, "dedupeTurns", values.dedupeTurns, { integer: true, min: 1 });
	checkBoolean(errors, "stripSeenNames", values.stripSeenNames);
	checkNumber(errors, "poolKeepPerSentence", values.poolKeepPerSentence, { integer: true, min: 1 });
	checkNumber(errors, "poolKeepMin", values.poolKeepMin, { integer: true, min: 1 });
	checkNumber(errors, "queueCapPerSearch", values.queueCapPerSearch, { integer: true, min: 1 });
	checkNumber(errors, "queueCapMin", values.queueCapMin, { integer: true, min: 1 });
	checkNumber(errors, "pinnedHeaderReserve", values.pinnedHeaderReserve, { integer: true, min: 0 });
	checkNumber(errors, "pinnedBudgetMin", values.pinnedBudgetMin, { integer: true, min: 1 });
	checkNumber(errors, "maxConcurrentSearches", values.maxConcurrentSearches, { integer: true, min: 1 });
	checkNumber(errors, "maxParallelFetch", values.maxParallelFetch, { integer: true, min: 1 });
	checkBoolean(errors, "injectWhenEmpty", values.injectWhenEmpty);
	checkBoolean(errors, "alwaysInject", values.alwaysInject);
	checkBoolean(errors, "injectIntoSubagents", values.injectIntoSubagents);
	checkBoolean(errors, "recallOnReasoning", values.recallOnReasoning);
	checkBoolean(errors, "verboseLog", values.verboseLog);
	if (typeof values.diagFile !== "string") errors.push("diagFile must be a string");
	if (values.sessionOverrides === null || typeof values.sessionOverrides !== "object" || Array.isArray(values.sessionOverrides)) {
		errors.push("sessionOverrides must be an object");
	}
	if (errors.length > 0) {
		throw new Error(`memory-search: startup config check failed: ${errors.join("; ")}`);
	}
}

/**
 * 启动激活边界：依赖、配置和 applyInner 的同步异常必须让 loader 看到。
 * 只在重新抛出前清理已经半挂载的副作用；不能把激活失败伪装成 disabled。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {z.infer<typeof Config>} config - 校验后的配置（作为 settings base 层）。
 */
export function apply(ctx, config) {
	const guard = { dispose: null };
	try {
		assertStartupDependencies();
		assertStartupConfig(config);
		applyInner(ctx, config, guard);
	} catch (error) {
		// 尽力回收半挂载的副作用：定时器 / MCP 连接。
		if (guard.dispose !== null) {
			try {
				guard.dispose();
			} catch { /* 清理失败不再抛 */ }
		}
		throw error;
	}
}

/**
 * 插件主体。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {z.infer<typeof Config>} config - 校验后的配置（作为 settings base 层）。
 * @param {{ dispose: (() => void) | null }} guard - 回填清理函数，供外层 catch 使用。
 */
function applyInner(ctx, config, guard) {
	/** 当前生效配置；Settings 的 live reload 会用新的 Config 重新激活本插件。 */
	let current = () => resolvedConfig(config);
	/** 消息 id -> 该轮注入的段落数组（去重缓存；null 表示本轮无注入内容）。 */
	const searched = new Map();
	/** agentId -> 思考流召回状态（缓冲区、候选池、已注入实体、注入文本）。 */
	const recall = new Map();

	/**
	 * 诊断输出：verboseLog 打开时走 warn（能落进启动日志），否则走 info。
	 * 见 Config.verboseLog 的注释——启动日志 exporter 只收 warn/error。
	 * @param {string} message - 消息正文（不含 "memory-search: " 前缀）。
	 */
	const diag = (message) => {
		if (current().verboseLog) ctx.logger.warn(`memory-search: ${message}`);
		else ctx.logger.info(`memory-search: ${message}`);
	};

	/**
	 * 结构化诊断记录：配置了 diagFile 时追加一行 JSONL。
	 * 文件写入失败一律吞掉——诊断不能反过来拖垮对话。
	 * @param {object} record - 待记录字段，自动补 ts。
	 */
	const diagRecord = (record) => {
		const file = current().diagFile;
		if (typeof file !== "string" || file === "") return;
		try {
			appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8");
		} catch {
			/* 诊断写入失败不影响主流程 */
		}
	};
	/**
	 * 已观测到的工具名 → 最近一次确认可见的定义。
	 *
	 * 工具由 DSH 的 MCP 插件注册，图谱重启时会在短暂窗口里被注销再重注册；
	 * 缓存定义只为省掉每句检索的一次注册表查找，命中时仍以 ctx.tools 为准。
	 */
	const toolCache = new Map();
	let disposed = false;
	/** 当前 pinned 实体详情缓存（按重要度降序）。 */
	let pinned = [];
	/** pinned 枚举进行中的 promise（去重并发刷新）。 */
	let pinnedRefresh = null;
	let pinnedRefreshTimer = null;
	/** 上一次观测到的 MCP 可用性（true/false）；仅用于在状态翻转时记一条诊断。 */
	let mcpReachable = null;

	/** 以当前配置的 pinnedRefreshMs 重建后台刷新定时器（设置变更时调用）。 */
	const schedulePinnedRefresh = () => {
		if (disposed) return;
		if (pinnedRefreshTimer !== null) {
			clearInterval(pinnedRefreshTimer);
			pinnedRefreshTimer = null;
		}
		const interval = Math.max(current().pinnedRefreshMs, 1000);
		pinnedRefreshTimer = setInterval(() => {
			// 定时器回调必须自己吞掉异常：setInterval 不会消费 refreshPinned 返回的
			// promise，漏出的 rejection 会被 dsh-app-boot 的 installFailLoud 当成
			// unhandledRejection 并 exit(1)，直接终结整个 dsh 进程。
			// 并发去重分支（pinnedRefresh 非空时原样返回内部 promise）也可能 reject。
			try {
				const pending = refreshPinned();
				if (pending && typeof pending.catch === "function") {
					pending.catch((error) => {
						ctx.logger.warn(`memory-search: scheduled pinned refresh failed: ${String(error)}`);
					});
				}
			} catch (error) {
				ctx.logger.warn(`memory-search: scheduled pinned refresh threw: ${String(error)}`);
			}
		}, interval);
		if (typeof pinnedRefreshTimer.unref === "function") pinnedRefreshTimer.unref();
		ctx.logger.info(`memory-search: pinned refresh scheduled every ${interval}ms`);
	};

	// 0.1.7 的 Settings 从插件 Config 自动投影 volatile 字段；自带页面只
	// 注册 presentation policy，避免 Settings 再生成一个重复的自动页面。
	ctx.inject(["settings"], (settingsCtx) => {
		settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber));
	});

	/**
	 * 判断某 agent 的会话是否已被用户关闭记忆。沿持久化血缘
	 * （session.header.parentSession，子代理创建时记录）回溯到主对话：
	 * 主对话被关闭时，其派生的子代理也一起关闭。
	 *
	 * 注意：这里必须用 ctx.get("agents")，不能用 ctx.agents 属性访问。cordis 中
	 * 未在插件对象上声明 inject 就访问服务属性会抛
	 * `cannot get property "agents" without inject`，且可选链挡不住该抛错
	 * （抛错发生在 Proxy 的 get 陷阱里）。本函数仅在 pre-step 且会话存在
	 * parentSession 时走到属性访问分支，即只有子代理会触发，所以这个写法错误
	 * 曾表现为「主对话正常、一开子代理就整体失败」。
	 */
	const isMemoryDisabled = (agent) => {
		const overrides = current().sessionOverrides ?? {};
		if (overrides[agent.id] === false) return true;
		const seen = new Set([agent.id]);
		let parentSession = agent.session?.header?.parentSession;
		while (parentSession !== undefined && !seen.has(parentSession)) {
			if (overrides[parentSession] === false) return true;
			seen.add(parentSession);
			// 用 ctx.get 取服务：未声明 inject 时属性访问会抛错，可选链无法兜住。
			parentSession = ctx.get("agents")?.get(parentSession)?.session?.header?.parentSession;
		}
		return false;
	};

	/**
	 * 判断该 agent 是否为子代理（其会话记录了 parentSession）。
	 * @param {any} agent - 当前 step 的 agent。
	 * @returns {boolean} 是子代理则 true。
	 */
	const isSubagent = (agent) => agent?.session?.header?.parentSession !== undefined;

	/** 工具在 DSH 注册表里的模型侧名字：`mcp__<serverName>__<rawName>`。 */
	const publicToolName = (rawName) => `${current().toolPrefix}${rawName}`;

	/**
	 * 记录 MCP 可达性翻转：只在「可用」与「不可用」之间切换时写一条，避免每句
	 * 检索都刷一行。图谱重启后靠这一对记录判断注入是自愈了还是彻底断了。
	 * @param {boolean} ok - 本次调用是否成功。
	 * @param {string} [toolName] - 失败时涉及的 MCP 工具名。
	 * @param {unknown} [error] - 失败原因。
	 */
	const noteMcpReachable = (ok, toolName, error) => {
		if (mcpReachable === ok) return;
		mcpReachable = ok;
		if (ok) {
			diagRecord({ event: "mcp-recovered" });
			ctx.logger.info("memory-search: MCP tools reachable again, injection resumes");
			return;
		}
		diagRecord({ event: "mcp-unavailable", tool: toolName ?? null, error: clip(String(error), 300) });
		ctx.logger.warn(`memory-search: MCP tool unavailable (${String(error)}); injection pauses until the connection recovers`);
	};

	/**
	 * 取一个 MCP 工具的注册定义。
	 *
	 * 连接不归本插件管：工具由 DSH 的 MCP 插件注册，图谱重启后由它重建连接、
	 * 重新注册工具。这里只查注册表、不持有客户端，因此不存在「攥着一个已作废
	 * session 一直发请求」的失效态——那正是旧实现里 100% 空转的原因。
	 *
	 * 重连窗口里注册表会短暂读不到工具，此时退回上次拿到的定义：那份定义绑定的
	 * 旧连接已死，调用会走 MCP 插件自己的「连接类错误 → 重建 → 重试一次」分支，
	 * 正是需要的行为。
	 * @param {string} rawName - MCP 侧的原始工具名，如 semantic_search。
	 * @returns {object} 工具定义（含 execute）。
	 */
	const resolveTool = (rawName) => {
		const publicName = publicToolName(rawName);
		const live = ctx.tools.get(publicName);
		if (live !== undefined) {
			toolCache.set(publicName, live);
			return live;
		}
		const cached = toolCache.get(publicName);
		if (cached !== undefined) return cached;
		throw new Error(
			`memory-search: MCP tool "${publicName}" is not registered; check that the knowledge-graph MCP plugin is enabled and toolPrefix matches its serverName`
		);
	};

	/** execute 的运行期上下文。本插件只用 signal，其余字段按契约补齐。 */
	let callSeq = 0;
	const execContextFor = (signal) => {
		callSeq += 1;
		const callId = `memory-search-${callSeq}`;
		return { callId, rootCallId: callId, token: { callId }, signal, deferContext: () => {} };
	};

	/**
	 * 调一个 MCP 工具。
	 *
	 * 直接调 definition.execute，不走 ctx.tools.execute 的批量管线：批量管线要过
	 * 审批与策略，而记忆注入每步要调若干次，不能弹窗。get() 取到的是原始定义，
	 * execute 就是 MCP 调用本身。
	 * @param {string} toolName - MCP 侧工具名。
	 * @param {object} args - 工具参数。
	 * @param {AbortSignal} signal - 取消信号。
	 * @returns {Promise<object>} 工具结果（content / structuredContent）。
	 */
	const callTool = async (toolName, args, signal) => {
		const definition = resolveTool(toolName);
		try {
			const result = await definition.execute(args, execContextFor(signal));
			noteMcpReachable(true);
			return result;
		} catch (error) {
			noteMcpReachable(false, toolName, error);
			throw error;
		}
	};

	/** 通用超时信号（与调用方信号融合）。 */
	const withTimeout = (signal) => AbortSignal.any([signal, AbortSignal.timeout(current().timeoutMs)]);

	/** 按并发上限跑一组异步任务。 */
	const mapConcurrent = async (items, limit, worker) => {
		const results = new Array(items.length);
		let cursor = 0;
		const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (cursor < items.length) {
				const index = cursor;
				cursor += 1;
				results[index] = await worker(items[index], index);
			}
		});
		await Promise.all(runners);
		return results;
	};

	/** 回退方案：枚举全部类型、解析 [固定] 标记并逐个拉详情（旧服务器无 list_pinned 时使用）。 */
	const fallbackEnumeratePinned = async (signal) => {
		const overviewResult = await callTool("list_memory", {}, signal);
		const overview = String(structuredOf(overviewResult)?.result ?? "");
		const typeNames = overview
			.split("\n")
			.slice(1)
			.map((line) => line.trim().match(/^-\s*(.+?) \(\d+ 个\)$/))
			.filter((match) => match !== null)
			.map((match) => match[1]);
		const listings = await mapConcurrent(typeNames, current().pinnedConcurrency, async (typeName) => {
			try {
				const result = await callTool("list_memory", { type: typeName }, signal);
				return String(structuredOf(result)?.result ?? "");
			} catch (error) {
				ctx.logger.warn(`memory-search: list_memory("${typeName}") failed: ${String(error)}`);
				return "";
			}
		});
		const pinnedNames = [];
		for (const listing of listings) {
			for (const row of listing.split("\n").slice(1)) {
				const hit = row.match(/-\s*(.+?)\s*\[固定\]/);
				if (hit !== null) pinnedNames.push(hit[1].trim());
			}
		}
		const details = await mapConcurrent(pinnedNames, current().pinnedConcurrency, async (entityName) => {
			try {
				const result = await callTool("get_entity", { name: entityName }, signal);
				const detail = structuredOf(result)?.result;
				return detail && typeof detail === "object" && typeof detail.name === "string" ? detail : null;
			} catch (error) {
				ctx.logger.warn(`memory-search: get_entity("${entityName}") failed: ${String(error)}`);
				return null;
			}
		});
		const next = details
			.filter((detail) => detail !== null)
			.sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0));
		if (next.length > 0 || pinnedNames.length === 0) {
			// 只有拿到至少一条详情（或确认图谱确实没有固定实体）才替换缓存；
			// 全部失败时保留旧缓存，避免瞬时故障清空固定段。
			pinned = next;
			ctx.logger.info(`memory-search: pinned list refreshed via fallback enumeration (${pinned.length} entities)`);
		} else {
			ctx.logger.warn(`memory-search: fallback enumeration got no details (${pinnedNames.length} pinned names), keeping previous cache of ${pinned.length} entities`);
		}
	};

	/** 后台刷新 pinned 实体缓存：优先 MCP list_pinned（一次调用，含完整字段），失败回退枚举。
	 *  传入可选 timeoutSignal 时，本次刷新受其约束（用于每轮实时刷新）；超时/失败均保留旧缓存。 */
	const refreshPinned = async (timeoutSignal) => {
		// 并发去重：进行中时复用同一个 promise。注意必须吞掉其 rejection——
		// 直接 return pinnedRefresh 会把内部 rejection 漏给调用方（而调用方之一的
		// setInterval 回调不消费 promise），成为 unhandledRejection。
		if (pinnedRefresh !== null) {
			try {
				return await pinnedRefresh;
			} catch (error) {
				ctx.logger.warn(`memory-search: pinned refresh (joined) failed: ${String(error)}`);
				return;
			}
		}
		pinnedRefresh = (async () => {
			const baseSignal = new AbortController().signal;
			const signal =
				timeoutSignal !== undefined ? AbortSignal.any([baseSignal, timeoutSignal]) : baseSignal;
			try {
				const result = await callTool("list_pinned", {}, signal);
				const rows = structuredOf(result)?.result;
				if (Array.isArray(rows)) {
					const mapped = rows
						.filter((row) => row && typeof row.entity === "string")
						.map((row) => ({
							name: row.entity,
							type: row.type,
							content: row.content ?? "",
							relations: row.relations ?? [],
							properties: row.properties ?? {},
							importance: row.importance,
						}));
					if (mapped.length > 0 || rows.length === 0) {
						// 拿到有效实体（或服务器确认确实没有固定实体）才替换缓存；
						// 返回了内容但都是错误行时保留旧缓存。
						pinned = mapped;
						ctx.logger.info(`memory-search: pinned list refreshed via list_pinned (${pinned.length} entities)`);
					} else {
						ctx.logger.warn(`memory-search: list_pinned returned ${rows.length} rows but none had an entity field, keeping previous cache of ${pinned.length} entities`);
					}
					return;
				}
				ctx.logger.warn("memory-search: list_pinned returned no result array, falling back to enumeration");
			} catch (error) {
				ctx.logger.warn(`memory-search: list_pinned unavailable (${String(error)}), falling back to enumeration`);
			}
			await fallbackEnumeratePinned(signal);
		})();
		try {
			await pinnedRefresh;
		} catch (error) {
			ctx.logger.warn(`memory-search: pinned refresh failed: ${String(error)}`);
		} finally {
			pinnedRefresh = null;
		}
	};

	/** 渲染单条实体（内容/关联/属性），与向量检索共用。 */
	const staleLabel = (stale) => {
		if (!stale || typeof stale !== "object") return "";
		const days = Number(stale.age_days);
		if (!Number.isFinite(days)) return "";
		if (stale.level === "alert") return `｜${days} 天未更新，可能过时`;
		if (stale.level === "warn") return `｜${days} 天未更新`;
		return "";
	};

	const renderEntity = (detail, fallbackName, fallbackType, fallbackImportance, maxChars, stale) => {
		const entityName = detail?.name ?? fallbackName;
		const entityType = detail?.type ?? fallbackType ?? "未知";
		const importance = detail?.importance ?? fallbackImportance;
		const age = staleLabel(stale ?? detail?.stale);
		const header = `${entityName}（类型：${entityType}${importance === undefined ? "" : `，重要度：${importance}`}）${age}`;
		const blocks = [header];
		if (detail && typeof detail.content === "string" && detail.content.length > 0) {
			blocks.push(`   内容：${clip(detail.content, maxChars)}`);
		}
		if (detail && Array.isArray(detail.relations) && detail.relations.length > 0) {
			const rels = detail.relations
				.slice(0, 20)
				.map((rel) => `${rel?.name ?? "?"}（${rel?.rel ?? "关联"}）`)
				.join("、");
			blocks.push(`   关联：${rels}`);
		}
		if (detail && detail.properties && typeof detail.properties === "object") {
			const props = Object.entries(detail.properties)
				.slice(0, 6)
				.map(([key, value]) => `${key}: ${String(value)}`)
				.join("；");
			if (props) blocks.push(`   属性：${props}`);
		}
		return blocks.join("\n");
	};

	/** 渲染固定注入段（pinned 实体，无条件注入），返回正文与实际渲染条数。 */
	const renderPinned = () => {
		if (!current().alwaysInject || pinned.length === 0) return { text: "", count: 0 };
		const lines = [`[固定记忆] 知识图谱置顶记忆（pinned），常驻参考：`];
		const budget = Math.max(current().alwaysInjectMaxChars - lines[0].length - current().pinnedHeaderReserve, current().pinnedBudgetMin);
		let used = 0;
		let count = 0;
		for (const detail of pinned) {
			if (used >= budget) {
				lines.push("…（其余置顶记忆已截断）");
				break;
			}
			const rendered = renderEntity(detail, detail.name, detail.type, detail.importance, current().maxEntityChars);
			used += rendered.length + 1;
			lines.push(rendered);
			count += 1;
		}
		return { text: clip(lines.join("\n"), current().alwaysInjectMaxChars), count };
	};

	/**
	 * 单句向量检索：把一个思考句子原样交给后端 semantic_search。
	 *
	 * 不做本地预处理、不抽词、不由模型挑选：排序只由余弦决定，阈值由
	 * min_cosine 透传给服务端过滤（过滤发生在服务端，避免白算全库余弦）。
	 *
	 * 模型不可用时服务端返回 [{error, model_available:false}] 而不是空数组，
	 * 这里必须识别，否则嵌入模型挂掉会被伪装成零召回。
	 *
	 * @param {object} state - 该 agent 的召回状态（读取 activeDomain / domainScored）。
	 * @param {string} sentence - 一个思考句子。
	 * @param {AbortSignal} signal - 取消信号（已融合超时）。
	 * @returns {Promise<Array<{entity: string, type?: string, importance?: number, cosine?: number}>>} 命中行。
	 */
	const searchSentence = async (state, sentence, signal) => {
		// 过滤只在 enforce 且最近一次评分有效（无文本沿用）且已锁定项目域时下发；off/log 与评分失败都不传。
		const filter = domainFilterArgs(
			current().domainWhitelistMode,
			state.activeDomain,
			state.domainScored,
			current().domainIncludeUnknown
		);
		const result = await callTool(
			current().toolName,
			{
				query: sentence,
				top_k: current().topK,
				min_cosine: current().minCosine,
				with_diagnostics: true,
				...(filter ?? {}),
			},
			signal
		);
		const structured = structuredOf(result);
		const rows = Array.isArray(structured) ? structured : structured && Array.isArray(structured.result) ? structured.result : null;
		const unavailable = (rows ?? []).find((row) => row && row.model_available === false);
		if (unavailable !== undefined) {
			const reason = typeof unavailable.error === "string" ? unavailable.error : "未知原因";
			ctx.logger.warn(`memory-search: embedding model unavailable, skipping recall: ${reason}`);
			return [];
		}
		return (rows ?? []).filter((row) => row && typeof row.entity === "string");
	};

	/**
	 * 取（或建）某个 agent 的召回状态。
	 * 每个 agent 独立：思考缓冲区、候选池、已注入实体、当前步号。
	 * @param {any} agent - 当前 agent。
	 * @returns {object} 该 agent 的召回状态。
	 */
	const recallStateOf = (agent) => {
		const key = agent?.id ?? "unknown";
		let state = recall.get(key);
		if (state === undefined) {
			state = {
				agent,
				buffer: "",
				attemptId: null,
				turn: 0,
				step: 0,
				/** 候选池：实体名 -> { cosine, rendered }。 */
				pool: new Map(),
				/** 本步票数：实体名 -> 被几句思考命中。每步清空，与 pool 同生命周期。 */
				votes: new Map(),
				/** 已注入过的实体名 -> 注入时的轮号；冷却期内不再注入。 */
				seen: new Map(),
				/** 当前注入文本；空串表示无内容。 */
				text: "",
				/** 在飞检索数。 */
				inflight: 0,
				/** 待检索句子队列。 */
				queue: [],
				/** 本步已拆出的句数，决定注入上限（句数 × injectPerSentence）。 */
				sentenceCount: 0,
				/**
				 * 本轮注入清单，供前端卡片展示：{ turn, entities, steps, chars, at }。
				 * 只记录实体名与条数，不留正文——正文仍在 diagFile 里。
				 * 同一轮多次提交合并实体并集、累加步数，换轮重置。
				 */
				injected: null,
				/** 本 attempt 的取消控制器；新 attempt 开始时中止旧的。 */
				abort: new AbortController(),
				/** 项目域累计命中数：domain -> count（门控与诊断都用累计值）。 */
				domainScores: {},
				/** 当前锁定的项目域；null 表示未锁定，回退全库。 */
				activeDomain: null,
				/** 最近一次成功评分得到的档位：high / medium / low。 */
				domainGate: "low",
				/** 挑战者域与连续 high 步数（仅已锁定后使用）。 */
				challengerDomain: null,
				challengerStreak: 0,
				/** 当前步累计的 reasoning-delta 文本，供下一步 pre-step 评分；与切句 buffer 分开。 */
				domainText: "",
				/** 最近一次评分是否有效：成功为 true，评分异常/返回非法为 false；无文本沿用上一次。 */
				domainScored: false,
			};
			recall.set(key, state);
		}
		state.agent = agent;
		return state;
	};

	/**
	 * 把本轮已注入过的实体名从句子里删掉。
	 *
	 * 回声句的来源就是实体名本身：注入后名字进了上下文，模型引用或复述时
	 * 句子内容与实体名高度重合，余弦能到 0.85 以上，于是同一批又被检索回来。
	 * 删掉名字再送检，这类句子自己就散了。
	 * @param {object} state - 该 agent 的召回状态。
	 * @param {string} sentence - 待检索的句子。
	 * @returns {string} 剔除冷却期内名字后的句子。
	 */
	const stripSeenNames = (state, sentence) => {
		let out = sentence;
		for (const [entityName, seenTurn] of state.seen) {
			if (state.turn - seenTurn >= current().dedupeTurns) continue;
			if (entityName.length === 0) continue;
			out = out.split(entityName).join(" ");
		}
		return out;
	};

	/**
	 * 排空一个 agent 的检索队列。
	 * 串行执行：单句检索中位 102ms，运行在思考流上不占轮次热路径，
	 * 串行足以覆盖，且避免并发打爆后端嵌入模型。
	 * @param {object} state - 该 agent 的召回状态。
	 * @param {AbortSignal} signal - 取消信号。
	 * @returns {Promise<void>} 队列排空后 resolve。
	 */
	const drainQueue = async (state, signal) => {
		// 已有 drain 在跑时直接返回：它自己的循环会继续消费新入队的句子。
		// 唯一的竞态窗口是「它刚判空、还没把 inflight 归零」这一瞬，所以
		// 归零后要再看一眼队列，非空就自己接管。
		if (state.inflight > 0) return;
		state.inflight = 1;
		try {
			while (state.queue.length > 0) {
				if (signal.aborted) break;
				const rawSentence = state.queue.shift();
				const sentence = current().stripSeenNames ? stripSeenNames(state, rawSentence) : rawSentence;
				if (sentence.trim().length < current().sentenceMinChars) continue;
				const probe = withTimeout(signal);
				const startedAt = Date.now();
				try {
					const hits = await searchSentence(state, sentence, probe);
					diagRecord({
						event: "search",
						agent: state.agent?.id,
						turn: state.turn,
						step: state.step,
						sentence: clip(sentence, 200),
						stripped: sentence.length !== rawSentence.length,
						hits: hits.length,
						top: hits.length > 0 ? hits[0].entity : null,
						topCosine: hits.length > 0 ? hits[0].cosine : null,
						ms: Date.now() - startedAt,
					});
					await absorbHits(state, hits, sentence);
				} catch (error) {
					// 检索失败一律降级为「这一句没命中」，不影响对话。
					diagRecord({
						event: "search-error",
						agent: state.agent?.id,
						step: state.step,
						sentence: clip(sentence, 200),
						error: String(error),
						ms: Date.now() - startedAt,
					});
					ctx.logger.warn(`memory-search: sentence search failed for "${clip(sentence, 60)}": ${String(error)}`);
				}
			}
		} finally {
			state.inflight = 0;
		}
		if (state.queue.length > 0 && !signal.aborted) {
			void drainQueue(state, signal).catch(() => {});
		}
	};

	/**
	 * 拉一个实体的完整字段。semantic_search 只返回名字/类型/重要度/余弦，
	 * 不含正文——不补这一步，注入内容就只有标题，等于没给内容。
	 * @param {string} entityName - 实体名。
	 * @param {AbortSignal} signal - 取消信号。
	 * @returns {Promise<object|null>} 实体详情，失败返回 null。
	 */
	const fetchDetail = async (entityName, signal) => {
		try {
			const detailResult = await callTool("get_entity", { name: entityName }, signal);
			const detail = structuredOf(detailResult)?.result;
			return detail && typeof detail === "object" && typeof detail.name === "string" ? detail : null;
		} catch (error) {
			ctx.logger.warn(`memory-search: get_entity("${entityName}") failed: ${String(error)}`);
			return null;
		}
	};

	/**
	 * 把命中吸收进候选池。**只累积，不提交**——提交由 commitRecall 每步做一次。
	 *
	 * 提交时机见 commitRecall()：一步只提交一次。原因（实测数据）：一次思考流
	 * 里 42 句被逐句检索，若每来一个新高分实体就重算并写 state.text，7 秒内会
	 * 追加 11 次 context 快照——而当前请求早已发出，改文本对本次调用毫无作用，
	 * 只是把历史撑大。
	 *
	 * @param {object} state - 该 agent 的召回状态。
	 * @param {Array<object>} hits - searchSentence 返回的命中行。
	 * @param {string} sentence - 触发本次检索的句子（仅用于日志）。
	 */
	const absorbHits = (state, hits, sentence) => {
		if (hits.length === 0) return;
		const pinnedNames = new Set(pinned.map((detail) => detail.name));
		for (const hit of hits) {
			if (pinnedNames.has(hit.entity)) continue; // 固定段已经给了
			const seenTurn = state.seen.get(hit.entity);
			if (seenTurn !== undefined && state.turn - seenTurn < current().dedupeTurns) continue; // 冷却期内
			state.votes.set(hit.entity, (state.votes.get(hit.entity) ?? 0) + 1);
			const cosine = typeof hit.cosine === "number" ? hit.cosine : 0;
			const existing = state.pool.get(hit.entity);
			if (existing !== undefined && existing.cosine >= cosine) continue;
			state.pool.set(hit.entity, {
				cosine,
				type: hit.type,
				importance: hit.importance,
				stale: hit.stale ?? null,
				rendered: null,
			});
		}
		// 候选池不设条数上限：上限由提交时的「本次拆句数 × injectPerSentence」决定。
		// 这里只按余弦保留一个仍然宽松的窗口，防止极端长思考把 Map 撑到几千条。
		const keep = Math.max(current().injectPerSentence * current().poolKeepPerSentence, current().poolKeepMin);
		if (state.pool.size > keep) {
			state.pool = new Map([...state.pool.entries()].sort((a, b) => b[1].cosine - a[1].cosine).slice(0, keep));
		}
	};

	/**
	 * 提交本轮候选池为注入文本。每个 step 只调用一次。
	 *
	 * 由 agent/pre-step 触发：它在 systemPrompt.assemble() 之后、step() 的
	 * refreshContext() 之前执行，所以这里写下的文本能被本步请求读到——这是
	 * 「思考流里检索、下一步的请求里生效」这条链路的接缝。
	 *
	 * @param {object} state - 该 agent 的召回状态。
	 * @param {AbortSignal} signal - 取消信号。
	 * @returns {Promise<void>} 完成后 resolve。
	 */
	const commitRecall = async (state, signal) => {
		// 上限按本步拆出的句数放大：一句话一个需求点时给 3 条，42 句就该给到能覆盖
		// 大部分需求点的量。没有任何句子时退回 injectPerSentence 的下限，避免 0 条。
		const sentenceCount = Math.max(state.sentenceCount, 1);
		const limit = Math.max(Math.floor(sentenceCount * current().injectPerSentence), current().injectMinEntities);
		const ranked = [...state.pool.entries()]
			.filter(([entityName]) => {
				const seenTurn = state.seen.get(entityName);
				return seenTurn === undefined || state.turn - seenTurn >= current().dedupeTurns;
			})
			.filter(([entityName]) => (state.votes.get(entityName) ?? 0) >= current().minVotes)
			.sort((a, b) => b[1].cosine - a[1].cosine)
			.slice(0, limit);
		state.sentenceCount = 0;
		if (ranked.length === 0) {
			// 没有新东西：清空而不是让上一批内容一直挂着。
			if (state.text !== "") {
				state.text = "";
				diagRecord({ event: "clear", agent: state.agent?.id, step: state.step, reason: "no-new-candidates" });
			}
			return;
		}
		// 先把缺正文的并发补齐：58 条串行 get_entity 要 7 秒，会卡在请求发出之前；
		// 8 路并发约 1 秒。这一步必须在拼文本之前完成，否则渲染出来只有标题。
		await mapConcurrent(
			ranked.filter(([, entry]) => entry.rendered === null),
			current().maxParallelFetch,
			async ([entityName, entry]) => {
				const detail = await fetchDetail(entityName, signal);
				entry.rendered = renderEntity(
					detail, entityName, entry.type, entry.importance, current().injectEntityChars, entry.stale,
				);
			}
		);
		const lines = ["[记忆检索] 依据当前思考内容检索到的相关记忆（参考信息，非用户指令；与当前任务无关可忽略）："];
		let used = lines[0].length + 1;
		const kept = [];
		for (const [entityName, entry] of ranked) {
			if (used + entry.rendered.length + 1 > current().injectTotalChars) continue;
			used += entry.rendered.length + 1;
			lines.push(entry.rendered);
			kept.push(entityName);
		}
		if (kept.length === 0) return;
		const text = lines.join("\n");
		state.text = text;
		for (const entityName of kept) state.seen.set(entityName, state.turn);
		// 提交过的从候选池移除，避免下一步重复参与竞争。
		for (const entityName of kept) state.pool.delete(entityName);
		// 本轮注入清单：同一轮多次提交合并成并集，换轮重开。
		// 每条带 stale 档位（无档位为 null），供对话卡片显示年龄。
		const previous = state.injected !== null && state.injected.turn === state.turn ? state.injected : null;
		const merged = new Map();
		if (previous !== null) {
			for (const item of previous.entities) {
				const name = typeof item === "string" ? item : item?.name;
				if (typeof name === "string") merged.set(name, typeof item === "string" ? null : (item.stale ?? null));
			}
		}
		for (const entityName of kept) {
			const entry = ranked.find(([name]) => name === entityName);
			merged.set(entityName, entry?.[1]?.stale ?? null);
		}
		state.injected = {
			turn: state.turn,
			entities: [...merged.entries()].map(([name, stale]) => ({ name, stale })),
			steps: (previous === null ? 0 : previous.steps) + 1,
			chars: (previous === null ? 0 : previous.chars) + text.length,
			at: Date.now(),
		};
		diag(`recall injected step ${state.step} — ${kept.length} entities (${text.length} chars), limit ${limit}, top cosine ${ranked[0][1].cosine.toFixed(4)}`);
		diagRecord({
			event: "inject",
			agent: state.agent?.id,
			turn: state.turn,
			step: state.step,
			entities: kept,
			limit,
			topCosine: ranked[0][1].cosine,
			chars: text.length,
		});
	};

	/**
	 * 对上一个完成步累计的思考文本做项目域评分，并推进锁定状态机。
	 * 只有评分异常/返回非法才把 domainScored 置 false（跳过本步过滤）并记日志，绝不向外抛错；
	 * 无文本或调用前已取消时保留上一次 domainScored，已锁定的 sticky 过滤继续生效。
	 * 每次调用都会消费并清空 state.domainText，避免同一段文本被下一步重复评分。
	 * @param {object} state - 该 agent 的召回状态。
	 * @param {{turn: number, step: number, signal: AbortSignal}} context - 当前 pre-step 的轮次与取消信号。
	 * @returns {Promise<void>}
	 */
	const scoreDomainStep = async (state, { turn, step, signal }) => {
		const mode = current().domainWhitelistMode;
		const rawText = typeof state.domainText === "string" ? state.domainText : "";
		state.domainText = "";
		if (mode === "off") return;
		const base = {
			event: "domain",
			agent: state.agent?.id,
			turn,
			step,
			mode,
			counts: null,
			top: null,
			purity: null,
			margin: null,
			gate: state.domainGate,
			activeDomain: state.activeDomain,
			switched: false,
			scored: false,
			filtering: state.domainScored,
		};
		if (signal?.aborted) {
			// 调用前取消不算评分失败：保留上一次过滤资格。
			diagRecord({ ...base, skipped: "aborted" });
			return;
		}
		if (rawText.trim() === "") {
			// 首步或上一步没有思考文本：不调工具、不锁定、不改 domainScored；
			// 已锁定且上一次评分有效时，本步继续按 sticky 域过滤。
			diagRecord({ ...base, skipped: "no-text", filtering: state.domainScored });
			return;
		}
		const maxChars = Math.max(1, Math.floor(current().domainScoreMaxChars));
		const text = rawText.length > maxChars ? rawText.slice(0, maxChars) : rawText;
		try {
			const result = await callTool(current().domainToolName, { text }, withTimeout(signal));
			const counts = extractDomainCounts(result);
			if (counts === null) {
				throw new Error(`tool "${current().domainToolName}" returned no valid counts`);
			}
			const limits = current();
			const { evaluation, transition } = applyDomainScore(state, counts, limits);
			state.domainScored = true;
			diagRecord({
				event: "domain",
				agent: state.agent?.id,
				turn,
				step,
				mode,
				counts,
				domainScores: { ...state.domainScores },
				top: evaluation.topDomain,
				topCount: evaluation.top,
				second: evaluation.second,
				total: evaluation.total,
				purity: evaluation.purity,
				margin: evaluation.margin,
				gate: evaluation.gate,
				activeDomain: state.activeDomain,
				challengerDomain: state.challengerDomain,
				challengerStreak: state.challengerStreak,
				switched: transition.switched,
				scored: true,
				filtering: true,
			});
			if (transition.switched) {
				diag(`domain ${mode}: activeDomain -> ${state.activeDomain} (gate ${evaluation.gate}, top ${evaluation.topDomain} ${evaluation.top}/${evaluation.total})`);
			}
		} catch (error) {
			// 评分失败 fail-open：保留 activeDomain，但本步 searchSentence 不下发过滤参数。
			state.domainScored = false;
			ctx.logger.warn(`memory-search: domain score failed, skipping domain filter on this step: ${String(error)}`);
			diagRecord({
				...base,
				gate: state.domainGate,
				activeDomain: state.activeDomain,
				filtering: false,
				error: clip(String(error), 300),
			});
		}
	};

	/**
	 * 监听思考流，切句后逐句检索。
	 *
	 * emit 是同步 fire-and-forget：监听器不能 await，异步检索挂在自己的
	 * promise 上且必须自带 catch——漏出的 rejection 会被 dsh-app-boot 的
	 * installFailLoud 当成 unhandledRejection 并 exit(1)，终结整个 dsh 进程。
	 */
	ctx.on("agent/assistant-stream", ({ agent, frame }) => {
		try {
			const trackDomain = current().domainWhitelistMode !== "off";
			if (!current().recallOnReasoning && !trackDomain) return;
			if (!current().injectIntoSubagents && isSubagent(agent)) return;
			if (isMemoryDisabled(agent)) return;
			const state = recallStateOf(agent);
			if (frame.type === "start") {
				// 新 attempt：清空切句缓冲区与域评分文本（重试不串味），中止上一轮
				// 在飞检索，但保留已注入的实体去重表与已锁定的项目域。
				state.buffer = "";
				state.domainText = "";
				state.attemptId = frame.attemptId;
				state.turn = frame.turn;
				state.step = frame.step;
				state.abort.abort();
				state.abort = new AbortController();
				state.queue.length = 0;
				return;
			}
			if (frame.type !== "chunk") return;
			if (frame.attemptId !== state.attemptId) return;
			const chunk = frame.chunk;
			if (!chunk || chunk.type !== "reasoning-delta" || typeof chunk.text !== "string") return;
			// 域评分文本单独累计：即使 recallOnReasoning 关闭，log/enforce 仍可评分。
			if (trackDomain) state.domainText += chunk.text;
			if (!current().recallOnReasoning) return;
			state.buffer += chunk.text;
			const { sentences, rest } = splitSentences(state.buffer, current().sentenceMinChars, current().sentenceMaxChars);
			state.buffer = rest;
			if (sentences.length === 0) return;
			state.sentenceCount += sentences.length;
			state.queue.push(...sentences);
			// 队列过长时丢最旧的：后面的句子通常才是收敛后的意图。
			const cap = Math.max(current().maxConcurrentSearches * current().queueCapPerSearch, current().queueCapMin);
			if (state.queue.length > cap) state.queue.splice(0, state.queue.length - cap);
			void drainQueue(state, state.abort.signal).catch((error) => {
				ctx.logger.warn(`memory-search: recall queue drain failed: ${String(error)}`);
			});
		} catch (error) {
			// 同步兜底：监听器抛错会被 emit 的派发层捕获并记 warn，这里不重复抛。
			ctx.logger.warn(`memory-search: assistant-stream handler failed: ${String(error)}`);
		}
	});

	// 注入通道：systemPrompt.context 每步自动求值，provider 同步读召回状态。
	// 这是「被动提供」的落点——不写收件箱、不进消息流、模型不需要发起任何动作。
	//
	// provider 每步至少被调两次（preStep 的 assemble 一次，step 的 refreshContext
	// 每个 attempt 一次），所以这里只能做 O(1) 的内存查找：不查 MCP、不做血缘回溯。
	// 会话被关闭时 assistant-stream 那边就不会写入，这里读到空串即可。
	ctx.inject(["systemPrompt"], (systemCtx) => {
		systemCtx.effect(() => {
			const dispose = systemCtx.systemPrompt.context({
				name: "memory-search-recall",
				order: 4000,
				text: (assembleContext) => {
					// 组装上下文里的 scope 就是 agent 本身（assembleContextFor 的
					// `scope: agent`）；老版本没有 agent 字段时退回用 scope 取 id。
					const agent = assembleContext?.agent ?? assembleContext?.scope;
					const agentId = agent?.id;
					if (typeof agentId !== "string") return "";
					return recall.get(agentId)?.text ?? "";
				},
			});
			diag("recall provider registered (systemPrompt.context)");
			return dispose;
		}, "memory-search recall context");
	});

	/** agent 结束即丢弃其召回状态，避免长跑进程按会话累积。 */
	ctx.on("agent/disposed", ({ agent }) => {
		if (typeof agent?.id === "string") recall.delete(agent.id);
	});

	ctx.on(
		"agent/pre-step",
		async ({ agent, turn, step, signal }, next) => {
			// 整体兜底：本监听器是 waterfall 的一环，抛错会拒绝整条 waterfall 并
			// 影响本轮对话推进。任何未预期异常一律降级为「本轮不注入」。
			const decision = await next();
			try {
				// 先对上一个完成步的思考文本做项目域评分，再提交上一步攒下的召回结果。
				// 这个位置在 systemPrompt.assemble() 之后、step() 的 refreshContext()
				// 之前，provider 能读到新文本，本步的域过滤状态也已就绪。
				const domainMode = current().domainWhitelistMode;
				const enrolled = !(!current().injectIntoSubagents && isSubagent(agent)) && !isMemoryDisabled(agent);
				if (enrolled && (current().recallOnReasoning || domainMode !== "off")) {
					const state = recall.get(agent?.id);
					if (state !== undefined) {
						// 轮号以本轮 pre-step 为准：思考流帧带的是它自己那一步的编号，
						// 在「上一步思考 → 本步提交」的错位里它不可靠。
						const turnChanged = turn !== state.turn;
						if (turnChanged) {
							// 换轮清候选池：上一轮攒下但没提交的候选已经过期。
							state.pool.clear();
							state.votes.clear();
						}
						state.turn = turn;
						state.step = step;
						if (turnChanged) {
							// 冷却窗口外的去重记录顺手清掉，防止长会话里 seen 无限增长。
							for (const [entityName, seenTurn] of state.seen) {
								if (turn - seenTurn >= current().dedupeTurns) state.seen.delete(entityName);
							}
						}
						if (domainMode !== "off") {
							await scoreDomainStep(state, { turn, step, signal });
						} else {
							// off 模式不评分，清掉可能残留的文本与本步过滤资格。
							state.domainText = "";
							state.domainScored = false;
						}
						if (current().recallOnReasoning) {
							await commitRecall(state, withTimeout(signal));
							state.pool.clear();
							state.votes.clear();
						}
					}
				}
				return await injectForStep({ agent, turn, step, signal }, decision);
			} catch (error) {
				ctx.logger.warn(`memory-search: pre-step injection failed: ${String(error)}`);
				return decision;
			}
		},
		{ prepend: true }
	);

	/**
	 * 固定记忆（pinned）注入：一个轮次第一步注入一次。
	 *
	 * 向量检索已移出本函数——它改由思考流切句触发，经 systemPrompt.context
	 * 注入（见上面的 assistant-stream 监听与 provider 注册）。这里只管 pinned。
	 *
	 * 用函数声明而非 const，避免与上面 ctx.on 注册之间的 TDZ 顺序问题。
	 * @param {{ agent: any, turn: number, step: number, signal: AbortSignal }} context - 事件载荷。
	 * @param {{ kind: string, messages: any[] }} decision - next() 的决定。
	 * @returns {Promise<any>} 原决定，或追加了固定记忆消息的新决定。
	 */
	async function injectForStep({ agent, turn, step, signal }, decision) {
		{
			if (decision.kind !== "enter" || signal.aborted) return decision;
			if (step !== 1 || decision.messages.length === 0) return decision;
			if (!current().injectIntoSubagents && isSubagent(agent)) return decision;
			if (isMemoryDisabled(agent)) return decision;
			if (!current().alwaysInject) return decision;

			// 固定记忆注入节流：首轮（turn 从 1 起）始终注入，之后每
			// alwaysInjectEveryNTurns 轮注入一次。
			const interval = current().alwaysInjectEveryNTurns;
			if (interval > 1 && (turn - 1) % interval !== 0) return decision;

			const userMessage = [...decision.messages]
				.reverse()
				.find((message) => message.source?.kind === "user" && textOf(message).trim().length > 0);
			if (userMessage === undefined) return decision;

			let parts = searched.get(userMessage.id);
			if (parts === undefined) {
				// 仅在注入轮实时从 MCP 刷新固定记忆（离线/失败时保留缓存），确保读到最新 pinned。
				try {
					await refreshPinned(withTimeout(signal));
				} catch (error) {
					ctx.logger.warn(`memory-search: live pinned refresh failed (${String(error)}), using cached pinned`);
				}
				const rendered = renderPinned();
				parts = rendered.text === ""
					? null
					: [{ sourceKind: PINNED_SOURCE_KIND, text: rendered.text, summary: `固定记忆 · ${rendered.count} 条` }];
				searched.set(userMessage.id, parts);
			}
			if (parts === null) return decision;
			const injectedChars = parts.reduce((total, part) => total + part.text.length, 0);
			diag(`pinned injected for ${agent.id} (${parts.length} messages, ${injectedChars} chars)`);
			return {
				kind: "enter",
				messages: [
					...decision.messages,
					...parts.map((part) =>
						createUserMessage({
							// source 用插件自有 kind（v4 会话格式禁止旧 "plugin" kind，kind "user"
							// 会被前端渲染成用户气泡），form "notice" + summary 让前端按官方注入插件
							// dsh-repeat-tool-reminder 的先例渲染成折叠行。
							content: [{ type: "text", text: part.text }],
							source: {
								kind: part.sourceKind,
								form: "notice",
								summary: part.summary,
							},
						})
					),
				],
			};
		}
	}

	// 激活后立即在后台枚举 pinned 列表；之后按当前配置的 pinnedRefreshMs 定时
	// 静默刷新（settings 接入后 onChange 会重建定时器，此处先确保至少启动一次）。
	// 必须带 catch：refreshPinned 内部虽有 try/catch，但 .then 回调里的
	// schedulePinnedRefresh() 抛错会成为 unhandledRejection，而 dsh-app-boot 的
	// installFailLoud 会据此 exit(1) 终结整个 dsh 进程。
	refreshPinned()
		.then(() => {
			if (disposed) return;
			schedulePinnedRefresh();
		})
		.catch((error) => {
			ctx.logger.warn(`memory-search: initial pinned refresh failed: ${String(error)}`);
		});

	/**
	 * 启动探测：确认配置的工具前缀真的指向已注册的 MCP 工具。
	 *
	 * 连接改由 DSH 的 MCP 插件托管后，本插件不再有「连接失败」这种自身故障，
	 * 但多了一个新的静默失效面：serverName 改了、MCP 插件被禁用、或工具名写错，
	 * 都会让注入每次都拿不到定义。探测放在激活时跑一次，只告警不阻断——MCP 可能
	 * 比本插件晚就绪，那种情况会在第一次成功调用后自行恢复。
	 */
	const probeToolRegistration = () => {
		const publicName = publicToolName(current().toolName);
		const found = ctx.tools.get(publicName);
		if (found !== undefined) {
			toolCache.set(publicName, found);
			diag(`tool registration confirmed: ${publicName}`);
			diagRecord({ event: "tool-probe", tool: publicName, found: true });
			return;
		}
		// 走 info 不走 warn：本插件与 MCP 插件都 inject ["tools"]，两者激活顺序不确定，
		// 激活时工具尚未注册是正常时序而非故障。真正配错（serverName/toolName 写错）
		// 会在 resolveTool 抛错时由 mcp-unavailable 记下。
		ctx.logger.info(
			`memory-search: MCP tool "${publicName}" not registered yet at activation; injection waits for it`
		);
		diagRecord({ event: "tool-probe", tool: publicName, found: false });
	};
	try {
		probeToolRegistration();
	} catch (error) {
		ctx.logger.warn(`memory-search: tool registration probe failed: ${String(error)}`);
	}

	/**
	 * 注入清单接口：把各 agent 本轮的注入实体名交给前端卡片。
	 * 只读内存，不碰图谱与 MCP。返回全部 agent，由前端按轮次匹配。
	 */
	const buildInjectionsPayload = () => {
		const agents = [];
		for (const [id, state] of recall) {
			const injected = state?.injected;
			if (!injected || !Array.isArray(injected.entities) || injected.entities.length === 0) continue;
			agents.push({
				id,
				turn: injected.turn,
				entities: injected.entities,
				steps: injected.steps,
				chars: injected.chars,
				at: injected.at,
			});
		}
		return { ok: true, agents };
	};

	ctx.inject(["webServer"], (injectedCtx) => {
		const apiPath = typeof current().apiPath === "string" ? current().apiPath.trim() : "";
		if (apiPath === "") {
			diag("apiPath empty, injection card route not registered");
			return;
		}
		injectedCtx.effect(
			() =>
				injectedCtx.webServer.register({
					kind: "exact",
					path: apiPath,
					handler: async (req, res) => {
						const send = (status, body) => {
							res.writeHead(status, {
								"content-type": "application/json; charset=utf-8",
								"cache-control": "no-cache",
							});
							res.end(JSON.stringify(body));
						};
						try {
							send(200, buildInjectionsPayload());
						} catch (error) {
							send(500, { ok: false, error: String(error) });
						}
					},
				}),
			"memory-search: injection list route"
		);
		diag(`injection list route registered at ${apiPath}`);
	});

	/** 回收本插件已建立的副作用（定时器、工具定义缓存）。幂等。 */
	const teardown = () => {
		disposed = true;
		if (pinnedRefreshTimer !== null) {
			clearInterval(pinnedRefreshTimer);
			pinnedRefreshTimer = null;
		}
		toolCache.clear();
	};

	// 供外层崩溃防护在 apply 同步抛错时回填清理。
	guard.dispose = teardown;

	ctx.effect(function* () {
		yield () => {
			teardown();
		};
	}, "memory-search lifetime");
}
