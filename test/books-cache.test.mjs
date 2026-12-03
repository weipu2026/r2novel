import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memStore, req, call, login, writeIdxShards, countStore, ENV, makeReadyBook } from './_harness.mjs';
import { KEY_IDX } from '../src/core/const.js';
import { handleRequest } from '../src/router.js';
import { getWithEtag } from '../src/core/base.js';
import { FP_MAX_SHARDS, idxFingerprint } from '../src/api/idx-cache.js';

/* /api/books 两级缓存（2026-12-03 晚）
 * 直通拼接只省 stringify；这两级缓存把「索引没变时的 openIndex 全量 parse」整个省掉。
 * 判据是 root 的 etag（内容哈希）：所有写路径的片变更都伴随 root 的 CAS 写，
 * root 没变 ⇒ 索引没变 ⇒ 响应没变。测试环境没有 globalThis.caches，天然覆盖 L2 缺失路径。 */

const mk = (i) => ({
  id: 'b' + String(i).padStart(6, '0'),
  title: '缓存验证·第' + i + '卷',
  author: '作者' + (i % 7),
  tags: ['测试'],
  chapterCount: 10,
  wordCount: 1000,
  cleanVer: 1,
  createdAt: 1750000000000 + i,
  updatedAt: 1760000000000 + i,
});

/** 造 N 本（每片 3 本，保证多片），返回 { store, counter, cookie, books } */
async function setup(n) {
  const books = Array.from({ length: n }, (_, i) => mk(i));
  const base = memStore();
  const groups = [];
  for (let i = 0; i < n; i += 3) groups.push(books.slice(i, i + 3));
  await writeIdxShards(base, groups);
  const cookie = await login(base);
  const counter = countStore(base);
  return { books, counter, cookie };
}

test('L1 命中：第二次 GET 只读 root（1 次 get + K 次 head，零 parse），响应体逐字节一致', async () => {
  const { counter, cookie } = await setup(9); // 3 片
  const r1 = await call(counter, req('/api/books', { cookie }));
  assert.equal(r1.status, 200);
  const missGet = counter._count.get, missHead = counter._count.head;
  assert.ok(missGet > 1, `miss 路径应读 root + 各片（get ${missGet} 次）`);

  const r2 = await call(counter, req('/api/books', { cookie }));
  assert.equal(counter._count.get - missGet, 1, '命中路径只应读 root 1 次');
  assert.equal(counter._count.head - missHead, 3, '命中路径逐片 headEtag（指纹判据）');
  assert.equal(r2.text, r1.text, '两次响应体必须逐字节一致');
  // 2026-12-03 晚：no-store → private, no-cache。no-store 会让浏览器根本不存响应，
  // 也就不可能发 If-None-Match —— 304 会永远不触发。private 禁掉共享缓存，no-cache 强制回源校验。
  assert.equal(r2.headers.get('cache-control'), 'private, no-cache');
});

test('写操作使缓存失效：PATCH 后 GET 反映新状态', async () => {
  const { counter, cookie } = await setup(6);
  const { id } = await makeReadyBook(counter, cookie, 'PATCH 缓存失效验证'); // 裸索引条目没有 meta，PATCH 需要真书
  const before = await call(counter, req('/api/books', { cookie }));
  assert.notEqual(before.data.books.find((b) => b.id === id).star, true);

  const p = await call(counter, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { star: true } }));
  assert.equal(p.status, 200);

  const after = await call(counter, req('/api/books', { cookie }));
  assert.equal(after.data.books.find((b) => b.id === id).star, true, 'PATCH 后必须读到新状态（etag 已变）');
  // miss 重建后单槽已更新：再读一次回到命中路径
  const c0 = counter._count.get;
  const again = await call(counter, req('/api/books', { cookie }));
  assert.equal(counter._count.get - c0, 1);
  assert.equal(again.text, after.text);
});

