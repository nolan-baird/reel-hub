import { expect, it, vi } from "vitest";
import { sanitizeSubtitleUrl, SubtitleRefs } from "../src/adapters/xunlei.js";
import { loadConfig } from "../src/config.js";
import { fetchResponse, SUBTITLE_BYTES, subtitleResponse } from "../src/protocol.js";
import { createHub } from "../src/server.js";
import { decodeSubtitle, validateSubtitle } from "../src/subtitle-text.js";
import { post, serve } from "./fixture.js";

const context = { tmdbId: 23, mediaType: "tv", season: 2 };
const oracle = "api-shoulei-ssl.xunlei.com";
const gbUrl = "https://a.geilijiasu.com/movie.srt?sig=1";
const utf16Url = "https://b.sandai.net/movie.srt";
const htmlUrl = "https://c.xunlei.com/html.srt";
const tooBigUrl = "https://c.xunlei.com/oversize.srt";
const crlf = "1\r\n00:00:01,000 --> 00:00:02,000\r\n";
const common = "1\n00:00:01,000 --> 00:00:02,000\n你好\n";
// GB18030 bytes: 你 = C4 E3, 好 = BA C3, 😀 = 94 39 FC 36.
const gbBytes = Buffer.concat([Buffer.from(crlf), Buffer.from("c4e3bac39439fc36", "hex"), Buffer.from("\r\n")]);

it("searches and fetches GB18030 and UTF-16LE over HTTP, never exposing subtitle URLs", async () => {
  let now = 0;
  const attempted: string[] = [];
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    attempted.push(url.href);
    if (url.hostname === oracle) {
      expect(url.pathname).toBe("/oracle/subtitle");
      expect(Object.fromEntries(url.searchParams)).toEqual({ gcid: "", cid: "", name: "Title S02E03" });
      return Response.json({ code: 0, data: [
        { url: utf16Url, name: "Title.S02E03.SRT", languages: ["简体"], score: 2 },
        { url: gbUrl, name: "../Title.S02E03.简英.srt", simple_name: "Title", score: 2 },
        { url: htmlUrl, name: "Title.S02E03.error.srt" },
        { url: tooBigUrl, name: "Title.S02E03.large.srt" },
        { url: "https://a.geilijiasu.com/other.srt", name: "Title.S02E01.srt", score: 999 },
        { url: "http://a.geilijiasu.com/http.srt", name: "insecure" },
        { url: "https://evil.geilijiasu.com.faux.example/a.srt", name: "lookalike" },
        { url: "https://c.xunlei.com/archive.zip", name: "archive" },
      ] });
    }
    if (url.href === gbUrl) return new Response(new Uint8Array(gbBytes));
    if (url.href === utf16Url) return new Response(new Uint8Array(Buffer.from(`\uFEFF${crlf}你\0好\r\n`, "utf16le")));
    if (url.href === htmlUrl) return new Response(`<html><body>Gateway error\n${common}</body></html>`, { headers: { "Content-Type": "text/html" } });
    if (url.href === tooBigUrl) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024)); controller.enqueue(new Uint8Array(1)); controller.close(); },
    }));
    throw new Error(`unexpected upstream: ${url.hostname}`);
  });
  await serve(createHub(loadConfig({}), { fetch: upstream, refs: new SubtitleRefs(() => now) }), async (base) => {
    const response = await post(base, "/subtitles/search", { keyword: "Title", mediaContext: context, episode: 3 });
    expect(response.status).toBe(200);
    const body = subtitleResponse.parse(await response.json());
    expect(body.status).toBe("ok");
    const hits = body.results;
    expect(hits).toHaveLength(4);
    expect(hits[0]).toMatchObject({ lang: "简英双语", releaseSite: "迅雷字幕", voteScore: 2 });
    expect(hits[1]).toMatchObject({ lang: "简体中文" });
    for (const hit of hits) {
      expect(hit.ref).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(hit).not.toHaveProperty("url");
    }
    expect(new Set(hits.map((hit) => hit.ref)).size).toBe(4);
    const gb = await (await post(base, "/subtitles/fetch", { ref: hits[0]!.ref })).json();
    expect(gb).toEqual({ filename: "Title.S02E03.简英.srt", text: common.replace("你好", "你好😀") });
    const utf16 = await (await post(base, "/subtitles/fetch", { ref: hits[1]!.ref })).json();
    expect(utf16).toEqual({ filename: "Title.S02E03.srt", text: common });
    for (const hit of hits.slice(2)) {
      const bad = await post(base, "/subtitles/fetch", { ref: hit.ref });
      expect(bad.status).toBe(502);
      expect(await bad.json()).toEqual({ error: "protocol" });
    }
    expect(attempted).toHaveLength(5);
    const before = await post(base, "/subtitles/fetch", { ref: "does-not-exist" });
    expect(before.status).toBe(404);
    expect(await before.json()).toEqual({ error: "ref_not_found" });
    now += 60 * 60_000;
    const expired = await post(base, "/subtitles/fetch", { ref: hits[0]!.ref });
    expect(expired.status).toBe(404);
    expect(await expired.json()).toEqual({ error: "ref_not_found" });
    expect((await post(base, "/subtitles/fetch", { ref: "https://a.geilijiasu.com/test.srt" })).status).toBe(400);
    expect(attempted).toHaveLength(5);
  });
});

