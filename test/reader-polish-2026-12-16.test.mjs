/* reader-polish-2026-12-16.test.mjs — 阅读器交互打磨（本轮 1 / 2 / 7 / 8 项）
 *
 *   ① 电脑端纯鼠标隐藏「触屏轻点翻页」行（any-pointer: coarse 才显示）
 *   ② 键盘：←/→ 翻屏、Shift+←/→ 或 [ / ] 换章；? 或「更多」菜单打开快捷键说明
 *   ⑦ 手机沉浸阅读：Aa 面板「隐藏上下工具栏」，右下角按钮退出（不靠轻点正文）
 *   ⑧ 部署后 SW 更新提示条 + 构建版本号（meta app-version 由 CI 打时间戳）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

installDomGuard();

function installDomGuard() {
  // reader.js 顶层会读 localStorage / matchMedia；仅源码断言不触发 DOM 行为，但挂个最小的防崩桩
  if (!globalThis.localStorage) {
    const m = new Map();
    globalThis.localStorage = {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
      clear: () => m.clear(),
    };
  }
  if (!globalThis.matchMedia) {
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const js = read('public/js/reader.js');
const main = read('public/js/main.js');
const html = read('public/index.html');
const css = read('public/css/style.css').replace(/\/\*[\s\S]*?\*\//g, '');
const deploy = read('.github/workflows/deploy.yml');
const verify = read('scripts/verify-deploy.mjs');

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

/* ============ ① 纯鼠标隐藏触屏翻页开关 ============ */

test('电脑端（无 coarse 指针）隐藏「触屏轻点翻页」行，带触摸屏设备仍显示', () => {
  assert.match(html, /<label class="pp-row pp-toggle pp-row-tap" for="ppTap">/, '触屏翻页行缺 pp-row-tap 类');
  assert.match(css, /\.pp-row-tap \{ display: none; \}/, '默认应隐藏触屏翻页行');
  assert.match(css, /@media \(any-pointer: coarse\) \{ \.pp-row-tap \{ display: flex; \} \}/, 'coarse 指针设备应重新显示');
  assert.ok(css.indexOf('.pp-row-tap { display: none; }') > css.indexOf('.pp-row { display: flex;'), '隐藏规则必须在 .pp-row 基础规则之后才生效');
});

/* ============ ② 键盘快捷键 ============ */

