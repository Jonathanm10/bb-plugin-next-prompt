// Decides what a suggestion request reads: a fork of the thread's own agent
// session, when the CLI that owns it can resume it on this machine, or the
// transcript bb stores, which every provider has.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

export const FORK_PROVIDERS = ["claude-code", "codex"] as const;
export type ForkProvider = (typeof FORK_PROVIDERS)[number];

/** `model` is what the session's last turn ran on, or null when bb kept no record of it. */
export type SessionRef = { provider: ForkProvider; sessionId: string; cwd: string; model: string | null };
export type Source = { kind: "fork"; ref: SessionRef } | { kind: "transcript"; reason: string };

type Sdk = Pick<BbPluginApi["sdk"], "threads" | "environments" | "system">;
/**
 * A Codex file also names the session's `model_provider`, or null when it
 * records none, and the Codex config line that moves the OpenAI endpoint, or
 * null when no config does.
 */
export type SessionFile = { path: string; modelProvider?: string | null; endpointOverride?: string | null };
/** The session's file on this machine, or undefined when there is none. */
export type LocateSession = (ref: SessionRef) => Promise<SessionFile | undefined>;

/**
 * The provider a Codex fork reaches. The fork runs with --ignore-user-config,
 * which drops a custom provider's base_url and env_key, so on any other
 * provider it would send the session to OpenAI with OpenAI's credentials.
 */
const CODEX_FORK_PROVIDER = "openai";

const transcript = (reason: string): Source => ({ kind: "transcript", reason });

export async function resolveSource(
	sdk: Sdk,
	threadId: string,
	locate: LocateSession = locateSession,
	signal?: AbortSignal,
): Promise<Source> {
	const thread = await sdk.threads.get({ threadId, signal });
	const provider = FORK_PROVIDERS.find((id) => id === thread.providerId);
	if (!provider) return transcript(`${thread.providerId} sessions cannot be forked`);
	const newest = (type: "thread/identity" | "client/turn/requested") =>
		sdk.threads.events.list({ threadId, types: [type], order: "desc", limit: "1", signal }).then(([event]) => event);
	const [identity, turn] = await Promise.all([newest("thread/identity"), newest("client/turn/requested")]);
	const sessionId = identity?.type === "thread/identity" ? identity.data.providerThreadId : undefined;
	if (!sessionId) return transcript("no provider session yet");
	if (!thread.environmentId) return transcript("no environment");
	const [environment, config] = await Promise.all([
		sdk.environments.get({ environmentId: thread.environmentId, signal }),
		sdk.system.config({ signal }),
	]);
	if (environment.hostId !== config.primaryHostId) return transcript(`session lives on ${environment.hostId}, not this server's machine`);
	if (!environment.path) return transcript("environment has no working directory");
	const model = turn?.type === "client/turn/requested" ? turn.data.execution?.model ?? null : null;
	const ref: SessionRef = { provider, sessionId, cwd: environment.path, model };
	const file = await locate(ref);
	if (!file) return transcript(`no ${provider} session file for ${sessionId} on this machine`);
	if (provider === "codex" && file.modelProvider !== CODEX_FORK_PROVIDER) {
		return transcript(
			file.modelProvider
				? `codex session runs on model provider ${file.modelProvider}; a fork reaches only ${CODEX_FORK_PROVIDER}`
				: "codex session file names no model provider",
		);
	}
	if (provider === "codex" && file.endpointOverride) {
		return transcript(`codex config moves the ${CODEX_FORK_PROVIDER} endpoint (${file.endpointOverride}); a fork ignores it and would reach OpenAI`);
	}
	return { kind: "fork", ref };
}

export function describeSource(source: Source): string {
	return source.kind === "fork" ? `fork ${source.ref.provider} ${source.ref.sessionId}` : `transcript: ${source.reason}`;
}

const isFile = (path: string) => stat(path).then((info) => info.isFile(), () => false);

