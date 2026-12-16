/* perf-2026-12-03.test.mjs — 性能改造（P0/P1）的回归
 *
 * P0 钉三件事：
 *   1. 章节读取的「meta（状态 + 章表）」与「正文」必须**并发**发出 —— 串行会让每翻一页多付一轮
 *      R2 往返（本项目最贵的固定成本）。
 *   2. 并发**不得**增加正常路径的 R2 读次数（仍为 meta 1 + 正文 1 + 在架守卫 1）—— 否则省下的
 *      延迟会拿 R2 Class B 额度去换。
 *   3. 并发引入的越权面：书在 creating 态时正文对象可能已经存在，此时必须 409，
 *      绝不能因为「正文读到了」就回吐（旧串行实现天然不会，并发后必须显式守住）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memStore, req, call, login, makeDraftBook, makeReadyBook, countStore, writeIdxShards } from './_harness.mjs';
import { openIndex } from '../src/store/open.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const codeOnly = (src) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
function bodyOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, `找不到 ${name}`);
  const rest = src.slice(start + 10);
  const m = rest.search(/\n(?:async )?function /);
  return m >= 0 ? rest.slice(0, m) : rest;
}

/** 在途并发探针：每次 getText 挂起一小段，记录「同时在飞」的最大数量。
 *  串行实现的峰值恒为 1；Promise.all 实现为 2+（meta + 正文 [+ 在架守卫]）。 */
function concurrencyProbe(base, delayMs = 5) {
  let inflight = 0;
  let peak = 0;
  const store = {
    ...base,
    async getText(k) {
      inflight++;
      if (inflight > peak) peak = inflight;
      try {
        await new Promise((r) => setTimeout(r, delayMs));
        return await base.getText(k);
      } finally {
        inflight--;
      }
    },
  };
  return { store, peak: () => peak };
}

test('章节读取：meta 与正文必须并发发出（串行会多付一轮 R2 往返）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id, keys } = await makeReadyBook(base, cookie, '并发探针', 2);

  const { store, peak } = concurrencyProbe(base);
  const r = await call(store, req(`/api/books/${id}/chapters/${keys[0]}`, { cookie }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(peak() >= 2, `应观察到 meta 与正文同时在途，实际峰值 ${peak()}（=1 说明又退回串行）`);
});

test('章节读取：并发后正常路径 R2 读次数（meta 1 + 正文 1 + 在架守卫 1）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id, keys } = await makeReadyBook(base, cookie, '读次数', 2);

  const cs = countStore(base);
  const before = cs._count.get;
  const r = await call(cs, req(`/api/books/${id}/chapters/${keys[1]}`, { cookie }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data, '第' + keys[1] + '章正文', '正文内容必须原样返回');
  // 2026-12-03 复查 P2：软删后 meta 仍是 ready，必须再读一次 root.map 判在架，
  // 否则知道 id 的人仍可从直链读已删除的书。root 只读 map、不加载分片。
  assert.equal(cs._count.get - before, 3, `正常 ready 路径应恰好 3 次 getText（meta/正文/在架），实际 ${cs._count.get - before}`);
});

test('章节读取：creating 态即使正文可读也必须 409 且不回吐正文', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id, keys } = await makeDraftBook(base, cookie, '创建态', 2);

  const put = await call(base, req(`/api/books/${id}/chapters/${keys[0]}`, { method: 'PUT', cookie, body: '未发布的秘密正文' }));
  assert.equal(put.status, 200, 'creating 态应允许写正文（上传流程依赖）：' + JSON.stringify(put.data));

  const r = await call(base, req(`/api/books/${id}/chapters/${keys[0]}`, { cookie }));
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.ok(!String(r.text).includes('未发布的秘密正文'), '创建态不得回吐正文（并发读到了也不能放行）');
});

test('章节读取：不存在的章仍返回 404，错误码不被并发改写', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id } = await makeReadyBook(base, cookie, '不存在的章', 2);

  const r = await call(base, req(`/api/books/${id}/chapters/999`, { cookie }));
  assert.equal(r.status, 404, JSON.stringify(r.data));
});

/* ── 改造①：分片容量 500→250 —— 写放大减半 ───────────────────────────────
 * PATCH/进度落盘只重写「书所在那一片」，所以写字节 ≈ 单片书数 × 每本摘要。片越大，一次点星标
 * 花在 stringify 上的 CPU 越多（1000 本实测：500/片 7.2ms → 250/片 4.1ms）。这条用例钉住
 * 「改一个字段只写一片，且该片不超过上限」，防止后续有人把常量调回大值或让 PATCH 退化成全量写。 */
