import { setTimeout as wait } from "node:timers/promises";
import { dateOnly, intValue, mediaTitle, parseMagnet, parseShare, parseSize, passcode } from "../links.js";
import { MAX_MEDIA_HITS } from "../protocol.js";
import type { Channel, MediaHit } from "../protocol.js";
import { hitKey, mergeHit } from "../results.js";
import { classifyFault, record, str, UpstreamFault, upstreamJson, warnUpstream } from "../upstream.js";
import type { Fetch } from "../upstream.js";

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const POLL_TIMEOUT = 20_000;
const MAX_IN_FLIGHT_PER_PANSOU = 2;
const MAX_WAITING_PER_PANSOU = 32;
const origins = new Map<string, { active: number; waiting: Set<() => void> }>();

async function withPansouSlot<T>(origin: string, disconnected: AbortSignal, run: () => Promise<T>): Promise<T> {
  disconnected.throwIfAborted();
  const queue = origins.get(origin) ?? { active: 0, waiting: new Set<() => void>() };
  if (queue.active >= MAX_IN_FLIGHT_PER_PANSOU) {
    if (queue.waiting.size >= MAX_WAITING_PER_PANSOU) throw new UpstreamFault("rate_limited");
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        queue.waiting.delete(grant);
        disconnected.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        queue.waiting.delete(grant);
        reject(disconnected.reason);
      };
      queue.waiting.add(grant);
      disconnected.addEventListener("abort", cancel, { once: true });
    });
  } else {
    queue.active++;
    origins.set(origin, queue);
  }
  try {
    disconnected.throwIfAborted();
    return await run();
  } finally {
    // Transfer the slot before a new caller can overtake the oldest waiter.
    const next = queue.waiting.values().next().value;
    if (next) next();
    else if (--queue.active === 0) origins.delete(origin);
  }
}

function extractHit(raw: unknown, group?: Record<string, unknown>): MediaHit | undefined {
  if (!record(raw)) return undefined;
  const url = str(raw.url).trim();
  if (!url || url.length > 8192) return undefined;
  const magnet = parseMagnet(url);
  const share = magnet ? undefined : parseShare(url);
  if (!magnet && !share) return undefined;
  const meta = {
    sizeBytes: parseSize(raw.sizeBytes ?? raw.size_bytes ?? raw.size ?? group?.size),
    postedAt: dateOnly(str(raw.datetime) || str(group?.datetime)),
  };
  const title = [str(group?.title), str(raw.title), str(raw.note)];
  if (magnet) {
    return {
      kind: "magnet", infoHash: magnet.infoHash, seeders: intValue(raw.seeders),
      title: mediaTitle(...title, magnet.displayName, magnet.infoHash), ...meta,
    };
  }
  if (share) {
    return {
      kind: "share", brand: share.brand, url: share.url, title: mediaTitle(...title, share.id),
      password: passcode(str(raw.password)) ?? share.password, ...meta,
    };
  }
}

function collect(payload: unknown, channels: ReadonlySet<Channel>): MediaHit[] {
  if (!record(payload)) throw new UpstreamFault("protocol");
  if (payload.code !== undefined && typeof payload.code !== "number") throw new UpstreamFault("protocol");
  if (typeof payload.code === "number" && payload.code !== 0) {
    throw new UpstreamFault(payload.code === 429 ? "rate_limited" : payload.code === 401 || payload.code === 403 ? "auth" : "upstream");
  }
  const data = payload.data;
  if (!record(data) || (data.results != null && !Array.isArray(data.results))) throw new UpstreamFault("protocol");
  const merged = data.merged_by_type;
  if (merged != null && (!record(merged) || Object.values(merged).some((links) => links != null && !Array.isArray(links)))) {
    throw new UpstreamFault("protocol");
  }
  // Go can serialize nil slices as null, or omit results on a zero-hit response.
  if (data.results === undefined && !record(merged) && data.total !== 0) throw new UpstreamFault("protocol");

  const hits: MediaHit[] = [];
  let dropped = 0;
  function append(raw: unknown, group?: Record<string, unknown>) {
    let hit: MediaHit | undefined;
    try { hit = extractHit(raw, group); }
    catch { /* A link with malformed metadata must not discard its siblings. */ }
    if (!hit) dropped++;
    else if (channels.has(hit.kind === "magnet" ? "magnet" : hit.brand)) hits.push(hit);
  }

  if (Array.isArray(data.results)) {
    for (const group of data.results) {
      if (!record(group) || (group.links != null && !Array.isArray(group.links))) dropped++;
      else if (Array.isArray(group.links)) for (const link of group.links) append(link, group);
    }
  }
  if (record(merged)) {
    for (const links of Object.values(merged)) {
      if (Array.isArray(links)) for (const link of links) append(link);
    }
  }
  if (dropped) warnUpstream("pansou", "degraded", "invalid_items", dropped);
  return hits;
}

export async function searchPansou(
  base: string, keyword: string, channels: ReadonlySet<Channel>, fetcher: Fetch, disconnected: AbortSignal, pollMs = 2500,
): Promise<MediaHit[]> {
  const upstream = URL.parse(base);
  if (!upstream) throw new UpstreamFault("protocol");
  // PanSou still fans searches out to its plugins between polls.
  return withPansouSlot(upstream.origin, disconnected, () => pollSearch(base, keyword, channels, fetcher, disconnected, pollMs));
}

async function pollSearch(
  base: string, keyword: string, channels: ReadonlySet<Channel>, fetcher: Fetch, disconnected: AbortSignal, pollMs: number,
): Promise<MediaHit[]> {
  const hits = new Map<string, MediaHit>();
  for (let attempt = 0; attempt < 4; attempt++) {
    let batch: MediaHit[];
    try {
      if (attempt && pollMs) await wait(pollMs, undefined, { signal: disconnected });
      const signal = AbortSignal.any([disconnected, AbortSignal.timeout(POLL_TIMEOUT)]);
      const payload = await upstreamJson(fetcher, `${base}/api/search`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ kw: keyword, res: "all" }), signal,
      }, MAX_JSON_BYTES);
      batch = collect(payload, channels);
    } catch (error) {
      disconnected.throwIfAborted();
      if (!hits.size) throw error;
      warnUpstream("pansou", "degraded", classifyFault(error));
      break;
    }
    const previousSize = hits.size;
    for (const hit of batch) {
      const key = hitKey(hit);
      hits.set(key, mergeHit(hits.get(key), hit));
    }
    // The first response may be empty while async plugins populate the next poll.
    if (attempt && hits.size === previousSize) break;
    if (hits.size >= MAX_MEDIA_HITS) break;
  }
  return [...hits.values()];
}
