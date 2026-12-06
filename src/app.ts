import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const KINDS = ['library', 'progress', 'read', 'history', 'bookmark', 'category', 'repository', 'extension'] as const;
const Mutation = z.object({
  id: z.string().min(8).max(64),
  kind: z.enum(KINDS),
  key: z.string().min(1).max(300),
  op: z.enum(['put', 'delete']),
  data: z.record(z.string(), z.unknown()).optional(),
  baseRev: z.number().int().nonnegative().optional(),
}).strict();
const Push = z.object({ mutations: z.array(Mutation).min(1).max(200) }).strict();
const Pull = z.object({ since: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(200) });

const Entry = z.object({
  url: z.string().url().max(500).refine(u => u.startsWith('https://'), 'https only'),
  version: z.string().min(1).max(60),
  size: z.string().max(30).optional(),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  notes: z.array(z.string().max(200)).max(10).optional(),
}).strict();
const Downloads = z.object({ ios: Entry.optional(), android: Entry.optional() }).strict();
export type DownloadsIn = z.infer<typeof Downloads>;
/** Which app's download links: INKU's own (the default, unchanged) or VELORA's. */
export const APPS = ['inku', 'velora'] as const;
export type AppId = typeof APPS[number];
const AppQuery = z.object({ app: z.enum(APPS).default('inku') });
/** What the websites count: a page view, or a click on a download button. Counts only, nothing about the visitor. */
export const EVENTS = ['view', 'download_ios', 'download_android'] as const;
export type EventId = typeof EVENTS[number];
const Track = z.object({ app: z.enum(APPS), event: z.enum(EVENTS) }).strict();
const StatsQuery = z.object({ app: z.enum(APPS).default('velora'), days: z.coerce.number().int().min(1).max(90).default(30) });
export interface EventRow { day: string; event: EventId; count: number }
export interface DayStat { day: string; views: number; downloads: { ios: number; android: number; total: number } }

/** Daily series for the last `days` UTC days, oldest first, a zero day where nothing was counted. */
export function daily(rows: EventRow[], days: number, today = new Date()): DayStat[] {
  const out: DayStat[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10);
    const n = (e: EventId) => rows.filter(r => r.day === day && r.event === e).reduce((a, r) => a + Number(r.count), 0);
    const ios = n('download_ios'), android = n('download_android');
    out.push({ day, views: n('view'), downloads: { ios, android, total: ios + android } });
  }
  return out;
}
const sameKey = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export type MutationIn = z.infer<typeof Mutation>;
export interface SyncRecord { kind: string; key: string; data: unknown; deleted: boolean; rev: number }
export interface Db {
  push(token: string, mutations: MutationIn[]): Promise<{ applied: string[]; duplicate: string[]; conflicts: unknown[]; revs?: Record<string, number> }>;
  pull(token: string, since: number, limit: number): Promise<SyncRecord[]>;
  status(token: string): Promise<{ records: number; rev: number }>;
  deleteUser(id: string): Promise<void>;
  getDownloads(app: AppId): Promise<DownloadsIn>;
  setDownloads(app: AppId, d: DownloadsIn): Promise<void>;
  track(app: AppId, event: EventId): Promise<void>;
  events(app: AppId, days: number): Promise<EventRow[]>;
}
export interface Deps { verify(token: string): Promise<{ id: string; email?: string }>; db: Db; adminIds?: Set<string>; publicConfig?: { supabaseUrl: string; publishableKey: string }; statsKey?: string }
type Authed = Request & { user: { id: string; email?: string }; token: string };

