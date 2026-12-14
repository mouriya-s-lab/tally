import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseRef, type Ref, refKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";

export const LAUNCHER_PORT = 47591;
export const LAUNCHER_ORIGIN = `http://127.0.0.1:${LAUNCHER_PORT}`;

export type LaunchTarget = {
	readonly issue: Ref;
	readonly reference: string;
	readonly cwd: string;
};

export type Rejection = { readonly kind: "rejected"; readonly reason: string };

const refuse = (reason: string): { readonly ok: false; readonly error: Rejection } => ({
	ok: false,
	error: { kind: "rejected", reason },
});

export function isUserNavigation(navigation: { readonly mode: string | undefined; readonly user: string | undefined }): boolean {
	return navigation.mode === "navigate" && navigation.user === "?1";
}

export function parseLinkPath(pathname: string): Result<Ref, Rejection> {
	const segments = pathname.split("/").filter((s) => s.length > 0);
	if (segments.length !== 4) return refuse("URL path must be /<owner>/<repo>/issues/<number>");
	const [owner, repo, kind, number] = segments as [string, string, string, string];
	if (kind !== "issues") return refuse("URL path must target /issues/<number>");
	const reference = `${owner}/${repo}#${number}`;
	const parsed = parseRef(reference);
	return parsed !== null ? { ok: true, value: parsed } : refuse(`Invalid issue reference: ${reference}`);
}

export async function resolveTarget(input: {
	readonly pathname: string;
	readonly search: string;
}): Promise<Result<LaunchTarget, Rejection>> {
	const path = parseLinkPath(input.pathname);
	if (!path.ok) return path;
	const raw = new URLSearchParams(input.search).get("spec");
	if (raw === null || raw.length === 0) return refuse("Missing ?spec=<JSON> query parameter");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return refuse("spec query parameter is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return refuse("spec must be a JSON object");
	}
	const rec = parsed as Record<string, unknown>;
	if (typeof rec.cwd !== "string" || rec.cwd.trim() === "") {
		return refuse("spec.cwd must be a nonempty absolute directory path");
	}
	const cwd = rec.cwd.trim();
	if (!isAbsolute(cwd)) return refuse(`spec.cwd must be absolute: ${cwd}`);
	const info = await stat(cwd).catch(() => null);
	if (!info?.isDirectory()) return refuse(`Directory does not exist: ${cwd}`);
	return { ok: true, value: { issue: path.value, reference: refKey(path.value), cwd } };
}

const LINK_PATTERN = new RegExp(`${LAUNCHER_ORIGIN.replaceAll(".", "\\.")}/[^\\s()<>"'\\]]+`, "g");

export function launcherLinks(text: string): URL[] {
	return [...text.matchAll(LINK_PATTERN)].flatMap((match) => (URL.canParse(match[0]) ? [new URL(match[0])] : []));
}
