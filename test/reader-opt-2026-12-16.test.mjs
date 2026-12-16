/* reader-opt-2026-12-16.test.mjs — 双端阅读器体验优化（进度感知 / 亮屏 / 滚动条 / 快捷键 / 版心）
 *
 * 本轮五项：
 *   ① 手机进度感知：进度线在触屏整条隐藏后，底栏「第 x/y 章」追加「· 本章 n%」，
 *      随滚动按整数百分比节流更新（章号 aria 仍只在换章时写，读屏不被打扰）；
 *   ② 保持亮屏：Screen Wake Lock，默认开、Aa 面板可关；离开阅读页/切后台释放，
 *      回前台与用户手势内重新申请；不支持或被拒绝时静默放弃；
 *   ③ 夜间主题滚动条：全局 thumb 是半透明黑，夜间深底上几乎看不见 → #readScroll
 *      按主题前景色覆写 scrollbar-color / ::-webkit-scrollbar-thumb；
 *   ④ 桌面快捷键补全：+/- 字号、M 设置、F 全屏、Home/End 章首章末；
 *   ⑤ 桌面版心三档：窄 32em / 标准（默认 42em）/ 宽 54em，切换按章内比例锚定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDom } from './_dom-stub.mjs';

installDom(); // reader.js 顶层读 localStorage / matchMedia

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const js = read('public/js/reader.js');
const html = read('public/index.html');
const css = stripCssComments(read('public/css/style.css'));

const { wakeWanted } = await import('../public/js/reader.js');

function stripCssComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '');
}

function fnBody(src, name) {
  const at = src.indexOf('function ' + name + '(');
  assert.ok(at >= 0, '找不到 function ' + name);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (!depth) return src.slice(open, i + 1);
    }
  }
  throw new Error('花括号未配平: ' + name);
}

/* ============ ① 手机进度感知：底栏常显章内百分比 ============ */

