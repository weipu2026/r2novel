/* OPDS 2026-12-10：目录 ETag/304、搜索 feed、动态 SVG 封面。
 *
 * 这三个能力的共同前提是「鉴权之后才谈缓存」：目录里全是私人书名，任何一条 304/缓存
 * 路径都不能绕过 opdsAuth —— 本文件的用例都从「未认证必须 401」开始钉这条线。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { memStore, req, call, login, makeReadyBook, makeDraftBook, countStore, writeIdxShards, ENV } from './_harness.mjs';
import { handleRequest } from '../src/router.js';

const basic = (u, p) => 'Basic ' + Buffer.from(u + ':' + p).toString('base64');

/** 合成索引条目：只给目录需要的字段（不走 API，避开标题清洗，方便验转义） */
const entry = (id, title, extra = {}) => ({
  id,
  title,
  author: '作者',
  tags: [],
  chapterCount: 2,
  wordCount: 20,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...extra,
});

test('目录：带 ETag，条件请求命中 304（0 字节）', async () => {
  const store = memStore();
  const cookie = await login(store);
  await makeReadyBook(store, cookie, '书一', 2);

  const cs = countStore(store);
  const r1 = await call(cs, req('/opds', { cookie }));
  assert.equal(r1.status, 200, r1.text);
  const etag = r1.headers.get('etag');
  assert.ok(etag && /^".+"$/.test(etag), '目录必须带 ETag（否则客户端永远发不出 If-None-Match）');
  assert.equal(r1.headers.get('cache-control'), 'private, no-cache', 'no-store 会让浏览器不存响应，304 永远不触发');

  const r2 = await call(cs, req('/opds', { cookie, headers: { 'if-none-match': etag } }));
  assert.equal(r2.status, 304, 'ETag 未变必须 304');
  assert.equal(r2.text, '', '304 不能带 body');
});

test('目录：改书名（只动分片）后 ETag 必须变，旧 ETag 不得再 304', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '旧书名', 2);
  const r1 = await call(store, req('/opds', { cookie }));
  const old = r1.headers.get('etag');

  const p = await call(store, req('/api/books/' + id, { method: 'PATCH', cookie, body: { title: '新书名' } }));
  assert.equal(p.status, 200, JSON.stringify(p.data));

  const r2 = await call(store, req('/opds', { cookie, headers: { 'if-none-match': old } }));
  assert.equal(r2.status, 200, 'root.json 没变但分片变了，只看 root 的指纹在这里会误判 304');
  assert.match(r2.text, /新书名/);
  assert.notEqual(r2.headers.get('etag'), old);
});

test('目录：不同页的 ETag 必须不同（salt 含页码）', async () => {
  const store = memStore();
  await writeIdxShards(store, [
    Array.from({ length: 100 }, (_, i) => entry('a' + i, '第一页书' + i)),
    Array.from({ length: 100 }, (_, i) => entry('b' + i, '第二页书' + i)),
  ]);
  const cookie = await login(store);
  const p1 = await call(store, req('/opds', { cookie }));
  const p2 = await call(store, req('/opds?p=2', { cookie }));
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.notEqual(p1.headers.get('etag'), p2.headers.get('etag'), '同一 ETag 覆盖不同 body = 客户端拿到错页');
});

test('目录：条目带封面与搜索链接（OPDS 1.2 约定）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '有封面的书', 2);
  const r = await call(store, req('/opds', { cookie }));
  assert.match(r.text, /rel="http:\/\/opds-spec\.org\/image"/);
  assert.match(r.text, new RegExp(`href="/cover/${id}\\.svg"`));
  assert.match(r.text, /rel="search" href="\/opds\/search\?q=\{searchTerms\}"/);
});

test('搜索：按书名 / 作者 / 标签过滤，空词返回空结果', async () => {
  const store = memStore();
  const cookie = await login(store);
  await makeReadyBook(store, cookie, '星辰变', 2, ['玄幻']);
  const b = await makeReadyBook(store, cookie, '都市之王', 2, ['都市']);
  await call(store, req('/api/books/' + b.id, { method: 'PATCH', cookie, body: { author: '天蚕土豆' } }));

  const q = async (s) => call(store, req('/opds/search?q=' + encodeURIComponent(s), { cookie }));
  const count = (t) => (t.match(/<entry>/g) || []).length;

  const byTitle = await q('星辰');
  assert.equal(byTitle.status, 200);
  assert.equal(count(byTitle.text), 1, '书名命中只该有 1 条');
  assert.match(byTitle.text, /星辰变/);

  const byAuthor = await q('天蚕');
  assert.equal(count(byAuthor.text), 1, '作者命中只该有 1 条');
  assert.match(byAuthor.text, /都市之王/);

  const byTag = await q('玄幻');
  assert.equal(count(byTag.text), 1, '标签命中只该有 1 条');

  const none = await q('不存在的关键词');
  assert.equal(none.status, 200);
  assert.equal(count(none.text), 0);

  const empty = await q('');
  assert.equal(count(empty.text), 0, '空搜索词不能退化成「第二个目录」');
});

