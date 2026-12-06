import assert from 'node:assert/strict';
import test from 'node:test';
import { memStore, req, call, login, makeReadyBook } from './_harness.mjs';

const json = (store, key) => JSON.parse(store._map.get(key));

test('彻底删除后，索引备份不再保留已删书的书目摘要', async () => {
  const store = memStore();
  const cookie = await login(store);
  const dead = await makeReadyBook(store, cookie, '备份清理甲', 2);
  const live = await makeReadyBook(store, cookie, '备份清理乙', 1);

  assert.equal((await call(store, req(`/api/books/${dead.id}`, { method: 'DELETE', cookie }))).status, 200);
  let res = await call(store, req(`/api/trash/${dead.id}`, { method: 'DELETE', cookie }));
  assert.equal(res.status, 200);
  let remaining = Number(res.data.remaining) || 0;
  for (let i = 0; i < 10 && remaining > 0; i++) {
    res = await call(store, req(`/api/trash/${dead.id}`, { method: 'DELETE', cookie }));
    assert.equal(res.status, 200);
    remaining = Number(res.data.remaining) || 0;
  }
  assert.equal(remaining, 0);

  for (const key of ['meta/idx/root.json.bak', 'meta/idx/s0.json.bak']) {
    const raw = store._map.get(key);
    assert.ok(raw, `缺少备份 ${key}`);
    assert.ok(!raw.includes(dead.id), `${key} 仍含已删书 id`);
    assert.ok(!raw.includes(dead.title), `${key} 仍含已删书标题`);
  }
  // 同片其他书仍要留在备份里，不能为了清一本把整片都洗掉。
  const shard = json(store, 'meta/idx/s0.json.bak');
  assert.ok(shard.books.some((b) => b.id === live.id), '同片在架书被误删');
});
