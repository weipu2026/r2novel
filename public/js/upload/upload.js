/* upload/upload.js — 上传核心链路（入库 / 同名处理 / 章节 bulk / 原件留档 / 发布）
 *
 * 链路：collectPayload 组装 payload → createAndUpload（或 uploadToExisting 替换/追加）
 *      → uploadChapters → uploadBulkAndRaw（正文 bulk 与原件 raw 并行）→ finalizeUpload 发布。
 *
 * 两条不许破坏的约定（都踩过坑）：
 *   1. 全程只认调用方传进来的 session 快照，绝不读 upSession.current() —— 上传期间当前会话
 *      可能已被换文件/粘贴替换，读它就会产出「标题A / 正文B」的坏书且全程无报错。
 *   2. 原件（raw）是可选附件：失败降级为 { rawFailed:true } 警告，绝不让它把整本正文一起删掉。
 */
import { els, $, esc, normTitle } from '../dom.js';
import { api, fmtWords, ApiError } from '../store.js';
import { CHAPTER_MAX, BULK_CHAPTER_BATCH } from '../shared-const.js';
import { toast } from '../ui.js';
import { host } from './ctx.js';
import { buildBookPayload } from './payload.js';
import { syncPreviewLock } from './preview.js';
import * as upSession from './session.js';

function collectPayload(session) {
  const preview = session.preview; // 唯一调用点 onConfirm 必传 session 快照；不兜底当前会话，宁可 fail loud
  if (preview.chapters.length > CHAPTER_MAX) toast(`章节数超过上限 ${CHAPTER_MAX}，多余章节将被截断`, 2600);
  // 「字段从哪来」（DOM 输入框 + 会话快照）在此决定；「怎么组装」单点在 payload.js，
  // 与批量导入路径共用（原先两份字面量已发生语义漂移，加字段漏一处是静默的）。
  return buildBookPayload({
    title: els.upTitle.value.trim() || session.title,
    author: els.upAuthor.value.trim(),
    tags: host().parseTagInput(els.upTags.value),
    note: els.upNote.value.trim(),
    chapters: preview.chapters,
    words: preview.words,
  });
}

export function setProg(pct, text) {
  els.upProgBar.style.width = Math.round(pct * 100) + '%';
  els.upProgText.textContent = text;
}

/** 新建链路失败后的半成品清理：只删「确认未发布」的草稿。
 *  probe 返回 ready 时绝不能删——publish 可能已成功、只是响应丢失；unknown 时也不盲删
 *  （交给书架「检查残留」或重试发布），避免把一本已入库的书移进回收站。 */
export async function cleanupCreatedBook(id) {
  if (!id) return 'missing';
  const st = await probeBookState(id);
  if (st === 'creating' || st === 'missing') await api.deleteBook(id).catch(() => {});
  return st;
}

