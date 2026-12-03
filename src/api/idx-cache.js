/**
 * r2novel — 索引指纹 + 「书架 / 标签」响应的两级缓存（2026-12-03 晚）
 *
 * 存在的理由：`openIndex` 对全部索引做 JSON.parse（1000 本实测本机 8.4ms，占 handler 72%）。
 * 只要索引自上次读以来没变，这一整趟都可以不发。判据是**指纹**：
 *
 *   指纹 = root 的 etag + 每一片分片的 etag
 *
 * ★ 为什么必须逐片，不能只看 root：
 *   第一版只拿 root etag 做判据，被自己的测试当场证伪——PATCH / 进度 / 星标这些**最高频的写**
 *   只改分片内容，`root.json`（v / shards / map）的字节根本不变 → etag 不变 → 缓存把旧书架
 *   吐回去。实测：盘上片里 star=true、GET 却返回 false。片级变更必须进判据。
 *
 * ★ 为什么 etag 可以直接当指纹用：R2 的 etag 是内容 MD5，同内容必同 etag、异内容几乎必异。
 *   这不是「时间窗近似」，是内容等价——外部直改 R2 文件（绕过 API）也会被捕获。
 *
 * 三级命中，成本逐级递增：
 *   ① 304 短路：客户端带 If-None-Match 且等于本次 etag → 直接 304，**连 body 都不用有**
 *      （指纹 + salt 唯一决定响应体，客户端手里那份就是它）。
 *   ② L1 isolate 内存单槽：生产环境 store 每请求重建（r2Store(env.NOVELS)），只能按 isolate
 *      生命周期缓存；单槽而不是 Map，因为旧响应在索引一变后就再不会被请求到，留着只耗内存
 *      （278KB/千本）。测试隔离天然成立：数据不同 → 指纹不同 → 必 miss；数据相同 → 指纹相同
 *      → 命中的 body 也逐字节相同，串了也无害。
 *   ③ L2 Cache API：解决 isolate 冷启动（免费版低流量站 isolate 常被回收）。键是合成内部 URL
 *      （与 OPDS 同款纪律：**绝不用真实路径**，否则 CF 边缘缓存会按公开 URL 命中它 = 私人数据
 *      公开）。键就是指纹本身，所以不存在「键命中了但内容旧」的可能。
 *
 * ⚠️ 子请求预算（免费版单次调用 50 硬顶）：
 *   命中 = root(1) + K 片 head(K) = 1+K；miss 还要再读 K 片正文 → 1+2K；再加 ≤2 次 Cache API。
 *   故 1+2K+2 ≤ 46 ⇒ K ≤ 22（≈5500 本，每片 250）。超过这条线**不启用指纹**（返回 null），
 *   退回原来的一次性全量读（1+K）——宁可慢，也不能把请求打成「Too many subrequests」。
 *   这也是为什么 OPDS 不能照抄本模块（它 miss 是 1+K 次 get，再叠 K 次 head 就变 1+2K，
 *   40 片时 81 > 50，直接打死阅读器订阅）。
 */

import { KEY_IDX } from '../core/const.js';
import { tryParseJson } from '../core/base.js';
import { looksRoot } from '../store/shard.js';

/** 指纹覆盖的最大分片数（见文件头「子请求预算」） */
const FP_MAX_SHARDS = 22;

/** L2 的 TTL：键含指纹，内容不会变，只用来给边缘缓存一个自然过期点 */
const L2_TTL = 60;

/** 私人内容的缓存策略：允许浏览器存（否则不会发条件请求 = 304 永不生效），
 *  但每次使用前必须回源校验，且禁止任何共享缓存（中间代理/CDN）留存。
 *  ⚠️ 这一档比原来的 `no-store` 放松了一格：私人书架可能落到用户磁盘缓存里。
 *  换来的是千本书架每次刷新从 278KB 降到 0 字节。 */
const PRIVATE_CC = 'private, no-cache';

/** kind → { key, body }；只有 books / tags 两个键，天然有界 */
const memo = new Map();

/**
 * 计算索引指纹。读 root(1) + 每片 head(K)，不读任何正文。
 * @returns {Promise<string|null>} null = 这次不能走缓存（root 缺失/损坏、片缺失、head 抖动、片数超预算）
 */
