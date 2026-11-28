import { describe, expect, test } from "bun:test";
import conveneCouncil from "../../../pi-package/extensions/convene-council/index";
import { getPackageToolPresentation } from "../../../pi-package/shared/tool-presentation/registry";
import {
	withIsolatedAgentDir,
	writeEnabledConfig,
} from "./support/environment";
import { createExtensionApiFake } from "./support/fakes";
import { getCouncilTool } from "./support/tool";

describe("convene-council registration", () => {
	test("registers the public convene_council schema with question and optional background controls", async () => {
		// Purpose: the public tool contract exposes question plus optional background execution controls.
		// Input and expected output: extension load registers required question plus optional background/wait_seconds and publishes its exact renderers.
		// Edge case: wait_seconds omits minimum in JSON Schema for strict provider compatibility.
		// Dependencies: isolated agent directory and in-memory ExtensionAPI fake with Pi's event bus.
		await withIsolatedAgentDir(async (agentDir) => {
			await writeEnabledConfig(agentDir, {});
			const pi = createExtensionApiFake();

			conveneCouncil(pi);

			const tool = getCouncilTool(pi);
			const parameters = tool.parameters as unknown as {
				readonly additionalProperties: boolean;
				readonly properties: {
					readonly question?: { readonly type?: string };
					readonly background?: { readonly type?: string };
					readonly wait_seconds?: {
						readonly type?: string;
						readonly minimum?: number;
					};
				};
				readonly required: readonly string[];
			};
			const presentation = getPackageToolPresentation(
				pi.events,
				"convene_council",
			);
			expect({
				additionalProperties: parameters.additionalProperties,
				parameterNames: Object.keys(parameters.properties),
				questionType: parameters.properties.question?.type,
				backgroundType: parameters.properties.background?.type,
				waitSecondsType: parameters.properties.wait_seconds?.type,
				waitSecondsMinimum: parameters.properties.wait_seconds?.minimum,
				renderCall: presentation?.renderCall === tool.renderCall,
				renderResult: presentation?.renderResult === tool.renderResult,
				required: parameters.required,
			}).toEqual({
				additionalProperties: false,
				parameterNames: ["question", "background", "wait_seconds"],
				questionType: "string",
				backgroundType: "boolean",
				waitSecondsType: "number",
				waitSecondsMinimum: undefined,
				renderCall: true,
				renderResult: true,
				required: ["question"],
			});
		});
	});
});
