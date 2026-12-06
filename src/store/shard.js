/**
 * r2novel — 书架索引 v2：分片存储 / 摘要对账 / handle 保存
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 */

import { getWithEtag, tryParseJson, putIf } from '../core/base.js';
import { KEY_IDX, KEY, IDX_SHARD_MAX, IDX_SAVE_TRIES } from '../core/const.js';
import { openIndex } from './open.js';

/* ---------------- 数据读写助手 ---------------- */

/** 路由参数白名单：id / 章节 key 仅允许 URL 安全字符，杜绝存储路径注入（dev fs / R2 key） */
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const isSafeId = (s) => SAFE_ID.test(s || '');

function newId() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  // 8 字节直接累加进 JS number 会丢低位（double 只有 53 位尾数，实际熵约 53 位）。
  // 改为逐字节 hex：长度 16、熵 64 位，且仍是 SAFE_ID 允许的 [a-z0-9_] 字符集。
  return 'n_' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** 回收站条目的删除版本。deletedAt 是毫秒时间戳：同一毫秒内「恢复→再软删」时
 *  两次 Date.now() 可能相同，只比 deletedAt 会把第二次删除误判成同一个版本。
 *  token 与时间戳分开存，旧条目没有 token 时按 undefined 比较，兼容历史数据。 */
function newTrashToken() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const safeStr = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>"']/g, '').slice(0, max).trim();

/** 字数统计（去所有空白后计数）—— 实现单点在 shared-text.js 的 countWords，与前端 cleaner 同一份。
 *  本文件不 import 它：增量字数修正已移到 api/chapters.js（那里以别名 wordsOf 引入）。 */

/* ---------------- 书架索引：v2 分片存储（千本级写放大消除 + 损坏自愈） ----------------
 * v1 是单文件 meta/index.json，任何一本书的任何改动都要全量重写（千本 ≈300KB/次），
 * 且 readIndexRaw 解析失败会静默回落空书架、下一次写把空架固化 —— 真·数据丢失路径。
 * v2 分片后：
 *   写 = 只写脏分片（+片级 bak）+ 成员变化时的 root（+bak），写放大 O(全库)→O(分片)；
 *   读 = root + 分片聚合，GET /api/books 响应形状不变（前端零改动）；
 *   自愈 = root 坏→root.bak→由分片内容重建；分片坏→片.bak→仍坏则**按空片处理且拒绝写入**
 *         （书在 R2 里的 meta 都还在，会以「无主书」出现在残留扫描，经回收站即可找回）。
 * 迁移：首次 openIndex 发现 root 不存在 → 读 v1 index 切片写 root/分片，零手工、用户无感；
 *       index.json 本体保留不动（回滚旧代码时仍有完整只读快照）。
 */
/** root 分片数上界（R150 P2-2）。全量加载会按 root.shards 直接 Array.from 出片号列表 ——
 *  一个被写坏的 shards: 1e9 足以在 Workers 128MB 里当场 OOM，且此后每次 /api 都崩。设计规模
 *  40 片 = 1 万本（IDX_SHARD_MAX=250），这里给到 1000 片（25 万本）纯属护栏，正常库永远碰不到。
 *  map 必须是**对象**而不是数组：[] 也满足 typeof === 'object'，会让后面的 map[id] 读写
 *  走进一个「看着合法、语义全错」的布局里。 */
const IDX_SHARD_LIMIT = 1000;

const looksRoot = (r) =>
  !!r &&
  r.v === 2 &&
  Number.isInteger(r.shards) &&
  r.shards >= 0 &&
  r.shards <= IDX_SHARD_LIMIT &&
  !!r.map &&
  typeof r.map === 'object' &&
  !Array.isArray(r.map);

/** 全量读索引：books 给书架/判重，incomplete 给 fail-closed 判据，shards 给容量护栏。
 *  不能只透传 books —— 503 分支与建书容量判断都依赖后两个字段。 */
const readIndex = (store) => openIndex(store).then((h) => ({
  books: h.books,
  incomplete: h.incomplete,
  shards: h.shardCount,
}));

// #145 P3-1：分片数熔断线（与 opds 原有 inline 检查同一把尺）。全量读索引 = 1+K 个子请求，
// K≥49 直接顶穿平台 50 硬顶；且各端点自身还要花 trash 读 / meta 读 / list 页 —— 早在 50 之前
// 就已无预算干活（diag room=0、purge deleted=0、tags updated=0）。41 片 ≈1.02 万本：
// 超限的端点先探 root（1 次读）再决定，报 409 + 可操作指引，而不是 502/500 或死循环续调。
const IDX_SHARD_CAP = 40;
/** 探测 root 声明的分片数（1 次读，**不读分片**）。给「熔断判据必须在全量读之前」的端点用。
 * 返回 { shards, opts }：
 *   · shards = 分片数；探不出（读失败 / 缺失 / 双坏）→ 0 = 「未知」→ 调用方按未超限继续，交给
 *     openIndex 自己的自愈链（bak → 由分片重建）去处理；
 *   · opts 可直接喂给 openIndex(store, opts) 复用这次读（省 1 子请求）。**读失败时是 undefined**：
 *     那种情况下 rootRaw=null 只表示「没读到」，当成「root 不存在」喂进去会让 openIndex 误判成
 *     新装库去 migrateV1（把 v2 分片库当 v1 重迁）—— 所以宁可不复用。
 *   #145 R11：原实现（只认主 root、探不出即 fail-open 返回 0）在 root 损坏时会让熔断线彻底失效，
 *   而 root 损坏恰恰是要走「由分片重建」→ 必然全量读分片的最坏场景。故这里补一次 bak 兜底，
 *   只为拿分片数这个判据；内容仍由 openIndex 统一走它自己的 bak/重建语义，不在这里复述。 */
async function probeIdxRoot(store) {
  let probe;
  try {
    probe = await getWithEtag(store, KEY_IDX.root);
  } catch {
    return { shards: 0, opts: undefined, raw: null }; // 读失败：不复用、不判超限（别把「没读到」当「不存在」）
  }
  const raw = probe ? probe.text : null;
  const opts = { rootRaw: raw, rootEtag: probe ? probe.etag : null };
  const root = raw != null ? tryParseJson(raw) : null;
  // raw 始终是**主 root 那次读**（不是 bak）：指纹只能基于主 root 的 etag 建，
  // 主 root 损坏时应当 fp=null 让 openIndex 走自愈，而不是拿 bak 的 etag 冒充。
  if (looksRoot(root)) return { shards: Number(root.shards), opts, raw: probe };
  const bak = await getWithEtag(store, KEY_IDX.rootBak).catch(() => null);
  const rb = bak ? tryParseJson(bak.text) : null;
  return { shards: looksRoot(rb) ? Number(rb.shards) : 0, opts, raw: probe };
}

