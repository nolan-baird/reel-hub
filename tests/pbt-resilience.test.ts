import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as pansou from "../src/adapters/pansou.js";
import * as xunlei from "../src/adapters/xunlei.js";
import { loadConfig } from "../src/config.js";
import { mediaResponse, subtitleResponse } from "../src/protocol.js";
import type { Channel, MediaHit } from "../src/protocol.js";
import { createHub } from "../src/server.js";
import { post, serve } from "./fixture.js";

const runs = { numRuns: 100 };
const mediaOnly = { ENABLE_IMDB_MAGNET: "0", ENABLE_NYAA_MAGNET: "0", ENABLE_XUNLEI_SUBTITLES: "0" };
const panConfig = loadConfig({ ...mediaOnly, PANSOU_UPSTREAM_URL: "http://pansou.example" });
const maxSearchBytes = 2 * 1024 * 1024;
const subtitleUrl = "https://cdn.sandai.net/clip.srt";
const subtitleText = "1\n00:00:01,000 --> 00:00:02,000\nClip\n";
const share = (id: string) => `https://pan.quark.cn/s/${id}`;
const panPayload = (url: string) => ({ code: 0, data: { results: [{ links: [{ url }] }] } });

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

function latch() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

it("preserves all valid PanSou hits in chaotic JSON batches", async () => {
  let upstream: Uint8Array;
  const fetcher: typeof fetch = async () => new Response(upstream);
  await serve(createHub(panConfig, { fetch: fetcher, pansouPollMs: 0 }), async (base) => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 15 }), fc.integer({ min: 513, max: 1500 }), fc.boolean(), fc.boolean(),
      fc.array(fc.oneof(fc.integer(), fc.string(), fc.constant(null), fc.array(fc.integer())), { maxLength: 12 }),
      fc.constantFrom([0xe9], [0xe9, 0x80], [0xf0, 0x9f, 0x98]),
      async (count, titleLength, nilResults, reverse, junk, malformedUtf8) => {
        const clipped = { url: share("BrokenText"), note: "Clip \ud800CUT_HERE | 1080p" };
        const links = Array.from({ length: count }, (_, i) => ({ url: share(`Clip${i}`), title: "界".repeat(titleLength) }));
        const magnets = Array.from({ length: count }, (_, i) => ({
          hash: i.toString(16).padStart(40, "0"), name: `[SubGroup] Title ${i} | 100%`,
        }));
        const bad = [...junk, {}, { url: "magnet://[broken" }, { url: share("Overlong") + "?x=" + "a".repeat(9000) }];
        const groups = [null, { links: null }, { links: "not an array" }, { links: [...bad, ...links] }];
        const mergedLinks = [...bad, ...magnets.map(({ hash, name }) => ({ url: `magnet:?xt=urn:btih:${hash}&dn=${name}` })), clipped];
        if (reverse) mergedLinks.reverse();
        const payload = {
          code: 0,
          data: {
            results: nilResults ? null : groups,
            merged_by_type: { uc: null, tianyi: undefined, quark: nilResults ? links : null, magnet: mergedLinks },
          },
        };
        const [before, after] = JSON.stringify(payload).split("CUT_HERE");
        upstream = new Uint8Array(Buffer.concat([Buffer.from(before!), Buffer.from(malformedUtf8), Buffer.from(after!)]));
        const response = await post(base, "/search", { keyword: "Clip" });
        expect(response.status).toBe(200);
        const reply = mediaResponse.parse(await response.json());
        expect(reply.status).toBe("ok");
        expect(reply.results).toHaveLength(2 * count + 1);
        expect(reply.results).toContainEqual({ kind: "share", brand: "quark", url: clipped.url, title: "Clip �� | 1080p" });
        for (const { url } of links) {
          expect(reply.results).toContainEqual({ kind: "share", brand: "quark", url, title: "界".repeat(512) });
        }
        for (const { hash, name } of magnets) {
          expect(reply.results).toContainEqual({ kind: "magnet", infoHash: hash, title: name });
        }
      },
    ), runs);
  });
}, 20_000);

