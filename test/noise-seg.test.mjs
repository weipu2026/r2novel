/* noise-seg.test.mjs — Discuz 水印「可读性判据」（2026-12-03）
 *
 * 背景：第七次实报 `[]& e, Q; \! e$ @5 ^6 |7 I) m; K` —— 首 token `[]&` 是 3 字符，
 * 而 v5 入口正则把 token 长度写死 ≤2，整行从第一个字符就失配。同一批还暴露出
 * 旧实现只认「整行 / 段尾」两个位置：水印在段首、句中、或前面是字母时全部绕过。
 *
 * 新判据与形状无关：自然文本必有像样的字母串（He / https / iPhone），乱码每 1~2 个
 * 字符就换一次类别。只量「最长连续字母串」与「类别切换率」，并按中文岛切段做到位置无关。
 *
 * 本文件锁三件事：
 *   ① 七次实报 + 7 种形状变体全部清除（含 3 字符 token、无空格长串、段首/句中）
 *   ② 17 个对照组一个字都不能少（英文句、拼音、URL、算式、命令行、化学式、自然列表）
 *   ③ 对话收尾标点（。" / ?"）不得跟着水印一起被吃掉
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, splitChapters } from '../public/js/cleaner.js';

test('水印：用户第七次实报（首 token 3 字符）整行删除', () => {
  const line = '[]& e, Q; \\! e$ @5 ^6 |7 I) m; K';
  assert.equal(cleanText(line, {}), '', '首 token `[]&` 有 3 字符，必须仍能整行删除');
});

test('水印：实报样本的上下文两行——水印删掉，正文一句不少', () => {
  const src = [
    '能空降到羽天做一个部门的经理的人，背景肯定不差了，所以相貌应该比很多人好看了',
    '[]& e, Q; \\! e$ @5 ^6 |7 I) m; K',
    '苏芷走回来，清了清嗓子。',
  ].join('\n');
  assert.equal(cleanText(src, {}),
    '能空降到羽天做一个部门的经理的人，背景肯定不差了，所以相貌应该比很多人好看了\n苏芷走回来，清了清嗓子。');
});

test('水印：3 字符 token / 无空格长串 / 3 空格分隔 全部清除', () => {
  for (const c of [
    'x7K m2Q p|9 R4t &z8', // 每个 token 3 字符：旧入口正则 `{1,2}` 整行失配
    'L8k B0m N|1 R8c C$f F8r',
    '8 U.   x;   l%   [0   S,   e%', // 分隔符 3 空格
    'aB3xkQ9mPzL7', // 无空格整串：旧判据要求「空格分隔的 token」，连入口都进不去
  ]) assert.equal(cleanText(c, {}), '', '必须整行删除：' + c);
});

test('水印：位置无关——段首 / 句中 / 锚是字母 都要清，且不动两侧正文', () => {
  // 旧实现只有「整行」与「段尾（锚为中文/标点）」两个特例，这三种全部漏
  assert.equal(cleanText('8 U. x; l% [0 S, e% I2 p 那个项目就结束了。', {}), '那个项目就结束了。');
  assert.equal(cleanText('他说完就走了。8 U. x; l% [0 S, e% I2 p 我也没再问。', {}),
    '他说完就走了。我也没再问。');
  // 锚是字母（不是中文/标点）：旧 DZ_TRAIL_RE 锚不上，整段残留
  assert.equal(cleanText('那个项目abc 8 U. x; l% [0 S, e%', {}), '那个项目');
  assert.equal(cleanText('……透进来。 L8k B0m N|1 R8c C$f F8r', {}), '……透进来。');
});

test('水印：对话收尾标点不得跟着水印一起删', () => {
  // 锚是句号，引号被并进噪声段首 token
  assert.equal(cleanText('"周四张局长就同意了那个项目。"1 S- W) T6 O* V: c9 w', {}),
    '"周四张局长就同意了那个项目。"');
  // 问号 + 引号都在噪声段里（锚是「说」）
  assert.equal(cleanText('我皱起眉头。"她母亲怎么说?"3 a$ X6 h8 O8 z8 o', {}),
    '我皱起眉头。"她母亲怎么说?"');
});

/* 误伤清单（用户 2026-12-03 明确「误伤可以接受」，但下面这些**必须**留）：
 * 判据靠长度下界 10 与「有词形」两条把短串、单词、网址全部挡在外面。 */
test('护栏：17 个对照组一个字都不能少', () => {
  const keep = [
    'He said: "That is fine."', // 有词形（said / fine）
    'wo xiang ni le', // 拼音：连续字母串 11
    '他打开了iPhone，屏幕亮了。', // 中英混排的单个人名/品牌
    '详见 https://example.com/a?v=1 这个页面。', // 正文里的网址
    '1 + 2 = 3', 'ls -l -a -h', 'N2 O2 H2 O', // 长度不足 10
    'A1 B2 C3 D4', 'a1 b2 c3 d4', // 8 字符，同质 token
    '1 2 3 4 5 6 7', 'a b c d e f g', // 7 字符，同质 token
    'hi 2 ok !', 'A, B; C: D. E', // 词形 + 常规标点
    'I, II, III, IV, V', // 切换率 0.73 但只有一种标点 → 同质列表，不算乱码
    'a, b, c, d', '1. 2. 3. 4.', '$1 $2 $3 $4',
  ];
  for (const s of keep) assert.equal(cleanText(s, {}), s, '误删了正文：' + s);
});

test('水印：清洗不得影响分章（噪声行被删后章数与标题不变）', () => {
  const raw = [
    '## 第一章 开端',
    '他推开门。',
    '8 U. x; l% [0 S, e% I2 p',
    '屋子里很暗。',
    '## 第二章 相遇',
    '[]& e, Q; \\! e$ @5 ^6 |7 I) m; K',
    '她抬起头。',
  ].join('\n');
  const { chapters } = splitChapters(raw, { clean: true });
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].title, '第一章 开端');
  assert.equal(chapters[1].title, '第二章 相遇');
  assert.ok(!chapters[0].content.includes('U. x'));
  assert.ok(!chapters[1].content.includes('[]&'));
  assert.ok(chapters[0].content.includes('屋子里很暗。'));
  assert.ok(chapters[1].content.includes('她抬起头。'));
});

test('水印：stripSite 关闭时噪声行保留（开关语义不变）', () => {
  assert.ok(cleanText('8 U. x; l% [0 S, e% I2 p', { stripSite: false }).includes('U. x'));
});

test('水印：逐字节等长的中文正文不被改动（判据只在 ASCII 段上生效）', () => {
  const s = '她说话很轻，像怕惊动了什么似的。空气里有一股旧木头和灰尘混在一起的味道。';
  assert.equal(cleanText(s, {}), s);
});