/** 探测 root 分片数是否超熔断线。返回超限时的分片数（0 = 未超限 / 探不出）。
 * cap 默认是全站熔断线；个别端点自己的预算判据更松/更紧时按自己那条传（见 apiTagsMerge /
 * apiPurgeOrphans —— 探针只负责把**该端点的既有判据**前移，不改变判据本身）。 */
async function shardCapExceeded(store, cap = IDX_SHARD_CAP) {
  const p = await probeIdxRoot(store);
  return p.shards > cap ? p.shards : 0;
}

/** 回收站原文 → { books: [...] }。
 *  语法损坏（truncated JSON）必须**抛错**：旧实现把 parse 失败当空表，下一次软删就会用
 *  「空表 + 新条目」覆盖整份回收站，前面所有可恢复记录一次消失。
 *  合法 JSON 但结构不对（{} / [] / {"books":null} / {"books":"x"}）仍归一为空表：
 *  它们不是「盘面坏到无法读」，历史版本的测试与旧数据都依赖这个宽容语义。 */
const TRASH_CORRUPT = '回收站数据损坏（trash.json 不是合法 JSON），已停止所有写操作';
const parseTrash = (t) => {
  if (t == null) return { books: [] };
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    throw Object.assign(new Error(TRASH_CORRUPT), { code: 'TRASH_CORRUPT' });
  }
  if (!j || !Array.isArray(j.books)) return { books: [] };
  // books 数组里的 null / 原始值同样按「不可读的条目」丢弃：不丢的话 inTrash 的
  // `b.id` 会直接 TypeError，把回收站巡检/软删守卫打成 500。
  return { books: j.books.filter((b) => b && typeof b === 'object') };
};

const readTrash = async (store) => parseTrash(await store.getText(KEY.TRASH));

/** creating 书被软删后条目就躺在 trash.json 里等 purge —— 此时续传的正文全是白写：
 * purgeOnce 连 meta 带 text/<id>/ 前缀一并删。补一道 trash 守卫挡掉这个竞态窗口。
 * ⚠️ 不能照抄 apiUpdateChapters 的 indexHas —— creating 书压根不进索引（建书只写 meta+status，
 * 进索引是 publish/restore 的事），用了会把每一次正常上传都拦成 404。
 * ⚠️ 读失败/语法损坏必须**向上抛**（fail-closed），绝不能 catch 成空表：那会把「回收站里有
 * 这本书」误判成「没有」，让已删除的书继续接收正文。 */
const inTrash = async (store, id) => {
  const t = await readTrash(store);
  return (t.books || []).some((b) => b.id === id);
};

/** 给回收站条目打「索引不确定」标记。软删/恢复的 idx.save 失败后调用：
 *  root 与分片可能半写（两套真相），purgeOnce 看到 blocked 会做全量严格核验，
 *  确认不在架才允许删。标记失败不掩盖主错误（调用方仍抛原异常）。 */
async function markTrashBlocked(store, ids) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [ids].filter(Boolean);
  if (!list.length) return;
  try {
    await updateTrash(store, (t) => {
      let dirty = false;
      for (const id of list) {
        const i = t.books.findIndex((b) => b.id === id);
        if (i < 0 || t.books[i].blocked === true) continue;
        t.books[i] = { ...t.books[i], blocked: true };
        dirty = true;
      }
      return { dirty };
    });
  } catch {
    /* 标记失败不推翻主错误：purge 仍有 indexHasStrict 的 root 校验收口 */
  }
}

/**
 * trash.json 的「读—改—写」（CAS 乐观锁 + 冲突重放）。与 updateBrute 同源：整文件无条件覆盖写
 * 会让并发的两次「摘条目」互相吃掉对方 —— 被吃掉的那本书既不在索引也不在回收站，UI 里彻底消失
 * （meta/正文还在 R2，只能靠「检查残留」找回）。软删 / 批量软删 / 恢复 / 彻底删除都会碰它。
 * mutate(t) 就地改 t 并返回 { out, dirty }；dirty === false 表示无需落盘。
 * ⚠️ mutate **可能被重放多次**：结果必须每次都从 t 重新推导，外层计数要累加就先清零。
 * pre：调用方已经读过一次（恢复要先按 id 找到条目）→ 传进来复用，省一次子请求；冲突重试时重新读。
 */
async function updateTrash(store, mutate, tries = 3, pre = null) {
  let snapshot = pre;
  for (let i = 0; i < tries; i++) {
    const cur = snapshot || (await getWithEtag(store, KEY.TRASH));
    snapshot = null;
    const t = parseTrash(cur && cur.text);
    const r = mutate(t);
    if (r.dirty === false) return r.out;
    const w = await putIf(store, KEY.TRASH, JSON.stringify(t), cur ? cur.etag : null);
    if (w.ok) return r.out;
  }
  // 重试耗尽（极端抖动）：再读一次最新状态叠加后做**最后一次 CAS**，不再无条件覆盖。
  // 之前的无条件 putText 会在并发恢复/软删时把别人刚写的条目吃掉；这里失败宁可 409，
  // 让客户端重试，也不制造「索引还在、回收站却少了记录」的双失。
  const cur = await getWithEtag(store, KEY.TRASH);
  const t = parseTrash(cur && cur.text);
  const r = mutate(t);
  if (r.dirty !== false) {
    const w = await putIf(store, KEY.TRASH, JSON.stringify(t), cur ? cur.etag : null);
    if (!w.ok) throw Object.assign(new Error('回收站并发冲突，请重试'), { code: 'IDX_CONFLICT' });
  }
  return r.out;
}

/** v1 单文件读取（迁移专用）：原文 + 解析一次拿两样 */
async function readIndexRaw(store) {
  let t = await store.getText(KEY.INDEX);
  let fromBak = false;
  // root 双失时只剩迁移留档：没有它，migrateV1 会读到空 v1 并写出空 root。
  if (t == null) {
    t = await store.getText(KEY_IDX.v1Bak);
    fromBak = true;
  }
  if (t == null) return { json: { books: [] }, raw: null };
  let json;
  try {
    json = JSON.parse(t);
  } catch {
    // 主 v1 坏了但迁移留档还在 → 用留档；两边都坏则明确报错，绝不回落空书架后把空 root
    // 固化（第二轮 P0：v1 损坏被当空库）。
    if (!fromBak) {
      const bak = await store.getText(KEY_IDX.v1Bak);
      if (bak != null) {
        try {
          const jb = JSON.parse(bak);
          if (jb && Array.isArray(jb.books)) return { json: jb, raw: bak };
        } catch { /* 留档也坏 */ }
      }
    }
    throw Object.assign(new Error('v1 索引损坏，已拒绝用空书架覆盖'), { code: 'IDX_INCOMPLETE' });
  }
  if (!json || typeof json !== 'object' || !Array.isArray(json.books)) {
    throw Object.assign(new Error('v1 索引结构损坏（books 不是数组），已拒绝迁移'), { code: 'IDX_INCOMPLETE' });
  }
  return { json, raw: t };
}

