import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const selection = ['kopeyka.account.selection.v1', JSON.stringify({ uid: 'test-user', epoch: 'test' })];
globalThis.localStorage = new class {
  data = new Map([selection]);
  get length() { return this.data.size; }
  key(i) { return [...this.data.keys()][i]; }
  getItem(key) { return this.data.get(key) ?? null; }
  setItem(key, value) {
    if (this.block && key.includes(this.block)) throw new DOMException('Write blocked', this.error);
    this.data.set(key, value);
  }
}();

const { getTransactions, saveTransactions, transactionStorageKey } = await import('../finance.js');
const { applyLedger, captureLedger, mergeLedgers } = await import('../sync-ledger.js');
// Exercise the account's snapshot and apply decisions without an auth or wallet service.
const source = readFileSync(new URL('../account-sync.js', import.meta.url), 'utf8');
const accountSource = source.slice(source.indexOf('function snapshot('), source.indexOf('function encode('));
const { snapshot, materialize } = runInNewContext(accountSource + '\n({ snapshot, materialize })', {
  captureLedger, captureAccountUsage: () => ({}), readProfile: () => ({}),
  applyLedger, same: (a, b) => JSON.stringify(a) === JSON.stringify(b)
});
const first = { id: 'one', type: 'expense', amount: 1.55, category: 'home', date: '2026-12-21', time: '10:23', note: '' };
const second = { ...first, id: 'two', date: '2026-12-22' };
const quota = { name: 'QuotaExceededError' };

beforeEach(() => {
  localStorage.data = new Map([selection]);
  localStorage.block = null;
  localStorage.error = quota.name;
  getTransactions();
  saveTransactions([first]);
});

for (const part of ['writer', 'projection']) {
  test('Upload snapshot includes local edits when quota blocks the ledger ' + part, () => {
    const cloud = captureLedger();
    localStorage.block = 'kopeyka.sync.ledger.v1.' + part;
    saveTransactions([first, second]);
    assert.equal(getTransactions().length, 2);
    assert.throws(() => captureLedger(), quota);
    const merged = mergeLedgers(snapshot().ledger, cloud);
    assert.deepEqual(merged.entries.one.value, first);
    assert.deepEqual(merged.entries.two.value, second);
    assert.throws(() => applyLedger(merged), quota);
    localStorage.block = null;
    assert.deepEqual(applyLedger(merged), merged);
    assert.deepEqual(getTransactions(), [second, first]);
  });
}

test('Deferred quota handling does not suppress other storage errors', () => {
  localStorage.block = 'kopeyka.sync.ledger.v1.projection';
  localStorage.error = 'SecurityError';
  saveTransactions([first, second]);
  assert.throws(() => captureLedger({ deferQuota: true }), { name: 'SecurityError' });
});

test('Retry repairs visible transactions after the journal alone accepted a remote change', () => {
  const local = captureLedger();
  const remote = captureLedger();
  remote.entries.two = { n: 1, writer: 'web', value: second };
  localStorage.block = transactionStorageKey;
  assert.throws(() => materialize({ ledger: local }, { ledger: remote }), quota);
  localStorage.block = null;
  const retry = captureLedger();
  assert.deepEqual(retry, remote);
  assert.deepEqual(getTransactions(), [first]);
  materialize({ ledger: retry }, { ledger: remote });
  assert.deepEqual(getTransactions(), [second, first]);
});
