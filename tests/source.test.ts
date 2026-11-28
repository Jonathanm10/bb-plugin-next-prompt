import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeSdk, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { claudeForkArgs, claudeReasoning, codexForkArgs, forkDefault, forkEnv } from "../backends.ts";
import { claudeSessionPath, codexEndpointOverride, codexModelProvider, codexSessionDir, resolveSource, type SessionRef } from "../source.ts";

const T = "thr_1";
const HERE = "host_here";

function sdk({
	providerId = "claude-code",
	sessionId = "sess-1" as string | null,
	hostId = HERE,
	path = "/work/repo",
}: { providerId?: string; sessionId?: string | null; hostId?: string; path?: string } = {}) {
	return createFakeSdk({
		pluginId: "next-prompt-fork",
		overrides: {
			threads: {
				get: async () => makeThreadResponse({ id: T, providerId, environmentId: "env_1" }),
				events: {
					list: async (args) => {
						const base = { id: "evt_1", seq: 9, threadId: T, scope: { kind: "thread" }, createdAt: 0 };
						if (args.types?.[0] === "client/turn/requested") {
							return [{ ...base, type: "client/turn/requested", data: { execution: { model: "session-model" } } }] as never;
						}
						return sessionId ? [{ ...base, type: "thread/identity", data: { providerThreadId: sessionId } }] : [];
					},
				},
			},
			environments: { get: async () => ({ hostId, path }) as never },
			system: { config: async () => ({ primaryHostId: HERE }) as never },
		},
	}).sdk;
}
const found = async () => ({ path: "/session/file.jsonl", modelProvider: "openai" });
const missing = async () => undefined;

test("a Claude Code thread on this machine forks its session in the environment's directory", async () => {
	assert.deepEqual(await resolveSource(sdk(), T, found), {
		kind: "fork",
		ref: { provider: "claude-code", sessionId: "sess-1", cwd: "/work/repo", model: "session-model" },
	});
});

test("a Codex thread forks its session", async () => {
	const source = await resolveSource(sdk({ providerId: "codex", sessionId: "01a2186c-7119-7b01-9d9a-00b1cf28e039" }), T, found);
	assert.deepEqual(source, {
		kind: "fork",
		ref: { provider: "codex", sessionId: "01a2186c-7119-7b01-9d9a-00b1cf28e039", cwd: "/work/repo", model: "session-model" },
	});
});

test("other providers, remote sessions, unstarted sessions and missing files read the transcript", async () => {
	const cases = [
		{ name: "other provider", source: await resolveSource(sdk({ providerId: "pi" }), T, found), reason: /pi/ },
		{ name: "remote host", source: await resolveSource(sdk({ hostId: "host_far" }), T, found), reason: /host_far/ },
		{ name: "no session id", source: await resolveSource(sdk({ sessionId: null }), T, found), reason: /no provider session/ },
		{ name: "no session file", source: await resolveSource(sdk(), T, missing), reason: /session file/ },
		{
			name: "codex on a custom provider",
			source: await resolveSource(sdk({ providerId: "codex" }), T, async () => ({ path: "/r.jsonl", modelProvider: "my_proxy" })),
			reason: /model provider my_proxy; a fork reaches only openai/,
		},
		{
			name: "codex config moving the openai endpoint",
			source: await resolveSource(sdk({ providerId: "codex" }), T, async () => ({
				path: "/r.jsonl",
				modelProvider: "openai",
				endpointOverride: "/codex/config.toml: openai_base_url",
			})),
			reason: /moves the openai endpoint \(\/codex\/config.toml: openai_base_url\)/,
		},
		{
			name: "codex file naming no provider",
			source: await resolveSource(sdk({ providerId: "codex" }), T, async () => ({ path: "/r.jsonl", modelProvider: null })),
			reason: /names no model provider/,
		},
	];
	for (const { name, source, reason } of cases) {
		assert.equal(source.kind, "transcript", name);
		assert.match(source.kind === "transcript" ? source.reason : "", reason, name);
	}
});

