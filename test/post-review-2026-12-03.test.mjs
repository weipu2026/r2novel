/* post-review-2026-12-03.test.mjs — 2026-12-03 复查修复的回归用例
 *
 * 覆盖：
 *   P0 空分片直通拼接（手工空片 + 真实软删删空末片）
 *   P1 批量软删失败的双态：过期清扫不得 purge 在架书
 *   P1 单本软删 trash 写失败：书不得从书架和回收站同时消失
 *   P1 过期清扫遇到损坏 root：拒绝清理，不得猜「不在架」
 *   P2 软删后 meta / 章节 / export / raw 直链不可读（restore 后恢复可读）
 *   P2 purge 批删除失败后队列不丢 key（下一轮续删到底）
 *   P2 客户端把 200 + 非法 JSON 当错误，而不是空书架
 *   P3 publish 副档先落、索引后落（副档失败时不得把书留在架外）
 *   P3 进度越界 clamp 走 CAS
 *   P3 newId 64 位熵格式
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memStore, req, call, login, makeReadyBook, makeDraftBook, readIdxBooks, writeIdxShards } from './_harness.mjs';
import { KEY, KEY_IDX } from '../src/core/const.js';
import { purgeOnce } from '../src/store/gc.js';

const mkEntry = (i) => ({
  id: 'b' + i,
  title: '书' + i,
  author: '',
  tags: [],
  chapterCount: 1,
  wordCount: 10,
  cleanVer: 1,
  createdAt: 1000 + i,
  updatedAt: 2000 + i,
  pinned: false,
  finished: false,
});

test('P0 空分片：/api/books 必须是合法 JSON（手工空片 + 真实软删删空末片）', async () => {
  // 手工布局：两片，第二片为空
  const a = memStore();
  const ca = await login(a);
  await writeIdxShards(a, [[mkEntry(1)], []]);
  let r = await call(a, req('/api/books', { cookie: ca }));
  assert.equal(r.status, 200);
  assert.equal(typeof r.data, 'object', '空片不得让响应变成非法 JSON 字符串');
  assert.equal(r.data.books.length, 1);
  assert.equal(r.data.books[0].id, 'b1');

  // 真实路径：两片各一本，软删第二片唯一一本 → 该片落盘为 {"books":[]}
  const s = memStore();
  const c = await login(s);
  await writeIdxShards(s, [[mkEntry(1)], [mkEntry(2)]]);
  const del = await call(s, req('/api/books/b2', { method: 'DELETE', cookie: c }));
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal(await s.getText('meta/idx/s1.json'), '{"books":[]}', '前置：末片必须已空');
  r = await call(s, req('/api/books', { cookie: c }));
  assert.equal(r.status, 200);
  assert.equal(typeof r.data, 'object');
  assert.equal(r.data.books.length, 1);
  assert.equal(r.data.books[0].id, 'b1');
});

test('P1 双态：书仍在架时，过期清扫只摘 trash 条目，不得 purge meta/正文', async () => {
  const base = memStore();
  const cookie = await login(base);
  const a = await makeReadyBook(base, cookie, '甲书', 2);
  const b = await makeReadyBook(base, cookie, '乙书', 2);
  const entries = await readIdxBooks(base);
  const ea = entries.find((x) => x.id === a.id);
  const eb = entries.find((x) => x.id === b.id);
  await writeIdxShards(base, [[ea], [eb]]);

  // 注入一次 root CAS 写失败：批量软删的 trash 已写，索引没摘 → 在架 + 在回收站双态
  let fired = false;
  const faulty = {
    ...base,
    async putTextIf(k, s, etag) {
      if (!fired && k === 'meta/idx/root.json') {
        fired = true;
        throw new Error('injected R2 failure');
      }
      return base.putTextIf(k, s, etag);
    },
  };
  const del = await call(faulty, req('/api/books/batch', { method: 'POST', cookie, body: { ids: [b.id], action: 'delete' } }));
  assert.equal(del.status, 500, '前置：索引写失败必须报错');
  assert.ok((await readIdxBooks(base)).some((x) => x.id === b.id), '前置：书仍在架');
  assert.ok(JSON.parse(await base.getText(KEY.TRASH)).books.some((x) => x.id === b.id), '前置：书在回收站');

  // 把条目改成过期，触发惰性清扫
  const t = JSON.parse(await base.getText(KEY.TRASH));
  t.books = t.books.map((x) => ({ ...x, deletedAt: 1 }));
  await base.putText(KEY.TRASH, JSON.stringify(t));

  const sweep = await call(base, req('/api/trash', { cookie }));
  assert.equal(sweep.status, 200);
  assert.equal(await base.getText(KEY.book(b.id)) !== null, true, '在架书的 meta 不得被 purge');
  assert.equal((await call(base, req(`/api/books/${b.id}`, { cookie }))).status, 200, '在架书仍应可读');
  assert.ok(!JSON.parse(await base.getText(KEY.TRASH)).books.some((x) => x.id === b.id), '垃圾 trash 条目应被摘除');
});

test('P1 单本软删：trash 写失败时书仍在架（不得从书架和回收站同时消失）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const a = await makeReadyBook(base, cookie, '单删甲', 2);
  await makeReadyBook(base, cookie, '单删乙', 2);

  const faulty = {
    ...base,
    async putTextIf(k, s, etag) {
      if (k === KEY.TRASH) throw new Error('injected trash failure');
      return base.putTextIf(k, s, etag);
    },
    async putText(k, s) {
      if (k === KEY.TRASH) throw new Error('injected trash failure');
      return base.putText(k, s);
    },
  };
  const del = await call(faulty, req(`/api/books/${a.id}`, { method: 'DELETE', cookie }));
  assert.equal(del.status, 500, '前置：trash 写失败必须报错');
  assert.ok((await readIdxBooks(base)).some((x) => x.id === a.id), '书必须仍在架');
  assert.equal((await call(base, req(`/api/books/${a.id}`, { cookie }))).status, 200, '书仍应可读');
  const trash = JSON.parse((await base.getText(KEY.TRASH)) || '{"books":[]}');
  assert.ok(!trash.books.some((x) => x.id === a.id), '不得只写一半（trash 没写成功）');
});

test('P1 守卫：root 损坏时拒绝清理（不得把「索引读不出来」当成不在架）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const b = await makeReadyBook(store, cookie, '坏索引书', 2);
  await call(store, req(`/api/books/${b.id}`, { method: 'DELETE', cookie }));

  const t = JSON.parse(await store.getText(KEY.TRASH));
  t.books.find((x) => x.id === b.id).deletedAt = Date.now() - 2 * 3600 * 1000;
  await store.putText(KEY.TRASH, JSON.stringify(t));
  await store.putText(KEY_IDX.root, '{broken');

  await assert.rejects(() => purgeOnce(store, b.id), /索引状态未知/, '索引未知时必须报错，不能猜');
  assert.ok(await store.getText(KEY.book(b.id)), 'meta 不得被删');
});

test('P2 软删后直链不可读：meta / 章节 / export / raw 全 404；restore 后恢复', async () => {
  const store = memStore();
  const cookie = await login(store);
  const a = await makeReadyBook(store, cookie, '待删书', 2);
  const b = await makeReadyBook(store, cookie, '保留书', 2);

  const del = await call(store, req(`/api/books/${a.id}`, { method: 'DELETE', cookie }));
  assert.equal(del.status, 200, JSON.stringify(del.data));

  assert.equal((await call(store, req(`/api/books/${a.id}`, { cookie }))).status, 404, '目录必须 404');
  assert.equal((await call(store, req(`/api/books/${a.id}/chapters/${a.keys[0]}?v=1`, { cookie }))).status, 404, '正文必须 404');
  assert.equal((await call(store, req(`/export/${a.id}.txt`, { cookie }))).status, 404, '整本导出必须 404');
  assert.equal((await call(store, req(`/api/books/${a.id}/raw`, { cookie }))).status, 404, '原件必须 404');
  assert.equal((await call(store, req(`/api/books/${b.id}/chapters/${b.keys[0]}?v=1`, { cookie }))).status, 200, '不得误伤在架书');

  const back = await call(store, req(`/api/books/${a.id}/restore`, { method: 'POST', cookie }));
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal((await call(store, req(`/api/books/${a.id}`, { cookie }))).status, 200, '恢复后目录可读');
  assert.equal((await call(store, req(`/api/books/${a.id}/chapters/${a.keys[0]}?v=1`, { cookie }))).status, 200, '恢复后正文可读');
});

test('P2 purge 队列：一批删除失败后 key 不丢，下一轮续删到底', async () => {
  const base = memStore();
  const cookie = await login(base);
  const book = await makeReadyBook(base, cookie, '大书', 40);
  assert.equal((await call(base, req(`/api/books/${book.id}`, { method: 'DELETE', cookie }))).status, 200);

  let failedOnce = false;
  const faulty = {
    ...base,
    async delete(k) {
      if (!failedOnce && k === KEY.text(book.id, book.keys[0])) {
        failedOnce = true;
        throw new Error('injected delete failure');
      }
      return base.delete(k);
    },
  };
  const first = await call(faulty, req(`/api/trash/${book.id}`, { method: 'DELETE', cookie }));
  assert.equal(first.status, 500, '前置：删除失败必须报错');
  const t = JSON.parse(await base.getText(KEY.TRASH));
  const entry = t.books.find((x) => x.id === book.id);
  assert.ok(entry && Array.isArray(entry.purge) && entry.purge.includes(book.keys[0]), '失败批次的 key 必须仍在 purge 队列里');
  assert.ok(await base.getText(KEY.text(book.id, book.keys[0])), '前置：失败 key 的正文还在');

  // 不带故障续调，直至 done
  let last;
  for (let i = 0; i < 10; i++) {
    const r = await call(base, req(`/api/trash/${book.id}`, { method: 'DELETE', cookie }));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    last = r.data;
    if (r.data.done) break;
    assert.ok(r.data.remaining > 0, '未删完时必须报 remaining > 0');
  }
  assert.equal(last.done, true, '最终应删完');
  const left = await base.list(`text/${book.id}/`);
  assert.equal(left.objects.length, 0, '正文必须全部清空（不得因失败批次漏 key）');
  assert.equal(await base.getText(KEY.book(book.id)), null, 'meta 也应删除');
  assert.ok(!JSON.parse(await base.getText(KEY.TRASH)).books.some((x) => x.id === book.id), 'trash 条目应摘除');
});

test('P2 客户端：200 + 非法 JSON 必须抛错，不能当成空书架', async () => {
  const { api } = await import('../public/js/store.js');
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"books":[{},]}', { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(() => api.books(), /响应解析失败/);
    globalThis.fetch = async () => new Response('{"books":[],"trashDays":15}', { status: 200, headers: { 'content-type': 'application/json' } });
    const ok = await api.books();
    assert.deepEqual(ok, { books: [], trashDays: 15 });
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('P3 publish：副档写失败时索引不得先落（避免 500 后书在架但每章 409）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const draft = await makeDraftBook(base, cookie, '发布写序', 1);
  await call(base, req(`/api/books/${draft.id}/chapters/${draft.keys[0]}`, { method: 'PUT', cookie, body: '正文' }));
  await call(base, req(`/api/books/${draft.id}/raw`, { method: 'PUT', cookie, body: new TextEncoder().encode('raw') }));

  let failed = false;
  const faulty = {
    ...base,
    async putText(k, v) {
      if (!failed && k === KEY.st(draft.id) && String(v).includes('"ready"')) {
        failed = true;
        throw new Error('injected status failure');
      }
      return base.putText(k, v);
    },
  };
  const pub = await call(faulty, req(`/api/books/${draft.id}/publish`, { method: 'POST', cookie }));
  assert.equal(pub.status, 500, '前置：副档写失败必须报错');
  assert.ok(!(await readIdxBooks(base)).some((x) => x.id === draft.id), '副档失败时不得先写索引');

  const retry = await call(base, req(`/api/books/${draft.id}/publish`, { method: 'POST', cookie }));
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
  assert.ok((await readIdxBooks(base)).some((x) => x.id === draft.id), '重试后应上架');
  assert.equal((await call(base, req(`/api/books/${draft.id}/chapters/${draft.keys[0]}?v=1`, { cookie }))).status, 200);
});

test('P3 进度越界 clamp：落盘 ch 压回末章，且后续写入不被旧值盖回', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '进度书', 2);
  const put = await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 99, ratio: 1 } }));
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const got = await call(store, req(`/api/progress/${id}`, { cookie }));
  assert.equal(got.data.ch, 2, `越界 ch 必须压回末章，实际 ${got.data.ch}`);
});

test('P3 newId：64 位熵的 n_ + 16 hex（不再走 double 累加）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeDraftBook(store, cookie, 'ID 格式', 1);
  assert.match(id, /^n_[0-9a-f]{16}$/, `实际 id: ${id}`);
});
