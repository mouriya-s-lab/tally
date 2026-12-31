import { claimRoot } from "./claim.ts";
import { beginTransitTransaction, finishQueue, loadTallyGraph, prMergeQueueState, releaseTransitTransaction } from "./contract/probe.ts";
import type { PrMergeQueueState } from "./contract/protocol.ts";
import { getIssue, getPr, type MergeQueueMode, type PrData, prsFrom, repoMergeQueueMode } from "./github.ts";
import { type CommandStatus, writeJson } from "./output.ts";
import { UsageError } from "./proc.ts";
import { type QueuePlace, readPlace } from "./queue-entry.ts";
import { type Ref, type Repo, refKey } from "./ref.ts";

export type QueueAction = "enter" | "leave" | "show";

export type QueueCommandDeps = {
  readonly openPrs: (root: Ref) => Promise<readonly PrData[]>;
  readonly queueMode: (repo: Repo, pr: PrData) => Promise<MergeQueueMode>;
  readonly place: (root: Ref, pr: Ref, base: string) => Promise<QueuePlace>;
  readonly enter: (root: Ref, prs: readonly Ref[]) => Promise<void>;
  readonly leave: (root: Ref, prs: readonly Ref[]) => Promise<void>;
  readonly finish: (root: Ref) => Promise<readonly Ref[]>;
};

async function openTransitPrs(root: Ref): Promise<readonly PrData[]> {
  const graph = await loadTallyGraph(root);
  const refs = await Promise.all(graph.repos.map((repo) => prsFrom(repo, graph.transitBranch, "open")));
  return Promise.all(refs.flat().map((pr) => getPr(pr)));
}

const DEPS: QueueCommandDeps = {
  openPrs: openTransitPrs,
  queueMode: repoMergeQueueMode,
  place: readPlace,
  enter: beginTransitTransaction,
  leave: releaseTransitTransaction,
  finish: async (root) => finishQueue(root, (await loadTallyGraph(root)).repos),
};

export type QueueRow = { readonly pr: Ref; readonly state: PrMergeQueueState };

export type QueueReport = {
  readonly status: CommandStatus;
  readonly summary: string;
  readonly rows: readonly QueueRow[];
};

const mayProceed = ({ state }: QueueRow): boolean =>
  state.kind === "in_queue" || (state.kind === "transaction_active" && state.conflict === null);

function describeState(state: PrMergeQueueState): string {
  switch (state.kind) {
    case "idle":
      return "没有排队";
    case "evicted":
      return `被合并队列移出：${state.detail}`;
    case "in_queue":
      return "已提交落盘，等合并队列合入";
    case "queued_for_turn":
      return state.waitingFor.length === 0
        ? "已排队，等合并队列比对分支"
        : `已排队，等 ${state.waitingFor.map((n) => `#${n}`).join("、")} 先合入`;
    case "transaction_active":
      return state.conflict ?? "轮到了，可以修 CI、采证和落盘";
  }
}

export async function runQueue(root: Ref, action: QueueAction, deps: QueueCommandDeps = DEPS): Promise<QueueReport> {
  const open = await deps.openPrs(root);
  if (open.length === 0 && action === "leave") {
    const finished = await deps.finish(root);
    if (finished.length > 0) {
      return { status: "pass", summary: `已删除落盘后保留的排队记录，等它的中转根可以继续：${finished.map(refKey).join("、")}`, rows: [] };
    }
  }
  const queued: PrData[] = [];
  for (const pr of open) {
    if ((await deps.queueMode(pr.ref.repo, pr)) === "label") queued.push(pr);
  }
  if (queued.length === 0) return { status: "noop", summary: `${refKey(root)} 没有需要排标签合并队列的 open 中转 PR`, rows: [] };
  const readRows = (): Promise<readonly QueueRow[]> =>
    Promise.all(
      queued.map(async (pr) => ({ pr: pr.ref, state: prMergeQueueState(pr, await deps.place(root, pr.ref, pr.baseRefName)) })),
    );
  const rows = await readRows();
  switch (action) {
    case "show":
      return rows.every(mayProceed)
        ? { status: "pass", summary: `${refKey(root)} 的全部中转 PR 都轮到了`, rows }
        : { status: "fail", summary: `${refKey(root)} 还没有轮到`, rows };
    case "enter": {
      const outside = rows.filter(({ state }) => state.kind === "idle" || state.kind === "evicted").map(({ pr }) => pr);
      if (outside.length === 0) return { status: "noop", summary: `${refKey(root)} 已在排队`, rows };
      await deps.enter(root, outside);
      return { status: "pass", summary: `已排队：${outside.map(refKey).join("、")}`, rows: [] };
    }
    case "leave": {
      const verifying = rows.filter(({ state }) => state.kind === "queued_for_turn" || state.kind === "transaction_active").map(({ pr }) => pr);
      if (verifying.length === 0) return { status: "noop", summary: `${refKey(root)} 没有可以让出的排队`, rows };
      await deps.leave(root, verifying);
      return { status: "pass", summary: `已让出，再次排队时沿用原来的号：${verifying.map(refKey).join("、")}`, rows: [] };
    }
  }
}

export async function queueCommand(ref: Ref, action: QueueAction, json: boolean): Promise<number> {
  const agendaRoot = process.env.TALLY_AGENDA_ROOT;
  if (action !== "show" && agendaRoot !== undefined && agendaRoot !== "") {
    throw new UsageError(`本席位由 conductor 派出，${agendaRoot} 的排队由 conductor 管理`);
  }
  const root = claimRoot(await getIssue(ref));
  const report = await runQueue(root, action);
  const ok = report.status !== "fail";
  const lines = report.rows.map(({ pr, state }) => `${refKey(pr)}：${describeState(state)}`);
  if (json) {
    writeJson({
      ok,
      command: "queue",
      status: report.status,
      target: { kind: "issue", ref: refKey(root) },
      summary: report.summary,
      reasons: ok ? [] : lines,
      warnings: [],
      nextSteps: [],
      data: { prs: report.rows.map(({ pr, state }) => ({ pr: refKey(pr), ...state })) },
    });
  } else {
    process.stdout.write(`${[report.summary, ...lines].join("\n")}\n`);
  }
  return ok ? 0 : 1;
}
