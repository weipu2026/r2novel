/* audit-fix-2026-12-16.test.mjs — 对 2026-12-16 批次（整行分页 / 双端优化）审计问题的定向回归
 *
 *   B1（P3）  更多菜单开着时点底部留白：必须只关菜单不翻页（主委托统一走 onTapPage，不得另挂 root 转发）
 *   L1（P3）  applyPref 只在排版签名（字号|行距|字体|版心）变化时复位整行分页；切主题/开关不复位
 *   L2（P4）  恢复进度 / 改字号后吸附到整行边界（snapViewportToLines），滑杆拖动中跳过、松手补一次
 *   L3（P4）  curRatio 按未收窄可视高计算比例（末页能到 100%）
 *   R1（P4）  彻底删除时顺手清掉存量旧版状态副档 meta/sec/st/<id>.json
 *   R2（P4）  版心按钮选中态只由 syncWidthChoices 一处写（renderWidthChoices 不再双写）
 *   R3（P4）  renderChapter 只在一处 resetPageLayout
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDom } from './_dom-stub.mjs';
import { memStore, req, call, login, makeReadyBook } from './_harness.mjs';

installDom();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const js = read('public/js/reader.js');
const gc = read('src/store/gc.js');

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

/* ---------------- B1：底部留白转发不得绕过 hadLayer ---------------- */

test('B1 主点击委托：target===root（收窄留白）统一走 onTapPage，不再另挂 root 转发监听', () => {
  const bind = js.slice(js.indexOf('export function bindReader('), js.indexOf('/* ---------- 打开一本书'));
  assert.match(
    bind,
    /if \(!btn\) \{[\s\S]{0,600}?if \(e\.target === els\.root\) onTapPage\(e\);[\s\S]{0,120}?else closeMore\(\);/,
    '主委托对 target===root 必须调 onTapPage（由它先判 hadLayer 再关浮层）'
  );
  assert.ok(
    !/els\.root\.addEventListener\('click'/.test(js),
    '不得另挂 root click 转发：主委托已先 closeMore，转发时 hadLayer 为 false → 关菜单顺带翻页'
  );
  // onTapPage 必须在关闭浮层之前先算 hadLayer（B1 的根因），且 closeMore 在 hadLayer 之前
  const at = js.indexOf('const onTapPage = (e) => {');
  assert.ok(at > 0, '找不到 onTapPage');
  const tap = js.slice(at, js.indexOf('\n  };', at));
  const had = tap.indexOf('const hadLayer');
  const closeM = tap.indexOf('closeMore();');
  const ret = tap.indexOf('if (hadLayer) return;');
  assert.ok(had > 0 && closeM > had && ret > closeM, 'onTapPage 顺序必须是：先算 hadLayer → 关浮层 → hadLayer 则直接 return');
});

/* ---------------- L1：只在新版式才复位整行分页 ---------------- */

test('L1 applyPref：resetPageLayout 由排版签名（fs|lh|font|width）变化门控，切主题/开关不复位', () => {
  const body = fnBody(js, 'applyPref');
  assert.match(body, /const typoKey = state\.pref\.fs \+ '\|' \+ state\.pref\.lh \+ '\|' \+ fontKey\(\) \+ '\|' \+ wk;/);
  assert.match(body, /if \(typoKey !== appliedTypoKey\) \{\s*appliedTypoKey = typoKey;\s*resetPageLayout\(\);\s*\}/);
  const resets = body.match(/resetPageLayout\(\)/g) || [];
  assert.equal(resets.length, 1, 'applyPref 里 resetPageLayout 只应出现在签名变化分支内');
});

/* ---------------- L2：恢复进度 / 改字号后吸附整行 ---------------- */

test('L2 snapViewportToLines：整行吸附函数存在，并接到 restore / 改字号 / 滑杆松手', () => {
  const snap = fnBody(js, 'snapViewportToLines');
  assert.match(snap, /pageLayout\(\)/);
  assert.match(snap, /fitChapterTop\(\); return;/, '章首回落 fitChapterTop（带出章头）');
  assert.match(snap, /applyPage\(el, y, h, lay\)/, '非章首按行顶吸附并按整行收窄');
  assert.match(fnBody(js, 'restoreReadingAnchor'), /if \(typographyAnchor === null\) snapViewportToLines\(\);/, '单次重排（改字号/版心/字体）当帧吸附');
  const rc = fnBody(js, 'renderChapter');
  assert.match(rc, /state\.renderRestoring = false;\s*\/\/[^\n]*\n\s*snapViewportToLines\(\);/, '恢复进度后必须吸附整行');
  assert.match(fnBody(js, 'bindRangeAnchor'), /snapViewportToLines\(\)/, '滑杆松手后补一次吸附');
});

/* ---------------- L3：比例按未收窄视口算 ---------------- */

test('L3 curRatio：按 clientHeight + pageCut（未收窄可视高）计算比例', () => {
  const body = fnBody(js, 'curRatio');
  assert.match(body, /const rawH = el\.clientHeight;/);
  assert.match(body, /const ch = rawH \+ \(rawH > 0 \? pageCut : 0\);/, '不能直接拿被收窄的 clientHeight 当可视高');
  assert.match(body, /if \(sh === 0 && rawH === 0\) return null;/, '隐藏态仍要返回 null');
});

/* ---------------- R1：彻底删除清理存量副档 ---------------- */

test('R1 彻底删除（purgeOnce done 分支）会删掉存量的 meta/sec/st/<id>.json', async () => {
  assert.match(gc, /const legacyStatusKey = \(id\) => `meta\/sec\/st\/\$\{id\}\.json`/);
  const store = memStore();
  const cookie = await login(store);
  const b = await makeReadyBook(store, cookie, '副档清理');
  const legacy = `meta/sec/st/${b.id}.json`;
  await store.putText(legacy, JSON.stringify({ s: 'ready' }));
  const del = await call(store, req(`/api/books/${b.id}`, { method: 'DELETE', cookie }));
  assert.equal(del.status, 200, JSON.stringify(del.data));
  let last;
  for (let i = 0; i < 10; i++) {
    last = await call(store, req(`/api/trash/${b.id}`, { method: 'DELETE', cookie }));
    assert.equal(last.status, 200, JSON.stringify(last.data));
    if (last.data.done) break;
  }
  assert.equal(last.data.done, true, '前置：书应已被彻底删除');
  assert.equal(await store.getText(legacy), null, '存量状态副档必须随彻底删除一起清掉');
  assert.equal(await store.getText(`meta/${b.id}.json`), null, 'meta 也应已删除');
});

/* ---------------- R2：版心按钮选中态单一写入点 ---------------- */

test('R2 renderWidthChoices：建完按钮后调 syncWidthChoices，不再逐个双写 on / aria-pressed', () => {
  const body = fnBody(js, 'renderWidthChoices');
  assert.ok(!/classList\.toggle\('on'/.test(body), 'renderWidthChoices 不应自己写 on 类');
  assert.ok(!/setAttribute\('aria-pressed'/.test(body), 'renderWidthChoices 不应自己写 aria-pressed');
  assert.match(body, /syncWidthChoices\(\);/, '建完按钮后必须同步一次选中态');
});

/* ---------------- R3：renderChapter 只复位一次 ---------------- */

test('R3 renderChapter：resetPageLayout 只在进入本章（fetch 前）调用一次', () => {
  const body = fnBody(js, 'renderChapter');
  const resets = body.match(/resetPageLayout\(\)/g) || [];
  assert.equal(resets.length, 1, `renderChapter 应只 resetPageLayout 一次，实测 ${resets.length} 次`);
});