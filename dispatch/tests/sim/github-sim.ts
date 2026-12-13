import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import { type Args, evaluate, type Node, paginate, QueryError, type Value } from "./graphql.ts";

const ciStateSchema = z.enum(["PENDING", "SUCCESS", "FAILURE"]);
export type CiState = z.infer<typeof ciStateSchema>;
const repoSchema = z.object({
	owner: z.string(),
	name: z.string(),
	defaultBranch: z.string(),
	requiredChecks: z.array(z.string()),
	ciDefault: ciStateSchema.optional(),
	ciFailMarker: z.string().nullable().optional(),
});
export type SimRepo = z.infer<typeof repoSchema>;
const childRefSchema = z.object({ owner: z.string(), name: z.string(), number: z.number() });
export type SimIssueRef = z.infer<typeof childRefSchema>;
export type SimChildInput = number | SimIssueRef;
const childSchema = z.union([z.number(), childRefSchema]);
const eventSchema = z.object({ kind: z.enum(["closed", "reopened"]), id: z.string(), createdAt: z.string() });
type SimEvent = z.infer<typeof eventSchema>;
const commentSchema = z.object({ id: z.number(), body: z.string(), author: z.string(), createdAt: z.string() });
const issueSchema = z.object({
	id: z.number(),
	repo: z.string(),
	number: z.number(),
	title: z.string(),
	body: z.string(),
	state: z.enum(["OPEN", "CLOSED"]),
	author: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	events: z.array(eventSchema),
	children: z.array(childSchema),
	comments: z.array(commentSchema),
});
export type SimIssue = z.infer<typeof issueSchema>;
const projectItemSchema = z.object({
	id: z.string(),
	repo: z.string(),
	number: z.number(),
	status: z.string().nullable(),
	history: z.array(z.string()),
});
const prSchema = z.object({
	repo: z.string(),
	headRepo: z.string().optional(),
	number: z.number(),
	headBranch: z.string(),
	base: z.string(),
	title: z.string(),
	body: z.string(),
	author: z.string(),
	state: z.enum(["OPEN", "CLOSED", "MERGED"]),
	lastHead: z.string(),
	mergeCommit: z.string().nullable(),
	mergedAt: z.string().nullable(),
	updatedAt: z.string(),
});
export type SimPr = z.infer<typeof prSchema>;
const stateSchema = z.object({
	viewer: z.string(),
	nextNumber: z.number(),
	nextNumbers: z.record(z.string(), z.number()),
	nextIssueId: z.number(),
	nextEvent: z.number(),
	repos: z.record(z.string(), repoSchema),
	issues: z.array(issueSchema),
	prs: z.array(prSchema),
	ci: z.record(z.string(), ciStateSchema),
	ciDefault: ciStateSchema,
	ciFailMarker: z.string().nullable(),
	mergeableUnknown: z.array(z.string()),
	mergeFailures: z.number(),
	nextComment: z.number(),
	project: z.object({ owner: z.string(), number: z.number(), items: z.array(projectItemSchema) }),
	commentHold: z
		.object({ skip: z.number(), at: z.enum(["beforeWrite", "afterWrite"]), arrived: z.string(), release: z.string(), drop: z.string() })
		.nullable(),
});
export type SimState = z.infer<typeof stateSchema>;
const payloadSchema = z.record(z.string(), z.unknown());

export type SimCommentSeed = { readonly body: string; readonly author?: string };
export type SimIssueSeed = {
	readonly repo?: string;
	readonly number?: number;
	readonly title: string;
	readonly body?: string;
	readonly state?: "OPEN" | "CLOSED";
	readonly author?: string;
	readonly children?: readonly SimChildInput[];
	readonly comments?: readonly SimCommentSeed[];
};
export type SimRepoRecordEntry = {
	readonly defaultBranch?: string;
	readonly files: Record<string, string>;
	readonly requiredChecks?: readonly string[];
	readonly ciDefault?: CiState;
	readonly failMarker?: string | null;
	readonly ciFailMarker?: string | null;
	readonly issues?: readonly Omit<SimIssueSeed, "repo">[];
};
export type SimRepoArrayEntry = SimRepo & {
	readonly files: Record<string, string>;
	readonly failMarker?: string | null;
	readonly issues?: readonly Omit<SimIssueSeed, "repo">[];
};
export type GitHubSeed = {
	readonly viewer?: string;
	readonly repos: readonly SimRepoArrayEntry[] | Record<string, SimRepoRecordEntry>;
	readonly issues?: readonly (SimIssueSeed & { readonly repo: string })[];
	readonly ciDefault?: CiState;
	readonly ciFailMarker?: string | null;
	readonly mergeFailures?: number;
	readonly project?: { readonly owner: string; readonly number: number };
	readonly commentHold?: SimState["commentHold"];
};

const SCRIPT = fileURLToPath(import.meta.url);
const remoteOf = (dir: string, repo: string) => join(dir, "remotes", `${repo}.git`);
const now = () => new Date().toISOString();

function splitRepo(repo: string): { owner: string; name: string } {
	const slash = repo.indexOf("/");
	if (slash <= 0 || slash === repo.length - 1 || repo.indexOf("/", slash + 1) >= 0)
		throw new Error(`Invalid repository key ${JSON.stringify(repo)}`);
	return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) };
}

function normalizeChild(parentRepo: string, child: SimChildInput): SimIssueRef {
	if (typeof child === "number") {
		const { owner, name } = splitRepo(parentRepo);
		return { owner, name, number: child };
	}
	return { owner: child.owner, name: child.name, number: child.number };
}

function sameChildRef(left: SimIssueRef, right: SimIssueRef): boolean {
	return (
		left.owner.toLowerCase() === right.owner.toLowerCase() &&
		left.name.toLowerCase() === right.name.toLowerCase() &&
		left.number === right.number
	);
}

function findRepoKey(state: SimState, repo: string): string | null {
	if (state.repos[repo]) return repo;
	const lower = repo.toLowerCase();
	return Object.keys(state.repos).find((key) => key.toLowerCase() === lower) ?? null;
}

function canonicalRepo(state: SimState, repo: string): string {
	return findRepoKey(state, repo) ?? repo;
}

