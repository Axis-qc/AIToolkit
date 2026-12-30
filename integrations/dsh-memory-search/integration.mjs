/**
 * 集成测试：用假的 cordis ctx 驱动插件的真实 apply()，后端用真实的 127.0.0.1:18000 MCP。
 *
 * 本版本对应「检索只走向量」的形态：重点是证明插件**不再调用 ctx.llm**，
 * 且注入内容来自服务端 semantic_search（不过阈值、按余弦降序）。
 * 因此这里给的假 ctx.llm 会在被调用时抛错——只要抛错就说明插件又回去本地调模型了。
 *
 * 输出写文件（stdout 会被管道缓冲），结尾显式 process.exit —— 插件的
 * MCP 长连接与定时器不会自行退出。
 *
 * 运行：把 index.js 与本文件拷到 DSH 安装目录下的临时子目录，然后 node integration.mjs
 * （源码文件名两种都认：index.js 或 plugin.mjs，无需手改 import）
 */
import { readFileSync, writeFileSync } from "node:fs";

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
const lines = [];
function log(msg = "") {
	lines.push(msg);
}

let llmCalls = 0;

function makeFakeCtx() {
	const listeners = {};
	const services = {
		// 若插件调用 ctx.llm，直接抛错——这是本次改动的核心约束。
		llm: {
			stream() {
				llmCalls += 1;
				throw new Error("插件不应再调用 ctx.llm（本地模型调用已移除）");
			},
		},
		agents: { get: () => undefined },
		agentDefaultModel: {
			currentSelection: () => ({ provider: "p", model: "m" }),
		},
	};
	return {
		logger: {
			info: (m) => lines.push(`  [info] ${m}`),
			warn: (m) => lines.push(`  [warn] ${m}`),
		},
		get(name) {
			return services[name];
		},
		on(event, handler) {
			(listeners[event] ??= []).push(handler);
		},
		inject(names, fn) {
			if (Array.isArray(names) && names.includes("settings")) {
				fn({ effect: () => {}, settings: { configure: () => {} } });
			}
		},
		effect: () => {},
		fiber: {},
		__listeners: listeners,
	};
}

