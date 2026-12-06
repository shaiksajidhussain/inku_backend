// MOCKED tests: real HTTP layer + real JWT verification (local keypair), in-memory Db that mirrors sync_push semantics.
// They do NOT exercise Postgres/RLS/the SQL function: that needs the live-Supabase check after the migration is approved.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { SignJWT, generateKeyPair, createLocalJWKSet, exportJWK, jwtVerify } from 'jose';
import { createApp, daily, type Db, type EventRow, type SyncRecord } from '../src/app.js';

const { publicKey, privateKey } = await generateKeyPair('ES256');
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'k1' }] });
const sign = (sub: string, o: { aud?: string; exp?: string } = {}) =>
  new SignJWT({ email: `${sub}@t.dev` }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject(sub).setIssuer('https://x.supabase.co/auth/v1').setAudience(o.aud ?? 'authenticated').setExpirationTime(o.exp ?? '5m').sign(privateKey);

type Row = SyncRecord & { uid: string };
function fakeDb() {
  const rows: Row[] = [], seen = new Set<string>(); let rev = 0; const downloads: Record<string, any> = {}; const counts: EventRow[] = [];
  const uid = (t: string) => t.split('|')[0];
  const db: Db = {
    async push(t, ms) {
      const u = uid(t), applied: string[] = [], duplicate: string[] = [], conflicts: unknown[] = [], revs: Record<string, number> = {};
      for (const m of ms) {
        if (seen.has(`${u}/${m.id}`)) { duplicate.push(m.id); continue; } seen.add(`${u}/${m.id}`);
        const cur = rows.find(r => r.uid === u && r.kind === m.kind && r.key === m.key);
        if (cur && m.baseRev !== undefined && m.baseRev < cur.rev) { conflicts.push({ id: m.id, ...cur }); continue; }
        const next = { uid: u, kind: m.kind, key: m.key, data: m.op === 'delete' ? {} : m.data ?? {}, deleted: m.op === 'delete', rev: ++rev };
        if (cur) Object.assign(cur, next); else rows.push(next);
        applied.push(m.id); revs[m.id] = rev;
      }
      return { applied, duplicate, conflicts, revs };
    },
    async pull(t, since, limit) { return rows.filter(r => r.uid === uid(t) && r.rev > since).sort((a, b) => a.rev - b.rev).slice(0, limit).map(({ uid: _u, ...r }) => r); },
    async status(t) { const mine = rows.filter(r => r.uid === uid(t)); return { records: mine.length, rev: Math.max(0, ...mine.map(r => r.rev)) }; },
    async getDownloads(app) { return downloads[app] ?? {}; },
    async setDownloads(app, d) { downloads[app] = d; },
    async track(app, event) {
      const day = new Date().toISOString().slice(0, 10), key = `${app}`;
      const cur = counts.find(r => r.day === day && r.event === event && (r as any).app === key);
      if (cur) cur.count++; else counts.push({ day, event, count: 1, app: key } as EventRow);
    },
    async events(app, _days) { return counts.filter(r => (r as any).app === app); },
    async deleteUser(id) { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].uid === id) rows.splice(i, 1); },
  };
  return db;
}

async function boot() {
  const db = fakeDb();
  // Token the fake db sees = "<userId>|<jwt>" so it can scope rows; the app itself only ever trusts the verified JWT `sub`.
  const app = createApp({
    db: { ...db, push: (t, m) => db.push(t, m), },
    statsKey: 'test-stats-key', adminIds: new Set(['boss']), publicConfig: { supabaseUrl: 'https://x.supabase.co', publishableKey: 'sb_publishable_test' },
    verify: async tok => { const { payload } = await jwtVerify(tok.split('|').pop()!, jwks, { issuer: 'https://x.supabase.co/auth/v1', audience: 'authenticated' }); return { id: payload.sub!, email: payload.email as string }; },
  });
  const srv = app.listen(0); const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, user?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (user) headers.authorization = `Bearer ${user}|${await sign(user)}`;
    const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: r.status === 204 ? null : await r.json() as any };
  };
  return { call, base, close: () => srv.close() };
}
const put = (id: string, key: string, data: object, extra: object = {}) => ({ id, kind: 'library', key, op: 'put', data, ...extra });

