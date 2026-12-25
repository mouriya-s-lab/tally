import type { GatewayConfig } from "../src/domain/types.ts";
import { startFakeGateway } from "./fake-gateway.ts";

type JsonRecord = Readonly<Record<string, unknown>>;

export type ModelStep = { readonly shell: string } | { readonly tool: string; readonly args: JsonRecord } | { readonly silent: true };

export type SeatModel = {
	readonly gateway: GatewayConfig;
	script(steps: readonly ModelStep[]): void;
	toolOutputs(): readonly string[];
	efforts(): readonly string[];
	lastInput(): string;
	stop(): void;
};

type ResponsesRequest = {
	readonly input: readonly JsonRecord[];
	readonly tools?: readonly JsonRecord[];
	readonly reasoning?: { readonly effort?: string };
};

function stream(item: JsonRecord): Response {
	const response = { id: "resp_1", object: "response", created_at: 0, model: "seat", status: "in_progress", output: [] };
	const events: readonly (JsonRecord & { readonly type: string })[] = [
		{ type: "response.created", response },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
		{ type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } },
		{
			type: "response.completed",
			response: {
				...response,
				status: "completed",
				output: [{ ...item, status: "completed" }],
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
			},
		},
	];
	const body = events.map((event, n) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: n })}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export function startSeatModel(): SeatModel {
	let steps: readonly ModelStep[] = [];
	let calls = 0;
	let last: ResponsesRequest = { input: [] };
	const efforts: string[] = [];
	const text = (value: string): Response =>
		stream({ id: `msg_${calls}`, type: "message", role: "assistant", content: [{ type: "output_text", text: value, annotations: [] }] });

	const fake = startFakeGateway({
		answers: {
			"/v1/responses": (raw) => {
				const body = raw as ResponsesRequest;
				const names = (body.tools ?? []).map((tool) => String(tool.name ?? ""));
				if (!names.some((name) => name.includes("tally_escalate"))) return text("ok");
				efforts.push(body.reasoning?.effort ?? "absent");
				last = body;
				const step = steps[calls] ?? { silent: true };
				calls += 1;
				if ("silent" in step) return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
				const [name, args] =
					"shell" in step
						? [names.find((n) => /^(exec|shell|bash|exec_command|run_command)$/.test(n)), { command: step.shell, cmd: step.shell }]
						: [names.find((n) => n.includes(step.tool)), step.args];
				if (name === undefined) return text(`no such tool among ${names.join(",")}`);
				return stream({
					id: `fc_${calls}`,
					type: "function_call",
					call_id: `call_${calls}_${Date.now()}`,
					name,
					arguments: JSON.stringify(args),
				});
			},
		},
	});
	return {
		gateway: fake.config,
		script(next) {
			steps = next;
			calls = 0;
		},
		toolOutputs: () =>
			last.input
				.filter((item) => item.type === "function_call_output")
				.map((item) => JSON.stringify(item.output))
				.reverse(),
		efforts: () => efforts,
		lastInput: () => JSON.stringify(last.input),
		stop: fake.stop,
	};
}
