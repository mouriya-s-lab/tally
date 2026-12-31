import type {
	AgendaState,
	Attendance,
	Hold,
	ItemRecord,
	ItemStage,
	KnownWait,
	LeadNotice,
	Millis,
	NoticeBody,
	OrderRecord,
	PlannedWait,
	ReleasedIssue,
	TransitRecord,
	TransitStage,
	WaitPair,
	WaitSource,
	WaitStep,
} from "./types.ts";
import { WAIT_STEPS } from "./types.ts";

export const MAX_OVERTAKES = 3;

export const EMPTY_ORDER: OrderRecord = {
	sequence: [],
	waits: [],
	plan: [],
	holds: {},
	told: {},
	cycles: [],
	notices: [],
	nextNotice: 1,
};

const lower = (key: string): string => key.toLowerCase();

export const sameKey = (a: string, b: string): boolean => lower(a) === lower(b);

const stepIndex = (step: WaitStep): number => WAIT_STEPS.indexOf(step);

export const reaches = (position: WaitStep, step: WaitStep): boolean => stepIndex(position) >= stepIndex(step);

const pairKey = ({ issue, on }: { readonly issue: string; readonly on: string }): string => `${lower(issue)} ${lower(on)}`;

export function isSettled(item: ItemRecord): boolean {
	return item.stage.kind === "done" || item.stage.kind === "merged_to_transit";
}

export type Wait = WaitPair & {
	readonly root: string;
	readonly planned: PlannedWait | null;
	readonly sources: readonly WaitSource[];
};

export function waitsOf(state: AgendaState): readonly Wait[] {
	const plans = new Map(state.order.plan.map((plan) => [pairKey(plan), plan]));
	const out = new Map<string, Wait>();
	for (const known of state.order.waits) {
		const key = pairKey(known);
		const planned = plans.get(key) ?? null;
		const earlier = out.get(key);
		const step = planned?.step ?? (earlier !== undefined && reaches(known.step, earlier.step) ? earlier.step : known.step);
		out.set(key, {
			issue: known.issue,
			on: known.on,
			root: known.root,
			step,
			planned,
			sources: [...(earlier?.sources ?? []), known.source],
		});
	}
	for (const [key, planned] of plans) {
		if (!out.has(key)) {
			out.set(key, { issue: planned.issue, on: planned.on, root: planned.root, step: planned.step, planned, sources: [] });
		}
	}
	return [...out.values()];
}

export function isInTree(state: AgendaState, wait: Pick<Wait, "root">): boolean {
	return sameKey(wait.root, state.rootKey);
}

export function externalWaits(state: AgendaState): readonly Wait[] {
	return waitsOf(state).filter((wait) => !isInTree(state, wait));
}

function itemOf(state: AgendaState, key: string): ItemRecord | undefined {
	return state.items[key] ?? Object.values(state.items).find((item) => sameKey(item.key, key));
}

function blocksIssue(state: AgendaState, wait: Wait, closed: ReadonlySet<string>): boolean {
	if (!isInTree(state, wait)) return !closed.has(lower(wait.on));
	const prerequisite = itemOf(state, wait.on);
	return prerequisite !== undefined && !isSettled(prerequisite);
}

export function openWaits(state: AgendaState, closed: ReadonlySet<string>): readonly Wait[] {
	return waitsOf(state).filter((wait) => blocksIssue(state, wait, closed));
}

type WaitTarget = { readonly kind: "item"; readonly key: string } | { readonly kind: "transit" };

function holdsTarget(state: AgendaState, wait: Wait, target: WaitTarget): boolean {
	const treeWide = sameKey(wait.issue, state.rootKey);
	const late = wait.step === "evidence" || wait.step === "land";
	if (target.kind === "item") return !late && (treeWide || sameKey(wait.issue, target.key));
	return treeWide || late || itemOf(state, wait.issue) === undefined;
}

export type Gate = { readonly step: WaitStep; readonly waits: readonly Wait[] };

function firstGate(waits: readonly Wait[]): Gate | null {
	const step = WAIT_STEPS.find((candidate) => waits.some((wait) => wait.step === candidate));
	return step === undefined ? null : { step, waits: waits.filter((wait) => wait.step === step) };
}

