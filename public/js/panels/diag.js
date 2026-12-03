/* panels/diag.js — 残留检查面板（2026-12-03 从 app.js 拆出的独立懒加载模块）
 *
 * 为什么单独成模块：这是「打开书架永远用不到、只有点『检查残留』才需要」的功能，
 * 却占了 app.js 220 行。拆出去后首屏不再解析它（gzip 约省 5 KB），
 * 且它的状态（diagData / 扫描游标）与本模块一起销毁，不再常驻书架页。
 *
 * 宿主能力一律走 host().xxx()（与 upload/ 同一约定）：本模块不 import app.js，
 * 否则会形成 app ⇄ panels 的循环依赖，也会让拆分失去意义。
 * dom.js 是共享模块，可以直接 import（els / $ / esc）。
 */
import { els, $, esc } from '../dom.js';

let H = null;
const host = () => H;
let bound = false;
let diagData = null; // 最近一次扫描结果（删除 / 移入回收站动作读取）

export function init(caps) {
  H = caps;
  if (!bound) {
    bound = true;
    // modalBox 上一次性委托：诊断动作。只绑一次；diagData 为空时忽略（面板没开时不会有 data-diag）
    els.modalBox.addEventListener('click', onDiagBoxClick);
  }
}

/** 打开面板（先扫描再渲染）。宿主侧 ensureDiag() 负责加载本模块并调用它。 */
export function open() {
  return openDiag();
}

const fmtBytes = (n) => {
  n = Number(n) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
};
const diagShort = (key) => {
  const s = String(key || '');
  return s.length > 64 ? s.slice(0, 30) + '…' + s.slice(-26) : s;
};

/** 全库扫描（含大库 text/ 分窗续扫）：循环带上服务端回传的 textCursor，直到 null 扫完。
 * 期间把 residue/chapterOrphans 增量合并（orphanBooks/summary 只在首页有意义），onPage 回调做进度展示。
 * onPage 返回 false 表示中止（用户在扫描途中关闭弹层）→ 立刻停止后续请求，
 * 不再白烧服务端请求配额，并置 incomplete 标记本次结果不完整。 */
async function diagScanAll(onPage) {
  let merged = null;
  let cursor = '';
  let incomplete = false;
  for (let guard = 0; guard < 200; guard++) {
    const d = await host().api.diagOrphans(cursor);
    if (!merged) {
      merged = d;
    } else {
      merged.residue = (merged.residue || []).concat(d.residue || []);
      // #146 P3-5：未核验桶也必须跨窗合并，否则首页之外的未核验对象会凭空消失
      merged.unverified = (merged.unverified || []).concat(d.unverified || []);
      merged.chapterOrphans = (merged.chapterOrphans || []).concat(d.chapterOrphans || []);
      merged.scannedAt = d.scannedAt;
      merged.scannedPages = (merged.scannedPages || 0) + (d.scannedPages || 0);
    }
    incomplete = incomplete || !!d.incomplete;
    cursor = d.textCursor || '';
    if (!cursor) break;
    if (onPage && onPage(merged) === false) {
      incomplete = true; // 用户中止：结果不完整，不再继续翻页
      break;
    }
  }
  if (cursor) incomplete = true; // 200 页守卫耗尽但游标没走完：结果不完整，别谎报「扫描完整」（用户会据此放心地「删除全部」）
  merged.incomplete = incomplete;
  return merged;
}

async function openDiag() {
  host().openModal('<h3>残留检查</h3><p class="modal-sub">正在扫描全库对象…</p>');
  const seq = host().modalGen(); // L12 世代令牌（openModal 已推进，此刻取号）：扫描途中用户若打开别的
  // 弹层（如编辑信息），迟到的扫描结果会把别人弹层的内容整块顶掉 —— 输入到一半的数据全丢。
  // 旧实现只看 mask 显隐，挡不住「mask 可见但开着的是别的弹层」。
  try {
    diagData = await diagScanAll((m) => {
      if (els.modalMask.classList.contains('hidden')) return false; // 已关闭 → 中止后续扫描
      if (seq !== host().modalGen()) return false; // 弹层已被换掉 → 中止，别污染别人的弹层
      const el = $('.modal-sub', els.modalBox);
      if (el) el.textContent = `正在扫描全库对象… 已扫 ${m.scannedPages || 0} 页，暂发现 ${(m.residue || []).length + (m.chapterOrphans || []).length} 项残留`;
      return true;
    });
    if (seq !== host().modalGen() || els.modalMask.classList.contains('hidden')) return; // 已换层/已关闭
    renderDiag();
  } catch (e) {
    if (host().handleAuth(e)) return; // 会话过期：收敛（finishLogout 已关弹层并切登录页）
    if (seq !== host().modalGen() || els.modalMask.classList.contains('hidden')) return;
    els.modalBox.innerHTML = `<h3>残留检查</h3>
      <p class="modal-sub">扫描失败：${esc(e.message || e)}</p>
      <div class="m-acts"><button class="ghost" id="diagErrClose" type="button">关闭</button></div>`;
    $('#diagErrClose', els.modalBox).addEventListener('click', host().closeModal);
  }
}

