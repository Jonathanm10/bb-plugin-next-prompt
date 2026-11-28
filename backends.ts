// Lean model calls. Each takes the system prompt and transcript and resolves
// to the raw reply text; next-prompt-core reads it in server.ts. Providers other
// than Claude Code and Codex run as hidden bb worker threads in server.ts.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRef } from "./source.ts";
import { SUGGESTION_DEFAULTS } from "./vendor/next-prompt-core.ts";

/** A choice from bb's provider/model picker. */
export interface ModelSelection {
	providerId: string;
	model: string;
	reasoningLevel: string;
	serviceTier?: string;
}

/** Used until a model is picked; bb's own default model is too heavy to run after every turn. */
export const DEFAULT_SELECTION: ModelSelection = {
	providerId: "claude-code",
	model: "claude-sonnet-5-5",
	reasoningLevel: "low",
};

export const API_FORMATS = ["off", "anthropic", "openai"] as const;
export type ApiFormat = (typeof API_FORMATS)[number];

export interface ApiConfig {
	format: Exclude<ApiFormat, "off">;
	baseUrl: string;
	apiKey: string | undefined;
	model: string;
}

export interface CompletionRequest {
	system: string;
	prompt: string;
	signal: AbortSignal;
}

const MAX_OUTPUT_CHARS = 1_000_000;
/** bb reasoning level → `claude --effort`. Low and unknown levels are absent: see claudeReasoning. */
const CLAUDE_EFFORTS: Record<string, string> = {
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	ultracode: "max",
	max: "max",
};
/** bb reasoning level → codex `model_reasoning_effort`, whose highest value is xhigh. */
const CODEX_EFFORTS: Record<string, string> = {
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
	ultra: "xhigh",
};

/** Variables that would override the effort and thinking a Claude call asks for. */
const CLAUDE_REASONING_VARIABLES = ["CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_DISABLE_THINKING", "MAX_THINKING_TOKENS"];

/**
 * Flags and variables for a reasoning level. Below medium, low effort with
 * thinking off: Claude Code 2.1.332 ignores MAX_THINKING_TOKENS=0 and, without
 * --effort, sends medium effort with adaptive thinking.
 */
export function claudeReasoning(level: string): { args: string[]; env: Record<string, string> } {
	return Object.hasOwn(CLAUDE_EFFORTS, level)
		? { args: ["--effort", CLAUDE_EFFORTS[level]], env: {} }
		: { args: ["--effort", "low"], env: { CLAUDE_CODE_DISABLE_THINKING: "1" } };
}

/**
 * The environment for a Claude call at a reasoning level. Claude Code 2.1.332
 * lets an inherited CLAUDE_CODE_EFFORT_LEVEL win over --effort, so inherited
 * reasoning variables are dropped before the level's own are set.
 */
export function claudeEnv(base: NodeJS.ProcessEnv, level: string): NodeJS.ProcessEnv {
	const env = Object.fromEntries(Object.entries(base).filter(([name]) => !CLAUDE_REASONING_VARIABLES.includes(name)));
	return { ...env, ...claudeReasoning(level).env };
}
const codexEffort = (level: string) => (Object.hasOwn(CODEX_EFFORTS, level) ? CODEX_EFFORTS[level] : "low");

/** How long a CLI has to exit after SIGTERM before it gets SIGKILL. */
export const KILL_GRACE_MS = 2_000;

/**
 * Runs a CLI and resolves with its stdout. On abort the CLI gets SIGTERM, then
 * SIGKILL after KILL_GRACE_MS, and the promise rejects only once it has
 * exited, so a request slot is never handed on while the CLI still runs.
 */
export function run(
	command: string,
	args: string[],
	stdin: string,
	cwd: string,
	signal: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let killer: NodeJS.Timeout | undefined;
		let settled = false;
		const settle = (outcome: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(killer);
			signal.removeEventListener("abort", abort);
			outcome();
		};
		const abort = () => {
			child.kill("SIGTERM");
			killer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
			killer.unref?.();
		};
		signal.addEventListener("abort", abort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 4_000) stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => settle(() => reject(error)));
		// After an abort, exit is enough: a grandchild holding the pipes open would delay close.
		child.on("exit", () => {
			if (signal.aborted) settle(() => reject(signal.reason));
		});
		child.on("close", (code) => {
			if (signal.aborted) settle(() => reject(signal.reason));
			else if (code === 0) settle(() => resolve(stdout));
			else settle(() => reject(new Error(`${command} exited ${code}: ${stderr.trim() || stdout.trim().slice(0, 500)}`)));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(stdin);
	});
}

/**
 * One-shot `claude -p` with no tools, MCP servers, settings, skills or session
 * file. At low reasoning thinking is off: with it Haiku spent 700-1800 output
 * tokens and 8-20 s on a four-word answer, and Sonnet answered the same with
 * or without it. Higher levels pass --effort and leave thinking on.
 */