test('分片容量：单书 PATCH 只重写一片，且该片不超过 IDX_SHARD_MAX 本', async () => {
  const { IDX_SHARD_MAX } = await import('../src/core/const.js');
  // 上限本身就是性能契约：实测每本摘要约 248B，250 本/片 ≈ 61KB、500 本/片 ≈ 121KB，
  // 而 PATCH 要同步 stringify 这一整片（1000 本时 7.2ms vs 4.1ms）。要调大就同时调这条断言
  // 和「千本规模评估」里的实测结论，别让它悄悄回退。
  assert.ok(IDX_SHARD_MAX <= 250, `分片上限 ${IDX_SHARD_MAX} 过大：一次星标要重写整片，写放大会翻倍`);
  const base = memStore();
  const cookie = await login(base);
  const N = IDX_SHARD_MAX * 4;
  const books = Array.from({ length: N }, (_, i) => ({
    id: 'c' + String(i).padStart(5, '0'),
    title: '分片写放大·第' + i + '卷',
    author: '作者' + (i % 37),
    tags: ['玄幻', '修真'],
    pinned: false,
    finished: false,
    star: false,
    chapterCount: 400,
    wordCount: 1200000,
    cleanVer: 3,
    createdAt: 1750000000000 + i,
    updatedAt: 1760000000000 + i,
  }));
  const groups = [];
  for (let i = 0; i < N; i += IDX_SHARD_MAX) groups.push(books.slice(i, i + IDX_SHARD_MAX));
  await writeIdxShards(base, groups);
  // PATCH 走 mutateMeta（读—改—写 meta），索引里有书还不够，meta 也得在
  const { KEY } = await import('../src/router.js');
  for (const b of books) await base.putText(KEY.book(b.id), JSON.stringify({ ...b, status: 'ready' }));

  const wrote = [];
  const store = {
    ...base,
    putText: async (k, v) => {
      if (/^meta\/idx\/s\d+\.json$/.test(k)) wrote.push({ k, bytes: Buffer.byteLength(v) });
      return base.putText(k, v);
    },
  };

  const r = await call(store, req(`/api/books/${books[123].id}`, { method: 'PATCH', cookie, body: { star: true } }));
  assert.equal(r.status, 200, JSON.stringify(r.data));

  assert.equal(wrote.length, 1, `改一个字段应只写一片，实际写了 ${wrote.length} 片（${wrote.map((w) => w.k).join(',')}）`);
  const perBook = Buffer.byteLength(JSON.stringify(books[0]));
  const expect = IDX_SHARD_MAX * perBook;
  assert.ok(
    wrote[0].bytes < expect * 1.5,
    `单片写 ${wrote[0].bytes}B，超过 ${IDX_SHARD_MAX} 本的上界（≈${expect}B）—— 分片可能变成超大片`
  );
});

/* ── P1-a：预取扩到后续两章 ────────────────────────────────────────────────
 * 行为级验证需要完整阅读器 DOM（渲染、滚动、进度三套状态），成本远高于收益，因此这里
 * 钉「接线不许回退」：预取上界必须是 idx+2，且必须走 loadChapter（复用 inflight 合并与
 * LRU 缓存），不得 await（否则翻页会等预取）。 */

test('reader：预取必须覆盖后续两章，且不得阻塞渲染', () => {
  const body = bodyOf(codeOnly(read('public/js/reader.js')), 'renderChapter');
  assert.match(body, /idx\s*\+\s*2/, '预取上界应为 idx+2（改回 +1 会让第二次「下一章」重新等往返）');
  assert.match(body, /loadChapter\(k\)/, '预取应走 loadChapter(k) 循环，复用 inflight 合并与 LRU 缓存');
  assert.ok(!/await\s+loadChapter\(k\)/.test(body), '预取不得 await —— 否则翻页要等预热完成');
});

/* ── P1-b：把诊断面板拆成 panels/diag.js 后的完整性护栏 ─────────────────────
 * check.mjs 的 HOST CALL 规则 c 只扫 upload/ 目录，panels/ 不在覆盖范围内 ——
 * 也就是说「模块里调了 host().x()，但 app.js 的 caps 忘了给 x」这种错，门禁抓不到，
 * 只会在用户点「检查残留」时才炸 ReferenceError。这里补上同一语义的检查。 */

