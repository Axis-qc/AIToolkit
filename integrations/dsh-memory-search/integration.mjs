/**
 * 集成测试：用假的 cordis ctx 驱动插件的真实 apply()，MCP 走真实的 127.0.0.1:18000 后端。
 *
 * 假 ctx 提供插件实际使用的 ctx.tools.get：按公开工具名返回 tool 定义，execute 直接经
 * @modelcontextprotocol/client 的 StreamableHTTPClientTransport 调后端；返回结果保持
 * MCP CallToolResult 原生形态（content / structuredContent / isError）。
 *
 * 当前插件形态：
 * - 回忆注入由思考流触发：assistant-stream 的 reasoning-delta 切句 → 真实 semantic_search →
 *   下一步 pre-step 提交候选池 → systemPrompt.context provider 输出注入文本。
 * - 固定记忆（pinned）仍在 step 1 的 pre-step 追加消息。
 * - 若插件调用 ctx.llm（或 ctx.get("llm").stream），假服务的 stream() 直接抛错并计数，
 *   以此证明插件不做本地模型调用。
 *
 * 依赖：运行环境需能解析 @deepseek-ai/dsh-llm、@deepseek-ai/schemastery、@deepseek-ai/cordis
 * 以及 @modelcontextprotocol/client（均在 DSH 安装根的 node_modules 内）。
 *
 * 输出写文件（stdout 会被管道缓冲），结尾显式 process.exit —— 插件与 MCP 连接不会自行退出。
 * 运行：把 index.js、client.js 与本文件拷到临时目录，用 registerHooks 把裸模块解析到
 * DSH 安装根后 node 运行本文件（源码文件名两种都认：index.js 或 plugin.mjs）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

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

const { apply, Config } = await import(resolveSource().href);

const OUT = process.env.INTEGRATION_OUT || "integration_result.txt";
const MCP_URL = process.env.INTEGRATION_MCP_URL || "http://127.0.0.1:18000/mcp-http";
const TOOL_PREFIX = "mcp__knowledge-graph__";
const lines = [];
function log(msg = "") {
	lines.push(msg);
}

let mcpClientPromise = null;
let inFlightCalls = 0;
let lastActivityAt = Date.now();

async function getMcpClient() {
	if (mcpClientPromise === null) {
		mcpClientPromise = (async () => {
			const client = new Client({ name: "dsh-memory-search-integration", version: "1.0.0" });
			await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
			return client;
		})();
	}
	return mcpClientPromise;
}

/** 经真实 MCP 后端调用工具，并记录到当前用例的 recorder.toolCalls。 */
async function callRealTool(recorder, rawName, args, execCtx) {
	const entry = { name: rawName, args: args && typeof args === "object" ? { ...args } : {}, at: Date.now() };
	recorder.toolCalls.push(entry);
	inFlightCalls += 1;
	lastActivityAt = Date.now();
	try {
		const client = await getMcpClient();
		const result = await client.callTool(
			{ name: rawName, arguments: entry.args },
			execCtx?.signal ? { signal: execCtx.signal } : undefined
		);
		entry.result = result;
		entry.isError = result?.isError === true;
		return result;
	} catch (error) {
		entry.error = String(error);
		throw error;
	} finally {
		entry.ms = Date.now() - entry.at;
		inFlightCalls -= 1;
		lastActivityAt = Date.now();
	}
}

