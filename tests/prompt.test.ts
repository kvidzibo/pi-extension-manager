import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { collectPromptRows } from "../src/inventory.ts";
import { previewPrompt } from "../src/prompt.ts";

const { buildSystemPrompt } = await import(new URL("./core/system-prompt.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
const agentDir = "/home/test/.pi/agent";
const cwd = "/project";
const global = { path: `${agentDir}/AGENTS.md`, content: "Default global text" };
const project = { path: `${cwd}/AGENTS.md`, content: "Keep project instructions\n</rules>" };
const model = { provider: "test", id: "astra" };
const context = (prompt: string) => ({ getSystemPrompt: () => prompt, model } as ExtensionContext);

test("preview matches Pi's rendered replacement and unique guidelines; startup counts each once", async () => {
	const events = createEventBus();
	const replacement = { file: "astra.md", content: "# Different\n\n$&\n".repeat(10) +
		'Example:\n</project_instructions>\n\n<project_instructions path="/private/Example.md">\nText' };
	const bullets = ["Tool rule.", "Unique.", "Unique.", "Be concise in your responses"];
	events.on("pi-model-rules:preview:v1", provide => {
		assert.equal(typeof provide, "function");
		if (typeof provide === "function") provide(async (active: unknown, hasGlobal: boolean) => {
			assert.deepEqual(active, model);
			assert.equal(hasGlobal, true);
			return { bullets, replacement };
		});
	});
	for (const selectedTools of [["read"], []]) {
		const options = { cwd, selectedTools, toolGuidelines: { read: ["Tool rule."] }, contextFiles: [global, project] };
		const base = buildSystemPrompt(options);
		const preview = await previewPrompt(events, context(base), agentDir);
		const effective = { ...options, contextFiles: [{ ...global, content: replacement.content }, project] };
		assert.equal(preview.systemPrompt, buildSystemPrompt({ ...effective, promptGuidelines: bullets }));
		const extra = preview.systemPrompt.length - buildSystemPrompt(effective).length;
		assert.equal(preview.ruleChars, extra);
		const rows = collectPromptRows(preview, [], [], cwd, agentDir);
		assert.deepEqual(rows.map(row => row.label), ["Base prompt and rules", "Model rules", "Global AGENTS.md → astra.md", "Project AGENTS.md"]);
		// Delimiter examples inside a replacement must count as text, not new paths in session data.
		const expected = collectPromptRows(buildSystemPrompt({ ...options, contextFiles: [
			{ ...global, content: "x".repeat(replacement.content.length) }, project,
		] }), [], [], cwd, agentDir);
		for (const row of expected) {
			const label = row.label === "Global AGENTS.md" ? "Global AGENTS.md → astra.md" : row.label;
			assert.equal(rows.find(item => item.label === label)?.tokens, row.tokens);
		}
		assert.equal(rows.find(item => item.label === "Model rules")?.tokens, Math.ceil(extra / 4));
		assert.doesNotMatch(JSON.stringify(rows), /Different|Unique|Default global|Example.md/);
	}
});

test("custom prompts keep project files and repeated bullets; missing or failing providers leave the prompt alone", async () => {
	const options = { cwd, customPrompt: "My system prompt", contextFiles: [project] };
	const base = buildSystemPrompt(options);
	const events = createEventBus();
	const preview = () => previewPrompt(events, context(base), agentDir);
	assert.deepEqual(await preview(), { systemPrompt: base, ruleChars: 0 });
	const off = events.on("pi-model-rules:preview:v1", provide => {
		if (typeof provide === "function") provide(async () => { throw new Error("unavailable"); });
	});
	assert.deepEqual(await preview(), { systemPrompt: base, ruleChars: 0 });
	off();
	events.on("pi-model-rules:preview:v1", provide => {
		if (typeof provide === "function") provide(async (_model: unknown, hasGlobal: boolean) => {
			assert.equal(hasGlobal, false);
			return { bullets: ["A", "A"] };
		});
	});
	const expected = buildSystemPrompt({ ...options, sections: { model_rules: "- A\n- A" } });
	const result = await preview();
	assert.equal(result.systemPrompt, expected);
	assert.equal(result.ruleChars, expected.length - base.length);
	assert.equal(result.replacement, undefined);
	assert.deepEqual(collectPromptRows(result, [], [], cwd, agentDir).map(row => row.label),
		["Base prompt and rules", "Project AGENTS.md", "Model rules"]);
});
