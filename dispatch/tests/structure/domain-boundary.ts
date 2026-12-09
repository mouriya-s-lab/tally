import path from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportTypeNode,
	isLiteralTypeNode,
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import { API, type Checker, type Project, type Symbol as TsSymbol } from "typescript/unstable/async";

export type BannedModule = "@oh-my-pi/pi-coding-agent" | "node:fs" | "node:child_process";

export type ReferenceForm = "import" | "export-from" | "import-equals" | "import-type-node" | "dynamic-import" | "module-loader-call";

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
			readonly kind: "unresolvable-reference";
			readonly file: string;
			readonly line: number;
			readonly form: ReferenceForm;
			readonly text: string;
			readonly via: readonly Hop[];
	  };

export type BoundaryReport = { readonly scanned: readonly string[]; readonly failures: readonly BoundaryFailure[] };

export type BoundaryChecker = {
	check(scope: readonly string[]): Promise<BoundaryReport>;
	close(): Promise<void>;
};

type Rule = { readonly banned: BannedModule; readonly specifier: RegExp; readonly declaration: RegExp };

type Reference = {
	readonly form: ReferenceForm;
	readonly at: Node;
	readonly specifier: Node | undefined;
};

type Visit = { readonly file: string; readonly via: readonly Hop[] };

const RULES: readonly Rule[] = [
	{
		banned: "@oh-my-pi/pi-coding-agent",
		specifier: /^@oh-my-pi\/pi-coding-agent(?:\/.*)?$/,
		declaration: /\/node_modules\/@oh-my-pi\/pi-coding-agent\//i,
	},
	{ banned: "node:fs", specifier: /^(?:node:)?fs(?:\/.*)?$/, declaration: /\/node_modules\/@types\/node\/fs(?:\.d\.ts$|\/)/i },
	{
		banned: "node:child_process",
		specifier: /^(?:node:)?child_process$/,
		declaration: /\/node_modules\/@types\/node\/child_process\.d\.ts$/i,
	},
];

const MODULE_LOADERS: Readonly<Record<string, true>> = { Require: true, getBuiltinModule: true };
const TEXT_LIMIT = 120;

function literalText(node: Node | undefined): string | undefined {
	if (node === undefined) return undefined;
	if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
	return undefined;
}

function referencesOf(source: SourceFile): { readonly modules: Reference[]; readonly calls: Node[] } {
	const modules: Reference[] = [];
	const calls: Node[] = [];
	const visit = (node: Node): void => {
		if (isImportDeclaration(node)) modules.push({ form: "import", at: node, specifier: node.moduleSpecifier });
		else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined)
			modules.push({ form: "export-from", at: node, specifier: node.moduleSpecifier });
		else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference))
			modules.push({ form: "import-equals", at: node, specifier: node.moduleReference.expression });
		else if (isImportTypeNode(node))
			modules.push({ form: "import-type-node", at: node, specifier: isLiteralTypeNode(node.argument) ? node.argument.literal : undefined });
		else if (isCallExpression(node)) {
			if (node.expression.kind === SyntaxKind.ImportKeyword)
				modules.push({ form: "dynamic-import", at: node, specifier: node.arguments[0] });
			else calls.push(node);
		}
		node.forEachChild(visit);
	};
	visit(source);
	return { modules, calls };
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
		if (!symbol.declarations.some((handle) => handle.path.replaceAll("\\", "/").includes("/node_modules/"))) continue;
		found.push({ form: "module-loader-call", at: call, specifier: call.arguments[0] });
	}
	return found;
}

function relativePosix(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}

async function repositoryTarget(project: Project, root: string, module: TsSymbol): Promise<string | undefined> {
	for (const handle of module.declarations) {
		if (handle.path.replaceAll("\\", "/").includes("/node_modules/")) continue;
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

export function openBoundaryChecker(root: string, virtualFiles: ReadonlyMap<string, string> = new Map()): BoundaryChecker {
	const files = new Map(virtualFiles);
	const directories = new Set<string>();
	for (const file of virtualFiles.keys()) {
		for (let dir = path.dirname(file); dir.startsWith(root) && dir !== root; dir = path.dirname(dir)) directories.add(dir);
	}
	const api = new API({
		cwd: root,
		fs: {
			readFile: (file) => files.get(file),
			fileExists: (file) => (files.has(file) ? true : undefined),
			directoryExists: (dir) => (directories.has(dir) ? true : undefined),
		},
	});
	let opened = 0;
	return {
		async check(scope) {
			const config = path.join(root, `.domain-boundary-${opened++}.tsconfig.json`);
			files.set(
				config,
				JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { noEmit: true, skipLibCheck: true }, include: [], files: scope }),
			);
			const project = (await api.updateSnapshot({ openProjects: [config] })).getProject(config);
			if (project === undefined) throw new Error(`TypeScript opened no project for ${config}`);
			const failures: BoundaryFailure[] = [];
			const seen = new Set<string>();
			const queue: Visit[] = scope.map((file) => ({ file, via: [] }));
			for (let visit = queue.shift(); visit !== undefined; visit = queue.shift()) {
				if (seen.has(visit.file)) continue;
				seen.add(visit.file);
				const source = await project.program.getSourceFile(visit.file);
				if (source === undefined) throw new Error(`TypeScript has no source for ${visit.file}`);
				const file = relativePosix(root, visit.file);
				const { modules, calls } = referencesOf(source);
				for (const reference of [...modules, ...(await loaderCalls(project.checker, calls))]) {
					const line = source.getLineAndCharacterOfPosition(reference.at.getStart(source)).line + 1;
					const specifier = literalText(reference.specifier);
					if (specifier === undefined || reference.specifier === undefined) {
						const text = reference.at.getText(source).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
						failures.push({ kind: "unresolvable-reference", file, line, form: reference.form, text, via: visit.via });
						continue;
					}
					const module = await project.checker.getSymbolAtLocation(reference.specifier);
					const declared = (module?.declarations ?? []).map((handle) => handle.path.replaceAll("\\", "/"));
					const banned = RULES.find(
						(rule) => rule.specifier.test(specifier) || declared.some((declaration) => rule.declaration.test(declaration)),
					)?.banned;
					if (banned !== undefined) {
						failures.push({ kind: "banned-module", file, line, form: reference.form, specifier, banned, via: visit.via });
						continue;
					}
					if (module === undefined || declared.length === 0) {
						failures.push({ kind: "unresolvable-reference", file, line, form: reference.form, text: specifier, via: visit.via });
						continue;
					}
					const target = await repositoryTarget(project, root, module);
					if (target !== undefined) queue.push({ file: target, via: [...visit.via, { file, line, specifier }] });
				}
			}
			files.delete(config);
			return {
				scanned: [...seen].map((file) => relativePosix(root, file)).sort(),
				failures: failures.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1)),
			};
		},
		close: () => api.close(),
	};
}
