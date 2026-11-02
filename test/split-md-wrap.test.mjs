/* split-md-wrap.test.mjs — 分章对「Markdown 包裹标题」的识别
 *
 * 背景（2026-11-02 用户实报）：19 章 md，标题「第x章 xxx」、每章末尾「（第x章 完）」，
 * 上传后出现「标题是第 x 章、正文却是第 x+1 章（末尾还带『（第x+1章 完）』）」。
 *
 * 根因：检测器只认「行首 + 可选 #」的标题。标题一旦写成 `**第1章 xxx**` / `<div>…</div>` /
 * `> ## 第1章`，整行不被识别，**该章连同正文一起静默并入上一章**，且没有任何报错。
 *
 * 修复：行首包裹抹成等长空格后仅用于定位（probe），正文仍从原文切片，偏移不变。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitChapters } from '../public/js/cleaner.js';

const N = 19;

/** 生成一本 19 章的书；titleWrap(i) 决定标题行写法，tail 决定章末行写法
 *  ⚠️ 正文刻意不以「第N章」开头 —— 那本身就会被分章器当成标题候选（另一个话题，
 *     见本文件最后一条用例），会让本文件全部断言失真。 */
function book(titleWrap, tail) {
  const out = []; // 刻意不放书名行：第一个切分点之前的内容会变成「引子」章，与本文件断言无关
  for (let i = 1; i <= N; i++) {
    out.push(titleWrap(i), '');
    out.push(`这是第${i}章的第一段正文。`);
    out.push(`这是第${i}章的第二段正文。`);
    out.push('');
    out.push(i === N ? '（全文完）' : tail(i));
    out.push('');
  }
  return out.join('\n');
}

const arabicTitle = (i) => `## 第${i}章 标题${i}`;
const cnTail = (i) => `（第${i}章 完）`;

/** 标题里的章号（阿拉伯） */
const titleNo = (t) => {
  const m = /第(\d+)章/.exec(t || '');
  return m ? Number(m[1]) : null;
};

/** 断言：每章标题的章号 == 内容里出现的章号（无错位） */
function assertNoShift(chapters) {
  for (const c of chapters) {
    const t = titleNo(c.title);
    if (t == null) continue;
    const nums = [...c.content.matchAll(/第(\d+)章/g)].map((m) => Number(m[1]));
    assert.ok(nums.length > 0, `「${c.title}」正文里应出现章号`);
    assert.ok(
      nums.every((n) => n === t),
      `「${c.title}」的正文里出现了别的章号 ${JSON.stringify(nums)}（说明被并入了下一章）`
    );
  }
}

/* ── 1. 加粗标题（网页转 md 最常见的产物）：修复前整本 1 章 ── */
test('加粗标题 **第x章 xxx**：19 章全部识别，且无整章错位', () => {
  const r = splitChapters(book((i) => `**第${i}章 标题${i}**`, cnTail), { clean: false });
  assert.equal(r.detected, 'cn');
  assert.equal(r.chapters.length, N);
  r.chapters.forEach((c, i) => {
    assert.equal(c.title, `第${i + 1}章 标题${i + 1}`, '标题必须完整（副标题不能被 ** 污染）');
  });
  assertNoShift(r.chapters);
});

/* ── 2. 修复前的真实症状：标题加粗 + 章末「第x章 完」（无括号） ──
 * 旧行为：切分点全部落在章末行上 → 恰好 19 章，但标题变成「第x章 完」、正文是第 x+1 章 */
test('加粗标题 + 无括号章末：不得退化成「标题第x章 完 / 正文第x+1章」', () => {
  const r = splitChapters(book((i) => `**第${i}章 标题${i}**`, (i) => `第${i}章 完`), { clean: false });
  assert.equal(r.chapters.length, N);
  assert.equal(r.chapters[0].title, '第1章 标题1');
  assert.match(r.chapters[0].content, /^这是第1章的第一段正文/, '第一章正文必须是第一章自己的');
  assertNoShift(r.chapters);
});

/* ── 3. HTML 包裹（网页复制粘贴常见） ── */
test('HTML 包裹 <div align="center">第x章 xxx</div>：能被识别', () => {
  const r = splitChapters(book((i) => `<div align="center">第${i}章 标题${i}</div>`, cnTail), { clean: false });
  assert.equal(r.chapters.length, N);
  r.chapters.forEach((c, i) => assert.equal(c.title, `第${i + 1}章 标题${i + 1}`));
  assertNoShift(r.chapters);
});

