/* diag.test.mjs — 残留诊断 API（书架「检查残留」）单测
 * 覆盖：全空库 / 无主书（creating）/ 已删残留对象 / 章节孤儿 / 批量删除 /
 *       无主书移入回收站 / 未登录 401 / meta 前缀拒删 / 活书正常正文不误报
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memStore, req, call, login } from './_harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** 去掉注释行：源码断言只认代码，别被注释里的同名文字骗过 */
const codeOnly = (src) =>
  src.split('\n').filter((l) => {
    const t = l.trim();
    return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  }).join('\n');
/** 取函数体（到下一个顶层 function 声明为止） */
function bodyOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, `找不到 ${name}`);
  const rest = src.slice(start + 10);
  const m = rest.search(/\n(?:async )?function /);
  return m >= 0 ? rest.slice(0, m) : rest;
}

async function makeReadyBook(store, cookie, title, n) {
  const chapters = Array.from({ length: n }, (_, i) => '第' + (i + 1) + '章 章' + (i + 1));
  let r = await call(
    store,
    req('/api/books', { method: 'POST', cookie, body: { title, author: '作者', tags: [], chapters, wordCount: n * 10, cleanVer: 1 } })
  );
  assert.equal(r.status, 200);
  const id = r.data.id;
  for (let i = 0; i < n; i++) {
    await call(store, req(`/api/books/${id}/chapters/${i + 1}`, { method: 'PUT', cookie, body: '正文' + (i + 1) }));
  }
  await call(store, req(`/api/books/${id}/raw`, { method: 'PUT', cookie, body: new TextEncoder().encode('raw-' + title) }));
  r = await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  assert.equal(r.status, 200);
  return { id, title };
}

const diag = async (store, cookie) => (await call(store, req('/api/diag/orphans', { cookie }))).data;

test('diag：未登录 401', async () => {
  const store = memStore();
  const r = await call(store, req('/api/diag/orphans'));
  assert.equal(r.status, 401);
});

test('diag：空库一切干净，活书正常正文不误报', async () => {
  const store = memStore();
  const cookie = await login(store);
  let d = await diag(store, cookie);
  assert.equal(d.summary.residue + d.summary.orphanBooks + d.summary.chapterOrphans, 0);

  await makeReadyBook(store, cookie, '正常书', 3);
  d = await diag(store, cookie);
  assert.equal(d.summary.orphanBooks, 0, 'ready 书在架，不算无主书');
  assert.equal(d.summary.chapterOrphans, 0, '活书正常章节正文不得误报');
  assert.equal(d.summary.residue, 0);
  assert.equal(d.liveBooks, 1);
});

test('diag：未发布半成品（creating）记为无主书，可移入回收站', async () => {
  const store = memStore();
  const cookie = await login(store);
  const r = await call(
    store,
    req('/api/books', { method: 'POST', cookie, body: { title: '半成品', chapters: ['第1章'], wordCount: 10 } })
  );
  assert.equal(r.status, 200);
  const id = r.data.id;

  const d = await diag(store, cookie);
  assert.equal(d.summary.orphanBooks, 1);
  const ob = d.orphanBooks[0];
  assert.equal(ob.id, id);
  assert.equal(ob.status, 'creating');

  // 移入回收站（软删接纳无主书）→ 无主书清零、回收站 +1
  const s = await call(store, req(`/api/books/${id}`, { method: 'DELETE', cookie }));
  assert.equal(s.status, 200);
  const d2 = await diag(store, cookie);
  assert.equal(d2.summary.orphanBooks, 0);
  const t = await call(store, req('/api/trash', { cookie }));
  assert.equal(t.data.books.length, 1);
});