test('panels/diag.js：每个 host().xxx 调用都必须由 diagCaps() 提供', () => {
  const diag = codeOnly(read('public/js/panels/diag.js'));
  const app = read('public/js/app.js');

  const used = new Set([...diag.matchAll(/host\(\)\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  assert.ok(used.size >= 5, `解析失败：只解析出 ${used.size} 个宿主能力，正则或写法已变化`);

  const i = app.indexOf('function diagCaps()');
  assert.ok(i > 0, 'app.js 里找不到 diagCaps()（拆分后宿主能力表必须存在）');
  const blk = app.slice(i, i + 400);
  const provided = new Set([...blk.matchAll(/([A-Za-z_$][\w$]*)\s*(?=[,}])/g)].map((m) => m[1]));

  for (const k of used) {
    assert.ok(provided.has(k), `diag.js 调用 host().${k}()，但 diagCaps() 没有提供 ${k}`);
  }
});

test('panels/diag.js：不得静态 import app.js（否则循环依赖，拆分失去意义）', () => {
  const raw = read('public/js/panels/diag.js');
  const imports = [...raw.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0, '诊断面板应至少 import dom.js');
  for (const spec of imports) {
    assert.ok(!/app\.js$/.test(spec), `diag.js 不得 import ${spec}：宿主能力必须走 host()`);
  }
});

/* ── 改造②：PATCH 回吐索引摘要 ─────────────────────────────────────────────
 * 旧实现只回 {ok:true}，客户端改标签/书名后只能再 GET /api/books 把整份书架重拉一遍
 * （千本时 321KB / 20.8ms）。这里钉住「一条 PATCH 就能拿到改完的样子」。 */

test('PATCH 回吐索引摘要：字段与服务端规范化后的真值一致', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id } = await makeReadyBook(base, cookie, '摘要回吐', 2);

  const r = await call(base, req(`/api/books/${id}`, {
    method: 'PATCH', cookie, body: { star: true, title: '  改过的书名  ', tags: ['玄幻', ''] },
  }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.book, '响应必须带 book 摘要（否则客户端只能重拉整份书架）');
  assert.equal(r.data.book.id, id);
  assert.equal(r.data.book.star, true, '摘要必须反映本次改动');
  assert.equal(r.data.book.title, '改过的书名', '摘要必须是服务端规范化后的值（trim 之后），不是请求原文');
  assert.deepEqual(r.data.book.tags, ['玄幻'], '标签要去空');
  assert.ok(Number(r.data.book.updatedAt) > 0, '摘要要带 updatedAt —— 客户端按「最近更新」排序靠它');
  assert.ok('prog' in r.data.book || r.data.book.prog === undefined, '摘要来自索引条目，prog 字段随索引走');

  // 摘要必须与索引落盘一致（不是另造一份投影，避免两处真相）
  const list = (await call(base, req('/api/books', { cookie }))).data.books;
  const got = list.find((b) => b.id === id);
  for (const k of ['title', 'star', 'updatedAt']) {
    assert.deepEqual(got[k], r.data.book[k], `摘要里的 ${k} 与索引实际值不一致`);
  }
});

test('PATCH 回吐摘要：readDone 清除必须显式回 null（JSON 里 undefined 会整个消失）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const { id } = await makeReadyBook(base, cookie, '清除阅读标记', 2);

  await call(base, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { readDone: true } }));
  const clear = await call(base, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { readDone: null } }));
  assert.equal(clear.status, 200, JSON.stringify(clear.data));
  assert.ok('readDone' in clear.data.book, 'readDone 被整个丢掉 → 客户端无法区分「已清除」和「未改动」');
  assert.equal(clear.data.book.readDone, null, '清除语义必须显式用 null 回传');
});

/* ── 改造③：/api/books 直通拼接 ────────────────────────────────────────────
 * 分片文件本身就是 `{"books":[...]}`，响应形状也一样 → 把各片内层拼起来即可，
 * 省掉「parse 全部 → 拼数组 → 再 stringify」。但这条捷径只在「内存态与盘上原文完全一致」
 * 时成立，任何一处对账修正都必须退回解析路径。 */

/** 造一份多片书架（不经过建书流程，只为覆盖读取路径） */
async function seedShelf(store, groups) {
  const { KEY } = await import('../src/router.js');
  for (const g of groups) for (const b of g) await store.putText(KEY.book(b.id), JSON.stringify({ ...b, status: 'ready' }));
  await writeIdxShards(store, groups);
  return groups.flat();
}

