import { createHmac, randomUUID } from "node:crypto";
import type { Millis } from "../domain/types.ts";
import type { NotificationsConfig } from "../runtime/config.ts";

export type AlertSeverity = "warning" | "critical";

export type AlertSignal = {
	readonly event: string;
	readonly severity: AlertSeverity;
	readonly groupKey: string;
	readonly dedupeKey: string;
	readonly target: string;
	readonly title: string;
	readonly detail: string;
	readonly at?: Millis;
};

export type WebhookAlertPayload = {
	readonly event: string;
	readonly severity: AlertSeverity;
	readonly title: string;
	readonly text: string;
	readonly count: number;
	readonly targets: readonly string[];
	readonly at: string;
};

export type NotifierOptions = {
	readonly config: NotificationsConfig;
	readonly fetch?: typeof fetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly now?: () => Millis;
	readonly onLog?: (entry: Readonly<Record<string, unknown>>) => void;
	readonly requestTimeoutMs?: number;
};

export type WebhookNotifier = {
	enqueue(signal: AlertSignal): void;
	flush(): Promise<void>;
	close(): Promise<void>;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_SUMMARY_LINES = 10;
const MAX_SEEN_FINGERPRINTS = 4_096;
const RESERVED_HEADERS = new Set(["content-type", "x-request-id", "x-webhook-timestamp", "x-webhook-signature-v2"]);

export function computeWebhookSignatureV2(secret: string, timestamp: string, rawBody: string): string {
	return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function buildAlertPayload(signals: readonly AlertSignal[], nowMs: Millis): WebhookAlertPayload {
	const first = signals[0]!;
	const severity: AlertSeverity = signals.some((s) => s.severity === "critical") ? "critical" : "warning";
	const uniqueTargets: string[] = [];
	for (const signal of signals) {
		const trimmed = signal.target.trim();
		if (trimmed !== "" && !uniqueTargets.includes(trimmed)) {
			uniqueTargets.push(trimmed);
		}
	}
	const count = uniqueTargets.length > 0 ? uniqueTargets.length : signals.length;
	if (signals.length === 1) {
		const target = first.target.trim();
		const text = target !== "" ? `${target}: ${first.detail}` : first.detail;
		return {
			event: first.event,
			severity,
			title: first.title,
			text,
			count,
			targets: uniqueTargets,
			at: new Date(nowMs).toISOString(),
		};
	}
	const lines: string[] = [`${count} ${first.event} alerts (${severity})`];
	for (const signal of signals.slice(0, MAX_SUMMARY_LINES)) {
		const target = signal.target.trim();
		lines.push(target !== "" ? `- ${target}: ${signal.detail}` : `- ${signal.detail}`);
	}
	if (signals.length > MAX_SUMMARY_LINES) {
		lines.push(`... and ${signals.length - MAX_SUMMARY_LINES} more`);
	}
	return {
		event: first.event,
		severity,
		title: `[tally] ${first.event} (${count} alerts)`,
		text: lines.join("\n"),
		count,
		targets: uniqueTargets,
		at: new Date(nowMs).toISOString(),
	};
}

type CoalesceBucket = {
	readonly signals: AlertSignal[];
	timer: ReturnType<typeof setTimeout> | null;
};

export function createWebhookNotifier(options: NotifierOptions): WebhookNotifier {
	const { config } = options;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const env = options.env ?? process.env;
	const now = options.now ?? (() => Date.now());
	const onLog = options.onLog ?? (() => {});
	const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const coalesceMs = Math.max(0, Math.round(config.coalesceWindowSeconds * 1000));
	const cooldownMs = Math.max(0, Math.round(config.cooldownSeconds * 1000));

	const seenFingerprints = new Map<string, Millis>();
	const buckets = new Map<string, CoalesceBucket>();
	const inFlight = new Set<Promise<void>>();
	let closed = false;

	const pruneSeen = (ts: Millis): void => {
		if (seenFingerprints.size <= MAX_SEEN_FINGERPRINTS) return;
		for (const [key, emittedAt] of seenFingerprints) {
			if (ts - emittedAt >= cooldownMs) {
				seenFingerprints.delete(key);
			}
		}
	};

	const buildHeaders = (rawBody: string, ts: Millis, requestId: string): Record<string, string> => {
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(config.headers)) {
			if (!RESERVED_HEADERS.has(k.toLowerCase())) {
				headers[k] = v;
			}
		}
		headers["Content-Type"] = "application/json; charset=utf-8";
		headers["X-Request-ID"] = requestId;
		if (config.secretEnv !== null) {
			const rawSecret = env[config.secretEnv];
			const secret = typeof rawSecret === "string" ? rawSecret.trim() : "";
			if (secret !== "") {
				const timestamp = String(Math.floor(ts / 1000));
				headers["X-Webhook-Timestamp"] = timestamp;
				headers["X-Webhook-Signature-V2"] = computeWebhookSignatureV2(secret, timestamp, rawBody);
			}
		}
		return headers;
	};

	const sendBatch = (signals: readonly AlertSignal[]): void => {
		if (signals.length === 0 || !config.enabled || config.webhookUrl === null) return;
		const webhookUrl = config.webhookUrl;
		const ts = now();
		const payload = buildAlertPayload(signals, ts);
		const rawBody = JSON.stringify(payload);
		const requestId = randomUUID();
		const headers = buildHeaders(rawBody, ts, requestId);
		const task = (async (): Promise<void> => {
			try {
				const response = await fetchImpl(webhookUrl, {
					method: "POST",
					headers,
					body: rawBody,
					signal: AbortSignal.timeout(requestTimeoutMs),
				});
				const bodyText = await response.text().catch(() => "");
				if (response.ok) {
					onLog({
						at: new Date(now()).toISOString(),
						source: "notifier",
						outcome: "delivered",
						event: payload.event,
						severity: payload.severity,
						count: payload.count,
						status: response.status,
						requestId,
					});
				} else {
					const snippet = bodyText.trim().slice(0, 200);
					onLog({
						at: new Date(now()).toISOString(),
						source: "notifier",
						outcome: "error",
						event: payload.event,
						severity: payload.severity,
						count: payload.count,
						status: response.status,
						requestId,
						detail: snippet !== "" ? `HTTP ${response.status}: ${snippet}` : `HTTP ${response.status}`,
					});
				}
			} catch (error) {
				onLog({
					at: new Date(now()).toISOString(),
					source: "notifier",
					outcome: "error",
					event: payload.event,
					severity: payload.severity,
					count: payload.count,
					requestId,
					detail: error instanceof Error ? error.message : String(error),
				});
			}
		})();
		inFlight.add(task);
		void task.finally(() => {
			inFlight.delete(task);
		});
	};

	const flushGroup = (groupKey: string): void => {
		const bucket = buckets.get(groupKey);
		if (bucket === undefined) return;
		if (bucket.timer !== null) {
			clearTimeout(bucket.timer);
			bucket.timer = null;
		}
		buckets.delete(groupKey);
		sendBatch(bucket.signals);
	};

	const enqueue = (signal: AlertSignal): void => {
		if (closed || !config.enabled || config.webhookUrl === null) return;
		const ts = signal.at ?? now();
		if (cooldownMs > 0) {
			const last = seenFingerprints.get(signal.dedupeKey);
			if (last !== undefined && ts - last < cooldownMs) return;
			seenFingerprints.set(signal.dedupeKey, ts);
			pruneSeen(ts);
		}
		if (coalesceMs <= 0) {
			sendBatch([signal]);
			return;
		}
		let bucket = buckets.get(signal.groupKey);
		if (bucket === undefined) {
			bucket = { signals: [], timer: null };
			buckets.set(signal.groupKey, bucket);
		}
		bucket.signals.push(signal);
		if (bucket.timer === null) {
			bucket.timer = setTimeout(() => {
				flushGroup(signal.groupKey);
			}, coalesceMs);
		}
	};

	const flush = async (): Promise<void> => {
		for (const groupKey of [...buckets.keys()]) {
			flushGroup(groupKey);
		}
		if (inFlight.size > 0) {
			await Promise.allSettled([...inFlight]);
		}
	};

	const close = async (): Promise<void> => {
		closed = true;
		await flush();
	};

	return { enqueue, flush, close };
}
