// Caps how many suggestion requests run at once. Each request resends a whole
// session, so threads going idle together would otherwise start one CLI each.

export type Release = () => void;

export interface Limiter {
	/** Resolves with a release once a slot is free; rejects with the signal's reason if it aborts first. */
	acquire(signal: AbortSignal): Promise<Release>;
	readonly active: number;
	readonly waiting: number;
}

export function createLimiter(limit: number): Limiter {
	let active = 0;
	const queue: Array<() => void> = [];
	const releaser = (): Release => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = queue.shift();
			// The slot passes straight to the next in line, so active stays the same.
			if (next) next();
			else active--;
		};
	};
	return {
		get active() {
			return active;
		},
		get waiting() {
			return queue.length;
		},
		acquire(signal) {
			if (signal.aborted) return Promise.reject(signal.reason);
			if (active < limit) {
				active++;
				return Promise.resolve(releaser());
			}
			return new Promise((resolve, reject) => {
				const grant = () => {
					signal.removeEventListener("abort", cancel);
					resolve(releaser());
				};
				const cancel = () => {
					const index = queue.indexOf(grant);
					if (index !== -1) queue.splice(index, 1);
					reject(signal.reason);
				};
				queue.push(grant);
				signal.addEventListener("abort", cancel, { once: true });
			});
		},
	};
}

/**
 * Settles as `work` does, or rejects with the signal's reason once `graceMs`
 * have passed since it aborted, so work that ignores its signal cannot hold a
 * slot past its deadline. Abandoned work runs on, unobserved.
 */
export function settleBy<T>(work: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
	return new Promise((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;
		const expire = () => {
			timer = setTimeout(() => reject(signal.reason), graceMs);
		};
		if (signal.aborted) expire();
		else signal.addEventListener("abort", expire, { once: true });
		work.then(resolve, reject).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener("abort", expire);
		});
	});
}
