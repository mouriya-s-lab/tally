import { existsSync } from "node:fs";
import path from "node:path";
import type { CallExpression, Node, ObjectLiteralExpression, SourceFile } from "typescript/unstable/ast";
import { NodeFlags } from "typescript/unstable/ast";
import {
	isArrayLiteralExpression,
	isAsExpression,
	isBindingElement,
	isCallExpression,
	isClassDeclaration,
	isComputedPropertyName,
	isConditionalExpression,
	isElementAccessExpression,
	isIdentifier,
	isImportDeclaration,
	isImportSpecifier,
	isInterfaceDeclaration,
	isNamedImports,
	isNonNullExpression,
	isNoSubstitutionTemplateLiteral,
	isObjectBindingPattern,
	isObjectLiteralExpression,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isSatisfiesExpression,
	isShorthandPropertyAssignment,
	isSpreadAssignment,
	isSpreadElement,
	isStringLiteral,
	isTypeAliasDeclaration,
	isTypeLiteralNode,
	isVariableDeclaration,
	isVariableDeclarationList,
} from "typescript/unstable/ast/is";
import { type Checker, type Project, SymbolFlags, type Symbol as TsSymbol, type Type, TypeFlags } from "typescript/unstable/async";
import { relativePosix, type TsProjects } from "./ts-project.ts";

export type WriteBoundaryRule =
	| "agenda-save-home"
	| "github-write-home"
	| "guardians-write-home"
	| "command-run-home"
	| "create-agent-session-home"
	| "oar-launch-home"
	| "active-tools-home"
	| "internal-url-register-home"
	| "unwrapped-register-tool"
	| "unwrapped-custom-tool";

export type WriteBoundaryFailure = {
	readonly rule: WriteBoundaryRule;
	readonly file: string;
	readonly line: number;
	readonly target: string;
	readonly text: string;
};

export type WriteBoundaryReport = {
	readonly scanned: readonly string[];
	readonly failures: readonly WriteBoundaryFailure[];
};

type ContractTypes = {
	readonly agendaFiles: Type | undefined;
	readonly gitHubPort: Type | undefined;
	readonly guardiansPort: Type | undefined;
	readonly commandPort: Type | undefined;
	readonly extensionApi: Type | undefined;
	readonly internalUrlRouter: Type | undefined;
};

type ResolvedTarget = {
	readonly name: string;
	readonly file: string | undefined;
	readonly owner: string | undefined;
	readonly receiverType: Type | undefined;
};

const GITHUB_MUTATORS: ReadonlySet<string> = new Set([
	"createIssue",
	"addSubIssue",
	"editIssueBody",
	"setIssueOpen",
	"createPr",
	"editPr",
	"mergePr",
	"rerunCheck",
	"comment",
	"setProjectField",
]);

const OAR_LAUNCHERS: ReadonlySet<string> = new Set(["openOarSeat", "openOarHub"]);

const WATCHED_TARGETS: ReadonlySet<string> = new Set([
	"save",
	...GITHUB_MUTATORS,
	"requestAnswer",
	"run",
	"createAgentSession",
	...OAR_LAUNCHERS,
	"setActiveTools",
	"register",
	"registerTool",
]);

const CONTRACTS_FILE = /(?:^|\/)src\/ports\/contracts\.ts$/;
const OAR_HOST_FILE = /(?:^|\/)src\/ports\/oar-host\.ts$/;
const TOOL_ENTRY_FILE = /(?:^|\/)omomp-shared\/tool-entry\.ts$/;
const PI_CODING_AGENT_FILE = /\/node_modules\/@oh-my-pi\/pi-coding-agent\//i;

