/* prog-line-2026-12-15.test.mjs — 手机阅读底栏进度线：触屏整条不渲染
 *
 * 线上反馈：这根 2px 细线向上有 28px 热区，正好压在拇指上下滑动的路径上。
 * 手机滚动时擦到底栏上沿，容易进入「轻点预览 → 再点跳转」；更糟的是
 * touch-action:none 会把这一次滚动吃掉，页面像卡住。两段确认只防误跳章，
 * 防不了误吃手势 —— 只保留「不可点」仍是一条随时会被碰到的装饰线，改成整条隐藏。
 *
 * 约束：触屏（pointer: coarse）display:none；鼠标（pointer: fine）保留原进度线与
 * 轻点/拖动跳章能力，不能被顺手关掉。全书进度在章节头「第 x / y 章 · 全文 n%」仍可见。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripCssComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');

test('触屏上进度线整条隐藏：display:none 写在 pointer: coarse 块内', () => {
  const css = stripCssComments(read('public/css/style.css'));
  const m = /@media \(pointer: coarse\) \{\s*\.read-prog \{[^}]*display: none;/.exec(css);
  assert.ok(
    m,
    '触屏必须整条隐藏 .read-prog：28px 热区落在拇指滑动路径上，误触会跳章并吃掉这次滚动'
  );
});

test('鼠标仍保留进度线：基础 .read-prog 规则存在且不能被隐藏', () => {
  const css = stripCssComments(read('public/css/style.css'));
  const base = /\.read-prog \{([^}]*)\}/.exec(css);
  assert.ok(base, '找不到 .read-prog 基础规则');
  assert.ok(
    !/display:\s*none/.test(base[1]),
    'display:none 只能锁在 pointer: coarse 内；写进基础段会让桌面鼠标也看不到进度线'
  );
});

test('触屏规则排在基础规则之后：先声明进度线，再按设备类型隐藏', () => {
  const css = stripCssComments(read('public/css/style.css'));
  const baseAt = css.indexOf('.read-prog {');
  const coarseAt = css.indexOf('.read-prog { display: none;');
  assert.ok(baseAt >= 0 && coarseAt > baseAt, 'coarse 覆盖必须晚于基础定义，否则会被基础规则反覆盖');
});

test('reader.js 的鼠标手势仍在：pointerdown / pointerup 绑定没有被删', () => {
  const js = read('public/js/reader.js');
  assert.match(js, /p\.addEventListener\('pointerdown'/, '鼠标轻点预览 / 拖动跳章依赖 pointerdown');
  assert.match(js, /p\.addEventListener\('pointerup'/, '松手提交跳章依赖 pointerup');
});