function gateOf(state: AgendaState, open: readonly Wait[], target: WaitTarget): Gate | null {
	return firstGate(open.filter((wait) => holdsTarget(state, wait, target)));
}

function heldReason(state: AgendaState, gate: Gate): string {
	const notes = gate.waits.flatMap((wait) =>
		wait.planned !== null ? [wait.planned.note] : wait.sources.flatMap((source) => (source.kind === "seat" ? [source.reason] : [])),
	);
	const keys = gate.waits.filter((wait) => !isInTree(state, wait)).map((wait) => wait.on);
	return [`从 ${gate.step} 开始等待前置 issue 关闭：${[...new Set(keys)].join(", ")}`, ...new Set(notes)].join("；");
}

function heldKeys(gate: Gate): readonly string[] {
	return [...new Set(gate.waits.map((wait) => wait.on))];
}

function itemPosition(stage: ItemStage): WaitStep | null {
	switch (stage.kind) {
		case "pending_deps":
			return stage.step ?? "implement";
		case "waiting_external_deps":
			return stage.step;
		case "implementing":
		case "publishing":
		case "reviewing":
			return "implement";
		case "waiting_mergeable":
		case "landing":
			return "merge";
		case "merged_to_transit":
		case "done":
		case "blocked":
			return null;
	}
}

function transitPosition(stage: TransitStage): WaitStep | null {
	switch (stage.kind) {
		case "waiting_items":
			return stage.unmerged.length === 0 ? "merge" : null;
		case "opening_transit_prs":
		case "syncing_transit_prs":
		case "resolving_conflicts":
		case "waiting_ci":
		case "fixing_ci":
			return "merge";
		case "waiting_merge_queue":
			return stage.submitted === true ? null : "merge";
		case "beginning_queue_transaction":
		case "preparing_environment":
		case "replaying_evidence":
		case "collecting_evidence":
		case "publishing_evidence":
		case "reviewing_evidence":
			return "evidence";
		case "landing":
			return "land";
		case "waiting_external_deps":
			return stage.step;
		case "releasing_queue_transaction":
		case "done":
		case "blocked":
			return null;
	}
}

export function isSubmitted({ transit: { stage } }: AgendaState): boolean {
	return stage.kind === "waiting_merge_queue" && stage.submitted === true;
}

export function waitingIssue(state: AgendaState, targetKey: string): string {
	return targetKey === state.transit.key ? state.rootKey : targetKey;
}

export function currentStep(state: AgendaState, targetKey: string): WaitStep {
	const item = state.items[targetKey];
	return (item !== undefined ? itemPosition(item.stage) : transitPosition(state.transit.stage)) ?? "implement";
}

function restaged<R extends ItemRecord | TransitRecord>(record: R, stage: R["stage"], now: Millis): R {
	if (JSON.stringify(record.stage) === JSON.stringify(stage)) return record;
	return { ...record, stage, revision: record.revision + 1, updatedAt: now };
}

function holdItem(state: AgendaState, item: ItemRecord, open: readonly Wait[], now: Millis): ItemRecord {
	const position = itemPosition(item.stage);
	if (position === null) return item;
	const gate = gateOf(state, open, { kind: "item", key: item.key });
	if (gate !== null && reaches(position, gate.step)) {
		const external = gate.waits.filter((wait) => !isInTree(state, wait));
		const stage: ItemStage =
			external.length > 0
				? {
						kind: "waiting_external_deps",
						waitingOn: heldKeys({ ...gate, waits: external }),
						reason: heldReason(state, gate),
						step: gate.step,
					}
				: { kind: "pending_deps", waitingOn: heldKeys(gate), ...(gate.step === "merge" ? { step: gate.step } : {}) };
		return restaged(item, stage, now);
	}
	const parked = item.stage.kind === "waiting_external_deps" || (item.stage.kind === "pending_deps" && item.stage.waitingOn.length > 0);
	if (!parked) return item;
	return { ...restaged(item, { kind: "pending_deps", waitingOn: [] }, now), runs: null, lastError: null };
}

