/**
 * r2novel — OPDS 目录 / 整本流式导出
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 */

import { EXPORT_MAX_CHAPTERS } from '../../public/js/shared-const.js';
import { verifyCookie } from '../core/auth.js';
import { safeEqual, json, enc, getWithEtag, tryParseJson, escXml } from '../core/base.js';
import { bruteTry, bruteClear } from '../core/brute.js';
import { KEY, KEY_IDX } from '../core/const.js';
import { readBook } from '../store/book.js';
import { openIndex } from '../store/open.js';
import { looksRoot, readIndex, indexHas } from '../store/shard.js';

async function opdsAuth(req, env, store) {
  if (await verifyCookie(req, env)) return { ok: true };
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.headers.get('authorization') || '');
  if (m) {
    const admin = env.ADMIN_PASSWORD;
    const st = admin ? await bruteTry(req, env, store) : { locked: false };
    if (st.locked) return { ok: false, status: 429, retryAfterMs: st.retryAfterMs };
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
    if (!admin || !safeEqual(pass, admin)) return { ok: false, status: 401 }; // 已在上面预留过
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

/** GET /export/<id>.txt — 整本下载（流式拼章，Basic/Cookie 皆可）
 * 只放行已发布（status='ready'）的书：半成品/更新中的书可能缺正文或正在被覆盖，
 * 不应从阅读器下载通道泄露出去。 */
async function opdsExport(req, env, store, id) {
  const auth = await opdsAuth(req, env, store);
  if (!auth.ok) return auth.status === 429 ? opdsLocked(auth.retryAfterMs) : opds401();
  // 软删只摘索引、meta 仍是 ready（2026-12-03 复查 P2）：必须确认书仍在架，
  // 否则知道 id 的人可在保留期内从 /export 把「已删除」的书整本拉走。
  const [meta, onShelf] = await Promise.all([readBook(store, id), indexHas(store, id)]);
  if (!onShelf || !meta || meta.status !== 'ready' || !Array.isArray(meta.chapters) || !meta.chapters.length) {
    return json({ error: '书不存在或不可下载' }, 404);
  }
  // Free 计划单请求 ≤50 子请求：整本流式导出逐章开 R2 流（1 章 = 1 子请求），
  // 超出剩余预算会让流在中段报错 → 客户端拿到截断/失败文件。明确拒绝并指引网页端
  // 导出（exportBookTxt 收到非 200 会自动回退到逐章拉取，网页端不受影响）。
  if (meta.chapters.length > EXPORT_MAX_CHAPTERS) {
    return json({ error: `本书 ${meta.chapters.length} 章超过整本流式导出上限（${EXPORT_MAX_CHAPTERS} 章），请在网页中使用「导出」功能` }, 409);
  }
  return new Response(pumpParts(exportParts(meta, store)), {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename*=UTF-8''${rfc5987((meta.title || 'book') + '.txt')}`,
    },
  });
}

/** GET /opds — OPDS 1.2 目录（?p=N 分页，每页 OPDS_PAGE 条；阅读器按 rel="next" 自动翻页）
 * 千本全量单 feed ≈300KB XML，第三方阅读器解析吃力 → 分页必备。feedUpdated 仍取全库最新时间。 */
const OPDS_PAGE = 100;
/** 对外与缓存副本共用的 content-type（命中路径要按同一份重包响应） */
const OPDS_CT = 'application/atom+xml; profile=opds-catalog; kind=acquisition; charset=utf-8';

async function opdsCatalog(req, env, store) {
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
  const page = Math.min(10000, Math.max(1, parseInt(new URL(req.url).searchParams.get('p'), 10) || 1));

  // ── 边缘缓存（2026-12-03）────────────────────────────────────────────────
  // 第三方阅读器会**周期性轮询** /opds，每次都要「1+K 次 R2 读 + 全量 JSON.parse + 拼 XML」
  // （千本实测 11.4ms，比人手动点还频繁）。以 root 的版本号做缓存键：成员增删必然换键，
  // 只改书名/标签（分片变、root 不变）时靠 60s TTL 兜住 —— 对订阅目录来说完全够用。
  // ⚠️ 鉴权在缓存**之前**：缓存里存的是「已通过鉴权的人能看的内容」，每次命中仍要重新验一遍
  //    cookie，所以这层缓存不构成越权面。
  // ⚠️ 键是合成的内部 URL，不是 /opds 本身：这样 CF 的边缘 HTTP 缓存不会按公开 URL 命中它
  //    （那条路径上没有任何鉴权，命中就等于把私人书目公开）。
  // 缓存不可用（本地测试 / 未部署 caches）时静默跳过，功能不受影响。
  const cache = globalThis.caches && globalThis.caches.default;
  const cacheKey =
    cache && probe && probe.etag
      ? new Request(`https://opds.internal.invalid/feed?p=${page}&v=${encodeURIComponent(probe.etag)}`)
      : null;
  if (cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      // ⚠️ 不能直接 return hit：缓存副本带的是 max-age=60（不带就存不进去），原样吐给客户端
      // 等于把私人目录交给浏览器/中间缓存留 60s —— 与本函数的承诺（返回给客户端一律 no-store）
      // 相反。命中只是省了「读+解析+拼 XML」，响应头必须重新按对外口径给。
      if (hit) {
        // ⚠️ 这里必须用模块级 OPDS_CT，不能用函数后面才声明的局部 contentType —— 那是个 TDZ
        // 陷阱：命中路径在本行求值时局部 const 还没初始化，直接 ReferenceError（缓存一命中就 500）。
        return new Response(hit.body, {
          status: hit.status,
          headers: { 'content-type': OPDS_CT, 'cache-control': 'no-store' },
        });
      }
    } catch {
      /* 缓存读失败就当没命中 */
    }
  }

  const index = probe ? await openIndex(store, { rootRaw: probe.text, rootEtag: probe.etag }) : await readIndex(store);
  if (Array.isArray(index.incomplete) && index.incomplete.length) {
    return json({ error: '索引分片不完整，OPDS 目录暂不可用；请刷新书架触发自愈' }, 503);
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
  // #144 P3：两侧口径必须一致 —— 旧写法 b 侧 updatedAt 优先、a 侧却 createdAt 优先，
  // 「a 从未更新、b 更新过」这类组合会排出与时间无关的伪序。降序（新在前）。
  const books = (index.books || []).slice().sort((a, b) => safeTs(b) - safeTs(a));
  const slice = books.slice((page - 1) * OPDS_PAGE, page * OPDS_PAGE);
  const href = (n) => (n <= 1 ? '/opds' : `/opds?p=${n}`);
  const hasNext = page * OPDS_PAGE < books.length;
  // feed 级 updated 用内容的最新时间（而非当前时间）：固定值让阅读器按条件请求判断
  // 「feed 没变化」，避免每次拉取都被误判有更新而反复全量重拉
  // 用 reduce 而非 Math.max(...spread)：超大库（十万级）spread 会抛 RangeError（调用栈溢出）
  const feedUpdated = books.length ? books.reduce((mx, b) => Math.max(mx, safeTs(b)), 0) : Date.now();
  const entry = (b) => {
    const ts = safeTs(b);
    const author = b.author ? `      <author><name>${escXml(b.author)}</name></author>\n` : '';
    const tagsOfBook = Array.isArray(b.tags) ? b.tags : [];
    const cats = tagsOfBook.map((t) => `      <category term="${escXml(t)}" label="${escXml(t)}"/>\n`).join('');
    const cc = safeNum(b.chapterCount);
    const wc = safeNum(b.wordCount);
    return `    <entry>
      <title>${escXml(b.title || '未命名')}</title>
      <id>urn:r2novel:book:${escXml(b.id)}</id>
      <updated>${new Date(ts).toISOString()}</updated>
${author}${cats}      <summary>${cc} 章 · ${wc} 字</summary>
      <link rel="http://opds-spec.org/acquisition" href="/export/${encodeURIComponent(b.id)}.txt" type="text/plain" title="下载整本 TXT"/>
    </entry>`;
  };
  const nav = [
    `  <link rel="self" href="${href(page)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    `  <link rel="start" href="/opds" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    hasNext ? `  <link rel="next" href="${href(page + 1)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>` : '',
    page > 1 ? `  <link rel="previous" href="${href(page - 1)}" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>` : '',
  ].filter(Boolean).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:r2novel:opds:p${page}</id>
  <title>私人书屋${page > 1 ? `（第 ${page} 页）` : ''}</title>
  <updated>${new Date(feedUpdated).toISOString()}</updated>
  <author><name>私人书屋</name></author>
${nav}
${slice.map(entry).join('\n')}
</feed>
`;
  if (cacheKey) {
    // 存进 Cache API 的副本**不带** no-store（带了就不让存），用 max-age 控制陈旧上限；
    // 返回给客户端的仍是 no-store，避免被中间层按公开 URL 缓存。
    try {
      await cache.put(cacheKey, new Response(xml, { headers: { 'content-type': OPDS_CT, 'cache-control': 'max-age=60' } }));
    } catch {
      /* 存不进去不影响本次响应 */
    }
  }
  return new Response(xml, {
    status: 200,
    headers: { 'content-type': OPDS_CT, 'cache-control': 'no-store' },
  });
}


/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { opdsExport, opdsCatalog };