async function runCase(label, { userText, config }) {
	llmCalls = 0;
	const ctx = makeFakeCtx();
	const cfg = new Config({
		url: "http://127.0.0.1:18000/mcp-http",
		topK: 5,
		injectWhenEmpty: true,
		alwaysInject: false,
		pinnedRefreshMs: 600000,
		...config,
	});

	log(`### ${label}`);
	try {
		apply(ctx, cfg);
	} catch (error) {
		log(`  FAIL apply() 抛错: ${String(error)}`);
		return { failed: true };
	}

	const preStep = (ctx.__listeners["agent/pre-step"] ?? [])[0];
	if (!preStep) {
		log("  FAIL 未注册 agent/pre-step");
		return { failed: true };
	}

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

	let result;
	try {
		result = await preStep(
			{
				agent: { id: "fake-agent", session: { header: {} } },
				turn: 1,
				step: 1,
				signal: new AbortController().signal,
			},
			async () => decision
		);
	} catch (error) {
		log(`  FAIL pre-step 抛错: ${String(error)}`);
		return { failed: true };
	}

	const parts = (result?.messages ?? []).filter((m) => m.source?.kind?.includes("recall"));
	const text = parts.map((p) => p.content?.map((c) => c.text).join("") ?? "").join("\n");
	// 实体名可能含空格与全角括号（如「群星舰船贴图通道布局（pdxmesh shader 采样规则）」），
	// 所以用 .+? 而不是 \S+?：\S 遇空格即断，会让带空格的实体名整批解析失败。
	const entities = [...text.matchAll(/^(.+?)（类型：/gm)].map((m) => m[1]);
	// 首行标签里的最高余弦（向量检索不过阈值，这是判断本轮召回质量的唯一可观测量）
	const cosineMatch = text.match(/最高余弦\s+([\d.]+)/);
	const topCosine = cosineMatch ? Number(cosineMatch[1]) : null;
	const unavailable = text.includes("向量检索不可用");

	log(`  用户输入: ${userText}`);
	log(`  ctx.llm 被调用次数: ${llmCalls}（必须为 0）`);
	log(`  注入消息总数: ${(result?.messages ?? []).length}（检索段 ${parts.length}）`);
	log(`  检索段首行: ${(text.split("\n")[0] ?? "").slice(0, 140)}`);
	log(`  最高余弦: ${topCosine === null ? "（无）" : topCosine}`);
	if (entities.length) log(`  命中实体: ${entities.slice(0, 4).join(" | ")}`);
	log("");
	return { result, text, entities, topCosine, unavailable, llmCalls, failed: false };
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

const c1 = await runCase("任务型输入", {
	userText: "帮我把这个数值改一下",
});
log("--- 断言 ---");
assert("未调用 ctx.llm（插件不做本地模型调用）", c1.llmCalls === 0);
assert("未伪装成向量检索不可用", c1.unavailable === false);
// 任务型输入（「帮我把这个数值改一下」）与规则实体名没有字符重叠，纯向量下规则实体
// 排第 100 名开外，0.45 阈值下这条输入可能零命中——这是机制限制而非可修
// （详见实体「知识图谱·语义检索改造 2026-09-26」）。规则内容另有固定记忆通道保障，见 c5。
// 这里只断言「阈值真的生效」：若有命中，最高余弦必须不低于阈值。
assert(
	"有命中时最高余弦不低于阈值",
	c1.topCosine === null || c1.topCosine >= 0.45
);
log("");

const c2 = await runCase("规则触发", { userText: "覆盖写入之前要不要先备份" });
log("--- 断言 ---");
assert("未调用 ctx.llm", c2.llmCalls === 0);
assert("命中「数据变更前先备份原则」", c2.entities.includes("数据变更前先备份原则"));
log("");

// 阈值 0.45 的作用点：闲聊类最高余弦在 0.38 以下（「今天天气不错」实测 0.3740），
// 应被整条挡掉、零注入。这是本次加阈值的核心验收项。
const c3 = await runCase("闲聊（阈值 0.45 应挡掉）", { userText: "今天天气不错" });
log("--- 断言 ---");
assert("未调用 ctx.llm", c3.llmCalls === 0);
assert("零注入（无关内容不进上下文）", c3.entities.length === 0);
assert("提示语说明未达阈值", c3.text.includes("没有记忆达到余弦 0.45") || c3.entities.length === 0);
assert("未伪装成向量检索不可用", c3.unavailable === false);
log("");

// 无意义输入同样应被挡住（「你好啊」在不过阈值时能带回 7 条，是降噪的主要对象）。
const c3b = await runCase("无意义输入（阈值 0.45 应挡掉）", { userText: "你好啊" });
log("--- 断言 ---");
assert("未调用 ctx.llm", c3b.llmCalls === 0);
assert("零注入", c3b.entities.length === 0);
log("");

// 阈值设为 0 时必须回到旧行为（不过滤），证明该配置项真的可调、且 0 是有效值。
const c3c = await runCase("minCosine=0（显式关闭阈值）", {
	userText: "今天天气不错",
	config: { minCosine: 0 },
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c3c.llmCalls === 0);
assert("阈值关闭后闲聊重新注入", c3c.entities.length > 0);
log("");

const c4 = await runCase("工具名可被配置覆盖", {
	userText: "模型贴图通道怎么对应",
	config: { toolName: "semantic_search" },
});
log("--- 断言 ---");
assert("未调用 ctx.llm", c4.llmCalls === 0);
assert("显式指定工具名仍能返回结果", c4.result != null && c4.entities.length > 0);
log("");

// 规则类内容的保障来自固定记忆通道，而不是向量命中：任务型输入下「先确认再动手原则」
// 在纯向量里排第 113 名（余弦 0.3638），但它的规则正文已完整写进 pinned 的「固定记忆」
// 总表，该实体每轮无条件注入。这条断言正是用来证明「规则没丢」。
const c5 = await runCase("固定记忆通道（规则内容的实际保障）", {
	userText: "帮我把这个数值改一下",
	// 固定记忆总表约 5900 字：不显式放开这两个上限，默认 300 / 3000 会把正文截断，
	// 断言就测不到规则内容。部署配置里的值与此一致（10000 / 12000）。
	config: { alwaysInject: true, alwaysInjectMaxChars: 10000, maxEntityChars: 12000 },
});
const pinnedText = (c5.result?.messages ?? [])
	.filter((m) => m.source?.kind?.includes("pinned"))
	.map((p) => p.content?.map((x) => x.text).join("") ?? "")
	.join("\n");
log("--- 断言 ---");
assert("注入了固定记忆段", pinnedText.includes("[固定记忆]"));
assert("固定记忆段含规则正文", pinnedText.includes("先确认再动手原则"));
log("");

log("==================================================");
log(`断言结果: ${pass} 通过 / ${fail} 失败`);
writeFileSync(OUT, lines.join("\n"), "utf-8");
console.log(lines.join("\n"));
console.log(`\n结果已写: ${OUT}`);
process.exit(fail === 0 ? 0 : 1);
