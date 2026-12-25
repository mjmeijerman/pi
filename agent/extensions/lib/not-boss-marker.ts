/**
 * The marker that decides a process is not a Boss.
 *
 * Shared by the extensions that must stay quiet or stay out of a worker's way:
 * om-autostart, om-memory-budget and context-usage-meter. One definition, so
 * "worker" cannot mean three slightly different things.
 */

/** Every marker a delegate worker, a learner or a worker tab carries. */
const NOT_A_BOSS_KEYS = [
	"AGENT_SLUG",
	"PI_WORKER_PORT",
	"PI_WORKER_PORTS",
	"PI_SELF_LEARN",
	"PI_SELF_LEARN_SLUG",
	"PI_DELEGATE_SLUG",
] as const;

/** The marker that decided this process is not a Boss, or "" when it is one. */
export function notABossMarker(env: NodeJS.ProcessEnv = process.env): string {
	for (const key of NOT_A_BOSS_KEYS) {
		const value = env[key];
		if (typeof value !== "string" || !value) continue;
		// `PI_SELF_LEARN` is a flag, so only its "1" counts.
		if (key === "PI_SELF_LEARN" && value !== "1") continue;
		return key;
	}
	return "";
}
