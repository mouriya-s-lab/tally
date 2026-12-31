import {
	buildOrderGraph,
	cyclesThrough,
	externalWaits,
	isInTree,
	isSettled,
	isSubmitted,
	type OrderGraph,
	openWaits,
	rankTrees,
	sameKey,
	type TreeRank,
	treeOf,
	type Wait,
} from "../domain/order.ts";
import type { AgendaState, LeadNotice, Millis, WaitSource, WaitStep } from "../domain/types.ts";
import { orderTrees, type PoolEntry, type PoolSnapshot } from "./pool.ts";

export type IssueReading = { readonly state: "OPEN" | "CLOSED"; readonly at: Millis };

export type OrderSight = {
	readonly snapshot: PoolSnapshot;
	readonly graph: OrderGraph;
	readonly cycles: readonly (readonly string[])[];
};

export function sightOrder(
	state: AgendaState,
	snapshot: PoolSnapshot,
	closed: ReadonlySet<string>,
	outside: ReadonlyMap<string, readonly string[]>,
): OrderSight {
	const own = snapshot.entries.find((entry) => sameKey(entry.rootKey, state.rootKey));
	const others = orderTrees({ ...snapshot, entries: snapshot.entries.filter((entry) => entry !== own) }, closed);
	const graph = buildOrderGraph([treeOf(state, own?.priority ?? false, own?.after ?? [], closed), ...others], outside);
	return { snapshot, graph, cycles: cyclesThrough(graph, state.rootKey) };
}

export function rankOf(sight: OrderSight, rootKey: string): TreeRank {
	return rankTrees(sight.graph).get(rootKey.toLowerCase()) ?? { urgent: false, path: 0, blocks: [] };
}

const STEP_NAMES: Readonly<Record<WaitStep, string>> = {
	implement: "implement（开始实现前）",
	merge: "merge（交付 PR 合入中转分支前）",
	evidence: "evidence（取合并队列锁与采证前）",
	land: "land（落盘默认分支前）",
};

function describeSource(source: WaitSource): string {
	switch (source.kind) {
		case "issue":
			return "issue 正文的 Depends on";
		case "queue":
			return "入队时给出";
		case "seat":
			return `${source.role} 席位：${source.reason}`;
	}
}

function describeTreeProgress(entry: PoolEntry, state: AgendaState | null): string {
	if (state === null)
		return `${entry.rootKey} 在池中（${entry.status}），还没有开始；来源：池记录，${new Date(entry.updatedAt).toISOString()}`;
	const items = Object.values(state.items);
	const at = new Date(state.updatedAt).toISOString();
	const reason = entry.lastReason === null ? "" : `，${entry.lastReason}`;
	return `${entry.rootKey} 在池中（${entry.status}${reason}），${items.filter(isSettled).length}/${items.length} 个 issue 已合入中转分支，中转处于 ${state.transit.stage.kind}；来源：它的 conductor 记录，${at}`;
}

export function describeProgress(
	{ on, root }: Pick<Wait, "on" | "root">,
	{ snapshot, graph }: OrderSight,
	readings: ReadonlyMap<string, IssueReading>,
): string {
	const owner = graph.owners.get(on.toLowerCase()) ?? graph.owners.get(root.toLowerCase());
	const entry = owner === undefined ? undefined : snapshot.entries.find((candidate) => sameKey(candidate.rootKey, owner));
	if (entry !== undefined) return describeTreeProgress(entry, snapshot.stateFor(entry.rootKey));
	const reading = readings.get(on.toLowerCase());
	const github =
		reading === undefined ? "GitHub 状态尚未读到" : `GitHub 上为 ${reading.state}，读取于 ${new Date(reading.at).toISOString()}`;
	return `池中没有任务在处理它；来源：${github}`;
}

export type WaitReport = {
	readonly issue: string;
	readonly waitsFor: string;
	readonly fromStep: WaitStep;
	readonly tooLate: boolean;
	readonly decidedByLead: boolean;
	readonly note: string | null;
	readonly sources: readonly string[];
	readonly prerequisite: string;
};

