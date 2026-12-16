/**
 * CLI bridge transport for dsh-tool-control.
 *
 * The agent can reach any registered tool from a shell command instead of
 * paying for its JSON Schema in every request. This module owns ONLY the
 * transport: a per-session spool directory, an atomic write primitive, a poll
 * loop, and a wrapper script. It knows nothing about tools - the caller passes
 * an "api" object that resolves a session id to a live agent and dispatches.
 *
 * Why a spool directory rather than a socket or an HTTP route:
 *   - the dispatch entry needs the live agent instance, so the bridge must run
 *     inside the Host process; a separate process cannot reach it,
 *   - the Host's HTTP routes require a browser launch token / cookie, which a
 *     CLI started from a tool call does not have,
 *   - a local socket path has different length limits and permission models
 *     per platform, while a directory under $HOME does not.
 *
 * Cross-platform notes (the whole reason this file is separate):
 *   - only node builtins: node:fs, node:path, node:os, node:crypto,
 *   - no fs.watch - it is unreliable on Windows and on network volumes, so the
 *     loop polls with backoff instead,
 *   - no shebang dependency and no PATH lookup: the caller injects absolute
 *     paths, and the wrapper script is generated per platform,
 *   - rename over an existing file is not atomic-retriable on Windows (EACCES /
 *     EBUSY / EPERM while an antivirus or the indexer holds the target), so the
 *     retry ladder mirrors @deepseek-ai/dsh-atomic-write.
 *
 * @module dsh-tool-control/bridge
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/** Wire protocol version. A mismatch is refused, never guessed at. */
export const PROTOCOL = 1;

/** Windows reports these while another process briefly holds the target. */
const WINDOWS_TRANSIENT_RENAME = new Set(["EACCES", "EBUSY", "EPERM"]);
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20;
const WINDOWS_RENAME_RETRY_MAX_MS = 200;
const WINDOWS_RENAME_RETRY_LIMIT = 8;

const isWindows = process.platform === "win32";

/** Replace a file, retrying Windows' transient rename errors. */
async function renameWithRetry(temp, filename) {
	let delay = WINDOWS_RENAME_RETRY_INITIAL_MS;
	for (let retries = 0; ; retries += 1) {
		try {
			await fsp.rename(temp, filename);
			return;
		} catch (error) {
			if (!isWindows || !WINDOWS_TRANSIENT_RENAME.has(error?.code ?? "")) throw error;
			if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, delay));
		delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS);
	}
}

/**
 * Write content to a file in one atomic step, creating parent directories.
 *
 * The temp file is a same-directory sibling opened with exclusive create, so a
 * symlink planted at the temp path is refused and the rename stays on one
 * filesystem. Permission bits are applied on create (best effort: Windows
 * ignores them, and a failure there must not fail the write).
 *
 * @param {string} filename - final path.
 * @param {string} content - complete next content.
 * @param {number} [mode] - POSIX permission bits for the replacement.
 */
