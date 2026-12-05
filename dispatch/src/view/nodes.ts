import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

export function node<K extends keyof JSX.IntrinsicElements>(
	kind: K,
	props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1],
	key?: string,
): JSXNode {
	return jsx(kind, props, key);
}

export function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

export function oneLine(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}
