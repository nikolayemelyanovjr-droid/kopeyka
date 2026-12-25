import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// In-memory only. Legacy endpoints create all synthetic account and family data.
const db = new PGlite();
const [a, b, outsider, family, other] = [1, 2, 3, 11, 12]
  .map(n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0'));
const migrate = async file => db.exec(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
const query = async (expr, args = []) => (await db.query('select ' + expr + ' as result', args)).rows[0].result;
const login = id => query("set_config('request.jwt.claim.sub', $1, false)", [id]);
const wallet = (index = 0, rev = 0, size = 1024) =>
  query('public.read_account_wallet_slice($1,$2,$3)', [index, rev, size]);
const group = (index = 0, rev = 0, size = 1024, id = rev ? family : null) =>
  query('public.family_state_slice($1,$2,$3,$4)', [id, rev, index, size]);
const oldWallet = () => query('public.read_account_wallet_part(0,0)');
const oldGroup = () => query('public.family_state_part(null,0,0)');
const envelope = ciphertext => ({ v: 1, alg: 'A256GCM', iv: '0123456789abcdef', ciphertext });
const box = text => JSON.stringify(envelope(text));
const personal = Array.from({ length: 80 }, (_, i) => String(i).padStart(2, '0').repeat(512)).join('') + '-_Z';
const shared = personal.slice(0, 5 * 8192);
const denied = { code: '42501' }, invalid = { code: '22023' };

async function checkSlices(read, text, meta, size) {
  let joined = '';
  for (let i = 0; i * size < text.length; i++) {
    const page = await read(i, i === 0 ? 0 : meta.rev, size);
    assert.deepEqual(page, { ...meta, total: text.length, part: text.slice(i * size, (i + 1) * size) });
    joined += page.part;
  }
  assert.equal(joined, text);
}

try {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key, is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for (const id of [a, b, outsider]) await db.query('insert into auth.users(id) values ($1)', [id]);
  for (const file of ['account-schema.sql', 'account-wallet-parts.sql', 'family-schema.sql',
    'family-profile.sql', 'family-parts.sql']) await migrate(file);
  await db.exec('set role authenticated');
  await login(a);
  assert.equal(await query('public.write_account_wallet(0,$1)', [box(personal)]), 1);
  assert.equal(await query('public.family_create($1,$2)', [family, box('A'.repeat(32))]), family);
  assert.equal(await query('public.family_publish($1,0,$2)', [family, box(shared)]), 1);
  const token = 'B'.repeat(43);
  await query('public.family_invite($1,$2)', [family, createHash('sha256').update(token).digest('hex')]);
  await login(b);
  assert.equal(await query('public.family_join($1,$2,$3,true)', [family, token, box('B'.repeat(32))]), family);
  await login(a);
  const beforeWallet = await oldWallet(), beforeGroup = await oldGroup();
  const state = await query('public.family_state()::text');
  assert.equal(Math.ceil(beforeWallet.total / 8192), 11);
  assert.equal(Math.ceil(beforeGroup.total / 8192), 6);
  await db.exec('reset role');
  await migrate('wallet-read-slices.sql');
  await migrate('wallet-read-slices.sql');
  await db.exec('set role anon');
  await assert.rejects(wallet(), denied);
  await assert.rejects(group(), denied);
  await db.exec('set role authenticated');
  await login('');
  assert.equal(await wallet(), null);
  await assert.rejects(group(), denied);
  await login(outsider);
  assert.equal(await wallet(), null);
  assert.equal(await group(), null);
  assert.equal(await group(1, beforeGroup.rev), null);
  await login(a);
  assert.deepEqual(await oldWallet(), beforeWallet);
  assert.deepEqual(await oldGroup(), beforeGroup);
  const { part, total, ...personalMeta } = beforeWallet;
  const familyMeta = { family_id: family, rev: beforeGroup.rev };
  for (const size of [1024, 2048, 4096]) {
    await checkSlices(wallet, personal, personalMeta, size);
    await checkSlices(group, state, familyMeta, size);
    await assert.rejects(wallet(4194304 / size, 1, size), invalid);
    await assert.rejects(group(67108864 / size, beforeGroup.rev, size), invalid);
  }
  for (const size of [null, 0, 1, -1, 1025, 8192, 2147483647]) {
    await assert.rejects(wallet(0, 0, size), invalid);
    await assert.rejects(group(0, 0, size), invalid);
  }
  for (const [index, rev] of [[1, 0], [0, -1], [0, null], [null, 1], [-1, 1], [2147483647, 1]]) {
    await assert.rejects(wallet(index, rev), invalid);
    await assert.rejects(group(index, rev), invalid);
  }
  await assert.rejects(group(0, 0, 1024, family), invalid);
  await assert.rejects(group(1, beforeGroup.rev, 1024, null), invalid);
  assert.deepEqual(await group(1, beforeGroup.rev, 1024, other), familyMeta);
  // The next slice still belongs to the first legacy page. A changed revision
  // must return only the new head, even for this first-page continuation.
  assert.equal(await query('public.write_account_wallet(1,$1)', [box(shared)]), 2);
  assert.deepEqual(await wallet(1, 1), { owner: a, rev: 2 });
  assert.equal(await query('public.family_publish($1,1,$2)', [family, box(personal)]), 2);
  assert.deepEqual(await group(1, beforeGroup.rev), await query('public.family_head()'));
  await login(b);
  assert.equal(await wallet(1, 2), null);
  const initial = await group();
  assert.equal(initial.rev, beforeGroup.rev + 1);
  assert.deepEqual((await query('public.family_state()')).wrapped_key, envelope('B'.repeat(32)));
  await checkSlices(group, await query('public.family_state()::text'), { family_id: family, rev: initial.rev }, 2048);
  assert.equal(await query('public.family_leave($1)', [family]), true);
  assert.equal(await group(1, initial.rev), null);
  console.log('Wallet + family slices: all sizes, legacy APIs, scope, revision, revocation and bounds passed.');
} finally {
  await db.close();
}