function holdTransit(state: AgendaState, open: readonly Wait[], now: Millis): TransitRecord {
	const { transit } = state;
	const position = transitPosition(transit.stage);
	if (position === null) return transit;
	const unmerged = Object.values(state.items)
		.filter((item) => !isSettled(item))
		.map((item) => item.key);
	if (unmerged.length > 0) {
		return transit.stage.kind === "waiting_external_deps" ? restaged(transit, { kind: "waiting_items", unmerged }, now) : transit;
	}
	const gate = gateOf(
		state,
		open.filter((wait) => !isInTree(state, wait)),
		{ kind: "transit" },
	);
	if (gate !== null && reaches(position, gate.step)) {
		return restaged(
			transit,
			{ kind: "waiting_external_deps", waitingOn: heldKeys(gate), reason: heldReason(state, gate), step: gate.step },
			now,
		);
	}
	if (transit.stage.kind !== "waiting_external_deps") return transit;
	return { ...restaged(transit, { kind: "waiting_items", unmerged: [] }, now), runs: null, lastError: null };
}

export function applyHolds(
	state: AgendaState,
	closed: ReadonlySet<string>,
	busy: ReadonlySet<string>,
	now: Millis,
	landing = false,
): AgendaState {
	const open = openWaits(state, closed);
	let changed = false;
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		const held = busy.has(item.key) ? item : holdItem(state, item, open, now);
		items[item.key] = held;
		if (held !== item) changed = true;
	}
	const withItems = changed ? { ...state, items } : state;
	const transit = busy.has(state.transit.key) ? state.transit : holdTransit(withItems, landing ? [] : open, now);
	return transit === state.transit ? withItems : { ...withItems, transit };
}

export function isParked(state: AgendaState): boolean {
	const working = Object.values(state.items).filter((item) => !isSettled(item));
	if (working.length === 0) return state.transit.stage.kind === "waiting_external_deps";
	return working.every(
		({ stage }) => stage.kind === "waiting_external_deps" || (stage.kind === "pending_deps" && stage.waitingOn.length > 0),
	);
}

export function parkedOn(state: AgendaState): readonly string[] {
	return [
		...new Set(
			[...Object.values(state.items), state.transit].flatMap(({ stage }) =>
				stage.kind === "waiting_external_deps" ? stage.waitingOn : [],
			),
		),
	];
}

function concernsIssue(state: AgendaState, wait: Wait, issue: string): boolean {
	if (sameKey(wait.issue, issue)) return true;
	return sameKey(wait.issue, state.rootKey) && itemOf(state, issue) !== undefined;
}

function stillMatters(state: AgendaState, wait: Wait): boolean {
	const item = itemOf(state, wait.issue);
	return item === undefined || !isSettled(item) || sameKey(wait.issue, state.rootKey) || wait.step === "evidence" || wait.step === "land";
}

export function openPrerequisites(state: AgendaState, closed: ReadonlySet<string>): readonly Wait[] {
	return openWaits(state, closed).filter((wait) => !isInTree(state, wait) && stillMatters(state, wait));
}

export type OrderView = {
	readonly closed: ReadonlySet<string>;
	readonly attended: (wait: Pick<Wait, "on" | "root">) => boolean;
	readonly cycles: readonly (readonly string[])[];
};

