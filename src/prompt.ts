import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const FILE_OPEN = '<project_instructions path="';
const FILE_CLOSE = "\n</project_instructions>";
const CONTEXT_OPEN = `<project_context>\nProject-specific instructions and guidelines:\n\n${FILE_OPEN}`;
const CONTEXT_CLOSE = `${FILE_CLOSE}\n</project_context>`;
const SKILLS_CLOSE = "\n</available_skills>\n</skills>";
const RULES_OPEN = "\n</tools>\n\n<rules>";

/** Event contexts expose only rendered text. Use the same section boundaries for previews and estimates. */
export function promptParts(prompt: string) {
	const contextStart = prompt.indexOf(CONTEXT_OPEN);
	const contextEnd = contextStart < 0 ? -1 : prompt.lastIndexOf(CONTEXT_CLOSE);
	const files: { path: string; start: number; end: number; length: number }[] = [];
	let after = 0;
	if (contextEnd > contextStart) {
		after = contextEnd + CONTEXT_CLOSE.length;
		let offset = contextStart + CONTEXT_OPEN.length;
		const separator = `${FILE_CLOSE}\n\n${FILE_OPEN}`;
		for (const block of prompt.slice(offset, contextEnd).split(separator)) {
			const path = block.slice(0, Math.max(0, block.indexOf('">\n')));
			files.push({ path, start: offset + path.length + 3, end: offset + block.length,
				length: FILE_OPEN.length + block.length + FILE_CLOSE.length });
			offset += block.length + separator.length;
		}
	}
	const head = after ? prompt.slice(0, contextStart) : prompt;
	const open = head.indexOf(`${RULES_OPEN}\n`);
	const close = open < 0 ? -1 : head.indexOf("\n</rules>\n\n<docs>\n", open);
	const rulesStart = open + RULES_OPEN.length;
	const rules = close < 0 ? "" : head.slice(rulesStart, close + 1);
	// Pi 1.9.1+ can follow skills with the model section instead of cwd.
	let skillsEnd = prompt.indexOf(`${SKILLS_CLOSE}\n\n<cwd>\n`, after);
	if (skillsEnd < 0) skillsEnd = prompt.indexOf(`${SKILLS_CLOSE}\n\n<model>\n`, after);
	const skillsStart = skillsEnd < 0 ? -1 : prompt.lastIndexOf("\n\n<skills>\n", skillsEnd) + 2;
	const skills = skillsStart >= Math.max(after, 2) ? prompt.slice(skillsStart, skillsEnd + SKILLS_CLOSE.length) : "";
	return { files, skills, rules, rulesStart };
}

type ResolveProfile = (model: { provider: string; id: string }, hasGlobal: boolean) => Promise<{
	bullets: string[];
	replacement?: { file: string; content: string };
}>;

export interface PromptPreview {
	systemPrompt: string;
	/** Original boundaries and tool rules, with the global length adjusted for the replacement. */
	parts?: ReturnType<typeof promptParts>;
	replacement?: string;
	ruleChars: number;
}

/** Preview only. Never mutate Pi's prompt inputs or replay before_agent_start handlers. */
export async function previewPrompt(events: ExtensionAPI["events"], ctx: ExtensionContext, agentDir: string): Promise<PromptPreview> {
	const base = ctx.getSystemPrompt();
	const fallback = { systemPrompt: base, ruleChars: 0 };
	if (!base || !ctx.model) return fallback;
	try {
		// Pi dispatches synchronously. With no compatible listener there is nothing to await.
		let load: ResolveProfile | undefined;
		events.emit("pi-model-rules:preview:v1", (resolver: ResolveProfile) => { load = resolver; });
		if (!load) return fallback;
		const parts = promptParts(base);
		const { files, rules, rulesStart } = parts;
		const global = files.find(file => file.path === resolve(agentDir, "AGENTS.md"));
		const { provider, id } = ctx.model;
		const { bullets, replacement } = await load({ provider, id }, !!global);
		let systemPrompt = base;
		if (global && replacement) {
			systemPrompt = base.slice(0, global.start) + replacement.content + base.slice(global.end);
			// Never parse Markdown from the replacement as additional file paths for the session entry.
			global.length += systemPrompt.length - base.length;
		}
		const beforeRules = systemPrompt.length;
		if (bullets.length && rules) {
			// Pi inserts prompt guidelines after tool rules, before its two closing defaults.
			const defaults = ["Be concise in your responses", "Show file paths clearly when working with files"];
			const tail = defaults.map(rule => `- ${rule}\n`).join("");
			const hasTail = rules.endsWith(tail);
			const prefix = hasTail ? rules.slice(0, -tail.length) : rules;
			const pending = new Set(hasTail ? [...bullets, ...defaults] : bullets);
			const added = [...pending].filter(rule => !prefix.includes(`\n- ${rule}\n`)).map(rule => `- ${rule}\n`).join("");
			systemPrompt = systemPrompt.slice(0, rulesStart) + prefix + added + systemPrompt.slice(rulesStart + rules.length);
		} else if (bullets.length && base.includes("\n<cwd>\n")) {
			// Custom prompts get a separate section, without Pi's default rule deduplication.
			systemPrompt += `\n\n<model_rules>\n${bullets.map(rule => `- ${rule}`).join("\n")}\n</model_rules>`;
		}
		return { systemPrompt, parts, replacement: global && replacement?.file, ruleChars: systemPrompt.length - beforeRules };
	} catch {
		return fallback;
	}
}
