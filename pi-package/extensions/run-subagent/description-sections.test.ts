import { describe, expect, it } from "bun:test";
import {
	parseDescriptionSections,
	renderDescriptionSections,
} from "./description-sections";

describe("description sections", () => {
	it("renders background and wait sections according to interactiveRoot", () => {
		const template = [
			"{{#background}}",
			"Finish your turn without checking readiness.",
			"{{/background}}",
			"{{#wait}}",
			"Call subagent_wait before finishing your turn.",
			"{{/wait}}",
			"",
			"Shared usage.",
		].join("\n");

		expect(renderDescriptionSections(template, true)).toBe(
			"Finish your turn without checking readiness.\n\nShared usage.",
		);
		expect(renderDescriptionSections(template, false)).toBe(
			"Call subagent_wait before finishing your turn.\n\nShared usage.",
		);
	});

	it("returns plain text unchanged when no section markers exist", () => {
		expect(renderDescriptionSections("Plain description", true)).toBe(
			"Plain description",
		);
		expect(renderDescriptionSections("Plain description", false)).toBe(
			"Plain description",
		);
	});

	it("rejects unknown, nested, unmatched, and unclosed sections", () => {
		for (const invalid of [
			"{{#mainAgent}}x{{/mainAgent}}",
			"{{#background}}{{#wait}}x{{/wait}}{{/background}}",
			"{{#background}}x{{/wait}}",
			"{{#background}}x",
		]) {
			expect(parseDescriptionSections(invalid).kind).toBe("invalid");
		}
	});
});