test('diag：已删书的伴生残留与无 meta 正文可列出并批量删除', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 造一个「已删干净」参照：建书 → 软删 → 回收站彻底删除 → 全库应无残留
  const { id } = await makeReadyBook(store, cookie, '将删之书', 2);
  await call(store, req(`/api/books/${id}`, { method: 'DELETE', cookie })); // 移入回收站
  await call(store, req(`/api/trash/${id}`, { method: 'DELETE', cookie })); // 彻底删除
  let d = await diag(store, cookie);
  assert.equal(d.summary.residue + d.summary.orphanBooks + d.summary.chapterOrphans, 0, '正常删书路径不得留下任何残留');

  // 手工塞三类「漏删/中断」对象（模拟历史缺陷产物）
  store._map.set('text/n_res001/k_orphan.txt', '残留正文');
  store._map.set('raw/n_res001.txt', '残留 raw');
  store._map.set('progress/n_res001.json', '{"ch":1,"ratio":0}');
  d = await diag(store, cookie);
  assert.equal(d.summary.residue, 3);
  const keys = d.residue.map((o) => o.key).sort();
  assert.deepEqual(keys, ['progress/n_res001.json', 'raw/n_res001.txt', 'text/n_res001/k_orphan.txt']);

  // 批量删除
  const del = await call(store, req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: keys } }));
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted, 3);
  const d2 = await diag(store, cookie);
  assert.equal(d2.summary.residue, 0);
});

test('diag：活书章表外正文记为章节孤儿，可删；meta 前缀拒删', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id, title } = await makeReadyBook(store, cookie, '孤儿宿主', 2);

  store._map.set(`text/${id}/zz_ghost.txt`, '孤儿正文'); // 章表外 key
  const d = await diag(store, cookie);
  assert.equal(d.summary.chapterOrphans, 1);
  assert.equal(d.chapterOrphans[0].key, `text/${id}/zz_ghost.txt`);
  assert.equal(d.chapterOrphans[0].bookTitle, title);
  assert.equal(d.chapterOrphans[0].known, false, '不在 meta.orphans 登记的未登记孤儿');

  const key = `text/${id}/zz_ghost.txt`;
  const del = await call(store, req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: [key] } }));
  assert.equal(del.data.deleted, 1);
  const d2 = await diag(store, cookie);
  assert.equal(d2.summary.chapterOrphans, 0);

  // meta/* 前缀必须拒删（防止误删书元数据/系统文件）→ 无合法对象，400 且零删除
  const bad = await call(
    store,
    req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: [`meta/${id}.json`, 'meta/index.json'] } })
  );
  assert.equal(bad.status, 400, 'meta 前缀对象必须整体拒绝');
});

test('diag：DELETE 空列表 / 非法 body 校验', async () => {
  const store = memStore();
  const cookie = await login(store);
  let r = await call(store, req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: [] } }));
  assert.equal(r.status, 400);
  r = await call(store, req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: ['../meta/x.json'] } }));
  assert.equal(r.status, 400);
});

test('diag：活书当前章节正文 / raw / progress 经 DELETE 一律拒删', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeReadyBook(store, cookie, '拒删书', 2);

  // 当前章节正文 + 活书原件 + 进度 → 全部拒删（防扫描后竞态误删活书数据）
  const del = await call(
    store,
    req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: [`text/${id}/1.txt`, `raw/${id}.txt`, `progress/${id}.json`] } })
  );
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted, 0, '活书当前章节/raw/progress 一律拒删');
  assert.equal(del.data.skipped, 3);

  // 正文未被删，仍能读到
  const t1 = await call(store, req(`/api/books/${id}/chapters/1`, { cookie }));
  assert.equal(t1.text, '正文1');
  // 扫描依旧干净（无残留可清理）
  const d = await diag(store, cookie);
  assert.equal(d.summary.residue, 0);
});

test('diag：回验吃满预算时删除阶段不被饿死（回验/删除预算分离）', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 50 本活书：每本的章表外 key 都要 readBook 回验一次——旧实现（回验/删除共用预算）
  // 会把 used 顶满 45 → 删除阶段 deleted=0；新实现回验上限 30，余下留给删除
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const r = await makeReadyBook(store, cookie, '宿主' + i, 1);
    ids.push(r.id);
  }
  // 16 个非活书残留：排在最前，无需回验即进待删队列
  const residue = [];
  for (let i = 0; i < 16; i++) {
    const k = `text/n_res00${i}/k.txt`;
    store._map.set(k, '残留');
    residue.push(k);
  }
  // 其后跟 50 个活书章表外 key，把回验预算吃满
  const liveGhosts = ids.map((id) => `text/${id}/zz_ghost.txt`);
  const del = await call(
    store,
    req('/api/diag/orphans', { method: 'DELETE', cookie, body: { objects: [...residue, ...liveGhosts] } })
  );
  assert.equal(del.status, 200);
  // 旧实现：回验与删除共用计数器 → 回验把 used 顶满 → deleted=0，残留一条都清不掉
  assert.ok(del.data.deleted > 0, `删除阶段不应被回验饿死，实际 deleted=${del.data.deleted}`);
  const alive = residue.filter((k) => store._map.has(k));
  assert.equal(alive.length, residue.length - del.data.deleted, '删除计数应与实际移除的对象数一致');
});

