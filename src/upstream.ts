import type { FaultCode } from "./protocol.js";

export type Fetch = typeof fetch;
const UPSTREAM_TIMEOUT = 15_000;

export class UpstreamFault extends Error {
  constructor(readonly code: FaultCode) {
    super(code);
  }
}

export function classifyFault(error: unknown): FaultCode {
  if (error instanceof UpstreamFault) return error.code;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "upstream";
}

export function upstreamDeadline(disconnected: AbortSignal): AbortSignal {
  return AbortSignal.any([disconnected, AbortSignal.timeout(UPSTREAM_TIMEOUT)]);
}

export type UpstreamAdapter = "pansou" | "torrentio" | "nyaa" | "xunlei";

export function warnUpstream(
  adapter: UpstreamAdapter | "search", status: "fault" | "degraded", reason: FaultCode | "invalid_items" | "item_limit" | "byte_limit", dropped?: number,
): void {
  console.warn(JSON.stringify({ adapter, status, reason, dropped }));
}

export async function upstreamBytes(fetcher: Fetch, url: string | URL, init: RequestInit & { signal: AbortSignal }, cap: number): Promise<Buffer> {
  try {
    init.signal.throwIfAborted();
    const response = await fetcher(url, { ...init, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const status = response.status;
      throw new UpstreamFault(status === 429 ? "rate_limited" : status === 401 || status === 403 ? "auth" : status === 408 || status === 504 ? "timeout" : "upstream");
    }
    if (Number(response.headers.get("content-length")) > cap) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpstreamFault("protocol");
    }
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > cap) {
          await reader.cancel().catch(() => undefined);
          throw new UpstreamFault("protocol");
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    init.signal.throwIfAborted();
    return Buffer.concat(chunks, length);
  } catch (error) {
    if (init.signal.aborted) throw init.signal.reason;
    throw error;
  }
}

export function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UpstreamFault("protocol");
  }
}

/** Search upstreams can truncate text at a byte boundary. */
export function utf8Lossy(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

export async function upstreamJson(fetcher: Fetch, url: string | URL, init: RequestInit & { signal: AbortSignal }, cap: number): Promise<unknown> {
  const bytes = await upstreamBytes(fetcher, url, init, cap);
  try {
    // Preserve sibling hits when the invalid bytes are confined to a JSON string.
    return JSON.parse(utf8Lossy(bytes));
  } catch {
    throw new UpstreamFault("protocol");
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function label(value: string, max: number): string {
  return value.toWellFormed().replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").trim().slice(0, max).toWellFormed().trimEnd();
}
