/*
 * cleaner.js — r2novel 清洗引擎（浏览器 / Node 共用 ESM，零依赖）
 *
 * 三大职责：
 *   1. 编码识别：BOM / UTF-8(strict) / GB18030 / Big5，叠加「可读性打分」兜底
 *      —— GB18030 是"全字节合法"编码，fatal 试错对它是失效的（永远成功、
 *         但解出的可能是乱码），必须用汉字密度 + 常用字命中 + 替换符惩罚来判优。
 *   2. 清理排版：去 [x] 脚注 / 去 Markdown / 乱码字符 / 空行 / 缩进 / 合并断行 /
 *      中文引号统一 / 站点残留行（均可选）。
 *   3. 智能分章：移植 novel-station lib/splitter.js（标记自适应、标题同行保留、
 *      引子归章、单章取书名、误抓修复、自定义正则）。
 */

import { FIT_CHAPTER_BYTES } from './shared-const.js';

// 字数判据单点在 shared-text.js（router.js 的 wordsOf 是同一份）；
// 再导出：cleaner.countWords 是 preview.js 与测试沿用的公开入口。
import { countWords } from './shared-text.js';
export { countWords };

export const DEFAULT_CLEAN_OPTS = {
  stripRefMarks: true, // 去 [12]【3】 脚注数字标注
  stripMarkdown: true, // 去 Markdown 语法
  cleanGarbled: true,  // 清非常见/乱码字符（保守白名单）
  collapseBlank: true, // 合并多余空行，一段一行
  indent: false,       // 段首缩进两个全角空格
  joinSoft: false,     // 合并被换行打断的句子（下载版硬截断修复，默认关）
  unifyQuotes: false,  // 「」『』 → “”
  stripSite: true,     // 去站点残留行（URL 行 / 书站广告括注）
};

/* ---------------- 编码探测 ---------------- */

const decoders = new Map();
function getDecoder(label) {
  try {
    if (!decoders.has(label)) decoders.set(label, new TextDecoder(label, { fatal: true }));
  } catch {
    return null;
  }
  return decoders.get(label);
}

/* 宽容解码器（非 fatal）：非法字节解成 U+FFFD 而非抛异常。
 * M3 用 —— fatal 试错全失败时不能让整本归零，也不能让手动切换编码同样无救。 */
const lenientDecoders = new Map();
function getLenientDecoder(label) {
  try {
    if (!lenientDecoders.has(label)) lenientDecoders.set(label, new TextDecoder(label));
  } catch {
    return null;
  }
  return lenientDecoders.get(label);
}

/** 可读性打分：汉字占比 + 常用字命中率 - 替换符/罕见区惩罚 */
function readabilityScore(text) {
  if (!text) return 0;
  let cjk = 0,
    common = 0,
    replace = 0,
    rare = 0,
    total = 0;
  for (const ch of text) {
    total++;
    const cp = ch.codePointAt(0);
    if (cp === 0xfffd) replace++;
    else if (cp >= 0x4e00 && cp <= 0x9fff) {
      cjk++;
      if (COMMON_SET.has(ch)) common++; // Set 命中 O(1)；string.includes 是对 1000 字串线性扫描，逐字打分 O(N×1000)，大文件三路探测跑三遍极慢
    } else if ((cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0xf900 && cp <= 0xfaff)) rare++;
  }
  if (!total) return 0;
  return (cjk / total) * 100 + common * 0.5 - replace * 60 - rare * 10;
}

/* GB2312 一级汉字常用样本（节选高频字，用于命中率参考） */
const COMMON_HAN =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严龙飞';
const COMMON_SET = new Set(COMMON_HAN); // 打分热路径用 Set，别用 string.includes（见 readabilityScore 注释）
function decodeOnce(bytes, label) {
  const d = getDecoder(label);
  if (!d) return null;
  try {
    return { text: d.decode(bytes), ok: true };
  } catch {
    return { text: '', ok: false };
  }
}

/** 检测文本编码。bytes 必须带 BOM 前 3 字节可判 BOM。
 * 思路：UTF-8(strict)、GB18030、Big5 三路全解 → 可读性打分取最高。
 * GB18030 全字节合法，fatal 试错对它失效（永远成功），故必须叠加打分判优；
 * 纯 ASCII 文本三路同分 → 靠稳定排序保持 UTF-8 优先。
 * 返回 { encoding, text, replaced, score, candidates:[{encoding,score}] }
 *   replaced 只对**胜者**做整篇 U+FFFD 计数（逐候选整篇解码是纯浪费，见下方注释）。 */
