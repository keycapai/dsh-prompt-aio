import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createBridge, writeAtomic, wrapperScript, PROTOCOL } from "../lib/bridge.js";
import { resolveBridgeConfig, CLI_BRIDGE_DEFAULT_EXCLUDE } from "../lib/index.js";

const run = promisify(execFile);
const cliPath = fileURLToPath(new URL("../lib/cli.js", import.meta.url));

/** A throwaway spool root per test. */
async function tempRoot(label) {
	return fs.mkdtemp(path.join(os.tmpdir(), "dsh-tool-" + label + "-"));
}

/** Wait until the file exists, polling the same way the CLI does. */
async function waitForFile(file, timeoutMs = 5000) {
	const started = Date.now();
	let delay = 5;
	for (;;) {
		try {
			return JSON.parse(await fs.readFile(file, "utf8"));
		} catch {
			if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for " + file);
			await new Promise((resolve) => setTimeout(resolve, delay));
			delay = Math.min(delay * 2, 50);
		}
	}
}

/** A fake api that records what it was asked to do. */
function fakeApi(overrides = {}) {
	const calls = [];
	const api = {
		calls,
		resolveAgent: (sessionId) => (sessionId === "session-test" ? { id: sessionId } : undefined),
		dispatch: async ({ sessionId, name, arguments: args }) => {
			calls.push({ sessionId, name, args });
			return { isError: false, content: [{ type: "text", text: "hello from " + name }] };
		},
		search: async (query) => ({ query, matches: 1, total: 1, tools: [{ name: "grep", description: "search files", deferred: true }] }),
		catalog: async () => ({ loaded: ["read"], reduced: [], hidden: ["grep"] }),
		schema: async (name) => ({ name, description: "d", parameters: { type: "object" } }),
		...overrides,
	};
	return api;
}

test("writeAtomic replaces an existing file and leaves no temp behind", async () => {
	const root = await tempRoot("atomic");
	const file = path.join(root, "nested", "value.json");
	await writeAtomic(file, '{"a":1}');
	await writeAtomic(file, '{"a":2}');
	assert.equal(await fs.readFile(file, "utf8"), '{"a":2}');
	const entries = await fs.readdir(path.dirname(file));
	assert.deepEqual(entries, ["value.json"]);
	await fs.rm(root, { recursive: true, force: true });
});

test("wrapperScript is platform-appropriate and carries absolute paths", () => {
	const script = wrapperScript("/spool", "/usr/bin/node", ["A=1"], "/pkg/lib/cli.js");
	assert.ok(script.file.startsWith("/spool"));
	if (process.platform === "win32") {
		assert.ok(script.file.endsWith(".cmd"));
		assert.ok(script.content.includes("@echo off"));
		assert.ok(script.content.includes("%*"));
	} else {
		assert.ok(script.file.endsWith("dsh-tool"));
		assert.ok(script.content.startsWith("#!/bin/sh"));
		assert.ok(script.content.includes('exec "/usr/bin/node" "/pkg/lib/cli.js" "$@"'));
	}
});

