import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';

export const KINDS = ['library', 'progress', 'read', 'history', 'bookmark', 'category'] as const;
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

export type MutationIn = z.infer<typeof Mutation>;
export interface SyncRecord { kind: string; key: string; data: unknown; deleted: boolean; rev: number }
export interface Db {
  push(token: string, mutations: MutationIn[]): Promise<{ applied: string[]; duplicate: string[]; conflicts: unknown[]; revs?: Record<string, number> }>;
  pull(token: string, since: number, limit: number): Promise<SyncRecord[]>;
  status(token: string): Promise<{ records: number; rev: number }>;
  deleteUser(id: string): Promise<void>;
}
export interface Deps { verify(token: string): Promise<{ id: string; email?: string }>; db: Db }
type Authed = Request & { user: { id: string; email?: string }; token: string };

export function createApp({ verify, db }: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '512kb' }));

  app.get('/health', (_req, res) => { res.json({ ok: true }); });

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
  app.get('/v1/sync/status', wrap(async (req, res) => { res.json(await db.status(req.token)); }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {   // never echo internals, tokens or bodies
    const status = (err as { type?: string })?.type === 'entity.too.large' ? 413 : (err as { type?: string })?.type === 'entity.parse.failed' ? 400 : 500;
    res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
  });
  return app;
}
