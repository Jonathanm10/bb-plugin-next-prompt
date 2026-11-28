import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createLimiter, settleBy } from "../limit.ts";

test("at most two run at once, the rest run in order as slots free", async () => {
	const limiter = createLimiter(2);
	let running = 0;
	let peak = 0;
	const order: number[] = [];
	await Promise.all(
		Array.from({ length: 8 }, async (_, index) => {
			const release = await limiter.acquire(new AbortController().signal);
			order.push(index);
			running++;
			peak = Math.max(peak, running);
			await wait(5);
			running--;
			release();
		}),
	);
	assert.equal(peak, 2);
	assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(limiter.active, 0);
	assert.equal(limiter.waiting, 0);
});

test("an aborted waiter leaves the line, and a double release frees one slot", async () => {
	const limiter = createLimiter(1);
	const first = await limiter.acquire(new AbortController().signal);
	const controller = new AbortController();
	const waiting = limiter.acquire(controller.signal);
	assert.equal(limiter.waiting, 1);
	controller.abort(new Error("thread moved on"));
	await assert.rejects(waiting, /thread moved on/);
	assert.equal(limiter.waiting, 0);
	first();
	first();
	assert.equal(limiter.active, 0);
	await assert.rejects(limiter.acquire(controller.signal), /thread moved on/);
});

test("work that ignores its signal gives up the slot once the grace after the deadline passes", async () => {
	const controller = new AbortController();
	const never = new Promise<string>(() => {});
	const started = performance.now();
	const outcome = settleBy(never, controller.signal, 30);
	controller.abort(new Error("deadline"));
	await assert.rejects(outcome, /deadline/);
	assert.ok(performance.now() - started >= 25, "the grace runs after the abort");
	assert.equal(await settleBy(Promise.resolve("done"), new AbortController().signal, 0), "done");
});
