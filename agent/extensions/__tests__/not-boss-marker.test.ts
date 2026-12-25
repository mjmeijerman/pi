/**
 * Covers agent/extensions/lib/not-boss-marker.ts: the shared worker/Boss marker
 * the om-autostart, om-memory-budget and context-usage-meter extensions import.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { notABossMarker } from "../lib/not-boss-marker.ts";

describe("notABossMarker", () => {
	test("a clean environment, with no markers at all, is a Boss", () => {
		assert.equal(notABossMarker({}), "");
	});

	test("an empty marker is no marker", () => {
		assert.equal(notABossMarker({ AGENT_SLUG: "", PI_WORKER_PORT: "", PI_SELF_LEARN_SLUG: "" }), "");
	});

	for (const env of [
		{ AGENT_SLUG: "w" },
		{ PI_WORKER_PORT: "3400" },
		{ PI_WORKER_PORTS: "3409" },
		{ PI_SELF_LEARN: "1" },
		{ PI_SELF_LEARN_SLUG: "l" },
		{ PI_DELEGATE_SLUG: "w" },
	]) {
		const [key] = Object.keys(env);
		test(`${key} makes this process a worker, not a Boss`, () => {
			assert.equal(notABossMarker(env as NodeJS.ProcessEnv), key, "the marker that decided it is named");
		});
	}

	test("PI_SELF_LEARN only counts as its \"1\" flag", () => {
		assert.equal(notABossMarker({ PI_SELF_LEARN: "0" }), "");
	});

	test("a marker that is not a string is no marker", () => {
		const env = { AGENT_SLUG: 42, PI_WORKER_PORT: null } as unknown as NodeJS.ProcessEnv;
		assert.equal(notABossMarker(env), "");
	});
});
