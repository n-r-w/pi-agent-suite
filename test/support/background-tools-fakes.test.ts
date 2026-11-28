import { describe, expect, test } from "bun:test";
import { pollCondition } from "./background-tools-fakes.ts";

describe("background-tools-fakes pollCondition", () => {
	test("returns a rejected promise when initial predicate throws synchronously", async () => {
		await expect(
			pollCondition(
				() => {
					throw new SyntaxError("initial parse error");
				},
				200,
				"timed out",
			),
		).rejects.toThrow("initial parse error");
	});

	test("clears interval and rejects when predicate throws on a later poll tick", async () => {
		let calls = 0;
		await expect(
			pollCondition(
				() => {
					calls += 1;
					if (calls >= 2) {
						throw new SyntaxError("partial JSONL line");
					}
					return false;
				},
				500,
				"timed out",
			),
		).rejects.toThrow("partial JSONL line");

		const callsAtRejection = calls;
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(calls).toBe(callsAtRejection);
	});
});