const claudeRef: SessionRef = { provider: "claude-code", sessionId: "sess-1", cwd: "/work/repo", model: "claude-opus-5-5" };
const valueAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("the Claude fork resumes a throwaway copy of the session and saves nothing", () => {
	const args = claudeForkArgs(claudeRef, { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" });
	assert.equal(valueAfter(args, "--resume"), "sess-1");
	assert.ok(args.includes("--fork-session"));
	assert.ok(args.includes("--no-session-persistence"));
	assert.equal(valueAfter(args, "--model"), "claude-haiku-5-5");
	assert.equal(valueAfter(args, "--max-turns"), "1");
	assert.equal(valueAfter(args, "--tools"), "");
	assert.equal(valueAfter(args, "--setting-sources"), "");
	assert.equal(valueAfter(args, "--effort"), "low", "without --effort Claude Code sends medium");
	const high = claudeForkArgs(claudeRef, { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "high" });
	assert.equal(valueAfter(high, "--effort"), "high");
});

test("the Codex fork is ephemeral and read-only, with every option before the fork subcommand", () => {
	const ref: SessionRef = { provider: "codex", sessionId: "01a2-sess", cwd: "/work/repo", model: "gpt-6.2-sol" };
	const args = codexForkArgs(ref, { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" }, "/tmp/out.txt");
	assert.deepEqual(args.slice(-3), ["fork", "01a2-sess", "-"]);
	const options = args.slice(0, -3);
	assert.equal(options[0], "exec");
	assert.ok(options.includes("--ephemeral"));
	assert.equal(valueAfter(options, "--sandbox"), "read-only");
	assert.equal(valueAfter(options, "--model"), "gpt-6-luna");
	assert.equal(valueAfter(options, "--output-last-message"), "/tmp/out.txt");
	assert.ok(options.includes("model_reasoning_effort=low"));
	const unknown = codexForkArgs({ ...ref, model: null }, forkDefault({ ...ref, model: null }), "/tmp/out.txt");
	assert.ok(!unknown.includes("--model"), "with no recorded model Codex picks its own");
});

test("unpicked, a Claude fork runs on Haiku and a Codex fork on the session's own model at low effort", () => {
	assert.deepEqual(forkDefault(claudeRef), { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" });
	const codexRef: SessionRef = { provider: "codex", sessionId: "01a2-sess", cwd: "/w", model: "gpt-6.2-sol" };
	assert.deepEqual(forkDefault(codexRef), { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "low" });
});

test("a fork drops the session variables of the agent that started the server and keeps auth and config", () => {
	const env = forkEnv({
		PATH: "/bin",
		HOME: "/home/me",
		CLAUDECODE: "1",
		CLAUDE_CODE_SESSION_ID: "parent-session",
		CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
		CODEX_THREAD_ID: "parent-thread",
		CODEX_SANDBOX: "seatbelt",
		BB_THREAD_ID: "thr_parent",
		CLAUDE_CODE_OAUTH_TOKEN: "token",
		CLAUDE_CONFIG_DIR: "/cfg",
		CODEX_HOME: "/codex",
		ANTHROPIC_API_KEY: "key",
	});
	assert.deepEqual(Object.keys(env).sort(), [
		"ANTHROPIC_API_KEY",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"HOME",
		"PATH",
	]);
});

test("session files are looked up where each CLI keeps them", () => {
	const ref: SessionRef = { provider: "claude-code", sessionId: "sess-1", cwd: "/Users/me/.bb/ws/thr_ab", model: null };
	assert.equal(claudeSessionPath(ref, { CLAUDE_CONFIG_DIR: "/cfg" }), "/cfg/projects/-Users-me--bb-ws-thr-ab/sess-1.jsonl");
	const created = new Date(2026, 10, 26, 16, 14, 49);
	const hex = created.getTime().toString(16).padStart(12, "0");
	const v7 = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7b01-9d9a-00b1cf28e039`;
	const codex = (sessionId: string): SessionRef => ({ provider: "codex", sessionId, cwd: "/w", model: null });
	assert.equal(codexSessionDir(codex(v7), { CODEX_HOME: "/codex" }), "/codex/sessions/2026/11/26");
	assert.equal(codexSessionDir(codex("d51ce904-ac46-4c12-b76b-d89a77362c01")), undefined);
});

test("low reasoning asks Claude for low effort with thinking off; higher levels keep thinking", () => {
	assert.deepEqual(claudeReasoning("low"), { args: ["--effort", "low"], env: { CLAUDE_CODE_DISABLE_THINKING: "1" } });
	assert.deepEqual(claudeReasoning("minimal"), { args: ["--effort", "low"], env: { CLAUDE_CODE_DISABLE_THINKING: "1" } });
	assert.deepEqual(claudeReasoning("high"), { args: ["--effort", "high"], env: {} });
});

test("a rollout's provider is read from its session_meta line", async () => {
	const dir = await mkdtemp(join(tmpdir(), "next-prompt-rollout-"));
	try {
		const write = async (name: string, lines: unknown[]) => {
			const path = join(dir, name);
			await writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
			return path;
		};
		const turn = { type: "response_item", payload: { model_provider: "ignored" } };
		assert.equal(await codexModelProvider(await write("a.jsonl", [{ type: "session_meta", payload: { model_provider: "openai" } }, turn])), "openai");
		assert.equal(await codexModelProvider(await write("b.jsonl", [{ type: "session_meta", payload: { model_provider: "azure" } }])), "azure");
		assert.equal(await codexModelProvider(await write("c.jsonl", [{ type: "session_meta", payload: {} }])), null);
		assert.equal(await codexModelProvider(await write("d.jsonl", [turn])), null);
		assert.equal(await codexModelProvider(join(dir, "missing.jsonl")), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a Codex config that moves the OpenAI endpoint is found in the user's or a project's config", async () => {
	const dir = await mkdtemp(join(tmpdir(), "next-prompt-codex-config-"));
	try {
		const home = join(dir, "home");
		const project = join(dir, "repo", "app");
		await mkdir(home, { recursive: true });
		await mkdir(join(dir, "repo", ".codex"), { recursive: true });
		await mkdir(project, { recursive: true });
		const env = { CODEX_HOME: home };
		const user = async (text: string) => {
			await writeFile(join(home, "config.toml"), text);
			return codexEndpointOverride(project, env);
		};
		assert.equal(await user('model = "gpt"\n# openai_base_url = "http://old"\n[model_providers.openai_proxy]\nbase_url = "x"\n'), null);
		assert.match((await user('openai_base_url = "http://proxy"\n')) ?? "", /config.toml: openai_base_url$/);
		assert.match((await user('[profiles.work]\nchatgpt_base_url = "http://proxy"\n')) ?? "", /chatgpt_base_url$/);
		assert.match((await user('[model_providers.openai]\nbase_url = "http://proxy"\n')) ?? "", /\[model_providers.openai\]$/);
		assert.match((await user('model_providers.openai.base_url = "http://proxy"\n')) ?? "", /model_providers.openai.base_url$/);
		assert.match((await user('"openai\\u005fbase_url" = "http://proxy"\n')) ?? "", /openai_base_url"$/);
		await user("");
		await mkdir(join(dir, "repo", ".codex", "config.toml"), { recursive: true });
		assert.match((await codexEndpointOverride(project, env)) ?? "", /config.toml: unreadable$/);
		await rm(join(dir, "repo", ".codex", "config.toml"), { recursive: true });
		await writeFile(join(dir, "repo", ".codex", "config.toml"), 'openai_base_url = "http://proxy"\n');
		assert.equal(await codexEndpointOverride(project, env), `${join(dir, "repo", ".codex", "config.toml")}: openai_base_url`);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
