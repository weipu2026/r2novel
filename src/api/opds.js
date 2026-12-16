/**
 * r2novel — OPDS 目录 / 搜索 / 封面 / 整本流式导出
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 *
 * 2026-12-10：补三件阅读器实际会用到的东西 ——
 *   ① 目录/搜索的 ETag + 304（响应体一变就换 ETag，命中时 0 字节）；
 *   ② 搜索 feed（rel="search"，按书名/作者/标签过滤）；
 *   ③ 动态 SVG 封面（rel="image"/"image/thumbnail"，不占存储）；
 *   ④ 长书（>40 章）导出回退上传原件（流式，1 次 R2 读，见 opdsExport）。
 */

import { EXPORT_MAX_CHAPTERS } from '../../public/js/shared-const.js';
import { verifyCookie } from '../core/auth.js';
import { safeEqual, json, enc, getWithEtag, tryParseJson, escXml } from '../core/base.js';
import { bruteTry, bruteClear } from '../core/brute.js';
import { KEY, KEY_IDX } from '../core/const.js';
import { readBook } from '../store/book.js';
import { openIndex } from '../store/open.js';
import { looksRoot, readIndex, indexHasRoot, inTrash } from '../store/shard.js';
import { ifNoneMatch, notModified, PRIVATE_CC } from './idx-cache.js';

/* 已验证正确的口令（isolate 级，不落盘）。OPDS 一次同步 = 1 页目录 + 100 张封面 + 若干整本，
 * 每个请求都走一遍 bruteTry（预留）+ bruteClear（清零）= 2 读 2 写，光鉴权就比正文还贵。
 * ⚠️ 只缓存「已经证明正确」的值：错口令永远走完整防爆破流程，猜测上限不受影响。
 * ⚠️ 缓存的是值不是「放行开关」：每次仍做恒时比较，不能跳过比对。 */
let okPass = null;

async function opdsAuth(req, env, store, allowMemo = false) {
  if (await verifyCookie(req, env)) return { ok: true };
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.headers.get('authorization') || '');
  if (m) {
    const admin = env.ADMIN_PASSWORD;
    let pair = '';
    try {
      const bin = atob(m[1]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      pair = new TextDecoder().decode(bytes); // UTF-8 还原（中文口令也正确）
    } catch {
      return { ok: false, status: 401 };
    }
    const pass = pair.slice(pair.indexOf(':') + 1); // 用户名任意（含空），只认冒号后的口令
    // 只给 /cover 开这扇门：一次同步要拉 100 张封面，每张都走 4 次 R2 读写纯属浪费。
    // 目录/导出不开：它们必须保持「锁定期内正确口令也 429」的语义（api.test 钉着）。
    // okPass === admin：env 换了口令（新版本 isolate）时旧记忆必须立即失效
    if (allowMemo && okPass && admin && okPass === admin && safeEqual(pass, okPass)) return { ok: true };
    const st = admin ? await bruteTry(req, env, store) : { locked: false };
    if (st.locked) return { ok: false, status: 429, retryAfterMs: st.retryAfterMs };
    if (!admin || !safeEqual(pass, admin)) return { ok: false, status: 401 };
    okPass = admin; // 只在这里赋值：走到这说明口令确实对
    await bruteClear(req, store);
    return { ok: true };
  }
  return { ok: false, status: 401 };
}

const opds401 = () =>
  new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="r2novel", charset="UTF-8"' } });

const opdsLocked = (retryAfterMs) =>
  json({ error: '尝试次数过多，请稍后再试' }, 429, { 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) });

/** RFC 5987 的 ext-value 只允许 attr-char（ALPHA / DIGIT / !#$&+-.^_|~）；而 encodeURIComponent
 *  恰好**不转义** ' ( ) * —— 书名含括号时，严格实现（部分 Java/.NET 客户端、老 curl 库）会把
 *  filename* 判为非法并回退到 URL 末段，中文书名直接丢失。R150 P3-9：补上这四个字符。 */
