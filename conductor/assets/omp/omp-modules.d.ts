declare module "@oh-my-pi/pi-catalog/models" {
	export function getBundledProviders(): readonly string[];
	export function getBundledModels(provider: string): ReadonlyArray<{ readonly id: string }>;
}

declare module "@oh-my-pi/pi-catalog/provider-models/descriptors" {
	export const PROVIDER_DESCRIPTORS: ReadonlyArray<{ readonly providerId: string }>;
}

declare module "@oh-my-pi/pi-ai/oauth/index" {
	export function getOAuthProviders(): ReadonlyArray<{ readonly id: string }>;
}

declare module "@oh-my-pi/pi-coding-agent/config/registry" {
	export type SettingsScope = { readonly __settingsScope: never };
	export type SettingHandle = {
		get(scope: SettingsScope): unknown;
		override(scope: SettingsScope, value: unknown): void;
	};
	export function lookup(id: string): SettingHandle | undefined;
}

declare module "@oh-my-pi/pi-coding-agent/task" {
	export type DiscoveredAgent = {
		readonly name: string;
		readonly source: "bundled" | "user" | "project";
		readonly filePath?: string;
		readonly model?: string | readonly string[];
		readonly prewalk?: string | boolean;
		readonly advisor?: string | boolean;
	};
	export function discoverAgents(cwd: string): Promise<{ readonly agents: readonly DiscoveredAgent[] }>;
}
