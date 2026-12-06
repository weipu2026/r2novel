/* store.js — r2novel API 客户端（登录 + 书架/章节/进度） */

/** 大请求体 gzip 压缩（慢链路上行提速 3~4 倍）：
 * body 统一先归一成字节再比较收益——字符串的 length 是「字符数」不是「字节数」，
 * 中文 1 字 = UTF-8 3 字节，若用字符数比较会把中文文本误判成「压缩无收益」而不压缩。
 * body ≥64KB 且浏览器支持 CompressionStream 才压（老 WebView 自动降级原样发）；
 * gzip 后不小于原文也不白包一层。返回 { body, gzip }——gzip=false 时 body 保持原样
 * （putRaw 的输入本就是 Uint8Array，不能靠类型判断是否压缩过）。服务端按 x-content-gzip 标记头
 * 识别解压；用自定义头而非标准 Content-Encoding——避免 Cloudflare 边缘对标准头的不可控行为。 */
const GZIP_MIN = 64 * 1024;
export async function maybeGzip(body) {
  const plain = { body, gzip: false };
  if (typeof CompressionStream === 'undefined') return plain;
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  if (bytes.length < GZIP_MIN) return plain;
  try {
    const stream = new Response(bytes).body.pipeThrough(new CompressionStream('gzip'));
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    return buf.length < bytes.length ? { body: buf, gzip: true } : plain;
  } catch {
    return plain; // 压缩失败不阻断上传，降级明文
  }
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message || ('HTTP ' + status));
    this.status = status;
  }
}

const REQUEST_TIMEOUT = 20000; // 普通 JSON 请求；上传类在调用处单独放宽

function timedSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), ms);
  return ctl.signal;
}

async function request(path, opts = {}) {
  const { timeout = REQUEST_TIMEOUT, ...init } = opts;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let res;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init, signal: init.signal || ctl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ApiError(0, '请求超时，请检查网络后重试');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && !path.startsWith('/api/login')) throw new ApiError(401, 'unauthorized');
  // 2026-12-03 复查 P2：旧实现 r.json().catch(() => ({})) 会把「200 + 非法 JSON」
  // 吞成空对象，书架随即被当成空库并覆盖本地快照——看起来像整库丢失。
  // 现在 2xx 解析失败必须抛错，让调用方保留旧书架/给出错误态；非 2xx 仍尽量读 error 字段。
  let data = {};
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (res.ok) throw new ApiError(res.status, '响应解析失败，请刷新重试');
      data = {};
    }
  }
  if (!res.ok) throw new ApiError(res.status, data.error || ('HTTP ' + res.status));
  return data;
}

