/* preflight-2026-12-03.test.mjs — 上线前审计（2026-12-03 晚）确认问题的回归
 *
 * 与 audit-2026-12-03.test.mjs 的分工：那份钉「上一批审计修好的东西不许回退」，
 * 这份钉「上线前这一轮又发现的 5 个问题」。能行为验证的一律走行为（OPDS 缓存命中响应头、
 * 上传取消闩锁），纯接线类的走源码断言（与 stale-state.test.mjs 同一手法）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memStore, req, call, login, makeReadyBook } from './_harness.mjs';
import * as upSession from '../public/js/upload/session.js';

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

const OPDS_CT = 'application/atom+xml; profile=opds-catalog; kind=acquisition; charset=utf-8';
const basic = (user, pass) => 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');

/* ── ① OPDS 缓存命中：返回给客户端的必须是 private, no-cache ──
 * 缓存副本本身带 max-age=60（不带就存不进 Cache API），上一版把 `hit` 原样 return ——
 * 等于把私人书目交给浏览器/中间缓存留 60s，与本函数的承诺相反。
 * 2026-12-10：对外口径从 no-store 改为 private, no-cache —— 否则浏览器不存响应，
 * 永远不会发 If-None-Match，目录的 ETag/304 就形同虚设（与书架响应同一取舍）。 */
test('OPDS 缓存命中：响应头重新按对外口径给（private, no-cache），不是缓存副本的 max-age', async () => {
  const store = memStore();
  const cookie = await login(store);
  // 必须先有一本书：缓存键依赖 root 的 etag，空库（root 尚未生成）本来就无从命中
  await makeReadyBook(store, cookie, 'OPDS 缓存命中验证');

  const cached = '<?xml version="1.0"?><feed><title>cached-copy</title></feed>';
  const puts = [];
  const fakeCache = {
    default: {
      async match() {
        return new Response(cached, { status: 200, headers: { 'content-type': OPDS_CT, 'cache-control': 'max-age=60' } });
      },
      async put(k) {
        puts.push(k.url);
      },
    },
  };

  const prev = globalThis.caches;
  globalThis.caches = fakeCache;
  try {
    const r = await call(store, req('/opds', { headers: { authorization: basic('r', 'test-pass') } }));
    assert.equal(r.status, 200);
    assert.equal(r.text, cached, '命中必须直接复用缓存体（省掉读+解析+拼 XML）');
    assert.equal(r.headers.get('cache-control'), 'private, no-cache', '命中路径也必须按对外口径，不能把 max-age=60 吐给客户端');
    assert.equal(r.headers.get('content-type'), OPDS_CT, '重包响应不能丢 content-type（阅读器按它判格式）');
    assert.equal(puts.length, 0, '命中不该再写一次缓存');
  } finally {
    if (prev === undefined) delete globalThis.caches;
    else globalThis.caches = prev;
  }
});

/* ── ② PATCH 就地合并后必须作废在途 loadShelf ──
 * 不再重拉整份书架之后，写之前发起的那次读如果后返回，它就是「最后发起的一次」，
 * 世代校验会放行 → 刚保存的书名/标签被整体换回旧值。 */
test('safePatch / markReadDone：合并服务端摘要后推进 shelfSeq', () => {
  const app = codeOnly(read('public/js/app.js'));
  for (const fn of ['safePatch', 'markReadDone']) {
    const body = bodyOf(app, fn);
    assert.match(body, /shelfSeq\+\+/, `${fn} 合并后必须作废在途 loadShelf（否则旧响应把改动盖回去）`);
  }
});

/* ── ③ 上传取消闩锁 ── */
test('上传会话：cancel 是闩锁，begin 不得解除它（否则循环自己的 begin 会把登出设的闩锁清掉）', () => {
  upSession.resume();
  const s = upSession.begin({ title: 'x', bytes: new Uint8Array(1) });
  assert.equal(upSession.cancelled(), false);

  upSession.cancel();
  assert.equal(upSession.cancelled(), true, 'cancel 必须置位');
  assert.equal(upSession.current(), null, 'cancel 必须同时丢会话（bytes/preview 不能留在内存）');

  upSession.begin({ title: 'y' }); // 模拟批量循环下一轮
  assert.equal(upSession.cancelled(), true, 'begin 不许解除闩锁');

  upSession.resume(); // 新的 handleFiles 入口才复位
  assert.equal(upSession.cancelled(), false);
  upSession.cancel();
});

test('批量导入：循环每轮检查取消、登出后不再弹「成功/失败」', () => {
  const src = codeOnly(read('public/js/upload/files.js'));
  assert.match(src, /if \(upSession\.cancelled\(\)\) break;/, '循环必须检查取消闩锁（否则每本 401 空转）');
  assert.match(src, /if \(aborted\) return;/, '已被登出终止时不许在登录页弹结果 toast');
  assert.match(src, /upSession\.resume\(\)/, '新一次上传流程必须复位取消态');
});

test('登出：上传收尾排在 offline.clearAll 的 await 之前（窗口内会话仍活）', () => {
  const app = codeOnly(read('public/js/app.js'));
  const body = bodyOf(app, 'finishLogout');
  const iDispose = body.indexOf('disposeUpload');
  const iClear = body.indexOf('offline.clearAll');
  assert.ok(iDispose > 0 && iClear > 0, '两处都必须存在');
  assert.ok(iDispose < iClear, 'disposeUpload 必须在 await offline.clearAll 之前（那个 await 是 IDB 事务窗口）');
});

/* ── ④ 章节编辑器关窗收尾：有写在飞时要等 ── */
test('编辑器关闭钩子：有写在飞时延后收尾，且延后路径不抢着说「已保存」', () => {
  const ed = codeOnly(read('public/js/upload/editor.js'));
  const open = bodyOf(ed, 'openChapterEditor');
  assert.match(open, /ceCollectWhenIdle\(/, '钩子必须走「等空闲」的收尾');

  const idle = bodyOf(ed, 'ceCollectWhenIdle');
  assert.match(idle, /ceLock > 0/, '必须判忙态（Esc/点遮罩不受按钮锁约束）');
  assert.match(idle, /setTimeout/, '有写在飞时要延后重试，而不是当场刷新');

  const collect = bodyOf(ed, 'ceCollect');
  assert.match(collect, /quiet = false/, 'ceCollect 必须支持静默模式');
  assert.match(collect, /if \(quiet\) return;/, '静默模式不得弹「已保存」（写可能刚失败）');
});

/* ── ⑤ 标签治理后刷新失败 → 强制回源 ── */
test('标签治理：loadShelf 失败时标签管理必须强制回源（否则对着旧标签重放合并）', () => {
  const app = codeOnly(read('public/js/app.js'));
  assert.match(app, /async function openTagMgr\(forceServer = false\)/, 'openTagMgr 必须支持强制回源');
  const mgr = bodyOf(app, 'openTagMgr');
  assert.match(mgr, /books\.length && !forceServer/, 'forceServer 时必须跳过本地派生');
  assert.match(app, /openTagMgr\(!fresh\)/, '治理收尾必须把刷新成败透传进去');
  assert.match(app, /addEventListener\('click', \(\) => openTagMgr\(true\)\)/, '「刷新」按钮必须显式回源');
});
