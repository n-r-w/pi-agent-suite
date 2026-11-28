import { describe, expect, test } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
	adaptMcpInputSchema,
	adaptMcpInputSchemaWithBackground,
} from "./schema-adapter.ts";

const FETCH_INPUT_SCHEMA = {
	type: "object",
	properties: {
		url: {
			description: "URL to fetch",
			format: "uri",
			minLength: 1,
			title: "Url",
			type: "string",
		},
		max_length: {
			default: 5000,
			description: "Maximum number of characters to return.",
			exclusiveMaximum: 1_000_000,
			exclusiveMinimum: 0,
			title: "Max Length",
			type: "integer",
		},
		start_index: {
			default: 0,
			description:
				"On return output starting at this character index, useful if a previous fetch was truncated and more context is required.",
			minimum: 0,
			title: "Start Index",
			type: "integer",
		},
		raw: {
			default: false,
			description:
				"Get the actual HTML content of the requested page, without simplification.",
			title: "Raw",
			type: "boolean",
		},
	},
	required: ["url"],
	description: "Parameters for fetching a URL.",
	title: "Fetch",
} as const;

describe("mcp-wrapper schema adapter", () => {
	test("passes through MCP input schemas for direct Pi tool registration", () => {
		const result = adaptMcpInputSchema(FETCH_INPUT_SCHEMA);

		expect(result.kind).toBe("valid");
		expect(result.parameters).toEqual(FETCH_INPUT_SCHEMA);
	});

	test("uses an empty object schema when MCP inputSchema is missing", () => {
		const result = adaptMcpInputSchema(undefined);

		expect(result.kind).toBe("valid");
		expect(result.parameters).toEqual({ type: "object", properties: {} });
	});

	test.each([
		{ constraint: "maxProperties", schema: { maxProperties: 1 } },
		{
			constraint: "propertyNames",
			schema: { propertyNames: { const: "path" } },
		},
		{
			constraint: "closed $ref",
			schema: {
				$ref: "#/$defs/input",
				$defs: {
					input: {
						properties: { path: { type: "string" } },
						additionalProperties: false,
					},
				},
			},
		},
	])("preserves arguments without advertising incompatible options for $constraint", ({
		schema,
	}) => {
		const input = {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			...schema,
		};
		const { parameters } = adaptMcpInputSchemaWithBackground(input);
		const tool = { name: "files", description: "Read a file", parameters };
		const call = {
			type: "toolCall",
			id: "call",
			name: tool.name,
			arguments: { path: "sample" },
		} as const;
		expect(validateToolArguments(tool, call)).toEqual(call.arguments);
		expect(parameters).toEqual(adaptMcpInputSchema(input).parameters);
	});

	test("injects optional background and wait_seconds without mutating input schema", () => {
		const input = {
			type: "object",
			properties: {
				path: { type: "string" },
			},
			required: ["path"],
			additionalProperties: false,
		};
		const snapshot = structuredClone(input);

		const adapted = adaptMcpInputSchemaWithBackground(input);
		const params = adapted.parameters as unknown as {
			readonly additionalProperties: boolean;
			readonly required: readonly string[];
			readonly properties: Record<
				string,
				{ readonly type?: string; readonly minimum?: number }
			>;
		};

		expect(input).toEqual(snapshot);
		expect(adapted.ownsBackground).toBe(false);
		expect(adapted.ownsWaitSeconds).toBe(false);
		expect(params.additionalProperties).toBe(false);
		expect(params.required).toEqual(["path"]);
		expect(Object.keys(params.properties)).toEqual([
			"path",
			"background",
			"wait_seconds",
		]);
		expect(params.properties["background"]?.type).toBe("boolean");
		expect(params.properties["wait_seconds"]?.type).toBe("number");
		expect(params.properties["wait_seconds"]?.minimum).toBeUndefined();
	});

	test("handles missing properties and preserves colliding upstream parameters", () => {
		const missingProps = adaptMcpInputSchemaWithBackground({ type: "object" });
		const missingParams = missingProps.parameters as unknown as {
			readonly properties: Record<string, unknown>;
		};
		expect(Object.keys(missingParams.properties)).toEqual([
			"background",
			"wait_seconds",
		]);

		const colliding = {
			type: "object",
			properties: {
				background: { type: "string", description: "upstream bg" },
				wait_seconds: { type: "string", description: "upstream wait" },
			},
		};
		const adapted = adaptMcpInputSchemaWithBackground(colliding);
		const collidingParams = adapted.parameters as unknown as {
			readonly properties: Record<string, { readonly type?: string }>;
		};

		expect(adapted.ownsBackground).toBe(true);
		expect(adapted.ownsWaitSeconds).toBe(true);
		expect(collidingParams.properties["background"]?.type).toBe("string");
		expect(collidingParams.properties["wait_seconds"]?.type).toBe("string");
	});

	test("preserves schemas declaring background/wait_seconds or closed objects via allOf/anyOf/oneOf", () => {
		const allOfColliding = {
			type: "object",
			allOf: [
				{
					properties: {
						background: { type: "string" },
					},
				},
			],
		};
		const adaptedAllOf = adaptMcpInputSchemaWithBackground(allOfColliding);
		const allOfProps = (
			adaptedAllOf.parameters as unknown as {
				readonly properties?: Record<string, unknown>;
			}
		).properties;
		expect(adaptedAllOf.ownsBackground).toBe(true);
		expect(adaptedAllOf.ownsWaitSeconds).toBe(false);
		expect(allOfProps?.["background"]).toBeUndefined();
		expect(allOfProps?.["wait_seconds"]).toBeDefined();

		const closedSubschema = {
			type: "object",
			allOf: [
				{
					type: "object",
					properties: { query: { type: "string" } },
					additionalProperties: false,
				},
			],
		};
		const adaptedClosed = adaptMcpInputSchemaWithBackground(closedSubschema);
		expect(adaptedClosed.ownsBackground).toBe(true);
		expect(adaptedClosed.ownsWaitSeconds).toBe(true);
		expect(adaptedClosed.parameters).toEqual(closedSubschema as never);
	});

	test("preserves upstream string arguments allowed via patternProperties or additionalProperties", () => {
		const patternBgSchema = {
			type: "object",
			properties: { query: { type: "string" } },
			patternProperties: {
				"^back": { type: "string" },
			},
		};
		const adaptedPatternBg = adaptMcpInputSchemaWithBackground(patternBgSchema);
		expect(adaptedPatternBg.ownsBackground).toBe(true);
		expect(adaptedPatternBg.ownsWaitSeconds).toBe(false);
		expect(
			validateToolArguments(
				{
					name: "mcp_pattern_bg",
					description: "test",
					parameters: adaptedPatternBg.parameters,
				},
				{
					type: "toolCall",
					id: "tc-1",
					name: "mcp_pattern_bg",
					arguments: { query: "q", background: "async-mode", wait_seconds: 1 },
				},
			),
		).toEqual({ query: "q", background: "async-mode", wait_seconds: 1 });

		const unrelatedPatternSchema = {
			type: "object",
			properties: { query: { type: "string" } },
			patternProperties: {
				"^meta_": { type: "string" },
			},
		};
		const adaptedUnrelated = adaptMcpInputSchemaWithBackground(
			unrelatedPatternSchema,
		);
		expect(adaptedUnrelated.ownsBackground).toBe(false);
		expect(adaptedUnrelated.ownsWaitSeconds).toBe(false);

		const additionalStringSchema = {
			type: "object",
			properties: { query: { type: "string" } },
			additionalProperties: { type: "string" },
		};
		const adaptedAdditional = adaptMcpInputSchemaWithBackground(
			additionalStringSchema,
		);
		expect(adaptedAdditional.ownsBackground).toBe(true);
		expect(adaptedAdditional.ownsWaitSeconds).toBe(true);
		expect(adaptedAdditional.parameters).toEqual(
			additionalStringSchema as never,
		);
		expect(
			validateToolArguments(
				{
					name: "mcp_additional_str",
					description: "test",
					parameters: adaptedAdditional.parameters,
				},
				{
					type: "toolCall",
					id: "tc-2",
					name: "mcp_additional_str",
					arguments: {
						query: "q",
						background: "custom-string",
						wait_seconds: "custom-wait",
					},
				},
			),
		).toEqual({
			query: "q",
			background: "custom-string",
			wait_seconds: "custom-wait",
		});

		const allOfPatternSchema = {
			type: "object",
			allOf: [{ $ref: "#/$defs/DynamicArgs" }],
			$defs: {
				DynamicArgs: {
					patternProperties: {
						".*": { type: "string" },
					},
				},
			},
		};
		const adaptedAllOfPattern =
			adaptMcpInputSchemaWithBackground(allOfPatternSchema);
		expect(adaptedAllOfPattern.ownsBackground).toBe(true);
		expect(adaptedAllOfPattern.ownsWaitSeconds).toBe(true);
		expect(adaptedAllOfPattern.parameters).toEqual(allOfPatternSchema as never);

		const nestedFieldRefSchema = {
			type: "object",
			properties: {
				labels: { $ref: "#/$defs/StringMap" },
			},
			$defs: {
				StringMap: {
					type: "object",
					additionalProperties: { type: "string" },
				},
			},
		};
		const adaptedNestedField =
			adaptMcpInputSchemaWithBackground(nestedFieldRefSchema);
		expect(adaptedNestedField.ownsBackground).toBe(false);
		expect(adaptedNestedField.ownsWaitSeconds).toBe(false);
	});

	test("preserves upstream arguments when schema uses not to forbid boolean background", () => {
		const notBoolBackgroundSchema = {
			type: "object",
			properties: {
				query: { type: "string" },
			},
			not: {
				properties: {
					background: { type: "boolean" },
				},
			},
		};
		const adapted = adaptMcpInputSchemaWithBackground(notBoolBackgroundSchema);
		expect(adapted.ownsBackground).toBe(true);
		expect(adapted.ownsWaitSeconds).toBe(false);
		expect(
			validateToolArguments(
				{
					name: "mcp_not_bool_bg",
					description: "test",
					parameters: adapted.parameters,
				},
				{
					type: "toolCall",
					id: "tc-not-1",
					name: "mcp_not_bool_bg",
					arguments: { query: "q", background: "report" },
				},
			),
		).toEqual({ query: "q", background: "report" });

		const allOfNotRefSchema = {
			type: "object",
			properties: {
				query: { type: "string" },
			},
			allOf: [
				{
					not: {
						$ref: "#/$defs/ForbiddenBackground",
					},
				},
			],
			$defs: {
				ForbiddenBackground: {
					required: ["background"],
				},
			},
		};
		const adaptedRef = adaptMcpInputSchemaWithBackground(allOfNotRefSchema);
		expect(adaptedRef.ownsBackground).toBe(true);
		expect(adaptedRef.ownsWaitSeconds).toBe(false);
	});

	test("detects upstream ownership in dependentSchemas and draft-07 dependencies keys and values", () => {
		const dependentSchemasBg = {
			type: "object",
			properties: { queue: { type: "string" } },
			dependentSchemas: {
				background: { required: ["queue"] },
			},
		};
		const adaptedDepSchemaBg =
			adaptMcpInputSchemaWithBackground(dependentSchemasBg);
		expect(adaptedDepSchemaBg.ownsBackground).toBe(true);
		expect(adaptedDepSchemaBg.ownsWaitSeconds).toBe(false);
		const bgProps = (
			adaptedDepSchemaBg.parameters as unknown as {
				readonly properties: Record<string, unknown>;
			}
		).properties;
		expect(bgProps["background"]).toBeUndefined();
		expect(bgProps["wait_seconds"]).toBeDefined();
		expect(
			validateToolArguments(
				{
					name: "mcp_dep_schema_bg",
					description: "test",
					parameters: adaptedDepSchemaBg.parameters,
				},
				{
					type: "toolCall",
					id: "tc-dep-1",
					name: "mcp_dep_schema_bg",
					arguments: { queue: "fast", background: true },
				},
			),
		).toEqual({ queue: "fast", background: true });

		const dependentSchemasWait = {
			type: "object",
			properties: { queue: { type: "string" } },
			dependentSchemas: {
				wait_seconds: { required: ["queue"] },
			},
		};
		const adaptedDepSchemaWait =
			adaptMcpInputSchemaWithBackground(dependentSchemasWait);
		expect(adaptedDepSchemaWait.ownsBackground).toBe(false);
		expect(adaptedDepSchemaWait.ownsWaitSeconds).toBe(true);
		const waitProps = (
			adaptedDepSchemaWait.parameters as unknown as {
				readonly properties: Record<string, unknown>;
			}
		).properties;
		expect(waitProps["background"]).toBeDefined();
		expect(waitProps["wait_seconds"]).toBeUndefined();

		const draft07Dependencies = {
			type: "object",
			properties: { queue: { type: "string" } },
			dependencies: {
				background: { required: ["queue"] },
				job: ["wait_seconds"],
			},
		};
		const adaptedDraft07 =
			adaptMcpInputSchemaWithBackground(draft07Dependencies);
		expect(adaptedDraft07.ownsBackground).toBe(true);
		expect(adaptedDraft07.ownsWaitSeconds).toBe(true);

		const syncOnly = adaptMcpInputSchemaWithBackground(
			{
				type: "object",
				properties: { queue: { type: "string" } },
				dependentSchemas: { background: { required: ["queue"] } },
			},
			{ includeBackgroundParams: false },
		);
		expect(syncOnly.ownsBackground).toBe(true);
		expect(syncOnly.ownsWaitSeconds).toBe(false);
		const syncProps = (
			syncOnly.parameters as unknown as {
				readonly properties: Record<string, unknown>;
			}
		).properties;
		expect(syncProps["background"]).toBeUndefined();
		expect(syncProps["wait_seconds"]).toBeUndefined();
	});
});
