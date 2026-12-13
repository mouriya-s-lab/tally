import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AskRequest } from "../src/ports/contracts.ts";
import { createGuardiansPort } from "../src/ports/guardians.ts";

const REQUEST: AskRequest = {
	issue: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 42 },
	comment: 901,
	question: "Should retries back off exponentially?",
	tier: "complex",
};

type Captured = {
	readonly method: string | undefined;
	readonly url: string | undefined;
	readonly contentType: string | undefined;
	readonly body: unknown;
};

async function startGuardiansStub(
	replyFor: (request: Captured) => { readonly status: number; readonly body: string },
): Promise<{ readonly baseUrl: string; readonly requests: Captured[]; close: () => Promise<void> }> {
	const requests: Captured[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		const captured: Captured = {
			method: request.method,
			url: request.url,
			contentType: request.headers["content-type"],
			body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
		};
		requests.push(captured);
		const reply = replyFor(captured);
		response.writeHead(reply.status, { "content-type": "text/plain" });
		response.end(reply.body);
	});
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		baseUrl,
		requests,
		close: async () => {
			server.closeAllConnections();
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
		},
	};
}

describe("createGuardiansPort", () => {
	test("posts the expected payload to /v1/asks, normalizes trailing slashes, and accepts 200 and 202", async () => {
		let nextStatus = 200;
		const stub = await startGuardiansStub(() => ({ status: nextStatus, body: "accepted" }));
		try {
			const port = createGuardiansPort(`${stub.baseUrl}///`);
			expect(await port.requestAnswer(REQUEST)).toEqual({ ok: true, value: 200 });

			nextStatus = 202;
			expect(await port.requestAnswer(REQUEST)).toEqual({ ok: true, value: 202 });

			expect(stub.requests).toHaveLength(2);
			for (const seen of stub.requests) {
				expect(seen).toEqual({
					method: "POST",
					url: "/v1/asks",
					contentType: "application/json",
					body: {
						issue: "oh-my-omp/omp-dispatch#42",
						comment: 901,
						question: "Should retries back off exponentially?",
						tier: "complex",
					},
				});
			}
		} finally {
			await stub.close();
		}
	});

	test("maps 4xx responses to precondition and 5xx responses to unavailable with response body details", async () => {
		let reply = { status: 400, body: "invalid tier" };
		const stub = await startGuardiansStub(() => reply);
		try {
			const port = createGuardiansPort(stub.baseUrl);

			expect(await port.requestAnswer(REQUEST)).toEqual({
				ok: false,
				error: { kind: "precondition", message: `POST ${stub.baseUrl}/v1/asks answered HTTP 400: invalid tier` },
			});

			reply = { status: 422, body: "missing comment" };
			expect(await port.requestAnswer(REQUEST)).toEqual({
				ok: false,
				error: { kind: "precondition", message: `POST ${stub.baseUrl}/v1/asks answered HTTP 422: missing comment` },
			});

			reply = { status: 500, body: "internal error" };
			expect(await port.requestAnswer(REQUEST)).toEqual({
				ok: false,
				error: { kind: "unavailable", message: `POST ${stub.baseUrl}/v1/asks answered HTTP 500: internal error` },
			});

			reply = { status: 503, body: "overloaded" };
			expect(await port.requestAnswer(REQUEST)).toEqual({
				ok: false,
				error: { kind: "unavailable", message: `POST ${stub.baseUrl}/v1/asks answered HTTP 503: overloaded` },
			});
		} finally {
			await stub.close();
		}
	});

	test("maps ECONNREFUSED to unavailable", async () => {
		const stub = await startGuardiansStub(() => ({ status: 200, body: "" }));
		const deadBaseUrl = stub.baseUrl;
		await stub.close();

		const result = await createGuardiansPort(deadBaseUrl).requestAnswer(REQUEST);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.kind).toBe("unavailable");
			expect(result.error.message).toContain(`POST ${deadBaseUrl}/v1/asks:`);
		}
	});
});
