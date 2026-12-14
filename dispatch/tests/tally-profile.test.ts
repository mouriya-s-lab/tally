import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Runner } from "../src/launcher/exec.ts";
import { installTallyProfile } from "../src/launcher/tally-profile.ts";

async function skill(root: string, name: string): Promise<void> {
	await mkdir(join(root, name), { recursive: true });
	await writeFile(join(root, name, "SKILL.md"), `# ${name}\n`);
}

test("install refuses before touching omp while a repository skill is not installed, then limits the profile to the repository skills", async () => {
	const root = await mkdtemp("/tmp/tally-profile-");
	try {
		const sources = { skillsRoot: join(root, "skills"), installedSkills: join(root, "installed") };
		await skill(sources.skillsRoot, "writing-pr");
		await skill(sources.skillsRoot, "review-pr");
		await mkdir(join(sources.skillsRoot, "notes"), { recursive: true });
		await skill(sources.installedSkills, "writing-pr");
		const calls: string[][] = [];
		const exec: Runner = async (command, args) => {
			calls.push([command, ...args]);
			return { code: 0, stdout: "", stderr: "" };
		};

		expect(await installTallyProfile(exec, sources)).toMatchObject({ ok: false, error: expect.stringContaining("review-pr") });
		expect(calls).toEqual([]);

		await skill(sources.installedSkills, "review-pr");
		expect(await installTallyProfile(exec, sources)).toMatchObject({ ok: true, value: { skills: ["review-pr", "writing-pr"] } });
		expect(calls.map((call) => call.slice(0, 5))).toEqual([
			["omp", "--profile", "tally", "plugin", "link"],
			["omp", "--profile", "tally", "plugin", "install"],
			["omp", "--profile", "tally", "config", "set"],
		]);
		expect(calls.at(-1)?.slice(5)).toEqual(["skills.includeSkills", '["review-pr","writing-pr"]']);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
