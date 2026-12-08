import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { imdbStreamPath, searchImdb } from "../src/adapters/imdb-magnet.js";
import { parseNyaaRss, searchNyaa } from "../src/adapters/nyaa.js";
import { normalizeHash, parseMagnet, parseShare, passcode } from "../src/links.js";
import { classifyFault, label, upstreamJson } from "../src/upstream.js";
import { serve } from "./fixture.js";

const hash = "0123456789abcdef0123456789abcdef01234567";
const base32 = "AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH";

it("canonicalizes legitimate hashes and matches whole brand hosts and share IDs", () => {
  expect(normalizeHash(base32.toLowerCase())).toBe(hash);
  expect(normalizeHash(hash.toUpperCase())).toBe(hash);
  expect(normalizeHash(base32.slice(1))).toBeUndefined();
  expect(parseMagnet(`MAGNET:?xt=urn:btmh:abcd&xt=URN%3Abtih%3A${hash.toUpperCase()}&dn=[Group] Clip | 100%`)).toEqual({
    infoHash: hash, displayName: "[Group] Clip | 100%",
  });
  expect(parseMagnet(`magnet:?dn=test&xt=urn:btih:${hash}a`)).toBeUndefined();
  expect(parseMagnet("magnet://[broken")).toBeUndefined();
  expect(parseShare("https://anxia.com/s/Token?password=ABC")).toMatchObject({ brand: "115", id: "Token", password: "ABC" });
  expect(parseShare("https://cloud.189.cn/web/share?code=Clip&accessCode=abc")).toMatchObject({ brand: "tianyi", id: "Clip", password: "abc" });
  expect(parseShare("https://cloud.189.cn/web/share?code=First&code=Second")).toBeUndefined();
  for (const url of ["https://not123pan.com/s/good", "https://evil.example/?url=https://123pan.com/s/good", "https://guangyapan.com/s/abc/more", "https://115.com/s/Token.evil", "https://pan.quark.cn@evil.example/s/good"]) {
    expect(parseShare(url)).toBeUndefined();
  }
});

it("repairs labels without emitting controls or splitting a surrogate pair", () => {
  expect(label(" \tClip\ud83dA\udc00B\0C\u202eD😀\n", 40)).toBe("Clip�A�B C D😀");
  expect(label("A😀B", 2)).toBe("A�");
  expect(label("A😀B", 3)).toBe("A😀");
  expect(label("A B", 2)).toBe("A");
});

it("rejects lone surrogates in passcodes without altering valid pairs", () => {
  for (const value of ["a\ud83db", "a\udc00b", "a\0b", "a\u202eb"]) {
    expect(passcode(value)).toBeUndefined();
  }
  expect(passcode(" abc😀 ")).toBe("abc😀");
});

it("still faults on malformed upstream JSON syntax", async () => {
  const fetcher: typeof fetch = async () => new Response('{"title":"Clip",}');
  await expect(upstreamJson(fetcher, "https://fixture.example", { signal: new AbortController().signal }, 128))
    .rejects.toMatchObject({ code: "protocol" });
});

it("uses the movie route and never derives a hash from a playback URL", async () => {
  const path = imdbStreamPath({ tmdbId: 12, mediaType: "movie", imdbId: "tt1234567", season: 2 });
  expect(path).toBe("/stream/movie/tt1234567.json");
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ streams: [
    { title: "Movie", url: `https://media.example/watch/${hash}` },
    { title: "Movie", infoHash: "not-a-hash", url: "https://media.example/watch" },
    null,
    { url: "magnet://[broken" },
    { title: "Magnet", url: `magnet:?xt=urn:btih:${hash}&dn=[Group] Clip | 100%` },
    { title: "Valid hash", infoHash: "a0".repeat(20), url: "https://media.example/watch" },
    { title: "Audio", infoHash: "af".repeat(20), url: `magnet:?xt=urn:btih:${hash}` },
  ] }));
  await expect(searchImdb("https://fixture.example", path!, undefined, fetcher, new AbortController().signal)).resolves.toMatchObject([
    { kind: "magnet", title: "Magnet", infoHash: hash }, { kind: "magnet", title: "Valid hash", infoHash: "a0".repeat(20) },
  ]);
  expect(fetcher.mock.calls[0]?.[0]).toBe("https://fixture.example/stream/movie/tt1234567.json");
});