const CONTROLLER_HOME = /(?:^|\/)src\/runtime\/controller\.ts$/;
const HOST_HOME = /(?:^|\/)src\/ports\/host\.ts$/;
const OAR_HOMES: readonly RegExp[] = [
	/(?:^|\/)src\/ports\/oar-host\.ts$/,
	/(?:^|\/)src\/ports\/seat-router\.ts$/,
	/(?:^|\/)src\/runtime\/coordinator-daemon\.ts$/,
];
const ACTIVE_TOOLS_HOME = /(?:^|\/)omomp-shared\/active-tools\.ts$/;
const INTERNAL_URL_HOME = /(?:^|\/)omomp-shared\/internal-url\.ts$/;

const EXTENSION_API_HINTS: readonly string[] = ["getAllTools", "registerTool", "on", "registerCommand"];
const ROUTER_HINTS: readonly string[] = ["isBuiltin", "getHandler", "unregister", "specs"];

const ALIAS_DEPTH = 12;
const TEXT_LIMIT = 120;

function normalizePath(file: string): string {
	return file.replaceAll("\\", "/");
}

function lineOf(source: SourceFile, node: Node): number {
	return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function snippet(source: SourceFile, node: Node): string {
	return node.getText(source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

function unwrapExpression(node: Node): Node {
	let current = node;
	for (;;) {
		if (isParenthesizedExpression(current) || isAsExpression(current) || isSatisfiesExpression(current) || isNonNullExpression(current)) {
			current = current.expression;
			continue;
		}
		return current;
	}
}

function literalText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	const inner = unwrapExpression(node);
	if (isStringLiteral(inner) || isNoSubstitutionTemplateLiteral(inner)) return inner.text;
	return undefined;
}

function keyText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isIdentifier(node) || isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (isComputedPropertyName(node)) return literalText(node.expression);
	return undefined;
}

function ownerOf(declaration: Node): string | undefined {
	const parent = declaration.parent;
	if (parent === undefined) return undefined;
	if (isInterfaceDeclaration(parent) || isClassDeclaration(parent)) return parent.name?.text;
	if (isTypeLiteralNode(parent) && isTypeAliasDeclaration(parent.parent)) return parent.parent.name.text;
	return undefined;
}

async function constituents(type: Type): Promise<readonly Type[]> {
	return type.isUnionType() ? ((await type.getTypes()) ?? []) : [type];
}

async function propertyOnType(checker: Checker, type: Type, name: string): Promise<TsSymbol | undefined> {
	for (const part of await constituents(type)) {
		const prop = await checker.getPropertyOfType(part, name);
		if (prop !== undefined) return prop;
	}
	return undefined;
}

async function hasAnyProperty(checker: Checker, type: Type, names: readonly string[]): Promise<boolean> {
	for (const name of names) {
		if ((await propertyOnType(checker, type, name)) !== undefined) return true;
	}
	return false;
}

function isOpaqueType(type: Type): boolean {
	return Boolean(type.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never));
}

async function matchesContract(
	checker: Checker,
	contractType: Type | undefined,
	receiverType: Type | undefined,
	memberName: string,
	calleeType: Type | undefined,
	extraHints?: readonly string[],
): Promise<boolean> {
	if (contractType === undefined || receiverType === undefined || isOpaqueType(receiverType)) return false;
	if (calleeType !== undefined && isOpaqueType(calleeType)) return false;
	if ((await propertyOnType(checker, receiverType, memberName)) === undefined) return false;
	if (extraHints !== undefined && !(await hasAnyProperty(checker, receiverType, extraHints))) return false;
	return checker.isTypeAssignableTo(contractType, receiverType);
}

function unwrapCallableExpression(expression: Node): Node {
	let current = unwrapExpression(expression);
	for (let depth = 0; depth < ALIAS_DEPTH; depth++) {
		if (isPropertyAccessExpression(current) && (current.name.text === "call" || current.name.text === "apply")) {
			current = unwrapExpression(current.expression);
			continue;
		}
		if (isCallExpression(current)) {
			const callee = unwrapExpression(current.expression);
			if (isPropertyAccessExpression(callee) && callee.name.text === "bind") {
				current = unwrapExpression(callee.expression);
				continue;
			}
		}
		return current;
	}
	return current;
}

