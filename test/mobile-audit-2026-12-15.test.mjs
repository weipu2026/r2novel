/* mobile-audit-2026-12-15.test.mjs — 手机端审计修复的静态契约
 *
 * 这一轮全部是「手机上真实会遇到、但桌面不会」的问题，运行时用例很难覆盖，
 * 因此用源码结构把关键判据钉住：
 *   ① 操作单必须自带 max-height + 滚动（横屏 844×390 实测前两项被顶出屏幕）；
 *   ② 批量勾选圈不能抽掉色点占位（否则圈压书名首字、卡高跳 4px）；
 *   ③ iOS 输入框 <16px 会聚焦放大：触屏统一 16px；
 *   ④ 章节标题在手机上独占一行（390 下原来只有 118px）；
 *   ⑤ 触控目标：顶栏伪元素热区、批量栏/预设标签真加高、目录行 44；
 *   ⑥ 平板 600–899 两列；≤480 的死规则已删；
 *   ⑦ 书架内层滚动不再把下拉链传给页面；
 *   ⑧ 进度线在触屏不渲染时不再逐帧写宽度。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const css = read('public/css/style.css');
const html = read('public/index.html');
const reader = read('public/js/reader.js');
const app = read('public/js/app.js');

test('操作单横屏不再被顶出屏幕：底部锚定有 max-height，桌面下拉有独立上限', () => {
  const base = /\.sheet \{([^}]*)\}/.exec(css);
  assert.ok(base, '找不到 .sheet 基础规则');
  assert.match(base[1], /max-height:\s*calc\(100dvh - 16px\)/, '移动端操作单缺 dvh 上限');
  assert.match(base[1], /overflow-y:\s*auto/, '超出上限后必须能滚（否则前几项永远点不到）');
  const desk = /@media \(min-width: 900px\) \{\s*\.sheet \{([^}]*)\}/.exec(css);
  assert.ok(desk, '找不到桌面 .sheet 规则');
  assert.match(desk[1], /max-height:\s*calc\(100dvh - 80px\)/, '桌面是 top:64 下拉，上限要按 80 留白');
});

test('批量勾选圈落回色点位：用 visibility 保留占位，不再压书名首字', () => {
  assert.match(
    css,
    /\.card\.picking \.card-block \{ visibility: hidden; \}/,
    'display:none 会抽掉 10px 色点 + 10px 间距，书名左移 20px 后被 22px 勾选圈压住'
  );
  assert.doesNotMatch(css, /\.card\.picking \.card-block \{ display: none; \}/, '旧的 display:none 仍在');
});

test('iOS 输入框不再触发聚焦放大：触屏 8 类输入统一 16px', () => {
  const m = /@media \(pointer: coarse\) \{\r?\n  \.field input, \.field select,([\s\S]*?)\}/.exec(css);
  assert.ok(m, '找不到 16px 的 pointer: coarse 媒体块');
  const block = '.field input, .field select,' + m[1];
  for (const sel of [
    '.field input',
    '.field select',
    '.enc-wrap select',
    '.modal-box .m-field input',
    '.tm-row .tm-input',
    '.pv-line .ch-t',
    '.ce-line .ce-title',
    '.pv-body textarea',
    '.ce-body textarea',
  ]) {
    assert.ok(block.includes(sel), '触屏 16px 名单缺 ' + sel);
  }
  assert.match(block, /font-size: 16px;/, '16px 规则缺失');
});

test('章节标题手机端独占一行：行内按钮落到第二行', () => {
  const m = /@media \(max-width: 899px\) \{\s*\.pv-line, \.ce-line \{([^}]*)\}/.exec(css);
  assert.ok(m, '找不到 .pv-line/.ce-line 的换行规则');
  assert.match(m[1], /flex-wrap: wrap/, '不允许换行时章名只能分到 118px');
  assert.match(
    css,
    /\.pv-line \.ch-t, \.ce-line \.ce-title \{ flex: 1 1 calc\(100% - 40px\); \}/,
    '章名必须占满一行（留出序号的 40px）'
  );
});

test('触控目标：顶栏补热区、批量栏/预设标签加高、目录行 44', () => {
  assert.match(
    css,
    /\.top-actions button::after, \.top > button\.ghost::after \{[\s\S]{0,80}inset: -8px -2px;/,
    '顶栏 27–30px 的按钮没有补到 44 热区'
  );
  assert.match(css, /\.batch-bar button \{ min-height: 34px;/, '批量栏按钮仍是 26.8px 高');
  assert.match(css, /\.tag-chips button \{ min-height: 30px;/, '上传预设标签仍是 22.8px 高');
  assert.match(
    css,
    /\.toc-item \{[\s\S]{0,120}min-height: 44px;/,
    '目录行 38.4px，低于 44 的触控目标'
  );
});

test('批量栏：删除推到行尾并拉开间距', () => {
  assert.match(css, /\.batch-bar \{ top: 4px; padding: 8px; gap: 8px; \}/, '间距仍是 6px');
  assert.match(css, /\.batch-bar #bbDelete \{ margin-left: auto; \}/, '删除没有和「标连载」拉开距离');
});

test('平板 600–899 两列；≤480 的死规则已删', () => {
  assert.match(
    css,
    /@media \(min-width: 600px\) and \(max-width: 899px\) \{\s*\.grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/,
    '平板单列 700 多 px 的横卡没有改成两列'
  );
  assert.doesNotMatch(css, /@media \(max-width: 480px\) \{\s*\.grid \{ grid-template-columns: repeat\(2, 1fr\)/, '≤480 两列死规则仍在');
});

test('书架内层滚动不再把下拉链传给页面', () => {
  const m = /\.shelf-body \{([^}]*)\}/.exec(css);
  assert.ok(m);
  assert.match(m[1], /overscroll-behavior-y: contain/, '缺 overscroll-behavior-y: contain');
});

test('上传页确认入库吸底；预览/编辑行在手机上可换行', () => {
  assert.match(css, /#upPrev \.actions \{[\s\S]{0,160}position: sticky; bottom: 0;/, '确认入库没有吸底');
  assert.match(css, /#upPrev \.actions \{[\s\S]{0,220}env\(safe-area-inset-bottom\)/, '吸底行没让出安全区');
});

test('Aa 面板：A−/A+ 步进与滑杆同源，到头禁用', () => {
  assert.match(html, /id="ppFsMinus" class="pp-step"[^>]*>A−</, '缺 A− 按钮');
  assert.match(html, /id="ppFsPlus" class="pp-step"[^>]*>A\+</, '缺 A+ 按钮');
  assert.match(reader, /els\.ppFsMinus\.addEventListener\('click', \(\) => setFontSize\(state\.pref\.fs - 1\)\)/, 'A− 没有步进 -1');
  assert.match(reader, /els\.ppFsPlus\.addEventListener\('click', \(\) => setFontSize\(state\.pref\.fs \+ 1\)\)/, 'A+ 没有步进 +1');
  assert.match(reader, /els\.ppFsMinus\.disabled = state\.pref\.fs <= FS_MIN;/, 'A− 到头没有禁用');
  assert.match(reader, /els\.ppFsPlus\.disabled = state\.pref\.fs >= FS_MAX;/, 'A+ 到头没有禁用');
  assert.match(css, /\.pp-step \{[\s\S]{0,120}width: 28px; height: 28px;/, '步进按钮缺尺寸');
  assert.match(css, /\.pp-step::after \{ content: ''; position: absolute; inset: -8px 0; \}/, '步进按钮触屏热区没补到 44 高');
});

test('触屏进度线不渲染时不再逐帧写宽度', () => {
  const paint = /function paintProgress\(idx, ratio = 0\) \{([\s\S]*?)\n\}/.exec(reader);
  assert.ok(paint, '找不到 paintProgress');
  assert.match(
    paint[1],
    /if \(els\.progFill && !mqCoarse\(\)\) els\.progFill\.style\.width/,
    '触屏上仍逐帧写 display:none 节点的宽度'
  );
});

test('阅读设置面板开场不丢水平居中：不复用 slideup', () => {
  const panel = /\.pref-panel \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(panel, '找不到 .pref-panel 规则');
  assert.match(panel[1], /animation: ppIn var\(--t-base\) ease-out;/, '面板应使用专用 ppIn');
  assert.doesNotMatch(panel[1], /animation: slideup/, 'slideup 的 to{transform:none} 会抹掉 translateX(-50%)，开场先跑右半边再瞬跳');
  assert.match(
    css,
    /@keyframes ppIn \{\s*from \{ transform: translate\(-50%, 24px\); opacity: \.4; \}\s*to \{ transform: translate\(-50%, 0\); opacity: 1; \}/,
    'ppIn 必须一路带着 -50% 的水平居中'
  );
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.pref-panel \{ animation: none; \} \}/, '减少动效下应直接不播');
});

test('fitCardTitles 手机端不再遍历每张卡做无效 classList.remove', () => {
  const body = /function fitCardTitles\(\) \{([\s\S]*?)\n\}/.exec(app);
  assert.ok(body, '找不到 fitCardTitles');
  assert.match(body[1], /if \(!desktop\) \{[\s\S]{0,200}querySelectorAll\('\.card-info em\.two-line'\)/, '手机分支应只摘 two-line');
  assert.match(body[1], /querySelectorAll\('\.card-stats\.stats-omit-chapters'\)/, '手机分支应只摘 stats-omit');
});