const rfc5987 = (s) =>
  encodeURIComponent(s).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/** 探测纯文本编码：只看开头 4KB，零成本。
 *  上传原件是客户端原文件字节，中文 TXT 九成是 UTF-8 或 GBK；charset 标错的后果是整本乱码，
 *  比直接 409 更难排查（用户只会说「下载下来是乱码」）。
 *  ⚠️ decode 必须带 `{stream:true}`：4096 字节很可能正好切在多字节字符中间，不带这个选项
 *  时 fatal 会因「尾部序列不完整」抛错，把合法 UTF-8 误判成 GBK（3 字节汉字被切成 2+1 时必现）。 */
function sniffCharset(b) {
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, 4096), { stream: true });
    return 'utf-8';
  } catch {
    return 'gbk';
  }
}

/** 把异步生成器产出的字节源（Uint8Array 或 ReadableStream）按序泵成一个 ReadableStream。
 *  惰性：一段读尽才拉下一段——整本导出不会一次性打开全部章节流（尊重 R2 单请求操作上限）。 */
function pumpParts(gen) {
  const it = gen[Symbol.asyncIterator]();
  let cur = null; // 当前章 ReadableStream
  let reader = null;

  async function nextPart(controller) {
    const { done, value } = await it.next();
    if (done) {
      controller.close();
      return;
    }
    if (value instanceof Uint8Array) {
      if (value.byteLength) controller.enqueue(value);
      return; // 等下次 pull 再取下一段
    }
    cur = value;
    reader = value.getReader();
    await pumpChapter(controller);
  }
  async function pumpChapter(controller) {
    const { done, value } = await reader.read();
    if (done) {
      reader = null;
      cur = null;
      await nextPart(controller); // 读尽本段 → 立即接下一段
      return;
    }
    controller.enqueue(value); // 背压：推一块就交还，下一块由 pull 再次驱动
  }
  return new ReadableStream({
    pull(controller) {
      return reader ? pumpChapter(controller) : nextPart(controller);
    },
    cancel() {
      if (reader) {
        try {
          reader.cancel('client-abort');
        } catch {
          /* ignore */
        }
        reader = null;
      }
      if (it.return) it.return().catch(() => {});
    },
  });
}

/** 整本 TXT 的字节源序列（书头 + 逐章标题块 + 章正文流 + 结尾） */
async function* exportParts(meta, store) {
  const title = meta.title || '未命名';
  const head = `${title}\n${meta.author ? '作者：' + meta.author + '\n' : ''}共 ${meta.chapters.length} 章 · ${meta.wordCount || 0} 字\n\n`;
  yield enc.encode(head);
  let missing = 0;
  for (const c of meta.chapters) {
    yield enc.encode(`\n${c.title}\n\n`);
    const s = await store.openRead(KEY.text(meta.id, c.key));
    if (s) yield s;
    else {
      missing++;
      // 不静默跳过：第三方阅读器至少要看到缺失标记，而不是一章空白。
      yield enc.encode('【本章正文缺失】\n');
    }
  }
  if (missing) yield enc.encode(`\n[导出警告：共 ${missing} 章正文缺失，文件不完整]\n`);
  yield enc.encode('\n');
}

/** /export 与 /cover 共用的在架判定：indexHasRoot 只读 root.map（1 次读）；root 滞后/损坏时
 *  不能把 ready 书判死 —— 回收站条目是强证据，否则全量读索引确认；索引不完整（读不出）
 *  按「在架」保守放行（真值仍受鉴权保护）。
 *  ⚠️ 与 apiBookMeta 的差别：apiBookMeta 面向阅读器/上传探针，索引不完整时回 503 让客户端
 *  当「未知」处理；这里只有放行/404 两态，且响应仍受鉴权 + meta.ready + 回收站守卫，放行
 *  不泄露未上架内容，故不完整时返回 true 而不是像 apiBookMeta 那样报错。
 *  ⚠️ 不能退回 indexHas：它只在 root 缺失/损坏时回落 openIndex，root 有效但 map 漏项时
 *  直接返回 false，会把在架书误判 404。 */
async function onShelfSafe(store, id) {
  const r = await indexHasRoot(store, id);
  if (r === true) return true;
  if (await inTrash(store, id)) return false;
  const full = await readIndex(store).catch(() => null);
  if (!full || (Array.isArray(full.incomplete) && full.incomplete.length)) return true;
  return (full.books || []).some((b) => b.id === id);
}

