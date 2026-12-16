#!/usr/bin/env node
/**
 * dsh-tool - call any DSH tool from a shell command.
 *
 * This process is a SHELL. It never touches the tool registry: it writes a
 * request file into the session's spool directory, waits for the Host-side
 * bridge to answer, and prints the result. That is what keeps a tool call's
 * context cost equal to its stdout instead of its JSON Schema.
 *
 * Identity is inherited, not passed: the harness already exports
 * DSH_SESSION_ID / DSH_TOOL_CLI_ROOT into every bash and pwsh execution, so a
 * command run from a session knows which session it belongs to with no flags,
 * no config file, and no port.
 *
 * Exit codes
 *   0  success
 *   1  the tool failed, or the bridge rejected the request
 *   2  not running inside a DSH session (no endpoint in the environment)
 *   3  timed out waiting for the bridge (usually: plugin disabled or Host busy)
 *
 * @module dsh-tool-control/cli
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

const PROTOCOL = 1;

const USAGE = [
	"dsh-tool - call any DSH tool from a shell command, without paying for its schema.",
	"",
	"USAGE",
	"  dsh-tool help [topic]           this text; zero round trip, always available",
	"  dsh-tool catalog [--deferred]   every callable tool, grouped by schema visibility",
	"  dsh-tool search <words...>      find tools by keyword (any word may match)",
	"  dsh-tool schema <name>          the exact JSON Schema of one tool",
	"  dsh-tool call <name> [json]     call a tool; json defaults to stdin when omitted or '-'",
	"",
	"OPTIONS",
	"  --details      search: include each match's parameter schema",
	"  --limit N      search: cap the number of matches (default 12, max 100)",
	"  --deferred     search/catalog: only tools whose schema is NOT loaded in the prompt",
	"  --regex        search: treat the query as one regular expression",
	"  --json         catalog/schema/search: print raw JSON instead of a compact table",
	"",
	"EXAMPLES",
	"  dsh-tool catalog --deferred",
	"  dsh-tool search screenshot click --details",
	"  dsh-tool call read '{\"file_path\":\"README.md\"}'",
	"  echo '{\"pattern\":\"TODO\",\"path\":\"src\"}' | dsh-tool call grep -",
	"",
	"NOTES",
	"  - A call dispatches through the SAME registry a native tool call uses:",
	"    permissions, scopes and error shapes are identical.",
	"  - Only stdout enters the conversation, so keep output small on purpose.",
	"  - Some tools are deliberately NOT reachable here (cliBridge.exclude): the",
	"    subagent family. The bridge does not write the session timeline, so a",
	"    teammate spawned through it would show up in the Web GUI unattached.",
	"    Call those natively. They are absent from catalog/search too.",
	"  - Exit codes: 0 ok, 1 tool/bridge error, 2 not in a DSH session, 3 timeout.",
].join("\n");

/** Print a fatal message and exit with the given code. */
function fail(code, message) {
	process.stderr.write("dsh-tool: " + message + "\n");
	process.exit(code);
}

/** Resolve the spool endpoint from the inherited environment. */
function endpoint() {
	const root = process.env.DSH_TOOL_CLI_ROOT;
	const sessionId = process.env.DSH_SESSION_ID;
	if (!root || !sessionId) {
		fail(
			2,
			"not running inside a DSH session (DSH_TOOL_CLI_ROOT / DSH_SESSION_ID are unset). " +
				"Run this from a command the agent executes, not from an unrelated terminal.",
		);
	}
	return {
		root,
		sessionId,
		req: path.join(root, sessionId, "req"),
		res: path.join(root, sessionId, "res"),
		cancel: path.join(root, sessionId, "cancel"),
		timeoutMs: Math.max(1000, Number(process.env.DSH_TOOL_CLI_TIMEOUT_MS) || 130000),
	};
}

