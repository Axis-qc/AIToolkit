/**
 * 插件侧离线验证：模块导出、Config 默认值、以及「插件不再本地调模型」这一约束。
 *
 * 运行方式：peer 依赖需在 DSH 安装目录下解析，故把 index.js 与本文件拷到
 * G:\ai\deepseek\versions\<ver>\__intent_test\ 下再运行。源码文件名两种都认
 * （index.js 或 plugin.mjs），无需手改 import。
 * 本文件不参与部署（install.mjs 只复制 index/client/package/README）。
 */
import { readFileSync } from "node:fs";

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

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