/** GET /export/<id>.txt — 整本下载（流式拼章，Basic/Cookie 皆可）
 * 只放行已发布（status='ready'）的书：半成品/更新中的书可能缺正文或正在被覆盖，
 * 不应从阅读器下载通道泄露出去。 */
async function opdsExport(req, env, store, id) {
  const auth = await opdsAuth(req, env, store);
  if (!auth.ok) return auth.status === 429 ? opdsLocked(auth.retryAfterMs) : opds401();
  // 软删只摘索引、meta 仍是 ready（2026-12-03 复查 P2）：必须确认书仍在架，
  // 否则知道 id 的人可在保留期内从 /export 把「已删除」的书整本拉走。
  const [meta, onShelf] = await Promise.all([readBook(store, id), onShelfSafe(store, id)]);
  if (!onShelf || !meta || meta.status !== 'ready' || !Array.isArray(meta.chapters) || !meta.chapters.length) {
    return json({ error: '书不存在或不可下载' }, 404);
  }
  // Free 计划单请求 ≤50 子请求：整本流式导出逐章开 R2 流（1 章 = 1 子请求），
  // 超出剩余预算会让流在中段报错 → 客户端拿到截断/失败文件。明确拒绝并指引网页端
  // 导出（exportBookTxt 收到非 200 会自动回退到逐章拉取，网页端不受影响）。
  if (meta.chapters.length > EXPORT_MAX_CHAPTERS) {
    // 长书兜底：直接流上传原件 raw/<id>.txt。1 次 R2 读、无章数上限 ——
    // 这是唯一能在「10ms CPU + 50 子请求」双硬顶下把 2000 章整本交给阅读器的路径。
    // 代价（README 已写明，否则会被当成 bug）：内容是**上传那一刻的原文**，
    // 水印/广告还在、也不含站内做过的章节编辑；append 不写 raw，追加过的书 raw 会落后。
    // 短书不走这条路：≤40 章时站内正文（干净版）比原件更值得给。
    // ⚠️ 必须流式转发，不能 getBytes 后整块吐：50MB 原件复制一次就是几十毫秒 CPU，
    //    免费版 10ms 硬顶下直接 1102。这里只把首块（≈64KB）过一遍编码探测。
    const stream = await store.openRead(KEY.raw(id));
    if (stream) {
      const reader = stream.getReader();
      const firstRead = await reader.read();
      let head = firstRead.value || new Uint8Array(0);
      const cs = sniffCharset(head);
      // 剥 UTF-8 BOM（subarray 是视图，不复制）：留着会让部分阅读器首字显示成方块
      if (cs === 'utf-8' && head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) head = head.subarray(3);
      const body = firstRead.done
        ? head
        : new ReadableStream({
            start(c) {
              c.enqueue(head);
            },
            async pull(c) {
              const { done, value } = await reader.read();
              if (done) return c.close();
              c.enqueue(value);
            },
            cancel(reason) {
              reader.cancel(reason).catch(() => {});
            },
          });
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': `text/plain; charset=${cs}`,
          'cache-control': 'no-store',
          'content-disposition': `attachment; filename*=UTF-8''${rfc5987((meta.title || 'book') + '.txt')}`,
          // 排查用：看到 raw 就知道「为什么这本的排版/水印和站内不一样」
          'x-export-source': 'raw',
        },
      });
    }
    return json({ error: `本书 ${meta.chapters.length} 章超过整本流式导出上限（${EXPORT_MAX_CHAPTERS} 章），且没有原件可兜底，请在网页中使用「导出」功能` }, 409);
  }
  return new Response(pumpParts(exportParts(meta, store)), {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      // 整本正文不进任何缓存；目录 feed 则是 private, no-cache（要让它能发条件请求）
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename*=UTF-8''${rfc5987((meta.title || 'book') + '.txt')}`,
    },
  });
}

/* ---------------- OPDS 目录 / 搜索 ---------------- */

/** GET /opds — OPDS 1.2 目录（?p=N 分页，每页 OPDS_PAGE 条；阅读器按 rel="next" 自动翻页）
 * 千本全量单 feed ≈300KB XML，第三方阅读器解析吃力 → 分页必备。feedUpdated 仍取全库最新时间。 */
const OPDS_PAGE = 100;
/** 对外与缓存副本共用的 content-type（命中路径要按同一份重包响应） */
const OPDS_CT = 'application/atom+xml; profile=opds-catalog; kind=acquisition; charset=utf-8';

/* ETag 用「响应体的内容哈希」，不用索引指纹（2026-12-10 二次判断）：
 * 指纹要逐片 head + list，是**每个请求**的固定开销；而 Calibre/ReadEra 这类轮询客户端
 * 根本不发 If-None-Match —— 给它们加 1 个 RTT 换一个用不上的 304，方向是错的。
 * 内容哈希只在「已经拼完 XML」之后算（37KB ≈ 0.1ms），304 省的是 37KB 带宽，
 * 不省读索引的 CPU；要省 CPU 靠上面那层 60s 边缘缓存。 */

const pageOf = (url) => Math.min(10000, Math.max(1, parseInt(url.searchParams.get('p'), 10) || 1));

/** 内容哈希当 ETag（大库兜底路径）。37KB XML 的 SHA-256 在 Worker 上约 0.1ms。 */
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const safeTs = (b) => {
  const n = Number(b && (b.updatedAt || b.createdAt));
  // Date 的上限是 ±8.64e15 ms；再大的有限数会让 toISOString() 抛 RangeError，
  // 历史索引里的脏时间戳不能把整个 feed 打成 500。
  return Number.isFinite(n) && n > 0 && n <= 8640000000000000 ? n : Date.now();
};
const safeNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};

/** 条目渲染：封面 + 作者 + 标签 + 摘要 + 整本下载。
 *  封面走 /cover/<id>.svg（动态生成，见下），只认 JPEG/PNG 的客户端会忽略它 —— 无害。 */
function entryXml(b) {
  const ts = safeTs(b);
  const author = b.author ? `      <author><name>${escXml(b.author)}</name></author>\n` : '';
  const tagsOfBook = Array.isArray(b.tags) ? b.tags : [];
  const cats = tagsOfBook.map((t) => `      <category term="${escXml(t)}" label="${escXml(t)}"/>\n`).join('');
  const cc = safeNum(b.chapterCount);
  const wc = safeNum(b.wordCount);
  const cover = `/cover/${encodeURIComponent(b.id)}.svg`;
  return `    <entry>
      <title>${escXml(b.title || '未命名')}</title>
      <id>urn:r2novel:book:${escXml(b.id)}</id>
      <updated>${new Date(ts).toISOString()}</updated>
${author}${cats}      <summary>${cc} 章 · ${wc} 字</summary>
      <link rel="http://opds-spec.org/image" href="${escXml(cover)}" type="image/svg+xml"/>
      <link rel="http://opds-spec.org/image/thumbnail" href="${escXml(cover)}" type="image/svg+xml"/>
      <link rel="http://opds-spec.org/acquisition" href="/export/${encodeURIComponent(b.id)}.txt" type="text/plain" title="下载整本 TXT"/>
    </entry>`;
}

/** 拼一份 acquisition feed。q === null 表示目录（不过滤），q === '' 表示搜索空词（空结果）。 */
function buildFeed({ books, page, q, hasNext }) {
  const isSearch = q !== null;
  const qEnc = isSearch ? encodeURIComponent(q) : '';
  const href = (n) => {
    if (!isSearch) return n <= 1 ? '/opds' : `/opds?p=${n}`;
    const base = `/opds/search?q=${qEnc}`;
    return n <= 1 ? base : `${base}&p=${n}`;
  };
  const nav = [
    `  <link rel="self" href="${escXml(href(page))}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    `  <link rel="start" href="/opds" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    // OPDS 1.2 的搜索约定：href 里带 {searchTerms} 占位，客户端替换后请求
    `  <link rel="search" href="/opds/search?q={searchTerms}" type="application/atom+xml"/>`,
    hasNext ? `  <link rel="next" href="${escXml(href(page + 1))}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>` : '',
    page > 1 ? `  <link rel="previous" href="${escXml(href(page - 1))}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>` : '',
  ].filter(Boolean).join('\n');
  // feed 级 updated 用内容的最新时间（而非当前时间）：固定值让阅读器按条件请求判断
  // 「feed 没变化」，避免每次拉取都被误判有更新而反复全量重拉
  // 用 reduce 而非 Math.max(...spread)：超大库（十万级）spread 会抛 RangeError（调用栈溢出）
  const feedUpdated = books.length ? books.reduce((mx, b) => Math.max(mx, safeTs(b)), 0) : Date.now();
  const title = isSearch
    ? `私人书屋 · 搜索「${q}」${page > 1 ? `（第 ${page} 页）` : ''}`
    : `私人书屋${page > 1 ? `（第 ${page} 页）` : ''}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:r2novel:opds:${isSearch ? `search:${page}:${encodeURIComponent(q)}` : 'p' + page}</id>
  <title>${escXml(title)}</title>
  <updated>${new Date(feedUpdated).toISOString()}</updated>
  <author><name>私人书屋</name></author>
${nav}
${books.map(entryXml).join('\n')}
</feed>
`;
}