/** Where `claude --resume` looks: the project folder named after the cwd. */
export function claudeSessionPath(ref: SessionRef, env: NodeJS.ProcessEnv = process.env): string {
	const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	return join(configDir, "projects", ref.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${ref.sessionId}.jsonl`);
}

/**
 * Codex ids are UUIDv7, whose first 48 bits are the creation time in ms, and
 * Codex files each rollout under that time's local date.
 */
export function codexSessionDir(ref: SessionRef, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const hex = ref.sessionId.replaceAll("-", "");
	if (!/^[0-9a-f]{32}$/i.test(hex) || hex[12] !== "7") return undefined;
	const created = new Date(Number.parseInt(hex.slice(0, 12), 16));
	const pad = (value: number) => String(value).padStart(2, "0");
	const codexHome = env.CODEX_HOME || join(homedir(), ".codex");
	return join(codexHome, "sessions", String(created.getFullYear()), pad(created.getMonth() + 1), pad(created.getDate()));
}

/** `model_provider` from a rollout's first line, its session_meta record. */
export async function codexModelProvider(path: string): Promise<string | null> {
	const input = createReadStream(path, "utf8");
	const lines = createInterface({ input, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			const record = JSON.parse(line) as { type?: unknown; payload?: { model_provider?: unknown } };
			const value = record.type === "session_meta" ? record.payload?.model_provider : undefined;
			return typeof value === "string" && value ? value : null;
		}
		return null;
	} catch {
		return null;
	} finally {
		lines.close();
		input.destroy();
	}
}

// Keys that send the built-in openai provider somewhere other than OpenAI.
// Codex records model_provider = "openai" for such a session, and a fork,
// which runs with --ignore-user-config, would drop them.
const ENDPOINT_OVERRIDES = [
	/^\s*(?:[\w"'-]+\s*\.\s*)*["']?(?:openai_base_url|chatgpt_base_url)["']?\s*=/,
	/^\s*\[\s*model_providers\s*\.\s*["']?openai["']?\s*[\].]/,
	/^\s*model_providers\s*\.\s*["']?openai["']?\s*\./,
	/^\s*model_providers\s*=\s*\{.*\bopenai\s*=/,
];

/** TOML \\uXXXX and \\UXXXXXXXX escapes decoded, so a quoted key cannot hide from the patterns. */
const unescapeToml = (line: string) =>
	line.replace(/\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g, (escape, short?: string, long?: string) => {
		const code = Number.parseInt(short ?? long ?? "", 16);
		return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
	});

/** The Codex config files that apply in a directory: the user's, then each project's from cwd up. */
export function codexConfigPaths(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const paths = [join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")];
	for (let dir = cwd; ; dir = dirname(dir)) {
		paths.push(join(dir, ".codex", "config.toml"));
		if (dirname(dir) === dir) break;
	}
	return [...new Set(paths)];
}

/** `<file>: <line>` for the first config line that moves the OpenAI endpoint, or null. */
export async function codexEndpointOverride(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	for (const path of codexConfigPaths(cwd, env)) {
		// A config that exists but cannot be read might move the endpoint.
		const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) =>
			error.code === "ENOENT" || error.code === "ENOTDIR" ? "" : null,
		);
		if (text === null) return `${path}: unreadable`;
		const line = text
			.split(/\r?\n/)
			.map(unescapeToml)
			.find((candidate) => ENDPOINT_OVERRIDES.some((pattern) => pattern.test(candidate)));
		if (line) return `${path}: ${line.trim().split(/\s*=/)[0]}`;
	}
	return null;
}

export async function locateSession(ref: SessionRef): Promise<SessionFile | undefined> {
	if (ref.provider === "claude-code") {
		const path = claudeSessionPath(ref);
		return (await isFile(path)) ? { path } : undefined;
	}
	const dir = codexSessionDir(ref);
	if (!dir) return undefined;
	const name = (await readdir(dir).catch(() => [])).find((file) => file.startsWith("rollout-") && file.endsWith(`-${ref.sessionId}.jsonl`));
	if (!name) return undefined;
	const path = join(dir, name);
	return { path, modelProvider: await codexModelProvider(path), endpointOverride: await codexEndpointOverride(ref.cwd) };
}
