import { hasGhcLabel, type IssueData, type PrData } from "./github.ts";
import { firstLine } from "./pr.ts";
import { type Ref, sameRef, transitRootOf, treeBranch } from "./ref.ts";

type GetIssue = (ref: Ref) => Promise<IssueData>;

async function topIssue(issue: IssueData, getIssue: GetIssue): Promise<IssueData> {
  let top = issue;
  while (top.parent !== null) top = await getIssue(top.parent);
  return top;
}

export async function issueManaged(issue: IssueData, getIssue: GetIssue): Promise<boolean> {
  return hasGhcLabel((await topIssue(issue, getIssue)).labels);
}

export async function prManaged(pr: PrData, getIssue: GetIssue): Promise<boolean> {
  const declared = firstLine(pr.body, pr.ref);
  const named = declared === null ? [] : [declared.kind === "issue" ? declared.issue : declared.root];
  const linked = [...named, ...pr.closingIssues.filter((c) => !named.some((n) => sameRef(n, c)))];
  const tops: Ref[] = [];
  for (const ref of linked) {
    const top = await topIssue(await getIssue(ref), getIssue);
    if (hasGhcLabel(top.labels)) return true;
    tops.push(top.ref);
  }
  for (const branch of [pr.baseRefName, pr.headRefName]) {
    if (tops.some((t) => treeBranch(t) === branch)) continue;
    const root = transitRootOf(branch, [pr.ref.repo]);
    if (root === null) continue;
    const top = await topIssue(await getIssue(root), getIssue);
    if (hasGhcLabel(top.labels)) return true;
    tops.push(top.ref);
  }
  return tops.length === 0 && hasGhcLabel(pr.labels);
}
