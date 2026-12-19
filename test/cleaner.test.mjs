/* cleaner.test.mjs — 清洗引擎单测（编码探测 / 清理规则 / 智能分章） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectEncoding,
  decodeWith,
  cleanText,
  countWords,
  splitChapters,
  processBook,
  fitChapters,
} from '../public/js/cleaner.js';

/* GB18030 环境能力检测（非 full-icu 的 Node 会抛） */
function canDecode(label) {
  try {
    new TextDecoder(label, { fatal: true });
    return true;
  } catch {
    return false;
  }
}

const GBK = canDecode('gb18030');
const BIG5 = canDecode('big5');

test('编码：UTF-8 文本直接判 utf-8', () => {
  const bytes = new TextEncoder().encode('第一章 测试小说内容\n第二段。');
  const r = detectEncoding(bytes);
  assert.equal(r.encoding, 'utf-8');
  assert.ok(r.text.includes('测试小说'));
});

test('编码：纯 ASCII 判 utf-8', () => {
  const r = detectEncoding(new TextEncoder().encode('hello 123, nothing else'));
  assert.equal(r.encoding, 'utf-8');
});

test('编码：GB18030 字节样本判定（UTF-8 整段必然失败）', { skip: !GBK }, () => {
  // “第一章测试”的 GBK 字节（含 0xB2E2，非法 UTF-8 序列，保证 utf-8 fatal 必失败）
  const bytes = new Uint8Array([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0xb2, 0xe2, 0xca, 0xd4]);
  const r = detectEncoding(bytes);
  assert.equal(r.encoding, 'gb18030');
  assert.equal(r.text, '第一章测试');
  // 手动重解保持一致
  assert.equal(decodeWith(bytes, 'gb18030'), '第一章测试');
});

test('编码：Big5 样本（“一” A440）', { skip: !BIG5 }, () => {
  const r = detectEncoding(new Uint8Array([0xa4, 0x40]));
  assert.equal(r.text, '一');
  assert.notEqual(r.encoding, 'utf-8');
});

test('编码：UTF-8 BOM 去除', () => {
  const body = new TextEncoder().encode('正文A');
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...body]);
  const r = detectEncoding(bytes);
  assert.equal(r.encoding, 'utf-8');
  assert.equal(r.text, '正文A');
});

/* ---- 清理规则 ---- */

test('清理：去 [x] 脚注 + 合空行', () => {
  const out = cleanText('[12]你好【3】世界\n\n\n\n第二段来了。', { stripRefMarks: true, stripMarkdown: true, cleanGarbled: true, collapseBlank: true, indent: false });
  assert.equal(out, '你好世界\n第二段来了。');
});

test('清理：段首缩进', () => {
  const out = cleanText('一段。\n二段。', { collapseBlank: true, indent: true });
  assert.ok(out.startsWith('\u3000\u3000一段。'));
});

test('清理：合并断行（行尾无句读拼接）', () => {
  const out = cleanText('他走进房间然后\n坐下说话。', { collapseBlank: true, joinSoft: true });
  assert.ok(out.includes('他走进房间然后坐下说话。'));
  assert.ok(!out.includes('\n'));
});

test('清理：引号统一', () => {
  const out = cleanText('他说「今天好冷」然后走了。', { unifyQuotes: true });
  assert.equal(out, '他说“今天好冷”然后走了。');
});

test('清理：站点残留行删除（URL 行 / 书站广告括注）', () => {
  const out = cleanText('第一行。\nhttps://www.xx.com 阅读更多\n（本书由笔趣阁提供下载）\n继续。', { stripSite: true, collapseBlank: true });
  assert.ok(!out.includes('https'));
  assert.ok(!out.includes('笔趣阁'));
  assert.ok(out.includes('第一行'));
  assert.ok(out.includes('继续'));
});

test('清理：Discuz 论坛水印独立行删除', () => {
  const src = [
    '"苏芷,汇报一下这周的事。"我说,坐起身靠在床头。',
    '8 U. x; l% [0 S, e% I2 p',
    '',
    '苏芷走回来,清了清嗓子。',
    ': f# ?& y+ z: }& N2 [, J0 D- s',
    '( j2 c& E/ y: _  Z$ M; K$ R',
  ].join('\n');
  const out = cleanText(src, { collapseBlank: true });
  assert.ok(!out.includes('U. x'), '独立水印行应整行删除');
  assert.ok(!out.includes('Z$ M'), '含双空格变体的水印行也应删除');
  assert.ok(out.includes('汇报一下这周的事'));
  assert.ok(out.includes('苏芷走回来'));
});

test('清理：Discuz 水印段尾粘连剥离（保留正文与收尾引号）', () => {
  const out = cleanText('"周四,张局长凌晨四点十七分接到电话,第二天就同意了那个项目。"1 S- W) T6 O* V: c9 w', { collapseBlank: true });
  assert.ok(!out.includes('T6 O*'), '粘连水印应剥离');
  assert.ok(out.includes('那个项目。"'), '对话收尾引号必须保留');
});

test('清理：Discuz「本帖最后由…编辑」行删除', () => {
  const out = cleanText('正文。\n本帖最后由 某某 于 2020-1-1 12:00 编辑\n下一段。', { collapseBlank: true });
  assert.ok(!out.includes('本帖最后由'));
  assert.ok(out.includes('正文。') && out.includes('下一段。'));
});

test('清理：Discuz 水印判据不误删英文短句与无标点串', () => {
  const out = cleanText('She said: to be or not to be.\nHe is ok.\n1 2 3 4', { collapseBlank: true });
  assert.ok(out.includes('to be or not to be'), '纯字母短句（无标点 token）保留');
  assert.ok(out.includes('He is ok.'), '3 字符 token 不满足 ≤2 判据');
  assert.ok(out.includes('1 2 3 4'), '无标点数字串保留');
});

