/*!
 * dsh-memory-search — 浏览器端（client bundle）
 *
 * 在 Web 设置的 Settings 面板里注册一个「记忆检索」tab，把插件接入
 * settings 命名空间 `memory-search`（$DSH_HOME/settings.yaml）。第一版暴露
 * 五个配置项：
 *   - 固定注入开关（alwaysInject）
 *   - 固定注入长度上限（alwaysInjectMaxChars）
 *   - 检索命中数（topK）
 *   - 检索超时（timeoutMs）
 *   - 固定注入间隔 / pinned 刷新间隔（pinnedRefreshMs）
 *
 * 改动通过 0.1.7 的 Config Editor live reload 实时生效，无需重启。
 *
 * 另外注册 conversation.chat.turnTail 槽，在每轮回答下方渲染记忆注入卡片：
 * 0.1.7 的 dsh-client-ui-chat 用 isVisibleChatNode 把 context 类节点整类排除在
 * 对话流之外（注入行只出现在轨迹 tab），因此卡片由本插件自行渲染，数据从
 * ChatSnapshot.nodes.turnDataSource(turn, "context") 读回——该接口明确包含
 * 隐藏节点。官方 dsh-client-ui-plan 的 submitted-plan 卡片用的是同一套模式
 * （节点标 visibility:"hidden"，再由 turnTail 自渲染）。
 *
 * 依赖刻意保持最小：require 仅用 seed 词 `react` 与
 * `@deepseek-ai/dsh-client-ui-primitives`（后者同样是 web boot 的 seed；
 * DisclosureRow 与图标由此取得）；slots/configForms/sessions/uiConversation
 * 等服务通过 cordis inject 注入。
 */