test('搜索：self 链接带 q 且分页不丢词', async () => {
  const store = memStore();
  await writeIdxShards(store, [
    Array.from({ length: 120 }, (_, i) => entry('s' + i, '测试书' + i)),
  ]);
  const cookie = await login(store);
  const r = await call(store, req('/opds/search?q=' + encodeURIComponent('测试书'), { cookie }));
  assert.equal(r.status, 200);
  assert.equal((r.text.match(/<entry>/g) || []).length, 100, '每页 100 条');
  assert.match(r.text, /rel="next" href="\/opds\/search\?q=%E6%B5%8B%E8%AF%95%E4%B9%A6&amp;p=2"/);
});

test('搜索：空结果也有自洽的 feed（不是 404/500）', async () => {
  const store = memStore();
  const cookie = await login(store);
  await makeReadyBook(store, cookie, '唯一一本书', 2);
  const r = await call(store, req('/opds/search?q=' + encodeURIComponent('查无此书'), { cookie }));
  assert.equal(r.status, 200);
  assert.match(r.text, /<feed /);
  assert.match(r.text, /rel="self"/);
});

test('封面：SVG 输出、标题转义、未认证 401、草稿/已删 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '普通封面', 2);

  const ok = await call(store, req(`/cover/${id}.svg`, { cookie }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.match(ok.text, /^<svg /);
  assert.match(ok.text, /普通封面/);

  // 建书接口会剥掉 <> 引号（safeStr），要验转义只能直接写 meta + 索引
  const xid = 'xss-cover-1';
  await store.putText(
    `meta/${xid}.json`,
    JSON.stringify({ id: xid, title: '<b>&"封面', author: 'a<b>', status: 'ready', chapters: [{ key: '1', title: 'c' }], wordCount: 10 })
  );
  await writeIdxShards(store, [[entry(xid, '<b>&"封面')]]);
  const esc = await call(store, req(`/cover/${xid}.svg`, { cookie }));
  assert.equal(esc.status, 200);
  assert.match(esc.text, /&lt;b&gt;&amp;&quot;封面/, '书名里的 XML 元字符必须转义（否则封面直接坏掉）');
  assert.ok(!esc.text.includes('<b>'), '不得把原始尖括号写进 SVG');

  const anon = await call(store, req(`/cover/${id}.svg`));
  assert.equal(anon.status, 401, '封面含书名，必须鉴权');

  const ghost = await call(store, req('/cover/nope.svg', { cookie }));
  assert.equal(ghost.status, 404);

  const draft = await makeDraftBook(store, cookie, '草稿书');
  const d = await call(store, req(`/cover/${draft.id}.svg`, { cookie }));
  assert.equal(d.status, 404, '草稿/更新中的书不能出封面（等于泄露书名）');
});

test('封面：删进回收站后立刻 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '即将删除', 2);
  assert.equal((await call(store, req(`/cover/${id}.svg`, { cookie }))).status, 200);
  await call(store, req('/api/books/' + id, { method: 'DELETE', cookie }));
  assert.equal((await call(store, req(`/cover/${id}.svg`, { cookie }))).status, 404);
});

test('大库（19 片）同样能用内容哈希做 304，且不额外发 head', async () => {
  const store = memStore();
  const groups = Array.from({ length: 19 }, (_, n) => [entry('g' + n, '第' + n + '本')]);
  await writeIdxShards(store, groups);
  const cookie = await login(store);
  const cs = countStore(store);
  const r = await call(cs, req('/opds', { cookie }));
  assert.equal(r.status, 200);
  assert.equal(cs._count.head, 0, 'ETag 走内容哈希，不该为它发 head 探针');
  const etag = r.headers.get('etag');
  assert.ok(etag && etag.startsWith('"'), '必须发 ETag');

  const r2 = await call(cs, req('/opds', { cookie, headers: { 'if-none-match': etag } }));
  assert.equal(r2.status, 304);
  assert.equal(r2.text, '');
});

test('Basic 认证：封面命中 isolate 记忆不再写盘，目录仍走完整防爆破', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '鉴权书', 2);
  const auth = { authorization: basic('任意用户名', 'test-pass') };
  const cs = countStore(store);
  await call(cs, req(`/cover/${id}.svg`, { headers: auth }));
  const afterFirst = { ...cs._count };
  await call(cs, req(`/cover/${id}.svg`, { headers: auth }));
  assert.equal(cs._count.put - afterFirst.put, 0, '已验证过的口令不该为每张封面再写两次 brute.json');

  // 目录/导出刻意不开这条捷径：锁定期内「正确口令也 429」的语义不能被鉴权记忆绕开
  await call(cs, req('/opds', { headers: auth }));
  assert.ok(cs._count.put - afterFirst.put > 0, '目录必须仍走 bruteTry（预留）');
});

