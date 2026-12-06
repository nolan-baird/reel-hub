import { hashFromMagnet, intValue, mediaTitle, parseSize } from "../links.js";
import { imdbIdPattern } from "../protocol.js";
import type { MagnetHit, MediaQuery } from "../protocol.js";
import { record, str, UpstreamFault, upstreamJson } from "../upstream.js";
import type { Fetch } from "../upstream.js";

export function imdbStreamPath(context: MediaQuery["mediaContext"]): string | undefined {
  const id = context?.imdbId;
  if (!id || !imdbIdPattern.test(id)) return undefined;
  if (context.mediaType === "movie") return `/stream/movie/${id}.json`;
  if (context.season !== undefined && context.season >= 1) return `/stream/series/${id}:${context.season}:1.json`;
  return undefined;
}

function seasonPack(name: string, season: number): boolean {
  const range = /\bs\d{1,3}e\d{1,3}\s*(?:-|–|~)\s*(?:s\d{1,3})?e?\d{1,3}/i;
  const episode = /s(\d{1,3})[ ._-]*e\d{1,3}/i.exec(name);
  if (episode) return range.test(name) && Number(episode[1]) === season;
  if (/\b(?:episode|ep)[ ._-]*\d{1,4}\b/i.test(name) && !/\b(?:episodes|ep)[ ._-]*\d{1,3}\s*(?:-|–|~|to)\s*\d{1,3}\b/i.test(name)) {
    return false;
  }
  const seasonTags = [...name.matchAll(/(?:^|[^a-z0-9])(?:season[ ._-]*|s)(\d{1,3})(?!\d|[ ._-]*e\d)/gi)];
  if (seasonTags.length > 0) return seasonTags.some((tag) => Number(tag[1]) === season);
  return /\b(?:complete|batch|season[ ._-]+pack|full[ ._-]+season)\b|全集|全季/i.test(name);
}

export async function searchImdb(base: string, path: string, season: number | undefined, fetcher: Fetch, signal: AbortSignal): Promise<MagnetHit[]> {
  const payload = await upstreamJson(fetcher, `${base}${path}`, { signal, headers: { Accept: "application/json" } }, 2 * 1024 * 1024);
  if (!record(payload) || !Array.isArray(payload.streams)) throw new UpstreamFault("protocol");
  const hits: MagnetHit[] = [];
  for (const stream of payload.streams) {
    if (!record(stream)) continue;
    const rawHash = str(stream.infoHash);
    const fieldHash = /^[0-9a-f]{40}$/i.test(rawHash) ? rawHash.toLowerCase() : undefined;
    const rawStreamUrl = str(stream.url);
    const explicitMagnet = hashFromMagnet(rawStreamUrl, true);
    if (fieldHash && explicitMagnet && fieldHash !== explicitMagnet) continue;
    const infoHash = fieldHash ?? explicitMagnet;
    if (!infoHash) continue;
    const rawTitle = str(stream.title);
    const description = str(stream.description);
    const hints = record(stream.behaviorHints) ? stream.behaviorHints : undefined;
    const filename = str(stream.filename) || (hints ? str(hints.filename) : "");
    const magnetDn = explicitMagnet ? (URL.parse(rawStreamUrl)?.searchParams.get("dn") ?? "") : "";
    if (season !== undefined && ![rawTitle, description, filename, magnetDn].some((name) => seasonPack(name, season))) continue;
    const metadata = `${rawTitle}\n${description}`;
    const seeders = intValue(/👤\s*(\d[\d,]*)/.exec(metadata)?.[1]?.replace(/,/g, "")) ?? intValue(stream.seeders);
    const sizeBytes =
      parseSize(/💾\s*([\d.,]+\s*[kmgtp]?i?b\b)/i.exec(metadata)?.[1]) ??
      parseSize(stream.size) ??
      (hints ? parseSize(hints.videoSize) : undefined);
    hits.push({ kind: "magnet", infoHash, title: mediaTitle(rawTitle.split("\n")[0] ?? "", description.split("\n")[0] ?? "", filename, magnetDn, str(stream.name), infoHash), seeders, sizeBytes });
  }
  return hits;
}