export async function completeWithClaude(
	claudePath: string,
	selection: ModelSelection,
	request: CompletionRequest,
): Promise<string> {
	const reasoning = claudeReasoning(selection.reasoningLevel);
	const args = [
		"-p",
		"--model", selection.model,
		...reasoning.args,
		"--tools", "",
		"--strict-mcp-config",
		"--setting-sources", "",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--system-prompt", request.system,
		"--output-format", "json",
	];
	const stdout = await run(claudePath, args, request.prompt, tmpdir(), request.signal, claudeEnv(process.env, selection.reasoningLevel));
	const result = JSON.parse(stdout) as { result?: unknown; is_error?: unknown };
	if (result.is_error === true || typeof result.result !== "string") {
		throw new Error(`claude: ${String(result.result ?? "no result")}`);
	}
	return result.result;
}

/** One-shot `codex exec` in an empty directory, ignoring user config and rules. */
export async function completeWithCodex(
	codexPath: string,
	selection: ModelSelection,
	request: CompletionRequest,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "bb-next-prompt-"));
	try {
		const outFile = join(dir, "last-message.txt");
		const effort = codexEffort(selection.reasoningLevel);
		const args = [
			"exec",
			"--skip-git-repo-check",
			"--ephemeral",
			"--ignore-user-config",
			"--ignore-rules",
			"--sandbox", "read-only",
			"--color", "never",
			"-c", `model_reasoning_effort=${effort}`,
			"--output-last-message", outFile,
			"--model", selection.model,
			"-",
		];
		await run(codexPath, args, `${request.system}\n\n---\n\n${request.prompt}`, dir, request.signal);
		return await readFile(outFile, "utf8");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * The one message a fork receives; the forked session is the context. Short on
 * purpose: with SYSTEM_PROMPT's full rules Haiku returned nothing on 4 of 6
 * runs over three real threads, and with this text it answered all 6, its best
 * suggestion being the next step the assistant had named.
 */
export const FORK_PROMPT = `[SUGGESTION MODE] Predict the next message the user will send in this conversation. Do not use tools and do not continue the work.

Your job is to predict what THEY would type - not what you think they should do. Be specific: "run the tests" beats "continue". Give up to 3 suggestions, best first, each a real alternative; one obvious next step is one suggestion. Return none when the assistant says work is running, the task is finished and the user asked for nothing more, or the only reply would be an acknowledgment.

Format: 2-12 words each, written as the user would type it, in the user's style and language.

Reply with ONLY JSON: {"suggestions": ["<text>", ...]}, or {"suggestions": []} when there is no clear next step.`;

/**
 * The fork's model unless the picked one belongs to the session's provider. A
 * fork resends the whole session, so the cheapest model that predicts well
 * wins. Claude: Haiku, 3-5 s with the best suggestion right on 6 of 6 runs.
 * Codex: the session's own model at low effort; gpt-6-luna, its cheapest,
 * returned nothing on 5 of 5 runs where the session's model named the next
 * message. An empty model lets Codex pick its default.
 */
export function forkDefault(ref: SessionRef): ModelSelection {
	return ref.provider === "claude-code"
		? { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" }
		: { providerId: "codex", model: ref.model ?? "", reasoningLevel: "low" };
}

export interface ForkReply {
	text: string;
	/** Token counts as the CLI reports them. */
	usage?: string;
}

// Variables an agent sets for its own session and tools. A server started
// from an agent's shell passes them on, and a fork must not act as that agent.
// Auth and config variables such as CLAUDE_CODE_OAUTH_TOKEN or CODEX_HOME stay.
const SESSION_VARIABLES = new RegExp(
	`^(${[
		"CLAUDECODE",
		"CLAUDE_PID",
		"CLAUDE_EFFORT",
		"CLAUDE_PROJECT_DIR",
		"CLAUDE_ENV_FILE",
		"CLAUDE_AGENT_SDK_VERSION",
		"CLAUDE_PLUGIN_\\w+",
		"CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SSE_PORT|ARTIFACT|SESSION_\\w+|CHILD_\\w+|MESSAGING_\\w+)",
		"CODEX_THREAD_ID",
		"CODEX_SANDBOX\\w*",
		"CODEX_COMPANION_\\w+",
		"BB_THREAD_\\w+",
		"BB_ENVIRONMENT_ID",
		"BB_PROJECT_ID",
	].join("|")})$`,
);

export function forkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name]) => !SESSION_VARIABLES.test(name)));
}

/** `claude -p` on a throwaway fork of the session: one turn, no tools, MCP servers, hooks or saved session. */
export function claudeForkArgs(ref: SessionRef, selection: ModelSelection): string[] {
	return [
		"-p",
		"--resume", ref.sessionId,
		"--fork-session",
		"--no-session-persistence",
		"--model", selection.model,
		...claudeReasoning(selection.reasoningLevel).args,
		"--max-turns", "1",
		"--tools", "",
		"--strict-mcp-config",
		"--setting-sources", "",
		"--disable-slash-commands",
		"--output-format", "json",
	];
}