test('缓存命中：副本里的 ETag 能直接支撑 304（不再读分片）', async () => {
  const store = memStore();
  const cookie = await login(store);
  await makeReadyBook(store, cookie, '缓存命中书', 2);
  const CT = 'application/atom+xml; profile=opds-catalog; kind=acquisition; charset=utf-8';
  const tag = '"cached-tag-1"';
  const prev = globalThis.caches;
  globalThis.caches = {
    default: {
      async match() {
        return new Response('<feed/>', { status: 200, headers: { 'content-type': CT, 'cache-control': 'max-age=60', etag: tag } });
      },
      async put() {},
    },
  };
  try {
    const cs = countStore(store);
    const r = await call(cs, req('/opds', { cookie, headers: { 'if-none-match': tag } }));
    assert.equal(r.status, 304, '命中副本带着 ETag 时，条件请求必须直接 304');
    assert.equal(r.text, '');
    assert.equal(cs._count.get, 1, '只读 root 探针；分片一个都不该读');
    assert.equal(cs._count.head, 0);

    const r2 = await call(cs, req('/opds', { cookie }));
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('etag'), tag, '命中路径也要把 ETag 回给客户端，下一次才能 304');
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});

/* ── 长书导出：原件兜底（2026-12-10）────────────────────────────────────
 * 逐章流式导出受「50 子请求」硬顶约束，只能到 40 章；中文网文基本都超过。
 * 兜底走 raw/<id>.txt（上传原件）：1 次读、无章数上限。代价是内容为上传原文，
 * 因此必须能被区分（x-export-source），且短书不许走这条路（站内正文才是干净版）。 */

test('长书（>40 章）有原件：直接流原件，不再逐章读', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '长书', 41);

  const cs = countStore(store);
  const r = await call(cs, req(`/export/${id}.txt`, { cookie }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.text, 'raw-长书', '必须原样吐原件，不许拼站内正文');
  assert.equal(r.headers.get('x-export-source'), 'raw', '要能被识别为原件（排查排版差异）');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-type'), /^text\/plain; charset=utf-8$/);
  // 只许开 1 次流（原件本身）；逐章拼章会是 41 次 openRead —— 用 open 计数钉住，不能用 get
  assert.equal(cs._count.open, 1, `41 章不该逐章开流（实际 ${cs._count.open} 次）`);
  assert.equal(cs._count.bytes, 0, '流式转发，不许把整本读进内存');
});

test('长书（>40 章）无原件：仍 409 并指路网页端', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '无原件', 41);
  await store.delete('raw/' + id + '.txt');

  const r = await call(store, req(`/export/${id}.txt`, { cookie }));
  assert.equal(r.status, 409);
  assert.match(r.data.error, /没有原件可兜底/);
});

test('短书不受影响：≤40 章仍走站内正文，不读原件', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '短书', 5);

  const cs = countStore(store);
  const r = await call(cs, req(`/export/${id}.txt`, { cookie }));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-export-source'), null, '短书必须给站内正文（干净版），不能拿原件顶');
  assert.match(r.text, /^短书\n作者：作者\n共 5 章/, '仍是流式拼章的书头');
  assert.ok(!r.text.includes('raw-'), '不许混入原件内容');
  assert.equal(cs._count.open, 5, '短书必须逐章开流（5 章 = 5 次）');
});

test('原件编码探测：GBK 标 gbk、UTF-8 BOM 剥掉', async () => {
  const store = memStore();
  const cookie = await login(store);

  const { id: gbkId } = await makeReadyBook(store, cookie, 'GBK书', 41);
  // 「中文\n」的 GBK 字节：合法 UTF-8 解不出来 → 必须标 gbk，否则阅读器整本乱码
  await store.putBytes('raw/' + gbkId + '.txt', new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x0a]));
  const g = await call(store, req(`/export/${gbkId}.txt`, { cookie }));
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('content-type'), 'text/plain; charset=gbk');

  const { id: bomId } = await makeReadyBook(store, cookie, 'BOM书', 41);
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('正文')]);
  await store.putBytes('raw/' + bomId + '.txt', withBom);
  const b = await call(store, req(`/export/${bomId}.txt`, { cookie }));
  assert.equal(b.headers.get('content-type'), 'text/plain; charset=utf-8');
  // ⚠️ 不能用 b.text 验 BOM：Response.text() 的解码器会**自动吞掉** BOM，剥不剥都看不出来。
  // 必须看原始字节 —— 用户下载到磁盘的是字节，BOM 会在部分阅读器里显示成方块。
  const res = await handleRequest(req(`/export/${bomId}.txt`, { cookie }), ENV, store);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.equal(bytes.length, 6, '「正文」两字 = 6 字节；9 字节说明 BOM 没剥');
  assert.notEqual(bytes[0], 0xef, 'UTF-8 BOM 必须剥掉');
});

