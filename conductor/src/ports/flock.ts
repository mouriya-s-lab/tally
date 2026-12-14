import { dlopen, FFIType, read } from "bun:ffi";
import { setTimeout as sleep } from "node:timers/promises";

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const RETRY_MS = 20;

type Flock = { flock: (fd: number, operation: number) => number; errno: () => number; wouldBlock: number };
let kernel: Flock | null = null;

function system(): Flock {
	if (kernel !== null) return kernel;
	if (process.platform === "darwin") {
		const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			__error: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, errno: () => read.i32(symbols.__error()!), wouldBlock: 35 };
	} else if (process.platform === "linux") {
		const { symbols } = dlopen("libc.so.6", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, errno: () => read.i32(symbols.__errno_location()!), wouldBlock: 11 };
	} else {
		throw new Error(`File locking needs flock(2), unsupported on ${process.platform}`);
	}
	return kernel;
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
