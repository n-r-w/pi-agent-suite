/** Lists the conditional section names for subagent description templates. */
const DESCRIPTION_SECTIONS = ["background", "wait"] as const;

/** Identifies the execution mode targeted by a description section. */
export type DescriptionSectionKind = (typeof DESCRIPTION_SECTIONS)[number];

/** Represents a parsed description fragment and its optional mode condition. */
export interface DescriptionPart {
	readonly text: string;
	readonly kind: DescriptionSectionKind | undefined;
}

/** Represents validated description parts or a validation error. */
export type DescriptionParseResult =
	| { readonly kind: "valid"; readonly parts: readonly DescriptionPart[] }
	| { readonly kind: "invalid"; readonly issue: string };

const LINE_PREFIX_PATTERN = /^[\t ]*$/;
const LINE_SUFFIX_PATTERN = /^[\t ]*\r?$/;

/** Parses a description template into validated `background` and `wait` parts. */
export function parseDescriptionSections(
	template: string,
): DescriptionParseResult {
	const parts: DescriptionPart[] = [];
	const openSections: DescriptionSectionKind[] = [];
	let cursor = 0;
	for (const match of template.matchAll(/{{\s*([#/])([^{}]*?)\s*}}/g)) {
		const name = match[2]?.trim();
		if (!isDescriptionSectionKind(name)) {
			return { kind: "invalid", issue: `unknown section kind: ${name}` };
		}
		const opening = match[1] === "#";
		if (opening && openSections.length > 0) {
			return { kind: "invalid", issue: `nested section: ${name}` };
		}
		if (!opening && openSections.at(-1) !== name) {
			return {
				kind: "invalid",
				issue: `unmatched or mismatched section: ${name}`,
			};
		}

		const { start, end } = getMarkerRange(
			template,
			match.index,
			match[0].length,
		);
		parts.push({
			text: template.slice(cursor, start),
			kind: openSections[0],
		});
		if (opening) {
			openSections.push(name);
		} else {
			openSections.pop();
		}
		cursor = end;
	}
	const unclosed = openSections.at(-1);
	if (unclosed !== undefined) {
		return { kind: "invalid", issue: `unclosed section: ${unclosed}` };
	}
	parts.push({
		text: template.slice(cursor),
		kind: undefined,
	});
	return { kind: "valid", parts };
}

/** Renders a description template for interactive background mode (`true`) or wait mode (`false`). */
export function renderDescriptionSections(
	template: string,
	interactiveRoot: boolean,
): string {
	const parsed = parseDescriptionSections(template);
	if (parsed.kind === "invalid") {
		throw new Error(`Invalid description template: ${parsed.issue}`);
	}
	const activeKind: DescriptionSectionKind = interactiveRoot
		? "background"
		: "wait";
	return parsed.parts
		.filter((part) => part.kind === undefined || part.kind === activeKind)
		.map((part) => part.text)
		.join("")
		.trim();
}

function isDescriptionSectionKind(
	name: string | undefined,
): name is DescriptionSectionKind {
	return DESCRIPTION_SECTIONS.includes(name as DescriptionSectionKind);
}

function getMarkerRange(
	template: string,
	start: number,
	length: number,
): { readonly start: number; readonly end: number } {
	const end = start + length;
	const lineStart = template.lastIndexOf("\n", start - 1) + 1;
	const newline = template.indexOf("\n", end);
	const lineEnd = newline === -1 ? template.length : newline;
	if (
		LINE_PREFIX_PATTERN.test(template.slice(lineStart, start)) &&
		LINE_SUFFIX_PATTERN.test(template.slice(end, lineEnd))
	) {
		return { start: lineStart, end: newline === -1 ? lineEnd : lineEnd + 1 };
	}
	return { start, end };
}