test("bridge answers a call and the CLI prints the tool text", async () => {
	const root = await tempRoot("roundtrip");
	const api = fakeApi();
	const bridge = createBridge({
		api,
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	const started = await bridge.start();
	assert.equal(started.protocol, PROTOCOL);
	try {
		await fs.mkdir(path.join(root, "session-test", "req"), { recursive: true });
		const env = {
			...process.env,
			DSH_TOOL_CLI_ROOT: root,
			DSH_SESSION_ID: "session-test",
			DSH_TOOL_CLI_TIMEOUT_MS: "5000",
		};
		const { stdout } = await run(process.execPath, [cliPath, "call", "read", '{"file_path":"a.txt"}'], { env });
		assert.equal(stdout.trim(), "hello from read");
		assert.deepEqual(api.calls, [{ sessionId: "session-test", name: "read", args: { file_path: "a.txt" } }]);
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("bridge reports SESSION_GONE for an unknown session", async () => {
	const root = await tempRoot("gone");
	const bridge = createBridge({
		api: fakeApi({ resolveAgent: () => undefined }),
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	try {
		const reqDir = path.join(root, "session-test", "req");
		const resDir = path.join(root, "session-test", "res");
		await fs.mkdir(reqDir, { recursive: true });
		await fs.mkdir(resDir, { recursive: true });
		await writeAtomic(
			path.join(reqDir, "r1.json"),
			JSON.stringify({ v: PROTOCOL, id: "r1", op: "call", sessionId: "session-test", payload: { name: "read", arguments: {} } }),
		);
		const response = await waitForFile(path.join(resDir, "r1.json"));
		assert.equal(response.ok, false);
		assert.equal(response.error.code, "SESSION_GONE");
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("bridge rejects a protocol mismatch instead of guessing", async () => {
	const root = await tempRoot("proto");
	const bridge = createBridge({
		api: fakeApi(),
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	try {
		const reqDir = path.join(root, "session-test", "req");
		const resDir = path.join(root, "session-test", "res");
		await fs.mkdir(reqDir, { recursive: true });
		await fs.mkdir(resDir, { recursive: true });
		await writeAtomic(
			path.join(reqDir, "r2.json"),
			JSON.stringify({ v: 99, id: "r2", op: "call", sessionId: "session-test", payload: {} }),
		);
		const response = await waitForFile(path.join(resDir, "r2.json"));
		assert.equal(response.error.code, "PROTOCOL_MISMATCH");
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("bridge surfaces a tool failure as isError rather than throwing", async () => {
	const root = await tempRoot("err");
	const api = fakeApi({
		dispatch: async () => ({ isError: true, content: [{ type: "text", text: "no such file" }], error: { message: "ENOENT" } }),
	});
	const bridge = createBridge({
		api,
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	try {
		await fs.mkdir(path.join(root, "session-test", "req"), { recursive: true });
		const env = {
			...process.env,
			DSH_TOOL_CLI_ROOT: root,
			DSH_SESSION_ID: "session-test",
			DSH_TOOL_CLI_TIMEOUT_MS: "5000",
		};
		await assert.rejects(
			run(process.execPath, [cliPath, "call", "read", "{}"], { env }),
			(error) => {
				assert.equal(error.code, 1);
				assert.match(error.stderr, /ENOENT/);
				return true;
			},
		);
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("help is answered locally, with no bridge and no session", async () => {
	const env = { ...process.env };
	delete env.DSH_TOOL_CLI_ROOT;
	delete env.DSH_SESSION_ID;
	const { stdout } = await run(process.execPath, [cliPath, "help"], { env });
	assert.match(stdout, /dsh-tool - call any DSH tool/);
	assert.match(stdout, /EXIT CODES|Exit codes/);
});

test("a CLI run outside a session exits 2 with a usable message", async () => {
	const env = { ...process.env };
	delete env.DSH_TOOL_CLI_ROOT;
	delete env.DSH_SESSION_ID;
	await assert.rejects(
		run(process.execPath, [cliPath, "catalog"], { env }),
		(error) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr, /not running inside a DSH session/);
			return true;
		},
	);
});

test("cliBridge.exclude falls back to the subagent defaults when cleared", () => {
	// The card's Reset button clears the text box, so "empty" has to mean
	// "defaults" — otherwise one keystroke would hand the bridge the subagent
	// tools and orphan every teammate it spawned.
	assert.deepEqual(resolveBridgeConfig({ exclude: [] }).exclude, [...CLI_BRIDGE_DEFAULT_EXCLUDE]);
	assert.deepEqual(resolveBridgeConfig({}).exclude, [...CLI_BRIDGE_DEFAULT_EXCLUDE]);
	assert.deepEqual(resolveBridgeConfig(undefined).exclude, [...CLI_BRIDGE_DEFAULT_EXCLUDE]);
	// A written list replaces the defaults, trimmed and de-duplicated.
	assert.deepEqual(
		resolveBridgeConfig({ exclude: [" read ", "read", "grep"] }).exclude,
		["read", "grep"],
	);
	// Non-strings and blanks are dropped rather than becoming rules that
	// silently match nothing.
	assert.deepEqual(resolveBridgeConfig({ exclude: [1, "", "  ", "grep"] }).exclude, ["grep"]);
});

test("resolveBridgeConfig reads through a volatile reference", () => {
	// The whole cliBridge block is declared volatile, so the Host hands the
	// plugin a { get(), [write] } handle rather than a plain object. Failing to
	// unwrap it would make every field read as undefined — i.e. the switch
	// would appear to do nothing at all.
	const write = Symbol.for("cosmokit.volatile.write");
	let current = { enabled: true, pollMs: 40, exclude: ["read"] };
	const reference = { get: () => current, [write]: (next) => { current = next } };
	assert.equal(resolveBridgeConfig(reference).enabled, true);
	assert.equal(resolveBridgeConfig(reference).pollMs, 40);
	assert.deepEqual(resolveBridgeConfig(reference).exclude, ["read"]);
	// A live edit is visible on the very next read, which is what makes the
	// switch work without a restart.
	current = { enabled: false, pollMs: 40, exclude: ["read"] };
	assert.equal(resolveBridgeConfig(reference).enabled, false);
});

test("the bridge does not advertise an excluded tool", async () => {
	const root = await tempRoot("exclude");
	const api = fakeApi({
		catalog: async () => ({ loaded: ["read"], reduced: [], hidden: [] }),
	});
	const bridge = createBridge({
		api,
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	try {
		await fs.mkdir(path.join(root, "session-test", "req"), { recursive: true });
		const env = { ...process.env, DSH_TOOL_CLI_ROOT: root, DSH_SESSION_ID: "session-test", DSH_TOOL_CLI_TIMEOUT_MS: "5000" };
		const { stdout } = await run(process.execPath, [cliPath, "catalog", "--json"], { env });
		assert.deepEqual(JSON.parse(stdout).loaded, ["read"]);
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("an excluded tool's refusal keeps its wire code", async () => {
	// The exclusion itself lives in the plugin's api (it needs the live config
	// and the registry), so this asserts the TRANSPORT half: a thrown error
	// carrying TOOL_EXCLUDED must arrive as that code, not as BAD_REQUEST.
	// The CLI prints the code, which is how the model learns to call natively.
	const root = await tempRoot("excluded");
	const api = fakeApi({
		dispatch: async () => {
			const error = new Error('tool "spawn_teammate" is not reachable through dsh-tool');
			error.code = "TOOL_EXCLUDED";
			throw error;
		},
	});
	const bridge = createBridge({
		api,
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	try {
		await fs.mkdir(path.join(root, "session-test", "req"), { recursive: true });
		const env = { ...process.env, DSH_TOOL_CLI_ROOT: root, DSH_SESSION_ID: "session-test", DSH_TOOL_CLI_TIMEOUT_MS: "5000" };
		await assert.rejects(
			run(process.execPath, [cliPath, "call", "spawn_teammate", "{}"], { env }),
			(error) => {
				assert.equal(error.code, 1);
				assert.match(error.stderr, /TOOL_EXCLUDED/);
				assert.match(error.stderr, /not reachable through dsh-tool/);
				return true;
			},
		);
	} finally {
		bridge.stop();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("the bridge stops answering once stopped", async () => {
	const root = await tempRoot("stop");
	const bridge = createBridge({
		api: fakeApi(),
		config: { spoolRoot: root, pollMs: 5, callTimeoutMs: 5000, maxConcurrent: 4, entry: cliPath },
	});
	await bridge.start();
	bridge.stop();
	const reqDir = path.join(root, "session-test", "req");
	const resDir = path.join(root, "session-test", "res");
	await fs.mkdir(reqDir, { recursive: true });
	await fs.mkdir(resDir, { recursive: true });
	await writeAtomic(
		path.join(reqDir, "r3.json"),
		JSON.stringify({ v: PROTOCOL, id: "r3", op: "call", sessionId: "session-test", payload: { name: "read", arguments: {} } }),
	);
	await new Promise((resolve) => setTimeout(resolve, 200));
	const names = await fs.readdir(resDir);
	assert.deepEqual(names, []);
	await fs.rm(root, { recursive: true, force: true });
});
