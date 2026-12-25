import { join } from "node:path";
import type { BindingElement, CallExpression, Expression, Identifier, Node, SourceFile } from "typescript/unstable/ast";
import { NodeFlags, SyntaxKind } from "typescript/unstable/ast";
import {
	isBindingElement,
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportTypeNode,
	isLiteralTypeNode,
	isObjectBindingPattern,
	isPropertyAccessExpression,
	isStringLiteral,
	isVariableDeclaration,
	isVariableDeclarationList,
} from "typescript/unstable/ast/is";
import { API, type Project, SymbolFlags, type Symbol as TsSymbol } from "typescript/unstable/async";
import type { FileSystem } from "typescript/unstable/fs";

export type GateName = "contract_boundary" | "process_spawn" | "harness_neutrality";
export type GateViolation = { readonly gate: GateName; readonly file: string; readonly line: number; readonly message: string };
export type SpawnHome = { readonly kind: "omp_argv"; readonly builder: string } | { readonly kind: "reviewed"; readonly purpose: string };
export type GateConfig = {
	readonly tsconfig: string;
	readonly productionDir: string;
	readonly contractRoot: string;
	readonly contractEntry: string;
	readonly spawnHomes: ReadonlyMap<string, SpawnHome>;
	readonly harnessNeutral: { readonly files: readonly string[]; readonly names: readonly string[]; readonly modules: readonly string[] };
	readonly fs?: FileSystem;
};

const BUN_SPAWNERS: Record<string, true> = { spawn: true, spawnSync: true, $: true };

const norm = (path: string): string => path.toLowerCase();
const isUnder = (file: string, dir: string): boolean => norm(file).startsWith(`${norm(dir)}/`);

function spawnPrimitive(symbol: TsSymbol): string | null {
	for (const decl of symbol.declarations) {
		const path = norm(decl.path);
		if (path.endsWith("/@types/node/child_process.d.ts") && (symbol.flags & SymbolFlags.Function) !== 0) {
			return `node:child_process ${symbol.name}`;
		}
		if (path.includes("/bun-types/") && decl.kind === SyntaxKind.FunctionDeclaration && BUN_SPAWNERS[symbol.name] === true) {
			return `Bun.${symbol.name}`;
		}
	}
	return null;
}

function moduleSpecifier(node: Node): Node | null {
	if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier !== undefined) return node.moduleSpecifier;
	if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
	if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) return node.argument.literal;
	if (isCallExpression(node)) {
		const callee = node.expression;
		const dynamic = callee.kind === SyntaxKind.ImportKeyword || (isIdentifier(callee) && callee.text === "require");
		if (dynamic && node.arguments[0] !== undefined) return node.arguments[0];
	}
	return null;
}

function directCall(node: Identifier): CallExpression | null {
	const callee: Node = isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
	return isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : null;
}

async function resolveAlias(project: Project, symbol: TsSymbol | undefined): Promise<TsSymbol | undefined> {
	if (symbol === undefined) return undefined;
	return (symbol.flags & SymbolFlags.Alias) !== 0 ? project.checker.getAliasedSymbol(symbol) : symbol;
}

async function destructured(project: Project, element: BindingElement): Promise<TsSymbol | undefined> {
	if (!isObjectBindingPattern(element.parent)) return undefined;
	const key = element.propertyName ?? element.name;
	if (key === undefined || (!isIdentifier(key) && !isStringLiteral(key))) return undefined;
	const type = await project.checker.getTypeAtLocation(element.parent);
	return type === undefined ? undefined : project.checker.getPropertyOfType(type, key.text);
}

async function constInitializer(project: Project, id: Identifier): Promise<Expression | undefined> {
	const decl = await (await project.checker.getSymbolAtLocation(id))?.valueDeclaration?.resolve(project);
	if (decl === undefined || !isVariableDeclaration(decl) || !isVariableDeclarationList(decl.parent)) return undefined;
	return (decl.parent.flags & NodeFlags.Const) !== 0 ? decl.initializer : undefined;
}

async function argvFromBuilder(project: Project, arg: Expression | undefined, builder: string): Promise<boolean> {
	if (arg === undefined) return false;
	const source = isIdentifier(arg) ? await constInitializer(project, arg) : arg;
	if (source === undefined || !isCallExpression(source)) return false;
	const target = await resolveAlias(project, await project.checker.getSymbolAtLocation(source.expression));
	return target?.name === builder && (target.flags & SymbolFlags.Function) !== 0;
}

