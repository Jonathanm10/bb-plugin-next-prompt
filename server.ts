// Next Prompt backend: after a visible thread goes idle, ask a model for the
// instructions the user is most likely to type next, and hold them for the
// composer in app.tsx. Suggestions are display-only: nothing is written
// to the thread or the agent's context.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
	API_FORMATS,
	DEFAULT_SELECTION,
	FORK_PROMPT,
	completeWithApi,
	completeWithClaude,
	completeWithCodex,
	forkDefault,
	forkWithClaude,
	forkWithCodex,
	type ApiFormat,
	type CompletionRequest,
	type ForkReply,
	type ModelSelection,
	KILL_GRACE_MS,
} from "./backends.ts";
import { SUGGESTION_CHANGED } from "./shared.ts";
import { createLimiter, settleBy } from "./limit.ts";
import { describeSource, resolveSource, type SessionRef, type Source } from "./source.ts";
import { conversationMessages } from "./suggest.ts";
import {
	SYSTEM_PROMPT,
	buildSuggestionPrompt,
	fingerprint,
	isEmptyReply,
	lastAnswer,
	normalizeSuggestions,
	type Message,
} from "./vendor/next-prompt-core.ts";

const suggestionSchema = z.object({
	threadId: z.string(),
	/** Best first, never empty. */
	texts: z.array(z.string()).min(1),
	createdAt: z.string(),
});
export type Suggestion = z.infer<typeof suggestionSchema>;

const modelSelectionSchema = z.object({
	providerId: z.string().min(1).max(200),
	model: z.string().min(1).max(200),
	reasoningLevel: z.string().min(1).max(50),
	serviceTier: z.string().min(1).max(50).optional(),
});

export const rpcContract = defineRpcContract({
	model_get: {
		input: z.object({}),
		output: z.object({ selection: modelSelectionSchema, configured: z.boolean() }),
	},
	model_set: {
		input: modelSelectionSchema,
		output: z.object({ selection: modelSelectionSchema }),
	},
	suggestion_get: {
		input: z.object({ threadId: z.string().min(1).max(200) }),
		output: z.object({ suggestion: suggestionSchema.nullable() }),
	},
	suggestion_dismiss: {
		input: z.object({ threadId: z.string().min(1).max(200) }),
		output: z.object({ dismissed: z.boolean() }),
	},
});


type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];

type Outcome = { threadId: string; source: string; result: string; ms?: number; usage?: string; at: string };
type Generated = { texts?: string[]; reason: string; source?: Source; ms?: number; usage?: string };

const SOURCES = ["session-fork", "transcript"] as const;

/**
 * What the plugin last concluded for a thread's conversation, kept in kv so a
 * reload or restart neither repeats the request nor brings back a dismissed
 * suggestion. The fingerprint covers the prompt, the model route and the
 * transcript; any change to them makes the record stale. A "ready" record with
 * no texts is invalid, so it is dropped and the thread asks again.
 */
const storedSchema = z
	.object({
		fingerprint: z.string(),
		status: z.enum(["ready", "dismissed", "silent"]),
		texts: z.array(z.string()).optional(),
		createdAt: z.string(),
	})
	.refine((record) => record.status !== "ready" || Boolean(record.texts?.length));
type Stored = z.infer<typeof storedSchema>;
type Held = Suggestion & { fingerprint: string };

const MAX_TIMELINE_PAGES = 5;
/** A shorter answer leaves nothing to follow up on. */
const MIN_ANSWER_CHARS = 20;
/** Suggestion requests running at once; the rest wait in order. */
const MAX_CONCURRENT_REQUESTS = 2;
/**
 * How long after its deadline a request may hold its slot while it stops: a
 * CLI gets SIGKILL after KILL_GRACE_MS, a worker thread a stop call with the
 * same deadline. Work still running after that loses its slot.
 */