function expressionTargetHint(node: Node, aliases: ReadonlySet<string>): boolean {
	const inner = unwrapCallableExpression(node);
	if (isPropertyAccessExpression(inner)) return WATCHED_TARGETS.has(inner.name.text);
	if (isElementAccessExpression(inner)) {
		const key = literalText(inner.argumentExpression);
		return key !== undefined && WATCHED_TARGETS.has(key);
	}
	return isIdentifier(inner) && (WATCHED_TARGETS.has(inner.text) || aliases.has(inner.text));
}

function collectCandidateCalls(source: SourceFile): CallExpression[] {
	const aliases = new Set<string>();
	const varDecls: { readonly name: string; readonly initializer: Node }[] = [];
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isImportSpecifier(node)) {
			const imported = (node.propertyName ?? node.name).text;
			if (WATCHED_TARGETS.has(imported)) aliases.add(node.name.text);
		} else if (isBindingElement(node) && isObjectBindingPattern(node.parent) && node.name !== undefined && isIdentifier(node.name)) {
			const key = keyText(node.propertyName ?? node.name);
			if (key !== undefined && WATCHED_TARGETS.has(key)) aliases.add(node.name.text);
		} else if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer !== undefined) {
			varDecls.push({ name: node.name.text, initializer: node.initializer });
		} else if (isCallExpression(node)) {
			calls.push(node);
		}
		node.forEachChild(visit);
	};
	visit(source);
	let changed = true;
	while (changed) {
		changed = false;
		for (const decl of varDecls) {
			if (!aliases.has(decl.name) && expressionTargetHint(decl.initializer, aliases)) {
				aliases.add(decl.name);
				changed = true;
			}
		}
	}
	return calls.filter((call) => expressionTargetHint(call.expression, aliases));
}

async function resolveDeclarationInfo(project: Project, symbol: TsSymbol): Promise<{ readonly file?: string; readonly owner?: string }> {
	for (const handle of symbol.valueDeclaration ? [symbol.valueDeclaration, ...symbol.declarations] : symbol.declarations) {
		const resolved = await handle.resolve(project);
		if (resolved === undefined) continue;
		const owner = ownerOf(resolved);
		const file = normalizePath(resolved.getSourceFile().fileName);
		if (owner !== undefined) return { file, owner };
	}
	const fallback = symbol.valueDeclaration ?? symbol.declarations[0];
	return fallback === undefined ? {} : { file: normalizePath(fallback.path) };
}

