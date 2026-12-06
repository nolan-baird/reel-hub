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
  CHANNELS, SHARE_BRANDS, fetchRequest, fetchResponse, manifestSchema, mediaRequest,
  mediaResponse, subtitleRequest, subtitleResponse,
} from "./protocol.js";
import type { MediaHit, MediaQuery, MediaResponse } from "./protocol.js";
import { deduplicate } from "./results.js";
import { classifyFault, UpstreamFault, UPSTREAM_TIMEOUT, utf8 } from "./upstream.js";
import type { Fetch } from "./upstream.js";

const KiB = 1024;
const MiB = KiB * KiB;
const REQUEST_BYTES = 4 * KiB;
const MAX_INFLIGHT_UPSTREAM = 8;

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

async function searchMedia(config: Config, query: MediaQuery, fetcher: Fetch, pollMs: number | undefined, disconnected: AbortSignal): Promise<MediaResponse> {
  const channels = new Set(query.channels ?? CHANNELS);
  const deadline = () => AbortSignal.any([disconnected, AbortSignal.timeout(UPSTREAM_TIMEOUT)]);
  const adapters: Promise<MediaHit[]>[] = [];
  if (config.pansou && channels.size) {
    adapters.push(searchPansou(config.pansou, query.keyword, channels, fetcher, deadline(), pollMs));
  }
  if (channels.has("magnet")) {
    const path = imdbStreamPath(query.mediaContext);
    if (config.torrentio && path) adapters.push(searchImdb(config.torrentio, path, path.startsWith("/stream/series/") ? query.mediaContext?.season : undefined, fetcher, deadline()));
    if (config.nyaa && (config.nyaaAllQueries || query.mediaContext?.mediaType === "anime")) {
      adapters.push(searchNyaa(config.nyaa, query.keyword, fetcher, deadline()));
    }
  }
  const settled = await Promise.allSettled(adapters);
  const completed = settled.filter((result) => result.status === "fulfilled");
  const failure = settled.find((result) => result.status === "rejected");
  if (failure && completed.length === 0) return { status: "fault", results: [], reason: classifyFault(failure.reason) };
  const results = deduplicate(completed.flatMap((adapter) => adapter.value));
  return failure ? { status: "degraded", results, reason: classifyFault(failure.reason) } : { status: "ok", results };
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
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bytes,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function digest(value: string): Buffer { return createHash("sha256").update(value, "utf8").digest(); }

export function createHub(config: Config, deps: Dependencies = {}) {
  const rawFetcher = deps.fetch ?? fetch;
  const refs = deps.refs ?? new SubtitleRefs();
  const manifest = manifestFor(config);
  const auth = config.authToken ? digest(`Bearer ${config.authToken}`) : undefined;
  let inflight = 0;

  async function withUpstreamSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (inflight >= MAX_INFLIGHT_UPSTREAM) throw new UpstreamFault("rate_limited");
    inflight += 1;
    try {
      return await fn();
    } finally {
      inflight -= 1;
    }
  }

  const fetcher: Fetch = (input, init) => withUpstreamSlot(() => rawFetcher(input, init));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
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
      const reply = await searchMedia(config, query, fetcher, deps.pansouPollMs, disconnect.signal).catch(
        (error: unknown) => ({ status: "fault" as const, results: [] as const, reason: classifyFault(error) }),
      );
      send(res, 200, mediaResponse.parse(reply));
    } else if (req.method === "POST" && path === "/subtitles/search") {
      const query = await readRequest(req, subtitleRequest);
      if (!config.xunlei) {
        send(res, 200, subtitleResponse.parse({ status: "ok", results: [] }));
        return;
      }
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT)]);
      const reply = await searchSubtitles(query, refs, fetcher, signal).then(
        (results) => ({ status: "ok" as const, results }),
        (error: unknown) => ({ status: "fault" as const, results: [] as const, reason: classifyFault(error) }),
      );
      send(res, 200, subtitleResponse.parse(reply), 128 * KiB);
    } else if (req.method === "POST" && path === "/subtitles/fetch") {
      const { ref } = await readRequest(req, fetchRequest);
      const route = config.xunlei && refs.get(ref);
      if (!route) throw new HttpError(404, "ref_not_found");
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT)]);
      const subtitle = await fetchSubtitle(route, fetcher, signal).catch((error: unknown) => {
        const reason = classifyFault(error);
        throw new HttpError(reason === "timeout" ? 504 : reason === "rate_limited" ? 429 : 502, reason);
      });
      send(res, 200, fetchResponse.parse(subtitle), 8 * MiB);
    } else {
      throw new HttpError(404, "not_found");
    }
  }

  return createServer({ requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      const failure = error instanceof HttpError ? error : new HttpError(500, "internal_error");
      if (!req.readableEnded) res.setHeader("Connection", "close");
      send(res, failure.status, { error: failure.code });
    });
  });
}
