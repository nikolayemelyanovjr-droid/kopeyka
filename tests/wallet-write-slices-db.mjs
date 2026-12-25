import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

// No live connections. All data is generated in an in-memory PostgreSQL instance.
const db = new PGlite();
const [a,b,c,anonymous,family,other] = [1,2,3,4,11,12]
  .map(n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0'));
const denied = {code:'42501'}, invalid = {code:'22023'};
const migrate = async f => db.exec(await readFile(new URL('../' + f, import.meta.url), 'utf8'));
const scalar = async (expr, args = []) => (await db.query('select (select ' + expr + ') as result', args)).rows[0].result;
const login = id => scalar("set_config('request.jwt.claim.sub', $1, false)", [id]);
const digest = text => createHash('sha256').update(text).digest('hex');
const envelope = ciphertext => ({v:1,alg:'A256GCM',iv:'0123456789abcdef',ciphertext});
const box = text => JSON.stringify(envelope(text));
const personal = (...args) => scalar('public.write_account_wallet_slice($1,$2,$3,$4,$5,$6)',args);
const member = (id,...args) => scalar('public.family_publish_slice($1,$2,$3,$4,$5,$6,$7)',[id,...args]);
const group = (...args) => member(family,...args);
const state = () => scalar('public.family_state()');
const mine = () => scalar('public.read_account_wallet_part(0,0)');
const text = (size, marker = 'A') =>
  Array.from({length:Math.ceil(size/1024)}, (_,i) => (marker + String(i).padStart(3,'0')).repeat(256)).join('').slice(0,size);
const fragment = (rev, body, i) => [rev,envelope(body).iv,digest(body),i,body.length,body.slice(i*1024,(i+1)*1024)];
const send = (write, rev, data) => i => write(...fragment(rev,data,i));
const legacy = async (write, rev, body) => write === personal
  ? scalar('public.write_account_wallet_part($1,$2,$3,0,$4,$5)', [rev,envelope(body).iv,digest(body),body.length,body])
  : scalar('public.family_publish_part($1,$2,$3,$4,0,$5,$6)', [family,rev,envelope(body).iv,digest(body),body.length,body]);
async function join(token) {
  await login(a);
  await scalar('public.family_invite($1,$2)', [family,digest(token)]);
  await login(b);
  await scalar('public.family_join($1,$2,$3,true)', [family,token,box('B'.repeat(32))]);
}

try {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key, is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for (const id of [a,b,c,anonymous]) await db.query('insert into auth.users values($1,$2)',[id,id===anonymous]);
  for (const file of ['account-schema.sql','account-wallet-parts.sql','family-schema.sql',
    'family-profile.sql','family-realtime.sql','family-parts.sql','wallet-write-slices.sql','wallet-write-slices.sql'])
    await migrate(file);
  assert.equal(await scalar("relrowsecurity from pg_class where oid = 'kopeyka_wallet.slice_buffer'::regclass"), true);
  await db.exec('set role anon');
  const body = text(9*1024+15);
  for (const write of [personal,group]) await assert.rejects(send(write,0,body)(0),denied);
  await db.exec('set role authenticated');
  for (const who of ['',anonymous]) {
    await login(who);
    for (const write of [personal,group]) await assert.rejects(send(write,0,body)(0),denied);
  }
  await login(a);
  await assert.rejects(db.query('select * from kopeyka_wallet.slice_buffer'), denied);
  await assert.rejects(db.query('delete from kopeyka_wallet.slice_buffer'), denied);
  await scalar('public.family_create($1,$2)',[family,box('A'.repeat(32))]);
  await join('T'.repeat(43));
  await login(c);
  await assert.rejects(send(group,0,body)(0),denied);
  await login(a);
  await assert.rejects(member(null,...fragment(0,body,0)),invalid);
  await assert.rejects(member(other,...fragment(0,body,0)),denied);
  for (const write of [personal,group]) {
    const valid = fragment(0,body,0);
    for (const [field,value] of [
      ...valid.map((_,i)=>[i,null]),[0,-1],[0,Number.MAX_SAFE_INTEGER],[1,'short'],[2,'invalid'],
      [3,-1],[3,4096],[3,2147483647],[3,100],[4,23],[4,4194305],
      [5,'A'.repeat(1023)],[5,'A'.repeat(1025)],[5,'!'.repeat(1024)]
    ]) {
      const bad = [...valid]; bad[field] = value;
      await assert.rejects(write(...bad),invalid);
    }
    assert.equal(await write(0,valid[1],valid[2],4095,4194304,valid[5]),0);
  }

  // Interleave channels and retry acknowledgements, including the block boundary.
  const before = await state();
  const uploads = [personal,group].map(write=>send(write,0,body));
  for (let i=0;i<9;i++) {
    for (const upload of uploads) {
      assert.equal(await upload(i),-1);
      assert.equal(await upload(i),-1);
      if (i<8) assert.equal(await upload(i+2),0);
      if (i) assert.equal(await upload(i-1),0);
    }
    assert.equal(await mine(),null);
    assert.deepEqual(await state(),before);
    await login(b);
    for (const upload of uploads) assert.equal(await upload(i+1),0);
    await login(a);
  }
  for (const write of [personal,group]) {
    const late = fragment(0,body,8); late[5]='Z'.repeat(1024);
    assert.equal(await write(...late),0);
    for (const [field,value] of [[1,'abcdef9876543210'],[2,digest('other')]]) {
      const bad = fragment(0,body,9); bad[field]=value;
      assert.equal(await write(...bad),0);
    }
    const finish = send(write,0,body);
    assert.equal(await finish(9),1);
    assert.equal(await finish(9),0); // lost final acknowledgement
  }
  assert.equal((await mine()).rev,1);
  assert.deepEqual(await scalar('data from public.account_wallets'),envelope(body));
  const after = await state();
  assert.equal(after.rev,before.rev+1);
  assert.deepEqual(after.members.find(m=>m.uid===a).data,envelope(body));
  await db.exec('reset role');
  assert.equal(await scalar('count(*) from kopeyka_wallet.slice_buffer'),0);
  await db.exec('set role authenticated');

  for (const write of [personal,group]) {
    // A competing encrypted snapshot replaces only its own channel's staging.
    const short = text(1025,'X');
    const first = send(write,1,short), next = send(write,1,text(1025,'Y'));
    assert.equal(await first(0),-1);
    assert.equal(await next(0),-1);
    assert.equal(await first(1),0);
    assert.equal(await next(1),2);
    // Expiry and a failed whole-snapshot digest cannot advance the revision.
    const expired = send(write,2,short);
    assert.equal(await expired(0),-1);
    await db.exec("reset role; update kopeyka_wallet.slice_buffer set started = now() - interval '2 hours'; set role authenticated;");
    assert.equal(await expired(1),0);
    const bad = fragment(2,short,1); bad[5]='Z';
    assert.equal(await expired(0),-1);
    assert.equal(await write(...bad),0);
    // A legacy writer wins after an accepted 8192-character block.
    const old = send(write,2,body);
    for(let i=0;i<8;i++) assert.equal(await old(i),-1);
    assert.equal(await legacy(write,2,text(28)),3);
    assert.equal(await old(8),0);
    let rev=3;
    for(const size of [24,1024,8192,8193,87*1024+11]) {
      const upload = send(write,rev,text(size));
      const last = Math.ceil(size/1024)-1;
      for(let i=0;i<last;i++) assert.equal(await upload(i),-1);
      assert.equal(await upload(last),++rev);
      assert.equal(await upload(last),0);
    }
  }

  // Removed memberships invalidate pending uploads even if the member rejoins.
  await login(b);
  for (const upload of uploads) assert.equal(await upload(0),-1);
  await login(a);
  assert.equal(await scalar('public.family_remove($1,$2)',[family,b]),true);
  await login(b);
  await assert.rejects(uploads[1](1),denied);
  await join('S'.repeat(43));
  assert.equal(await uploads[1](1),0);
  assert.equal(await uploads[0](1),-1);
  await login(c);
  assert.equal(await uploads[0](0),-1);
  await db.exec('reset role');
  await db.query('delete from auth.users where id=$1',[c]);
  assert.equal(await scalar('count(*) from kopeyka_wallet.slice_buffer where owner=$1',[c]),0);
  await db.exec('set role authenticated');
  await assert.rejects(uploads[0](1),denied);
  console.log('Wallet + family upload slices passed: access, sequence, duplicate ACKs, digest, legacy CAS, expiry, membership and bounds.');
} finally {
  await db.close();
}