/* 2026-12-02 复审 P2-1：旧判据「≥2 个 token 带标点」把**标点密集但语义完整**的短 ASCII
 * 行也判成水印 —— 独立行整行删除、段尾粘连截断，而清洗结果直接入库，误删不可恢复。
 * 判据改为「混合 token（1 字母数字 + 1 标点）≥4 且标点种类 ≥3」。 */
test('清理：Discuz 判据不误删算式与命令行（标点密集 ≠ 水印）', () => {
  const math = cleanText('他低头算了一下：\n1 + 2 = 3\n然后写下了答案。', { collapseBlank: true });
  assert.ok(math.includes('1 + 2 = 3'), '独立数学式被整行删掉（+ 与 = 正好凑够旧判据的 2 个带标点 token）');
  assert.ok(math.includes('然后写下了答案'));

  assert.equal(cleanText('命令 ls -l -a -h', { collapseBlank: true }), '命令 ls -l -a -h',
    '段尾命令行被当成水印剥掉（-l/-a/-h 三个带标点 token）');

  assert.equal(cleanText('a, b, c, d', { collapseBlank: true }), 'a, b, c, d', '单字母逗号列表');

  // 标点种类只有一种：混合 token 再多也不算水印（真水印的标点是随机散布的）
  assert.equal(cleanText('1. 2. 3. 4.', {}), '1. 2. 3. 4.', '同质标点（只有 .）不满足种类 ≥3');
});

test('清理：Discuz 三条真实水印仍整行删除（收紧判据不得放过）', () => {
  const cases = [
    '8 U. x; l% [0 S, e% I2 p',
    ': f# ?& y+ z: }& N2 [, J0 D- s',
    '( j2 c& E/ y: _  Z$ M; K$ R',
  ];
  for (const c of cases) assert.equal(cleanText(c, {}), '', '真水印必须整行删除：' + c);
});

/* 2026-12-02 二次实报：新一批水印以「字母+数字」token（L8/B0/R8）为主，
 * 上一轮「1 字母数字 + 1 标点」的混合 token 判据漏掉全部 7 段。改用 token 形态
 * 多样性（字母 A / 数字 9 / 标点 P，≥4 类）+ 标点种类 ≥2。 */
test('清理：二次实报 7 段 Discuz 水印全部清除（含字母+数字 token）', () => {
  const runs = [
    'L8 B0 N |1 R8 C$ F8 r',
    `/ x' f5 G2 G" e% I6 @# w`,
    `( P9 D' k; \\" F! r`,
    `$ | t9 K; b" B3 ?+ n`,
    `) h# r D) n9 R3 _6 p`,
    '3 p% }& w4 o! @',
    'c8 [0 v, } ~',
  ];
  for (const c of runs) assert.equal(cleanText(c, {}), '', '整行水印必须删除：' + c);
});

/* 2026-12-02 三次实报：无标点 / 单标点变体。二次判据「形态 ≥4 + 标点 ≥2」分别
 * 卡在两处：`D2 k2 E3 9 D` 形态只有 3 类且无标点；`3 a$ X6...` 只有 $ 一种标点。
 * 三次判据：形态 ≥3 + 含「字母+数字」token（9A）+ token ≥5。 */
test('清理：三次实报 3 段 Discuz 水印清除（无标点/单标点变体）', () => {
  for (const c of ['D2 k2 E3 9 D', '0 b5 ^1 y4 a6 f7 R']) {
    assert.equal(cleanText(c, {}), '', '整行水印必须删除：' + c);
  }
  assert.equal(cleanText('我皱起眉头。"她母亲怎么说?"3 a$ X6 h8 O8 z8 o', {}),
    '我皱起眉头。"她母亲怎么说?"', '段尾粘连必须剥干净，正文与引号保留');
});

