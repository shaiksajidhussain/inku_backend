import { createClient } from '@supabase/supabase-js';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AppId, Db, Deps } from './app.js';

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`Missing env ${k}`); return v; };
const asUser = (token: string) => createClient(need('SUPABASE_URL'), need('SUPABASE_PUBLISHABLE_KEY'), {
  global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });   // RLS stays enforced
/** INKU keeps its original row; VELORA's links live beside it. */
const configKey = (app: AppId) => (app === 'inku' ? 'downloads' : `${app}.downloads`);
const adminClient = () => createClient(need('SUPABASE_URL'), need('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
const fail = (e: { message?: string } | null) => { if (e) throw new Error('db_error'); };

export function realDeps(): Deps {
  const jwks = createRemoteJWKSet(new URL(process.env.SUPABASE_JWKS_URL || `${need('SUPABASE_URL')}/auth/v1/.well-known/jwks.json`));
  const db: Db = {
    async push(token, mutations) { const { data, error } = await asUser(token).rpc('sync_push', { mutations }); fail(error); return data; },
    async pull(token, since, limit) {
      const { data, error } = await asUser(token).from('sync_records').select('kind,key,data,deleted,rev').gt('rev', since).order('rev').limit(limit); fail(error);
      return (data ?? []) as never;
    },
    async status(token) {
      const c = asUser(token);
      const [n, r] = await Promise.all([c.from('sync_records').select('*', { count: 'exact', head: true }), c.from('sync_records').select('rev').order('rev', { ascending: false }).limit(1)]);
      fail(n.error); fail(r.error);
      return { records: n.count ?? 0, rev: (r.data?.[0] as { rev: number } | undefined)?.rev ?? 0 };
    },
    async getDownloads(app) {
      const { data, error } = await adminClient().from('app_config').select('value').eq('key', configKey(app)).maybeSingle(); fail(error);
      return (data?.value ?? {}) as never;
    },
    async setDownloads(app, d) {
      const { error } = await adminClient().from('app_config').upsert({ key: configKey(app), value: d, updated_at: new Date().toISOString() }); fail(error);
    },
    async track(app, event) {
      const { error } = await adminClient().rpc('track_event', { p_app: app, p_event: event }); fail(error);
    },
    async events(app, days) {
      const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      const { data, error } = await adminClient().from('site_events_daily').select('day,event,count').eq('app', app).gte('day', since); fail(error);
      return (data ?? []) as never;
    },
    async deleteUser(id) {   // the only privileged call; secret key never leaves the server
      const admin = createClient(need('SUPABASE_URL'), need('SUPABASE_SECRET_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
      const { error } = await admin.auth.admin.deleteUser(id); fail(error);
    },
  };
  return {
    db,
    publicConfig: { supabaseUrl: need('SUPABASE_URL'), publishableKey: need('SUPABASE_PUBLISHABLE_KEY') },
    statsKey: process.env.STATS_KEY || undefined,
    adminIds: new Set((process.env.ADMIN_USER_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean)),
    async verify(token) {
      const { payload } = await jwtVerify(token, jwks, { issuer: `${need('SUPABASE_URL')}/auth/v1`, audience: 'authenticated' });
      if (!payload.sub) throw new Error('no_sub');
      return { id: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined };
    },
  };
}