export async function checkGates(config: GateConfig): Promise<readonly GateViolation[]> {
	const api = new API({ cwd: config.productionDir, ...(config.fs !== undefined ? { fs: config.fs } : {}) });
	try {
		const snapshot = await api.updateSnapshot({ openProjects: [config.tsconfig] });
		const project = snapshot.getProject(config.tsconfig) ?? snapshot.getProjects()[0];
		if (project === undefined) throw new Error(`no TypeScript project for ${config.tsconfig}`);
		const homes = new Map([...config.spawnHomes].map(([file, home]) => [norm(file), home]));
		const usedHomes = new Set<string>();
		const neutralFiles = new Set(config.harnessNeutral.files.map(norm));
		const harnessModules = new Set(config.harnessNeutral.modules.map(norm));
		const uncheckedNeutral = new Set(neutralFiles);
		const violations: GateViolation[] = [];
		const seen = new Set<string>();
		const report = (sf: SourceFile, gate: GateName, node: Node, message: string): void => {
			const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
			const key = `${gate}|${sf.fileName}|${line}`;
			if (seen.has(key)) return;
			seen.add(key);
			violations.push({ gate, file: sf.fileName, line, message });
		};

		for (const fileName of await project.program.getSourceFileNames()) {
			if (!isUnder(fileName, config.productionDir)) continue;
			const sf = await project.program.getSourceFile(fileName);
			if (sf === undefined) continue;
			const home = homes.get(norm(sf.fileName));
			const specifiers: Node[] = [];
			const identifiers: Identifier[] = [];
			const neutral = neutralFiles.has(norm(sf.fileName));
			uncheckedNeutral.delete(norm(sf.fileName));
			const visit = (node: Node): void => {
				const specifier = moduleSpecifier(node);
				if (specifier !== null) specifiers.push(specifier);
				if (isIdentifier(node)) identifiers.push(node);
				if (neutral && isStringLiteral(node) && config.harnessNeutral.names.includes(node.text)) {
					report(sf, "harness_neutrality", node, `names the harness "${node.text}"; read its strategy instead`);
				}
				node.forEachChild(visit);
			};
			visit(sf);

			const modules = await project.checker.getSymbolAtLocation(specifiers);
			for (const [i, specifier] of specifiers.entries()) {
				const decl = modules[i]?.declarations[0];
				const target = decl !== undefined && decl.kind === SyntaxKind.SourceFile ? decl.path : null;
				if (target === null) {
					if (!isStringLiteral(specifier) || specifier.text.includes("gh-contract")) {
						report(sf, "contract_boundary", specifier, `module specifier ${specifier.getText(sf)} cannot be resolved statically`);
					}
				} else if (isUnder(target, config.contractRoot) && norm(target) !== norm(config.contractEntry)) {
					report(sf, "contract_boundary", specifier, `imports gh-contract internals ${target}; use ${config.contractEntry}`);
				} else if (neutral && harnessModules.has(norm(target))) {
					report(sf, "harness_neutrality", specifier, `imports ${target}, which belongs to one harness`);
				}
			}

			const symbols = await project.checker.getSymbolAtLocation(identifiers);
			for (const [i, node] of identifiers.entries()) {
				const symbol =
					isBindingElement(node.parent) && node.parent.name === node
						? await destructured(project, node.parent)
						: await resolveAlias(project, symbols[i]);
				const primitive = symbol === undefined ? null : spawnPrimitive(symbol);
				if (primitive === null) continue;
				if (home === undefined) {
					report(sf, "process_spawn", node, `${primitive} outside the process spawn homes`);
					continue;
				}
				usedHomes.add(norm(sf.fileName));
				const call = directCall(node);
				if (home.kind === "omp_argv" && (call === null || !(await argvFromBuilder(project, call.arguments[0], home.builder)))) {
					report(sf, "process_spawn", node, `${primitive} in the omp home must be called with argv from ${home.builder}()`);
				}
			}
		}
		for (const file of config.spawnHomes.keys()) {
			if (!usedHomes.has(norm(file)))
				violations.push({ gate: "process_spawn", file, line: 1, message: "spawn home without any process spawn" });
		}
		for (const file of uncheckedNeutral) violations.push({ gate: "harness_neutrality", file, line: 1, message: "no such source file" });
		return violations;
	} finally {
		await api.close();
	}
}

export function overlayFileSystem(dir: string, files: Readonly<Record<string, string>>): FileSystem {
	const virtual = new Map(Object.entries(files).map(([name, text]) => [norm(join(dir, name)), text]));
	return {
		readFile: (fileName) => virtual.get(norm(fileName)),
		fileExists: (fileName) => (virtual.has(norm(fileName)) ? true : undefined),
		directoryExists: (name) => (norm(name) === norm(dir) ? true : undefined),
		getAccessibleEntries: (name) => (norm(name) === norm(dir) ? { files: Object.keys(files), directories: [] } : undefined),
	};
}