test('清理：形态判据不得误删口语短句与化学式', () => {
  for (const s of ['hi 2 ok !', 'N2 O2 H2 O', 'A1 B2 C3 D4', 'a1 b2 c3 d4']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
});

test('清理：水印自带 ASCII 引号时不得只剥半截（整行水印优先于段尾剥离）', () => {
  // 旧实现里 DZ_TRAIL_RE 把 x' 的引号当正文收尾锚，只剥后半截，残留 "/ x'"
  assert.equal(cleanText(`/ x' f5 G2 G" e% I6 @# w`, {}), '', '整行水印被段尾锚截断');
  // 真·段尾粘连仍要剥干净且不伤正文（锚是中文句号）
  assert.equal(cleanText('房间很暗,透进来。 L8 B0 N |1 R8 C$ F8 r', {}), '房间很暗,透进来。');
});

/* 2026-12-02 四次实报：这批水印是「字母+标点」对（~. H) K. S+ / S. p% K-），
 * 一个「字母+数字」对都没有 —— 三次判据的 alnumPair 硬门槛把整批 6 段全放过了。
 * 四次判据改成三个下界：token≥5（够长）、形态≥3（够乱）、双字符 token≥3（够成对），
 * 不再要求水印「必须含某种字符组合」。 */
test('清理：四次实报 6 段 Discuz 水印全部清除（字母+标点对变体）', () => {
  const runs = ['! ~. H) K. S+ x Y', '% S. p% [2 K- a', '1 b$ \\% }7 v+ a C% h',
    '4 {8 Q/ N; {1 V, E z'];
  for (const c of runs) assert.equal(cleanText(c, {}), '', '整行水印必须删除：' + c);
  // 段尾粘连：锚是中文句号，只剥水印、句号留下
  assert.equal(cleanText('示意她控制点。- Y, f H. L$ J/ K, R', {}), '示意她控制点。',
    '段尾「字母+标点」水印必须剥离');
});

test('清理：双字符 token 只有 2 个的水印也要清（成对下界取 2 的依据）', () => {
  // 真实水印单字符占 30%，5 token 时平均只有 3.5 个双字符 —— 下界取 3 会漏约 5%，
  // 三条都是 pairs=2 的典型（≥3 时全部漏掉），取自按真实分布重采样的漏例
  for (const c of ['RL K 97 > K', '4 & H( Iv 9', 'Yf o E u :!']) {
    assert.equal(cleanText(c, {}), '', 'pairs=2 的水印必须删除：' + c);
  }
  // 下界仍然守住：pairs=1 的单字符堆叠不判为水印
  for (const s of ['5 x 0& B f', 'x 1 ab ! 2', '1 2 a + ?']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
});

test('清理：四次判据新增护栏 —— 单字符堆叠不算水印', () => {
  // 双字符 token < 3：`1 2 a + ?` 全是单字符，`x 1 ab ! 2` 只有 1 个双字符
  for (const s of ['1 2 a + ?', 'x 1 ab ! 2', '1 2 3 4 5 6 7', 'a b c d e f g']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
});

test('清理：形态判据不得误删同质 token 列表与算式', () => {
  for (const s of ['1 + 2 = 3', 'ls -l -a -h', 'a, b, c, d', '1. 2. 3. 4.',
    'A1 B2 C3 D4', '$1 $2 $3 $4', 'a1 b2 c3 d4', 'x 1 ab !']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
});

test('清理：stripSite 关闭时 Discuz 水印保留', () => {
  const out = cleanText('8 U. x; l% [0 S, e% I2 p', { stripSite: false });
  assert.ok(out.includes('U. x'));
});

/* 2026-12-02 五次实报：网页复制的水印分隔符不是 ASCII 空格，而是 NBSP(U+00A0) ——
 * 显示上与空格完全一样，但 DZ_RUN_RE 的 ` {1,2}` 只认 0x20，判据整批落空；
 * 更糟的是 cleanGarbled 的 KEEP_RE 白名单不含 U+00A0，会把它当乱码**删掉**，
 * token 粘连成 `7Y$b!I,]"?/l` 这种无分隔长串 —— 之后任何「空格分隔 token」判据都失效，
 * 用户看到的就是「清洗过了还是一坨乱码」。修法：在 cleanGarbled 之前把 NBSP 归一成空格。 */
test('清理：五次实报 3 段 Discuz 水印（含 NBSP 分隔）全部清除', () => {
  const runs = ['7 Y$ b! I, ]" ?/ l', '$ z) o# }% F) ?# Y! g', ') @2 |$ _ a, v'];
  for (const c of runs) assert.equal(cleanText(c, {}), '', '整行水印必须删除：' + c);
  // 同一批水印换成 NBSP 分隔时必须与 ASCII 空格同效（五次实报的真实形态）
  for (const c of runs) {
    const nbsp = c.replace(/ /g, '\u00A0');
    assert.equal(cleanText(nbsp, {}), '', 'NBSP 分隔的水印必须同样删除：' + JSON.stringify(nbsp));
  }
  // 段尾粘连：两种分隔符都不得残留
  const anchor = '他捏了捏手里的讲稿，轻轻点点头。';
  for (const sp of [' ', '\u00A0']) {
    const s = anchor + runs[1].replace(/ /g, sp);
    assert.equal(cleanText(s, {}), anchor,
      '段尾水印必须剥离（分隔=' + JSON.stringify(sp) + '）');
  }
});

test('清理：NBSP 归一为空格，不得把两侧词粘成一个', () => {
  // 旧行为：KEEP_RE 把 NBSP 当乱码删掉 → "100 km" 变 "100km"，"第 1 章" 变 "第1章"
  assert.equal(cleanText('跑完 100\u00A0km 就休息', {}), '跑完 100 km 就休息');
  assert.equal(cleanText('第\u00A01\u00A0章', {}), '第 1 章');
  assert.equal(cleanText('他说\u00A0这句话很重要，别忘记。', {}), '他说 这句话很重要，别忘记。');
  // NBSP 不得让正文变成水印候选（含空格的正常英文句保持不动）
  assert.equal(cleanText('Mr.\u00A0Smith said hello.', {}), 'Mr. Smith said hello.');
});

/* 2026-12-02 六次实报：两条都卡在 v5 的两个下界缝里 ——
 *   `; z2 M`                    只有 3 个 token，连 DZ_RUN_RE（要求 ≥4）都进不去；
 *   `M% s; D7 p& S5 w9 s' r3`   8 个 token 全是 2 字符对，形态只有 AP/9A 两类（< 3）。
 * 判据加两支「或」补充，**主判据一个字没动**：
 *   ② 形态恰 2 类 + 标点种类 ≥2 + 有字母数字同 token
 *   ③ 3~4 token 极短行 + 纯标点 token + 字母数字同 token
 * 两支都要求「字母数字同 token」：它曾作主判据（v4 的 alnumPair）而漏掉整批「字母+标点」型水印，
 * 所以只允许出现在补充支里，主判据永不依赖它。 */
test('清理：六次实报 Discuz 水印（形态 2 类 / 极短行）全部清除', () => {
  for (const c of ['; z2 M', "M% s; D7 p& S5 w9 s' r3"]) {
    assert.equal(cleanText(c, {}), '', '整行水印必须删除：' + c);
  }
  // 段尾粘连：含 3 token 的极短行也要能剥离
  assert.equal(cleanText('他笑了笑。; z2 M', {}), '他笑了笑。');
  assert.equal(cleanText("他笑了笑。M% s; D7 p& S5 w9 s' r3", {}), '他笑了笑。');
});

/* 2026-12-02 七次实报：`F+ i- I% X# c` —— 5 个 token 全是「字母+符号」，整行没有一个数字。
 * 上一轮支② 要求「字母数字同 token」（v4 的 alnumPair 老毛病），这里 alnum = 0 → 漏清。
 * 除支② 外再加 ②b：形态恰 2 类 + 标点分散 + 字母 token ≥3 +（大小写混排 或 非常规标点）。
 * ⚠️ `A, B; C: D. E` 与这条水印的 token 数 / 双字符数 / 形态类别 / 标点种类**完全相同**，
 * 判据层面分不开；靠「全大写或全小写 + 只有 , ; : . 这类常规标点」这个正交信号挡住。 */
test('清理：七次实报 Discuz 水印清除（全字母+符号，无数字）', () => {
  assert.equal(cleanText('F+ i- I% X# c', {}), '', '整行水印必须删除');
  // 用户原文：两段正文一句都不能少
  const out = cleanText('皎月的微光蔓延到金黄色的挂钟旁，试图拨弄秒针。\nF+ i- I% X# c\n但是又出现了新的', {});
  assert.equal(out, '皎月的微光蔓延到金黄色的挂钟旁，试图拨弄秒针。\n但是又出现了新的');
  // 段尾粘连（同一行）：锚字符是中文句号，只剥水印
  assert.equal(cleanText('月光落在挂钟旁。F+ i- I% X# c', {}), '月光落在挂钟旁。');
});

test('清理：七次判据护栏 —— 大小写一致且标点常规的字母列表不得误删', () => {
  // 与 `F+ i- I% X# c` 各项结构量完全相同，只有「大小写是否混排 + 标点是否常规」不同
  for (const c of ['A, B; C: D. E', 'a, b; c: d. e', 'A, B, C, D, E', 'A. B. C. D. E', 'I, II, III, IV, V']) {
    assert.equal(cleanText(c, {}), c, '自然字母列表被当水印删掉：' + c);
  }
  assert.equal(cleanText('1, 2; 3: 4. 5', {}), '1, 2; 3: 4. 5', '纯数字标点串不命中（字母 token 下界挡住）');
});

test('清理：六次补充判据不得误删形态 2 类的自然列表', () => {
  // 标点高度同质 → 不命中（②要求标点种类 ≥2）
  for (const s of ['A. 1 B. 2 C. 3', 'a, b, c, d', 'ls -l -a -h', 'a1 b2 c3 d4', '1. 2. 3. 4.']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
  // 算式有 2 种标点，但双字符 token = 0 → 被 ③ 挡住
  assert.equal(cleanText('1 + 2 = 3', {}), '1 + 2 = 3');
  // 标点分散 + 双字符 token 都有，但没有「字母数字同 token」→ 不命中
  assert.equal(cleanText('1, 2; 3: 4. 5', {}), '1, 2; 3: 4. 5');
  // 极短行：缺「纯标点 token」或缺「字母数字 token」都不判水印
  for (const s of ['a b c', '1 2 3', 'a, b, c', '( a. )', 'hi 2 ok !']) {
    assert.equal(cleanText(s, {}), s, '护栏：' + s);
  }
});

test('清理：数字小标题「1. xxx」保留（不被当 Markdown 有序列表删除）', () => {
  const out = cleanText('1. 初见\n他推开门。\n2. 重逢\n她笑了。', { stripMarkdown: true });
  assert.ok(out.includes('1. 初见'), '编号 1. 应保留');
  assert.ok(out.includes('2. 重逢'), '编号 2. 应保留');
  assert.ok(out.includes('他推开门。'));
});

test('清理：其余 Markdown 规则不受影响（#/列表符/加粗/斜体）', () => {
  const out = cleanText('# 标题行\n- 项目甲\n*项目乙*\n**加粗正文**', { stripMarkdown: true });
  assert.ok(!out.includes('#'), '# 标题符应删');
  assert.ok(!out.includes('- 项目甲'), '- 列表符应删');
  assert.ok(!out.includes('*'), '星号应删');
  assert.ok(out.includes('标题行'));
  assert.ok(out.includes('项目甲'));
  assert.ok(out.includes('项目乙'));
  assert.ok(out.includes('加粗正文'));
});

/* ---- 智能分章 ---- */

test('分章：自动检测 + 标题同行保留 + 引子归章', () => {
  const text = '引子段落……\n第一章 相遇\n他醒了。\n第二章 离别\n她走了。';
  const r = splitChapters(text, { fallbackTitle: '无名书' });
  assert.equal(r.detected, 'cn');
  assert.equal(r.chapters.length, 3);
  assert.equal(r.chapters[0].title, '引子');
  assert.equal(r.chapters[1].title, '第一章 相遇');
  assert.ok(r.chapters[1].content.includes('他醒了'));
  assert.equal(r.chapters[2].title, '第二章 离别');
});

test('分章：冒号分隔的标题不被吞（第一章：新的开始）', () => {
  const text = '第一章：新的开始\n正文甲。\n第二章：风暴来临\n正文乙。';
  const r = splitChapters(text, {});
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, '第一章：新的开始');
  assert.equal(r.chapters[1].title, '第二章：风暴来临');
});

test('分章：冒号标题含逗号/句号/长标题仍完整保留（不降级成只剩「第一章」）', () => {
  const t1 = '第一章：初入江湖，偶遇高人指点迷津，从此踏上修仙之路';
  const t2 = '第二章：xxxx。';
  const t3 = '第三章：A、B、C、D、E、F、G、H、I、J';
  const text = `${t1}\n正文甲。\n${t2}\n正文乙。\n${t3}\n正文丙。`;
  const r = splitChapters(text, {});
  assert.deepEqual(r.chapters.map((c) => c.title), [t1, t2, t3]);
  assert.ok(r.chapters.every((c) => c.content.startsWith('正文')), '标题副文不应落进正文');
  assert.ok(!r.chapters[0].content.startsWith('：'), '正文不得残留裸冒号');
});

test('分章：冒号后超长同行正文不被误吞为标题（反向对照）', () => {
  const inline = '长'.repeat(130);
  const text = `第一章：${inline}\n后续正文。\n第二章：短标题\n正文乙。`;
  const r = splitChapters(text, {});
  assert.equal(r.chapters[0].title, '第一章');
  assert.ok(r.chapters[0].content.startsWith(inline), '超长同行内容应归正文');
  assert.ok(!r.chapters[0].content.startsWith('：'), '正文不得残留裸冒号');
  assert.equal(r.chapters[1].title, '第二章：短标题');
});

test('分章：顿号/间隔号分隔的标题不额外插空格（第一章、起点 / 第一章·起点）', () => {
  const text = '第一章、起点\n正文甲。\n第二章·终点\n正文乙。';
  const r = splitChapters(text, {});
  assert.deepEqual(r.chapters.map((c) => c.title), ['第一章、起点', '第二章·终点']);
});

test('分章：章标后接引号/书名号/括号的标题仍识别（第一章「开端」等）', () => {
  const t1 = '第一章「开端」\n正文甲。\n第二章「初入江湖，偶遇高人指点迷津，从此踏上修仙之路」\n正文乙。';
  const r1 = splitChapters(t1, {});
  assert.equal(r1.detected, 'cn');
  assert.deepEqual(r1.chapters.map((c) => c.title), [
    '第一章「开端」',
    '第二章「初入江湖，偶遇高人指点迷津，从此踏上修仙之路」',
  ]);
  for (const [a, b] of [['（开端）', '（风暴）'], ['《开端》', '《风暴》'], ['“开端”', '“风暴”']]) {
    const r = splitChapters(`第一章${a}\n正文。\n第二章${b}\n正文。`, {});
    assert.equal(r.detected, 'cn');
    assert.deepEqual(r.chapters.map((c) => c.title), [`第一章${a}`, `第二章${b}`]);
  }
});

test('分章：正文里「第一章是这么说的…」不被误判成章标行', () => {
  const text =
    '第一章 开端\n正文甲。\n第二章是这么说的，牛顿吃苹果\n正文乙。\n第三章 终局\n正文丙。';
  const r = splitChapters(text, {});
  assert.equal(r.detected, 'cn');
  assert.deepEqual(r.chapters.map((c) => c.title), ['第一章 开端', '第三章 终局']);
  assert.ok(r.chapters[0].content.includes('第二章是这么说的，牛顿吃苹果'), '句子应留在上一章正文里');
  assert.ok(r.chapters[0].content.includes('正文乙'));
});

test('分章：章标后无分隔符的散文式续写（「第二章说到…」）不当标题', () => {
  const t1 = '第一章 开端\n正文甲。\n第二章说到这件事，大家都沉默了。\n正文乙。\n第三章 终局\n正文丙。';
  const r1 = splitChapters(t1, {});
  assert.deepEqual(r1.chapters.map((c) => c.title), ['第一章 开端', '第三章 终局']);
  assert.ok(r1.chapters[0].content.includes('第二章说到这件事，大家都沉默了。'));
});

test('分章：无标题章不误抓正文首行', () => {
  const text = '\n第二章\n这里是正文第一句，继续说下去。\n第三章\n另一段正文。';
  const r = splitChapters(text, {});
  const ch2 = r.chapters.find((c) => c.title === '第二章');
  assert.ok(ch2, '应存在第二章');
  assert.ok(ch2.content.startsWith('这里是正文第一句'));
});

test('分章：Markdown 标题 # 第一章 兼容', () => {
  const text = '# 第一章 起点\n正文。\n# 第二章 途中\n正文2。';
  const r = splitChapters(text, {});
  assert.equal(r.detected, 'cn');
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, '第一章 起点');
});

test('分章：识别不出标记 → 整本一章取书名', () => {
  const text = '没有分章标记的纯文本。\n整本就一段又一段。';
  const r = splitChapters(text, { fallbackTitle: '我的书' });
  assert.equal(r.detected, null);
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, '我的书');
});

test('分章：自定义正则（2 捕获组）', () => {
  const text = '=== 第一卷 山间 ===\n内容1。\n=== 第二卷 江湖 ===\n内容2。';
  const r = splitChapters(text, { pattern: 'custom', customSrc: '(?:^|\\n)\\s*(===?\\s*[^=\\n]+\\s*===?)\\s*(.*)' });
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, '=== 第一卷 山间 ===');
});

test('分章：连续章标行不互吞（空标题章后紧跟带标题章）', () => {
  // 旧正则标记后的 \s* 能跨行：第一章命中后把「第二章 开端」整行吞进标题、
  // 且 lastIndex 越过第二章标记行（2026-10-01 审计实锤）。首章无正文会被既有的
  // L1 空章过滤丢掉（目录页保护，设计如此），判据落在「标题不再互吞 + 正文归属正确」。
  const text = '第一章\n第二章 开端\n正文B内容。\n第三章 结局\n正文C内容。';
  const r = splitChapters(text, {});
  assert.equal(r.detected, 'cn');
  assert.equal(r.chapters.length, 2); // 第一章（空正文）按 L1 丢弃
  assert.equal(r.chapters[0].title, '第二章 开端', '第二章标记应仍是切分点、标题不被吞');
  assert.ok(r.chapters[0].content.includes('正文B'), '正文B 归属第二章');
  assert.equal(r.chapters[1].title, '第三章 结局');
  assert.ok(r.chapters[1].content.includes('正文C'));
});

test('分章：「第X回」的书 detected 应为 cn_hui 而非 cn', () => {
  const text = '第一回 出场\n正文甲。\n第二回 交锋\n正文乙。';
  const r = splitChapters(text, {});
  assert.equal(r.detected, 'cn_hui');
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, '第一回 出场');
});