/** Write a file atomically: same-directory temp, then rename. */
async function writeAtomic(file, content) {
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const temp = file + "." + randomBytes(6).toString("hex") + ".tmp";
	try {
		await fsp.writeFile(temp, content, { flag: "wx", mode: 0o600 });
		await fsp.rename(temp, file);
	} catch (error) {
		await fsp.rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

/** Read stdin to a string. */
function readStdin() {
	return new Promise((resolve) => {
		let text = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			text += chunk;
		});
		process.stdin.on("end", () => resolve(text));
		process.stdin.on("error", () => resolve(text));
	});
}

/**
 * Send one request and wait for its response.
 *
 * @param {object} ep - resolved endpoint.
 * @param {string} op - operation name.
 * @param {object} payload - operation payload.
 * @returns {Promise<object>} the response body.
 */
async function request(ep, op, payload) {
	const id = process.pid + "-" + randomBytes(6).toString("hex");
	const reqFile = path.join(ep.req, id + ".json");
	const resFile = path.join(ep.res, id + ".json");

	await writeAtomic(
		reqFile,
		JSON.stringify({
			v: PROTOCOL,
			id,
			op,
			sessionId: ep.sessionId,
			pid: process.pid,
			createdAt: Date.now(),
			payload,
		}),
	);

	/** Abandon the request when the caller is interrupted. */
	let cancelled = false;
	const onSignal = () => {
		cancelled = true;
		void fsp.mkdir(ep.cancel, { recursive: true }).then(() =>
			fsp.writeFile(path.join(ep.cancel, id), "1").catch(() => {}),
		);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const started = Date.now();
	let delay = 15;
	try {
		for (;;) {
			if (cancelled) fail(1, "cancelled before the bridge answered");
			let text;
			try {
				text = await fsp.readFile(resFile, "utf8");
			} catch {
				text = undefined;
			}
			if (text !== undefined) {
				await fsp.rm(resFile, { force: true }).catch(() => {});
				try {
					return JSON.parse(text);
				} catch {
					fail(1, "bridge returned malformed JSON");
				}
			}
			if (Date.now() - started > ep.timeoutMs) {
				fail(
					3,
					"timed out after " + ep.timeoutMs + "ms waiting for the bridge. " +
						"Is dsh-tool-control enabled, and is the cliBridge option on?",
				);
			}
			await new Promise((resolve) => setTimeout(resolve, delay));
			delay = Math.min(Math.round(delay * 1.5), 250);
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		void fsp.rm(reqFile, { force: true }).catch(() => {});
	}
}

/** Unwrap a response, exiting on failure. */
function unwrap(response) {
	if (response.ok !== true) {
		const code = response?.error?.code ?? "UNKNOWN";
		const message = response?.error?.message ?? "no message";
		fail(1, code + ": " + message);
	}
	return response.result;
}

/** Render one tool result's content blocks as plain text. */
function contentToText(content) {
	if (!Array.isArray(content)) return typeof content === "string" ? content : "";
	const parts = [];
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block?.type === "image") parts.push("[image: " + (block.mimeType ?? "unknown") + "]");
		else if (block !== undefined && block !== null) parts.push(JSON.stringify(block));
	}
	return parts.join("\n");
}

/** Parse "key value" style flags out of an argv tail. */
function parseFlags(argv) {
	const flags = { positional: [] };
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === "--details") flags.details = true;
		else if (token === "--deferred" || token === "--deferred-only") flags.deferred = true;
		else if (token === "--regex") flags.regex = true;
		else if (token === "--json") flags.json = true;
		else if (token === "--limit") {
			index += 1;
			flags.limit = Number(argv[index]);
		} else if (token.startsWith("--limit=")) flags.limit = Number(token.slice(8));
		else flags.positional.push(token);
	}
	return flags;
}

/** Compact text for a search response. */
function renderSearch(value) {
	const lines = [];
	for (const tool of value.tools ?? []) {
		const mark = tool.deferred ? "~" : "+";
		lines.push(mark + " " + tool.name + " - " + String(tool.description ?? "").replace(/\s+/g, " ").trim());
		if (tool.schema !== undefined) {
			lines.push("    " + JSON.stringify(tool.schema.parameters ?? {}));
		}
	}
	const total = value.total ?? lines.length;
	const shown = value.matches ?? 0;
	lines.push("");
	lines.push(shown + " of " + total + " match(es) shown. \"+\" = schema already in the prompt, \"~\" = deferred (still callable).");
	return lines.join("\n");
}

