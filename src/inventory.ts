import { basename, dirname, isAbsolute, relative } from "node:path";
import type { SourceInfo, ToolInfo } from "@earendil-works/pi-coding-agent";
import { promptParts, type PromptPreview } from "./prompt.ts";

export interface InventoryRow {
	extension: string;
	tools: string[];
	tokens: number | null;
}
export interface PromptRow {
	label: string;
	tokens: number;
}
export interface StartupSummary {
	rows: InventoryRow[];
	prompt: PromptRow[];
}

const CORE_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

// Labels and tool names are terminal text, not executable escape sequences.
export const cleanText = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export function extensionName(source: SourceInfo): string {
	if (source.path.startsWith("builtin:") || source.path.startsWith("<")) return cleanText(source.path);
	if (source.origin === "package" && source.source.startsWith("npm:")) {
		return cleanText(source.source.slice(4).replace(/@[^/@]+$/, ""));
	}
	const path = source.origin === "package" && source.baseDir ? source.baseDir : source.path;
	const name = basename(path);
	return cleanText(/^index\.[cm]?[jt]s$/.test(name) ? basename(dirname(path)) : name.replace(/\.[cm]?[jt]s$/, ""));
}

export function definitionText(tool: ToolInfo): string {
	return JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters,
		promptGuidelines: tool.promptGuidelines });
}

function estimateDefinition(tool: ToolInfo): number | null {
	try {
		const text = definitionText(tool);
		return Math.ceil(text.length / 4);
	} catch {
		return null;
	}
}

/** A pre-loadout tool-definition estimate, not a tokenizer or a full context audit. */
export function collectRows(tools: ToolInfo[], activeNames: string[]): InventoryRow[] {
	const active = new Set(activeNames);
	const codemode = tools.some((tool) => tool.name === "codemode" && active.has(tool.name) && tool.reachesTools);
	const groups = new Map<string, InventoryRow>();
	for (const tool of tools) {
		if (tool.exposure === "hidden") continue;
		const declared = active.has(tool.name);
		// Catalog-only tools may be included in codemode's budgeted description; its effective
		// catalog is not exposed by getAllTools, so do not invent a token count for them.
		const catalog = codemode && tool.exposure === "codemode";
		if (!declared && !catalog) continue;
		const source = tool.sourceInfo;
		if (source.path === `builtin:${tool.name}` && CORE_TOOLS.has(tool.name)) continue;
		const key = source.path;
		const row = groups.get(key) ?? { extension: extensionName(source), tools: [], tokens: 0 };
		row.tools.push(cleanText(tool.name));
		const tokens = declared ? estimateDefinition(tool) : null;
		row.tokens = row.tokens === null || tokens === null ? null : row.tokens + tokens;
		groups.set(key, row);
	}
	// Map preserves the first visible tool's position for each source in pi.getAllTools().
	return [...groups.values()];
}

/**
 * Splits Pi's rendered startup prompt into context files, skills and the remainder, plus active
 * core tool definitions. Sections are located by Pi's own delimiters, so tag-like text inside a
 * context file is not mistaken for one. Text that does not parse stays in the remainder.
 */
export function collectPromptRows(prompt: string | PromptPreview, tools: ToolInfo[], activeNames: string[], cwd: string, agentDir: string): PromptRow[] {
	const { systemPrompt, parts, replacement, ruleChars }: PromptPreview = typeof prompt === "string" ? { systemPrompt: prompt, ruleChars: 0 } : prompt;
	const rows: PromptRow[] = [];
	let rest = systemPrompt.length;
	const add = (label: string, length: number) => {
		rows.push({ label: cleanText(label), tokens: Math.ceil(length / 4) });
		rest -= length;
	};
	const { files, skills, rules: rendered } = parts ?? promptParts(systemPrompt);
	// Standard prompts include model rules before context files; custom prompts append them.
	if (ruleChars && rendered) add("Model rules", ruleChars);
	if (files.length) {
		// Pi loads its global file from the agent directory itself; a project may live below it.
		const global = (path: string) => relative(agentDir, dirname(path)) === "";
		const projects = files.filter((file) => !global(file.path)).length;
		for (const { path, length } of files) {
			const label = global(path) ? `Global ${basename(path)}` : `Project ${projects > 1 ? relative(cwd, path) : basename(path)}`;
			add(replacement && label === "Global AGENTS.md" ? `${label} → ${replacement}` : label, length);
		}
	}
	if (skills) add(`Skills (${skills.split("\n  <skill>\n").length - 1})`, skills.length);
	if (ruleChars && !rendered) add("Model rules", ruleChars);
	const estimated = new Set(collectRows(tools, activeNames).flatMap((row) => row.tokens === null ? [] : row.tools));

	const active = new Set(activeNames);
	let core = 0;
	let coreTokens = 0;
	const rules = new Set<string>();
	for (const tool of tools) {
		if (!active.has(tool.name)) continue;
		const isCore = tool.sourceInfo.path === `builtin:${tool.name}` && CORE_TOOLS.has(tool.name);
		const tokens = isCore ? estimateDefinition(tool) : null;
		// Rule bullets are part of a tool's definition estimate; where one is shown, do not count them again.
		if (tokens !== null || estimated.has(cleanText(tool.name))) {
			for (const rule of tool.promptGuidelines ?? []) if (rendered.includes(`\n- ${rule.trim()}\n`)) rules.add(rule.trim());
		}
		if (!isCore) continue;
		core++;
		coreTokens += tokens ?? 0;
	}
	for (const rule of rules) rest -= rule.length + 3;
	if (systemPrompt) rows.unshift({ label: "Base prompt and rules", tokens: Math.ceil(Math.max(0, rest) / 4) });
	if (core) rows.push({ label: `Core tools (${core})`, tokens: coreTokens });
	return rows;
}