test('health is public', async () => { const s = await boot(); assert.deepEqual((await s.call('GET', '/health')).body, { ok: true }); s.close(); });

test('auth: missing, garbage, wrong audience and expired tokens are rejected; identity comes from the token', async () => {
  const s = await boot();
  assert.equal((await s.call('GET', '/v1/me')).status, 401);
  for (const bad of ['garbage', await sign('a', { aud: 'anon' }), await sign('a', { exp: '-1m' })]) {
    const r = await fetch(s.base + '/v1/me', { headers: { authorization: `Bearer ${bad}` } }); assert.equal(r.status, 401);
  }
  const me = await s.call('GET', '/v1/me', 'alice'); assert.equal(me.body.id, 'alice');
  s.close();
});

test('push → pull round trip with exact progress, completed chapter, bookmark', async () => {
  const s = await boot();
  const ms = [put('m-library-1', 'src|manga1', { title: 'T', favourite: true }),
    { id: 'm-progress-1', kind: 'progress', key: 'manga1|ch5', op: 'put', data: { page: 17, offset: 0.42 } },
    { id: 'm-read-0001', kind: 'read', key: 'manga1|ch4', op: 'put', data: { completed: true } },
    { id: 'm-bookmark-1', kind: 'bookmark', key: 'manga1|ch5|17', op: 'put', data: { note: 'nice' } }];
  const p = await s.call('POST', '/v1/sync/push', 'alice', { mutations: ms }); assert.equal(p.body.applied.length, 4);
  const pull = await s.call('GET', '/v1/sync/pull?since=0', 'alice');
  assert.equal(pull.body.records.length, 4);
  assert.deepEqual(pull.body.records.find((r: any) => r.kind === 'progress').data, { page: 17, offset: 0.42 });
  assert.equal(pull.body.cursor, 4); assert.equal((await s.call('GET', '/v1/sync/status', 'alice')).body.records, 4);
  s.close();
});

test('duplicate mutation ids are ignored (offline replay)', async () => {
  const s = await boot(); const m = put('m-dup-00001', 'k', { a: 1 });
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [m] });
  const again = await s.call('POST', '/v1/sync/push', 'alice', { mutations: [m] });
  assert.deepEqual(again.body.duplicate, ['m-dup-00001']); assert.equal(again.body.applied.length, 0);
  s.close();
});

test('stale baseRev is a conflict, not an overwrite', async () => {
  const s = await boot();
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-aaaaaaaa1', 'k', { v: 1 })] });
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-aaaaaaaa2', 'k', { v: 2 }, { baseRev: 1 })] });   // rev now 2
  const c = await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-aaaaaaaa3', 'k', { v: 99 }, { baseRev: 1 })] });
  assert.equal(c.body.conflicts.length, 1); assert.deepEqual(c.body.conflicts[0].data, { v: 2 });
  assert.deepEqual((await s.call('GET', '/v1/sync/pull', 'alice')).body.records[0].data, { v: 2 });
  s.close();
});

test('deletion leaves a tombstone that older devices receive', async () => {
  const s = await boot();
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-del-00001', 'k', { a: 1 })] });
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [{ id: 'm-del-00002', kind: 'library', key: 'k', op: 'delete' }] });
  const r = (await s.call('GET', '/v1/sync/pull?since=1', 'alice')).body.records; assert.equal(r.length, 1); assert.equal(r[0].deleted, true);
  s.close();
});

test('cross-account isolation: bob sees nothing of alice', async () => {
  const s = await boot();
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-iso-00001', 'k', { secret: 1 })] });
  assert.equal((await s.call('GET', '/v1/sync/pull', 'bob')).body.records.length, 0);
  assert.equal((await s.call('GET', '/v1/sync/status', 'bob')).body.records, 0);
  s.close();
});