/** 目录与搜索的公共流程：鉴权 → 索引 → 过滤 → 分页 → ETag/304 → 缓存 → XML */
async function feedResponse(req, env, store, q) {
  const auth = await opdsAuth(req, env, store);
  if (!auth.ok) return auth.status === 429 ? opdsLocked(auth.retryAfterMs) : opds401();
  // ⚠️ 子请求预算（2026-10-06 审计 P2-5）：全量读索引 = 1 + K（K=分片数），而这条路径原先
  // **零预算核算**（注释只考虑了 XML 体积）→ 48 分片（≈2.4 万本）时 2 + 48 > 50 直接抛错，
  // 且 /opds 不在 handleApi 的 try 内 → 冒到 Worker 顶层，第三方阅读器订阅整体失效。
  // 超阈值直接回 409 + 可操作指引（先探 root，不额外读片）。
  const probe = await getWithEtag(store, KEY_IDX.root);
  const probed = tryParseJson(probe && probe.text);
  if (looksRoot(probed) && Number(probed.shards) > 40) {
    return json({ error: '书库过大，OPDS 目录已暂停订阅（分片数超限）。请改用网页端阅读。' }, 409);
  }
  const page = pageOf(new URL(req.url));

  // ── 边缘缓存（2026-12-03）────────────────────────────────────────────────
  // 第三方阅读器会**周期性轮询** /opds，每次都要「1+K 次 R2 读 + 全量 JSON.parse + 拼 XML」。
  // 键是 root etag + 页码 + 搜索词 + 60s TTL：成员增删必然换键，只改书名/标签时最多旧 60s
  // （对订阅目录够用；要精确就得上指纹，但那会为每个请求多付 K 次 head）。
  // ⚠️ 鉴权在缓存**之前**：缓存里存的是「已通过鉴权的人能看的内容」，每次命中仍要重新验一遍。
  // ⚠️ 键是合成的内部 URL，不是 /opds 本身：这样 CF 的边缘 HTTP 缓存不会按公开 URL 命中它
  //    （那条路径上没有任何鉴权，命中就等于把私人书目公开）。
  const cache = globalThis.caches && globalThis.caches.default;
  // ⚠️ 键必须区分「目录」与「搜索空词」：两者 q 都是空串，共用一个键会让空搜索**命中目录副本**，
  // 把「搜索无结果」变成「返回全库」—— 正是 opdsSearch 明确要避免的退化（2026-12-10 审计）。
  // '~' 不会被 encodeURIComponent 产出，所以 '~'（目录）与 'q…'（搜索）不会撞。
  const qKey = q === null ? '~' : 'q' + encodeURIComponent(q);
  const cacheKey =
    cache && probe && probe.etag
      ? new Request(`https://opds.internal.invalid/feed?p=${page}&k=${qKey}&v=${encodeURIComponent(probe.etag)}`)
      : null;
  if (cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      // ⚠️ 不能直接 return hit：缓存副本带的是 max-age=60（不带就存不进去），原样吐给客户端
      // 等于把私人目录交给浏览器/中间缓存留 60s。命中只是省了「读+解析+拼 XML」，响应头必须
      // 重新按对外口径给。
      // ⚠️ 这里必须用模块级 OPDS_CT，不能用函数后面才声明的局部 contentType —— 那是个 TDZ
      // 陷阱：命中路径在本行求值时局部 const 还没初始化，直接 ReferenceError（缓存一命中就 500）。
      if (hit) {
        // 缓存副本里带着上一次算好的 ETag（put 时一并存）→ 条件请求可以直接 304，
        // 既不用读索引，也不用回 56KB。缺 ETag（旧副本）时退回普通 200。
        const hitTag = hit.headers.get('etag');
        if (hitTag && ifNoneMatch(req, hitTag)) return notModified(hitTag);
        const h = { 'content-type': OPDS_CT, 'cache-control': PRIVATE_CC };
        if (hitTag) h.etag = hitTag;
        return new Response(hit.body, { status: hit.status, headers: h });
      }
    } catch {
      /* 缓存读失败就当没命中 */
    }
  }

  const index = probe ? await openIndex(store, { rootRaw: probe.text, rootEtag: probe.etag }) : await readIndex(store);
  if (Array.isArray(index.incomplete) && index.incomplete.length) {
    return json({ error: '索引分片不完整，OPDS 目录暂不可用；请刷新书架触发自愈' }, 503);
  }
  // #144 P3：两侧口径必须一致 —— 旧写法 b 侧 updatedAt 优先、a 侧却 createdAt 优先，
  // 「a 从未更新、b 更新过」这类组合会排出与时间无关的伪序。降序（新在前）。
  let books = (index.books || []).slice().sort((a, b) => safeTs(b) - safeTs(a));
  if (q !== null) {
    const nq = q.toLowerCase();
    books = nq
      ? books.filter((b) => {
          if (!b) return false;
          if (String(b.title || '').toLowerCase().includes(nq)) return true;
          if (String(b.author || '').toLowerCase().includes(nq)) return true;
          return Array.isArray(b.tags) && b.tags.some((t) => String(t || '').toLowerCase().includes(nq));
        })
      : []; // 空搜索词 = 空结果（返回全库会让「搜索」变成第二个目录）
  }
  const slice = books.slice((page - 1) * OPDS_PAGE, page * OPDS_PAGE);
  const hasNext = page * OPDS_PAGE < books.length;
  const xml = buildFeed({ books: slice, page, q, hasNext });

  // 内容哈希当 ETag：body 一致就一定同值（不存在 salt 漏项那类问题），
  // 客户端带回来的校验器与服务端算的必然可比。
  const etag = '"' + (await sha256Hex(xml)) + '"';
  if (ifNoneMatch(req, etag)) return notModified(etag);
  if (cacheKey) {
    // 存进 Cache API 的副本**不带** no-store（带了就不让存），用 max-age 控制陈旧上限；
    // 返回给客户端的仍是 private, no-cache，避免被中间层按公开 URL 缓存。
    try {
      // 副本必须带上 etag：命中路径要靠它判断 304（Cache API 会原样保存响应头）
      await cache.put(cacheKey, new Response(xml, { headers: { 'content-type': OPDS_CT, 'cache-control': 'max-age=60', etag } }));
    } catch {
      /* 存不进去不影响本次响应 */
    }
  }
  return new Response(xml, {
    status: 200,
    headers: { 'content-type': OPDS_CT, 'cache-control': PRIVATE_CC, etag },
  });
}