/** 合法片号：整数且落在 root 声明的 0..shards-1 内。
 *  旧判据只认 Number.isInteger，越界值会让「批量标签 / 完结 / 软删」永远找不到片而静默跳过。 */
const shardRefOf = (root, id) => {
  if (!root || !root.map) return null;
  const n = root.map[id];
  return Number.isInteger(n) && n >= 0 && n < Number(root.shards) ? n : null;
};

/** 书在架上的廉价判定：只读 root（1 次）。root 缺失/损坏时回落 openIndex（顺手迁移/自愈）。 */
async function indexHas(store, id) {
  const raw = await store.getText(KEY_IDX.root);
  if (raw != null) {
    const root = tryParseJson(raw);
    if (looksRoot(root)) return shardRefOf(root, id) != null;
  }
  const h = await openIndex(store);
  return !!h.get(id);
}

/** 只读 root.map 的在架判定（purge 守卫用）：**绝不**回落到全量加载。
 *  返回三态：true=在架，false=确定不在架（root 不存在 = 空库/草稿），null=root 损坏或读失败（未知）。
 *  调用方对 null 必须**拒绝清理**：把「索引读不出来」当成「不在架」会误删可能在架的书。 */
async function indexHasRoot(store, id) {
  let raw;
  try {
    raw = await store.getText(KEY_IDX.root);
  } catch {
    return null;
  }
  if (raw == null) return false;
  const root = tryParseJson(raw);
  if (!looksRoot(root)) return null;
  return shardRefOf(root, id) != null;
}

/** purge 的严格在架判定。返回 true / false / null（未知，必须拒绝清理）。
 *
 *  为什么不能只看 root.map：root 写成功、分片写失败时 map 会**多**一条（书仍在片里）；
 *  root 写失败、分片写成功时 map 会**少**一条（书在片里但 map 已摘）。前者可以靠「map 命中
 *  就读那一片、片里确有这本书」确认；后者 map 未命中，只有全量打开才能知道书是不是还在片里。
 *  为了不让每本正常删除都全量扫库，调用方只对 blocked 条目传 deep=true：
 *  软删/恢复的 idx.save 失败会写 blocked，正常删除路径仍走 1 次 root + 1 次目标片。
 *
 *  · root 有效、map 命中：读目标片。片缺失/双坏 → null；片里有 → true；
 *    片里确凿没有 → false（正常软删后的状态）。
 *  · root 有效、map 未命中：deep 时全量打开（含对账）；否则 false。
 *  · root 缺失/损坏：全量打开；incomplete 或异常 → null；否则按全量结果判断。 */
async function indexHasStrict(store, id, { deep = false } = {}) {
  let raw;
  try {
    raw = await store.getText(KEY_IDX.root);
  } catch {
    return null;
  }
  const root = raw != null ? tryParseJson(raw) : null;
  if (raw != null && !looksRoot(root)) return null; // 主 root 坏了：不拿 bak/重建结果猜，交给书架自愈
  if (looksRoot(root)) {
    const n = shardRefOf(root, id);
    if (n != null) {
      const sh = await loadIdxShard(store, n);
      if (sh.raw === undefined) return null;
      // root.map 说「在这片」，片内容却确凿没有它：两套真相互相矛盾（root 领先/死指针），
      // 不能据此判定「不在架」——拒绝清理，等书架全量对账收敛。
      return sh.books.some((b) => b && b.id === id) ? true : null;
    }
    if (!deep) return false;
  } else {
    // root 文件缺失：若盘上没有任何分片就是空库/纯草稿；读不出清单时交给 purge 的
    // list 分支报错（那里有明确的「清单读取失败」语义），不要提前猜成未知。
    try {
      const l = await store.list('meta/idx/', 2);
      if (!l.truncated && !l.objects.some((o) => /^meta\/idx\/s\d+\.json(?:\.bak)?$/.test(o.key))) return false;
    } catch {
      return null; // 清单读失败 = 索引状态未知，绝不能当成「无分片」放行清理
    }
  }
  try {
    const h = await openIndex(store);
    if (Array.isArray(h.incomplete) && h.incomplete.length) return null;
    return !!h.get(id);
  } catch {
    return null;
  }
}

/** 构造期对账：分片文件内容与 root.map 是**两处真相**（bak 回落、写盘半途失败都会让二者错位），
 * 而 books 读分片全文、get/patch/indexHas 只认 map —— 错位即「书架看得见、点进去 404」，
 * 下一次成员变更还会把错位 map 写回 root 把它固化。这里以「已读到的分片内容」为准把 map 修齐：
 *   ① 片里有、map 缺失或指向别片 → 补/改（同一 id 出现在多片时以**片号最小的那份**为准，
 *      其余副本摘除，免得书架出现两张同样的卡）
 *   ② map 里有、但该书所属分片**内容确凿读到**（raw 是字符串）却没这本书 → 摘除死指针
 * ② 的 raw 判据刻意放过「片缺失(raw===null)」与「片双坏(raw===undefined)」：那两种是
 * 「读不到」而不是「确认没有」，据此摘除会误删真书；partial=true（单书/并集模式只加载了
 * 部分分片）时同样只做 ①。返回 map 是否有改动（调用方据此置 rootDirty）。
 * 副作用：多片重复的 id 会从后出现的片里摘掉并标记该片脏（下次 save 时顺手清干净）。 */