export function reportWaits(
	state: AgendaState,
	sight: OrderSight,
	closed: ReadonlySet<string>,
	readings: ReadonlyMap<string, IssueReading>,
	landing: boolean,
): readonly WaitReport[] {
	const tooLate = landing || isSubmitted(state);
	return openWaits(state, closed).map((wait) => ({
		issue: wait.issue,
		waitsFor: wait.on,
		fromStep: wait.step,
		tooLate,
		decidedByLead: wait.planned !== null,
		note: wait.planned?.note ?? null,
		sources: wait.sources.map(describeSource),
		prerequisite: isInTree(state, wait)
			? `本树的 issue，处于 ${state.items[wait.on]?.stage.kind ?? "未知"}`
			: describeProgress(wait, sight, readings),
	}));
}

const TOO_LATE = "中转 PR 已提交合并队列或已部分合入，这条等待拦不住落盘";

export function describeWaits(reports: readonly WaitReport[]): string {
	if (reports.length === 0) return "none";
	return reports
		.map(
			(report) =>
				`- \`${report.issue}\` 等 \`${report.waitsFor}\`，从 ${STEP_NAMES[report.fromStep]} 起（${report.decidedByLead ? `主席位决定：${report.note}` : "默认，主席位还没有决定"}）${report.tooLate ? `；${TOO_LATE}` : ""}\n  - 依据：${report.sources.join("；") || "主席位"}\n  - 对方：${report.prerequisite}`,
		)
		.join("\n");
}

function describeNotice(rootKey: string, notice: LeadNotice, reports: readonly WaitReport[]): string {
	switch (notice.kind) {
		case "arrange":
			return "这棵树刚开始。请确认每个 issue 的做法已经确定，并提交先后顺序与等待关系；在你交接之前，还没有 PR 的 issue 不会开工。";
		case "must_wait": {
			const waits = notice.waits.map(({ issue, on, step }) => {
				const report = reports.find((candidate) => sameKey(candidate.issue, issue) && sameKey(candidate.waitsFor, on));
				const effect = report?.tooLate === true ? TOO_LATE : `现在从 ${step} 起等`;
				return `\`${issue}\` 等 \`${on}\`（${effect}；对方：${report?.prerequisite ?? "状态未知"}）`;
			});
			return `这些 issue 必须等待，尚未由你决定在哪一步等：${waits.join("；")}`;
		}
		case "unblocked": {
			const released = notice.released.map(({ issue, step, closed }) => {
				const rest = reports
					.filter((report) => sameKey(report.issue, issue) || sameKey(report.issue, rootKey))
					.map((report) => `${report.waitsFor}（${report.fromStep}）`);
				const left = rest.length === 0 ? "没有其他前置" : `仍要等 ${rest.join(", ")}`;
				return `\`${issue}\` 在 ${step} 这一步等的 ${closed.join(", ")} 已全部关闭，${left}`;
			});
			return `前置已关闭：${released.join("；")}`;
		}
	}
}

export function describeNotices(rootKey: string, notices: readonly LeadNotice[], reports: readonly WaitReport[]): string {
	if (notices.length === 0) return "none";
	return notices
		.map((notice) => `- [${notice.id}] ${new Date(notice.at).toISOString()} ${describeNotice(rootKey, notice, reports)}`)
		.join("\n");
}

export function describeSeatWaits(state: AgendaState, targetKey: string, closed: ReadonlySet<string>): string {
	const open = externalWaits(state).filter(
		(wait) =>
			!closed.has(wait.on.toLowerCase()) &&
			(targetKey === state.transit.key || sameKey(wait.issue, targetKey) || sameKey(wait.issue, state.rootKey)),
	);
	if (open.length === 0) return "";
	const lines = open.map(
		(wait) =>
			`- ${wait.on}：尚未关闭，${wait.issue} 从 ${STEP_NAMES[wait.step]} 起等它${wait.planned === null ? "" : `。主席位说明：${wait.planned.note}`}`,
	);
	return `\n\n未完成的前置（在所写步骤之前的工作照常完成，不要自己等待它们关闭）：\n${lines.join("\n")}`;
}
