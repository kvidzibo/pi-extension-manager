import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));

test("manifest loads through Pi and prints one non-context entry only at TUI startup", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-extension-manager-load-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const { loadExtensions } = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const result = await loadExtensions(manifest.pi.extensions.map((path: string) => join(root, path)), home);
	assert.deepEqual(result.errors, []);
	assert.equal(result.extensions.length, 1);
	const extension = result.extensions[0];
	assert.equal(extension.tools.size, 0);
	assert.deepEqual([...extension.commands.keys()], ["pi-extensions"]);
	const entries: Array<{ type: string; data: unknown }> = [];
	result.runtime.getAllTools = () => [];
	result.runtime.getActiveTools = () => [];
	result.runtime.appendEntry = (type: string, data: unknown) => entries.push({ type, data });
	result.runtime.sendMessage = () => assert.fail("must not add model context");
	const start = extension.handlers.get("session_start")[0];
	const discover = extension.handlers.get("resources_discover")[0];
	for (const mode of ["print", "json", "rpc"]) {
		await start({ reason: "startup" }, { mode });
		await discover({}, { mode });
	}
	for (const reason of ["reload", "new", "resume", "fork"]) {
		await start({ reason }, { mode: "tui", cwd: home, getSystemPrompt: () => "" });
		await discover({}, { mode: "tui", cwd: home, getSystemPrompt: () => "" });
	}
	assert.equal(entries.length, 0);
	await start({ reason: "startup" }, { mode: "tui", cwd: home, getSystemPrompt: () => "" });
	await discover({}, { mode: "tui", cwd: home, getSystemPrompt: () => "" });
	await discover({}, { mode: "tui", cwd: home, getSystemPrompt: () => "" });
	assert.equal(entries.length, 1);
	assert.equal(entries[0].type, "pi-extension-manager:startup");
	assert.deepEqual(entries[0].data, { rows: [], prompt: [] });
	assert.ok(extension.entryRenderers.has(entries[0].type));
});

test("only startup and the pre-request inspector ask for a model rules preview", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-extension-manager-preview-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = home;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(home, { recursive: true, force: true });
	});
	const { loadExtensions } = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
	const { buildSystemPrompt } = await import(new URL("./core/system-prompt.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
	const { createEventBus } = await import("@earendil-works/pi-coding-agent");
	const events = createEventBus();
	const { extensions: [extension], runtime } = await loadExtensions([join(root, "index.ts")], home, events);
	let previews = 0;
	events.on("pi-model-rules:preview:v1", provide => {
		if (typeof provide === "function") provide(async () => {
			previews++;
			return { replacement: { file: "astra.md", content: "Private replacement" }, bullets: ["Private rule"] };
		});
	});
	const ctx = {
		mode: "tui", cwd: home, model: { id: "astra", provider: "test" },
		getSystemPrompt: () => buildSystemPrompt({ cwd: home, contextFiles: [{ path: join(home, "AGENTS.md"), content: "Default" }] }),
		waitForIdle: async () => {}, sessionManager: { getBranch: () => [] }, ui: { custom: async () => {} },
	};
	runtime.getCommands = runtime.getAllTools = runtime.getActiveTools = () => [];
	let saved = "";
	runtime.appendEntry = (_type: string, data: unknown) => { saved = JSON.stringify(data); };
	await extension.handlers.get("session_start")[0]({ reason: "startup" }, ctx);
	await extension.handlers.get("resources_discover")[0]({}, ctx);
	assert.match(saved, /Global AGENTS.md → astra.md/);
	assert.match(saved, /Model rules/);
	assert.doesNotMatch(saved, /Private|Default/);
	const inspect = () => extension.commands.get("pi-extensions").handler("", ctx);
	await inspect();
	assert.equal(previews, 2);
	await extension.handlers.get("context_with_system")[0]({ messages: [{ role: "system", content: "Observed" }] }, ctx);
	await inspect();
	assert.equal(previews, 2);
});