/** Compact text for a catalog response. */
function renderCatalog(value) {
	const lines = [];
	for (const group of value.groups ?? []) {
		if ((group.tools ?? []).length === 0) continue;
		lines.push(group.label + " (" + group.tools.length + ")");
		lines.push("  " + group.tools.join(", "));
		lines.push("");
	}
	lines.push("Call any of these with: dsh-tool call <name> '<json arguments>'");
	return lines.join("\n");
}

async function main() {
	const argv = process.argv.slice(2);
	const command = argv[0] ?? "help";

	// help is answered locally on purpose: discovery must never cost a round
	// trip, and must work even when the bridge is down.
	if (command === "help" || command === "--help" || command === "-h") {
		process.stdout.write(USAGE + "\n");
		return;
	}
	if (command === "--version" || command === "-v") {
		process.stdout.write("dsh-tool protocol " + PROTOCOL + "\n");
		return;
	}

	const ep = endpoint();
	const flags = parseFlags(argv.slice(1));

	if (command === "search") {
		const query = flags.positional.join(" ").trim();
		if (query === "") fail(2, "search needs at least one keyword: dsh-tool search <words...>");
		const result = unwrap(
			await request(ep, "search", {
				query,
				options: {
					details: flags.details === true,
					deferOnly: flags.deferred === true,
					regex: flags.regex === true,
					...(Number.isFinite(flags.limit) ? { limit: flags.limit } : {}),
				},
			}),
		);
		const value = result.value;
		process.stdout.write((flags.json ? JSON.stringify(value, null, 2) : renderSearch(value)) + "\n");
		return;
	}

	if (command === "catalog") {
		const result = unwrap(
			await request(ep, "catalog", { options: { deferredOnly: flags.deferred === true } }),
		);
		const value = result.value;
		process.stdout.write((flags.json ? JSON.stringify(value, null, 2) : renderCatalog(value)) + "\n");
		return;
	}

	if (command === "schema") {
		const name = flags.positional[0];
		if (!name) fail(2, "schema needs a tool name: dsh-tool schema <name>");
		const result = unwrap(await request(ep, "schema", { name }));
		process.stdout.write(JSON.stringify(result.value, null, 2) + "\n");
		return;
	}

	if (command === "call") {
		const name = flags.positional[0];
		if (!name) fail(2, "call needs a tool name: dsh-tool call <name> [json]");
		let raw = flags.positional.slice(1).join(" ").trim();
		if (raw === "" || raw === "-") raw = (await readStdin()).trim();
		let args = {};
		if (raw !== "") {
			try {
				args = JSON.parse(raw);
			} catch (error) {
				fail(2, "arguments must be JSON: " + String(error?.message ?? error));
			}
			if (args === null || typeof args !== "object" || Array.isArray(args)) {
				fail(2, "arguments must be a JSON object, got " + (Array.isArray(args) ? "an array" : typeof args));
			}
		}
		const result = unwrap(await request(ep, "call", { name, arguments: args }));
		if (result.isError === true) {
			const message = result.error?.message ?? contentToText(result.content) ?? "tool failed";
			process.stderr.write(String(message) + "\n");
			const rest = contentToText(result.content);
			if (rest !== "" && rest !== message) process.stdout.write(rest + "\n");
			process.exit(1);
		}
		const text = contentToText(result.content);
		if (text !== "") process.stdout.write(text.endsWith("\n") ? text : text + "\n");
		if (result.value !== undefined) process.stdout.write(JSON.stringify(result.value) + "\n");
		return;
	}

	fail(2, "unknown command " + JSON.stringify(command) + ". Run: dsh-tool help");
}

main().catch((error) => {
	process.stderr.write("dsh-tool: " + String(error?.stack ?? error) + "\n");
	process.exit(1);
});