async function diagRefresh() {
  const seq = host().modalGen(); // 同 openDiag：诊断面板内的操作等待期间用户可能换了弹层
  try {
    // #146 P3-6：与 openDiag 用同一道中止回调 —— 扫描途中用户关掉弹层/换了弹层就停止后续请求，
    // 不再白烧每窗 12 页的服务端子请求配额（旧实现传 null，一路扫到底，结果还被 seq 判据丢掉）。
    diagData = await diagScanAll(() => {
      if (seq !== host().modalGen() || els.modalMask.classList.contains('hidden')) return false;
      return true;
    });
  } catch (e) {
    if (host().handleAuth(e)) return;
    host().toast('扫描失败：' + (e.message || e), 2200);
    return;
  }
  if (seq !== host().modalGen()) return; // 弹层已被换掉：迟到结果不渲染
  renderDiag(); // 无论面板当前是否可见都渲染（调用方需保证面板开着；可见性由 openDiag 入口控制）
}

function renderDiag() {
  const d = diagData;
  const rs = d.residue || [];
  const obs = d.orphanBooks || [];
  const cos = d.chapterOrphans || [];
  const unregCos = cos.filter((o) => !o.known); // 未登记的孤儿才一键清；已登记的交给惰性清理
  const unv = d.unverified || []; // #146 P3-5：清单被截断时无法判断归属的对象（只展示，不给一键删）
  const total = rs.length + obs.length + cos.length + unv.length;
  // #146 P3-5：本次扫描不完整（预算不足 / 用户中止 / 清单截断）时禁用「删除全部」——
  // 没核验完就批量删，等于拿「没看见」当「没有引用」，删掉的是无主书的正文或原件，且不可恢复。
  const delAllOff = d.incomplete
    ? ' disabled title="本次扫描不完整：还有对象未核验，禁用一键删除（可先重新扫描）"'
    : '';
  const badge = total ? `<span class="diag-badge diag-badge-warn">发现 ${total} 项残留</span>` : `<span class="diag-badge diag-badge-ok">一切干净</span>`;

  const sec = (dotCls, title, n, bodyHtml) => `<div class="diag-sec">
    <p class="diag-sec-head"><span class="diag-dot ${dotCls}"></span>${esc(title)}<span class="diag-count">${n}</span></p>
    ${bodyHtml}</div>`;

  const objRow = (o, extra) => `<div class="diag-row">
    <div class="diag-row-main">
      <code class="diag-key" title="${esc(o.key)}">${esc(diagShort(o.key))}</code>
      <div class="diag-row-sub">${fmtBytes(o.size)}${extra || ''}</div>
    </div>
    <button class="ghost slim" type="button" data-diag="del-one" data-key="${esc(o.key)}">删除</button>
  </div>`;

  const bookRow = (b) => `<div class="diag-row">
    <div class="diag-row-main">
      <span class="diag-name">${esc(b.title || '（未命名）')}</span>
      <div class="diag-row-sub">${fmtBytes(b.size)} · ${b.chapterCount || 0} 章 · ${esc(b.status)}${b.texts ? ` · 关联正文 ${b.texts} 段` : ''}</div>
    </div>
    <button class="ghost slim" type="button" data-diag="move-book" data-id="${esc(b.id)}" data-title="${esc(b.title || '')}">移入回收站</button>
  </div>`;

  const chTag = (o) => (o.known ? ' · <span class="diag-tag">已在惰性清理名单</span>' : ' · <span class="diag-tag diag-tag-orphan">未登记</span>');
  // 未能核验的行：**故意不渲染任何删除按钮**（单删也不行 —— 归属没确认就删，同样可能删掉无主书正文）
  const unvRow = (o) => '<div class="diag-row"><div class="diag-row-main"><code class="diag-key" title="' +
    esc(o.key) + '">' + esc(diagShort(o.key)) + '</code><div class="diag-row-sub">' +
    fmtBytes(o.size) + '</div></div></div>';

  let body;
  if (!total) {
    body = `<p class="diag-clean">库中无残留文件：所有对象都能被书架或回收站引用到。</p>`;
  } else {
    body = sec('diag-dot-red', '已删书的残留对象', rs.length,
      rs.length ? `<div class="diag-rows">${rs.map((o) => objRow(o, '')).join('')}</div>
        <p class="diag-group-acts"><button class="ghost slim" type="button" data-diag="del-all" data-what="residue"${delAllOff}>删除全部 ${rs.length} 项</button></p>`
        : '<p class="diag-none">无</p>')
      + sec('diag-dot-amber', '未入架的无主书', obs.length,
        obs.length ? `<div class="diag-rows">${obs.map((b) => bookRow(b)).join('')}</div>
          ${obs.length > 1 ? `<p class="diag-group-acts"><button class="ghost slim" type="button" data-diag="trash-all-books">全部移入回收站 ${obs.length} 本</button></p>` : ''}`
          : '<p class="diag-none">无</p>')
      + sec('diag-dot-gray', '章节孤儿', cos.length,
        cos.length ? `<div class="diag-rows">${cos.map((o) => objRow(o, ` · ${esc(o.bookTitle || o.bookId)}${chTag(o)}`)).join('')}</div>
          ${unregCos.length ? `<p class="diag-group-acts"><button class="ghost slim" type="button" data-diag="del-all" data-what="chapters"${delAllOff}>删除未登记孤儿 ${unregCos.length} 项</button></p>` : '<p class="diag-group-acts muted">已登记孤儿由惰性清理自动删除</p>'}`
          : '<p class="diag-none">无（自动惰性清理工作正常）</p>')
      + (unv.length ? sec('diag-dot-gray', '未能核验的对象', unv.length,
        '<div class="diag-rows">' + unv.map(unvRow).join('') + '</div>' +
        '<p class="diag-group-acts muted">清单被截断时无法判断归属：可能是未入架书的正文或原件，先用「移入回收站」保全，这里不提供删除</p>') : '');
  }

  host().openModal(`<h3>残留检查</h3>
    <p class="modal-sub">扫描于 ${new Date(d.scannedAt).toLocaleString()} · 在架 ${d.liveBooks} 本 ${badge}${d.incomplete ? '<span class="diag-tag diag-tag-orphan"> · 部分书因预算所限未能核验，结果可能不完整</span>' : ''}</p>
    <div class="diag-body">${body}</div>
    <div class="m-acts">
      <button class="ghost" id="diagRefreshBtn" type="button">重新扫描</button>
      <button class="primary" id="diagCloseBtn" type="button">关闭</button>
    </div>`);
  els.modalBox.classList.add('diag'); // 诊断面板加宽（openModal 会先清掉旧类）
  $('#diagCloseBtn', els.modalBox).addEventListener('click', host().closeModal);
  $('#diagRefreshBtn', els.modalBox).addEventListener('click', () => diagRefresh());
}

