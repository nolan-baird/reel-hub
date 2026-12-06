import { setTimeout as wait } from "node:timers/promises";
import { dateOnly, hashFromMagnet, intValue, mediaTitle, parseShare, parseSize, passcode } from "../links.js";
import type { Channel, MediaHit } from "../protocol.js";
import { record, str, UpstreamFault, upstreamJson } from "../upstream.js";
import type { Fetch } from "../upstream.js";
import { hitKey, mergeHit } from "../results.js";

const MAX_JSON_BYTES = 8 * 1024 * 1024;

function collect(payload: unknown, channels: ReadonlySet<Channel>): MediaHit[] {
  if (!record(payload)) throw new UpstreamFault("protocol");
  if (payload.code !== undefined && typeof payload.code !== "number") throw new UpstreamFault("protocol");
  if (typeof payload.code === "number" && payload.code !== 0) {
    throw new UpstreamFault(payload.code === 429 ? "rate_limited" : payload.code === 401 || payload.code === 403 ? "auth" : "upstream");
  }
  const data = payload.data;
  if (!record(data) || (data.results != null && !Array.isArray(data.results))) throw new UpstreamFault("protocol");
  const merged = data.merged_by_type;
  if (merged != null && (!record(merged) || Object.values(merged).some((links) => !Array.isArray(links)))) {
    throw new UpstreamFault("protocol");
  }
  if (!Array.isArray(data.results) && !record(merged) && data.total !== 0) throw new UpstreamFault("protocol");

  const hits: MediaHit[] = [];
  function append(raw: unknown, group?: Record<string, unknown>) {
    if (!record(raw)) return;
    const url = str(raw.url).trim();
    if (!url || url.length > 8192) return;
    const sizeBytes = parseSize(raw.sizeBytes ?? raw.size_bytes ?? raw.size ?? group?.size);
    const postedAt = dateOnly(str(raw.datetime) || str(group?.datetime));
    const meta = { sizeBytes, postedAt };
    const hash = hashFromMagnet(url);
    if (hash) {
      if (!channels.has("magnet")) return;
      const displayName = new URL(url).searchParams.get("dn") ?? "";
      hits.push({ kind: "magnet", infoHash: hash, title: mediaTitle(str(group?.title), str(raw.title), str(raw.note), displayName, hash), seeders: intValue(raw.seeders), ...meta });
      return;
    }
    const share = parseShare(url);
    if (!share || !channels.has(share.brand)) return;
    hits.push({
      kind: "share", brand: share.brand, url: share.url,
      title: mediaTitle(str(group?.title), str(raw.title), str(raw.note), share.id),
      password: passcode(str(raw.password)) ?? share.password,
      ...meta,
    });
  }

  if (Array.isArray(data.results)) {
    for (const group of data.results) {
      if (!record(group) || !Array.isArray(group.links)) continue;
      for (const link of group.links) append(link, group);
    }
  }
  if (record(merged)) {
    for (const links of Object.values(merged)) {
      if (Array.isArray(links)) for (const link of links) append(link);
    }
  }
  return hits;
}

export async function searchPansou(
  base: string, keyword: string, channels: ReadonlySet<Channel>, fetcher: Fetch, signal: AbortSignal, pollMs = 2500,
): Promise<MediaHit[]> {
  const hits = new Map<string, MediaHit>();
  for (let attempt = 0; attempt < 4; attempt++) {
    let batch: MediaHit[];
    try {
      if (attempt && pollMs) await wait(pollMs, undefined, { signal });
      const payload = await upstreamJson(fetcher, `${base}/api/search`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ kw: keyword, res: "all" }), signal,
      }, MAX_JSON_BYTES);
      batch = collect(payload, channels);
    } catch (error) {
      // A failed completion poll must not discard candidates already collected.
      if (hits.size) break;
      throw signal.aborted ? signal.reason : error;
    }
    const previousSize = hits.size;
    for (const hit of batch) {
      const key = hitKey(hit);
      hits.set(key, mergeHit(hits.get(key), hit));
    }
    // The first response may be empty while async plugins populate the next poll.
    if (attempt && hits.size === previousSize) break;
    if (hits.size >= 500) break;
  }
  return [...hits.values()];
}