it("returns well-formed Xunlei search labels even with escaped lone surrogates", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: [{
    url: gbUrl,
    name: "Clip\ud83dOne\0😀.srt",
    languages: ["Tag\udc00Test"],
    extra_name: " Source\ud83dOne\udc00Two\0!",
  }] }));
  await serve(createHub(loadConfig({}), { fetch: fetcher }), async (base) => {
    const response = await post(base, "/subtitles/search", { keyword: "Clip" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", results: [{
      title: "Clip�One 😀.srt",
      lang: "Tag�Test",
      releaseSite: "迅雷字幕 Source�One�Two !",
      ref: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/),
    }] });
  });
});

it("keeps subtitle filenames well-formed when truncation splits a pair", async () => {
  const stem = "X".repeat(173);
  const fetcher = vi.fn<typeof fetch>(async (input) => new URL(String(input)).hostname === oracle
    ? Response.json({ code: 0, data: [{ url: gbUrl, name: `${stem}😀.srt` }] })
    : new Response(common));
  await serve(createHub(loadConfig({}), { fetch: fetcher }), async (base) => {
    const search = subtitleResponse.parse(await (await post(base, "/subtitles/search", { keyword: "Clip" })).json());
    const response = await post(base, "/subtitles/fetch", { ref: search.results[0]!.ref });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ filename: `${stem}�.srt`, text: common });
  });
});

it("rejects URL lookalikes, credentials, ports, path traversal, and non-text formats", () => {
  for (const url of [
    "https://geilijiasu.com/a.srt", "https://evilgeilijiasu.com/a.srt", "https://a.sandai.net.evil.example/a.srt",
    "https://a.sandai.net@evil.example/a.srt", "https://user@a.sandai.net/a.srt", "https://a.sandai.net:8443/a.srt",
    "http://a.sandai.net/a.srt", "https://a.sandai.net/a/../b.srt", "https://a.sandai.net/a/%2E%2e/b.srt",
    "https://a.sandai.net/a.srt#frag", "https://a.sandai.net/a.srt.exe", "https://a.sandai.net/a.zip?b=.srt",
    "https://a.sandai.net/line\nbreak.srt", "https://a.sandai.net/b.srt?x=y#",
  ]) expect(sanitizeSubtitleUrl(url), url).toBeUndefined();
  expect(sanitizeSubtitleUrl("https://a.sandai.net/good.ASS?sig=123")?.href).toBe("https://a.sandai.net/good.ASS?sig=123");
  // Canonicalization must not produce a URL the fetch route would reject later.
  expect(sanitizeSubtitleUrl(`https://a.sandai.net/${"界".repeat(80)}.srt`)).toBeUndefined();
});

