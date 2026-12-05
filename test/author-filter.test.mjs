/* author-filter.test.mjs — 书架「作者筛选」（2026-12-03）
 *
 * 用户需求：「新增作者筛选，方便后期找作者的同类作品」。作者字段本来就在索引里
 * （编辑信息弹窗能改、搜索框已能模糊搜），这里补的是**从作者维度点选筛选**：
 *   · 顶部一行作者 chips（只在 ≥2 个作者时出现），带本数、单选、再点取消
 *   · 卡片操作单「只看该作者」：从任意一本书直达该作者的其他作品
 *
 * 两类断言：
 *   ① 行为：store.countAuthors 的排序 / 去空 / 截断 / 补齐选中项（跑真实函数）
 *   ② 接线：六处必须同步的地方（筛选、重置、越界校正、计数判定、菜单项、渲染条件）
 *      —— 少任何一处都会出现「筛了取消不掉」「筛出 0 本找不到原因」这类静默缺陷。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countAuthors } from '../public/js/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** 剥掉整行注释：注释里提到函数名/调用会让「存在性」断言假绿 */
const codeOnly = (src) =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
function bodyOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start > 0, `找不到 ${name}`);
  const rest = src.slice(start + 10);
  const m = rest.search(/\n(?:async )?function /);
  return m >= 0 ? rest.slice(0, m) : rest;
}

/* ── ① 纯函数行为 ── */

const B = (author, id) => ({ id: id || author, author });

test('countAuthors：按本数降序，同数按名字排序', () => {
  const out = countAuthors([B('张三'), B('李四'), B('张三'), B('王五'), B('李四'), B('张三')], 0);
  assert.deepEqual(out, [['张三', 3], ['李四', 2], ['王五', 1]]);
});

test('countAuthors：空作者不计入（不出现空 chip）', () => {
  const out = countAuthors([B('张三'), B(''), B('   '), { id: 'x' }, null], 0);
  assert.deepEqual(out, [['张三', 1]]);
});

test('countAuthors：作者名两端空白被视为同一个作者', () => {
  const out = countAuthors([B(' 张三 '), B('张三')], 0);
  assert.deepEqual(out, [['张三', 2]]);
});

test('countAuthors：超过上限只取前 N 位', () => {
  const many = [];
  for (let i = 1; i <= 20; i++) for (let k = 0; k < i; k++) many.push(B('A' + String(i).padStart(2, '0')));
  const out = countAuthors(many, 12);
  assert.equal(out.length, 12);
  assert.equal(out[0][0], 'A20'); // 本数最多
});

test('countAuthors：选中的作者被截断挤出时补到队首（否则取消不掉）', () => {
  const many = [];
  for (let i = 1; i <= 20; i++) for (let k = 0; k < i; k++) many.push(B('A' + String(i).padStart(2, '0')));
  const out = countAuthors(many, 12, 'A01'); // A01 只有 1 本，必然进不了前 12
  assert.equal(out[0][0], 'A01', '选中的作者必须出现在行里，否则没有入口取消筛选');
  assert.equal(out.length, 13);
});

test('countAuthors：limit<=0 表示不限', () => {
  const out = countAuthors([B('a'), B('b'), B('c')], 0);
  assert.equal(out.length, 3);
});

/* ── ② 接线哨兵 ── */

const app = codeOnly(read('public/js/app.js'));

test('filteredBooks：作者维度是精确匹配，不是模糊 includes', () => {
  const body = bodyOf(app, 'filteredBooks');
  assert.match(body, /if \(ui\.author\) list = list\.filter\(\(b\) => \(b\.author \|\| ''\)\.trim\(\) === ui\.author\)/,
    '作者筛选用 includes 会让「李四」命中「李四光」');
});

