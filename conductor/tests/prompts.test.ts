import { describe, expect, test } from "bun:test";
import { loadPromptTemplate, renderTemplate } from "../src/domain/prompts.ts";
import type { SeatRole } from "../src/domain/types.ts";

const ALL_ROLES: readonly SeatRole[] = ["lead", "env_prep", "acceptance", "deliver", "ci_fix", "conflict_fix", "review"];
const WAIT_UPSTREAM_ROLES: readonly SeatRole[] = ["env_prep", "acceptance", "deliver", "ci_fix", "conflict_fix"];
const FORBIDDEN_PROJECT_TERMS: readonly string[] = [
	["pep", "gent"].join(""),
	["soro", "ic"].join(""),
	["soroi", "-store"].join(""),
	["komo", "do"].join(""),
	["slu", "rm"].join(""),
	["bio", "mni"].join(""),
	["duck", "lake"].join(""),
	["omp-rpc-", "mux"].join(""),
	["remote-", "step"].join(""),
	["omp-", "agent"].join(""),
	["lab-", "web"].join(""),
	["bb-", "reference"].join(""),
	["central", ".py"].join(""),
	["pipeline", ".py"].join(""),
	["local ", "macos ", "workstation"].join(""),
];

const SAMPLE_VARS: Readonly<Record<SeatRole, Readonly<Record<string, string>>>> = {
	lead: {
		rootKey: "acme/app#1",
		rootUrl: "https://github.com/acme/app/issues/1",
		transitBranch: "tree/acme-app-1",
		worktree: "/tmp/wt-lead",
		eventsPath: "/tmp/data/events.jsonl",
		daemonLogPath: "/tmp/data/daemon.log",
		problems: "- `acme/app#2`：timed out",
		items: "- acme/app#2 [blocked]",
		decisions: "none",
		rootBody: "Root body",
	},
	env_prep: {
		rootKey: "acme/app#1",
		targetKey: "acme/app#1",
		recordIssueKey: "acme/app#2",
		transitBranch: "tree/acme-app-1",
		items: "acme/app#2",
		worktree: "/tmp/wt-env-prep",
		context: "Transit context",
		issueBody: "Acceptance body",
	},
	acceptance: {
		rootKey: "acme/app#1",
		targetKey: "acme/app#1",
		recordIssueKey: "acme/app#2",
		transitBranch: "tree/acme-app-1",
		items: "acme/app#2",
		worktree: "/tmp/wt-acceptance",
		context: "Transit context",
		issueBody: "Acceptance body",
	},
	deliver: {
		issueKey: "acme/app#2",
		issueTitle: "Deliver item",
		issueUrl: "https://github.com/acme/app/issues/2",
		codeRepo: "acme/app",
		targetBase: "tree/acme-app-1",
		worktree: "/tmp/wt-deliver",
		stage: "implementing",
		prSummary: "none yet",
		context: "Deliver context",
		issueBody: "Deliver body",
	},
	ci_fix: {
		rootKey: "acme/app#1",
		rootUrl: "https://github.com/acme/app/issues/1",
		transitBranch: "tree/acme-app-1",
		transitPrs: "acme/app#10",
		head: "acme/app@abc1234",
		cycle: "1",
		failedChecks: "test",
		worktree: "/tmp/wt-ci-fix",
		context: "CI context",
	},
	conflict_fix: {
		rootKey: "acme/app#1",
		rootUrl: "https://github.com/acme/app/issues/1",
		prKey: "acme/app#10",
		prNumber: "10",
		prUrl: "https://github.com/acme/app/pull/10",
		repoKey: "acme/app",
		baseBranch: "main",
		headRefName: "tree/acme-app-1",
		head: "abc1234",
		cycle: "1",
		remainingCount: "1",
		worktree: "/tmp/wt-conflict",
		items: "acme/app#2",
		detail: "CONFLICT in src/index.ts",
		context: "Conflict context",
		rootBody: "Root body",
	},
	review: {
		issueKey: "acme/app#2",
		prKey: "acme/app#11",
		prUrl: "https://github.com/acme/app/pull/11",
		reviewMode: "initial",
		worktree: "/tmp/wt-review",
		context: "Review context",
		issueBody: "Review body",
	},
};

