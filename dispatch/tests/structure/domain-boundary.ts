import path from "node:path";
import type {
	BindingElement,
	ElementAccessExpression,
	Identifier,
	Node,
	PropertyAccessExpression,
	SourceFile,
} from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isBindingElement,
	isBreakOrContinueStatement,
	isCallExpression,
	isClassDeclaration,
	isComputedPropertyName,
	isElementAccessExpression,
	isEnumDeclaration,
	isEnumMember,
	isExportDeclaration,
	isExportSpecifier,
	isExternalModuleReference,
	isFunctionDeclaration,
	isGetAccessorDeclaration,
	isIdentifier,
	isImportClause,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportSpecifier,
	isImportTypeNode,
	isInterfaceDeclaration,
	isLabeledStatement,
	isLiteralTypeNode,
	isMethodDeclaration,
	isNamedExports,
	isNamedImports,
	isNoSubstitutionTemplateLiteral,
	isObjectBindingPattern,
	isParameterDeclaration,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isPropertyAssignment,
	isPropertyDeclaration,
	isSetAccessorDeclaration,
	isStringLiteral,
	isTypeAliasDeclaration,
	isTypeNode,
	isTypeParameterDeclaration,
	isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { type Checker, type Project, SymbolFlags, type Symbol as TsSymbol, type Type } from "typescript/unstable/async";
import { relativePosix, type TsProjects } from "./ts-project.ts";

export type BannedModule =
	| "@oh-my-pi/pi-coding-agent"
	| "@oh-my-pi/pi-ai"
	| "@oh-my-pi/pi-tui"
	| "@oh-my-pi/pi-utils"
	| "@oh-my-pi/omptype"
	| "@botiverse/oar"
	| "node:fs"
	| "node:child_process"
	| "node:http"
	| "node:https"
	| "node:net"
	| "node:os"
	| "bun"
	| "bun:ffi"
	| "src/ports"
	| "src/runtime"
	| "src/launcher"
	| "src/view"
	| "src/meerkat/config.ts"
	| "omomp-shared";

export type BannedGlobal = "Bun.spawn" | "Bun.spawnSync" | "Bun.file" | "Bun.write" | "Bun.serve" | "Bun.$" | "fetch" | "process.exit";

export type ReferenceForm = "import" | "export-from" | "import-equals" | "import-type-node" | "dynamic-import" | "module-loader-call";

export type GlobalReferenceForm = "property-access" | "element-access" | "destructuring" | "identifier";

export type Hop = { readonly file: string; readonly line: number; readonly specifier: string };

export type BoundaryFailure =
	| {
			readonly kind: "banned-module";
			readonly file: string;
			readonly line: number;
			readonly form: ReferenceForm;
			readonly specifier: string;
			readonly banned: BannedModule;
			readonly via: readonly Hop[];
	  }
	| {
			readonly kind: "banned-global";
			readonly file: string;
			readonly line: number;
			readonly form: GlobalReferenceForm;
			readonly global: BannedGlobal;
			readonly text: string;
			readonly via: readonly Hop[];
	  }
	| {
			readonly kind: "unresolvable-reference";
			readonly file: string;
			readonly line: number;
			readonly form: ReferenceForm;
			readonly text: string;
			readonly via: readonly Hop[];
	  };

export type BoundaryReport = { readonly scanned: readonly string[]; readonly failures: readonly BoundaryFailure[] };

type ModuleRule = { readonly banned: BannedModule; readonly specifier: RegExp; readonly declaration: RegExp };

type LayerRule = { readonly banned: BannedModule; readonly path: RegExp; readonly allowTypeOnly?: boolean };

type BoundaryPolicy = {
	readonly modules: readonly ModuleRule[];
	readonly layers: readonly LayerRule[];
	readonly globals: ReadonlySet<BannedGlobal>;
};

type Reference = {
	readonly form: ReferenceForm;
	readonly at: Node;
	readonly specifier: Node | undefined;
	readonly typeOnly: boolean;
};

type Visit = { readonly file: string; readonly via: readonly Hop[] };