it("never processes DTDs; handles genuine empty RSS, comments and literal entity text", () => {
  for (const xml of ['<!DOCTYPE rss [<!ENTITY test "hello">]><rss><channel/></rss>', "<html>Error</html>", "<rss><channel><item></channel></rss>", "<rss></rss>"]) {
    expect(() => parseNyaaRss(xml)).toThrow("protocol");
  }
  expect(parseNyaaRss(`<rss><channel><!-- <item><title>fake</title><nyaa:infoHash>${hash}</nyaa:infoHash></item> --></channel></rss>`)).toEqual([]);
  expect(parseNyaaRss(`<rss><channel>
    <item><title>Malformed hit</title><nyaa:infoHash>not-a-hash</nyaa:infoHash></item>
    <item><title>Example &lt;tag&gt; &amp;lt; &#x4F60; &custom;</title><nyaa:infoHash>${hash}</nyaa:infoHash><nyaa:seeders>not-a-count</nyaa:seeders></item>
  </channel></rss>`)).toMatchObject([{ title: "Example <tag> &lt; 你 &custom;", infoHash: hash, seeders: undefined }]);
});

it("keeps Nyaa magnets when a title has invalid UTF-8 bytes, but still faults on broken XML", async () => {
  const otherHash = "bc".repeat(20);
  const rssItems = Buffer.concat([
    Buffer.from('<rss xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel><item><title>Clip '),
    Buffer.from([0xff, 0xe9, 0x80]),
    Buffer.from(`...</title><nyaa:infoHash>${hash}</nyaa:infoHash></item>
      <item><title>Another Clip 😀</title><nyaa:infoHash>${otherHash}</nyaa:infoHash></item>`),
  ]);
  await serve(createServer((req, res) => {
    res.setHeader("Content-Type", "application/rss+xml");
    res.write(rssItems);
    res.end(req.url?.startsWith("/broken/") ? "</rss>" : "</channel></rss>");
  }), async (base) => {
    const signal = new AbortController().signal;
    await expect(searchNyaa(base, "Clip", fetch, signal)).resolves.toMatchObject([
      { kind: "magnet", infoHash: hash, title: "Clip ��..." },
      { kind: "magnet", infoHash: otherHash, title: "Another Clip 😀" },
    ]);
    await expect(searchNyaa(`${base}/broken`, "Clip", fetch, signal)).rejects.toMatchObject({ code: "protocol" });
  });
});

it("refuses upstream redirects and reads at most 512 KiB of RSS", async () => {
  const visited: string[] = [];
  await serve(createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    visited.push(path);
    if (path === "/redirect/") {
      res.writeHead(302, { Location: "/elsewhere" });
      res.end();
    } else {
      res.write("a".repeat(512 * 1024));
      res.end("b");
    }
  }), async (base) => {
    await expect(searchNyaa(`${base}/redirect`, "x", fetch, new AbortController().signal)).rejects.toThrow();
    await expect(searchNyaa(`${base}/large`, "x", fetch, new AbortController().signal)).rejects.toThrow("protocol");
    expect(visited).toEqual(["/redirect/", "/large/"]);
  });
});

it("classifies cancellation by the upstream deadline as a timeout", async () => {
  const signal = AbortSignal.abort(new DOMException("Deadline exceeded", "TimeoutError"));
  const fetcher: typeof fetch = async () => { throw new TypeError("fetch failed"); };
  const code = await searchNyaa("https://fixture.example", "x", fetcher, signal).catch(classifyFault);
  expect(code).toBe("timeout");
});
