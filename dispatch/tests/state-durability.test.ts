import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { YAML } from "bun";
import type { Agenda } from "../src/domain/model.ts";
import { encodeAgenda } from "../src/domain/parse.ts";
import { parseWorkflow } from "../src/domain/workflow.ts";
import { createAgendaFiles } from "../src/ports/state.ts";

const parsedWorkflow = parseWorkflow(YAML.parse(await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text()));
if (!parsedWorkflow.ok) throw new Error(parsedWorkflow.error.reason);
const workflow = parsedWorkflow.value;

function agenda(): Agenda {
	return {
		id: "aaaabbbb-1111-4111-8111-111111111111",
		version: 1,
		nextId: 1,
		convenedAt: 1,
		lifecycle: "active",
		parent: null,
		workflow,
		closure: null,
		effects: [],
		run: { kind: "detached" },
		summary: null,
		tickets: [
			{
				id: "one",
				revision: 1,
				issue: { repo: { owner: "test", name: "repo" }, number: 1 },
				target: { repo: { owner: "test", name: "repo" }, base: "main" },
				dependsOn: [],
				contract: { revision: 1, bodyHash: "0".repeat(64), body: "" },
				state: "Coding",
				sessions: {},
				visits: { Coding: 1 },
				attempts: 0,
				started: false,
				pr: null,
				gates: {},
				rulings: [],
				notes: [],
				terminal: null,
				ask: null,
				resumeMessage: null,
			},
		],
	};
}

