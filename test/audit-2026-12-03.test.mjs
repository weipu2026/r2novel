/* audit-2026-12-03.test.mjs — 全站审计（2026-12-03）确认问题的回归
 *
 * 每条用例对应审计报告里一条「已确认」的问题。原则：
 *   · 能行为验证的走行为（null 体 / 错位指针 / 进度钳制）；
 *   · UI 接线类（乐观写世代、缓存失效、关闭收尾、遮罩归属）走源码断言 —— 与项目既有
 *     stale-state.test.mjs 同一手法，用来钉「这段接线不许回退」，不假装能替代真机。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memStore, req, call, login, makeDraftBook, makeReadyBook, writeIdxShards } from './_harness.mjs';
import { pruneSelection, local } from '../public/js/store.js';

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

/* ── 后端：批量正文的 JSON `null` 不得打成 500 ── */
test('bulk chapters：请求体字面量 null 必须 400（旧实现 body.chapters 抛 TypeError → 500）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeDraftBook(store, cookie, 'null 体测试');
  const r = await call(store, req(`/api/books/${id}/chapters/bulk`, { method: 'POST', cookie, body: 'null' }));
  assert.equal(r.status, 400, `应给出可读的 400，实际 ${r.status}：${JSON.stringify(r.data)}`);
  assert.match(String(r.data.error || ''), /没有章节|无效/, '错误文案应指向「没有章节」或「无效请求体」');
});

/* ── 后端：批量操作遇到「map 有指针、分片缺书」的错位态，必须进 deferred 而非静默跳过 ── */
test('批量操作：指针错位（map 命中但分片内容缺书）必须回传 deferred 让客户端重试', async () => {
  const store = memStore();
  const cookie = await login(store);
  const a = await makeDraftBook(store, cookie, '在架书A');
  const b = await makeDraftBook(store, cookie, '错位书B');
  const entry = (id, title) => ({ id, title, status: 'ready', chapterCount: 1, wordCount: 1, updatedAt: 1, prog: null });
  await writeIdxShards(store, [[entry(a.id, '在架书A'), entry(b.id, '错位书B')]]);
  // 把 B 从分片内容里抹掉，但 root.map[b]=0 保留 —— 复刻「root 先落盘、分片写失败」的盘面。
  const shard = JSON.parse(store._map.get('meta/idx/s0.json'));
  shard.books = shard.books.filter((x) => x.id !== b.id);
  const body = JSON.stringify(shard);
  store._map.set('meta/idx/s0.json', body);
  store._map.set('meta/idx/s0.json.bak', body);

  const r = await call(store, req('/api/books/batch', {
    method: 'POST', cookie, body: { action: 'setFinished', ids: [b.id], finished: true },
  }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(Array.isArray(r.data.deferred), '响应必须带 deferred');
  assert.ok(r.data.deferred.includes(b.id), '错位书不得被静默丢弃：进 deferred 让客户端重试');
  assert.equal(r.data.skipped, 0, '错位书不该同时算成 skipped（失败且不重试）');
});

/* ── 后端：批量软删必须先写 trash 再摘索引（失败落在「用户仍看得见」的一侧）── */
test('batchSoftDelete：updateTrash 必须早于 idx.remove/save（否则 trash 失败会两头空）', () => {
  const body = bodyOf(codeOnly(read('src/api/batch.js')), 'batchSoftDelete');
  const iTrash = body.indexOf('await updateTrash(store,');
  const iRemove = body.indexOf('idx.remove(id)');
  const iSave = body.indexOf('idx.save(');
  assert.ok(iTrash > 0 && iRemove > 0 && iSave > 0, '找不到软删三步');
  assert.ok(iTrash < iRemove, '先写回收站再摘索引：反过来一旦 trash 失败，书从书架和回收站同时消失');
  assert.ok(iRemove < iSave, '摘除内存条目后才能落盘');
});

/* ── 后端：进度真值也要钳制到章数（只钳镜像会让 GET 返回 999/10）── */
test('进度：PUT 越界 ch 后 GET 返回章数上限，而不是原样 999', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '两章书', 2);
  const p = await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 999, ratio: 0.5 } }));
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const g = await call(store, req(`/api/progress/${id}`, { cookie }));
  assert.equal(g.data.ch, 2, '真值必须压回末章（2 章的书不该返回 999）');
});