export async function onConfirm() {
  if (upSession.isImporting()) return; // 批量导入中：runPreview 会重启用确认按钮，这里兜底屏蔽
  if (upSession.isUploading()) return; // 已有一次上传在飞：防重复提交
  const cur = upSession.current();
  if (!cur || !cur.preview || !cur.preview.chapters.length) return;
  // 冻结本次会话快照：此后每次 await 之后都从 session（这份快照）取数据，而非 session 模块的当前值。
  // 即便期间当前会话被换文件/重置，本次上传仍用当初确认的那份，从根上杜绝串台。
  const session = cur;
  const payload = collectPayload(session);
  // 冻结章节数组：uploadMany 在 createBook/updateChapters 的 await 窗口**之后**才读正文，
  // 期间用户切换清洗控件会让 runPreview 就地替换 session.preview（会话快照只防「会话被换」，
  // 防不了这种就地改写）→ 章节标题（已按旧表建书）与正文（才读新表）错位，产出「第 N 章标题
  // 配第 M 章正文」的坏书且全程无报错（2026-10-01 审计实锤）。冻结后 uploadMany 只认这份。
  // 深拷贝而非同引用：用户在上传中仍可能改预览（UI 侧另有 isBusy 禁用兜底，见 preview.js
  // renderPreviewChapters），同引用会让改动穿透进本次上传 → 标题与正文错配、删章导致错位
  // （2026-10-06 审计 P1-3）
  session.frozenChapters = session.preview.chapters.slice(0, CHAPTER_MAX).map((c) => ({ ...c }));
  const keepRaw = els.upKeepRaw.checked;
  upSession.setCreatedId(null);
  upSession.setUploading(true);
  els.upConfirm.disabled = true;
  // #146 P2-6：上传一开始就锁预览行。只禁用确认按钮不够 —— 下面的 await 窗口里用户还能改标题/删章，
  // 而真正入库的是上面冻结的 frozenChapters 快照 → 改动被静默丢弃（用户以为改到了）。
  syncPreviewLock();
  els.upProgWrap.classList.remove('hidden');

  try {
    let pub = null;
    if (session.updating && session.updating.id) {
      pub = await uploadToExisting(session.updating.id, session.updating.op, payload, keepRaw, session);
    } else {
      const dup = host().getBooks().find((b) => normTitle(b.title) === normTitle(payload.title));
      if (dup) {
        const mode = await askDup(dup);
        if (!mode) {
          els.upProgWrap.classList.add('hidden');
          els.upConfirm.disabled = false;
          return;
        }
        // forceCopy=true：上面这个弹窗已经问过「另存副本」，服务端判重不得再问第二遍（P2-2）
        if (mode === 'new') pub = await createAndUpload(payload, keepRaw, session, true);
        else pub = await uploadToExisting(dup.id, mode, payload, keepRaw, session);
      } else {
        pub = await createAndUpload(payload, keepRaw, session);
      }
    }
    upSession.setUploading(false); // 上传已成功：先解冻再刷书架，loadShelf 期间用户即可开始下一次上传
    // 必须在此清半成品 id（2026-10-06 审计 P0 实锤）：createdId 的语义是「本次创建出来的书」，
    // 成功后即作废。残留它会被**下一次**批量导入的失败分支（files.js catch）当成「本次刚创建的半成品」
    // → deleteBook(残留 id) 把上一本已成功入库、正在书架上阅读的书移进回收站，30 天后彻底删除 = 静默真丢。
    // ARCHITECTURE.md 写的「publish 成功置 null」此前从未在代码里落地。
    upSession.setCreatedId(null);
    toast(pub && pub.rawFailed ? '《' + payload.title + '》已入库，但原件上传失败，重洗不可用' : '《' + payload.title + '》已入库', 2200);
    upSession.clear();
    els.upFile.value = '';
    // 用户可能早已点「取消」离开上传页去读书了（长任务不锁界面）：此时只刷新数据，
    // 别把人从阅读页强行拽回书架（2026-10-01 审计 P3）
    if (!els.upload.classList.contains('hidden')) host().showView('shelf');
    // 服务端为让发布开销与书库规模无关，已不再回传 books 快照（P2-5）→ 走下面的 loadShelf() 兜底；
    // 分支保留：旧版 worker 仍会回传快照，此时省一次 GET /api/books（慢链路 ≈2s）
    if (pub && pub.books) await host().loadShelf({ books: pub.books }).catch(() => {});
    else await host().loadShelf().catch(() => {}); // 兜底：旧版 worker 无 books 字段时走原刷新路径
  } catch (e) {
    // 新建流程中途失败 → 书停在 creating 且从未进书架：看不见、回收站也清不掉。
    // 只删确认未发布的草稿；probe 说 ready（publish 已成功但响应丢失）时保留，不能误删已入库的书。
    if (upSession.createdId()) {
      await cleanupCreatedBook(upSession.createdId());
      upSession.setCreatedId(null);
    }
    els.upProgWrap.classList.add('hidden');
    els.upConfirm.disabled = false;
    // 用户在同名弹窗里点「取消」是主动放弃，不是失败：静默复位即可，别打红色失败文案误导
    if (e && e.message === '已取消') return;
    // 已回滚到可读态时要说清「书还在、能打开」，否则用户会以为整本没了；
    // degraded 必须如实说明「回滚未完成」，不能假报已恢复。
    toast(
      e && e.rolledBack
        ? '更新中断，书已恢复可读（缺失章节请重新上传或「重新清洗」）：' + (e.message || e)
        : e && e.degraded
          ? '更新中断，且服务端未能完整回滚；书可能停在「更新中」，请重试或联系管理员：' + (e.message || e)
          : e && e.rollbackUnknown
            ? '与服务器失联，无法确认更新是否已回滚；请刷新书架确认，不要重复上传：' + (e.message || e)
            : '上传失败：' + (e.message || e),
      3600
    );
  } finally {
    upSession.setUploading(false); // 无论成败都解冻上传会话
    // #146 P2-6：解冻后立刻放行预览行 —— 失败重试时用户必须还能继续改标题/删章/换文件
    syncPreviewLock();
  }
}