export function detectEncoding(bytes) {
  if (!bytes || !bytes.length) return { encoding: 'utf-8', text: '', candidates: [] };
  let bin = bytes;
  let bom = null;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bom = 'utf-8';
    bin = bytes.slice(3);
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    bom = 'utf-16le';
    bin = bytes.slice(2);
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    bom = 'utf-16be';
    bin = bytes.slice(2);
  }
  if (bom === 'utf-16le' || bom === 'utf-16be') {
    const d = new TextDecoder(bom);
    const text = d.decode(bin);
    const replaced = (text.match(/\uFFFD/g) || []).length;
    const score = readabilityScore(text);
    return { encoding: bom, text, replaced, score, candidates: [{ encoding: bom, score }] };
  }

  // 打分只取**统一样本字节**（2026-10-06 审计 P2）：readabilityScore 是逐字 codePointAt 的
  // JS 热循环 + 累加式（分数随长度增长），旧实现对每个候选跑整篇（实测 2.75M 字符 515ms）。
  // 口径必须是「所有候选解**同一段字节前缀**」而不是「各解前 N 个字符」——后者会让解码结果
  // 较短的候选被系统性压低（不同编码的字符/字节比不同），排序不可比。
  //   · score：样本字节上的分（排序判据）
  //   · text：只对**胜出的那个编码**整篇解一次，其余候选只解样本
  //   · replaced：**不在这里算**（2026-12-02 复审 P3-1）。旧实现给三路候选各整篇解一遍只为数
  //     U+FFFD：24MB 实测 84+79+159 ≈ 322ms，占 detectEncoding 798ms 的四成，而这些值没有任何
  //     消费方 —— preview 只展示胜者的 r.replaced，手动编码池只按 score 过滤。整篇计数改为
  //     只在选出胜者后做一次（utf-16 候选仍按门槛要求整篇零替换符，见下）。
  const SAMPLE_BYTES = 96 * 1024;
  const sample = bin.length > SAMPLE_BYTES ? bin.subarray(0, SAMPLE_BYTES) : bin;
  const labels = ['utf-8', 'gb18030', 'big5'];
  const cands = labels.map((lab) => {
    let text = decodeText(sample, lab); // 样本：fatal 优先，失败退宽容（与整篇同一套语义）
    if (text == null) {
      // M3：三路 fatal 全失败时**绝不能返回空文本**。含 0xFF（GB18030 非法字节）或下载被
      // 截断（悬空多字节前导）时，三个 fatal 解码器全抛 → 旧实现返回 ''，预览页于是
      // 「分章规则：未识别」+ 确认按钮永久禁用，而手动切换编码走 decodeWith 也是 fatal
      // → 用户无任何站内自救途径。这里退回宽容解码（坏字节 → U+FFFD）交给打分排序：
      // readabilityScore 对每个 U+FFFD 扣 60 分，足以分辨「整体乱码」与「仅个别坏字节」。
      const len = getLenientDecoder(lab);
      text = len ? len.decode(sample) : '';
    }
    return {
      encoding: lab,
      score: readabilityScore(text),
      text, // 仅样本；真正的全文在选出胜者后单独解，整篇 U+FFFD 计数也只在胜者上做
    };
  });
  // 无 BOM 的 UTF-16 兜底（M3 之后的最后死角）：三路 fatal 候选解 UTF-16 文本全是乱码时，
  // 用户站内几乎无解（preview 的手动编码池里有 utf-16，但那是事后补救，不该指望用户自己发现）。
  // 这里把两端序的宽容解码**有门槛地**加入候选。门槛三层，缺一不可：
  //
  // ① 字节闸门（#146 P1-2，且必须在打分之前）：样本里**既没有 0x00、也没有任何 ≥0x80 的字节**
  //    ⇒ 整段是 7-bit 纯 ASCII ⇒ 绝不可能是 UTF-16，直接不参战。
  //    依据：真实 UTF-16 里凡是 ASCII 字符（换行 0x0A、空格 0x20、数字、英文标点）都必然带一个
  //    0x00 高/低字节，而中文小说必有多段落 → 必含换行 → 必含 0x00；纯 ASCII 字节流一个 0x00
  //    都没有 —— 两个条件互斥。（CJK 码元本身不产生 0x00：U+7B2C → 2C 7B 两侧都非零，
  //    所以「按奇偶位统计 0x00」的启发式对中文不成立：U+4E00「一」反而在偶位产生 0x00。
  //    闸门只判「有没有」，不判位置。）
  //    ⚠️ 这一层为什么必须有：纯 ASCII 按 UTF-16 配对解码会把两两 ASCII 拼成 CJK 区的假汉字
  //    （'a','b' → U+6261），cjk 占比接近 100 → 得分 91~100 且零替换符，把下面「score ≥ 60」
  //    的旧门槛整个击穿（实测：纯 ASCII 英文 91.28、'a'×100000 得 100.00）→ 整本乱码入库、
  //    且「确认入库」按钮可点。旧注释以为纯 ASCII 两端解码「得分 ~0 不参战」，与事实相反。
  //    代价（已知取舍）：若某 UTF-16 文件前 96KB 一个 ASCII 字符都没有（无换行/空格/数字），
  //    闸门会跳过自动识别 —— 中文小说每段必有换行，实际遇不到；真遇到可用手动编码池自救。
  // ② 配对闸门（同上，也必须在打分之前）：把样本两两组成 16bit 单元，若**超过 60%** 的单元
  //    「两个字节都落在可打印 ASCII（0x20~0x7E）」→ 这是 ASCII 文本被强行配对，跳过。
  //    为什么①不够：ASCII 为主、掺少量中文的 txt（英文原版书、双语对照、带英文附录的中文小说）
  //    样本里**有** ≥0x80 字节，①放行；而配对解码会把成对的 ASCII 变成满屏假汉字，cjk 占比
  //    ≈100 → 得分 78 反超 utf-8 的 5 分（utf-8 那边大部分是 ASCII，cjk 占比极低）→ 抢走第一名。
  //    判据的结构性依据：真 UTF-16 里 ASCII 字符的另一个字节恒为 0x00（不可打印），CJK 码元的
  //    低字节近似随机（可打印概率 ≈0.37）→ 实测占比 0.17~0.25；强行配对则**每个**单元都是两个
  //    可打印字符 → 0.95~1.00。阈值 0.6 两侧余量都足（.ui-tests/probe-utf16gate.mjs 实测）。
  // ③ 打分门槛：零替换符（真实 UTF-16 必整除解码）且得分 ≥60 —— 实测标定：真实中文解码
  //    得分 75~133（标点占比高的短文本 ~75），把 UTF-8/GBK 字节流误按 UTF-16 配对解出的
  //    得分 ≈ -26（多为谚文/私有区/罕用字），60 居中两侧余量都足。
  const utf16Cands = utf16Plausible(sample) ? ['utf-16le', 'utf-16be'] : [];
  for (const lab of utf16Cands) {
    const len = getLenientDecoder(lab);
    if (!len) continue;
    const text = len.decode(sample);
    const score = readabilityScore(text);
    // replaced 用**整篇**口径（#144 P3）：样本口径会让「前 96KB 干净、尾部截断/坏字节」的
    // UTF-16 文件在零替换符门槛上被误判为合格。样本预判（零替换 + 得分）先挡掉绝大多数
    // 非 UTF-16 字节流，整篇解码只在预判通过后跑一次。
    if ((text.match(/\uFFFD/g) || []).length !== 0 || score < 60) continue;
    const replaced = countReplaced(decodeText(bin, lab));
    if (replaced === 0) {
      cands.push({ encoding: lab, score, replaced, text });
    }
  }
  // 稳定排序：同分时保持 utf-8 → gb18030 → big5 优先级（全 ASCII 文本默认 utf-8）
  cands.sort((a, b) => b.score - a.score);
  const top = cands[0];
  // 整篇只解一次并复用（2026-12-03 审计）：旧实现 decodeText 调两次（一次数 U+FFFD、一次取 text），
  // 50MB 书就是两遍 100MB 级字符串分配 + 两遍逐码位扫描 —— 与「整篇只解这一次」的注释直接矛盾。
  // utf-16 候选在门槛里已算过整篇 replaced（===0 才入列），这里直接复用，不再解。
  const fullText = decodeText(bin, top.encoding) || '';
  const topReplaced = top.replaced == null ? countReplaced(fullText) : top.replaced;
  return {
    encoding: top.encoding,
    text: fullText,
    replaced: topReplaced || 0,
    score: top.score,
    // candidates 只保留排序依据（preview.js 的手动编码池按 score > -100 筛 encoding）。
    // 不再逐候选回传 replaced：那是整篇解码唯一剩下的成本，而它没有任何消费方（见上方注释）。
    candidates: cands.map(({ encoding, score }) => ({ encoding, score })),
  };
}

/** 按指定编码解一段字节：fatal 优先（完全合法），失败退宽容解码（M3：绝不返回空串）。 */
function decodeText(bytes, label) {
  const strict = decodeOnce(bytes, label);
  if (strict && strict.ok) return strict.text;
  const len = getLenientDecoder(label);
  return len ? len.decode(bytes) : '';
}

/** 整篇里的 U+FFFD 个数（readabilityScore 对每个扣 60 分，replaced 是对外契约字段） */
function countReplaced(text) {
  return text ? (text.match(/\uFFFD/g) || []).length : 0;
}

/* UTF-16 兜底的两道字节闸门（#146 P1-2），单趟扫描同时算：
 *  · wide：样本里存在 0x00 或 ≥0x80 的字节。两者皆无 ⇒ 全段 7-bit 纯 ASCII ⇒ UTF-16 解码只会
 *    把两两 ASCII 拼成 CJK 假汉字（实测得分 91~100、零替换符）→ 必然乱码入库。
 *  · paired：两两成 16bit 单元后，「两个字节都是可打印 ASCII」的占比。真 UTF-16 只有 0.17~0.25
 *    （ASCII 字符单元的另一个字节是 0x00；CJK 码元低字节近似随机），强行配对的 ASCII 文本
 *    0.95~1.00 → 用 0.6 一刀切。
 * 96KB 单趟 ≈ 几十微秒，远低于一次解码；短样本（单元数 <8）跳过占比判据避免噪声。 */
const UTF16_PAIR_RATIO_MAX = 0.6;
function utf16Plausible(sample) {
  let wide = false;
  let paired = 0;
  let units = 0;
  for (let i = 0; i + 1 < sample.length; i += 2) {
    const a = sample[i];
    const b = sample[i + 1];
    if (a === 0 || a >= 0x80 || b === 0 || b >= 0x80) wide = true;
    if (a >= 0x20 && a <= 0x7e && b >= 0x20 && b <= 0x7e) paired++;
    units++;
  }
  if (!wide) return false;
  if (units >= 8 && paired / units > UTF16_PAIR_RATIO_MAX) return false;
  return true;
}

/** 按指定编码重解（预览页手动切换时用）
 * fatal 失败时退回宽容解码：手动切换是用户最后的自救手段，不能也返回空串（M3）。 */