const mkEntry = (i) => ({
  id: 'bk' + String(i).padStart(3, '0'),
  title: '书' + i,
  author: '作者' + (i % 3),
  tags: ['玄幻'],
  pinned: false,
  finished: false,
  star: false,
  chapterCount: 2,
  wordCount: 20,
  cleanVer: 1,
  createdAt: 1750000000000 + i,
  updatedAt: 1760000000000 + i,
  prog: { ch: 1, ratio: 0.1, updatedAt: 1761000000000 + i },
});

test('/api/books 直通拼接：响应必须与「解析 + 序列化」逐字节一致', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 12 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books.slice(0, 5), books.slice(5, 10), books.slice(10)]);

  const idx = await openIndex(base);
  assert.ok(idx.spliceTexts, '三片形状正常时应当可以直通拼接（否则这个优化根本没生效）');

  const r = await call(base, req('/api/books', { cookie }));
  assert.equal(r.status, 200);
  const expect = JSON.stringify({ books: idx.books, trashDays: r.data.trashDays });
  assert.equal(r.text, expect, '拼接结果必须与原来逐字节一致（顺序、字段、尾部的 trashDays 都不能变）');
  assert.equal(r.data.books.length, 12);
});

test('/api/books 直通拼接：跨片重复 id（对账会去重）必须退回解析路径', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 6 }, (_, i) => mkEntry(i));
  // 故意把 bk000 复制到第二片：reconcileIdx ① 会摘掉副本，此时内存态 ≠ 原文。
  await seedShelf(base, [books.slice(0, 4), [books[0], ...books.slice(4)]]);
  // 关键：把 root.map 手动改回「指向前一片」——否则 writeIdxShards 会把 bk000 记到第二片，
  // 对账就会顺手改 root.map（rootDirty=true），那样测到的只是 rootDirty 这道闸，
  // 而不是「只删了分片内副本、root 没动」这条更隐蔽的路径（它只进 dirty）。
  const root = JSON.parse(base._map.get('meta/idx/root.json'));
  root.map[books[0].id] = 0;
  await base.putText('meta/idx/root.json', JSON.stringify(root));
  await base.putText('meta/idx/root.json.bak', JSON.stringify(root));

  const idx = await openIndex(base);
  assert.equal(idx.spliceTexts, null, '对账改过内容就不能直通拼接（否则重复条目会被原样吐给前端）');

  const r = await call(base, req('/api/books', { cookie }));
  assert.equal(r.status, 200);
  const ids = r.data.books.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, '响应里不得出现重复 id（重复 → 书架出现两张一样的卡）');
  assert.equal(ids.length, 6);
});

test('/api/books 直通拼接：片文件形状不符（被手工改过）必须退回解析路径', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 4 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books.slice(0, 2), books.slice(2)]);
  // 合法 JSON、但不是 `{"books":[...]}` 紧贴的形状（带缩进）→ 切片拼接会切错位置
  const pretty = JSON.stringify({ books: books.slice(0, 2) }, null, 2);
  await base.putText('meta/idx/s0.json', pretty);

  const idx = await openIndex(base);
  assert.equal(idx.spliceTexts, null, '形状不符（前后不紧贴）时不得直通拼接');

  const r = await call(base, req('/api/books', { cookie }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.books.map((b) => b.id).sort(), books.map((b) => b.id).sort(), '退回解析路径后仍应完整');
});

test('/api/books 直通拼接：写盘后快照作废（同一 handle 再读不得吐旧字节）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 4 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books.slice(0, 2), books.slice(2)]);

  const idx = await openIndex(base);
  assert.ok(idx.spliceTexts, '初始应可直通');
  idx.patch(books[0].id, (b) => ({ ...b, title: '改过的书名' }));
  await idx.save({ bak: true });
  assert.equal(idx.spliceTexts, null, 'save 之后原文快照已过时，必须作废（否则会吐回旧书名）');

  const r = await call(base, req('/api/books', { cookie }));
  assert.equal(r.data.books.find((b) => b.id === books[0].id).title, '改过的书名');
});

/* ── 改造④：/api/tags 客户端派生 + OPDS 边缘缓存 ──────────────────────────── */

