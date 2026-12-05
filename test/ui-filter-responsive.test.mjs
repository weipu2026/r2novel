/* ui-filter-responsive.test.mjs — 筛选行桌面/手机两档窗口（2026-12-06）
 *
 * 用户要求：电脑版作者/标签可以多显示一些；手机版少一些；三行筛选排版要更规整。
 * 这一轮把桌面窗口定为 12 位作者 / 12 个标签，手机仍是 5 / 5；手机上的作者、标签行
 * 改为单行横向滚动（保留「更多」作为展开器），避免长名字把「更多」单独顶到第二行。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom, El } from './_dom-stub.mjs';

installDom();

const APP = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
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

const num = (name) => Number(APP.match(new RegExp(`const ${name} = (\\d+);`))?.[1]);

function withViewport(desktop, fn) {
  const old = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: desktop, addEventListener() {}, addListener() {} });
  try { return fn(); } finally { globalThis.matchMedia = old; }
}

function makeAuthorRender(desktop) {
  const els = { authorCloud: new El('div'), authorRow: new El('div') };
  const ui = { author: '', authorsMore: false };
  let shelfCalls = 0;
  const authors = Array.from({ length: 15 }, (_, i) => [`作者${String(i + 1).padStart(2, '0')}`, 1]);
  const factory = new Function(
    'els', 'ui', 'authorCounts', 'renderShelf', 'AUTHOR_CLOUD_MAX', 'AUTHOR_CLOUD_MAX_DESKTOP',
    extractFn(APP, 'renderAuthorCloud') + '\nreturn renderAuthorCloud;'
  );
  const render = factory(
    els, ui, () => authors, () => { shelfCalls++; },
    num('AUTHOR_CLOUD_MAX'), num('AUTHOR_CLOUD_MAX_DESKTOP')
  );
  return {
    render, els, ui, shelfCalls: () => shelfCalls,
    chips: () => els.authorCloud.children.filter((c) => !c.classList.contains('tag-more')),
    more: () => els.authorCloud.children.find((c) => c.classList.contains('tag-more')),
  };
}

function makeTagRender(desktop) {
  const els = { tagCloud: new El('div'), tagRow: new El('div') };
  const ui = { tag: '', tagsMore: false };
  const tags = Array.from({ length: 24 }, (_, i) => [`标签${String(i + 1).padStart(2, '0')}`, 24 - i]);
  const factory = new Function(
    'els', 'ui', 'tagCounts', 'renderShelf', 'TAG_CLOUD_MAX', 'TAG_CLOUD_MAX_DESKTOP',
    extractFn(APP, 'renderTagCloud') + '\nreturn renderTagCloud;'
  );
  const render = factory(
    els, ui, () => tags, () => {}, num('TAG_CLOUD_MAX'), num('TAG_CLOUD_MAX_DESKTOP')
  );
  return {
    render, els, ui,
    chips: () => els.tagCloud.children.filter((c) => !c.classList.contains('tag-more')),
    more: () => els.tagCloud.children.find((c) => c.classList.contains('tag-more')),
  };
}

test('桌面窗口 12 位作者 / 12 个标签，手机窗口仍为 5 / 5', () => {
  assert.equal(num('AUTHOR_CLOUD_MAX'), 5);
  assert.equal(num('AUTHOR_CLOUD_MAX_DESKTOP'), 12);
  assert.equal(num('TAG_CLOUD_MAX'), 5);
  assert.equal(num('TAG_CLOUD_MAX_DESKTOP'), 12);
  assert.match(APP, /matchMedia\('\(min-width: 900px\)'\)/);
});

test('桌面作者行画 12 个，手机作者行画 5 个', () => {
  const desktop = withViewport(true, () => {
    const t = makeAuthorRender(true);
    t.render();
    return t;
  });
  assert.equal(desktop.chips().length, 12);
  assert.equal(desktop.more().textContent, '更多 3 ▾');

  const mobile = withViewport(false, () => {
    const t = makeAuthorRender(false);
    t.render();
    return t;
  });
  assert.equal(mobile.chips().length, 5);
  assert.equal(mobile.more().textContent, '更多 10 ▾');
});

test('桌面标签行画 12 个，手机标签行画 5 个', () => {
  const desktop = withViewport(true, () => {
    const t = makeTagRender(true);
    t.render();
    return t;
  });
  assert.equal(desktop.chips().length, 12);
  assert.equal(desktop.more().textContent, '更多 12 ▾');

  const mobile = withViewport(false, () => {
    const t = makeTagRender(false);
    t.render();
    return t;
  });
  assert.equal(mobile.chips().length, 5);
  assert.equal(mobile.more().textContent, '更多 19 ▾');
});

test('三行筛选收在浅底面板里，行间用发丝线分隔', () => {
  assert.match(HTML, /class="filter-panel" role="group" aria-label="筛选"/);
  assert.ok(HTML.indexOf('id="statusRow"') < HTML.indexOf('id="authorRow"'));
  assert.ok(HTML.indexOf('id="authorRow"') < HTML.indexOf('id="tagRow"'));
  assert.match(CSS, /\.filter-panel \{[^}]*background: var\(--surface-2\);[^}]*border: 1px solid var\(--line\);/);
  assert.match(CSS, /\.filter-row:not\(\.hidden\) \+ \.filter-row:not\(\.hidden\) \{ border-top: 1px solid var\(--line-soft\); \}/);
  // 480px 的旧规则曾给 .filter-row 加 margin-top:6px；面板接管行距后它会制造悬空间隙。
  assert.doesNotMatch(CSS, /\.filter-row \{[^}]*margin-top: 6px/);
});

test('手机作者/标签行是单行横向滚动，并有溢出提示', () => {
  assert.match(CSS, /\.filter-row > \.tagcloud \{[^}]*flex-wrap: nowrap;[^}]*overflow-x: auto;/);
  assert.match(CSS, /\.filter-row\.cloud-scrollable > \.tagcloud \{ margin-right: 20px; \}/);
  assert.match(CSS, /\.filter-row\.cloud-scrollable::after \{/);
  assert.match(APP, /cloud-scrollable/);
  assert.match(APP, /function bindFilterBreakpoint\(\)/);
  assert.match(APP, /bindFilterBreakpoint\(\);/);
});
