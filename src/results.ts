import type { MediaHit } from "./protocol.js";

export function hitKey(hit: MediaHit): string {
  return hit.kind === "magnet" ? hit.infoHash : `${hit.brand}:${hit.url.slice(hit.url.lastIndexOf("/") + 1)}`;
}

function isFallbackShareTitle(title: string, url: string): boolean {
  const shareId = url.slice(url.lastIndexOf("/") + 1);
  return !title || title === "Untitled" || title === shareId;
}

export function mergeHit(old: MediaHit | undefined, hit: MediaHit): MediaHit {
  if (!old) return hit;
  if (old.kind === "share" && hit.kind === "share") {
    const bestTitle = !isFallbackShareTitle(old.title, old.url) ? old.title : hit.title;
    if (hit.password && !old.password) {
      return { ...hit, title: bestTitle, sizeBytes: hit.sizeBytes ?? old.sizeBytes, postedAt: hit.postedAt ?? old.postedAt };
    }
    return { ...old, title: bestTitle, sizeBytes: old.sizeBytes ?? hit.sizeBytes, postedAt: old.postedAt ?? hit.postedAt };
  }
  if (old.kind === "magnet" && hit.kind === "magnet") {
    const better = (hit.seeders ?? -1) > (old.seeders ?? -1)
      || (hit.seeders === old.seeders && (hit.sizeBytes ?? -1) > (old.sizeBytes ?? -1));
    const [preferred, other] = better ? [hit, old] : [old, hit];
    return { ...preferred, seeders: preferred.seeders ?? other.seeders, sizeBytes: preferred.sizeBytes ?? other.sizeBytes, postedAt: preferred.postedAt ?? other.postedAt };
  }
  return old;
}

export function deduplicate(hits: MediaHit[]): MediaHit[] {
  const unique = new Map<string, MediaHit>();
  for (const hit of hits) {
    const key = hitKey(hit);
    unique.set(key, mergeHit(unique.get(key), hit));
  }
  return [...unique.values()].slice(0, 500);
}
