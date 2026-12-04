import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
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

export type MutationIn = z.infer<typeof Mutation>;
export interface SyncRecord { kind: string; key: string; data: unknown; deleted: boolean; rev: number }
export interface Db {
  push(token: string, mutations: MutationIn[]): Promise<{ applied: string[]; duplicate: string[]; conflicts: unknown[]; revs?: Record<string, number> }>;
  pull(token: string, since: number, limit: number): Promise<SyncRecord[]>;
  status(token: string): Promise<{ records: number; rev: number }>;
  deleteUser(id: string): Promise<void>;
  getDownloads(app: AppId): Promise<DownloadsIn>;
  setDownloads(app: AppId, d: DownloadsIn): Promise<void>;
}
export interface Deps { verify(token: string): Promise<{ id: string; email?: string }>; db: Db; adminIds?: Set<string>; publicConfig?: { supabaseUrl: string; publishableKey: string } }
type Authed = Request & { user: { id: string; email?: string }; token: string };

export function createApp({ verify, db, adminIds = new Set(), publicConfig }: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '512kb' }));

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