export function decodeWith(bytes, label) {
  const r = decodeOnce(bytes, label);
  if (r && r.ok) return r.text;
  const len = getLenientDecoder(label);
  return len ? len.decode(bytes) : '';
}

/* ---------------- 清理规则 ---------------- */

const KEEP_RE = new RegExp(
  '[^' +
    '\\n\\t\\u0020-\\u007E' + // 基本 ASCII
    '\\u00A5\\u00B0\\u00B7\\u00D7\\u00F7' + // ¥ ° · × ÷
    '\\u2010-\\u2027\\u2030-\\u205E' + // 常用标点 — … “ ” ‘ ’
    '\\u3000-\\u303F' + // CJK 标点
    '\\u3400-\\u4DBF\\u4E00-\\u9FFF' + // CJK 汉字
    '\\uF900-\\uFAFF\\uFE30-\\uFE4F' + // CJK 兼容
    '\\uFF00-\\uFFEF' + // 全角字符
    // L2：假名 / 谚文 / 罗马数字原先不在白名单里 → cleanGarbled 默认开启时被**静默删除**
    //     （「こんにちは」变空白、Ⅰ Ⅱ Ⅲ 消失）。这三段都是「成体系的文字」，不可能是
    //     解码乱码（乱码产出的是散落的汉字/拉丁符号），加进白名单不削弱清乱码能力。
    '\\u3040-\\u30FF' + // 日文假名（半角/全角片假名已含在 FF00 段）
    '\\u1100-\\u11FF\\u3130-\\u318F\\uA960-\\uA97F\\uAC00-\\uD7AF\\uD7B0-\\uD7FF' + // 谚文（Jamo/兼容/音节）
    '\\u2160-\\u217F' + // 罗马数字 Ⅰ Ⅱ Ⅲ …
    ']',
  'g'
);

