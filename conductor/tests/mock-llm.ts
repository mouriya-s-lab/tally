import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type LlmStep =
	{ readonly kind: "tool"; readonly name: string; readonly args: Readonly<Record<string, unknown>> } | { readonly kind: "silent" };

export type LlmTurn = {
	readonly at: number;
	readonly tools: readonly string[];
	readonly messages: string;
};

export type MockLlm = {
	readonly model: string;
	readonly env: Readonly<Record<string, string>>;
	readonly turns: readonly LlmTurn[];
	stop(): Promise<void>;
};

type ChatRequest = {
	readonly messages: readonly unknown[];
	readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>;
};

function completion(delta: Readonly<Record<string, unknown>>, finishReason: "tool_calls" | "stop"): Response {
	const base = { id: "mock", object: "chat.completion.chunk", created: 0, model: "seat" };
	const frames = [
		{ ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
	];
	return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

export function startMockLlm(dir: string, steps: readonly LlmStep[]): MockLlm {
	const turns: LlmTurn[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(req) {
			if (req.method !== "POST") return new Response("not found", { status: 404 });
			const body = (await req.json()) as ChatRequest;
			const tools = (body.tools ?? []).map((tool) => tool.function.name);
			if (!tools.includes("tally_escalate")) return completion({ content: "ok" }, "stop");
			const step = steps[turns.length] ?? { kind: "silent" };
			turns.push({ at: Date.now(), tools, messages: JSON.stringify(body.messages) });
			switch (step.kind) {
				case "tool":
					return completion(
						{
							tool_calls: [
								{
									index: 0,
									id: `call_${turns.length}`,
									type: "function",
									function: { name: step.name, arguments: JSON.stringify(step.args) },
								},
							],
						},
						"tool_calls",
					);
				case "silent":
					return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
			}
		},
	});

	const home = join(dir, "home");
	const agentDir = join(home, ".omp", "profiles", "tally", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.yml"),
		`providers:
  mock:
    baseUrl: http://127.0.0.1:${server.port}/v1
    api: openai-completions
    auth: none
    models:
      - id: seat
        name: Seat
        reasoning: false
        input: [text]
        contextWindow: 128000
        maxTokens: 8192
`,
	);
	return {
		model: "mock/seat",
		env: { HOME: home, PI_NO_TITLE: "1" },
		turns,
		stop: () => server.stop(true),
	};
}