export const api = {
  async login(password) {
    return request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  },
  async logout() {
    // 不吞错：清 cookie 的唯一途径就是这次请求成功（Set-Cookie 由服务端下发、且是 HttpOnly，
    // 前端无法自行清除）。原来吞成 {ok:true} 会让 UI 显示「已登出」而会话仍然有效——
    // 刷新页面即带旧 cookie 回到书架，共享设备上是真实风险。
    return request('/api/logout', { method: 'POST' });
  },
  books: () => request('/api/books'),
  bookMeta: (id) => request('/api/books/' + encodeURIComponent(id)),
  chapter(id, key, cleanVer) {
    return fetch(`/api/books/${encodeURIComponent(id)}/chapters/${encodeURIComponent(key)}?v=${cleanVer}`, {
      credentials: 'same-origin',
      signal: timedSignal(REQUEST_TIMEOUT),
    }).then((r) => {
      if (r.status === 401) throw new ApiError(401, 'unauthorized');
      if (!r.ok) throw new ApiError(r.status, 'HTTP ' + r.status);
      return r.text();
    });
  },
  createBook(payload) {
    return request('/api/books', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  },
  async putChapters(id, chapters) {
    // 批量上传（≤服务端单批上限）：连续上传时 meta 校验从每章一次收敛到每批一次
    const { body, gzip } = await maybeGzip(JSON.stringify({ chapters }));
    return request(`/api/books/${encodeURIComponent(id)}/chapters/bulk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(gzip ? { 'x-content-gzip': '1' } : {}) },
      body,
      timeout: 120000,
    });
  },
  async putRaw(id, bytes) {
    const { body, gzip } = await maybeGzip(bytes);
    return request(`/api/books/${encodeURIComponent(id)}/raw`, {
      method: 'PUT',
      headers: gzip ? { 'x-content-gzip': '1' } : {},
      body,
      timeout: 180000,
    });
  },
  publish: (id) => request(`/api/books/${encodeURIComponent(id)}/publish`, { method: 'POST' }),
  // M2：书库管理
  patchBook(id, patch) {
    return request(`/api/books/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  },
  updateChapters(id, payload) {
    return request(`/api/books/${encodeURIComponent(id)}/chapters`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  },
  /** R150 P1-3：更新中断后把书从 creating 恢复到可读态（服务端对非 creating 幂等 noop） */
  rollbackBook(id, payload) {
    return request(`/api/books/${encodeURIComponent(id)}/rollback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  },
  // v1.1：已发布书章节就地编辑
  patchChapter(id, key, patch) {
    return request(`/api/books/${encodeURIComponent(id)}/chapters/${encodeURIComponent(key)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  },
  insertChapter(id, payload) {
    return request(`/api/books/${encodeURIComponent(id)}/chapters/insert`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  },
  deleteChapter(id, key) {
    return request(`/api/books/${encodeURIComponent(id)}/chapters/${encodeURIComponent(key)}`, { method: 'DELETE' });
  },
  deleteBook: (id) => request(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  trash: () => request('/api/trash'),
  restore: (id) => request(`/api/books/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  purgeTrash: (id) => request(`/api/trash/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearTrash: () => request('/api/trash?action=clear', { method: 'POST' }),
  async rawBytes(id) {
    const res = await fetch(`/api/books/${encodeURIComponent(id)}/raw`, {
      credentials: 'same-origin',
      signal: timedSignal(60000),
    });
    if (res.status === 401) throw new ApiError(401, 'unauthorized');
    if (!res.ok) throw new ApiError(res.status, 'HTTP ' + res.status);
    return new Uint8Array(await res.arrayBuffer());
  },
  // ⚠️ 这里**不要**再加「吞错版」进度读取器（2026-10-06 审计 P3 移除）：原 getProgress 把读失败
  // 伪造成「服务端没有进度」（ch:0/ratio:0），任何照它写的调用方都会在首次写入时被服务端按
  // 「拿旧认知来写」永久拒掉（见下面 getProgressStrict 的注释）。全站进度读取一律用 strict 版。
  /** 严格版（不吞错）：需要区分「服务端就是没有进度」与「这次读失败」时必须用它。
   *  阅读器的 OCC 基线只能来自「真的读到了」——把读失败当成「服务端没有进度」（updatedAt 0），
   *  会让这台设备的首次写入被服务端判成「拿旧认知来写」而永久拒掉（见 router.js 的 apiProgressPut）。 */
  getProgressStrict: (id) => request('/api/progress/' + encodeURIComponent(id)),
  putProgress(id, data) {
    return request('/api/progress/' + encodeURIComponent(id), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  },
  // 残留诊断（书架「检查残留」）
  // 大库 text/ 超单请求预算 → 服务端回传 textCursor，前端循环带上续扫直到 null
  diagOrphans(textCursor) {
    return request('/api/diag/orphans' + (textCursor ? `?textCursor=${encodeURIComponent(textCursor)}` : ''));
  },
  purgeOrphans(keys) {
    return request('/api/diag/orphans', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objects: keys }) });
  },
  /** 残留清理（L15）：服务端按子请求预算分批，装不下的原样回传 deferred。
   *  原实现把 deferred 与「确认拒删」（skipped）混在一个计数里，前端只能一律说成"被跳过"，
   *  于是被裁掉的残留永远删不完。这里循环消费 deferred 直到清空（maxRounds 防死循环）。
   *  ⚠️ skipped 必须**逐轮累加**：每轮传入的是上一轮的 deferred（互不相交），相加即真值；
   *  写成 `=` 会被后面几轮的 0 覆盖，把"仍在引用中"的真实数量抹掉。
   *  返回 { done 已删, skipped 确认拒删, pending 仍未处理完（轮次用尽，可再点一次） }。 */
  async purgeOrphansAll(keys, maxRounds = 60) {
    let done = 0;
    let skipped = 0;
    let pending = Array.isArray(keys) ? keys : [];
    for (let g = 0; g < maxRounds && pending.length; g++) {
      const r = await this.purgeOrphans(pending);
      done += (r && r.deleted) || 0;
      skipped += (r && r.skipped) || 0;
      pending = r && Array.isArray(r.deferred) ? r.deferred : [];
    }
    return { done, skipped, pending };
  },
  // 书架批量操作（多选治理）：addTags / removeTags / setTags / setFinished / delete
  batchBooks(ids, action, payload = {}) {
    return request('/api/books/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids, action, ...payload }),
    });
  },
  // 标签治理：全量清单（不截断）+ 合并/改名/删除（to 为空即删除）
  tags: () => request('/api/tags'),
  tagsMerge(from, to) {
    return request('/api/tags', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
  },
};

/* 本地镜像：进度 / 阅读偏好 / 书架与预设标签快照（离线与打开提速兜底） */
const LS = {
  prog: (id) => 'rn_prog_' + id,
  pref: 'rn_read_pref',
  shelf: 'rn_shelf_cache',
  presetTags: 'rn_preset_tags',
};
// localStorage 一般 5MB/源（部分浏览器按 UTF-16 计只给 ~2.5M 字符）。书架快照超此上限即跳过写入，
// 并提示一次——旧实现直接 setItem，超限抛 QuotaExceededError 被 catch 静默吞掉，
// 大库「秒开快照」会无声失效（看起来有快照其实没有）。
const SHELF_CACHE_MAX_CHARS = 1000000;
let shelfCacheWarned = false;

/* ── 快照写入防抖（2026-12-03）──────────────────────────────────────────────
 * 每次点星标 / 标记读完 / 返回书架都会 setShelfCache，而它要 `JSON.stringify(books)` 再
 * `setItem` 一次。千本时这一步是同步的 250KB 序列化 + 落盘（实测 5–10ms 主线程卡顿），
 * 而这些调用常常连着来（乐观写 → 成功 → 合并 → 重绘）。
 * 现在改成「攒 300ms 写一次，期间只记最新那份」：
 *   · 页面隐藏/卸载前**同步补写**（pagehide / visibilitychange），不会丢最后 300ms；
 *   · 登出（clearAll）**先撤销待写**再清 —— 否则定时器醒来会把前任的书架又写回 localStorage，
 *     共享设备上是真实的隐私问题。
 * 快照只是「秒开」用的提速手段，晚 300ms 落盘没有任何可见影响（读它的只有 boot 一次）。 */
const SHELF_CACHE_DELAY_MS = 300;
let shelfCachePending = null; // 最新一份待写书架（后到的覆盖先到的）
let shelfCacheTimer = 0;

/** 真正落盘（原 setShelfCache 主体）。 */
function writeShelfCache(arr) {
  try {
    const payload = JSON.stringify({ books: arr, at: Date.now() });
    if (payload.length > SHELF_CACHE_MAX_CHARS) {
      // 超限必须把**旧快照删掉**再返回：只「跳过写入」的话，localStorage 里那份远古快照会一直
      // 留着，网络失败时（boot / loadShelf 的快照兜底路径）会长期显示过期书架且永不更新。
      // 宁可不给快照（如实走网络），也不要给一份错的。
      try {
        localStorage.removeItem(LS.shelf);
      } catch {
        /* 清不掉也不影响下面仍走网络 */
      }
      if (!shelfCacheWarned) {
        shelfCacheWarned = true;
        console.warn(`书架快照过大（${payload.length} 字符 > ${SHELF_CACHE_MAX_CHARS}），已清除旧快照并跳过本地缓存，本次及后续将走网络加载`);
      }
      return false;
    }
    localStorage.setItem(LS.shelf, payload);
    return true;
  } catch {
    /* 容量满 / 隐私模式禁用存储：快照只是提速，非关键数据 */
    return false;
  }
}

/** 立刻把待写的快照落盘（页面隐藏 / 卸载前调用；没有待写就什么都不做）。 */
export function flushShelfCache() {
  if (shelfCacheTimer) {
    clearTimeout(shelfCacheTimer);
    shelfCacheTimer = 0;
  }
  const arr = shelfCachePending;
  shelfCachePending = null;
  if (arr) writeShelfCache(arr);
}

/* 兜底：页面随时可能被切走/关掉，攒着的那一份必须补写。
 * 手机上 pagehide 不保证触发 → 再加 visibilitychange（hidden 时写）。两者都做，重复写无害。 */
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushShelfCache);
  window.addEventListener('beforeunload', flushShelfCache);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushShelfCache();
    });
  }
}
/** 书架进度合并：本地镜像比服务端 index 镜像新时，以本地为准。
 *
 * 为什么需要（真 BUG，2026-12-03 实报「手机看完不变灰 / 看完不前排」）：
 * 服务端 index 的 `prog` 只在「换章」或「读完状态翻转」时写（消写放大，见 src/api/progress.js），
 * 章内滚动只写 progress 真值、不碰书架镜像。而书架渲染直接吃 index 的镜像 ——
 * 于是「本设备刚在末章滚到底」这件事在服务端还没落盘时，一次 `GET /api/books`
 * 就会把刚变灰的卡片翻回「在读」、把刚读过的书退回原位。本地镜像（localStorage）
 * 是同一台设备刚发生的事实，比镜像新就该它说了算。
 * 反向不成立：另一台设备读得更晚时它的 updatedAt 更大，这里保留服务端。
 * 纯函数（不碰 localStorage），便于单测。 */
export function mergeProg(book, p) {
  if (!book || !p || !p.updatedAt) return book;
  const ch = Number(p.ch);
  if (!(ch > 0)) return book; // 脏镜像（没章号）不参与合并
  // baseAt 是服务端时间轴；优先用它比较，避免客户端时钟偏差让旧进度压过新进度。
  const at = Number(p.baseAt ?? p.updatedAt) || 0;
  const oldAt = Number(book.prog && (book.prog.baseAt ?? book.prog.updatedAt)) || 0;
  if (book.prog && oldAt >= at) return book;
  return {
    ...book,
    prog: {
      ch,
      ratio: Math.min(1, Math.max(0, Number(p.ratio) || 0)),
      updatedAt: Number(p.updatedAt) || 0,
      baseAt: Number(p.baseAt ?? p.updatedAt) || 0,
    },
  };
}

export const local = {
  getProg(id) {
    try {
      return JSON.parse(localStorage.getItem(LS.prog(id))) || null;
    } catch {
      return null;
    }
  },
  setProg(id, p) {
    try {
      localStorage.setItem(LS.prog(id), JSON.stringify(p));
    } catch {
      /* 存不下忽略 */
    }
  },
  getPref() {
    try {
      return JSON.parse(localStorage.getItem(LS.pref)) || {};
    } catch {
      return {};
    }
  },
  setPref(p) {
    try {
      localStorage.setItem(LS.pref, JSON.stringify(p));
    } catch {
      /* ignore */
    }
  },
  /** 书架快照（打开提速：先渲染上次的书架，网络刷新后覆盖；仅本地本人数据） */
  getShelfCache() {
    // 队列里那份比磁盘新 → 直接用内存里的（保持「写完立刻能读到」的语义，2026-12-03 防抖化时
    // 加的）。少了这一条，任何「setShelfCache 之后马上读」的调用方都会拿到上一版快照 —— 这类
    // 读写紧邻的用法在 loadShelf 的快照兜底里就存在，属于会静默退化的引用不变式。
    let s;
    if (shelfCachePending) {
      s = { books: shelfCachePending, at: Date.now() };
    } else {
      try {
        s = JSON.parse(localStorage.getItem(LS.shelf));
      } catch {
        return null;
      }
    }
    if (!s || !Array.isArray(s.books)) return null;
    // #144 P2-6：残缺条目（旧版本写入/损坏）会让 renderShelf 的 colorOf(b.title) 抛
    // TypeError —— boot 里快照渲染在 try 外，首屏就此瘫死且零提示。过滤掉缺 id/title
    // 的条目；全军覆没则宁可不启用快照（走正常网络加载）。
    s.books = s.books.filter((b) => b && typeof b.id === 'string' && typeof b.title === 'string' && b.title);
    return s.books.length ? s : null;
  },
  /** 排入快照写入队列（300ms 合并一次，见上方 SHELF_CACHE_DELAY_MS）。
   *  返回 true 只表示「已受理」，不代表已经落盘。 */
  setShelfCache(books) {
    shelfCachePending = books;
    if (!shelfCacheTimer) {
      shelfCacheTimer = setTimeout(() => {
        shelfCacheTimer = 0;
        const arr = shelfCachePending;
        shelfCachePending = null;
        if (arr) writeShelfCache(arr);
      }, SHELF_CACHE_DELAY_MS);
    }
    return true;
  },
  /** 预设标签快照（上传页 chips：库里实际标签 top N，云端刷新后覆盖） */
  getPresetTags() {
    try {
      const s = JSON.parse(localStorage.getItem(LS.presetTags));
      return Array.isArray(s) ? s : [];
    } catch {
      return [];
    }
  },
  setPresetTags(tags) {
    try {
      localStorage.setItem(LS.presetTags, JSON.stringify(tags));
    } catch {
      /* 容量满则忽略 */
    }
  },
  /** 登出清理（L18）：书架快照 / 预设标签 / 各书进度镜像都是私人数据，共享设备上不留痕迹。
   *  注意作用域——只清本地镜像，云端真值（进度、meta、正文）照旧，重新登录即拉回。 */
  clearAll() {
    // 先撤销还没落盘的快照：定时器醒来若把前任会话的书架写回去，登出就等于没登出
    if (shelfCacheTimer) {
      clearTimeout(shelfCacheTimer);
      shelfCacheTimer = 0;
    }
    shelfCachePending = null;
    try {
      localStorage.removeItem(LS.pref);
      localStorage.removeItem(LS.shelf);
      localStorage.removeItem(LS.presetTags);
      const drop = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('rn_prog_')) drop.push(k);
      }
      for (const k of drop) localStorage.removeItem(k);
    } catch {
      /* 隐私模式禁用存储：本就无数据可清 */
    }
  },
};