async function opdsCatalog(req, env, store) {
  return feedResponse(req, env, store, null);
}

/** GET /opds/search?q=…&p=N — 搜索 feed（书名 / 作者 / 标签，大小写不敏感）。
 * 不另建索引：过滤在已读入的 books 上做，成本与目录同阶。 */
function opdsSearch(req, env, store) {
  const q = (new URL(req.url).searchParams.get('q') || '').trim().slice(0, 80);
  return feedResponse(req, env, store, q);
}

/* ---------------- 动态封面 ---------------- */

const COVER_W = 600;
const COVER_H = 800;
/** 全角字符按 1em、半角按 0.56em 估宽（不引字体度量，够用且零依赖）；emoji 等辅助平面字符按 1em。 */
const charEm = (ch) =>
  ch.codePointAt(0) > 0xffff || /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/.test(ch) ? 1 : ch === ' ' ? 0.34 : 0.56;

/** 书名折行：最多 maxLines 行、每行 maxEm，溢出用省略号。 */
function wrapTitle(title, maxEm = 7.2, maxLines = 5) {
  const s = String(title || '').trim() || '未命名';
  // ⚠️ 按**码点**遍历（Array.from）：emoji 是代理对，用 s[i] 按 UTF-16 单元切会把一个 emoji
  //    劈成两半，行尾留孤立代理项，编码成 UTF-8 后变成 U+FFFD（封面显示 `�`）。
  const cps = Array.from(s);
  const lines = [];
  let cur = '';
  let w = 0;
  let i = 0;
  for (; i < cps.length; i++) {
    const ch = cps[i];
    const cw = charEm(ch);
    if (w + cw > maxEm && cur) {
      lines.push(cur);
      cur = '';
      w = 0;
      if (lines.length === maxLines) break;
    }
    cur += ch;
    w += cw;
  }
  if (lines.length < maxLines) {
    if (cur) lines.push(cur);
    return lines;
  }
  // 已经满行：还有剩余就截断最后一行加省略号；正好放完则不动
  // ⚠️ 截断同样按码点切（Array.from），否则末字是 emoji 时会切掉低代理项、留下孤立高代理项。
  if (cur || i < cps.length) lines[maxLines - 1] = Array.from(lines[maxLines - 1]).slice(0, -1).join('') + '…';
  return lines;
}