test('TRASH_DAYS 变化 → miss（trashDays 不随 root 变，必须进缓存判据）', async () => {
  const { counter, cookie } = await setup(3);
  const r1 = await call(counter, req('/api/books', { cookie }));
  assert.equal(r1.data.trashDays, Number(ENV.TRASH_DAYS));

  // call() 固定传 harness 的 ENV；env 维度改用直连 handleRequest 验证
  const res = await handleRequest(req('/api/books', { cookie }), { ...ENV, TRASH_DAYS: '30' }, counter);
  const d2 = JSON.parse(await res.text());
  assert.equal(d2.trashDays, 30, 'env 变化必须穿透缓存（L1 判据含 trashDays）');
});

test('新装（root 缺失）：probe 为 null 不命中缓存，正常返回空书架', async () => {
  const base = memStore();
  const cookie = await login(base);
  const counter = countStore(base);
  const r = await call(counter, req('/api/books', { cookie }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.books, []);
  // 再读一次：空库 root 仍缺失（openIndex 迁移后才写 root——本用例没写书），etag 判据不成立也不许崩
  const r2 = await call(counter, req('/api/books', { cookie }));
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.data.books, []);
});

test('建书 → 发布后缓存失效：新书必须出现在书架', async () => {
  const { counter, cookie } = await setup(3);
  await call(counter, req('/api/books', { cookie })); // 预热缓存

  // 建书本身只写 meta（creating 态，不进索引、不动 root）——所以这步之后书架**不应**变化
  const c = await call(counter, req('/api/books', { method: 'POST', cookie, body: { title: '缓存失效验证新书', chapters: ['第1章'], author: '', tags: [], wordCount: 10 } }));
  assert.equal(c.status, 200);
  assert.equal(c.data.duplicate, false);
  const warm = await call(counter, req('/api/books', { cookie }));
  assert.ok(!warm.data.books.some((b) => b.title === '缓存失效验证新书'), 'creating 态不进索引，书架应无新书');

  // 发布把书写进索引 → root 变 → 缓存必须失效（发布要求章节正文已上传）
  const put = await call(counter, req(`/api/books/${c.data.id}/chapters/1`, { method: 'PUT', cookie, body: '第1章正文，用于缓存失效验证。' }));
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const pub = await call(counter, req(`/api/books/${c.data.id}/publish`, { method: 'POST', cookie }));
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const r = await call(counter, req('/api/books', { cookie }));
  assert.ok(r.data.books.some((b) => b.title === '缓存失效验证新书'), '发布后必须读到新书（root etag 已变）');
});

test('两份相同数据的 store：指纹相同 → 命中的 body 必然相同（单槽串槽无害）', async () => {
  const a = await setup(3);
  const b = await setup(3);
  const ra = await call(a.counter, req('/api/books', { cookie: a.cookie }));
  const rb = await call(b.counter, req('/api/books', { cookie: b.cookie }));
  // 同一模块级单槽：a 写入后，b 的指纹与 a 相同（数据逐字节一致）→ 命中
  assert.equal(rb.text, ra.text, '数据相同 ⇒ 指纹相同 ⇒ 响应相同，串槽无副作用');
  assert.equal(b.counter._count.get, 1, 'b 的 GET 只读 root（被 a 的槽命中）');
});

test('★ 片级变更绕过 root（root 字节不变）：指纹必须捕获——PATCH 只写片不写 root', async () => {
  // 本用例钉死第一版「只看 root etag」的致命缺陷：PATCH/进度/星标这些高频写只改片内容，
  // root.json（v/shards/map）字节不变 → root etag 不变。判据必须逐片 headEtag。
  const { counter, cookie } = await setup(3);
  const { id } = await makeReadyBook(counter, cookie, '片级变更指纹验证');
  await call(counter, req('/api/books', { cookie })); // 预热缓存

  // root.json 的内容在 PATCH 前后完全一致（star 不在 map 里）——这是「只看 root etag 必错」的根因
  const rootBefore = await counter.getText(KEY_IDX.root);
  const p = await call(counter, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { star: true } }));
  assert.equal(p.status, 200);
  const rootAfter = await counter.getText(KEY_IDX.root);
  assert.equal(rootAfter, rootBefore, '前提成立：PATCH 后 root 逐字节不变（etag 不变）');

  const r = await call(counter, req('/api/books', { cookie }));
  assert.equal(r.data.books.find((b) => b.id === id).star, true, '只看 root etag 会吐旧书架，逐片指纹必须捕获片变更');
});

