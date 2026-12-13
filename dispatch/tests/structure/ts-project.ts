import path from "node:path";
import { API, type Project } from "typescript/unstable/async";

export type TsProjects = {
	open(files: readonly string[]): Promise<Project>;
	close(): Promise<void>;
};

export function relativePosix(root: string, file: string): string {
	return path.relative(root, file).split(path.sep).join("/");
}

export function openTsProjects(root: string, virtualFiles: ReadonlyMap<string, string> = new Map()): TsProjects {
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
		async open(scope) {
			const config = path.join(root, `.structure-${opened++}.tsconfig.json`);
			files.set(
				config,
				JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { noEmit: true, skipLibCheck: true }, include: [], files: scope }),
			);
			const project = (await api.updateSnapshot({ openProjects: [config] })).getProject(config);
			if (project === undefined) throw new Error(`TypeScript opened no project for ${config}`);
			return project;
		},
		close: () => api.close(),
	};
}