function stripMarkdown(text) {
  text = text.replace(/```[^\n]*\n?/g, '');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s{0,3}>\s?/gm, '');
  text = text.replace(/^\s{0,3}[-*+]\s+/gm, '');
  // 数字列表标记（"1. "）不删：txt 小说常见「1. xxx」小标题与此模式同形，删掉编号只剩标题、影响阅读；
  // 真 Markdown 有序列表残留前缀无害 —— 宁保留不误删（2026-09-30 用户拍板）。
  text = text.replace(/^\s{0,3}([-*_])\1{2,}\s*$/gm, '');
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/\*([^*]+)\*/g, '$1');
  text = text.replace(/___([^_]+)___/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  return text;
}

const QUOTE_RE = /[「『]([^」』]*)[」』]/g;

/** 主清理入口 */
/* 「整行就是一个网址」：可带书站前缀括注（【笔趣阁】www.x.com）。段中夹带叙述文字的一律不算。 */
const URL_ONLY = /^(?:\s*[【\[（(《<]?[^】\]）)》<>\s]{0,12}[】\]）)》>]?\s*)?(?:https?:\/\/|www\.)[^\s]+$/i;
/* 「网址在行首」：后面可能跟一小截广告语（https://www.xx.com 阅读更多）。 */
const URL_LEAD = /^(?:https?:\/\/|www\.)\S+(?:\s+(\S.*))?$/i;
/** 是否属于「要删的 URL 广告行」。分三档，判据是**网址在行中的位置**而非「有没有网址」：
 *   ① 整行就是网址（可带括注前缀）→ 删；
 *   ② 网址在**行首**且尾巴 ≤8 字、不含中文句读 → 判为「网址 + 点击查看」类广告 → 删；
 *   ③ 网址出现在句中（叙述里提到链接）→ **保留**。
 * 旧判据是「行内出现 www./http:// 即删」，会把角色发链接、贴微博的正文整段删掉，
 * 而 stripSite 默认开启（2026-10-06 审计 P1-2）。 */
function isUrlAdLine(l) {
  if (l.length > 100) return false;
  if (URL_ONLY.test(l)) return true;
  const m = l.match(URL_LEAD);
  if (!m) return false;
  const tail = (m[1] || '').trim();
  return tail.length <= 8 && !/[，。！？、；：""''（）【】]/.test(tail);
}
/* 括注形站点广告：整行被站点词括起来（【笔趣阁】、（本书来自…）、[顶点小说] …） */
const SITE_BRACKET = /^[【\[（(][^】\]）)]{0,30}(?:笔趣阁|顶点|追书|搜读|小说阅读网|首发|无弹窗|阅读网址|欢迎访问|手机|请收藏|加入书签|收藏本站|下载txt|推荐票|月票|本书)[^】\]）)]{0,30}[】\]）)]?$/;
/* 裸行站点广告：必须自带站点特征词，避免误伤「本书主角…」「月票好贵」这类正文 */
const SITE_BARE = /^(?:本书(?:来自|由)|首发于|首发在|收藏本站|请收藏本站|下载txt)/;
/* Discuz 论坛水印（2026-12-02 用户实报）：从 Discuz 帖子复制正文，每段末尾都粘一段
 * 「单字符 + 空格」编码串（帖子 IP/时间的编码产物），段间也可能独立成行：
 *   8 U. x; l% [0 S, e% I2 p              ← 独立行
 *   …"那个项目。"1 S- W) T6 O* V: c9 w    ← 粘在段落引号后
 *   …透进来。 L8 B0 N |1 R8 C$ F8 r       ← 12-02 二次实报：含大量「字母+数字」token
 * 结构特征：整串全 ASCII（[!-~]），token 均 ≤2 字符、以 1~2 个空格分隔、≥4 个 token。
 *
 * 判据三级（2026-12-02 五次修正）：把每个 token 按字符类别归一成「形态」
 *   字母→A、数字→9、标点→P，形态内排序去重：L8/B0→9A，|1→9P，C$/x'→AP，
 *   }&/@#→PP，N/r→A，8/3→9，(/}→P。
 *   ① token 数 ≥5 —— 够长。4 token 的化学式 `N2 O2 H2 O`、序号 `1. 2. 3. 4.`、
 *      短列表 `a, b, c, d` 全部出局。
 *   ② 形态类别 ≥3 —— 够乱。算式 `1 + 2 = 3` 只有 9/P 两类，命令行 `ls -l -a -h`
 *      只有 AA/AP 两类，同质列表 `A1 B2 C3 D4` / `a1 b2 c3 d4` 只有 9A 一类。
 *   ③ 双字符 token ≥2 —— 够「成对」。水印是编码对的序列，双字符 token 才是本体；
 *      `1 2 a + ?`（0 个）、`x 1 ab ! 2`（1 个）这类单字符堆叠出局。
 *      门槛取 2 而非 3：真实水印单字符占 30%，5 token 时平均只有 3.5 个双字符，
 *      ≥3 会漏掉约 5%；按真实分布重采样 4000 条，≥2 清 98.1%、≥3 只清 94.4%，
 *      而护栏误伤两档都是 0 —— 故取 2。
 *
 * 复盘：这条规则一共返工四次，四次都是同一个病根 —— 给「水印长什么样」加必要条件。
 *   v1 `≥2 个 token 带标点`            → 删掉算式 `1 + 2 = 3`、截断命令行 `ls -l -a -h`
 *   v2 `混合 token≥4 + 标点种类≥3`     → 漏 L8/B0 类（字母+数字不算「混合」）
 *   v3 `形态≥4 + 标点种类≥2`           → 漏 `D2 k2 E3 9 D`（无标点）、`3 a$ X6 h8…`（单标点）
 *   v4 `形态≥3 + 字母数字对 + token≥5` → 漏 `! ~. H) K. S+ x Y` 这**整批**：
 *      这批是「字母+标点」对，一个字母数字对都没有，被那条必要条件卡死。
 *   水印是随机编码产物，特征分布逐批漂移 → 每加一个「必须有 X」迟早变成一个漏点。
 *   v4 的「字母数字对」更是纯冗余：它要挡的 `hi 2 ok !` 只有 4 token，本来就被
 *   ①挡住；它挡不住任何东西，却把整批「字母+标点」型水印排除了。
 *   故 v5 改成三个**下界**（够长 / 够乱 / 够成对），不再假设水印含某种字符组合。
 *   仍守「宁漏不误删」：漏了能手动删，误删回不来。 */
const DZ_RUN_RE = /^[!-~]{1,2}(?: {1,2}[!-~]{1,2}){3,}$/; // ≥4 token（主判据入口）
const DZ_SHORT_RE = /^[!-~]{1,2}(?: {1,2}[!-~]{1,2}){2,}$/; // ≥3 token（极短行入口）
const DZ_TOKEN_MIN = 5; // ① token 数下限（4 token 的化学式/序号/短列表出局）
const DZ_SHAPE_MIN = 3; // ② token 形态类别下限（算式 2 类、命令行 2 类、同质列表 1 类）
const DZ_PAIR_MIN = 2; // ③ 双字符 token 数下限（重采样 4000 条：≥2 清 98.1%、≥3 只清 94.4%）
const DZ_PUNCT_MIN = 2; // ④ 形态恰为 2 类时的标点种类下限（自然列表的标点高度同质）
const DZ_NONALNUM_RE = /[^A-Za-z0-9]/;
const DZ_LETTER_MIN = 3; // ⑤ 含字母 token 数下限（②b：整行主体是字母，不是纯符号/纯数字）
/* 「文本标点」白名单**只用于 ②b 的辅助信号**，不是判据入口：
 * 正常正文列表里的符号基本离不开 , . ; : ! ? - ( )；而水印的符号是从整段 ASCII
 * 标点里随机抽的，+ % # ^ & * = | \ < > @ $ 这类几乎不会出现在自然文本里。 */
const DZ_TEXT_PUNCT = new Set([',', '.', ';', ':', '!', '?', "'", '"', '(', ')', '[', ']', '-', '_']);
function dzShape(t) {
  let s = '';
  for (const ch of t) s += /[A-Za-z]/.test(ch) ? 'A' : /[0-9]/.test(ch) ? '9' : 'P';
  return s.split('').sort().join('');
}
/* 判据分三支，**主判据与 v5 完全相同**，后两支只是在它之上「或」出来的补充覆盖：
 *   ① 主判据（v5，五批实报逐批验证过）：≥5 token + ≥2 双字符 token + 形态 ≥3 类
 *   ② 形态恰为 2 类（整行全是 2 字符对，只有 AP/9A 两种）+ 标点种类 ≥2 + 有字母数字同 token
 *      —— 五次实报的 `M% s; D7 p& S5 w9 s' r3`（8 个 token 全是 2 字符，形态只有 AP/9A）。
 *      标点必须分散：`A. 1 B. 2 C. 3`（只有 .）、`a, b, c, d`（只有 ,）、`ls -l -a -h`（只有 -）
 *      都是同质标点，不命中；算式 `1 + 2 = 3` 有 2 种标点但 **双字符 token = 0**，被 ③ 挡住。
 *   ③ 极短行（3~4 token）：信息量太少，必须同时具备「纯标点 token」与「字母数字同 token」
 *      两个强特征才判 —— 六次实报的 `; z2 M`（`;` 独立标点 + `z2` 字母数字）。
 *      `a b c` / `1 2 3`（无纯标点）、`a, b, c`（标点并进 token）、`( a. )`（无字母数字同 token）
 *      都不命中。
 * 「字母数字同 token」曾作过主判据（v4 的 alnumPair）并因此漏掉整批「字母+标点」型水印，
 * 所以它**只用于 ②③ 这两支补充**，主判据永不依赖它。 */
function isDzRun(s) {
  if (!DZ_SHORT_RE.test(s)) return false;
  const long = DZ_RUN_RE.test(s);
  const ts = s.split(/ {1,2}/);
  const shapes = new Set();
  const puncts = new Set();
  let pairs = 0;
  let bare = 0;
  let alnum = 0;
  let letters = 0;
  let upper = 0;
  let lower = 0;
  let exotic = 0;
  for (const t of ts) {
    shapes.add(dzShape(t));
    if (t.length === 2) pairs++;
    const hasA = /[A-Za-z]/.test(t);
    const hasD = /[0-9]/.test(t);
    const hasP = DZ_NONALNUM_RE.test(t);
    if (hasP) {
      for (const ch of t) {
        if (!DZ_NONALNUM_RE.test(ch)) continue;
        puncts.add(ch);
        if (!DZ_TEXT_PUNCT.has(ch)) exotic++; // 非常规标点：,+；% # ^ & 之类的区别
      }
    }
    if (hasA) {
      letters++;
      if (t !== t.toLowerCase()) upper++; // 含大写字母
      if (t !== t.toUpperCase()) lower++; // 含小写字母
    }
    if (!hasA && !hasD && hasP) bare++; // 整个 token 只有标点（`;` `)` `]`）
    if (hasA && hasD) alnum++; // 字母与数字在同一个 token 内（`z2` `D7` `w9`）
  }
  // ① 主判据（v5）
  if (long && ts.length >= DZ_TOKEN_MIN && pairs >= DZ_PAIR_MIN && shapes.size >= DZ_SHAPE_MIN) return true;
  // ② 形态恰 2 类 + 标点分散 + 字母数字同 token
  if (long && ts.length >= DZ_TOKEN_MIN && pairs >= DZ_PAIR_MIN
    && shapes.size >= 2 && puncts.size >= DZ_PUNCT_MIN && alnum >= 1) return true;
  // ②b 形态恰 2 类 + 标点分散 + 主体是字母 +（大小写混排 或 非常规标点）
  //     七次实报的 `F+ i- I% X# c`：5 个 token 全是「字母+符号」，整行一个数字都没有，
  //     ② 的 alnum 接不住（这正是 v4 把「字母数字对」当必要条件时的同一个坑）。
  //     这里改用**下界**「字母 token ≥3」+ 两个正交信号，把同形的自然列表挡住：
  //     `A, B; C: D. E` / `a, b; c: d. e` 全大写或全小写、标点又全是 , ; : . —— 两个都不满足。
  if (long && ts.length >= DZ_TOKEN_MIN && pairs >= DZ_PAIR_MIN
    && shapes.size >= 2 && puncts.size >= DZ_PUNCT_MIN
    && letters >= DZ_LETTER_MIN && ((upper > 0 && lower > 0) || exotic > 0)) return true;
  // ③ 极短行（3~4 token）
  if (!long && ts.length <= 4 && bare >= 1 && alnum >= 1 && shapes.size >= 2) return true;
  return false;
}
/* ── 通用噪声判据（2026-12-03，七次实报后新增）───────────────────────────────
 * 用户第七次实报的残留：`[]& e, Q; \! e$ @5 ^6 |7 I) m; K`。首 token `[]&` 是 3 字符，
 * 而 v5 入口正则把 token 长度写死 ≤2（`^[!-~]{1,2}(?: {1,2}[!-~]{1,2}){3,}$`）→
 * 整行从**第一个字符**就失配，后面 10 个完全标准的 token 连参与判断的机会都没有。
 * 这不是「判据偏保守」，是**结构性失配**：只要水印长出一个 3 字符 token、一段无空格
 * 长串，或者出现在段首/句中，旧判据（只认「整行」与「段尾」两个位置）就整片绕过。
 *
 * 前六轮一直在给「水印长什么样」补条件，而水印是随机编码产物、特征逐批漂移 →
 * 每加一条必要条件就是一个漏点（v1~v4 的返工记录见上）。这里加一条**与形状无关**的
 * 总判据，并联在旧判据旁边（不替换：旧判据能覆盖 3~8 字符的极短样本，见下）：
 *   自然文本里**必然**有一段像样的字母（He / said / https / iPhone / Rowling），
 *   而乱码每 1~2 个字符就在 小写·大写·数字·符号 之间换一次类。
 * 只量两个数（空格既不计长度也不计切换）：
 *   L = 最长连续字母串      S = 相邻字符类别切换率
 *   L ≤ 2                 → 没有词形，判噪声
 *   S ≥ 0.6 且字母 ≥ 3    → 换类太频繁，判噪声
 *                          （兜住 `abc 8 U. x; …` 这种前缀 3 个小写字母的变体：
 *                           L=3 过不了第一支，但 S=0.8）
 * 长度下界 10 个非空格字符：挡住单词、缩写、算式 `1 + 2 = 3`、化学式 `N2 O2 H2 O`、
 * 短列表 `A1 B2 C3 D4`（8 字符）、`1 2 3 4 5 6 7`（7 字符）。
 * ⚠️ 已知取舍（用户 2026-12-03 明确「误伤可以接受」）：纯英文歌词/诗歌、代码片段、
 *    十连字符以上的分隔线、超长数字串会被当噪声删掉；单词与短数字串不受影响。
 * 实测：七次实报的全部水印 + 上述 4 种位置变体全部命中，11 个对照组零误删。 */
const NOISE_MIN_LEN = 10; // 非空格字符数下界
const NOISE_MAX_LETTER_RUN = 2; // 超过 2 个连续字母就说明「有词形」，不是乱码
const NOISE_SWITCH_MIN = 0.6; // 类别切换率门槛
const NOISE_LETTER_MIN = 3; // 走切换率那一支时至少要有点字母
const ASCII_RUN_RE = /[!-~]+(?:[ \t]+[!-~]+)*/g; // 行内 ASCII 段（空格只允许夹在 ASCII 之间）
const CJK_OR_FWPUNCT = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF\u2010-\u2027\u2030-\u205E]/;

