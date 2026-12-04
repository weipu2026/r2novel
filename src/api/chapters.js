/**
 * r2novel — 章节增删改查 / 上传 / 发布
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 */

import { MAX_CHAPTER_BYTES, BULK_CHAPTER_BATCH, MAX_UPLOAD_BYTES, CHAPTER_MAX, TAG_MAX } from '../../public/js/shared-const.js';
import { countWords as wordsOf, normTitle } from '../../public/js/shared-text.js';
import {
  dropBody,
  json,
  readBodyBytes,
  enc,
  readJsonBody,
  getWithEtag,
  tryParseJson,
  mutateMeta,
  metaFail,
  putIf,
} from '../core/base.js';
import { KEY, ORPHAN_BATCH, IDX_SAVE_TRIES, IDX_SHARD_MAX } from '../core/const.js';
import { readBook, putStatus } from '../store/book.js';
import { indexEntryFromMeta } from '../store/entry.js';
import { sweepOrphansBatch, sweepOrphans } from '../store/gc.js';
import { openIndex } from '../store/open.js';
import { inTrash, indexHas, indexHasRoot, safeStr, readTrash, readIndex, newId, IDX_SHARD_CAP } from '../store/shard.js';

async function apiPutChapter(req, env, store, id, key) {
  const meta = await readBook(store, id);
  if (!meta) {
    await dropBody(req);
    return json({ error: '书不存在' }, 404);
  }
  if (meta.status === 'ready') {
    await dropBody(req);
    return json({ error: '书已发布，请改用章节编辑接口' }, 409);
  }
  // #145 P3-3：半成品书被软删后（条目在 trash 等 purge）续传的正文会被 purge 一并删掉 —— 白写
  if (await inTrash(store, id)) {
    await dropBody(req);
    return json({ error: '书已删除，无法续传正文' }, 409);
  }
  // 只放行章表内 key：建书/更新期往表外 key 塞正文会生成「publish 后无人认领」的孤儿对象
  if (!(Array.isArray(meta.chapters) ? meta.chapters : []).some((c) => c.key === key)) {
    await dropBody(req);
    return json({ error: '章节不在章表中' }, 404);
  }
  const max = Number(env.MAX_CHAPTER) || MAX_CHAPTER_BYTES;
  // 有界读取（含声明值快速拒绝）：旧实现先 req.arrayBuffer() 整体读入再判大小，超限时内存已吃满
  let buf;
  try {
    buf = await readBodyBytes(req, max);
  } catch (e) {
    if (e && (e.message === '请求体超过上限' || e.message === '解压后超过上限')) return json({ error: '章节超过上限' }, 413);
    return json({ error: '章节内容读取失败' }, 400);
  }
  const text = new TextDecoder().decode(buf);
  const words = wordsOf(text);
  await store.putText(KEY.text(id, key), text);
  return json({ ok: true, words });
}

/** 批量上传正文（连续上传优化）：一次读 meta + 批量写。
 * 请求数从「每章 1 个」降到「每 BULK_CHAPTER_BATCH 章 1 个」（Free 计划硬配额是请求数/天），
 * 单章 PUT 保留兼容。规则与单章一致：只放行 creating、只收章表内 key、每章 ≤ MAX_CHAPTER。
 * 全部校验通过后才落盘，避免超限造成半批次写。最坏子请求 = 2 读（meta + inTrash 的
 * trash，#145 P3-3 起多一次）+ BULK_CHAPTER_BATCH 并发写 = 42（≤50）。 */
async function apiPutChapters(req, env, store, id) {
  const T0 = Date.now();
  const maxTotal = 16 * 1024 * 1024; // 单批正文字节护栏（body/内存）
  // 解压护栏 36MB：正文 ≤16MB，但 JSON 转义在「纯 ASCII + 高频换行」正文上最坏逐字节翻倍
  //（\n → \\n，16MB → 32MB）+ 键名/结构开销 —— 旧值 24MB 会把这类**合法**批次误拒成 413
  //（2026-10-01 审计复算：16×2=32 > 24，原注释「最坏翻倍也已覆盖」与数学不符）。挡 gzip 炸弹不变。
  // 走 readJsonBody：它把 `null` / 标量 JSON 一起兜成空对象（2026-12-03 审计）。
  // 裸 JSON.parse('null') 不抛、返回 null，随后 body.chapters 会抛 TypeError → 500。
  const parsed = await readJsonBody(req, 36 * 1024 * 1024);
  if (parsed.err) return json({ error: parsed.err === '请求体过大' ? '请求体过大' : '无效的请求体' }, parsed.status);
  const body = parsed.body;
  const list = Array.isArray(body.chapters) ? body.chapters : [];
  if (!list.length) return json({ error: '没有章节' }, 400);
  if (list.length > BULK_CHAPTER_BATCH) return json({ error: `单批最多 ${BULK_CHAPTER_BATCH} 章` }, 413);
  const meta = await readBook(store, id);
  const tMeta = Date.now() - T0;
  if (!meta) return json({ error: '书不存在' }, 404);
  if (meta.status === 'ready') return json({ error: '书已发布，请改用章节编辑接口' }, 409);
  // #145 P3-3：同 apiPutChapter —— 被软删等 purge 的半成品书，批量续传的正文同样是白写
  if (await inTrash(store, id)) return json({ error: '书已删除，无法续传正文' }, 409);
  const table = new Set((Array.isArray(meta.chapters) ? meta.chapters : []).map((c) => c.key));
  const max = Number(env.MAX_CHAPTER) || MAX_CHAPTER_BYTES;
  const items = [];
  let total = 0;
  for (const it of list) {
    const key = String((it && it.key) != null ? it.key : ''); // 防御 null 元素（旧版写法会在 it=null 时读 it.key 崩溃）
    if (!table.has(key)) return json({ error: `章节 ${key} 不在章表中` }, 404);
    const text = it && typeof it.text === 'string' ? it.text : '';
    const size = enc.encode(text).byteLength;
    total += size;
    if (size > max || total > maxTotal) return json({ error: '章节超过上限' }, 413);
    items.push({ key, text });
  }
  // 批内并发写：子请求数不变（仍 ≤BULK_CHAPTER_BATCH），耗时从串行 N×RTT 降为一次并发
  const T1 = Date.now();
  await Promise.all(items.map((it) => store.putText(KEY.text(id, it.key), it.text)));
  const tPut = Date.now() - T1;
  // 响应不带逐章 words：前端只用 count，而对 ≤12MB 批正文逐章跑正则统计是纯 CPU 浪费
  // （规模化后每本书几十批，累计可省数秒 CPU——Free 计划 10ms CPU/请求的贴边场景）。
  // 字数入库时信任客户端 cleaner 统计，与 publish 同一策略。
  // t 为服务端分阶段耗时（meta 读一段含 body 解压/解析；批内并发写正文），与 publish 的 t 字段同用途：慢链路诊断。
  // put 的耗时形态可区分「并发写被分波排队」（减批有救）vs「单次 R2 写本身慢」（减批反亏）。
  return json({ ok: true, count: items.length, t: { meta: tMeta, put: tPut, total: Date.now() - T0 } });
}

/** 上传原件（原始字节留档，重洗/恢复依据）。前端大文件 gzip 传输（x-content-gzip 标记）：
 * 解压护栏 = MAX_UPLOAD（解压产物超限即中断流，防 gzip 炸弹），解压后按明文落盘——
 * 存储格式不变（重洗读原件零改动，旧数据天然兼容）。 */
async function apiPutRaw(req, env, store, id) {
  // R150 P3-6：补齐另两个正文端点（apiPutChapter / apiUpdateChapters）都有的三道守卫。旧实现
  // 只校验 id 形状 —— 任意合法 id 都能写一份 ≤50MB 的原件：书不存在 → 白占空间，还会在
  // 「检查残留」里留下一份无法归属的 raw 对象；书在回收站 → purge 连 raw 一起删（白传）；
  // 书已发布 → 原件与章表从此不对版，「重新清洗」会用过期原件覆盖整本正文。
  // 上传时序保证不误伤：两条上传链路都是先 create / updateChapters（置 creating）再传原件。
  const meta = await readBook(store, id);
  if (!meta) {
    await dropBody(req);
    return json({ error: '书不存在' }, 404);
  }
  if (meta.status === 'ready') {
    await dropBody(req);
    return json({ error: '书已发布，请先用「更新已有书」上传' }, 409);
  }
  if (await inTrash(store, id)) {
    await dropBody(req);
    return json({ error: '书已删除，无法上传原件' }, 409);
  }
  const max = Number(env.MAX_UPLOAD) || MAX_UPLOAD_BYTES;
  // 声明值/流式超限都在 readBodyBytes 内处理（含 413 映射），此处不再自行 dropBody 排空——
  // 排空超大体等于把它读进内存，反而制造 OOM 面
  let buf;
  try {
    buf = await readBodyBytes(req, max);
  } catch (e) {
    if (e && (e.message === '解压后超过上限' || e.message === '请求体超过上限')) return json({ error: `原件超过上限 ${(max / 1048576) | 0}MB` }, 413);
    if (e && e.message === '请求体解压失败') return json({ error: '原件解压失败' }, 400);
    return json({ error: '原件读取失败' }, 400);
  }
  if (!buf.byteLength) return json({ error: '空文件' }, 400);
  await store.putBytes(KEY.raw(id), new Uint8Array(buf));
  return json({ ok: true, size: buf.byteLength });
}