it("keeps primary subtitle hits when the independent fallback deadline expires", async () => {
  const deadline = AbortSignal.timeout.bind(AbortSignal);
  const clocks: AbortController[] = [];
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== 15_000) return deadline(ms);
    const clock = new AbortController();
    clocks.push(clock);
    return clock.signal;
  });
  try {
    const fetcher: typeof fetch = async (url, init) => {
      if (new URL(String(url)).searchParams.get("name") === "Title S02E01") {
        return Response.json({ code: 0, data: [null, { url: "https://[broken" }, { url: gbUrl, name: "Title.S02.srt" }] });
      }
      clocks[1]?.abort(new DOMException("simulated fallback timeout", "TimeoutError"));
      init?.signal?.throwIfAborted();
      throw new Error("deadline was not forwarded");
    };
    await serve(createHub(loadConfig({}), { fetch: fetcher }), async (base) => {
      const response = await post(base, "/subtitles/search", { keyword: "Title", mediaContext: context });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "ok", results: [{ title: "Title.S02.srt" }] });
      expect(clocks).toHaveLength(2);
      expect(clocks[0]?.signal.aborted).toBe(false);
      expect(clocks[1]?.signal.aborted).toBe(true);
    });
  } finally {
    spy.mockRestore();
  }
});

it("handles both endian variants with and without BOM, and validates supported cue formats", () => {
  for (const prefix of ["", "\uFEFF"]) {
    const bytes = Buffer.from(`${prefix}${common}`, "utf16le");
    expect(decodeSubtitle(bytes)).toBe(common);
    expect(decodeSubtitle(bytes.swap16())).toBe(common);
  }
  expect(decodeSubtitle(Buffer.from(`\uFEFF${common}`, "utf8"))).toBe(common);
  expect(() => validateSubtitle("valid.srt", common)).not.toThrow();
  expect(() => validateSubtitle("valid.vtt", "WEBVTT\n\n00:01.000 --> 00:02.000 align:center\n你好\n")).not.toThrow();
  for (const ext of ["ass", "ssa"]) {
    expect(() => validateSubtitle(`valid.${ext}`, "[Script Info]\n\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,你好\n")).not.toThrow();
  }
  expect(() => validateSubtitle("bad.srt", "error --> not a cue")).toThrow();
  expect(() => validateSubtitle("bad.vtt", "WEBVTT\n\nbad --> fake")).toThrow();
  expect(() => validateSubtitle("bad.ass", "[Events]\n[V4 Styles]\nDialogue: misplaced")).toThrow();
  expect(() => validateSubtitle("large.srt", common + "好".repeat(1_500_000))).toThrow();
  expect(() => validateSubtitle("valid.srt", `${common}\n2\n00:00:03,000 --> 00:00:04,000\n`)).not.toThrow();
  expect(() => validateSubtitle("empty.srt", crlf)).toThrow("protocol");
  // A malformed declared encoding must not silently become a different one.
  expect(() => decodeSubtitle(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), gbBytes]))).toThrow("protocol");
});

it("enforces the subtitle text byte budget in the response schema", () => {
  const filename = "clip.srt";
  const text = "界".repeat(Math.floor(SUBTITLE_BYTES / 3));
  expect(fetchResponse.safeParse({ filename, text }).success).toBe(true);
  expect(fetchResponse.safeParse({ filename, text: text + "界" }).success).toBe(false);
});

it("keeps only the latest 4096 refs and expires them at the hour boundary", () => {
  let now = 17;
  const refs = new SubtitleRefs(() => now);
  const route = { url: gbUrl, filename: "test.srt" };
  const evicted = refs.add(route);
  const other = refs.add(route);
  for (let i = 0; i < 4095; i++) refs.add(route);
  expect(refs.get(evicted)).toBeUndefined();
  now += 60 * 60_000 - 1;
  expect(refs.get(other)).toMatchObject(route);
  now++;
  expect(refs.get(other)).toBeUndefined();
});

it("returns an empty result when disabled and a fault on oracle errors", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 429 }));
  await serve(createHub(loadConfig({ ENABLE_XUNLEI_SUBTITLES: "0" }), { fetch: fetcher }), async (base) => {
    expect(await (await post(base, "/subtitles/search", { keyword: "Title" })).json()).toEqual({ status: "ok", results: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });
  await serve(createHub(loadConfig({}), { fetch: fetcher }), async (base) => {
    expect(await (await post(base, "/subtitles/search", { keyword: "Title" })).json()).toEqual({ status: "fault", reason: "rate_limited", results: [] });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