async function resolveTarget(project: Project, expression: Node): Promise<ResolvedTarget | undefined> {
	const checker = project.checker;
	let current = unwrapCallableExpression(expression);
	let receiverType: Type | undefined;
	for (let depth = 0; depth < ALIAS_DEPTH; depth++) {
		current = unwrapCallableExpression(current);
		if (isPropertyAccessExpression(current)) {
			receiverType = await checker.getTypeAtLocation(current.expression);
			let symbol = await checker.getSymbolAtLocation(current.name);
			if (symbol !== undefined && symbol.flags & SymbolFlags.Alias) symbol = await checker.getAliasedSymbol(symbol);
			if (symbol === undefined) return { name: current.name.text, file: undefined, owner: undefined, receiverType };
			const info = await resolveDeclarationInfo(project, symbol);
			return { name: symbol.name, file: info.file, owner: info.owner, receiverType };
		}
		if (isElementAccessExpression(current)) {
			const name = literalText(current.argumentExpression);
			if (name === undefined) return undefined;
			receiverType = await checker.getTypeAtLocation(current.expression);
			const symbol = receiverType === undefined ? undefined : await propertyOnType(checker, receiverType, name);
			const info = symbol === undefined ? {} : await resolveDeclarationInfo(project, symbol);
			return { name, file: info.file, owner: info.owner, receiverType };
		}
		if (!isIdentifier(current)) return undefined;
		let symbol = await checker.getSymbolAtLocation(current);
		if (symbol === undefined) return undefined;
		if (symbol.flags & SymbolFlags.Alias) symbol = await checker.getAliasedSymbol(symbol);
		const handle = symbol.valueDeclaration ?? symbol.declarations[0];
		const declaration = handle === undefined ? undefined : await handle.resolve(project);
		if (declaration === undefined) return { name: symbol.name, file: undefined, owner: undefined, receiverType };
		if (isBindingElement(declaration) && isObjectBindingPattern(declaration.parent)) {
			const key = keyText(declaration.propertyName ?? declaration.name);
			const sourceType = await checker.getTypeAtLocation(declaration.parent);
			if (key !== undefined && sourceType !== undefined) {
				const prop = await propertyOnType(checker, sourceType, key);
				const resolvedProp = prop !== undefined && prop.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(prop) : prop;
				const info = resolvedProp === undefined ? {} : await resolveDeclarationInfo(project, resolvedProp);
				return { name: resolvedProp?.name ?? key, file: info.file, owner: info.owner, receiverType: sourceType };
			}
		}
		if (isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
			const next = unwrapCallableExpression(declaration.initializer);
			if (next !== current && (isIdentifier(next) || isPropertyAccessExpression(next) || isElementAccessExpression(next))) {
				current = next;
				continue;
			}
		}
		const info = await resolveDeclarationInfo(project, symbol);
		return { name: symbol.name, file: info.file, owner: info.owner, receiverType };
	}
	return undefined;
}