const COMMON_BUILTIN_RULES: readonly ModuleRule[] = [
	{ banned: "node:fs", specifier: /^(?:node:)?fs(?:\/.*)?$/, declaration: /\/node_modules\/@types\/node\/fs(?:\.d\.ts$|\/)/i },
	{
		banned: "node:child_process",
		specifier: /^(?:node:)?child_process$/,
		declaration: /\/node_modules\/@types\/node\/child_process\.d\.ts$/i,
	},
	{ banned: "node:http", specifier: /^(?:node:)?http2?$/, declaration: /\/node_modules\/@types\/node\/http2?\.d\.ts$/i },
	{ banned: "node:https", specifier: /^(?:node:)?https$/, declaration: /\/node_modules\/@types\/node\/https\.d\.ts$/i },
	{ banned: "node:net", specifier: /^(?:node:)?net$/, declaration: /\/node_modules\/@types\/node\/net\.d\.ts$/i },
	{ banned: "bun:ffi", specifier: /^bun:ffi$/, declaration: /\/node_modules\/bun-types\/ffi\.d\.ts$/i },
];

const DOMAIN_MODULE_RULES: readonly ModuleRule[] = [
	{
		banned: "@oh-my-pi/pi-coding-agent",
		specifier: /^@oh-my-pi\/pi-coding-agent(?:\/.*)?$/,
		declaration: /\/node_modules\/@oh-my-pi\/pi-coding-agent\//i,
	},
	{ banned: "@oh-my-pi/pi-ai", specifier: /^@oh-my-pi\/pi-ai(?:\/.*)?$/, declaration: /\/node_modules\/@oh-my-pi\/pi-ai\//i },
	{ banned: "@oh-my-pi/pi-tui", specifier: /^@oh-my-pi\/pi-tui(?:\/.*)?$/, declaration: /\/node_modules\/@oh-my-pi\/pi-tui\//i },
	{ banned: "@oh-my-pi/pi-utils", specifier: /^@oh-my-pi\/pi-utils(?:\/.*)?$/, declaration: /\/node_modules\/@oh-my-pi\/pi-utils\//i },
	{
		banned: "@oh-my-pi/omptype",
		specifier: /^@oh-my-pi\/omptype(?:\/(?!zod(?:\.js)?$).*)?$/,
		declaration: /\/node_modules\/@oh-my-pi\/omptype\/(?!.*\/zod\.(?:d\.ts|ts|js)$)/i,
	},
	{ banned: "@botiverse/oar", specifier: /^@botiverse\/oar(?:\/.*)?$/, declaration: /\/node_modules\/@botiverse\/oar\//i },
	...COMMON_BUILTIN_RULES,
	{ banned: "node:os", specifier: /^(?:node:)?os$/, declaration: /\/node_modules\/@types\/node\/os\.d\.ts$/i },
	{ banned: "bun", specifier: /^bun$/, declaration: /\/node_modules\/bun-types\/bun\.d\.ts$/i },
];

const DOMAIN_LAYER_RULES: readonly LayerRule[] = [
	{ banned: "src/ports", path: /(?:^|\/)src\/ports\// },
	{ banned: "src/runtime", path: /(?:^|\/)src\/runtime\// },
	{ banned: "src/launcher", path: /(?:^|\/)src\/launcher\// },
	{ banned: "src/view", path: /(?:^|\/)src\/view\// },
	{ banned: "src/meerkat/config.ts", path: /(?:^|\/)src\/meerkat\/config\.ts$/ },
	{ banned: "omomp-shared", path: /(?:^|\/)omomp-shared\// },
];

const VIEW_LAYER_RULES: readonly LayerRule[] = [
	{ banned: "src/ports", path: /(?:^|\/)src\/ports\// },
	{ banned: "src/runtime", path: /(?:^|\/)src\/runtime\//, allowTypeOnly: true },
	{ banned: "src/launcher", path: /(?:^|\/)src\/launcher\// },
];

const DOMAIN_POLICY: BoundaryPolicy = {
	modules: DOMAIN_MODULE_RULES,
	layers: DOMAIN_LAYER_RULES,
	globals: new Set<BannedGlobal>(["Bun.spawn", "Bun.spawnSync", "Bun.file", "Bun.write", "Bun.serve", "Bun.$", "fetch", "process.exit"]),
};

const VIEW_POLICY: BoundaryPolicy = {
	modules: COMMON_BUILTIN_RULES,
	layers: VIEW_LAYER_RULES,
	globals: new Set<BannedGlobal>(["Bun.spawn", "Bun.spawnSync", "Bun.write", "Bun.serve", "fetch", "process.exit"]),
};

const BUN_MEMBERS: Readonly<Record<string, BannedGlobal>> = {
	spawn: "Bun.spawn",
	spawnSync: "Bun.spawnSync",
	file: "Bun.file",
	write: "Bun.write",
	serve: "Bun.serve",
	$: "Bun.$",
};

const WATCHED_MEMBERS: ReadonlySet<string> = new Set([...Object.keys(BUN_MEMBERS), "exit", "fetch"]);

const MODULE_LOADERS: Readonly<Record<string, true>> = { Require: true, getBuiltinModule: true };
const TEXT_LIMIT = 120;
const BUN_DECL = /\/node_modules\/bun-types\//i;
const PROCESS_DECL = /\/node_modules\/@types\/node\/process\.d\.ts$/i;
const FETCH_DECL = /\/node_modules\/(?:bun-types|undici-types|@types\/node|typescript\/lib|@typescript\/[^/]+\/lib)\//i;

function normalizePath(file: string): string {
	return file.replaceAll("\\", "/");
}

function snippet(source: SourceFile, node: Node): string {
	return node.getText(source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

function lineOf(source: SourceFile, node: Node): number {
	return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function literalText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	return undefined;
}

function keyText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isIdentifier(node) || isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	if (isComputedPropertyName(node)) return literalText(node.expression);
	return undefined;
}

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function isTypeOnlyImport(node: Node): boolean {
	if (!isImportDeclaration(node)) return false;
	const clause = node.importClause;
	if (clause === undefined) return false;
	if (clause.phaseModifier === SyntaxKind.TypeKeyword) return true;
	if (clause.name !== undefined) return false;
	const bindings = clause.namedBindings;
	return (
		bindings !== undefined && isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)
	);
}

function isTypeOnlyExport(node: Node): boolean {
	if (!isExportDeclaration(node)) return false;
	if (node.isTypeOnly) return true;
	const clause = node.exportClause;
	return clause !== undefined && isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
}

function isInTypePosition(node: Node): boolean {
	for (let current = node.parent; current !== undefined; current = current.parent) {
		if (isTypeNode(current)) return true;
	}
	return false;
}

function isNonValueIdentifier(node: Identifier): boolean {
	const parent = node.parent;
	if (parent === undefined) return false;
	if (isPropertyAccessExpression(parent) && parent.name === node) return true;
	if (isPropertyAssignment(parent) && parent.name === node) return true;
	if (parent.kind === SyntaxKind.PropertySignature || parent.kind === SyntaxKind.MethodSignature) return true;
	if (isPropertyDeclaration(parent) && parent.name === node) return true;
	if (isMethodDeclaration(parent) && parent.name === node) return true;
	if (isGetAccessorDeclaration(parent) && parent.name === node) return true;
	if (isSetAccessorDeclaration(parent) && parent.name === node) return true;
	if (isParameterDeclaration(parent) && parent.name === node) return true;
	if (isVariableDeclaration(parent) && parent.name === node) return true;
	if (isFunctionDeclaration(parent) && parent.name === node) return true;
	if (isClassDeclaration(parent) && parent.name === node) return true;
	if (isInterfaceDeclaration(parent) && parent.name === node) return true;
	if (isTypeAliasDeclaration(parent) && parent.name === node) return true;
	if (isTypeParameterDeclaration(parent) && parent.name === node) return true;
	if (isEnumDeclaration(parent) && parent.name === node) return true;
	if (isEnumMember(parent) && parent.name === node) return true;
	if (isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) return true;
	if (isImportSpecifier(parent) || isImportClause(parent) || isExportSpecifier(parent)) return true;
	if (isLabeledStatement(parent) && parent.label === node) return true;
	if (isBreakOrContinueStatement(parent) && parent.label === node) return true;
	return false;
}

type CollectedNodes = {
	readonly modules: Reference[];
	readonly calls: Node[];
	readonly propertyAccesses: PropertyAccessExpression[];
	readonly elementAccesses: ElementAccessExpression[];
	readonly bindings: BindingElement[];
	readonly identifiers: Identifier[];
};

function collectNodes(source: SourceFile): CollectedNodes {
	const modules: Reference[] = [];
	const calls: Node[] = [];
	const propertyAccesses: PropertyAccessExpression[] = [];
	const elementAccesses: ElementAccessExpression[] = [];
	const bindings: BindingElement[] = [];
	const identifiers: Identifier[] = [];
	const visit = (node: Node): void => {
		if (isImportDeclaration(node)) {
			modules.push({ form: "import", at: node, specifier: node.moduleSpecifier, typeOnly: isTypeOnlyImport(node) });
		} else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
			modules.push({ form: "export-from", at: node, specifier: node.moduleSpecifier, typeOnly: isTypeOnlyExport(node) });
		} else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
			modules.push({ form: "import-equals", at: node, specifier: node.moduleReference.expression, typeOnly: node.isTypeOnly });
		} else if (isImportTypeNode(node)) {
			modules.push({
				form: "import-type-node",
				at: node,
				specifier: isLiteralTypeNode(node.argument) ? node.argument.literal : undefined,
				typeOnly: true,
			});
		} else if (isCallExpression(node)) {
			if (node.expression.kind === SyntaxKind.ImportKeyword) {
				modules.push({ form: "dynamic-import", at: node, specifier: node.arguments[0], typeOnly: false });
			} else {
				calls.push(node);
			}
		} else if (isPropertyAccessExpression(node) && WATCHED_MEMBERS.has(node.name.text) && !isInTypePosition(node)) {
			propertyAccesses.push(node);
		} else if (isElementAccessExpression(node) && !isInTypePosition(node)) {
			const name = literalText(skipParentheses(node.argumentExpression));
			if (name !== undefined && WATCHED_MEMBERS.has(name)) elementAccesses.push(node);
		} else if (isBindingElement(node) && isObjectBindingPattern(node.parent) && !isInTypePosition(node)) {
			const name = keyText(node.propertyName ?? node.name);
			if (name !== undefined && WATCHED_MEMBERS.has(name)) bindings.push(node);
		} else if (
			isIdentifier(node) &&
			(node.text === "fetch" || Object.hasOwn(BUN_MEMBERS, node.text)) &&
			!isInTypePosition(node) &&
			!isNonValueIdentifier(node)
		) {
			identifiers.push(node);
		}
		node.forEachChild(visit);
	};
	visit(source);
	return { modules, calls, propertyAccesses, elementAccesses, bindings, identifiers };
}

async function constituents(type: Type): Promise<readonly Type[]> {
	return type.isUnionType() ? ((await type.getTypes()) ?? []) : [type];
}

async function isBunNamespaceType(checker: Checker, type: Type): Promise<boolean> {
	for (const part of await constituents(type)) {
		const symbol = await part.getSymbol();
		if (symbol?.declarations.some((handle) => BUN_DECL.test(normalizePath(handle.path)))) {
			if (
				(await checker.getPropertyOfType(part, "spawn")) !== undefined &&
				(await checker.getPropertyOfType(part, "version")) !== undefined
			) {
				return true;
			}
		}
	}
	return false;
}

async function isProcessType(type: Type): Promise<boolean> {
	for (const part of await constituents(type)) {
		const symbol = await part.getSymbol();
		if (symbol?.name === "Process" && symbol.declarations.some((handle) => PROCESS_DECL.test(normalizePath(handle.path)))) return true;
	}
	return false;
}

async function classifyMemberAccess(
	checker: Checker,
	receiverType: Type | undefined,
	memberName: string,
	memberSymbol: TsSymbol | undefined,
	allowed: ReadonlySet<BannedGlobal>,
): Promise<BannedGlobal | undefined> {
	if (receiverType === undefined) return undefined;
	const bunGlobal = BUN_MEMBERS[memberName];
	if (bunGlobal !== undefined && allowed.has(bunGlobal)) {
		if (await isBunNamespaceType(checker, receiverType)) {
			const prop = memberSymbol ?? (await propertyOnType(checker, receiverType, memberName));
			if (prop?.declarations.some((handle) => BUN_DECL.test(normalizePath(handle.path)))) return bunGlobal;
		}
	}
	if (memberName === "exit" && allowed.has("process.exit") && (await isProcessType(receiverType))) {
		const prop = memberSymbol ?? (await propertyOnType(checker, receiverType, "exit"));
		if (prop?.declarations.some((handle) => PROCESS_DECL.test(normalizePath(handle.path)))) return "process.exit";
	}
	if (memberName === "fetch" && allowed.has("fetch")) {
		const prop = memberSymbol ?? (await propertyOnType(checker, receiverType, "fetch"));
		if (
			prop !== undefined &&
			prop.declarations.length > 0 &&
			prop.declarations.every((handle) => FETCH_DECL.test(normalizePath(handle.path)))
		) {
			return "fetch";
		}
	}
	return undefined;
}

async function propertyOnType(checker: Checker, type: Type, name: string): Promise<TsSymbol | undefined> {
	for (const part of await constituents(type)) {
		const prop = await checker.getPropertyOfType(part, name);
		if (prop !== undefined) return prop;
	}
	return undefined;
}

async function resolveAlias(checker: Checker, symbol: TsSymbol | undefined): Promise<TsSymbol | undefined> {
	if (symbol === undefined) return undefined;
	return symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

async function checkGlobals(
	checker: Checker,
	source: SourceFile,
	file: string,
	via: readonly Hop[],
	nodes: CollectedNodes,
	allowed: ReadonlySet<BannedGlobal>,
): Promise<BoundaryFailure[]> {
	const failures: BoundaryFailure[] = [];
	for (const access of nodes.propertyAccesses) {
		const receiverType = await checker.getTypeAtLocation(access.expression);
		const memberSymbol = await resolveAlias(checker, await checker.getSymbolAtLocation(access.name));
		const banned = await classifyMemberAccess(checker, receiverType, access.name.text, memberSymbol, allowed);
		if (banned !== undefined) {
			failures.push({
				kind: "banned-global",
				file,
				line: lineOf(source, access),
				form: "property-access",
				global: banned,
				text: snippet(source, access),
				via,
			});
		}
	}
	for (const access of nodes.elementAccesses) {
		const name = literalText(skipParentheses(access.argumentExpression));
		if (name === undefined) continue;
		const receiverType = await checker.getTypeAtLocation(access.expression);
		const banned = await classifyMemberAccess(checker, receiverType, name, undefined, allowed);
		if (banned !== undefined) {
			failures.push({
				kind: "banned-global",
				file,
				line: lineOf(source, access),
				form: "element-access",
				global: banned,
				text: snippet(source, access),
				via,
			});
		}
	}
	for (const binding of nodes.bindings) {
		const name = keyText(binding.propertyName ?? binding.name);
		if (name === undefined) continue;
		const sourceType = await checker.getTypeAtLocation(binding.parent);
		const banned = await classifyMemberAccess(checker, sourceType, name, undefined, allowed);
		if (banned !== undefined) {
			failures.push({
				kind: "banned-global",
				file,
				line: lineOf(source, binding),
				form: "destructuring",
				global: banned,
				text: snippet(source, binding),
				via,
			});
		}
	}
	for (const identifier of nodes.identifiers) {
		const resolved = await resolveAlias(checker, await checker.getSymbolAtLocation(identifier));
		if (resolved === undefined || resolved.declarations.length === 0) continue;
		if (identifier.text === "fetch" && allowed.has("fetch")) {
			if (resolved.declarations.every((handle) => FETCH_DECL.test(normalizePath(handle.path)))) {
				failures.push({
					kind: "banned-global",
					file,
					line: lineOf(source, identifier),
					form: "identifier",
					global: "fetch",
					text: snippet(source, identifier),
					via,
				});
			}
			continue;
		}
		const bunGlobal = BUN_MEMBERS[identifier.text];
		if (bunGlobal !== undefined && allowed.has(bunGlobal)) {
			if (resolved.declarations.every((handle) => BUN_DECL.test(normalizePath(handle.path)))) {
				failures.push({
					kind: "banned-global",
					file,
					line: lineOf(source, identifier),
					form: "identifier",
					global: bunGlobal,
					text: snippet(source, identifier),
					via,
				});
			}
		}
	}
	return failures;
}

async function loaderCalls(checker: Checker, calls: readonly Node[]): Promise<Reference[]> {
	const callees = calls.flatMap((call) => (isCallExpression(call) ? [call.expression] : []));
	if (callees.length === 0) return [];
	const types = await checker.getTypeAtLocation(callees);
	const found: Reference[] = [];
	for (const [index, type] of types.entries()) {
		const symbol = await type?.getSymbol();
		const call = calls[index];
		if (symbol === undefined || !Object.hasOwn(MODULE_LOADERS, symbol.name) || call === undefined || !isCallExpression(call)) continue;
		if (!symbol.declarations.some((handle) => normalizePath(handle.path).includes("/node_modules/"))) continue;
		found.push({ form: "module-loader-call", at: call, specifier: call.arguments[0], typeOnly: false });
	}
	return found;
}

async function repositoryTarget(project: Project, root: string, module: TsSymbol): Promise<string | undefined> {
	for (const handle of module.declarations) {
		if (normalizePath(handle.path).includes("/node_modules/")) continue;
		const declaration = await handle.resolve(project);
		if (declaration?.kind !== SyntaxKind.SourceFile) continue;
		const file = declaration.getSourceFile().fileName;
		if (!relativePosix(root, file).startsWith("..")) return file;
	}
	return undefined;
}

export function domainScope(root: string): string[] {
	return [...new Bun.Glob("src/domain/**/*.ts").scanSync({ cwd: root })].map((file) => path.join(root, file)).sort();
}

export function viewScope(root: string): string[] {
	return [...new Bun.Glob("src/view/**/*.ts").scanSync({ cwd: root })].map((file) => path.join(root, file)).sort();
}

async function checkBoundary(
	projects: TsProjects,
	root: string,
	scope: readonly string[],
	policy: BoundaryPolicy,
): Promise<BoundaryReport> {
	const project = await projects.open(scope);
	const failures: BoundaryFailure[] = [];
	const seen = new Set<string>();
	const queue: Visit[] = scope.map((file) => ({ file, via: [] }));
	for (let visit = queue.shift(); visit !== undefined; visit = queue.shift()) {
		if (seen.has(visit.file)) continue;
		seen.add(visit.file);
		const source = await project.program.getSourceFile(visit.file);
		if (source === undefined) throw new Error(`TypeScript has no source for ${visit.file}`);
		const file = relativePosix(root, visit.file);
		const nodes = collectNodes(source);
		failures.push(...(await checkGlobals(project.checker, source, file, visit.via, nodes, policy.globals)));
		for (const reference of [...nodes.modules, ...(await loaderCalls(project.checker, nodes.calls))]) {
			const line = lineOf(source, reference.at);
			const specifier = literalText(reference.specifier);
			if (specifier === undefined || reference.specifier === undefined) {
				failures.push({
					kind: "unresolvable-reference",
					file,
					line,
					form: reference.form,
					text: snippet(source, reference.at),
					via: visit.via,
				});
				continue;
			}
			const module = await project.checker.getSymbolAtLocation(reference.specifier);
			const declared = (module?.declarations ?? []).map((handle) => normalizePath(handle.path));
			const bannedModule = policy.modules.find(
				(rule) => rule.specifier.test(specifier) || declared.some((declaration) => rule.declaration.test(declaration)),
			)?.banned;
			if (bannedModule !== undefined) {
				failures.push({ kind: "banned-module", file, line, form: reference.form, specifier, banned: bannedModule, via: visit.via });
				continue;
			}
			if (module === undefined || declared.length === 0) {
				failures.push({ kind: "unresolvable-reference", file, line, form: reference.form, text: specifier, via: visit.via });
				continue;
			}
			const target = await repositoryTarget(project, root, module);
			if (target !== undefined) {
				const targetRelative = relativePosix(root, target);
				const layerRule = policy.layers.find((rule) => rule.path.test(targetRelative));
				if (layerRule !== undefined) {
					if (layerRule.allowTypeOnly === true && reference.typeOnly) continue;
					failures.push({
						kind: "banned-module",
						file,
						line,
						form: reference.form,
						specifier,
						banned: layerRule.banned,
						via: visit.via,
					});
					continue;
				}
				queue.push({ file: target, via: [...visit.via, { file, line, specifier }] });
			}
		}
	}
	return {
		scanned: [...seen].map((file) => relativePosix(root, file)).sort(),
		failures: failures.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1)),
	};
}

export function checkDomainBoundary(projects: TsProjects, root: string, scope: readonly string[]): Promise<BoundaryReport> {
	return checkBoundary(projects, root, scope, DOMAIN_POLICY);
}

export function checkViewBoundary(projects: TsProjects, root: string, scope: readonly string[]): Promise<BoundaryReport> {
	return checkBoundary(projects, root, scope, VIEW_POLICY);
}