/** 把一批未入架的书一次性移到回收站（2026-12-03：逐本点太累）。
 *
 *  为什么串行而不并发：`deleteBook` 落盘走 `updateTrash` 的 CAS —— 它重试 3 次仍冲突时会跌进
 *  「再读一次最新状态 + 无条件写」的兜底；两条并发都进兜底时后写者会把前者的记录整份覆盖
 *  （书既不在架也不在回收站，只能靠下次扫描重新发现）。串行没有竞争者，最保守也最稳，
 *  单本大约一次往返，几十本的等待可以接受。
 *
 *  进度显示在弹层里而不是 toast：toast 的 z-index(60) 低于遮罩(70)，开着弹层时它会被压暗。
 *  用户可以随时「停止」/ Esc / 点遮罩中止 —— 已移的保持已移（可恢复），剩余的在重扫后照常列出。 */
async function trashAllBooks(ids) {
  host().openModal(`<h3>残留检查</h3>
    <p class="modal-sub" id="diagBatchProg">正在移入回收站… 0/${ids.length}</p>
    <div class="m-acts"><button class="ghost" id="diagBatchStop" type="button">停止</button></div>`);
  els.modalBox.classList.add('diag'); // 与诊断面板同宽（openModal 会先清掉旧类）
  const seq = host().modalGen(); // 中止判据同扫描：换层 / 关窗即停手
  let stopped = false;
  const stopBtn = $('#diagBatchStop', els.modalBox);
  if (stopBtn) stopBtn.addEventListener('click', () => { stopped = true; host().closeModal(); });

  let ok = 0;
  let fail = 0;
  for (let i = 0; i < ids.length; i++) {
    // 每轮都重判：用户可能在上一次往返期间关掉了弹层（关窗 = 中止剩余，不当作失败）
    if (stopped || seq !== host().modalGen() || els.modalMask.classList.contains('hidden')) break;
    const prog = $('#diagBatchProg', els.modalBox);
    if (prog) prog.textContent = `正在移入回收站… ${i}/${ids.length}`;
    try {
      await host().api.deleteBook(ids[i]);
      ok++;
    } catch (err) {
      if (host().handleAuth(err)) return; // 会话过期：收敛（finishLogout 已关弹层并切登录页）
      fail++; // 单本失败不中断：可能是并发改动导致 404，其余照常移
    }
  }

  const msg = fail ? `已移入回收站 ${ok} 本，${fail} 本失败（可重试）` : `已移入回收站 ${ok} 本`;
  // 面板已被关掉/换掉：只留一条 toast，别把别人的弹层顶掉
  if (stopped || seq !== host().modalGen() || els.modalMask.classList.contains('hidden')) {
    if (ok || fail) host().toast(msg, 2600);
    return;
  }
  host().toast(msg, fail ? 3000 : 1800);
  await diagRefresh(); // 重扫：失败的那几本仍会列在面板里
}