test('分章：custom 非法正则 → 未识别兜底（整本一章 + detected null），不再静默回落 cn', () => {
  const text = '第一章 甲\n正文一。\n第二章 乙\n正文二。';
  const r = splitChapters(text, { pattern: 'custom', customSrc: '(第[章' });
  assert.equal(r.detected, null);
  assert.equal(r.chapters.length, 1);
});

test('分章：custom 空正则 → 未识别兜底（不再逐字符碎成海量章）', () => {
  const text = '第一章 甲\n正文一。\n第二章 乙\n正文二。';
  const r = splitChapters(text, { pattern: 'custom', customSrc: '' });
  assert.equal(r.detected, null);
  assert.equal(r.chapters.length, 1);
});

test('编码：无 BOM 的 UTF-16LE 可被启发式识别', () => {
  // Buffer 按小端 UTF-16 编码：'a' → 61 00，0x00 全在奇数位
  const bytes = new Uint8Array(Buffer.from('第一章 相遇\n他醒了。\n第二章 离别\n她走了。', 'utf16le'));
  const r = detectEncoding(bytes);
  assert.equal(r.encoding, 'utf-16le');
  assert.ok(r.text.includes('第一章'));
});

test('编码：无 BOM 的 UTF-16BE 同样可识别（闸门的正向对照：别把真 UTF-16 一起挡掉）', () => {
  const le = Buffer.from('第一章 相遇\n他醒了。\n第二章 离别\n她走了。', 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  const r = detectEncoding(new Uint8Array(be));
  assert.equal(r.encoding, 'utf-16be');
  assert.ok(r.text.includes('第一章'));
});

test('编码：纯 ASCII 不得被 UTF-16 兜底抢走（#146 P1-2 字节闸门）', () => {
  // 实测旧实现：纯 ASCII 按 UTF-16 配对解码会把两两 ASCII 拼成 CJK 假汉字（'a','b' → U+6261），
  // cjk 占比≈100 → 得分 91~100 且零替换符 → 旧门槛 score≥60 全数穿透 → 整本乱码入库。
  const cases = [
    'hello world, this is plain ascii text with punctuation.',
    'abcdefghijklmnopqrstuvwxyz0123456789 '.repeat(2000), // 约 76KB，贴近 96KB 样本口径
    'a'.repeat(100000), // 超样本长度：断言只在样本上判闸门也不会漏
  ];
  for (const text of cases) {
    const r = detectEncoding(new Uint8Array(Buffer.from(text, 'ascii')));
    assert.equal(r.encoding, 'utf-8', `纯 ASCII 必须判 utf-8（长度 ${text.length}）`);
    assert.equal(r.text, text, '正文必须原样，不能是假汉字');
    assert.equal(r.replaced, 0);
  }
});

test('编码：ASCII 里掺少量 UTF-8 中文，仍判 utf-8（闸门不误伤混合文本）', () => {
  const text = ('plain english line.\n'.repeat(200)) + '第一章 相遇\n他醒了。\n';
  const r = detectEncoding(new Uint8Array(Buffer.from(text, 'utf8')));
  assert.equal(r.encoding, 'utf-8');
  assert.ok(r.text.includes('第一章'));
});

/* 2 章 GBK 样本（码位手工核验）：'第一章 中文\n这是测试。\n第二章 小字\n这是测试。'
 *   第B5DA 一D2BB 章D5C2 空格20 中D6D0 文CEC4 \n0A
 *   这D5E2 是CAC7 测B2E2 试CAD4 。A1A3 \n0A
 *   第B5DA 二B6FE 章D5C2 空格20 小D0A1 字D7D6 \n0A
 *   这D5E2 是CAC7 测B2E2 试CAD4 。A1A3
 * 末章刻意带正文：只有标题行、正文为空的章会被 L1 丢弃，本样本断言的是分章本身。
 * 截断用例（M3）在同一份字节上砍末字节。 */
const GBK_TWO_CH = Uint8Array.from([
  0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a,
  0xd5, 0xe2, 0xca, 0xc7, 0xb2, 0xe2, 0xca, 0xd4, 0xa1, 0xa3, 0x0a,
  0xb5, 0xda, 0xb6, 0xfe, 0xd5, 0xc2, 0x20, 0xd0, 0xa1, 0xd7, 0xd6, 0x0a,
  0xd5, 0xe2, 0xca, 0xc7, 0xb2, 0xe2, 0xca, 0xd4, 0xa1, 0xa3,
]);

test('processBook：一次到位（bytes → 章节+字数）', { skip: !GBK }, () => {
  const r = processBook(GBK_TWO_CH, { fallbackTitle: '中文' });
  assert.equal(r.encoding, 'gb18030');
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].title, '第一章 中文');
  assert.equal(r.chapters[1].title, '第二章 小字');
  assert.ok(r.chapters[0].content.includes('这是测试'));
  assert.ok(r.chapters[1].content.includes('这是测试'));
  assert.ok(r.words > 0);
});