test('编码探测：4KB 边界正好切在多字节字符中间，仍判 UTF-8', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '边界书', 41);
  // 4095 个 ASCII + 一个 3 字节汉字 = 4098 字节：subarray(0,4096) 正好切在汉字中间。
  // 不带 {stream:true} 时 fatal 会因尾部不完整而抛错 → 误判成 gbk（这条用例钉住它）。
  const buf = new Uint8Array(4098);
  buf.fill(0x41, 0, 4095);
  buf.set([0xe6, 0xad, 0xa3], 4095); // 「正」
  await store.putBytes('raw/' + id + '.txt', buf);
  const r = await call(store, req(`/export/${id}.txt`, { cookie }));
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8', '截断在字符中间不得误判为 GBK');
});

/* ── 审计补充（2026-12-10 下午自审）────────────────────────────────────── */

test('缓存键必须区分目录与空搜索：先目录后空搜索不得命中目录副本', async () => {
  const store = memStore();
  const cookie = await login(store);
  await makeReadyBook(store, cookie, '书甲', 2);
  const saved = new Map();
  const prev = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(k) {
        return saved.get(k.url) || null;
      },
      async put(k, r) {
        saved.set(k.url, new Response(await r.text(), { status: 200, headers: r.headers }));
      },
    },
  };
  try {
    const cat = await call(store, req('/opds', { cookie }));
    assert.equal((cat.text.match(/<entry>/g) || []).length, 1, '目录应有 1 条');
    // 空搜索词必须是空结果。两者 q 都是空串 —— 键若不区分类型，这里会命中目录副本返回全库。
    const emp = await call(store, req('/opds/search?q=', { cookie }));
    assert.equal(emp.status, 200);
    assert.equal((emp.text.match(/<entry>/g) || []).length, 0, '空搜索命中了目录缓存 → 搜索退化成第二个目录');
    assert.match(emp.text, /搜索「」/, '空搜索的 feed 标题应标明是搜索');
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});

test('封面：书名末字是 emoji 时不得切出孤立代理项（U+FFFD）', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 34 个全角字 + emoji + 1 字：emoji 正好落在第 5 行末尾，触发「截断最后一行加省略号」
  const { id } = await makeReadyBook(store, cookie, '一'.repeat(34) + '😀' + '一', 2);
  const r = await call(store, req(`/cover/${id}.svg`, { cookie }));
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('\uFFFD'), '书名末尾的 emoji 被切掉一半（孤立代理项会编码成 U+FFFD，封面显示 �）');
  assert.match(r.text, /…<\/text>/, '超长书名仍应以省略号结尾');
});

test('封面：emoji 落在折行处不得被劈成两半（按 UTF-16 单元遍历的回归）', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 7.2em 行宽：'六字书名测试a' 7×1 + 0.56 = 7.56 → 第 1 行满，紧随其后的 emoji 正好跨行
  const { id } = await makeReadyBook(store, cookie, '六字书名测试a😀😀😀😀😀😀😀😀', 2);
  const r = await call(store, req(`/cover/${id}.svg`, { cookie }));
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('\uFFFD'), '折行处 emoji 被拆成孤立代理项 → 封面出现 �');
  assert.ok(r.text.includes('😀'), '书名里的 emoji 应原样保留');
});

test('封面：root.map 滞后（片里有、map 缺）不得把在架书误判 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '滞后书', 2);
  // 复刻 root 滞后：书仍在 s0 片里，root.map 却少了这一条（indexHas 会直接返回 false）
  const shard = JSON.stringify({ books: [entry(id, '滞后书')] });
  await store.putText('meta/idx/s0.json', shard);
  await store.putText('meta/idx/s0.json.bak', shard);
  const root = JSON.stringify({ v: 2, shards: 1, map: {} });
  await store.putText('meta/idx/root.json', root);
  await store.putText('meta/idx/root.json.bak', root);

  const r = await call(store, req(`/cover/${id}.svg`, { cookie }));
  assert.equal(r.status, 200, 'root.map 漏项时须与 apiBookMeta 同款全量确认，不能直接 404');
  const ex = await call(store, req(`/export/${id}.txt`, { cookie }));
  assert.notEqual(ex.status, 404, '/export 与 /cover 共用同一在架判据');
});