export function refreshOrder(state: AgendaState, view: OrderView, now: Millis): AgendaState {
	const { order } = state;
	const open = openPrerequisites(state, view.closed);
	const holds: Record<string, Hold> = {};
	const released: ReleasedIssue[] = [];
	const frontierOf = (issue: string): Gate | null => firstGate(open.filter((wait) => concernsIssue(state, wait, issue)));
	const issues = new Map([...Object.keys(order.holds), ...open.map((wait) => wait.issue)].map((issue) => [lower(issue), issue]));
	for (const issue of issues.values()) {
		const before = order.holds[issue];
		const gate = frontierOf(issue);
		const advanced = before !== undefined && (gate === null || !reaches(before.step, gate.step));
		if (before !== undefined && advanced && before.on.every((key) => view.closed.has(lower(key)))) {
			released.push({ issue, step: before.step, closed: [...before.done, ...before.on] });
		}
		if (gate === null) continue;
		const on = heldKeys(gate);
		const same = before !== undefined && before.step === gate.step;
		holds[issue] = {
			step: gate.step,
			on,
			done: same ? [...before.done, ...before.on.filter((key) => !on.includes(key) && view.closed.has(lower(key)))] : [],
			since: same ? before.since : now,
		};
	}

	const told: Record<string, Attendance> = {};
	const untold: WaitPair[] = [];
	for (const wait of open) {
		const key = pairKey(wait);
		const attendance = view.attended(wait) ? "attended" : "unattended";
		const before = order.told[key];
		const abandoned = before === "attended" && attendance === "unattended";
		if (abandoned || (before === undefined && wait.planned === null)) untold.push({ issue: wait.issue, on: wait.on, step: wait.step });
		told[key] = attendance;
	}

	const openPairs = new Set(open.map(pairKey));
	const isStale = ({ issue, step }: ReleasedIssue): boolean => {
		const gate = frontierOf(issue);
		return gate !== null && reaches(step, gate.step);
	};
	const stillTrue = (notice: LeadNotice): LeadNotice | null => {
		switch (notice.kind) {
			case "arrange":
				return notice;
			case "must_wait": {
				const waits = notice.waits.filter((wait) => openPairs.has(pairKey(wait)));
				return waits.length === 0 ? null : { ...notice, waits };
			}
			case "unblocked": {
				const kept = notice.released.filter((entry) => !isStale(entry));
				return kept.length === 0 ? null : { ...notice, released: kept };
			}
		}
	};
	const notices = order.notices.map(stillTrue).filter((notice) => notice !== null);
	const next = withNotices(
		{ ...order, holds, told, cycles: view.cycles, notices },
		[
			...(untold.length > 0 ? [{ kind: "must_wait" as const, waits: untold }] : []),
			...(released.length > 0 ? [{ kind: "unblocked" as const, released }] : []),
		],
		now,
	);
	return JSON.stringify(next) === JSON.stringify(order) ? state : { ...state, order: next, updatedAt: now };
}

function withNotices(order: OrderRecord, added: readonly NoticeBody[], now: Millis): OrderRecord {
	if (added.length === 0) return order;
	return {
		...order,
		notices: [...order.notices, ...added.map((notice, i): LeadNotice => ({ ...notice, id: `n${order.nextNotice + i}`, at: now }))],
		nextNotice: order.nextNotice + added.length,
	};
}

export function askForOrder(state: AgendaState, now: Millis): AgendaState {
	return { ...state, order: withNotices(state.order, [{ kind: "arrange" }], now) };
}

export function awaitsArrangement(state: AgendaState): boolean {
	return state.order.notices.some((notice) => notice.kind === "arrange");
}

export function dropNeedlessArrangement(state: AgendaState): AgendaState {
	const [only, ...others] = Object.values(state.items);
	if (only === undefined || others.length > 0 || (only.prRef === null && !isSettled(only)) || !awaitsArrangement(state)) return state;
	return { ...state, order: { ...state.order, notices: state.order.notices.filter((notice) => notice.kind !== "arrange") } };
}

export function dropNotices(state: AgendaState, seen: readonly string[]): AgendaState {
	if (seen.length === 0) return state;
	return { ...state, order: { ...state.order, notices: state.order.notices.filter((notice) => !seen.includes(notice.id)) } };
}

export function recordWaits(state: AgendaState, added: readonly KnownWait[]): AgendaState {
	if (added.length === 0) return state;
	const keyOf = (wait: KnownWait): string => `${pairKey(wait)} ${wait.source.kind}`;
	const keys = new Set(added.map(keyOf));
	return { ...state, order: { ...state.order, waits: [...state.order.waits.filter((wait) => !keys.has(keyOf(wait))), ...added] } };
}

export function takeQueuedWaits(state: AgendaState, after: readonly string[], now: Millis): AgendaState {
	const taken = new Set(
		state.order.waits
			.filter(({ source, issue }) => source.kind === "queue" || (source.kind === "issue" && sameKey(issue, state.rootKey)))
			.map((wait) => lower(wait.on)),
	);
	return recordWaits(
		state,
		after
			.filter((on) => !taken.has(lower(on)))
			.map((on) => ({ issue: state.rootKey, on, root: on, step: "implement", source: { kind: "queue" }, at: now })),
	);
}

