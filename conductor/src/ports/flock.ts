import { dlopen, FFIType, read } from "bun:ffi";
import { setTimeout as sleep } from "node:timers/promises";

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const RETRY_MS = 20;

type Flock = {
	flock: (fd: number, operation: number) => number;
	getpgrp: () => number;
	errno: () => number;
	wouldBlock: number;
};
let kernel: Flock | null = null;

function system(): Flock {
	if (kernel !== null) return kernel;
	if (process.platform === "darwin") {
		const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			getpgrp: { args: [], returns: FFIType.i32 },
			__error: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, getpgrp: symbols.getpgrp, errno: () => read.i32(symbols.__error()!), wouldBlock: 35 };
	} else if (process.platform === "linux") {
		const { symbols } = dlopen("libc.so.6", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			getpgrp: { args: [], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, getpgrp: symbols.getpgrp, errno: () => read.i32(symbols.__errno_location()!), wouldBlock: 11 };
	} else {
		throw new Error(`File locking needs flock(2), unsupported on ${process.platform}`);
	}
	return kernel;
}

export function currentProcessGroup(): number {
	return system().getpgrp();
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function signalProcess(target: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(target, signal);
		return true;
	} catch {
		return false;
	}
}

export function killProcessTree(
	target: { readonly pid: number; readonly pgid: number | null; readonly childPids: readonly number[] },
	signal: NodeJS.Signals,
): void {
	const seen = new Set<number>();
	for (const childPid of target.childPids) {
		if (!Number.isInteger(childPid) || childPid <= 0 || childPid === process.pid || seen.has(childPid)) continue;
		seen.add(childPid);
		signalProcess(childPid, signal);
	}
	if (target.pgid !== null && target.pgid > 0 && target.pgid === target.pid && target.pgid !== process.pid) {
		signalProcess(-target.pgid, signal);
	}
	if (target.pid > 0 && target.pid !== process.pid) {
		signalProcess(target.pid, signal);
	}
}

export function tryLockExclusive(fd: number, path: string): boolean {
	const sys = system();
	for (;;) {
		if (sys.flock(fd, LOCK_EX | LOCK_NB) === 0) return true;
		const errno = sys.errno();
		if (errno === sys.wouldBlock) return false;
		if (errno !== EINTR) throw new Error(`Cannot lock ${path}: flock failed with errno ${errno}`);
	}
}

export async function lockExclusive(fd: number, path: string): Promise<void> {
	while (!tryLockExclusive(fd, path)) await sleep(RETRY_MS);
}
