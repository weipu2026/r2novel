/* ui-card-2026-12-06.test.mjs — 桌面书架卡（四标签 / 左下星标）
 *
 * 这组测试守的是这轮卡面收口的三个约束：
 *   ① 桌面最多渲染 4 个标签，超过的由 slice 截掉；手机只让前 2 个可见（CSS 裁切）；
 *   ② 星标是纯标记：只有 star=true 才渲染，不占位，加/取消走卡片 ⋯ 菜单；
 *   ③ 有星标时进度从 14px 右移到 34px，避免与左下角 ★ 重叠。
 *
 * makeCard 依赖较多全局，但都不涉及网络；用 _dom-stub 的真实 DOM 路径驱动，
 * 不把模板改成字符串断言，避免改类名/层级时静默假绿。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom } from './_dom-stub.mjs';

installDom();

const APP = readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');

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

function makeCardFactory() {
  const readState = (b) => (b.done ? 'done' : b.reading ? 'reading' : 'unread');
  const colorOf = () => '#7a4b3a';
  const fmtWords = () => '12 万字';
  const progBadgeText = (b, compact) => {
    if (b.done) return '✓ 已读完';
    if (b.reading) return compact ? '2/3' : '读到 2/3 章';
    return '';
  };
  return new Function(
    'document', 'batchMode', 'selected', 'readState', 'colorOf', 'fmtWords',
    'progBadgeText', 'openRead', 'openSheet', 'warmReader', 'togglePick',
    extractFn(APP, 'makeCard') + '\nreturn makeCard;'
  )(
    globalThis.document,
    false,
    new Set(),
    readState,
    colorOf,
    fmtWords,
    progBadgeText,
    () => {},
    () => {},
    () => {},
    () => {}
  );
}

const book = (over) => ({
  id: 'b1',
  title: '测试书',
  tags: ['文学', '悬疑', '历史', '青春'],
  chapterCount: 3,
  wordCount: 120000,
  ...over,
});

test('桌面卡最多渲染 4 个标签，手机只展示前 2 个', () => {
  const makeCard = makeCardFactory();
  const c = makeCard(book({ tags: ['文学', '悬疑', '历史', '青春', '权谋'] }));
  const tags = c.querySelectorAll('.card-tag');

  assert.equal(tags.length, 4, '第五个标签必须被 slice 掉');
  assert.deepEqual(
    tags.map((el) => el.textContent),
    ['文学', ' · 悬疑', ' · 历史', ' · 青春'],
    '标签分隔符应放在后一项内部，手机裁切时才不会留下孤立 ·'
  );
  assert.equal(c.querySelector('.card-stats').textContent, '3 章 · 12 万', '章数字数必须仍独立成项');
  assert.equal(c.querySelector('.prog-empty').textContent, '未读');
  assert.ok(c.querySelector('.card-more'), '每本书都应有 ⋯ 菜单入口');
  assert.equal(c.querySelector('.card-star'), null, '未标星时不应渲染星标占位');
  assert.equal(c.classList.contains('has-star'), false);

  assert.match(
    CSS,
    /@media \(max-width: 899px\) \{[\s\S]*?\.card-tags \.card-tag:nth-child\(n\+3\) \{ display: none; \}/,
    '手机/平板旧卡必须隐藏第 3/4 个标签，避免挤掉章数字数'
  );
});

test('星标书才渲染 ★，已读完卡同时保留 done 进度', () => {
  const makeCard = makeCardFactory();
  const c = makeCard(book({ star: true, done: true }));

  assert.equal(c.classList.contains('has-star'), true);
  assert.ok(c.querySelector('.card-more'), '星标书同样保留 ⋯ 菜单入口');
  assert.equal(c.querySelector('.card-star').textContent, '★');
  assert.equal(c.querySelector('.card-star').getAttribute('aria-label'), '已加星标');
  assert.equal(c.classList.contains('has-badge'), true, '已读完卡应有进度角标类');
  assert.equal(c.querySelector('.prog-badge').classList.contains('done'), true);
  assert.equal(c.querySelector('.prog-badge').textContent, '✓ 已读完');
  assert.equal(c.querySelector('.prog-empty'), null, '有进度时不应再生成未读占位');
});

test('桌面星标固定在左下，有星标时进度右移；加取消仍走 ⋯ 菜单', () => {
  assert.match(APP, /\(b\.star \? ' has-star' : ''\)/);
  assert.match(APP, /b\.star \? '取消星标' : '标为星标'/);
  assert.match(
    CSS,
    /\.grid \.card \.card-star \{\s*top: auto; right: auto; left: 14px; bottom: 12px;\s*font-size: 15px;/,
    '星标应固定在桌面卡片左下角'
  );
  assert.match(
    CSS,
    /\.grid \.card\.has-star \.prog-badge,[\s\S]*?\.grid \.card\.has-star \.prog-empty \{ left: 34px; \}/,
    '有星标时进度/未读必须右移，避免与 ★ 重叠'
  );
  const baseStar = CSS.match(/\.card \.card-star \{([\s\S]*?)\}/);
  assert.ok(baseStar, '缺少基础星标规则');
  assert.match(baseStar[1], /pointer-events:\s*none/, '星标应是纯标记，不是伪按钮');
});
