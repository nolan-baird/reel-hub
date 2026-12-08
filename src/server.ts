import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { z } from "zod";
import { imdbStreamPath, searchImdb } from "./adapters/imdb-magnet.js";
import { searchNyaa } from "./adapters/nyaa.js";
import { searchPansou } from "./adapters/pansou.js";
import { fetchSubtitle, searchSubtitles, SubtitleRefs } from "./adapters/xunlei.js";
import type { Config } from "./config.js";
import {
  CHANNELS, MAX_MEDIA_HITS, MAX_SUBTITLE_HITS, SHARE_BRANDS, fetchRequest, fetchResponse, manifestSchema,
  mediaHit, mediaRequest, subtitleHit, subtitleRequest,
} from "./protocol.js";
import type { FaultCode, MediaHit, MediaQuery, MediaResponse, SubtitleResponse } from "./protocol.js";
import { deduplicate } from "./results.js";
import { classifyFault, UpstreamFault, upstreamDeadline, utf8, warnUpstream } from "./upstream.js";
import type { Fetch, UpstreamAdapter } from "./upstream.js";

const KiB = 1024;
const MiB = KiB * KiB;
const REQUEST_BYTES = 4 * KiB;
const MAX_INFLIGHT_OTHER_UPSTREAM = 8;

interface Dependencies {
  fetch?: Fetch;
  pansouPollMs?: number;
  refs?: SubtitleRefs;
}

export function manifestFor(config: Config) {
  return manifestSchema.parse({
    protocol: "mediary-connector", protocolVersion: 1,
    id: "reel-hub", name: "Reel Hub", version: "1.0.0",
    capabilities: {
      media: [...(config.pansou ? SHARE_BRANDS : []), ...(config.pansou || config.torrentio || config.nyaa ? ["magnet"] : [])],
      subtitles: config.xunlei ? "text-v1" : "none",
    },
  });
}

function salvageHits<T>(adapter: UpstreamAdapter, hits: readonly unknown[], schema: z.ZodType<T>): T[] {
  const valid: T[] = [];
  for (const hit of hits) {
    const parsed = schema.safeParse(hit);
    if (parsed.success) valid.push(parsed.data);
  }
  if (valid.length < hits.length) warnUpstream(adapter, "degraded", "invalid_items", hits.length - valid.length);
  return valid;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function readRequest<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  if (Number(req.headers["content-length"]) > REQUEST_BYTES) throw new HttpError(413, "body_too_large");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes: Buffer = chunk;
    length += bytes.length;
    if (length > REQUEST_BYTES) throw new HttpError(413, "body_too_large");
    chunks.push(bytes);
  }
  let data: unknown;
  try { data = JSON.parse(utf8(Buffer.concat(chunks, length))); }
  catch { throw new HttpError(400, "invalid_request"); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new HttpError(400, "invalid_request");
  return parsed.data;
}

function send(res: ServerResponse, status: number, value: unknown, cap = 2 * MiB): void {
  if (res.destroyed) return;
  const body = JSON.stringify(value);
  const bytes = Buffer.byteLength(body);
  if (bytes > cap) throw new HttpError(502, "response_too_large");
  sendJson(res, status, body, bytes);
}

function sendJson(res: ServerResponse, status: number, body: string, bytes: number): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bytes,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendSearch(
  res: ServerResponse, reply: MediaResponse | SubtitleResponse, adapter: "search" | "xunlei", maxItems: number, maxBytes: number,
): void {
  if (res.destroyed) return;
  const { results, ...summary } = reply;
  const prefix = `${JSON.stringify(summary).slice(0, -1)},"results":[`;
  const suffix = "]}";
  const encoded: string[] = [];
  const considered = Math.min(results.length, maxItems);
  let bytes = Buffer.byteLength(prefix) + suffix.length;
  for (let i = 0; i < considered; i++) {
    const row = JSON.stringify(results[i]);
    const added = Buffer.byteLength(row) + (i > 0 ? 1 : 0);
    if (bytes + added > maxBytes) break;
    encoded.push(row);
    bytes += added;
  }
  if (considered < results.length) warnUpstream(adapter, "degraded", "item_limit", results.length - considered);
  if (encoded.length < considered) warnUpstream(adapter, "degraded", "byte_limit", considered - encoded.length);
  sendJson(res, 200, prefix + encoded.join(",") + suffix, bytes);
}

function digest(value: string): Buffer { return createHash("sha256").update(value, "utf8").digest(); }