const SLOT_GRACE_MS = KILL_GRACE_MS + 1_000;
const MODEL_SELECTION_KEY = "model-selection";
const STORED_PREFIX = "suggestion:";
/** A child in any of these is queued, starting or running, so its parent is not done. */
const CHILD_WORKING_STATUSES = ["pending", "starting", "active"] as const;
/** Records of threads deleted while the plugin was not loaded are dropped after this. */
const STORED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Least to most permissive; a worker gets the first one its provider supports. */
const WORKER_PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;

type ThreadEventTarget = {
	visibility?: string;
	originPluginId?: string | null;
	parentThreadId?: string | null;
};

export default async function plugin(bb: BbPluginApi) {
	const settings = bb.settings.define({
		enabled: {
			type: "boolean",
			label: "Suggest the next prompt automatically",
			description: "After each finished turn in a visible thread, generate up to three suggestions.",
			default: true,
		},
		source: {
			type: "select",
			label: "Predict from",
			description:
				"session-fork: a throwaway fork of the thread's own Claude Code or Codex session, so the model sees everything the agent saw. Falls back to transcript for other providers and for sessions on another machine. transcript: the recent user and assistant text bb stores.",
			options: [...SOURCES],
			default: "session-fork",
		},
		display: {
			type: "select",
			label: "Show suggestions as",
			description: "cards: numbered cards above the composer. ghost: the best one as grey text inside the empty composer. both: cards and grey text.",
			options: ["cards", "ghost", "both"],
			default: "ghost",
		},
		cardClick: {
			type: "select",
			label: "Clicking a card",
			description: "insert: puts the text in the draft for you to edit or send. send: sends it at once.",
			options: ["insert", "send"],
			default: "insert",
		},
		prefillBest: {
			type: "boolean",
			label: "Put the best suggestion in the draft",
			description: "With display set to both: the best suggestion goes into the empty composer as real text, not grey text. The cards stay, and picking another replaces it. Nothing is sent.",
			default: false,
		},
		apiFormat: {
			type: "select",
			label: "HTTP API override",
			description:
				"off uses the model chosen under Suggestion model. anthropic or openai sends every request to the API set below instead.",
			options: [...API_FORMATS],
			default: "off",
		},
		apiBaseUrl: {
			type: "string",
			label: "API base URL",
			description:
				"anthropic: the host, /v1/messages is appended (empty = https://api.anthropic.com). openai: the /v1 root, /chat/completions is appended.",
			default: "",
		},
		apiModel: { type: "string", label: "API model", default: "" },
		apiKey: {
			type: "string",
			label: "API key",
			description: "Sent as x-api-key (anthropic) or a Bearer token (openai).",
			secret: true,
		},
		claudePath: { type: "string", label: "claude executable", default: "claude" },
		codexPath: { type: "string", label: "codex executable", default: "codex" },
		timeoutSeconds: {
			type: "number",
			label: "Timeout (seconds)",
			description: "Per request. Worker threads for providers other than Claude Code and Codex need the most.",
			default: 60,
			experimental_schema: z.number().int().min(5).max(300),
		},
		maxContextChars: {
			type: "number",
			label: "Transcript budget (characters)",
			description: "Recent user and assistant text sent with each request. Tool calls and output are never sent.",
			default: 10_000,
			experimental_schema: z.number().int().min(1_000).max(100_000),
		},
	});
	let values = await settings.get();
	settings.onChange((next) => {
		values = next;
	});

	const storedSelection = modelSelectionSchema.safeParse(await bb.storage.kv.get(MODEL_SELECTION_KEY));
	let selection: ModelSelection | null = storedSelection.success ? storedSelection.data : null;

	const forking = () => values.source === "session-fork" && (values.apiFormat as ApiFormat) === "off";

	const forkSelection = (ref: SessionRef): ModelSelection =>
		selection?.providerId === ref.provider ? selection : forkDefault(ref);

	/** What answers a transcript request. */
	const describeTranscriptRoute = (): string => {
		const format = values.apiFormat as ApiFormat;
		if (format !== "off") return `${format} API ${values.apiModel || "(no model)"} at ${values.apiBaseUrl || "default URL"}`;
		const active = selection ?? DEFAULT_SELECTION;
		const via = active.providerId === "claude-code" ? "claude -p" : active.providerId === "codex" ? "codex exec" : "hidden worker thread";
		return `${active.providerId}/${active.model} @ ${active.reasoningLevel} via ${via}${selection ? "" : " (default)"}`;
	};

	/** One line naming what answers the next request, for status output. */
	const describeRoute = (): string => {
		if (!forking()) return describeTranscriptRoute();
		const fork = (provider: SessionRef["provider"], fallback: string) =>
			selection?.providerId === provider ? `${provider}: ${selection.model} @ ${selection.reasoningLevel}` : `${provider}: ${fallback}`;
		return `session fork (${fork("claude-code", "claude-haiku-5-5 @ low")}; ${fork("codex", "the session's model @ low")}), else transcript via ${describeTranscriptRoute()}`;
	};

	const sourceFor = (threadId: string, signal?: AbortSignal): Promise<Source> => {
		if (values.source === "transcript") return Promise.resolve({ kind: "transcript", reason: "source setting is transcript" });
		if ((values.apiFormat as ApiFormat) !== "off") return Promise.resolve({ kind: "transcript", reason: "HTTP API override is on" });
		return resolveSource(bb.sdk, threadId, undefined, signal);
	};

	/** Hidden worker thread on any bb provider, archived and stopped after each attempt. */
	const completeWithWorker = async (
		sourceThreadId: string,
		execution: ModelSelection,
		request: CompletionRequest,
	): Promise<string> => {
		const source = await bb.sdk.threads.get({ threadId: sourceThreadId, signal: request.signal });
		const options = await bb.sdk.system.executionOptions({ signal: request.signal });
		const supported: readonly string[] =
			options.providers.find((provider) => provider.id === execution.providerId)?.capabilities.permissionModes ?? [];
		const permissionMode = WORKER_PERMISSION_MODES.find((mode) => supported.includes(mode)) ?? "accept-edits";
		const worker = await bb.sdk.threads.spawn({
			projectId: source.projectId,
			environment: source.environmentId
				? { type: "reuse", environmentId: source.environmentId }
				: { type: "project-default" },
			providerId: execution.providerId,
			model: execution.model,
			reasoningLevel: execution.reasoningLevel as SpawnArgs["reasoningLevel"],
			...(execution.serviceTier ? { serviceTier: execution.serviceTier as SpawnArgs["serviceTier"] } : {}),
			permissionMode,
			title: "Next prompt worker",
			visibility: "hidden",
			prompt: `${request.system}\n\nDo not use tools. Reply with the JSON only, with no text around it.\n\n---\n\n${request.prompt}`,
		});
		try {
			// Rejects as soon as the worker enters error, so a failed start does not run out the timeout.
			await bb.sdk.threads.wait({
				threadId: worker.id,
				status: "idle",
				timeoutMs: values.timeoutSeconds * 1000,
				signal: request.signal,
			});
			return (await bb.sdk.threads.output({ threadId: worker.id, signal: request.signal })).output ?? "";
		} catch (error) {
			// A cancelled or timed-out worker may still be running. Stop it and wait
			// until bb reports it idle, within the grace, before its slot passes on.
			const grace = AbortSignal.timeout(KILL_GRACE_MS);
			await bb.sdk.threads
				.stop({ threadId: worker.id, signal: grace })
				.catch(() => {})
				.then(() => bb.sdk.threads.wait({ threadId: worker.id, status: "idle", timeoutMs: KILL_GRACE_MS, signal: grace }))
				.catch(() => {});
			throw error;
		} finally {
			// Runs after a timeout too, so it gets its own deadline. Not awaited:
			// the worker is done or stopping, and the request slot covers the model only.
			const cleanup = AbortSignal.timeout(KILL_GRACE_MS);
			void bb.sdk.threads
				.archive({ threadId: worker.id, signal: cleanup })
				.catch(() => {})
				.then(() => bb.sdk.threads.stop({ threadId: worker.id, signal: cleanup }))
				.catch(() => {});
		}
	};

	const complete = async (threadId: string, source: Source, request: CompletionRequest): Promise<ForkReply> => {
		if (source.kind === "fork") {
			const { ref } = source;
			const active = forkSelection(ref);
			return ref.provider === "claude-code"
				? forkWithClaude(values.claudePath.trim() || "claude", ref, active, request.signal)
				: forkWithCodex(values.codexPath.trim() || "codex", ref, active, request.signal);
		}
		return { text: await completeTranscript(threadId, request) };
	};

	const completeTranscript = (threadId: string, request: CompletionRequest): Promise<string> => {
		const format = values.apiFormat as ApiFormat;
		if (format !== "off") {
			return completeWithApi(
				{ format, baseUrl: values.apiBaseUrl.trim(), apiKey: values.apiKey, model: values.apiModel.trim() },
				request,
			);
		}
		const active = selection ?? DEFAULT_SELECTION;
		if (active.providerId === "claude-code") return completeWithClaude(values.claudePath.trim() || "claude", active, request);
		if (active.providerId === "codex") return completeWithCodex(values.codexPath.trim() || "codex", active, request);
		return completeWithWorker(threadId, active, request);
	};

	const suggestions = new Map<string, Held>();
	const inFlight = new Map<string, AbortController>();
	/** Threads whose stored record this load has already checked against the conversation. */
	const restored = new Set<string>();
	/** One restore check per thread, shared by every client asking at once. */
	const restoring = new Map<string, Promise<Held | null>>();
	/** Bumped when a thread moves on, so work begun before that discards its result. */
	const epochs = new Map<string, number>();
	const epoch = (threadId: string) => epochs.get(threadId) ?? 0;
	const outcomes: Outcome[] = [];
	let disposed = false;

	// Covers what decides the reply, not normalizeSuggestions' checks: looser
	// checks in a later release leave "silent" records until the thread moves on.
	const requestPrint = (prompt: string) => fingerprint(forking() ? FORK_PROMPT : SYSTEM_PROMPT, describeRoute(), prompt);

	const readStored = async (threadId: string): Promise<Stored | undefined> => {
		const key = `${STORED_PREFIX}${threadId}`;
		const raw = await bb.storage.kv.get(key);
		if (raw === undefined) return undefined;
		const parsed = storedSchema.safeParse(raw);
		if (parsed.success) return parsed.data;
		await bb.storage.kv.delete(key);
		return undefined;
	};
	const writeStored = (threadId: string, record: Omit<Stored, "createdAt"> & { createdAt?: string }) =>
		bb.storage.kv.set(`${STORED_PREFIX}${threadId}`, { createdAt: new Date().toISOString(), ...record });
	const forgetStored = (threadId: string) => bb.storage.kv.delete(`${STORED_PREFIX}${threadId}`).catch(() => {});

	const toSuggestion = (held: Held): Suggestion => ({ threadId: held.threadId, texts: held.texts, createdAt: held.createdAt });

	const publish = (threadId: string) => {
		if (disposed) return;
		try {
			bb.realtime.publish(SUGGESTION_CHANGED, { threadId });
		} catch {
			// The host can invalidate handles while a request unwinds during dispose.
		}
	};

	const record = (threadId: string, generated: Generated | string) => {
		const { source, ms, usage } = typeof generated === "string" ? {} : generated;
		const outcome: Outcome = {
			threadId,
			source: source ? describeSource(source) : "-",
			result: typeof generated === "string" ? generated : outcomeOf(generated),
			...(ms === undefined ? {} : { ms }),
			...(usage === undefined ? {} : { usage }),
			at: new Date().toISOString(),
		};
		outcomes.push(outcome);
		if (outcomes.length > 20) outcomes.shift();
		if (!disposed) bb.log.info(`${threadId}: [${outcome.source}] ${outcome.result}${ms === undefined ? "" : ` (${ms} ms)`}`);
	};

	const clear = (threadId: string) => {
		inFlight.get(threadId)?.abort();
		inFlight.delete(threadId);
		epochs.set(threadId, epoch(threadId) + 1);
		restored.add(threadId);
		void forgetStored(threadId);
		if (suggestions.delete(threadId)) publish(threadId);
	};

	const readConversation = async (
		threadId: string,
		signal?: AbortSignal,
	): Promise<{ messages: Message[]; prompt: string | undefined }> => {
		const pages: unknown[][] = [];
		const build = () => {
			const messages = conversationMessages(pages.flat(), threadId);
			return { messages, prompt: buildSuggestionPrompt(messages, values.maxContextChars) };
		};
		let before: { id: string; seq: number } | undefined;
		for (let page = 0; page < MAX_TIMELINE_PAGES; page += 1) {
			const response = await bb.sdk.threads.timeline({
				threadId,
				includeNestedRows: "true",
				...(before ? { beforeAnchorId: before.id, beforeAnchorSeq: String(before.seq) } : {}),
				signal,
			});
			pages.unshift(response.rows);
			const { prompt } = build();
			if (prompt && prompt.length >= values.maxContextChars) break;
			const cursor = response.timelinePage.olderCursor;
			if (!response.timelinePage.hasOlderRows || cursor === null) break;
			before = { id: cursor.anchorId, seq: cursor.anchorSeq };
		}
		return build();
	};

	/**
	 * Generate and store suggestions; resolves to the stored texts or a reason
	 * none were stored. An `automatic` run, as opposed to one the user asked for,
	 * takes a stored record for the same conversation instead of a new request,
	 * and asks nothing after a short answer.
	 */
	// Each request resends a whole session: when many threads go idle together,
	// two run and the rest wait their turn.
	const requests = createLimiter(MAX_CONCURRENT_REQUESTS);

	const generate = async (
		threadId: string,
		options: { automatic: boolean; signal?: AbortSignal },
	): Promise<Generated> => {
		inFlight.get(threadId)?.abort();
		const controller = new AbortController();
		inFlight.set(threadId, controller);
		const outerSignal = options.signal;
		const cancelled = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal;
		// Restarted once a request slot is free: time spent waiting is not the request's.
		const deadline = () => AbortSignal.any([cancelled, AbortSignal.timeout(values.timeoutSeconds * 1000)]);
		let signal = deadline();
		let release: (() => void) | undefined;
		let source: Source | undefined;
		const started = performance.now();
		const elapsed = () => ({ ms: Math.round(performance.now() - started) });
		try {
			const { messages, prompt } = await readConversation(threadId, signal);
			if (!prompt) return { reason: "no completed exchange" };
			if (options.automatic && lastAnswer(messages).length < MIN_ANSWER_CHARS) return { reason: "skipped: short answer" };
			let hash = requestPrint(prompt);
			restored.add(threadId);
			const stored = options.automatic ? await readStored(threadId) : undefined;
			if (inFlight.get(threadId) !== controller) return { reason: "superseded" };
			if (stored?.fingerprint === hash) {
				if (stored.status !== "ready" || !stored.texts) return { reason: `unchanged: ${stored.status} earlier` };
				suggestions.set(threadId, { threadId, texts: stored.texts, createdAt: stored.createdAt, fingerprint: hash });
				publish(threadId);
				return { texts: stored.texts, reason: "shown" };
			}
			// Outside the slot: a slow lookup runs no model.
			let route = describeRoute();
			source = await sourceFor(threadId, signal);
			release = await requests.acquire(cancelled);
			signal = deadline();
			// The routing settings can change during the lookup or the wait: look
			// again until they hold still, so the source, the fingerprint and the
			// model all follow one route.
			while (describeRoute() !== route) {
				route = describeRoute();
				source = await sourceFor(threadId, signal);
			}
			// Same tick as complete() below, which reads the settings when called.
			hash = requestPrint(prompt);
			const work = complete(threadId, source, { system: SYSTEM_PROMPT, prompt, signal });
			// The slot covers the model call only, and passes on once that has stopped,
			// or a grace after the deadline if it never does.
			const slot = release;
			release = undefined;
			void settleBy(work, signal, SLOT_GRACE_MS).catch(() => {}).finally(slot);
			const reply = await settleBy(work, signal, 0);
			const run = { source, ...elapsed(), ...(reply.usage ? { usage: reply.usage } : {}) };
			if (inFlight.get(threadId) !== controller) return { ...run, reason: "superseded" };
			const raw = reply.text;
			const texts = normalizeSuggestions(raw);
			if (texts.length === 0) {
				await writeStored(threadId, { fingerprint: hash, status: "silent" });
				return {
					...run,
					reason: isEmptyReply(raw) ? "none: the model had nothing to suggest" : `filtered: ${JSON.stringify(raw.trim().slice(0, 120))}`,
				};
			}
			// One timestamp: the app tells a restored suggestion from a new one by it.
			const createdAt = new Date().toISOString();
			const held: Held = { threadId, texts, createdAt, fingerprint: hash };
			await writeStored(threadId, { fingerprint: hash, status: "ready", texts, createdAt });
			if (inFlight.get(threadId) !== controller) return { ...run, reason: "superseded" };
			suggestions.set(threadId, held);
			publish(threadId);
			return { ...run, texts, reason: "shown" };
		} catch (error) {
			const run = { ...(source ? { source } : {}), ...elapsed() };
			if (controller.signal.aborted || outerSignal?.aborted) return { ...run, reason: "cancelled" };
			if (signal.aborted) return { ...run, reason: "timed out" };
			return { ...run, reason: `failed: ${error instanceof Error ? error.message : String(error)}` };
		} finally {
			release?.();
			if (inFlight.get(threadId) === controller) inFlight.delete(threadId);
		}
	};

	const outcomeOf = ({ texts, reason }: Generated) => (texts ? `shown: ${texts.join(" | ")}` : reason);

	// Child threads are driven by their parent agent, so a suggestion there
	// would cost a request nobody reads.
	const isTarget = (thread: ThreadEventTarget) =>
		thread.visibility !== "hidden" && !thread.parentThreadId && thread.originPluginId !== bb.pluginId;

	/**
	 * The thread's suggestions. After a reload the first call checks the stored
	 * record against the current conversation and shows it only when the
	 * fingerprint still matches.
	 */
	const current = (threadId: string): Promise<Held | null> => {
		const held = suggestions.get(threadId);
		if (held || restored.has(threadId)) return Promise.resolve(held ?? null);
		let pending = restoring.get(threadId);
		if (!pending) {
			pending = restore(threadId).finally(() => restoring.delete(threadId));
			restoring.set(threadId, pending);
		}
		return pending;
	};

	/** A failed check is not marked done, so the next read tries again. */
	const restore = async (threadId: string): Promise<Held | null> => {
		const start = epoch(threadId);
		const stored = await readStored(threadId);
		if (stored?.status !== "ready" || !stored.texts) {
			restored.add(threadId);
			return null;
		}
		const thread = await bb.sdk.threads.get({ threadId });
		const prompt = thread.status === "idle" ? (await readConversation(threadId)).prompt : undefined;
		// The thread moved on during the check; clear() has dropped the record.
		if (epoch(threadId) !== start) return suggestions.get(threadId) ?? null;
		restored.add(threadId);
		if (!prompt || requestPrint(prompt) !== stored.fingerprint) {
			await forgetStored(threadId);
			return null;
		}
		if (suggestions.has(threadId) || inFlight.has(threadId)) return suggestions.get(threadId) ?? null;
		const restoredHeld: Held = { threadId, texts: stored.texts, createdAt: stored.createdAt, fingerprint: stored.fingerprint };
		suggestions.set(threadId, restoredHeld);
		return restoredHeld;
	};

	bb.events.on("thread.idle", async ({ thread }) => {
		if (!values.enabled || !isTarget(thread)) return;
		if (thread.queuedMessageCount > 0) {
			record(thread.id, "skipped: queued messages");
			return;
		}
		// A parent with children at work usually runs again when they report back.
		const start = epoch(thread.id);
		const counts = await Promise.all(
			CHILD_WORKING_STATUSES.map((status) =>
				bb.sdk.threads.count({ parentThreadId: thread.id, status }).catch(() => ({ total: 0 })),
			),
		);
		if (epoch(thread.id) !== start) return;
		if (counts.some((count) => count.total > 0)) {
			record(thread.id, "skipped: child threads running");
			return;
		}
		void generate(thread.id, { automatic: true }).then((result) => record(thread.id, result));
	});
	bb.events.on("thread.active", ({ thread }) => clear(thread.id));
	bb.events.on("thread.failed", ({ thread }) => clear(thread.id));
	bb.events.on("thread.archived", ({ thread }) => clear(thread.id));
	bb.events.on("thread.deleted", ({ thread }) => clear(thread.id));

	bb.rpc.register(rpcContract, {
		model_get: () => ({ selection: selection ?? DEFAULT_SELECTION, configured: selection !== null }),
		model_set: async (next) => {
			await bb.storage.kv.set(MODEL_SELECTION_KEY, next);
			selection = next;
			return { selection: next };
		},
		suggestion_get: async ({ threadId }) => {
			const held = await current(threadId);
			return { suggestion: held ? toSuggestion(held) : null };
		},
		suggestion_dismiss: async ({ threadId }) => {
			const held = suggestions.get(threadId);
			if (!held) return { dismissed: false };
			suggestions.delete(threadId);
			publish(threadId);
			await writeStored(threadId, { fingerprint: held.fingerprint, status: "dismissed" });
			return { dismissed: true };
		},
	});

	const usage = [
		"Usage:",
		"  bb next-prompt-fork show [thread-id] [--json]      Print the current suggestions, best first",
		"  bb next-prompt-fork suggest [thread-id] [--json]   Generate suggestions now",
		"  bb next-prompt-fork context [thread-id]            Print the transcript a request would send",
		"  bb next-prompt-fork source [thread-id]             Print whether a request forks the session, and why not",
		"  bb next-prompt-fork status [--json]                Show the model route and recent outcomes",
		"  bb next-prompt-fork model [<provider>/<model>[@<reasoning>] | reset]",
		"                                                Show, set, or clear the suggestion model",
	].join("\n");
	bb.cli.register({
		name: "next-prompt-fork",
		summary: "Show or generate next-prompt suggestions for BB threads",
		commands: [
			{ name: "show", summary: "Print a thread's current suggestions", usage: "bb next-prompt-fork show [thread-id] [--json]" },
			{ name: "suggest", summary: "Generate suggestions for an idle thread now", usage: "bb next-prompt-fork suggest [thread-id] [--json]" },
			{ name: "context", summary: "Print the transcript a suggestion request would send", usage: "bb next-prompt-fork context [thread-id]" },
			{ name: "source", summary: "Print whether a request forks the thread's session, and why not", usage: "bb next-prompt-fork source [thread-id]" },
			{ name: "status", summary: "Show the model route and recent outcomes", usage: "bb next-prompt-fork status [--json]" },
			{
				name: "model",
				summary: "Show, set, or clear the suggestion model (same as the settings picker)",
				usage: "bb next-prompt-fork model [<provider>/<model>[@<reasoning>] | reset]",
			},
		],
		async run(argv, context) {
			const json = argv.includes("--json");
			const [command, ...args] = argv.filter((arg) => arg !== "--json");
			const threadId = args[0] ?? context.threadId;
			const needThread = { exitCode: 1, stderr: "Pass a thread id, or run this inside a bb thread." };
			switch (command) {
				case undefined:
				case "help":
				case "--help":
					return { exitCode: 0, stdout: usage };
				case "show": {
					if (!threadId) return needThread;
					const held = await current(threadId);
					const suggestion = held ? toSuggestion(held) : null;
					if (json) return { exitCode: 0, stdout: JSON.stringify(suggestion) };
					return suggestion
						? { exitCode: 0, stdout: suggestion.texts.join("\n") }
						: { exitCode: 1, stderr: `No suggestion for ${threadId}.` };
				}
				case "suggest": {
					if (!threadId) return needThread;
					const thread = await bb.sdk.threads.get({ threadId, signal: context.signal });
					if (thread.status !== "idle") return { exitCode: 1, stderr: `Thread ${threadId} is ${thread.status}; wait until it is idle.` };
					const result = await generate(threadId, { automatic: false, signal: context.signal });
					record(threadId, result);
					if (json) return { exitCode: result.texts ? 0 : 1, stdout: JSON.stringify(result) };
					return result.texts
						? { exitCode: 0, stdout: result.texts.join("\n") }
						: { exitCode: 1, stderr: `No suggestion (${result.reason}).` };
				}
				case "context": {
					if (!threadId) return needThread;
					const { prompt } = await readConversation(threadId, context.signal);
					return prompt
						? { exitCode: 0, stdout: prompt }
						: { exitCode: 1, stderr: "The thread has no completed exchange yet." };
				}
				case "source": {
					if (!threadId) return needThread;
					const source = await sourceFor(threadId, context.signal);
					if (json) return { exitCode: 0, stdout: JSON.stringify(source) };
					return { exitCode: 0, stdout: source.kind === "fork" ? `${describeSource(source)} in ${source.ref.cwd}` : describeSource(source) };
				}
				case "model": {
					const spec = args[0];
					if (spec === "reset") {
						await bb.storage.kv.delete(MODEL_SELECTION_KEY);
						selection = null;
					} else if (spec !== undefined) {
						const match = /^([^/@\s]+)\/([^@\s]+)(?:@(\S+))?$/.exec(spec);
						if (!match) return { exitCode: 1, stderr: "Expected <provider>/<model>[@<reasoning>], e.g. claude-code/claude-haiku-4-5-20251001@low." };
						const next = modelSelectionSchema.parse({ providerId: match[1], model: match[2], reasoningLevel: match[3] ?? "low" });
						await bb.storage.kv.set(MODEL_SELECTION_KEY, next);
						selection = next;
					}
					return { exitCode: 0, stdout: describeRoute() };
				}
				case "status": {
					const status = {
						enabled: values.enabled,
						source: values.source,
						display: values.display,
						model: describeRoute(),
						inFlight: [...inFlight.keys()],
						waiting: requests.waiting,
						recent: outcomes.slice(-10),
					};
					if (json) return { exitCode: 0, stdout: JSON.stringify(status) };
					const lines = [
						`enabled: ${status.enabled}`,
						`source: ${status.source}`,
						`display: ${status.display}`,
						`model: ${status.model}`,
						`in flight: ${status.inFlight.length}${status.waiting ? ` (${status.waiting} waiting for a request slot)` : ""}`,
						"recent:",
						...(status.recent.length === 0
							? ["  (none)"]
							: status.recent.map(
									(outcome) =>
										`  ${outcome.at}  ${outcome.threadId}  [${outcome.source}]  ${outcome.result}${outcome.ms === undefined ? "" : `  (${outcome.ms} ms${outcome.usage ? `; ${outcome.usage}` : ""})`}`,
								)),
					];
					return { exitCode: 0, stdout: lines.join("\n") };
				}
			}
			return { exitCode: 1, stderr: usage };
		},
	});

	void (async () => {
		const cutoff = Date.now() - STORED_MAX_AGE_MS;
		for (const key of await bb.storage.kv.list(STORED_PREFIX)) {
			const parsed = storedSchema.safeParse(await bb.storage.kv.get(key));
			if (!parsed.success || Date.parse(parsed.data.createdAt) < cutoff) await bb.storage.kv.delete(key);
		}
	})().catch((error: unknown) => {
		if (!disposed) bb.log.warn(`pruning stored suggestions failed: ${error instanceof Error ? error.message : String(error)}`);
	});

	bb.onDispose(() => {
		disposed = true;
		for (const controller of inFlight.values()) controller.abort();
		inFlight.clear();
		suggestions.clear();
	});

	bb.log.info("loaded");
}