/** 乐观更新：把 patch 就地应用到内存里的书对象，返回**可回滚的原值**。
 *
 *  为什么需要它（2026-11-03 用户实报「星标有时得刷新才显示」）：
 *  `safePatch` 在 PATCH 成功后调 `loadShelf()`，而 `loadShelf()` 无参时**先用本地快照渲染**
 *  （打开提速的设计），再去拉网络。快照是上一次刷新成功时写的，星标/置顶在里面还是旧值 ——
 *  于是「点了星标 → 界面先把星标抹掉 → 网络回来才补上」，慢网下这段窗口能长达数秒；
 *  若这次刷新又被并发调用顶掉（seq 丢弃分支直接 return，不再重绘），星标就一直不出现。
 *  修法是把状态**先改在本地**（连快照一起），网络只用于事后校正。
 *
 *  @param {Array} list  书架数组（就地修改元素，调用方随后 renderShelf）
 *  @param {string} id   书 id
 *  @param {object} patch 要应用的字段
 *  @returns {object|null} 原字段副本，用于回滚；书不在 list 里时返回 null（无本地态可改）
 */
export function patchLocalBook(list, id, patch) {
  const b = (list || []).find((x) => x && x.id === id);
  if (!b || !patch) return null;
  const backup = {};
  for (const k of Object.keys(patch)) backup[k] = b[k];
  Object.assign(b, patch);
  return backup;
}