/* ── 4. 引用块内的标题 ── */
test('引用块 > ## 第x章 xxx：能被识别', () => {
  const r = splitChapters(book((i) => `> ## 第${i}章 标题${i}`, cnTail), { clean: false });
  assert.equal(r.chapters.length, N);
  r.chapters.forEach((c, i) => assert.equal(c.title, `第${i + 1}章 标题${i + 1}`));
});

/* ── 5. 回归：原本就正确的写法，结果必须一模一样 ── */
test('回归：## 标题的正常书，分章结果不受本次改动影响', () => {
  const r = splitChapters(book(arabicTitle, cnTail), { clean: false });
  assert.equal(r.chapters.length, N);
  r.chapters.forEach((c, i) => {
    assert.equal(c.title, `第${i + 1}章 标题${i + 1}`);
    assert.match(c.content, new RegExp(`^这是第${i + 1}章的第一段正文`));
  });
});

/* ── 6. 刻意不支持的写法：列表项 ──
 * `- 第3章提到的线索` 是**正文列表**而不是章节标题，放开会把正文切成碎片。
 * 这条用例钉住这个取舍，防止后来者「顺手把列表符也加进去」。 */
test('列表项 - 第x章 … 不得被当成章节标题（正文列表不能被切碎）', () => {
  const text = [
    '## 第1章 标题1',
    '',
    '作者整理了三处伏笔：',
    '- 第2章 提到的钥匙',
    '- 第3章 提到的信',
    '- 第4章 提到的船',
    '',
    '## 第2章 标题2',
    '',
    '第二章正文。',
  ].join('\n');
  const r = splitChapters(text, { clean: false });
  assert.equal(r.chapters.length, 2, '只应切出 2 章，正文里的列表项不得成为切分点');
  assert.match(r.chapters[0].content, /- 第4章 提到的船/);
});

/* ── 7. 正文中间的加粗不得影响分章 ── */
test('正文中间的 **加粗** 不影响切分与内容', () => {
  const text = [
    '## 第1章 标题1',
    '',
    '这里有 **重要的** 一句话。',
    '还有 **另一处加粗**。',
    '',
    '## 第2章 标题2',
    '',
    '第二章正文。',
  ].join('\n');
  const r = splitChapters(text, { clean: false });
  assert.equal(r.chapters.length, 2);
  assert.match(r.chapters[0].content, /\*\*重要的\*\*/, '正文里的加粗必须原样保留');
});

/* ── 8. 行数/偏移不变：probe 是等长副本，切片必须来自原文 ── */
test('probe 等长：加粗标题的正文不得丢失原文中的 ** 之外的字符', () => {
  const r = splitChapters(book((i) => `**第${i}章 标题${i}**`, cnTail), { clean: false });
  // 第 1 章正文应恰好是两段原文（章末行「（第1章 完）」属于第 1 章，也被保留）
  assert.equal(r.chapters[0].content, '这是第1章的第一段正文。\n这是第1章的第二段正文。\n\n（第1章 完）');
});

/* ── 9. 章数守恒是障眼法（2026-11-02 用户第二次实报）──
 * 症状：19 章的 md 上传后**仍是 19 章**，但「15 章跑到 14 章里」「第14章标题准确、结尾却是
 * （第15章 完）」。
 *
 * 成因：开头有书名/作者/简介 → 多出一个「引子」章(+1)；某一章标题被包裹而没被识别 → 该章
 * 整章并被进上一章(-1)。两个误差抵消，章数看起来没变，错位却真实存在。
 * 因此**不能只用章数判断分章正确** —— 本用例同时断言「第15章存在」与「无章号错位」。 */
test('抬头 + 单章标题被包裹：章数守恒是障眼法，修复后应为 20 章（引子 + 19）', () => {
  const lines = ['# 某小说', '', '作者：某作者', '', '简介：一段简介。', ''];
  for (let i = 1; i <= N; i++) {
    lines.push(i === 15 ? `**第${i}章 标题${i}**` : `第${i}章 标题${i}`, '');
    lines.push(`这是第${i}章的第一段正文。`, `这是第${i}章的第二段正文。`, '');
    lines.push(i === N ? '（全文完）' : `（第${i}章 完）`, '');
  }
  const r = splitChapters(lines.join('\n'), { clean: false });
  assert.equal(r.chapters.length, N + 1, '引子 + 19 章正文（旧版会得到 19：引子 + 18）');
  assert.equal(r.chapters[0].title, '引子');
  assert.equal(r.chapters[15].title, '第15章 标题15', '第15章必须存在（旧版整章被并进第14章）');
  assertNoShift(r.chapters);
});
