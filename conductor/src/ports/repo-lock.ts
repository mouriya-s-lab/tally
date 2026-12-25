import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { lockExclusive } from "./flock.ts";

export async function lockRepo<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
	const path = `${repoRoot}.lock`;
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const handle = await open(path, "a", 0o600);
	try {
		await lockExclusive(handle.fd, path);
		return await work();
	} finally {
		await handle.close();
	}
}