it("treats an explicit nil results slice with no merged buckets as a healthy miss", async () => {
  const fetcher: typeof fetch = async () => Response.json({ code: 0, data: { results: null } });
  await expect(pansou.searchPansou(panConfig.pansou!, "none", new Set(["quark"]), fetcher, new AbortController().signal, 0)).resolves.toEqual([]);
});

it("keeps six concurrent searches under PanSou's two-request ceiling without blocking subtitles", async () => {
  function batchState() {
    return { evenTwo: latch(), hold: latch(), active: 0, peak: 0, busy: 0, finished: 0 };
  }
  let batch = batchState();
  const upstream = createServer(async (req, res) => {
    req.resume();
    if (req.url?.startsWith("/oracle/subtitle?")) {
      res.end(JSON.stringify({ code: 0, data: [{ url: subtitleUrl, name: "Clip.srt" }] }));
    } else if (req.url === "/clip.srt") {
      res.end(subtitleText);
    } else if (req.url === "/api/search") {
      const current = batch;
      current.active++;
      current.peak = Math.max(current.active, current.peak);
      if (current.active === 2) current.evenTwo.release();
      if (current.active > 2) {
        current.busy++;
        current.active--;
        res.writeHead(502).end();
        return;
      }
      await current.hold.pending;
      current.active--;
      current.finished++;
      res.end(JSON.stringify(panPayload(share("Clip"))));
    } else {
      res.writeHead(404).end();
    }
  });
  await serve(upstream, async (origin) => {
    const fetcher: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      return fetch(url.origin === origin ? url : new URL(url.pathname + url.search, origin), init);
    };
    const hub = createHub({ ...panConfig, pansou: origin, xunlei: true }, { fetch: fetcher, pansouPollMs: 0 });
    await serve(hub, async (base) => {
      await fc.assert(fc.asyncProperty(fc.nat(), fc.constantFrom("Clip", "番組", "Title & space"), async (seed, keyword) => {
        batch = batchState();
        const searches = Promise.allSettled(Array.from({ length: 6 }, (_, i) => post(base, "/search", { keyword: `${keyword} ${seed}-${i}` }).then(async (res) => ({ code: res.status, body: await res.json() }))));
        try {
          await batch.evenTwo.pending;
          const subtitles = await post(base, "/subtitles/search", { keyword });
          const subReply = subtitleResponse.parse(await subtitles.json());
          expect(subtitles.status).toBe(200);
          expect(subReply).toMatchObject({ status: "ok", results: [{ title: "Clip.srt" }] });
          const subFetch = await post(base, "/subtitles/fetch", { ref: subReply.results[0]!.ref });
          expect(subFetch.status).toBe(200);
          expect(await subFetch.json()).toEqual({ filename: "Clip.srt", text: subtitleText });
          expect(batch.finished).toBe(0); // Both subtitle routes finished while PanSou was held.
        } finally {
          batch.hold.release();
          await searches;
        }
        expect(batch.peak).toBe(2);
        expect(batch.busy).toBe(0);
        expect(batch.finished).toBe(12);
        expect(await searches).toEqual(Array.from({ length: 6 }, () => ({
          status: "fulfilled", value: { code: 200, body: { status: "ok", results: [{ kind: "share", brand: "quark", url: share("Clip"), title: "Clip" }] } },
        })));
      }), runs);
    });
  });
}, 30_000);