test('pagination cursor', async () => {
  const s = await boot();
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [1, 2, 3].map(i => put(`m-page-000${i}`, `k${i}`, { i })) });
  const a = (await s.call('GET', '/v1/sync/pull?limit=2', 'alice')).body; assert.equal(a.records.length, 2); assert.equal(a.more, true);
  const b = (await s.call('GET', `/v1/sync/pull?since=${a.cursor}&limit=2`, 'alice')).body; assert.equal(b.records.length, 1); assert.equal(b.more, false);
  s.close();
});

test('validation: bad kind, unknown fields, too many mutations, oversized body', async () => {
  const s = await boot();
  assert.equal((await s.call('POST', '/v1/sync/push', 'alice', { mutations: [{ ...put('m-bad-00001', 'k', {}), kind: 'nope' }] })).status, 400);
  assert.equal((await s.call('POST', '/v1/sync/push', 'alice', { mutations: [{ ...put('m-bad-00002', 'k', {}), userId: 'bob' }] })).status, 400);   // client-supplied user id is rejected
  assert.equal((await s.call('POST', '/v1/sync/push', 'alice', { mutations: Array.from({ length: 201 }, (_, i) => put(`m-many-${String(i).padStart(4, '0')}`, `k${i}`, {})) })).status, 400);
  assert.equal((await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-big-00001', 'k', { x: 'y'.repeat(600_000) })] })).status, 413);
  assert.equal((await s.call('GET', '/v1/sync/pull?limit=9999', 'alice')).status, 400);
  s.close();
});

test('DELETE /v1/me removes the account data', async () => {
  const s = await boot();
  await s.call('POST', '/v1/sync/push', 'alice', { mutations: [put('m-me-000001', 'k', { a: 1 })] });
  assert.equal((await s.call('DELETE', '/v1/me', 'alice')).status, 204);
  assert.equal((await s.call('GET', '/v1/sync/status', 'alice')).body.records, 0);
  s.close();
});

test('downloads: public read, admin-only write with validation', async () => {
  const s = await boot();
  assert.deepEqual((await s.call('GET', '/v1/public/downloads')).body, {});                       // no auth needed
  const good = { ios: { url: 'https://drive.google.com/x', version: '1.1.0', sha256: 'a'.repeat(64) } };
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'alice', good)).status, 403);          // signed in but not an admin
  assert.equal((await s.call('PUT', '/v1/admin/downloads', undefined, good)).status, 401);
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'boss', { ios: { url: 'http://insecure.example', version: '1' } })).status, 400);   // https only
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'boss', { ios: { url: 'javascript:alert(1)', version: '1' } })).status, 400);
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'boss', { ...good, extra: 1 })).status, 400);
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'boss', good)).status, 200);
  assert.equal((await s.call('GET', '/v1/public/downloads')).body.ios.version, '1.1.0');
  assert.equal((await s.call('GET', '/v1/admin/me', 'boss')).body.admin, true);
  assert.equal((await s.call('GET', '/v1/admin/me', 'alice')).body.admin, false);
  const pre = await fetch(s.base + '/v1/admin/downloads', { method: 'OPTIONS' }); assert.equal(pre.status, 204);   // CORS preflight for the admin page
  s.close();
});

