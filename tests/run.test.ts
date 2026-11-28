import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeEnv, KILL_GRACE_MS, run } from "../backends.ts";

test("an aborted CLI that ignores SIGTERM is killed, and the call settles only once it exited", async () => {
	const dir = await mkdtemp(join(tmpdir(), "next-prompt-run-"));
	try {
		const script = join(dir, "stubborn");
		const pidFile = join(dir, "pid");
		await writeFile(
			script,
			`#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
		);
		await chmod(script, 0o755);
		const controller = new AbortController();
		const call = run(script, [], "", dir, controller.signal);
		let pid = 0;
		for (let attempt = 0; attempt < 200 && !pid; attempt += 1) {
			pid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
			if (!pid) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const aborted = performance.now();
		controller.abort(new Error("deadline"));
		await assert.rejects(call, /deadline/);
		assert.ok(performance.now() - aborted >= KILL_GRACE_MS - 50, "it waited for SIGKILL");
		assert.throws(() => process.kill(pid, 0), "the CLI is gone when the call settles");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("inherited effort and thinking variables do not override the level a Claude call asks for", () => {
	const inherited = { PATH: "/bin", CLAUDE_CODE_EFFORT_LEVEL: "high", MAX_THINKING_TOKENS: "9000", CLAUDE_CODE_DISABLE_THINKING: "1" };
	assert.deepEqual(claudeEnv(inherited, "low"), { PATH: "/bin", CLAUDE_CODE_DISABLE_THINKING: "1" });
	assert.deepEqual(claudeEnv(inherited, "high"), { PATH: "/bin" });
});
