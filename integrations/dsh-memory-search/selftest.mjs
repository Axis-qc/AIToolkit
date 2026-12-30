/**
 * 插件侧离线验证：模块导出、Config 默认值、项目域判分/锁定/过滤纯逻辑，
 * 以及「插件不再本地调模型」这一约束。
 *
 * 运行方式：peer 依赖需在 DSH 安装目录下解析，故把 index.js 与本文件拷到
 * G:\ai\deepseek\versions\<ver>\__intent_test\ 下再运行。源码文件名两种都认
 * （index.js 或 plugin.mjs），无需手改 import。
 * 本文件不参与部署（install.mjs 只复制 index/client/package/README）。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 定位插件源码：源码树里是 index.js，按头注释拷到临时目录后常被改名 plugin.mjs。
 * 两种都认，省掉手改 import。
 */
function resolveSource() {
	for (const candidate of ["./index.js", "./plugin.mjs"]) {
		const url = new URL(candidate, import.meta.url);
		try {
			readFileSync(url, "utf8");
			return url;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	throw new Error("index.js / plugin.mjs 都不存在：请在本文件所在目录放一份插件源码");
}

const sourceUrl = resolveSource();
const { Config, name, apply } = await import(sourceUrl.href);
const mod = await import(sourceUrl.href);

let pass = 0;
let fail = 0;

function check(label, actual, expected) {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		pass += 1;
		console.log(`  OK   ${label}`);
	} else {
		fail += 1;
		console.log(`  FAIL ${label}`);
		console.log(`       期望 ${JSON.stringify(expected)}`);
		console.log(`       实际 ${JSON.stringify(actual)}`);
	}
}

console.log("=== 模块导出 ===");
check("name", name, "dsh-memory-search");
check("apply 是函数", typeof apply, "function");

console.log("\n=== Config 字段（旧检索路径相关项应已移除）===");
const cfg = new Config({});
const val = (v) => (v && typeof v.get === "function" ? v.get() : v);
check("toolName 默认 semantic_search", val(cfg.toolName), "semantic_search");
check("minCosine 默认 0.45", val(cfg.minCosine), 0.45);
check("intentEnabled 已移除", cfg.intentEnabled, undefined);
check("intentToolName 已移除", cfg.intentToolName, undefined);
check("intentProvider 已移除", cfg.intentProvider, undefined);
check("intentModel 已移除", cfg.intentModel, undefined);
check("intentTimeoutMs 已移除", cfg.intentTimeoutMs, undefined);
check("intentContextTurns 已移除", cfg.intentContextTurns, undefined);

console.log("\n=== 源码约束：插件只调 MCP，不本地处理 ===");
const src = readFileSync(sourceUrl, "utf8");
// 只统计「代码」而非注释里的提及：去掉行注释与块注释后再数
const codeOnly = src
	.replace(/\/\*[\s\S]*?\*\//g, "")
	.replace(/^\s*\/\/.*$/gm, "");
for (const sym of [
	"ctx.llm",
	"BlockAssembler",
	"INTENT_SYSTEM_PROMPT",
	"parseIntentKeywords",
	"extractIntentKeywords",
	// 旧路径：直连 search_memory 做字面检索
	"performRecall",
	"intentEnabled",
	"intentToolName",
	// 旧路径：调 recall_for_turn 由服务端模型挑选条目
	"performIntentRecall",
	"user_text",
]) {
	const n = codeOnly.split(sym).length - 1;
	check(`代码中无 ${sym}`, n, 0);
}
console.log("  （createUserMessage 仍需保留：它是注入消息的构造入口）");
check("仍 import createUserMessage", codeOnly.includes("createUserMessage"), true);

console.log("\n=== 项目域白名单配置 ===");
const domainDefaults = {
	domainWhitelistMode: "off",
	domainToolName: "score_project_domains",
	domainGateMinTop: 10,
	domainGateMinPurity: 0.85,
	domainGateMinMargin: 0.70,
	domainMediumMinTop: 3,
	domainMediumMinPurity: 0.60,
	domainMediumMinMargin: 0.30,
	domainSwitchConfirmSteps: 2,
	domainIncludeUnknown: true,
	domainScoreMaxChars: 20000,
};
for (const [key, expected] of Object.entries(domainDefaults)) {
	check(`${key} 默认 ${JSON.stringify(expected)}`, val(cfg[key]), expected);
	check(`${key} 进了 volatile 列表`, codeOnly.includes(`"${key}"`), true);
}
check("domainWhitelistMode 有启动校验", codeOnly.includes("values.domainWhitelistMode"), true);
check("domainWhitelistMode 只接受 off/log/enforce", codeOnly.includes("DOMAIN_WHITELIST_MODES.includes(values.domainWhitelistMode)"), true);
check("domainToolName 有启动校验", codeOnly.includes("values.domainToolName.trim()"), true);
for (const key of [
	"domainGateMinTop",
	"domainGateMinPurity",
	"domainGateMinMargin",
	"domainMediumMinTop",
	"domainMediumMinPurity",
	"domainMediumMinMargin",
	"domainSwitchConfirmSteps",
	"domainScoreMaxChars",
]) {
	check(`${key} 有启动校验`, codeOnly.includes(`"${key}", values.${key}`), true);
}
check("domainIncludeUnknown 有启动校验", codeOnly.includes('"domainIncludeUnknown", values.domainIncludeUnknown'), true);
{
	let rejected = "";
	try {
		apply({}, new Config({ domainWhitelistMode: "bogus" }));
	} catch (error) {
		rejected = String(error);
	}
	check("非法 domainWhitelistMode 被启动校验拒绝", rejected.includes("domainWhitelistMode"), true);
}

console.log("\n=== 向量检索约束 ===");
check("单句检索把句子原样当 query", codeOnly.includes("query: sentence"), true);
check("min_cosine 取自配置项 minCosine", codeOnly.includes("min_cosine: current().minCosine"), true);
check("不再硬编码 min_cosine: 0.0", codeOnly.includes("min_cosine: 0.0"), false);
check("识别 model_available 静默降级", codeOnly.includes("model_available === false"), true);
// 阈值必须真的传给服务端，而不是只在本地过滤（本地过滤会白算全库余弦）
check("minCosine 进了 volatile 列表", codeOnly.includes('"minCosine"'), true);
check("启动校验覆盖 minCosine", codeOnly.includes('"minCosine", values.minCosine'), true);

console.log("\n=== 去重按轮次冷却（dedupeTurns）===");
check("seen 以 turn 记录", codeOnly.includes("state.seen.set(entityName, state.turn)"), true);
check("提交时按冷却窗口过滤", codeOnly.includes("state.turn - seenTurn >= current().dedupeTurns"), true);
check("入池时跳过冷却期内", codeOnly.includes("state.turn - seenTurn < current().dedupeTurns"), true);
check("换轮清掉过期记录", codeOnly.includes("state.seen.delete(entityName)"), true);
// 回声句：检索前剔除冷却期内的实体名
check("检索前剔名字", codeOnly.includes("stripSeenNames(state, rawSentence)"), true);
check("已无 dedupeSteps", src.includes("dedupeSteps"), false);

console.log("\n=== 硬编码常量已全部配置化 ===");
for (const key of [
	"injectMinEntities",
	"dedupeTurns",
	"stripSeenNames",
	"poolKeepPerSentence",
	"poolKeepMin",
	"queueCapPerSearch",
	"queueCapMin",
	"pinnedHeaderReserve",
	"pinnedBudgetMin",
]) {
	check(`${key} 是配置项`, val(cfg[key]) !== undefined, true);
	check(`${key} 进了 volatile 列表`, codeOnly.includes(`"${key}"`), true);
	check(`${key} 有启动校验`, codeOnly.includes(`"${key}", values.${key}`), true);
}
check("dedupeTurns 默认 1", val(cfg.dedupeTurns), 1);
check("stripSeenNames 默认开", val(cfg.stripSeenNames), true);
check("候选池不再硬编码 200", codeOnly.includes("* 40, 200)"), false);
check("队列不再硬编码 8", codeOnly.includes("* 8, 8)"), false);
check("注入下限不再硬编码 3", codeOnly.includes(", 3);"), false);
check("pinned 余量不再硬编码 16", codeOnly.includes("- 16, 64)"), false);

console.log("\n=== parseIntentKeywords 已移出插件（服务端接管）===");
check("插件不再导出 parseIntentKeywords", mod.parseIntentKeywords, undefined);
check("插件不再导出 INTENT_SYSTEM_PROMPT", mod.INTENT_SYSTEM_PROMPT, undefined);

console.log("\n=== 连接归 DSH 托管（不再自建 MCP 客户端）===");
check("仍声明 inject tools", JSON.stringify(mod.inject), JSON.stringify(["tools"]));
// 自建连接会在图谱重启后攥着作废 session 一直空转；这类符号出现即代表改回旧实现。
for (const sym of [
	"@modelcontextprotocol/client",
	"StreamableHTTPClientTransport",
	"getClient",
	"connectPromise",
]) {
	check(`代码中无 ${sym}`, codeOnly.split(sym).length - 1, 0);
}
check("经 ctx.tools 取定义", codeOnly.includes("ctx.tools.get(publicName)"), true);
check("调 definition.execute", codeOnly.includes("definition.execute(args, execContextFor(signal))"), true);
check("toolPrefix 默认 mcp__knowledge-graph__", val(cfg.toolPrefix), "mcp__knowledge-graph__");
check("toolPrefix 有启动校验", codeOnly.includes("values.toolPrefix"), true);
check("旧 url 配置项已移除", cfg.url, undefined);
check("旧 url 校验已移除", codeOnly.includes('"url", values.url'), false);

console.log("\n=== 注入清单接口（卡片数据源）===");
check("apiPath 默认值", val(cfg.apiPath), "/memory-search/api");
check("有 buildInjectionsPayload", codeOnly.includes("buildInjectionsPayload"), true);
check("注册 webServer 路由", codeOnly.includes('ctx.inject(["webServer"]'), true);
check("记录本轮注入清单", codeOnly.includes("state.injected = {"), true);
const clientSrc = readFileSync(new URL("./client.js", import.meta.url), "utf8");
check("client 默认路径一致", clientSrc.includes('var DEFAULT_API_PATH = "/memory-search/api"'), true);
check("client 拉取注入清单", clientSrc.includes("fetchInjected(apiPath"), true);

console.log("\n=== 项目域 gate 阈值边界 ===");
const domainLimits = {
	domainGateMinTop: 10,
	domainGateMinPurity: 0.85,
	domainGateMinMargin: 0.70,
	domainMediumMinTop: 3,
	domainMediumMinPurity: 0.60,
	domainMediumMinMargin: 0.30,
	domainSwitchConfirmSteps: 2,
};
const gateOf = (counts) => mod.evaluateDomainGate(counts, domainLimits);
const freshDomainState = (overrides = {}) => ({
	domainScores: {},
	activeDomain: null,
	domainGate: "low",
	challengerDomain: null,
	challengerStreak: 0,
	...overrides,
});
const feedDomain = (state, counts) => mod.applyDomainScore(state, counts, domainLimits);

{
	const r = gateOf({ stellaris: 10 });
	check(
		"top=10 且满分 → high",
		[r.topDomain, r.top, r.second, r.total, r.purity, r.margin, r.gate],
		["stellaris", 10, 0, 10, 1, 1, "high"]
	);
}
check("top=9 未达 high 门槛（其余满分）→ medium", gateOf({ stellaris: 9, blender: 1 }).gate, "medium");
check(
	"purity=0.85 边界 + margin=0.70 边界 → high",
	(() => {
		const r = gateOf({ stellaris: 17, blender: 3 });
		return [r.purity, r.margin, r.gate];
	})(),
	[0.85, 0.70, "high"]
);
check(
	"purity=0.84 低于 high 门槛 → medium",
	(() => {
		const r = gateOf({ stellaris: 84, blender: 10, mc: 6 });
		return [r.purity, r.margin, r.gate];
	})(),
	[0.84, 0.74, "medium"]
);
check("medium top=3 边界 → medium", gateOf({ stellaris: 3, blender: 1 }).gate, "medium");
check("medium top=2 不足 → low", gateOf({ stellaris: 2, blender: 1 }).gate, "low");
check(
	"medium purity=0.60 且 margin=0.30 边界 → medium",
	(() => {
		const r = gateOf({ stellaris: 6, blender: 3, mc: 1 });
		return [r.purity, r.margin, r.gate];
	})(),
	[0.60, 0.30, "medium"]
);
check(
	"medium purity=0.60 但 margin=0.25 → low",
	(() => {
		const r = gateOf({ stellaris: 12, blender: 7, mc: 1 });
		return [r.purity, r.margin, r.gate];
	})(),
	[0.60, 0.25, "low"]
);
check(
	"medium purity=0.55 低于门槛 → low",
	(() => {
		const r = gateOf({ stellaris: 11, blender: 7, mc: 2 });
		return [r.purity, r.margin, r.gate];
	})(),
	[0.55, 0.20, "low"]
);
check(
	"空 counts → low 且无 topDomain",
	(() => {
		const r = gateOf({});
		return [r.topDomain, r.total, r.purity, r.margin, r.gate];
	})(),
	[null, 0, 0, 0, "low"]
);
check("并列 top（margin=0）→ low", gateOf({ stellaris: 5, blender: 5 }).gate, "low");

console.log("\n=== 项目域锁定 / sticky / 挑战切换（gate 按累计 domainScores） ===");
{
	const state = freshDomainState();
	const s1 = feedDomain(state, { stellaris: 4, blender: 1 });
	check(
		"第一步累计不足 high：不锁定",
		[state.activeDomain, state.domainGate, s1.transition.switched, s1.evaluation.top, s1.evaluation.purity, s1.evaluation.margin],
		[null, "medium", false, 4, 0.8, 0.6]
	);
	const s2 = feedDomain(state, { stellaris: 4, blender: 1 });
	check(
		"第二步累计仍为 medium：不锁定",
		[state.activeDomain, state.domainGate, s2.transition.switched, s2.evaluation.top, state.domainScores.stellaris],
		[null, "medium", false, 8, 8]
	);
	const s3 = feedDomain(state, { stellaris: 9, blender: 1 });
	check(
		"多步低分累计到 high 才锁定（累计 top=17、purity=0.85、margin=0.70）",
		[state.activeDomain, state.domainGate, s3.transition.switched, s3.evaluation.top, s3.evaluation.purity, s3.evaluation.margin],
		["stellaris", "high", true, 17, 0.85, 0.70]
	);
	check("domainScores 累计本步 counts", state.domainScores, { stellaris: 17, blender: 3 });
	const s4 = feedDomain(state, { blender: 5, stellaris: 3 });
	check(
		"锁定后累计 gate 降为 medium 仍保持（sticky）",
		[state.activeDomain, state.domainGate, s4.transition.switched, state.challengerDomain, state.challengerStreak],
		["stellaris", "medium", false, null, 0]
	);
	const s5 = feedDomain(state, { blender: 9, stellaris: 1 });
	check(
		"锁定后累计 gate 降为 low 仍保持（sticky）",
		[state.activeDomain, state.domainGate, s5.transition.switched],
		["stellaris", "low", false]
	);
	check("累计 domainScores 持续累加", state.domainScores, { stellaris: 21, blender: 17 });
}
{
	const state = freshDomainState();
	feedDomain(state, { stellaris: 10 });
	const one = feedDomain(state, { blender: 60 });
	check(
		"另一域单步累计 high 只记挑战，不切换",
		[state.activeDomain, state.domainGate, state.challengerDomain, state.challengerStreak, one.transition.switched],
		["stellaris", "high", "blender", 1, false]
	);
	const resetByOwn = feedDomain(state, { stellaris: 330 });
	check(
		"挑战步后原域累计 high 重置挑战计数",
		[state.activeDomain, state.domainGate, state.challengerDomain, state.challengerStreak, resetByOwn.transition.switched, resetByOwn.evaluation.purity, resetByOwn.evaluation.margin],
		["stellaris", "high", null, 0, false, 0.85, 0.70]
	);
}
{
	const state = freshDomainState();
	feedDomain(state, { stellaris: 10 });
	feedDomain(state, { blender: 60 });
	const interrupted = feedDomain(state, { blender: 30, stellaris: 30 });
	check(
		"挑战中断（累计降为 medium）重置挑战计数",
		[state.activeDomain, state.domainGate, state.challengerDomain, state.challengerStreak, interrupted.transition.switched],
		["stellaris", "medium", null, 0, false]
	);
	const again = feedDomain(state, { blender: 300 });
	check(
		"中断后重新连续计数：第一步累计 high 仍不切换",
		[state.activeDomain, state.challengerDomain, state.challengerStreak, again.transition.switched],
		["stellaris", "blender", 1, false]
	);
	const switched = feedDomain(state, { blender: 300 });
	check(
		"连续两步累计 high 且 top 为挑战域 → 切换",
		[state.activeDomain, state.domainGate, state.challengerDomain, state.challengerStreak, switched.transition.switched],
		["blender", "high", null, 0, true]
	);
}
{
	const state = freshDomainState();
	feedDomain(state, { stellaris: 10 });
	feedDomain(state, { blender: 60 });
	const other = feedDomain(state, { mc: 400 });
	check(
		"连续挑战换成不同域时重新计数",
		[state.activeDomain, state.challengerDomain, state.challengerStreak, other.evaluation.gate, other.transition.switched],
		["stellaris", "mc", 1, "high", false]
	);
}

console.log("\n=== 过滤参数下发条件 ===");
check("off 不传过滤参数", mod.domainFilterArgs("off", "stellaris", true, true), null);
check("log 不传过滤参数", mod.domainFilterArgs("log", "stellaris", true, true), null);
check("enforce 但无 activeDomain 不传", mod.domainFilterArgs("enforce", null, true, true), null);
check("enforce 但本步评分未成功不传", mod.domainFilterArgs("enforce", "stellaris", false, true), null);
check(
	"enforce + 已锁定 + 评分成功 → 传 project_domain/include_unknown",
	mod.domainFilterArgs("enforce", "stellaris", true, false),
	{ project_domain: "stellaris", include_unknown: false }
);
check(
	"includeUnknown 原样透传",
	mod.domainFilterArgs("enforce", "blender", true, true),
	{ project_domain: "blender", include_unknown: true }
);

console.log("\n=== 评分结果解析与异常 fail-open ===");
check("解析 structuredContent 顶层 counts", mod.extractDomainCounts({ structuredContent: { counts: { stellaris: 3 } } }), { stellaris: 3 });
check(
	"解析 structuredContent.result.counts",
	mod.extractDomainCounts({ structuredContent: { result: { counts: { stellaris: 4 }, matched: {} } } }),
	{ stellaris: 4 }
);
check("缺 counts 返回 null", mod.extractDomainCounts({ structuredContent: { matched: {} } }), null);
check("isError 结果返回 null", mod.extractDomainCounts({ isError: true, structuredContent: { counts: { stellaris: 3 } } }), null);
check("非法计数返回 null", mod.extractDomainCounts({ structuredContent: { counts: { stellaris: "3" } } }), null);
check("空返回按无结果处理", mod.extractDomainCounts(null), null);

console.log("\n=== 项目域评分/状态接入（源码约束） ===");
check("domainText 独立累计 reasoning-delta", codeOnly.includes("state.domainText += chunk.text"), true);
check("切句 buffer 与 domainText 分开重置", codeOnly.includes('state.buffer = "";') && codeOnly.includes('state.domainText = ""'), true);
check("pre-step 调评分工具", codeOnly.includes("callTool(current().domainToolName, { text }"), true);
check("评分文本按 domainScoreMaxChars 截断", codeOnly.includes("rawText.slice(0, maxChars)"), true);
check("成功评分后才置 domainScored=true", codeOnly.includes("state.domainScored = true"), true);
check("无文本不调工具", codeOnly.includes('skipped: "no-text"'), true);
check("评分失败只跳过本步过滤", codeOnly.includes("domain score failed, skipping domain filter on this step"), true);
check("评分失败时 domainScored=false", codeOnly.includes("state.domainScored = false"), true);
check("gate 用累计 domainScores 计算", codeOnly.includes("evaluateDomainGate(state.domainScores, limits)"), true);
check("无文本步保留 domainScored", codeOnly.includes("filtering: state.domainScored"), true);
check("diagRecord 记录 domain 事件", codeOnly.includes('event: "domain"'), true);
check("domain 诊断含 counts/top/purity/margin/gate/activeDomain/switched/scored",
	["counts", "top:", "purity:", "margin:", "gate:", "activeDomain:", "switched:", "scored:"].every((field) => codeOnly.includes(field)), true);
check("searchSentence 使用 state 读取域状态", codeOnly.includes("searchSentence = async (state, sentence, signal)"), true);
check("searchSentence 传入过滤参数", codeOnly.includes("...(filter ?? {})"), true);
check("先评分再提交召回", codeOnly.indexOf("await scoreDomainStep(state") < codeOnly.indexOf("await commitRecall(state, withTimeout(signal))"), true);
check("状态初始化含 activeDomain/domainGate/challenger/domainScores/domainText",
	["activeDomain: null", 'domainGate: "low"', "challengerDomain: null", "challengerStreak: 0", "domainScores: {}", 'domainText: ""', "domainScored: false"].every((field) => codeOnly.includes(field)), true);

console.log("\n=== 离线端到端（假 ctx + 假 MCP 工具，驱动真实 apply/pre-step/assistant-stream）===");
async function withDomainHarness({ label, config, score, run }) {
	const dir = mkdtempSync(join(tmpdir(), "dsh-memory-selftest-"));
	const diagFile = join(dir, "diag.jsonl");
	const calls = { score: [], search: [], warnings: [] };
	const agent = { id: `fake-agent-${label}`, session: { header: {} } };
	const handlers = {};
	const scope = () => ({
		effect: (cb) => cb(),
		settings: { configure: () => {} },
		systemPrompt: { context: () => () => {} },
		webServer: { register: () => () => {} },
	});
	const tools = new Map();
	tools.set("mcp__knowledge-graph__semantic_search", {
		execute: async (args) => {
			calls.search.push({ ...args });
			return { structuredContent: [] };
		},
	});
	tools.set("mcp__knowledge-graph__score_project_domains", {
		execute: async (args) => {
			calls.score.push({ ...args });
			return await score(args);
		},
	});
	tools.set("mcp__knowledge-graph__list_pinned", { execute: async () => ({ structuredContent: { result: [] } }) });
	tools.set("mcp__knowledge-graph__get_entity", { execute: async () => ({ structuredContent: { result: null } }) });
	const ctx = {
		logger: { info: () => {}, warn: (message) => calls.warnings.push(String(message)) },
		get: (name) => (name === "agents" ? { get: () => undefined } : undefined),
		on: (event, handler) => {
			(handlers[event] ??= []).push(handler);
		},
		inject: (_names, fn) => fn(scope()),
		effect: () => {},
		fiber: {},
		tools: { get: (name) => tools.get(name) },
	};
	const cfg = new Config({
		apiPath: "",
		alwaysInject: false,
		recallOnReasoning: true,
		diagFile,
		timeoutMs: 2000,
		...config,
	});
	apply(ctx, cfg);
	const preStep = handlers["agent/pre-step"]?.[0];
	const stream = handlers["agent/assistant-stream"]?.[0];
	if (typeof preStep !== "function" || typeof stream !== "function") throw new Error("未注册 pre-step / assistant-stream");
	const runPreStep = (turn, step) =>
		preStep({ agent, turn, step, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [] }));
	const startStep = (turn, step, attemptId) => stream({ agent, frame: { type: "start", attemptId, turn, step } });
	const chunk = (attemptId, text) =>
		stream({ agent, frame: { type: "chunk", attemptId, chunk: { type: "reasoning-delta", text } } });
	const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
	const readRecords = () =>
		readFileSync(diagFile, "utf8")
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line));
	try {
		await run({ calls, runPreStep, startStep, chunk, settle, readRecords, agent });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

{
	const responses = [
		{ structuredContent: { result: { counts: { stellaris: 12, blender: 1 }, matched: {} } } },
		{ structuredContent: { result: { counts: { blender: 70 } } } },
		{ structuredContent: { result: { counts: { blender: 40 } } } },
		{ structuredContent: { result: { counts: { stellaris: 200 } } } },
		() => {
			throw new Error("score backend down");
		},
		{ structuredContent: { result: { counts: { blender: 1100 } } } },
		{ structuredContent: { result: { counts: { blender: 100 } } } },
		{ structuredContent: { result: { counts: { blender: 100 } } } },
	];
	let scoreIndex = 0;
	const texts = {
		step1: "stellaris 项目贴图通道排查",
		step2: "step2 stellaris reasoning sentence for recall.\n",
		step3: "step3 blender reasoning sentence for recall.\n",
		step4: "step4 blender modeling sentence for recall.\n",
		step5: "step5 sticky check sentence for recall.\n",
		step6: "step6 fail open sentence for recall.\n",
		step7: "step7 resume filter sentence for recall.\n",
		step9: "step9 after skip sentence for recall.\n",
	};
	await withDomainHarness({
		label: "enforce",
		config: { domainWhitelistMode: "enforce", domainIncludeUnknown: true },
		score: async () => {
			const next = responses[scoreIndex];
			scoreIndex += 1;
			if (typeof next === "function") return next();
			return next;
		},
		run: async ({ calls, runPreStep, startStep, chunk, settle, readRecords }) => {
			await runPreStep(1, 1);
			check("首步尚无状态：不触发评分", calls.score.length, 0);
			startStep(1, 1, "a1");
			chunk("a1", texts.step1);
			await settle();
			check("无句末标点的文本不触发检索", calls.search.length, 0);

			await runPreStep(1, 2);
			check("pre-step 对上一完成步文本评分一次", calls.score.length, 1);
			check("评分文本为上一完成步的 domainText", calls.score[0]?.text, texts.step1);
			startStep(1, 2, "a2");
			chunk("a2", texts.step2);
			await settle();
			check(
				"enforce + 首次锁定 → 检索带 project_domain/include_unknown",
				[calls.search[0]?.project_domain, calls.search[0]?.include_unknown],
				["stellaris", true]
			);

			await runPreStep(1, 3);
			startStep(1, 3, "a3");
			chunk("a3", texts.step3);
			await settle();
			check(
				"单步挑战未切换：检索仍按原锁定域过滤",
				[calls.search[1]?.project_domain, calls.search[1]?.include_unknown],
				["stellaris", true]
			);

			await runPreStep(1, 4);
			startStep(1, 4, "a4");
			chunk("a4", texts.step4);
			await settle();
			check(
				"连续两步 high 后切换到挑战域并在本步生效",
				[calls.search[2]?.project_domain, calls.search[2]?.include_unknown],
				["blender", true]
			);

			await runPreStep(1, 5);
			startStep(1, 5, "a5");
			chunk("a5", texts.step5);
			await settle();
			check("sticky：中等置信步仍按锁定域过滤", calls.search[3]?.project_domain, "blender");

			await runPreStep(1, 6);
			startStep(1, 6, "a6");
			chunk("a6", texts.step6);
			await settle();
			check(
				"评分异常 fail-open：本步检索不带过滤参数",
				["project_domain", "include_unknown"].filter((key) => key in (calls.search[4] ?? {})),
				[]
			);
			check("评分异常被捕获并记 warn", calls.warnings.some((line) => line.includes("domain score failed")), true);

			await runPreStep(1, 7);
			startStep(1, 7, "a7");
			chunk("a7", texts.step7);
			await settle();
			check(
				"评分恢复后过滤恢复",
				[calls.search[5]?.project_domain, calls.search[5]?.include_unknown],
				["blender", true]
			);

			await runPreStep(1, 8);
			startStep(1, 8, "a8");
			await settle();
			await runPreStep(1, 9);
			check("无文本步跳过评分且不调用工具", calls.score.length, 7);
			startStep(1, 9, "a9");
			chunk("a9", texts.step9);
			await settle();
			check(
				"无文本步保留 sticky 过滤：检索仍带 project_domain/include_unknown",
				[calls.search[6]?.project_domain, calls.search[6]?.include_unknown],
				["blender", true]
			);

			await runPreStep(1, 10);
			startStep(1, 10, "a10");
			chunk("a10", `${texts.step9} again.\n`);
			await settle();
			check(
				"无文本步之后下一次评分仍正常过滤",
				[calls.search[7]?.project_domain, calls.search[7]?.include_unknown],
				["blender", true]
			);

			const records = readRecords().filter((record) => record.event === "domain");
			const first = records.find((record) => record.scored === true);
			check(
				"domain 诊断事件含约定字段",
				["turn", "step", "mode", "top", "purity", "margin", "gate", "activeDomain", "switched", "scored", "counts"].every(
					(key) => key in (first ?? {})
				),
				true
			);
			check(
				"首次 high 诊断：top=stellaris、gate=high、switched=true",
				[first?.top, first?.gate, first?.activeDomain, first?.switched, first?.purity, first?.margin],
				["stellaris", "high", "stellaris", true, 12 / 13, 11 / 13]
			);
			const switchedRecord = records.find((record) => record.switched === true && record.activeDomain === "blender");
			check(
				"切换步诊断：activeDomain=blender、gate=high",
				[switchedRecord?.top, switchedRecord?.activeDomain, switchedRecord?.gate],
				["blender", "blender", "high"]
			);
			const stickyRecord = records.find((record) => record.gate === "medium");
			check(
				"sticky 步诊断：gate=medium 但 activeDomain 仍为 blender",
				[stickyRecord?.top, stickyRecord?.activeDomain, stickyRecord?.switched],
				["stellaris", "blender", false]
			);
			const failedRecord = records.find((record) => record.scored === false && typeof record.error === "string");
			check(
				"评分失败诊断：scored=false、保留 activeDomain、含 error",
				[failedRecord?.activeDomain, failedRecord?.switched, failedRecord?.error?.includes("score backend down")],
				["blender", false, true]
			);
			const noTextRecord = records.find((record) => record.skipped === "no-text");
			check(
				"无文本步诊断：skipped=no-text、scored=false、保留 activeDomain 与过滤资格",
				[noTextRecord?.scored, noTextRecord?.filtering, noTextRecord?.activeDomain],
				[false, true, "blender"]
			);
			check("累计 domainScores 持续累加", records.at(-1)?.domainScores, { stellaris: 212, blender: 1411 });
			const lastRecord = records.at(-1);
			check(
				"末步 gate/纯度/领先幅度按累计值计算",
				[lastRecord?.top, lastRecord?.topCount, lastRecord?.second, lastRecord?.total, lastRecord?.purity, lastRecord?.margin, lastRecord?.gate],
				["blender", 1411, 212, 1623, 1411 / 1623, 1199 / 1623, "high"]
			);
		},
	});
}

{
	const longText = "stellaris 这是一个用于测试截断的超长项目域排查文本";
	await withDomainHarness({
		label: "log",
		config: { domainWhitelistMode: "log", domainScoreMaxChars: 12 },
		score: async () => ({ structuredContent: { counts: { stellaris: 12, blender: 1 } } }),
		run: async ({ calls, runPreStep, startStep, chunk, settle, readRecords }) => {
			startStep(1, 1, "b1");
			chunk("b1", longText);
			await settle();
			await runPreStep(1, 2);
			check("log 模式仍调用评分工具", calls.score.length, 1);
			check("评分文本按 domainScoreMaxChars 截断", calls.score[0]?.text, longText.slice(0, 12));
			startStep(1, 2, "b2");
			chunk("b2", "log mode reasoning sentence for recall.\n");
			await settle();
			check(
				"log 模式即使已评分并锁定，也不向 semantic_search 传过滤参数",
				["project_domain", "include_unknown"].filter((key) => key in (calls.search[0] ?? {})),
				[]
			);
			const record = readRecords().find((item) => item.event === "domain" && item.scored === true);
			check(
				"log 模式仍记录域状态与 gate",
				[record?.mode, record?.gate, record?.activeDomain, record?.top, record?.scored],
				["log", "high", "stellaris", "stellaris", true]
			);
		},
	});
}

{
	let scoreCalls = 0;
	await withDomainHarness({
		label: "off",
		config: { domainWhitelistMode: "off" },
		score: async () => {
			scoreCalls += 1;
			throw new Error("off 模式不应评分");
		},
		run: async ({ calls, runPreStep, startStep, chunk, settle, readRecords }) => {
			startStep(1, 1, "c1");
			chunk("c1", "off mode reasoning sentence for recall.\n");
			await settle();
			await runPreStep(1, 2);
			check("off 模式不调用评分工具", [scoreCalls, calls.score.length], [0, 0]);
			check(
				"off 模式检索不带过滤参数",
				["project_domain", "include_unknown"].filter((key) => key in (calls.search[0] ?? {})),
				[]
			);
			check("off 模式不写 domain 诊断事件", readRecords().filter((item) => item.event === "domain").length, 0);
		},
	});
}

{
	await withDomainHarness({
		label: "low-confidence",
		config: { domainWhitelistMode: "enforce" },
		score: async () => ({ structuredContent: { counts: { stellaris: 9, blender: 1 } } }),
		run: async ({ calls, runPreStep, startStep, chunk, settle, readRecords }) => {
			startStep(1, 1, "d1");
			chunk("d1", "stellaris 低置信排查文本");
			await settle();
			await runPreStep(1, 2);
			startStep(1, 2, "d2");
			chunk("d2", "low confidence reasoning sentence for recall.\n");
			await settle();
			check(
				"低置信（medium）不锁定、检索不带过滤参数",
				["project_domain", "include_unknown"].filter((key) => key in (calls.search[0] ?? {})),
				[]
			);
			const record = readRecords().find((item) => item.event === "domain" && item.scored === true);
			check(
				"低置信步 domain 诊断：gate=medium、activeDomain=null、switched=false",
				[record?.gate, record?.activeDomain, record?.switched],
				["medium", null, false]
			);
		},
	});
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
