export type CommandStatus = "pass" | "warn" | "noop" | "fail" | "error";

export type JsonTarget = {
  readonly kind: string;
  readonly ref: string;
  readonly [k: string]: unknown;
};

export type JsonEnvelope<T = Record<string, unknown>> = {
  readonly ok: boolean;
  readonly command: string;
  readonly status: CommandStatus;
  readonly target?: JsonTarget;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly warnings: readonly string[];
  readonly nextSteps: readonly string[];
  readonly data?: T;
};

export function writeJson<T = Record<string, unknown>>(envelope: JsonEnvelope<T>): void {
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
}

export function formatErrorText(
  command: string,
  kind: "usage" | "env",
  message: string,
  diagnostics: readonly string[] = [],
  nextSteps: readonly string[] = [],
): string {
  const prefix = command === "" ? "ghc" : `ghc ${command}`;
  const label = kind === "usage" ? "用法错误" : "环境错误";
  const lines = [`${prefix} (${label}): ${message}`];
  for (const d of diagnostics) lines.push(`  ${d}`);
  for (const s of nextSteps) lines.push(`下一步：${s}`);
  return `${lines.join("\n")}\n`;
}

export function splitJsonFlag(args: readonly string[]): { readonly json: boolean; readonly rest: string[] } {
  let json = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (a === "--json") {
      json = true;
      continue;
    }
    rest.push(a);
  }
  return { json, rest };
}