/** Codex's global options must precede `fork`: after it they are rejected. */
export function codexForkArgs(ref: SessionRef, selection: ModelSelection, outFile: string): string[] {
	return [
		"exec",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		"--sandbox", "read-only",
		"--color", "never",
		"-c", `model_reasoning_effort=${codexEffort(selection.reasoningLevel)}`,
		...(selection.model ? ["--model", selection.model] : []),
		"--output-last-message", outFile,
		"--json",
		"fork", ref.sessionId,
		"-",
	];
}

type ClaudeUsage = {
	input_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
	output_tokens?: number;
};

export async function forkWithClaude(
	claudePath: string,
	ref: SessionRef,
	selection: ModelSelection,
	signal: AbortSignal,
): Promise<ForkReply> {
	// The session's own cache is keyed to its tools and model, and a fork's cache
	// ends in FORK_PROMPT, which the next turn's history pushes out of place. A
	// cache write is never read back, and costs twice plain input.
	const env: NodeJS.ProcessEnv = { ...claudeEnv(forkEnv(process.env), selection.reasoningLevel), DISABLE_PROMPT_CACHING: "1" };
	const stdout = await run(claudePath, claudeForkArgs(ref, selection), FORK_PROMPT, ref.cwd, signal, env);
	const result = JSON.parse(stdout) as {
		result?: unknown;
		is_error?: unknown;
		usage?: ClaudeUsage;
		modelUsage?: Record<string, { costUSD?: number }>;
	};
	if (result.is_error === true || typeof result.result !== "string") {
		throw new Error(`claude: ${String(result.result ?? "no result")}`);
	}
	const usage = result.usage;
	// modelUsage carries the resumed session's totals too; only a model the session never used is this fork alone.
	const cost = result.modelUsage?.[selection.model]?.costUSD;
	return {
		text: result.result,
		usage: usage
			? `in ${usage.input_tokens ?? 0}, cache write ${usage.cache_creation_input_tokens ?? 0}, cache read ${usage.cache_read_input_tokens ?? 0}, out ${usage.output_tokens ?? 0}${cost === undefined ? "" : `; ${selection.model} total $${cost.toFixed(4)}`}`
			: undefined,
	};
}

export async function forkWithCodex(
	codexPath: string,
	ref: SessionRef,
	selection: ModelSelection,
	signal: AbortSignal,
): Promise<ForkReply> {
	const dir = await mkdtemp(join(tmpdir(), "bb-next-prompt-"));
	try {
		const outFile = join(dir, "last-message.txt");
		const stdout = await run(codexPath, codexForkArgs(ref, selection, outFile), FORK_PROMPT, ref.cwd, signal, forkEnv(process.env));
		const completed = stdout
			.split("\n")
			.map((line) => {
				try {
					return JSON.parse(line) as { type?: string; usage?: Record<string, number> };
				} catch {
					return undefined;
				}
			})
			.filter((event) => event?.type === "turn.completed")
			.at(-1);
		const usage = completed?.usage;
		return {
			text: await readFile(outFile, "utf8"),
			// Codex reports the whole session's totals, forked history included.
			usage: usage
				? `session totals in ${usage.input_tokens ?? 0} (cached ${usage.cached_input_tokens ?? 0}), out ${usage.output_tokens ?? 0}`
				: undefined,
		};
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<unknown> {
	const response = await fetch(url, {
		method: "POST",
		signal,
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`${url} answered ${response.status}: ${text.slice(0, 500)}`);
	return JSON.parse(text);
}

export async function completeWithApi(config: ApiConfig, request: CompletionRequest): Promise<string> {
	if (!config.model) throw new Error("Set the API model");
	if (config.format === "anthropic") {
		const base = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
		const body = (await postJson(
			`${base}/v1/messages`,
			{ "anthropic-version": "2023-06-01", ...(config.apiKey ? { "x-api-key": config.apiKey } : {}) },
			{
				model: config.model,
				max_tokens: SUGGESTION_DEFAULTS.maxTokens,
				system: request.system,
				messages: [{ role: "user", content: request.prompt }],
			},
			request.signal,
		)) as { content?: Array<{ type?: string; text?: string }> };
		return (body.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
	}
	if (!config.baseUrl) throw new Error("Set the API base URL for the openai format");
	const body = (await postJson(
		`${config.baseUrl.replace(/\/+$/, "")}/chat/completions`,
		config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
		{
			model: config.model,
			max_tokens: SUGGESTION_DEFAULTS.maxTokens,
			messages: [
				{ role: "system", content: request.system },
				{ role: "user", content: request.prompt },
			],
		},
		request.signal,
	)) as { choices?: Array<{ message?: { content?: string } }> };
	return body.choices?.[0]?.message?.content ?? "";
}