test('「全部」总重置：必须清掉 author，且判定条件里也要算上它', () => {
  const body = bodyOf(app, 'renderReadFilter');
  assert.match(body, /!ui\.readState && !ui\.tag && !ui\.author && !ui\.finished && !ui\.star && !ui\.q/,
    '「全部」的选中判定漏了 author → 筛着作者时「全部」仍显示为选中态');
  // 2026-12-06：总重置从 renderReadFilter 内联抽成 resetFilters()，供筛选空态的「清除全部筛选」复用。
  // 断言跟到新函数，避免只改了一处、空态按钮却清不干净。
  assert.match(bodyOf(app, 'resetFilters'), /ui\.author = '';/, '「全部」没有清 author → 筛选取消不掉');
});

test('作者失效时自动清除筛选（书删光/作者改名）—— 两条写路径共用同一处校正', () => {
  // 原本这段内联在 loadShelf 里；2026-12-03 起 PATCH 会回吐索引摘要、客户端不再重拉整份书架，
  // 校正就下沉成 reconcileFilters()，由 loadShelf 与「就地合并」两条路径共用。
  // 只钉 loadShelf 会漏掉新路径：改完标签后标签云里点旧标签 → 永远「筛出 0 本」。
  const fix = bodyOf(app, 'reconcileFilters');
  assert.match(fix, /if \(ui\.author && !books\.some\(\(b\) => \(b\.author \|\| ''\)\.trim\(\) === ui\.author\)\) ui\.author = '';/,
    '残留的 ui.author 会让书架永远「筛选出 0 本」且找不到原因');
  for (const fn of ['loadShelf', 'safePatch']) {
    assert.match(bodyOf(app, fn), /reconcileFilters\(\)/, `${fn} 没有调用 reconcileFilters —— 筛选项会失效残留`);
  }
});

test('renderShelf：筛选计数与作者行都要跟进', () => {
  const body = bodyOf(app, 'renderShelf');
  assert.match(body, /ui\.q \|\| ui\.tag \|\| ui\.author \|\| ui\.finished/, '「筛选出 N 本」漏了 author');
  assert.match(body, /renderAuthorCloud\(\);/, '没有渲染作者行');
});

test('renderAuthorCloud：<2 个作者时不渲染，但「正在筛」必须渲染（否则取消不掉）', () => {
  const body = bodyOf(app, 'renderAuthorCloud');
  assert.match(body, /const hide = list\.length < 2 && !ui\.author;/, '单作者且未筛选 / 正在筛选的判据不对');
  assert.match(body, /if \(hide\) return;/, '单作者且未筛选时仍渲染');
  assert.match(body, /renderShelf\(\);/, '点击 chip 后没有重绘');
  assert.match(body, /ui\.author = ui\.author === name \? '' : name;/, '再点同一个作者不能取消筛选');
});

test('卡片操作单：「只看该作者」只在有作者时出现，且会清掉其余维度', () => {
  assert.match(app, /\.\.\.\(b\.author \? \[\{ text: `只看该作者（\$\{b\.author\}）`/, '菜单项缺失或没有 author 守卫');
  const body = bodyOf(app, 'filterByAuthor');
  for (const dim of ['ui.q', 'ui.tag', 'ui.finished', 'ui.readState', 'ui.star']) {
    assert.match(body, new RegExp(dim + " = ''|" + dim + ' = false'), `filterByAuthor 没清 ${dim} → 交集常为 0 本`);
  }
  assert.match(body, /ui\.author = a;/, '没有设置作者');
  assert.match(body, /renderShelf\(\);/, '没有重绘');
});

test('登出：筛选态重置必须带上 author', () => {
  const body = bodyOf(app, 'finishLogout');
  assert.match(body, /ui = \{ sort: 'recent', q: '', tag: '', author: '', finished: ''/,
    '登出后残留 author → 换人登录看到「筛选出 0 本」');
});

test('页面：作者行容器在标签云之前，且复用 tagcloud 的 chip 样式', () => {
  const html = read('public/index.html');
  const iAuthor = html.indexOf('id="authorCloud"');
  const iTag = html.indexOf('id="tagCloud"');
  assert.ok(iAuthor > 0 && iTag > iAuthor, '作者行应在标签云之前');
  assert.match(html.slice(iAuthor - 60, iAuthor + 60), /class="tagcloud authorcloud"/, '作者行没有复用 chip 样式');
});
