/* audit-2026-12-19.test.mjs — 整站体检（2026-12-19）定向回归
 *
 *   H1（P1）  快捷键说明打开时点底部收窄留白（target === root）必须先由 onTapPage 的 hadLayer 消费，
 *             不得在 root 委托里提前 closeHelp → 否则关帮助顺手翻一屏
 *   H2（P2）  沉浸阅读退出按钮固定悬浮于右下角：正文底部必须留出 padding-bottom，避免压住末行/章末按钮
 *   H3（P2）  快捷键说明浮层焦点管理：打开聚焦关闭按钮、Tab 在浮层内循环、关闭归还触发焦点
 *   R1（P3）  分章分隔符单一来源：CH_BOUND 与 TITLE_SEP_RE 共用 TITLE_SEP_SRC
 *   R2（P4）  切主题只重建背景色块（renderThemeChoices），不连带重建字体/版心按钮
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const js = read('public/js/reader.js');
const css = read('public/css/style.css');
const cleaner = read('public/js/cleaner.js');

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

test('H1 root 留白点击：帮助浮层开着时不得提前 closeHelp（交给 onTapPage 的 hadLayer 只关不翻）', () => {
  const bind = js.slice(js.indexOf('export function bindReader('), js.indexOf('/* ---------- 打开一本书'));
  assert.match(
    bind,
    /if \(els\.help && !els\.help\.classList\.contains\('hidden'\) && e\.target !== els\.root && !\(e\.target\.closest && e\.target\.closest\('#readHelp'\)\)\) \{\s*closeHelp\(\);\s*\}/,
    'root 委托提前关帮助会让 onTapPage 的 hadLayer 变成 false → 点留白关帮助顺带翻页'
  );
  const at = js.indexOf('const onTapPage = (e) => {');
  const tap = js.slice(at, js.indexOf('\n  };', at));
  assert.match(tap, /const hadLayer =[\s\S]{0,400}?els\.help && !els\.help\.classList\.contains\('hidden'\)/);
  assert.match(tap, /if \(els\.help && !els\.help\.classList\.contains\('hidden'\)\) closeHelp\(\);/);
});

test('H2 沉浸阅读：正文底部留白 68px，退出按钮不压末行/章末按钮', () => {
  assert.match(css, /#view-read\.read-zen #readArt \{ padding-bottom: 68px; \}/);
  // 基础正文 padding-bottom 仍是 40px，不影响普通模式
  assert.match(css, /#readArt \{\s*max-width: 40em; margin: 0 auto; padding: 22px 18px 40px;/);
});

test('H3 快捷键说明浮层：打开聚焦关闭键、Tab 陷阱只在浮层内循环、关闭归还焦点', () => {
  const open = fnBody(js, 'toggleHelp');
  assert.match(open, /helpReturnFocus = ae && ae !== document\.body && ae\.offsetParent !== null \? ae : \(els\.moreBtn \|\| null\);/);
  assert.match(open, /const closeBtn = els\.help\.querySelector\('\[data-act="helpClose"\]'\);\s*if \(closeBtn\) closeBtn\.focus\(\);/);
  const close = fnBody(js, 'closeHelp');
  assert.match(close, /const hadFocus = els\.help\.contains\(document\.activeElement\);/);
  assert.match(close, /if \(hadFocus && back && back\.isConnected && typeof back\.focus === 'function'\)/);
  const bind = js.slice(js.indexOf('export function bindReader('), js.indexOf('/* ---------- 打开一本书'));
  assert.match(bind, /els\.help\.addEventListener\('keydown', \(e\) => \{\s*if \(e\.key !== 'Tab'\) return;/);
  assert.match(bind, /if \(!els\.help\.contains\(document\.activeElement\)\) \{\s*e\.preventDefault\(\);\s*first\.focus\(\);/);
  assert.match(bind, /else if \(e\.shiftKey && document\.activeElement === first\) \{\s*e\.preventDefault\(\);\s*last\.focus\(\);/);
  assert.match(bind, /else if \(!e\.shiftKey && document\.activeElement === last\) \{\s*e\.preventDefault\(\);\s*first\.focus\(\);/);
});

test('R1 分章分隔符单一来源：CH_BOUND 与 TITLE_SEP_RE 均由 TITLE_SEP_SRC 生成', () => {
  assert.match(cleaner, /const TITLE_SEP_SRC = ':：∶︰\\\\-—–~～·、\.．「『“”"\\'《〈（\(【';/);
  assert.match(cleaner, /const CH_BOUND = '\(\?=\$\|\[\\\\s' \+ TITLE_SEP_SRC \+ '\]\)';/);
  assert.match(cleaner, /const TITLE_SEP_RE = new RegExp\('\^\[\\\\s' \+ TITLE_SEP_SRC \+ '\]'\);/);
});

test('R2 切主题只重建背景色块：renderPrefPanel 仍含字体/版心/主题，applyPref 主题变化调 renderThemeChoices', () => {
  const panel = fnBody(js, 'renderPrefPanel');
  assert.match(panel, /renderFontChoices\(\);/);
  assert.match(panel, /renderWidthChoices\(\);/);
  assert.match(panel, /renderThemeChoices\(\);/);
  const apply = fnBody(js, 'applyPref');
  assert.match(apply, /if \(appliedTheme !== state\.pref\.theme\) \{\s*appliedTheme = state\.pref\.theme;[\s\S]{0,200}?renderThemeChoices\(\);\s*\}/);
  assert.doesNotMatch(apply, /renderPrefPanel\(\)/, 'applyPref 不应在切主题时重建整块设置面板');
});