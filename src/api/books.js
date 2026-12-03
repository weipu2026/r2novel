/**
 * r2novel — 书架列表 / 建书
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 */

import { TRASH_DAYS, CHAPTER_MAX, TAG_MAX } from '../../public/js/shared-const.js';
import { normTitle } from '../../public/js/shared-text.js';
import { json, readJsonBody, getWithEtag } from '../core/base.js';
import { KEY, KEY_IDX } from '../core/const.js';
import { putStatus } from '../store/book.js';
import { indexEntryFromMeta } from '../store/entry.js';
import { openIndex } from '../store/open.js';
import { safeStr, shardCapExceeded, readIndex, newId } from '../store/shard.js';
import { PRIVATE_CC, idxFingerprint, etagOf, ifNoneMatch, notModified, memoGet, memoSet, l2Get, l2Put } from './idx-cache.js';

/* ---------------- 书架 / 建书 ---------------- */


const BOOKS_HEAD = '{"books":['; // 与 JSON.stringify({books}) 的前缀逐字节一致
const BOOKS_TAIL = '],"trashDays":'; // 半截尾：后面接数值与 '}'

const booksResp = (body, etag) =>
  new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': PRIVATE_CC,
      ...(etag ? { etag } : {}),
    },
  });

/**
 * 书架摘要（含置顶与进度镜像；排序由前端负责）。
 *
 * 三级命中全在 idx-cache.js（指纹 = root etag + 逐片 etag）：304 短路 → L1 isolate → L2 Cache API。
 * 1000 本 / 4 片实测（本机 D2000，含测试桩自算 SHA-1 的开销）：miss 10.0ms、命中 200 4.1ms、
 * 304 2.8ms 且 0 字节。真实 R2 的 etag 随 head 由服务端给，不付那 ~2.2ms 哈希 → Worker 上
 * 304 约 0.3–0.5ms CPU。别照着 4.1 / 2.8 去做容量规划。
 * 自愈链没有消失：任何写操作后片 etag 变 → 指纹变 → 下一次读必然 miss，照常对账；
 * 只是把「每次读都对账」降为「每次写后都对账」。
 */
async function apiBooks(store, env, req) {
  // #144 P2-7：回收站保留期以服务端生效值为准（env.TRASH_DAYS 可覆盖默认），前端徽章/确认
  // 文案不再硬编码 shared-const 的默认值 —— 运维调整后「剩 N 天」才不会系统性说谎。
  const trashDays = Number(env.TRASH_DAYS) || TRASH_DAYS;

  // 先探 root：拿 etag + 片数（1 次读）。root 缺失（新装 / v1 迁移前）或形状不对 → fp=null，
  // 直接走完整 openIndex，迁移 / 自愈都在那里面。
  const probe = await getWithEtag(store, KEY_IDX.root);
  const fp = await idxFingerprint(store, probe);
  // ⚠️ salt 必须带 trashDays：它不进指纹却会改响应体，漏了就是「改了 env，客户端永远看不到新值」。
  const etag = fp ? etagOf(fp, 'd' + trashDays) : null;
  const key = fp ? fp + '|d' + trashDays : null; // L1/L2 的键：指纹 + 所有会影响 body 的 env 值

  // ① 304 短路：指纹 + salt 唯一决定响应体，客户端带回来的 If-None-Match 命中就说明它手里
  //    那份正是本次要生成的字节 —— 不解析、不构造 body、不查缓存，直接回 304。
  if (etag && ifNoneMatch(req, etag)) return notModified(etag);

  // ② L1 isolate 单槽
  const memoBody = memoGet('books', key);
  if (memoBody != null) return booksResp(memoBody, etag);

  // ③ L2 Cache API（本地无 caches 时静默跳过，功能不受影响）
  const l2Body = await l2Get('books', key);
  if (l2Body != null) {
    memoSet('books', key, l2Body);
    return booksResp(l2Body, etag);
  }

  // miss：正常路径。probe 复用给 openIndex（省 1 次 root 读），对账/自愈全在它里面，一行未动。
  const idx = probe ? await openIndex(store, { rootRaw: probe.text, rootEtag: probe.etag }) : await openIndex(store);

  // 直通拼接（2026-12-03）：分片文件本身就是 `{"books":[...]}`，响应的形状也一样，
  // 于是「parse 成对象 → 拼数组 → 再 stringify」这一整趟可以省掉，直接把各片内层拼起来。
  // 实测（1000 本 / 4 片，本机口径）：整个 handler 20.5ms → 17.2ms；其中响应构造这一段
  // 单独看是 3.6ms → 0.34ms（剩下的开销是 openIndex 的 JSON.parse，那部分没动）。
  // spliceTexts 为 null 表示**这次不能走捷径**（构造期对账改过东西 / 有坏片 / 形状不符），
  // 此时退回原来的「解析 + 序列化」：正确性永远优先，捷径只是省 CPU。
  let body;
  const texts = idx.spliceTexts;
  if (texts) {
    // 内层切片：去掉 `{"books":[`（10 字节）与 `]}`（2 字节）。这两处已在 makeHandle 用
    // startsWith/endsWith 校验过，这里切片不会越界。
    // 注意**不要**改成 Uint8Array 分块流式（实测 28ms，比解析还慢——TextEncoder 把 320KB
    // 重新编码一遍比这趟 stringify 更贵）。
    const P = BOOKS_HEAD.length;
    const parts = new Array(texts.length);
    for (let i = 0; i < texts.length; i++) parts[i] = texts[i].slice(P, texts[i].length - 2);
    body = BOOKS_HEAD + parts.join(',') + BOOKS_TAIL + JSON.stringify(trashDays) + '}';
  } else {
    body = JSON.stringify({ books: idx.books, trashDays });
  }

  memoSet('books', key, body);
  await l2Put('books', key, body);
  return booksResp(body, etag);
}