function reconcileIdx(root, shardBooks, shardNo, shardRaw, dirty, partial, prunable = true) {
  let changed = false;
  const owner = new Set();
  const mapIds = Object.keys(root.map); // 提到循环外：② 要遍历它，K 片不该物化 K 次（2026-10-06 审计 P2-3）
  const liveNums = new Set(shardNo); // 本次真正加载到的片号（全量模式下即 0..shards-1），② 值域守卫用
  for (let si = 0; si < shardBooks.length; si++) {
    const n = shardNo[si];
    const arr = shardBooks[si];
    const keep = [];
    for (const b of arr) {
      if (!b || !b.id) {
        // 历史坏分片 / 手工改盘可能出现 null 条目。不能只从内存里过滤而保持「原文可直通」：
        // /api/books 的 spliceTexts 会原样把 null 拼进响应，前端按数组处理就炸。标脏后
        // splicable 自动退化为解析路径，下一次 save 也会顺手把坏条目写掉。
        dirty.add(si);
        continue;
      }
      if (owner.has(b.id)) {
        dirty.add(si); // 同 id 多片副本（半写/回滚产物）：只留最早那片
        continue;
      }
      owner.add(b.id);
      keep.push(b);
      if (root.map[b.id] !== n) {
        root.map[b.id] = n;
        changed = true;
      }
    }
    if (keep.length !== arr.length) shardBooks[si] = keep;
    // ② 的安全前提是「root.shards 覆盖了磁盘上全部分片」：若盘上还有未被加载的片，那么
    // 「本片确凿读到却没有」的书很可能只是**住在那些没加载的片里**，据此摘除＝误删真书
    // （实测：指针落后一代时 501 本被摘成 251 本）。prunable=false（调用方已查明盘上分片数
    // 大于 root.shards）时整段跳过。
    if (partial || !prunable || typeof shardRaw[si] !== 'string') continue;
    // ② 必须遍历整个 map，但**每片重建一次 Object.keys(root.map) 是 O(K×N)**：40 片 / 1 万本
    // = 80 万次（实测 135ms），而 Workers Free 单请求 CPU 预算只有 10ms —— 净效果是把
    // 「1 万本」从「能跑」变成「CPU 顶格」（2026-10-06 审计 P2-3）。改用循环外的 mapIds；
    // map 会在循环内被 delete，故用 `in` 复查存在性（不缓存值）。
    for (const id of mapIds) {
      if (!(id in root.map)) continue;
      const dn = root.map[id];
      // 值域守卫（R150 P2-2）：指向「不存在的片号」的指针永远不会被下面那条 === n 命中，于是
      // 永久留在 map 里 —— 每次请求都让 openIndex 的预筛误以为「map 比已加载书多」而多花一次
      // list，upsert 侧还会把它当「在架但找不到」反复回落全量模式。全量加载下片号只可能落在
      // 0..shards-1，指向别处的一定是坏字节，直接摘掉（partial 模式到不了这里，不会误伤）。
      if (!Number.isInteger(dn) || dn < 0 || !liveNums.has(dn)) {
        delete root.map[id];
        changed = true;
        continue;
      }
      if (dn === n && !owner.has(id)) {
        delete root.map[id];
        changed = true;
      }
    }
  }
  return changed;
}