/* modalBox 上一次性委托：诊断动作（由 init 绑定；diagData 为空时忽略） */
async function onDiagBoxClick(e) {
  const btn = e.target.closest('[data-diag]');
  if (!btn || !diagData) return;
  const act = btn.dataset.diag;
  if (act === 'del-one') {
    const key = btn.dataset.key;
    if (!(await host().confirmModal(`永久删除无主对象「${diagShort(key)}」？此操作不可恢复。`, '删除'))) return;
    try {
      const r1 = await host().api.purgeOrphans([key]);
      host().toast(r1 && r1.deleted ? '已删除 1 个对象' : '对象已在引用中，未删除', 1400);
      await diagRefresh();
    } catch (err) {
      if (host().handleAuth(err)) return;
      host().toast('删除失败：' + (err.message || err), 2400);
    }
  } else if (act === 'del-all') {
    // #146 P3-5：按钮已 disabled（浏览器不会派发 click），这里再拦一道 —— disabled 只是 UI 约定，
    // 键盘/脚本触发或将来别的入口复用时，必须由业务判据兜住。
    if (diagData.incomplete) {
      host().toast('本次扫描不完整，还有对象未核验：请先重新扫描，再决定是否批量删除', 2800);
      return;
    }
    const src = btn.dataset.what === 'residue' ? diagData.residue : (diagData.chapterOrphans || []).filter((o) => !o.known);
    const keys = src.map((o) => o.key);
    if (!keys.length) return;
    if (!(await host().confirmModal(`永久删除 ${keys.length} 个无主对象？此操作不可恢复。`, '全部删除'))) return;
    try {
      // L15：服务端按子请求预算分批，装不下的原样回传 deferred —— 续调循环收在 api.purgeOrphansAll
      // （循环消费 deferred 直到清空，skipped 逐轮累加），这里只管措辞。
      const { done, skipped, pending } = await host().api.purgeOrphansAll(keys);
      host().toast(
        (done ? `已删除 ${done} 个对象` : '没有可删除的对象') +
          (skipped ? `（${skipped} 个仍在引用中，未删除）` : '') +
          (pending.length ? `（还有 ${pending.length} 个未处理完，可再点一次）` : ''),
        2400
      );
      await diagRefresh();
    } catch (err) {
      if (host().handleAuth(err)) return;
      host().toast('删除失败：' + (err.message || err), 2400);
    }
  } else if (act === 'move-book') {
    const id = btn.dataset.id;
    const title = btn.dataset.title;
    // 不套 esc()：confirmModal 内部已统一转义，再 esc 一次会把 & 显示成 &amp;
    if (!(await host().confirmModal(`把未入架的书《${title || '未命名'}》移入回收站？可在回收站恢复或彻底删除。`, '移入回收站'))) return;
    try {
      await host().api.deleteBook(id); // 服务端 softDelete 已支持无主书
      host().toast('已移入回收站', 1600);
      await diagRefresh();
    } catch (err) {
      if (host().handleAuth(err)) return;
      host().toast('操作失败：' + (err.message || err), 2400);
    }
  } else if (act === 'trash-all-books') {
    // 取当前扫描结果的快照：循环期间 diagData 不会被改（重扫在循环之后）
    const ids = (diagData.orphanBooks || []).map((b) => b.id);
    if (!ids.length) return;
    if (!(await host().confirmModal(`把 ${ids.length} 本未入架的书全部移入回收站？可在回收站恢复或彻底删除。`, '全部移入'))) return;
    await trashAllBooks(ids);
  }
}