function charKind(ch) {
  if (ch >= 'a' && ch <= 'z') return 'l';
  if (ch >= 'A' && ch <= 'Z') return 'u';
  if (ch >= '0' && ch <= '9') return 'd';
  return 'p';
}
/** 只量「不像人话」的两个指标；空格既不算长度也不算切换。 */
function noiseScore(s) {
  const body = s.replace(/[ \t]/g, '');
  let maxLetterRun = 0;
  let cur = 0;
  let switches = 0;
  let letters = 0;
  let prev = '';
  for (const ch of body) {
    const k = charKind(ch);
    if (k === 'l' || k === 'u') {
      letters++;
      cur++;
      if (cur > maxLetterRun) maxLetterRun = cur;
    } else cur = 0;
    if (prev && k !== prev) switches++;
    prev = k;
  }
  return { n: body.length, maxLetterRun, sw: body.length > 1 ? switches / (body.length - 1) : 0, letters };
}
function isNoiseRun(s) {
  const st = noiseScore(s);
  if (st.n < NOISE_MIN_LEN) return false;
  if (st.maxLetterRun <= NOISE_MAX_LETTER_RUN) return true;
  // 第二支（换类太频繁）要排掉「标点高度同质」的自然列表：`I, II, III, IV, V` 的切换率
  // 也有 0.73（每个 token 之间换一次 u↔p），但全篇只有逗号一种标点 —— 自然列表的标点
  // 是重复的，乱码的标点是随机抽的。只有一种标点时不走这一支。
  // （0 种标点不算「同质」：`aB3xkQ9mPzL7` 全靠大小写/数字交替，正是要拦的对象。）
  const puncts = new Set();
  for (const ch of s) if (DZ_NONALNUM_RE.test(ch) && ch !== ' ' && ch !== '\t') puncts.add(ch);
  if (puncts.size === 1) return false;
  return st.sw >= NOISE_SWITCH_MIN && st.letters >= NOISE_LETTER_MIN;
}

/** 删除一行里所有噪声段；整行都是噪声时返回 null（调用方直接丢弃）。
 *  位置无关：段首 / 句中 / 段尾 / 整行同一套逻辑 —— 旧实现只有「整行」与「段尾」两个
 *  特例，七次实报里 4 种变体正是死在「水印在前 / 夹在句中 / 锚是字母」上。
 *  旧形状判据 isDzRun 仍保留，但只在**整行或行尾**生效，前六轮已验证的行为一字不变
 *  （它覆盖 `; z2 M`、`RL K 97 > K` 这类 6~8 字符的极短样本，长度下界够不着）。 */
