import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// In-memory only. All wallet contents and account identifiers are synthetic.
const db = new PGlite();
const a = '00000000-0000-0000-0000-000000000001', b = '00000000-0000-0000-0000-000000000002';
const size = 8192, limit = 4194304;
const envelope = (ciphertext, iv = '0123456789abcdef') => ({ v: 1, alg: 'A256GCM', iv, ciphertext });
const digest = text => createHash('sha256').update(text, 'ascii').digest('hex');
const migrate = async file => db.exec(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
const login = id => db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]);
const scalar = async (sql, args = []) => (await db.query(sql, args)).rows[0].result;
const read = (index = 0, expected = 0) => scalar('select public.read_account_wallet_part($1,$2) as result', [index, expected]);
const send = (...args) => scalar('select public.write_account_wallet_part($1,$2,$3,$4,$5,$6) as result', args);
const legacyWrite = (rev, data) => scalar('select public.write_account_wallet($1,$2) as result', [rev, JSON.stringify(data)]);
const slice = (data, i) => data.ciphertext.slice(i * size, (i + 1) * size);
function upload(rev, data, hash = digest(data.ciphertext)) {
  return i => send(rev, data.iv, hash, i, data.ciphertext.length, slice(data, i));
}
async function checkWallet(owner, rev, data) {
  const rows = await db.query('select owner, rev, data from public.account_wallets');
  const heads = await db.query('select owner, rev from public.account_wallet_heads');
  assert.deepEqual(rows.rows, data ? [{ owner, rev, data }] : []);
  assert.deepEqual(heads.rows, data ? [{ owner, rev }] : []);
}
function checkPart(result, owner, rev, data, index) {
  const { ciphertext, ...meta } = data;
  assert.deepEqual(result, { owner, rev, ...meta, total: ciphertext.length, part: slice(data, index) });
}

try {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $fn$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  await db.query('insert into auth.users(id) values ($1), ($2)', [a, b]);
  await migrate('account-schema.sql');
  const old = envelope('L'.repeat(size) + 'old_data');
  await db.exec('set role authenticated');
  await login(b);
  assert.equal(await legacyWrite(0, old), 1);
  await db.exec('reset role');
  await migrate('account-wallet-parts.sql');
  await migrate('account-wallet-parts.sql');

  const small = envelope('a'.repeat(24));
  const forbidden = { code: '42501' };
  await db.exec('set role anon');
  await assert.rejects(read(), forbidden);
  await assert.rejects(upload(0, small)(0), forbidden);
  await db.exec('set role authenticated');
  await login('');
  assert.equal(await read(), null);
  await assert.rejects(upload(0, small)(0), forbidden);
  await login(b);
  await checkWallet(b, 1, old);
  checkPart(await read(), b, 1, old, 0);
  checkPart(await read(1, 1), b, 1, old, 1);

  // An incomplete upload is invisible to old clients, part readers and Realtime.
  await login(a);
  const full = envelope('A'.repeat(size) + 'B'.repeat(size) + '-_Z0');
  const first = upload(0, full);
  assert.equal(await first(0), -1);
  assert.equal(await read(), null);
  await checkWallet(a, 0, null);
  await assert.rejects(db.query('select * from kopeyka_wallet.incoming'), forbidden);
  assert.equal(await first(2), 0);
  await checkWallet(a, 0, null);
  assert.equal(await first(0), -1);
  assert.equal(await first(1), -1);
  assert.equal(await first(2), 1);
  await checkWallet(a, 1, full);
  for (let i = 0; i < 3; i++) checkPart(await read(i, i ? 1 : 0), a, 1, full, i);
  assert.equal(await first(0), 0);

  // Same expected revision, IV and hash on two accounts. Neither may finish the other's upload.
  const next = envelope('X'.repeat(size) + 'Y'.repeat(size), 'abcdef0123456789');
  const update = upload(1, next);
  assert.equal(await update(0), -1);
  await login(b);
  assert.equal(await update(1), 0);
  assert.equal(await update(0), -1);
  await checkWallet(b, 1, old);
  await login(a);
  await checkWallet(a, 1, full);
  assert.equal(await update(1), 2);
  await checkWallet(a, 2, next);
  await login(b);
  await checkWallet(b, 1, old);
  assert.equal(await update(1), 2);
  await checkWallet(b, 2, next);

  // A legacy client wins the CAS between two parts of a read and a write.
  await login(a);
  checkPart(await read(), a, 2, next, 0);
  const loser = upload(2, full);
  assert.equal(await loser(0), -1);
  assert.equal(await legacyWrite(2, old), 3);
  assert.deepEqual(await read(1, 2), { owner: a, rev: 3 });
  assert.equal(await loser(1), 0);
  assert.equal(await legacyWrite(2, full), 0);
  await checkWallet(a, 3, old);

  // Two simultaneous uploads on the same account must never mix chunks.
  const abandoned = upload(3, next), replacement = upload(3, full);
  assert.equal(await abandoned(0), -1);
  assert.equal(await replacement(0), -1);
  assert.equal(await abandoned(1), 0);
  assert.equal(await replacement(1), -1);
  assert.equal(await replacement(2), 4);
  assert.equal(await abandoned(1), 0);
  await checkWallet(a, 4, full);

  const corrupted = upload(4, next, digest('different'));
  assert.equal(await corrupted(0), -1);
  assert.equal(await corrupted(1), 0);
  await checkWallet(a, 4, full);

  const valid = [4, small.iv, digest(small.ciphertext), 0, 24, small.ciphertext];
  for (const [field, value] of [
    ...valid.map((_, i) => [i, null]), [0, -1], [0, Number.MAX_SAFE_INTEGER],
    [1, 'short'], [2, valid[2].toUpperCase()], [2, '0'.repeat(63)],
    [3, -1], [3, 1], [3, 512], [4, 23], [4, limit + 1], [5, 'x'.repeat(23)], [5, '!'.repeat(24)]
  ]) {
    const args = [...valid];
    args[field] = value;
    await assert.rejects(send(...args), { code: '22023' });
  }
  for (const length of [size - 1, size + 1]) {
    await assert.rejects(send(4, small.iv, valid[2], 0, size + 4, 'x'.repeat(length)), { code: '22023' });
  }
  await checkWallet(a, 4, full);
  assert.equal(await send(...valid), 5);
  await checkWallet(a, 5, small);

  // Accept both endpoints of the original envelope size range, including the 512th chunk.
  const largest = envelope('Q'.repeat(limit - size) + 'Z'.repeat(size));
  const maximum = upload(5, largest);
  for (let i = 0; i < 511; i++) assert.equal(await maximum(i), -1);
  assert.equal(await maximum(511), 6);
  checkPart(await read(511, 6), a, 6, largest, 511);
  await checkWallet(a, 6, largest);
  await db.exec('reset role');
  const publication = await db.query("select tablename from pg_publication_tables where pubname='supabase_realtime'");
  assert.deepEqual(publication.rows, [{ tablename: 'account_wallet_heads' }]);
  console.log('PASS: wallet parts, migration reapply, grants, isolation, interrupted transfers, CAS, legacy writes, hashes and limits');
} finally {
  await db.close();
}