/**
 * 建书。客户端已在浏览器端完成清洗+分章。
 * body { title, author, tags[], chapters:[title...], wordCount, cleanVer }
 * 同名在架书 → duplicate=true + book 摘要（客户端引导「新建 / 更新」）
 * 返回 { id, chapterKeys, duplicate, book? }
 */
async function apiCreateBook(req, env, store) {
  const bj = await readJsonBody(req, 2 * 1024 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  // R150 P3-11：判重与落盘必须用**同一份**规范化结果。旧实现两边各做一遍 safeStr/slice ——
  // 两份会静默漂移（判重按 A、落盘按 B 时，用户看到「说重名了，建出来的名字却不一样」）。
  const input = normalizeBookInput(bj.body);
  const title = input.title;
  if (!title) return json({ error: '书名不能为空' }, 400);
  if (!input.chapters.length) return json({ error: '没有章节' }, 400);

  // #144 P3（天花板标注）：判重走全量索引（openIndex = root + K 片，K≈ceil(本数/500)）。
  // 2 万本 ≈ 41 片 → 1(root)+41(片)+固定开销已贴近 50 子请求硬顶；千本级（2 片）完全无忧。
  // 若未来书库真到万级，需按 normTitle 建辅助映射而不是全量拉——当前规模不值得为此
  // 多维护一个分片结构。
  // #145 P3-1：判重全量读 1+K（同 apiTagsList），K≥50 读不动直接 500。先探 root。
  const over = await shardCapExceeded(store);
  if (over) return json({ error: `书库分片过多（${over} 片），暂时无法新建书籍` }, 409);
  const index = await readIndex(store);
  const nt = normTitle(title);
  const dup = (index.books || []).find((b) => normTitle(b.title) === nt);
  if (dup) {
    return json({
      ok: true,
      duplicate: true,
      book: indexEntryFromMeta(dup), // index 条目字段齐全，直接复用车架摘要（多带 pinned/cleanVer，无害）
      // 占位 id：客户端若选「新建」，需要重新调用一次（本次直接返回提示）
      needCreate: true,
    });
  }

  return createBookRecord(store, input);
}

/** 建书输入的规范化（单点）：判重与落盘共用。
 *  wordCount 夹到 ≥0 —— Number(x) || 0 对 -5 返回 -5（publish 与 append 都夹了 ≥0，这里漏了），
 *  负字数会直接写进 meta 与书架摘要，前端按字数排序/统计全歪。 */
function normalizeBookInput(body) {
  const b = body && typeof body === 'object' ? body : {};
  return {
    title: safeStr(b.title, 120),
    chapters: Array.isArray(b.chapters) ? b.chapters.slice(0, CHAPTER_MAX) : [],
    author: safeStr(b.author, 60),
    note: safeStr(b.note, 500),
    tags: Array.isArray(b.tags) ? b.tags.map((t) => safeStr(t, 30)).filter(Boolean).slice(0, TAG_MAX) : [],
    wordCount: Math.max(0, Number(b.wordCount) || 0),
    cleanVer: Number(b.cleanVer) || 1,
    pinned: !!b.pinned,
  };
}

async function createBookRecord(store, input) {
  const id = newId();
  const now = Date.now();
  const chTable = input.chapters.map((t, i) => ({ key: String(i + 1), title: safeStr(t, 120) || '第' + (i + 1) + '章' }));
  const meta = {
    id,
    title: input.title,
    author: input.author,
    note: input.note,
    tags: input.tags,
    wordCount: input.wordCount,
    cleanVer: input.cleanVer,
    createdAt: now,
    updatedAt: now,
    pinned: input.pinned,
    status: 'creating',
    chapters: chTable,
  };
  // 新 id 的首次写：此刻盘上还没有这本书，不存在「并发读—改—写」面 → 刻意**不**走 mutateMeta
  // （CAS 只会白花一次读）。同类的首发路径见 apiPutChapter / apiBlob 等。
  await Promise.all([store.putText(KEY.book(id), JSON.stringify(meta)), putStatus(store, id, 'creating')]);
  return json({ ok: true, duplicate: false, id, chapterKeys: chTable.map((c) => c.key) });
}

/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { apiBooks, apiCreateBook };