/* ---- #134 清洗组回归（M3 / M4 / M5 / L1 / L2 / L3） ---- */

test('编码：UTF-8 混一个非法字节不再整本归零（M3）', () => {
  const good = new TextEncoder().encode(
    '第一章 测试\n正文内容写得很长，汉字很多很多。\n第二章 继续\n这里还有更多汉字内容。'
  );
  const bytes = new Uint8Array(good.length + 1);
  bytes.set(good.subarray(0, 20), 0);
  bytes[20] = 0xff; // GB18030 的非法字节：三个 fatal 解码器会全部抛异常
  bytes.set(good.subarray(20), 21);
  const r = detectEncoding(bytes);
  assert.equal(r.encoding, 'utf-8');
  assert.ok(r.text.length > 0, 'fatal 全失败时不能返回空文本（旧实现返回 "" → 整本归零）');
  assert.equal(r.replaced, 1);
  // 手动切换编码是最后的自救手段，同样不能被 fatal 锁死
  for (const lab of ['utf-8', 'gb18030', 'big5']) {
    assert.ok(decodeWith(bytes, lab).length > 0, lab + ' 的宽容解码应有输出');
  }
  const pb = processBook(bytes, { fallbackTitle: 'X' });
  assert.equal(pb.chapters.length, 2);
  assert.ok(pb.words > 0);
});