/* ── 选择集剪选：筛选变化后必须剪掉不可见的书（否则「看不见却删得掉」）── */
test('pruneSelection：只剪不可见的、保留可见的，返回剪掉数量', () => {
  const sel = new Set(['a', 'b', 'c']);
  const n = pruneSelection(sel, new Set(['a', 'c', 'd']));
  assert.equal(n, 1);
  assert.deepEqual([...sel].sort(), ['a', 'c']);
});

test('pruneSelection：筛选收窄/翻页不误剪；空集与非法入参返回 0 不抛', () => {
  const sel = new Set(['a']);
  assert.equal(pruneSelection(sel, new Set(['a', 'b'])), 0, '可见项不得被剪');
  assert.equal(sel.size, 1);
  assert.equal(pruneSelection(new Set(), new Set(['a'])), 0);
  assert.equal(pruneSelection(null, new Set(['a'])), 0);
  assert.equal(pruneSelection(new Set(['a']), null), 0);
});

/* ── 登出清理：4 类本地键全清，其他键不碰（共享设备隐私）── */
test('local.clearAll：清书架/预设/阅读偏好与所有 rn_prog_*，不碰无关键', () => {
  const bag = new Map([
    ['rn_read_pref', '{}'],
    ['rn_shelf_cache', '{"books":[]}'],
    ['rn_preset_tags', '["科幻"]'],
    ['rn_prog_n_1', '{"ch":1}'],
    ['rn_prog_n_2', '{"ch":2}'],
    ['unrelated', 'keep'],
  ]);
  globalThis.localStorage = {
    getItem: (k) => (bag.has(k) ? bag.get(k) : null),
    setItem: (k, v) => bag.set(k, String(v)),
    removeItem: (k) => bag.delete(k),
    clear: () => bag.clear(),
    get length() { return bag.size; },
    key: (i) => Array.from(bag.keys())[i] ?? null,
  };
  try {
    local.clearAll();
    for (const k of ['rn_read_pref', 'rn_shelf_cache', 'rn_preset_tags', 'rn_prog_n_1', 'rn_prog_n_2']) {
      assert.ok(!bag.has(k), `${k} 必须被登出清理`);
    }
    assert.equal(bag.get('unrelated'), 'keep', '无关键不得被顺手删掉');
  } finally {
    delete globalThis.localStorage;
  }
});

