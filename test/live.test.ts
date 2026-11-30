// LIVE tests against the real Supabase project (needs .env + the migration applied). Creates two throwaway confirmed users via the admin API,
// exercises the real Express app + real Postgres/RLS/sync_push, and deletes everything it created. Run: npm run test:live
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import { createApp } from '../src/app.js';
import { realDeps } from '../src/supabase.js';

try { process.loadEnvFile('.env'); } catch { /* env may come from the shell */ }
const url = process.env.SUPABASE_URL, pub = process.env.SUPABASE_PUBLISHABLE_KEY, sec = process.env.SUPABASE_SECRET_KEY;
const live = !!(url && pub && sec);
const opts = { auth: { persistSession: false, autoRefreshToken: false } };

test('LIVE Supabase', { skip: live ? false : 'set SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY / SUPABASE_SECRET_KEY in .env' }, async t => {
  const admin = createClient(url!, sec!, opts);
  const srv = createApp(realDeps()).listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const made: string[] = [];
  const mk = async (n: string) => {
    const email = `inku-live-${n}-${randomUUID().slice(0, 8)}@example.com`, password = randomUUID();
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true }); assert.ifError(error);
    made.push(data.user!.id);
    const c = createClient(url!, pub!, opts); const s = await c.auth.signInWithPassword({ email, password }); assert.ifError(s.error);
    return { id: data.user!.id, token: s.data.session!.access_token, client: c };
  };
  const api = async (u: { token: string }, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${u.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: r.status === 204 ? null : await r.json() as any };
  };
  const put = (kind: string, key: string, data: object, extra: object = {}) => ({ id: randomUUID().replace(/-/g, ''), kind, key, op: 'put', data, ...extra });
  try {
    const a = await mk('a'), b = await mk('b');

    await t.test('token → /v1/me, identity from token', async () => { assert.equal((await api(a, 'GET', '/v1/me')).body.id, a.id); });

    await t.test('exact page, completed chapter, bookmark round trip', async () => {
      const ms = [put('library', 'src/m1', { favourite: true }), put('read', 'src/m1‖c4', { completed: true, page: 11 }), put('progress', 'src/m1', { page: 17, offset: 0.42 }), put('bookmark', 'bm-1', { note: 'n', page: 17 })];
      const r = await api(a, 'POST', '/v1/sync/push', { mutations: ms }); assert.equal(r.status, 200); assert.equal(r.body.applied.length, 4);
      const p = (await api(a, 'GET', '/v1/sync/pull')).body.records; assert.equal(p.length, 4);
      assert.deepEqual(p.find((x: any) => x.kind === 'progress').data, { page: 17, offset: 0.42 });
    });

    await t.test('cross-account isolation (API and direct PostgREST)', async () => {
      assert.equal((await api(b, 'GET', '/v1/sync/pull')).body.records.length, 0);
      const direct = await b.client.from('sync_records').select('*'); assert.equal(direct.data?.length ?? 0, 0);
      const forge = await b.client.from('sync_records').insert({ user_id: a.id, kind: 'library', key: 'x', rev: 1 }); assert.ok(forge.error, 'direct insert must be refused');
      const forgeOwn = await b.client.from('sync_records').insert({ user_id: b.id, kind: 'library', key: 'x', rev: 999999 }); assert.ok(forgeOwn.error, 'clients cannot write rows directly (no forged revisions)');
      const anon = await createClient(url!, pub!, opts).rpc('sync_push', { mutations: [] }); assert.ok(anon.error, 'anon cannot call sync_push');
    });

    await t.test('duplicate mutation ids are idempotent', async () => {
      const m = put('library', 'dup', { v: 1 }); await api(a, 'POST', '/v1/sync/push', { mutations: [m] });
      const again = await api(a, 'POST', '/v1/sync/push', { mutations: [m] }); assert.deepEqual(again.body.duplicate, [m.id]); assert.equal(again.body.applied.length, 0);
    });

    await t.test('stale baseRev conflicts instead of overwriting', async () => {
      const r1 = await api(a, 'POST', '/v1/sync/push', { mutations: [put('library', 'stale', { v: 1 })] }); const rev1 = Object.values(r1.body.revs)[0] as number;
      await api(a, 'POST', '/v1/sync/push', { mutations: [put('library', 'stale', { v: 2 }, { baseRev: rev1 })] });
      const c = await api(a, 'POST', '/v1/sync/push', { mutations: [put('library', 'stale', { v: 3 }, { baseRev: rev1 })] });
      assert.equal(c.body.conflicts.length, 1); assert.deepEqual(c.body.conflicts[0].data, { v: 2 });
    });

    await t.test('concurrent pushes: unique, strictly increasing revisions; pull never skips', async () => {
      const batches = Array.from({ length: 8 }, (_, i) => api(a, 'POST', '/v1/sync/push', { mutations: Array.from({ length: 10 }, (_, j) => put('history', `c-${i}-${j}`, { i, j })) }));
      const rs = await Promise.all(batches); rs.forEach(r => assert.equal(r.status, 200));
      const revs = rs.flatMap(r => Object.values(r.body.revs) as number[]); assert.equal(new Set(revs).size, 80, 'every applied mutation got its own revision');
      let since = 0, seen = 0, last = 0;
      for (;;) { const p = (await api(a, 'GET', `/v1/sync/pull?since=${since}&limit=50`)).body; for (const r of p.records) { assert.ok(r.rev > last); last = r.rev; if (r.kind === 'history') seen++; } since = p.cursor; if (!p.more) break; }
      assert.equal(seen, 80, 'pagination returns every record exactly once');
    });

    await t.test('concurrent updates to the same record serialise (last committed wins, no error)', async () => {
      const rs = await Promise.all([1, 2, 3, 4, 5].map(v => api(a, 'POST', '/v1/sync/push', { mutations: [put('library', 'hot', { v })] })));
      rs.forEach(r => assert.equal(r.status, 200));
      const rec = (await api(a, 'GET', '/v1/sync/pull?since=0&limit=500')).body.records.filter((x: any) => x.key === 'hot'); assert.equal(rec.length, 1);
    });

    await t.test('deletion propagates as a tombstone', async () => {
      await api(a, 'POST', '/v1/sync/push', { mutations: [put('library', 'gone', { v: 1 })] });
      const before = (await api(a, 'GET', '/v1/sync/status')).body.rev;
      await api(a, 'POST', '/v1/sync/push', { mutations: [{ id: randomUUID().replace(/-/g, ''), kind: 'library', key: 'gone', op: 'delete' }] });
      const p = (await api(a, 'GET', `/v1/sync/pull?since=${before}`)).body.records; assert.equal(p.length, 1); assert.equal(p[0].deleted, true);
    });

    await t.test('account deletion removes the auth user and all rows', async () => {
      assert.equal((await api(b, 'POST', '/v1/sync/push', { mutations: [put('library', 'bk', { v: 1 })] })).status, 200);
      assert.equal((await api(b, 'DELETE', '/v1/me')).status, 204);
      const rows = await admin.from('sync_records').select('user_id').eq('user_id', b.id); assert.equal(rows.data?.length ?? 0, 0);
      const u = await admin.auth.admin.getUserById(b.id); assert.ok(u.error || !u.data.user, 'auth user is gone');
      made.splice(made.indexOf(b.id), 1);
    });
  } finally {
    for (const id of made) await admin.auth.admin.deleteUser(id);
    srv.close();
  }
});
