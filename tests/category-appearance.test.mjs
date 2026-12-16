import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.localStorage = new class {
  data = new Map();
  get length() { return this.data.size; }
  key(i) { return [...this.data.keys()][i]; }
  getItem(key) { return this.data.get(key) ?? null; }
  setItem(key, value) { this.data.set(key, value); }
}();
const { createCategory, customCategoryAppearance, categoriesStorageKey, getCategoryById, materializeSyncCategories, checkedSyncCategory } = await import('../finance.js');
const { icon } = await import('../icons.js');

test('existing and newly created categories resolve identical appearance across storage and sync', () => {
  const cases = [
    ['expense', 'Кофе с собой', 'coffee'],
    ['expense', 'Подарки', 'gift'],
    ['expense', 'Подписки', 'repeat-2'],
    ['expense', 'Рассрочка', 'credit-card'],
    ['income', 'Возврат за покупку', 'rotate-ccw'],
    ['income', 'Премия', 'briefcase-business'],
  ];
  const colors = new Set();
  for (const [type, name, symbol] of cases) {
    const category = createCategory(type, name);
    assert.equal(category.icon, symbol);
    assert.match(category.color, /^#[0-9a-f]{6}$/);
    assert.match(icon(category.icon), /<svg/);
    const raw = JSON.parse(localStorage.getItem(categoriesStorageKey + category.id));
    assert.deepEqual(raw, { type, name });
    assert.deepEqual(checkedSyncCategory(category.id, raw), raw);
    materializeSyncCategories({ [category.id]: raw });
    assert.deepEqual(getCategoryById(category.id), category);
    assert.deepEqual(customCategoryAppearance(type, '  ' + name.toUpperCase() + '  '), { icon: symbol, color: category.color });
    colors.add(category.color);
  }
  assert.equal(colors.size, cases.length);
});

test('arbitrary custom names receive persistent icons and colors without changing ids', () => {
  const record = createCategory('expense', 'Моя тестовая категория');
  assert.match(record.id, /^user-expense-/);
  const a = customCategoryAppearance('expense', record.name);
  assert.match(a.color, /^#[0-9a-f]{6}$/);
  assert.deepEqual(a, customCategoryAppearance('expense', record.name));
  assert.notDeepEqual(a, customCategoryAppearance('income', record.name));
});
