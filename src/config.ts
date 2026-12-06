export interface Config {
  host: string;
  port: number;
  authToken: string;
  pansou?: string;
  torrentio?: string;
  nyaa?: string;
  nyaaAllQueries: boolean;
  xunlei: boolean;
}

function baseUrl(value: string, name: string): string {
  const url = URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(`${name} must be an HTTP(S) base URL without credentials, query or fragment`);
  }
  return url.href.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST?.trim() || "127.0.0.1";
  const port = Number(env.PORT || "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535");
  const pansou = env.PANSOU_UPSTREAM_URL?.trim();
  return {
    host,
    port,
    authToken: env.CONNECTOR_AUTH_TOKEN ?? "",
    pansou: pansou ? baseUrl(pansou, "PANSOU_UPSTREAM_URL") : undefined,
    torrentio: env.ENABLE_IMDB_MAGNET === "0" ? undefined : baseUrl(env.TORRENTIO_BASE_URL?.trim() || "https://torrentio.strem.fun", "TORRENTIO_BASE_URL"),
    nyaa: env.ENABLE_NYAA_MAGNET === "0" ? undefined : baseUrl(env.NYAA_BASE_URL?.trim() || "https://nyaa.si", "NYAA_BASE_URL"),
    nyaaAllQueries: env.ENABLE_NYAA_ALL_QUERIES === "1",
    xunlei: env.ENABLE_XUNLEI_SUBTITLES !== "0",
  };
}