it("hands out FIFO slots across paths of one origin, bounds waiters, and removes queued aborts immediately", async () => {
  const hold = latch();
  const started: string[] = [];
  const seen = new Set<string>();
  const fetcher: typeof fetch = async (_input, init) => {
    const { kw } = JSON.parse(String(init?.body));
    if (!seen.has(kw)) started.push(kw);
    seen.add(kw);
    if (kw === "0" || kw === "1") await hold.pending;
    return Response.json(panPayload(share(`Clip${kw}`)));
  };
  const channels = new Set<Channel>(["quark"]);
  const controllers = Array.from({ length: 34 }, () => new AbortController());
  const pending = controllers.map(({ signal }, i) => pansou.searchPansou(`http://pansou.example/p${i % 2}`, String(i), channels, fetcher, signal, 0));
  const settled = Promise.allSettled(pending);
  const search = (keyword: string, base = "http://pansou.example") => pansou.searchPansou(base, keyword, channels, fetcher, new AbortController().signal, 0);
  const overflow = search("overflow").then(() => "started", (error: { code?: string }) => error.code);
  let replacement: Promise<MediaHit[]> | undefined;
  try {
    expect(started).toEqual(["0", "1"]);
    expect(await Promise.race([overflow, wait(0, "queued")])).toBe("rate_limited");
    await expect(search("independent", "http://another.example")).resolves.toHaveLength(1);
    controllers[5]!.abort();
    await expect(pending[5]).rejects.toMatchObject({ name: "AbortError" });
    replacement = search("replacement");
    // Its place was removed now, not left in the queue until a slot frees up.
    const replacementOutcome = replacement.then(() => "started", () => "rejected");
    expect(await Promise.race([replacementOutcome, wait(0, "waiting")])).toBe("waiting");
  } finally {
    hold.release();
    await Promise.allSettled([settled, overflow, replacement]);
  }
  expect((await settled).filter((run) => run.status === "fulfilled")).toHaveLength(33);
  await expect(replacement).resolves.toHaveLength(1);
  expect(started).toEqual(["0", "1", "independent", ...controllers.map((_, i) => String(i)).slice(2).filter((i) => i !== "5"), "replacement"]);
});

it("never starts a queued search after its HTTP client closes", async () => {
  const hold = latch();
  const started: string[] = [];
  const fetcher: typeof fetch = async (_input, init) => {
    const { kw } = JSON.parse(String(init?.body));
    started.push(kw);
    await hold.pending;
    return Response.json(panPayload(share("Clip")));
  };
  const hub = createHub(panConfig, { fetch: fetcher, pansouPollMs: 0 });
  await serve(hub, async (base) => {
    const inFlight = Promise.allSettled([post(base, "/search", { keyword: "A" }), post(base, "/search", { keyword: "B" })]);
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2));
      const onRequest = once(hub, "request");
      const abort = new AbortController();
      const queued = fetch(`${base}/search`, { method: "POST", body: '{"keyword":"queued"}', signal: abort.signal });
      const rejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
      const [req, res] = await onRequest;
      if (!req.readableEnded) await once(req, "end");
      const closed = once(res, "close");
      abort.abort();
      await rejected;
      await closed;
    } finally {
      hold.release();
      await inFlight;
    }
    await post(base, "/search", { keyword: "C" });
    expect(started).not.toContain("queued");
  });
});

it("returns poll-one hits when a new, independent 20-second deadline expires on poll two", async () => {
  const deadlines: AbortController[] = [];
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 20_000) return nativeTimeout(ms);
    const clock = new AbortController();
    deadlines.push(clock);
    return clock.signal;
  });
  let attempts: number;
  let first: string;
  let signals: Array<AbortSignal | null | undefined>;
  const fetcher: typeof fetch = async (_input, init) => {
    signals.push(init?.signal);
    if (++attempts === 1) return Response.json(panPayload(first));
    // The second response stalls; advance only its poll deadline.
    const stalled = wait(50, undefined, { signal: init?.signal ?? undefined });
    deadlines[1]?.abort(new DOMException("simulated poll timeout", "TimeoutError"));
    await stalled;
    throw new Error("poll did not time out");
  };
  await serve(createHub(panConfig, { fetch: fetcher, pansouPollMs: 0 }), async (base) => {
    await fc.assert(fc.asyncProperty(fc.nat(), async (seed) => {
      first = share(`Clip${seed}`);
      deadlines.length = 0;
      timeout.mockClear();
      attempts = 0;
      signals = [];
      const response = await post(base, "/search", { keyword: "Clip" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok", results: [{ kind: "share", brand: "quark", url: first, title: `Clip${seed}` }] });
      expect(attempts).toBe(2);
      expect(deadlines).toHaveLength(2);
      expect(signals[0]?.aborted).toBe(false);
      expect(signals[1]?.reason).toMatchObject({ name: "TimeoutError" });
      expect(console.warn).toHaveBeenCalledWith('{"adapter":"pansou","status":"degraded","reason":"timeout"}');
    }), runs);
  });
}, 20_000);