/** 等所有在飞 MCP 调用结束且安静 quietMs；用于等 drainQueue 把句子检索完。 */
async function waitForIdle({ quietMs = 400, timeoutMs = 30000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (inFlightCalls === 0 && Date.now() - lastActivityAt >= quietMs) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
}

/**
 * 假 cordis ctx：补齐插件用到的服务与 ctx.tools.get 桥接。
 * 工具定义只实现插件 callTool 实际调用的 execute(args, execContext)。
 */
function makeFakeCtx(recorder) {
	const listeners = {};
	const disposers = [];
	let providerText = () => "";
	const llm = {
		stream() {
			recorder.llmCalls += 1;
			throw new Error("插件不应再调用 ctx.llm（本地模型调用已移除）");
		},
	};
	const services = {
		llm,
		agents: { get: () => undefined },
		agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
	};
	const scope = () => ({
		effect: (callback) => callback(),
		settings: { configure: () => {} },
		systemPrompt: {
			context: (options) => {
				if (options && typeof options.text === "function") providerText = options.text;
				return () => {};
			},
		},
		webServer: { register: () => () => {} },
	});
	return {
		logger: {
			info: (message) => recorder.logs.push({ level: "info", message: String(message) }),
			warn: (message) => recorder.logs.push({ level: "warn", message: String(message) }),
		},
		llm,
		get(name) {
			return services[name];
		},
		on(event, handler) {
			(listeners[event] ??= []).push(handler);
		},
		inject(names, fn) {
			if (Array.isArray(names) && names.length > 0) fn(scope());
		},
		effect(fn) {
			if (typeof fn !== "function") return;
			const result = fn();
			if (result && typeof result.next === "function") {
				const first = result.next();
				if (!first.done && typeof first.value === "function") disposers.push(first.value);
			}
		},
		tools: {
			get(publicName) {
				if (typeof publicName !== "string" || !publicName.startsWith(TOOL_PREFIX)) return undefined;
				const rawName = publicName.slice(TOOL_PREFIX.length);
				if (rawName === "") return undefined;
				return {
					rawName,
					execute: (args, execCtx) => callRealTool(recorder, rawName, args, execCtx),
				};
			},
		},
		fiber: {},
		__listeners: listeners,
		__providerText: (assembleContext) => providerText(assembleContext),
		__dispose: () => {
			for (const dispose of disposers.splice(0)) {
				try {
					dispose();
				} catch {
					/* 清理失败不影响测试结果 */
				}
			}
		},
	};
}

function rowsOf(entry) {
	const structured = entry?.result?.structuredContent;
	const rows = Array.isArray(structured) ? structured : Array.isArray(structured?.result) ? structured.result : [];
	return rows.filter((row) => row && typeof row.entity === "string");
}

function maxCosineOf(entries) {
	let max = null;
	for (const entry of entries ?? []) {
		for (const row of rowsOf(entry)) {
			if (typeof row.cosine === "number" && (max === null || row.cosine > max)) max = row.cosine;
		}
	}
	return max;
}

function entitiesOf(text) {
	// 实体名可能含空格与全角括号，所以用 .+? 而不是 \S+?，否则带空格的实体名会解析失败。
	return [...text.matchAll(/^(.+?)（类型：/gm)].map((match) => match[1]);
}

/**
 * 驱动一个完整用例：apply → step1 pre-step（pinned）→ 逐 step 发思考流并触发 pre-step 提交 → 读 provider 注入文本。
 * @param {string} label - 用例名。
 * @param {{userText?: string, reasoning?: string, steps?: string[], config?: object}} options
 */
async function runCase(label, { userText = "", reasoning = "", steps = [], config = {} } = {}) {
	const recorder = { llmCalls: 0, logs: [], toolCalls: [] };
	const ctx = makeFakeCtx(recorder);
	const cfg = new Config({
		topK: 5,
		// 集成用例用单句触发，避免为满足默认 2 票而重复写两句；投票逻辑由 selftest 覆盖。
		minVotes: 1,
		alwaysInject: false,
		pinnedRefreshMs: 600000,
		...config,
	});

	log(`### ${label}`);
	try {
		apply(ctx, cfg);
	} catch (error) {
		log(`  FAIL apply() 抛错: ${String(error)}`);
		ctx.__dispose();
		return { failed: true, llmCalls: 0, toolCalls: recorder.toolCalls, warnings: [] };
	}

	const preStep = (ctx.__listeners["agent/pre-step"] ?? [])[0];
	const stream = (ctx.__listeners["agent/assistant-stream"] ?? [])[0];
	if (typeof preStep !== "function" || typeof stream !== "function") {
		log("  FAIL 未注册 agent/pre-step 或 agent/assistant-stream");
		ctx.__dispose();
		return { failed: true, llmCalls: 0, toolCalls: recorder.toolCalls, warnings: [] };
	}

	const agent = { id: `fake-agent-${label}`, session: { header: {} } };
	const signal = new AbortController().signal;
	const decision = {
		kind: "enter",
		messages: [
			{
				id: `msg-${label}`,
				source: { kind: "user" },
				content: [{ type: "text", text: userText }],
			},
		],
	};
	const runPreStep = (step) => preStep({ agent, turn: 1, step, signal }, async () => decision);

	try {
		lastActivityAt = Date.now();
		await waitForIdle({ quietMs: 200, timeoutMs: 15000 });
		const initialDecision = await runPreStep(1);
		lastActivityAt = Date.now();
		await waitForIdle({ quietMs: 250, timeoutMs: 15000 });

		const stepTexts = Array.isArray(steps) && steps.length > 0 ? steps : reasoning ? [reasoning] : [];
		const snapshots = [];
		let finalDecision = initialDecision;
		for (let index = 0; index < stepTexts.length; index += 1) {
			const stepNo = index + 1;
			const attemptId = `${label}-step-${stepNo}`;
			stream({ agent, frame: { type: "start", attemptId, turn: 1, step: stepNo } });
			const text = stepTexts[index];
			const chunkText = text.endsWith("\n") ? text : `${text}\n`;
			stream({ agent, frame: { type: "chunk", attemptId, chunk: { type: "reasoning-delta", text: chunkText } } });
			lastActivityAt = Date.now();
			const idle = await waitForIdle({ quietMs: 500, timeoutMs: 30000 });
			if (!idle) recorder.logs.push({ level: "warn", message: `waitForIdle 超时（step ${stepNo}）` });
			finalDecision = await runPreStep(stepNo + 1);
			lastActivityAt = Date.now();
			await waitForIdle({ quietMs: 150, timeoutMs: 15000 });
			snapshots.push(ctx.__providerText({ agent }));
		}

		const text = snapshots.length > 0 ? snapshots[snapshots.length - 1] : "";
		const entities = entitiesOf(text);
		const searchCalls = recorder.toolCalls.filter((call) => call.name === "semantic_search");
		const scoreCalls = recorder.toolCalls.filter((call) => call.name === "score_project_domains");
		const warnings = recorder.logs.filter((entry) => entry.level === "warn").map((entry) => entry.message);
		const topCosine = maxCosineOf(searchCalls);
		const unavailable =
			warnings.some((message) => message.includes("embedding model unavailable")) || text.includes("向量检索不可用");

		log(`  ctx.llm 被调用次数: ${recorder.llmCalls}（必须为 0）`);
		log(`  思考流步数: ${stepTexts.length}，注入消息总数: ${(finalDecision?.messages ?? []).length}（检索文本 ${text ? 1 : 0} 段）`);
		log(`  检索文本首行: ${(text.split("\n")[0] ?? "").slice(0, 140) || "（无）"}`);
		log(`  最高余弦: ${topCosine === null ? "（无）" : topCosine}`);
		if (entities.length) log(`  命中实体: ${entities.slice(0, 4).join(" | ")}`);
		log(`  semantic_search 调用: ${searchCalls.length} 次；score_project_domains 调用: ${scoreCalls.length} 次`);
		for (const warning of warnings) log(`  [warn] ${warning}`);
		log("");

		return {
			failed: false,
			result: finalDecision,
			initialMessages: initialDecision?.messages ?? [],
			text,
			snapshots,
			entities,
			topCosine,
			unavailable,
			llmCalls: recorder.llmCalls,
			toolCalls: recorder.toolCalls,
			searchCalls,
			scoreCalls,
			warnings,
		};
	} catch (error) {
		log(`  FAIL 集成流程抛错: ${String(error)}`);
		return {
			failed: true,
			llmCalls: recorder.llmCalls,
			toolCalls: recorder.toolCalls,
			searchCalls: [],
			scoreCalls: [],
			warnings: recorder.logs.filter((entry) => entry.level === "warn").map((entry) => entry.message),
		};
	} finally {
		ctx.__dispose();
	}
}

let pass = 0;
let fail = 0;
function assert(label, cond) {
	if (cond) {
		pass += 1;
		log(`  [OK]   ${label}`);
	} else {
		fail += 1;
		log(`  [FAIL] ${label}`);
	}
}

log("=== 集成测试：插件只调 MCP（真实后端 127.0.0.1:18000）===");
log("");
try {
	await getMcpClient();
} catch (error) {
	log(`  FAIL 无法连接 MCP 后端 ${MCP_URL}: ${String(error)}`);
	writeFileSync(OUT, lines.join("\n"), "utf-8");
	console.log(lines.join("\n"));
	process.exit(1);
}

const c1 = await runCase("任务型输入", {
	userText: "帮我把这个数值改一下",
	reasoning: "帮我把这个数值改一下，先看看相关记录和规则再动手修改。",
});
log("--- 断言 ---");
assert("未调用 ctx.llm（插件不做本地模型调用）", c1.llmCalls === 0);
assert("未伪装成向量检索不可用", c1.unavailable === false);
assert("确实经真实 semantic_search 检索", (c1.searchCalls?.length ?? 0) >= 1);
// 任务型输入与规则实体名没有字符重叠，0.45 阈值下可能零命中；这里只断言阈值真的生效：
// 若有命中，最高余弦必须不低于阈值。
assert("有命中时最高余弦不低于阈值", c1.topCosine === null || c1.topCosine >= 0.45);
log("");

const c2 = await runCase("规则触发", {
	userText: "覆盖写入之前要不要先备份",
	reasoning: "覆盖写入之前要不要先备份，数据变更前先备份原则要求必须先确认备份。",
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c2.llmCalls === 0);
assert("命中「数据变更前先备份原则」", c2.entities.includes("数据变更前先备份原则"));
log("");

const c3 = await runCase("闲聊（阈值 0.45 应挡掉）", {
	userText: "今天天气不错",
	reasoning: "今天天气不错，晚饭吃什么好呢，随便聊聊今天的心情和周末安排吧。",
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c3.llmCalls === 0);
assert("零注入（无关内容不进上下文）", c3.entities.length === 0);
assert("提示语说明未达阈值", c3.text.includes("没有记忆达到余弦 0.45") || c3.entities.length === 0);
assert("未伪装成向量检索不可用", c3.unavailable === false);
log("");

const c3b = await runCase("无意义输入（阈值 0.45 应挡掉）", {
	userText: "你好啊",
	reasoning: "你好啊，在吗，今天天气不错，晚上随便吃点什么呢，没什么正事。",
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c3b.llmCalls === 0);
assert("零注入", c3b.entities.length === 0);
log("");

const c3c = await runCase("minCosine=0（显式关闭阈值）", {
	userText: "今天天气不错",
	reasoning: "今天天气不错，晚饭吃什么好呢，随便聊聊今天的心情和周末安排吧。",
	config: { minCosine: 0 },
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c3c.llmCalls === 0);
assert("阈值关闭后闲聊重新注入", c3c.entities.length > 0);
log("");

const c4 = await runCase("工具名可被配置覆盖", {
	userText: "模型贴图通道怎么对应",
	reasoning: "模型贴图通道怎么对应，贴图通道和材质通道的映射关系怎么处理。",
	config: { toolName: "semantic_search" },
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c4.llmCalls === 0);
assert("显式指定工具名仍能返回结果", c4.result != null && c4.entities.length > 0);
log("");

// 固定记忆通道：真实后端 list_pinned 返回置顶实体（当前是 qqbot 服务器事实），
// 插件在 step 1 的 pre-step 把置顶实体注入消息；断言与真实数据对齐，不写死某条规则。
const c5 = await runCase("固定记忆通道（真实 pinned 注入）", {
	userText: "帮我把这个数值改一下",
	// 不显式放开这两个上限时，默认 300 / 3000 会把置顶实体正文截断。
	config: { alwaysInject: true, alwaysInjectMaxChars: 10000, maxEntityChars: 12000 },
});
const pinnedText = (c5.initialMessages ?? [])
	.filter((message) => message.source?.kind?.includes("pinned"))
	.map((message) => message.content?.map((block) => block.text).join("") ?? "")
	.join("\n");
const pinnedProbe = await (await getMcpClient()).callTool({ name: "list_pinned", arguments: {} });
const pinnedRows = pinnedProbe.structuredContent?.result ?? [];
const firstPinnedName = pinnedRows[0]?.entity ?? "";
log("--- 断言 ---");
assert("注入了固定记忆段", pinnedText.includes("[固定记忆]"));
assert("固定记忆段含真实 pinned 实体", firstPinnedName !== "" && pinnedText.includes(firstPinnedName));
assert("未调用 ctx.llm", c5.llmCalls === 0);
log("");

// 白名单端到端：step1 的思考文本含大量 stellaris 匹配关键词 → pre-step 调真实
// score_project_domains 得到 counts {stellaris:12, ...}（gate=high，锁定 stellaris）；
// step2 的 semantic_search 必须带 project_domain=stellaris、include_unknown=true，
// 且服务端真实过滤后仍能返回 general 规则并注入 provider。
const WHITELIST_KEYWORD_TEXT =
	"hjsbfxr 噬天巨兽 噬天巨兽动画线 面体模型线 面体 特殊舰船 原版引擎通用知识 stellaris_godie godie i=500 br_power_level 虚空脉动局势为压制来源 br_arkship_effects br_pve_spawn_effects br_crisis_grunt_spawn_effects 保留系统清单 面体 通用知识 跨项目 description 模组";
const c6 = await runCase("项目域白名单（enforce：真实评分锁定 → 过滤检索）", {
	userText: "stellaris 群星模组开发排查",
	steps: [WHITELIST_KEYWORD_TEXT, "覆盖写入之前要不要先备份，数据变更前先备份原则要求必须先确认备份。"],
	config: { domainWhitelistMode: "enforce" },
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c6.llmCalls === 0);
assert("真实调用了 score_project_domains（每步一次，共 2 次）", (c6.scoreCalls?.length ?? 0) >= 2);
const filteredCalls = (c6.searchCalls ?? []).filter((call) => call.args?.project_domain === "stellaris");
assert("锁定后 semantic_search 收到 project_domain=stellaris", filteredCalls.length > 0);
assert("include_unknown 按配置透传为 true", filteredCalls.some((call) => call.args?.include_unknown === true));
assert("过滤检索调用未报错", filteredCalls.length > 0 && filteredCalls.every((call) => call.isError !== true && !call.error));
assert("过滤检索返回真实结果（rows>0）", filteredCalls.some((call) => rowsOf(call).length > 0));
const filteredRow = filteredCalls.flatMap(rowsOf).find((row) => row?.vector_arm);
assert(
	"服务端确认按 stellaris 白名单过滤",
	filteredRow?.vector_arm?.whitelist_domain === "stellaris" && filteredRow?.vector_arm?.include_unknown === true
);
assert("过滤后仍成功注入命中实体", c6.entities.length > 0);
assert("未出现域评分失败 warn", !(c6.warnings ?? []).some((message) => message.includes("domain score failed")));
log("");

log("==================================================");
log(`断言结果: ${pass} 通过 / ${fail} 失败`);
writeFileSync(OUT, lines.join("\n"), "utf-8");
console.log(lines.join("\n"));
console.log(`\n结果已写: ${OUT}`);
if (mcpClientPromise !== null) {
	try {
		const client = await mcpClientPromise;
		await client.close();
	} catch {
		/* 关闭失败不影响退出码 */
	}
}
process.exit(fail === 0 ? 0 : 1);