/** 用服务端返回的索引摘要就地覆盖一本书（2026-12-03）。
 *
 *  背景：`PATCH /api/books/:id` 以前只回 `{ok:true}`，客户端改完标签/书名只能再发一次
 *  `GET /api/books` 把整份书架重拉一遍（千本 ≈ 321KB）。现在 PATCH 直接回改完的摘要，
 *  就地合并即可 —— 省掉一次全量请求，也省掉「重拉期间界面先被旧值画回去」那类滞后。
 *
 *  与 patchLocalBook 的差别：那个是**乐观预演**（可能失败，要 backup 回滚），这个是
 *  **服务端真值落地**（不回滚）。readDone 用 null 表示「已清除」，必须删键而不是赋 null ——
 *  否则卡片菜单会一直显示「恢复自动判定」而不是「标记已读完」。
 *
 *  @returns {boolean} 书不在当前列表里（被筛掉/被并发刷新换了代）→ false，调用方不必重绘
 */
export function mergeLocalBook(list, id, entry) {
  const i = (list || []).findIndex((x) => x && x.id === id);
  if (i < 0 || !entry) return false;
  const next = { ...list[i], ...entry };
  if (entry.readDone === null) delete next.readDone;
  list[i] = next;
  return true;
}

/** 乐观移除：把一本书从内存书架里摘掉，返回**可按原位放回**的快照。
 *
 *  与 patchLocalBook 同一类问题（2026-11-03 全站审计）：删除成功后调 `loadShelf()`，
 *  而它无参时会先用本地快照渲染 —— 快照里这本书还在，于是「已移入回收站」的 toast 弹出来了，
 *  书卡却还挂在架子上，等网络回来才消失；慢网下用户会以为没删掉而再点一次。
 *  修法是先摘掉、失败再原位放回（不是 push 到末尾：位置变了同样是「看起来不对」）。
 *
 *  @returns {{index:number, book:object}|null} 书不在列表里时返回 null
 */