async function idxFingerprint(store, probe) {
  const root = probe ? tryParseJson(probe.text) : null;
  if (!looksRoot(root)) return null;
  const shards = Number(root.shards);
  if (!Number.isInteger(shards) || shards < 0 || shards > FP_MAX_SHARDS) return null;
  if (!probe.etag) return null; // 适配层没给 etag（不该出现）→ 判据不成立
  try {
    const etags = await Promise.all(
      Array.from({ length: shards }, (_, i) => store.headEtag(KEY_IDX.shard(i)))
    );
    // 任一片读不到 etag（片缺失 → 归 bak 自愈管）→ 不判命中
    if (!etags.every((e) => typeof e === 'string' && e)) return null;
    // root.shards 只会声明 0..shards-1；若盘上还有更高号分片（新片先写、root 后写失败的
    // 孤儿片），它不在上面这组 head 里，不把 diskMax 混进指纹就会出现：书架 304 命中旧 body，
    // 高号片里的书永远不出现。list 失败 → 指纹不成立（宁可 miss，不可 stale）。
    const l = await store.list('meta/idx/', 1);
    let diskMax = -1;
    for (const o of l.objects) {
      const m = /^meta\/idx\/s(\d+)\.json(?:\.bak)?$/.exec(o.key);
      if (m) diskMax = Math.max(diskMax, Number(m[1]));
    }
    // root 声明的片号与盘上最大片号不一致 → 本次响应必须走 openIndex 自愈，不能 304/缓存。
    if (diskMax >= shards) return null;
    return probe.etag + '|' + etags.join('|') + '|x' + diskMax;
  } catch {
    // head 失败（网络/权限/限流）必须降级成 miss：少一次命中只是慢，抛上去就是「书架打不开」
    return null;
  }
}

/**
 * 由指纹派生 ETag。salt 是**不进指纹但会改变响应体**的那部分（书架＝trashDays）。
 * ⚠️ 漏了 salt 就会：运维改 TRASH_DAYS → 指纹没变 → 304 → 客户端永远看不到新值。
 * 值里不能出现逗号（If-None-Match 按逗号分列表），内部引号也去掉（R2 的 etag 自带引号）。
 */
const etagOf = (fp, salt) => '"' + String(fp).replace(/"/g, '') + (salt == null ? '' : '|' + salt) + '"';

/** 弱比较（RFC 7232 §3.2 对 If-None-Match 就是这么规定的） */
const normalizeTag = (s) => s.trim().replace(/^W\//, '');

function ifNoneMatch(req, etag) {
  const inm = req && req.headers ? req.headers.get('if-none-match') : null;
  if (!inm) return false;
  if (inm.trim() === '*') return true;
  const mine = normalizeTag(etag);
  return inm.split(',').some((t) => normalizeTag(t) === mine);
}

const notModified = (etag) => new Response(null, { status: 304, headers: { etag, 'cache-control': PRIVATE_CC } });

/* ---------------- L1 ---------------- */

function memoGet(kind, key) {
  const m = memo.get(kind);
  return m && key && m.key === key ? m.body : null;
}

/** key 为 null（指纹不成立）时**清槽**而不是存 null：存进去虽不会命中，但会顶掉上一份有效槽 */
function memoSet(kind, key, body) {
  if (key) memo.set(kind, { key, body });
  else memo.delete(kind);
}

/* ---------------- L2 ---------------- */

const l2Request = (kind, key) => new Request(`https://${kind}.internal.invalid/?k=${encodeURIComponent(key)}`);
const l2Cache = () => (globalThis.caches && globalThis.caches.default) || null;

async function l2Get(kind, key) {
  const cache = l2Cache();
  if (!cache || !key) return null;
  try {
    const hit = await cache.match(l2Request(kind, key));
    return hit ? await hit.text() : null;
  } catch {
    return null; // 缓存读失败就当没命中
  }
}

async function l2Put(kind, key, body) {
  const cache = l2Cache();
  if (!cache || !key) return;
  try {
    // 存进 Cache API 的副本不能带 no-store（会被拒绝）；发给客户端的仍走 PRIVATE_CC
    await cache.put(
      l2Request(kind, key),
      new Response(body, {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `max-age=${L2_TTL}` },
      })
    );
  } catch {
    /* 缓存写失败不影响本次响应 */
  }
}

export { FP_MAX_SHARDS, PRIVATE_CC, idxFingerprint, etagOf, ifNoneMatch, notModified, memoGet, memoSet, l2Get, l2Put };