export function createApp({ verify, db, adminIds = new Set(), publicConfig, statsKey }: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  // text/plain is accepted too: a browser's beacon sends the counter's JSON that way, which needs no CORS preflight and survives a page that is navigating away.
  app.use(express.json({ limit: '512kb', type: ['application/json', 'text/plain'] }));

  // Browser clients (website, admin page) send a Bearer token, never cookies, so open CORS is safe; auth is enforced per route.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });

  app.get('/health', (_req, res) => { res.json({ ok: true }); });

  // Public client config for the website admin page. The publishable key is public by design (RLS + this API enforce access); the secret key is never exposed.
  app.get('/v1/public/config', (_req, res) => { if (!publicConfig?.publishableKey) { res.status(404).json({ error: 'not_configured' }); return; } res.setHeader('Cache-Control', 'public, max-age=300'); res.json(publicConfig); });

  // Public: download links the website and apps show (?app=velora for VELORA's). Falls back to {} if nothing is configured yet.
  app.get('/v1/public/downloads', (req, res, next) => {
    const q = AppQuery.safeParse(req.query); if (!q.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    // Another app's answer names the app, so a client can tell it from an API that ignores ?app (INKU's shape is unchanged).
    db.getDownloads(q.data.app).then(d => { res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300'); res.json(q.data.app === 'inku' ? d : { app: q.data.app, ...d }); }).catch(() => { res.setHeader('Cache-Control', 'no-store'); res.json({}); void next; });
  });

  // Public: the websites count a page view or a download click. Counts only; always answers 204 so a
  // visitor's page never waits on, or breaks because of, the counter.
  app.post('/v1/public/track', (req, res) => {
    const p = Track.safeParse(req.body); if (!p.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    db.track(p.data.app, p.data.event).catch(() => undefined).then(() => { res.status(204).end(); });
  });

  // Public: how many page views a site has had since counting began, for the number shown on the site.
  app.get('/v1/public/counts', (req, res) => {
    const q = AppQuery.safeParse(req.query); if (!q.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    db.events(q.data.app, 3650).then(rows => {
      const views = rows.filter(r => r.event === 'view');
      const since = views.map(r => r.day).sort()[0] ?? null;
      res.setHeader('Cache-Control', 'public, max-age=5, stale-while-revalidate=30');
      const clicks = (e: EventId) => rows.filter(r => r.event === e).reduce((a, r) => a + Number(r.count), 0);
      const ios = clicks('download_ios'), android = clicks('download_android');
      res.json({ app: q.data.app, views: views.reduce((a, r) => a + Number(r.count), 0), downloads: { ios, android, total: ios + android }, since });
    }).catch(() => { res.setHeader('Cache-Control', 'no-store'); res.json({ app: q.data.app, views: 0, since: null }); });
  });

  // The counts, for the site's own admin server. Guarded by a shared key (STATS_KEY), never by anything a browser holds.
  app.get('/v1/stats', (req, res, next) => {
    const key = req.header('x-stats-key') ?? '';
    if (!statsKey) { res.status(404).json({ error: 'not_configured' }); return; }
    if (!key || !sameKey(key, statsKey)) { res.status(401).json({ error: 'unauthorized' }); return; }
    const q = StatsQuery.safeParse(req.query); if (!q.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    db.events(q.data.app, q.data.days).then(rows => {
      const series = daily(rows, q.data.days);
      const sum = (f: (d: DayStat) => number) => series.reduce((a, d) => a + f(d), 0);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ app: q.data.app, days: q.data.days, totals: { views: sum(d => d.views), downloads: { ios: sum(d => d.downloads.ios), android: sum(d => d.downloads.android), total: sum(d => d.downloads.total) } }, series });
    }).catch(next);
  });

  // Every /v1 route: validate the Supabase access token; identity comes only from the token.
  app.use('/v1', async (req, res, next) => {
    const h = req.header('authorization') ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!token) { res.status(401).json({ error: 'unauthorized' }); return; }
    try { (req as Authed).user = await verify(token); (req as Authed).token = token; next(); }
    catch { res.status(401).json({ error: 'unauthorized' }); }
  });

  const wrap = (f: (req: Authed, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => { f(req as Authed, res).catch(next); };

  app.get('/v1/me', wrap(async (req, res) => { res.json({ id: req.user.id, email: req.user.email ?? null }); }));
  app.delete('/v1/me', wrap(async (req, res) => { await db.deleteUser(req.user.id); res.status(204).end(); }));   // cascades to all sync rows
  app.post('/v1/sync/push', wrap(async (req, res) => {
    const p = Push.safeParse(req.body); if (!p.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    res.json(await db.push(req.token, p.data.mutations));
  }));
  app.get('/v1/sync/pull', wrap(async (req, res) => {
    const q = Pull.safeParse(req.query); if (!q.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    const records = await db.pull(req.token, q.data.since, q.data.limit);
    res.json({ records, cursor: records.length ? records[records.length - 1].rev : q.data.since, more: records.length === q.data.limit });
  }));
  // Admin (user ids allow-listed server-side via ADMIN_USER_IDS; email is NOT trusted because beta sign-up needs no confirmation).
  app.get('/v1/admin/me', wrap(async (req, res) => { res.json({ id: req.user.id, admin: adminIds.has(req.user.id) }); }));
  app.put('/v1/admin/downloads', wrap(async (req, res) => {
    if (!adminIds.has(req.user.id)) { res.status(403).json({ error: 'forbidden' }); return; }
    const q = AppQuery.safeParse(req.query); if (!q.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    const p = Downloads.safeParse(req.body); if (!p.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    await db.setDownloads(q.data.app, p.data); res.json(p.data);
  }));
  app.get('/v1/sync/status', wrap(async (req, res) => { res.json(await db.status(req.token)); }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {   // never echo internals, tokens or bodies
    const status = (err as { type?: string })?.type === 'entity.too.large' ? 413 : (err as { type?: string })?.type === 'entity.parse.failed' ? 400 : 500;
    res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
  });
  return app;
}