it("trims a ranked media response to the largest prefix within 2 MiB", async () => {
  const search = vi.spyOn(pansou, "searchPansou");
  await serve(createHub(panConfig), async (base) => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("界", "你", "中"), fc.integer({ min: 1, max: 7 }), async (glyph, control) => {
      // The real adapters normalize labels. Use schema-valid escape-heavy rows to
      // reach the wire budget after the 500-item cap, not merely a large input.
      const title = String.fromCharCode(control).repeat(512);
      const rows: MediaHit[] = Array.from({ length: 500 }, (_, i) => ({
        kind: "share", brand: "quark", url: share(`${glyph.repeat(480)}${i}`), title, password: glyph.repeat(128),
      }));
      expect(Buffer.byteLength(JSON.stringify({ status: "ok", results: rows }))).toBeGreaterThan(maxSearchBytes);
      search.mockResolvedValueOnce(rows);
      const response = await post(base, "/search", { keyword: "large" });
      expect(response.status).toBe(200);
      const body = await response.text();
      const size = Buffer.byteLength(body);
      expect(size).toBeLessThanOrEqual(maxSearchBytes);
      expect(Number(response.headers.get("content-length"))).toBe(size);
      const reply = mediaResponse.parse(JSON.parse(body));
      expect(reply.status).toBe("ok");
      expect(reply.results.length).toBeGreaterThan(0);
      expect(reply.results.map((hit) => hit.kind === "share" && hit.url)).toEqual(rows.slice(0, reply.results.length).map((hit) => hit.kind === "share" && hit.url));
      expect(Buffer.byteLength(JSON.stringify({ ...reply, results: [...reply.results, rows[reply.results.length]] }))).toBeGreaterThan(maxSearchBytes);
    }), runs);
  });
}, 40_000);

it("drops only bad output items before deduplication and both route caps, with redacted diagnostics", async () => {
  const search = vi.spyOn(pansou, "searchPansou");
  const subtitles = vi.spyOn(xunlei, "searchSubtitles");
  await serve(createHub({ ...panConfig, xunlei: true }), async (base) => {
    await fc.assert(fc.asyncProperty(fc.nat(), fc.integer({ min: 1, max: 500 }), async (seed, length) => {
      vi.mocked(console.warn).mockClear();
      const secret = `private-passcode-${seed}`;
      const media: MediaHit[] = Array.from({ length: length }, (_, i) => ({ kind: "share", brand: "quark", url: share(`Clip${i}`), title: `${seed}-${i}` }));
      search.mockResolvedValueOnce([{ ...media[0]!, title: secret.repeat(60) }, ...media]);
      const subs = Array.from({ length: 31 }, (_, i) => ({ ref: `ref${i}`, title: `Clip${i}`, lang: "en" }));
      subtitles.mockResolvedValueOnce([{ ...subs[0]!, lang: secret.repeat(10) }, ...subs]);
      const [a, b] = await Promise.all([post(base, "/search", { keyword: "Clip" }), post(base, "/subtitles/search", { keyword: "Clip" })]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(mediaResponse.parse(await a.json())).toEqual({ status: "ok", results: media });
      expect(subtitleResponse.parse(await b.json())).toEqual({ status: "ok", results: subs.slice(0, 30) });
      expect(vi.mocked(console.warn).mock.calls.map(([line]) => JSON.parse(line))).toEqual(expect.arrayContaining([
        { adapter: "pansou", status: "degraded", reason: "invalid_items", dropped: 1 },
        { adapter: "xunlei", status: "degraded", reason: "invalid_items", dropped: 1 },
        { adapter: "xunlei", status: "degraded", reason: "item_limit", dropped: 1 },
      ]));
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(secret);
    }), runs);
  });
}, 30_000);
