import { dateOnly, intValue, mediaTitle, parseSize } from "../links.js";
import type { MagnetHit } from "../protocol.js";
import { UpstreamFault, upstreamBytes, utf8Lossy } from "../upstream.js";
import type { Fetch } from "../upstream.js";

const MAX_RSS_BYTES = 512 * 1024;
const fields = ["title", "nyaa:infoHash", "nyaa:seeders", "nyaa:size", "pubDate"] as const;
type Field = (typeof fields)[number];
type Item = Partial<Record<Field, string>>;
const fieldNames = new Set<string>(fields);
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/gi, (ref, name: string) => {
    if (!name.startsWith("#")) return entities[name] ?? ref;
    const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ref;
  });
}

/** Reads RSS item fields only. No DTDs, external entities or recursive expansion. */
export function parseNyaaRss(xml: string): MagnetHit[] {
  const stack: string[] = [];
  const hits: MagnetHit[] = [];
  const tag = /<(\/?)([\w:.-]+)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/y;
  let cursor = 0;
  let root = false;
  let channel = false;
  let item: Item | undefined;
  const fail = () => { throw new UpstreamFault("protocol"); };
  const append = (text: string) => {
    const field = stack[3];
    if (item && stack.length === 4 && field && fieldNames.has(field)) {
      const key = field as Field;
      item[key] = (item[key] ?? "") + text;
    }
  };
  while (cursor < xml.length) {
    const next = xml.indexOf("<", cursor);
    const text = next === -1 ? xml.slice(cursor) : xml.slice(cursor, next);
    if (!stack.length && text.trim()) fail();
    append(unescapeXml(text));
    if (next === -1) break;
    if (xml.startsWith("<!--", next) || xml.startsWith("<![CDATA[", next) || xml.startsWith("<?", next)) {
      const comment = xml.startsWith("<!--", next);
      const cdata = xml.startsWith("<![CDATA[", next);
      if (cdata && !stack.length) fail();
      if (!comment && !cdata && xml.startsWith("<?xml", next) && /^<\?xml(?=[\s?])/i.test(xml.slice(next)) && root) fail();
      const [prefix, suffix] = comment ? [4, "-->"] : cdata ? [9, "]>".padStart(3, "]")] : [2, "?>"];
      const end = xml.indexOf(suffix, next + prefix);
      if (end === -1) fail();
      if (cdata) append(xml.slice(next + prefix, end));
      cursor = end + suffix.length;
      continue;
    }
    tag.lastIndex = next;
    const match = tag.exec(xml);
    const name = match?.[2];
    if (!match || !name) throw new UpstreamFault("protocol");
    cursor = tag.lastIndex;
    if (match[1]) {
      if (stack.pop() !== name) fail();
      if (item && stack.length === 2 && name === "item") {
        const hash = item["nyaa:infoHash"]?.trim();
        const title = item.title?.trim();
        if (hash && /^[0-9a-f]{40}$/i.test(hash) && title) {
          hits.push({
            kind: "magnet", infoHash: hash.toLowerCase(), title: mediaTitle(title),
            seeders: intValue(item["nyaa:seeders"]), sizeBytes: parseSize(item["nyaa:size"]),
            postedAt: dateOnly(item.pubDate?.trim() ?? ""),
          });
        }
        item = undefined;
      }
    } else {
      if (stack.length === 0) {
        if (root || name !== "rss") fail();
        root = true;
      } else if (stack.length === 1 && name === "channel") {
        if (channel) fail();
        channel = true;
      }
      if (match[0].endsWith("/>")) continue;
      if (stack.length === 2 && stack[1] === "channel" && name === "item") item = {};
      if (stack.length >= 64) fail();
      stack.push(name);
    }
  }
  if (!root || !channel || stack.length) fail();
  return hits;
}

export async function searchNyaa(base: string, keyword: string, fetcher: Fetch, signal: AbortSignal): Promise<MagnetHit[]> {
  const url = new URL(`${base}/`);
  url.search = new URLSearchParams({ page: "rss", q: keyword, c: "1_0", f: "0" }).toString();
  return parseNyaaRss(utf8Lossy(await upstreamBytes(fetcher, url, {
    signal, headers: { Accept: "application/rss+xml, application/xml" },
  }, MAX_RSS_BYTES)));
}
