/* ui-card-2026-12-06.test.mjs — 桌面书架卡（四标签 / 右上星标 / 统计行进度）
 *
 * 这组测试守的是这轮卡面收口的四个约束：
 *   ① 桌面最多渲染 4 个标签，超过的由 slice 截掉；手机只让前 2 个可见（CSS 裁切）；
 *   ② 星标是纯标记：只有 star=true 才渲染，不占位，加/取消走卡片 ⋯ 菜单；
 *   ③ 桌面星标回到右上角，⋯ 移到色块正下方；进度并入「章 · 字数」那一行；
 *   ④ 书名默认两行高度，单行书名在两行区域内垂直居中，双行书名正好填满。
 *
 * makeCard 依赖较多全局，但都不涉及网络；用 _dom-stub 的真实 DOM 路径驱动，
 * 不把模板改成字符串断言，避免改类名/层级时静默假绿。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fmtChapters } from '../public/js/store.js';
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
  const fmtChapters = () => '3 章';
  const progBadgeText = (b) => {
    if (b.done) return '✓ 已读完';
    if (b.reading) return '2/3';
    return '';
  };
  return new Function(
    'document', 'batchMode', 'selected', 'readState', 'colorOf', 'fmtWords',
    'fmtChapters', 'progBadgeText', 'openRead', 'openSheet', 'warmReader', 'togglePick',
    extractFn(APP, 'makeCard') + '\nreturn makeCard;'
  )(
    globalThis.document,
    false,
    new Set(),
    readState,
    colorOf,
    fmtWords,
    fmtChapters,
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

test('章数格式化：不足一万保留精确值，上万压缩成万字', () => {
  assert.equal(fmtChapters(0), '0 章');
  assert.equal(fmtChapters(9999), '9999 章');
  assert.equal(fmtChapters(10000), '1 万章');
  assert.equal(fmtChapters(12345), '1.2 万章');
  assert.equal(fmtChapters(123456), '12 万章');
});

test('进度角标统一为紧凑的「2/3」，不再渲染长短双文案', () => {
  const makeCard = makeCardFactory();
  const c = makeCard(book({ reading: true }));

  assert.equal(c.querySelector('.prog-badge').textContent, '2/3');
  assert.equal(c.querySelector('.prog-badge').title, '阅读进度 2/3', '在读进度应有完整悬停提示');
  assert.equal(c.querySelector('.prog-badge').classList.contains('reading'), true, '在读进度应带 reading 类以使用桌面强调色');
  assert.equal(c.querySelector('.pb-full'), null, '不应再渲染桌面长文案节点');
  assert.equal(c.querySelector('.pb-compact'), null, '不应再渲染移动端短文案节点');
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
  assert.equal(c.querySelector('.card-stats').title, '3 章 · 12 万', '统计应带完整值 title，悬停可看全量');
  assert.equal(c.querySelector('.card-stats-chapters').textContent, '3 章', '章数应独立成 span，空间不足时优先省略');
  assert.equal(c.querySelector('.card-stats-words').textContent, '12 万', '字数应独立成 span，固定保留');
  assert.equal(c.querySelector('.card-title-text').textContent, '测试书', '书名内层应保留完整标题节点');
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
  assert.equal(c.querySelector('.card-star').title, '已加星标', '星标应有鼠标悬停提示');
  assert.ok(c.querySelector('.card-more'), '星标书同样保留 ⋯ 菜单入口');
  assert.equal(c.querySelector('.card-star').textContent, '★');
  assert.equal(c.querySelector('.card-star').getAttribute('aria-label'), '已加星标');
  assert.equal(c.classList.contains('has-badge'), true, '已读完卡应有进度角标类');
  assert.equal(c.querySelector('.prog-badge').classList.contains('done'), true);
  assert.equal(c.querySelector('.prog-badge').textContent, '✓ 已读完');
  assert.equal(c.querySelector('.prog-empty'), null, '有进度时不应再生成未读占位');
});

test('桌面卡：书名两行居中、星标右上、进度并入统计行、⋯ 在色块下', () => {
  assert.match(APP, /card-title-text/, '书名需要内层节点承受两行截断');
  assert.match(
    CSS,
    /\.card-info em \{\s*display: flex; align-items: center; min-height: 2\.6em;/,
    '书名外层应预留两行高度并把单行书名垂直居中'
  );
  assert.match(
    CSS,
    /\.card-info em\.two-line \.card-title-text \{ font-size: var\(--fz-md\); \}/,
    '两行书名应降一档字号，尽量多露标题'
  );
  assert.match(CSS, /max-height: 2\.6em/, '书名内层必须硬性限制两行');
  assert.match(CSS, /font-size: var\(--fz-3xs\)/, '已读完胶囊应使用更小字号');
  assert.match(APP, /fitCardTitles/, '应实测书名行数，而不是按字数猜');
  assert.match(APP, /statsLine\.appendChild\(empty\)/, '未读占位也要进入统计/进度行');
  assert.match(
    CSS,
    /\.card-meta-row \{\s*display: flex; flex-wrap: wrap; align-items: center;/,
    '章数字数与进度应共用同一行 flex'
  );
  assert.match(
    CSS,
    /\.card-stats-line \{\s*display: flex; flex-wrap: nowrap; align-items: center;/,
    '桌面端统计与进度必须共用一条禁止换行的 flex 行'
  );
  assert.match(
    CSS,
    /\.card \.prog-badge,\s*\.card \.prog-empty \{[^}]*margin: 0 0 0 auto;/,
    '桌面进度应靠右，与标题右缘对齐'
  );
  assert.match(
    CSS,
    /\.card-stats-line \.card-stats \{[^}]*color: var\(--muted\);[^}]*font-size: var\(--fz-xs\);/,
    '统计移出 <small> 后，基础段必须补回弱化色/字号（否则 481–899px 区间样式丢失）'
  );
  assert.match(
    CSS,
    /\.card-stats-chapters \{[^}]*text-overflow: ellipsis;/,
    '章数应独立成可省略 span，空间不足时优先截章数'
  );
  assert.match(
    CSS,
    /\.card-stats\.stats-omit-chapters \.card-stats-chapters/,
    '章数被压到画不出省略号时，应有隐藏章数、只留字数的兜底'
  );
  assert.match(
    CSS,
    /\.card \.prog-badge\.reading \{[^}]*color: var\(--accent\);[^}]*font-weight: 600;/,
    '在读进度应改用主题色 + 600 字重，不再画圆点'
  );
  assert.equal(CSS.includes('.card .prog-badge.reading::before'), false, '在读进度不应再渲染圆点伪元素');
  assert.ok(
    CSS.indexOf('.card .prog-badge.reading {') > CSS.lastIndexOf('@media (min-width: 900px)'),
    '在读强调必须写在 ≥900px 媒体块内，手机列表保持灰色进度'
  );
  assert.match(
    CSS,
    /\.card-meta-row small \{ display: contents; \}/,
    '桌面端应把 tags / sep 摊到同一 flex 行'
  );
  assert.match(
    CSS,
    /\.grid \.card \.card-star \{\s*top: 9px; right: 9px; left: auto; bottom: auto;/,
    '桌面星标应固定在右上角'
  );
  assert.match(
    CSS,
    /\.card \.card-more \{\s*position: relative; inset: auto; grid-column: 1; grid-row: 2;/,
    '⋯ 应移到色块下方，并仍作为触控热区的定位父级'
  );
  assert.match(CSS, /\.card \.prog-badge\.done \{[\s\S]*?border-radius: var\(--r-pill\)/, '已读完仍应是实心胶囊');
  assert.doesNotMatch(CSS, /\.card::after \{/, '不应再保留底部全宽发丝线');
  const baseStar = CSS.match(/\.card \.card-star \{([\s\S]*?)\}/);
  assert.ok(baseStar, '缺少基础星标规则');
  assert.match(baseStar[1], /pointer-events:\s*none/, '星标应是纯标记，不是伪按钮');
});