export function createHub(config: Config, deps: Dependencies = {}) {
  const fetcher = deps.fetch ?? fetch;
  const refs = deps.refs ?? new SubtitleRefs();
  const manifest = manifestFor(config);
  const auth = config.authToken ? digest(`Bearer ${config.authToken}`) : undefined;
  let inflight = 0;

  async function withOtherUpstreamSlot<T>(run: () => Promise<T>): Promise<T> {
    if (inflight >= MAX_INFLIGHT_OTHER_UPSTREAM) throw new UpstreamFault("rate_limited");
    inflight++;
    try {
      // Hold the slot until the body has been consumed, not just until headers arrive.
      return await run();
    } finally {
      inflight--;
    }
  }

  async function searchMedia(query: MediaQuery, disconnected: AbortSignal): Promise<MediaResponse> {
    const channels = new Set(query.channels ?? CHANNELS);
    const { pansou, torrentio, nyaa, nyaaAllQueries } = config;
    const adapters: Array<[UpstreamAdapter, Promise<MediaHit[]>]> = [];
    if (pansou && channels.size) {
      adapters.push(["pansou", searchPansou(pansou, query.keyword, channels, fetcher, disconnected, deps.pansouPollMs)]);
    }
    if (channels.has("magnet")) {
      const path = imdbStreamPath(query.mediaContext);
      if (torrentio && path) {
        const season = path.startsWith("/stream/series/") ? query.mediaContext?.season : undefined;
        adapters.push(["torrentio", withOtherUpstreamSlot(() => searchImdb(torrentio, path, season, fetcher, upstreamDeadline(disconnected)))]);
      }
      if (nyaa && (nyaaAllQueries || query.mediaContext?.mediaType === "anime")) {
        adapters.push(["nyaa", withOtherUpstreamSlot(() => searchNyaa(nyaa, query.keyword, fetcher, upstreamDeadline(disconnected)))]);
      }
    }
    const settled = await Promise.allSettled(adapters.map(([, search]) => search));
    disconnected.throwIfAborted();
    const failureStatus = settled.some((result) => result.status === "fulfilled") ? "degraded" : "fault";
    let reason: FaultCode | undefined;
    const valid: MediaHit[][] = [];
    for (const [i, result] of settled.entries()) {
      const [adapter] = adapters[i]!;
      if (result.status === "fulfilled") {
        valid.push(salvageHits(adapter, result.value, mediaHit));
      } else {
        const fault = classifyFault(result.reason);
        reason ??= fault;
        warnUpstream(adapter, failureStatus, fault);
      }
    }
    if (reason && failureStatus === "fault") return { status: "fault", results: [], reason };
    const results = deduplicate(valid.flat());
    return reason ? { status: "degraded", results, reason } : { status: "ok", results };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const disconnect = new AbortController();
    res.once("close", () => { if (!res.writableFinished) disconnect.abort(); });
    const path = req.url?.split("?", 1)[0];
    if (req.method === "GET" && path === "/healthz") {
      send(res, 200, { status: "ok" });
      return;
    }
    if (auth && !timingSafeEqual(auth, digest(req.headers.authorization ?? ""))) {
      res.setHeader("WWW-Authenticate", "Bearer");
      throw new HttpError(401, "unauthorized");
    }
    if (req.method === "GET" && path === "/manifest.json") {
      send(res, 200, manifest, 16 * KiB);
    } else if (req.method === "POST" && path === "/search") {
      const query = await readRequest(req, mediaRequest);
      const reply = await searchMedia(query, disconnect.signal);
      sendSearch(res, reply, "search", MAX_MEDIA_HITS, 2 * MiB);
    } else if (req.method === "POST" && path === "/subtitles/search") {
      const query = await readRequest(req, subtitleRequest);
      const reply: SubtitleResponse = config.xunlei
        ? await withOtherUpstreamSlot(() => searchSubtitles(query, refs, fetcher, disconnect.signal)).then<SubtitleResponse, SubtitleResponse>(
          (results) => ({ status: "ok", results: salvageHits("xunlei", results, subtitleHit) }),
          (error: unknown) => {
            disconnect.signal.throwIfAborted();
            const reason = classifyFault(error);
            warnUpstream("xunlei", "fault", reason);
            return { status: "fault", results: [], reason };
          },
        )
        : { status: "ok", results: [] };
      sendSearch(res, reply, "xunlei", MAX_SUBTITLE_HITS, 128 * KiB);
    } else if (req.method === "POST" && path === "/subtitles/fetch") {
      const { ref } = await readRequest(req, fetchRequest);
      const route = config.xunlei && refs.get(ref);
      if (!route) throw new HttpError(404, "ref_not_found");
      const subtitle = await withOtherUpstreamSlot(() => fetchSubtitle(route, fetcher, upstreamDeadline(disconnect.signal))).catch((error: unknown) => {
        disconnect.signal.throwIfAborted();
        const reason = classifyFault(error);
        warnUpstream("xunlei", "fault", reason);
        throw new HttpError(reason === "timeout" ? 504 : reason === "rate_limited" ? 429 : 502, reason);
      });
      send(res, 200, fetchResponse.parse(subtitle), 8 * MiB);
    } else {
      throw new HttpError(404, "not_found");
    }
  }

  // These timeouts cover receiving the request, not waiting for its response.
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      const failure = error instanceof HttpError ? error : new HttpError(500, "internal_error");
      if (!req.readableEnded) res.setHeader("Connection", "close");
      send(res, failure.status, { error: failure.code });
    });
  });
  server.timeout = 0; // No socket idle deadline while a PanSou search is queued or polling.
  return server;
}
