import { randomBytes } from "node:crypto";
import { SUBTITLE_BYTES } from "../protocol.js";
import type { SubtitleHit, SubtitleQuery } from "../protocol.js";
import { decodeSubtitle, validateSubtitle } from "../subtitle-text.js";
import { classifyFault, label, record, str, UpstreamFault, upstreamBytes, upstreamDeadline, upstreamJson, warnUpstream } from "../upstream.js";
import type { Fetch } from "../upstream.js";

const ORACLE = "https://api-shoulei-ssl.xunlei.com/oracle/subtitle";
const TRUSTED_CDN_SUFFIXES = [".geilijiasu.com", ".sandai.net", ".xunlei.com"];
const TEXT_EXT = /\.(srt|ass|ssa|vtt)$/i;
const MAX_RESULTS = 15;
const TTL_MS = 60 * 60_000;
const MAX_REFS = 4096;

type Route = { url: string; filename: string };
type Row = { route: Route; rank: number; rawTitle: string; hit: Omit<SubtitleHit, "ref"> };

export function sanitizeSubtitleUrl(raw: string): URL | undefined {
  const value = raw.trim();
  if (!/^https:\/\//i.test(value) || value.length > 512 || /[\s\p{Cc}\\#]|\.\.|%2e/iu.test(value)) return undefined;
  const url = URL.parse(value);
  if (!url || url.href.length > 512 || url.username || url.password || url.port || !TEXT_EXT.test(url.pathname)) return undefined;
  if (!TRUSTED_CDN_SUFFIXES.some((suffix) => url.hostname.length > suffix.length && url.hostname.endsWith(suffix))) return undefined;
  return url;
}

function filenameFor(rawName: string, url: URL, ext: string): string {
  const fallback = url.pathname.split("/").at(-1) ?? "";
  const value = label(rawName || fallback, 512).replace(/[\\/<>:"|?*]/g, " ").replace(/\s+/g, " ").trim();
  const stem = value.replace(TEXT_EXT, "").replace(/^[. ]+|[. ]+$/g, "");
  const safe = !stem || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? "xunlei-subtitle" : stem;
  return `${safe.slice(0, 174).toWellFormed()}.${ext}`;
}

function language(languages: unknown, simple: string, raw: string): string {
  const tags = Array.isArray(languages) ? languages.map(str).map((tag) => tag.trim()).filter((tag) => tag && tag !== "默认") : [];
  const merged = `${tags.join(" ")} ${simple} ${raw}`;
  const bilingual = /双语|雙語|中英|简英|簡英|繁英|chs[.&_-]?eng|cht[.&_-]?eng/i.test(merged);
  const simplified = /简体|簡體|简中|簡中|简英|簡英|chs|\bgb\b|\bsc\b/i.test(merged);
  const traditional = /繁体|繁體|繁中|繁英|cht|big5|\btc\b/i.test(merged);
  if (bilingual && simplified) return "简英双语";
  if (bilingual && traditional) return "繁英双语";
  if (bilingual) return "中英双语";
  if (simplified && traditional) return "简繁中文";
  if (simplified) return "简体中文";
  if (traditional) return "繁体中文";
  return label(tags.join(" "), 80) || "中文字幕";
}

export class SubtitleRefs {
  private readonly refs = new Map<string, Route & { expiresAt: number }>();
  constructor(private readonly now = Date.now) {}

  add(route: Route): string {
    const now = this.now();
    for (const [key, entry] of this.refs) {
      if (entry.expiresAt > now && this.refs.size < MAX_REFS) break;
      this.refs.delete(key);
    }
    let ref: string;
    do { ref = randomBytes(18).toString("base64url"); } while (this.refs.has(ref));
    this.refs.set(ref, { ...route, expiresAt: now + TTL_MS });
    return ref;
  }

  get(ref: string): Route | undefined {
    const entry = this.refs.get(ref);
    if (entry && entry.expiresAt > this.now()) return entry;
    this.refs.delete(ref);
    return undefined;
  }
}

async function queryOnce(keyword: string, fetcher: Fetch, signal: AbortSignal): Promise<Row[]> {
  const url = new URL(ORACLE);
  url.search = new URLSearchParams({ gcid: "", cid: "", name: keyword }).toString();
  const payload = await upstreamJson(fetcher, url, { headers: { Accept: "application/json" }, signal }, 512 * 1024);
  if (!record(payload) || typeof payload.code !== "number") throw new UpstreamFault("protocol");
  if (payload.code !== 0) throw new UpstreamFault(payload.code === 429 ? "rate_limited" : "upstream");
  if (!Array.isArray(payload.data)) throw new UpstreamFault("protocol");
  const rows: Row[] = [];
  for (const raw of payload.data) {
    if (!record(raw)) continue;
    const safeUrl = sanitizeSubtitleUrl(str(raw.url));
    const ext = safeUrl && TEXT_EXT.exec(safeUrl.pathname)?.[1]?.toLowerCase();
    if (!safeUrl || !ext) continue;
    const name = str(raw.name).trim();
    const simple = str(raw.simple_name).trim();
    const filename = filenameFor(name || simple, safeUrl, ext);
    const title = label(simple && name && !name.includes(simple) ? `${simple} · ${name}` : name || simple, 200) || filename;
    const lang = language(raw.languages, simple, name);
    const voteScore = typeof raw.score === "number" && Number.isFinite(raw.score) && raw.score > 0 ? raw.score : undefined;
    const scriptBonus = /双语/.test(lang) ? 40 : /简体/.test(lang) ? 30 : /繁体|中文/.test(lang) ? 20 : 0;
    const rank = (voteScore ?? 0) + scriptBonus + (ext === "ass" ? 6 : ext === "srt" ? 4 : 0) - (/HDTS|CAM|TS\b/i.test(title) ? 25 : 0);
    rows.push({ route: { url: safeUrl.href, filename }, rank, rawTitle: `${simple} ${name}`, hit: { title, lang, voteScore, releaseSite: label(`迅雷字幕${str(raw.extra_name)}`, 128) } });
  }
  return rows;
}

export async function searchSubtitles(query: SubtitleQuery, refs: SubtitleRefs, fetcher: Fetch, disconnected: AbortSignal): Promise<SubtitleHit[]> {
  const { keyword, mediaContext: context, episode } = query;
  const season = context?.mediaType !== "movie" ? context?.season : undefined;
  const episodic = season !== undefined && season > 0;
  const tagged = /S\d{1,2}E\d{1,3}/i.test(keyword);
  const primary = episodic && !tagged ? `${keyword} S${String(season).padStart(2, "0")}E${String(episode ?? 1).padStart(2, "0")}` : keyword;
  const matchesEpisode = (row: Row) => {
    if (!episodic) return true;
    const epTag = /S(\d{1,2})E(\d{1,3})/i.exec(row.rawTitle);
    if (epTag) {
      if (Number(epTag[1]) !== season) return false;
      return episode === undefined || Number(epTag[2]) === episode;
    }
    const seasonOnlyTag = /(?:^|[^a-z0-9])S(\d{1,2})(?!\d)/i.exec(row.rawTitle);
    return !seasonOnlyTag || Number(seasonOnlyTag[1]) === season;
  };
  let rows = (await queryOnce(primary, fetcher, upstreamDeadline(disconnected))).filter(matchesEpisode);
  if (primary !== keyword && (episode === undefined || rows.length === 0)) {
    rows.sort((a, b) => b.rank - a.rank);
    try {
      const fallback = (await queryOnce(keyword, fetcher, upstreamDeadline(disconnected))).filter(matchesEpisode);
      rows = [...rows.slice(0, Math.ceil(MAX_RESULTS / 2)), ...fallback, ...rows.slice(Math.ceil(MAX_RESULTS / 2))];
    } catch (error) {
      disconnected.throwIfAborted();
      if (rows.length === 0) throw error;
      warnUpstream("xunlei", "degraded", classifyFault(error));
    }
  }
  rows.sort((a, b) => b.rank - a.rank);
  const hits: SubtitleHit[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.route.url)) continue;
    seen.add(row.route.url);
    hits.push({ ...row.hit, ref: refs.add(row.route) });
    if (hits.length >= MAX_RESULTS) break;
  }
  return hits;
}

export async function fetchSubtitle(route: Route, fetcher: Fetch, signal: AbortSignal): Promise<{ filename: string; text: string }> {
  const safeUrl = sanitizeSubtitleUrl(route.url);
  if (!safeUrl) throw new UpstreamFault("protocol");
  const bytes = await upstreamBytes(fetcher, safeUrl, { signal }, SUBTITLE_BYTES);
  const text = decodeSubtitle(bytes);
  validateSubtitle(route.filename, text);
  return { filename: route.filename, text };
}
