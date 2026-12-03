// Process boundary: every external program (gh, git, shell commands) runs through here.

export type ProcResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type ErrorDetails = {
  readonly diagnostics?: readonly string[];
  readonly nextSteps?: readonly string[];
};

export class UsageError extends Error {
  readonly diagnostics: readonly string[];
  readonly nextSteps: readonly string[];

  constructor(message: string, details?: ErrorDetails) {
    super(message);
    this.diagnostics = details?.diagnostics ?? [];
    this.nextSteps = details?.nextSteps ?? [];
  }
}

export class EnvError extends Error {
  readonly diagnostics: readonly string[];
  readonly nextSteps: readonly string[];

  constructor(message: string, details?: ErrorDetails) {
    super(message);
    this.diagnostics = details?.diagnostics ?? [];
    this.nextSteps = details?.nextSteps ?? [];
  }
}

export async function run(
  argv: readonly string[],
  opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {},
): Promise<ProcResult> {
  const proc = Bun.spawn([...argv], {
    cwd: opts.cwd,
    stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: opts.env === undefined ? process.env : { ...process.env, ...opts.env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function runOk(argv: readonly string[], opts: { cwd?: string; stdin?: string } = {}): Promise<string> {
  const r = await run(argv, opts);
  if (r.code !== 0) {
    const detail = r.stderr.trim() || r.stdout.trim() || "(无 stdout/stderr 输出)";
    throw new EnvError(`${argv.join(" ")} failed (exit ${r.code}): ${detail}`);
  }
  return r.stdout;
}

function parseJsonResponse(label: string, raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") throw new EnvError(`${label} returned empty output where JSON was expected`);
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new EnvError(`${label} returned invalid JSON (${msg}): ${trimmed.slice(0, 120)}`);
  }
}

export async function ghJson(args: readonly string[], stdin?: string): Promise<unknown> {
  const out = await runOk(["gh", ...args], { stdin });
  return parseJsonResponse(`gh ${args.join(" ")}`, out);
}

export async function graphql(query: string, variables: Record<string, string | number | null>): Promise<unknown> {
  const body = JSON.stringify({ query, variables });
  const out = await runOk(["gh", "api", "graphql", "--input", "-"], { stdin: body });
  const parsed = parseJsonResponse("gh api graphql", out) as { data?: unknown; errors?: { message: string }[] };
  if (parsed.errors !== undefined && parsed.errors.length > 0) {
    throw new EnvError(`GraphQL: ${parsed.errors.map((e) => e.message).join("; ")}`);
  }
  if (parsed.data === undefined || parsed.data === null) {
    throw new EnvError("GraphQL response missing data field");
  }
  return parsed.data;
}
