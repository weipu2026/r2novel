/* ui-polish-2026-12-06.test.mjs — UI 收口
 *
 * 这一轮不是换皮，而是把手机首屏和阅读收尾收紧：
 *   ① 作者行与标签行同样折叠，默认 6 个，避免作者多时把书架首屏挤没；
 *   ② 筛选无结果给出「清除全部筛选」，并把「全部」的真实语义补进 aria/title；
 *   ③ 章末给「下一章」，末章只留「本章完」；
 *   ④ Aa 面板增加宋体/黑体两档，theme-color 跟随阅读主题。
 *
 * 作者折叠用真实 renderAuthorCloud + DOM 桩跑行为，不做纯字符串断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom, El } from './_dom-stub.mjs';

installDom();

const APP = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
const READER = readFileSync(new URL('../public/js/reader.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '源码里找不到 function ' + name);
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

function makeAuthorRender(authorCount) {
  const max = Number(APP.match(/const AUTHOR_CLOUD_MAX = (\d+);/)?.[1]);
  assert.ok(max > 0, '找不到 AUTHOR_CLOUD_MAX');
  const els = { authorCloud: new El('div'), authorRow: new El('div') };
  const ui = { author: '', authorsMore: false };
  let shelfCalls = 0;
  const authors = Array.from({ length: authorCount }, (_, i) => [`作者${String(i + 1).padStart(2, '0')}`, 1]);
  const factory = new Function(
    'els', 'ui', 'authorCounts', 'renderShelf', 'AUTHOR_CLOUD_MAX',
    extractFn(APP, 'renderAuthorCloud') + '\nreturn renderAuthorCloud;'
  );
  const render = factory(els, ui, () => authors, () => { shelfCalls++; }, max);
  return { render, els, ui, authors, max, shelfCalls: () => shelfCalls };
}

test('作者行默认折叠到 5 个，「更多」展开全部且不重跑书架', () => {
  const t = makeAuthorRender(10);
  t.render();
  const chips = () => t.els.authorCloud.children.filter((b) => !b.classList.contains('tag-more'));
  const more = () => t.els.authorCloud.children.find((b) => b.classList.contains('tag-more'));
  assert.equal(chips().length, t.max, '默认显示的作者数不对');
  assert.equal(more().textContent, '更多 5 ▾');
  assert.equal(more().getAttribute('aria-expanded'), 'false');

  more().dispatch('click');
  assert.equal(chips().length, 10, '展开后仍有作者被截掉');
  assert.equal(more().textContent, '收起 ▴');
  assert.equal(more().getAttribute('aria-expanded'), 'true');
  assert.equal(t.shelfCalls(), 0, '展开/收起只该重画作者行，不该重跑书架');

  more().dispatch('click');
  assert.equal(chips().length, t.max);
  assert.equal(t.ui.authorsMore, false);
});

test('作者折叠时，被选中的作者强制留在可见行里', () => {
  const t = makeAuthorRender(10);
  t.ui.author = '作者10';
  t.render();
  const first = t.els.authorCloud.children[0];
  assert.equal(first.textContent, '作者10 1');
  assert.equal(first.classList.contains('on'), true);
});

test('筛选空态复用 resetFilters，而不是只显示一句死文案', () => {
  const reset = extractFn(APP, 'resetFilters');
  for (const line of ["ui.readState = '';", "ui.tag = '';", "ui.author = '';", "ui.finished = '';", 'ui.star = false;', "ui.q = '';"]) {
    assert.ok(reset.includes(line), `resetFilters 漏了 ${line}`);
  }
  assert.ok(reset.includes('els.searchInput.value = \'\';'), '清筛选必须同时清搜索框');
  assert.match(APP, /empty-state empty-filter/);
  assert.match(APP, /btn\.textContent = '清除全部筛选';/);
  assert.match(APP, /btn\.addEventListener\('click', resetFilters\)/);
  assert.match(APP, /all\.title = '清除全部筛选';/);
});

test('章末：非末章生成下一章按钮，末章只留本章完', () => {
  const state = { chapters: [{ title: '一' }, { title: '二' }] };
  const factory = new Function(
    'state', 'document',
    extractFn(READER, 'makeChEnd') + '\nreturn makeChEnd;'
  );
  const makeChEnd = factory(state, globalThis.document);
  const first = makeChEnd(0);
  const btn = first.children[0];
  assert.equal(btn.tagName, 'BUTTON');
  assert.equal(btn.dataset.act, 'next', '章末按钮必须复用 reader 的 next 动作');
  assert.match(btn.textContent, /下一章/);
  const last = makeChEnd(1);
  assert.equal(last.children[0].tagName, 'P');
  assert.match(last.children[0].textContent, /已是最后一章/);
  assert.match(READER, /docFrag\.appendChild\(makeChEnd\(idx\)\)/);
});

test('Aa 面板：宋体/黑体两档、持久化字段与 theme-color 同步', () => {
  assert.match(READER, /ff: 'serif'/);
  assert.match(READER, /key: 'sans', name: '黑体'/);
  assert.match(READER, /function setFontFamily\(key\)/);
  assert.match(READER, /setThemeColor\(DEFAULT_THEME_COLOR\)/);
  assert.match(READER, /setThemeColor\(th\.bg\)/);
  assert.match(CSS, /#readArt\.ff-sans/);
  assert.match(CSS, /\.pp-fonts/);
  assert.match(HTML, /id="ppFonts"/);
});
