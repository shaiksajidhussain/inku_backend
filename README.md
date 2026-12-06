# inku-api (Cloud Lite)
Optional account + sync for INKU. Express + TypeScript on Vercel, Supabase Auth + Postgres (RLS). Local-first clients; this only stores what they push.

**Auth** is Supabase Auth (signup, verify, login, reset, refresh are done by the client against Supabase). Every `/v1` call sends `Authorization: Bearer <access token>`; user id = token `sub`.

| Method | Path | |
|---|---|---|
| GET | /health | public |
| GET | /v1/me | `{id,email}` |
| DELETE | /v1/me | deletes auth user; sync rows cascade |
| POST | /v1/sync/push | `{mutations:[{id,kind,key,op:'put'\|'delete',data?,baseRev?}]}` (≤200) → `{applied,duplicate,conflicts}` |
| GET | /v1/sync/pull?since=<rev>&limit=<≤500> | `{records:[{kind,key,data,deleted,rev}],cursor,more}` |
| GET | /v1/sync/status | `{records,rev}` |

| GET | /v1/public/downloads[?app=inku\|velora] | public: `{ios?,android?}` each `{url(https),version,size?,sha256?,notes?}`; `app` defaults to `inku` |
| POST | /v1/public/track | public: `{app:'inku'\|'velora', event:'view'\|'download_ios'\|'download_android'}` → 204. Daily counts only; nothing about the visitor is stored |
| GET | /v1/public/counts[?app=velora] | public: `{app, views, downloads:{ios,android,total}, since}` page views and download clicks since counting began |
| GET | /v1/stats[?app=velora&days=30] | header `x-stats-key` = `STATS_KEY` env (for a site's own admin server, never a browser): `{totals, series:[{day,views,downloads}]}` |
| GET | /v1/admin/me | `{id,admin}` |
| PUT | /v1/admin/downloads[?app=inku\|velora] | admin only (`ADMIN_USER_IDS` env, comma-separated user ids); body as above |

`kind`: library, progress, read, history, bookmark, category. `key` is a stable client id (e.g. `sourceId|mangaId`, `mangaId|chapterKey`). Mutation `id` is idempotent; a stale `baseRev` returns the server record under `conflicts` (client resolves, resends with a new id). Deletes are tombstones.

**Visitor counts setup:** run `supabase/migrations/004_site_events.sql`; set `STATS_KEY` (a long random string) in Vercel env here and on the website that reads it.

**Setup:** copy `.env.example` → `.env`, fill `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY` (server only). Run `supabase/migrations/001_cloud_lite.sql` in the Supabase SQL editor. `npm test` (mocked, no network), `npm run dev`.

**Downloads/admin setup:** run `supabase/migrations/002_app_config.sql`; set `ADMIN_USER_IDS` (your account's id, shown on the website /admin page after you sign in) in Vercel env.