test('diag：书多导致预算耗尽时返回 incomplete 而非报错', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 造 45 本未入架半成品：无主 meta 逐本 readBook → 顶到 DIAG_SUB_BUDGET
  for (let i = 0; i < 45; i++) {
    const r = await call(store, req('/api/books', { method: 'POST', cookie, body: { title: '孤儿' + i, chapters: ['第1章'], wordCount: 10 } }));
    assert.equal(r.status, 200);
  }
  const d = await diag(store, cookie);
  assert.equal(d.incomplete, true, '预算耗尽应标记 incomplete 而非抛错');
  assert.equal(d.summary.orphanBooks, 45, '无主书条目仍全部列出（未读取的标 unknown）');
});

/* ---------------- 一键「全部移入回收站」（2026-12-03） ----------------
 * 面板原来只有逐行按钮：几十本无主书要点几十次、确认几十次。前端因此加了一个整组按钮，
 * 但**批量语义落在服务端已有的单本软删上**（无主书不在索引里，batch.js 的 action:'delete'
 * 只处理在架书，给不了这个能力）。所以这里两件事都要钉住：
 *   ① 行为：连续多次 DELETE 无主书，回收站条目一本不少（trash 是 CAS 追加，最怕互相覆盖）；
 *   ② 接线：面板确实在循环调 deleteBook，别退回「只渲染按钮不接动作」。
 */
test('diag：多本无主书逐本移入回收站，回收站条目一条不少（批量按钮的服务端语义）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const r = await call(store, req('/api/books', { method: 'POST', cookie, body: { title: '中断残书' + i, chapters: ['第1章'], wordCount: 10 } }));
    assert.equal(r.status, 200);
    ids.push(r.data.id);
  }
  let d = await diag(store, cookie);
  assert.equal(d.summary.orphanBooks, 5, '5 本未上架书都该被识别为无主书');

  // 前端 trashAllBooks 的做法：串行逐本 DELETE
  for (const id of ids) {
    const r = await call(store, req(`/api/books/${id}`, { method: 'DELETE', cookie }));
    assert.equal(r.status, 200, '无主书软删必须成功（不能因为不在索引就 404）');
  }

  d = await diag(store, cookie);
  assert.equal(d.summary.orphanBooks, 0, '全部移走后无主书必须清零');
  const t = await call(store, req('/api/trash', { cookie }));
  const got = t.data.books.map((b) => b.id).sort();
  assert.deepEqual(got, ids.slice().sort(), '5 本必须一条不少地进回收站（CAS 追加不得互相覆盖）');
  assert.ok(t.data.books.every((b) => b.restorable === false), '未发布无主书不可恢复（恢复回书架只会是孤儿）');
});

test('diag 面板接线：无主书分组有整组按钮，且动作真的循环调用 deleteBook', () => {
  const src = read('public/js/panels/diag.js');
  const code = codeOnly(src);
  assert.match(code, /data-diag="trash-all-books"/, '无主书分组必须有「全部移入回收站」按钮');
  assert.match(code, /obs\.length > 1/, '只有一本时不该多长一个「全部」按钮（逐行按钮已够）');
  const body = bodyOf(code, 'trashAllBooks');
  assert.match(body, /api\.deleteBook\(ids\[i\]\)/, '批量动作必须逐本调用软删（无主书不在索引，批量接口覆盖不到）');
  assert.match(body, /modalGen\(\)/, '必须带世代/关窗判据，用户关掉弹层后要停止后续请求');
  assert.match(body, /handleAuth\(err\)/, '会话过期必须收敛，不能继续空转');
  const clickBody = codeOnly(bodyOf(code, 'onDiagBoxClick'));
  assert.match(clickBody, /trash-all-books/, '按钮必须有对应的动作分支');
  // 分支必须真的交给整组函数：写成「只移第一本」或「只弹一次确认」都会在这里变红
  assert.match(clickBody, /trashAllBooks\(ids\)/, '动作分支必须调用整组迁移函数，不能退化成单本');
});
