# Reel Hub

A standalone, self-hosted **Mediary Connector Protocol v1** service. It combines PanSou share links (115, Quark, UC, Guangya, 123 and Tianyi) and magnets, IMDb magnets via Torrentio, anime magnets via Nyaa, and API-key-free Chinese/bilingual subtitles via Xunlei. It does not download media, sign in to drives, or expose upstream subtitle URLs.

## Run with Docker Compose

```sh
docker compose up -d
curl -fsS http://localhost:8787/healthz
curl -fsS http://localhost:8787/manifest.json
```

Add the **base URL** (e.g. `http://127.0.0.1:8787` for a desktop client on the same host, or `http://reel-hub:8787` for a client on the same Docker network) to your Mediary connector settings. If configured, enter its Bearer token there as well. The Compose stack starts PanSou with public plugins and channel defaults; results depend on which upstreams are reachable from your network. Neither the PanSou service nor the connectors require media drive credentials.

For direct use with Node.js 22 or newer:

```sh
npm ci
npm test
npm run build
npm start
```

## Configuration

Copy `.env.example` to `.env` to override defaults.

| Variable | Default | Effect |
| --- | --- | --- |
| `PORT` | `8787` | Listen port (host port under Compose). |
| `CONNECTOR_AUTH_TOKEN` | unset | Optional token; use `Authorization: Bearer <token>` except on `/healthz`. Set a strong token and terminate HTTPS at a reverse proxy if sharing outside your trusted network. |
| `PANSOU_UPSTREAM_URL` | Compose: `http://pansou:80`; standalone: unset | HTTP(S) PanSou base URL. An explicitly empty value disables PanSou in Reel Hub. |
| `ENABLE_IMDB_MAGNET` | `1` | Set to `0` to disable IMDb/Torrentio. Requires an IMDb ID and a season for TV/anime. |
| `TORRENTIO_BASE_URL` | `https://torrentio.strem.fun` | Torrentio-compatible HTTP(S) base URL. |
| `ENABLE_NYAA_MAGNET` | `1` | Set to `0` to disable Nyaa. |
| `ENABLE_NYAA_ALL_QUERIES` | `0` | Set to `1` to use Nyaa for non-anime queries, too. |
| `NYAA_BASE_URL` | `https://nyaa.si` | Nyaa-compatible HTTP(S) base URL. |
| `ENABLE_XUNLEI_SUBTITLES` | `1` | Set to `0` to disable Xunlei subtitles. |

Queries are sent to the applicable upstreams: PanSou/Nyaa and Xunlei receive search keywords; Torrentio receives the IMDb ID and, for episodic media, the season and episode 1. Only use sources and content you are authorized to access.

## Protocol quick reference

- `GET /healthz`: process liveness, no authentication.
- `GET /manifest.json`: advertises enabled capabilities, not live upstream status.
- `POST /search`: `{ "keyword": "Title", "mediaContext": { "tmdbId": 123, "imdbId": "tt1234567", "mediaType": "movie" }, "channels": ["magnet"] }`. Context and channels are optional; omitted channels request all channels. Returns up to 500 deduplicated hits. `ok` includes genuine misses; `degraded` and `fault` indicate partial and total upstream failures, respectively.
- `POST /subtitles/search`: `{ "keyword": "Title", "mediaContext": { "tmdbId": 123, "mediaType": "tv", "season": 1 }, "episode": 2 }`. Context and episode are optional. Returns ranked results with opaque `ref` IDs.
- `POST /subtitles/fetch`: `{ "ref": "…" }` → `{ "filename": "Title.srt", "text": "…" }`. Refs expire after one hour, on restart, or when evicted under load. Retry subtitle search after a `404 ref_not_found`. Keep search and fetch on the same instance.