function makeHandle(store, root, shards, opts = {}) {
  const shardBooks = shards.map((s) => s.books);
  const shardRaw = shards.map((s) => s.raw); // 各片原文（写 bak 用；null=新片）
  const shardMissing = shards.map((s) => !!s.missing); // 片与片 bak 都不存在（≠损坏：没有可丢的内容）
  const shardNo = shards.map((s) => s.n);
  // 各片主文件的版本号（CAS 用）。判据：**只有拿到了真实版本号的片才加 CAS 条件**；新建片
  // （拆片/首片）与「片文件本来就不存在」没有可对号的旧版本 → 用 null（「不存在才写」）。
  // 旧实现这里用 undefined（无条件写），理由是不想让「上次失败留下的孤儿片」把一次瞬时冲突
  // 变成持续 500 —— 代价是**两路并发在同一片号上新建时，后到者整片覆盖先到者**（R150 P1-1）。
  // 现在改成条件写 + 冲突时读回合并（见 putShard）：孤儿片里的书被接回索引、并发两份都保住。
  const shardEtag = shards.map((s) => (typeof s.mainEtag === 'string' && s.mainEtag ? s.mainEtag : null));
  const dirty = new Set();
  let rootDirty = false;
  // 改动意图日志：save() 撞上 CAS 冲突时，用它在新盘面上重放这一轮的改动（见 save / saveOnce）。
  // 三条写方法各记一条，且必须**幂等**——upsert（已在架即原位覆盖）、patch（由 patchFn 重算）、
  // remove（删两次等价）。重放而不是把重试交给调用方：调用方只关心「最终索引里有哪些书」，
  // 不关心中途撞了几次冲突；做在 save() 里也意味着 7 个 mutate+save 调用点一次全覆盖。
  const opLog = [];
  // root 当前原文（rootDirty 写 bak 的「写前状态」）。null=此前 root 不存在（迁移/新库），
  // 此时没有可备份的旧布局——绝不能拿「空 root」当 bak（回退会得到合法但空的假布局），
  // 跳过一次 root bak，自愈链会落到「由分片重建」。
  let rootRaw = opts.rootRaw != null ? opts.rootRaw : null;
  // root 的版本号（openIndex 读 root 时拿到；migrate/rebuild 自己写完 root 后拿到新值）。
  // 非字符串 → 不做条件（理由同 shardEtag：没有可对号的旧版本）。
  let rootEtag = typeof opts.rootEtag === 'string' && opts.rootEtag ? opts.rootEtag : undefined;
  // 上面那条禁忌的**另一半**：root 存在但 shards:0（迁移空库后发布第一本书时正是这状态）
  // 同样没有值得备份的旧布局。实测过：拿它当 bak，一次 root 损坏就回落到「合法空书架」——
  // 书架 0 本，再发布还会覆盖首片，首书条目永久消失。判据＝「写前 root 是有效布局且至少 1 片」；
  // 每次 save 落盘后按新 root 重算。
  const parsedRootRaw = rootRaw != null ? tryParseJson(rootRaw) : null;
  const initialMap = new Set(Object.keys(root.map)); // 打开时的 map 快照：区分「老书」与本次新 upsert
  let rootBakUsable = !!looksRoot(parsedRootRaw) && parsedRootRaw.shards > 0;
  if (reconcileIdx(root, shardBooks, shardNo, shardRaw, dirty, !!opts.partial, opts.prunable !== false)) rootDirty = true;

  // ── 直通拼接资格（2026-12-03）──────────────────────────────────────────────
  // /api/books 的响应形状与分片文件形状几乎一样（都是 `{"books":[...]}`），把各片内层切片
  // 拼起来就能免掉「parse 全部 → 再 stringify」那一趟（千本实测 9.4ms → 1.8ms，占满 10ms
  // CPU 预算里的一大块）。捷径的正确性依赖三件事，任一不成立就必须退回正常解析路径：
  //   ① 构造期对账**什么都没改**：死指针摘除会改 root.map（rootDirty），跨片重复副本会从
  //      shardBooks 里删条目（只进 dirty，**不改 rootDirty**——所以必须两个都查）；
  //   ② 没有缺失/损坏的片（raw 不是字符串）；
  //   ③ 每片原文确实是 `{"books":[` … `]}` 的形状（历史数据/手工改过的盘面不必假设）。
  // 另外任何一次 save 之后内存态与原文就不再一致 → saveOnce 里置 null。
  const splicable =
    !rootDirty &&
    dirty.size === 0 &&
    shardRaw.length > 0 &&
    shardRaw.every((r) => typeof r === 'string' && r.startsWith('{"books":[') && r.endsWith(']}'));
  let spliceTexts = splicable ? shardRaw.slice() : null;

  const siOfShardNo = (n) => shardNo.indexOf(n);

  // 冲突重试时用哪套「打开参数」重读盘面：与首次调用**同模式**（single 保持 single，不让单书
  // 热路径在重试时退化成全量读），但必须丢掉 rootRaw/rootEtag —— 那是上一轮的快照，带着它
  // 重试＝拿旧状态重放，必然再撞一次冲突。
  const reopenOpts = () => {
    if (opts.single) return { single: opts.single, append: !!opts.append };
    if (opts.ids) return { ids: opts.ids };
    return {};
  };

  const h = {
    shardCount: root.shards, // 全量分片数（diag 等预算敏感方核算子请求用）
    /** 全量模式下「声明有、实际读不出来」的分片。空数组＝完整；非空时书架/标签/OPDS 必须报错，
     *  绝不能把「只读到一部分片」当成合法书架返回（前端会用空数组合法覆盖本地快照，
     *  下一次发布还会把缺失片当新片覆盖老索引）。single/ids 模式只读部分片，不填此项。 */
    incomplete: [], // 在 return 前填充（makeHandle 尾部）
    /** 各分片原文（构造期快照），仅在「可以安全直通拼接」时非 null；详见上方 splicable 注释。
     *  调用方拿到后**不要**再解析或改写，只按 `{"books":[`(10) 与 `]}`(2) 切片拼响应。 */
    get spliceTexts() {
      return spliceTexts;
    },
    root, // 预算敏感调用方（批量/标签）读 map 核算分片跨度用；勿直接改
    initialMap, // 打开时 root.map 的 id 快照（save 判「缺失片里的老书」用）
    get books() {
      if (opts.single) throw new Error('单书模式无全量 books（应改用 full 模式）');
      return shardBooks.flat();
    },
    get(id) {
      const si = siOfShardNo(root.map[id]);
      if (si < 0) return undefined;
      return shardBooks[si].find((b) => b.id === id);
    },
    /** 原位替换/追加条目。已在架 → 保持原位（比 v1 的「删了再 push 到末尾」更稳定）；
     * 新成员 → 追加到最后一片，满片对半拆（拆分保持片内顺序，全局顺序在拆分处重排——前端本来就要排序，无感） */
    upsert(id, entry) {
      opLog.push({ op: 'upsert', id, entry });
      let si = siOfShardNo(root.map[id]);
      if (si >= 0) {
        const arr = shardBooks[si];
        const i = arr.findIndex((b) => b.id === id);
        if (i >= 0) arr[i] = entry;
        else arr.push(entry);
        dirty.add(si);
        return;
      }
      if (!shardBooks.length) {
        shardNo.push(root.shards); // 首片
        shardBooks.push([]);
        shardRaw.push(null);
        shardEtag.push(null); // 新片：盘上还没有 → 「不存在才写」（见 shardEtag 注释）
        shardMissing.push(false); // 新片：文件还不存在，但里面没有可丢的内容（≠坏片的读不到）
        root.shards += 1;
      }
      const t = shardBooks.length - 1; // 最后一片
      // 容量护栏：40 片 × 250 本是账号上限。末片已满时再 upsert 会拆出第 41 片，
      // 而 /api/books、/api/create 等入口都会在 41 片上 409 —— 书已发布却永远读不到。
      // 在写 root/分片之前拒绝，调用方拿到可重试的 409，盘面保持原样。
      if (root.shards >= IDX_SHARD_CAP && shardBooks[t].length >= IDX_SHARD_MAX) {
        throw Object.assign(new Error(`书库已达 ${IDX_SHARD_CAP * IDX_SHARD_MAX} 本上限，无法再新增书籍`), { code: 'IDX_TOO_MANY' });
      }
      shardBooks[t].push(entry);
      root.map[id] = shardNo[t];
      dirty.add(t);
      rootDirty = true;
      if (shardBooks[t].length > IDX_SHARD_MAX) {
        // 对半拆：尾半移入新片（文件号取 root.shards 顺延）
        const arr = shardBooks[t];
        const tail = arr.splice(Math.ceil(arr.length / 2));
        const newN = root.shards;
        shardNo.push(newN);
        shardBooks.push(tail);
        shardRaw.push(null);
        shardEtag.push(null); // 新片（「不存在才写」，理由同上）
        for (const b of tail) root.map[b.id] = newN;
        root.shards = newN + 1;
        dirty.add(t);
        dirty.add(shardNo.length - 1);
      }
    },
    /** 原位打补丁（entry 对象由 patchFn 返回替换），书必须在已加载的片里 */
    patch(id, patchFn) {
      opLog.push({ op: 'patch', id, fn: patchFn });
      const b = h.get(id);
      if (!b) throw new Error(`patch: 书 ${id} 不在已加载分片中`);
      const si = siOfShardNo(root.map[id]);
      shardBooks[si][shardBooks[si].findIndex((x) => x.id === id)] = patchFn(b);
      dirty.add(si);
      return shardBooks[si].find((x) => x.id === id);
    },
    remove(id) {
      opLog.push({ op: 'remove', id });
      const si = siOfShardNo(root.map[id]);
      if (si < 0) return false;
      const arr = shardBooks[si];
      const i = arr.findIndex((b) => b.id === id);
      delete root.map[id];
      rootDirty = true;
      if (i < 0) return false;
      arr.splice(i, 1);
      dirty.add(si);
      return true;
    },
    /** 落盘：只写脏分片（bak=该片写前原文）+ 成员变化时的 root（bak=写前原文）。
     * bak:false 用于进度镜像这类高频小写（v1 语义：镜像不写 bak）。
     * replay:false → 撞 CAS 冲突不自己重放，直接抛给调用方（全量模式端点用，见 apiTagsMerge）。
     * replay: 数字 → 最多自己重放几次（预算敏感端点用，见 apiBatchBooks）。默认 2 次；重放次数
     *   直接决定子请求上界，所以预留了重放开销的调用方必须把它限死，预留才是精确值。
     * allowUpsert: async (id)=>bool —— **只在重放路径**上问一次「这条 upsert 还该落盘吗」。重放跑在
     *   CAS 冲突之后，比首次写又多出一整段 RTT 窗口，期间盘面可能已变到「不该再上架」（apiPublish 的
     *   回收站复检过去正是被这段窗口绕过的）。返回 false → 该 id 计入 skipped，不写盘（#145 R9）。
     * 返回 { skipped:[id...] }：重放时被跳过（书已被并发删除 / 被 allowUpsert 否决）的 patch|upsert id。 */
    async save({ bak = true, replay = true, attempt = 0, allowUpsert = null } = {}) {
      try {
        await saveOnce(bak);
      } catch (e) {
        // 索引 CAS 冲突（盘面被别人改过，P2-6：两个标签页同时发布 → 后写者整文件覆盖前者）：
        // 重开索引拿新盘面 → 按 opLog 重放本轮的改动 → 再写一次。attempt 是内部计数，调用方别传。
        const maxReplay = replay === false ? 0 : typeof replay === 'number' ? replay : IDX_SAVE_TRIES - 1;
        if (!isIdxConflict(e) || attempt + 1 > maxReplay) {
          // 非 CAS 失败的半写（root 已落/分片失败，或分片已落/root 失败）不会自己收敛：
          // 下一次读会把「root.map 与分片」两套真相中的一个当权威。这里在抛错前尽力按磁盘
          // 分片重建一次 root，让两端至少对齐到「盘上真实存在的内容」；失败也不掩盖原错误。
          if (!isIdxConflict(e) && e.code !== 'IDX_INCOMPLETE' && !opts.single && !opts.ids) {
            await repairRootFromDisk(store, root.shards).catch(() => false);
          }
          throw e;
        }
        const again = await openIndex(store, reopenOpts());
        const skipped = [];
        for (const o of opLog) {
          if (o.op === 'upsert') {
            // #145 R9：重放的 upsert 是**无条件上架**（patch 有 again.get 守卫、remove 幂等，只有它会
            // 把不在架的书加回去）。它跑在 CAS 冲突之后 —— publish 的两处回收站复检全在这之前，
            // 拦不到这段窗口 → 并发软删的书会被「复活」成在架+回收站双态，随后 purgeOnce 删掉在架书。
            // 由调用方带 allowUpsert 复检（publish 传回收站检查）；否决即计入 skipped。
            if (allowUpsert && !(await allowUpsert(o.id))) skipped.push(o.id);
            else again.upsert(o.id, o.entry);
          } else if (o.op === 'patch') {
            // 重放时书可能已被并发软删（新盘面的 map 里没有它）——patch 对不在架的书会抛
            // 非冲突错误 → 500。软删语义已吸收这次改动，跳过即可（2026-09-17 复查 F2）。
            if (again.get(o.id)) again.patch(o.id, o.fn);
            else skipped.push(o.id);
          } else again.remove(o.id);
        }
        // replay 必须带下去：否则嵌套那层用默认的 2 次重放，限次形同虚设（实测会多写一次 root）
        const sub = await again.save({ bak, replay, attempt: attempt + 1, allowUpsert });
        // 本 handle 的待落盘改动已由 again 那份落盘 → 清空，免得再次 save 拿旧内存态覆盖回去
        dirty.clear();
        rootDirty = false;
        opLog.length = 0;
        // 嵌套那层重放的是同一份 opLog（超集）→ 优先用它报的 skipped
        const miss = (sub && sub.skipped) || skipped;
        return miss.length ? { skipped: miss } : undefined;
      }
      // 落盘成功：本轮意图已持久化 → **必须清空 opLog**（2026-09-17 二次复查 R4）。留着它，
      // 同一个 handle 再 save 一次并撞冲突时，会把上一轮的陈旧改动（旧快照）一起重放回盘上，
      // 把并发方在这期间写的值覆盖掉——正是本轮在修的那类丢失更新。
      opLog.length = 0;
      return undefined;
    },
  };
  // 全量模式下把「root 声明有、实际读不出来」的片记下来。single/ids 只加载部分片，
  // 不能把没读的片误报成缺失。
  if (!opts.single && !opts.ids && !opts.partial) {
    for (let i = 0; i < shardNo.length; i++) {
      if (shardNo[i] >= root.shards) continue;
      if (shardRaw[i] === undefined) {
        h.incomplete.push({ shard: shardNo[i], reason: shardMissing[i] ? 'missing' : 'broken' });
      }
    }
  }
  return h;

  /** 真正的落盘（原 save 主体）。被 save 包在 try 里以处理 CAS 冲突重放；单独拿出来是因为
   * 函数声明会提升，可以写在 return 之后，把「冲突重放」与「写序铁律」两件事分开表述。 */
  async function saveOnce(bak) {
      // 只要写盘一次，构造期那份原文快照就与内存态不一致了 → 直通拼接作废（见 splicable）。
      spliceTexts = null;
      // 写序铁律（2026-09-16 审计修复）——**指针(root)先落、数据(分片)后落**。
      // 这里是「更新」路径，与 migrateV1（首次创建）的写序**相反**，不要照抄那边：
      //   · 数据先、指针后 + 指针写失败 → 磁盘「数据新、指针旧」。全量加载只到旧 shards，
      //     而 reconcileIdx ② 会把「指针说在本片、本片确凿读到却没有」的书当死指针摘掉，
      //     残缺指针随即被落盘固化（实测：501 本 → 251 本，分片文件还在但索引不认）。
      //   · 指针先、数据后 + 数据写失败 → 指针指着的内容未更新，对账 ①/② 都能自愈、书不会消失，
      //     最坏等于该次操作没生效（可重试）。
      // ① 前置校验必须早于任何写：否则「root 已更新、某片因双坏被跳过」会把指针推到与新数据不一致的位置。
      for (const si of dirty) {
        // 片**双坏**（读到字节但解析不了）→ 拒绝覆盖，留人工抢救的余地；片与片 bak **都不存在**
        // （迁移半途/外部删除）→ 没有可丢的内容，但**只有在该片确实是本次新建时才允许重建**。
        // 旧实现把 missing 一律放行：root 声明有 2 片、s1 被外部删掉时，发布新书把 s1 当新片
        // 写回，老书从索引里永久消失（2026-12-03 第二轮审计复现）。
        if (shardRaw[si] === undefined) {
          if (!shardMissing[si]) {
            throw new Error(`分片 ${shardNo[si]} 内容损坏且无备份，拒绝覆盖（避免固化数据丢失）`);
          }
          if (shardNo[si] < root.shards) {
            // 缺失片可能还承载着老书：root.map 里指向该片且 meta 仍在的 id 一律视为真书，
            // 拒绝把它当「空片」重建（P0：缺失片被当空库后下一次发布会覆盖老索引）。
            // 只有 map 指向该书但 meta 根本不存在（纯残留指针）才允许重建；超过 10 个指针
            // 无法在预算内逐一核实，直接拒绝。
            const refs = Object.keys(root.map).filter((bid) => root.map[bid] === shardNo[si] && initialMap.has(bid));
            let hasMeta = false;
            for (const bid of refs.slice(0, 10)) {
              if (await store.getText(KEY.book(bid))) { hasMeta = true; break; }
            }
            if (hasMeta || refs.length > 10) {
              throw Object.assign(new Error(`分片 ${shardNo[si]} 缺失，索引不完整，已拒绝写入（请先刷新书架触发索引自愈）`), { code: 'IDX_INCOMPLETE' });
            }
          }
        }
      }
      // 全量模式下只要有一片读不出来（缺失或双坏），就拒绝任何索引写入：此时 root.map 与
      // 分片是两套真相，继续写只会把「读不到」固化成「确认没有」。调用方拿到错误后由书架
      // 自愈链恢复；恢复前所有成员变更都是 500/503，而不是静默丢书。
      if (!opts.partial) {
        for (let i = 0; i < shardNo.length; i++) {
          if (shardNo[i] >= root.shards) continue;
          if (shardRaw[i] === undefined) {
            throw Object.assign(new Error(`索引分片 ${shardNo[i]} ${shardMissing[i] ? '缺失' : '损坏'}，已拒绝写入`), { code: 'IDX_INCOMPLETE' });
          }
        }
      }
      // ② 写序（2026-09-17 审计补完）：判据不是「直觉上哪个更稳」，而是**失败后落在哪一侧**：
      //   · 指针领先于盘（root.shards > 盘上分片数）→ **无人能修**：resumeMigration 要求全部分片
      //     缺失、预筛的 onDisk > root.shards 是反方向、对账 ② 又刻意跳过「读不到」的片。实测 501 本
      //     的库拆片时 s1 写失败 → 重启只剩 251 本可见，且下一次 save 把僵尸指针固化。
      //   · 指针落后于盘（盘上分片数 > root.shards）→ 有覆盖：预筛走 rebuildIdxRoot 按盘重建 ✓
      //   · 只改既有片（shards 不变）→ 指针先落是对的：数据写失败时指针指着的内容没变，等于本次没生效
      // 因此：**本次新建了分片（首片/拆片）时，顺序必须是「新片 → 既有片 → root」**，让任何一种
      // 单点失败都落在「等于本次没发生」或「有人管」的一侧；没有新片时沿用「root 先、数据后」。
      // null=本次新建、盘上还没有；undefined=缺失片（missing，无内容可丢，同样该走「新片先落」序，
      // 否则 root.map 指向尚未重建的片=指针领先于盘。双坏片走不到这里（前置校验已拒绝覆盖）。
      // （2026-09-17 复查 F7）
      const fresh = [...dirty].filter((si) => shardRaw[si] == null);
      const prevRootRaw = rootRaw; // 写 root 前的快照：既有片写失败时回滚，避免指针领先于盘
      const prevRootEtag = rootEtag;
      let rootWritten = false;
      const writeRoot = async () => {
        if (!rootDirty) return;
        const next = JSON.stringify(root);
        // root 走 CAS（P2-6 的关键一步）：两个并发发布都会改 root，谁后写谁吃掉对方 —— 版本号一变
        // 就报冲突，由 opLog 重读重放。bak 是「写前状态」的快照（内容就是旧 root），不做 CAS。
        // ⚠️ bak 必须在 CAS **成功之后**才写（R150 P2-2）：与主片并排写时，CAS 失败的那一路也会
        // 把 bak 覆盖成自己那份旧快照，而盘上 root 已被并发方推新 → bak 落后两代，日后 root 损坏
        // 回落到它就等于静默回退一次布局（书从架上消失）。失败方一个字节都不该动。
        const res = await putIf(store, KEY_IDX.root, next, rootEtag);
        if (!res.ok) throw idxConflict('root');
        rootWritten = true; // 主 root 已提交：后续 bak/分片失败都要能回滚到 prevRootRaw
        rootEtag = res.etag; // 回滚 CAS 必须用「刚提交的版本」，不能用提交前的旧版本
        if (bak && rootBakUsable && typeof rootRaw === 'string') await store.putText(KEY_IDX.rootBak, rootRaw);
        rootRaw = next;
        rootBakUsable = root.shards > 0; // 落盘后「写前状态」即新布局
        rootDirty = false;
      };
      /** 写一片并回收结果。bak 必须等主片 CAS **成功之后**再写（2026-12-03 第二轮审计）：
       *  与主片并行写时，CAS 失败的那一路会把 bak 覆盖成旧快照，盘上主片却被并发成功方推新；
       *  日后主片损坏回落到 bak 就丢掉并发新增的书。失败方一个字节都不该动。
       *  新片没有「写前原文」，主片成功后把首份内容写成 bak 基线。 */
      const putShard = async (si, body) => {
        const key = KEY_IDX.shard(shardNo[si]);
        const before = shardRaw[si]; // 写前原文（bak 内容）
        let out = body;
        let res = await putIf(store, key, out, shardEtag[si]);
        if (!res.ok && shardEtag[si] === null) {
          // 「不存在才写」失败 ⇒ 这个片号在盘上已经有内容了。两种来源，都**不能**覆盖：
          //   ① 并发的另一路请求在同一号码上新建了片（R150 P1-1：无条件写时后到者整片吃掉先到者）；
          //   ② 上一轮 save 写成了新片、root 却没写成 → 孤儿片，里面是还没进 map 的真书。
          // 读回来按 id 合并（同 id 用本次内存态，它承载最新意图），再用盘上的版本号 CAS 重写一次。
          // 合并而不是覆盖：孤儿片里的书由此被接回索引，而不是被静默抹掉。
          const disk = await getWithEtag(store, key);
          const jd = disk ? tryParseJson(disk.text) : null;
          if (!(jd && Array.isArray(jd.books))) throw idxConflict('shard ' + shardNo[si]);
          const mine = new Map();
          for (const b of shardBooks[si]) if (b && b.id) mine.set(b.id, b);
          const seen = new Set();
          const merged = [];
          for (const b of jd.books) {
            if (!b || !b.id) continue;
            merged.push(mine.has(b.id) ? mine.get(b.id) : b);
            seen.add(b.id);
          }
          for (const b of shardBooks[si]) if (b && b.id && !seen.has(b.id)) merged.push(b);
          // 孤儿片被接进来 → 这些书必须同时进 map，否则「片里有、map 没有」要等下一次 openIndex
          // 的对账才可见（期间书架少书）。已在 map 里的条目一律不动：多片重复副本由对账 ① 收口。
          for (const b of merged) {
            if (b && b.id && !(b.id in root.map)) {
              root.map[b.id] = shardNo[si];
              rootDirty = true;
            }
          }
          shardBooks[si] = merged;
          out = JSON.stringify({ books: merged });
          res = await putIf(store, key, out, disk ? disk.etag : undefined);
          if (!res.ok) throw idxConflict('shard ' + shardNo[si]);
        } else if (!res.ok) {
          throw idxConflict('shard ' + shardNo[si]);
        }
        if (bak) {
          if (typeof before === 'string') await store.putText(KEY_IDX.shardBak(shardNo[si]), before);
          else await store.putText(KEY_IDX.shardBak(shardNo[si]), out); // 新片：首份内容即 bak 基线
        }
        shardEtag[si] = res.etag;
        shardRaw[si] = out;
        shardMissing[si] = false;
        dirty.delete(si);
      };
      const writeShards = async (list) => {
        await Promise.all(
          list.map((si) => {
            const body = JSON.stringify({ books: shardBooks[si] });
            // 分片也走 CAS：同一片被两个请求并发读—改—写时，后写者会吃掉前者的书条目。
            return putShard(si, body);
          })
        );
      };
      try {
        if (fresh.length) {
          await writeShards(fresh); // 新片先落：失败 ⇒ root 与既有片都没动，等于本次没发生
          await writeShards([...dirty]); // 既有片（放 root 之前：root 落后于盘有自愈覆盖）
          await writeRoot();
        } else {
          await writeRoot(); // 指针先落（既有片路径，第四轮审计的结论）
          await writeShards([...dirty]);
        }
      } catch (e) {
        // 既有片路径是 root 先落：root CAS 成功后分片写失败会留下「map 多一条、片里没有」，
        // 下一次全量读的对账 ② 会把这条书从书架摘掉（新发布的书凭空消失）。这里在抛出前
        // 用旧 root CAS 回滚；若并发方已经改了 root，CAS 不会覆盖它，交给上层重放/报错。
        if (rootWritten && typeof prevRootRaw === 'string') {
          const rb = await putIf(store, KEY_IDX.root, prevRootRaw, rootEtag).catch(() => null);
          if (rb && rb.ok) {
            rootRaw = prevRootRaw;
            rootEtag = rb.etag;
            rootDirty = true;
          }
        }
        throw e;
      }
  }
}