async function constInitializer(project: Project, identifier: Node): Promise<Node | undefined> {
	if (!isIdentifier(identifier)) return undefined;
	let symbol = await project.checker.getSymbolAtLocation(identifier);
	if (symbol === undefined) return undefined;
	if (symbol.flags & SymbolFlags.Alias) symbol = await project.checker.getAliasedSymbol(symbol);
	const handle = symbol.valueDeclaration ?? symbol.declarations[0];
	const declaration = handle === undefined ? undefined : await handle.resolve(project);
	if (declaration === undefined || !isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined;
	const list = declaration.parent;
	return isVariableDeclarationList(list) && list.flags & NodeFlags.Const ? declaration.initializer : undefined;
}

async function isOmompToolExpression(project: Project, node: Node | undefined, depth = 0): Promise<boolean> {
	if (node === undefined || depth > ALIAS_DEPTH) return false;
	const inner = unwrapExpression(node);
	if (isCallExpression(inner)) {
		const target = await resolveTarget(project, inner.expression);
		return target?.name === "omompTool" && target.file !== undefined && TOOL_ENTRY_FILE.test(target.file);
	}
	if (isConditionalExpression(inner)) {
		return (
			(await isOmompToolExpression(project, inner.whenTrue, depth + 1)) &&
			(await isOmompToolExpression(project, inner.whenFalse, depth + 1))
		);
	}
	if (isIdentifier(inner)) {
		const initializer = await constInitializer(project, inner);
		return initializer !== undefined && isOmompToolExpression(project, initializer, depth + 1);
	}
	return false;
}

async function isOmompToolArray(project: Project, node: Node | undefined, depth = 0): Promise<boolean> {
	if (node === undefined || depth > ALIAS_DEPTH) return false;
	const inner = unwrapExpression(node);
	if (isArrayLiteralExpression(inner)) {
		for (const element of inner.elements) {
			if (isSpreadElement(element)) {
				if (!(await isOmompToolArray(project, element.expression, depth + 1))) return false;
			} else if (!(await isOmompToolExpression(project, element, depth + 1))) {
				return false;
			}
		}
		return true;
	}
	if (isConditionalExpression(inner)) {
		return (await isOmompToolArray(project, inner.whenTrue, depth + 1)) && (await isOmompToolArray(project, inner.whenFalse, depth + 1));
	}
	if (isIdentifier(inner)) {
		const initializer = await constInitializer(project, inner);
		return initializer !== undefined && isOmompToolArray(project, initializer, depth + 1);
	}
	return false;
}

async function inspectCustomToolsObject(
	project: Project,
	source: SourceFile,
	file: string,
	objectNode: ObjectLiteralExpression,
	failures: WriteBoundaryFailure[],
	depth: number,
): Promise<void> {
	if (depth > ALIAS_DEPTH) return;
	for (const property of objectNode.properties) {
		if (isPropertyAssignment(property) && keyText(property.name) === "customTools") {
			if (!(await isOmompToolArray(project, property.initializer))) {
				failures.push({
					rule: "unwrapped-custom-tool",
					file,
					line: lineOf(source, property),
					target: "createAgentSession.customTools",
					text: snippet(source, property),
				});
			}
		} else if (isShorthandPropertyAssignment(property) && isIdentifier(property.name) && property.name.text === "customTools") {
			if (!(await isOmompToolArray(project, property.name))) {
				failures.push({
					rule: "unwrapped-custom-tool",
					file,
					line: lineOf(source, property),
					target: "createAgentSession.customTools",
					text: snippet(source, property),
				});
			}
		} else if (isSpreadAssignment(property)) {
			await inspectCreateAgentSessionOptions(project, source, file, property.expression, failures, depth + 1);
		}
	}
}

async function inspectCreateAgentSessionOptions(
	project: Project,
	source: SourceFile,
	file: string,
	optionsNode: Node | undefined,
	failures: WriteBoundaryFailure[],
	depth = 0,
): Promise<void> {
	if (optionsNode === undefined || depth > ALIAS_DEPTH) return;
	const inner = unwrapExpression(optionsNode);
	if (isObjectLiteralExpression(inner)) {
		await inspectCustomToolsObject(project, source, file, inner, failures, depth);
		return;
	}
	if (isConditionalExpression(inner)) {
		await inspectCreateAgentSessionOptions(project, source, file, inner.whenTrue, failures, depth + 1);
		await inspectCreateAgentSessionOptions(project, source, file, inner.whenFalse, failures, depth + 1);
		return;
	}
	if (isIdentifier(inner)) {
		const initializer = await constInitializer(project, inner);
		if (initializer !== undefined) await inspectCreateAgentSessionOptions(project, source, file, initializer, failures, depth + 1);
	}
}

async function declaredTypeInFile(project: Project, filePath: string, name: string): Promise<Type | undefined> {
	const source = await project.program.getSourceFile(filePath);
	if (source === undefined) return undefined;
	const matches: Node[] = [];
	const visit = (node: Node): void => {
		if ((isInterfaceDeclaration(node) || isClassDeclaration(node)) && node.name?.text === name) matches.push(node);
		node.forEachChild(visit);
	};
	visit(source);
	const declaration = matches[0];
	return declaration === undefined ? undefined : project.checker.getTypeAtLocation(declaration);
}

async function importedTypeInFile(project: Project, filePath: string, name: string): Promise<Type | undefined> {
	const source = await project.program.getSourceFile(filePath);
	if (source === undefined) return undefined;
	for (const statement of source.statements) {
		if (!isImportDeclaration(statement)) continue;
		const bindings = statement.importClause?.namedBindings;
		if (bindings === undefined || !isNamedImports(bindings)) continue;
		for (const element of bindings.elements) {
			if (element.name.text !== name) continue;
			let symbol = await project.checker.getSymbolAtLocation(element.name);
			if (symbol === undefined) continue;
			if (symbol.flags & SymbolFlags.Alias) symbol = await project.checker.getAliasedSymbol(symbol);
			const handle = symbol.declarations[0];
			const resolved = handle === undefined ? undefined : await handle.resolve(project);
			if (resolved !== undefined) return project.checker.getTypeAtLocation(resolved);
		}
	}
	return undefined;
}

async function loadContractTypes(project: Project, root: string): Promise<ContractTypes> {
	const contractsFile = path.join(root, "src/ports/contracts.ts");
	const activeToolsFile = path.join(root, "omomp-shared/active-tools.ts");
	const internalUrlFile = path.join(root, "omomp-shared/internal-url.ts");
	const [agendaFiles, gitHubPort, guardiansPort, commandPort, extensionApi, internalUrlRouter] = await Promise.all([
		declaredTypeInFile(project, contractsFile, "AgendaFiles"),
		declaredTypeInFile(project, contractsFile, "GitHubPort"),
		declaredTypeInFile(project, contractsFile, "GuardiansPort"),
		declaredTypeInFile(project, contractsFile, "CommandPort"),
		importedTypeInFile(project, activeToolsFile, "ExtensionAPI"),
		importedTypeInFile(project, internalUrlFile, "InternalUrlRouter"),
	]);
	return { agendaFiles, gitHubPort, guardiansPort, commandPort, extensionApi, internalUrlRouter };
}

function isContractOwner(target: ResolvedTarget, ownerName: string): boolean {
	return target.owner === ownerName && target.file !== undefined && CONTRACTS_FILE.test(target.file);
}

function isHostOwner(target: ResolvedTarget, ownerName: string): boolean {
	return target.owner === ownerName && target.file !== undefined && PI_CODING_AGENT_FILE.test(target.file);
}

async function checkCall(
	project: Project,
	contracts: ContractTypes,
	source: SourceFile,
	file: string,
	call: CallExpression,
	failures: WriteBoundaryFailure[],
): Promise<void> {
	const target = await resolveTarget(project, call.expression);
	if (target === undefined) return;
	const calleeType = await project.checker.getTypeAtLocation(unwrapCallableExpression(call.expression));
	const line = lineOf(source, call);
	const text = snippet(source, call);

	if (target.name === "save") {
		const isAgendaSave =
			isContractOwner(target, "AgendaFiles") ||
			(await matchesContract(project.checker, contracts.agendaFiles, target.receiverType, "save", calleeType));
		if (isAgendaSave && !CONTROLLER_HOME.test(file)) {
			failures.push({ rule: "agenda-save-home", file, line, target: "AgendaFiles.save", text });
		}
		return;
	}

	if (GITHUB_MUTATORS.has(target.name)) {
		const isGitHubWrite =
			isContractOwner(target, "GitHubPort") ||
			(await matchesContract(project.checker, contracts.gitHubPort, target.receiverType, target.name, calleeType));
		if (isGitHubWrite && !CONTROLLER_HOME.test(file)) {
			failures.push({ rule: "github-write-home", file, line, target: `GitHubPort.${target.name}`, text });
		}
		return;
	}

	if (target.name === "requestAnswer") {
		const isGuardiansWrite =
			isContractOwner(target, "GuardiansPort") ||
			(await matchesContract(project.checker, contracts.guardiansPort, target.receiverType, "requestAnswer", calleeType));
		if (isGuardiansWrite && !CONTROLLER_HOME.test(file)) {
			failures.push({ rule: "guardians-write-home", file, line, target: "GuardiansPort.requestAnswer", text });
		}
		return;
	}

	if (target.name === "run") {
		const isCommandRun =
			isContractOwner(target, "CommandPort") ||
			(await matchesContract(project.checker, contracts.commandPort, target.receiverType, "run", calleeType));
		if (isCommandRun && !CONTROLLER_HOME.test(file)) {
			failures.push({ rule: "command-run-home", file, line, target: "CommandPort.run", text });
		}
		return;
	}

	if (target.name === "createAgentSession" && target.file !== undefined && PI_CODING_AGENT_FILE.test(target.file)) {
		if (!HOST_HOME.test(file)) {
			failures.push({ rule: "create-agent-session-home", file, line, target: "createAgentSession", text });
		}
		await inspectCreateAgentSessionOptions(project, source, file, call.arguments[0], failures);
		return;
	}

	if (OAR_LAUNCHERS.has(target.name) && target.file !== undefined && OAR_HOST_FILE.test(target.file)) {
		if (!OAR_HOMES.some((home) => home.test(file))) {
			failures.push({ rule: "oar-launch-home", file, line, target: target.name, text });
		}
		return;
	}

	if (target.name === "setActiveTools") {
		const isHostActiveTools =
			isHostOwner(target, "ExtensionAPI") ||
			(await matchesContract(
				project.checker,
				contracts.extensionApi,
				target.receiverType,
				"setActiveTools",
				calleeType,
				EXTENSION_API_HINTS,
			));
		if (isHostActiveTools && !ACTIVE_TOOLS_HOME.test(file)) {
			failures.push({ rule: "active-tools-home", file, line, target: "ExtensionAPI.setActiveTools", text });
		}
		return;
	}

	if (target.name === "register") {
		const isUrlRegister =
			isHostOwner(target, "InternalUrlRouter") ||
			(await matchesContract(project.checker, contracts.internalUrlRouter, target.receiverType, "register", calleeType, ROUTER_HINTS));
		if (isUrlRegister && !INTERNAL_URL_HOME.test(file)) {
			failures.push({ rule: "internal-url-register-home", file, line, target: "InternalUrlRouter.register", text });
		}
		return;
	}

	if (target.name === "registerTool") {
		const isHostRegisterTool =
			isHostOwner(target, "ExtensionAPI") ||
			(await matchesContract(
				project.checker,
				contracts.extensionApi,
				target.receiverType,
				"registerTool",
				calleeType,
				EXTENSION_API_HINTS,
			));
		if (isHostRegisterTool && !(await isOmompToolExpression(project, call.arguments[0]))) {
			failures.push({ rule: "unwrapped-register-tool", file, line, target: "ExtensionAPI.registerTool", text });
		}
	}
}

export function productionScope(root: string): string[] {
	const files: string[] = [];
	const entry = path.join(root, "index.ts");
	if (existsSync(entry)) files.push(entry);
	for (const file of new Bun.Glob("src/**/*.ts").scanSync({ cwd: root })) files.push(path.join(root, file));
	for (const file of new Bun.Glob("omomp-shared/**/*.ts").scanSync({ cwd: root })) {
		if (normalizePath(file) === "omomp-shared/host-stub.ts") continue;
		files.push(path.join(root, file));
	}
	return files.sort();
}

export async function checkWriteBoundary(projects: TsProjects, root: string, scope: readonly string[]): Promise<WriteBoundaryReport> {
	const anchors = [
		path.join(root, "src/ports/contracts.ts"),
		path.join(root, "omomp-shared/active-tools.ts"),
		path.join(root, "omomp-shared/internal-url.ts"),
	].filter((file) => existsSync(file));
	const project = await projects.open([...new Set([...scope, ...anchors])]);
	const contracts = await loadContractTypes(project, root);
	const failures: WriteBoundaryFailure[] = [];
	const scanned: string[] = [];
	for (const absolute of scope) {
		const source = await project.program.getSourceFile(absolute);
		if (source === undefined) throw new Error(`TypeScript has no source for ${absolute}`);
		const file = relativePosix(root, absolute);
		scanned.push(file);
		for (const call of collectCandidateCalls(source)) await checkCall(project, contracts, source, file, call, failures);
	}
	return {
		scanned: scanned.sort(),
		failures: failures.sort((left, right) =>
			left.file === right.file
				? left.line === right.line
					? left.rule.localeCompare(right.rule)
					: left.line - right.line
				: left.file < right.file
					? -1
					: 1,
		),
	};
}