test('paintProgress：底栏按钮显示「第 x/y 章 · 本章 n%」，按整数百分比节流', () => {
  const body = fnBody(js, 'paintProgress');
  assert.match(body, /\(\(i \+ r\) \/ n\)/, '全书进度线仍要叠加章内比例');
  assert.match(body, /const pct = Math\.round\(r \* 100\);/, '章内百分比应按整数节流，不能逐帧写 DOM');
  assert.match(body, /const txtKey = key \+ '@' \+ pct;/, '文案 key 必须含章号与整数百分比');
  assert.match(body, /if \(txtKey !== progressTextKey\) \{/, '文案没变时不得重复写 DOM');
  assert.match(
    body,
    /els\.readPos\.textContent = '第 ' \+ \(i \+ 1\) \+ '\/' \+ n \+ ' 章 · ' \+ pct \+ '%';/,
    '底栏按钮文案缺章内百分比（触屏进度线隐藏后唯一的常驻进度感知）'
  );
  assert.match(
    body,
    /els\.readPos\.setAttribute\('aria-label', '打开目录，当前第 ' \+ \(i \+ 1\) \+ ' \/ ' \+ n \+ ' 章，本章 ' \+ pct \+ '%'\)/,
    '按钮 aria 同步章内百分比'
  );
  // 章节级 aria 仍只在换章时写，滚动逐百分比不得反复 setAttribute 打扰读屏
  const ariaAt = body.indexOf("els.prog.setAttribute('aria-valuetext'");
  const readPosAt = body.indexOf('const pct =');
  assert.ok(ariaAt > 0 && readPosAt > ariaAt, 'aria-valuetext 必须留在章号变化分支内，比例文本在其后单独节流');
  assert.match(body, /els\.prog\.setAttribute\('aria-valuetext', '第 ' \+ \(i \+ 1\) \+ ' \/ ' \+ n \+ ' 章'\)/);
});

test('进度文案 key 跨书清零 + 滚动仍走 rAF 合并', () => {
  assert.match(fnBody(js, 'closeReader'), /progressTextKey = '';/, 'closeReader 未清底栏百分比文案 key');
  assert.match(fnBody(js, 'scheduleProgressVisual'), /paintProgress\(state\.cur, ratio\)/, '滚动重绘必须调用 paintProgress');
  assert.ok(!/saveProgress\(\)/.test(fnBody(js, 'scheduleProgressVisual')), '滚动重绘不应写盘');
});

/* ============ ② 保持亮屏（Wake Lock） ============ */

test('wakeWanted 真值表：有书 + 开关开 + 页面可见 + 浏览器支持 才申请', () => {
  assert.equal(wakeWanted(true, true, false, true), true);
  assert.equal(wakeWanted(false, true, false, true), false, '无书（书架/登录页）不得持有常亮');
  assert.equal(wakeWanted(true, false, false, true), false, '设置里关掉后不得申请');
  assert.equal(wakeWanted(true, true, true, true), false, '页面隐藏时不得申请');
  assert.equal(wakeWanted(true, true, false, false), false, '不支持 Wake Lock 的浏览器空操作');
});

test('保持亮屏设置：默认开、Aa 面板开关、落盘与回显', () => {
  assert.match(js, /keepAwake: true/, '默认值应为开（阅读时保持亮屏）');
  assert.match(html, /<label class="pp-row pp-toggle" for="ppAwake">/, 'Aa 面板缺「保持亮屏」开关行');
  assert.match(html, /id="ppAwake" type="checkbox"/, '缺 ppAwake 复选框');
  assert.match(html, /id="ppAwake"[\s\S]{0,120}class="pp-switch"/, '开关视觉层 span 缺失（iOS 不给 input 渲染伪元素）');
  assert.match(js, /ppAwake: root\.querySelector\('#ppAwake'\)/, 'ppAwake 没有进入 els');
  assert.match(
    js,
    /els\.ppAwake\.addEventListener\('change', \(\) => setKeepAwake\(els\.ppAwake\.checked\)\)/,
    '开关没有绑定 change'
  );
  const setter = fnBody(js, 'setKeepAwake');
  assert.match(setter, /state\.pref\.keepAwake = !!on;/, '开关未写入偏好');
  assert.match(setter, /savePref\(\);/, '开关未落盘');
  assert.match(setter, /wakeRetryAt = 0;/, '用户主动改开关应清掉失败冷却');
  assert.match(setter, /syncWakeLock\(\);/, '开关切换后未立即申请/释放');
  assert.match(fnBody(js, 'applyPref'), /els\.ppAwake\.checked = state\.pref\.keepAwake !== false;/, '面板回显未随偏好同步');
});

test('Wake Lock 生命周期：申请 / 迟还 / 释放 / 监听系统释放 / 失败冷却', () => {
  const body = fnBody(js, 'syncWakeLock');
  assert.match(body, /await navigator\.wakeLock\.request\('screen'\)/, '未调用 Screen Wake Lock');
  assert.match(body, /if \(!wakeWant\(\)\) \{[\s\S]{0,260}sentinel\.release\(\)/, 'await 期间状态已变时必须把拿到的锁立刻还掉');
  assert.match(body, /wakeLock && wakeLock\.released/, '被系统释放的陈旧哨兵必须清掉才能重新申请');
  assert.match(body, /sentinel\.addEventListener\('release'/, '未监听 release 事件清理本地引用');
  assert.match(body, /wakeRetryAt = Date\.now\(\) \+ 15000;/, '被策略拒绝后应有冷却，避免每次交互都重试');
  assert.match(body, /if \(!wakeWant\(\)\) \{\s*releaseWake\(\);\s*return;\s*\}/, '不再需要亮屏（关书/关开关/切后台）时应释放');
  const rel = fnBody(js, 'releaseWake');
  assert.match(rel, /wakeLock = null;/, 'releaseWake 必须清空引用');
  assert.match(rel, /w\.release\(\)/, 'releaseWake 必须真正释放哨兵');

  // 接线：开书申请、关书释放、回前台重新申请、用户手势内补申请
  const openBody = js.slice(js.indexOf('export async function openBook('), js.indexOf('\nasync function renderChapter('));
  assert.match(openBody, /syncWakeLock\(\);/, 'openBook 视图揭开后未申请亮屏');
  assert.match(fnBody(js, 'closeReader'), /releaseWake\(\);/, 'closeReader 未释放亮屏');
  const onVis = fnBody(js, 'onVis');
  assert.match(onVis, /syncWakeLock\(\);/, 'visibilitychange 未重新申请/释放亮屏');
  const bind = js.slice(js.indexOf('export function bindReader('), js.indexOf('/* ---------- 打开一本书'));
  assert.match(bind, /root\.addEventListener\('click', \(e\) => \{\s*syncWakeLock\(\);/, '点击处理器未补申请（Safari 要求用户手势）');
});

/* ============ ③ 夜间主题滚动条 ============ */

test('阅读区滚动条颜色跟随主题：不再被全局半透明黑吞掉', () => {
  const block = /#readScroll \{([^}]*)\}/.exec(css);
  assert.ok(block, '找不到 #readScroll 规则');
  assert.match(block[1], /scrollbar-color:\s*var\(--read-scroll, rgba\(0,0,0,\.2\)\) transparent;/, '#readScroll 未覆盖滚动条配色');
  assert.match(css, /#readScroll::-webkit-scrollbar-thumb \{ background: var\(--read-scroll/, 'WebKit 滚动条滑块未跟随主题');
  assert.match(css, /#readScroll::-webkit-scrollbar-thumb:hover \{ background: var\(--read-scroll-hover/, 'WebKit 滚动条悬停色未跟随主题');
  const apply = fnBody(js, 'applyPref');
  assert.match(apply, /root\.style\.setProperty\('--read-scroll', th\.fg \+ '66'\);/, '未按当前主题前景色写滚动条主色');
  assert.match(apply, /root\.style\.setProperty\('--read-scroll-hover', th\.fg \+ '8C'\);/, '未按当前主题前景色写滚动条悬停色');
});

/* ============ ④ 桌面快捷键补全 ============ */

test('键盘：+/- 字号、M 设置、F 全屏、Home/End 章首章末', () => {
  const key = fnBody(js, 'onKey');
  assert.match(key, /if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey\) return;/, '组合键放行守卫不能丢');
  assert.match(key, /case '\+':\s*case '=': \{\s*e\.preventDefault\(\);\s*setFontSize\(state\.pref\.fs \+ 1\);/, '+/= 未放大字号');
  assert.match(key, /case '-':\s*case '_': \{\s*e\.preventDefault\(\);\s*setFontSize\(state\.pref\.fs - 1\);/, '-/_ 未缩小字号');
  assert.match(key, /case 'm':\s*case 'M': togglePref\(\); break;/, 'M 未切换阅读设置');
  assert.match(
    key,
    /if \(overlay\) \{[\s\S]{0,220}if \(\(e\.key === 'm' \|\| e\.key === 'M'\) && !els\.prefPanel\.classList\.contains\('hidden'\)\)/,
    '设置面板开着时再按 M 应能收起（否则开启后只能靠 Esc/点关闭）'
  );
  assert.match(key, /case 'f':\s*case 'F': toggleFullscreen\(\); break;/, 'F 未切换全屏');
  assert.match(key, /case 'Home': \{[\s\S]{0,220}els\.scroll\.scrollTop = 0;/, 'Home 未回到章首');
  assert.match(key, /case 'End': \{[\s\S]{0,220}els\.scroll\.scrollTop = els\.scroll\.scrollHeight;/, 'End 未跳到章末');
  assert.match(key, /case 'Home': \{[\s\S]{0,120}resetPageLayout\(\);/, 'Home 未复位整行分页收窄');
  assert.match(key, /case 'End': \{[\s\S]{0,120}resetPageLayout\(\);/, 'End 未复位整行分页收窄');

  const fs = fnBody(js, 'toggleFullscreen');
  assert.match(fs, /document\.fullscreenElement/, '全屏切换未检查当前全屏状态');
  assert.match(fs, /document\.exitFullscreen/, '全屏切换缺退出路径');
  assert.match(fs, /el\.requestFullscreen\(\)/, '全屏应作用于阅读视图 #view-read');
  assert.match(fs, /当前浏览器不支持全屏/, '不支持全屏时应有提示');
  assert.match(css, /#view-read:fullscreen \{ background: var\(--read-bg, var\(--bg\)\); \}/, '全屏阅读底色未跟随主题');
});

/* ============ ⑤ 桌面版心三档 ============ */

test('版心三档：选项、默认值、默认回退非法值', () => {
  assert.match(js, /const WIDTH_OPTIONS = \[\s*\{ key: 'narrow', name: '窄' \},\s*\{ key: 'normal', name: '标准' \},\s*\{ key: 'wide', name: '宽' \},\s*\];/);
  assert.match(js, /width: 'normal'/, '默认版心应为标准（不改变现有观感）');
  const wk = fnBody(js, 'widthKey');
  assert.match(wk, /k === 'narrow' \|\| k === 'wide' \? k : 'normal'/, '未知/缺失宽度应回到标准');
});

test('版心三档：Aa 面板按钮、点击委托、CSS 宽度与桌面可见性', () => {
  assert.match(html, /<div class="pp-row pp-row-width">/, 'Aa 面板缺版心行');
  assert.match(html, /id="ppWidths" class="pp-fonts" role="group" aria-label="正文版心宽度"/, '版心按钮容器缺失');
  assert.match(js, /ppWidths: root\.querySelector\('#ppWidths'\)/, 'ppWidths 未进入 els');
  assert.match(js, /const rw = e\.target\.closest\('\[data-rw\]'\);/, '缺版心按钮点击委托');
  assert.match(js, /if \(rw\) \{\s*setWidth\(rw\.dataset\.rw\);/, '版心按钮未调用 setWidth');
  assert.match(js, /b\.dataset\.rw = w\.key;/, '版心按钮缺 data-rw');
  assert.match(fnBody(js, 'renderPrefPanel'), /renderWidthChoices\(\);/, 'renderPrefPanel 未渲染版心按钮');
  const apply = fnBody(js, 'applyPref');
  assert.match(apply, /els\.art\.classList\.toggle\('rw-narrow', wk === 'narrow'\);/, 'applyPref 未同步窄版心类');
  assert.match(apply, /els\.art\.classList\.toggle\('rw-wide', wk === 'wide'\);/, 'applyPref 未同步宽版心类');
  assert.match(apply, /syncWidthChoices\(\);/, 'applyPref 未同步版心按钮选中态');
  const sw = fnBody(js, 'setWidth');
  assert.match(sw, /applyTypography\(\(\) => \{\s*state\.pref\.width = key;/, '切版心重排换行：必须走 applyTypography 锚定章内比例');
  assert.match(css, /#readArt \{[\s\S]{0,260}?max-width: 40em;/, '基础版心（手机/平板）被改动');
  assert.match(css, /#readArt\.rw-narrow \{ max-width: 32em; \}/, '窄版心缺失');
  assert.match(css, /#readArt\.rw-wide \{ max-width: 54em; \}/, '宽版心缺失');
  assert.match(css, /@media \(max-width: 899px\) \{ \.pp-row-width \{ display: none; \} \}/, '版心行应在手机隐藏（屏宽够不着上限）');
  assert.match(css, /#readArt \{ max-width: 42em; padding: 36px 42px 64px; \}/, '桌面标准版心仍应是 42em');
});

test('Aa 面板行数增加后不顶出矮视口：限高 + 面板内滚动，且保留 ppIn 动画', () => {
  const panel = /\.pref-panel \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(panel, '找不到 .pref-panel 规则');
  assert.match(panel[1], /max-height: calc\(100vh - 70px - env\(safe-area-inset-bottom\)\);/, '面板缺 vh 限高兜底');
  assert.match(panel[1], /max-height: calc\(100dvh - 70px - env\(safe-area-inset-bottom\)\);/, '面板缺 dvh 限高');
  assert.match(panel[1], /overflow-y: auto; overscroll-behavior: contain;/, '面板缺内部滚动（横屏矮视口下底部行会点不到）');
  assert.match(panel[1], /animation: ppIn var\(--t-base\) ease-out;/, '不得破坏 ppIn 开场动画');
  assert.doesNotMatch(panel[1], /animation: slideup/, '不得复用 slideup');
});