/* ── 前端：乐观写必须参与 shelfSeq，被并发 loadShelf 覆盖后重新叠加 ── */
test('safePatch / markReadDone：成功后若世代已变，必须把本次 patch 重新叠加再写快照', () => {
  const app = codeOnly(read('public/js/app.js'));
  for (const fn of ['safePatch', 'markReadDone']) {
    const body = bodyOf(app, fn);
    assert.match(body, /const gen = shelfSeq;/, `${fn} 必须捕获进入时的 shelfSeq`);
    assert.match(body, /if \(gen !== shelfSeq\) \{[\s\S]*?patchLocalBook\(books, [\s\S]*?renderShelf\(\);[\s\S]*?\}/,
      `${fn} 在世代变化后必须重新叠加 patch 并重绘（否则星标/角标被并发刷新吃掉）`);
  }
});

/* ── 前端：单本删除要失效 tagCache 并校正失效的筛选维度 ── */
test('单本删除：成功后必须 tagCache = null 且校正 ui.tag/ui.author', () => {
  const app = codeOnly(read('public/js/app.js'));
  const iDrop = app.indexOf('const dropped = dropLocalBook(books, b.id);');
  assert.ok(iDrop > 0, '找不到单本删除路径');
  const seg = app.slice(iDrop, iDrop + 1400);
  assert.match(seg, /tagCache = null;/, '删除必须失效标签云计数缓存');
  // 2026-12-03 上线前审计：就地复制两份 if 已改成共用 reconcileFilters() —— 断言认「校正发生了」，
  // 不认「怎么写的」。将来加筛选维度（关键词/阅读状态/星标）只需改共用函数一处。
  assert.match(seg, /reconcileFilters\(\);/, '删除后必须校正失效的筛选条件（走共用函数）');
});

/* ── 前端：字号/行距数字标签随滑杆更新，而不是只在主题变化时重建 ── */
test('reader applyPref：ppFs/ppLh 文本必须无条件同步（旧实现只在主题变化时更新）', () => {
  const r = codeOnly(read('public/js/reader.js'));
  const body = bodyOf(r, 'applyPref');
  assert.match(body, /els\.ppFs\.textContent = state\.pref\.fs;/, '字号数字必须在 applyPref 里更新');
  assert.match(body, /els\.ppLh\.textContent = state\.pref\.lh\.toFixed\(2\);/, '行距数字必须在 applyPref 里更新');
});

/* ── 前端：阅读偏好只在登出复位，绝不能挂在「返回书架」共用的关阅读器路径上 ──
 * 2026-12-03 上线前审计纠正：上一版把 resetPref 塞进了 closeReaderIfLoaded，而那个函数
 * 同时被 onNavBack 调用 —— 于是每读一章点一次返回，字号/主题/行距就被重置回默认，
 * 而 resetPref 不写 localStorage，刷新页面又"恢复"，表现为「设置时灵时不灵」。
 * 这条用例因此改成双向断言：登出必须有，关阅读器必须没有。 */
test('resetPref：reader 导出、finishLogout 调用，closeReaderIfLoaded 不许调用', () => {
  const r = codeOnly(read('public/js/reader.js'));
  assert.match(r, /export function resetPref\(\) \{[\s\S]*?state\.pref = defaultPref\(\);/, 'reader 必须导出 resetPref');

  const app = codeOnly(read('public/js/app.js'));
  assert.match(bodyOf(app, 'finishLogout'), /resetPref/, '登出必须复位偏好（模块级内存态，local.clearAll 删不到）');
  assert.doesNotMatch(
    bodyOf(app, 'closeReaderIfLoaded'),
    /resetPref/,
    '禁止：closeReaderIfLoaded 也被 onNavBack 调用，放这里 = 每次返回书架都重置字号/主题'
  );
});

/* ── 前端：401 收敛幂等 + 登出清 colorCache ── */
test('expireSession 幂等；finishLogout 清 colorCache', () => {
  const app = codeOnly(read('public/js/app.js'));
  const body = bodyOf(app, 'expireSession');
  assert.match(body, /if \(expiring\) return;/, '401 收敛必须幂等（reader + openRead 会各触发一次）');
  assert.match(app, /colorCache\.clear\(\);/, '登出必须清书名→配色缓存');
});

/* ── 前端：章节编辑器 Esc/遮罩关闭也要收尾（刷新书架摘要）── */
test('编辑器：注册关闭钩子，Esc/遮罩关闭走同一收尾', () => {
  const ed = codeOnly(read('public/js/upload/editor.js'));
  const open = bodyOf(ed, 'openChapterEditor');
  assert.match(open, /setModalCloseHook\(/, '打开编辑器必须注册关闭前收尾钩子');
  // 2026-12-03 上线前审计：钩子改成「等写在飞落定再收尾」——Esc 不受忙态锁约束，
  // 直接 ceCollect 会读到写之前的摘要，并抢在失败之前弹「已保存」
  assert.match(open, /ceCollectWhenIdle\(/, '钩子里必须调用收尾（有写在飞时延后）');
  const fin = bodyOf(ed, 'finishChapterEditor');
  assert.match(fin, /setModalCloseHook\(null\)/, '「完成」路径要先摘钩子，避免重复收尾');
  const app = codeOnly(read('public/js/app.js'));
  const dismiss = bodyOf(app, 'modalDismiss');
  assert.match(dismiss, /modalCloseHook/, 'modalDismiss 必须在关闭前回调钩子');
});

/* ── 上传：cleaner 胜出编码只解一次（不许 197 行数、201 行再取）── */
test('detectEncoding：胜出编码整篇只解一次并复用', () => {
  const src = codeOnly(read('public/js/cleaner.js'));
  assert.match(src, /const fullText = decodeText\(bin, top\.encoding\) \|\| '';/,
    '必须把整篇解码结果存下来复用');
  assert.match(src, /text: fullText,/, '返回的 text 必须复用同一个解码结果');
  const i = src.indexOf('const fullText = decodeText');
  const seg = src.slice(i, i + 400);
  const calls = (seg.match(/decodeText\(bin, top\.encoding\)/g) || []).length;
  assert.equal(calls, 1, '胜出编码不得被整篇解码两次');
});

/* ── 上传：disposeCleaner 的「取消」不得触发同步兜底 ── */
test('cleaner-client：取消态不回退主线程（否则清完 detMemo 又被填满）', () => {
  const src = codeOnly(read('public/js/cleaner-client.js'));
  assert.match(src, /function killWorker\(err, cancelled = false\)/, 'killWorker 必须能标记取消');
  assert.match(src, /if \(e && e\.cancelled\) throw e;/, '取消必须冒泡，不得走 cleaner.processBook 兜底');
  assert.match(src, /killWorker\(new Error\('已取消'\), true\)/, 'disposeCleaner 必须以取消态终止');
  const idx = codeOnly(read('public/js/upload/index.js'));
  assert.match(idx, /export function disposeUpload\(\) \{[\s\S]*?upSession\.cancel\(\);[\s\S]*?disposeCleaner\(\);/,
    '登出必须 cancel 上传会话（清 bytes/preview + 刹住批量循环）并终止 Worker');
  // clear 只丢会话对象：批量循环下一轮 begin() 会重建会话继续跑 401，并重新把正文读进内存
  assert.doesNotMatch(idx, /disposeUpload\(\) \{[^}]*upSession\.clear\(\)/, '登出不许用 clear 代替 cancel');
});

/* ── 上传：忙碌遮罩归属本轮，作废轮不得撤新一轮的遮罩 ── */
test('preview：maskGen 归属本轮，作废轮不撤别人的遮罩', () => {
  const src = codeOnly(read('public/js/upload/preview.js'));
  assert.match(src, /let maskGen = 0;/, '必须有遮罩归属世代');
  assert.match(src, /maskGen = gen;/, '立遮罩时要记录本轮世代');
  const i = src.indexOf('processBookOff(sess.bytes, task)');
  const seg = src.slice(i, i + 700);
  assert.match(seg, /if \(showMask && maskGen === gen\) busyDone\(\);/, '只撤属于本轮的遮罩');
  assert.match(seg, /if \(e && e\.cancelled\) return;/, '取消态静默作废，不弹清洗失败');
});

/* ── 脚本：部署核验必须覆盖根路径 `/`（与 /index.html 是两个缓存键）── */
test('verify-deploy：文件清单必须包含根路径 /', () => {
  const src = read('scripts/verify-deploy.mjs');
  assert.match(src, /files\.push\(\{ rel: '\/', abs: path\.join\(PUBLIC, 'index\.html'\) \}\);/,
    '根路径 / 必须单独核验（边缘可能对 / 缓存旧 HTML）');
});

/* ── 门禁：三端 store 原语必须比形参个数，不只比方法名 ── */
test('check.mjs：STORE API 门禁同时校验形参个数', () => {
  const src = read('scripts/check.mjs');
  assert.match(src, /const arity = \(params\) =>/, '缺少形参个数解析');
  assert.match(src, /形参 \$\{b\} 个 ≠ \$\{base\.label\} 的 \$\{a\} 个/, '缺少签名漂移报错');
});

/* ── 配置：wrangler 不得重复定义代码兜底键 ── */
test('wrangler.toml：代码兜底键（SESSION_DAYS / BRUTE_*）不得写进 [vars]', () => {
  const toml = read('wrangler.toml');
  const vars = (toml.match(/\[vars\]([\s\S]*?)(?=\n\[|$)/) || [, ''])[1];
  for (const k of ['SESSION_DAYS', 'BRUTE_LIMIT', 'BRUTE_LOCK_MS', 'BRUTE_LOCK_MAX_MS']) {
    assert.ok(!new RegExp(`^[ \\t]*${k}[ \\t]*=`, 'm').test(vars), `${k} 不该在 wrangler.toml 有副本（默认值在代码兜底）`);
  }
});
