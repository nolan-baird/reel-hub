import type { ShareBrand } from "./protocol.js";
import { label } from "./upstream.js";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function normalizeHash(raw: string): string | undefined {
  if (/^[a-f0-9]{40}$/i.test(raw)) return raw.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(raw)) return undefined;
  const bytes = Buffer.alloc(20);
  let acc = 0;
  let bits = 0;
  let offset = 0;
  for (const char of raw.toUpperCase()) {
    acc = (acc << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = acc >> bits;
      acc &= (1 << bits) - 1;
    }
  }
  return bytes.toString("hex");
}

export function parseMagnet(raw: string, hexOnly = false): { infoHash: string; displayName: string } | undefined {
  const value = raw.trim();
  if (!/^magnet:\?/i.test(value)) return undefined;
  // Display names often contain unescaped brackets, spaces, or percent signs.
  // Parse the opaque query directly; a dirty label must not invalidate the hash.
  const params = new URLSearchParams(value.slice("magnet:?".length).split("#", 1)[0]);
  for (const xt of params.getAll("xt")) {
    const hash = /^urn:btih:(\w+)$/i.exec(xt)?.[1];
    if (!hash || (hexOnly && hash.length !== 40)) continue;
    const infoHash = normalizeHash(hash);
    if (infoHash) return { infoHash, displayName: params.get("dn") ?? "" };
  }
  return undefined;
}

interface ShareRule {
  brand: ShareBrand;
  hosts: RegExp;
  id: RegExp;
  canonical: string;
  pass: string[];
  fragmentPass?: boolean;
}
const rules: ShareRule[] = [
  { brand: "115", hosts: /^(?:www\.)?(?:115(?:cdn)?|anxia)\.com$/, id: /^[a-z0-9]+$/i, canonical: "https://115.com/s/", pass: ["password"] },
  { brand: "quark", hosts: /^pan\.quark\.cn$/, id: /^[a-z0-9]+$/i, canonical: "https://pan.quark.cn/s/", pass: ["passcode", "pwd"], fragmentPass: true },
  { brand: "uc", hosts: /^drive\.uc\.cn$/, id: /^[a-z0-9]+$/i, canonical: "https://drive.uc.cn/s/", pass: ["passcode", "pwd"], fragmentPass: true },
  { brand: "guangya", hosts: /^(?:www\.)?guangyapan\.com$/, id: /^[a-z0-9_-]+$/i, canonical: "https://guangyapan.com/s/", pass: ["pwd", "code", "password"] },
  { brand: "123", hosts: /^(?:www\.)?123(?:592|684|865|912|pan)\.(?:com|cn)$/, id: /^[a-z0-9_-]+$/i, canonical: "https://www.123pan.com/s/", pass: ["pwd", "password"] },
  { brand: "tianyi", hosts: /^cloud\.189\.cn$/, id: /^[a-z0-9]+$/i, canonical: "https://cloud.189.cn/t/", pass: ["accessCode", "pwd"] },
];

export function parseShare(raw: string): { brand: ShareBrand; id: string; url: string; password?: string } | undefined {
  if (!/^https?:\/\//i.test(raw) || raw.includes("\\")) return undefined;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.port) return undefined;
  const rule = rules.find((rule) => rule.hosts.test(url.hostname));
  if (!rule) return undefined;
  let id: string | undefined;
  if (rule.brand === "tianyi" && url.pathname === "/web/share") {
    const codes = url.searchParams.getAll("code");
    if (codes.length !== 1) return undefined;
    [id] = codes;
  } else {
    id = (rule.brand === "tianyi" ? /^\/t\/([^/]+)\/?$/ : /^\/s\/([^/]+)\/?$/).exec(url.pathname)?.[1];
  }
  if (!id || id.length > 128 || !rule.id.test(id)) return undefined;
  const fromQuery = rule.pass.map((key) => passcode(url.searchParams.get(key) ?? "")).find(Boolean);
  const fromFragment =
    !fromQuery && rule.fragmentPass && url.hash.length > 1
      ? rule.pass.map((key) => passcode(new URLSearchParams(url.hash.slice(1)).get(key) ?? "")).find(Boolean)
      : undefined;
  const password = fromQuery ?? fromFragment;
  return { brand: rule.brand, id, url: rule.canonical + id, ...(password ? { password } : {}) };
}

export function passcode(value: string): string | undefined {
  const clean = value.trim();
  return clean.length && clean.length <= 128 && !/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/u.test(clean) ? clean : undefined;
}

export function intValue(value: unknown): number | undefined {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

export function parseSize(value: unknown): number | undefined {
  const int = intValue(value);
  if (int !== undefined) return int;
  if (typeof value !== "string") return undefined;
  const match = /^([\d]+(?:[.,]\d+)?)\s*([kmgtp]?)(i?b)\b/i.exec(value.trim());
  if (!match) return undefined;
  const base = match[3]?.toLowerCase() === "ib" ? 1024 : 1000;
  const exponent = match[2] ? "kmgtp".indexOf(match[2].toLowerCase()) + 1 : 0;
  return intValue(Math.round(Number(match[1]?.replace(",", ".")) * base ** exponent));
}

export function dateOnly(raw: string): string | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  // Ignore Go zero-time ("0001-01-01T00:00:00Z") and Unix epoch ("1970-01-01T00:00:00Z") sentinels.
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const result = new Date(ms).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(result) ? result : undefined;
}

export function mediaTitle(...values: string[]): string {
  for (const value of values) {
    const title = label(value, 512);
    if (title) return title;
  }
  return "Untitled";
}
