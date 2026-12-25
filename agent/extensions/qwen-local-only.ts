/**
 * qwen-local-only: a session or direct CLI choosing Qwen stays on the verified local Ollama runtime.
 *
 * Radar basis: #30 local coding models and #19 small language models — Qwen is the local route;
 * #40 blanket frontier model usage (Caution) is the escape this gate stops. The incident it pins:
 * `--model qwen3.8:27b` (or `/model` picking it later) while only OpenRouter or another external
 * provider resolves must never become a paid request. The gate fails closed before any provider
 * request for a Qwen id (bare, prefixed, aliased, retried), accepts only provider `ollama` with a
 * verified loopback baseUrl and no proxy/userinfo/redirect, and when the local model is offline or
 * missing writes a durable deferred job and reports it visibly instead of falling back to cloud.
 * Self-learn learner sessions (`PI_SELF_LEARN=1`) are pinned to the explicit
 * `deepseek/deepseek-flash` route at `thinking: "low"` in every space; local Qwen is never
 * auto-selected for a learner. Qwen itself stays a manual local-only option (no cloud Qwen).
 *
 * Layered like boss-oauth-only because a hook that throws is only logged: `input` handles the
 * prompt without a run, `before_agent_start` aborts a run that starts anyway, cache warming is
 * refused, `context` aborts the last check before dispatch, and `before_provider_request` refuses a
 * payload that still names Qwen. A deliberate `/model` switch away from Qwen in this process ends
 * the launch question for that session, exactly as a person expects.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	LEARNER_MODEL_ID,
	LEARNER_PROVIDER,
	LEARNER_THINKING_LEVEL,
	STATUS_KEY,
	branchLength,
	deferLocalQwenJob,
	deferredNotice,
	deliberateSelections,
	factsFromContext,
	isQwenModelId,
	learnerSession,
	probeLocalModel,
	qwenBlockReason,
	readArgv,
	selectionAfterBoundary,
	sessionIdOf,
} from "./lib/local-qwen-pin.ts";

function forgetSession(ctx: any): void {
	deliberateSelections().delete(sessionIdOf(ctx) as string);
}

export default function qwenLocalOnly(pi: ExtensionAPI) {
	const launch = readArgv(process.argv);
	const learner = learnerSession(process.env);
	let requestedModel: string | undefined = launch.model;
	const requestedProvider = launch.provider;
	let transcriptBoundary: number | undefined;
	let pinning = false;

	/** Learners run on explicit deepseek/deepseek-flash at thinking low; never auto-select local Qwen. */
	const ensureLearnerModel = async (ctx: any): Promise<void> => {
		if (!learner || pinning) return;
		pinning = true;
		try {
			const registry = ctx?.modelRegistry;
			let target: any;
			try {
				if (typeof registry?.find === "function") target = registry.find(LEARNER_PROVIDER, LEARNER_MODEL_ID);
			} catch {
				target = undefined;
			}
			const current = ctx?.model;
			if (
				target &&
				(current?.provider !== LEARNER_PROVIDER || current?.id !== LEARNER_MODEL_ID) &&
				typeof pi.setModel === "function"
			) {
				try {
					await pi.setModel(target);
				} catch {
					// The session keeps its configured default; no local Qwen is selected.
				}
			}
			if (typeof pi.setThinkingLevel === "function" && ctx?.thinkingLevel !== LEARNER_THINKING_LEVEL) {
				try {
					await pi.setThinkingLevel(LEARNER_THINKING_LEVEL);
				} catch {
					// A surface without a thinking-level setter keeps its default.
				}
			}
		} finally {
			pinning = false;
		}
	};

	const applyTranscriptSelection = (ctx: any): void => {
		const selection = selectionAfterBoundary(ctx, transcriptBoundary);
		if (!selection) return;
		if (!isQwenModelId(selection.modelId)) {
			requestedModel = undefined;
			const id = sessionIdOf(ctx);
			if (id) deliberateSelections().add(id);
		} else {
			forgetSession(ctx);
		}
	};

	const verdict = (ctx: any, overrideModelId?: string): string | undefined => {
		applyTranscriptSelection(ctx);
		const facts = factsFromContext(ctx, requestedModel, requestedProvider);
		if (overrideModelId && facts.model) facts.model = { ...facts.model, id: overrideModelId };
		return qwenBlockReason(facts);
	};

	const report = (ctx: any, message: string): void => {
		try {
			ctx.ui.notify(message, "error");
		} catch {
			// A gate that breaks the session is worse than the message it lost.
		}
		try {
			ctx.ui.setStatus(STATUS_KEY, "Qwen blocked — local Ollama only");
		} catch {
			// Status is a courtesy; the handlers are the gate.
		}
	};

	const clear = (ctx: any): void => {
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Nothing to clear on a surface without a status line.
		}
	};

	pi.on("session_start", async (event: any, ctx: any) => {
		transcriptBoundary = branchLength(ctx);
		if (learner) await ensureLearnerModel(ctx);
		if (event?.reason === "reload") {
			const id = sessionIdOf(ctx);
			if (id && deliberateSelections().has(id)) requestedModel = undefined;
		}
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	pi.on("model_select", async (event: any, ctx: any) => {
		if (learner) await ensureLearnerModel(ctx);
		const selected = event?.model?.id;
		const id = sessionIdOf(ctx);
		if (!isQwenModelId(selected)) {
			requestedModel = undefined;
			if (id && typeof selected === "string" && selected) deliberateSelections().add(id);
		} else {
			forgetSession(ctx);
		}
		const message = verdict(ctx);
		if (message) report(ctx, message);
		else clear(ctx);
	});

	pi.on("session_shutdown", async (event: any, ctx: any) => {
		if (event?.reason === "reload") return;
		forgetSession(ctx);
	});

	// No run starts when the Qwen selection or its loopback endpoint is invalid. A valid Qwen
	// selection also probes the local runtime; offline or missing model defers the prompt locally
	// with a visible notice and never falls back to an external provider.
	pi.on("input", async (event: any, ctx: any) => {
		if (learner) await ensureLearnerModel(ctx);
		const message = verdict(ctx);
		if (message) {
			report(ctx, message);
			return { action: "handled" };
		}
		const modelId = typeof ctx?.model?.id === "string" ? ctx.model.id : "";
		if (!isQwenModelId(modelId)) return { action: "continue" };
		const facts = factsFromContext(ctx, requestedModel, requestedProvider);
		const endpoint =
			typeof facts.model?.baseUrl === "string" && facts.model.baseUrl !== ""
				? facts.model.baseUrl
				: (facts.providerBaseUrl ?? "");
		const probe = await probeLocalModel(endpoint, modelId, { env: process.env });
		if (probe.ok) return { action: "continue" };
		const queued = deferLocalQwenJob({
			kind: "model-request",
			model: modelId,
			endpoint,
			reason: probe.reason ?? "offline",
			prompt: typeof event?.text === "string" ? event.text : "",
			cwd: typeof ctx?.cwd === "string" ? ctx.cwd : "",
		});
		const notice = deferredNotice(queued.path, probe.reason ?? "offline");
		notifyVisible(ctx, notice);
		reportStatus(ctx);
		return { action: "handled" };
	});

	pi.on("before_agent_start", async (_event: unknown, ctx: any) => {
		const message = verdict(ctx);
		if (!message) return;
		report(ctx, message);
		if (ctx && typeof ctx.abort === "function") ctx.abort();
	});

	pi.on("cache_warming_decision", async (_event: unknown, ctx: any) => {
		return verdict(ctx) ? { action: "stop" } : undefined;
	});

	// Last check before the payload is dispatched, and a check on the payload's own model name.
	pi.on("before_provider_request", async (event: any, ctx: any) => {
		const payloadModel =
			event?.payload && typeof event.payload === "object" && typeof event.payload.model === "string"
				? event.payload.model
				: undefined;
		const message = verdict(ctx, payloadModel);
		if (!message) return;
		report(ctx, message);
		if (ctx && typeof ctx.abort === "function") ctx.abort();
	});

	pi.on("context", async (_event: unknown, ctx: any) => {
		if (!verdict(ctx)) return;
		if (ctx && typeof ctx.abort === "function") ctx.abort();
	});
}

function notifyVisible(ctx: any, message: string): void {
	try {
		ctx.ui.notify(message, "warning");
	} catch {
		// The notice is visible where the UI accepts it; the queue file is the durable record.
	}
}

function reportStatus(ctx: any): void {
	try {
		ctx.ui.setStatus(STATUS_KEY, "Qwen deferred — local model offline (no cloud fallback)");
	} catch {
		// Status is a courtesy, the durable queue is the truth.
	}
}