/** 读单个分片（带 bak 回落）。两级都坏 → broken（raw=undefined）：调用方 save() 会拒绝覆盖，
 * 书的 meta 本体仍在 R2，经「检查残留→无主书→移入回收站→恢复」可重建索引条目。
 * 两级**都不存在**（missing）→ 同样 raw=undefined，但语义是「没有内容可丢」，允许重新写入。 */
/** 索引并发冲突：CAS 版本已变（有人先写了）。重放做在 makeHandle.save() 内部（opLog，见下），
 *  调用方不用各自捕获 —— 本标识只用于 save() 内部区分「可重放冲突」与真实故障。 */
const idxConflict = (what) => Object.assign(new Error('索引并发冲突（' + what + '）'), { code: 'IDX_CONFLICT' });
const isIdxConflict = (e) => !!e && e.code === 'IDX_CONFLICT';

/** 半写恢复：只以**磁盘上确实读得出来的分片**为准重建 root.map，不做任何成员增删。
 *  失败（片缺失/双坏/CAS 冲突）返回 false，由调用方保留原错误。 */
async function repairRootFromDisk(store, expectShards = 0) {
  const p = await probeIdxRoot(store);
  const n = Math.max(Number(expectShards) || 0, Number(p.shards) || 0);
  if (n < 0 || n > IDX_SHARD_CAP) return false;
  // 0 片时绝不能写「空 root」：如果异常发生在「root.shards 还是 0、磁盘已有 s0」的半写场景，
  // 这里写空 root 会把唯一的分片从索引里摘掉。交给下一次 openIndex 的 shards:0 自愈链。
  if (n === 0) return false;
  const shards = [];
  for (let i = 0; i < n; i++) {
    const s = await loadIdxShard(store, i);
    if (s.raw === undefined) return false; // 读不到就不敢重建（会把缺失片当成空片）
    shards.push(s);
  }
  const root = { v: 2, shards: n, map: {} };
  const seen = new Set();
  for (const s of shards) {
    for (const b of s.books) {
      if (!b || !b.id || seen.has(b.id)) continue;
      seen.add(b.id);
      root.map[b.id] = s.n;
    }
  }
  const next = JSON.stringify(root);
  const cur = await getWithEtag(store, KEY_IDX.root);
  const curRoot = cur ? tryParseJson(cur.text) : null;
  if (looksRoot(curRoot) && JSON.stringify(curRoot) === next) return true;
  const w = await putIf(store, KEY_IDX.root, next, cur ? cur.etag : null);
  return !!w.ok;
}

