import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { imdbStreamPath, searchImdb } from "../src/adapters/imdb-magnet.js";
import { parseNyaaRss, searchNyaa } from "../src/adapters/nyaa.js";
import { hashFromMagnet, normalizeHash, parseShare } from "../src/links.js";
import { classifyFault } from "../src/upstream.js";
import { serve } from "./fixture.js";

const hash = "0123456789abcdef0123456789abcdef01234567";
const base32 = "AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH";

it("canonicalizes legitimate hashes and matches whole brand hosts and share IDs", () => {
  expect(normalizeHash(base32.toLowerCase())).toBe(hash);
  expect(normalizeHash(hash.toUpperCase())).toBe(hash);
  expect(normalizeHash(base32.slice(1))).toBeUndefined();
  expect(hashFromMagnet(`MAGNET:?xt=urn:btmh:abcd&xt=URN%3Abtih%3A${hash.toUpperCase()}`)).toBe(hash);
  expect(hashFromMagnet(`magnet:?dn=test&xt=urn:btih:${hash}a`)).toBeUndefined();
  expect(parseShare("https://anxia.com/s/Token?password=ABC")).toMatchObject({ brand: "115", id: "Token", password: "ABC" });
  for (const url of ["https://not123pan.com/s/good", "https://evil.example/?url=https://123pan.com/s/good", "https://guangyapan.com/s/abc/more", "https://115.com/s/Token.evil", "https://pan.quark.cn@evil.example/s/good"]) {
    expect(parseShare(url)).toBeUndefined();
  }
});

it("uses the movie route and never derives a hash from a playback URL", async () => {
  const path = imdbStreamPath({ tmdbId: 12, mediaType: "movie", imdbId: "tt1234567", season: 2 });
  expect(path).toBe("/stream/movie/tt1234567.json");
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ streams: [
    { title: "Movie", url: `https://media.example/watch/${hash}` },
    { title: "Movie", infoHash: "not-a-hash", url: "https://media.example/watch" },
    { title: "Magnet", url: `magnet:?xt=urn:btih:${hash}` },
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
  expect(parseNyaaRss(`<rss><channel><item><title>Example &lt;tag&gt; &amp;lt; &#x4F60; &custom;</title><nyaa:infoHash>${hash}</nyaa:infoHash></item></channel></rss>`)).toMatchObject([
    { title: "Example <tag> &lt; 你 &custom;", infoHash: hash },
  ]);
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