function splitBlockerRulesSection(prompt: string): { readonly protocolPrefix: string; readonly blockerSection: string } {
	const heading = "## Blocker & Escalation Rules";
	const index = prompt.indexOf(heading);
	expect(index).toBeGreaterThan(-1);
	return {
		protocolPrefix: prompt.slice(0, index),
		blockerSection: prompt.slice(index).trim(),
	};
}

describe("built-in seat prompt contracts", () => {
	test("all built-in seat templates render cleanly without harness-specific hygiene or project-specific terms", async () => {
		for (const role of ALL_ROLES) {
			const template = await loadPromptTemplate(role, null);
			const rendered = renderTemplate(template, SAMPLE_VARS[role]);
			const lower = rendered.toLowerCase();

			expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
			expect(rendered).not.toContain("Tool hygiene");
			expect(rendered).not.toContain("Context hygiene");
			for (const forbidden of FORBIDDEN_PROJECT_TERMS) {
				expect(lower).not.toContain(forbidden);
			}
		}
	});

	test("all seats that can wait upstream render cleanly with uniform blocker and escalation rules", async () => {
		const blockerSections: string[] = [];

		for (const role of WAIT_UPSTREAM_ROLES) {
			const template = await loadPromptTemplate(role, null);
			const rendered = renderTemplate(template, SAMPLE_VARS[role]);
			const { protocolPrefix, blockerSection } = splitBlockerRulesSection(rendered);

			expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
			expect(protocolPrefix).toContain("tally_wait_upstream");
			expect(protocolPrefix).toContain("tally_file_upstream_issue");
			expect(blockerSection).toContain("## Blocker & Escalation Rules");
			expect(blockerSection).toContain("**Shared execution resources**");
			expect(blockerSection).toContain("$TALLY_HELD_RESOURCES");
			expect(blockerSection).toContain("tally_acquire_resource");
			expect(blockerSection).toContain('{ resources: ["<resource>:acceptance"], reason }');
			expect(blockerSection).toContain("do not assume the shared environment is clean");
			expect(blockerSection).toContain("tally_wait_upstream");
			expect(blockerSection).toContain('{ issues: ["owner/repo#N", ...], reason }');
			expect(blockerSection).toContain("NEVER propose scope cuts");
			expect(blockerSection).toContain("结果 N");
			expect(blockerSection).toContain("weakening or skipping assertions/oracles");
			expect(blockerSection).toContain("widening timeouts or lowering concurrency");
			expect(blockerSection).toContain("landing partial results around unmerged prerequisites");
			expect(blockerSection).toContain("NEVER call `tally_escalate` for open external issues");
			expect(blockerSection).toContain("角色：发现");
			expect(blockerSection).toContain("tally_file_issue");
			expect(blockerSection).toContain("NEVER attach a bug from another repository under the current root via `tally_file_issue`");
			expect(blockerSection).toContain("Newly discovered bug in another repository (no open upstream issue)");
			expect(blockerSection).toContain("ghc template --scene <场景>");
			expect(blockerSection).toContain("测试形态：e2e");
			expect(blockerSection).toContain("## 依赖关系");
			expect(blockerSection).toContain("tally_file_upstream_issue");
			expect(blockerSection).toContain("{ repo, title, body, resources? }");
			expect(blockerSection).toContain("`resources` is optional");
			expect(blockerSection).toContain('["<resource>:acceptance"]');
			expect(blockerSection).toContain("NEVER poll, sleep, or loop in the shell");
			expect(blockerSection).toContain("tally_submit");
			expect(blockerSection).toContain("product/contract contradiction");
			expect(blockerSection).toContain("external infra, runner, or permission outage");
			expect(blockerSection).toContain("third-party external repository without write permission");
			expect(blockerSection).toContain("gh issue list -R <owner/repo> --state open");
			expect(blockerSection).toContain("NEVER run raw `gh issue create`");

			blockerSections.push(blockerSection);
		}

		const baseline = blockerSections[0]!;
		for (const section of blockerSections.slice(1)) {
			expect(section).toBe(baseline);
		}
	});

	test("conflict_fix prompt requires the transaction lock only when the PR held it at the start", async () => {
		const template = await loadPromptTemplate("conflict_fix", null);
		const rendered = renderTemplate(template, SAMPLE_VARS.conflict_fix);

		expect(rendered).toContain("Without `merge-queue: preparing`: no lock is held.");
		expect(rendered).toContain("If the lock was held when you started");
		expect(rendered).toContain("do NOT require");
		expect(rendered).toContain("NEVER abort");
		expect(rendered).toContain("merge-queue: action-required");
		expect(rendered).not.toContain("git push");
		expect(rendered).toContain("The tally tools commit and push your work");
	});

	test("deliver, conflict_fix, and acceptance prompts enforce generic contract verification and shared resource locking", async () => {
		const deliverRendered = renderTemplate(await loadPromptTemplate("deliver", null), SAMPLE_VARS.deliver);
		expect(deliverRendered).toContain("real tests and verification checks according to the repository's docs and issue contract");
		expect(deliverRendered).toContain("never substitute `--dry-run` or mocks");
		expect(deliverRendered).toContain("$TALLY_HELD_RESOURCES");
		expect(deliverRendered).toContain("tally_acquire_resource");

		const conflictFixRendered = renderTemplate(await loadPromptTemplate("conflict_fix", null), SAMPLE_VARS.conflict_fix);
		expect(conflictFixRendered).toContain("real verification suite according to the repository's own docs and issue contract");
		expect(conflictFixRendered).toContain("never substitute `--dry-run` or mocks");
		expect(conflictFixRendered).toContain("$TALLY_HELD_RESOURCES");
		expect(conflictFixRendered).toContain("tally_acquire_resource");

		const acceptanceRendered = renderTemplate(await loadPromptTemplate("acceptance", null), SAMPLE_VARS.acceptance);
		expect(acceptanceRendered).toContain("ghc ev check");
		expect(acceptanceRendered).toContain("$TALLY_HELD_RESOURCES");
		expect(acceptanceRendered).toContain("tally_acquire_resource");
	});

	test("review seat prompt renders cleanly without tool/context hygiene and never mentions tally_wait_upstream", async () => {
		const template = await loadPromptTemplate("review", null);
		const rendered = renderTemplate(template, SAMPLE_VARS.review);

		expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
		expect(rendered).not.toContain("Tool hygiene");
		expect(rendered).not.toContain("Context hygiene");
		expect(rendered).toContain("tally_verdict");
		expect(rendered).not.toContain("tally_wait_upstream");
		expect(rendered).not.toContain("tally_file_upstream_issue");
		expect(rendered).not.toContain("tally_acquire_resource");
		expect(rendered).not.toContain("## Blocker & Escalation Rules");
	});

	test("evidence review prompt renders every variable the daemon supplies", async () => {
		const template = await loadPromptTemplate("evidence_review", null);
		const rendered = renderTemplate(template, {
			rootKey: "acme/app#2",
			targetKey: "acme/app#11",
			packUrl: "https://github.com/acme/app/pull/11#issuecomment-5",
			recordIssueKey: "acme/app#2",
			transitBranch: "tree/acme-app-2",
			cycle: "1",
			items: "acme/app#2",
			issueBody: "Evidence body",
			context: "Evidence context",
			worktree: "/tmp/wt-evidence-review",
		});

		expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
		expect(rendered).toContain("https://github.com/acme/app/pull/11#issuecomment-5");
	});
});