/** 取原件（重洗用；前端用 cleaner 重新处理） */
async function apiRawGet(store, id) {
  // 与目录/正文同一判据（2026-12-03 复查 P2）：已发布书必须仍在架；creating 草稿
  // 尚未进索引，但上传链路的重洗需要原件，按 meta.status 放行。
  if (!(await indexHasRoot(store, id))) {
    const meta = await readBook(store, id);
    if (!meta) return json({ error: '原件不存在' }, 404);
    // 已软删的 creating 草稿：meta 仍是 creating，但回收站条目已存在，purge 随时会删原件。
    // 必须与章节/meta 一样 404，不能让直链继续读到「已删除」书的原件。
    if (await inTrash(store, id)) return json({ error: '原件不存在' }, 404);
    if (meta.status === 'creating') {
      // 草稿尚未进索引，上传链路的重洗需要原件，放行。
    } else if (meta.status === 'ready') {
      // root.map 滞后/损坏：ready 书先经全量索引确认仍在架，避免误判删除。
      const full = await readIndex(store).catch(() => null);
      if (!full || (Array.isArray(full.incomplete) && full.incomplete.length)) {
        return json({ error: '索引暂不可用，请稍后重试' }, 503);
      }
      const exists = (full.books || []).some((b) => b.id === id);
      if (!exists) return json({ error: '原件不存在' }, 404);
    } else {
      return json({ error: '原件不存在' }, 404);
    }
  }
  const buf = await store.getBytes(KEY.raw(id));
  if (buf == null) return json({ error: '原件不存在' }, 404);
  return new Response(buf, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
}

/** append 幂等令牌的**章节签名**（#145 复验 R1）：客户端令牌只由文件内容派生
 * （SHA-256 前 8 字节），覆盖不到「同一文件改分章再重试」——同令牌命中回放早退分支时，
 * 老 keys 回给新 chapters：客户端 startKeyIdx = 旧keys数 − 新章数 把新正文写到老章上
 * （老章被覆写），队尾新章拿不到 key（阅读 404）。签名随 meta.pending 登记，回放时比对；
 * 不一致 → 409 指路「整本替换」（replace 不依赖令牌，天然 covers 这种重试）。 */
const batchSig = (arr) => {
  let h = 5381; // djb2：非加密散列，防「无意撞车」不防恶意构造（令牌本身也只是稳定性用途）
  const list = Array.isArray(arr) ? arr : [];
  for (const t of list) {
    const str = String(t);
    for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
    h = ((h * 33) ^ 10) >>> 0; // 章间分隔符：防 ['ab','c'] 与 ['a','bc'] 同哈希
  }
  return list.length + ':' + h.toString(16);
};

/** 进度迁移的统一写法（R150 P2-1）：读—判—**条件写**，冲突重读重判，updatedAt 每次现取。
 * 旧的三条路径（replace 迁移 / 插章 / 删章）各自 getText → putText **无条件覆盖**：读者正读到
 * 这一章（apiProgressPut 每次换章都写）时整份覆盖掉那次写入 —— 阅读位置莫名跳回/跳前进；
 * updatedAt 若取请求开始时刻还会比盘上值更旧，时间轴倒退让进度 OCC 的 baseAt 判据失效。
 * 重试用尽 → 放弃迁移（在线写优先于迁移）。map(p) 返回新进度，或 null（= 不需要改，别碰盘）。 */
async function migrateProgress(store, id, map) {
  for (let attempt = 0; ; attempt++) {
    let p = null;
    let etag;
    try {
      const got = await getWithEtag(store, KEY.progress(id));
      etag = got ? got.etag : null;
      if (got && got.text) p = JSON.parse(got.text);
    } catch {
      return; // 无进度 / 损坏 → 不迁移
    }
    if (!p || !Number.isFinite(p.ch)) return;
    const next = map(p);
    if (!next) return;
    const res = await putIf(store, KEY.progress(id), JSON.stringify(next), etag);
    if (res.ok) return;
    if (attempt + 1 >= IDX_SAVE_TRIES) return;
  }
}


/**
 * 更新已有书章节表（DR-06）。POST /api/books/:id/chapters
 * body { op:'replace'|'append', chapters:[title...], wordCount?, cleanVer?, title?, author?, tags? }
 * - replace：章节表整体重建（新章用 newId 生成新 key，客户端随后重传全部正文）；进度按同名标题尽力保留
 * - append ：旧章保留，新章 key 从旧章数+1 续接（连载补新章）
 * 都会置 status='creating'（publish 前暂不可读），cleanVer+1 使缓存失效。
 */
/** replace 前的完整可恢复快照。
 *
 * replace 不再复用旧章表的 1..N key：新章一律用 newId()，旧正文在发布成功前保持原样。
 * 快照只保留「rollback 需要恢复」的字段，不复制 pending / orphans 这类内部状态。
 * 首次 replace 写进 meta.prev；后续 replace 保留最早的快照（原书），这样连续重试也不丢原书。
 */
function replaceSnapshot(meta) {
  const chapters = Array.isArray(meta.chapters) ? meta.chapters : [];
  const wc = Number(meta.wordCount);
  const cv = Number(meta.cleanVer);
  return {
    title: meta.title,
    author: meta.author,
    note: meta.note,
    tags: Array.isArray(meta.tags) ? meta.tags.slice() : [],
    chapters: chapters.map((c) => ({
      key: c.key,
      title: c.title,
      ...(Number.isFinite(Number(c.words)) ? { words: Math.max(0, Math.floor(Number(c.words))) } : {}),
    })),
    chapterCount: chapters.length,
    wordCount: Number.isFinite(wc) ? Math.max(0, Math.floor(wc)) : 0,
    cleanVer: Number.isInteger(cv) && cv > 0 ? cv : 1,
    pinned: !!meta.pinned,
    finished: !!meta.finished,
    status: meta.status === 'ready' ? 'ready' : meta.status,
  };
}

async function apiUpdateChapters(req, env, store, id) {
  const bj = await readJsonBody(req, 2 * 1024 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  const body = bj.body;
  // R150 P3-1：op 缺字段时按 replace 兜底（老客户端兼容），但**显式给了值就必须合法**。
  // 旧实现把拼错的值（'apend'）也当 replace = 整表重建 + 进度迁移，与 /api/books/batch 对
  // action 的严格白名单不一致，而这里的后果更重：用户本想「追加」却把全书章表重建了。
  if (body.op !== undefined && body.op !== 'append' && body.op !== 'replace') {
    return json({ error: 'op 只能是 append 或 replace' }, 400);
  }
  const op = body.op === 'append' ? 'append' : 'replace';
  const chapters = Array.isArray(body.chapters) ? body.chapters.slice(0, CHAPTER_MAX) : [];
  if (!chapters.length) return json({ error: '没有章节' }, 400);
  // #145 P2-9：append 幂等令牌（客户端按文件内容哈希派生的稳定值）。「章表已追加、正文 bulk
  // 上传失败」之后用户重试会再选「追加」→ 服务端不幂等 → 章表尾部又追加同一批 → 书架两套
  // 相同章节、第一套全是空壳（阅读 404），且 creating 态的书进不了编辑器，只能整本 replace
  // 重传自救。令牌随 CAS 落到 meta.pending，同令牌再来直接回放已登记的 keys。
  // ⚠️ 令牌只覆盖文件字节、不覆盖章节划分（R1）：回放要核对 batchSig，同一文件改过拆分
  // 再重试必须拒绝回放（指路 replace），否则新正文覆写老章、队尾新章阅读 404。
  const batch = typeof body.batch === 'string' && /^[0-9a-f]{16}$/.test(body.batch) ? body.batch : '';

  if (!(await indexHas(store, id))) return json({ error: '书不在书架（可能已删除或未发布）' }, 404);

  const gotCh = await getWithEtag(store, KEY.book(id));
  const meta = gotCh ? tryParseJson(gotCh.text) : null;
  if (!meta) return json({ error: '书不存在' }, 404);
  const oldCh = Array.isArray(meta.chapters) ? meta.chapters : [];
  // replace 的进度迁移必须使用**最终 CAS 成功那一版**的旧章表。入口这份快照只用于阶段 A
  // 的活键保护；若在 CAS 前被并发 append/delete 改过，拿入口标题去匹配新表会迁移到错误章节。
  let casOldTitles = null;
  let casOldCount = 0;
  // replace 会保留一份 meta.prev（原书快照）。这份快照里的旧 key 在 rollback 时还要复活，
  // 阶段 A 的活键防御必须把它们也算进去，否则连续 replace 的第二次会把原书正文当孤儿删掉。
  const backupKeys = Array.isArray(meta.prev?.chapters) ? meta.prev.chapters.map((c) => c.key) : [];

  // 阶段 A（副作用，只做一次）：先清一批孤儿正文释放 key 空间。删除幂等；清不掉的会留在
  // sweptA.left 里，由下面的变换**避让它们的 key**——否则新章正文会被后续 sweep 当成孤儿删掉，
  // 而章表仍引用它们 → 阅读 404（#139 实测：60 章 replace 成 10 章后直接 append 50 章，丢 24 章）。
  // replace 的新 key 是 newId()，不与旧 key 冲突；但阶段 A 仍需同时保护「当前表」与
  // 「meta.prev 原书快照」引用的正文：后者在 rollback 时还要用。
  const sweepLive = Array.from(new Set([...oldCh.map((c) => c.key), ...backupKeys]));
  // 正确做法：只清**已登记**的孤儿；被新表挤掉的旧章由阶段 C 的 cand 登记进 mm.orphans
  // （CAS 成功后才落盘），再由 publish / apiBookMeta 的惰性清扫删除。与 #144 P3 在
  // apiDeleteChapter 里「删正文挪到 CAS 之后」是同一条纪律。
  const preKeys = new Set(Array.isArray(meta.orphans) ? meta.orphans : []);
  // ⚠️ 上限一律 ORPHAN_BATCH，append 也不例外（2026-10-06 审计 P1-4）。曾对 append 传
  // Infinity「一次清完」，但每章一次 store.delete 就是一个**子请求**：300 章书 replace 成
  // 3 章（orphans≈273）后点「追加章节」→ 单请求发 276 个 delete → 撞穿 50 硬顶 → 500，
  // 且 mutateMeta 从未执行、章表不变（用户只看到「追加失败」）。
  // 正确性不依赖「一批删完」：下面的 append key 起点已把 sweptA.left 纳入 maxNum 避让，
  // 清不完的 key 会被避让并留在 mm.orphans 里续清。
  const sweptA = await sweepOrphansBatch(store, id, Array.from(preKeys), ORPHAN_BATCH, sweepLive);

  // 阶段 B 已挪到 CAS 成功之后（#144 P3）：replace 的进度迁移原先放在 CAS **之前**，
  // mutateMeta 因冲突 409/重试耗尽未生效时进度却已被改写（同名迁移失败还压回第 1 章）
  // —— 章表没变、阅读进度先丢了。CAS 成功后才迁移，失败路径零副作用。

  // 阶段 C：CAS 变换（纯内存；冲突时会被**重放** —— 所有结果都从 meta 现推，绝不增量叠加）
  // R1：章节签名与令牌一起登记/回放比对（见 batchSig）——只哈希文件字节的令牌拦不住
  // 「同一文件改分章再重试」，那种重试回放老 keys 会把新正文写进老章、队尾新章 404。
  const sig = batchSig(chapters);
  const m = await mutateMeta(
    store,
    id,
    (mm) => {
      const cur = Array.isArray(mm.chapters) ? mm.chapters : [];
      // 记录本次 CAS 尝试看到的旧章表；CAS 成功后这里就是迁移起点（见上方 casOldTitles）。
      casOldTitles = cur.map((c) => c.title);
      casOldCount = cur.length;
      if (op === 'append') {
        // 同令牌重放（#145 P2-9）：上一次尝试已把这批章追加进章表（pending 登记了当时的全量
        // keys），只是正文没传完 → 这次不再追加、不重复计字数，直接把当时那批 keys 回给客户端
        // 续传正文。判据落在盘面（mm.pending）上，天然抗重放与并发。
        if (batch && mm.pending && mm.pending.batch === batch && Array.isArray(mm.pending.keys)) {
          // R1：回放前核对章节签名。不一致说明客户端换过拆分（或换了文件撞了哈希）——
          // 回放老 keys 会让新正文覆写老章、队尾新章拿不到 key（阅读 404）→ 拒绝并指路
          // 整本替换（replace 全量重写章表，不依赖令牌，覆盖这种重试）。
          if (mm.pending.sig !== sig) {
            return { abort: json({ error: '章节划分与上次上传不一致，请改用「整本替换」重试' }, 409) };
          }
          // 章表必须仍是登记 pending 时的那一版。并发 append/delete/replace 之后，
          // pending.keys 的位置已不能对应当前章表；再回放会让客户端把正文写到错章的 key 上。
          const curKeys = cur.map((c) => c.key);
          if (curKeys.length !== mm.pending.keys.length || curKeys.some((k, i) => k !== mm.pending.keys[i])) {
            return { abort: json({ error: '章表已被其他操作修改，请改用「整本替换」重试' }, 409) };
          }
          return { out: mm.pending.keys.slice() };
        }
        // key 起点在**当前盘面**上重算：并发 append 过的话，沿用旧起点会撞 key（新正文覆盖旧章）。
        // 起点取「现有数字 key 最大值 +1」与「章数+1」的较大者：就地删除会让数字 key 变稀疏
        // （如 [1,3]），只按章数推算会撞上已存在的 key。孤儿 key 一并避让（见阶段 A）。
        let maxNum = 0;
        for (const c of cur) {
          const n = Number(c.key);
          if (Number.isInteger(n) && n > maxNum) maxNum = n;
        }
        for (const k of [...(Array.isArray(mm.orphans) ? mm.orphans : []), ...sweptA.left]) {
          const n = Number(k);
          if (Number.isInteger(n) && n > maxNum) maxNum = n;
        }
        // R150 P3-5：append 也要复核单本上限。chapters 已按 CHAPTER_MAX 截断，但**累加后**的
        // 总章数从来没人查 —— create / replace 都截断，只有 append 能让章表无限增长。
        // ⚠️ 判据必须在上面令牌回放分支**之后**：回放时 cur 已含上次追加的那批，会误判超限。
        if (cur.length + chapters.length > CHAPTER_MAX) {
          return { abort: json({ error: '章节数超过上限（' + CHAPTER_MAX + ' 章）', count: cur.length }, 409) };
        }
        const startKey = Math.max(cur.length + 1, maxNum + 1);
        const add = chapters.map((t, i) => ({ key: String(startKey + i), title: safeStr(t, 120) || '第' + (startKey + i) + '章' }));
        mm.chapters = cur.concat(add);
        // 登记本批次（#145 P2-9）：publish 成功时清除；期间同令牌重放走上面的早退分支。
        if (batch) mm.pending = { batch, keys: mm.chapters.map((c) => c.key), sig };
      } else {
        delete mm.pending; // replace 全量重写章表：旧批次的半成品登记一并作废
        // 上一轮已发布成功后留下的 prev 不再是「待回滚的原书」，它只是延迟清理的快照：
        // 丢掉它，但把 key 转入 orphans，交给 publish 后的惰性清扫。若当前仍是 creating，
        // 则保留最早的快照 —— 连续 replace/重试不能把「原书」覆盖成半成品。
        const stalePrevKeys = mm.status === 'ready' && Array.isArray(mm.prev?.chapters)
          ? mm.prev.chapters.map((c) => c.key)
          : [];
        if (mm.status === 'ready') delete mm.prev;
        if (!mm.prev || !Array.isArray(mm.prev.chapters)) mm.prev = replaceSnapshot(mm);
        // replace 使用 newId()，绝不复用旧章表的 1..N key：旧正文在 publish 成功前保持原样，
        // 任何一批正文失败都不会污染旧书；rollback 直接恢复 prev，正文与章表一起回来。
        const newCh = chapters.map((t, i) => ({ key: newId(), title: safeStr(t, 120) || '第' + (i + 1) + '章' }));
        mm.chapters = newCh;
        // 孤儿登记：并上「并发 writer 已登记的」+「本次没清掉的」+「当前表」+「原书快照」。
        // 原书快照的 key 在 rollback 时还要复活，必须保守保留；publish 成功后才允许清扫。
        const live = new Set(newCh.map((c) => c.key));
        const prevKeys = Array.isArray(mm.prev?.chapters) ? mm.prev.chapters.map((c) => c.key) : [];
        const cand = new Set([
          ...(Array.isArray(mm.orphans) ? mm.orphans : []),
          ...sweptA.left,
          ...cur.map((c) => c.key),
          ...prevKeys,
          ...stalePrevKeys,
        ]);
        for (const k of live) cand.delete(k);
        for (const k of sweptA.swept) cand.delete(k);
        if (cand.size) mm.orphans = Array.from(cand);
        else delete mm.orphans;
      }
      if (body.title !== undefined) mm.title = safeStr(body.title, 120) || mm.title;
      if (body.author !== undefined) mm.author = safeStr(body.author, 60);
      if (body.note !== undefined && body.note !== null) mm.note = safeStr(body.note, 500);
      if (body.tags !== undefined) {
        mm.tags = Array.isArray(body.tags)
          ? Array.from(new Set(body.tags.map((t) => safeStr(t, 30)).filter(Boolean))).slice(0, TAG_MAX)
          : [];
      }
      if (body.wordCount !== undefined) {
        // append 只传新增部分的字数 → 在旧字数上累加；replace 传的是整本字数 → 直接采用。
        // Infinity/NaN 经 JSON.stringify 会变成 null，必须在这里夹成有限非负整数。
        const rawWc = Number(body.wordCount);
        const wc = Number.isFinite(rawWc) ? Math.max(0, Math.floor(rawWc)) : 0;
        const baseWc = Number(mm.wordCount);
        const base = Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0;
        mm.wordCount = op === 'append' ? base + wc : wc;
      } else {
        const rawWc = Number(mm.wordCount);
        mm.wordCount = Number.isFinite(rawWc) ? Math.max(0, Math.floor(rawWc)) : 0;
      }
      // chapterCount 是书架摘要与附录排序的字段：旧实现只改 chapters 不同步它，
      // append 后 meta.chapterCount 仍停在旧值，直到 publish/rollback 才“碰巧”修正。
      mm.chapterCount = mm.chapters.length;
      const cv = Number(mm.cleanVer);
      mm.cleanVer = (Number.isInteger(cv) && cv > 0 ? cv : 0) + 1;
      mm.updatedAt = Date.now(); // CAS 重试时重新取，避免 updatedAt 时间轴倒退
      mm.status = 'creating'; // publish 前不可读
      return { out: mm.chapters.map((c) => c.key) };
    },
    gotCh
  );
  if (!m.ok) return metaFail(m);
  // 状态副档单独写：它只是「可读性」的廉价判定，与 meta 短暂不一致的后果与原先同类。
  // 进度迁移（replace 专用）与它并行：CAS 已成功，章表必然变 → 迁移不会白做。
  const progP =
    op !== 'append'
      ? migrateProgress(store, id, (p) => {
          // 进度尽力保留（ch 为 1-based 章节号）：旧进度所在章的标题在新表里若同名则迁移，
          // 找不到同名章 → 回到第 1 章；旧进度越界（脏数据）则原样保留不动。
          if (!(p.ch >= 1) || p.ch > casOldCount) return null;
          const newTitles = chapters.map((t, i) => safeStr(t, 120) || '第' + (i + 1) + '章');
          const ni = newTitles.findIndex((t) => t === casOldTitles[Math.floor(p.ch) - 1]);
          return ni >= 0
            ? { ch: ni + 1, ratio: Math.min(1, Math.max(0, Number(p.ratio) || 0)), updatedAt: Date.now() }
            : { ch: 1, ratio: 0, updatedAt: Date.now() };
        })
      : Promise.resolve();
  await Promise.all([progP, putStatus(store, id, 'creating')]);
  return json({ ok: true, op, cleanVer: m.meta.cleanVer, chapterKeys: m.out });
}

/**
 * 发布：抽样校验首/中/尾章存在 → 写 index（先 .bak）。
 * 字数信任客户端 cleaner 统计（meta.wordCount）——绝不逐章回读（R2 子请求上限）。
 */
async function apiPublish(req, env, store, id) {
  const T0 = Date.now();
  const meta0 = await readBook(store, id);
  if (!meta0) return json({ error: '书不存在' }, 404);
  if (!meta0.chapters || !meta0.chapters.length) return json({ error: '书还没有章节' }, 400);
  const tMeta = Date.now() - T0;
  const keys = meta0.chapters.map((c) => c.key);
  const samples = [keys[0], keys[Math.floor(keys.length / 2)], keys[keys.length - 1]].filter((k, i, arr) => arr.indexOf(k) === i);
  // 三个互不依赖的读并行（原实现串行 3 程）：抽样正文 + 索引（single+append：root + 1 片）+ 回收站
  // （2026-10-01 审计 P3：软删书可被 API 层 publish「复活」成在架+在回收站双态，
  // 随后 purgeOnce 会删掉一本在架书 —— 前端流程到不了这里（编辑入口有 indexHas 守卫），API 层必须自守）。
  // ⚠️ 这只是**快照**检查（#145 P1-2 实锤）：检查之后到 CAS 完成还有整整一段 sweepOrphans +
  // mutateMeta 的 RTT 窗口，书可能在期间被并发软删 → 下面的 upsert 前还会复检一次（见后）。
  // progress 镜像源不在并行读里取（#145 P3-4）：那份快照早于 CAS，期间用户可能已在别的设备
  // 换了章（旧快照会把书架角标写回退）→ CAS 成功后单独重读。
  const T1 = Date.now();
  const [sampled, idx, trash] = await Promise.all([
    Promise.all(samples.map((k) => store.getText(KEY.text(id, k)))),
    openIndex(store, { single: id, append: true }),
    readTrash(store),
  ]);
  if (Array.isArray(idx.incomplete) && idx.incomplete.length) {
    return json({ error: '索引分片不完整，暂时无法发布；请先刷新书架触发索引自愈' }, 503);
  }
  if (trash.books.some((b) => b.id === id)) return json({ error: '该书在回收站中，请先恢复再发布' }, 409);
  const tVerify = Date.now() - T1;
  for (let i = 0; i < samples.length; i++) {
    if (sampled[i] == null) return json({ error: `章节 ${samples[i]} 未上传，发布中止` }, 409);
  }
  // 阶段 A（副作用）：清一批孤儿正文 + 记下「已清掉 / 没清掉」两类 key（见 sweepOrphansBatch）
  // 活键 = 现有章表 key（publish 不动章表，凡被章表引用的正文一律不删，F2）
  const sweptA = await sweepOrphansBatch(
    store,
    id,
    meta0.orphans,
    ORPHAN_BATCH,
    [...(meta0.chapters || []).map((c) => c.key), ...(Array.isArray(meta0.prev?.chapters) ? meta0.prev.chapters.map((c) => c.key) : [])]
  );
  const T2 = Date.now();
  // 容量前置：40 片 × 250 本已是上限。若末片已满，下面 idx.upsert 会拆出第 41 片；
  // 等 CAS 把 meta 标成 ready 之后才发现「永远读不到」是最糟的顺序——在上传终点直接 409。
  const preOld = idx.get(id);
  if (!preOld && Number(idx.root?.shards) >= IDX_SHARD_CAP && (idx.books?.length || 0) >= IDX_SHARD_MAX) {
    return json({ error: `书库已达 ${IDX_SHARD_CAP * IDX_SHARD_MAX} 本上限，无法发布新书` }, 409);
  }
  // 阶段 B：CAS 写 meta。原来这条写是无条件整份覆盖 —— 与并发的就地编辑/批量标签撞上时，后写者会
  // 连**章表**一起写回旧版（并发删掉的章被复活）。改成 CAS 后冲突即重读重放，盘面收敛到最新。
  const m = await mutateMeta(
    store,
    id,
    (meta) => {
      if (!meta.chapters || !meta.chapters.length) return { abort: json({ error: '书还没有章节' }, 400) };
      meta.chapterCount = meta.chapters.length;
      const rawWc = Number(meta.wordCount);
      meta.wordCount = Number.isFinite(rawWc) ? Math.max(0, Math.floor(rawWc)) : 0;
      const rawCv = Number(meta.cleanVer);
      meta.cleanVer = Number.isInteger(rawCv) && rawCv > 0 ? rawCv : 1;
      meta.status = 'ready';
      // append 的 pending 登记**不在这里删**：下面还有回收站/同名终判，任一 409 时保留批次
      // 才能让客户端/回滚按令牌截断半批；发布完全成功后再在末尾统一清理（见下方尾段）。
      // ⚠️ 不在这里删除 meta.prev：下面还有回收站/同名终判，任一 409 都需要 prev 才能回滚原书。
      // 保留到下一次 replace 时再清理（见 apiUpdateChapters 的 staleRev 分支），期间
      // apiBookMeta 会剥离它、sweepOrphans 也会把它的 key 当活键保护。
      meta.updatedAt = Date.now();
      // 清不掉的 + 并发 writer 新登记的 → 继续登记（下次惰性清）；章表仍引用的、本次已删的一律剔除
      const live = new Set(meta.chapters.map((c) => c.key));
      const cand = new Set([...(Array.isArray(meta.orphans) ? meta.orphans : []), ...sweptA.left]);
      for (const k of live) cand.delete(k);
      for (const k of sweptA.swept) cand.delete(k);
      if (cand.size) meta.orphans = Array.from(cand);
      else delete meta.orphans;
    },
    null
  );
  if (!m.ok) return metaFail(m);
  const meta = m.meta;
  // 索引条目以「刚 CAS 成功的这份 meta」为准（它才是权威盘面）
  const old = idx.get(id);
  let prog = old && old.prog;
  // #145 P3-4：进度镜像在 **CAS 之后**重读。入口并行那份快照早于本次 CAS 发生，期间用户可能
  // 已在另一台设备换了章 —— 用旧快照会把书架角标写回退（阅读位置与书架显示短暂矛盾）。
  try {
    const pt = await store.getText(KEY.progress(id)).catch(() => null);
    if (pt) {
      const p = JSON.parse(pt);
      if (p && Number.isFinite(p.ch)) prog = { ch: p.ch, ratio: p.ratio || 0, updatedAt: p.updatedAt || 0 };
    }
  } catch {
    /* 读取失败沿用旧镜像 */
  }
  // #145 P1-2：TOCTOU 收尾复检。入口的 trash 快照检查之后，sweepOrphans + mutateMeta 的多次
  // RTT 窗口里该书可能被并发软删（软删只写 trash、不碰 meta，这边的 CAS 照常成功）→ 此时若
  // 直接 upsert，书被「复活」成在架+回收站双态，随后回收站过期清理会删掉一本**在架**书的
  // 正文与 meta（书架留幽灵）。复检放在 upsert 前最后一步，判据与入口一致、成本 1 次读。
  // 失败落点：CAS 已成功（meta 已 ready），书留在回收站里可恢复可重试 —— 安全侧。
  const trash2 = await readTrash(store);
  if (trash2.books.some((b) => b.id === id)) {
    // R4：meta.status 已在 CAS 里写成 ready，副档（st/<id>）滞后会让「目录能开、每章
    // 409」——apiBookMeta 判 meta、apiChapter 判副档。拒绝前尽力同步副档；书留回收站
    // 可恢复、可重发发布，失败落在安全侧。
    await putStatus(store, id, 'ready').catch(() => {});
    return json({ error: '该书在回收站中，请先恢复再发布' }, 409);
  }
  // #145 P3-6：同名在架终判。createBook 的判重只读索引快照，两个标签页同书名并发新建时两份
  // creating 书互相不可见、都会通过判重；各自发布时这里才是第一处「两份都已在架可见」的
  // 判定点。命中 → 拒绝上架并指路（客户端失败分支会把半成品移入回收站，用户改名或删一本后
  // 重传即可），不再静默产出两张同名卡。
  // 判据要全量索引（1+K 读）→ 两重门控：① 只查**首次发布**（old 空）——重复发布时书早就在
  //   架，后来者想同名上架过不了它自己那次首刊，本处再查纯属重复劳动（restore 直通索引是
  //   唯一绕路，而恢复是用户显式动作、撞名由 create 期判重兜）；
  //   ② K≤4（≈1000 本）才做。账面最坏（不含全量读）44：入口 readBook 1 + 抽样 3 +
  //      单书索引 2 + trash 1 + 孤儿删 ≤24 + mutateMeta 3 试 6 + 进度重读 1 + trash2 1 +
  //      putStatus 1 + idx.save 4；再加全量读 1+K → K≤4 时 49，贴 50 硬顶。
  //      （#145 复验 R5：原注释「~35 + ≤9」漏计孤儿批与 CAS 重试，实算 K≤8 时 52~53 > 50，
  //      按错误算术放行；2000 本 + 24 孤儿 + 3 次 CAS 冲突的复合最坏会撞平台硬失败。）
  //   更大库跳过（create 期判重 + 客户端 askDup 已覆盖绝大部分，且万本级库上「读全量索引换
  //   重复卡检查」的代价高于收益 —— 与 opds 的熔断同一判据）。
  //   ⚠️ idx.save 撞索引 CAS 冲突会自重放（openIndex 2 读 + 4 写/次，默认最多 2 次）——
  //   那是并发彩票开销、不随 K 增长，此处不计；两个标签页同时发布时后发者可能撞 50 硬顶
  //   回 500，重发即愈合（P2-6 的选择：宁可重放也不整片覆盖）。
  //   single 模式句柄没有全量 books（访问即抛），必须另开全量读。
  if (!old && Number(idx.shardCount) <= 4) {
    // R4：全量读瞬时故障 → fail-open。同名终判是 create 期判重 + 客户端 askDup 之外的
    // 纵深一环，丢一次检查好过在 meta 已 ready 之后冒 500（下一轮发布会再判）。
    let full = null;
    try {
      full = await readIndex(store);
    } catch {
      /* 瞬时抖动：跳过终判，不阻断发布 */
    }
    if (full) {
      const clash = (full.books || []).find((b) => b.id !== id && normTitle(b.title) === normTitle(meta.title));
      if (clash) {
        await putStatus(store, id, 'ready').catch(() => {}); // 同 trash2 分支：副档对齐 meta
        return json({ error: '书架已有同名的《' + clash.title + '》，请改名或删除其中一本后再发布' }, 409);
      }
    }
  }
  idx.upsert(id, indexEntryFromMeta(meta, { pinned: !!(old && old.pinned) || !!meta.pinned, prog }));
  // 2026-12-03 复查 P3：副档先落、索引后落（不再 Promise.all）。并行时副档写失败会 reject，
  // 但索引可能已保存 → 客户端收到 500、书已上架却每章 409（要等下次发布才愈合）。
  // 串行只多 1 个 RTT（子请求数不变）；副档失败时索引未动，重发发布即可。
  // #145 R9：save 撞 CAS 冲突会自己重放（默认最多 2 次），而重放的 upsert 是无条件上架 ——
  // 上面两处 trash 复检**都在这段窗口之前**。allowUpsert 让重放前再复检一次回收站：命中就不写盘，
  // 书留在回收站（不会双态）。成本只在「撞冲突」这条并发彩票路径上多 1 读 + 1 读 trash，
  // 下面 49 的账面（不含重放开销，见上）不受影响。
  await putStatus(store, id, 'ready');
  const saved = await idx.save({
    bak: true,
    allowUpsert: async () => !(await readTrash(store)).books.some((b) => b.id === id),
  });
  if (saved && Array.isArray(saved.skipped) && saved.skipped.includes(id)) {
    // 重放期间书进了回收站：索引里没有它（无副本可对齐），meta.status 却已在 CAS 里写成 ready。
    // 与上面两处 409 同一处理：先把副档对齐 meta（否则「目录能开、每章 409」），再按在回收站拒绝。
    await putStatus(store, id, 'ready').catch(() => {});
    return json({ error: '该书在回收站中，请先恢复再发布' }, 409);
  }
  // 发布已完整成功（终判通过、副档与索引都落盘）→ 这时才允许丢弃 replace 的原书快照，
  // 并清掉 append 批次登记。二者都保留到所有 409 出口之后：否则「CAS 已 ready、终判却 409」
  // 时 pending 已丢，客户端/回滚无法再按令牌截断半批。
  if (Array.isArray(meta.prev?.chapters) || meta.pending) {
    try {
      await mutateMeta(store, id, (mm) => {
        if (mm.status !== 'ready') return { dirty: false };
        let dirty = false;
        if (Array.isArray(mm.prev?.chapters)) {
          const prevKeys = mm.prev.chapters.map((c) => c.key);
          const live = new Set(mm.chapters.map((c) => c.key));
          const cand = Array.from(new Set([...(Array.isArray(mm.orphans) ? mm.orphans : []), ...prevKeys]))
            .filter((k) => !live.has(k));
          delete mm.prev;
          if (cand.length) mm.orphans = cand;
          else delete mm.orphans;
          dirty = true;
        }
        if (mm.pending) {
          delete mm.pending;
          dirty = true;
        }
        return dirty ? {} : { dirty: false };
      });
    } catch {
      /* 清理快照是尽力而为；保留 prev/pending 不会影响可读性 */
    }
  }
  const tWrite = Date.now() - T2;
  // 不再回传 books 快照（见上：为它做全量读会在 1 万本量级撞 50 子请求硬顶）。前端 upload.js /
  // upload/files.js 两处都有 `if (pub.books) … else loadShelf()` 兜底，新旧前后端任意组合都安全。
  // t 为服务端分阶段耗时（meta 读 / 校验+读 / 写含 meta CAS），供慢链路诊断
  return json({
    ok: true,
    id,
    wordCount: meta.wordCount,
    chapterCount: meta.chapterCount,
    cleanVer: meta.cleanVer,
    t: { meta: tMeta, verify: tVerify, write: tWrite, total: Date.now() - T0 },
  });
}

/** 上传中断后「恢复到可读态」（R150 P1-3）。
 *
 * 背景：apiUpdateChapters 先把 meta.status 与状态副档**一起**写成 creating（publish 前不可读），
 * 之后客户端才 bulk 传正文、最后 publish。弱网在 bulk 阶段中断（移动网络最常见的失败点）时，
 * 书就永久停在 creating：读章 409「书正在更新中」、章节编辑器 409、回收站恢复 409 ——
 * 用户看到的是「书还在、点开提示更新中」，除了整本重传没有任何自救路径。
 *
 * replace 会优先恢复 meta.prev 的原书章表与正文（2026-12-04 P1-1）：新章使用独立 key，
 * 原书正文根本没被覆盖，所以能真回滚；只有旧版本留下的「无 prev」半成品才退化为仅恢复可读性。
 * append 是真正可回的：追加的章是队尾新增 key、旧章一字未动 → 按客户端给的本批次章数截断回去。
 *
 * 幂等：不是 creating 一律 noop（发布已成功 / 已被上一次回滚修好 / 并发回滚）。
 * 只服务「更新中断」路径 → 书必须在架（apiUpdateChapters 同款 indexHas 守卫）：
 * 回收站里的 creating 书 / 首传半成品一律 404 —— 否则下面的 idx.upsert 会把书「复活」
 * 成在架+回收站双态，随后回收站过期清理会删掉一本在架书的正文与 meta（书架留幽灵，
 * 与 apiPublish #145 P1-2 同一条禁忌）。
 * 不乱改章表：只有 append + 令牌对得上 + 章数在范围内时才截断。 */
async function apiRollback(req, env, store, id) {
  const bj = await readJsonBody(req, 64 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  const body = bj.body || {};
  const meta0 = await readBook(store, id);
  if (!meta0) return json({ error: '书不存在' }, 404);
  if (meta0.status !== 'creating') return json({ ok: true, noop: true, status: meta0.status });
  // 入口守卫（R150 复审补丁，apiUpdateChapters 同款同文案）：rollback 只服务「在架书更新中断」
  // 这一条路径。回收站里的 creating 书 / 首传半成品（建书只写 meta，发布才进索引）不在架，
  // 404 拒绝 —— meta 一个字不动：半成品留在原状可整本重传；回收站的 creating 书维持
  // 「尚未发布、不可恢复」的原判（apiRestore 只放行 ready），不会被这里偷偷掰成 ready。
  if (!(await indexHas(store, id))) return json({ error: '书不在书架（可能已删除或未发布）' }, 404);
  const idx = await openIndex(store, { single: id });
  const op = body.op === 'append' ? 'append' : 'replace';
  const countRaw = Number(body.count);
  const count = Number.isFinite(countRaw) ? Math.max(0, Math.floor(countRaw)) : 0;
  const wordsRaw = Number(body.wordCount);
  const words = Number.isFinite(wordsRaw) ? Math.max(0, Math.floor(wordsRaw)) : 0;
  const batch = typeof body.batch === 'string' ? body.batch : '';
  const m = await mutateMeta(
    store,
    id,
    (meta) => {
      if (meta.status !== 'creating') return { abort: json({ ok: true, noop: true, status: meta.status }) };
      const cur = Array.isArray(meta.chapters) ? meta.chapters : [];
      // replace 有原书快照 → 真正回滚章表 + 标题/作者/标签/字数/cleanVer；旧正文因使用 newId()
      // 从未被覆盖，恢复后即可读。没有快照是旧版本遗留的半成品：只能恢复可读性，明确标记 degraded。
      if (op === 'replace') {
        const prev = meta.prev && Array.isArray(meta.prev.chapters) && meta.prev.chapters.length ? meta.prev : null;
        if (prev) {
          const live = new Set(prev.chapters.map((c) => c.key));
          const cand = new Set([...(Array.isArray(meta.orphans) ? meta.orphans : []), ...cur.map((c) => c.key)]);
          for (const k of live) cand.delete(k);
          if (cand.size) meta.orphans = Array.from(cand);
          else delete meta.orphans;
          meta.title = prev.title;
          meta.author = prev.author;
          meta.note = prev.note;
          meta.tags = Array.isArray(prev.tags) ? prev.tags.slice() : [];
          meta.chapters = prev.chapters.map((c) => ({
            key: c.key,
            title: c.title,
            ...(Number.isFinite(Number(c.words)) ? { words: Math.max(0, Math.floor(Number(c.words))) } : {}),
          }));
          meta.chapterCount = meta.chapters.length;
          meta.wordCount = Math.max(0, Math.floor(Number(prev.wordCount) || 0));
          meta.cleanVer = Number.isInteger(Number(prev.cleanVer)) && Number(prev.cleanVer) > 0 ? Number(prev.cleanVer) : 1;
          meta.pinned = !!prev.pinned;
          meta.finished = !!prev.finished;
          delete meta.prev;
          delete meta.pending;
          meta.status = 'ready';
          meta.updatedAt = Date.now();
          return { out: { restored: true } };
        }
        // 兼容旧版本升级期间已经在 creating 的半成品：没有原书快照，只能让它重新可读。
        delete meta.prev;
        delete meta.pending;
        meta.status = 'ready';
        meta.updatedAt = Date.now();
        return { out: { restored: false, degraded: true } };
      }
      // append 且没有任何 pending 登记 ⇒ 客户端从未把批次令牌写进来（旧客户端 / crypto 失败）。
      // 此时若直接标 ready，章表里可能已经追加过但正文没传（第二轮审计复现：4 章里第 3/4 章
      // 404）。必须拒绝，让用户改用「整本替换」；有 pending 但令牌不匹配时保留既有语义：
      // 只恢复可读性、绝不截断（防跨批次误删，见 review-fix150d）。
      if (op === 'append' && count > 0 && !meta.pending) {
        return { abort: json({ error: '没有可核对的追加批次记录，无法安全回滚；请改用「整本替换」重试' }, 409) };
      }
      // 令牌对得上才敢截断：pending 是**本批次**登记（同令牌重试会回放同一批 keys），
      // 跨批次误删会把别人刚追加的章删掉。还要核对**整张章表**仍与登记时一致：
      // 并发 append/delete 之后只按「最后 count 章」截断会误删别人的章。
      let truncated = false;
      const pendingKeys = meta.pending && Array.isArray(meta.pending.keys) ? meta.pending.keys : null;
      const curKeys = cur.map((c) => c.key);
      const pendingMatches =
        !!pendingKeys &&
        pendingKeys.length === curKeys.length &&
        pendingKeys.every((k, i) => k === curKeys[i]);
      if (op === 'append' && count > 0 && count <= cur.length && pendingMatches && (!batch || meta.pending.batch === batch)) {
        const removed = cur.slice(cur.length - count).map((c) => c.key);
        meta.chapters = cur.slice(0, cur.length - count);
        const baseWc = Number(meta.wordCount);
        const base = Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0;
        meta.wordCount = Math.max(0, base - words);
        const live = new Set(meta.chapters.map((c) => c.key));
        const cand = new Set([...(Array.isArray(meta.orphans) ? meta.orphans : []), ...removed]);
        for (const k of live) cand.delete(k);
        if (cand.size) meta.orphans = Array.from(cand);
        else delete meta.orphans;
        truncated = true;
      }
      meta.chapterCount = (Array.isArray(meta.chapters) ? meta.chapters : []).length;
      const rawWc = Number(meta.wordCount);
      meta.wordCount = Number.isFinite(rawWc) ? Math.max(0, Math.floor(rawWc)) : 0;
      meta.status = 'ready';
      delete meta.pending;
      meta.updatedAt = Date.now();
      // append 只有在「令牌匹配且确实截断」时才算完整恢复；否则章表可能仍带着半批空壳，
      // 不能向客户端谎报 rolledBack=true。状态仍恢复成 ready，至少书能打开并人工处理。
      if (op === 'append') return { out: truncated ? { restored: true } : { restored: false, degraded: true } };
      return { out: { restored: true } };
    },
    null
  );
  if (!m.ok) return metaFail(m);
  const meta = m.meta;
  const restored = !!(m.out && m.out.restored);
  // TOCTOU 复检（apiPublish #145 P1-2 同款）：mutateMeta 的 RTT 窗口里书可能被并发软删
  // （软删只写 trash + 摘索引、不碰 meta，这边 CAS 照常成功）→ 此时若直接 upsert，书被
  // 「复活」成在架+回收站双态，随后回收站过期清理会删掉一本在架书的正文与 meta。
  // 失败落点：meta 已 ready（恢复判据放行 ready），书留回收站可恢复 —— 安全侧。
  // putStatus 对齐副档：ready 已 CAS 落盘，副档滞后会留「可恢复、恢复回来每章 409」的错位。
  const trash2 = await readTrash(store);
  if (trash2.books.some((b) => b.id === id)) {
    await putStatus(store, id, 'ready').catch(() => {});
    return json({ error: '该书已在回收站中，如需找回请先恢复' }, 409);
  }
  const old = idx.get(id);
  idx.upsert(id, indexEntryFromMeta(meta, { pinned: !!(old && old.pinned) || !!meta.pinned, prog: old && old.prog }));
  // 副档与索引同一步对齐：只写 meta 不写副档会留下「目录能开、每章 409」的错位。
  // #145 R9 同款：save 撞 CAS 冲突会自重放，而重放的 upsert 是无条件上架 → allowUpsert
  // 让重放前再复检一次回收站，命中就不写盘（书留回收站，不会双态）。
  // 2026-12-03 复查 P3：与 apiPublish 同一写序（副档先落、索引后落）。并行时副档写失败
  // 会 reject 但索引可能已保存 → 回滚成功却被告知 500；串行只多 1 个 RTT。
  await putStatus(store, id, 'ready');
  const saved = await idx.save({
    bak: true,
    allowUpsert: async () => !(await readTrash(store)).books.some((b) => b.id === id),
  });
  if (saved && Array.isArray(saved.skipped) && saved.skipped.includes(id)) {
    // 重放期间书被并发软删：索引实际没写回，meta 却已 ready。不能谎报 rolledBack。
    await putStatus(store, id, 'ready').catch(() => {});
    return json({ error: '该书已在回收站中，如需找回请先恢复' }, 409);
  }
  return json({
    ok: true,
    rolledBack: restored,
    ...(restored ? {} : { degraded: true }),
    chapterCount: meta.chapterCount,
    wordCount: meta.wordCount,
  });
}

/** 单书目录（章节表）——只读已发布书；顺带惰性清理 replace 遗留的孤儿章节 */
async function apiBookMeta(store, id, req) {
  // 与 editableMeta 同一判据（2026-12-03 复查 P2）：软删只摘索引、meta 仍是 ready，
  // 只查 meta 会让「已删除」的书继续通过直链返回目录。root.map 判定与 meta 读并发，少一轮 RTT。
  const [got, onShelf] = await Promise.all([getWithEtag(store, KEY.book(id)), indexHasRoot(store, id)]);
  let meta = got ? tryParseJson(got.text) : null;
  if (!meta) return json({ error: '书不存在' }, 404);
  // 先判状态再判在架：creating 草稿本来就不在索引里，上传探针/客户端依赖 409 这个错误码
  // （apiChapter 同一顺序）。旧实现先判 onShelf 会把 creating 误报成 404「missing」。
  if (meta.status !== 'ready') return json({ error: '书正在更新中，请稍后重试' }, 409);
  if (!onShelf) {
    // root.map 可能滞后/损坏，不能仅凭它把一本 ready 书判死（会让阅读器/上传探针误以为已删除）。
    // 回收站条目是强证据；没有回收站条目时再用全量索引确认一次。只有确认不在架才 404。
    if (await inTrash(store, id)) return json({ error: '书不存在或已删除' }, 404);
    // 注意：indexHas 仍只读 root.map，root 滞后时同样返回 false，不能拿它当兜底。
    // 这里必须真正聚合分片（1+K 读），只发生在 root 与 meta 矛盾的异常路径。
    const full = await readIndex(store).catch(() => null);
    if (!full || (Array.isArray(full.incomplete) && full.incomplete.length)) {
      // 分片缺失时不能把 ready 书判成「已删除」：上传探针会把 404 当 missing 并删草稿，
      // 一本已发布的正文就没了。索引暂不可用应回 503（客户端当 unknown，不盲删）。
      return json({ error: '索引暂不可用，请稍后重试' }, 503);
    }
    const exists = (full.books || []).some((b) => b.id === id);
    if (!exists) return json({ error: '书不存在或已删除' }, 404);
  }
  // #145 P3-11：同 apiTrashList —— 目录 GET 顺带的孤儿清扫同样只在同源请求里做。
  // 语义与 apiTrashList 逐字一致：**要求 positive 同源证据**（老客户端无该头 → 保守跳过）。
  const maySweep = req && req.headers.get('sec-fetch-site') === 'same-origin';
  if (maySweep && Array.isArray(meta.orphans) && meta.orphans.length) {
    // 写回走 CAS：这次写回与并发的 PATCH（星标/置顶/readDone/备注）都是「读—改—写 meta」，
    // 无条件整份覆盖时后写者会吃掉前者的字段（用户看到「刚改的星标没了」）。
    // 冲突 → 重读新盘面、再扫一次（删孤儿幂等，重放不会放大）→ 用新版本号写。
    // ⚠️ 本处**刻意不用** mutateMeta：sweepOrphans 是删除副作用，且它的结果决定写回内容，
    // 必须在**每次重试里重跑** → 违反「纯内存可重放」不变式（见 mutateMeta 的注释）。 */
    // 语义与 mutateMeta 一致：冲突重读重放、用尽即止。
    let etag = got.etag;
    // ⚠️ 每轮 sweepOrphans 最多 24 个 delete，且删除**不会**让重读的 orphans 变短（key 仍在表里
    // 直到 CAS 成功写回）→ 3 轮冲突 ≈ 3×(24+1) + 2 次重读 ≈ 77 子请求 → 目录 GET 直接 500
    //（2026-10-06 审计 P2-2）。子请求预算必须在**多轮之间分配**（#144 P2-4）：旧公式
    // 「46-(attempt+1)*2」三轮都 ≥40 > ORPHAN_BATCH，Math.min 恒取 24、收窄分支永远不可达。
    // 现按总预算扣减：入口读 meta 已花 1；每轮 batch(≤24) + putIf(1)，冲突再扣重读(1)。
    // 46 = 1 入口读 + 24删 + 1写 + 1重读 + 18删 + 1写 = 46，第三轮预算见底即停
    //（与「重试用尽时残留 orphans 不影响读取」的既有语义一致，下次 GET/PATCH 再扫）。
    let budget = 46 - 1;
    for (let attempt = 0; ; attempt++) {
      const batch = Math.min(ORPHAN_BATCH, budget - 1); // 留 1 给本轮 putIf
      if (batch < 1) break; // 预算不足：不再删（残留 orphans 不影响读取）
      await sweepOrphans(store, meta, batch);
      budget -= batch + 1;
      const res = await putIf(store, KEY.book(id), JSON.stringify(meta), etag);
      if (res.ok) break;
      // 重试用尽：孤儿正文已删，meta 里残留的 orphans 字段不影响读取（下次 GET/PATCH 会再扫）
      if (attempt + 1 >= IDX_SAVE_TRIES) break;
      if (budget < 2) break; // 凑不出「重读 1 + 下轮最少删 1 写 1」
      const again = await getWithEtag(store, KEY.book(id));
      budget -= 1;
      const fresh = again ? tryParseJson(again.text) : null;
      if (!fresh) break; // 期间书被删了 → 不再写回
      // 并发 replace/publish 把 status 改回了 creating：既不能用这份半成品盘面写回，更不能把它
      // 当 ready 返回（客户端会拿着半成品章表去读，读到的章 404）。判据与函数开头保持一致 → 409。
      if (fresh.status !== 'ready') return json({ error: '书正在更新中，请稍后重试' }, 409);
      meta = fresh;
      etag = again.etag;
      if (!Array.isArray(meta.orphans) || !meta.orphans.length) break; // 新盘面已无孤儿
    }
  }
  const { orphans, prev, pending, ...view } = meta;
  return json(view);
}

/** 改元信息（书名/作者/标签/置顶/备注/阅读状态）——PATCH，同步 index（单书模式：只碰该书所在分片） */
async function apiPatchBook(req, store, id) {
  const bj = await readJsonBody(req, 256 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  const body = bj.body;
  const idx = await openIndex(store, { single: id });
  if (!idx.get(id)) return json({ error: '书不在书架（可能已删除或未发布）' }, 404);
  // 读—改—写走 CAS（见 mutateMeta）：并发的 GET 目录可能正在写回孤儿清理，两边都无条件整份覆盖
  // 时后写者会吃掉前者的字段（表现为「刚改的星标没了」）。PATCH 是**字段级合并**、重放幂等，
  // 所以冲突时重读新盘面重放即可，任何一方都不丢。
  const m = await mutateMeta(store, id, (meta) => {
    const patch = {};
    if (body.title !== undefined) {
      const t = safeStr(body.title, 120);
      if (t) {
        meta.title = t;
        patch.title = t;
      }
    }
    if (body.author !== undefined) {
      meta.author = safeStr(body.author, 60);
      patch.author = meta.author;
    }
    if (body.note !== undefined) {
      meta.note = safeStr(body.note, 500);
      patch.note = meta.note;
    }
    if (body.tags !== undefined) {
      meta.tags = Array.isArray(body.tags)
        ? Array.from(new Set(body.tags.map((t) => safeStr(t, 30)).filter(Boolean))).slice(0, TAG_MAX)
        : [];
      patch.tags = meta.tags;
    }
    if (body.pinned !== undefined) {
      meta.pinned = !!body.pinned;
      patch.pinned = meta.pinned;
    }
    if (body.finished !== undefined) {
      meta.finished = !!body.finished;
      patch.finished = meta.finished;
    }
    // 「已读完」＝我的阅读状态，与 finished（这本书本身写完了）是两回事，故单独一个字段。
    // 三态：true 强制已读完 / false 强制未读完（用来摘掉自动判定出来的标记）/ 缺省走自动判定。
    // null ＝ **清除**该字段，回到自动判定——第三个出口必须存在，否则手动标错一次就永久锁死。
    // 为什么用 null 而不是省略字段：JSON.stringify 会把 undefined 的键整个丢掉，服务端看到的
    // 就成了「没这个字段」= 什么都不做，客户端根本无法表达「删除」；而 false 的语义是
    // 「强制未读完」，与「没标过」不是一回事（前端 readState 按三态分别处理）。
    // 老书没有该字段 → undefined → 自动回落判定，天然兼容，无需迁移。
    if (body.readDone !== undefined) {
      if (body.readDone === null) {
        delete meta.readDone;
        patch.readDone = null; // null 作「删除」哨兵传给下面的 index patch
      } else {
        meta.readDone = !!body.readDone;
        patch.readDone = !!body.readDone;
      }
    }
    if (body.star !== undefined) {
      meta.star = !!body.star;
      patch.star = !!meta.star;
    }
    meta.updatedAt = Date.now();
    patch.updatedAt = meta.updatedAt;
    return { out: patch };
  });
  if (!m.ok) return metaFail(m);
  const patch = m.out;

  const entry = idx.patch(id, (b) => ({
    ...b,
    title: patch.title !== undefined ? patch.title : b.title,
    author: patch.author !== undefined ? patch.author : b.author,
    tags: patch.tags !== undefined ? patch.tags : b.tags,
    pinned: patch.pinned !== undefined ? patch.pinned : !!b.pinned,
    finished: patch.finished !== undefined ? patch.finished : !!b.finished,
    // null ＝ 清除：置成 undefined，JSON 序列化时该键直接消失，前端据此回落自动判定
    readDone: patch.readDone === null ? undefined : patch.readDone !== undefined ? patch.readDone : b.readDone,
    star: patch.star !== undefined ? patch.star : !!b.star,
    updatedAt: patch.updatedAt,
  }));
  let saved;
  try {
    saved = await idx.save({ bak: true });
  } catch {
    // meta 已经 CAS 落盘，但索引只是派生摘要；不能谎报完整成功（否则书架会一直停在旧书名）。
    // 返回可重试的 503：客户端回滚本地乐观值，用户重试或刷新后由下一次 PATCH 补写索引。
    return json({ error: '元信息已保存，但书架索引同步失败，请重试', indexPending: true }, 503);
  }
  if (saved && Array.isArray(saved.skipped) && saved.skipped.includes(id)) {
    // 索引重放期间书被并发软删：meta 已改，但书架不应该再收到这条摘要。
    // 与 apiPublish / apiRollback 同样的 409 语义，让客户端回滚并刷新书架。
    return json({ error: '该书已在回收站中，编辑未同步到书架' }, 409);
  }
  // 回吐**改完之后的索引摘要**（2026-12-03）：客户端原先只拿到 {ok:true}，于是每次改标签/书名
  // 都得再发一次 GET /api/books 把整份书架重拉一遍（千本时 321KB / 20.8ms）——而这条响应里
  // 已经有服务端算好的结果，直接给出去就能就地更新。readDone 的「清除」在 JSON 里会整个消失，
  // 客户端无法与「未改动」区分，故显式发 null（与请求侧 readDone:null 的语义对齐）。
  return json({ ok: true, book: { ...entry, readDone: entry.readDone === undefined ? null : entry.readDone } });
}

/** 读一章正文。?v=cleanVer 做缓存击穿，rewash 后立即生效
 * 只放行已发布书：replace/append 期间书处于 creating，旧正文不应被读到（与 bookMeta/export 一致）；
 * 也避免「replace 后旧 key 正文残留、发布抽样未命中」时旧正文顶着新章表长期被读。 */
async function apiChapter(store, id, key, req) {
  // 读 meta 同时拿「状态 + 当前章表」：以前只读 20B 状态副档，无法判断 key 是否还在章表里；
  // 现在三读并发（meta / 正文 / 在架 root.map），正常 ready 路径仍是 3 次 getText，
  // 不因翻页热路径多付一次往返。creating/已删时可能白读一次正文，换错误码正确。
  // 2026-12-04 审计 P2：还必须在当前章表里核对 key。replace 的旧 key、删章失败留下的 orphan
  // 都可能仍存在正文对象；只凭 status ready + 在架会把它们继续当合法章节返回。
  const [meta, t, onShelf] = await Promise.all([
    readBook(store, id),
    store.getText(KEY.text(id, key)),
    indexHasRoot(store, id),
  ]);
  if (!meta) return json({ error: '章节不存在' }, 404);
  // 先判状态再判在架（2026-12-03 复查）：creating 的草稿本来就不在索引里，
  // 必须先给 409（客户端上传流程依赖这个错误码），不能误报成已删除 404。
  if (meta.status !== 'ready') return json({ error: '书正在更新中，请稍后重试' }, 409);
  if (!Array.isArray(meta.chapters) || !meta.chapters.some((c) => c.key === key)) {
    return json({ error: '章节不存在' }, 404);
  }
  if (t == null) return json({ error: '章节不存在' }, 404);
  if (!onShelf) {
    // 与 apiBookMeta 同一防误杀：root.map 滞后/损坏时，ready + 不在回收站的书不直接判 404。
    if (await inTrash(store, id)) return json({ error: '章节不存在' }, 404);
    const full = await readIndex(store).catch(() => null);
    if (!full || (Array.isArray(full.incomplete) && full.incomplete.length)) {
      return json({ error: '索引暂不可用，请稍后重试' }, 503);
    }
    const exists = (full.books || []).some((b) => b.id === id);
    if (!exists) return json({ error: '章节不存在' }, 404);
  }
  // 章节正文不再声明长期 immutable：响应受登录态保护，而浏览器 HTTP 缓存不会随登出清除。
  // 共用设备上退出后，旧 URL 仍可能命中缓存正文。离线阅读交给 IndexedDB；在线单章有内存缓存。
  return new Response(t, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'private, no-store',
    },
  });
}

/* ---------------- v1.1：已发布书的章节就地编辑（改标题/改正文/插入/删除） ----------------
 * 就地编辑 ≠ replace 整表重建：新章用 newId 生成独立 key，既有章节 key 永不重排，
 * 只写 meta 章表数组 + 受影响的正文对象 → 单次操作子请求 ≤10，远在 50 预算内。
 * 仅放行 status==='ready' 的已发布书（书全程保持可读）；半成品走 /chapters 整表通道。
 * 一致性规则：
 *   - 标题传空 → 自动兜底「第 N 章」（N=当前位置 1-based）
 *   - 改正文/删章按旧正文实际字数修正 meta.wordCount（读一次旧章，预算内）
 *   - cleanVer+1：失效阅读缓存与 PWA 离线整本（前端提示重新下载）
 *   - 插入/删除改变后续章号 → 云端进度按规则迁移（index 进度镜像一并更新）
 */
function chIndex(meta, key) {
  const arr = Array.isArray(meta.chapters) ? meta.chapters : [];
  return arr.findIndex((c) => c.key === key);
}

/** 就地编辑前提：书在架 + 存在 + 已发布；返回 { meta, cur } 或 { resp }（直接作为响应）。
 *  一并把原始 { text, etag } 交给调用方复用为 mutateMeta 的 pre：既省一次子请求，也让 CAS 覆盖
 *  「从这次守卫读开始」的整个窗口（这中间会 await 写正文 / 迁移进度 —— 那正是并发窗口所在）。
 *
 *  在架判定与 apiBookMeta 保持同一套：root.map 正常时只读 root（1 次）；root.map 漏了这本书时，
 *  不能直接判 404，必须再用全量分片确认。root 与 meta 并发读，正常路径仍是 2 读。 */
async function editableMeta(store, id) {
  const [cur, onShelf] = await Promise.all([
    getWithEtag(store, KEY.book(id)),
    indexHasRoot(store, id),
  ]);
  const meta = cur ? tryParseJson(cur.text) : null;
  if (!meta) return { resp: json({ error: '书不存在' }, 404) };
  if (!onShelf) {
    // 未发布草稿本来就不在索引里：沿用旧语义直接 404，别为一次误编辑去全量翻分片。
    // replace 中的 creating 书如果 root.map 正常，会走下面的 409；只有 root 也漏了才落到这里。
    if (meta.status !== 'ready') {
      return { resp: json({ error: '书不在书架（可能已删除或未发布）' }, 404) };
    }
    // 回收站是强证据；不在回收站时再聚合分片确认。分片不完整必须 503，不能把索引读不出来
    // 误判成「书已删除」——那会让编辑接口把一本在架书挡在门外。
    if (await inTrash(store, id)) {
      return { resp: json({ error: '书不在书架（可能已删除或未发布）' }, 404) };
    }
    const full = await readIndex(store).catch(() => null);
    if (!full || (Array.isArray(full.incomplete) && full.incomplete.length)) {
      return { resp: json({ error: '索引暂不可用，请稍后重试' }, 503) };
    }
    if (!(full.books || []).some((b) => b.id === id)) {
      return { resp: json({ error: '书不在书架（可能已删除或未发布）' }, 404) };
    }
  }
  if (meta.status !== 'ready') {
    return { resp: json({ error: '书正在更新中，请稍后重试' }, 409) };
  }
  return { meta, cur };
}

/** 就地编辑后同步书架摘要：单书模式打开（只碰该书分片）→ 重建该条目（章数/字数/更新时间 + 保留 pinned/进度镜像） */
async function syncIndexAfterEdit(store, meta) {
  // 首波两读并行（该书分片 + progress），第二波两写并行（bak + 分片）——4 程 → 2 波
  const [idx, ptRaw] = await Promise.all([
    openIndex(store, { single: meta.id }),
    store.getText(KEY.progress(meta.id)).catch(() => null),
  ]);
  let prog;
  try {
    if (ptRaw) {
      const p = JSON.parse(ptRaw);
      if (p && Number.isFinite(p.ch)) prog = { ch: p.ch, ratio: p.ratio || 0, updatedAt: p.updatedAt || 0 };
    }
  } catch {
    /* 无进度则沿用原镜像 */
  }
  // 书在「守卫通过之后、这次 patch 之前」被并发软删摘出索引时，patch 会抛非冲突错误 → 500，
  // 而正文与 meta 已经写完（响应说失败、盘上已改）。软删语义已吸收这次编辑，索引条目已由删除
  // 流程摘掉，跳过同步即可——与 apiPatchBook / apiProgressPut 的 get() 守卫对齐
  // （2026-09-17 二次复查 R2）。
  if (idx.get(meta.id)) {
    // 只 patch 本次编辑真正会变的字段。旧实现用 indexEntryFromMeta(meta) 整条重建，
    // 会把调用方手里的旧 meta 快照里的 tags/star/title/readDone 一起写回，覆盖并发更新。
    const cc = Array.isArray(meta.chapters) ? meta.chapters.length : Number(meta.chapterCount) || 0;
    const wc = Number(meta.wordCount);
    const cv = Number(meta.cleanVer);
    idx.patch(meta.id, (b) => ({
      ...b,
      chapterCount: Math.max(0, Math.floor(cc)),
      wordCount: Number.isFinite(wc) ? Math.max(0, Math.floor(wc)) : Number(b.wordCount) || 0,
      cleanVer: Number.isInteger(cv) && cv > 0 ? cv : b.cleanVer,
      updatedAt: meta.updatedAt || b.updatedAt,
      prog: prog || b.prog,
    }));
    await idx.save({ bak: true });
  }
}

/** 插入章后迁移进度：原进度章在插入位之后 → 章号 +1（章正文未变） */
const shiftProgressOnInsert = (store, id, at) =>
  migrateProgress(store, id, (p) =>
    p.ch >= 1 && p.ch - 1 >= at ? { ch: p.ch + 1, ratio: p.ratio || 0, updatedAt: Date.now() } : null
  );

/** 删除章后迁移进度：进度在被删章之后 → 章号 -1；删的恰是进度章 → 原地顶替；
 *  新章数 newLen 用于把越界进度（删末章后 ch > 章数）压回新末章——书架角标直接读
 *  progress 镜像，不 clamp 就会显示「读到 5/4 章」这类越界数字。 */
const shiftProgressOnDelete = (store, id, di, newLen) =>
  migrateProgress(store, id, (p) => {
    if (!(p.ch >= 1)) return null;
    let ch = p.ch;
    if (ch - 1 > di) ch -= 1; // 被删章之后 → 前移
    if (ch > newLen) ch = newLen; // 删的是末章/进度章且越界 → 压回新末章
    if (ch === p.ch) return null; // 位置没变就别碰盘（旧实现每次都重写，白推进 updatedAt）
    return { ch, ratio: p.ratio || 0, updatedAt: Date.now() };
  });

/** PATCH /api/books/:id/chapters/:key — 就地改标题 / 改正文（body: { title?, content? }） */
async function apiPatchChapter(req, env, store, id, key) {
  const g = await editableMeta(store, id);
  if (!g.meta) return g.resp;
  if (chIndex(g.meta, key) < 0) return json({ error: '章节不存在' }, 404);
  const bj = await readJsonBody(req, 6 * 1024 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  const body = bj.body;
  const hasTitle = typeof body.title === 'string';
  const hasContent = typeof body.content === 'string';
  if (!hasTitle && !hasContent) return json({ error: '没有要修改的内容' }, 400);

  // #145 P2-10：字数账改成「以章条目上的 words 为基线」+ 正文落盘后移到 CAS 成功之后。
  // 旧写序的三个坑：① 正文先落盘，CAS 冲突耗尽返回 409 后客户端重试，从盘上读到的「旧正文」
  // 其实是第一次刚写的新正文 → 增量算成 0 → meta.wordCount 永久少计一次（注释自称的
  // 「客户端重试即自愈」对 cleanVer 成立、对字数不成立）；② 两个设备并发编辑同一章时
  // 增量各自相对于自己的读值，双算/漏算；③ CAS 失败但正文已改，meta 与盘面短暂不一致还要
  // 靠 diag 兜。现在：baseline 随 meta 原子落盘（mutate 纯内存可重放），正文只在 CAS
  // 成功后才写 —— 失败时盘上仍是旧正文，重试重新算增量即自愈；正文写失败回 409 让客户端
  // 重试（此时 words 基线已是新值，重试增量 0、不会双算，补写后收敛）。
  let newWords = 0;
  let oldWordsDisk = 0; // 仅作「章条目尚无 words 基线」时的兜底（老数据首次修改）
  let bodyEtag = null; // 正文对象的旧 ETag：CAS 后带条件写，避免两个同章 PATCH 的正文顺序错位
  if (hasContent) {
    const max = Number(env.MAX_CHAPTER) || MAX_CHAPTER_BYTES;
    if (enc.encode(body.content).byteLength > max) return json({ error: '章节超过上限' }, 413);
    const oldBody = await getWithEtag(store, KEY.text(id, key)).catch(() => null);
    oldWordsDisk = wordsOf(oldBody ? oldBody.text : null);
    bodyEtag = oldBody ? oldBody.etag : null;
    newWords = wordsOf(body.content);
  }
  const m = await mutateMeta(
    store,
    id,
    (meta) => {
      const i = chIndex(meta, key);
      if (i < 0) return { abort: json({ error: '章节不存在' }, 404) }; // 并发删章 → 不写回
      if (hasTitle) {
        const t = body.title.trim();
        meta.chapters[i].title = t ? safeStr(t, 120) : '第' + (i + 1) + '章';
      }
      if (hasContent) {
        const prev = Number.isFinite(meta.chapters[i].words) ? meta.chapters[i].words : oldWordsDisk;
        const baseWc = Number(meta.wordCount);
        const base = Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0;
        meta.wordCount = Math.max(0, base + newWords - prev);
        meta.chapters[i].words = newWords;
      }
      const cv = Number(meta.cleanVer);
      meta.cleanVer = (Number.isInteger(cv) && cv > 0 ? cv : 0) + 1;
      const rawWc = Number(meta.wordCount);
      meta.wordCount = Number.isFinite(rawWc) ? Math.max(0, Math.floor(rawWc)) : 0;
      meta.updatedAt = Date.now();
      return { out: meta.chapters[i].title };
    },
    g.cur
  );
  if (!m.ok) return metaFail(m);
  if (hasContent) {
    // 正文写入用旧 ETag 做条件写：两个并发 PATCH 只有一方能先改正文；失败方先确认
    // meta.cleanVer 是否仍是自己这次写下的版本——已被另一方覆盖就 409，不再把旧内容
    // 盖到新 meta 上；同版本说明只是正文被外部改了，重读 ETag 再试一次。
    let wrote = false;
    try {
      wrote = !!(await putIf(store, KEY.text(id, key), body.content, bodyEtag)).ok;
    } catch {
      wrote = false;
    }
    if (!wrote) {
      const cur = await readBook(store, id).catch(() => null);
      if (cur && cur.cleanVer === m.meta.cleanVer) {
        const curBody = await getWithEtag(store, KEY.text(id, key)).catch(() => null);
        try {
          wrote = !!(await putIf(store, KEY.text(id, key), body.content, curBody ? curBody.etag : null)).ok;
        } catch {
          wrote = false;
        }
      }
    }
    if (!wrote) {
      // meta 的字数已含新值而正文没写上：报 409 让客户端重试（words 基线已登记 → 重试
      // 增量 0、不双算，正文补写后收敛）。不静默成功 —— 那会让书架字数与阅读内容长期不符。
      return json({ error: '正文写入失败，请重试' }, 409);
    }
  }
  try {
    await syncIndexAfterEdit(store, m.meta);
  } catch {
    // 正文/meta 已改，索引摘要失败不影响阅读；客户端刷新书架会按 meta/分片对账修复。
  }
  return json({ ok: true, title: m.out, cleanVer: m.meta.cleanVer, wordCount: m.meta.wordCount });
}

/** POST /api/books/:id/chapters/insert — 插入一章（body: { after?: key|null, title?, content? }）
 * 新章获得独立 key（不与数字 key 冲突），老章 key 与正文全部保持不动。 */
async function apiInsertChapter(req, env, store, id) {
  const g = await editableMeta(store, id);
  if (!g.meta) return g.resp;
  const bj = await readJsonBody(req, 6 * 1024 * 1024);
  if (bj.err) return json({ error: bj.err }, bj.status);
  const body = bj.body;
  const titleRaw = typeof body.title === 'string' ? body.title.trim() : '';
  const content = typeof body.content === 'string' ? body.content : '';
  if (!titleRaw && !content) return json({ error: '章节标题和正文不能都为空' }, 400);
  const max = Number(env.MAX_CHAPTER) || MAX_CHAPTER_BYTES;
  if (enc.encode(content).byteLength > max) return json({ error: '章节超过上限' }, 413);
  const afterKey = body.after === undefined || body.after === null || body.after === '' ? null : String(body.after);
  const gArr = Array.isArray(g.meta.chapters) ? g.meta.chapters : [];
  const gAt = afterKey ? gArr.findIndex((c) => c.key === afterKey) + 1 : gArr.length;
  if (afterKey && gAt === 0) return json({ error: '参照章节不存在' }, 404);

  // 插章幂等（P3）：客户端按「书 + 当前章表 + 插入位」派生 16 位 hex 令牌，重试同一意图
  // 会得到同一个 key。旧实现每请求 newId()，publish/响应丢失后用户重试就会插两章。
  // 令牌只由客户端控制格式（16 hex），服务端不与正文内容绑定；极端碰撞最多退化为「复用
  // 一章」而不是多出孤儿。无令牌的旧客户端仍走随机 key，行为不变。
  const opId = typeof body.opId === 'string' && /^[0-9a-f]{16}$/.test(body.opId) ? body.opId : '';
  const key = opId ? 'i' + opId : newId(); // 只生成一次：重放时若换 key，盘上会留下孤儿正文
  if (opId) {
    const existsAt = gArr.findIndex((c) => c.key === key);
    if (existsAt >= 0) {
      // 上次 CAS 已落表，但响应/正文写失败后用户重试：把正文补写一次（空正文也落盘），
      // 不再插第二遍、不再迁移进度/重复加字数。
      // 回放前必须重读当前 meta：gArr 只是请求入口的快照，这期间章节可能已被并发删除，
      // 直接 putText 会把正文重新写到已不在章表里的 key 上（无人引用的孤儿对象）。
      let fresh;
      try {
        fresh = await readBook(store, id);
      } catch {
        return json({ error: '书状态暂不可用，请重试' }, 503);
      }
      const freshAt = fresh && Array.isArray(fresh.chapters)
        ? fresh.chapters.findIndex((c) => c.key === key)
        : -1;
      if (!fresh || fresh.status !== 'ready' || freshAt < 0) {
        return json({ error: '章节已被删除或书状态已变化，请刷新后重试' }, 409);
      }
      try {
        if (await inTrash(store, id)) return json({ error: '书已在回收站中' }, 409);
      } catch {
        return json({ error: '书状态暂不可用，请重试' }, 503);
      }
      try {
        await store.putText(KEY.text(id, key), content);
      } catch {
        return json({ error: '正文写入失败，请重试' }, 409);
      }
      // 写后复核：如果删除恰好发生在「重读 meta」与「putText」之间，立刻回收这次写出的正文。
      // 删除路径自己也会删正文；这里兜的是「删除先删正文、回放后写回」的错序。
      let after;
      try {
        after = await readBook(store, id);
      } catch {
        return json({ error: '书状态暂不可用，请重试' }, 503);
      }
      const afterAt = after && Array.isArray(after.chapters)
        ? after.chapters.findIndex((c) => c.key === key)
        : -1;
      if (!after || after.status !== 'ready' || afterAt < 0) {
        await store.delete(KEY.text(id, key)).catch(() => {});
        return json({ error: '章节已被删除，回放已取消' }, 409);
      }
      return json({
        ok: true,
        key,
        title: after.chapters[afterAt].title,
        chapterCount: after.chapters.length,
        cleanVer: after.cleanVer,
        replayed: true,
      });
    }
  }
  // #145 P3-5：正文落盘挪到 CAS 成功之后。旧写序先落盘再 CAS —— 若 mutateMeta 冲突耗尽
  // 返回 409，这个没人引用的正文对象已写在盘上，而 meta.orphans 只由 replace/sweep 登记，
  // 孤儿清扫（sweepOrphans 只扫 meta.orphans）永远扫不到它 → 只能靠 diag 全量列找。
  // 后移后失败路径零对象残留；「参照章被并发删 → 退化为追加」的分支本来也不该 abort。
  const m = await mutateMeta(
    store,
    id,
    (meta) => {
      if (!Array.isArray(meta.chapters)) meta.chapters = [];
      const arr = meta.chapters;
      // 同一 opId 的两个请求都通过了外层「盘面尚无此 key」检查 → 谁先 CAS 谁插入；
      // 后者在重放时必须短路（否则同一 key 会被 splice 两次，章表出现重复条目）。
      if (opId) {
        const existing = arr.findIndex((c) => c.key === key);
        if (existing >= 0) return { dirty: false, out: { at: existing, count: arr.length, replayed: true } };
      }
      // 插入位按**当前盘面**重算：并发插入/删除之后，照旧下标插会插错位置
      let at = arr.length;
      if (afterKey) {
        const j = arr.findIndex((c) => c.key === afterKey);
        // 参照章被并发删了 → 退化为追加（新章正文已落盘，这里不能 abort 留下孤儿）
        at = j >= 0 ? j + 1 : arr.length;
      }
      at = Math.max(0, Math.min(at, arr.length));
      // 缺省标题按**实际插入位**推导（纯内存，重放安全）：守卫读的 gAt 在重放后可能不再是真实位置
      const title = titleRaw ? safeStr(titleRaw, 120) : '第' + (at + 1) + '章';
      // #145 P2-10：章条目登记 words 基线（实测字数）。后续改这一章时字数差从条目上取，
      // 不再回頭读正文 —— 读盘值在「正文已写、meta CAS 失败、客户端重试」的场景里会把
      // 新正文当旧值算出 0 增量（字数永久少计）。老数据无 words 时按盘面兜底（见 apiPatchChapter）。
      // R150 P3-5：插入同样复核单本上限（create / replace 都截断到 CHAPTER_MAX，只有 insert 从不看）
      if (arr.length >= CHAPTER_MAX) return { abort: json({ error: '章节数超过上限（' + CHAPTER_MAX + ' 章）' }, 409) };
      arr.splice(at, 0, { key, title, words: wordsOf(content) });
      meta.chapterCount = arr.length;
      const baseWc = Number(meta.wordCount);
      meta.wordCount = (Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0) + wordsOf(content);
      const cv = Number(meta.cleanVer);
      meta.cleanVer = (Number.isInteger(cv) && cv > 0 ? cv : 0) + 1;
      meta.updatedAt = Date.now();
      return { out: { at, count: arr.length } };
    },
    g.cur
  );
  if (!m.ok) return metaFail(m);
  // 正文落盘（见上：CAS 成功之后）。失败要单独报：章已入表而正文缺失 → 阅读 404。
  // 带 opId 的客户端重试会复用同一 key 并走上面的回放分支；旧客户端无令牌时仍可能换 key，
  // 但失败路径已尽量收敛（下面尽力摘除条目）。
  try {
    await store.putText(KEY.text(id, key), content); // 空正文也落盘（阅读时提示无内容，不 404）
  } catch {
    // R2 补偿：章已随 CAS 入表而正文没写上 → 悬挂章（阅读 404），且客户端重试插入会换
    // 新 key（newId 每请求一次）→ 同章重复、先插的那套成空壳。尽力摘除条目回退字数，
    // 把失败路径收敛到「什么都没发生」；补偿自身失败也不掩盖 409（编辑器可手删悬挂章，
    // countWords(null)=0 已实测可删）。key 从未有正文落盘 → 不必登记 meta.orphans
    // （孤儿清扫只扫登记过的 key，这里删条目就干净了）。
    try {
      await mutateMeta(
        store,
        id,
        (meta) => {
          const i = chIndex(meta, key);
          if (i < 0) return { dirty: false }; // 已被并发删掉 → 无需补偿
          const w = Number.isFinite(meta.chapters[i].words) ? meta.chapters[i].words : wordsOf(content);
          const baseWc = Number(meta.wordCount);
          meta.wordCount = Math.max(0, (Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0) - w);
          meta.chapters.splice(i, 1);
          meta.chapterCount = meta.chapters.length;
          const cv = Number(meta.cleanVer);
          meta.cleanVer = (Number.isInteger(cv) && cv > 0 ? cv : 0) + 1;
          meta.updatedAt = Date.now();
          return {};
        },
        null,
        2 // 失败路径的尽力补偿：tries 收窄，别把罕见的 R2 抖动放大成额外子请求
      );
    } catch {
      /* 补偿尽力而为：409 照常返回，客户端重试或进编辑器手删 */
    }
    return json({ error: '正文写入失败，请重试' }, 409);
  }
  // 进度迁移放在 CAS 成功之后、用**实际插入位** m.out.at（F4）：原先放在 CAS 之前用守卫读的
  // gAt —— 重放后参照章被并发移动/删除时迁移阈值偏 1 章，且 409/冲突时进度被白迁。progress
  // 与 meta 是两个文件，迁移只读进度自身、与 meta 写序无关 → 放成功之后语义不变、失败面更小。
  // 进度迁移/索引同步是编辑的**后续副作用**：章表与正文已经落盘，若在这里抛 500，
  // 客户端重试插入会生成新 key → 同一章重复。失败只降级为「书架摘要稍旧」，由下一次
  // 书架全量对账修复；响应仍如实告诉用户编辑已生效。
  // 同一 opId 的并发重放（m.skipped）没有新增章节，不能再迁移进度，也不重复刷索引。
  if (!m.skipped) {
    try {
      await shiftProgressOnInsert(store, id, m.out.at);
    } catch {
      /* 进度迁移失败：阅读位置可能差一章，下一次翻章写进度即收敛 */
    }
  }
  let indexSynced = true;
  if (!m.skipped) {
    try {
      await syncIndexAfterEdit(store, m.meta);
    } catch {
      indexSynced = false;
    }
  }
  return json({ ok: true, key, title: m.meta.chapters[m.out.at].title, chapterCount: m.out.count, cleanVer: m.meta.cleanVer, ...(m.out.replayed ? { replayed: true } : {}), ...(indexSynced ? {} : { indexSynced: false }) });
}

/** DELETE /api/books/:id/chapters/:key — 删除一章（正文一并清除） */
async function apiDeleteChapter(store, id, key) {
  const g = await editableMeta(store, id);
  if (!g.meta) return g.resp;
  const gArr = Array.isArray(g.meta.chapters) ? g.meta.chapters : [];
  const gi = gArr.findIndex((c) => c.key === key);
  if (gi < 0) return json({ error: '章节不存在' }, 404);
  if (gArr.length <= 1) return json({ error: '至少保留一章' }, 400);
  const oldWords = wordsOf(await store.getText(KEY.text(id, key))); // 兜底基线：条目无 words 时用
  // #144 P3：正文删除从 CAS **之前**挪到成功之后 —— 旧写序里并发把章删到只剩 1 章时
  // mutateMeta 会短路（i>=0 且 arr.length<=1 → 返回 ok + chapterCount:1），而正文已在
  // 前一步被删 → 客户端拿到「成功」、章表却仍引用已删正文（阅读 404）。改序后 CAS 成功
  // 意味着该 key 必已不在章表，此时才删正文；若进程中断在两者之间，残留正文变成孤儿、
  // 由孤儿清扫兜底（章表不含的 key 才会被清，方向安全）。
  const m = await mutateMeta(
    store,
    id,
    (meta) => {
      const arr = Array.isArray(meta.chapters) ? meta.chapters : [];
      const i = arr.findIndex((c) => c.key === key);
      // 并发已删掉同一章 → 结果已达成：短路成功，不写盘、不重复扣字数（幂等）
      if (i < 0 || arr.length <= 1) return { dirty: false, out: { chapterCount: arr.length } };
      // #145 P2-10：扣减基线优先取条目上的 words（与 apiPatchChapter 同一口径；重放时盘面
      // 可能已被并发 patch 更新过条目 words，用读盘旧值会双扣/漏扣）。
      const w = Number.isFinite(arr[i].words) ? arr[i].words : oldWords;
      const baseWc = Number(meta.wordCount);
      meta.wordCount = Math.max(0, (Number.isFinite(baseWc) ? Math.max(0, Math.floor(baseWc)) : 0) - w);
      arr.splice(i, 1);
      meta.chapterCount = arr.length;
      const cv = Number(meta.cleanVer);
      meta.cleanVer = (Number.isInteger(cv) && cv > 0 ? cv : 0) + 1;
      meta.updatedAt = Date.now();
      return { out: { di: i, chapterCount: arr.length } };
    },
    g.cur
  );
  if (!m.ok) return metaFail(m);
  if (!m.skipped) {
    // 正文删除（见上：CAS 成功后才删）。删除失败不能把已经成功的删章回报成 500 ——
    // 客户端重试 DELETE 只会拿到 404，章表已删、正文残留成孤儿。登记 orphan 让
    // 下次 sweepOrphans/diag 收尾，响应仍如实返回「章已删除」。
    let bodyDeleted = true;
    try {
      await store.delete(KEY.text(id, key));
    } catch {
      bodyDeleted = false;
      await mutateMeta(
        store,
        id,
        (meta) => {
          const or = Array.isArray(meta.orphans) ? meta.orphans : [];
          if (or.includes(key)) return { dirty: false };
          meta.orphans = or.concat(key);
          meta.updatedAt = Date.now();
          return {};
        },
        null,
        2
      ).catch(() => {});
    }
    try {
      await shiftProgressOnDelete(store, id, m.out.di, m.out.chapterCount);
    } catch {
      /* 进度迁移失败：下一次翻章写进度会收敛 */
    }
    try {
      await syncIndexAfterEdit(store, m.meta);
    } catch {
      /* 索引同步失败：下一次书架全量对账修复 */
    }
    return json({ ok: true, chapterCount: m.out.chapterCount, cleanVer: m.meta.cleanVer, wordCount: m.meta.wordCount, ...(bodyDeleted ? {} : { bodyDeleted: false }) });
  }
  return json({ ok: true, chapterCount: m.out.chapterCount, cleanVer: m.meta.cleanVer, wordCount: m.meta.wordCount });
}


/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { apiPutChapter, apiPutChapters, apiPutRaw, apiRawGet, apiUpdateChapters, apiPublish, apiRollback, apiBookMeta, apiPatchBook, apiChapter, apiPatchChapter, apiInsertChapter, apiDeleteChapter };
