import { SUBTITLE_BYTES } from "./protocol.js";
import { UpstreamFault } from "./upstream.js";

function bomlessUtf16(bytes: Uint8Array): string | undefined {
  const pairs = Math.floor(Math.min(bytes.length, 2048) / 2);
  if (pairs < 8 || bytes.length % 2) return undefined;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) even++;
    if (bytes[i + 1] === 0) odd++;
  }
  if (odd / pairs >= 0.2 && even / pairs < 0.05) return "utf-16le";
  if (even / pairs >= 0.2 && odd / pairs < 0.05) return "utf-16be";
  return undefined;
}

function decode(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function decodeSubtitle(bytes: Uint8Array): string {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be"
      : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8" : undefined;
  const utf16 = bom ? undefined : bomlessUtf16(bytes);
  // A BOM declares the encoding; only the BOM-less heuristic can fall back.
  const text = bom ? decode(bytes, bom) : (utf16 ? decode(bytes, utf16) : undefined) ?? decode(bytes, "utf-8") ?? decode(bytes, "gb18030");
  if (text === undefined) throw new UpstreamFault("protocol");
  return text.replace(/^\uFEFF+/, "").replace(/\0/g, "").replace(/\r\n?/g, "\n");
}

const srtCue = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}[ \t]+-->[ \t]+\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:[ \t]|$)/;
const vttCue = /^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}(?:[ \t]|$)/;

function hasCue(text: string, pattern: RegExp): boolean {
  const lines = text.split("\n");
  return lines.some((line, index) => line.length <= 512 && pattern.test(line.trim()) && Boolean(lines[index + 1]?.trim()));
}

export function validateSubtitle(filename: string, text: string): void {
  if (Buffer.byteLength(text, "utf8") > SUBTITLE_BYTES || /^\s*</.test(text) || /[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) {
    throw new UpstreamFault("protocol");
  }
  let valid = false;
  if (filename.endsWith(".srt")) valid = hasCue(text, srtCue);
  else if (filename.endsWith(".vtt")) valid = /^WEBVTT(?:[ \t][^\n]*)?\n/.test(text) && hasCue(text, vttCue);
  else if (filename.endsWith(".ass") || filename.endsWith(".ssa")) {
    let inEvents = false;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) inEvents = /^\[Events\]$/i.test(trimmed);
      if (inEvents && /^Dialogue:\s*\S/i.test(trimmed)) { valid = true; break; }
    }
  }
  if (!valid) throw new UpstreamFault("protocol");
}