function stripNoiseSegments(line) {
  if (!line) return line;
  let hit = false;
  const out = line.replace(ASCII_RUN_RE, (m, off, whole) => {
    const atTail = /^[ \t]*$/.test(whole.slice(off + m.length));
    const legacy = atTail && isDzRun(m);
    if (!legacy && !isNoiseRun(m)) return m;
    // 紧贴在中文后面的对话收尾标点属于正文，不能跟着水印一起删：
    //   …那个项目。"1 S-…   → 留 `"`      （锚是句号，引号被并进首 token）
    //   …怎么说?"3 a$ …      → 留 `?"`     （锚是「说」，问号+引号都在噪声段里）
    // 只认引号/问号/叹号这一族；`。- Y, f…` 里的 `-` 不算（它是水印的列表横线）。
    const lead = off > 0 && CJK_OR_FWPUNCT.test(whole[off - 1]) ? (m.match(/^["'?!]+/) || [''])[0] : '';
    const rest = m.slice(lead.length);
    // 去掉前导标点后就不像噪声了 → 整段原样保留（宁漏不误删）
    if (rest === '' || (!isNoiseRun(rest) && !(atTail && isDzRun(rest)))) return m;
    hit = true;
    return lead;
  });
  if (!hit) return line;
  let s = out.replace(/[ \t]{2,}/g, ' ').trim();
  // 删掉夹在两句中文之间残留的那一个空格（只在确实删过东西时收，避免顺手改动原文排版）
  s = s.replace(/([\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]) +(?=[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF])/g, '$1');
  return s === '' ? null : s;
}

export function cleanText(raw, opts = {}) {
  const o = { ...DEFAULT_CLEAN_OPTS, ...opts };
  if (raw == null) return '';
  let text = String(raw);

  // 统一换行、去 BOM/零宽
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/[\uFEFF\u200B\u200C\u200D\u2060\u200E\u200F]/g, '');
  // 不间断空格系 → ASCII 空格。**必须在 cleanGarbled 之前**：KEEP_RE 的白名单不含 U+00A0，
  // 会把它当乱码删掉，Discuz 水印的 token 于是粘连成无分隔长串（`7Y$b!I,]"?/l`），
  // 而 DZ_RUN_RE 要求「空格分隔的 ≤2 字符 token」→ 从此再也认不出来（2026-12-02 五次实报根因：
  // 网页复制的空格显示正常、实际是 NBSP，判据全部落空且清洗后反而粘成一坨）。
  text = text.replace(/[\u00A0\u2007\u202F]/g, ' ');

  if (o.stripRefMarks) text = text.replace(/[\[【〔]\s*\d+\s*[\]】〕]/g, '');
  if (o.stripMarkdown) text = stripMarkdown(text);
  if (o.cleanGarbled) text = text.replace(KEEP_RE, '');

  let lines = text.split('\n').map((line) => line.replace(/[\t \u3000]+/g, ' ').replace(/\s+$/, '').replace(/^\s+/, ''));

  if (o.stripSite) {
    lines = lines
      // 噪声段（Discuz 水印）：按「中文岛」切段逐段判噪，位置无关。
      // 整行皆噪 → 返回 null → 下一行直接丢弃；段内命中 → 只删那一段、两侧中文原样保留。
      // ⚠️ 这一步必须**在**下面的整行过滤之前：整行水印被段判据吃掉后行已变空，
      // 若让它先过 filter 的空行分支（`if (!l) return true`）就会留下一个空行。
      .map(stripNoiseSegments)
      .filter((l) => l !== null)
      .filter((l) => {
        if (!l) return true;
        if (isDzRun(l)) return false; // 双保险：形状判据仍拦整行（段判据已覆盖，不变更行为）
        if (/^本帖最后由.{0,40}?编辑$/.test(l)) return false; // Discuz 编辑标记行
      // URL 行：**只删「整行就是一个网址」**（可带书站前缀的括注）。
      // 旧判据是「行内出现 www./http:// 就删整行」，无长度与结构护栏 → 正文里任何提到网址的
      // 段落（角色发链接、贴微博、引用）整段消失，且 stripSite 默认开启（2026-10-06 审计 P1-2）。
      if (isUrlAdLine(l)) return false;
      // 书站广告行：必须是**括注或整行就是广告语**才删。
      // ① 括注形（【…】/（…）/[…]）：整行匹配，容许 30 字以内的站点词上下文；
      // ② 裸行：只认「本书来自/本书由/首发于/首发在/收藏本站/请收藏本站/下载txt」这类
      //    **自带站点特征词**的开头 —— 旧判据的括号是可选的（`^[【\[(（]?`），
      //    于是正文首句「本书主角叫林风…」这类高频开头被当成广告整段删掉（2026-10-06 审计 P1-2）。
      if (l.length <= 40 && (SITE_BRACKET.test(l) || SITE_BARE.test(l))) return false;
      if (/^={3,}\s*(?:完|全文完|全书完)/.test(l)) return false;
      return true;
    });
  }

  // ⚠️ 顺序要求（2026-10-06 审计 P1-2 实锤）：joinSoft 必须**先于** collapseBlank。
  // joinSoft 靠空行断段（buf 遇空行才落段），而 collapseBlank 会把空行全滤掉 →
  // 「合空行 + 合并断行」同开时段落边界证据被抹光，两段正文被粘成一坨且无任何报错。
  // 合空行与合并断行是两个独立开关（index.html:153 与 :155），组合必须自洽。
  // 另外保持「先合并断行、后缩进」：避免段中拼接时把第二行原样的全角缩进带进段落中间。
  if (o.joinSoft) {
    const SENT_END = /[。！？!?…：；;:"'「『（(《———]$/;
    const paras = [];
    let buf = '';
    for (const line of lines) {
      if (!line) {
        if (buf) {
          paras.push(buf);
          buf = '';
        }
        continue;
      }
      if (!buf) buf = line;
      else if (SENT_END.test(buf)) {
        paras.push(buf);
        buf = line;
      } else {
        // #144 P3：英文词间硬换行直接拼接会粘连成 helloworld —— 两侧都是 ASCII 字母/数字
        // 时补一个空格；中文不受影响（汉字之间补空格反而破坏排版）。
        buf = /[A-Za-z0-9]$/.test(buf) && /^[A-Za-z0-9]/.test(line) ? buf + ' ' + line : buf + line;
      }
    }
    if (buf) paras.push(buf);
    lines = paras;
  }

  if (o.collapseBlank) {
    lines = lines.filter((l) => l.length > 0);
  } else {
    const out = [];
    let prevBlank = false;
    for (const l of lines) {
      const blank = l.length === 0;
      if (blank && prevBlank) continue;
      out.push(l);
      prevBlank = blank;
    }
    lines = out;
  }

  if (o.indent) lines = lines.map((l) => (l.length > 0 ? '\u3000\u3000' + l : l));

  if (o.unifyQuotes) lines = lines.map((l) => l.replace(QUOTE_RE, (m, inner) => '“' + inner + '”'));

  // 只清首尾空行，不清行首全角缩进（String.trim 会把 \u3000 一并吞掉）
  return lines.join('\n').replace(/^\n+|\n+$/g, '');
}

/* ---------------- 智能分章 ---------------- */

/* 章号字符集：半角数字 + 全角数字 ０-９ + 中文数字 + 〇（U+3007）。
 * 单一来源，5 个检测器共用 —— 改一处即全体生效，不会「改了 4 个漏 1 个」。
 * L3：全角数字与〇原先一律不识别 → 整本一章兜底。 */
const CH_NUM = '[0-9\\uFF10-\\uFF19零〇一二三四五六七八九十百千万两]';

/* 章标题显式分隔符：章标边界与「是否带显式分隔符」共用一份字符源，
 * 避免两处各抄一套导致「加了引号但检测器不认 / 反之」的漂移。 */
const TITLE_SEP_SRC = ':：∶︰\\-—–~～·、.．「『“”"\'《〈（(【';

/* 章标后必须出现的边界（行尾 / 空白 / 显式分隔符）：
 * 否则正文里的普通句子「第一章是这么说的，牛顿吃苹果」会被误判成章标行并切出一章。 */
const CH_BOUND = '(?=$|[\\s' + TITLE_SEP_SRC + '])';

/* 标记内部的水平空白统一用 [^\S\n]（\s 去掉换行）：\s 能跨行，标记后的 \s*(.*) 会把
 * 下一行「第二章 …」整行吞进上一章标题，且 re.lastIndex 越过第二章标记行 —— 该章从此
 * 不再是切分点、正文并入上一章（2026-10-01 审计实锤）。标记前的 (?:^|\n)\s* 保留 \s*：
 * 跳过章标行之前的空行是期望行为。
 * 正则必须含两个捕获组：标记本体、同行余下文字（章节名候选）
 * flags：附加的正则标志（默认无）。en 需要 i —— M5：Chapter/chapter/CHAPTER 混写极其常见，
 *        缺了 i 会整本判「未识别」变一章，而该检测器的 label 本身就写着 Chapter X。
 * 顺序：更具体的检测器在前（cn_hui/cn_jie/cn_juan 先于 cn）—— scanDetectors 平票保序，
 * 「第X回」的书 cn 与 cn_hui 计数相同，cn 在前会把 detected 误报成「第X章」（切分点
 * 相同、仅上报标签失真，但会误导用户以为规则选错）。 */
const DETECTORS = [
  { id: 'cn_hui', label: '第X回', src: '(?:^|\\n)\\s*(?:#+\\s*)?(第[^\\S\\n]*' + CH_NUM + '+[^\\S\\n]*回)' + CH_BOUND + '[^\\S\\n]*(.*)' },
  { id: 'cn_jie', label: '第X节', src: '(?:^|\\n)\\s*(?:#+\\s*)?(第[^\\S\\n]*' + CH_NUM + '+[^\\S\\n]*节)' + CH_BOUND + '[^\\S\\n]*(.*)' },
  { id: 'cn_juan', label: '第X卷', src: '(?:^|\\n)\\s*(?:#+\\s*)?(第[^\\S\\n]*' + CH_NUM + '+[^\\S\\n]*卷)' + CH_BOUND + '[^\\S\\n]*(.*)' },
  { id: 'cn', label: '第X章', src: '(?:^|\\n)\\s*(?:#+\\s*)?(第[^\\S\\n]*' + CH_NUM + '+[^\\S\\n]*[章回节卷])' + CH_BOUND + '[^\\S\\n]*(.*)' },
  { id: 'en', label: 'Chapter X', flags: 'i', src: '(?:^|\\n)\\s*(chapter[^\\S\\n]+[0-9ivxlcdm]+)' + CH_BOUND + '[^\\S\\n]*(.*)' },
  { id: 'vol', label: '卷X', src: '(?:^|\\n)\\s*(卷[^\\S\\n]*' + CH_NUM + '+)' + CH_BOUND + '[^\\S\\n]*(.*)' },
];

const DETECT_PREFIX = 5000000;

/* 行首的 Markdown 包裹（2026-11-02 用户实报：19 章 md 上传后整章错位）。
 *
 * 检测器只认「行首 + 可选 #」的标题，于是这些**常见 md 写法**整行不被识别：
 *   **第1章 标题**   ← 加粗（网页转 md 最常见的产物）
 *   > ## 第1章 标题  ← 引用块
 *   <div align="center">第1章 标题</div>
 * 一旦某章标题没被识别，它不会被报错，而是**连同正文和章末标记一起并入上一章** ——
 * 用户看到「标题是第 x 章、正文却是第 x+1 章（末尾还带『（第x+1章 完）』）」，且全程无提示。
 *
 * 修法：把行首包裹**抹成等长空格**得到 probe，只用它做「定位」；正文仍从 raw 切片，
 * 因此 m.index / lastIndex 与原文一一对应，切出来的内容一个字都不变。
 * 只抹行首：正文中间的 **加粗** 不受影响（stripMarkdown 照常处理）。
 * 刻意**不**包含 `- ` / `1. ` 列表符 —— 正文里的列表项（「- 第3章提到的…」）会被误判成标题。 */
const MD_WRAP_RE = /^[^\S\n]*(?:(?:\*\*|__)|>[^\S\n]*|<[A-Za-z][^>\n]{0,60}>|[\u200B-\u200D\uFEFF])+/gm;
const MD_WRAP_HINT = /^[^\S\n]*(?:\*\*|__|>[^\S\n]*|<[A-Za-z]|[\u200B-\u200D\uFEFF])/m;

/** 剥掉标题候选两端的 md 包裹残留（`标题**` / `标题</div>`） */
function stripMdWrap(s) {
  return String(s == null ? '' : s)
    .replace(/(?:\s*(?:\*\*|__)|\s*<\/?[A-Za-z][^>]*>)+\s*$/, '')
    .trim();
}

/** 生成用于定位的等长副本：无包裹时直接返回原串（零拷贝） */
function buildProbe(raw) {
  if (!MD_WRAP_HINT.test(raw)) return raw;
  return raw.replace(MD_WRAP_RE, (m) => ' '.repeat(m.length));
}

function scanDetectors(text) {
  let best = null;
  let bestCount = 0;
  for (const d of DETECTORS) {
    const c = (text.match(new RegExp(d.src, 'gm' + (d.flags || ''))) || []).length;
    if (c > bestCount) {
      bestCount = c;
      best = d.id;
    }
  }
  return { id: best, count: bestCount };
}

function detectBest(text) {
  const sample = text.length > DETECT_PREFIX ? text.slice(0, DETECT_PREFIX) : text;
  let r = scanDetectors(sample);
  if (r.count < 2 && text.length > DETECT_PREFIX) r = scanDetectors(text);
  return r.count >= 2 ? r.id : null;
}

/** 同行余下文字是否像章节名（而非正文首句）
 *
 * M4：原判据「含 。！？!?… 一律判正文」把大量合法标题打掉 —— 网文标题带问号/叹号极常见
 * （「第一章 谁在那里？」「第二章 轰！天崩地裂」），降级后标题只剩「第X章」、副标题被
 * 复制进正文首行并随之上传入库。改为判「像不像一句完整的话」：
 *   · 「。」是正文句末标点，标题几乎不会以它收尾 → 出现即判正文；
 *   · 顿号/逗号类 + 偏长（>16）→ 更像正文首句；标题即便带逗号也很短
 *     （「风起云涌，少年踏上修仙路」12 字、「魔宫建立，十二个时辰之后现身」14 字）。
 * 与旧判据的差异只在两处放宽（放行 ？！… 、逗号阈值 12→16）与一处收紧（「。」一律拒），
 * 因此既修掉降级，又不放过「第一章 他推开门，走了进去。」这类紧贴正文的写法。 */
const TITLE_SEP_RE = new RegExp('^[\\s' + TITLE_SEP_SRC + ']');

function isLikelyTitle(s) {
  if (!s) return false;
  // 显式分隔符开头（「第一章：xxx」「第1章 - xxx」）：说明作者已把标记与章节名隔开，
  // 整行按标题收（允许内含逗号/句号/长标题）。旧逻辑套用正文句判据会把
  // 「第一章：初入江湖，偶遇高人…」这类标题降级成只有「第一章」，冒号与标题被塞进正文。
  // 上限与入库标题长度一致（120），超长多半是标题与正文粘在同一行，仍判正文。
  if (TITLE_SEP_RE.test(s)) return s.length <= 120;
  if (s.length > 40) return false;
  if (s.includes('。')) return false;
  if (/[，,、；;]/.test(s) && s.length > 16) return false;
  return true;
}

/**
 * splitChapters(text, opts)
 *   opts.pattern    'auto' | 'cn' | 'cn_hui' | 'cn_jie' | 'cn_juan' | 'en' | 'vol' | 'custom' | 'none'
 *                   'none' = 用户显式「不分章」：跳过检测与切分，整本一章（detected 返回 'none'）
 *   opts.customSrc  自定义正则（需 2 捕获组：标记、标题）
 *   opts.clean      每章是否套用 cleanText（默认 true）
 *   opts.cleanOpts  传给 cleanText 的选项
 *   opts.fallbackTitle  单章时默认章名（通常传书名）
 * 返回 { chapters:[{title, content}], detected }
 *   detected = 实际生效的规则 id；'none' 表示用户主动选择不分章，null 表示自动检测未识别
 */
export function splitChapters(text, opts = {}) {
  const clean = opts.clean !== false;
  const cleanOpts = opts.cleanOpts || {};
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // 定位用副本（md 包裹抹成等长空格）；下面的 slice 一律取 raw，保证正文不受影响
  const probe = buildProbe(raw);

  let patternId = opts.pattern || 'auto';
  let src;
  let flags = '';

  // 「不分章」（patternId === 'none'）：用户显式选择的逃生门 —— 自动分章切错时，勾上它
  // 整本一章入库（之后仍可在预览/编辑器手动增删章）。与 auto 未识别的整本兜底同款逻辑，
  // 但 detected 返回 'none' 以示「用户主动选的」而非「没识别出来」。
  if (patternId === 'none') {
    const whole = clean ? cleanText(raw.trim(), cleanOpts) : raw.trim();
    if (!whole) return { chapters: [], detected: null };
    const firstLine = whole.split('\n')[0] || '';
    const fb = opts.fallbackTitle || '';
    const singleTitle = fb || (firstLine.length > 30 ? '正文' : firstLine);
    return { chapters: [{ title: singleTitle, content: whole }], detected: 'none' };
  }

  if (patternId === 'auto') {
    const best = detectBest(probe);
    if (!best) {
      const whole = clean ? cleanText(raw.trim(), cleanOpts) : raw.trim();
      if (!whole) return { chapters: [], detected: null };
      const firstLine = whole.split('\n')[0] || '';
      const fb = opts.fallbackTitle || '';
      const singleTitle = fb || (firstLine.length > 30 ? '正文' : firstLine);
      return { chapters: [{ title: singleTitle, content: whole }], detected: null };
    }
    patternId = best;
  }

  if (patternId === 'custom') {
    // custom 由调用方显式指定。非法 / 空正则**不**再静默回落「第X章」规则 —— 回落出的
    // 分章结果与用户预期完全无关且无任何提示（2026-10-01 审计实锤：空串还会每字符一章，
    // 2MB 文本 ≈ 200 万章对象）。改走「未识别」兜底：整本一章、detected:null，
    // 调用方与用户都能从返回值看出规则没生效。
    const cs = (opts.customSrc || '').trim();
    let ok = false;
    if (cs) {
      try {
        new RegExp(cs, 'gm');
        ok = true;
      } catch {
        /* 非法正则 → 未识别兜底 */
      }
    }
    if (!ok) {
      const whole = clean ? cleanText(raw.trim(), cleanOpts) : raw.trim();
      if (!whole) return { chapters: [], detected: null };
      const firstLine = whole.split('\n')[0] || '';
      const singleTitle = opts.fallbackTitle || (firstLine.length > 30 ? '正文' : firstLine);
      return { chapters: [{ title: singleTitle, content: whole }], detected: null };
    }
    src = cs;
  } else {
    const det = DETECTORS.find((d) => d.id === patternId) || DETECTORS[0];
    src = det.src;
    flags = det.flags || ''; // 例：en 需要 i（Chapter / chapter 混写）
  }

  // custom 已在上面预校验、DETECTORS 是常量（有测试钉住）→ 正则构造失败直接抛，
  // 绝不静默换成别的规则（旧 catch 回落 cn 正是本次要消灭的静默行为）。
  const re = new RegExp(src, 'gm' + flags);

  const chapters = [];
  let m;
  let lastEnd = 0;
  let prevTitle = '';
  let prevBody = '';
  let first = false;
  let preamble = '';

  while ((m = re.exec(probe)) !== null) {
    const rest = stripMdWrap(m[2]);
    let title;
    let body;
    if (isLikelyTitle(rest)) {
      const sep = TITLE_SEP_RE.test(rest) ? '' : ' ';
      title = (m[1] || '').trim() + (rest ? sep + rest : '');
      title = title.replace(/[\s:：\-—]+$/, '');
      body = '';
    } else {
      title = (m[1] || '').trim();
      // 降级为正文时去掉开头的分隔符（「第一章：正文…」→ 正文不以裸冒号开头）
      body = rest.replace(/^[\s:：]+/, '');
    }
    if (!first) {
      preamble = raw.slice(0, m.index).trim();
      first = true;
    } else {
      const contentText = (prevBody ? prevBody + '\n' : '') + raw.slice(lastEnd, m.index);
      chapters.push({ title: prevTitle, content: clean ? cleanText(contentText.trim(), cleanOpts) : contentText.trim() });
    }
    prevTitle = title;
    prevBody = body;
    lastEnd = re.lastIndex;
    if (m.index === re.lastIndex) re.lastIndex++;
  }

  if (!first) {
    const whole2 = clean ? cleanText(raw.trim(), cleanOpts) : raw.trim();
    if (!whole2) return { chapters: [], detected: null };
    return { chapters: [{ title: opts.fallbackTitle || '正文', content: whole2 }], detected: null };
  }

  const lastText = (prevBody ? prevBody + '\n' : '') + raw.slice(lastEnd);
  const lastContent = clean ? cleanText(lastText.trim(), cleanOpts) : lastText.trim();
  chapters.push({ title: prevTitle, content: lastContent });
  if (preamble) chapters.unshift({ title: '引子', content: clean ? cleanText(preamble, cleanOpts) : preamble });

  // L1：目录页（连续标记行之间没有任何正文）会产出 N 个「空正文」章 —— 入库后一堆点开是空白，
  // 书架里也全是 0 字章。空章一律丢弃；若整篇都是目录（全空），退回「整本一章」，避免
  // chapters:[] 让预览页的「确认入库」永久禁用（那是 M3 同类死胡同，只是成因不同）。
  const kept = chapters.filter((c) => (c.content || '').trim());
  if (!kept.length) {
    const whole3 = clean ? cleanText(raw.trim(), cleanOpts) : raw.trim();
    if (!whole3) return { chapters: [], detected: null };
    return { chapters: [{ title: opts.fallbackTitle || '正文', content: whole3 }], detected: null };
  }

  return { chapters: kept, detected: patternId };
}

/** 一次到位：bytes → {encoding, chapters, detected, words, candidates}，供上传预览
 * cleanOpts.clean === false 时整链不做清理（只解码 + 分章）。 */
// #144 P3：编码检测 + 整篇解码只取决于 (bytes, forceEncoding)，与清洗选项/分章规则无关
// —— 预览页每次勾选切换都会重跑 runPreview → processBook，大文件的检测+解码（百万字符级
// 约 200ms）纯属重复。按 (bytes 引用, forceEncoding) 缓存上一次结果：同一会话内复用；
// 新会话是新 Uint8Array 对象，引用不等天然失配重算。
let detMemo = null;
/** 释放编码检测缓存（R150 P2-8）：detMemo 持有上一本书的 bytes 与**解码全文**，
 *  50 MB 原件 ≈ 50 MB 字节 + 100 MB 级字符串，一直常驻到下一次解析 ——
 *  移动端是 OOM 诱因，共享设备上则是登出后仍留着一整本书正文的隐私残留。
 *  由 cleaner-client 的 disposeCleaner（登出 / 换会话）调用。 */
export function clearDetMemo() {
  detMemo = null;
}
function detectCached(bytes, forceEncoding) {
  if (detMemo && detMemo.bytes === bytes && detMemo.forceEncoding === forceEncoding) return detMemo.det;
  const det = forceEncoding ? { encoding: forceEncoding, text: decodeWith(bytes, forceEncoding) } : detectEncoding(bytes);
  detMemo = { bytes, forceEncoding, det };
  return det;
}

export function processBook(bytes, { fallbackTitle, cleanOpts = {}, forceEncoding = null, pattern = 'auto' } = {}) {
  const det = detectCached(bytes, forceEncoding);
  if (!det.text) return { encoding: det.encoding, chapters: [], detected: null, words: 0, candidates: det.candidates || [] };
  const clean = cleanOpts.clean !== false;
  const sp = splitChapters(det.text, { pattern, clean, cleanOpts, fallbackTitle });
  const words = (sp.chapters || []).reduce((s, c) => s + countWords(c.content), 0);
  return { encoding: det.encoding, replaced: det.replaced || 0, chapters: sp.chapters, detected: sp.detected, words, candidates: det.candidates || [] };
}

/** 服务端单章上限适配：把清洗后超限（> maxBytes，默认约 1.9MB 留余量）的章节
 * 按 UTF-8 字节边界切成连续段——切点回退到字符边界，绝不劈裂多字节字符。
 * 超大章（分章引擎整本兜底等）若不切会在上传时被服务端 413 拒绝、留下半成品书。
 * 返回 { chapters, extra }：extra = 因切分多出的章节数（>0 时调用方提示用户）。 */
export function fitChapters(chapters, maxBytes = FIT_CHAPTER_BYTES) {
  const out = [];
  let extra = 0;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  for (const c of chapters) {
    const text = c.content || '';
    // 粗筛：字符数 × 4（UTF-8 单字最多 4 字节）仍小于上限 → 必不超，跳过编码
    if (text.length * 4 <= maxBytes) {
      out.push(c);
      continue;
    }
    const bytes = enc.encode(text);
    if (bytes.length <= maxBytes) {
      out.push(c);
      continue;
    }
    const titleBase = c.title || '正文';
    const parts = [];
    let start = 0;
    while (start < bytes.length) {
      let end = Math.min(start + maxBytes, bytes.length);
      if (end < bytes.length) {
        // 回退到字符边界：跳过 continuation 字节，end 落在某字符首字节/末尾之后
        while (end > start && (bytes[end] & 0xc0) === 0x80) end--;
        if (end <= start) end = Math.min(start + maxBytes, bytes.length); // 防御：块内全是续字节不可能
      }
      parts.push(dec.decode(bytes.subarray(start, end)));
      start = end;
    }
    extra += parts.length - 1;
    // parts.length 恒 ≥2：进入这里的前提是 bytes.length > maxBytes，循环至少切两刀
    //（2026-12-03 审计：原来的 `parts.length === 1 ? titleBase : ...` 单块分支不可达）
    parts.forEach((content, i) => out.push({ ...c, content, title: titleBase + '（' + (i + 1) + '）' }));
  }
  return { chapters: out, extra };
}