export function dropLocalBook(list, id) {
  const i = (list || []).findIndex((x) => x && x.id === id);
  if (i < 0) return null;
  const [book] = list.splice(i, 1);
  return { index: i, book };
}

/** dropLocalBook 的逆操作：原位放回。已经存在同 id（并发的刷新已经把它带回来了）则不重复插入。 */
export function restoreLocalBook(list, snap) {
  if (!list || !snap || !snap.book) return false;
  if (list.some((x) => x && x.id === snap.book.id)) return false;
  list.splice(Math.min(Math.max(0, snap.index | 0), list.length), 0, snap.book);
  return true;
}

/** 批量选择集对账：把已不在当前筛选范围内的 id 从选择集移除，返回移除个数。
 *
 *  **这个纯函数直接决定「会不会误删看不见的书」**（2026-12-03 审计）：筛选变化后不剪选，
 *  用户换关键词/标签再点「删除」，会连带删掉那些已经不在视野里的书。旧实现内联在
 *  app.js 的 renderShelf 里，是「会删用户数据却零运行时覆盖」的高危盲区 —— 抽出来是为了
 *  能在单测里真正执行，而不是只对着源码写正则。
 *
 *  @param {Set<string>} selected 就地修改
 *  @param {Set<string>} liveIds  当前可见（filteredBooks）的 id 集合
 *  @returns {number} 被移除的本数
 */