test('★ 外部直改分片（绕过 API、root 不动）：指纹同样捕获', async () => {
  const { counter, cookie } = await setup(3);
  await call(counter, req('/api/books', { cookie })); // 预热

  // 模拟运维手工改盘：直接改 s0 里第一本的标题，root 一个字节都不动
  const s0 = JSON.parse(await counter.getText(KEY_IDX.shard(0)));
  s0.books[0].title = '手工改过的标题';
  await counter.putText(KEY_IDX.shard(0), JSON.stringify(s0));

  const r = await call(counter, req('/api/books', { cookie }));
  assert.ok(r.data.books.some((b) => b.title === '手工改过的标题'), '片内容变了但 root 没变，靠片 etag 指纹才看得到');
});

test('headEtag 抛错时降级为 miss，不许把书架打成 500', async () => {
  const { counter, cookie } = await setup(3);
  const flaky = { ...counter, headEtag: async () => { throw new Error('R2 head 抖动'); } };
  const r = await call(flaky, req('/api/books', { cookie }));
  assert.equal(r.status, 200, '缓存判据取不到时必须回落完整路径');
  assert.equal(r.data.books.length, 3);
});

test('进度写入（同样只改片）也必须穿透缓存', async () => {
  const { counter, cookie } = await setup(3);
  const { id } = await makeReadyBook(counter, cookie, '进度穿透验证');
  await call(counter, req('/api/books', { cookie }));

  const p = await call(counter, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 1, ratio: 0.5 } }));
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const r = await call(counter, req('/api/books', { cookie }));
  const prog = r.data.books.find((b) => b.id === id).prog;
  assert.ok(prog && Number(prog.ch) === 1, `进度必须出现在书架摘要（实际 ${JSON.stringify(prog)}）`);
});

/* ---------------- ETag / 304（2026-12-03 晚） ----------------
 * 目标不是省 CPU（L1/L2 已经做到），而是省**流量**：千本书架每次刷新 278KB。
 * 客户端一行不改：浏览器自己带 If-None-Match（前提是响应别再用 no-store）。
 */

test('200 响应带强校验器 ETag，且与指纹绑定', async () => {
  const { counter, cookie } = await setup(3);
  const r = await call(counter, req('/api/books', { cookie }));
  const etag = r.headers.get('etag');
  assert.ok(etag && /^".+"$/.test(etag), `ETag 必须是带引号的强校验器（实际 ${etag}）`);
  assert.ok(!etag.includes(','), 'ETag 里不能有逗号：If-None-Match 按逗号分列表，会被切碎');
});

test('304 短路：相同 If-None-Match → 304 空 body，且不解析索引（仍只读 root + head）', async () => {
  const { counter, cookie } = await setup(9); // 3 片
  const r1 = await call(counter, req('/api/books', { cookie }));
  const etag = r1.headers.get('etag');

  const g0 = counter._count.get, h0 = counter._count.head;
  const r2 = await call(counter, req('/api/books', { cookie, headers: { 'if-none-match': etag } }));
  assert.equal(r2.status, 304, '校验器命中必须回 304');
  assert.equal(r2.text, '', '304 不允许带 body');
  assert.equal(r2.headers.get('etag'), etag, '304 必须回同一枚 ETag');
  assert.equal(counter._count.get - g0, 1, '304 路径只读 root');
  assert.equal(counter._count.head - h0, 3, '304 仍要逐片 head 才能算出指纹');
});