describe("durable ticket agenda files", () => {
	test("exact retries retain their version; conflicting writes and old envelopes are rejected", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-state-"));
		try {
			const files = createAgendaFiles(root),
				state = agenda();
			expect(await files.save(null, state)).toEqual({ ok: true, value: null });
			expect(await files.save(null, state)).toEqual({ ok: true, value: null });
			const loaded = await files.load(state.id);
			expect(loaded.ok).toBe(true);
			if (!loaded.ok) throw new Error(loaded.error.message);
			expect(loaded.value.version).toBe(1);
			const advanced = structuredClone(state);
			advanced.version = 2;
			advanced.tickets[0]!.notes.push({
				at: 2,
				author: { kind: "main" },
				kind: "ruling",
				text: "Advance only after a durable predecessor.",
			});
			expect(await files.save(9, advanced)).toEqual({
				ok: false,
				error: { kind: "versionConflict", message: `Agenda ${state.id}: expected 9, found 1` },
			});
			expect(await files.save(1, advanced)).toEqual({ ok: true, value: null });
			const path = join(root, "state", `${state.id}.json`),
				written = await readFile(path, "utf8");
			expect(written).toBe(`${JSON.stringify({ format: 9, state: encodeAgenda(advanced) })}\n`);
			const encoded: unknown = JSON.parse(written);
			expect(encoded).toMatchObject({ format: 9, state: { version: 2 } });
			await writeFile(path, JSON.stringify({ format: 8, state }));
			expect(await files.load(state.id)).toMatchObject({ ok: false, error: { kind: "unsupportedFormat" } });
			expect(await files.save(null, state)).toEqual({
				ok: false,
				error: { kind: "unsupportedFormat", message: `Agenda ${state.id}: unsupported format 8` },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("saving fsyncs the owned directory without opening ancestor directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-fsync-"));
		try {
			const driver = join(root, "trace.ts"),
				source = resolve("src/ports/state.ts");
			await writeFile(
				driver,
				`import {syncBuiltinESMExports} from 'node:module';
const fs=require('node:fs/promises');
const original=fs.open;
const directories:string[]=[];
fs.open=async (...args:Parameters<typeof original>)=>{
  const handle=await original(...args);
  if((await handle.stat()).isDirectory())directories.push(String(args[0]));
  return handle;
};
syncBuiltinESMExports();
// Dynamic import is intentional: instrument the builtin module before loading the port.
const {createAgendaFiles}=await import(${JSON.stringify(source)});
const result=await createAgendaFiles(${JSON.stringify(root)}).save(null,${JSON.stringify(agenda())});
console.log(JSON.stringify({result,directories}));`,
			);
			const child = Bun.spawn([process.execPath, driver], { stdout: "pipe", stderr: "pipe" });
			const output = await new Response(child.stdout).text(),
				errors = await new Response(child.stderr).text();
			expect(await child.exited).toBe(0);
			if (errors) throw new Error(errors);
			const parsed = z
				.object({ result: z.object({ ok: z.literal(true), value: z.literal(null) }), directories: z.array(z.string()) })
				.parse(JSON.parse(output));
			expect(new Set(parsed.directories)).toEqual(new Set([join(root, "state")]));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("a save publishes only by renaming a synced temporary file, then syncs the directory; an unchanged save syncs both in place", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-publish-"));
		try {
			const driver = join(root, "trace.ts"),
				source = resolve("src/ports/state.ts");
			await writeFile(
				driver,
				`import {syncBuiltinESMExports} from 'node:module';
const fs=require('node:fs/promises');
const original={open:fs.open,rename:fs.rename};
const trace:string[][]=[];
fs.open=async (...args:Parameters<typeof original.open>)=>{
  const handle=await original.open(...args);
  const path=String(args[0]),sync=handle.sync.bind(handle);
  trace.push(['open',path,String(args[1]??'r')]);
  handle.sync=async()=>{trace.push(['sync',path]);return sync();};
  return handle;
};
fs.rename=async (from:string,to:string)=>{trace.push(['rename',from,to]);return original.rename(from,to);};
syncBuiltinESMExports();
const {createAgendaFiles}=await import(${JSON.stringify(source)});
const files=createAgendaFiles(${JSON.stringify(root)});
const state=${JSON.stringify(agenda())};
const advanced=structuredClone(state);
advanced.version=2;
advanced.tickets[0].notes.push({at:2,author:{kind:'main'},kind:'ruling',text:'Advance.'});
const saves=[];
for(const [expected,value] of [[null,state],[null,state],[1,advanced]]){
  const from=trace.length;
  saves.push({result:await files.save(expected,value),trace:trace.slice(from)});
}
console.log(JSON.stringify(saves));`,
			);
			const child = Bun.spawn([process.execPath, driver], { stdout: "pipe", stderr: "pipe" });
			const output = await new Response(child.stdout).text(),
				errors = await new Response(child.stderr).text();
			expect(await child.exited).toBe(0);
			if (errors) throw new Error(errors);
			const saves = z
				.array(z.object({ result: z.object({ ok: z.literal(true), value: z.literal(null) }), trace: z.array(z.array(z.string())) }))
				.parse(JSON.parse(output));
			const directory = join(root, "state"),
				target = join(directory, `${agenda().id}.json`);
			const at = (trace: string[][], step: string[]) => trace.findIndex((entry) => Bun.deepEquals(entry, step));
			for (const save of [saves[0]!, saves[2]!]) {
				const renames = save.trace.filter(([kind]) => kind === "rename");
				expect(renames).toHaveLength(1);
				const [, temporary = "", renamedTo] = renames[0]!;
				expect(renamedTo).toBe(target);
				expect(temporary.startsWith(`${directory}/.`) && temporary.endsWith(".tmp")).toBe(true);
				expect(save.trace.filter(([kind, path, flags]) => kind === "open" && path === target && flags !== "r")).toEqual([]);
				const renamed = at(save.trace, renames[0]!);
				expect(at(save.trace, ["open", temporary, "wx"])).toBeGreaterThanOrEqual(0);
				expect(at(save.trace, ["sync", temporary])).toBeGreaterThanOrEqual(0);
				expect(at(save.trace, ["sync", temporary])).toBeLessThan(renamed);
				expect(save.trace.slice(renamed + 1)).toContainEqual(["sync", directory]);
			}
			const unchanged = saves[1]!.trace;
			expect(unchanged.filter(([kind]) => kind === "rename")).toEqual([]);
			expect(at(unchanged, ["sync", target])).toBeGreaterThanOrEqual(0);
			expect(unchanged.slice(at(unchanged, ["sync", target]) + 1)).toContainEqual(["sync", directory]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("an unchanged save repairs durability without replacing, whatever expectedVersion was passed", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-retry-"));
		try {
			const metrics = { replaces: 0, unchangedReplaces: 0 },
				files = createAgendaFiles(root, metrics),
				state = agenda();
			expect(await files.save(null, state)).toEqual({ ok: true, value: null });
			expect(metrics.replaces).toBe(1);
			expect(await files.save(null, state)).toEqual({ ok: true, value: null });
			expect(await files.save(9, state)).toEqual({ ok: true, value: null });
			expect(metrics.replaces).toBe(1);
			const conflicted = structuredClone(state);
			conflicted.version = 2;
			expect(await files.save(5, conflicted)).toEqual({
				ok: false,
				error: { kind: "versionConflict", message: `Agenda ${state.id}: expected 5, found 1` },
			});
			expect(metrics.replaces).toBe(1);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("list reads only the envelope head of each file and reports corrupt heads unchanged", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-list-"));
		try {
			const files = createAgendaFiles(root),
				state = agenda();
			expect(await files.save(null, state)).toEqual({ ok: true, value: null });
			const own = await readFile(join(root, "state", `${state.id}.json`), "utf8");
			const completed = (id: string, text: string) =>
				writeFile(
					join(root, "state", `${id}.json`),
					text.replace(state.id, id).replace('"lifecycle":"active"', '"lifecycle":"completed"').slice(0, -10),
				);
			await completed("bbbbcccc-2222-4222-8222-222222222222", own);
			await completed("ccccdddd-3333-4333-8333-333333333333", own);
			expect(await files.list()).toEqual({
				ok: true,
				value: [
					{ id: "aaaabbbb-1111-4111-8111-111111111111", lifecycle: "active" },
					{ id: "bbbbcccc-2222-4222-8222-222222222222", lifecycle: "completed" },
					{ id: "ccccdddd-3333-4333-8333-333333333333", lifecycle: "completed" },
				],
			});
			await writeFile(
				join(root, "state", "99999999-9999-4999-8999-999999999999.json"),
				'{"format":9,"state":{"id":"99999999-9999-4999-8999-999999999999","version":1',
			);
			expect(await files.list()).toEqual({
				ok: false,
				error: { kind: "corruptState", message: "Agenda 99999999-9999-4999-8999-999999999999: invalid JSON" },
			});
			await writeFile(join(root, "state", "88888888-8888-4888-8888-888888888888.json"), own);
			expect(await files.list()).toEqual({
				ok: false,
				error: { kind: "corruptState", message: "Agenda 88888888-8888-4888-8888-888888888888: envelope identity does not match filename" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