export function pruneSelection(selected, liveIds) {
  if (!(selected instanceof Set) || !(liveIds instanceof Set)) return 0;
  let n = 0;
  for (const id of Array.from(selected)) {
    if (!liveIds.has(id)) {
      selected.delete(id);
      n++;
    }
  }
  return n;
}

/** 作者计数（书架「作者」筛选行用，2026-12-03）：按本数降序，同数按名字拼音序。
 *  @param {object[]} list  书目（书架内存态）
 *  @param {number} limit   只取前 N 位（0/负数 = 不限）
 *  @param {string} keep    当前选中的作者：若被截断挤出前 N，补到队首
 *                          （否则「正在筛」的那个 chip 从行里消失，用户看不到也取消不了）
 *  @returns {[string, number][]}
 *  空作者（'' / 全空白）不计入 —— 没填作者的书不该在筛选行里出现一个空 chip。 */
export function countAuthors(list, limit = 12, keep = '') {
  const m = new Map();
  for (const b of list || []) {
    const a = b && typeof b.author === 'string' ? b.author.trim() : '';
    if (!a) continue;
    m.set(a, (m.get(a) || 0) + 1);
  }
  let out = Array.from(m.entries()).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'zh'));
  if (limit > 0 && out.length > limit) {
    out = out.slice(0, limit);
    if (keep && !out.some(([a]) => a === keep)) out.unshift([keep, m.get(keep) || 0]);
  }
  return out;
}