export async function writeAtomic(filename, content, mode = 0o600) {
	await fsp.mkdir(path.dirname(filename), { recursive: true });
	const temp = filename + "." + randomBytes(6).toString("hex") + ".tmp";
	try {
		try {
			await fsp.writeFile(temp, content, { mode, flag: "wx" });
		} catch (error) {
			// Windows has no meaningful mode; a failure there is a real error.
			if (!isWindows) throw error;
			await fsp.writeFile(temp, content, { flag: "wx" });
		}
		await renameWithRetry(temp, filename);
	} catch (error) {
		await fsp.rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

/** Read one JSON file, returning undefined for anything unreadable. */
async function readJsonFile(file) {
	try {
		const text = await fsp.readFile(file, "utf8");
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Create a directory with owner-only permissions where the platform allows it. */
async function ensureDir(dir) {
	await fsp.mkdir(dir, { recursive: true });
	try {
		await fsp.chmod(dir, 0o700);
	} catch {
		// Windows: no POSIX mode bits. Not an error.
	}
}

/**
 * The wrapper script the model invokes.
 *
 * Generated rather than shipped so the interpreter and entry paths are absolute
 * facts of THIS installation: no PATH lookup, no shebang reliance on the
 * target, and no dependency on the CLI being linked into a bin directory.
 *
 * @param {string} root - spool root; the script lives beside the session dirs.
 * @param {string} nodePath - absolute interpreter path.
 * @param {string[]} nodeEnv - KEY=VALUE pairs the interpreter needs.
 * @param {string} entry - absolute path of the CLI entry module.
 * @returns {{ file: string, content: string, mode: number }} the script.
 */
export function wrapperScript(root, nodePath, nodeEnv, entry) {
	if (isWindows) {
		const env = nodeEnv.map((pair) => "set " + pair).join("\r\n");
		const content =
			"@echo off\r\n" +
			(env ? env + "\r\n" : "") +
			'"' + nodePath + '" "' + entry + '" %*\r\n';
		return { file: path.join(root, "dsh-tool.cmd"), content, mode: 0o600 };
	}
	const env = nodeEnv.map((pair) => "export " + pair).join("\n");
	const content =
		"#!/bin/sh\n" +
		(env ? env + "\n" : "") +
		'exec "' + nodePath + '" "' + entry + '" "$@"\n';
	return { file: path.join(root, "dsh-tool"), content, mode: 0o755 };
}

/** Interpreter environment a desktop build needs to behave as plain Node. */
function nodeEnvForCurrentProcess() {
	// A desktop build ships Electron as process.execPath: without this flag the
	// binary would try to open a window instead of running the script.
	return process.versions.electron !== undefined ? ["ELECTRON_RUN_AS_NODE=1"] : [];
}

/**
 * Start the bridge.
 *
 * @param {object} options - bridge options.
 * @param {object} options.api - caller-provided capabilities:
 *   resolveAgent(sessionId), dispatch({ sessionId, name, arguments, signal }),
 *   search(query, options), catalog(options), schema(name).
 * @param {object} options.config - resolved bridge config.
 * @param {object} [options.logger] - optional logger (warn / info used).
 * @returns {{ start(): Promise<object>, stop(): void, stats(): object, root: string }} the bridge.
 */
export function createBridge({ api, config, logger }) {
	const root = config.spoolRoot || path.join(os.homedir(), ".dsh", "run", "tool-cli");
	const pollMs = Math.max(5, Number(config.pollMs) || 25);
	const callTimeoutMs = Math.max(1000, Number(config.callTimeoutMs) || 120000);
	const maxConcurrent = Math.max(1, Number(config.maxConcurrent) || 4);
	const gcIntervalMs = 10 * 60 * 1000;
	const gcMaxAgeMs = 60 * 60 * 1000;

	/** In-flight dispatches, keyed by request id, so shutdown can abort them. */
	const inflight = new Map();
	let timer;
	let gcTimer;
	let polling = false;
	let stopped = false;
	let sessionDirs = 0;

	/** Per-session directory triple. */
	const dirsOf = (sessionId) => {
		const base = path.join(root, sessionId);
		return {
			base,
			req: path.join(base, "req"),
			res: path.join(base, "res"),
			cancel: path.join(base, "cancel"),
		};
	};

	/** Every existing session directory (sessions appear at runtime). */
	const listSessionDirs = async () => {
		try {
			const entries = await fsp.readdir(root, { withFileTypes: true });
			return entries
				.filter((entry) => entry.isDirectory() && entry.name.startsWith("session-"))
				.map((entry) => entry.name);
		} catch {
			return [];
		}
	};

	/** Answer one request. Never throws: every failure becomes a wire error. */
	const answer = async (sessionId, request, dirs) => {
		const id = typeof request?.id === "string" ? request.id : undefined;
		if (id === undefined) return;
		const resFile = path.join(dirs.res, id + ".json");
		const reply = (payload) => writeAtomic(resFile, JSON.stringify(payload), 0o600);

		if (request.v !== PROTOCOL) {
			return reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: {
					code: "PROTOCOL_MISMATCH",
					message: "bridge speaks protocol " + PROTOCOL + ", request spoke " + String(request.v),
				},
			});
		}
		if (request.sessionId !== sessionId) {
			return reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: { code: "BAD_REQUEST", message: "request session does not match its spool directory" },
			});
		}

		const op = request.op;
		const payload = request.payload ?? {};

		try {
			if (op === "search") {
				const value = await api.search(String(payload.query ?? ""), payload.options ?? {});
				return reply({ v: PROTOCOL, id, ok: true, result: { value } });
			}
			if (op === "catalog") {
				const value = await api.catalog(payload.options ?? {});
				return reply({ v: PROTOCOL, id, ok: true, result: { value } });
			}
			if (op === "schema") {
				const value = await api.schema(String(payload.name ?? ""));
				return reply({ v: PROTOCOL, id, ok: true, result: { value } });
			}
			if (op !== "call") {
				return reply({
					v: PROTOCOL,
					id,
					ok: false,
					error: { code: "UNKNOWN_OP", message: "unknown op " + JSON.stringify(String(op)) },
				});
			}
		} catch (error) {
			// Same rule as the `call` path below: a code the operation chose wins
			// over the generic one, so `schema` can report `TOOL_EXCLUDED`.
			const carried = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code)
				? error.code
				: "BAD_REQUEST";
			return reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: { code: carried, message: String(error?.message ?? error) },
			});
		}

		// ---- call ----
		if (api.resolveAgent(sessionId) === undefined) {
			return reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: { code: "SESSION_GONE", message: "no live agent for this session any more" },
			});
		}
		if (inflight.size >= maxConcurrent) {
			return reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: {
					code: "BAD_REQUEST",
					message: "bridge is at maxConcurrent (" + maxConcurrent + "); retry shortly",
				},
			});
		}

		const controller = new AbortController();
		inflight.set(id, controller);
		const cancelFile = path.join(dirs.cancel, id);
		/** Abort if the caller left a cancel marker. */
		const watchCancel = setInterval(() => {
			fs.access(cancelFile, (error) => {
				if (error === null && !controller.signal.aborted) {
					controller.abort(new Error("cancelled by caller"));
				}
			});
		}, Math.max(pollMs, 10));
		const deadline = setTimeout(() => {
			if (!controller.signal.aborted) controller.abort(new Error("bridge call timeout"));
		}, callTimeoutMs);

		try {
			const outcome = await api.dispatch({
				sessionId,
				name: String(payload.name ?? ""),
				arguments: payload.arguments ?? {},
				signal: controller.signal,
			});
			return await reply({ v: PROTOCOL, id, ok: true, result: outcome });
		} catch (error) {
			const aborted = controller.signal.aborted;
			const reason = String(controller.signal.reason ?? "");
			// An error that already carries a wire code keeps it: `TOOL_EXCLUDED`
			// has to survive the trip, because the CLI turns it into a message the
			// model can act on ("call this natively") rather than a generic failure.
			const carried = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code)
				? error.code
				: undefined;
			return await reply({
				v: PROTOCOL,
				id,
				ok: false,
				error: {
					code: carried ?? (aborted ? (reason.includes("timeout") ? "TIMEOUT" : "ABORTED") : "BAD_REQUEST"),
					message: String(error?.message ?? error),
				},
			});
		} finally {
			clearInterval(watchCancel);
			clearTimeout(deadline);
			inflight.delete(id);
			fsp.rm(cancelFile, { force: true }).catch(() => {});
		}
	};

	/** One poll pass: claim every pending request, then answer them. */
	const pollOnce = async () => {
		if (polling || stopped) return;
		polling = true;
		try {
			const sessions = await listSessionDirs();
			sessionDirs = sessions.length;
			const work = [];
			for (const sessionId of sessions) {
				const dirs = dirsOf(sessionId);
				let names;
				try {
					names = await fsp.readdir(dirs.req);
				} catch {
					continue;
				}
				for (const name of names) {
					if (!name.endsWith(".json")) continue;
					const file = path.join(dirs.req, name);
					// Claim by rename: exactly one poller can win, and a crash
					// mid-dispatch leaves a .claimed file rather than a request
					// that runs twice on restart.
					const claimed = file + ".claimed";
					try {
						await fsp.rename(file, claimed);
					} catch {
						continue;
					}
					const request = await readJsonFile(claimed);
					await fsp.rm(claimed, { force: true }).catch(() => {});
					if (request === undefined) continue;
					work.push(answer(sessionId, request, dirs));
				}
			}
			await Promise.allSettled(work);
		} catch (error) {
			logger?.warn?.("tool-control: bridge poll failed: " + String(error?.message ?? error));
		} finally {
			polling = false;
		}
	};

	/** Drop request / response / cancel files older than one hour. */
	const collectGarbage = async () => {
		const cutoff = Date.now() - gcMaxAgeMs;
		for (const sessionId of await listSessionDirs()) {
			const dirs = dirsOf(sessionId);
			for (const dir of [dirs.req, dirs.res, dirs.cancel]) {
				let names;
				try {
					names = await fsp.readdir(dir);
				} catch {
					continue;
				}
				for (const name of names) {
					const file = path.join(dir, name);
					try {
						const stat = await fsp.stat(file);
						if (stat.mtimeMs < cutoff) await fsp.rm(file, { force: true });
					} catch {
						// Already gone.
					}
				}
			}
		}
	};

	return {
		root,
		/**
		 * Prepare the spool root and wrapper, then start polling.
		 * @returns {Promise<object>} facts the caller injects into the shell env.
		 */
		async start() {
			await ensureDir(root);
			const wrapper = wrapperScript(root, process.execPath, nodeEnvForCurrentProcess(), config.entry);
			await writeAtomic(wrapper.file, wrapper.content, wrapper.mode);
			if (!isWindows) {
				try {
					await fsp.chmod(wrapper.file, 0o755);
				} catch {
					// Best effort: a noexec / restricted mount must not fail startup.
				}
			}
			timer = setInterval(() => {
				void pollOnce();
			}, pollMs);
			timer.unref?.();
			gcTimer = setInterval(() => {
				void collectGarbage();
			}, gcIntervalMs);
			gcTimer.unref?.();
			void collectGarbage();
			return {
				root,
				bin: wrapper.file,
				protocol: PROTOCOL,
				pollMs,
				callTimeoutMs,
			};
		},
		/** Stop polling and abort anything still in flight. Idempotent. */
		stop() {
			stopped = true;
			if (timer !== undefined) clearInterval(timer);
			if (gcTimer !== undefined) clearInterval(gcTimer);
			timer = undefined;
			gcTimer = undefined;
			for (const controller of inflight.values()) {
				if (!controller.signal.aborted) controller.abort(new Error("bridge stopped"));
			}
			inflight.clear();
		},
		/** Diagnostics for the settings card / logs. */
		stats() {
			return {
				root,
				protocol: PROTOCOL,
				inflight: inflight.size,
				sessions: sessionDirs,
				pollMs,
				callTimeoutMs,
				maxConcurrent,
			};
		},
	};
}
