/* mobile-reader.test.mjs — 手机阅读器 P0/P1/P2 回归（2026-12-04）
 *
 * 这轮改动的共同点是「交互和时序」，不是纯数据函数，因此用源码结构 + DOM 契约守住
 * 最容易在后续重构中悄悄退化的几件事：
 *   ① 阅读页一揭开就压 History 层（不能等 renderChapter 网络往返结束）；
 *   ② 系统返回逐层关闭 更多/设置/目录，再退出阅读器；
 *   ③ 目录搜索/第 N 章跳转、字号行距锚定、四按钮底栏；
 *   ④ 进度线按「章号 + 章内比例」绘制，离线状态可更新/可删除。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const app = read('public/js/app.js');
const reader = read('public/js/reader.js');
const html = read('public/index.html');
const css = read('public/css/style.css');
const offline = read('public/js/offline.js');

function functionBody(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `找不到 function ${name}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (!depth) return src.slice(start, i + 1);
    }
  }
  throw new Error('花括号未配平: ' + name);
}

test('P0：阅读页揭开即压历史层，返回键先关浮层再回书架', () => {
  assert.match(app, /m\.bindReader\(els\.readRoot, onNavBack, pushReaderHistory\)/, 'app 必须把压历史层回调注入 reader');
  assert.match(reader, /export function bindReader\(root, navCb, openedCb = null\)/, 'bindReader 必须接收可选的 opened 回调');
  assert.match(reader, /onOpened = typeof openedCb === 'function' \? openedCb : null;/, 'opened 回调未保存');

  const openBody = reader.slice(reader.indexOf('export async function openBook('), reader.indexOf('\nasync function renderChapter('));
  const showAt = openBody.indexOf("if (onShowView) onShowView('read');");
  const openedAt = openBody.indexOf('if (onOpened)');
  const renderAt = openBody.indexOf('await renderChapter(ch, ratio);');
  assert.ok(showAt >= 0 && openedAt > showAt && renderAt > openedAt, 'History 层必须在 showView 后、renderChapter 前压入（弱网返回不能退出 PWA）');

  const appOpen = app.slice(app.indexOf('async function openRead('), app.indexOf('\nfunction mountSheet(', app.indexOf('async function openRead(')));
  assert.ok(appOpen.indexOf('pushReaderHistory();') < appOpen.indexOf('await m.openBook(id);'), 'meta/进度请求前就要压历史层（不能等阅读页揭出）');
  assert.match(appOpen, /myOpen !== readOpenSeq/, '在途 openRead 必须世代作废');

  assert.match(app, /history\.pushState\(\{ r2: 'read' \}, ''\)/, '阅读页历史层缺失');
  assert.match(app, /window\.addEventListener\('popstate', onPopState\)/, '未监听 popstate');
  assert.match(app, /readerMod\.closeTopLayer/, '系统返回没有先关浮层');
  assert.match(app, /clearReaderHistory\(\)/, '登出/关闭时必须清历史层');
});

test('P1：目录支持章名搜索与第 N 章跳转，空结果不抛错', () => {
  assert.match(html, /id="tocSearch"[^>]*placeholder="搜索章名 \/ 输入第 N 章"/, '手机目录缺搜索框');
  assert.match(reader, /function renderTocSearch\(q\)/, '缺少目录搜索渲染');
  assert.match(reader, /const jump = \/\^第\?\\s\*\(\\d\+\)\\s\*章\?\$\/\.exec\(q\);/, '第 N 章解析正则缺失');
  assert.match(reader, /hits < 80/, '搜索结果没有上限');
  assert.match(reader, /tocEmpty\(/, '空结果没有提示');
  assert.match(reader, /firstElementChild/, 'markCur 必须兼容空结果 li（firstChild 是文本节点会抛错）');
  assert.match(reader, /addEventListener\('keydown'[\s\S]{0,160}Enter/, '目录搜索没有回车跳转');
});

test('P1：字号/行距调整锚定章内比例；字号步进按钮只在设置面板', () => {
  assert.ok(!/function setFont\(/.test(reader), '旧 setFont 残留');
  assert.match(reader, /function applyTypography\(mutator\)/, '缺少统一排版应用');
  assert.match(reader, /function bindRangeAnchor\(el\)/, '滑杆没有锚定');
  assert.match(reader, /restoreReadingAnchor\(anchor\)/, '调整后没有恢复阅读位置');
  assert.match(reader, /bindRangeAnchor\(els\.ppFsRange\)/, '字号滑杆未绑定');
  assert.match(reader, /bindRangeAnchor\(els\.ppLhRange\)/, '行距滑杆未绑定');
  // A−/A+ 是 Aa 面板里给触屏补的步进按钮（滑杆 16px 高拖不准），底栏仍只保留四控件。
  const bar = html.slice(html.indexOf('<div class="read-bar">'), html.indexOf('<div id="prefPanel"'));
  assert.ok(!/A−|A\+|fontDown|fontUp/.test(bar), '底栏不应再放字号按钮');
  const panel = html.slice(html.indexOf('<div id="prefPanel"'), html.indexOf('<div id="readTip"'));
  assert.match(panel, /id="ppFsMinus"/, 'Aa 面板缺 A− 步进');
  assert.match(panel, /id="ppFsPlus"/, 'Aa 面板缺 A+ 步进');
  assert.match(reader, /els\.ppFsMinus\.addEventListener\('click'/, 'A− 未绑定');
  assert.match(reader, /els\.ppFsPlus\.addEventListener\('click'/, 'A+ 未绑定');
});

test('P1：手机底栏收敛为四控件，低频动作收进更多菜单', () => {
  const bar = html.slice(html.indexOf('<div class="read-bar">'), html.indexOf('<div id="prefPanel"'));
  for (const act of ['prev', 'toc', 'pref', 'next']) assert.match(bar, new RegExp(`data-act="${act}"`), `底栏缺 ${act}`);
  assert.ok(!/data-act="font|data-act="download"/.test(bar), '底栏不应再放字号/下载按钮');
  assert.match(html, /id="readMoreBtn"[^>]*data-act="more"/, '顶栏缺少更多入口');
  assert.match(html, /id="offlineDownloadLabel"/, '更多菜单缺少离线下拉');
  assert.match(html, /id="offlineDelete"/, '更多菜单缺少删除离线');
  assert.match(css, /\.read-top button, \.read-bar button \{[\s\S]{0,200}min-height: 44px/, '阅读按钮触区不足 44px');
});

test('P2：进度线按章内比例填充，滚动只重绘不写盘', () => {
  const paint = functionBody(reader, 'paintProgress');
  assert.match(paint, /\(\(i \+ r\) \/ n\)/, '进度线没有叠加章内比例');
  assert.match(paint, /progFill\.style\.width/, '进度线没有更新宽度');
  const update = functionBody(reader, 'updateProgressLine');
  assert.match(update, /syncStepBtns\(/, 'updateProgressLine 必须同步翻页按钮到头状态');
  assert.match(reader, /function scheduleProgressVisual\(\)/, '缺少滚动 rAF 合并');
  assert.ok(!/saveProgress\(\)/.test(functionBody(reader, 'scheduleProgressVisual')), '滚动重绘不应写盘');
  assert.match(css, /overscroll-behavior-y:\s*contain/, '章节顶部没有阻止下拉刷新');
});

test('P1：加载占位/恢复滚动窗口不得被当成正文比例（防写 100%）', () => {
  const ratio = functionBody(reader, 'curRatio');
  assert.match(ratio, /state\.renderPending \|\| state\.renderRestoring/, '未渲染/恢复滚动时必须返回 null');
  assert.match(ratio, /\.ch-loading, \.ch-retry/, '占位/重试提示必须排除');
  assert.match(reader, /renderSeq/, '迟到渲染必须有令牌，不能清掉新渲染的 pending');
  const rc = reader.slice(reader.indexOf('async function renderChapter('), reader.indexOf('\nasync function', reader.indexOf('async function renderChapter(') + 10));
  assert.ok(rc.indexOf('state.renderPending = false') < rc.indexOf('state.renderRestoring = true'), '先结束 pending 再进入恢复窗口');
});

test('P2：进度写队列按书隔离，基线也按书保存', () => {
  assert.match(reader, /const progFlight = new Set\(\)/, '在途集合未按书隔离');
  assert.match(reader, /const progQueued = new Map\(\)/, '待写队列未按书隔离');
  assert.match(reader, /const progBases = new Map\(\)/, '基线未按书保存');
  assert.match(reader, /function drainProgress\(id\)/, 'drainProgress 必须收书 id');
});

test('P2：离线状态可更新/可删除，缺章不冒充已离线', () => {
  assert.match(offline, /complete, missing/, '离线记录缺 complete/missing');
  assert.match(offline, /complete = opts\.complete !== false/, 'saveBook 未支持完整标记');
  assert.match(offline, /r\.text\.length \? r\.text : null/, '空串占位仍会被当成可读正文');
  const dl = functionBody(reader, 'downloadCurrent');
  assert.ok(dl.indexOf('offline.putChapters') < dl.indexOf('offline.saveBook'), '正文未写入前不能先标已离线');
  assert.match(dl, /complete: missingTotal === 0, missing: missingTotal/, '下载完成没有记录缺章数');
  assert.match(reader, /function setOfflineState\(/, '缺少离线状态展示');
  assert.match(reader, /async function deleteOffline\(/, '缺少删除离线入口');
  assert.match(reader, /if \(!state\.book \|\| state\.book\.id !== book\.id\) return;/, '下载期间换书/登出仍会写离线缓存');
});