/** 由 id 稳定派生色相：同一本书每次封面颜色一致，且不同书分散。
 *  ⚠️ 不能用 `h*31 + c`：顺序 id（c1/c2/c3）只差最后一位，取模后色相几乎相同，
 *  书架上一排封面会像同一个模板（实测 238/239/240）。用 FNV-1a + 两轮雪崩打散。 */
function coverHue(id) {
  let h = 0x811c9dc5;
  for (const ch of String(id)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return h % 360;
}

/** 生成 600×800 的 SVG 封面。只用书名/作者，不读正文、不落存储。 */
function renderCover(meta) {
  const hue = coverHue(meta.id);
  const bg = `hsl(${hue} 42% 26%)`;
  const accent = `hsl(${hue} 62% 58%)`;
  const title = String(meta.title || '').trim() || '未命名';
  const author = String(meta.author || '').trim();
  const lines = wrapTitle(title);
  const fs = lines.length <= 2 ? 72 : lines.length === 3 ? 64 : 56;
  const lh = Math.round(fs * 1.32);
  const startY = Math.round(COVER_H / 2 - ((lines.length - 1) * lh) / 2 - (author ? 20 : 0));
  const titleSvg = lines
    .map((line, i) => `    <text x="56" y="${startY + i * lh}" font-size="${fs}" fill="#f6f4ee">${escXml(line)}</text>`)
    .join('\n');
  const authorSvg = author
    ? `  <text x="56" y="${COVER_H - 64}" font-size="26" fill="#f6f4ee" fill-opacity="0.72">${escXml(author)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_W}" height="${COVER_H}" viewBox="0 0 ${COVER_W} ${COVER_H}" role="img" aria-label="${escXml(title)}">
  <rect width="${COVER_W}" height="${COVER_H}" fill="${bg}"/>
  <rect width="${COVER_W}" height="10" fill="${accent}"/>
  <g font-family="'Noto Serif CJK SC','Source Han Serif SC','Songti SC',serif" font-weight="600">
${titleSvg}
  </g>
${authorSvg}
</svg>
`;
}

/** GET /cover/<id>.svg — 动态封面（Basic/Cookie 皆可）。
 * 与 /export 同一在架判据：草稿/更新中/已软删的书不给封面（否则等于泄露书名）。 */
async function opdsCover(req, env, store, id) {
  const auth = await opdsAuth(req, env, store, true);
  if (!auth.ok) return auth.status === 429 ? opdsLocked(auth.retryAfterMs) : opds401();
  const [meta, onShelf] = await Promise.all([readBook(store, id), onShelfSafe(store, id)]);
  if (!onShelf || !meta || meta.status !== 'ready') return json({ error: '封面不存在' }, 404);
  return new Response(renderCover(meta), {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      // 封面只由书名/作者决定：允许浏览器缓存 1 小时，改书名最多旧 1 小时，可接受
      'cache-control': 'private, max-age=3600',
    },
  });
}

/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { opdsExport, opdsCatalog, opdsSearch, opdsCover };