test('304 早于 L1：冷 isolate（无内存槽）也能靠 If-None-Match 直接命中', async () => {
  const a = await setup(3);
  const ra = await call(a.counter, req('/api/books', { cookie: a.cookie }));
  const etag = ra.headers.get('etag');

  // b 与 a 数据逐字节相同 ⇒ 指纹相同（不同 store 实例，模拟换了一个 isolate）
  const b = await setup(3);
  const rb = await call(b.counter, req('/api/books', { cookie: b.cookie, headers: { 'if-none-match': etag } }));
  assert.equal(rb.status, 304);
  assert.equal(b.counter._count.get, 1, '304 直接返回，连 L1/L2 都不用查');
});

test('If-None-Match 不匹配 / 弱前缀 / 通配符', async () => {
  const { counter, cookie } = await setup(3);
  const etag = (await call(counter, req('/api/books', { cookie }))).headers.get('etag');

  const miss = await call(counter, req('/api/books', { cookie, headers: { 'if-none-match': '"other-version"' } }));
  assert.equal(miss.status, 200, '校验器不同必须回 200 全量');
  assert.ok(miss.text.length > 2);

  const weak = await call(counter, req('/api/books', { cookie, headers: { 'if-none-match': 'W/' + etag } }));
  assert.equal(weak.status, 304, 'If-None-Match 用弱比较（RFC 7232 §3.2）');

  const star = await call(counter, req('/api/books', { cookie, headers: { 'if-none-match': '*' } }));
  assert.equal(star.status, 304, '通配符表示「任何已存在的表示都算命中」');

  const list = await call(counter, req('/api/books', { cookie, headers: { 'if-none-match': `"old-1", ${etag}, "old-2"` } }));
  assert.equal(list.status, 304, '列表里命中任意一项即可');
});

test('★ ETag 必须含 trashDays：改 env 后同一枚 ETag 不许回 304', async () => {
  const { counter, cookie } = await setup(3);
  const r1 = await call(counter, req('/api/books', { cookie }));
  const etag = r1.headers.get('etag');

  // trashDays 是 env 值，不进指纹但会改响应体 —— 漏了 salt 就是「改了 TRASH_DAYS 客户端永远看不到」
  const res = await handleRequest(
    req('/api/books', { cookie, headers: { 'if-none-match': etag } }),
    { ...ENV, TRASH_DAYS: '30' },
    counter
  );
  assert.equal(res.status, 200, '响应体会变的时候绝不能 304');
  assert.equal((await res.json()).trashDays, 30);
});

test('PATCH 后 ETag 必须变（否则客户端永远拿旧书架）', async () => {
  const { counter, cookie } = await setup(3);
  const { id } = await makeReadyBook(counter, cookie, 'ETag 变更验证');
  const e1 = (await call(counter, req('/api/books', { cookie }))).headers.get('etag');
  const p = await call(counter, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { star: true } }));
  assert.equal(p.status, 200);
  const e2 = (await call(counter, req('/api/books', { cookie }))).headers.get('etag');
  assert.notEqual(e2, e1, '写后 ETag 不变 = 客户端永远读旧数据');
});

test('新装空库：root 缺失 → 没有 ETag，也不许 304', async () => {
  const base = memStore();
  const cookie = await login(base);
  const counter = countStore(base);
  const r = await call(counter, req('/api/books', { cookie }));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), null, '指纹不成立时不发校验器，避免拿空响应冒充有效版本');
});

/* ---------------- /api/tags 复用同一套指纹 ----------------
 * 首屏已改 countTags() 本地派生，这个端点主要服务旧客户端与标签治理页；
 * 命中 + 304 让它们的开销也降到「读 1 次 root」。
 */

