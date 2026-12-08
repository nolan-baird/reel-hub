import { z } from "zod";

export const SHARE_BRANDS = ["115", "quark", "uc", "guangya", "123", "tianyi"] as const;
export const CHANNELS = [...SHARE_BRANDS, "magnet"] as const;
const channelSchema = z.enum(CHANNELS);
export const imdbIdPattern = /^tt[0-9]{7,12}$/;
const positiveInt = z.number().int().positive();
const nonnegativeInt = z.number().int().nonnegative();
const keyword = z.string().trim().min(1).max(256);
const mediaContext = z.strictObject({
  tmdbId: positiveInt,
  imdbId: z.string().regex(imdbIdPattern).optional(),
  mediaType: z.enum(["movie", "tv", "anime"]),
  season: nonnegativeInt.optional(),
  year: positiveInt.optional(),
});
const searchFields = { keyword, mediaContext: mediaContext.optional() };
export const mediaRequest = z.strictObject({ ...searchFields, channels: z.array(channelSchema).optional() });
export const subtitleRequest = z.strictObject({ ...searchFields, episode: positiveInt.optional() });
const ref = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const fetchRequest = z.strictObject({ ref });

export const manifestSchema = z.strictObject({
  protocol: z.literal("mediary-connector"),
  protocolVersion: z.literal(1),
  id: z.literal("reel-hub"),
  name: z.literal("Reel Hub"),
  version: z.literal("1.0.0"),
  capabilities: z.strictObject({ media: z.array(channelSchema), subtitles: z.enum(["none", "text-v1"]) }),
});
const faultCode = z.enum(["upstream", "timeout", "rate_limited", "auth", "protocol", "unsupported_context"]);
const hitFields = {
  title: z.string().min(1).max(512),
  sizeBytes: nonnegativeInt.optional(),
  postedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
};
const shareHit = z.strictObject({
  kind: z.literal("share"),
  brand: z.enum(SHARE_BRANDS),
  url: z.url({ protocol: /^https$/ }).max(512),
  password: z.string().min(1).max(128).optional(),
  ...hitFields,
});
const magnetHit = z.strictObject({
  kind: z.literal("magnet"),
  infoHash: z.string().regex(/^[0-9a-f]{40}$/),
  seeders: nonnegativeInt.optional(),
  ...hitFields,
});
export const mediaHit = z.discriminatedUnion("kind", [shareHit, magnetHit]);
export const subtitleHit = z.strictObject({
  ref,
  title: z.string().min(1).max(200),
  lang: z.string().min(1).max(80),
  releaseSite: z.string().min(1).max(128).optional(),
  voteScore: z.number().optional(),
});
function searchResponse<T extends z.ZodType>(hit: T, cap: number) {
  const results = z.array(hit).max(cap);
  return z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("ok"), results }),
    z.strictObject({ status: z.literal("degraded"), results, reason: faultCode }),
    z.strictObject({ status: z.literal("fault"), results: z.tuple([]), reason: faultCode }),
  ]);
}
export const MAX_MEDIA_HITS = 500;
export const MAX_SUBTITLE_HITS = 30;
export const SUBTITLE_BYTES = 4 * 1024 * 1024;
export const mediaResponse = searchResponse(mediaHit, MAX_MEDIA_HITS);
export const subtitleResponse = searchResponse(subtitleHit, MAX_SUBTITLE_HITS);
export const fetchResponse = z.strictObject({
  filename: z.string().max(180).regex(/^[^./\\\u0000-\u001f\u007f][^/\\\u0000-\u001f\u007f]*\.(?:srt|ass|ssa|vtt)$/),
  text: z.string().min(1).refine((text) => Buffer.byteLength(text, "utf8") <= SUBTITLE_BYTES),
});

export type Channel = z.infer<typeof channelSchema>;
export type ShareBrand = (typeof SHARE_BRANDS)[number];
export type FaultCode = z.infer<typeof faultCode>;
export type MediaQuery = z.infer<typeof mediaRequest>;
export type SubtitleQuery = z.infer<typeof subtitleRequest>;
export type MediaHit = z.infer<typeof mediaHit>;
export type MagnetHit = z.infer<typeof magnetHit>;
export type ShareHit = z.infer<typeof shareHit>;
export type SubtitleHit = z.infer<typeof subtitleHit>;
export type MediaResponse = z.infer<typeof mediaResponse>;
export type SubtitleResponse = z.infer<typeof subtitleResponse>;