test('downloads: VELORA has its own links, kept apart from INKU\'s', async () => {
  const s = await boot();
  const inku = { ios: { url: 'https://example.com/inku.ipa', version: '1.1.0' } };
  const velora = { ios: { url: 'https://example.com/velora.ipa', version: '1.0.2' }, android: { url: 'https://example.com/velora.apk', version: '1.0.0', size: '45 MB' } };
  assert.equal((await s.call('PUT', '/v1/admin/downloads', 'boss', inku)).status, 200);
  assert.deepEqual((await s.call('GET', '/v1/public/downloads?app=velora')).body, { app: 'velora' }); // nothing set for VELORA yet
  assert.equal((await s.call('PUT', '/v1/admin/downloads?app=velora', 'alice', velora)).status, 403);
  assert.equal((await s.call('PUT', '/v1/admin/downloads?app=velora', 'boss', velora)).status, 200);
  assert.equal((await s.call('GET', '/v1/public/downloads?app=velora')).body.android.size, '45 MB');
  assert.deepEqual((await s.call('GET', '/v1/public/downloads')).body, inku);                       // INKU untouched, same shape
  assert.equal((await s.call('GET', '/v1/public/downloads?app=inku')).body.ios.version, '1.1.0');
  assert.equal((await s.call('GET', '/v1/public/downloads?app=nope')).status, 400);
  assert.equal((await s.call('PUT', '/v1/admin/downloads?app=nope', 'boss', velora)).status, 400);
  s.close();
});

test('public config exposes only the URL and publishable key', async () => {
  const s = await boot(); const r = await s.call('GET', '/v1/public/config'); assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['publishableKey', 'supabaseUrl']); s.close();
});

const statsGet = (base: string, path: string, key?: string) => fetch(base + path, { headers: key ? { 'x-stats-key': key } : {} });

test('track: public, counts only, validated; stats need the shared key and return a zero-filled daily series', async () => {
  const s = await boot();
  for (const event of ['view', 'view', 'download_ios', 'download_android', 'download_android']) assert.equal((await s.call('POST', '/v1/public/track', undefined, { app: 'velora', event })).status, 204);
  await s.call('POST', '/v1/public/track', undefined, { app: 'inku', event: 'view' });
  const beacon = await fetch(s.base + '/v1/public/track', { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ app: 'velora', event: 'view' }) });
  assert.equal(beacon.status, 204);                                                                // a beacon (text/plain) is counted too
  assert.equal((await s.call('POST', '/v1/public/track', undefined, { app: 'velora', event: 'purchase' })).status, 400);
  assert.equal((await s.call('POST', '/v1/public/track', undefined, { app: 'velora', event: 'view', ip: '1.2.3.4' })).status, 400);   // nothing extra is accepted
  assert.equal((await statsGet(s.base, '/v1/stats?app=velora')).status, 401);
  assert.equal((await statsGet(s.base, '/v1/stats?app=velora', 'wrong')).status, 401);
  assert.equal((await s.call('GET', '/v1/stats?app=velora', 'boss')).status, 401);                 // a signed-in admin token is not the key
  const r = await statsGet(s.base, '/v1/stats?app=velora&days=7', 'test-stats-key'); assert.equal(r.status, 200);
  const b: any = await r.json();
  assert.equal(b.series.length, 7);
  assert.deepEqual(b.totals, { views: 3, downloads: { ios: 1, android: 2, total: 3 } });
  assert.equal(b.series[6].views, 3); assert.equal(b.series[0].views, 0);                          // today last, earlier days zero
  assert.equal((await statsGet(s.base, '/v1/stats?app=velora&days=500', 'test-stats-key')).status, 400);
  const pub = await s.call('GET', '/v1/public/counts?app=velora');                                  // public totals: no key, views only
  assert.equal(pub.status, 200); assert.deepEqual(Object.keys(pub.body).sort(), ['app', 'downloads', 'since', 'views']); assert.equal(pub.body.views, 3); assert.deepEqual(pub.body.downloads, { ios: 1, android: 2, total: 3 });
  assert.equal((await s.call('GET', '/v1/public/counts?app=nope')).status, 400);
  s.close();
});

test('daily(): oldest first, missing days are zero', () => {
  const today = new Date(Date.UTC(2026, 11, 7));
  const out = daily([{ day: '2026-12-06', event: 'view', count: 4 }, { day: '2026-12-07', event: 'download_ios', count: 2 }], 3, today);
  assert.deepEqual(out.map(d => d.day), ['2026-12-05', '2026-12-06', '2026-12-07']);
  assert.deepEqual(out.map(d => d.views), [0, 4, 0]); assert.equal(out[2].downloads.total, 2);
});