/** 同名提示（F3/F4）：更新(替换/追加) 还是 另存新书 */
function askDup(dup) {
  return new Promise((resolve) => {
    host().openModal(`
      <h3>发现同名书籍</h3>
      <p class="modal-sub">书架已有《${esc(dup.title)}》（${dup.chapterCount} 章 · ${fmtWords(dup.wordCount)}）。要新建一本还是更新它？</p>
      <div class="m-row"><button class="primary" id="dpReplace" type="button">整本替换</button><span class="grow muted">用新文件覆盖《${esc(dup.title)}》，按章节名尽力保留进度</span></div>
      <div class="m-row"><button class="ghost" id="dpAppend" type="button">追加章节</button><span class="grow muted">保留原章，新章节从末尾续接（适合补连载）</span></div>
      <div class="m-row"><button class="ghost" id="dpNew" type="button">另存副本</button><span class="grow muted">自动加「（副本）」编号存为新书</span></div>
      <div class="m-acts"><button class="ghost" id="dpCancel" type="button">取消</button></div>`);
    const pick = (mode) => { host().closeModal(); resolve(mode); };
    $('#dpReplace', els.modalBox).addEventListener('click', () => pick('replace'));
    $('#dpAppend', els.modalBox).addEventListener('click', () => pick('append'));
    $('#dpNew', els.modalBox).addEventListener('click', () => pick('new'));
    $('#dpCancel', els.modalBox).addEventListener('click', () => { host().closeModal(); resolve(null); });
  });
}

/** 「另存副本」：自动加「（副本N）」编号直至服务端接受（防御旧书单竞态下的同名）。 */
async function createCopy(payload, keepRaw, session) {
  let k = 1;
  let created = { duplicate: true };
  while (created.duplicate && k <= 50) { // 上限防御：极端情况下不至于打空转请求
    const t = payload.title + '（副本' + (k === 1 ? '' : k) + '）';
    created = await api.createBook({ ...payload, title: t });
    k++;
  }
  if (created.duplicate) throw new Error('无法创建副本（同名冲突过多）');
  upSession.setCreatedId(created.id);
  return uploadChapters(created.id, created.chapterKeys, keepRaw, session);
}

async function createAndUpload(payload, keepRaw, session, forceCopy = false) {
  const created = await api.createBook(payload);
  if (created.duplicate && created.needCreate && created.book) {
    // forceCopy：调用方（onConfirm 里按本地书架判重的那个弹窗）**已经问过**「另存副本」了。
    // 这里再问一次 ＝ 同一个对话框弹第二遍 —— 而服务端对同名书恒定回 duplicate，所以只要走
    // 本地判重这条路就必然双弹（2026-12-02 复审 P2-2）。更糟的是第二遍仍摆着「整本替换 /
    // 追加章节」，与用户刚表达的意图相反，误点即覆盖原书。服务端判重降级为单纯的第二道校验。
    if (forceCopy) return createCopy(payload, keepRaw, session);
    const mode = await askDup(created.book);
    if (!mode) throw new Error('已取消');
    if (mode === 'new') return createCopy(payload, keepRaw, session);
    return uploadToExisting(created.book.id, mode, payload, keepRaw, session);
  }
  upSession.setCreatedId(created.id);
  return uploadChapters(created.id, created.chapterKeys, keepRaw, session);
}