window.__ModuleLoader__.load({
	id: "dsh-memory-search",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		var react = require("react");
		// DisclosureRow 与图标取自平台 seed 包（web boot 的 seed 表含本包），
		// 与官方 dsh-client-ui-plan / -deliverables 等客户端插件同一套用法。
		var primitives = require("@deepseek-ai/dsh-client-ui-primitives");

		//#region 字典
		var NS = "settings.memorySearch";
		var zh = {
			nav: "记忆检索",
			intro: "控制 dsh-memory-search 插件向每轮对话注入知识图谱记忆的方式。改动即时生效，无需重启。",
			fixedSection: "固定记忆（pinned）",
			alwaysInject: "固定注入开关",
			alwaysInjectDesc: "每轮是否无条件注入置顶（pinned）记忆",
			alwaysInjectMaxChars: "固定注入长度上限",
			alwaysInjectMaxCharsDesc: "固定注入段最大字符数",
			alwaysInjectEveryNTurns: "固定注入间隔（轮）",
			alwaysInjectEveryNTurnsDesc: "固定记忆每 N 轮注入一次，1 = 每轮（默认）",
			recallSection: "向量检索",
			topK: "检索命中数",
			topKDesc: "semantic_search 返回的命中条数（按余弦降序）",
			minCosine: "余弦下限",
			minCosineDesc: "低于此余弦的命中不注入，0 表示不过滤。0.45 为实测推荐值：能挡掉闲聊类输入，又不误杀工作类输入。换嵌入模型后需重新标定",
			timeoutMs: "检索超时",
			timeoutMsDesc: "单次检索超时（毫秒）",
			subagentSection: "子代理（subagent）",
			injectIntoSubagents: "向子代理注入记忆",
			injectIntoSubagentsDesc: "关闭（默认）时子代理不获得任何记忆注入；开启后子代理与主对话一样注入固定记忆与向量检索",
			pinnedRefreshMs: "固定记忆刷新间隔",
			pinnedRefreshMsDesc: "pinned 列表后台刷新间隔（毫秒），也是固定注入的刷新节奏",
			msSuffix: "毫秒",
			reset: "恢复默认（清空本页覆盖）",
			resetDone: "已恢复默认",
			saved: "已保存",
			saveFailed: "保存失败",
			notWritable: "当前浏览器只读（远程连接），无法写入设置。",
			toggleOnLabel: "记忆开",
			toggleOffLabel: "记忆关",
			toggleOnTitle: "记忆已开启：每轮向本对话注入知识图谱记忆。点击关闭（此对话及其子代理）",
			toggleOffTitle: "记忆已关闭：本对话不再注入知识图谱记忆。点击开启",
			pinnedCard: "固定记忆",
			recallCard: "记忆检索",
			legacyCard: "记忆注入",
			injectedCard: "本轮注入的记忆",
			injectedSummary: function (count, steps) { return String(count) + " 条 · " + String(steps) + " 步"; }
		};
		var en = {
			nav: "Memory Search",
			intro: "Control how dsh-memory-search injects knowledge-graph memory into each turn. Changes apply instantly, no restart needed.",
			fixedSection: "Fixed memory (pinned)",
			alwaysInject: "Always inject",
			alwaysInjectDesc: "Unconditionally inject pinned memory every turn",
			alwaysInjectMaxChars: "Fixed inject length cap",
			alwaysInjectMaxCharsDesc: "Max characters in the fixed inject section",
			alwaysInjectEveryNTurns: "Fixed inject interval (turns)",
			alwaysInjectEveryNTurnsDesc: "Inject pinned memory every N turns; 1 = every turn (default)",
			recallSection: "Vector search",
			topK: "Recall hit count",
			topKDesc: "Number of hits returned by semantic_search (cosine-descending)",
			minCosine: "Min cosine",
			minCosineDesc: "Hits below this cosine are not injected; 0 disables the filter. 0.45 is the measured recommendation: it drops off-topic input without killing work-related input. Re-calibrate after changing the embedding model",
			timeoutMs: "Recall timeout",
			timeoutMsDesc: "Single recall timeout (milliseconds)",
			subagentSection: "Subagents",
			injectIntoSubagents: "Inject memory into subagents",
			injectIntoSubagentsDesc: "Off (default) means subagents receive no memory injection; on makes subagents inject pinned memory and vector search like the main conversation",
			pinnedRefreshMs: "Pinned refresh interval",
			pinnedRefreshMsDesc: "Background refresh interval for the pinned list (milliseconds)",
			msSuffix: "ms",
			reset: "Reset to defaults (clear overrides)",
			resetDone: "Reset",
			saved: "Saved",
			saveFailed: "Save failed",
			notWritable: "This browser is read-only (remote connection); settings cannot be written.",
			toggleOnLabel: "Mem on",
			toggleOffLabel: "Mem off",
			toggleOnTitle: "Memory on: knowledge-graph memory is injected into this conversation each turn. Click to disable (this conversation and its subagents).",
			toggleOffTitle: "Memory off: no knowledge-graph memory is injected into this conversation. Click to enable.",
			pinnedCard: "Pinned memory",
			recallCard: "Memory recall",
			legacyCard: "Memory injection",
			injectedCard: "Memory injected this turn",
			injectedSummary: function (count, steps) { return String(count) + " entries · " + String(steps) + " steps"; }
		};
		//#endregion

		//#region 内联样式（仅注入一次）
		var CSS = [
			".dms-page{flex-direction:column;width:100%;max-width:720px;color:var(--dsw-alias-label-primary);display:flex;gap:18px}",
			".dms-intro{color:var(--dsw-alias-label-secondary);margin:0;font-size:13px;line-height:20px}",
			".dms-section-head{font-size:14px;font-weight:600;line-height:22px;margin:4px 0 0}",
			".dms-group{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;flex-direction:column;padding:4px 14px;display:flex}",
			".dms-row{min-height:56px;flex-direction:row;align-items:center;gap:12px;display:flex;border-bottom:1px solid var(--dsw-alias-border-l1)}",
			".dms-row:last-child{border-bottom:none}",
			".dms-row-main{flex-direction:column;flex:1;min-width:0;gap:2px;display:flex}",
			".dms-row-label{font-size:13px;line-height:20px}",
			".dms-row-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dms-control{box-sizing:border-box;height:34px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 10px;font-family:inherit;font-size:13px;line-height:32px;flex:none;width:120px}",
			".dms-control:focus-visible{border-color:var(--dsw-alias-state-business-primary);outline:none}",
			".dms-toggle{display:inline-flex;align-items:center;cursor:pointer;gap:8px;flex:none}",
			".dms-toggle input{width:16px;height:16px;accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}",
			".dms-foot{flex-direction:row;justify-content:space-between;align-items:center;gap:12px;display:flex;padding-top:2px}",
			".dms-reset{border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);background:0 0;font:inherit;font-size:13px;cursor:pointer;border-radius:8px;padding:6px 14px}",
			".dms-reset:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dms-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin:0}",
			".dms-readonly{color:var(--dsw-alias-state-warn-label);font-size:12px;line-height:18px;margin:0}",
			".dms-ok{color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:18px;margin:0}",
			".dms-mem-toggle{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:none;background:0 0;color:var(--dsw-alias-label-primary);border-radius:8px;font-family:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap}",
			".dms-mem-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dms-mem-toggle:disabled{opacity:.55;cursor:default}",
			".dms-mem-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary)}",
			".dms-mem-toggle.off .dms-mem-dot{background:var(--dsw-alias-label-tertiary)}",
			".dms-mem-toggle.off{color:var(--dsw-alias-label-tertiary)}",
			".dms-cards{flex-direction:column;gap:2px;padding:2px 0;display:flex}",
			".dms-card-summary{color:var(--dsw-alias-label-tertiary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;flex:auto;overflow:hidden;text-overflow:ellipsis;margin-left:8px}",
			".dms-card-body{color:var(--dsw-alias-label-tertiary);font:400 11px/16px var(--ds-font-family-code);white-space:pre-wrap;word-break:break-word;max-height:280px;overflow:auto;margin:4px 0 0 calc(22px + var(--dsh-content-font-delta,0px))}"
		].join("");
		var cssTagId = "dsh-memory-search/client.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=\"" + cssTagId + "\"]") === null) {
			var tag = document.createElement("style");
			tag.dataset.plugin = "dsh-memory-search";
			tag.dataset.pluginCss = cssTagId;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}
		//#endregion

		//#region 组件
		/** 单个数字字段行。非受控输入：defaultValue 只在挂载/外部值变化时同步，
		 *  输入过程完全连续，不会被快照重渲染打断；失焦/回车才提交。 */
		function NumberRow(props) {
			var draftRef = react.useRef(null);
			// 外部值变化（提交回显 / 恢复默认）时，只在输入框不在编辑中才同步。
			react.useEffect(function () {
				var el = draftRef.current;
				if (!el) return;
				var current = typeof props.value === "number" && Number.isFinite(props.value) ? String(props.value) : "";
				if (document.activeElement !== el) el.value = current;
			}, [props.value]);
			function commit() {
				var el = draftRef.current;
				if (!el) return;
				var raw = el.value.trim();
				if (raw === "") return;
				var next = Number(raw);
				// 边界可由调用方给（余弦允许 0 到 1 的小数，其余字段默认不小于 0）。
				var lo = typeof props.min === "number" ? props.min : 0;
				var hi = typeof props.max === "number" ? props.max : Infinity;
				if (!Number.isFinite(next) || next < lo || next > hi) return;
				var prev = typeof props.value === "number" && Number.isFinite(props.value) ? props.value : NaN;
				if (next === prev) return;
				props.onChange(next);
			}
			return react.createElement("div", { className: "dms-row" },
				react.createElement("div", { className: "dms-row-main" },
					react.createElement("div", { className: "dms-row-label" }, props.label),
					react.createElement("div", { className: "dms-row-desc" }, props.desc)
				),
				react.createElement("input", {
					className: "dms-control",
					type: "number",
					min: typeof props.min === "number" ? props.min : 0,
					max: typeof props.max === "number" ? props.max : undefined,
					step: typeof props.step === "number" ? props.step : undefined,
					ref: draftRef,
					defaultValue: typeof props.value === "number" && Number.isFinite(props.value) ? String(props.value) : "",
					disabled: props.disabled,
					onFocus: function (e) { e.target.select(); },
					onBlur: commit,
					onKeyDown: function (e) { if (e.key === "Enter") e.currentTarget.blur(); }
				})
			);
		}

		/** 单个布尔字段行。 */
		function BoolRow(props) {
			return react.createElement("div", { className: "dms-row" },
				react.createElement("div", { className: "dms-row-main" },
					react.createElement("div", { className: "dms-row-label" }, props.label),
					react.createElement("div", { className: "dms-row-desc" }, props.desc)
				),
				react.createElement("label", { className: "dms-toggle" },
					react.createElement("input", {
						type: "checkbox",
						checked: props.value === true,
						disabled: props.disabled,
						onChange: function (e) { props.onChange(e.target.checked); }
					})
				)
			);
		}

		/**
		 * settings.section 组件：订阅 memory-search 命名空间快照并渲染表单。
		 * props: { scope, t }  通过 slot inject 提供。
		 */
		function MemorySearchSection(props) {
			var t = props.t;
			var scope = props.scope;
			var snapshot = react.useSyncExternalStore(
				function (cb) { return scope.subscribe(cb); },
				function () { return scope.getSnapshot(); }
			);
			var writable = snapshot.writable === true;
			var value = snapshot.value && typeof snapshot.value === "object" ? snapshot.value : {};
			var [notes, setNotes] = react.useState(null);

			function setField(field) {
				return function (next) {
					// writable 由 host 判定；这里也防御一次。
					scope.set(field, next).then(function () {
						setNotes({ kind: "ok", text: t("saved") + " · " + field });
					}, function () {
						setNotes({ kind: "err", text: t("saveFailed") + " · " + field });
					});
				};
			}

			function resetAll() {
				var fields = ["alwaysInject", "alwaysInjectMaxChars", "alwaysInjectEveryNTurns", "injectIntoSubagents", "topK", "timeoutMs", "pinnedRefreshMs"];
				var chain = Promise.resolve();
				fields.forEach(function (field) {
					chain = chain.then(function () { return scope.unset(field); });
				});
				chain.then(function () { setNotes({ kind: "ok", text: t("resetDone") }); });
			}

			return react.createElement("div", { className: "dms-page" },
				react.createElement("p", { className: "dms-intro" }, t("intro")),
				react.createElement("p", { className: "dms-section-head" }, t("fixedSection")),
				react.createElement("div", { className: "dms-group" },
					react.createElement(BoolRow, {
						label: t("alwaysInject"),
						desc: t("alwaysInjectDesc"),
						value: value.alwaysInject,
						disabled: !writable,
						onChange: setField("alwaysInject")
					}),
					react.createElement(NumberRow, {
						label: t("alwaysInjectMaxChars"),
						desc: t("alwaysInjectMaxCharsDesc"),
						value: value.alwaysInjectMaxChars,
						disabled: !writable,
						onChange: setField("alwaysInjectMaxChars")
					}),
					react.createElement(NumberRow, {
						label: t("alwaysInjectEveryNTurns"),
						desc: t("alwaysInjectEveryNTurnsDesc"),
						value: value.alwaysInjectEveryNTurns,
						disabled: !writable,
						onChange: setField("alwaysInjectEveryNTurns")
					}),
					react.createElement(NumberRow, {
						label: t("pinnedRefreshMs"),
						desc: t("pinnedRefreshMsDesc"),
						value: value.pinnedRefreshMs,
						disabled: !writable,
						onChange: setField("pinnedRefreshMs")
					})
				),
				react.createElement("p", { className: "dms-section-head" }, t("recallSection")),
				react.createElement("div", { className: "dms-group" },
					react.createElement(NumberRow, {
						label: t("topK"),
						desc: t("topKDesc"),
						value: value.topK,
						disabled: !writable,
						onChange: setField("topK")
					}),
					react.createElement(NumberRow, {
						label: t("minCosine"),
						desc: t("minCosineDesc"),
						value: value.minCosine,
						disabled: !writable,
						min: 0,
						max: 1,
						step: 0.05,
						onChange: setField("minCosine")
					}),
					react.createElement(NumberRow, {
						label: t("timeoutMs"),
						desc: t("timeoutMsDesc"),
						value: value.timeoutMs,
						disabled: !writable,
						onChange: setField("timeoutMs")
					})
				),
				react.createElement("p", { className: "dms-section-head" }, t("subagentSection")),
				react.createElement("div", { className: "dms-group" },
					react.createElement(BoolRow, {
						label: t("injectIntoSubagents"),
						desc: t("injectIntoSubagentsDesc"),
						value: value.injectIntoSubagents,
						disabled: !writable,
						onChange: setField("injectIntoSubagents")
					})
				),
				react.createElement("div", { className: "dms-foot" },
					react.createElement("div", null,
						notes && notes.kind === "ok" ? react.createElement("p", { className: "dms-ok" }, notes.text)
							: notes && notes.kind === "err" ? react.createElement("p", { className: "dms-readonly" }, notes.text)
							: !writable ? react.createElement("p", { className: "dms-readonly" }, t("notWritable")) : null
					),
					react.createElement("button", {
						className: "dms-reset",
						type: "button",
						disabled: !writable,
						onClick: resetAll
					}, t("reset"))
				)
			);
		}

		/**
		 * 输入框工具行左侧的记忆开关按钮（conversation.input.left）。
		 * 状态存于 settings 命名空间 `memory-search` 的 sessionOverrides 字段：
		 * sessionId -> false（关闭）。默认空 = 全部开启。点击即写入，跨重启保留。
		 * props: 标准会话 props（sessionId）+ 注入 face（scope/t）。
		 */
		function MemoryToggleButton(props) {
			var scope = props.scope;
			var t = props.t;
			var sessionId = props.sessionId;
			var snapshot = react.useSyncExternalStore(
				function (cb) { return scope.subscribe(cb); },
				function () { return scope.getSnapshot(); }
			);
			var writable = snapshot.writable === true;
			var value = snapshot.value && typeof snapshot.value === "object" ? snapshot.value : {};
			var overrides = value.sessionOverrides && typeof value.sessionOverrides === "object" ? value.sessionOverrides : {};
			var off = sessionId != null && overrides[sessionId] === false;
			var [busy, setBusy] = react.useState(false);
			// 会话尚未就绪（如空白 hero 态）时隐藏，避免误操作。
			if (sessionId == null) return null;
			function toggle() {
				if (!writable || busy) return;
				setBusy(true);
				var next = Object.assign({}, overrides);
				if (off) {
					delete next[sessionId];
				} else {
					next[sessionId] = false;
				}
				scope.set("sessionOverrides", next).then(
					function () { setBusy(false); },
					function () { setBusy(false); }
				);
			}
			return react.createElement("button", {
				type: "button",
				className: "dms-mem-toggle" + (off ? " off" : " on"),
				title: off ? t("toggleOffTitle") : t("toggleOnTitle"),
				disabled: !writable || busy,
				onClick: toggle
			},
				react.createElement("span", { className: "dms-mem-dot" }),
				off ? t("toggleOffLabel") : t("toggleOnLabel")
			);
		}

		/** 注入消息的 source.kind（与 Host 侧 index.js 常量保持一致）。 */
		var PINNED_KIND = "dsh-memory-search-pinned";
		var RECALL_KIND = "dsh-memory-search-recall";
		/** v0.4.4 及更早写入历史会话的单条混合注入：kind = 插件名。 */
		var LEGACY_KIND = "dsh-memory-search";
		/** 注入清单接口路径，默认值与 Host 侧 Config.apiPath 一致。 */
		var DEFAULT_API_PATH = "/memory-search/api";

		/** 取出 context 节点内容块里的纯文本。 */
		function textOfContent(content) {
			if (!Array.isArray(content)) return "";
			return content
				.filter(function (block) { return block && block.type === "text" && typeof block.text === "string"; })
				.map(function (block) { return block.text; })
				.join("\n");
		}

		/**
		 * 单个记忆注入折叠卡：标题 + 折叠行摘要 + 展开后的模型可见原文。
		 * 复用官方 DisclosureRow，外观与工具调用/上下文注入行一致。
		 */
		function MemoryCard(props) {
			var [open, setOpen] = react.useState(false);
			return react.createElement(primitives.DisclosureRow, {
				className: "dms-card",
				icon: react.createElement(primitives.IconContextInjectionOutlineRegular, { size: 14 }),
				title: props.title,
				open: open,
				expandable: true,
				expandOnRowClick: true,
				keepContentWhenOpen: true,
				onToggle: function () { setOpen(function (value) { return !value; }); },
				collapsedContent: props.summary === ""
					? undefined
					: react.createElement("span", { className: "dms-card-summary" }, props.summary),
				children: react.createElement("div", { className: "dms-card-body" }, props.text)
			});
		}

		/**
		 * 从注入清单接口取本轮注入的实体名。
		 * 返回 { entities, steps }，本轮无注入则 null。
		 * 接口按 agent 返回全部会话的清单，必须同时用 turn 与 sessionId 定位，
		 * 只按 turn 会把同轮号的其他会话数据串到当前会话的卡片上。
		 */
		function fetchInjected(apiPath, turn, sessionId) {
			var [result, setResult] = react.useState(null);
			react.useEffect(function () {
				var alive = true;
				// 轮次结束才渲染这里，此时后端已写好本轮清单，取一次即可，不轮询。
				window
					.fetch(apiPath + "?t=" + String(Date.now()), {
						headers: { Accept: "application/json" },
						cache: "no-store",
					})
					.then(function (response) {
						if (!response.ok) throw new Error("HTTP " + String(response.status));
						return response.json();
					})
					.then(function (payload) {
						if (!alive || !payload || !Array.isArray(payload.agents)) return;
						var wanted = Number(turn);
						// 后端的 agent.id 可能是裸 id 或 session- 前缀，比较时统一归一。
						var wantedId = String(sessionId || "");
						var norm = function (value) { return String(value || "").replace(/^session-/, ""); };
						var wantedNorm = norm(wantedId);
						var hit = null;
						for (var index = 0; index < payload.agents.length; index += 1) {
							var agent = payload.agents[index];
							if (!agent || Number(agent.turn) !== wanted) continue;
							if (wantedNorm === "" || norm(agent.id) !== wantedNorm) continue;
							hit = agent;
							break;
						}
						if (hit !== null && Array.isArray(hit.entities) && hit.entities.length > 0) {
							var rows = hit.entities.map(function (item) {
								if (typeof item === "string") return { name: item, stale: null };
								if (item && typeof item.name === "string") {
									return {
										name: item.name,
										stale: item.stale && typeof item.stale === "object" ? item.stale : null,
									};
								}
								return null;
							}).filter(Boolean);
							if (rows.length > 0) setResult({ entities: rows, steps: Number(hit.steps) || 0 });
						}
					})
					.catch(function () {
						// 取不到就不显示卡片：这是纯展示，不能因为接口故障干扰对话。
					});
				return function () {
					alive = false;
				};
				// apiPath、turn 与 sessionId 决定唯一一次拉取；换轮或换会话重新取。
			}, [apiPath, turn, sessionId]);
			return result;
		}

		/**
		 * conversation.chat.turnTail 组件：把本轮的记忆注入渲染成折叠卡。
		 *
		 * 两条数据源并存：老格式（注入仍写 user/message 的时代）继续走
		 * turnDataSource 读取隐藏 context 节点；新格式走注入清单接口。
		 * 本轮没有任何注入时返回 null，卡片不出现。
		 *
		 * props: { turn, useInjections, t, apiPath, sessionId } —— useInjections 由 keyedHooks 注入。
		 */
		function MemoryInjectedCards(props) {
			var t = props.t;
			var apiPath = typeof props.apiPath === "string" ? props.apiPath : "";
			var items = props.useInjections(String(props.turn.turn));
			var live = apiPath === "" ? null : fetchInjected(apiPath, props.turn.turn, props.sessionId);
			var cards = [];
			if (Array.isArray(items)) {
				for (var index = 0; index < items.length; index += 1) {
					var item = items[index];
					var kind = item && item.source ? item.source.kind : null;
					var text = textOfContent(item && item.content);
					if (text === "") continue;
					var summary = item && item.source && typeof item.source.summary === "string" ? item.source.summary : "";
					if (kind === PINNED_KIND) {
						cards.push({ key: "pinned-" + String(index), title: t("pinnedCard"), summary: summary, text: text });
					} else if (kind === RECALL_KIND) {
						cards.push({ key: "recall-" + String(index), title: t("recallCard"), summary: summary, text: text });
					} else if (kind === LEGACY_KIND) {
						// 历史轮次：单条混合注入（固定记忆 + 检索拼在一起），降级为一张卡。
						cards.push({ key: "legacy-" + String(index), title: t("legacyCard"), summary: summary, text: text });
					}
				}
			}
			if (live !== null && live.entities.length > 0) {
				cards.push({
					key: "injected-live",
					title: t("injectedCard"),
					summary: t("injectedSummary")(live.entities.length, live.steps),
					// 只列实体名与年龄，正文留在 diagFile 里查。
					text: live.entities.map(function (item) {
						if (!item.stale) return item.name;
						var days = Number(item.stale.age_days);
						if (!Number.isFinite(days)) return item.name;
						return item.name + "  " + String(days) + " 天前更新";
					}).join("\n"),
				});
			}
			if (cards.length === 0) return null;
			return react.createElement("div", { className: "dms-cards" },
				cards.map(function (card) {
					return react.createElement(MemoryCard, {
						key: card.key,
						title: card.title,
						summary: card.summary,
						text: card.text
					});
				})
			);
		}
		//#endregion

		/**
		 * Required services：configForms 用于取得 memory-search 命名空间表单，
		 * slots 注册 settings.section 与 turnTail 卡片，locale 提供字典；
		 * sessions + uiConversation 用于在 turnTail 注入回调里取当前会话的
		 * chat 快照（与官方 dsh-client-ui-plan 相同的取法）。
		 */
		var inject = ["slots", "locale", "configForms", "sessions", "uiConversation"];

		/**
		 * 前端激活异常必须原样抛给 web boot：设置服务或槽位 API 不兼容时，
		 * 直接阻止页面进入半可用状态，避免设置页和记忆开关静默消失。
		 */
		function apply(ctx) {
			applyInner(ctx);
		}

		/** 插件前端主体：注册字典、设置页 tab、输入框记忆开关按钮。 */
		function applyInner(ctx) {
			ctx.effect(function () {
				return ctx.locale.register(NS, { zh, en });
			}, "dsh-memory-search: dictionaries");
			var t = ctx.locale.bind(NS);
			// 通过 Host entry id 取得命名空间表单；controller 生命周期由 settings 域管理。
			var scope = ctx.configForms.get("memory-search");
			var injected = function () {
				return { scope, t };
			};
			ctx.slots.inject("settings.section", function () {
				return ctx.slots.register({
					name: "settings.section",
					id: "memory-search",
					order: 30,
					label: function () { return t("nav"); },
					locale: NS,
					inject: injected
				}, MemorySearchSection);
			});
			// 输入框工具行左侧的记忆开关按钮（每个会话一个，点击持久化开关状态）。
			ctx.slots.inject("conversation.input.left", function () {
				return ctx.slots.register({
					name: "conversation.input.left",
					id: "memory-toggle",
					order: 12,
					label: function () { return t("nav"); },
					locale: NS,
					// session 级槽的 inject 回调会收到当前会话 id，与标准 props 互为兜底。
					inject: function (sessionId) {
						return { scope, t, sessionId };
					}
				}, MemoryToggleButton);
			});
			// 每轮回答下方的记忆注入卡片。
			// 两条数据源：老格式从 chat 快照的 turnDataSource(turn, "context") 读回隐藏
			// context 节点；新格式（注入走 systemPrompt.context，不产生 user/message）
			// 改为拉注入清单接口。两条都不需要时组件返回 null，卡片不出现。
			ctx.slots.inject("conversation.chat.turnTail", function () {
				return ctx.slots.register({
					name: "conversation.chat.turnTail",
					id: "memory-injected-cards",
					order: 30,
					locale: NS,
					inject: function (sessionId) {
						return {
							t: t,
							// 前端拿不到 profile 的插件 config，路径走与 Host 侧一致的默认值。
							apiPath: DEFAULT_API_PATH,
							sessionId: sessionId,
							keyedHooks: {
								// 键名 injections 会按 `use${Capitalize<N>}` 投影成组件的
								// useInjections prop（与官方 plan 卡 keyedHooks.plans ->
								// usePlans 同一约定），键名不要自带 use 前缀。
								injections: function (turn) {
									var binding = ctx.sessions.binding(sessionId);
									if (binding === undefined) {
										throw new Error("dsh-memory-search: unknown session \"" + String(sessionId) + "\"");
									}
									var chat = ctx.uiConversation.binding(binding).target("chat");
									var snapshot = chat.getSnapshot();
									if (snapshot === undefined) {
										throw new Error("dsh-memory-search: Chat target is unavailable");
									}
									return snapshot.nodes.turnDataSource(Number(turn), "context");
								}
							}
						};
					}
				}, MemoryInjectedCards);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