/* 标签计数（2026-12-03）：书架「预设标签 chips」与「标签管理」都只要这份东西，
 *  而它本来就在 books 每条索引摘要的 tags 字段里 —— 旧实现为此发一次 /api/tags，
 *  服务端要全量解析索引（千本 ≈ 11ms CPU，与刚拉过的书架 GET 完全重复）。
 *  排序与 apiTagsList 严格一致（次数降序、同次数按拼音），否则「热门标签」顺序会两边不同。 */
export function countTags(list, limit = 0) {
  const m = new Map();
  for (const b of list || []) {
    for (const t of (b && b.tags) || []) if (t) m.set(t, (m.get(t) || 0) + 1);
  }
  let out = Array.from(m.entries()).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'zh'));
  if (limit > 0) out = out.slice(0, limit);
  return out.map(([tag, count]) => ({ tag, count }));
}

export function fmtWords(n) {
  if (!n) return '0 字';
  return n >= 10000 ? (n / 10000).toFixed(n >= 100000 ? 0 : 1) + ' 万字' : n + ' 字';
}

/** 书架卡的章数：一万章以上压缩成「1.2 万章」，避免和阅读进度挤在同一行。
 *  不足一万仍保留精确章数；与 fmtWords 的量级口径一致。 */
export function fmtChapters(n) {
  const count = Math.max(0, Number(n) || 0);
  if (count < 10000) return count + ' 章';
  return (count / 10000).toFixed(count >= 100000 ? 0 : 1).replace(/\.0$/, '') + ' 万章';
}

/**
 * 并发拉取一本书全部章节正文（导出/整本离线共用）。
 * 返回 { meta, texts, missing }；texts[i] 与 meta.chapters[i] 对应。
 *
 * offlineSrc（可选）：{ book: () => Promise<meta|null>, chapter: (key) => Promise<string|null> }。
 * 为什么由调用方注入、而不是这里直接 import offline.js：① 本函数要能在 node 单测里直接 import，
 * 不该顺带牵出 IndexedDB/DOM；② store.js 是 offline.js 的上游，反向引用会形成模块环。
 * 传了它，「服务端不可用时用本地整本缓存兜底」才是真的——exporter.js 顶部那句「IndexedDB
 * 缓存离线可用」此前是**虚假承诺**：离线时首句 api.bookMeta 必抛，已下载的正文一次都没被读过。
 */
