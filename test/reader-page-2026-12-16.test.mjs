/* reader-page-2026-12-16.test.mjs — 触屏翻页：按整行分页，不再出现顶/底半截行
 *
 * 缺陷背景：page() 旧实现是 `scrollTop += dir * clientHeight * 0.9`。步长不是行高整数倍，
 * 又不看当前停在行内哪里：翻完一页顶部、底部各挂半截行，再翻一次误差继续叠加 —— 用户
 * 反馈「触屏翻页后新页还是两行半截」。
 *
 * 修复契约为两件事：
 *   ① 新页首行顶对齐视口顶、末行底对齐视口底（pageWindow 纯函数，按实测行 tops 切页，
 *      段间 margin 不假设等距网格；跨段不足一行就留到页底留白，不裁行）；
 *   ② 页面可视高度临时收窄到整行总高（style.bottom，露出 #view-read 的阅读主题底色），
 *      收窄/缓存只在换章、改字号行距、关阅读器时复位；短章（正文一屏装得下）不动。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDom } from './_dom-stub.mjs';

installDom(); // reader.js 顶层读 localStorage，需要最小 DOM 环境

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { pageWindow } = await import('../public/js/reader.js');

const uniform = (n, lh) => Array.from({ length: n }, (_, i) => i * lh);
const inTops = (tops, y, eps = 0.01) => tops.some((t) => Math.abs(t - y) <= eps);
const isBottom = (tops, lh, y, eps = 0.01) => tops.some((t) => Math.abs(t + lh - y) <= eps);

test('整行分页（向下）：均匀行网格，新页顶是行顶、底是行底', () => {
  const lh = 20;
  const tops = uniform(50, lh);
  const win = pageWindow(tops, lh, 0, 210, 210, 1);
  assert.ok(win, '第一页之后应还有下一页');
  assert.ok(inTops(tops, win.y), '新页 scrollTop 必须落在某行顶部，不能停在行中间（顶部半截）');
  assert.ok(isBottom(tops, lh, win.y + win.h), '新页底必须落在某行底部，不能停在行中间（底部半截）');
  assert.ok(win.h <= 210 + 1e-6, '可视高度不能超过原始视口');
  assert.equal(win.y, 200, '第 0 页放下 0..9 行（底 200），下一页从第 10 行（top=200）开始');
});

test('整行分页（向下）：顶部已是半截行时，新页仍整行起头且不后退', () => {
  const lh = 20;
  const tops = uniform(50, lh);
  const win = pageWindow(tops, lh, 205, 200, 200, 1);
  assert.ok(win);
  assert.ok(inTops(tops, win.y) && win.y > 205, '新页首行在当前位置之下且对齐行顶');
  assert.ok(isBottom(tops, lh, win.y + win.h), '新页底对齐行底');
});

test('整行分页（向上）：新页最后一行紧贴当前页首行上方，底对齐', () => {
  const lh = 20;
  const tops = uniform(50, lh);
  const win = pageWindow(tops, lh, 200, 200, 210, -1);
  assert.ok(win);
  assert.equal(win.y, 0);
  assert.equal(win.h, 200, '上一页恰好容纳第 0..9 行（0..200）');
  const mid = pageWindow(tops, lh, 400, 200, 210, -1);
  assert.ok(mid);
  assert.ok(inTops(tops, mid.y) && isBottom(tops, lh, mid.y + mid.h));
  assert.equal(mid.y + mid.h, 400, '上一页底应正好衔接当前页顶（200..400）');
});

test('整行分页（向上）：顶部半截行也回到上一整行，不丢行', () => {
  const lh = 20;
  const tops = uniform(50, lh);
  const win = pageWindow(tops, lh, 405, 200, 200, -1);
  assert.ok(win);
  assert.ok(inTops(tops, win.y));
  assert.ok(isBottom(tops, lh, win.y + win.h));
  assert.ok(win.y + win.h <= 405 + 0.01, '新页底不能越过旧页顶');
});

test('到顶 / 到底返回 null：交给调用方的 atTop / atBottom 章节跳转', () => {
  const lh = 20;
  const tops = uniform(50, lh);
  assert.equal(pageWindow(tops, lh, 0, 200, 200, -1), null, '已在章首');
  assert.equal(pageWindow(tops, lh, 900, 200, 200, 1), null, '已无下一整行');
  assert.equal(pageWindow([], lh, 0, 200, 200, 1), null, '空正文不崩');
});

test('段落间距不假设等距网格：跨段时新页顶/底仍严格落在真实行边界', () => {
  const lh = 20;
  // 三段：段内行距 20，段间多 7px（相当于 0.42em 左右的 margin）
  const tops = [0, 20, 40, 67, 87, 107, 134.4, 154.4, 174.4, 194.4, 221.4, 241.4];
  for (const top of [0, 60, 134.4, 180]) {
    for (const dir of [1, -1]) {
      const win = pageWindow(tops, lh, top, 200, 200, dir);
      if (!win) continue;
      assert.ok(inTops(tops, win.y), `dir=${dir} top=${top}: 新页顶 ${win.y} 不是行顶`);
      assert.ok(isBottom(tops, lh, win.y + win.h), `dir=${dir} top=${top}: 新页底不是行底`);
      assert.ok(win.h <= 200 + 1e-6, `dir=${dir} top=${top}: 高度超出视口`);
      if (dir > 0) assert.ok(win.y > top - 0.01, '向下翻不能后退');
      else assert.ok(win.y + win.h <= top + 0.01, '向上翻不能越过旧页顶');
    }
  }
});

test('连续向下翻页：顺序覆盖每一行，不丢行、不重复、每页上下都是整行', () => {
  const lh = 20;
  // 混合段落间距（6 行一段，段间 +7.5）
  const tops = [];
  let cur = 0;
  for (let g = 0; g < 8; g++) {
    if (g) cur += 7.5; // 段间 margin
    for (let k = 0; k < 6; k++) tops.push(cur + k * lh);
    cur += 6 * lh;
  }
  const maxH = 210;
  const seen = [];
  // 第 0 页（还未经过 page()）：当前视口里完整放下的行
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] + lh <= maxH + 0.5) seen.push(i);
    else break;
  }
  let top = 0, curH = maxH;
  for (let guard = 0; guard < 100; guard++) {
    const win = pageWindow(tops, lh, top, curH, maxH, 1);
    if (!win) break;
    const start = tops.findIndex((t) => Math.abs(t - win.y) < 1e-6);
    assert.ok(start >= 0, '页首未落在行顶');
    const end = tops.findIndex((t) => Math.abs(t + lh - (win.y + win.h)) < 1e-6);
    assert.ok(end >= start, '页底未落在某行底');
    for (let i = start; i <= end; i++) seen.push(i);
    top = win.y;
    curH = win.h;
  }
  assert.deepEqual(seen, Array.from({ length: tops.length }, (_, i) => i), '向下翻页应逐行覆盖且不重不漏');
});

test('翻回第一页带回章头：首行上方还有内容时页顶回到 0', () => {
  const lh = 20;
  // 章头/顶部留白占 60px，正文行从 60 开始
  const tops = Array.from({ length: 30 }, (_, i) => 60 + i * lh);
  const win = pageWindow(tops, lh, 360, 200, 400, -1);
  assert.ok(win);
  assert.equal(win.y, 0, '第一页页顶应回到内容 0（带出章头），而不是从首行 60 开始把章名跳过');
  assert.ok(isBottom(tops, lh, win.y + win.h), '页底仍对齐最后一行行底');
  assert.ok(win.h <= 400 + 1e-6);
});

test('末页/章首越界交给章节跳转；收窄留白点击由 #view-read 转发', () => {
  const js = read('public/js/reader.js');
  assert.match(
    js,
    /if \(lastBottom <= el\.scrollTop \+ el\.clientHeight \+ 2\) \{ goto\(state\.cur \+ 1\); return; \}/,
    '末行已完整可见时应直接进下一章（再滚到底会把顶部行顶对齐破坏掉）'
  );
  assert.match(
    js,
    /if \(e\.target === els\.root\) onTapPage\(e\);\s*else closeMore\(\);/,
    '收窄后底部留白（target=#view-read）必须在主点击委托里走 onTapPage，否则最后几行时下半屏点不动'
  );
  assert.ok(
    !/els\.root\.addEventListener\('click'/.test(js),
    '不得另挂 root click 转发：主委托先 closeMore，转发时 hadLayer 已为 false → 关菜单会顺带翻页'
  );
  assert.match(js, /const floorY = el\.scrollHeight - lay\.maxH;/, '末页不足一屏时应从末行向上回填满屏');
  assert.match(js, /pageWindow\(lay\.tops, lay\.lh, el\.scrollTop, el\.clientHeight, lay\.maxH, dir\)/);
});

test('非整数行高（字号 18 × 行距 1.95 = 35.1px）同样对齐', () => {
  const lh = 35.1;
  const tops = [];
  for (let g = 0; g < 5; g++) {
    const base = g * (8 * lh + 7.56);
    for (let k = 0; k < 8; k++) tops.push(base + k * lh);
  }
  const maxH = 600;
  let top = 0, curH = maxH;
  for (let guard = 0; guard < 30; guard++) {
    const win = pageWindow(tops, lh, top, curH, maxH, 1);
    if (!win) break;
    assert.ok(inTops(tops, win.y), '新页顶未对齐行顶');
    assert.ok(isBottom(tops, lh, win.y + win.h), '新页底未对齐行底');
    assert.ok(win.h <= maxH + 1e-6);
    top = win.y;
    curH = win.h;
  }
});

test('接线：page() 走整行分页 + 收窄视口；换章/改设置/关阅读器复位缓存与收窄', () => {
  const js = read('public/js/reader.js');
  assert.match(js, /export function pageWindow\(tops, lh, top, curH, maxH, dir\)/, '缺可单测的整行分页纯函数');
  assert.match(js, /function pageLayout\(\)/, '缺行位置实测');
  assert.match(js, /art\.querySelectorAll\('p'\)/, '行位置必须来自正文段落实测');
  assert.match(js, /const lines = Math\.max\(1, Math\.round\(r\.height \/ lh\)\)/, '段落行数须按行高换算');
  assert.match(js, /el\.style\.bottom = \(lay\.baseBottom \+ cut\) \+ 'px'/, '缺视口收窄（底部留白吸收行底零头）');
  assert.match(js, /function fitChapterTop\(\)/, '缺章首第一页的底部对齐');
  assert.match(js, /fitChapterTop\(\);/, '章首第一页未调用 fitChapterTop');

  const fnBody = (name) => {
    const at = js.indexOf('function ' + name + '(');
    assert.ok(at >= 0, '找不到 ' + name);
    const open = js.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < js.length; i++) {
      if (js[i] === '{') depth++;
      else if (js[i] === '}') {
        depth--;
        if (!depth) return js.slice(open, i + 1);
      }
    }
    throw new Error('花括号未配平: ' + name);
  };
  assert.match(fnBody('closeReader'), /resetPageLayout\(\)/, 'closeReader 未复位整行分页');
  assert.match(fnBody('renderChapter'), /resetPageLayout\(\)/, 'renderChapter 未复位整行分页');
  assert.match(fnBody('applyPref'), /resetPageLayout\(\)/, 'applyPref 未复位整行分页（改字号/行距/字体后缓存必须失效）');
  assert.match(fnBody('resetPageLayout'), /els\.scroll\.style\.bottom = ''/, '复位时必须撤销内联收窄');
});

test('底部留白与正文同色：#view-read 背景跟随阅读主题', () => {
  const css = read('public/css/style.css');
  const base = /#view-read \{([^}]*)\}/.exec(css);
  assert.ok(base, '找不到 #view-read 基础规则');
  assert.match(base[1], /background:\s*var\(--read-bg/, '底部收窄露出的区域必须是阅读主题底色');
  assert.ok(
    css.includes('#view-read { max-width: none; margin: 0; background: var(--read-bg, var(--bg)); }'),
    '桌面媒体查询里的 #view-read 背景也要跟随阅读主题'
  );
});