test('编码：GBK 尾部截断（悬空多字节）仍能识别（M3）', { skip: !GBK }, () => {
  // 砍掉末字节 → 尾部悬空前导字节，三个 fatal 解码器会全抛（旧实现因此整本归零）
  const cut = GBK_TWO_CH.slice(0, GBK_TWO_CH.length - 1);
  const r = detectEncoding(cut);
  assert.equal(r.encoding, 'gb18030');
  assert.equal(r.replaced, 1);
  assert.ok(r.text.length > 0, 'fatal 全失败时不能返回空串');
  const pb = processBook(cut, { fallbackTitle: 'X' });
  assert.equal(pb.chapters.length, 2, '截断也不该退化成整本一章');
  assert.ok(pb.chapters[1].title.startsWith('第二章'));
  assert.ok(pb.chapters[0].content.includes('这是测试'));
});

test('分章：两位数章号必须识别（含 〇 / 全角数字）', () => {
  // 回归护栏：字符类曾漏掉 `+` 量词 → 章号只能吃一个字符，「第十一章」「第一〇章」全不识别，
  // 而单字符章号的用例照旧通过（所以这条用例专盯「多字符章号」这一维）。
  const cases = [
    '第十一章 起始\n正文甲。\n第十二章 终局\n正文乙。',
    '第一〇章 起始\n正文甲。\n第一一章 终局\n正文乙。',
    '第１章 起始\n正文甲。\n第２章 终局\n正文乙。',
    '第100章 起始\n正文甲。\n第101章 终局\n正文乙。',
  ];
  for (const t of cases) {
    const r = splitChapters(t, {});
    assert.equal(r.detected, 'cn', '未识别：' + t.slice(0, 5));
    assert.equal(r.chapters.length, 2, '章数不对：' + t.slice(0, 5));
  }
});