function allocateNumber(state: SimState, repo: string): number {
	const used = new Set<number>([
		...state.issues.filter((item) => item.repo.toLowerCase() === repo.toLowerCase()).map((item) => item.number),
		...state.prs.filter((item) => item.repo.toLowerCase() === repo.toLowerCase()).map((item) => item.number),
	]);
	let next = state.nextNumbers[repo] ?? 1;
	while (used.has(next)) next++;
	state.nextNumbers[repo] = next + 1;
	state.nextNumber = Math.max(state.nextNumber, next + 1);
	return next;
}

export function git(cwd: string, args: string[], allowFailure = false): { code: number; stdout: string; stderr: string } {
	const run = Bun.spawnSync(["git", ...args], {
		cwd,
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "sim",
			GIT_AUTHOR_EMAIL: "sim@local",
			GIT_COMMITTER_NAME: "sim",
			GIT_COMMITTER_EMAIL: "sim@local",
		},
	});
	const result = { code: run.exitCode ?? -1, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
	if (result.code !== 0 && !allowFailure) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
	return result;
}

export function readState(dir: string): SimState {
	return stateSchema.parse(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));
}

export function withState<T>(dir: string, work: (state: SimState) => T): T {
	const lock = join(dir, "lock");
	for (let attempt = 0; ; attempt++) {
		try {
			mkdirSync(lock);
			break;
		} catch {
			if (attempt > 2000) throw new Error("Simulated GitHub lock timed out");
			Bun.sleepSync(5);
		}
	}
	try {
		const file = join(dir, "state.json");
		const state = stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
		const result = work(state);
		writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 1));
		renameSync(`${file}.tmp`, file);
		return result;
	} finally {
		rmdirSync(lock);
	}
}

export function seedGitHub(dir: string, seed: GitHubSeed): string {
	mkdirSync(join(dir, "bin"), { recursive: true });
	const viewer = seed.viewer ?? "sim";
	const repoSeeds: (SimRepo & {
		files: Record<string, string>;
		issues?: readonly Omit<SimIssueSeed, "repo">[];
	})[] = Array.isArray(seed.repos)
		? seed.repos.map((entry) => ({
				owner: entry.owner,
				name: entry.name,
				defaultBranch: entry.defaultBranch,
				requiredChecks: [...entry.requiredChecks],
				...(entry.ciDefault !== undefined ? { ciDefault: entry.ciDefault } : {}),
				...(entry.failMarker !== undefined
					? { ciFailMarker: entry.failMarker }
					: entry.ciFailMarker !== undefined
						? { ciFailMarker: entry.ciFailMarker }
						: {}),
				files: entry.files,
				issues: entry.issues,
			}))
		: Object.entries(seed.repos).map(([key, entry]) => {
				const { owner, name } = splitRepo(key);
				return {
					owner,
					name,
					defaultBranch: entry.defaultBranch ?? "main",
					requiredChecks: [...(entry.requiredChecks ?? [])],
					...(entry.ciDefault !== undefined ? { ciDefault: entry.ciDefault } : {}),
					...(entry.failMarker !== undefined
						? { ciFailMarker: entry.failMarker }
						: entry.ciFailMarker !== undefined
							? { ciFailMarker: entry.ciFailMarker }
							: {}),
					files: entry.files,
					issues: entry.issues,
				};
			});
	const repos: Record<string, SimRepo> = {};
	const nextNumbers: Record<string, number> = {};
	const combinedIssues: (SimIssueSeed & { repo: string })[] = [];
	for (const repo of repoSeeds) {
		const key = `${repo.owner}/${repo.name}`;
		const remote = remoteOf(dir, key);
		mkdirSync(remote, { recursive: true });
		git(remote, ["init", "--bare", "--quiet", `--initial-branch=${repo.defaultBranch}`]);
		const work = join(dir, "seed", key);
		mkdirSync(work, { recursive: true });
		git(work, ["init", "--quiet", `--initial-branch=${repo.defaultBranch}`]);
		const fileEntries = Object.entries(repo.files);
		for (const [path, content] of fileEntries) {
			const target = join(work, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content);
		}
		git(work, ["add", "-A"]);
		git(work, ["commit", "--quiet", ...(fileEntries.length === 0 ? ["--allow-empty"] : []), "-m", "baseline"]);
		git(work, ["push", "--quiet", remote, `HEAD:refs/heads/${repo.defaultBranch}`]);
		repos[key] = {
			owner: repo.owner,
			name: repo.name,
			defaultBranch: repo.defaultBranch,
			requiredChecks: repo.requiredChecks,
			...(repo.ciDefault !== undefined ? { ciDefault: repo.ciDefault } : {}),
			...(repo.ciFailMarker !== undefined ? { ciFailMarker: repo.ciFailMarker } : {}),
		};
		nextNumbers[key] = 1;
		for (const issue of repo.issues ?? []) combinedIssues.push({ ...issue, repo: key });
	}
	for (const issue of seed.issues ?? []) combinedIssues.push(issue);
	const created = now();
	const state: SimState = {
		viewer,
		nextNumber: 1,
		nextNumbers,
		nextIssueId: 100_001,
		nextEvent: 1,
		repos,
		issues: [],
		prs: [],
		ci: {},
		ciDefault: seed.ciDefault ?? "SUCCESS",
		ciFailMarker: seed.ciFailMarker ?? null,
		mergeableUnknown: [],
		mergeFailures: seed.mergeFailures ?? 0,
		nextComment: 4_000_000_001,
		project: { owner: seed.project?.owner ?? viewer, number: seed.project?.number ?? 1, items: [] },
		commentHold: seed.commentHold ?? null,
	};
	const reserved = new Map<string, Set<number>>();
	for (const issue of combinedIssues) {
		if (issue.number === undefined) continue;
		const key = canonicalRepo(state, issue.repo);
		const set = reserved.get(key) ?? new Set<number>();
		if (set.has(issue.number)) throw new Error(`Duplicate seeded issue ${key}#${issue.number}`);
		set.add(issue.number);
		reserved.set(key, set);
	}
	for (const issue of combinedIssues) {
		const repoKey = canonicalRepo(state, issue.repo);
		const repoReserved = reserved.get(repoKey);
		let number: number;
		if (issue.number !== undefined) {
			number = issue.number;
		} else {
			let candidate = state.nextNumbers[repoKey] ?? 1;
			while (repoReserved?.has(candidate) || state.issues.some((existing) => existing.repo === repoKey && existing.number === candidate))
				candidate++;
			number = candidate;
		}
		state.nextNumbers[repoKey] = Math.max(state.nextNumbers[repoKey] ?? 1, number + 1);
		state.nextNumber = Math.max(state.nextNumber, number + 1);
		const events: SimEvent[] = issue.state === "CLOSED" ? [{ kind: "closed", id: `CE_${state.nextEvent++}`, createdAt: created }] : [];
		const comments = (issue.comments ?? []).map((comment) => ({
			id: state.nextComment++,
			body: comment.body,
			author: comment.author ?? viewer,
			createdAt: created,
		}));
		state.issues.push({
			id: state.nextIssueId++,
			repo: repoKey,
			number,
			title: issue.title,
			body: issue.body ?? "",
			state: issue.state ?? "OPEN",
			author: issue.author ?? viewer,
			createdAt: created,
			updatedAt: created,
			events,
			children: (issue.children ?? []).map((child) => normalizeChild(repoKey, child)),
			comments,
		});
	}
	writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 1));
	writeFileSync(join(dir, "requests.jsonl"), "");
	const shim = join(dir, "bin", "gh");
	writeFileSync(shim, `#!/bin/sh\nSIM_GITHUB_DIR='${dir}' exec '${process.execPath}' '${SCRIPT}' "$@"\n`);
	chmodSync(shim, 0o755);
	return join(dir, "bin");
}

