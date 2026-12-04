/* shelf-prog.test.mjs — 书架进度合并（本地镜像 vs 服务端 index 镜像）
 *
 * 真 BUG（2026-12-03 实报）：手机读完不变灰、看完不自动前排。
 * 服务端 index 的 prog 只在「换章 / 读完状态翻转」时写（消写放大），章内滚动不写；
 * 而书架渲染直接吃这份镜像。于是「本设备刚在末章滚到底」还没落盘时，
 * 一次 GET /api/books 就把刚变灰的卡片翻回「在读」、把刚读过的书退回原位。
 * 修法：任何一次从服务端拿书架数据都过 mergeProg，本地镜像更新则本地说了算。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeProg } from '../public/js/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('合并：本地镜像更新 → 以本地为准（服务端镜像还没跟上读完那一刻）', () => {
  const b = { id: 'a', chapterCount: 3, prog: { ch: 1, ratio: 0.1, updatedAt: 1000 } };
  const p = { ch: 3, ratio: 1, updatedAt: 2000 };
  const m = mergeProg(b, p);
  assert.deepEqual(m.prog, { ch: 3, ratio: 1, updatedAt: 2000, baseAt: 2000 });
  assert.equal(m.id, 'a');
  assert.equal(m.chapterCount, 3, '非 prog 字段必须原样带过');
});

test('合并：服务端更新 → 保留服务端（另一台设备读得更晚）', () => {
  const b = { id: 'a', prog: { ch: 5, ratio: 0.8, updatedAt: 5000 } };
  const m = mergeProg(b, { ch: 3, ratio: 1, updatedAt: 2000 });
  assert.equal(m, b, '未更新时必须返回原对象，供调用方用引用相等判断「要不要重绘」');
});

test('合并：时间相同 → 保留服务端（>= 而非 >，避免抖动重绘）', () => {
  const b = { id: 'a', prog: { ch: 2, ratio: 0.5, updatedAt: 3000 } };
  assert.equal(mergeProg(b, { ch: 2, ratio: 0.5, updatedAt: 3000 }), b);
});

test('合并：服务端没有进度 → 用本地镜像补上', () => {
  const b = { id: 'a', prog: null };
  assert.deepEqual(mergeProg(b, { ch: 2, ratio: 0.6, updatedAt: 100 }).prog, { ch: 2, ratio: 0.6, updatedAt: 100, baseAt: 100 });
});

test('合并：脏镜像不参与（无 updatedAt / 章号 <= 0 / 非数字）', () => {
  const b = { id: 'a', prog: { ch: 1, ratio: 0.1, updatedAt: 900 } };
  assert.equal(mergeProg(b, null), b);
  assert.equal(mergeProg(b, {}), b);
  assert.equal(mergeProg(b, { ch: 3, ratio: 1 }), b, '无 updatedAt');
  assert.equal(mergeProg(b, { ch: 0, ratio: 1, updatedAt: 9999 }), b, 'ch=0');
  assert.equal(mergeProg(b, { ch: -2, ratio: 1, updatedAt: 9999 }), b, 'ch<0');
  assert.equal(mergeProg(b, { ch: 'x', ratio: 1, updatedAt: 9999 }), b, 'ch 非数字');
});

test('合并：ratio 越界被夹到 [0,1]（脏数据不得把角标算到 150%）', () => {
  const b = { id: 'a', prog: null };
  assert.equal(mergeProg(b, { ch: 2, ratio: 1.5, updatedAt: 100 }).prog.ratio, 1);
  assert.equal(mergeProg(b, { ch: 2, ratio: -3, updatedAt: 100 }).prog.ratio, 0);
  assert.equal(mergeProg(b, { ch: 2, updatedAt: 100 }).prog.ratio, 0, '缺 ratio 视为 0');
});

test('合并：纯函数 —— 不修改传入的书架对象', () => {
  const b = { id: 'a', prog: { ch: 1, ratio: 0.1, updatedAt: 1000 } };
  const snapshot = JSON.parse(JSON.stringify(b));
  mergeProg(b, { ch: 3, ratio: 1, updatedAt: 2000 });
  assert.deepEqual(b, snapshot, '入参被就地改写会让 loadShelf 的返回值得不到新对象');
});

test('接线：书架拿服务端数据时必须过 withLocalProg（否则读完变灰会被覆盖回去）', () => {
  const src = read('public/js/app.js');
  assert.match(src, /books\s*=\s*data\.books\.map\(withLocalProg\)/,
    'loadShelf 的赋值点漏了 mergeProg：服务端镜像滞后时会把已读完翻回在读');
  assert.match(src, /function withLocalProg\(b\)\s*\{\s*return mergeProg\(b, local\.getProg\(b\.id\)\);/,
    'withLocalProg 必须把本地镜像喂给 mergeProg');
  // 两处快照入口（boot 秒开 / loadShelf 兜底）同样不能裸用 snap.books
  const snapUses = src.match(/books = snap\.books(?!\.map)/g) || [];
  assert.equal(snapUses.length, 0, '快照渲染也要合并本地镜像：第 ' + snapUses.length + ' 处裸赋值');
});
