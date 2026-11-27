import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const T = "thr_1";
const SESSION = "sess-1";
const HERE = "host_here";

// Stands in for the claude CLI: records how it was called, answers like `claude -p --output-format json`.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
let stdin = "";
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
	fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, claudecode: process.env.CLAUDECODE ?? null, caching: process.env.DISABLE_PROMPT_CACHING ?? null }));
	process.stdout.write(JSON.stringify({ is_error: false, result: '{"suggestions": ["add reviewers to the PR"]}', usage: { input_tokens: 3, cache_creation_input_tokens: 500, cache_read_input_tokens: 0, output_tokens: 12 } }));
});
`;

let dir: string;
let workdir: string;
let log: string;
let hostId: string;
const saved = { ...process.env };

beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), "next-prompt-fork-test-")));
	workdir = join(dir, "repo");
	await mkdir(workdir);
	log = join(dir, "claude-call.json");
	await writeFile(join(dir, "claude"), FAKE_CLAUDE);
	await chmod(join(dir, "claude"), 0o755);
	const projects = join(dir, "config", "projects", workdir.replace(/[^a-zA-Z0-9]/g, "-"));
	await mkdir(projects, { recursive: true });
	await writeFile(join(projects, `${SESSION}.jsonl`), "{}\n");
	process.env.CLAUDE_CONFIG_DIR = join(dir, "config");
	process.env.FAKE_CLAUDE_LOG = log;
	process.env.CLAUDECODE = "1";
	hostId = HERE;
});
afterEach(async () => {
	process.env = { ...saved };
	await rm(dir, { recursive: true, force: true });
});

function host() {
	return createFakePluginHost({
		pluginId: "next-prompt-fork",
		settings: { claudePath: join(dir, "claude") },
		sdk: {
			threads: {
				get: async () => makeThreadResponse({ id: T, status: "idle", providerId: "claude-code", environmentId: "env_1" }),
				timeline: async () => ({
					rows: [
						{ kind: "conversation", role: "user", id: "u1", threadId: T, text: "open the PR" },
						{ kind: "conversation", role: "assistant", id: "a1", threadId: T, text: "PR 12 is open. Next: add reviewers." },
					],
					timelinePage: { hasOlderRows: false, olderCursor: null },
				}),
				events: {
					list: async (args) =>
						args.types?.[0] === "thread/identity"
							? [{ id: "e", seq: 3, type: "thread/identity", threadId: T, scope: { kind: "thread" }, createdAt: 0, data: { providerThreadId: SESSION } }]
							: [],
				},
			},
			environments: { get: async () => ({ hostId, path: workdir }) as never },
			system: { config: async () => ({ primaryHostId: HERE }) as never },
		},
	});
}

test("suggest on a Claude Code thread forks its session in the environment's directory and shows the reply", async () => {
	const current = host();
	await plugin(current.bb);
	const result = await current.harness.runCli(["suggest", T, "--json"]);
	const parsed = JSON.parse(result.stdout) as { texts: string[]; source: unknown };
	assert.deepEqual(parsed.texts, ["add reviewers to the PR"]);
	assert.deepEqual(parsed.source, { kind: "fork", ref: { provider: "claude-code", sessionId: SESSION, cwd: workdir, model: null } });

	const call = JSON.parse(await readFile(log, "utf8")) as {
		argv: string[];
		cwd: string;
		stdin: string;
		claudecode: string | null;
		caching: string | null;
	};
	assert.equal(call.cwd, workdir);
	assert.equal(call.argv[call.argv.indexOf("--resume") + 1], SESSION);
	assert.equal(call.argv[call.argv.indexOf("--model") + 1], "claude-haiku-5-5");
	assert.match(call.stdin, /Predict the next message the user will send/);
	assert.equal(call.claudecode, null, "the server's own agent session does not leak into the fork");
	assert.equal(call.caching, "1", "a fork's cache would never be read back");

	const status = (await current.harness.runCli(["status"])).stdout;
	assert.match(status, new RegExp(`\\[fork claude-code ${SESSION}\\]  shown: add reviewers to the PR  \\(\\d+ ms; in 3, cache write 500`));
	assert.equal((await current.harness.runCli(["show", T])).stdout, "add reviewers to the PR");
});

test("a session on another machine is read from the transcript, and status says why", async () => {
	hostId = "host_far";
	const current = host();
	await plugin(current.bb);
	await current.harness.runCli(["suggest", T]);
	const call = JSON.parse(await readFile(log, "utf8")) as { argv: string[] };
	assert.ok(!call.argv.includes("--resume"), "the transcript route starts a fresh session");
	assert.match(call.argv[call.argv.indexOf("--system-prompt") + 1] ?? "", /SUGGESTION MODE/);
	assert.match((await current.harness.runCli(["source", T])).stdout, /^transcript: session lives on host_far/);
	assert.match((await current.harness.runCli(["status"])).stdout, /\[transcript: session lives on host_far, not this server's machine\]/);
});