test('/api/tags：命中只读 root，ETag 可 304', async () => {
  const { counter, cookie } = await setup(6); // 2 片
  const r1 = await call(counter, req('/api/tags', { cookie }));
  assert.equal(r1.status, 200);
  assert.ok(Array.isArray(r1.data.tags) && r1.data.total > 0);
  const etag = r1.headers.get('etag');
  assert.ok(etag, '标签清单也要带校验器');
  assert.equal(r1.headers.get('cache-control'), 'private, no-cache');

  const g0 = counter._count.get;
  const r2 = await call(counter, req('/api/tags', { cookie }));
  assert.equal(counter._count.get - g0, 1, '命中只读 root');
  assert.equal(r2.text, r1.text, '命中体必须逐字节一致');

  const r3 = await call(counter, req('/api/tags', { cookie, headers: { 'if-none-match': etag } }));
  assert.equal(r3.status, 304);
  assert.equal(r3.text, '');
});

test('/api/tags：写标签后必须失效', async () => {
  const { counter, cookie } = await setup(3);
  const { id } = await makeReadyBook(counter, cookie, '标签缓存失效验证');
  const e1 = (await call(counter, req('/api/tags', { cookie }))).headers.get('etag');

  const p = await call(counter, req(`/api/books/${id}`, { method: 'PATCH', cookie, body: { tags: ['独有标签'] } }));
  assert.equal(p.status, 200);

  const r = await call(counter, req('/api/tags', { cookie }));
  assert.ok(r.data.tags.some((t) => t.tag === '独有标签'), '写后标签清单必须更新');
  assert.notEqual(r.headers.get('etag'), e1, '写后 ETag 必须变');
});

test('/api/tags：分片超熔断线仍先报 409（判据必须早于任何逐片读）', async () => {
  const base = memStore();
  const cookie = await login(base);
  const counter = countStore(base);
  // 造一个 root 声明 41 片（> IDX_SHARD_CAP=40）但片文件不存在的库：必须先 409，不许去读片
  await base.putText('meta/idx/root.json', JSON.stringify({ v: 2, shards: 41, map: {} }));
  const r = await call(counter, req('/api/tags', { cookie }));
  assert.equal(r.status, 409);
  assert.equal(counter._count.head, 0, '超熔断线时连指纹都不该算（那会烧 41 次 head）');
});

test('★ 指纹的子请求预算：K 超过上限就整体放弃，一次 head 都不许发', async () => {
  // 命中 1+K、miss 1+2K、再加 ≤2 次 Cache API —— 免费版单次调用 50 硬顶。
  assert.ok(1 + 2 * FP_MAX_SHARDS + 2 <= 50, `预算算错了：FP_MAX_SHARDS=${FP_MAX_SHARDS} 会顶穿 50`);

  const base = memStore();
  // root 声明 23 片（> 22），片文件都不用真的存在：超预算时连 head 都不该发
  await base.putText(KEY_IDX.root, JSON.stringify({ v: 2, shards: FP_MAX_SHARDS + 1, map: {} }));
  const counter = countStore(base);
  const probe = await getWithEtag(counter, KEY_IDX.root);
  assert.equal(await idxFingerprint(counter, probe), null, '超预算必须返回 null（退回一次性全量读）');
  assert.equal(counter._count.head, 0, '超预算时 0 次 head');

  // 边界内（=22）照常逐片 head：片不存在 → etag 为 null → 也不判命中，但确实发了 head
  const base2 = memStore();
  await base2.putText(KEY_IDX.root, JSON.stringify({ v: 2, shards: FP_MAX_SHARDS, map: {} }));
  const c2 = countStore(base2);
  const p2 = await getWithEtag(c2, KEY_IDX.root);
  assert.equal(await idxFingerprint(c2, p2), null, '片缺失（bak 自愈的活）同样不判命中');
  assert.equal(c2._count.head, FP_MAX_SHARDS, '边界内必须逐片探测');
});