test('分章：标题带问号/叹号/省略号不被降级（M4）', () => {
  const text =
    '第一章 谁在那里？\n正文甲。\n' +
    '第二章 轰！天崩地裂\n正文乙。\n' +
    '第三章 魔宫建立，十二个时辰之后现身\n正文丙。';
  const r = splitChapters(text, {});
  assert.deepEqual(
    r.chapters.map((c) => c.title),
    ['第一章 谁在那里？', '第二章 轰！天崩地裂', '第三章 魔宫建立，十二个时辰之后现身']
  );
  assert.ok(r.chapters[0].content.startsWith('正文甲'), '副标题不该被复制进正文');
});

test('分章：紧贴正文的行仍判正文（M4 反向对照）', () => {
  const text = '第一章 他推开门，走了进去。\n后面还有正文。\n第二章 他醒了。\n正文。';
  const r = splitChapters(text, {});
  assert.deepEqual(r.chapters.map((c) => c.title), ['第一章', '第二章']);
  assert.ok(r.chapters[0].content.startsWith('他推开门'));
});

test('分章：Chapter / chapter / CHAPTER 都识别（M5）', () => {
  for (const head of ['Chapter', 'chapter', 'CHAPTER']) {
    const t = head + ' 1 A\nbody one.\n' + head + ' 2 B\nbody two.';
    const r = splitChapters(t, {});
    assert.equal(r.detected, 'en', head + ' 未识别');
    assert.equal(r.chapters.length, 2);
    assert.equal(r.chapters[0].title, head + ' 1 A');
  }
});

test('分章：纯目录页不再产出 N 个空正文章（L1）', () => {
  const toc = ['第一章 起始', '第二章 成长', '第三章 试炼', '第四章 转折', '第五章 终局'].join('\n');
  const r = splitChapters(toc, { fallbackTitle: '目录书' });
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, '目录书');
  assert.ok(r.chapters[0].content.includes('第一章 起始'));
  assert.ok(r.chapters.every((c) => c.content.trim()), '不该有空正文章');
});

test('分章：只有个别章无正文时，其余章照常（L1 反向对照）', () => {
  const text = '第一章 楔子\n第二章 起始\n正文甲。\n第三章 终局\n正文乙。';
  const r = splitChapters(text, {});
  assert.deepEqual(r.chapters.map((c) => c.title), ['第二章 起始', '第三章 终局']);
  assert.ok(r.chapters[0].content.startsWith('正文甲'));
});

test('清理：cleanGarbled 不再删假名/谚文/罗马数字（L2）', () => {
  const src = '第一章 你好\n「こんにちは」与「안녕하세요」以及 Ⅰ Ⅱ Ⅲ 结尾。';
  const out = cleanText(src, { cleanGarbled: true, stripSite: false });
  assert.ok(/[ぁ-んァ-ヴ]/.test(out), '假名（U+3040-30FF）应保留');
  assert.ok(/[가-힣]/.test(out), '谚文（U+AC00-D7AF）应保留');
  assert.ok(/[Ⅰ-Ⅿ]/.test(out), '罗马数字（U+2160-217F）应保留');
  assert.ok(out.includes('こんにちは'));
  assert.ok(out.includes('안녕하세요'));
});

test('清理：cleanGarbled 仍能清私用区与控制符（L2 反向对照）', () => {
  const out = cleanText('第一\uE000章\u0007正文\uF8FF。', { cleanGarbled: true, stripSite: false });
  assert.ok(!/[\uE000\uF8FF]/.test(out), '私用区仍应清除');
  assert.ok(!/\u0007/.test(out), '控制符仍应清除');
  assert.ok(out.includes('正文'));
});

test('countWords 不含空白', () => {
  assert.equal(countWords('你好 世界\n再来一段'), 8);
});

test('fitChapters：正常章节原样返回，无 extra', () => {
  const chapters = [{ title: '一', content: '短内容。' }, { title: '二', content: 'x'.repeat(1000) }];
  const r = fitChapters(chapters, 2000);
  assert.equal(r.extra, 0);
  assert.equal(r.chapters.length, 2);
  assert.equal(r.chapters[0].content, '短内容。');
});