test('←/→ 翻一屏、Shift+←/→ 与 [ / ] 换章', () => {
  const key = fnBody(js, 'onKey');
  assert.match(key, /case 'ArrowRight': \{[\s\S]{0,160}if \(e\.shiftKey\) goto\(state\.cur \+ 1\);\s*else page\(1\);/, '→ 应翻屏，Shift+→ 换下一章');
  assert.match(key, /case 'ArrowLeft': \{[\s\S]{0,160}if \(e\.shiftKey\) goto\(state\.cur - 1\);\s*else page\(-1\);/, '← 应翻屏，Shift+← 换上一章');
  assert.match(key, /case '\]':\s*if \(!inBtn\) \{ e\.preventDefault\(\); goto\(state\.cur \+ 1\); \}/, '] 未换下一章');
  assert.match(key, /case '\[':\s*if \(!inBtn\) \{ e\.preventDefault\(\); goto\(state\.cur - 1\); \}/, '[ 未换上一章');
});

test('快捷键说明：? 打开、Esc/点到外部/返回键关闭、浮层开着不劫持翻页', () => {
  assert.match(html, /<div id="readHelp" class="read-help hidden" role="dialog" aria-modal="true" aria-label="键盘快捷键">/, '缺快捷键说明浮层');
  assert.match(html, /data-act="help"[^>]*role="menuitem">键盘快捷键/, '更多菜单缺快捷键入口');
  assert.match(html, /data-act="helpClose"/, '缺关闭按钮');
  const key = fnBody(js, 'onKey');
  assert.match(key, /case '\?':\s*e\.preventDefault\(\);\s*toggleHelp\(\);/, '? 未打开快捷键说明');
  assert.match(key, /if \(e\.key === 'Escape'\) \{[\s\S]{0,180}closeHelp\(\);/, 'Esc 未关闭快捷键说明');
  assert.match(key, /\(els\.help && !els\.help\.classList\.contains\('hidden'\)\)/, 'overlay 判据缺快捷键浮层');
  assert.match(key, /e\.key === '\?' && els\.help && !els\.help\.classList\.contains\('hidden'\)/, '快捷键说明开着时按 ? 应收起');
  const top = fnBody(js, 'closeTopLayer');
  assert.match(top, /if \(els\.help && !els\.help\.classList\.contains\('hidden'\)\) \{ closeHelp\(\); return true; \}/, '系统返回未优先关闭快捷键说明');
  const tap = js.slice(js.indexOf('const onTapPage = (e) =>'), js.indexOf('els.scroll.addEventListener(\'click\', onTapPage)'));
  assert.match(tap, /\(els\.help && !els\.help\.classList\.contains\('hidden'\)\)/, '快捷键说明开着时点正文不应翻页');
  assert.match(tap, /if \(els\.help && !els\.help\.classList\.contains\('hidden'\)\) closeHelp\(\);/, '点正文应收起快捷键说明');
  assert.match(fnBody(js, 'toggleHelp'), /closePref\(\);\s*closeMore\(\);\s*closeToc\(\);/, '打开快捷键说明应关掉其它浮层');
  assert.match(css, /\.read-help \{[\s\S]{0,800}animation: helpIn var\(--t-base\) ease-out;/, '快捷键浮层缺样式/动画');
  assert.match(css, /@media \(max-width: 899px\) \{ \.read-more \.rm-desk \{ display: none; \} \}/, '手机更多菜单应隐藏快捷键入口');
});

/* ============ ⑦ 手机沉浸阅读 ============ */

test('沉浸阅读：Aa 面板开关、偏好落盘、退出按钮、桌面隐藏', () => {
  assert.match(js, /zen: false/, 'zen 默认值应为关');
  assert.match(html, /<label class="pp-row pp-toggle pp-row-zen" for="ppZen">/, 'Aa 面板缺沉浸开关行');
  assert.match(html, /id="ppZen" type="checkbox"/, '缺 ppZen 复选框');
  assert.match(js, /ppZen: root\.querySelector\('#ppZen'\)/, 'ppZen 未进入 els');
  assert.match(js, /els\.ppZen\.addEventListener\('change', \(\) => setZen\(els\.ppZen\.checked\)\)/, '沉浸开关未绑定 change');
  assert.match(html, /<button id="zenExit" data-act="zenExit"/, '缺退出沉浸按钮');
  assert.match(js, /else if \(act === 'zenExit'\) setZen\(false\);/, '退出按钮未接 setZen(false)');
  const set = fnBody(js, 'setZen');
  assert.match(set, /state\.pref\.zen = next;/, '未写入偏好');
  assert.match(set, /savePref\(\);/, '未落盘');
  assert.match(set, /applyPref\(\);/, '未应用偏好');
  assert.match(set, /resetPageLayout\(\);/, '改视口高度后未复位整行分页');
  assert.match(set, /restoreReadingAnchor\(anchor\);/, '未按章内比例锚定阅读位置');
  assert.match(set, /if \(next\) closePref\(\);/, '开启后应自动收起设置面板');
  const apply = fnBody(js, 'applyPref');
  assert.match(apply, /els\.ppZen\.checked = zen;/, 'applyPref 未回显沉浸开关');
  assert.match(apply, /root\.classList\.toggle\('read-zen', zen\);/, 'applyPref 未切换 read-zen 类');
  assert.match(css, /\.pp-row-zen \{ display: none; \}/, '沉浸开关桌面应隐藏');
  assert.match(css, /@media \(max-width: 899px\) \{ \.pp-row-zen \{ display: flex; \} \}/, '沉浸开关手机应显示');
  assert.match(css, /#view-read\.read-zen \.read-top,\s*#view-read\.read-zen \.read-bar \{ display: none; \}/, '沉浸模式未隐藏上下工具栏');
  assert.match(css, /#view-read\.read-zen #readScroll \{\s*top: env\(safe-area-inset-top\);\s*bottom: env\(safe-area-inset-bottom\);\s*\}/, '沉浸模式正文区未撑满视口（保留安全区）');
  assert.match(css, /#view-read\.read-zen #zenExit \{ display: block; \}/, '沉浸模式未显示退出按钮');
  assert.match(fnBody(js, 'closeTopLayer'), /els\.root\.classList\.contains\('read-zen'\)\) \{ setZen\(false\); return true; \}/, '系统返回应先退出沉浸阅读');
  const key = fnBody(js, 'onKey');
  assert.match(key, /if \(els\.root\.classList\.contains\('read-zen'\)\) setZen\(false\);/, 'Esc 应能退出沉浸阅读');
});

/* ============ ⑧ SW 更新提示 + 构建版本 ============ */

test('SW 更新：仅更新场景提示、不自动刷新、可点刷新或关闭', () => {
  assert.match(html, /<div id="swUpdate" class="sw-update hidden" role="status" aria-live="polite">/, '缺更新提示条');
  assert.match(html, /id="swUpdateReload"[^>]*>立即刷新</, '缺立即刷新按钮');
  assert.match(main, /const hadController = !!navigator\.serviceWorker\.controller;/, '未区分首次安装与更新');
  assert.match(main, /addEventListener\('controllerchange', \(\) => \{\s*if \(hadController\) promptUpdate\(\);/, 'controllerchange 未做首次安装守卫');
  assert.match(main, /nw\.state === 'installed' && navigator\.serviceWorker\.controller/, 'updatefound 未判断已存在 controller');
  assert.match(fnBody(main, 'showSwUpdate'), /location\.reload\(\)/, '刷新按钮未刷新页面');
  assert.ok(!/location\.reload\(\)/.test(main.split('function showSwUpdate')[0].replace(/\/\/.*$/gm, '')), '不得自动刷新（会打断阅读/输入）');
  assert.match(css, /\.sw-update \{[\s\S]{0,320}z-index: var\(--z-toast\);/, '更新提示条样式层级缺失');
});

test('构建版本：meta 占位 + CI 时间戳替换 + verify-deploy 归一化 + 更多菜单展示', () => {
  assert.match(html, /<meta name="app-version" content="dev">/, 'index.html 缺 app-version 占位 meta');
  assert.match(deploy, /NEW_VER="\$\{NEW_CACHE#r2novel-shell-\}"/, 'CI 未复用 SW 时间戳作为页面版本');
  assert.match(deploy, /sed -i -E "s\|<meta name=\\"app-version\\" content=\\"\[\^\\"\]\*\\">\|<meta name=\\"app-version\\" content=\\"\$\{NEW_VER\}\\">\|" public\/index\.html/, 'CI 未替换 app-version');
  assert.match(deploy, /grep -qF "<meta name=\\"app-version\\" content=\\"\$\{NEW_VER\}\\">" public\/index\.html/, 'CI 缺 app-version 替换自校验');
  assert.match(verify, /<meta name="app-version" content="__BUILD__">/, 'verify-deploy 未归一化构建版本行');
  assert.match(html, /<div id="readVer" class="rm-ver"><\/div>/, '更多菜单缺版本展示位');
  assert.match(js, /ver: root\.querySelector\('#readVer'\)/, 'readVer 未进入 els');
  assert.match(js, /if \(els\.ver\) els\.ver\.textContent = buildVerLabel\(\);/, '打开更多菜单未刷新版本号');
  const label = fnBody(js, 'buildVerLabel');
  assert.match(label, /meta\[name="app-version"\]/, '未读取 app-version meta');
  assert.match(label, /new Date\(Number\(raw\) \* 1000\)/, '未按时间戳格式化构建时间');
  assert.match(label, /版本 开发预览/, 'dev 占位应有兜底文案');
  assert.match(css, /\.read-more \.rm-ver \{/, '版本行缺样式');
});