export function declareWaits(state: AgendaState, declared: readonly KnownWait[], treeKeys: ReadonlySet<string>): AgendaState {
	const { order } = state;
	const belongs = (issue: string): boolean => treeKeys.has(lower(issue));
	const inBody = new Set(declared.map(pairKey));
	const kept = order.waits.filter(
		(wait) => wait.source.kind !== "issue" && belongs(wait.issue) && !(wait.source.kind === "queue" && inBody.has(pairKey(wait))),
	);
	const waits = [...kept, ...declared];
	const plan = order.plan.filter((wait) => belongs(wait.issue));
	return { ...state, order: { ...order, waits, plan, sequence: order.sequence.filter(belongs) } };
}

export function resolveRoots(state: AgendaState, rootOf: (on: string) => string | undefined): AgendaState {
	const waits = state.order.waits.map((wait) => {
		const root = rootOf(wait.on);
		return root === undefined || root === wait.root ? wait : { ...wait, root };
	});
	return waits.every((wait, i) => wait === state.order.waits[i]) ? state : { ...state, order: { ...state.order, waits } };
}

export function withoutPairs(state: AgendaState, pairs: readonly { readonly issue: string; readonly on: string }[]): AgendaState {
	const gone = new Set(pairs.map(pairKey));
	const kept = (wait: { readonly issue: string; readonly on: string }): boolean => !gone.has(pairKey(wait));
	return { ...state, order: { ...state.order, waits: state.order.waits.filter(kept), plan: state.order.plan.filter(kept) } };
}

export function reopenWaits(state: AgendaState, pairs: readonly { readonly issue: string; readonly on: string }[]): AgendaState {
	const reopened = new Set(pairs.map(pairKey));
	return {
		...state,
		order: {
			...state.order,
			plan: state.order.plan.filter((wait) => !reopened.has(pairKey(wait))),
			told: Object.fromEntries(Object.entries(state.order.told).filter(([key]) => !reopened.has(key))),
		},
	};
}

export type OrderChange = {
	readonly sequence: readonly string[] | null;
	readonly waits: readonly PlannedWait[];
	readonly drop: readonly { readonly issue: string; readonly on: string }[];
};

export function applyOrder(state: AgendaState, change: OrderChange): AgendaState {
	const { order } = state;
	const replaced = new Set([...change.waits, ...change.drop].map(pairKey));
	const dropped = new Set(change.drop.map(pairKey));
	return {
		...state,
		order: {
			...order,
			sequence: change.sequence ?? order.sequence,
			waits: order.waits.filter((wait) => wait.source.kind === "issue" || !dropped.has(pairKey(wait))),
			plan: [...order.plan.filter((wait) => !replaced.has(pairKey(wait))), ...change.waits],
		},
	};
}

export function inSequence(state: AgendaState): readonly ItemRecord[] {
	const rank = new Map(state.order.sequence.map((key, i) => [lower(key), i]));
	const rankOf = (item: ItemRecord): number => rank.get(lower(item.key)) ?? rank.size;
	return Object.values(state.items).sort((a, b) => rankOf(a) - rankOf(b));
}

export type OrderTree = {
	readonly rootKey: string;
	readonly urgent: boolean;
	readonly items: readonly { readonly key: string; readonly settled: boolean }[];
	readonly waits: readonly (WaitPair & { readonly root: string })[];
};

export function treeOf(state: AgendaState, urgent: boolean, after: readonly string[], closed: ReadonlySet<string>): OrderTree {
	return {
		rootKey: state.rootKey,
		urgent,
		items: Object.values(state.items).map((item) => ({ key: item.key, settled: isSettled(item) })),
		waits: openWaits(takeQueuedWaits(state, after, 0), closed),
	};
}

export function queuedTree(rootKey: string, urgent: boolean, after: readonly string[]): OrderTree {
	return { rootKey, urgent, items: [], waits: after.map((on) => ({ issue: rootKey, on, root: on, step: "implement" })) };
}

