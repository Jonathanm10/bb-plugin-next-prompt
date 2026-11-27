// Decides what a suggestion request reads: a fork of the thread's own agent
// session, when the CLI that owns it can resume it on this machine, or the
// transcript bb stores, which every provider has.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const FORK_PROVIDERS = ["claude-code", "codex"] as const;
export type ForkProvider = (typeof FORK_PROVIDERS)[number];

/** `model` is what the session's last turn ran on, or null when bb kept no record of it. */
export type SessionRef = { provider: ForkProvider; sessionId: string; cwd: string; model: string | null };
export type Source = { kind: "fork"; ref: SessionRef } | { kind: "transcript"; reason: string };

type Sdk = Pick<BbPluginApi["sdk"], "threads" | "environments" | "system">;
/** The session's file on this machine, or undefined when there is none. */
export type LocateSession = (ref: SessionRef) => Promise<string | undefined>;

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
	if (!(await locate(ref))) return transcript(`no ${provider} session file for ${sessionId} on this machine`);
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

export async function locateSession(ref: SessionRef): Promise<string | undefined> {
	if (ref.provider === "claude-code") {
		const path = claudeSessionPath(ref);
		return (await isFile(path)) ? path : undefined;
	}
	const dir = codexSessionDir(ref);
	if (!dir) return undefined;
	const name = (await readdir(dir).catch(() => [])).find((file) => file.startsWith("rollout-") && file.endsWith(`-${ref.sessionId}.jsonl`));
	return name ? join(dir, name) : undefined;
}
