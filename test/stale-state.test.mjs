/* stale-state.test.mjs — 「操作后界面先倒回旧样子」这一类滞后的全站回归
 *
 * 用户实报过两例（星标要刷新才显示、点上传几秒没反应），要求「全站审计还有没有这种滞后」。
 * 审计发现这一类缺陷有**同一个源头**：`loadShelf()` 无参时会先用 localStorage 快照重绘，
 * 而快照永远比内存里的 books 旧 —— 任何「写操作后刷新书架」的路径都会先把界面倒回写之前。
 * 受影响的不只是星标：删除的书卡会闪现、已读完角标先消失、书架排序位置后退、批量删完书目
 * 又冒出来。因此这里钉住的是**共性根因**（快照只在内存为空时用），加上三条各自独立的
 * 乐观更新/并行化改动 —— 只修其中一处，其余路径会静默退回原样。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** 剥掉整行注释：注释里提到函数名/调用会让顺序断言假绿 */
const codeOnly = (src) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

/** 取某个函数体（从 `function 名(` 到下一个顶层 `async function ` / `function ` 之前） */
function bodyOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, `找不到 ${name}`);
  const rest = src.slice(start + 10);
  const m = rest.search(/\n(?:async )?function /);
  return m >= 0 ? rest.slice(0, m) : rest;
}

const bag = new Map();
globalThis.localStorage = {
  getItem: (k) => (bag.has(k) ? bag.get(k) : null),
  setItem: (k, v) => bag.set(k, String(v)),
  removeItem: (k) => bag.delete(k),
  clear: () => bag.clear(),
};

const { dropLocalBook, restoreLocalBook, patchLocalBook } = await import('../public/js/store.js');

/* ── 1. 乐观删除：摘掉、记住原位 ── */
test('dropLocalBook：摘掉目标书，返回原位与对象（供失败时原位放回）', () => {
  const books = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const snap = dropLocalBook(books, 'b');
  assert.deepEqual(snap, { index: 1, book: { id: 'b' } });
  assert.deepEqual(books.map((x) => x.id), ['a', 'c']);
});

/* ── 2. 回滚必须回到原位（补到末尾同样是「看起来不对」）── */
test('restoreLocalBook：按原位放回，顺序与删除前逐项相同', () => {
  const books = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const before = books.map((x) => x.id);
  const snap = dropLocalBook(books, 'b');
  assert.equal(restoreLocalBook(books, snap), true);
  assert.deepEqual(books.map((x) => x.id), before);
});

/* ── 3. 幂等：并发刷新已经把书带回来了 → 不得重复插入 ── */
test('restoreLocalBook：目标已存在时不重复插入（并发刷新先到时）', () => {
  const books = [{ id: 'a' }];
  const snap = { index: 0, book: { id: 'b' } };
  books.push({ id: 'b' });
  assert.equal(restoreLocalBook(books, snap), false);
  assert.deepEqual(books.map((x) => x.id), ['a', 'b']);
});

/* ── 4. 容错：目标不在架上 / 参数为空 → null，不抛 ── */
test('dropLocalBook：目标不存在或列表为空时返回 null 且不改动列表', () => {
  const books = [{ id: 'a' }];
  assert.equal(dropLocalBook(books, 'nope'), null);
  assert.equal(dropLocalBook(null, 'a'), null);
  assert.deepEqual(books, [{ id: 'a' }]);
  assert.equal(restoreLocalBook(books, null), false);
});

/* ── 5. 共性根因：快照只在内存里没有书架时才用 ──
 *  旧写法 `const snap = local.getShelfCache();` 无条件覆盖 books —— 删除/标记读完/批量/编辑章节
 *  之后调 loadShelf() 都会先把界面倒回写之前。这条断言就是全站滞后的总闸门。 */
