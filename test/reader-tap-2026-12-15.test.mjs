/* reader-tap-2026-12-15.test.mjs — 手机阅读「轻点翻页」的边界契约
 *
 * 需求：手机上轻点正文就翻一屏（比拖滚动更顺手）。但它是全局点击热区，
 * 一旦把「关浮层 / 选字 / 点按钮 / 换章加载中」也当翻页，代价是关不掉面板、
 * 复制时丢位置，或者连点把章号一次推两章。
 *
 * 本文件锁六件事：
 *   ① 只在触屏生效（pointer: coarse 或 pointerType==='touch'），桌面鼠标不翻；
 *   ② 左侧约 1/5 回退一屏，其余区域前进一屏；
 *   ③ 点到按钮/链接/输入框不翻页；
 *   ④ 正在选字、或浮层刚被这一下收起时，不翻页；
 *   ⑤ 换章加载中（renderPending）不再翻，防连点连推两章；
 *   ⑥ 章首/章末越界时翻到相邻章（章末→下一章首屏，章首→上一章末屏），不再「点了没反应」；
 *   ⑦ 可在阅读设置里关掉（tapPage=false），关掉后恢复上下滑动、不接管双击缩放。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('轻点翻页只在触屏生效：coarse 或 touch，桌面鼠标点击正文不跳屏', () => {
  const js = read('public/js/reader.js');
  assert.match(
    js,
    /const mqCoarse = \(\) => matchMedia\('\(pointer: coarse\)'\)\.matches;/,
    '缺统一的触屏判据：进度线隐藏与轻点翻页必须同一条'
  );
  assert.match(
    js,
    /if \(!mqCoarse\(\) && e\.pointerType !== 'touch'\) return;/,
    '缺设备判断：桌面鼠标拖选文字后松手也会派发 click，会连带翻一屏'
  );
  assert.match(
    js,
    /if \(state\.pref\.tapPage === false\) return;/,
    '设置里关掉触屏翻页后仍会翻屏：开关必须在这一步生效'
  );
});

test('翻页分区：左侧窄边回退，其余前进', () => {
  const js = read('public/js/reader.js');
  assert.match(
    js,
    /const back = e\.clientX - r\.left < r\.width \* 0\.22;/,
    '左侧约 1/5 回退一屏、其余区域前进一屏；比例改了要同步本断言与 README'
  );
  assert.match(js, /page\(back \? -1 : 1\);/, '分区结果必须交给 page()');
  assert.match(
    js,
    /function page\(dir\) \{[\s\S]{0,700}?pageWindow\(lay\.tops, lay\.lh, el\.scrollTop, el\.clientHeight, lay\.maxH, dir\)/,
    '轻点翻页复用键盘 PageUp/PageDown 的 page()：按整行分页（2026-12-16），不再按 0.9 屏高滚一段'
  );
  assert.doesNotMatch(
    js,
    /function page\(dir\) \{[\s\S]{0,400}?el\.scrollTop \+= dir \* el\.clientHeight \* 0\.9;/,
    '0.9 屏高步长不是行高整数倍，翻完顶底各挂半截行（见 test/reader-page-2026-12-16.test.mjs）'
  );
});

test('点到交互元素不翻页：按钮/链接/输入框仍然各干各的', () => {
  const js = read('public/js/reader.js');
  assert.match(
    js,
    /if \(e\.target\.closest && e\.target\.closest\('button, a, input, textarea, select, \.ch-retry'\)\) return;/,
    '章末「下一章」、重试按钮等都在正文里，不能点一下既翻页又触发按钮'
  );
});

test('选字与浮层优先：不因关面板/复制而顺带翻页，且 drawer 也算浮层', () => {
  const js = read('public/js/reader.js');
  const hadLayerAt = js.indexOf('if (hadLayer) return;');
  const pageAt = js.indexOf('page(back ? -1 : 1);');
  assert.ok(hadLayerAt > 0, '缺 hadLayer 判断：浮层开着时点正文应只收起浮层');
  assert.ok(pageAt > hadLayerAt, '翻页必须排在「收起浮层」之后，否则关面板会带走一屏');
  assert.match(
    js,
    /\(els\.drawer && !els\.drawer\.classList\.contains\('hidden'\)\)/,
    'drawer 也必须计入浮层（旧实现只在关面板条件里出现，且调用的是 closePref，属死分支）'
  );
  assert.match(
    js,
    /const sel = window\.getSelection && window\.getSelection\(\);/,
    '缺选区判断：长按选字后松手可能派发 click'
  );
  assert.match(js, /if \(sel && !sel\.isCollapsed && String\(sel\)\.trim\(\)\) return;/);
});

test('换章加载中不翻页：renderPending 守卫生效', () => {
  const js = read('public/js/reader.js');
  const pendingAt = js.indexOf('if (state.renderPending) return;');
  const pageAt = js.indexOf('page(back ? -1 : 1);');
  assert.ok(pendingAt > 0, '缺 renderPending 守卫：加载占位上连点会把章号一次推两章');
  assert.ok(pendingAt < pageAt, '守卫必须在翻页之前');
});

test('章首/章末越界翻到相邻章：末章给提示，回退落在上一章末屏', () => {
  const js = read('public/js/reader.js');
  assert.match(js, /const atTop = el\.scrollTop <= 1;/, '缺章首判定');
  assert.match(
    js,
    /const atBottom = el\.scrollTop \+ el\.clientHeight >= el\.scrollHeight - 2;/,
    '缺章末判定（留 2px 亚像素余量）'
  );
  assert.match(js, /if \(!back && atBottom\) \{ goto\(state\.cur \+ 1\); return; \}/);
  assert.match(
    js,
    /if \(back && atTop\) \{ goto\(state\.cur - 1, 1\); return; \}/,
    '往回越界必须落到上一章末屏（ratio=1），不是章首'
  );
  assert.match(js, /function goto\(idx, ratio = 0\)/, 'goto 必须支持章内落点比例');
  assert.match(js, /renderChapter\(idx, ratio\)/, 'goto 必须把 ratio 传给 renderChapter');
});

test('关闭双击缩放：正文区 touch-action: manipulation，连点才是翻两屏', () => {
  const css = read('public/css/style.css');
  const block = /#readScroll \{([^}]*)\}/.exec(css);
  assert.ok(block, '找不到 #readScroll 规则');
  assert.doesNotMatch(block[1], /touch-action:/, '基础规则不应无条件关双击缩放：关掉轻点翻页后要能双击放大');
  assert.match(
    css,
    /#readScroll\.tap-page \{ touch-action: manipulation; \}/,
    '开启轻点翻页时必须关双击缩放；manipulation 不影响滚动与捏合缩放'
  );
});

test('触屏翻页可关：设置项默认开、可持久化、并同步正文区的 tap-page 类', () => {
  const js = read('public/js/reader.js');
  const html = read('public/index.html');
  assert.match(js, /tapPage: true/, '默认值必须是开（保持现有轻点翻页手感）');
  assert.match(html, /id="ppTap" type="checkbox"/, '阅读设置里缺「触屏轻点翻页」开关');
  assert.match(html, /class="pp-switch"/, '开关的视觉层应是 span：iOS 不给 input 渲染伪元素');
  assert.match(read('public/css/style.css'), /\.pp-toggle input:checked \+ \.pp-switch \{ background: var\(--accent\); \}/, '开关开启态没有高亮');
  assert.match(js, /ppTap: root\.querySelector\('#ppTap'\)/, '开关没有进入 els');
  assert.match(
    js,
    /els\.ppTap\.addEventListener\('change', \(\) => setTapPage\(els\.ppTap\.checked\)\)/,
    '开关没有绑定 change'
  );
  assert.match(js, /function setTapPage\(on\) \{\s*state\.pref\.tapPage = !!on;\s*savePref\(\);/, '开关没有落盘');
  assert.match(js, /els\.ppTap\.checked = tapPage;/, '开着设置面板时开关状态没有回显');
  assert.match(js, /els\.scroll\.classList\.toggle\('tap-page', tapPage\);/, '正文区没有跟随开关切换 tap-page');
});