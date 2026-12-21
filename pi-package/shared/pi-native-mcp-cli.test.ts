import { expect, test } from "bun:test";
import {
	buildCouncilNativeMcpCliArgs,
	buildWorkerNativeMcpCliArgs,
	checkCliEncodablePatterns,
} from "./pi-native-mcp-cli";

// Omitted policies stay open; an explicit local-only policy disables native MCP.
test("keeps unrestricted workers and isolates explicit non-native workers", () => {
	expect(buildWorkerNativeMcpCliArgs(undefined)).toEqual({
		ok: true,
		args: [],
		nativeMcpDisabled: false,
	});
	expect(buildWorkerNativeMcpCliArgs(["read", "code*"])).toEqual({
		ok: true,
		args: ["--no-mcp", "--exclude-tools", "tool_search"],
		nativeMcpDisabled: true,
	});
	expect(buildWorkerNativeMcpCliArgs([])).toEqual({
		ok: true,
		args: ["--no-mcp", "--exclude-tools", "codemode,tool_search"],
		nativeMcpDisabled: true,
	});
	expect(buildWorkerNativeMcpCliArgs(["+local"])).toMatchObject({
		ok: true,
		nativeMcpDisabled: true,
	});
});

// Non-prefixed native globs need Pi's filter sentinel, but literal native prefixes do not.
test("encodes worker native patterns and prunes unlisted resource tools and gateways", () => {
	expect(
		buildWorkerNativeMcpCliArgs([
			"read",
			"m*__search",
			"list_mcp_resourc*",
			"codemode",
		]),
	).toEqual({
		ok: true,
		args: [
			"--tools",
			"read,m*__search,list_mcp_resourc*,codemode,mcp__",
			"--exclude-tools",
			"read_mcp_resource,tool_search",
		],
		nativeMcpDisabled: false,
	});
	expect(
		buildWorkerNativeMcpCliArgs([
			"mcp__docs__*",
			"*_mcp_resource*",
			"codemode",
			"tool_search",
		]),
	).toEqual({
		ok: true,
		args: ["--tools", "mcp__docs__*,*_mcp_resource*,codemode,tool_search"],
		nativeMcpDisabled: false,
	});
});

// An exact council list must exclude all server tools when it grants only a resource.
test("encodes council exact lists with distinct local, resource-only, and server branches", () => {
	expect(buildCouncilNativeMcpCliArgs(["read", "tool_search"])).toEqual({
		ok: true,
		args: [
			"--no-mcp",
			"--tools",
			"read,tool_search",
			"--exclude-tools",
			"codemode",
		],
		nativeMcpDisabled: true,
	});
	expect(buildCouncilNativeMcpCliArgs(["read", "read_mcp_resource"])).toEqual({
		ok: true,
		args: [
			"--tools",
			"read,read_mcp_resource",
			"--exclude-tools",
			"mcp__*,list_mcp_resources,list_mcp_resource_templates,codemode,tool_search",
		],
		nativeMcpDisabled: false,
	});
	expect(
		buildCouncilNativeMcpCliArgs(["read", "mcp__docs__search", "codemode"]),
	).toEqual({
		ok: true,
		args: [
			"--tools",
			"read,mcp__docs__search,codemode",
			"--exclude-tools",
			"list_mcp_resources,list_mcp_resource_templates,read_mcp_resource,tool_search",
		],
		nativeMcpDisabled: false,
	});
});

// Unencodable tokens cannot silently escape CLI catalog isolation.
test.each([
	"",
	"a,b",
	" read",
	"read ",
	"+local",
	"-local",
])("rejects lossy CLI token %j when isolation needs --tools", (token) => {
	// Arrange
	const patterns = ["mcp__docs__search", token];
	const issue = `tool pattern ${token} cannot be combined with native MCP child catalog isolation`;

	// Act
	const encodedWorker = buildWorkerNativeMcpCliArgs(patterns);
	const encodedCouncil = buildCouncilNativeMcpCliArgs(patterns);

	// Assert
	expect(checkCliEncodablePatterns(patterns)).toBe(issue);
	expect(encodedWorker).toEqual({ ok: false, issue });
	expect(encodedCouncil).toEqual({ ok: false, issue });
});

// A full wildcard is prohibited even in a worker that otherwise needs no native MCP.
test("rejects star-only patterns in every child mode", () => {
	// Arrange
	const issue = "full wildcard * is not allowed";

	// Act / Assert
	expect(checkCliEncodablePatterns(["**"])).toBe(issue);
	expect(buildWorkerNativeMcpCliArgs(["*"])).toEqual({ ok: false, issue });
	expect(buildCouncilNativeMcpCliArgs(["**"])).toEqual({ ok: false, issue });
});