test('loadShelf：内存里已有书架时不得用快照覆盖（否则每次写操作都先倒回旧样子）', () => {
  const app = codeOnly(read('public/js/app.js'));
  const body = bodyOf(app, 'loadShelf');
  assert.match(body, /const snap = books\.length \? null : local\.getShelfCache\(\);/,
    '快照必须带「内存为空」前置条件——无条件取快照会把刚写完的状态画回去');
  assert.match(body, /if \(snap\) \{\s*books = snap\.books(?:\.map\(withLocalProg\))?;/,
    '快照回填必须受 if (snap) 保护');
});

/* ── 6. 标记读完：本地先改、且不再整份刷新书架（readState 纯客户端判定）── */
test('markReadDone：乐观更新在请求之前，且不再调 loadShelf 整份刷新', () => {
  const body = bodyOf(codeOnly(read('public/js/app.js')), 'markReadDone');
  const iLocal = body.indexOf('patchLocalBook(books, b.id');
  const iReq = body.indexOf('await api.patchBook');
  assert.ok(iLocal > 0, 'markReadDone 缺少乐观更新');
  assert.ok(iReq > 0, '找不到 api.patchBook');
  assert.ok(iLocal < iReq, '乐观更新必须在发请求之前');
  assert.ok(!/await loadShelf\(\)/.test(body), 'readDone 是纯本地判据，不该再整份刷新书架');
  assert.match(body, /readDone: done === null \? undefined : done/,
    'null 必须落成 undefined（等价于「没这个字段」），否则菜单里的「恢复自动判定」会一直显示');
  // 失败回滚：不回滚就是「界面说标了、服务端没有」
  assert.match(body, /patchLocalBook\(books, b\.id, backup\)/, '失败路径缺少回滚');
});

/* ── 7. 删除书籍：先摘卡再请求，失败原位放回 ── */
test('移入回收站：dropLocalBook 早于 api.deleteBook，失败用 restoreLocalBook 原位放回', () => {
  const app = codeOnly(read('public/js/app.js'));
  const iDrop = app.indexOf('const dropped = dropLocalBook(books, b.id);');
  const iReq = app.indexOf('await api.deleteBook(b.id)');
  const iBack = app.indexOf('restoreLocalBook(books, dropped)');
  assert.ok(iDrop > 0, '删除路径缺少乐观移除');
  assert.ok(iReq > 0, '找不到 api.deleteBook');
  assert.ok(iBack > 0, '删除失败路径缺少回滚');
  assert.ok(iDrop < iReq, '必须先摘卡再发请求（否则请求期间书卡还在架上）');
  assert.ok(iBack > iReq, '回滚只能在请求失败之后');
});

/* ── 8. 星标/置顶：写成功后不再整份拉书架 ──
 *  /api/books 是整份书目 JSON（书多时几百 KB），为了一个布尔值重拉一次是纯浪费；
 *  但只在「纯本地可判定」的字段上允许跳过，标签/书名这类会影响标签云与预设 chips 的仍要校正。 */
test('safePatch：改标签/书名不再重拉整份书架（PATCH 回吐摘要后就地合并）', () => {
  const body = bodyOf(codeOnly(read('public/js/app.js')), 'safePatch');
  assert.match(body, /LOCAL_ONLY_PATCH\.has\(k\)/, '缺少「纯本地字段」白名单');
  // 2026-12-03：PATCH 返回改完的索引摘要，服务端算好的结果不该让客户端再拉一次整份书架
  // （千本时 321KB / 20.8ms，而且重拉会先用旧快照把界面画回去一遍）。
  assert.match(body, /applyServerBook\(id, \{ \.\.\.optimistic, \.\.\.entry \}\)/,
    '没有消费 PATCH 返回的 book 摘要就地合并 → 又退回全量重拉');
  assert.match(body, /const entry = r && r\.book;/, '没读响应里的 book 字段');
  assert.match(body, /await loadShelf\(\)/, '老服务端（无 book 字段）的兜底路径必须保留');
  assert.match(body, /localOnly \? \{ \.\.\.patch, updatedAt: Date\.now\(\) \} : patch/,
    '跳过刷新时必须在本地补 updatedAt，否则「最近更新」排序会停在旧位置');
});

test('applyServerBook：落地摘要后必须再过 withLocalProg（否则书架进度倒退）', () => {
  const app = codeOnly(read('public/js/app.js'));
  const body = bodyOf(app, 'applyServerBook');
  assert.match(body, /mergeLocalBook\(books, id, entry\)/, '没合并服务端摘要');
  assert.match(body, /books\[i\] = withLocalProg\(books\[i\]\)/,
    'index 的 prog 只在换章时写，直接覆盖会让章内滚动进度倒退');
});

/* ── 9. 返回书架：先把阅读器刚落盘的本地进度合并进来，再刷新 ── */
test('onNavBack：syncLocalProg 必须早于 loadShelf，且只前进不回退', () => {
  const app = codeOnly(read('public/js/app.js'));
  const body = bodyOf(app, 'onNavBack');
  const iSync = body.indexOf('syncLocalProg(id)');
  const iLoad = body.indexOf('loadShelf()');
  assert.ok(iSync > 0, '返回书架时没有合并本地进度——书架进度角标要等一个往返才动');
  assert.ok(iLoad > 0, '找不到 loadShelf');
  assert.ok(iSync < iLoad, '必须是「先合并本地进度并重绘，再后台刷新」');
  const sync = bodyOf(app, 'syncLocalProg');
  // 时间判据下沉到 store.mergeProg（2026-12-03：书架拿服务端数据时必须整体合并一次，
  // 合并逻辑就不能只活在 syncLocalProg 里）——这里钉「走合并 + 引用相等才跳过」，
  // 判据本身由下面这条钉在 store.js 上，两处任一被删都会红。
  assert.match(sync, /const merged = withLocalProg\(books\[i\]\);/, '合并必须走 withLocalProg');
  assert.match(sync, /if \(merged === books\[i\]\) return;/, '服务端镜像更新时不得用本地旧值覆盖');
  const store = codeOnly(read('public/js/store.js'));
  assert.match(store, /const at = Number\(p\.baseAt \?\? p\.updatedAt\) \|\| 0;/, '时间判据不得丢');
  assert.match(store, /const oldAt = Number\(book\.prog && \(book\.prog\.baseAt \?\? book\.prog\.updatedAt\)\) \|\| 0;/, 'baseAt 优先于客户端 updatedAt');
  assert.match(store, /if \(book\.prog && oldAt >= at\) return book;/, '服务端更新时要用服务端的');
  assert.match(sync, /local\.setShelfCache\(books\)/, '合并后必须同步快照（下次冷启动的第一帧）');
});

/* ── 10. 阅读器进度落盘时要把书 id 交给宿主 ── */
test('reader：返回时把当前书 id 传给 onNav（否则宿主无从合并进度）', () => {
  const r = codeOnly(read('public/js/reader.js'));
  assert.match(r, /onNav\(state\.book \? state\.book\.id : ''\)/);
});

/* ── 11. 开书：书目与进度必须并行，别串成两个往返 ── */
test('openBook：进度请求在 bookMeta 之前就发出，等待点在后面', () => {
  const r = codeOnly(read('public/js/reader.js'));
  const iProg = r.indexOf('const progP = api');
  const iMeta = r.indexOf('meta = await api.bookMeta(id)');
  const iAwait = r.indexOf('const sp = await progP;');
  assert.ok(iProg > 0, '找不到并行的进度请求');
  assert.ok(iMeta > iProg, '进度请求必须先发出（与 meta 并行），再 await meta');
  assert.ok(iAwait > iMeta, 'await progP 应在 meta 之后、落 state 之前');
  // 重试语义不变：两次都失败才算「读到 null」
  assert.match(r, /getProgressStrict\(id\)\s*\.catch\(\(\) => api\.getProgressStrict\(id\)\.catch\(\(\) => null\)\)/);
});

/* ── 12. 阅读器预热：意图出现就预取 53 KB，别等点了才现拉 ── */
test('阅读器预热：书卡 pointerenter/focus 即预取，登录后空闲再兜底一次', () => {
  const app = codeOnly(read('public/js/app.js'));
  assert.match(app, /c\.addEventListener\('pointerenter', warmReader, \{ passive: true \}\)/);
  assert.match(app, /c\.addEventListener\('focus', warmReader\)/);
  assert.match(app, /onIdle\(warmReader, 7000\)/);
  assert.match(app, /function warmReader\(\) \{\s*ensureReader\(\)\.catch\(\(\) => \{\}\);/);
});

/* ── 13. 补丁原语与删除原语互不干扰（同一本书被并发改/删时，顺序仍然可逆）── */
test('patchLocalBook 与 dropLocalBook 组合：改后再删，回滚顺序正确', () => {
  const books = [{ id: 'a', star: false }, { id: 'b' }];
  const backup = patchLocalBook(books, 'a', { star: true });
  const snap = dropLocalBook(books, 'a');
  assert.deepEqual(books.map((x) => x.id), ['b']);
  restoreLocalBook(books, snap);
  patchLocalBook(books, 'a', backup);
  assert.deepEqual(books, [{ id: 'a', star: false }, { id: 'b' }]);
});

/* ── 14. 编辑信息：表单先出来，备注后补（点了没反应也是「滞后」的一种）── */
test('openEditModal：openModal 早于 bookMeta，备注晚到时受世代守卫，且不影响「不提交备注」语义', () => {
  const body = bodyOf(codeOnly(read('public/js/app.js')), 'openEditModal');
  const iOpen = body.indexOf('openModal(`');
  const iMeta = body.indexOf('api\n    .bookMeta(b.id)');
  const iMeta2 = body.indexOf('.bookMeta(b.id)');
  assert.ok(iOpen > 0, 'openEditModal 里找不到 openModal');
  assert.ok(iMeta2 > iOpen, '表单必须在 bookMeta 之前画出来（否则点完没有任何反馈）');
  // 世代号必须取在 openModal 之后（openModal 自己推进 modalSeq）
  const iGen = body.indexOf('const gen = modalSeq;');
  assert.ok(iGen > iOpen, '世代号必须取在 openModal 之后');
  // 初始备注框：禁用 + 明示载入中
  assert.match(body, /id="mdNote" value="" placeholder="备注载入中…" disabled/);
  // 迟到回填必须过世代守卫，且不得覆盖用户刚改的勾选
  assert.match(body, /if \(gen !== modalSeq\) return;[\s\S]*?noteEl\.value = meta\.note/);
  assert.match(body, /finEl\.checked === finished0/, '用户已改过的勾选不能被迟到的服务端值悄悄改回');
  // M7：meta 没拉到就不得提交 note
  assert.match(body, /if \(metaLoaded\) patch\.note =/);
});

/* ── 15. 其它「先等网络再开界面」的入口：标签管理已是「加载中…」骨架，别再退化 ── */
test('openTagMgr：先开弹层显示「加载中…」，不要 await 完再开', () => {
  const body = bodyOf(codeOnly(read('public/js/app.js')), 'openTagMgr');
  const iOpen = body.indexOf("openModal('<h3>标签管理</h3><p class=\"modal-sub\">加载中…</p>')");
  const iReq = body.indexOf('await api.tags()');
  assert.ok(iOpen > 0, '标签管理应先用「加载中…」占位');
  assert.ok(iReq > iOpen, '占位弹层必须在请求之前打开');
});

/* ── 16. 章节编辑器：章表可能几百 KB，必须先把「正在载入章表…」摆出来 ── */
test('openChapterEditor：骨架弹层早于 bookMeta，世代取在骨架之后，失败要收起骨架', () => {
  const body = bodyOf(codeOnly(read('public/js/upload/editor.js')), 'openChapterEditor');
  const iOpen = body.indexOf('正在载入章表…');
  const iMeta = body.indexOf('await api.bookMeta');
  const iGen = body.indexOf('const seq = host().modalGen();');
  assert.ok(iOpen > 0, '缺少「正在载入章表…」骨架');
  assert.ok(iMeta > iOpen, '骨架必须在 bookMeta 之前出现（否则等待期零反馈）');
  assert.ok(iGen > iOpen && iGen < iMeta, '世代号要取在骨架 openModal 之后、请求之前');
  // 失败路径必须先关掉骨架，否则用户永远停在「正在载入章表…」
  assert.match(body, /catch \(e\) \{[\s\S]*?host\(\)\.closeModal\(\)[\s\S]*?打开失败/);
});

/* ── 17. 翻章：正文区清空后不能只剩空白（未命中缓存时先给「正在载入本章…」）── */
test('renderChapter：缓存未命中才插「正在载入」占位，且插在 await 之前', () => {
  const body = bodyOf(codeOnly(read('public/js/reader.js')), 'renderChapter');
  const iCheck = body.indexOf("if (!state.cache.has(book.id + '#' + ch.key))");
  const iWait = body.indexOf('正在载入本章…');
  const iAwait = body.indexOf('await loadChapter(idx)');
  assert.ok(iCheck > 0, '缺少「缓存未命中」判据——命中缓存时插占位会闪一下');
  assert.ok(iWait > 0, '缺少「正在载入本章…」占位');
  assert.ok(iAwait > iWait, '占位必须在等待正文之前插进去');
  // 样式得有落点（否则只是一段裸文本）
  assert.match(read('public/css/style.css'), /#readArt \.ch-loading \{/);
});
