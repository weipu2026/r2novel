/* payload.js — 建书 payload 的**单一组装点**（单文件上传 与 批量导入 共用）
 *
 * 原先 `upload.js` 的 `collectPayload()` 与 `files.js` 的 importBatch 各写一份同构字面量：
 * chapters 截断 / wordCount / cleanVer 三条表达式**逐字重复**，标题与标签的来源却已悄然不同
 * （一个读 DOM 输入框、一个用文件解析出的值）—— 加字段要改两处，**漏一处是静默的**
 * （服务端收不到新字段，且不报错）。此处只保留「从字段组装 payload」这一步，
 * 「字段从哪来」仍由各调用点决定（那才是真正的语义差异）。
 */
import { CHAPTER_MAX } from '../shared-const.js';
import { countWords } from '../shared-text.js';

/** @param {{title:string, author:string, tags:string[], note:string, chapters:Array, words:number}} f
 *  chapters 为预览章节数组（取每章 title）；words 取预览实时维护的字数（唯一事实源） */
export function buildBookPayload({ title, author, tags, note, chapters, words }) {
  const included = (chapters || []).slice(0, CHAPTER_MAX);
  // 超过单本上限时服务端只收前 CHAPTER_MAX 章；字数也必须按**实际收下的章**重算，
  // 否则超限文件的 wordCount 会把被截掉章节的字数也算进去，书架永久虚高。
  // 预览章节都带 content；只有测试/特殊调用没有 content 时才回退调用方传入的 words。
  const wordCount = included.some((c) => typeof c?.content === 'string')
    ? included.reduce((s, c) => s + countWords(c.content || ''), 0)
    : (Number(words) || 0);
  return {
    title,
    author,
    tags,
    note,
    chapters: included.map((c) => c.title),
    wordCount,
    cleanVer: 1,
  };
}
