/* star-optimistic.test.mjs — 用户实报「给小说加星标，有时候得刷新才显示」
 *
 * 根因（2026-11-03）：`safePatch` 在 PATCH 成功后调 `loadShelf()`，而 `loadShelf()` 无参时
 * **先用本地快照渲染**（打开提速的设计），再去拉网络。快照里星标还是旧值 —— 于是
 * 「点星标 → 界面先抹掉 → 网络回来才补上」；慢网或该次刷新被并发刷新顶掉（`seq !== shelfSeq`
 * 分支直接 return、不再重绘）时，星标就一直不出现，只能刷新页面。
 *
 * 修法：把状态先改在本地（连快照一起），网络只用于事后校正；失败回滚。
 * 本文件同时钉住「上传首包不得再把 editor.js 拖进来」和「上传域预热」两条，
 * 它们同属「相较于以前变慢/变卡」的那批感知问题。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** 剥掉整行注释：注释里提到函数名会让「顺序断言」假绿 */
const codeOnly = (src) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

/** 最小 localStorage：store.js 的 local.* 只在调用时访问，模块顶层不碰它 */
const bag = new Map();
globalThis.localStorage = {
  getItem: (k) => (bag.has(k) ? bag.get(k) : null),
  setItem: (k, v) => bag.set(k, String(v)),
  removeItem: (k) => bag.delete(k),
  clear: () => bag.clear(),
};

const { patchLocalBook, local } = await import('../public/js/store.js');

/* ── 1. 乐观更新本身：改值、给回滚原值、不改别的书 ── */
test('patchLocalBook：就地改目标书，返回可回滚的原值，不碰同书架其它书', () => {
  const books = [
    { id: 'a', title: 'A', star: false, pinned: false },
    { id: 'b', title: 'B', star: true },
  ];
  const backup = patchLocalBook(books, 'a', { star: true });
  assert.deepEqual(backup, { star: false });
  assert.equal(books[0].star, true);
  // 未在 patch 里的字段不得被动
  assert.equal(books[0].pinned, false);
  assert.equal(books[1].star, true);
});

/* ── 2. 回滚：失败时必须能一字不差地还原（否则「界面说加上了、服务端没有」）── */
test('patchLocalBook：用返回的 backup 回滚后与原对象逐字段相同', () => {
  const books = [{ id: 'a', star: false, pinned: true }];
  const before = { ...books[0] };
  const backup = patchLocalBook(books, 'a', { star: true, pinned: false });
  patchLocalBook(books, 'a', backup);
  assert.deepEqual(books[0], before);
});

/* ── 3. 目标不在书架（已被筛选掉/已删除）：返回 null 而不是抛，调用方据此跳过渲染 ── */
test('patchLocalBook：id 不在列表里返回 null，且不改动任何元素', () => {
  const books = [{ id: 'a', star: false }];
  assert.equal(patchLocalBook(books, 'nope', { star: true }), null);
  assert.equal(books[0].star, false);
  assert.equal(patchLocalBook(null, 'a', { star: true }), null);
});

/* ── 4. 快照必须同步：loadShelf() 会拿它当第一帧，写晚了星标仍会被盖回去 ── */
test('乐观更新后立即写快照：getShelfCache 读到的就是新状态', () => {
  const books = [{ id: 'a', title: 'A', star: false }];
  patchLocalBook(books, 'a', { star: true });
  local.setShelfCache(books);
  const snap = local.getShelfCache();
  assert.ok(snap, '快照应存在');
  assert.equal(snap.books[0].star, true);
});

/* ── 5. 顺序哨兵：必须先本地改 + 写快照，再 await 网络 ──
 *  只断言「存在 patchLocalBook」不够 —— 把它挪到 await 之后，功能会静默退化回原 bug。 */
test('safePatch：本地改动与快照写入都必须发生在 api.patchBook 之前', () => {
  const app = codeOnly(read('public/js/app.js'));
  const start = app.indexOf('async function safePatch(');
  assert.ok(start > 0, '找不到 safePatch');
  const end = app.indexOf('async function ', start + 10);
  const body = app.slice(start, end > 0 ? end : undefined);
  // 2026-11-03 全站审计：入参从 patch 变成 localOnly ? {...patch, updatedAt} : patch（跳过一次
  // 整份刷新时要本地补 updatedAt）。断言改为「以 books, id 开头的调用」，不再钉死第三参写法。
  const iLocal = body.search(/patchLocalBook\(books, id, /);
  const iSnap = body.indexOf('local.setShelfCache(books)');
  const iReq = body.indexOf('await api.patchBook');
  assert.ok(iLocal > 0, 'safePatch 里缺少乐观更新');
  assert.ok(iSnap > 0, 'safePatch 里缺少快照同步');
  assert.ok(iReq > 0, 'safePatch 里找不到 api.patchBook');
  assert.ok(iLocal < iReq, '乐观更新必须在发请求之前');
  assert.ok(iSnap < iReq, '快照同步必须在发请求之前');
});

/* ── 6. 上传首包不得包含章节编辑器 ──
 *  editor.js 21.4 KB，只有「编辑章节」才用，却被 index.js 的静态 re-export 拖进每一次点「上传」。
 *  这里直接解析静态依赖闭包（比字符串断言强：换个写法仍能拦住）。 */
function staticClosure(entry) {
  const seen = new Set();
  const stack = [entry];
  const deps = (p) => {
    const src = fs.readFileSync(p, 'utf8');
    const out = [];
    const re = /^\s*(?:import|export)[^;]*?from\s+['"](\.[^'"]+)['"]/gm;
    let m;
    while ((m = re.exec(src))) {
      let q = path.normalize(path.join(path.dirname(p), m[1]));
      if (!q.endsWith('.js')) q += '.js';
      if (fs.existsSync(q)) out.push(q);
    }
    return out;
  };
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p)) continue;
    seen.add(p);
    stack.push(...deps(p));
  }
  return seen;
}

test('上传首包：静态闭包不得包含 editor.js（它必须按需加载）', () => {
  const entry = path.join(ROOT, 'public/js/upload/index.js');
  const cl = staticClosure(entry);
  const editor = path.join(ROOT, 'public/js/upload/editor.js');
  assert.ok(!cl.has(editor), 'editor.js 又回到上传首包了 —— 它只在编辑章节时才用');
  // 上传入口本体与选文件/预览链路必须仍在首包里（别为了瘦身把必需模块也延迟了）
  for (const need of ['files.js', 'preview.js', 'upload.js']) {
    assert.ok(cl.has(path.join(ROOT, 'public/js/upload', need)), need + ' 不应被移出首包');
  }
});

/* ── 7. 预热：意图出现（指针移入/聚焦）与首屏空闲都要提前拉上传域 ──
 *  这是「点上传后几秒没反应」的正解：把下载提前到用户还没点的时候。 */
test('上传域预热：指针移入/聚焦即预取，登录进书架后空闲再预取一次', () => {
  const app = codeOnly(read('public/js/app.js'));
  assert.match(app, /els\.uploadBtn\.addEventListener\('pointerenter', warmUpload/);
  assert.match(app, /els\.uploadBtn\.addEventListener\('focus', warmUpload/);
  assert.match(app, /onIdle\(warmUpload, 4000\)/);
  // 预热必须静默：它失败不该弹任何提示（真正点击时 lazyOpen 才给可见反馈）
  assert.match(app, /function warmUpload\(\) \{\s*ensureUpload\(\)\.catch\(\(\) => \{\}\);/);
});
