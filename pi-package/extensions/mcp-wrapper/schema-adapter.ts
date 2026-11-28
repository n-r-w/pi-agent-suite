import { type TSchema, Type } from "typebox";

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} } as const;

const COMBINATOR_LIST_KEYS = ["allOf", "anyOf", "oneOf"] as const;
const CONDITIONAL_SUBSCHEMA_KEYS = ["if", "then", "else"] as const;
const SCHEMA_ANNOTATION_ONLY_KEYS = new Set([
	"$schema",
	"$id",
	"$comment",
	"title",
	"description",
	"default",
	"examples",
	"deprecated",
	"readOnly",
	"writeOnly",
]);

const BACKGROUND_PARAM_SCHEMA = {
	type: "boolean",
	description:
		"Run the MCP tool immediately in the background and return a task handle; the final result arrives later as a callback message.",
} as const;

const WAIT_SECONDS_PARAM_SCHEMA = {
	type: "number",
	description:
		"Foreground wait threshold in seconds before moving the MCP tool call to the background (0 starts in the background immediately).",
} as const;

export interface SchemaAdapterResult {
	readonly kind: "valid";
	readonly parameters: TSchema;
}

export interface BackgroundAdaptedSchema {
	readonly parameters: TSchema;
	readonly ownsBackground: boolean;
	readonly ownsWaitSeconds: boolean;
}

/** Passes MCP JSON Schema through to Pi tool registration. */
export function adaptMcpInputSchema(schema: unknown): SchemaAdapterResult {
	const inputSchema = (schema ?? EMPTY_INPUT_SCHEMA) as TSchema;
	return {
		kind: "valid",
		parameters: Type.Unsafe<Record<string, unknown>>(inputSchema),
	};
}

/** Non-mutatingly injects optional background and wait_seconds parameters without colliding with upstream schemas. */
export function adaptMcpInputSchemaWithBackground(
	schema: unknown,
	options?: { readonly includeBackgroundParams?: boolean },
): BackgroundAdaptedSchema {
	const base = isRecord(schema) ? schema : EMPTY_INPUT_SCHEMA;
	const existingProps = isRecord(base["properties"]) ? base["properties"] : {};
	if (
		(base["type"] !== "object" && !isRecord(base["properties"])) ||
		restrictsAddedProperties(base)
	) {
		return {
			parameters: Type.Unsafe<Record<string, unknown>>(base as TSchema),
			ownsBackground: true,
			ownsWaitSeconds: true,
		};
	}

	const ownsBackground = schemaOwnsProperty(base, "background");
	const ownsWaitSeconds = schemaOwnsProperty(base, "wait_seconds");
	if (
		options?.includeBackgroundParams === false ||
		(ownsBackground && ownsWaitSeconds)
	) {
		return {
			parameters: Type.Unsafe<Record<string, unknown>>(base as TSchema),
			ownsBackground,
			ownsWaitSeconds,
		};
	}

	const adapted = {
		...base,
		type: "object",
		properties: {
			...existingProps,
			...(ownsBackground ? {} : { background: BACKGROUND_PARAM_SCHEMA }),
			...(ownsWaitSeconds ? {} : { wait_seconds: WAIT_SECONDS_PARAM_SCHEMA }),
		},
	} as TSchema;

	return {
		parameters: Type.Unsafe<Record<string, unknown>>(adapted),
		ownsBackground,
		ownsWaitSeconds,
	};
}

function schemaOwnsProperty(
	root: Record<string, unknown>,
	propertyName: string,
): boolean {
	return someReachableRootSchema(root, true, (node, _nested, insideNot) => {
		const props = node["properties"];
		if (isRecord(props) && Object.hasOwn(props, propertyName)) {
			return true;
		}
		if (schemaPatternMatchesProperty(node, propertyName)) {
			return true;
		}
		if (schemaRequiresProperty(node, propertyName)) {
			return true;
		}
		return !insideNot && schemaConstrainsAdditionalProperties(node);
	});
}

/** Detects constraints that cannot be widened by adding properties to the root. */
function restrictsAddedProperties(root: Record<string, unknown>): boolean {
	return someReachableRootSchema(
		root,
		false,
		(node, nested) =>
			node["unevaluatedProperties"] === false ||
			typeof node["maxProperties"] === "number" ||
			(node["propertyNames"] !== undefined && node["propertyNames"] !== true) ||
			(nested && node["additionalProperties"] === false),
	);
}

function schemaPatternMatchesProperty(
	node: Record<string, unknown>,
	propertyName: string,
): boolean {
	const patternProps = node["patternProperties"];
	if (!isRecord(patternProps)) {
		return false;
	}
	for (const pattern of Object.keys(patternProps)) {
		if (matchesPatternSafe(pattern, propertyName)) {
			return true;
		}
	}
	return false;
}

