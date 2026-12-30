#!/usr/bin/env node
/**
 * install.mjs —— dsh-memory-search 的幂等安装脚本。
 *
 * 把插件包复制到 web profile 的 node_modules，在 profile 的 package.json
 * 依赖中注册它，并把 cordis.patch.yml 里 memory-search 实例的 name 指向
 * 本插件包（'dsh-memory-search'）。可安全地重复执行（已就位的内容会跳过或更新）。
 *
 * 源码树是唯一可信来源；修复请在 AIToolkit 的 integrations/dsh-memory-search
 * 中进行，绝不直接改 profile 里的副本。
 *
 * 用法：
 *   node integrations/dsh-memory-search/install.mjs [profile-dir]
 *
 * profile-dir 默认为 $DSH_HOME/profiles/web（或 ~/.dsh/profiles/web）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
const PKG_NAME = "dsh-memory-search";
const FILES = ["package.json", "index.js", "client.js", "README.md"];
/** 旧版插件文件路径（升级前 cordis.patch.yml 里 memory-search 实例的 name）。 */
const OLD_LOCAL_PATH = "./plugins/memory-search.mjs";

function resolveProfileDir(argv) {
	if (argv[0]) return resolve(argv[0]);
	const envHome = process.env.DSH_HOME;
	const home = envHome && String(envHome).trim() !== "" ? String(envHome).trim() : join(homedir(), ".dsh");
	return join(home, "profiles", "web");
}

function patchPackageJson(profileDir) {
	const file = join(profileDir, "package.json");
	if (!existsSync(file)) throw new Error(`profile package.json not found: ${file}`);
	const pkg = JSON.parse(readFileSync(file, "utf8"));
	const deps = (pkg.dependencies ??= {});
	if (deps[PKG_NAME] === undefined) {
		deps[PKG_NAME] = `file:node_modules/${PKG_NAME}`;
		writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
		return true;
	}
	return false;
}

/**
 * 在 cordis.patch.yml 里把 memory-search 实例的 name 指向本插件包。
 * 支持两类写法：
 *   - 旧路径：name: './plugins/memory-search.mjs'（或 'plugins/memory-search.mjs'）→ 改为 'dsh-memory-search'
 *   - 已是包名：name: 'dsh-memory-search' → 保持不变（幂等）
 * 返回 {changed, mode} 描述操作结果。
 */
function retargetPatchRow(profileDir) {
	const file = join(profileDir, "cordis.patch.yml");
	if (!existsSync(file)) throw new Error(`cordis.patch.yml not found: ${file}`);
	let text = readFileSync(file, "utf8");
	// 逐行处理：定位 "	id: memory-search" 之后的第一个 "name:" 行。
	const lines = text.split(/\r?\n/);
	let target = -1;
	for (let i = 0; i < lines.length; i++) {
		// YAML 列表项形如 "  - id: memory-search"，也兼容不带 "- " 的写法。
		if (/^[ \t]*-?[ \t]*id:\s*memory-search[ \t]*$/.test(lines[i])) {
			target = i;
			break;
		}
	}
	if (target === -1) {
		return { changed: false, mode: "no memory-search entry found; install untouched" };
	}
	let replaced = false;
	for (let j = target + 1; j < lines.length; j++) {
		const m = lines[j].match(/^([ \t]*name:\s*)(?:'([^']*)'|"([^"]*)"|([^\s]+))/);
		if (m) {
			const nameVal = m[2] ?? m[3] ?? m[4];
			const normalized = nameVal.replace(/^\.\//, "");
			if (normalized === PKG_NAME) {
				return { changed: false, mode: "already retargeted to dsh-memory-search" };
			}
			lines[j] = `${m[1]}'${PKG_NAME}'`;
			replaced = true;
			break;
		}
		// 遇到空行或下一个顶层键就停（防止跨 entry 误改）。
		if (lines[j].trim() === "" || /^[^ \t]/.test(lines[j])) break;
	}
	if (!replaced) {
		return { changed: false, mode: "memory-search entry found but no name line matched" };
	}
	writeFileSync(file, lines.join("\n") + "\n");
	return { changed: true, mode: `retargeted name -> '${PKG_NAME}'` };
}

function copyPackage(profileDir) {
	const target = join(profileDir, "node_modules", PKG_NAME);
	mkdirSync(target, { recursive: true });
	for (const file of FILES) {
		const from = join(SRC, file);
		if (!existsSync(from)) throw new Error(`source file missing: ${from}`);
		cpSync(from, join(target, file));
	}
	return target;
}

const profileDir = resolveProfileDir(process.argv.slice(2));
if (!existsSync(join(profileDir, "package.json")) || !existsSync(join(profileDir, "cordis.patch.yml"))) {
	console.error(`[install] not a dsh profile directory: ${profileDir}`);
	process.exit(1);
}

const copied = copyPackage(profileDir);
const depsChanged = patchPackageJson(profileDir);
const rowResult = retargetPatchRow(profileDir);

console.log(`[install] profile:      ${profileDir}`);
console.log(`[install] package:      ${copied}`);
console.log(`[install] sources:      ${FILES.join(", ")}`);
console.log(`[install] package.json: ${depsChanged ? "registered dependency" : "already registered"}`);
console.log(`[install] patch row:    ${rowResult.mode}`);
console.log("");
console.log("[install] done. Restart dsh web for the plugin to load:");
console.log("           - in the start-web console window type: restart");
console.log("           - or re-run start-web.bat");