async function uploadToExisting(id, op, payload, keepRaw, session) {
  // append 不覆盖书名/作者/标签（保留旧书的）；replace 全量带
  // #145 P2-9：append 带「文件内容批次令牌」（SHA-256 前 8 字节的十六进制）。同一文件重试 →
  // 同令牌 → 服务端 meta.pending 命中 → 直接回放上次已登记的 chapterKeys，不再追加一批。
  // 旧行为：章表已追加、正文 bulk 传失败 → 重试时书架又多一套相同章节、第一套全是空壳
  // （阅读 404），且 creating 态的书进不了编辑器，只能整本 replace 重传自救。
  let batch = '';
  if (op === 'append' && session && session.bytes) {
    try {
      const d = await crypto.subtle.digest('SHA-256', session.bytes);
      batch = [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      /* 非安全上下文等取不到摘要 → 不带令牌退回旧行为，不阻断上传 */
    }
  }
  const body = op === 'append'
    ? { op, chapters: payload.chapters, wordCount: payload.wordCount, ...(batch ? { batch } : {}) }
    : { op, ...payload };
  const n = payload.chapters.length; // 本次实际要传的正文数
  let updateOk = false;
  let finalizeStarted = false;
  let rawRes = null;
  try {
    const updated = await api.updateChapters(id, body);
    updateOk = true;
    // 从这一行起，书在服务端已经是 creating（读章/章节编辑/回收站恢复三条路径全 409）。
    // 下面任何一步失败都必须把状态掰回来 —— 否则书永久卡在「更新中」，用户除了整本重传无路可走
    // （R150 P1-3：移动网络在 bulk 阶段中断是最常见的失败点）。
    const keys = updated.chapterKeys || [];
    const startKeyIdx = keys.length - n; // replace→0（全部重传）；append→旧章数（只传新章）
    if (startKeyIdx < 0) throw new Error('章节表与正文不匹配，已中止');
    // 必须走 finalizeUpload 合并（而非只回传 rawFailed）：发布成功后由 finalizeUpload 内的
    // onConfirm 分支刷新书架（publish 自 2026-09-17 起不再回传 books 快照，无快照时走 loadShelf 全量刷新）
    rawRes = await uploadBulkAndRaw(id, keys.slice(startKeyIdx), keepRaw, session, op);
    finalizeStarted = true;
    return await finalizeUpload(id, rawRes);
  } catch (e) {
    // updateChapters 自己返回 4xx（书在更新中/不存在/参数错）说明它没有进入写入阶段，
    // 绝不能因为「盘上恰好是 creating」就去 rollback——那会把另一个标签页正在进行的更新回滚掉。
    // 只有网络错误（无状态）、5xx，或 updateChapters 已成功之后的失败，才需要探测真实状态。
    const mayHaveApplied = updateOk || !(e instanceof ApiError) || !e.status || e.status >= 500;
    if (!mayHaveApplied) throw e;
    // updateChapters 已成功之后的 4xx（bulk 某批 404/413、publish 同名/回收站/容量）同样可能
    // 把书留在 creating：必须继续探测并回滚，不能在这里直接 throw 后一走了之。
    // 先把「真实状态」问清楚再决定回滚：请求超时/响应丢失时，服务端可能已经发布成功，
    // 盲目 rollback 会把一本已 ready 的书重新打开成 creating。
    const st = await probeBookState(id);
    if (st === 'ready' && finalizeStarted) {
      // publish 已落地，只是响应没回来 → 当成功处理，绝不删除/回滚。
      return { ...(rawRes || {}), recovered: true };
    }
    if (st === 'creating' || (st === 'missing' && updateOk)) {
      const r = await api.rollbackBook(id, { op, count: n, wordCount: payload.wordCount, batch }).catch(() => null);
      // 只有服务端明确说 restored 才敢对用户说「已恢复可读」；degraded 必须如实上报。
      if (e && typeof e === 'object') {
        if (r && r.rolledBack === true) e.rolledBack = true;
        else if (r && r.degraded) e.degraded = true;
        else if (!r) e.rollbackUnknown = true;
      }
    } else if (st === 'unknown' && updateOk && e && typeof e === 'object') {
      // 连状态都探不到：不要盲发 rollback（publish 可能已成功），如实提示用户刷新确认
      e.rollbackUnknown = true;
    }
    throw e;
  }
}

/** 网络异常后探测书的真实状态：
 *  ready = 已发布（publish 成功但响应丢失）；creating = 需要回滚；unknown = 连不上/404/其他。
 *  409 是 bookMeta 对 creating 的既定响应，按 creating 处理。 */
async function probeBookState(id) {
  try {
    const meta = await api.bookMeta(id);
    if (meta && meta.status === 'ready') return 'ready';
    if (meta && meta.status === 'creating') return 'creating';
    return 'unknown';
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) return 'creating';
    if (e instanceof ApiError && e.status === 404) return 'missing'; // 有写入但不在架：同名冲突/已删
    return 'unknown';
  }
}

