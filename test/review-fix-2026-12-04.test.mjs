/* review-fix-2026-12-04.test.mjs — 本轮 P1/P2/P3 收口与二次审计的回归用例
 *
 * 覆盖最容易再次退化的行为：
 *   1. 建书草稿的目录 GET 必须 409（上传探针依赖错误码区分 creating / missing）；
 *   2. root.map 滞后/损坏时，ready 书的目录 / 正文 / 原件 / 进度不得被误判 404；
 *   3. 索引分片不完整时读接口 503，不能把在架书判成删除；
 *   4. PATCH 的 meta 已落盘但索引写失败时，不得回 500；
 *   5. 插章 opId 回放撞并发删章不得留下孤儿正文；
 *   6. buildBookPayload 超章节上限时 wordCount 必须按**实际收下的章**重算，不能虚高。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY, KEY_IDX } from '../src/core/const.js';
import { CHAPTER_MAX } from '../public/js/shared-const.js';
import { memStore, req, call, login, makeDraftBook, makeReadyBook } from './_harness.mjs';

const mj = async (store, id) => JSON.parse(await store.getText(KEY.book(id)));

test('建书草稿 GET 目录：返回 409「更新中」，不能伪装成 404 missing', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeDraftBook(store, cookie, '草稿探针书', 1);
  const r = await call(store, req(`/api/books/${id}`, { cookie }));
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.match(String(r.data.error), /更新中|稍后/);
});

test('root.map 滞后：ready 书的目录 / 正文 / 原件 / 进度仍可读（不得误判删除）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id, keys } = await makeReadyBook(store, cookie, '根指针滞后书', 2);
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 1, ratio: 0.5 } }));

  // 只从 root.map 摘掉这本书，分片文件里仍保留它 —— 模拟 root 写失败 / 旧 root 覆盖新 root。
  const root = JSON.parse(await store.getText('meta/idx/root.json'));
  delete root.map[id];
  await store.putText('meta/idx/root.json', JSON.stringify(root));

  const meta = await call(store, req(`/api/books/${id}`, { cookie }));
  assert.equal(meta.status, 200, '目录不能被 root 滞后误杀：' + JSON.stringify(meta.data));
  assert.equal(meta.data.chapters.length, 2);

  const ch = await call(store, req(`/api/books/${id}/chapters/${keys[0]}`, { cookie }));
  assert.equal(ch.status, 200, '正文不能被 root 滞后误杀：' + JSON.stringify(ch.data));
  assert.equal(ch.data, '第' + keys[0] + '章正文');
  assert.equal(ch.headers.get('cache-control'), 'private, no-store', '章节正文不得被浏览器 HTTP 缓存');

  const raw = await call(store, req(`/api/books/${id}/raw`, { cookie }));
  assert.equal(raw.status, 200, '原件不能被 root 滞后误杀');

  const prog = await call(store, req(`/api/progress/${id}`, { cookie }));
  assert.equal(prog.status, 200, '进度不能被 root 滞后误杀：' + JSON.stringify(prog.data));
  assert.equal(prog.data.ch, 1);
  assert.ok(Math.abs(prog.data.ratio - 0.5) < 1e-6);
});

test('buildBookPayload 超过章节上限：wordCount 按实际收下的章重算，不把截掉的字数算进去', async () => {
  const { buildBookPayload } = await import('../public/js/upload/payload.js');
  const chapters = Array.from({ length: CHAPTER_MAX + 3 }, (_, i) => ({
    title: '第' + (i + 1) + '章',
    content: '字'.repeat(10),
  }));
  const p = buildBookPayload({ title: '超限书', chapters, words: 999999 });
  assert.equal(p.chapters.length, CHAPTER_MAX, '章表截断到单本上限');
  assert.equal(p.wordCount, p.chapters.length * 10, `wordCount 必须只算收下的 ${p.chapters.length} 章，实际 ${p.wordCount}`);
});

test('建书 meta 必须带 chapterCount（书架/发布前后一致）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeDraftBook(store, cookie, '章数镜像书', 3);
  const meta = await mj(store, id);
  assert.equal(meta.chapterCount, 3);
});

test('插章幂等：同一 opId 重试只落一章，正文可读、章表/字数不再增长', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id, keys } = await makeReadyBook(store, cookie, '插章幂等书', 2);
  const before = await mj(store, id);
  const body = { after: keys[0], title: '新章', content: '插入正文', opId: '0123456789abcdef' };
  const r1 = await call(store, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body }));
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.key, 'i0123456789abcdef');
  const r2 = await call(store, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body }));
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(r2.data.replayed, true);
  assert.equal(r2.data.key, r1.data.key);
  const after = await mj(store, id);
  assert.equal(after.chapters.length, before.chapters.length + 1, '重试不得插第二根空章');
  assert.equal(after.wordCount, before.wordCount + 4, '重试不得重复加字数');
  assert.equal(after.chapters.findIndex((c) => c.key === r1.data.key), before.chapters.indexOf(before.chapters.find((c) => c.key === keys[0])) + 1);
  const txt = await call(store, req(`/api/books/${id}/chapters/${r1.data.key}`, { cookie }));
  assert.equal(txt.status, 200);
  assert.equal(txt.data, '插入正文');
});

test('插章幂等：同一 opId 并发双击只落一章（CAS 重放短路）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id, keys } = await makeReadyBook(store, cookie, '插章并发书', 2);
  const before = await mj(store, id);
  const body = { after: keys[0], title: '新章', content: '并发正文', opId: 'fedcba9876543210' };
  const [a, b] = await Promise.all([
    call(store, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body })),
    call(store, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body })),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(b.status, 200, JSON.stringify(b.data));
  assert.equal(a.data.key, b.data.key);
  const after = await mj(store, id);
  assert.equal(after.chapters.length, before.chapters.length + 1);
  assert.equal(after.chapters.filter((c) => c.key === a.data.key).length, 1);
  assert.equal(after.wordCount, before.wordCount + 4);
});

test('root.map 滞后：就地编辑和插章也不能被误判 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id, keys } = await makeReadyBook(store, cookie, '根指针滞后编辑书', 2);
  const root = JSON.parse(await store.getText('meta/idx/root.json'));
  delete root.map[id];
  await store.putText('meta/idx/root.json', JSON.stringify(root));

  const patch = await call(store, req(`/api/books/${id}/chapters/${keys[0]}`, {
    method: 'PATCH',
    cookie,
    body: { title: '改过的第一章', content: '改过的正文' },
  }));
  assert.equal(patch.status, 200, '就地编辑不能被 root 滞后误杀：' + JSON.stringify(patch.data));

  const ins = await call(store, req(`/api/books/${id}/chapters/insert`, {
    method: 'POST',
    cookie,
    body: { after: keys[0], title: '插入章', content: '插入正文' },
  }));
  assert.equal(ins.status, 200, '插章不能被 root 滞后误杀：' + JSON.stringify(ins.data));
  const meta = await mj(store, id);
  assert.equal(meta.chapters.length, 3);
  assert.equal(meta.chapters.find((c) => c.key === keys[0]).title, '改过的第一章');
});

test('root.map 滞后且索引分片不完整：目录返回 503，不能误判 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '分片不完整书', 1);
  const root = JSON.parse(await store.getText('meta/idx/root.json'));
  root.shards = 2;
  delete root.map[id];
  await store.putText('meta/idx/root.json', JSON.stringify(root));

  const r = await call(store, req(`/api/books/${id}`, { cookie }));
  assert.equal(r.status, 503, '索引不完整时必须 503，不能把在架书判成 404：' + JSON.stringify(r.data));
});

test('PATCH 元信息：索引写失败不能把已落盘的 meta 报成 500', async () => {
  const base = memStore();
  let failShard = false;
  const store = {
    ...base,
    async putTextIf(k, v, etag) {
      if (failShard && k === KEY_IDX.shard(0)) {
        failShard = false;
        throw new Error('inject index write failure');
      }
      return base.putTextIf(k, v, etag);
    },
  };
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '索引失败书', 1);
  failShard = true;
  const r = await call(store, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { title: '已改名' } }));
  assert.equal(r.status, 503, 'meta 已保存但索引未同步，必须返回可重试状态而不是 500：' + JSON.stringify(r.data));
  assert.equal(r.data.indexPending, true);
  assert.equal((await mj(store, id)).title, '已改名');
});

test('插章 opId 回放与并发删章交错：不得把正文写回已删除的 key', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id, keys } = await makeReadyBook(base, cookie, '回放竞态书', 2);
  const body = { after: keys[0], title: '回放章', content: '回放正文', opId: 'abcdef0123456789' };
  const first = await call(base, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body }));
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const key = first.data.key;

  let injected = false;
  const store = {
    ...base,
    async putText(k, v) {
      if (!injected && k === KEY.text(id, key)) {
        injected = true;
        const meta = JSON.parse(await base.getText(KEY.book(id)));
        meta.chapters = meta.chapters.filter((c) => c.key !== key);
        meta.chapterCount = meta.chapters.length;
        await base.putText(KEY.book(id), JSON.stringify(meta));
      }
      return base.putText(k, v);
    },
  };
  const again = await call(store, req(`/api/books/${id}/chapters/insert`, { method: 'POST', cookie, body }));
  assert.equal(again.status, 409, '章节已被删掉，回放不能谎报成功：' + JSON.stringify(again.data));
  const after = await mj(store, id);
  assert.equal(after.chapters.some((c) => c.key === key), false);
  assert.equal(store._map.has(KEY.text(id, key)), false, '回放写出的孤儿正文必须被回收');
});

test('书架索引不包含备注：前端搜索不得承诺备注可搜', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '备注索引书', 1);
  await call(store, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { note: '独特备注词' } }));
  const r = await call(store, req('/api/books', { cookie }));
  const b = r.data.books.find((x) => x.id === id);
  assert.ok(b, '书必须在书架里');
  assert.equal(Object.prototype.hasOwnProperty.call(b, 'note'), false, '备注正文不应进入书架索引');
});