export async function fetchChaptersAll(id, onProg, offlineSrc) {
  const offBook = offlineSrc ? () => offlineSrc.book().catch(() => null) : null;
  const offChapter = offlineSrc ? (key) => offlineSrc.chapter(key).catch(() => null) : null;
  let meta;
  try {
    meta = await api.bookMeta(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw e;
    // 4xx 是「书不存在 / 已删除 / 更新中」的明确业务答案，绝不能拿本地缓存把已删书复活；
    // 只有网络错误或 5xx（服务端暂时不可用）才允许离线兜底。
    if (e instanceof ApiError && e.status < 500) throw e;
    const off = offBook ? await offBook() : null;
    if (!off) throw e;
    meta = { ...off, id };
  }
  const chapters = meta.chapters || [];
  const n = chapters.length;
  if (!n) throw new Error('这本书还没有章节');
  const texts = new Array(n);
  const CONC = 8;
  let cursor = 0;
  let done = 0;
  let missing = 0;
  // 链路不通（fetch 直接 reject）时不再逐章空发请求——离线导出千章书会先发一千个注定失败的请求。
  // 但「一次失败＝链路已断」是**过强**的判据：单次 reject（切网瞬间、边缘抖动、请求被取消）不足以
  // 证明整条链路断了，一票否决会把一次瞬时抖动放大成「整本剩余章节全部判缺失」（实测 20 章只让
  // 第 1 次失败 → 13 章被判缺失，请求数从 20 掉到 8）。所以：
  //   · 连续 NET_DOWN_AFTER 次非 ApiError 失败才判定断链（成功一次即清零；ApiError 说明服务端
  //     有响应、链路是通的，同样清零）；
  //   · 判定后也不是永久放弃：每 NET_PROBE_EVERY 章放一次**真实探测请求**，成功即恢复网络路径。
  const NET_DOWN_AFTER = 4;
  const NET_PROBE_EVERY = 12;
  let netFails = 0; // 连续的非 ApiError 失败数
  let netDown = false; // 已判定断链：暂停逐章请求，只留周期探测
  let probes = 0; // 断链后的探测计数
  let authDead = false; // 任一 worker 撞到 401 → 其余 worker 立即收工：会话已死，剩下的每章请求
  // 全都注定 401 且被计成 missing，千章书就是上千个无效请求白烧配额（2026-10-01 审计）
  await Promise.all(
    Array.from({ length: Math.min(CONC, n) }, async () => {
      while (true) {
        if (authDead) break;
        const idx = cursor++;
        if (idx >= n) break;
        const key = chapters[idx].key;
        // 断链后每 NET_PROBE_EVERY 章放一次真实请求：网络恢复了就及时回到网络路径，
        // 而不是拿本地缓存拼完剩下的几百章。（++probes 而非 probes++：置位后紧接着的那一章
        // 不探测，否则等于判据没生效。）
        const probe = netDown && ++probes % NET_PROBE_EVERY === 0;
        try {
          if (netDown && !probe) throw new Error('offline');
          texts[idx] = await api.chapter(id, key, meta.cleanVer || 1);
          netFails = 0;
          netDown = false; // 探测成功（或本就在网络路径）→ 链路可用，回到逐章请求
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) {
            authDead = true;
            throw e;
          }
          if (e instanceof ApiError) netFails = 0; // 服务端有业务响应 → 链路是通的
          else if (++netFails >= NET_DOWN_AFTER) netDown = true;
          // 4xx（已删除/更新中/权限）是明确业务答案，不能再用 IndexedDB 里的旧正文兜底；
          // 只有网络错误/5xx 才允许读本地整本缓存。
          const noLocal = e instanceof ApiError && e.status < 500;
          const off = !noLocal && offChapter ? await offChapter(key) : null;
          if (off != null) {
            texts[idx] = off;
          } else {
            texts[idx] = ''; // 单章失败不阻断整本
            missing++;
          }
        }
        done++;
        if (onProg && (done % 12 === 0 || done === n)) onProg(done / n);
      }
    })
  );
  return { meta, texts, missing };
}