/** 章节正文与原件留档互不依赖 → 并行上传（原件藏在正文传输窗口里，不再独占一程 RTT，
 *  慢链路下省掉 raw 请求的全部串行等待）；两者都落定后才发布，避免半成品发布。
 *  bulk 失败时仍等原件落定再抛错，让清理（删书）在无在途写的情况下进行，不留竞态孤儿。
 *  raw 是可选附件（不勾「保留原件」就没有，书照样合法）→ 失败不算上传失败：
 *  返回 { rawFailed:true }，由调用方决定提示文案；书照常发布，仅重洗不可用。
 *  （旧实现 raw 失败 throw → onConfirm 兜底 deleteBook，会因非必需附件失败删掉整本正文。） */
async function uploadBulkAndRaw(id, keys, keepRaw, session, op) {
  // 一律用会话快照（session），不读 upSession.current() —— 上传期间当前会话可能已被换掉
  if (!session) throw new Error('上传会话已失效，请重新选择文件');
  // #146 P2-2：append **绝不**写原件。raw/<id>.txt 是「整本重新清洗」的唯一数据源，而追加时的
  // session.bytes 只是这次新增的章节片段 → 覆盖后点「重新清洗」会用片段替换掉整本正文（老章节
  // 全丢，且发布前没有任何提示）。保留旧原件：重洗仍是全量口径；本次新追加的章不在重洗结果里，
  // 但那是可恢复的（再追加一次），比整本丢失好得多。
  const rawP = keepRaw && op !== 'append' && session.bytes ? api.putRaw(id, session.bytes) : null;
  // raw 在后台并行传输：bulk 进度文字里捎带原件状态，慢链路下 20s 黑箱不再像卡死。
  // 立刻挂一个空 catch：bulk 先失败时 rawP 可能先 reject，不能让它在 await 之前成为未处理拒绝。
  if (rawP) rawP.catch(() => {});
  upSession.setRawReq(rawP);
  if (rawP) setProg(0, `上传章节 0/${keys.length}（原件传输中…）`);
  let bulkErr = null;
  try {
    // 只认确认时刻冻结的章节数组（frozenChapters）：preview 可能已被在飞窗口内的控件
    // 切换就地替换，直接读它会造成标题/正文错位（见 onConfirm 的冻结注释）
    await uploadMany(id, keys, session.frozenChapters || session.preview.chapters);
  } catch (e) {
    bulkErr = e;
  }
  let rawFailed = false;
  if (rawP) {
    try {
      await rawP;
    } catch {
      rawFailed = true; // raw 失败降级为警告，不再向上抛
    }
  }
  upSession.setRawReq(null);
  if (bulkErr) throw bulkErr;
  return { rawFailed };
}

/** raw 请求是否仍在途（仅用于进度文案；rawP 只在 uploadBulkAndRaw 内可见，故挂到会话状态） */
function rawInFlight() {
  return upSession.rawReq() != null;
}

/** 收尾：发布（创建/替换/追加/批量导入共用）。返回 publish 响应与 rawFailed 合并结果。 */
async function finalizeUpload(id, rawRes) {
  setProg(1, '发布中…');
  try {
    const pub = await api.publish(id);
    return { ...rawRes, ...pub };
  } catch (e) {
    // 4xx 是明确的业务失败（同名冲突 / 书在回收站 / 状态不允许），不是「响应丢失」：
    // 不能拿盘上残留的 ready 状态把它当成功，否则用户看到「上传成功」但书根本没上架。
    if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
    // publish 的响应丢失但服务端已成功是最危险的误判源：调用方 catch 会 deleteBook。
    // 先探真实状态；ready 就当发布成功返回，creating 才交给上层回滚。
    const st = await probeBookState(id);
    if (st === 'ready') return { ...rawRes, recovered: true };
    throw e;
  }
}

export async function uploadChapters(id, keys, keepRaw, session) {
  const rawRes = await uploadBulkAndRaw(id, keys, keepRaw, session);
  return finalizeUpload(id, rawRes);
}