export const remotePath = remoteOf;

export function branchHead(dir: string, repo: string, branch: string): string | null {
	const result = git(remoteOf(dir, repo), ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], true);
	return result.code === 0 ? result.stdout : null;
}

function isAncestor(dir: string, repo: string, ancestor: string, descendant: string): boolean | null {
	const remote = remoteOf(dir, repo);
	if (
		git(remote, ["cat-file", "-e", `${ancestor}^{commit}`], true).code !== 0 ||
		git(remote, ["cat-file", "-e", `${descendant}^{commit}`], true).code !== 0
	)
		return null;
	return git(remote, ["merge-base", "--is-ancestor", ancestor, descendant], true).code === 0;
}

export function ciStateOf(dir: string, state: SimState, repo: string, sha: string): CiState {
	const explicit = state.ci[sha];
	if (explicit) return explicit;
	const repoConfig = state.repos[repo];
	const failMarker = repoConfig?.ciFailMarker !== undefined ? repoConfig.ciFailMarker : state.ciFailMarker;
	if (failMarker && git(remoteOf(dir, repo), ["cat-file", "-e", `${sha}:${failMarker}`], true).code === 0) return "FAILURE";
	return repoConfig?.ciDefault ?? state.ciDefault;
}

type BranchHeadReader = (repo: string, branch: string) => string | null;

function createBranchHeadCache(dir: string): BranchHeadReader {
	const cache = new Map<string, string | null>();
	return (repo, branch) => {
		const cacheKey = `${repo.toLowerCase()}\0${branch}`;
		if (cache.has(cacheKey)) return cache.get(cacheKey)!;
		const head = branchHead(dir, repo, branch);
		cache.set(cacheKey, head);
		return head;
	};
}

function syncPullRefs(dir: string, state: SimState, readHead: BranchHeadReader = (repo, branch) => branchHead(dir, repo, branch)): void {
	for (const pr of state.prs) {
		if (pr.state !== "OPEN") continue;
		const headRepo = pr.headRepo ?? pr.repo;
		const head = readHead(headRepo, pr.headBranch);
		if (head && head !== pr.lastHead) {
			pr.lastHead = head;
			pr.updatedAt = now();
		}
		if (headRepo === pr.repo) git(remoteOf(dir, pr.repo), ["update-ref", `refs/pull/${pr.number}/head`, pr.lastHead]);
	}
}

export type RepoIssueRef = { repo: string; number: number };

export function closedIssues(state: SimState, pr: SimPr): RepoIssueRef[] {
	const refs: RepoIssueRef[] = [];
	for (const match of pr.body.matchAll(
		/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)|(?:([\w.-]+)\/([\w.-]+))?#(\d+))/gi,
	)) {
		const rawRepo = match[1] && match[2] ? `${match[1]}/${match[2]}` : match[4] && match[5] ? `${match[4]}/${match[5]}` : pr.repo;
		const repo = canonicalRepo(state, rawRepo);
		const number = Number(match[3] ?? match[6]);
		if (!refs.some((item) => item.repo.toLowerCase() === repo.toLowerCase() && item.number === number)) refs.push({ repo, number });
	}
	return refs;
}

function node(typename: string, fields: Record<string, Value | ((args: Args) => Value)>, allowedArgs: Record<string, string[]> = {}): Node {
	const resolved: Node["fields"] = {};
	for (const [name, field] of Object.entries(fields)) {
		resolved[name] = (args) => {
			const unknown = Object.keys(args).filter((key) => !(allowedArgs[name] ?? []).includes(key));
			if (unknown.length) throw new QueryError(`${typename}.${name} does not take ${unknown.join(", ")}`);
			return typeof field === "function" ? field(args) : field;
		};
	}
	return { typename, fields: resolved };
}

const PAGE_ARGS = ["first", "after"];
const connection = (nodes: Value[], args: Args = {}): Node => {
	const page = paginate(nodes, args);
	return node("Connection", { pageInfo: node("PageInfo", page.pageInfo), nodes: page.nodes });
};
const login = (name: string) => node("Actor", { login: name });
const nameNode = (repo: string) => {
	const { owner, name } = splitRepo(repo);
	return node("Repository", { nameWithOwner: repo, name, owner: login(owner) });
};
const issueNodeId = (repo: string, number: number) => `I_${repo}#${number}`;
const issueReference = (repo: string, number: number) =>
	node("Issue", { id: issueNodeId(repo, number), number, repository: nameNode(repo) });