export function isAttended({ owners }: Pick<OrderGraph, "owners">, on: string, root: string): boolean {
	return owners.has(lower(on)) || owners.has(lower(root));
}

type Edges = Map<string, Set<string>>;

function link(edges: Edges, from: string, to: string): void {
	const targets = edges.get(from);
	if (targets === undefined) edges.set(from, new Set([to]));
	else targets.add(to);
	if (!edges.has(to)) edges.set(to, new Set());
}

export type OrderGraph = {
	readonly trees: ReadonlyMap<string, OrderTree>;
	readonly edges: ReadonlyMap<string, ReadonlySet<string>>;
	readonly labels: ReadonlyMap<string, string>;
	readonly owners: ReadonlyMap<string, string>;
};

const treeNode = (root: string): string => `tree ${lower(root)}`;
const itemNode = (root: string, key: string): string => `item ${lower(root)} ${lower(key)}`;

export function buildOrderGraph(trees: readonly OrderTree[], outside: ReadonlyMap<string, readonly string[]> = new Map()): OrderGraph {
	const byRoot = new Map(trees.map((tree) => [lower(tree.rootKey), tree]));
	const owners = new Map(trees.flatMap((tree) => tree.items.map((item) => [lower(item.key), lower(tree.rootKey)] as const)));
	for (const root of byRoot.keys()) owners.set(root, root);
	const edges: Edges = new Map();
	const labels = new Map<string, string>();
	const outsideNode = (key: string): string => {
		const node = `outside ${lower(key)}`;
		labels.set(node, key);
		return node;
	};
	const completionOf = (on: string, root: string): string => {
		const owner = owners.get(lower(on)) ?? owners.get(lower(root));
		return owner === undefined ? outsideNode(root) : treeNode(owner);
	};
	for (const tree of trees) {
		const own = treeNode(tree.rootKey);
		labels.set(own, tree.rootKey);
		edges.set(own, edges.get(own) ?? new Set());
		const unsettled = tree.items.filter((item) => !item.settled);
		for (const item of unsettled) {
			const node = itemNode(tree.rootKey, item.key);
			labels.set(node, item.key);
			link(edges, own, node);
		}
		for (const wait of tree.waits) {
			const early = wait.step === "implement" || wait.step === "merge";
			const treeWide = sameKey(wait.issue, tree.rootKey);
			const waiting = unsettled.filter((item) => early && (treeWide || sameKey(item.key, wait.issue)));
			const inTree = sameKey(wait.root, tree.rootKey);
			const prerequisite = inTree ? itemNode(tree.rootKey, wait.on) : completionOf(wait.on, wait.root);
			for (const item of waiting) link(edges, itemNode(tree.rootKey, item.key), prerequisite);
			if (treeWide || waiting.length === 0) link(edges, own, prerequisite);
		}
	}
	for (const [key, dependsOn] of outside) {
		if (owners.has(lower(key))) continue;
		for (const on of dependsOn) link(edges, outsideNode(key), completionOf(on, on));
	}
	return { trees: byRoot, edges, labels, owners };
}

export function childPrerequisites(
	{ trees, owners }: Pick<OrderGraph, "trees" | "owners">,
	outside: ReadonlyMap<string, readonly string[]> = new Map(),
): readonly string[] {
	const across = [...trees.values()].flatMap((tree) => tree.waits.filter((wait) => !sameKey(wait.root, tree.rootKey)));
	const beyond = [...outside.values()].flat().map((on) => ({ on, root: on }));
	const children = [...across, ...beyond].filter(
		({ on, root }) => !trees.has(lower(on)) && (owners.has(lower(on)) || owners.has(lower(root))),
	);
	return [...new Set(children.map(({ on }) => on))];
}