/** 批量上传章节正文（bulk 接口，按批切 + 3 批在途流水线）：
 * 服务端 meta 校验从「每章一次」收敛到「每批一次」，请求数也从每章 1 个降到每批 1 个，
 * 连续上传大幅减负（Free 计划请求数/天是硬配额）。
 * 并发：慢链路（CF 边缘 RTT 200ms+）下纯串行会在等服务端响应时闲置上行，
 * 3 批在途把上行带宽喂满；批与批的 key 互不相同、服务端只是并发写独立对象，乱序到达无影响。
 * 批大小自适应（2026-09-09 实测驱动）：同一请求内服务端 R2 并发写被压到 ~3 个，
 * 小书（≤40 章）只有 1 批时 9 章写 3.4s（t.put=3386ms）全挤在一个请求里排队。
 * 批大小 = min(40, max(2, ceil(n/3)))：小书拆成 3 个并发请求各写 ~1 波，
 * 写阶段大幅提前；大书（千章级）仍 40 章/批，避免每批 0.7s meta 读拖累总量。
 * 分批双护栏：章数 ≤ BULK_CHAPTER_BATCH（与后端共享常量对齐，防 413 拒收），
 * 且批字节 ≤ 12MB——后端 bulk 单批还有 16MB 总字节护栏，40 章×1.9MB 最坏 76MB 会撞上；
 * 按字节再切批，保证任何大书都能上传而不被单批上限误伤。 */
async function uploadMany(id, keys, chapters) {
  if (!Array.isArray(keys) || !Array.isArray(chapters) || keys.length !== chapters.length) {
    throw new Error('章节表与正文数量不一致，已中止上传');
  }
  const n = keys.length;
  if (!n) return;
  const CONC = 3; // 在途批数：再高对单用户上行收益递减，且抬高手机端内存峰值
  // 自适应批大小（见上注释）；min 保证大书不退化，max(2,·) 保证小书也能拆出 ≥2 个并发请求
  const BATCH = Math.min(BULK_CHAPTER_BATCH, Math.max(2, Math.ceil(n / CONC)));
  const BATCH_BYTES = 12 * 1024 * 1024; // 批字节护栏（< 后端 16MB maxTotal，留 JSON 转义余量）
  const enc = new TextEncoder();

  // 第一步：按护栏把批次边界全部算好（[start,end) 区间，纯本地零网络）
  const bounds = [];
  let i = 0;
  while (i < n) {
    const start = i;
    let bytes = 0;
    while (i < n && i - start < BATCH) {
      const c = chapters[i];
      const text = c && c.content != null ? c.content : '';
      const size = enc.encode(text).byteLength;
      // 至少发 1 章（单章 ≤FIT 上限远小于预算），之后字节将超则切下一批
      if (i > start && bytes + size > BATCH_BYTES) break;
      bytes += size;
      i++;
    }
    bounds.push([start, i]);
  }

  // 第二步：3 个 worker 从队列领批并发上传（单线程 JS，next 游标无竞态）
  // #144 P2-10：旧实现 `Promise.all(workers)` 一失败就 reject，但其余 worker **不会停**——
  // 继续领批把章节写进同一本书；而调用方（onConfirm）此刻正按「失败 → 删半成品」清理，
  // 迟到批次会在已删书 id 下重建孤儿对象；且其余 rejection 无人接收（unhandled rejection）。
  // 改为：任一批失败 → 置 aborted，worker 不再领新批，等齐在飞批次后把首个错误统一抛出
  //（在飞批次无法取消，但收尾即停；调用方清理时已无在飞写）。
  let done = 0;
  let next = 0;
  let aborted = false;
  let firstErr = null;
  const worker = async () => {
    while (!aborted && next < bounds.length) {
      const [s, e] = bounds[next++];
      const items = [];
      for (let k = s; k < e; k++) {
        const c = chapters[k];
        items.push({ key: keys[k], text: c && c.content != null ? c.content : '' });
      }
      try {
        const r = await api.putChapters(id, items);
        done += (r && r.count) || 0;
        setProg(done / n, `上传章节 ${done}/${n}${rawInFlight() ? '（原件传输中…）' : ''}`);
      } catch (err) {
        if (!firstErr) firstErr = err;
        aborted = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, bounds.length) }, worker));
  if (firstErr) throw firstErr;
}
