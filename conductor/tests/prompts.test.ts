import { describe, expect, test } from "bun:test";
import { loadPromptTemplate, renderTemplate } from "../src/domain/prompts.ts";
import type { SeatRole } from "../src/domain/types.ts";

const WAIT_UPSTREAM_ROLES: readonly SeatRole[] = ["acceptance", "deliver", "ci_fix", "conflict_fix"];

const SAMPLE_VARS: Readonly<Record<SeatRole, Readonly<Record<string, string>>>> = {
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
	test("all four non-review seats render cleanly with uniform blocker and escalation rules", async () => {
		const blockerSections: string[] = [];

		for (const role of WAIT_UPSTREAM_ROLES) {
			const template = await loadPromptTemplate(role, null);
			const rendered = renderTemplate(template, SAMPLE_VARS[role]);
			const { protocolPrefix, blockerSection } = splitBlockerRulesSection(rendered);

			expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
			expect(protocolPrefix).toContain("tally_wait_upstream");
			expect(protocolPrefix).toContain("tally_file_upstream_issue");
			expect(rendered).toContain("**Tool hygiene**");
			expect(rendered).toContain("`cat`, `head`, `tail`, `grep`, `rg`, `sed`, or `echo >`");
			expect(rendered).toContain("**Context hygiene**");
			expect(rendered).toContain("compactions");
			expect(blockerSection).toContain("## Blocker & Escalation Rules");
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
			expect(blockerSection).toContain("{ repo, title, body, resources }");
			expect(blockerSection).toContain("All upstream tests and verification MUST run on `soroic`");
			expect(blockerSection).toContain("NEVER fall back to local macOS workstation tests or substitute `--dry-run`");
			expect(blockerSection).toContain('explicitly pass `resources: ["soroic:acceptance"]`');
			expect(blockerSection).toContain("stateless `soroic` sandbox");
			expect(blockerSection).not.toContain("22-scenario");
			expect(blockerSection).not.toContain("pass `resources: []`");
			expect(blockerSection).toContain('["soroic:acceptance"]');
			expect(blockerSection).toContain("$TALLY_HELD_RESOURCES");
			expect(blockerSection).toContain("tally_acquire_resource");
			expect(blockerSection).toContain('{ resources: ["soroic:acceptance"], reason }');
			expect(blockerSection).toContain("NEVER poll, sleep, or loop in the shell");
			expect(blockerSection).toContain("PEPGENT_*_REF");
			expect(blockerSection).toContain("treat the testbed as dirty");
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

	test("conflict_fix prompt documents lock-free express bug fast path exemption", async () => {
		const template = await loadPromptTemplate("conflict_fix", null);
		const rendered = renderTemplate(template, SAMPLE_VARS.conflict_fix);

		expect(rendered).toContain("Express `bug` fast path (lock-free)");
		expect(rendered).toContain("If the PR carries the `bug` label");
		expect(rendered).toContain("do NOT require");
		expect(rendered).toContain("NEVER abort");
		expect(rendered).toContain("merge-queue: action-required");
		expect(rendered).toContain("git push --force-with-lease");
	});

	test("deliver and conflict_fix prompts require soroic execution and lock discipline, and acceptance prompt requires transitive builds and batched evidence", async () => {
		const deliverRendered = renderTemplate(await loadPromptTemplate("deliver", null), SAMPLE_VARS.deliver);
		expect(deliverRendered).toContain("soroic-ci");
		expect(deliverRendered).toContain("pepgent-e2e");
		expect(deliverRendered).toContain('tally_acquire_resource(["soroic:acceptance"])');
		expect(deliverRendered).toContain("real tests and verification checks on `soroic`");
		expect(deliverRendered).toContain("on the local macOS workstation or substitute `--dry-run`");
		expect(deliverRendered).not.toContain("verify locally");
		expect(deliverRendered).not.toContain("stays strictly local");

		const conflictFixRendered = renderTemplate(await loadPromptTemplate("conflict_fix", null), SAMPLE_VARS.conflict_fix);
		expect(conflictFixRendered).toContain("real verification suite on `soroic`");
		expect(conflictFixRendered).toContain("NEVER run test suites on the local macOS workstation or substitute `--dry-run`");
		expect(conflictFixRendered).toContain('tally_acquire_resource(["soroic:acceptance"])');
		expect(conflictFixRendered).not.toContain("local verification suite");
		expect(conflictFixRendered).not.toContain("locally verified");

		const acceptanceRendered = renderTemplate(await loadPromptTemplate("acceptance", null), SAMPLE_VARS.acceptance);
		expect(acceptanceRendered).toContain("Pepgent/deploy");
		expect(acceptanceRendered).toContain("central.py release");
		expect(acceptanceRendered).toContain("transitive downstream consumer images in `builds`");
		expect(acceptanceRendered).toContain("pipeline.py");
		expect(acceptanceRendered).toContain("omp-agent");
		expect(acceptanceRendered).toContain("biomni");
		expect(acceptanceRendered).toContain("omp-pepgent");
		expect(acceptanceRendered).toContain("lab-web");
		expect(acceptanceRendered).toContain("ghc ev run ... --result");
		expect(acceptanceRendered).not.toContain("ONLY the image targets whose source actually changed in `builds`");
	});

	test("review seat prompt renders cleanly, enforces tool/context hygiene, and never mentions tally_wait_upstream", async () => {
		const template = await loadPromptTemplate("review", null);
		const rendered = renderTemplate(template, SAMPLE_VARS.review);

		expect(rendered).not.toMatch(/\{\{[A-Za-z0-9_]+\}\}/);
		expect(rendered).toContain("**Tool hygiene**");
		expect(rendered).toContain("**Context hygiene**");
		expect(rendered).toContain("tally_verdict");
		expect(rendered).not.toContain("tally_wait_upstream");
		expect(rendered).not.toContain("tally_file_upstream_issue");
		expect(rendered).not.toContain("tally_acquire_resource");
		expect(rendered).not.toContain("## Blocker & Escalation Rules");
	});
});
