import { createServer, request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { manifestSchema, mediaResponse } from "../src/protocol.js";
import { createHub } from "../src/server.js";
import { post, serve } from "./fixture.js";

const off = { ENABLE_IMDB_MAGNET: "0", ENABLE_NYAA_MAGNET: "0", ENABLE_XUNLEI_SUBTITLES: "0" };
const hash = "0123456789abcdef0123456789abcdef01234567";
const base32 = "AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH";
const otherHash = "bc".repeat(20);
const keyword = "Anime & space/番";
const context = { tmdbId: 12, imdbId: "tt1234567", mediaType: "anime", season: 2 };

function json(res: import("node:http").ServerResponse, body: unknown) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function rss(h = hash) {
  return `<?xml version="1.0"?><rss xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel><title>Nyaa</title>
    <item><title><![CDATA[Title & subtitle]]> &amp; more</title><nyaa:infoHash>${h.toUpperCase()}</nyaa:infoHash>
    <nyaa:seeders>2000</nyaa:seeders><nyaa:size>2.5 GiB</nyaa:size><pubDate>Sat, 22 Jun 2024 23:00:00 -0400</pubDate></item>
    </channel></rss>`;
}

it("advertises capabilities and gates all routes except GET health with Bearer auth", async () => {
  await serve(createHub(loadConfig({ ...off, CONNECTOR_AUTH_TOKEN: "strong token" })), async (base) => {
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ status: "ok" });
    for (const authorization of [undefined, "Bearer nope", "Basic strong token"]) {
      const headers = authorization ? { Authorization: authorization } : undefined;
      const response = await fetch(`${base}/manifest.json`, { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    for (const path of ["/healthz", "/search", "/subtitles/search", "/subtitles/fetch", "/undefined"]) {
      expect((await post(base, path, {})).status).toBe(401);
    }
    const response = await fetch(`${base}/manifest.json`, { headers: { Authorization: "Bearer strong token" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      protocol: "mediary-connector", protocolVersion: 1, id: "reel-hub", name: "Reel Hub", version: "1.0.0",
      capabilities: { media: [], subtitles: "none" },
    });
  });
  await serve(createHub(loadConfig({ ...off, PANSOU_UPSTREAM_URL: "http://pansou:80/" })), async (base) => {
    const body = manifestSchema.parse(await (await fetch(`${base}/manifest.json`)).json());
    expect(body.capabilities).toEqual({ media: ["115", "quark", "uc", "guangya", "123", "tianyi", "magnet"], subtitles: "none" });
  });
  await serve(createHub(loadConfig({ PANSOU_UPSTREAM_URL: " " })), async (base) => {
    const body = manifestSchema.parse(await (await fetch(`${base}/manifest.json`)).json());
    expect(body.capabilities).toEqual({ media: ["magnet"], subtitles: "text-v1" });
  });
});

it("validates schemas and enforces 4 KiB for fixed-length and streamed bodies", async () => {
  const upstream = vi.fn();
  await serve(createHub(loadConfig({ ...off, PANSOU_UPSTREAM_URL: "http://pansou" }), { fetch: upstream }), async (base) => {
    for (const data of [null, { keyword: " " }, { keyword: "x".repeat(257) }, { keyword: "ok", channels: ["http"] },
      { keyword: "ok", mediaContext: { ...context, imdbId: "../tt1234567" } }, { keyword: "ok", mediaContext: { ...context, season: 0.1 } },
      { keyword: "ok", mediaContext: { ...context, unknown: true } }, { keyword: "ok", unexpected: true }]) {
      const res = await post(base, "/search", data);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
    }
    expect((await post(base, "/search", { keyword: "界".repeat(1400) })).status).toBe(413);
    const chunked = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = request(`${base}/search`, { method: "POST" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      req.once("error", reject);
      req.write('{"keyword":"');
      req.write("a".repeat(4096));
      req.end('"}');
    });
    expect(chunked).toEqual({ status: 413, body: '{"error":"body_too_large"}' });
    expect(upstream).not.toHaveBeenCalled();
  });
});

it("rejects malformed UTF-8 in an incoming search before calling an upstream", async () => {
  const upstream = vi.fn();
  await serve(createHub(loadConfig({ ...off, PANSOU_UPSTREAM_URL: "http://pansou" }), { fetch: upstream }), async (base) => {
    // Valid JSON and schema if decoded lossily, so the UTF-8 check must reject it.
    const response = await fetch(`${base}/search`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: Buffer.concat([Buffer.from('{"keyword":"Clip '), Buffer.from([0xe9]), Buffer.from('..."}')]),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("search adapters over HTTP", () => {
  it("keeps PanSou share and magnet results when a note contains truncated UTF-8", async () => {
    const links = [
      { url: "https://pan.quark.cn/s/Clip1", note: "Clip CUT_HERE..." },
      { url: "https://drive.uc.cn/s/Clip2", note: "Alternate Clip" },
      { url: `magnet:?xt=urn:btih:${hash}`, note: "Clip 1080p" },
      { url: `magnet:?xt=urn:btih:${otherHash}`, note: "Clip 4K" },
    ];
    const [before, after] = JSON.stringify({ code: 0, data: { results: [{ links }] } }).split("CUT_HERE");
    const payload = Buffer.concat([Buffer.from(before!), Buffer.from([0xe9]), Buffer.from(after!)]);
    const upstream = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/api/search") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(payload);
    });
    await serve(upstream, async (origin) => {
      const config = loadConfig({ ...off, PANSOU_UPSTREAM_URL: origin });
      await serve(createHub(config, { pansouPollMs: 0 }), async (base) => {
        const response = await post(base, "/search", { keyword: "Clip" });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "ok", results: [
          { kind: "share", brand: "quark", url: links[0]!.url, title: "Clip �..." },
          { kind: "share", brand: "uc", url: links[1]!.url, title: "Alternate Clip" },
          { kind: "magnet", infoHash: hash, title: "Clip 1080p" },
          { kind: "magnet", infoHash: otherHash, title: "Clip 4K" },
        ] });
      });
    });
  });

  it("returns well-formed PanSou and Torrentio titles and drops malformed passcodes", async () => {
    // JSON.stringify puts the lone surrogates on the wire as Unicode escapes.
    const upstream = createServer((req, res) => {
      if (req.url === "/api/search") {
        json(res, { code: 0, data: { results: [{ title: "Clip\ud83dOne\0😀", links: [
          { url: "https://115.com/s/Clip1", password: "ab\udc00cd" },
          { url: "https://pan.quark.cn/s/Clip2?pwd=good", password: "ab\ud83dcd" },
        ] }] } });
      } else if (req.url === "/stream/movie/tt1234567.json") {
        json(res, { streams: [{ title: "Clip\udc00Two\u202e1080p", infoHash: hash }] });
      } else {
        res.writeHead(404).end();
      }
    });
    await serve(upstream, async (origin) => {
      const config = loadConfig({ ...off, PANSOU_UPSTREAM_URL: origin, TORRENTIO_BASE_URL: origin, ENABLE_IMDB_MAGNET: "1" });
      await serve(createHub(config, { pansouPollMs: 0 }), async (base) => {
        const response = await post(base, "/search", { keyword: "Clip", mediaContext: { ...context, mediaType: "movie" } });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: "ok", results: [
          { kind: "share", brand: "115", url: "https://115.com/s/Clip1", title: "Clip�One 😀" },
          { kind: "share", brand: "quark", url: "https://pan.quark.cn/s/Clip2", title: "Clip�One 😀", password: "good" },
          { kind: "magnet", infoHash: hash, title: "Clip�Two 1080p" },
        ] });
      });
    });
  });

  it("fans out concurrently and deduplicates all six share brands and three magnet sources", async () => {
    const links = [
      { type: "magnet", url: "http://115cdn.com/s/ABC?x=1" },
      { url: "https://www.115.com/s/ABC?password=xyz" },
      { url: "https://pan.quark.cn/s/Q1#passcode=q" },
      { url: "https://drive.uc.cn/s/U1?pwd=u" },
      { url: "https://www.guangyapan.com/s/G_1/?code=g" },
      { url: "https://123865.cn/s/P-1?password=p" },
      { url: "https://cloud.189.cn/web/share?x=1&code=T1&accessCode=t" },
      { url: "https://cloud.189.cn/t/T1" },
      { url: `magnet:?xt=urn:btih:${base32}&dn=pack` },
      { url: `magnet:?xt=urn%3Abtih%3A${hash.toUpperCase()}` },
      { url: `magnet:?xt=urn:btih:${hash.slice(0, -1)}` },
      { url: "https://evilpan.quark.cn/s/Fake" },
      { url: "https://evil.example/cloud.189.cn/t/Fake" },
    ];
    const requestBodies: unknown[] = [];
    const seen = new Set<string>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const upstream = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      seen.add(url.pathname);
      if (seen.size === 3) release();
      await gate;
      if (url.pathname === "/api/search") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        requestBodies.push({ method: req.method, body: JSON.parse(Buffer.concat(chunks).toString()) });
        json(res, { code: 0, data: { results: [{ title: "Index pack", links }] } });
      } else if (url.pathname === "/stream/series/tt1234567:2:1.json") {
        json(res, { streams: [
          { title: "Title S02 Complete\n👤 1,000 💾 9 GiB", infoHash: hash.toUpperCase() },
          { title: "Title S02 pack\n👤 12 💾 3 GB", infoHash: otherHash },
          { title: "Title S02E01", infoHash: "ab".repeat(20) },
          { title: "Title Season 1 Complete", infoHash: "de".repeat(20) },
          { title: "Title Season 2 Complete", url: "https://ignored.example/video.mp4" },
        ] });
      } else {
        expect(Object.fromEntries(url.searchParams)).toEqual({ page: "rss", q: keyword, c: "1_0", f: "0" });
        res.end(rss());
      }
    });
    await serve(upstream, async (origin) => {
      const config = loadConfig({ PANSOU_UPSTREAM_URL: origin, TORRENTIO_BASE_URL: origin, NYAA_BASE_URL: origin });
      await serve(createHub(config, { pansouPollMs: 0 }), async (base) => {
        const response = await post(base, "/search", { keyword, mediaContext: context });
        expect(response.status).toBe(200);
        const body = mediaResponse.parse(await response.json());
        expect(body.status).toBe("ok");
        expect(body.results).toHaveLength(8);
        expect(body.results.filter((hit) => hit.kind === "share")).toEqual([
          { kind: "share", brand: "115", title: "Index pack", url: "https://115.com/s/ABC", password: "xyz" },
          { kind: "share", brand: "quark", title: "Index pack", url: "https://pan.quark.cn/s/Q1", password: "q" },
          { kind: "share", brand: "uc", title: "Index pack", url: "https://drive.uc.cn/s/U1", password: "u" },
          { kind: "share", brand: "guangya", title: "Index pack", url: "https://guangyapan.com/s/G_1", password: "g" },
          { kind: "share", brand: "123", title: "Index pack", url: "https://www.123pan.com/s/P-1", password: "p" },
          { kind: "share", brand: "tianyi", title: "Index pack", url: "https://cloud.189.cn/t/T1", password: "t" },
        ]);
        expect(body.results.filter((hit) => hit.kind === "magnet")).toEqual([
          { kind: "magnet", title: "Title & subtitle & more", infoHash: hash, seeders: 2000, sizeBytes: 2684354560, postedAt: "2024-06-23" },
          { kind: "magnet", title: "Title S02 pack", infoHash: otherHash, seeders: 12, sizeBytes: 3000000000 },
        ]);
        expect(requestBodies).toEqual(Array.from({ length: 2 }, () => ({ method: "POST", body: { kw: keyword, res: "all" } })));
        seen.clear();
        const filtered = mediaResponse.parse(await (await post(base, "/search", { keyword, mediaContext: context, channels: ["quark"] })).json());
        expect(filtered.results).toHaveLength(1);
        expect(filtered.results[0]).toMatchObject({ brand: "quark" });
        expect([...seen]).toEqual(["/api/search"]);
        seen.clear();
        expect(await (await post(base, "/search", { keyword, mediaContext: context, channels: [] })).json()).toEqual({ status: "ok", results: [] });
        expect(seen.size).toBe(0);
      });
    });
  });

  it("distinguishes healthy zero hits, partial and total failure, and no applicable providers", async () => {
    let mode = "empty";
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/search") {
        if (mode === "broken") return Response.json({ code: 0, data: { total: 0, results: "looks empty" } });
        if (mode === "empty_no_code") return Response.json({ data: { total: 0 } });
        return Response.json({ code: 0, data: { total: 0 } });
      }
      if (url.pathname === "/stream/movie/tt1234567.json") return new Response(null, { status: 429 });
      throw new Error("not applicable");
    });
    await serve(createHub(loadConfig({ ...off, ENABLE_IMDB_MAGNET: "1", PANSOU_UPSTREAM_URL: "http://pansou" }), { fetch: fetcher, pansouPollMs: 0 }), async (base) => {
      for (const healthy of ["empty", "empty_no_code"]) {
        mode = healthy;
        expect(await (await post(base, "/search", { keyword })).json()).toEqual({ status: "ok", results: [] });
      }
      const movie = { keyword, mediaContext: { ...context, mediaType: "movie" }, channels: ["magnet"] };
      expect(await (await post(base, "/search", movie)).json()).toEqual({ status: "degraded", results: [], reason: "rate_limited" });
      mode = "broken";
      expect(await (await post(base, "/search", movie)).json()).toEqual({ status: "fault", results: [], reason: "protocol" });
    });
    fetcher.mockClear();
    await serve(createHub(loadConfig({}), { fetch: fetcher }), async (base) => {
      expect(await (await post(base, "/search", { keyword, mediaContext: { tmdbId: 12, imdbId: context.imdbId, mediaType: "tv" } })).json()).toEqual({ status: "ok", results: [] });
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  it("opts non-anime queries into Nyaa only when explicitly enabled", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(rss()));
    const config = loadConfig({ ...off, ENABLE_NYAA_MAGNET: "1", ENABLE_NYAA_ALL_QUERIES: "1" });
    await serve(createHub(config, { fetch: fetcher }), async (base) => {
      expect(await (await fetch(`${base}/manifest.json`)).json()).toMatchObject({ capabilities: { media: ["magnet"], subtitles: "none" } });
      const body = await (await post(base, "/search", { keyword, channels: ["magnet"] })).json();
      expect(body).toMatchObject({ status: "ok", results: [{ kind: "magnet", infoHash: hash }] });
      expect(fetcher).toHaveBeenCalledOnce();
    });
  });

  it("caps results after dedup and polls when PanSou is initially empty", async () => {
    let attempt = 0;
    const links = Array.from({ length: 502 }, (_, i) => ({ url: `https://pan.quark.cn/s/Share${i}` }));
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(++attempt === 1
      ? { code: 0, data: { total: 0 } }
      : { code: 0, data: { merged_by_type: { quark: [{ ...links[0], password: "best" }, ...links] } } }));
    await serve(createHub(loadConfig({ ...off, PANSOU_UPSTREAM_URL: "http://pansou" }), { fetch: fetcher, pansouPollMs: 0 }), async (base) => {
      const body = mediaResponse.parse(await (await post(base, "/search", { keyword })).json());
      expect(body.status).toBe("ok");
      expect(body.results).toHaveLength(500);
      expect(body.results[0]).toMatchObject({ password: "best" });
      expect(attempt).toBe(2);
    });
  });

  it("caps non-PanSou requests at eight until their response bodies finish", async () => {
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      active++;
      peak = Math.max(peak, active);
      const body = new URL(String(input)).pathname.startsWith("/stream/") ? '{"streams":[]}' : rss();
      return new Response(new ReadableStream({
        async pull(controller) {
          await gate;
          active--;
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }));
    });
    const config = loadConfig({ ...off, ENABLE_IMDB_MAGNET: "1", ENABLE_NYAA_MAGNET: "1" });
    await serve(createHub(config, { fetch: fetcher }), async (base) => {
      const animeQuery = { keyword, mediaContext: { tmdbId: 12, imdbId: context.imdbId, mediaType: "anime", season: 1 } };
      const pending = Array.from({ length: 5 }, () => post(base, "/search", animeQuery).then((res) => res.json()));
      try {
        expect(await Promise.race(pending)).toMatchObject({ status: "fault", reason: "rate_limited" });
        expect(active).toBe(8);
      } finally {
        release();
        await Promise.allSettled(pending);
      }
      expect(peak).toBe(8);
    });
  });
});