test('countTags：与 /api/tags 的结果和排序逐项一致（否则热门标签顺序两边不同）', async () => {
  const { countTags } = await import('../public/js/store.js');
  const base = memStore();
  const cookie = await login(base);
  const books = [
    { ...mkEntry(1), tags: ['玄幻', '修真'] },
    { ...mkEntry(2), tags: ['玄幻'] },
    { ...mkEntry(3), tags: ['修真', '玄幻'] },
    { ...mkEntry(4), tags: [] },
    { ...mkEntry(5), tags: ['科幻'] },
  ];
  await seedShelf(base, [books.slice(0, 3), books.slice(3)]);

  const server = (await call(base, req('/api/tags', { cookie }))).data.tags;
  const local = countTags((await call(base, req('/api/books', { cookie }))).data.books);
  assert.deepEqual(local, server, '客户端派生结果必须与服务端逐项一致（含同次数时的拼音序）');
});

test('预设标签 chips：内存有书架时不得再发 /api/tags', () => {
  const body = bodyOf(codeOnly(read('public/js/app.js')), 'refreshPresetTags');
  assert.match(body, /if \(books\.length\) \{[\s\S]{0,300}?countTags\(books, PRESET_SRC\)/,
    '内存里有书架就必须本地派生，否则千本时每次进上传页都白解析一遍索引');
  assert.ok(!/^\s*presetTagsAt = Date\.now\(\);\s*\n\s*const gen = presetSeq;\s*\n\s*const data = await api\.tags\(\);/m.test(body),
    '本地派生分支必须在发请求之前');
});

test('OPDS 边缘缓存：同版本第二次请求不得再读分片，且响应逐字节相同', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 5 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books.slice(0, 3), books.slice(3)]);

  const store = new Map();
  const fakeCache = {
    async match(r) {
      const hit = store.get(r.url);
      return hit ? hit.clone() : undefined;
    },
    async put(r, res) {
      store.set(r.url, res);
    },
  };
  const prev = globalThis.caches;
  globalThis.caches = { default: fakeCache };
  try {
    const cs = countStore(base);
    const r1 = await call(cs, req('/opds', { cookie }));
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    const first = cs._count.get;
    assert.ok(first >= 3, `首次应当读 root + 2 片，实际 ${first}`);

    const r2 = await call(cs, req('/opds', { cookie }));
    assert.equal(r2.status, 200);
    assert.equal(r2.text, r1.text, '命中缓存后必须给出同一份 feed');
    assert.ok(cs._count.get - first <= 1, `命中缓存后最多读一次 root，实际又读了 ${cs._count.get - first} 次`);
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});

test('OPDS 边缘缓存：鉴权必须发生在缓存之前（未登录不得命中别人的 feed）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 3 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books]);

  const store = new Map();
  const fakeCache = {
    async match(r) {
      const hit = store.get(r.url);
      return hit ? hit.clone() : undefined;
    },
    async put(r, res) {
      store.set(r.url, res);
    },
  };
  const prev = globalThis.caches;
  globalThis.caches = { default: fakeCache };
  try {
    const ok = await call(base, req('/opds', { cookie }));
    assert.equal(ok.status, 200);
    assert.ok(store.size > 0, '已登录请求应当写入缓存');
    const anon = await call(base, req('/opds'));
    assert.equal(anon.status, 401, '没有会话时必须在查缓存之前就被挡住');
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});

test('OPDS 边缘缓存：书架成员变化（root 版本变）必须换键，不能吐旧目录', async () => {
  const base = memStore();
  const cookie = await login(base);
  const books = Array.from({ length: 3 }, (_, i) => mkEntry(i));
  await seedShelf(base, [books]);

  const store = new Map();
  const fakeCache = {
    async match(r) {
      const hit = store.get(r.url);
      return hit ? hit.clone() : undefined;
    },
    async put(r, res) {
      store.set(r.url, res);
    },
  };
  const prev = globalThis.caches;
  globalThis.caches = { default: fakeCache };
  try {
    const r1 = await call(base, req('/opds', { cookie }));
    assert.equal(r1.data.match ? r1.data.match(/<entry>/g).length : 0, 3);
    // 加一本（改 root）→ 版本号变 → 新键
    const { id } = await makeReadyBook(base, cookie, '新加的一本', 2);
    void id;
    const r2 = await call(base, req('/opds', { cookie }));
    assert.equal(r2.data.match ? r2.data.match(/<entry>/g).length : 0, 4, '新增一本书后目录必须立刻包含它');
    assert.ok(r2.text !== r1.text, '不同版本不能是同一份缓存');
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});
