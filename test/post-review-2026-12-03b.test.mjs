import test from 'node:test';
import assert from 'node:assert/strict';
import { memStore, login, call, req, makeReadyBook, makeDraftBook } from './_harness.mjs';
import { openIndex } from '../src/store/open.js';

const entry = (id, title = id) => ({
  id,
  title,
  author: '',
  tags: [],
  chapterCount: 1,
  wordCount: 1,
  cleanVer: 1,
  updatedAt: 1,
});

async function putRootShards(store, books, map = null) {
  for (let i = 0; i < books.length; i++) {
    const body = JSON.stringify({ books: books[i] });
    await store.putText(`meta/idx/s${i}.json`, body);
    await store.putText(`meta/idx/s${i}.json.bak`, body);
  }
  const root = { v: 2, shards: books.length, map: map || Object.fromEntries(books.flat().map((b) => [b.id, books.findIndex((g) => g.includes(b))])) };
  await store.putText('meta/idx/root.json', JSON.stringify(root));
  await store.putText('meta/idx/root.json.bak', JSON.stringify(root));
  return root;
}

test('第二轮 P0：root 落后于盘上的高号孤儿片 → 书架自愈，且旧 ETag 不得 304', async () => {
  const s = memStore();
  const cookie = await login(s);
  const a = entry('a', 'A');
  const b = entry('b', 'B');
  await putRootShards(s, [[a]]);

  const first = await call(s, req('/api/books', { cookie }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.books.map((x) => x.title), ['A']);
  const etag = first.headers.get('etag');
  assert.ok(etag);

  // 模拟「新片已写、root 写失败」：盘上已有 s1，但 root 仍只声明 1 片。
  await s.putText('meta/idx/s1.json', JSON.stringify({ books: [b] }));
  await s.putText('meta/idx/s1.json.bak', JSON.stringify({ books: [b] }));

  const second = await call(s, req('/api/books', { cookie, headers: { 'if-none-match': etag } }));
  assert.equal(second.status, 200, '高号片存在时旧 ETag 不得命中 304');
  assert.deepEqual(second.data.books.map((x) => x.title).sort(), ['A', 'B']);
  const root = JSON.parse(await s.getText('meta/idx/root.json'));
  assert.equal(root.shards, 2);
  assert.equal(root.map.a, 0);
  assert.equal(root.map.b, 1);
});

test('第二轮 P0：root.shards:0 + 盘上 s0 —— single append 发布先自愈，不覆盖老首片', async () => {
  const s = memStore();
  const cookie = await login(s);
  const a = await makeReadyBook(s, cookie, 'A 书', 1);
  const b = await makeDraftBook(s, cookie, 'B 书', 1);
  await call(s, req(`/api/books/${b.id}/chapters/1`, { method: 'PUT', cookie, body: 'B 正文' }));

  // 清掉 root 的布局声明，但保留盘上的 s0（老书 A 仍在这里）。
  await s.putText('meta/idx/root.json', JSON.stringify({ v: 2, shards: 0, map: {} }));
  const r = await call(s, req(`/api/books/${b.id}/publish`, { method: 'POST', cookie }));
  assert.equal(r.status, 200, JSON.stringify(r.data));

  const root = JSON.parse(await s.getText('meta/idx/root.json'));
  assert.equal(root.shards, 1);
  assert.ok(root.map[a.id] === 0 && root.map[b.id] === 0);
  const s0 = JSON.parse(await s.getText('meta/idx/s0.json'));
  assert.deepEqual(s0.books.map((x) => x.id).sort(), [a.id, b.id].sort(), '老 s0 不能被空首片覆盖');
});

test('第二轮 P2：40 片末片已满时 upsert 必须拒绝，不得拆出第 41 片', async () => {
  const s = memStore();
  const groups = Array.from({ length: 40 }, () => []);
  groups[39] = Array.from({ length: 250 }, (_, i) => entry(`cap-${i}`));
  await putRootShards(s, groups);

  const idx = await openIndex(s);
  assert.equal(idx.root.shards, 40);
  assert.throws(
    () => idx.upsert('overflow', entry('overflow', '溢出')),
    (e) => e && e.code === 'IDX_TOO_MANY'
  );
  assert.equal(await s.getText('meta/idx/s40.json'), null, '拒绝后不得落下第 41 片');
});

test('第二轮 P2：shards:0 且分片里有 null 条目 → 重建不 500，合法条目保留', async () => {
  const s = memStore();
  const cookie = await login(s);
  const a = entry('a', 'A');
  await s.putText('meta/idx/root.json', JSON.stringify({ v: 2, shards: 0, map: {} }));
  await s.putText('meta/idx/s0.json', JSON.stringify({ books: [null, a] }));

  const r = await call(s, req('/api/books', { cookie }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.books.map((x) => x.id), ['a']);
  const root = JSON.parse(await s.getText('meta/idx/root.json'));
  assert.equal(root.shards, 1);
  assert.equal(root.map.a, 0);
});