function schemaRequiresProperty(
	node: Record<string, unknown>,
	propertyName: string,
): boolean {
	const required = node["required"];
	if (Array.isArray(required) && required.includes(propertyName)) {
		return true;
	}
	const dependentRequired = node["dependentRequired"];
	if (
		isRecord(dependentRequired) &&
		(Object.hasOwn(dependentRequired, propertyName) ||
			Object.values(dependentRequired).some(
				(names) => Array.isArray(names) && names.includes(propertyName),
			))
	) {
		return true;
	}
	const dependentSchemas = node["dependentSchemas"];
	if (
		isRecord(dependentSchemas) &&
		Object.hasOwn(dependentSchemas, propertyName)
	) {
		return true;
	}
	const dependencies = node["dependencies"];
	return (
		isRecord(dependencies) &&
		(Object.hasOwn(dependencies, propertyName) ||
			Object.values(dependencies).some(
				(names) => Array.isArray(names) && names.includes(propertyName),
			))
	);
}

function matchesPatternSafe(pattern: string, value: string): boolean {
	try {
		return new RegExp(pattern).test(value);
	} catch {
		return true;
	}
}

function schemaConstrainsAdditionalProperties(
	node: Record<string, unknown>,
): boolean {
	for (const key of [
		"additionalProperties",
		"unevaluatedProperties",
	] as const) {
		const candidate = node[key];
		if (isRecord(candidate) && !isUnconstrainedSchemaObject(candidate)) {
			return true;
		}
	}
	return false;
}

function isUnconstrainedSchemaObject(schema: Record<string, unknown>): boolean {
	for (const key of Object.keys(schema)) {
		if (!SCHEMA_ANNOTATION_ONLY_KEYS.has(key)) {
			return false;
		}
	}
	return true;
}

interface TraversalFrame {
	readonly node: unknown;
	readonly nested: boolean;
	readonly insideNot: boolean;
}

function someReachableRootSchema(
	root: Record<string, unknown>,
	includeNot: boolean,
	predicate: (
		node: Record<string, unknown>,
		nested: boolean,
		insideNot: boolean,
	) => boolean,
): boolean {
	const visitedPositive = new Set<Record<string, unknown>>();
	const visitedNegative = new Set<Record<string, unknown>>();
	const stack: TraversalFrame[] = [
		{ node: root, nested: false, insideNot: false },
	];

	while (stack.length > 0) {
		const frame = stack.pop();
		if (frame === undefined || !isRecord(frame.node)) {
			continue;
		}
		const node = frame.node;
		const visited = frame.insideNot ? visitedNegative : visitedPositive;
		if (visited.has(node)) {
			continue;
		}
		visited.add(node);

		if (predicate(node, frame.nested, frame.insideNot)) {
			return true;
		}
		enqueueReachableChildren(
			stack,
			root,
			{ node, nested: frame.nested, insideNot: frame.insideNot },
			includeNot,
		);
	}
	return false;
}

function enqueueReachableChildren(
	stack: TraversalFrame[],
	root: Record<string, unknown>,
	frame: TraversalFrame & { readonly node: Record<string, unknown> },
	includeNot: boolean,
): void {
	const resolvedRef = resolveLocalSchemaRef(root, frame.node["$ref"]);
	if (resolvedRef !== undefined) {
		stack.push({
			node: resolvedRef,
			nested: true,
			insideNot: frame.insideNot,
		});
	}
	for (const child of collectRootCombinatorSchemas(frame.node)) {
		stack.push({ node: child, nested: true, insideNot: frame.insideNot });
	}
	if (includeNot && "not" in frame.node) {
		stack.push({ node: frame.node["not"], nested: true, insideNot: true });
	}
}

function collectRootCombinatorSchemas(
	node: Record<string, unknown>,
): unknown[] {
	const children: unknown[] = [];
	for (const key of COMBINATOR_LIST_KEYS) {
		const value = node[key];
		if (Array.isArray(value)) {
			children.push(...value);
		}
	}
	for (const key of CONDITIONAL_SUBSCHEMA_KEYS) {
		if (key in node) {
			children.push(node[key]);
		}
	}
	const dependentSchemas = node["dependentSchemas"];
	if (isRecord(dependentSchemas)) {
		children.push(...Object.values(dependentSchemas));
	}
	const dependencies = node["dependencies"];
	if (isRecord(dependencies)) {
		for (const dep of Object.values(dependencies)) {
			if (isRecord(dep)) {
				children.push(dep);
			}
		}
	}
	return children;
}

function resolveLocalSchemaRef(
	root: Record<string, unknown>,
	ref: unknown,
): Record<string, unknown> | undefined {
	if (typeof ref !== "string" || !ref.startsWith("#/")) {
		return undefined;
	}
	let cursor: unknown = root;
	const segments = ref
		.slice(2)
		.split("/")
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
	for (const segment of segments) {
		if (!isRecord(cursor) || !(segment in cursor)) {
			return undefined;
		}
		cursor = cursor[segment];
	}
	return isRecord(cursor) ? cursor : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
