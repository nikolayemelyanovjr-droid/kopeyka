import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// In-memory PostgreSQL. All accounts, invitation tokens and encrypted envelopes are synthetic.
const db = new PGlite();
const [a, b, c, d, guest, family, other] = [1, 2, 3, 4, 5, 11, 12]
  .map(n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0'));
const size = 8192, maximum = 4194304;
const denied = { code: '42501' };
const digest = value => createHash('sha256').update(value, 'ascii').digest('hex');
const envelope = ciphertext => ({ v: 1, alg: 'A256GCM', iv: '0123456789abcdef', ciphertext });
const key = marker => envelope(marker.repeat(32));
const migrate = async file => db.exec(await readFile(new URL('../' + file, import.meta.url), 'utf8'));
const scalar = async (sql, args = []) => (await db.query('select ' + sql + ' as result', args)).rows[0].result;
const login = id => scalar("set_config('request.jwt.claim.sub', $1, false)", [id]);
const state = () => scalar('public.family_state()');
const head = () => scalar('public.family_head()');
const notice = () => scalar('(select touched_at::text from public.account_family_notices)');
const read = (id = null, rev = 0, index = 0) => scalar('public.family_state_part($1,$2,$3)', [id, rev, index]);
const send = (...args) => scalar('public.family_publish_part($1,$2,$3,$4,$5,$6,$7)', args);
const publish = (rev, data, id = family) => scalar('public.family_publish($1,$2,$3)', [id, rev, JSON.stringify(data)]);
const member = (snapshot, uid) => snapshot.members.find(m => m.uid === uid);
function upload(rev, data, hash = digest(data.ciphertext), id = family) {
  const { iv, ciphertext } = data;
  return i => send(id, rev, iv, hash, i, ciphertext.length, ciphertext.slice(i * size, (i + 1) * size));
}
async function join(uid, marker) {
  const token = marker.repeat(43);
  await login(a);
  await scalar('public.family_invite($1,$2)', [family, digest(token)]);
  await login(uid);
  assert.equal(await scalar('public.family_join($1,$2,$3,true)', [family, token, JSON.stringify(key(marker))]), family);
}
async function checkPages(expected) {
  const text = await scalar('public.family_state()::text');
  const { family_id, rev } = expected;
  assert.deepEqual(await head(), { family_id, rev });
  let joined = '';
  for (let i = 0; i * size < text.length; i++) {
    const page = i ? await read(family_id, rev, i) : await read();
    assert.deepEqual(page, { family_id, rev, total: text.length, part: text.slice(i * size, (i + 1) * size) });
    joined += page.part;
  }
  assert.deepEqual(JSON.parse(joined), expected);
}

try {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key, is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for (const id of [a, b, c, d, guest]) await db.query('insert into auth.users values ($1,$2)', [id, id === guest]);
  for (const file of ['family-schema.sql', 'family-profile.sql', 'family-realtime.sql']) await migrate(file);

  // Seed both families through the old RPCs, including distinct per-user wrappers and a profile.
  await db.exec('set role authenticated');
  await login(a);
  assert.equal(await scalar('public.family_create($1,$2)', [family, JSON.stringify(key('A'))]), family);
  assert.equal(await scalar('public.family_update_profile($1,0,$2)', [family, JSON.stringify(key('P'))]), 1);
  assert.equal(await publish(0, envelope('x'.repeat(size + 8))), 1);
  await join(b, 'B');
  assert.equal(await publish(0, key('b')), 1);
  const beforeB = await state();
  await login(c);
  assert.equal(await scalar('public.family_create($1,$2)', [other, JSON.stringify(key('C'))]), other);
  assert.equal(await publish(0, key('c'), other), 1);
  const beforeC = await state();
  await login(a);
  const beforeA = await state();
  await db.exec('reset role');
  await migrate('family-parts.sql');
  await migrate('family-parts.sql');

  const full = envelope('X'.repeat(size) + 'Y'.repeat(size) + '-_Z0');
  const update = upload(1, full);
  await db.exec('set role anon');
  await assert.rejects(read(), denied);
  await assert.rejects(update(0), denied);
  await db.exec('set role authenticated');
  for (const id of ['', guest]) {
    await login(id);
    await assert.rejects(read(), denied);
    await assert.rejects(update(0), denied);
  }
  await login(d);
  assert.equal(await read(), null);
  await assert.rejects(update(0), denied);
  await login(c);
  await checkPages(beforeC);
  assert.deepEqual(await read(family, beforeA.rev, 1), await head());
  await assert.rejects(update(0), denied);
  await login(b);
  await checkPages(beforeB);
  await login(a);
  await checkPages(beforeA);
  for (const [rev, index] of [[-1, 0], [1, -1], [1, 8192], [1, null], [null, 0]]) {
    await assert.rejects(read(family, rev, index), { code: '22023' });
  }
  assert.deepEqual(beforeA.wrapped_key, key('A'));
  assert.deepEqual(beforeB.wrapped_key, key('B'));

  // Missing middle chunk and a valid-looking but incorrect digest must not publish anything.
  const originalNotice = await notice();
  assert.equal(await update(0), -1);
  await assert.rejects(db.query('select * from kopeyka_family.incoming'), denied);
  assert.equal(await update(2), 0);
  const bad = upload(1, full, digest('incorrect'));
  assert.equal(await bad(0), -1);
  assert.equal(await bad(1), -1);
  assert.equal(await bad(2), 0);
  assert.deepEqual(await state(), beforeA);
  assert.equal(await notice(), originalNotice);

  // Two members can stage the same payload. Only the member revision is a write precondition.
  assert.equal(await update(0), -1);
  await login(b);
  assert.equal(await update(1), 0);
  assert.equal(await update(0), -1);
  assert.equal(await update(1), -1);
  assert.deepEqual(await state(), beforeB);
  assert.equal(await update(2), 2);
  await login(a);
  assert.notEqual(await notice(), originalNotice);
  assert.deepEqual(await read(family, beforeA.rev, 1), { family_id: family, rev: beforeA.rev + 1 });
  assert.deepEqual(member(await state(), a), member(beforeA, a));
  assert.equal(await update(1), -1);
  assert.equal(await update(2), 2);
  const after = await state();
  assert.equal(after.rev, beforeA.rev + 2);
  for (const uid of [a, b]) assert.deepEqual(member(after, uid), { uid, rev: 2, data: full });
  await checkPages(after);
  assert.equal(await update(0), 0);

  // A legacy publish wins between the first and last chunk of a new upload.
  const two = envelope('K'.repeat(2 * size));
  const stale = upload(2, two);
  assert.equal(await stale(0), -1);
  assert.equal(await publish(2, key('W')), 3);
  assert.equal(await stale(1), 0);
  assert.equal(await publish(2, full), 0);
  assert.deepEqual(member(await state(), a), { uid: a, rev: 3, data: key('W') });
  assert.deepEqual(await read(family, after.rev, 1), await head());
  const replacement = upload(3, two);
  assert.equal(await replacement(0), -1);
  assert.equal(await replacement(1), 4);
  assert.deepEqual(member(await state(), a), { uid: a, rev: 4, data: two });

  // Revocation between requests must stop both reading and publishing, even if the same
  // account later rejoins the same family with the same initial member revision (zero).
  const pending = upload(0, two);
  for (const marker of ['D', 'E']) {
    await join(d, marker);
    const start = await read();
    assert.ok(start.total > size);
    assert.equal(await pending(1), 0);
    assert.equal(await pending(0), -1);
    if (marker === 'D') {
      assert.equal(await scalar('public.family_leave($1)', [family]), true);
    } else {
      await login(a);
      assert.equal(await scalar('public.family_remove($1,$2)', [family, d]), true);
      await login(d);
    }
    assert.equal(await read(family, start.rev, 1), null);
    await assert.rejects(pending(1), denied);
    await login(a);
    assert.equal(member(await state(), d), undefined);
  }
  await join(d, 'F');
  assert.equal(await pending(1), 0);
  assert.deepEqual(member(await state(), d), { uid: d, rev: 0, data: null });
  assert.equal(await pending(0), -1);
  await db.exec('reset role');
  await db.query('delete from auth.users where id=$1', [d]);
  await db.exec('set role authenticated');
  await assert.rejects(read(), denied);
  await assert.rejects(pending(1), denied);

  // Preserve the original family_publish envelope bounds. Check every chunk at the upper limit.
  await login(c);
  await checkPages(beforeC);
  const min = envelope('q'.repeat(24));
  const args = [other, 1, min.iv, digest(min.ciphertext), 0, 24, min.ciphertext];
  for (const [field, value] of [
    ...args.map((_, i) => [i, null]),
    [1, -1], [1, Number.MAX_SAFE_INTEGER], [2, 'invalid'], [3, args[3].toUpperCase()],
    [4, -1], [4, 512], [5, 23], [5, maximum + 1], [6, 'z'.repeat(23)], [6, '!'.repeat(24)]
  ]) {
    const badArgs = [...args];
    badArgs[field] = value;
    await assert.rejects(send(...badArgs), { code: '22023' });
  }
  for (const length of [size - 1, size + 1]) {
    await assert.rejects(send(other, 1, min.iv, args[3], 0, size + 4, 'x'.repeat(length)), { code: '22023' });
  }
  assert.deepEqual(await state(), beforeC);
  assert.equal(await send(...args), 2);
  const largest = envelope('M'.repeat(maximum - size) + 'N'.repeat(size));
  const large = upload(2, largest, digest(largest.ciphertext), other);
  for (let i = 0; i < 511; i++) assert.equal(await large(i), -1);
  assert.equal(await large(511), 3);
  const saved = await state();
  assert.deepEqual(member(saved, c), { uid: c, rev: 3, data: largest });
  const tail = await read(other, saved.rev, 512);
  assert.equal(tail.part, (await scalar('public.family_state()::text')).slice(maximum));
  await db.exec('reset role');
  assert.equal(await scalar('(select count(*) from kopeyka_family.incoming)'), 0);
  const pub = await db.query("select tablename from pg_publication_tables where pubname='supabase_realtime'");
  assert.deepEqual(pub.rows, [{ tablename: 'account_family_notices' }]);
  console.log('PASS: family parts, legacy RPCs, grants, family/member isolation, revoked access, CAS, integrity, notices and size limits');
} finally {
  await db.close();
}
