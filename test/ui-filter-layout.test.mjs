/* ui-filter-layout.test.mjs — 书架三行筛选与标题两行截断（2026-12-04）
 *
 * 用户要求：
 *   第一行「状态：全部 / 未读 / 在读 / 已读完」
 *   第二行「作者：xxx / xxx」
 *   第三行「标签：xx / xx / xx」
 *   正文标题最多两行，多余截断。
 *
 * 这组断言守两类容易在后续调 UI 时丢掉的约束：
 *   ① 三行的标签是真实 DOM 文本，chip 容器在第二列；作者/标签行空时整行隐藏。
 *   ② 星标 / 完结 / 连载中与阅读状态同在「状态」行，不再占工具行；
 *      `.ch-head h2` 与书架卡 `.card-info em` 都是两行 clamp。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const html = read('public/index.html');
const app = read('public/js/app.js');
const css = read('public/css/style.css');

const codeOnly = (src) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
const appCode = codeOnly(app);

function bodyOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, `找不到 ${name}`);
  const rest = src.slice(start + 10);
  const m = rest.search(/\n(?:async )?function /);
  return m >= 0 ? rest.slice(0, m) : rest;
}

test('三行顺序：状态 → 作者 → 标签，作品筛选并入状态行', () => {
  const iStatus = html.indexOf('id="statusRow"');
  const iAuthor = html.indexOf('id="authorRow"');
  const iTag = html.indexOf('id="tagRow"');
  const iSpecial = html.indexOf('id="specialMenu"');
  assert.ok(iStatus > 0 && iAuthor > iStatus && iTag > iAuthor, '三行顺序必须是状态 / 作者 / 标签');
  assert.ok(iSpecial > iStatus && iSpecial < iAuthor, '星标/完结/连载中应在状态行内，不再占工具行');

  const tools = html.slice(html.indexOf('class="shelf-tools"'), iStatus);
  const status = html.slice(iStatus, iAuthor);
  const author = html.slice(iAuthor, iTag);
  const tag = html.slice(iTag);
  assert.ok(!tools.includes('specialMenu'), '工具行不应再保留作品筛选入口');
  assert.match(status, /<span class="filter-label">状态<\/span>/, '状态行缺标签');
  assert.match(status, /id="readFilter" class="readfilter"/, '状态 chip 容器缺失');
  assert.match(status, /id="specialMenu" class="tagcloud special-menu"/, '作品筛选容器缺失');
  assert.ok(status.indexOf('id="readFilter"') < status.indexOf('id="specialMenu"'), '阅读状态应排在作品状态之前');
  assert.ok(!html.includes('id="specialFilter"'), '旧「作品」弹层入口未删除');
  assert.match(author, /<span class="filter-label">作者<\/span>/, '作者行缺标签');
  assert.match(author, /class="tagcloud authorcloud"/, '作者 chip 容器类被改坏');
  assert.match(tag, /<span class="filter-label">标签<\/span>/, '标签行缺标签');
  assert.match(tag, /id="tagCloud" class="tagcloud"/, '标签 chip 容器类被改坏');
});

test('星标 / 完结 / 连载中与阅读状态同组，标签行只负责标签', () => {
  assert.match(appCode, /function renderSpecialFilter\(/);
  assert.match(appCode, /renderSpecialFilter\(\);/, 'renderShelf 没有调用作品快捷筛');
  const special = bodyOf(appCode, 'renderSpecialFilter');
  for (const text of ['★ 星标', '完结', '连载中']) {
    assert.ok(special.includes(text), `作品快捷筛缺 ${text}`);
  }
  const tag = bodyOf(appCode, 'renderTagCloud');
  assert.ok(!tag.includes('star-chip'), '标签行不应再生成星标 chip');
  assert.ok(!tag.includes('stateBtn'), '标签行不应再生成完结/连载中 chip');
  assert.match(tag, /els\.tagRow\.classList\.toggle\('hidden', !tags\.length\)/, '标签为空时整行没有隐藏');
});

test('筛选行的标签列固定对齐，作者/标签空行用 hidden 收起', () => {
  const row = css.match(/\.filter-row \{([\s\S]*?)\}/);
  assert.ok(row, '缺少 .filter-row');
  assert.match(row[1], /grid-template-columns:\s*40px minmax\(0, 1fr\)/, '标签列没有固定宽度');
  assert.match(row[1], /column-gap:\s*8px/, '标签与 chip 的间距不对');
  assert.match(css, /\.filter-label::before \{[^}]*background: var\(--accent\)/, '标签缺少主色竖线');
  assert.match(css, /\.filter-label \{[^}]*font-weight: 600/, '标签字重不够，层级不明显');
  assert.doesNotMatch(css, /\.filter-label::after \{ content: "："; \}/, '标签不应再退回冒号样式');
  assert.match(css, /\.filter-row \.readfilter, \.filter-row \.tagcloud \{ margin: 0; \}/, '行内残留旧 margin');
  const author = bodyOf(appCode, 'renderAuthorCloud');
  assert.match(author, /els\.authorRow\.classList\.toggle\('hidden', hide\)/, '作者为空时整行没有隐藏');
});

test('三行筛选的胶囊统一字号，桌面不再单独放大作者/标签', () => {
  const chip = css.match(/^\.chip \{([\s\S]*?)\}/m);
  assert.ok(chip, '缺少 .chip');
  assert.match(chip[1], /font-size: var\(--fz-sm\)/, 'chip 字号没有统一到 13px');
  assert.doesNotMatch(css, /\.tagcloud button \{ font-size: var\(--fz-sm\); padding: 5px 12px; \}/, '桌面端仍有单独放大作者/标签的旧规则');
});

test('正文标题与书架书名都限制两行', () => {
  const chHead = css.match(/\.ch-head h2 \{([\s\S]*?)\}/);
  assert.ok(chHead, '缺少 .ch-head h2');
  assert.match(chHead[1], /-webkit-line-clamp:\s*2/, '正文标题没有两行截断');
  assert.match(chHead[1], /-webkit-box-orient:\s*vertical/);
  const card = css.match(/\.card-info em \.card-title-text \{([\s\S]*?)\}/);
  assert.ok(card, '缺少 .card-info em .card-title-text');
  assert.match(card[1], /-webkit-line-clamp:\s*2/, '书架书名没有两行截断');
});