function components(edges: ReadonlyMap<string, ReadonlySet<string>>): readonly (readonly string[])[] {
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const out: string[][] = [];
	const visit = (start: string): void => {
		const work: { readonly node: string; readonly rest: Iterator<string> }[] = [];
		const enter = (node: string): void => {
			index.set(node, index.size);
			low.set(node, index.get(node)!);
			stack.push(node);
			onStack.add(node);
			work.push({ node, rest: (edges.get(node) ?? new Set<string>()).values() });
		};
		enter(start);
		while (work.length > 0) {
			const { node, rest } = work[work.length - 1]!;
			const step = rest.next();
			if (step.done !== true) {
				if (!index.has(step.value)) enter(step.value);
				else if (onStack.has(step.value)) low.set(node, Math.min(low.get(node)!, index.get(step.value)!));
				continue;
			}
			work.pop();
			const parent = work[work.length - 1];
			if (parent !== undefined) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(node)!));
			if (low.get(node) !== index.get(node)) continue;
			const component: string[] = [];
			for (;;) {
				const member = stack.pop()!;
				onStack.delete(member);
				component.push(member);
				if (member === node) break;
			}
			out.push(component);
		}
	};
	for (const node of edges.keys()) if (!index.has(node)) visit(node);
	return out;
}

function pathBetween(edges: ReadonlyMap<string, ReadonlySet<string>>, from: string, to: string): readonly string[] | null {
	const parents = new Map<string, string>();
	const queue = [from];
	for (const node of queue) {
		for (const next of edges.get(node) ?? []) {
			if (next === to) {
				const path = [to];
				for (let back: string | undefined = node; back !== undefined; back = parents.get(back)) path.push(back);
				return path.reverse();
			}
			if (next === from || parents.has(next)) continue;
			parents.set(next, node);
			queue.push(next);
		}
	}
	return null;
}

function describePath(graph: OrderGraph, path: readonly string[]): readonly string[] {
	const keys = path.map((node) => graph.labels.get(node) ?? node);
	return keys.filter((key, i) => i === 0 || !sameKey(key, keys[i - 1]!));
}

export function cyclesThrough(graph: OrderGraph, rootKey: string): readonly (readonly string[])[] {
	const own = treeNode(rootKey);
	const prefix = `item ${lower(rootKey)} `;
	return components(graph.edges).flatMap((component) => {
		const start = component.includes(own) ? own : component.filter((node) => node.startsWith(prefix)).sort()[0];
		if (start === undefined || (component.length === 1 && graph.edges.get(start)?.has(start) !== true)) return [];
		const path = pathBetween(graph.edges, start, start);
		return path === null ? [] : [describePath(graph, path)];
	});
}

export type TreeRank = { readonly urgent: boolean; readonly path: number; readonly blocks: readonly string[] };

export type ResourceEdge = { readonly waiter: string; readonly holder: string };

export function rankTrees(graph: OrderGraph, resourceEdges: readonly ResourceEdge[] = []): ReadonlyMap<string, TreeRank> {
	const edges: Edges = new Map([...graph.edges].map(([node, targets]) => [node, new Set(targets)]));
	for (const { waiter, holder } of resourceEdges) {
		if (graph.trees.has(lower(waiter)) && graph.trees.has(lower(holder))) link(edges, treeNode(waiter), treeNode(holder));
	}
	const dependents: Edges = new Map([...edges.keys()].map((node) => [node, new Set<string>()]));
	for (const [node, targets] of edges) for (const target of targets) link(dependents, target, node);
	const groups = components(edges);
	const groupOf = new Map(groups.flatMap((members, i) => members.map((node) => [node, i] as const)));
	const beyond: number[] = [];
	for (let i = groups.length - 1; i >= 0; i -= 1) {
		let longest = 0;
		for (const node of groups[i]!) {
			for (const next of dependents.get(node) ?? []) {
				const group = groupOf.get(next)!;
				if (group !== i) longest = Math.max(longest, beyond[group]! + groups[group]!.length);
			}
		}
		beyond[i] = longest;
	}
	const ranks = new Map<string, TreeRank>();
	for (const [root, tree] of graph.trees) {
		const own = treeNode(root);
		const reached = new Set([own]);
		for (const node of reached) for (const next of dependents.get(node) ?? []) reached.add(next);
		const blocked = [...graph.trees].filter(([other]) => other !== root && reached.has(treeNode(other))).map(([, other]) => other);
		ranks.set(root, {
			urgent: tree.urgent || blocked.some((other) => other.urgent),
			path: beyond[groupOf.get(own)!]!,
			blocks: blocked.map((other) => other.rootKey),
		});
	}
	return ranks;
}