/* 并发重放：原 withIdxRetry 已删除 —— 它需要每个调用点自己把 mutate 包成闭包，7 处漏一处就等于
 * 那一处并发丢更新照旧。现在重放做在 makeHandle.save() 内部（opLog），调用点零改动且新增端点自动覆盖。 */

async function loadIdxShard(store, n) {
  const main = await getWithEtag(store, KEY_IDX.shard(n));
  const j = main ? tryParseJson(main.text) : null;
  // mainEtag：主片文件的版本号（写盘 CAS 用）。注意它只代表**主片当时**的状态——即便下文回落到
  // 片 bak，CAS 目标仍是主片（把 bak 内容写回主片时，必须先确认主片没被别人改过）。
  const mainEtag = main ? main.etag : null;
  if (j && Array.isArray(j.books)) return { n, raw: main.text, books: j.books, mainEtag };
  const bak = await getWithEtag(store, KEY_IDX.shardBak(n));
  const jb = bak ? tryParseJson(bak.text) : null;
  if (jb && Array.isArray(jb.books)) return { n, raw: bak.text, books: jb.books, mainEtag };
  // broken：不落盘、不静默清空；missing：片与片 bak 都不存在（迁移中断/被外部删除）
  return { n, raw: undefined, books: [], mainEtag, missing: main == null && bak == null };
}

/** v1 → v2 迁移 + 新库初始化（root 不存在时的唯一入口）。
 * 迁移把 v1 books 按序**均匀整块**切片（500/片），v1 原文另存 v1Bak，index.json 本体冻结保留。
 * 不走「逐本 append + 满片拆」——那会留下一串 251/250 的参差片；整块切布局确定、一次写齐。
 * root 首次落盘没有「写前状态」→ 不写 root bak（自愈链有「由分片重建」兜底）。 */

/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { IDX_SHARD_CAP, isSafeId, newId, newTrashToken, safeStr, looksRoot, readIndex, probeIdxRoot, shardCapExceeded, readTrash, inTrash, parseTrash, updateTrash, readIndexRaw, indexHas, indexHasRoot, indexHasStrict, shardRefOf, markTrashBlocked, makeHandle, isIdxConflict, loadIdxShard };