test('fitChapters：超大章按 UTF-8 边界切块，不劈裂字符，标题追加序号', () => {
  // 单章 10000 个 emoji（每字符 4 字节 = 40000 字节），maxBytes 取 1000 → 切成多段
  const big = '😀'.repeat(10000);
  const r = fitChapters([{ title: '正文', content: big }], 1000);
  assert.ok(r.extra > 0, '应产生额外分段');
  assert.ok(r.chapters.length > 1);
  // 每段拼回 == 原文（字符完整无 replacement）
  const joined = r.chapters.map((c) => c.content).join('');
  assert.equal(joined, big, '切块拼接必须与原文逐字符一致');
  assert.ok(!joined.includes('\uFFFD'), '不得出现替换符（劈裂多字节）');
  // 标题带序号且序号连续
  assert.equal(r.chapters[0].title, '正文（1）');
  assert.equal(r.chapters[1].title, '正文（2）');
  // 每段 UTF-8 字节数不超过上限
  for (const c of r.chapters) assert.ok(new TextEncoder().encode(c.content).length <= 1000, '每段字节不得超限');
});

test('fitChapters：中英混排边界安全（切点落在多字节字符中间也能回退）', () => {
  // 3 字节汉字 + 1 字节 ASCII 混排，maxBytes 卡在字符中间位置
  const text = ('中a'.repeat(5000)); // 10000 字符 ×4 字节均分
  const r = fitChapters([{ title: '卷', content: text }], 999); // 奇数上限，必切在字符中间
  const joined = r.chapters.map((c) => c.content).join('');
  assert.equal(joined, text);
  assert.ok(!joined.includes('\uFFFD'));
  assert.ok(r.chapters.length > 1);
  for (const c of r.chapters) assert.ok(new TextEncoder().encode(c.content).length <= 999);
});

test('fitChapters：整本一章大书（无章兜底）自动分段后可正常入库', () => {
  // 模拟 100 万字无章散文：字符长度 200 万 > maxBytes/4 触发编码判断
  const text = '这是正文内容。'.repeat(120000); // 1800000 字节左右
  const r = fitChapters([{ title: '散文集', content: text }]);
  assert.ok(r.extra > 0);
  const joined = r.chapters.map((c) => c.content).join('');
  assert.equal(joined, text, '整本切块拼接应与原文一致');
  for (const c of r.chapters) assert.ok(new TextEncoder().encode(c.content).length <= 1900000, '每段 ≤1.9MB（默认上限）');
});

/* ---------------- 不分章（pattern:'none'）—— 2026-09-25 新增 ---------------- */

test('不分章：带章标记的文本也不切，整本一章', () => {
  const text = '第一章 起点\n正文甲。\n第二章 转折\n正文乙。';
  const r = splitChapters(text, { pattern: 'none', fallbackTitle: '我的书' });
  assert.equal(r.chapters.length, 1, '显式不分章必须整本一章（章标记留在正文里当普通文字）');
  assert.equal(r.chapters[0].title, '我的书');
  assert.ok(r.chapters[0].content.includes('第一章 起点'), '章标记不得被删');
  assert.ok(r.chapters[0].content.includes('正文乙。'));
  assert.equal(r.detected, 'none', 'detected=none 表示用户主动选择，区别于 null（未识别）');
});

test('不分章：无 fallbackTitle 且首行短 → 取首行当章名', () => {
  const text = '短标题\n正文内容。';
  const r = splitChapters(text, { pattern: 'none' });
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, '短标题');
});

test('不分章：clean 开着时正文仍套清洗（清洗与分章独立）', () => {
  const text = '第一章 X\n他说了[1]一句话。\n**重要**内容。';
  const r = splitChapters(text, { pattern: 'none', fallbackTitle: '书' });
  assert.equal(r.chapters.length, 1, '不得被 auto 分章（否则整章标记被当真切走）');
  const c = r.chapters[0].content;
  assert.ok(!c.includes('[1]'), '脚注仍按清洗选项删');
  assert.ok(!c.includes('**'), 'Markdown 仍按清洗选项删');
  assert.ok(c.includes('他说了一句话'));
  assert.ok(c.includes('第一章 X'), '章标记留在正文里');
});

test('不分章：clean 关掉时正文原样保留', () => {
  const text = '第一章 X\n他说了[1]一句话。';
  const r = splitChapters(text, { pattern: 'none', clean: false, fallbackTitle: '书' });
  assert.equal(r.chapters[0].content, text);
});

test('不分章：空文本 → 空章节（确认按钮禁用路径不变）', () => {
  const r = splitChapters('   \n  ', { pattern: 'none', fallbackTitle: '书' });
  assert.deepEqual(r.chapters, []);
});

test('processBook：pattern none 透传（上传页的实际入口）', () => {
  const bytes = new TextEncoder().encode('第一章 甲\n内容一。\n第二章 乙\n内容二。');
  const r = processBook(bytes, { fallbackTitle: '透传书', pattern: 'none' });
  assert.equal(r.chapters.length, 1);
  assert.equal(r.chapters[0].title, '透传书');
  assert.equal(r.detected, 'none');
});

/* 2026-12-02 复审 P3-1：三路候选曾各自整篇解码只为数 U+FFFD（24MB 实测 322ms / 798ms），
 * 而这些值没有任何消费方 —— 整篇计数改为只对胜者做一次。这条测试同时钉住行为与实现：
 * 少了实现护栏，下次「顺手补全 candidates」就会把四成耗时悄悄加回来。 */
test('编码：整篇 U+FFFD 计数只对胜者做（候选只回排序依据）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../public/js/cleaner.js', import.meta.url), 'utf8');
  const i = src.indexOf('const cands = labels.map');
  assert.ok(i > 0, '找不到三路候选声明');
  const body = src.slice(i, i + 800);
  assert.ok(!/countReplaced\(decodeText\(bin/.test(body), '三路候选不得逐候选整篇解码（应留到胜者上一次算完）');

  const r = detectEncoding(new TextEncoder().encode('第一章 测试\n正文内容。\n第二章 继续\n更多正文。'));
  assert.equal(r.encoding, 'utf-8');
  assert.equal(r.replaced, 0, '胜者的 replaced 仍必须是精确的整篇口径');
  assert.ok(r.candidates.every((c) => c.replaced === undefined), '候选只保留 {encoding, score}');
  assert.ok(r.candidates.every((c) => typeof c.score === 'number'));
});
