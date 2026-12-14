import { parseRef, type Ref, refKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";

export const LAUNCHER_PORT = 47591;
export const LAUNCHER_ORIGIN = `http://127.0.0.1:${LAUNCHER_PORT}`;

export type LaunchTarget = {
	readonly issue: Ref;
	readonly reference: string;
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

export function resolveTarget(pathname: string): Result<LaunchTarget, Rejection> {
	const path = parseLinkPath(pathname);
	if (!path.ok) return path;
	return { ok: true, value: { issue: path.value, reference: refKey(path.value) } };
}

const LINK_PATTERN = new RegExp(`${LAUNCHER_ORIGIN.replaceAll(".", "\\.")}/[^\\s()<>"'\\]]+`, "g");

export function launcherLinks(text: string): URL[] {
	return [...text.matchAll(LINK_PATTERN)].flatMap((match) => (URL.canParse(match[0]) ? [new URL(match[0])] : []));
}
