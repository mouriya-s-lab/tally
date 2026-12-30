import { join } from "node:path";
import type { GatewayConfig } from "../src/domain/types.ts";
import { DUMMY_GATEWAY_TOKEN, startFakeGateway, writeOmpProfile } from "./fake-gateway.ts";

export type LlmStep =
	{ readonly kind: "tool"; readonly name: string; readonly args: Readonly<Record<string, unknown>> } | { readonly kind: "silent" };

export type LlmTurn = {
	readonly at: number;
	readonly model: string;
	readonly tools: readonly string[];
	readonly messages: string;
};

export type MockLlm = {
	readonly gateway: GatewayConfig;
	readonly model: string;
	readonly env: Readonly<Record<string, string>>;
	readonly turns: readonly LlmTurn[];
	stop(): void;
};

type MessagesRequest = {
	readonly model: string;
	readonly messages: readonly unknown[];
	readonly tools?: ReadonlyArray<{ readonly name: string }>;
};

type Block =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "tool"; readonly id: string; readonly name: string; readonly args: Readonly<Record<string, unknown>> };

const MODEL = "anthropic/claude-sonnet-5-6";

export function completion(model: string, block: Block): Response {
	const [contentBlock, delta] =
		block.kind === "text"
			? [
					{ type: "text", text: "" },
					{ type: "text_delta", text: block.text },
				]
			: [
					{ type: "tool_use", id: block.id, name: block.name, input: {} },
					{ type: "input_json_delta", partial_json: JSON.stringify(block.args) },
				];
	const usage = { input_tokens: 1, output_tokens: 1 };
	const events = [
		{
			type: "message_start",
			message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, usage },
		},
		{ type: "content_block_start", index: 0, content_block: contentBlock },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: block.kind === "text" ? "end_turn" : "tool_use" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

export function startMockLlm(dir: string, steps: readonly LlmStep[]): MockLlm {
	const turns: LlmTurn[] = [];
	const fake = startFakeGateway({
		answers: {
			"/v1/messages": (raw) => {
				const body = raw as MessagesRequest;
				const wireNames = new Map((body.tools ?? []).map((tool) => [tool.name.replace(/^_/, ""), tool.name]));
				const tools = [...wireNames.keys()];
				if (!tools.includes("tally_escalate")) return completion(body.model, { kind: "text", text: "ok" });
				const step = steps[turns.length] ?? { kind: "silent" };
				turns.push({ at: Date.now(), model: body.model, tools, messages: JSON.stringify(body.messages) });
				switch (step.kind) {
					case "tool":
						return completion(body.model, {
							kind: "tool",
							id: `toolu_${turns.length}`,
							name: wireNames.get(step.name) ?? step.name,
							args: step.args,
						});
					case "silent":
						return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
				}
			},
		},
	});

	const home = join(dir, "home");
	writeOmpProfile(join(home, ".omp"), "tally", {
		config: "modelRoles:\n  default: anthropic/claude-haiku-5-5:high\n",
		models: `providers:\n  anthropic:\n    baseUrl: ${fake.config.url}\n    apiKey: ${DUMMY_GATEWAY_TOKEN}\n    api: anthropic-messages\n    auth: apiKey\n    authHeader: true\n`,
	});
	return {
		gateway: fake.config,
		model: MODEL,
		env: { HOME: home, PI_CONFIG_DIR: ".omp", PI_NO_TITLE: "1" },
		turns,
		stop: fake.stop,
	};
}