const prReference = (repo: string, number: number) => node("PullRequest", { number, repository: nameNode(repo) });
const PROJECT_ID = "PVT_sim",
	STATUS_FIELD = "Status",
	STATUS_FIELD_ID = "PVTSSF_sim_status";
const STATUS_OPTIONS = ["Todo", "In Progress", "Done", "Superseded"];
const optionId = (name: string) => `opt_${name.replaceAll(" ", "_")}`;

function buildRoot(dir: string, state: SimState, readHead: BranchHeadReader = createBranchHeadCache(dir)): Node {
	const repoNode = (key: string): Node => {
		const repo = state.repos[key]!;
		return node(
			"Repository",
			{
				name: repo.name,
				owner: login(repo.owner),
				nameWithOwner: key,
				viewerPermission: "ADMIN",
				defaultBranchRef: () => refNode(key, repo.defaultBranch),
				ref: (args) => refNode(key, String(args.qualifiedName).replace(/^refs\/heads\//, "")),
				issue: (args) => issueNode(key, Number(args.number)),
				issues: (args) => {
					const list = state.issues.filter((item) => item.repo === key);
					const order = z
						.object({ field: z.object({ enum: z.string() }).optional(), direction: z.object({ enum: z.string() }).optional() })
						.optional()
						.safeParse(args.orderBy);
					const direction = order.success ? order.data?.direction?.enum : undefined;
					const sorted = [...list].sort((left, right) => {
						const diff = Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.number - right.number;
						return direction === "DESC" ? -diff : diff;
					});
					return connection(
						sorted.map((item) =>
							node("Issue", {
								id: issueNodeId(key, item.number),
								number: item.number,
								repository: nameNode(key),
								title: item.title,
								body: item.body,
								createdAt: item.createdAt,
								updatedAt: item.updatedAt,
								state: item.state,
								author: login(item.author),
							}),
						),
						args,
					);
				},
				pullRequest: (args) => prNode(key, Number(args.number)),
				pullRequests: (args) => {
					const states = Array.isArray(args.states)
						? z
								.array(z.object({ enum: z.string() }))
								.parse(args.states)
								.map((item) => item.enum)
						: null;
					return connection(
						state.prs
							.filter(
								(pr) =>
									pr.repo === key &&
									(states === null ? pr.state === "OPEN" : states.includes(pr.state)) &&
									(args.headRefName === undefined || pr.headBranch === args.headRefName) &&
									(args.baseRefName === undefined || pr.base === args.baseRefName),
							)
							.map((pr) => prNode(key, pr.number)!),
						args,
					);
				},
			},
			{
				ref: ["qualifiedName"],
				issue: ["number"],
				issues: ["first", "after", "orderBy"],
				pullRequest: ["number"],
				pullRequests: ["first", "states", "headRefName", "baseRefName", "after"],
			},
		);
	};
	const ruleNodes = (key: string): Value[] => {
		const required = state.repos[key]!.requiredChecks;
		if (!required.length) return [];
		return [
			node("RepositoryRule", {
				type: "REQUIRED_STATUS_CHECKS",
				repositoryRuleset: node("RepositoryRuleset", { name: "sim-required-checks", enforcement: "ACTIVE" }),
				parameters: node("RequiredStatusChecksParameters", {
					strictRequiredStatusChecksPolicy: false,
					requiredStatusChecks: required.map((context) => node("StatusCheckConfiguration", { context, integrationId: null })),
				}),
			}),
		];
	};
	const refNode = (key: string, branch: string): Node | null => {
		const head = readHead(key, branch);
		return head === null
			? null
			: node(
					"Ref",
					{
						name: branch,
						target: node("Commit", { oid: head }),
						branchProtectionRule: null,
						rules: (args) => connection(ruleNodes(key), args),
					},
					{ rules: PAGE_ARGS },
				);
	};
	const issueNode = (key: string, number: number): Node | null => {
		const issue = state.issues.find((item) => item.repo === key && item.number === number);
		if (!issue) return null;
		const lastOf = (kind: SimEvent["kind"]) =>
			issue.events
				.filter((event) => event.kind === kind)
				.slice(-1)
				.map((event) => node(kind === "closed" ? "ClosedEvent" : "ReopenedEvent", { id: event.id, createdAt: event.createdAt }));
		return node(
			"Issue",
			{
				id: issueNodeId(key, number),
				number,
				repository: nameNode(key),
				title: issue.title,
				body: issue.body,
				updatedAt: issue.updatedAt,
				createdAt: issue.createdAt,
				state: issue.state,
				author: login(issue.author),
				subIssues: (args) =>
					connection(
						issue.children.map((child) => {
							const target = normalizeChild(key, child);
							return issueReference(canonicalRepo(state, `${target.owner}/${target.name}`), target.number);
						}),
						args,
					),
				timelineItems: (args) => {
					const types = z
						.array(z.object({ enum: z.string() }))
						.parse(args.itemTypes)
						.map((item) => item.enum);
					if (args.last !== 1 || types.length !== 1 || !["CLOSED_EVENT", "REOPENED_EVENT"].includes(types[0]!))
						throw new QueryError(`Unsupported timelineItems ${JSON.stringify(args)}`);
					return connection(lastOf(types[0] === "CLOSED_EVENT" ? "closed" : "reopened"));
				},
				closedByPullRequestsReferences: (args) =>
					connection(
						state.prs
							.filter(
								(pr) =>
									(args.includeClosedPrs === true || pr.state === "OPEN") &&
									pr.base === state.repos[pr.repo]?.defaultBranch &&
									closedIssues(state, pr).some((target) => target.repo.toLowerCase() === key.toLowerCase() && target.number === number),
							)
							.map((pr) => prReference(pr.repo, pr.number)),
						args,
					),
				comments: (args) =>
					connection(
						issue.comments.map((comment) =>
							node("IssueComment", {
								id: `IC_${comment.id}`,
								databaseId: comment.id,
								body: comment.body,
								author: login(comment.author),
								createdAt: comment.createdAt,
								url: `https://github.com/${key}/issues/${number}#issuecomment-${comment.id}`,
							}),
						),
						args,
					),
			},
			{
				subIssues: PAGE_ARGS,
				timelineItems: ["last", "itemTypes"],
				closedByPullRequestsReferences: ["first", "includeClosedPrs", "after"],
				comments: PAGE_ARGS,
			},
		);
	};
	const projectNode = (): Node =>
		node(
			"ProjectV2",
			{
				id: PROJECT_ID,
				number: state.project.number,
				owner: node("Organization", { login: state.project.owner }),
				field: (args) =>
					args.name === STATUS_FIELD
						? node("ProjectV2SingleSelectField", {
								id: STATUS_FIELD_ID,
								options: STATUS_OPTIONS.map((name) => node("ProjectV2SingleSelectFieldOption", { id: optionId(name), name })),
							})
						: null,
				items: (args) => {
					const query = typeof args.query === "string" ? /^repo:([\w.-]+\/[\w.-]+) #(\d+)$/.exec(args.query) : null;
					if (!query) throw new QueryError(`Unsupported project item query ${JSON.stringify(args.query)}`);
					const itemRepo = query[1]!,
						itemNumber = Number(query[2]);
					return connection(
						state.project.items
							.filter((item) => item.repo.toLowerCase() === itemRepo.toLowerCase() && item.number === itemNumber)
							.map((item) =>
								node(
									"ProjectV2Item",
									{
										id: item.id,
										content: node("Issue", { number: item.number, repository: nameNode(item.repo) }),
										fieldValueByName: (fieldArgs) =>
											fieldArgs.name === STATUS_FIELD && item.status !== null
												? node("ProjectV2ItemFieldSingleSelectValue", { name: item.status })
												: null,
									},
									{ fieldValueByName: ["name"] },
								),
							),
						args,
					);
				},
			},
			{ field: ["name"], items: ["first", "after", "query"] },
		);
	const prNode = (key: string, number: number): Node | null => {
		const pr = state.prs.find((item) => item.repo === key && item.number === number);
		if (!pr) return null;
		const repo = state.repos[key]!;
		const headRepoKey = pr.headRepo ?? key;
		const base = readHead(key, pr.base);
		const branch = readHead(headRepoKey, pr.headBranch);
		let cachedMergeability: { mergeable: string; mergeState: string } | null = null;
		const computeMergeability = () => {
			if (cachedMergeability) return cachedMergeability;
			let mergeable = "MERGEABLE",
				mergeState = "CLEAN";
			if (pr.state !== "OPEN") mergeState = "UNKNOWN";
			else if (state.mergeableUnknown.includes(pr.lastHead)) {
				mergeable = "UNKNOWN";
				mergeState = "UNKNOWN";
			} else if (base && git(remoteOf(dir, key), ["merge-tree", "--write-tree", base, pr.lastHead], true).code === 1) {
				mergeable = "CONFLICTING";
				mergeState = "DIRTY";
			}
			cachedMergeability = { mergeable, mergeState };
			return cachedMergeability;
		};
		return node(
			"PullRequest",
			{
				number,
				repository: repoNode(key),
				title: pr.title,
				body: pr.body,
				updatedAt: pr.updatedAt,
				state: pr.state,
				headRefOid: pr.lastHead,
				headRefName: pr.headBranch,
				baseRefName: pr.base,
				headRepository: repoNode(headRepoKey),
				headRef: branch === null ? null : node("Ref", { target: node("Commit", { oid: branch }) }),
				baseRef: () => refNode(key, pr.base),
				baseRepository: repoNode(key),
				author: login(pr.author),
				maintainerCanModify: false,
				mergeable: () => computeMergeability().mergeable,
				mergeStateStatus: () => computeMergeability().mergeState,
				mergedAt: pr.mergedAt,
				mergeCommit: pr.mergeCommit ? node("Commit", { oid: pr.mergeCommit }) : null,
				closingIssuesReferences: (args) =>
					connection(
						pr.base === repo.defaultBranch ? closedIssues(state, pr).map((target) => issueReference(target.repo, target.number)) : [],
						args,
					),
				statusCheckRollup: repo.requiredChecks.length
					? node(
							"StatusCheckRollup",
							{
								contexts: (args) =>
									connection(
										repo.requiredChecks.map((context) =>
											node(
												"StatusContext",
												{ context, state: ciStateOf(dir, state, key, pr.lastHead), targetUrl: null, isRequired: true },
												{ isRequired: ["pullRequestNumber"] },
											),
										),
										args,
									),
							},
							{ contexts: PAGE_ARGS },
						)
					: null,
			},
			{ closingIssuesReferences: PAGE_ARGS },
		);
	};
	return node(
		"Query",
		{
			viewer: login(state.viewer),
			repository: (args) => {
				const found = findRepoKey(state, `${args.owner}/${args.name}`);
				return found ? repoNode(found) : null;
			},
			repositoryOwner: (args) =>
				args.login === state.project.owner
					? node(
							"Organization",
							{ login: state.project.owner, projectV2: (args) => (args.number === state.project.number ? projectNode() : null) },
							{ projectV2: ["number"] },
						)
					: null,
		},
		{ repository: ["owner", "name"], repositoryOwner: ["login"] },
	);
}

function buildMutation(state: SimState): Node {
	const input = <T>(schema: ZodLikeSchema<T>, args: Args): T => {
		const parsed = z.object({ input: schema }).strict().safeParse(args);
		if (!parsed.success) throw new QueryError(`Unsupported mutation input ${JSON.stringify(args)}: ${parsed.error.message}`);
		return parsed.data.input;
	};
	return node(
		"Mutation",
		{
			addProjectV2ItemById: (args) => {
				const { contentId } = input(z.object({ projectId: z.literal(PROJECT_ID), contentId: z.string() }).strict(), args);
				const issue = state.issues.find((item) => issueNodeId(item.repo, item.number) === contentId);
				if (!issue) throw new QueryError(`Unknown project content ${contentId}`);
				let item = state.project.items.find((entry) => entry.repo === issue.repo && entry.number === issue.number);
				if (!item) {
					item = { id: `PVTI_${issue.repo}#${issue.number}`, repo: issue.repo, number: issue.number, status: null, history: [] };
					state.project.items.push(item);
				}
				return node("AddProjectV2ItemByIdPayload", { item: node("ProjectV2Item", { id: item.id }) });
			},
			updateProjectV2ItemFieldValue: (args) => {
				const fields = input(
					z
						.object({
							projectId: z.literal(PROJECT_ID),
							itemId: z.string(),
							fieldId: z.literal(STATUS_FIELD_ID),
							value: z.object({ singleSelectOptionId: z.string() }).strict(),
						})
						.strict(),
					args,
				);
				const item = state.project.items.find((entry) => entry.id === fields.itemId);
				const status = STATUS_OPTIONS.find((name) => optionId(name) === fields.value.singleSelectOptionId);
				if (!item || !status) throw new QueryError(`Unknown project item ${fields.itemId} or option ${fields.value.singleSelectOptionId}`);
				item.status = status;
				item.history.push(status);
				return node("UpdateProjectV2ItemFieldValuePayload", { projectV2Item: node("ProjectV2Item", { id: item.id }) });
			},
			addSubIssue: (args) => {
				const fields = input(z.object({ issueId: z.string(), subIssueId: z.string() }).strict(), args);
				const parent = state.issues.find((item) => issueNodeId(item.repo, item.number) === fields.issueId);
				const child = state.issues.find((item) => issueNodeId(item.repo, item.number) === fields.subIssueId);
				if (!parent || !child) throw new QueryError(`Unknown issue or sub-issue ${fields.issueId} -> ${fields.subIssueId}`);
				const childParts = splitRepo(child.repo);
				const ref: SimIssueRef = { owner: childParts.owner, name: childParts.name, number: child.number };
				if (!parent.children.some((existing) => sameChildRef(normalizeChild(parent.repo, existing), ref))) parent.children.push(ref);
				return node("AddSubIssuePayload", {
					issue: issueReference(parent.repo, parent.number),
					subIssue: issueReference(child.repo, child.number),
				});
			},
		},
		{ addProjectV2ItemById: ["input"], updateProjectV2ItemFieldValue: ["input"], addSubIssue: ["input"] },
	);
}

type Reply = { status: number; body: unknown };
const reply = (status: number, body: unknown): Reply => ({ status, body });

function setIssueState(state: SimState, issue: SimIssue, open: boolean): void {
	const target = open ? "OPEN" : "CLOSED";
	if (issue.state === target) return;
	const at = now();
	issue.state = target;
	issue.updatedAt = at;
	issue.events.push({ kind: open ? "reopened" : "closed", id: `${open ? "RE" : "CE"}_${state.nextEvent++}`, createdAt: at });
}

function rest(dir: string, state: SimState, method: string, endpoint: string, payload: Record<string, unknown>): Reply | null {
	const path = /^repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(endpoint);
	if (!path) return null;
	const requestedKey = `${decodeURIComponent(path[1]!)}/${decodeURIComponent(path[2]!)}`;
	const key = findRepoKey(state, requestedKey);
	if (!key) return reply(404, { message: "Not Found" });
	const restPath = path[3] ?? "";
	if (method === "GET" && restPath === "") return reply(200, { full_name: key });
	if (method === "POST" && restPath === "git/refs") {
		const rawRef = typeof payload.ref === "string" ? payload.ref : "";
		const sha = typeof payload.sha === "string" ? payload.sha : "";
		const refMatch = /^refs\/heads\/(.+)$/.exec(rawRef);
		if (!refMatch || !sha) return reply(422, { message: "Invalid ref or sha" });
		const branch = refMatch[1]!;
		if (branchHead(dir, key, branch) !== null) return reply(422, { message: "Reference already exists" });
		const remote = remoteOf(dir, key);
		if (git(remote, ["cat-file", "-e", `${sha}^{commit}`], true).code !== 0) return reply(422, { message: "Object does not exist" });
		git(remote, ["update-ref", `refs/heads/${branch}`, sha]);
		return reply(201, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
	}
	const gitRefMatch = /^git\/ref\/heads\/(.+)$/.exec(restPath);
	if (method === "GET" && gitRefMatch) {
		const branch = decodeURIComponent(gitRefMatch[1]!);
		const sha = branchHead(dir, key, branch);
		if (!sha) return reply(404, { message: "Not Found" });
		return reply(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
	}
	const branchMatch = /^branches\/(.+)$/.exec(restPath);
	if (method === "GET" && branchMatch) {
		const branch = decodeURIComponent(branchMatch[1]!);
		const sha = branchHead(dir, key, branch);
		if (!sha) return reply(404, { message: "Not Found" });
		return reply(200, { name: branch, commit: { sha } });
	}
	const compare = /^compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(restPath);
	if (method === "GET" && compare) {
		const [ancestor, descendant] = [compare[1]!, compare[2]!];
		const forward = isAncestor(dir, key, ancestor, descendant);
		if (forward === null) return reply(404, { message: "Not Found" });
		const status =
			ancestor === descendant ? "identical" : forward ? "ahead" : isAncestor(dir, key, descendant, ancestor) ? "behind" : "diverged";
		return reply(200, { status, base_commit: { sha: ancestor }, commits: [] });
	}
	if (method === "POST" && restPath === "issues") {
		if (typeof payload.title !== "string" || !payload.title.length) return reply(422, { message: "Title is required" });
		const at = now();
		const issue: SimIssue = {
			id: state.nextIssueId++,
			repo: key,
			number: allocateNumber(state, key),
			title: payload.title,
			body: typeof payload.body === "string" ? payload.body : "",
			state: "OPEN",
			author: state.viewer,
			createdAt: at,
			updatedAt: at,
			events: [],
			children: [],
			comments: [],
		};
		state.issues.push(issue);
		return reply(201, {
			id: issue.id,
			number: issue.number,
			node_id: issueNodeId(key, issue.number),
			title: issue.title,
			body: issue.body,
			state: "open",
			user: { login: issue.author },
		});
	}
	const commentById = /^issues\/comments\/(\d+)$/.exec(restPath);
	if (method === "GET" && commentById) {
		const commentId = Number(commentById[1]);
		for (const issue of state.issues.filter((item) => item.repo === key)) {
			const comment = issue.comments.find((entry) => entry.id === commentId);
			if (comment)
				return reply(200, {
					id: comment.id,
					body: comment.body,
					user: { login: comment.author },
					issue_url: `https://api.github.com/repos/${key}/issues/${issue.number}`,
				});
		}
		return reply(404, { message: "Not Found" });
	}
	const issuePath = /^issues\/(\d+)(\/sub_issues|\/comments)?$/.exec(restPath);
	if (issuePath) {
		const issue = state.issues.find((item) => item.repo === key && item.number === Number(issuePath[1]));
		if (!issue) return reply(404, { message: "Not Found" });
		if (method === "GET" && !issuePath[2])
			return reply(200, {
				id: issue.id,
				number: issue.number,
				node_id: issueNodeId(key, issue.number),
				title: issue.title,
				body: issue.body,
				state: issue.state.toLowerCase(),
				user: { login: issue.author },
			});
		if (method === "PATCH" && !issuePath[2]) {
			if (typeof payload.state === "string") setIssueState(state, issue, payload.state === "open");
			if (typeof payload.title === "string") {
				issue.title = payload.title;
				issue.updatedAt = now();
			}
			if (typeof payload.body === "string") {
				issue.body = payload.body;
				issue.updatedAt = now();
			}
			return reply(200, { number: issue.number });
		}
		if (method === "POST" && issuePath[2] === "/sub_issues") {
			const child = state.issues.find((item) => item.id === payload.sub_issue_id);
			if (!child) return reply(422, { message: "Unknown sub-issue" });
			const childParts = splitRepo(child.repo);
			const ref: SimIssueRef = { owner: childParts.owner, name: childParts.name, number: child.number };
			if (!issue.children.some((existing) => sameChildRef(normalizeChild(key, existing), ref))) issue.children.push(ref);
			return reply(201, { id: child.id, number: child.number });
		}
		if (method === "POST" && issuePath[2] === "/comments" && typeof payload.body === "string") {
			const comment = { id: state.nextComment++, body: payload.body, author: state.viewer, createdAt: now() };
			issue.comments.push(comment);
			return reply(201, {
				id: comment.id,
				body: comment.body,
				user: { login: comment.author },
				html_url: `https://github.com/${key}/issues/${issue.number}#issuecomment-${comment.id}`,
			});
		}
	}
	if (method === "POST" && restPath === "pulls") {
		const rawHead = String(payload.head),
			base = String(payload.base);
		let headRepoKey = key;
		let head = rawHead;
		const colon = rawHead.indexOf(":");
		if (colon > 0) {
			const headOwner = rawHead.slice(0, colon);
			const headRepoName = typeof payload.head_repo === "string" && payload.head_repo ? payload.head_repo : splitRepo(key).name;
			const resolvedHeadRepo = findRepoKey(state, `${headOwner}/${headRepoName}`);
			if (!resolvedHeadRepo) return reply(422, { message: "Head repository does not exist" });
			headRepoKey = resolvedHeadRepo;
			head = rawHead.slice(colon + 1);
		}
		const headOid = branchHead(dir, headRepoKey, head);
		if (!headOid || !branchHead(dir, key, base)) return reply(422, { message: "Head or base branch does not exist" });
		if (
			state.prs.some((pr) => pr.repo === key && (pr.headRepo ?? pr.repo) === headRepoKey && pr.headBranch === head && pr.state === "OPEN")
		)
			return reply(422, { message: "A pull request already exists for this head" });
		const pr: SimPr = {
			repo: key,
			...(headRepoKey !== key ? { headRepo: headRepoKey } : {}),
			number: allocateNumber(state, key),
			headBranch: head,
			base,
			title: String(payload.title ?? ""),
			body: String(payload.body ?? ""),
			author: state.viewer,
			state: "OPEN",
			lastHead: headOid,
			mergeCommit: null,
			mergedAt: null,
			updatedAt: now(),
		};
		state.prs.push(pr);
		if (headRepoKey === key) git(remoteOf(dir, key), ["update-ref", `refs/pull/${pr.number}/head`, headOid]);
		return reply(201, { number: pr.number });
	}
	const pull = /^pulls\/(\d+)$/.exec(restPath);
	if (method === "PATCH" && pull) {
		const pr = state.prs.find((item) => item.repo === key && item.number === Number(pull[1]));
		if (!pr) return reply(404, { message: "Not Found" });
		if (typeof payload.title === "string") pr.title = payload.title;
		if (typeof payload.body === "string") pr.body = payload.body;
		if (payload.state === "closed" && pr.state === "OPEN") pr.state = "CLOSED";
		if (payload.state === "open" && pr.state === "CLOSED") pr.state = "OPEN";
		pr.updatedAt = now();
		return reply(200, { number: pr.number });
	}
	return null;
}

function merge(
	dir: string,
	state: SimState,
	requestedRepo: string,
	number: number,
	expectedHead: string | null,
	options: { squash: boolean; deleteBranch: boolean },
): string | null {
	const key = findRepoKey(state, requestedRepo);
	if (!key) return `Unknown repository ${requestedRepo}`;
	const pr = state.prs.find((item) => item.repo === key && item.number === number);
	if (pr?.state !== "OPEN") return "Pull request is not open";
	if (expectedHead !== null && pr.lastHead !== expectedHead) return "Head branch was modified";
	const remote = remoteOf(dir, key);
	const base = branchHead(dir, key, pr.base);
	if (!base) return "Base branch missing";
	const tree = git(remote, ["merge-tree", "--write-tree", base, pr.lastHead], true);
	if (tree.code !== 0) return "Merge conflict";
	const treeOid = tree.stdout.split("\n")[0]!;
	const commit = options.squash
		? git(remote, ["commit-tree", treeOid, "-p", base, "-m", `${pr.title} (#${number})`]).stdout
		: git(remote, [
				"commit-tree",
				treeOid,
				"-p",
				base,
				"-p",
				pr.lastHead,
				"-m",
				`Merge pull request #${number} from ${key.split("/")[0]}/${pr.headBranch}`,
			]).stdout;
	git(remote, ["update-ref", `refs/heads/${pr.base}`, commit, base]);
	if (options.deleteBranch) {
		const headRepoKey = pr.headRepo ?? key;
		if (pr.headBranch !== state.repos[headRepoKey]?.defaultBranch) {
			git(remoteOf(dir, headRepoKey), ["update-ref", "-d", `refs/heads/${pr.headBranch}`], true);
		}
	}
	const at = now();
	Object.assign(pr, { state: "MERGED", mergeCommit: commit, mergedAt: at, updatedAt: at });
	if (pr.base === state.repos[key]!.defaultBranch)
		for (const target of closedIssues(state, pr)) {
			const issue = state.issues.find((item) => item.repo.toLowerCase() === target.repo.toLowerCase() && item.number === target.number);
			if (issue) setIssueState(state, issue, false);
		}
	return null;
}

function flagValue(argv: readonly string[], name: string): string | null {
	const index = argv.indexOf(name);
	return index >= 0 && index + 1 < argv.length ? (argv[index + 1] ?? null) : null;
}

function mergePrNumber(argv: readonly string[]): number {
	const valueFlags = new Set(["--repo", "--match-head-commit", "--subject", "--body", "--body-file", "--author-email"]);
	for (let index = 2; index < argv.length; index++) {
		const token = argv[index]!;
		if (valueFlags.has(token)) {
			index++;
			continue;
		}
		if (token.startsWith("-")) continue;
		const parsed = Number(token);
		if (Number.isInteger(parsed) && parsed > 0) return parsed;
	}
	return Number(argv[2]);
}

function envelope(status: number, body: unknown): string {
	return `HTTP/2.0 ${status} ${status < 300 ? "OK" : "Error"}\r\ncontent-type: application/json\r\nx-ratelimit-remaining: 4999\r\n\r\n${JSON.stringify(body)}`;
}

async function main(): Promise<number> {
	const dir = process.env.SIM_GITHUB_DIR;
	if (!dir) throw new Error("SIM_GITHUB_DIR is required");
	const argv = process.argv.slice(2);
	const log = (entry: Record<string, unknown>) =>
		appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify({ at: now(), argv, ...entry })}\n`);
	if (argv[0] === "repo" && argv[1] === "clone") {
		const [requestedRepo, target] = [argv[2]!, argv[3]!];
		const repo = existsSync(join(dir, "state.json")) ? canonicalRepo(readState(dir), requestedRepo) : requestedRepo;
		if (!existsSync(remoteOf(dir, repo))) {
			log({ unhandled: true });
			process.stderr.write(`Simulated GitHub has no repository ${requestedRepo}\n`);
			return 1;
		}
		git(process.cwd(), ["clone", "--bare", "--quiet", remoteOf(dir, repo), target]);
		log({ status: 0 });
		return 0;
	}
	if (argv[0] === "pr" && argv[1] === "merge") {
		const repo = flagValue(argv, "--repo");
		const head = flagValue(argv, "--match-head-commit");
		const squash = argv.includes("--squash");
		const deleteBranch = argv.includes("--delete-branch");
		const prNumber = mergePrNumber(argv);
		const problem = !repo
			? "Missing --repo"
			: withState(dir, (state) => {
					syncPullRefs(dir, state);
					if (state.mergeFailures > 0) {
						state.mergeFailures--;
						return "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
					}
					return merge(dir, state, repo, prNumber, head, { squash, deleteBranch });
				});
		log({ status: problem ? 1 : 0, problem });
		if (problem) {
			process.stderr.write(`${problem}\n`);
			return 1;
		}
		return 0;
	}
	if (argv[0] === "api") {
		const method = (flagValue(argv, "--method") ?? (argv.includes("--input") ? "POST" : "GET")).toUpperCase();
		const rawEndpoint = argv.find(
			(arg, index) =>
				index > 0 && !arg.startsWith("-") && argv[index - 1] !== "--method" && argv[index - 1] !== "-H" && argv[index - 1] !== "--input",
		)!;
		const endpoint = rawEndpoint.replace(/^\/+/, "");
		const raw = argv.includes("--input") ? await Bun.stdin.text() : "";
		const payload = raw.trim() ? payloadSchema.parse(JSON.parse(raw)) : {};
		const commentPost = method === "POST" && /\/issues\/\d+\/comments$/.test(endpoint);
		const hold = commentPost
			? withState(dir, (state) => {
					const taken =
						state.commentHold?.skip === state.issues.reduce((count, issue) => count + issue.comments.length, 0) ? state.commentHold : null;
					if (taken) state.commentHold = null;
					return taken;
				})
			: null;
		const held = async (taken: NonNullable<SimState["commentHold"]>): Promise<"release" | "drop"> => {
			writeFileSync(taken.arrived, "");
			for (;;) {
				if (existsSync(taken.release)) return "release";
				if (existsSync(taken.drop)) return "drop";
				await Bun.sleep(100);
			}
		};
		if (hold?.at === "beforeWrite" && (await held(hold)) === "drop") {
			log({ method, endpoint, dropped: true, payload });
			return 1;
		}
		const answer = withState(dir, (state) => {
			const readHead = createBranchHeadCache(dir);
			syncPullRefs(dir, state, readHead);
			if (endpoint === "graphql") {
				try {
					return reply(200, {
						data: evaluate(String(payload.query), { query: buildRoot(dir, state, readHead), mutation: buildMutation(state) }),
					});
				} catch (error) {
					if (error instanceof QueryError)
						return reply(500, { message: `Simulated GitHub cannot answer: ${error.message}`, unhandled: true });
					throw error;
				}
			}
			return (
				rest(dir, state, method, endpoint, payload) ??
				reply(500, { message: `Simulated GitHub has no route for ${method} ${endpoint}`, unhandled: true })
			);
		});
		const unhandled = typeof answer.body === "object" && answer.body !== null && "unhandled" in answer.body;
		log({
			method,
			endpoint,
			status: answer.status,
			...(unhandled ? { unhandled: true, detail: answer.body } : {}),
			...(endpoint === "graphql" ? { query: payload.query } : { payload }),
		});
		if (hold?.at === "afterWrite") await held(hold);
		writeSync(1, envelope(answer.status, answer.body));
		return 0;
	}
	log({ unhandled: true });
	process.stderr.write(`Simulated GitHub does not implement gh ${argv.join(" ")}\n`);
	return 1;
}

if (import.meta.main) process.exit(await main());
