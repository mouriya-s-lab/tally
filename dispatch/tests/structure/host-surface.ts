import path from "node:path";
import type { Node } from "typescript/unstable/ast";
import { SyntaxKind } from "typescript/unstable/ast";
import {
	isClassDeclaration,
	isGetAccessorDeclaration,
	isIdentifier,
	isImportDeclaration,
	isImportSpecifier,
	isMethodDeclaration,
	isNamedImports,
	isNamespaceImport,
	isPropertyAccessExpression,
	isSetAccessorDeclaration,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import { type Project, SignatureKind, SymbolFlags } from "typescript/unstable/async";
import { relativePosix, type TsProjects } from "./ts-project.ts";

export type BindingKind = "class" | "function" | "value" | "module";

export type HostBinding = { readonly module: string; readonly name: string; readonly kind: BindingKind; readonly site: string };

export type HostMember = {
	readonly module: string;
	readonly owner: string;
	readonly member: string;
	readonly placement: "prototype" | "static";
	readonly access: "method" | "accessor";
	readonly site: string;
};

export type HostSurface = { readonly bindings: readonly HostBinding[]; readonly members: readonly HostMember[] };

const HOST_SCOPE = "@oh-my-pi/";
const HOST_PATH = /\/node_modules\/(@oh-my-pi\/[^/]+)\/(?:dist\/types\/|dist\/|src\/)?(.+?)(?:\.d)?\.[cm]?[jt]sx?$/i;

export function productionFiles(root: string): string[] {
	const globs = ["index.ts", "src/**/*.ts", "omomp-shared/**/*.ts"];
	return globs.flatMap((glob) => [...new Bun.Glob(glob).scanSync({ cwd: root })].map((file) => path.join(root, file))).sort();
}

async function bindingKind(project: Project, name: Node): Promise<BindingKind> {
	const alias = await project.checker.getSymbolAtLocation(name);
	if (alias === undefined) throw new Error(`TypeScript resolved no symbol for the import ${name.getText()}`);
	const target = alias.flags & SymbolFlags.Alias ? await project.checker.getAliasedSymbol(alias) : alias;
	if (target.flags & SymbolFlags.Class) return "class";
	if (target.flags & SymbolFlags.Function) return "function";
	const type = await project.checker.getTypeOfSymbol(target);
	if (type === undefined) return "value";
	if ((await project.checker.getSignaturesOfType(type, SignatureKind.Construct)).length > 0) return "class";
	if ((await project.checker.getSignaturesOfType(type, SignatureKind.Call)).length > 0) return "function";
	return "value";
}

function hostModule(declarationPath: string): string | undefined {
	const [, pkg, subpath] = HOST_PATH.exec(declarationPath.replaceAll("\\", "/")) ?? [];
	if (pkg === undefined || subpath === undefined) return undefined;
	return subpath === "index" ? pkg : `${pkg}/${subpath.replace(/\/index$/, "")}`;
}

function classMember(declaration: Node, site: string): HostMember | undefined {
	if (!isMethodDeclaration(declaration) && !isGetAccessorDeclaration(declaration) && !isSetAccessorDeclaration(declaration))
		return undefined;
	const owner = declaration.parent;
	if (!isClassDeclaration(owner) || owner.name === undefined) return undefined;
	const module = hostModule(declaration.getSourceFile().fileName);
	if (module === undefined) return undefined;
	const named = declaration.name;
	const member = isIdentifier(named) || isStringLiteral(named) ? named.text : undefined;
	if (member === undefined) return undefined;
	const placement = declaration.modifiers?.some((modifier) => modifier.kind === SyntaxKind.StaticKeyword) ? "static" : "prototype";
	return { module, owner: owner.name.text, member, placement, access: isMethodDeclaration(declaration) ? "method" : "accessor", site };
}

export async function hostSurface(projects: TsProjects, root: string, files: readonly string[]): Promise<HostSurface> {
	const project = await projects.open(files);
	const bindings = new Map<string, HostBinding>();
	const members = new Map<string, HostMember>();
	const resolved = new Map<string, Node | undefined>();
	for (const absolute of files) {
		const source = await project.program.getSourceFile(absolute);
		if (source === undefined) throw new Error(`TypeScript has no source for ${absolute}`);
		const file = relativePosix(root, absolute);
		const siteOf = (node: Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
		const accesses: Node[] = [];
		const imports: Node[] = [];
		const visit = (node: Node): void => {
			if (isImportDeclaration(node)) imports.push(node);
			else if (isPropertyAccessExpression(node)) accesses.push(node);
			node.forEachChild(visit);
		};
		visit(source);
		for (const declaration of imports) {
			if (!isImportDeclaration(declaration) || !isStringLiteral(declaration.moduleSpecifier)) continue;
			const module = declaration.moduleSpecifier.text;
			if (!module.startsWith(HOST_SCOPE)) continue;
			const clause = declaration.importClause;
			const add = (name: string, kind: BindingKind) => {
				if (!bindings.has(`${module}\u0000${name}`))
					bindings.set(`${module}\u0000${name}`, { module, name, kind, site: siteOf(declaration) });
			};
			if (clause === undefined) {
				add("*", "module");
				continue;
			}
			if (clause.phaseModifier === SyntaxKind.TypeKeyword) continue;
			if (clause.name !== undefined) add("default", await bindingKind(project, clause.name));
			const named = clause.namedBindings;
			if (named !== undefined && isNamespaceImport(named)) add("*", "module");
			if (named === undefined || !isNamedImports(named)) continue;
			for (const element of named.elements) {
				if (!isImportSpecifier(element) || element.isTypeOnly) continue;
				add((element.propertyName ?? element.name).getText(), await bindingKind(project, element.name));
			}
		}
		const names = accesses.flatMap((access) => (isPropertyAccessExpression(access) ? [access.name] : []));
		const symbols = names.length === 0 ? [] : await project.checker.getSymbolAtLocation(names);
		for (const [index, symbol] of symbols.entries()) {
			const access = accesses[index];
			if (symbol === undefined || access === undefined) continue;
			for (const handle of symbol.declarations) {
				const declarationPath = handle.path.replaceAll("\\", "/");
				if (!declarationPath.includes(`/node_modules/${HOST_SCOPE}`)) continue;
				const key = `${declarationPath}\u0000${handle.index}`;
				if (!resolved.has(key)) resolved.set(key, await handle.resolve(project));
				const declaration = resolved.get(key);
				if (declaration === undefined) continue;
				const member = classMember(declaration, siteOf(access));
				if (member === undefined) continue;
				const memberKey = `${member.module}\u0000${member.owner}\u0000${member.placement}\u0000${member.member}`;
				if (!members.has(memberKey)) members.set(memberKey, member);
			}
		}
	}
	const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
	return {
		bindings: [...bindings.values()].sort((left, right) => order(`${left.module} ${left.name}`, `${right.module} ${right.name}`)),
		members: [...members.values()].sort((left, right) =>
			order(`${left.module} ${left.owner} ${left.member}`, `${right.module} ${right.owner} ${right.member}`),
		),
	};
}
