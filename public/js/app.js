/* app.js — 登录 / 书架（分类·批量·标签·诊断）/ 回收站 / 阅读入口；上传域见 upload/ */
import { api, local, fmtWords, fmtChapters, patchLocalBook, mergeLocalBook, dropLocalBook, restoreLocalBook, ApiError, mergeProg, countAuthors, countTags, pruneSelection } from './store.js';
import { BATCH_BOOKS_MAX, TRASH_DAYS, READ_DONE_RATIO, TAG_MAX } from './shared-const.js';
import { offline } from './offline.js';
import { bindBusy, bindToast, busy, busyDone, toast } from './ui.js';
import { exportBookTxt } from './exporter.js';
import { els, $, $$, esc, IC } from './dom.js';
import { runBatched } from './batch-queue.js';

/* ---------------- 按需加载（首屏省 ≈165 KB） ----------------
 * reader.js(52.6 KB)、cleaner.js(36.6 KB)、upload/ 全套(≈76 KB) 原先被静态 import，
 * 于是首屏要下 22 个 JS —— 而其中 12 个只有「点开书」「点上传」时才用得到。
 * 现在改成动态 import：首屏 10 个模块，点开的瞬间再拉。
 *
 * 离线不受影响：sw.js 的 fetch handler 对任意同源静态 GET 都做 stale-while-revalidate，
 * 未命中时会 cache.put —— 这些模块第一次联网用过就进 SW 缓存，之后断网照常可用。
 * 唯一的代价是「装完 PWA 从没打开过任何书就断网」时打不开书 —— 而那种状态下本来
 * 也没有已下载的离线书可读（离线整本的下载入口都在阅读器内部，必然先加载过 reader）。
 *
 * ⚠️ 两条纪律：
 *   ① 所有调用点必须 await / 再 .then：漏一处就是 undefined is not a function，
 *      而且只在「第一次点」时炸（模块加载完之后就再也复现不出来）；
 *   ② 进上传页的唯一入口是 openUpload()（upload/files.js 里的 showView('upload')），
 *      所以 upload/ 的 document paste 与拖拽监听跟着模块一起延迟是安全的
 *      —— 它们都自带「上传页不可见就 return」的守卫。 */
let readerMod = null; // 已加载的模块（closeReader 要同步调用，不能等 Promise）
let readerP = null; // 在途/已完成的加载 Promise（并发去重）
let upMod = null;
let upP = null;
/** 视图意图令牌（R150 P1-4）：每次 showView、每个异步打开入口都推进它。
 *  懒加载入口在 await 之后必须比对取号 —— 模块下载期间用户完全可能点回书架/改点另一本书，
 *  无条件切视图的后果是「上传页凭空出现」或「两个 .view 纵向同屏」（openBook 尾部裸揭阅读页）。
 *  语义：**最后一次用户意图胜出**，晚到的旧意图一律作废。 */
let viewSeq = 0;
/** 阅读页历史栈：手机实体返回/侧滑返回必须回书架，而不是退出 PWA。
 *  只压 state，不改 URL —— 私人书库的 book id 不该出现在地址栏/分享链接里。
 *  readerBackPending 同时防「连点两次返回」把书架那一层也弹掉。 */
let readerBackPending = false;
/** 在途 openRead 的世代号：开书前就要压历史层（meta/进度还没回来时系统返回也必须可消费），
 *  返回/登出/切视图必须让在途 openBook 整体作废，不能晚到再揭阅读页。 */
let readOpenSeq = 0;

function pushReaderHistory() {
  if (typeof history === 'undefined') return;
  if (history.state && history.state.r2 === 'read') return;
  try {
    history.pushState({ r2: 'read' }, '');
  } catch {
    /* 极老 WebView 不支持 History API：退回原来的「顶部返回」路径 */
  }
}

function clearReaderHistory() {
  readerBackPending = false;
  if (typeof history === 'undefined') return;
  try {
    if (history.state && history.state.r2 === 'read') history.replaceState(null, '');
  } catch {
    /* 忽略：没有 History API 时本来也没有可清理的层 */
  }
}

function ensureReader() {
  if (!readerP) {
    readerP = import('./reader.js')
      .then((m) => {
        readerMod = m;
        m.bindReader(els.readRoot, onNavBack, pushReaderHistory);
        // #145 P2-3：reader 内 401 的统一收敛出口（下载/导出/翻章）—— 与 handleAuth 同一终点
        m.setOnExpire(() => expireSession());
        // P1-4：阅读器不再自己裸揭阅读页，视图切换统一由宿主收口（见 reader.js setShowView）
        m.setShowView(showView);
        return m;
      })
      .catch((e) => {
        readerP = null; // 失败允许重试（弱网下第一次点开书失败，再点一次不该永久锁死）
        throw e;
      });
  }
  return readerP;
}

/** 同步关阅读器：模块没加载过就说明从没打开过书，没有状态要清。
 *  ⚠️ 这里**只关不清偏好**（2026-12-03 上线前审计）：本函数同时被 onNavBack（阅读器
 *  「返回书架」按钮）调用，把 resetPref 放进来等于「每读一章返回一次，字号/主题/行距就被
 *  重置回默认」。而 resetPref 不写 localStorage，刷新页面旧设置又回来 —— 表现为「设置时灵
 *  时不灵」。偏好复位只属于登出，见 finishLogout 里的显式调用。 */
function closeReaderIfLoaded() {
  // 登出/会话过期时先清掉阅读页历史层：否则下一次「返回」会把已经登出的用户
  // 送回书架，盖住登录页（历史层属于上一会话）。
  readOpenSeq++; // 让还在 await 的 openRead 作废（不能等它晚到再把阅读页揭出来）
  clearReaderHistory();
  if (!readerMod) return;
  readerMod.closeReader();
}

/** 上传域的宿主能力表。写成函数而不是常量：避免这些名字里若有 const 箭头函数，
 *  在模块顶层求值时踩 TDZ（调用时才求值最稳）。 */
function uploadCaps() {
  return {
    showView,
    loadShelf,
    getBooks: () => books,
    openModal,
    closeModal,
    confirmModal,
    modalGen,
    modalTake,
    syncPresetChips,
    refreshPresetTags,
    parseTagInput,
    setModalCloseHook, // 章节编辑器关闭前收尾（Esc/遮罩关闭路径，2026-12-03 审计）
  };
}

function ensureUpload() {
  if (!upP) {
    upP = import('./upload/index.js')
      .then((m) => {
        upMod = m;
        m.init(uploadCaps()); // init 幂等（模块内 _bound 守卫），重复调用只刷新宿主能力
        return m;
      })
      .catch((e) => {
        upP = null;
        throw e;
      });
  }
  return upP;
}

/** 预热上传域：把「第一次点上传才现拉模块」的等待提前到用户还没点的时候。
 *
 *  这是代码分割的代价（首屏 22→10 个模块，上传那 ≈76 KB 挪到了点击之后）。分割是对的，
 *  但「点一下、界面几秒没反应」是纯粹的感知损失 —— 用户实报的正是这条。
 *  三个触发点，成本递增：
 *    ① 指针移入 / 键盘聚焦按钮（意图最强，命中率最高，几乎不浪费流量）；
 *    ② 登录进书架后的空闲时段（首屏渲染与网络都闲下来才拉，不抢首屏带宽）；
 *    ③ 点击时 ensureUpload() 自己兜底（前两个都没命中，例如首次访问直接点）。
 *  ensureUpload 自带 Promise 去重，重复触发不会重复下载。
 *  失败静默：预热不该产生任何错误提示，真正点击时 lazyOpen 会给出可见的失败反馈。 */
function warmUpload() {
  ensureUpload().catch(() => {});
}

/** 预热阅读器：与上传域同一个问题、同一套解法。
 *  首屏代码分割后，第一次点开一本书要现拉 reader.js（≈53 KB，弱网 1–3 秒）——
 *  页面注释里原本就写着「这段时间绝不能先把阅读页揭出来」，说明白屏窗口是已知代价。
 *  把下载提前到「指针移入书卡 / 键盘聚焦书卡」的时刻，点击时通常已就绪；
 *  登录进书架后空闲再兜底一次（书库多时用户总要读一本）。
 *  失败静默：真正打开时 openRead 会给可见的错误反馈。 */
function warmReader() {
  ensureReader().catch(() => {});
}

/** 空闲回调：不支持 requestIdleCallback 的浏览器退回固定延时（Safari 旧版） */
function onIdle(fn, timeout) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout });
  else setTimeout(fn, timeout);
}

/** 懒加载入口的统一形状：取号 → await 模块 → 比对令牌 → 执行。
 *  btn 给了顺手做忙态：模块 ≈110 KB，弱网下 1–3 秒毫无反馈 ＝ 用户以为没点上，于是再点一次。 */
function lazyOpen(btn, errMsg, run) {
  const t = viewSeq;
  let origLabel = '';
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    // 可见反馈：CSS 里没有 [aria-busy] 样式，只变灰等于「点了没反应」。
    // 文案换成「载入中…」，done() 用进来时存的原文还原（不硬编码按钮文字）。
    origLabel = btn.textContent;
    btn.textContent = '载入中…';
  }
  const done = () => {
    if (!btn) return;
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    if (origLabel) btn.textContent = origLabel;
  };
  ensureUpload()
    .then((m) => {
      done();
      if (t !== viewSeq) return; // await 期间已切视图 → 这次意图作废（P1-4）
      run(m);
    })
    .catch((e) => {
      done();
      console.error('[upload] 模块加载失败', e);
      toast(errMsg, 3000);
    });
}
function openUploadLazy(btn) {
  lazyOpen(btn || els.uploadBtn, '上传模块加载失败，请检查网络后重试', (m) => m.openUpload());
}
function openChapterEditorLazy(b) {
  // openChapterEditor 现在是 async（内部才 import editor.js，见 upload/index.js）：
  // 不接住这个 Promise 的话，编辑器模块下载失败会变成 unhandledRejection —— 界面毫无反应。
  lazyOpen(null, '编辑模块加载失败，请检查网络后重试', (m) => {
    m.openChapterEditor(b).catch((e) => {
      console.error('[editor] 模块加载失败', e);
      toast('章节编辑模块加载失败，请检查网络后重试', 3000);
    });
  });
}
function rewashConfirmLazy(b) {
  lazyOpen(null, '清洗模块加载失败，请检查网络后重试', (m) => m.rewashConfirm(b));
}

const PAGE = 60; // 书库分页

/** 上传/批量改标签/编辑信息三处的可选标签 chips：数据源 = 库里实际存在的标签
 * （GET /api/tags 按使用频次取 top 20）。无内置兜底——一本书都没打标签时就不显示，
 * 继续手动输入；打新标签/标签治理后 chips 自动跟随。快照存 localStorage（打开即显）。 */
const PRESET_SRC = 20;
let presetTags = [];
let presetTagsAt = 0; // 上次云端刷新时间（导航切换时去重，避免同一波操作连发多次 GET /api/tags）
let presetTagsInflight = null;
/** P2-10：标签刷新的世代计数 —— 全站唯一没有世代守卫的写入口。登出瞬间在途的
 *  GET /api/tags 迟到回来会把上一会话的标签写回 localStorage 并画进（已隐藏的）上传页，
 *  下一个登录者能看到前任的标签。finishLogout 推进它即可作废在途响应。 */
let presetSeq = 0;

let books = []; // 全量在架书（服务端已含 pinned/prog 镜像）
// #144 P2-7：回收站保留期以服务端生效值为准（apiBooks/apiTrashList 随响应带 trashDays，
// env.TRASH_DAYS 可覆盖默认值）——徽章「剩 N 天」与删除确认文案不再硬编码默认 15。
let trashDays = TRASH_DAYS;
function applyTrashDaysText() {
  const el = typeof document !== 'undefined' ? document.getElementById('trashDaysText') : null;
  if (el) el.textContent = String(trashDays);
}
let ui = { sort: 'recent', q: '', tag: '', author: '', finished: '', readState: '', star: false, page: 1, tagsMore: false, authorsMore: false };

export function init() {
  ['login', 'shelf', 'upload', 'trash'].forEach((v) => {
    els[v] = $('#view-' + v);
  });
  els.readRoot = $('#view-read');
  // 刷新/重开时应用总是落在书架或登录页：清掉上次残留的「阅读中」历史层，
  // 避免一次返回把不存在的阅读页当成当前页处理。
  try {
    if (history.state && history.state.r2 === 'read') history.replaceState(null, '');
  } catch {
    /* 无 History API */
  }
  window.addEventListener('popstate', onPopState);
  els.loginPwd = $('#loginPwd');
  els.loginBtn = $('#loginBtn');
  els.loginErr = $('#loginErr');
  els.moreBtn = $('#moreBtn');
  els.uploadBtn = $('#uploadBtn');
  els.batchBar = $('#batchBar');
  els.bbCount = $('#bbCount');
  els.bbAll = $('#bbAll');
  els.bbInvert = $('#bbInvert');
  els.bbTags = $('#bbTags');
  els.bbDone = $('#bbDone');
  els.bbOngoing = $('#bbOngoing');
  els.bbDelete = $('#bbDelete');
  els.bbExit = $('#bbExit');
  els.grid = $('#bookGrid');
  els.shelfCount = $('#shelfCount');
  els.searchInput = $('#searchInput');
  els.sortSel = $('#sortSel');
  els.tagCloud = $('#tagCloud');
  els.authorCloud = $('#authorCloud');
  els.readFilter = $('#readFilter');
  els.specialMenu = $('#specialMenu');
  els.authorRow = $('#authorRow');
  els.tagRow = $('#tagRow');
  els.filterNote = $('#filterNote');
  els.loadMoreBtn = $('#loadMoreBtn');
  els.trashCount = $('#trashCount');
  els.trashList = $('#trashList');
  els.trashBack = $('#trashBack');
  els.trashClear = $('#trashClear');
  els.sheet = $('#sheet');
  els.modalMask = $('#modalMask');
  els.modalBox = $('#modalBox');
  bindFilterBreakpoint(); // 900px 断点切换时同步作者/标签默认窗口（桌面 12/12，手机 5/5）

  // 弹层通用关闭：遮罩空白处点击 / Esc。确认弹层走「取消」语义（resolve(false)），
  // 其余弹层直接关；sheet（底部操作菜单）只挂 Esc，避免与打开它的按钮点击冒泡互踩。
  els.modalMask.addEventListener('click', (e) => {
    if (e.target === els.modalMask) modalDismiss();
  });
  // 焦点圈在弹层里（P3-19）：不拦 Tab 的话，焦点会走到遮罩背后的书架上 —— 用户看不见焦点、
  // 读屏却在念背景内容，是「模态」最典型的可达性缺口。只在首尾两个可聚焦元素上回绕。
  els.modalMask.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [...els.modalBox.querySelectorAll(
      'a[href], button:not([disabled]), input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const act = document.activeElement;
    if (e.shiftKey && (act === first || !els.modalBox.contains(act))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (act === last || !els.modalBox.contains(act))) {
      e.preventDefault();
      first.focus();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.sheet.classList.contains('hidden')) {
      closeSheet();
      return;
    }
    if (!els.modalMask.classList.contains('hidden')) modalDismiss();
  });

  els.busyMask = $('#busyMask');
  els.busyBar = $('#busyBar');
  els.busyText = $('#busyText');
  els.toast = $('#toast');
  bindToast(els.toast);

  // upload view
  els.upHead = $('#upTitleHead');
  els.upFile = $('#upFile');
  els.upForm = $('#upForm');
  els.upDrop = $('#upDrop');
  els.upTitle = $('#upTitle');
  els.upAuthor = $('#upAuthor');
  els.upTags = $('#upTags');
  els.upTagChips = $('#upTagChips');
  els.upNote = $('#upNote');
  els.upClean = $('#upClean');
  els.upCleanOpts = $('#upCleanOpts');
  els.upEncoding = $('#upEncoding');
  els.encWrap = $('#encWrap');
  els.encManual = $('#encManual');
  els.upDetected = $('#upDetected');
  els.upPrev = $('#upPrev');
  els.upStats = $('#upStats');
  els.upNoSplit = $('#upNoSplit');
  els.upList = $('#upList');
  els.upKeepRaw = $('#upKeepRaw');
  els.upCancel = $('#upCancel');
  els.upConfirm = $('#upConfirm');
  els.upProgWrap = $('#upProgWrap');
  els.upProgBar = $('#upProgBar');
  els.upProgText = $('#upProgText');
  els.upUpdateHint = $('#upUpdateHint');

  // 左上角品牌：任何视图点击都回到书架（书架点击即刷新）
  $$('.top .brand').forEach((b) => b.addEventListener('click', () => {
    showView('shelf');
    loadShelf().catch(() => {});
  }));

  // 书架事件
  els.login.addEventListener('submit', doLogin);
  els.uploadBtn.addEventListener('click', () => openUploadLazy());
  // 预热（见 warmUpload 注释）：意图一出现就提前拉模块。once 只对单个监听器生效，
  // 两个监听器各触发一次也无妨 —— ensureUpload 内部有 Promise 去重。
  els.uploadBtn.addEventListener('pointerenter', warmUpload, { once: true, passive: true });
  els.uploadBtn.addEventListener('focus', warmUpload, { once: true });
  els.moreBtn.addEventListener('click', openMoreSheet);
  // 视口变化时操作单还开着 → 重新贴回触发按钮（否则它会停在旧坐标上）
  window.addEventListener('resize', () => {
    if (els.sheet.classList.contains('hidden')) return;
    if (!sheetAnchor) {
      clearSheetPos(); // 从桌面缩到手机：必须清内联样式，退回底部操作单
      return;
    }
    placeSheet(sheetAnchor);
  });
  // 桌面宽度变化会改变书名折行数：重新判断哪些书名需要降一档字号。
  window.addEventListener('resize', scheduleTitleFit, { passive: true });
  // 书架滚动：桌面锚定操作单是 fixed 定位、不跟随锚点，滚动后会"飘"在旧坐标上 →
  // 滚动即关闭。只关锚定模式（sheetAnchor 非空）；手机底部操作单保持不动（本就固定在底部）。
  const shelfBody = $('.shelf-body', els.shelf);
  if (shelfBody) {
    shelfBody.addEventListener(
      'scroll',
      () => {
        if (sheetAnchor && !els.sheet.classList.contains('hidden')) closeSheet();
      },
      { passive: true }
    );
  }
  // 残留诊断面板的动作委托由 panels/diag.js 的 init() 自行绑定（2026-12-03 拆分，本行原为常驻绑定）
  els.bbExit.addEventListener('click', exitBatchMode);
  // 过滤+排序只算一次（百本量级下重复算一遍纯浪费）；全选/反选走同一个出口
  els.bbAll.addEventListener('click', () => pickBatch(sortedBooks(filteredBooks()), false));
  els.bbInvert.addEventListener('click', () => pickBatch(sortedBooks(filteredBooks()), true));
  els.bbTags.addEventListener('click', batchEditTags);
  els.bbDone.addEventListener('click', () => batchRun('setFinished', { finished: true }, `把 ${selected.size} 本书标记为「已完结」？`));
  els.bbOngoing.addEventListener('click', () => batchRun('setFinished', { finished: false }, `把 ${selected.size} 本书标记为「连载中」？`));
  els.bbDelete.addEventListener('click', () => batchRun('delete', {}, `把 ${selected.size} 本书移入回收站？${trashDays} 天内可恢复`));
  els.trashBack.addEventListener('click', () => { showView('shelf'); loadShelf().catch(() => {}); });
  els.trashClear.addEventListener('click', clearTrashFlow);
  // 搜索防抖：千本规模下每次按键全量过滤+重建网格，150ms 合并输入更顺滑
  let searchTimer = null;
  els.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { ui.q = els.searchInput.value.trim(); ui.page = 1; renderShelf(); }, 150);
  });
  els.sortSel.addEventListener('change', () => { ui.sort = els.sortSel.value; ui.page = 1; renderShelf(); });
  els.loadMoreBtn.addEventListener('click', () => { ui.page++; renderShelf(); });

  // 上传域与阅读器改为按需加载：宿主能力注入（uploadCaps）与 bindReader/onExpire 都挪到
  // 首次 openUpload() / openBook() 时执行 —— 见文件顶部 ensureUpload/ensureReader。
  // init 里只做「不加载模块也能完成」的初始化。
  bindBusy({ bar: els.busyBar, text: els.busyText, mask: els.busyMask });
  presetTags = local.getPresetTags();
  renderPresetChips();
  boot().catch((e) => console.error('boot 异常', e)); // 预设标签的云端刷新挪进 boot 登录校验成功之后（登录前调用必 401，白费一个请求）
}

function onNavBack(id) {
  // 阅读页有自己的一层历史：顶部返回与系统返回走同一条路。
  // 顶部按钮已经 saveProgress（reader.js），这里只消费历史层，真正收尾由 popstate 做。
  if (readerBackPending) return;
  if (typeof history !== 'undefined' && history.state && history.state.r2 === 'read') {
    readerBackPending = true;
    try {
      history.back();
      return;
    } catch {
      readerBackPending = false; // 极端环境不能 back：继续走同步收尾，别让返回键失灵
    }
  }
  // 没有历史层（直接打开/旧 WebView）：保持原来的同步返回。
  // 先关掉阅读器再切视图：closeReader 清掉 state.book，让它挂在 document / window 上的
  // visibilitychange 与 pagehide 监听彻底停写。漏掉这一步 → 返回书架后切后台仍会写进度，
  // 且比例读的是已 display:none 的正文区（scrollHeight 与 clientHeight 同为 0），
  // 把云端「末章 + 读完比例」覆盖成「末章 0%」。
  closeReaderIfLoaded();
  showView('shelf');
  // 阅读器在返回前刚把进度落盘（reader.js 的「出口落盘」），同时写了本地镜像。
  // 先把镜像合并进内存书架并重绘：「第 N 章」角标立刻就是新位置，
  // 不必等 /api/books 往返 —— 旧实现这段窗口里显示的是上一次刷新的位置，
  // 用户会觉得「读了半天，进度没动」。随后的 loadShelf() 只做多设备校正。
  syncLocalProg(id);
  loadShelf().catch(() => {});
}

/** 系统返回键 / 侧滑返回：先关浮层（返回一次只关一层），再退出阅读页。
 *  浮层消费掉的那层历史要补回来，否则用户关掉目录后就回不到「阅读中」这一层了。 */
function onPopState() {
  if (els.readRoot.classList.contains('hidden')) {
    readerBackPending = false;
    // 用户退出阅读器后又用浏览器的「前进」回到阅读页历史项，或开书还在 meta/进度
    // 请求中就被系统返回：视图仍是书架，必须作废在途 openBook 并清掉这条历史，
    // 否则它晚到会把阅读页重新揭出来，且没有历史层可回。
    closeReaderIfLoaded();
    return;
  }
  if (readerMod && readerMod.closeTopLayer && readerMod.closeTopLayer()) {
    pushReaderHistory();
    readerBackPending = false;
    return;
  }
  // 顶部返回已经保存过；系统返回没经过 reader 的出口，先补一次落盘。
  const id = readerBackPending
    ? (readerMod && readerMod.getCurrentBookId ? readerMod.getCurrentBookId() : '')
    : (readerMod && readerMod.saveProgressNow ? readerMod.saveProgressNow() : '');
  readerBackPending = false;
  onNavBack(id);
}

/** 用本设备的进度镜像合并书架条目（只取更新的一方，判据见 store.mergeProg）。
 *  书架任何一次「从服务端拿数据」都要过这一步：index 的 prog 是「换章/读完翻转」时才写的
 *  镜像，章内滚动不写 → 刚读完的书在服务端还停在旧章旧比例，直接覆盖会让书架状态倒退。 */
function withLocalProg(b) {
  return mergeProg(b, local.getProg(b.id));
}

/** 落地服务端回吐的索引摘要（2026-12-03）。
 *  合并后**必须再过一次 withLocalProg**：index 里的 prog 是「换章/读完」时才写的镜像，
 *  章内滚动不实时回写，直接用它覆盖本地进度会让刚读到一半的书在书架上退回去
 *  （与 loadShelf 的 withLocalProg 同一条不变式，漏了就是「返回书架后进度倒退」）。 */
function applyServerBook(id, entry) {
  if (!mergeLocalBook(books, id, entry)) return false;
  const i = books.findIndex((x) => x && x.id === id);
  books[i] = withLocalProg(books[i]);
  return true;
}

/** 把本地进度镜像合并进内存书架（只前进、不回退），并立即重绘。
 *  服务端镜像（b.prog）可能比本地旧：index 的进度写放大被刻意压过，章内滚动不实时回写。 */
function syncLocalProg(id) {
  if (!id) return;
  const i = books.findIndex((x) => x && x.id === id);
  if (i < 0) return;
  const merged = withLocalProg(books[i]);
  if (merged === books[i]) return; // 服务端更新：别用本地覆盖
  books[i] = merged;
  local.setShelfCache(books);
  renderShelf();
}

async function boot() {
  // 打开提速：有本地快照 → 先渲染书架（老用户秒开），网络校验登录态后按需切换
  // 快照同样要合并本地镜像：上次写快照之后又读过的书，快照里的 prog 是旧的，
  // 而 localStorage 的进度镜像已经是新的（读完那一刻就该灰、该前排）。
  const snap = local.getShelfCache();
  if (snap) {
    books = snap.books.map(withLocalProg);
    tagCache = null;
    try {
      showView('shelf');
      renderShelf();
    } catch {
      // 快照渲染失败（损坏/旧版形状漏网）：弃快照回到空架，不挡后面的网络校验与 loadShelf
      books = [];
    }
  }
  // #145 R10：世代快照必须取在 await **之前**。下面 loadShelf(data) 的 seq = ++shelfSeq 分配在
  // 「响应到达之后」→ 若这段往返窗口里发生了 finishLogout（shelfSeq++）或新会话登录（doLogin →
  // loadShelf → ++），响应回来时 ++ 出来的 seq 恰好追平当前世代、校验必然通过：前任会话的完整
  // 书架会被写回 local.setShelfCache（**紧接着 finishLogout 的 clearAll 之后**）并 renderShelf，
  // 共享设备上「打开页面秒显前任书架」的隐私缺口被重新打开，而且 showView('shelf') 还会把登录页
  // 顶掉、直接展示前任的书。catch 分支同理会把刚登录成功的新会话一脚踢回登录页。
  // 取快照 = 让「窗口内推进过任何一代」都能被下面两处判据发现。注意必须声明在 try **之外**：
  // const 在 try 块里的话 catch 看不到它。
  const seq0 = shelfSeq;
  try {
    const data = await api.books(); // 一次拉取，鉴权预检 + 首屏数据共用
    // #145 R10：往返窗口内世代已推进（登出清痕迹 / 另一路 loadShelf / 新会话登录）→ 手上这份数据
    // 属于前任会话，一律丢弃：既不写快照也不抢视图（否则登录页会被书架顶掉）。
    if (seq0 !== shelfSeq) return;
    // ⚠️ 视图守卫（2026-10-15 用户实测两 BUG 同根）：books() 在飞期间用户可能已点书卡
    // 进入阅读页（有本地快照时书架秒开，窗口很大）——此处无条件 showView('shelf') 会：
    // ① 把人从阅读页踢回书架（「有时自动跳回首页」）；
    // ② 更糟的交错：openBook 尾部裸 remove readRoot 的 hidden（不走 showView）会把阅读页
    //    重新揭开，而 shelf 的 hidden 已被本行摘掉 → 两视图同屏（.view 是 height:100% 流式
    //    布局，纵向堆叠），书架卡片数字「浮现」在阅读页上；首访无缓存时 books() 慢，最易中招。
    // 故：用户已进入 read/upload/trash 视图时只更新数据、不抢视图。401 分支不受影响（该踢照踢）。
    const inOtherView = !els.readRoot.classList.contains('hidden')
      || !els.upload.classList.contains('hidden')
      || !els.trash.classList.contains('hidden');
    if (!inOtherView) showView('shelf');
    await loadShelf(data);
    refreshPresetTags(); // 已确认登录 → 云端标签覆盖本地快照（打新标签/治理后 chips 跟进）
    // 已登录、书架已出图：空闲时预热上传域（见 warmUpload 注释）。
    // 放在登录校验成功之后而不是 init 里 —— 登录页拉那 ≈76 KB 纯属浪费流量。
    onIdle(warmUpload, 4000);
    // 阅读器再晚一点（7s）：书架数据与上传域都就位后才抢带宽；它只预取，不揭阅读页。
    onIdle(warmReader, 7000);
  } catch (e) {
    // #145 R10：窗口内世代已推进 → 本次失败不再收敛。推进来自「新会话刚登录成功」时，这里再走
    // 一遍 finishLogout 会把人踢回登录页（doLogin 已 showView('shelf') 并正在 loadShelf）；来自
    // finishLogout 时本来就已经登出并清了痕迹，重复一遍纯属多余。
    if (seq0 !== shelfSeq) return;
    // 走 finishLogout（而非裸 showView）：上面已把 snap 写进 books 并 renderShelf()，
    // 裸切视图会把上个会话的完整书架 + localStorage 快照留在登录页之后，登录成功瞬间
    // 还会闪一下上次的书架（2026-10-06 审计 P3，与 L18「登出清痕迹」同一出口）。
    if (e instanceof ApiError && e.status === 401) await finishLogout();
    else if (snap) {
      // 网络失败但有快照 → 留在快照书架（可离线浏览，操作时会再报网络错误）
      toast('网络异常，当前显示本地缓存的书架', 2600);
    } else {
      showView('login');
      els.loginErr.textContent = '连接服务器失败';
    }
  }
}

function showView(name) {
  viewSeq++; // 任何一次视图切换都推进令牌（含 openBook 内部那次）
  ['login', 'shelf', 'upload', 'trash'].forEach((v) => els[v].classList.add('hidden'));
  els.readRoot.classList.add('hidden');
  els.sheet.classList.add('hidden');
  if (name === 'read') els.readRoot.classList.remove('hidden');
  else els[name].classList.remove('hidden');
  if (name === 'shelf') scheduleTitleFit();
}

/* ---------- 登录 ---------- */
async function doLogin(e) {
  e.preventDefault();
  els.loginErr.textContent = '';
  const pwd = els.loginPwd.value.trim();
  if (!pwd) return;
  els.loginBtn.disabled = true;
  try {
    await api.login(pwd);
  } catch (err) {
    els.loginErr.textContent = err.message || '登录失败';
    els.loginBtn.disabled = false;
    return;
  }
  els.loginPwd.value = '';
  showView('shelf');
  // L13：登录已成功——此后的失败属「书架加载」，不能再写进已隐藏的登录页
  //（用户看到的是纯白书架，分不清「没有书」还是「没拉到」）。
  await loadShelf().catch((err) => {
    if (books && books.length) toast('书架刷新失败：' + (err.message || err), 3000); // 已有快照：不打断
    else renderShelfError(err);
  });
  els.loginBtn.disabled = false;
}

/** 书架加载失败的错误态（L13）：给可见说明与重试入口，别让用户对着纯白猜。 */
function renderShelfError(err) {
  const grid = els.grid;
  grid.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'empty-state';
  const strong = document.createElement('strong');
  strong.textContent = '书架加载失败';
  const p = document.createElement('p');
  p.textContent = String((err && err.message) || err || '网络异常') + '。你的书都还在，点下面重试即可。';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '重试';
  // 重试也可能撞 401：会话已死时必须收敛，否则停在「书架加载失败：unauthorized」死循环
  btn.addEventListener('click', () => loadShelf().catch((e2) => (handleAuth(e2) ? null : renderShelfError(e2))));
  box.append(strong, p, btn);
  grid.appendChild(box);
  els.filterNote.textContent = '';
}

async function logout() {
  try {
    await api.logout();
  } catch (e) {
    // 复查 P2-2：会话**本就无效**（cookie 过期/服务端换了密钥）时，服务端鉴权检查在 logout
    // 路由之前（router.js 的 verifyCookie 先行），返回 401 且不带 Set-Cookie → 重试永远 401，
    // 卡在旧数据书架上只能手动刷新。这种「已经登不进去」的 401 视同登出成功；
    // 其余错误才留守重试（M6 语义不变）。
    if (e instanceof ApiError && e.status === 401) return finishLogout();
    // M6：清 cookie 只能靠这次请求成功（Set-Cookie 由服务端下发、HttpOnly）。
    // 失败必须让用户看见并留在原视图，否则「看着已登出、刷新又回到书架」，共享设备上是真实风险。
    toast('退出登录失败，请重试：' + (e.message || e), 3000);
    return;
  }
  await finishLogout();
}

/** L18 登出清痕迹 + 复查 P2-1：持久层（离线正文/书架快照/进度镜像）与**内存态**都要清。
 *  只清持久层的漏洞：换人登录后 loadShelf 往返窗口内会先看到前任的完整书卡；加载失败时
 *  books.length>0 走「已有快照」分支（doLogin），**永久停留**在前任书架、错误态永不触发。
 *  selected（批量栏计数）/ presetTags（上传页预设 chips）同理是跨会话残留。 */
async function finishLogout() {
  // #145 P2-5：推进 shelfSeq 作废在途 loadShelf。登出前若有一次 loadShelf 在飞，它的 200
  // 响应会在 finishLogout 之后到达 → 世代校验（seq !== shelfSeq）形同虚设 → 把**前任**的
  // 完整书架写回 local.setShelfCache 并 renderShelf。而 boot 是「有快照先渲染书架」→
  // 共享设备上任何人打开页面秒显前任书架（L18 登出清痕迹的缺口，offline.js 把同类残留
  // 定为隐私缺口）。与 loadShelf 自己的 seq 判据同一机制：这里主动推进世代丢弃旧响应。
  shelfSeq++;
  // 上传域整体收尾（2026-12-03 审计）：清会话 + 终止 Worker + 释放检测缓存。
  // ⚠️ 必须排在下面 `await offline.clearAll()` **之前**（2026-12-03 上线前审计）：那个 await
  // 是三次 IndexedDB 事务，窗口内会话还活着 —— 在途的 runPreview 迟到结果仍会通过
  // `upSession.current() === sess` 判据写回 sess.preview，并把上一会话的章节渲染进上传页。
  // 取消闩锁一拉，判据立刻失配，批量循环也当场停手。
  // 只在「上传域确实加载过」时才清：没加载过就没有 Worker/缓存，也免得为一次登出白拉 cleaner.js
  //（它长期持有上一本书的 bytes 与解码全文，50MB 原件 ≈ 50MB + 100MB 级字符串）。
  if (upMod && upMod.disposeUpload) upMod.disposeUpload();
  await offline.clearAll().catch(() => {});
  local.clearAll();
  batchMode = false;
  selected.clear();
  els.batchBar.classList.add('hidden');
  books = [];
  tagCache = null;
  colorCache.clear(); // 键是完整书名：共享设备上登出后仍驻留内存（2026-12-03 审计）
  // 筛选/搜索态一并重置：只清持久层的话，重登后书架仍按上一会话的筛选渲染 ——
  // 星标筛选残留会让新书架显示「没有匹配的书」，用户误以为书丢了（2026-10-01 审计实锤）
  ui = { sort: 'recent', q: '', tag: '', author: '', finished: '', readState: '', star: false, page: 1, tagsMore: false, authorsMore: false };
  els.searchInput.value = '';
  // 排序下拉框是**静态 DOM**，不在任何会被重建的容器里 —— 不同步复位的话，ui.sort 已回
  // 'recent' 而下拉框仍显示「字数」，此后任何筛选操作都按 recent 排、与显示永久矛盾
  // 且用户无从察觉（2026-10-06 审计 P2）。
  if (els.sortSel) els.sortSel.value = 'recent';
  presetSeq++; // P2-10：作废在途的 GET /api/tags（否则前任的标签会写回快照并画进上传页）
  presetTags = []; presetTagsAt = 0; presetTagsInflight = null;
  els.grid.innerHTML = '';
  // #146 P2-5：书架里**不随 grid 重建**的动态容器也要清 —— 书库规模（「共 N 本 · X 万字」）、
  // 筛选结果条数、回收站列表（书名 + 时间）。
  // doLogin 是「先 showView('shelf') 再 await loadShelf」：不清就会在登录后的整个往返窗口里把
  // 前任的书库规模摆给新登录者看（共享设备上的隐私残留），加载失败时更是长期停留
  //（这正是 L18「登出清痕迹」的缺口，offline.js 把同类残留直接定为隐私问题）。
  els.shelfCount.textContent = '';
  els.filterNote.textContent = '';
  els.trashList.innerHTML = '';
  els.trashCount.textContent = '';
  // ⚠️ 必须关弹层再切视图（2026-10-06 审计 P1-6）：showView 只切 5 个视图容器，**不碰
  // modalMask / busyMask**。会话过期走 handleAuth → finishLogout 时，若当时正开着弹层
  // （如诊断面板点「重新扫描」→ 401），遮罩（position:fixed; inset:0; z-index:70）会留在
  // 登录页之上：登录框点不到、界面无提示，被遮住的还是含书名 / R2 对象 key 完整路径 /
  // 字节数 / 章节数的诊断内容（共享设备上的隐私残留）。closeModal 自带 modalSeq++，
  // 顺带作废在途弹层内容。一处修复覆盖全部 401 路径。
  // #144 P3：阅读器也要一并收敛 —— closeReader 清 state.book、停 visibilitychange 写进度、
  // 收起抽屉/面板/书名。会话过期时若正在阅读页，漏掉这步会让阅读器状态跨会话残留
  //（重登后抽屉/悬浮层里还是上一会话的书与章节）。
  closeReaderIfLoaded();
  // 阅读偏好是**模块级内存态**（模块加载时从 localStorage 求值一次），`local.clearAll()` 只删
  // 持久层删不到它 —— 下一任用户打开书直接看到上一会话的字号/主题，且一动控件 savePref()
  // 又把旧偏好写回 localStorage，清理被完整绕过。只在登出复位，别挪回 closeReaderIfLoaded。
  if (readerMod && readerMod.resetPref) readerMod.resetPref();
  closeModal();
  busyDone();
  showView('login');
}

/** 会话过期（401）的统一出口：清本地痕迹 + 回登录页并写明原因。
 *  散落的 401 若不收敛，用户看到的会是「N 本失败（可能是半成品书）」这类与鉴权无关的文案，
 *  点多少次都不可能成功——会话已死，重试永远不会通过。 */
let expiring = false; // 401 收敛幂等（2026-12-03 审计）
function expireSession() {
  // reader 的 sessionExpired() 自己幂等，但它转调 onExpire→本函数，而 renderChapter 的 401
  // 异常会继续冒泡到 openRead 的 catch 再经 handleAuth 调一次 —— 两次并发 finishLogout
  // （两次 shelfSeq++、两次 offline.clearAll/IndexedDB 事务）。幂等放在这个最内层出口。
  if (expiring) return;
  expiring = true;
  els.loginErr.textContent = '会话已过期，请重新登录';
  finishLogout().catch(() => {}).finally(() => {
    expiring = false; // 回到登录页后复位，下次会话过期仍能收敛
  });
}

/** 401 判定 + 收敛；返回 true 表示已处理（调用方据此不再把失败报成业务问题） */
function handleAuth(e) {
  if (!(e instanceof ApiError && e.status === 401)) return false;
  expireSession();
  return true;
}

/* ---------- 书架 ---------- */
// 8 色伪封面：白字压色块，20px 粗体（大字门槛 3.0）。
// 2026-12-06：从高饱和糖果色收到低饱和书脊色，和整体黑白/纸张气质一致；
// 8 档色相仍够区分同书同色，全部颜色对白字 ≥ 4.4（.ui-tests/contrast-calc.mjs 可复算）。
const PALETTE = ['#a9604c', '#8f5570', '#6b648c', '#4c7185', '#4f7a6d', '#5f7c4c', '#8f7432', '#7c6b56'];
const colorCache = new Map(); // 按书名缓存封面色，避免上千本书重复哈希
function colorOf(title) {
  const hit = colorCache.get(title);
  if (hit) return hit;
  let h = 0;
  for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) >>> 0;
  const c = PALETTE[h % PALETTE.length];
  colorCache.set(title, c);
  return c;
}

/** 校正可能失效的筛选项（loadShelf 与「PATCH 后就地合并」两条路径共用）。
 *  书被删光 / 标签被改名 / 作者在「编辑信息」里被改名后，残留的 ui.tag / ui.author 会让书架
 *  永远筛出 0 本，而用户找不到是谁在筛（筛选行里那个 chip 已经不在列表里了）。
 *  2026-12-03：原本内联在 loadShelf 里，PATCH 改成回吐摘要后就地更新、不再重拉整份书架，
 *  这条校正必须跟着搬出来共用，否则「改完标签 → 标签云里点旧标签 → 永远 0 本」。 */
function reconcileFilters() {
  if (ui.tag && !books.some((b) => (b.tags || []).includes(ui.tag))) ui.tag = '';
  if (ui.author && !books.some((b) => (b.author || '').trim() === ui.author)) ui.author = '';
}

let shelfSeq = 0; // 并发去重：只应用最后一次 loadShelf 的结果，过期响应直接丢弃
async function loadShelf(data) {
  const seq = ++shelfSeq;
  if (!data) {
    // 打开提速：先用本地快照渲染上次的书架（打开即有内容），网络刷新后覆盖。
    // ⚠️ 只在**内存里还没有书架**时用快照（2026-11-03 全站审计）：快照是「上一次刷新成功时」
    // 写的，它永远不比内存里的 books 新。而所有写操作（星标/置顶/删除/标记读完/批量/编辑章节）
    // 之后都会调 loadShelf() —— 旧实现无条件用快照覆盖 books 并重绘，于是每次写操作都先把
    // 界面倒回「写之前」的样子，等网络回来再改回来：删除的书卡闪现、已读完角标先消失、
    // 书架排序位置后退……这类「点了又变回去」全部来自这一行。内存里已有数据时直接跳过，
    // 老代码里给星标单独打的补丁（safePatch 里同步写快照）也就不再是唯一防线。
    const snap = books.length ? null : local.getShelfCache();
    if (snap) {
      books = snap.books.map(withLocalProg);
      tagCache = null;
      renderShelf();
    }
    data = await api.books();
  }
  if (Number(data.trashDays) > 0) trashDays = Number(data.trashDays);
  applyTrashDaysText();
  // 等待期间又发起了新的 loadShelf（连点品牌/操作后立即刷新等）：本次响应已过期，
  // 丢弃——否则旧数据会把刚 PATCH 的星标/置顶「点了又没了」，刷新才恢复
  if (seq !== shelfSeq) return;
  // 2026-12-03 复查 P2：不把「缺 books 的 200」当成空库——否则任何坏响应都会清空界面
  // 并覆盖本地快照（旧实现的 (data.books || []) 正是这条放大路径）。抛出后由调用方
  // 保留旧书架 / 进错误态。
  if (!Array.isArray(data.books)) throw new ApiError(500, '书架数据异常，请刷新重试');
  // 合并本地进度镜像再入库：服务端 index 的 prog 只在换章/读完翻转时写，章内滚动不写。
  // 不合并的话，onNavBack 里刚用 syncLocalProg 刷出来的「已读完」会被这次响应整个盖回去。
  books = data.books.map(withLocalProg);
  tagCache = null; // books 已更新 → 标签计数缓存失效，下次 renderShelf 重算
  local.setShelfCache(books);
  reconcileFilters();
  // L5：页码不做无条件重置——翻到第 3 页点个星标也会触发 loadShelf，重置会把用户拽回第 1 页。
  // 只做越界收敛（renderGrid 按当前列表长度夹住）；筛选**条件**变化时才回第 1 页（各入口已设）。
  renderShelf();
}

/** 搜索命中的字段集：书名 / 作者 / 标签。
 *  备注不进书架索引（见 openEditModal 的说明），所以这里也不能把 b.note 算进去：
 *  本地会话可能靠乐观值搜到刚改过的那本书，刷新/换设备后却搜不到，语义不一致。
 *  用 \u0001 拼接而不是空格：空格拼接会让「名 作者」这类查询跨字段命中（书名尾部 + 作者头部）。 */
function matchTerms(b, terms) {
  const hay = [b.title || '', b.author || '', ...(b.tags || [])].join('\u0001').toLowerCase();
  return terms.every((t) => hay.includes(t));
}

function filteredBooks() {
  let list = books;
  if (ui.q) {
    // #147 A：① 作者与备注本来就存在服务端（「编辑信息」弹窗能改），旧实现只匹配书名/标签 ——
    // 数据存着却搜不到，卡片上也根本不显示作者，等于作者字段只写不读。
    // ② 多词必须**分词后 AND**：旧实现把整个输入当一串 includes，「诡秘 之主」永远 0 本，
    // 而用户的输入习惯恰恰是带空格的关键词。
    const terms = ui.q.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length) list = list.filter((b) => matchTerms(b, terms));
  }
  if (ui.tag) list = list.filter((b) => (b.tags || []).includes(ui.tag));
  // 作者筛选（2026-12-03）：精确匹配而非 includes —— 作者是「人」，不是关键词，
  // 「李四」不该命中「李四光」。搜索框那条走的是模糊匹配，两者语义不同，各司其职。
  if (ui.author) list = list.filter((b) => (b.author || '').trim() === ui.author);
  if (ui.finished === 'done') list = list.filter((b) => b.finished);
  if (ui.finished === 'ongoing') list = list.filter((b) => !b.finished);
  if (ui.readState) list = list.filter((b) => readState(b) === ui.readState);
  if (ui.star) list = list.filter((b) => !!b.star);
  return list;
}

/** 从某本书直达「该作者的全部作品」（卡片操作单，2026-12-03）。
 *  ★ 必须清掉其余筛选维度：留着标签/关键词时交集常常只剩 1 本甚至 0 本，用户会以为
 *  「这个作者只有这一本」——而他要的恰恰是「还有哪些同类作品」。
 *  筛选状态写在顶部作者行里，所以顺手滚回顶部，否则用户看不到自己在筛谁。 */
function filterByAuthor(author) {
  const a = (author || '').trim();
  if (!a) return;
  ui.q = '';
  ui.tag = '';
  ui.finished = '';
  ui.readState = '';
  ui.star = false;
  ui.author = a;
  ui.page = 1;
  ui.tagsMore = false;
  if (els.searchInput) els.searchInput.value = '';
  renderShelf();
  if (typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, 0);
}

/** 默认「最近」排序键：最后阅读时间 ∨ 创建时间 —— 没读过的书退回按新书排，避免全 0 退化成上传顺序 */
const recentKey = (x) => Math.max((x.prog && x.prog.updatedAt) || 0, x.createdAt || 0);

function sortedBooks(list) {
  const sorters = {
    recent: (a, b) => recentKey(b) - recentKey(a),
    updated: (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
    created: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    words: (a, b) => (b.wordCount || 0) - (a.wordCount || 0),
    title: (a, b) => (a.title || '').localeCompare(b.title || '', 'zh'),
  };
  const s = sorters[ui.sort] || sorters.updated;
  const pinned = list.filter((b) => b.pinned).sort(s);
  const rest = list.filter((b) => !b.pinned).sort(s);
  return pinned.concat(rest);
}

/** 批量选择集对账（L4）：筛选条件变化后，已不在当前范围内的书必须从选择集移除。
 *  否则用户换了关键词/标签再点「删除」，会连带删掉那些已经看不见的书——看不见却删得掉，
 *  是批量治理里最危险的一类误操作。翻页不算筛选（同页内的书仍在 filteredBooks() 里，保持选中）。 */
let pruneToastAt = 0; // P3-17：剪选提示的节流时间戳
function pruneSelected() {
  if (!batchMode || !selected.size) return;
  // 剪选逻辑下沉到 store.pruneSelection（2026-12-03 审计）：这里是「会不会误删看不见的书」
  // 的唯一防线，内联实现无法被单测执行；纯函数化后由 test/audit-2026-12-03 真正跑起来。
  const live = new Set(filteredBooks().map((b) => b.id));
  const n = pruneSelection(selected, live);
  if (!n) return;
  syncBatchBar();
  // 节流（P3-17）：搜索框 150ms 防抖就 prune 一次，逐次弹 2.2s toast 会让 #toast（role="status"）
  // 连续播报同一句话，读屏用户听不清、视觉上提示条也一直亮着。3 秒内只提示一次。
  const now = Date.now();
  if (now - pruneToastAt < 3000) return;
  pruneToastAt = now;
  toast(`筛选变化：已取消 ${n} 本不在当前范围内的选择`, 2200);
}

function renderShelf() {
  pruneSelected(); // L4：选择集随筛选对账（详见该函数注释）
  els.shelfCount.textContent = books.length ? `共 ${books.length} 本 · ${fmtWords(books.reduce((s, b) => s + (b.wordCount || 0), 0))}` : '';

  const list = sortedBooks(filteredBooks());
  els.filterNote.textContent = ui.q || ui.tag || ui.author || ui.finished || ui.readState || ui.star ? `筛选出 ${list.length} 本` : '';
  renderReadFilter();
  renderSpecialFilter();
  renderAuthorCloud();
  renderTagCloud();
  renderGrid(list);
}

function renderGrid(list) {
  const grid = els.grid;
  // L5：页码越界收敛——筛选/删除让总页数变少时回退到最后有效页，而不是被无条件重置到第 1 页
  if (ui.page > Math.max(1, Math.ceil(list.length / PAGE))) ui.page = Math.max(1, Math.ceil(list.length / PAGE));
  grid.innerHTML = '';
  // P3-16：网格一重建，操作单的锚点（卡片里的 ⋯ 或整张卡）就被摘掉了 —— 操作单会停在旧坐标上
  // 继续挂着，看上去像「点开了一个不属于任何书的菜单」。锚点失联就顺手关掉，不让它悬空。
  if (sheetAnchor && !sheetAnchor.isConnected) closeSheet();
  const shown = list.slice(0, ui.page * PAGE);
  for (const b of shown) grid.appendChild(makeCard(b));
  const hasMore = shown.length < list.length;
  els.loadMoreBtn.classList.toggle('hidden', !hasMore);
  if (!list.length) {
    if (!books.length) {
      // 整个书库为空 → 居中引导卡（不会因网格窄格断行）
      const box = document.createElement('div');
      box.className = 'empty-state';
      const logo = document.createElement('div');
      logo.className = 'es-logo';
      logo.textContent = '书';
      const strong = document.createElement('strong');
      strong.textContent = '书库还是空的';
      const p = document.createElement('p');
      p.textContent = '上传你的第一本 txt 小说，自动分章、清洗排版，之后在电脑和手机上都能随时接着读。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '＋ 上传第一本书';
      btn.addEventListener('click', () => openUploadLazy(btn));
      box.append(logo, strong, p, btn);
      grid.appendChild(box);
    } else {
      // 筛选结果为空：不要只留一句「没有匹配的书」把人晾在死路上。
      // 书还在，只是六个筛选维度叠加后没有交集；给一个明确的清除入口。
      const box = document.createElement('div');
      box.className = 'empty-state empty-filter';
      const strong = document.createElement('strong');
      strong.textContent = '没有匹配的书';
      const p = document.createElement('p');
      p.textContent = '试试清除筛选，或者换个关键词。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '清除全部筛选';
      btn.addEventListener('click', resetFilters);
      box.append(strong, p, btn);
      grid.appendChild(box);
    }
  }
  scheduleTitleFit();
}

/* 书名两行判定：CSS 的 line-clamp 只能截断，无法知道实际折了几行。
 * 先按默认字号量一次，再把「占了两行」的书名降一档字号（见 .two-line）。
 * 同一帧顺带给统计行做章数省略兜底（章数被压到画不出省略号时整段隐藏）。
 * 用 rAF 合并同帧内的重绘与 resize；移动端直接移除标记，不改变原来的单行列表。 */
let titleFitFrame = 0;
function scheduleTitleFit() {
  if (typeof window === 'undefined') return;
  if (typeof window.requestAnimationFrame !== 'function') {
    fitCardTitles();
    return;
  }
  if (titleFitFrame) window.cancelAnimationFrame(titleFitFrame);
  titleFitFrame = window.requestAnimationFrame(() => {
    titleFitFrame = 0;
    fitCardTitles();
  });
}

function fitCardTitles() {
  const grid = els.grid;
  if (!grid || typeof window === 'undefined') return;
  const desktop =
    typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 900px)').matches;
  // 手机列表不做折行测量（只显示一行、由 ellipsis 截断）：只摘掉桌面遗留的降档钩子。
  // 旧实现仍然遍历每张卡做一次 classList.remove 再 continue，纯属 N 次无效写。
  if (!desktop) {
    for (const em of grid.querySelectorAll('.card-info em.two-line')) em.classList.remove('two-line');
    for (const stats of grid.querySelectorAll('.card-stats.stats-omit-chapters')) stats.classList.remove('stats-omit-chapters');
    return;
  }
  const titles = grid.querySelectorAll('.card-info em');
  for (const em of titles) {
    // 必须先按默认字号量：保留 .two-line 会把字号降档，折行数可能因此变化。
    em.classList.remove('two-line');
    const text = em.querySelector('.card-title-text');
    if (!text) continue;
    const cs = getComputedStyle(text);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
    const h = text.getBoundingClientRect().height;
    if (lh > 0 && h > lh * 1.5) em.classList.add('two-line');
  }
  // 章数被压到只剩几个像素时，text-overflow 画不出省略号，会显示成「1 123.4 万」
  // 这种看起来像字数被改错的假数字。此时干脆连章数和分隔符一起省略，只留字数；
  // 完整值仍在 .card-stats 的 title 里。只在桌面卡执行，手机列表保持原样。
  const statList = grid.querySelectorAll('.card-stats');
  for (const stats of statList) {
    stats.classList.remove('stats-omit-chapters');
    const chapters = stats.querySelector('.card-stats-chapters');
    if (!chapters) continue;
    if (chapters.clientWidth > 0 && chapters.clientWidth < 16 && chapters.scrollWidth > chapters.clientWidth + 1) {
      stats.classList.add('stats-omit-chapters');
    }
  }
}

/* 标签云默认显示条数：桌面版心 1180px 有足够横向空间，默认给 12 个；
   手机只给 5 个（再多会把首屏挤没），其余收进「更多 N ▾」。
   两档都用同一条 900px 断点，与 CSS 的桌面/手机分界保持一致；断点变化时由
   bindFilterBreakpoint 只重画作者/标签两行，不重拉书架。 */
const TAG_CLOUD_MAX = 5;
const TAG_CLOUD_MAX_DESKTOP = 12;

let tagCache = null; // 标签计数缓存：books 变化（loadShelf）时才重算，筛选/翻页不重复 O(n) 扫描
function tagCounts() {
  if (tagCache) return tagCache;
  const m = new Map();
  for (const b of books) {
    for (const t of new Set(b.tags || [])) m.set(t, (m.get(t) || 0) + 1);
  }
  tagCache = Array.from(m.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'));
  return tagCache;
}

/** 阅读状态计数：给筛选 chips 用（一眼看出还剩多少没看） */
function readCounts() {
  const c = { unread: 0, reading: 0, done: 0, star: 0 };
  for (const b of books) {
    c[readState(b)]++;
    if (b.star) c.star++;
  }
  return c;
}

/** 清除全部筛选（状态行「全部」与筛选空态共用）。
 *  搜索、标签、作者、作品状态、阅读状态、星标六个维度一并归零，展开态也收起。 */
function resetFilters() {
  ui.readState = '';
  ui.tag = '';
  ui.author = '';
  ui.finished = '';
  ui.star = false;
  ui.q = '';
  ui.tagsMore = false;
  ui.authorsMore = false;
  els.searchInput.value = '';
  ui.page = 1;
  renderShelf();
}

/** 阅读状态筛选行：全部 / 未读 N / 在读 N / 已读完 N。
 * 「全部」是本页的总重置入口——它同时清掉 q / tag / author / finished / readState / star 六个维度
 * （标签云行里原来的「全部」已挪走，避免两处同名按钮语义打架）；
 * 其余三个是单选，再点同一个即取消筛选。计数让「书多了还剩哪些没看」一眼可见。 */
function renderReadFilter() {
  const box = els.readFilter;
  if (!box) return;
  box.innerHTML = '';
  const c = readCounts();
  const mk = (label, on, act) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = label;
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.addEventListener('click', act);
    return b;
  };
  const all = mk('全部', !ui.readState && !ui.tag && !ui.author && !ui.finished && !ui.star && !ui.q, resetFilters);
  // 「全部」不只是阅读状态：补上完整语义，避免用户以为它只重置「未读 / 在读 / 已读完」。
  all.title = '清除全部筛选';
  all.setAttribute('aria-label', '清除全部筛选');
  box.appendChild(all);
  const one = (label, val, n) =>
    mk(`${label} ${n}`, ui.readState === val, () => {
      ui.readState = ui.readState === val ? '' : val;
      ui.page = 1;
      renderShelf();
    });
  box.appendChild(one('未读', 'unread', c.unread));
  box.appendChild(one('在读', 'reading', c.reading));
  box.appendChild(one('已读完', 'done', c.done));
}

/** 作者计数（2026-12-03）：给作者筛选行用，按本数降序。
 *  这里不再硬截断到 12：行内默认只画当前视口的窗口（桌面 12 / 手机 5），
 *  其余交给「更多」展开。若仍截到 12，作者超过 12 位时「更多」展开后仍有作者永远看不到。 */
function authorCounts() {
  return countAuthors(books, 0, ui.author);
}

const AUTHOR_CLOUD_MAX = 5;
const AUTHOR_CLOUD_MAX_DESKTOP = 12;

/** 作者筛选行：作者是比标签更上层的分类，独占一行放在阅读状态行与标签云之间。
 *  ★ 只有一个作者时整行不渲染 —— 筛选退化成「永远只有一种结果」，白占一行还挤掉了标签云。
 *  交互与标签一致：单选、再点取消、带本数；「全部」总重置（renderReadFilter）会一并清掉。
 *  手机首屏高度有限：默认只画 AUTHOR_CLOUD_MAX 个；桌面有空间就画 12 个。 */
function renderAuthorCloud() {
  const box = els.authorCloud;
  if (!box) return;
  box.innerHTML = '';
  const list = authorCounts();
  // 只有一个作者且**没在筛**时不渲染（筛了等于没筛，白占一行）。
  // 但正在筛时必须渲染：卡片菜单「只看该作者」在单作者书架上也点得到，行不出现的话
  // 用户既看不到自己在筛谁，也没有取消入口（只剩阅读状态行的「全部」）。
  const hide = list.length < 2 && !ui.author;
  if (els.authorRow) els.authorRow.classList.toggle('hidden', hide);
  if (hide) return;
  const max = (typeof matchMedia === 'function' && matchMedia('(min-width: 900px)').matches)
    ? AUTHOR_CLOUD_MAX_DESKTOP : AUTHOR_CLOUD_MAX;
  let shown = ui.authorsMore ? list.slice() : list.slice(0, max);
  // 选中的作者被折叠窗口挤出时补到队首，否则用户看不到是谁在筛、也点不到取消。
  if (ui.author && !shown.some(([name]) => name === ui.author)) {
    const picked = list.find(([name]) => name === ui.author);
    if (picked) shown = [picked, ...shown];
  }
  for (const [name, n] of shown) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = `${name} ${n}`;
    b.classList.toggle('on', ui.author === name);
    b.title = ui.author === name ? '取消作者筛选' : `只看「${name}」的书`;
    b.setAttribute('aria-pressed', ui.author === name ? 'true' : 'false');
    b.addEventListener('click', () => {
      ui.author = ui.author === name ? '' : name;
      ui.page = 1;
      renderShelf();
    });
    box.appendChild(b);
  }
  const shownSet = new Set(shown.map(([name]) => name));
  const rest = list.filter(([name]) => !shownSet.has(name)).length;
  if (rest > 0 || ui.authorsMore) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'chip tag-more';
    more.textContent = ui.authorsMore ? '收起 ▴' : `更多 ${rest} ▾`;
    more.setAttribute('aria-expanded', ui.authorsMore ? 'true' : 'false');
    more.addEventListener('click', () => {
      ui.authorsMore = !ui.authorsMore;
      renderAuthorCloud();
    });
    box.appendChild(more);
  }
  // 手机端作者行是单行横向滚动；溢出时给 CSS 一个 .cloud-scrollable 钩子画右向提示。
  // rAF 等布局完成再量，避免刚 append 时 scrollWidth 还是旧值；测试环境没有 rAF 就跳过。
  if (typeof requestAnimationFrame === 'function' && els.authorRow) {
    requestAnimationFrame(() => {
      els.authorRow.classList.toggle('cloud-scrollable', box.scrollWidth > box.clientWidth + 1);
    });
  }
}

/** 状态行第二组：★星标 / 完结 / 连载中。
 *  与阅读状态同处「状态」行，不再收进工具行的下拉弹层；
 *  「全部」总重置（renderReadFilter）仍把这三个维度一起清掉。 */
function renderSpecialFilter() {
  const box = els.specialMenu;
  if (!box) return;
  box.innerHTML = '';
  const mk = (label, on) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = label;
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    return b;
  };
  // 星标是独立维度（一本「已读完」的书同样可以打星），不走互斥切换、自己管开关。
  // 计数为 0 也常驻显示——藏起来用户就不知道有这功能，也就永远不会去标星。
  const starBtn = mk(`★ 星标 ${readCounts().star}`, ui.star);
  starBtn.classList.add('star-chip');
  starBtn.title = ui.star ? '取消星标筛选' : '只看星标书';
  starBtn.addEventListener('click', () => {
    ui.star = !ui.star;
    ui.page = 1;
    renderShelf();
  });
  box.appendChild(starBtn);
  const stateBtn = (label, val) => {
    const b = mk(label, ui.finished === val);
    b.title = ui.finished === val ? `取消${label}筛选` : `只看${label}的书`;
    b.addEventListener('click', () => {
      ui.finished = ui.finished === val ? '' : val;
      ui.page = 1;
      renderShelf();
    });
    box.appendChild(b);
  };
  stateBtn('完结', 'done');
  stateBtn('连载中', 'ongoing');
}

/** 标签筛选行：只画标签 chips；星标 / 完结 / 连载中已并入状态行 #specialMenu。
 *  标签为空时整行隐藏（作者行同理），避免只留下一个「标签：」空标题。 */
function renderTagCloud() {
  const cloud = els.tagCloud;
  cloud.innerHTML = '';
  const tags = tagCounts();
  if (els.tagRow) els.tagRow.classList.toggle('hidden', !tags.length);
  if (!tags.length) return;
  const mk = (label, on) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = label;
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    return b;
  };
  // 折叠：默认只画当前视口的窗口（桌面 12 / 手机 5），其余收进「更多 N ▾」。
  // tags 是**全量**排序结果（后端已去重；老数据即使重复也只按每本一次计数），
  // 当前选中的标签即使排在窗口之外也强制画在最前——否则筛选生效了、界面上却
  // 找不到是哪个标签在起作用，用户只会看到「书少了」而找不到原因。
  const max = (typeof matchMedia === 'function' && matchMedia('(min-width: 900px)').matches)
    ? TAG_CLOUD_MAX_DESKTOP : TAG_CLOUD_MAX;
  let shown = ui.tagsMore ? tags.slice() : tags.slice(0, max);
  if (ui.tag && !shown.some(([t]) => t === ui.tag)) {
    const picked = tags.find(([t]) => t === ui.tag);
    if (picked) shown = [picked, ...shown];
  }
  for (const [t, n] of shown) {
    const b = mk(`${t} ${n}`, ui.tag === t);
    b.addEventListener('click', () => {
      ui.tag = ui.tag === t ? '' : t;
      ui.page = 1;
      renderShelf();
    });
    cloud.appendChild(b);
  }
  // 展开器本身不是筛选条件（不参与 .on），用虚线边框与实心 chip 区分（见 style.css）。
  // 只重画标签云、不重跑 renderShelf：展开/收起不该带走已加载的网格。
  const shownSet = new Set(shown.map(([t]) => t));
  const rest = tags.filter(([t]) => !shownSet.has(t)).length;
  if (rest > 0 || ui.tagsMore) {
    const more = mk(ui.tagsMore ? '收起 ▴' : `更多 ${rest} ▾`, false);
    more.classList.add('tag-more');
    more.setAttribute('aria-expanded', ui.tagsMore ? 'true' : 'false');
    more.addEventListener('click', () => {
      ui.tagsMore = !ui.tagsMore;
      renderTagCloud();
    });
    cloud.appendChild(more);
  }
  // 同作者行：手机端单行横向滚动，溢出时给右向提示（桌面端由 CSS 的 ≤899 限定）。
  if (typeof requestAnimationFrame === 'function' && els.tagRow) {
    requestAnimationFrame(() => {
      els.tagRow.classList.toggle('cloud-scrollable', cloud.scrollWidth > cloud.clientWidth + 1);
    });
  }
}

/** 桌面/手机切换时只重画作者与标签两行，不重拉书架：
 *  两档的默认窗口数不同（桌面 12/12，手机 5/5），但底层的 books 数据没变。
 *  用 matchMedia 的 change 而不是 resize：横竖屏来回拖动时只有跨过 900px 才触发。 */
let filterBreakpointBound = false;
function bindFilterBreakpoint() {
  if (filterBreakpointBound || typeof matchMedia !== 'function') return;
  filterBreakpointBound = true;
  const mq = matchMedia('(min-width: 900px)');
  const sync = () => { renderAuthorCloud(); renderTagCloud(); };
  if (typeof mq.addEventListener === 'function') mq.addEventListener('change', sync);
  else if (typeof mq.addListener === 'function') mq.addListener(sync);
}

/* ---------- 上传表单的常用分类点选（方向2） ---------- */
/** 解析逗号分隔的标签输入（全角/半角逗号皆可，去空白去空项）——唯一实现 */
const parseTagInput = (v) =>
  Array.from(new Set(
    String(v == null ? '' : v).split(/[,，]/).map((s) => s.trim()).filter(Boolean)
  )).slice(0, TAG_MAX);
/** 按 input 当前值点亮/熄灭 container 里的标签 chips（on 状态随输入同步——唯一实现） */
function syncChipsOn(container, input) {
  const have = new Set(parseTagInput(input.value));
  for (const c of container.children) c.classList.toggle('on', have.has(c.textContent));
}
/** 按输入框当前值点亮/熄灭预设分类 chips */
function syncPresetChips() {
  if (!els.upTagChips) return;
  syncChipsOn(els.upTagChips, els.upTags);
}
/** 生成点选标签 chips（编辑信息 / 批量改标签 / 上传页三处共用）：
 * 点选 toggle 写入 input（逗号分隔），on 状态由 syncOn 回调随输入同步；
 * 空列表整块隐藏；textContent 渲染无注入面。 */
function renderTagPickChips(container, input, syncOn) {
  container.classList.toggle('hidden', !presetTags.length);
  for (const t of presetTags) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = t;
    b.addEventListener('click', () => {
      const have = new Set(parseTagInput(input.value));
      if (have.has(t)) have.delete(t);
      else have.add(t);
      input.value = Array.from(have).join(', ');
      syncOn();
    });
    container.appendChild(b);
  }
}
/** 渲染预设分类 chips：点选即写入标签输入框（与自定义输入共存）；空列表整块隐藏 */
function renderPresetChips() {
  if (!els.upTagChips) return;
  els.upTagChips.innerHTML = '';
  renderTagPickChips(els.upTagChips, els.upTags, syncPresetChips);
  syncPresetChips();
}

/** 云端刷新预设标签：取使用频次 top N，写快照并重渲染；未登录/网络失败静默保留快照。
 * 去重：3 秒内重复调用（boot 后立即进上传页/编辑弹层等）不再发请求；并发调用复用同一 Promise。
 * 传 force=true 可绕过（标签治理等需立即反映结果的场景）。 */
async function refreshPresetTags(force = false) {
  if (!force && presetTagsInflight) return presetTagsInflight;
  if (!force && Date.now() - presetTagsAt < 3000) return;
  presetTagsAt = Date.now();
  // 内存里已有书架 → **本地派生**（2026-12-03）：/api/tags 要全量解析索引（千本 ≈ 11ms CPU，
  // 与刚拉过的书架 GET 完全重复），而这些标签就在 books 每条的 tags 里。
  // ⚠️ 调用方必须在 loadShelf() **之后**调这里，否则派生的是上一版书架（chips 落后一次操作）。
  // 内存里没有书架（首访 / 登出后 / 快照为空）才回落到服务端。
  if (books.length) {
    presetTags = countTags(books, PRESET_SRC).map((t) => t.tag);
    local.setPresetTags(presetTags);
    renderPresetChips();
    presetTagsInflight = null;
    return;
  }
  const gen = presetSeq;
  const task = (async () => {
    try {
      const data = await api.tags();
      if (gen !== presetSeq) return; // 期间登出/换代 → 这份数据属前任会话，丢弃（P2-10）
      presetTags = (data.tags || []).slice(0, PRESET_SRC).map((t) => t.tag);
      local.setPresetTags(presetTags);
      renderPresetChips();
    } catch {
      /* 保留本地快照（可能为空 → 不显示 chips） */
    } finally {
      // 只清理「仍然是自己」的引用：force 刷新会覆盖 presetTagsInflight，
      // 无条件置 null 会把后来者的引用一并抹掉，使并发复用/去重失效
      if (presetTagsInflight === task) presetTagsInflight = null;
    }
  })();
  presetTagsInflight = task;
  return task;
}

/** 阅读状态：'unread' 未读 / 'reading' 在读 / 'done' 已读完。
 * 已读完＝手动标记（b.readDone，来自 PATCH /api/books/:id，已镜像进 index）优先；
 * 否则按「停在末章 && 本章滚动比例 ≥ READ_DONE_RATIO」自动判定。
 * 阈值放宽到 0.9（原 0.96）：手机末章末尾常有留白，原阈值下「读完」几乎点不亮。
 * 注意：书架上的 b.prog 是 index 进度镜像，章内滚动不实时刷新（为消除写放大做的取舍），
 * 所以角标只报章号、不再报百分比——章号是准的（仅换章时变），百分比注定滞后。 */
function readState(b) {
  if (b.readDone === true) return 'done';
  // readDone === false：用户明确标过「未读完」→ 强制不判为读完（用于摘掉自动判定出来的标记）
  if (b.readDone === false) return b.prog && b.prog.updatedAt ? 'reading' : 'unread';
  const p = b.prog;
  if (!p || !p.updatedAt) return 'unread';
  const cc = b.chapterCount || 0;
  if (p.ch <= 0 || cc <= 0) return 'reading';
  // 就地删章后 progress 章号可能略超当前章数（服务端会压回，历史脏数据/竞态窗口仍可能越界）：
  // 展示层 clamp，避免角标出现「读到 5/4 章」这类自相矛盾的数字
  const ch = Math.min(p.ch, cc);
  return ch >= cc && (p.ratio || 0) >= READ_DONE_RATIO ? 'done' : 'reading';
}

function progBadgeText(b) {
  const st = readState(b);
  if (st === 'unread') return '';
  if (st === 'done') return '✓ 已读完';
  const cc = b.chapterCount || 0;
  if (cc <= 0) return '在读';
  const first = Math.min(b.prog.ch || 0, cc);
  // 章号为 0/负（脏数据，或只标了「在读」还没真正翻过章）时不编造「读到 1/N 章」
  if (first <= 0) return '在读';
  // 桌面与手机统一用「1234/1988」：与「章数·字数」同排时，长文案「读到 1234/1988 章」
  // 会多占约 48px，章数/字数一大就被 flex-wrap 挤到下一行。
  // 卡片右上/统计行的上下文已经表明这是阅读进度，不需要「读到」「章」重复解释。
  return `${first}/${cc}`;
}

function makeCard(b) {
  // 卡片本体必须是 div（role=button）而不是 <button>：卡内还要放 ⋯ 按钮，
  // HTML 禁止交互元素嵌套（button>button 非法，部分浏览器/读屏的焦点与点击语义会异常）
  const c = document.createElement('div');
  c.className =
    'card' +
    (b.pinned ? ' pinned' : '') +
    (b.star ? ' has-star' : '') +
    (readState(b) === 'done' ? ' read-done' : '') +
    (batchMode ? ' picking' : '') +
    (selected.has(b.id) ? ' picked' : '');
  const block = document.createElement('span');
  block.className = 'card-block';
  block.style.background = colorOf(b.title);
  block.textContent = Array.from((b.title || '书'))[0];
  const info = document.createElement('span');
  info.className = 'card-info';
  const t = document.createElement('em');
  // 书名单独包一层：外层负责桌面端两行高度的垂直居中，内层负责两行截断。
  // 否则 -webkit-box 的截断显示与 flex 居中不能同时成立，单行书名会贴顶。
  const titleText = document.createElement('span');
  titleText.className = 'card-title-text';
  titleText.textContent = b.title;
  t.appendChild(titleText);
  // 元信息行容器：手机端是「书名 / tags+统计+进度」两行卡片的第二行；
  // 桌面端用 flex 拆成 tags 与「章数字数 + 进度」两行，进度紧接统计文字。
  const metaRow = document.createElement('span');
  metaRow.className = 'card-meta-row';
  const m = document.createElement('small');
  // 桌面三段式最多展示 4 个短标签；手机列表仍只留前 2 个（CSS 隐藏第 3/4 个），
  // 否则手机上标签会把章数字数挤掉。每个标签单独成 span，手机才能按数量裁切。
  const tagList = (b.tags || []).slice(0, 4);
  const hasTags = tagList.length > 0;
  // 「完结」标记从卡面撤掉后，元信息行在桌面最紧只有 143px（882px 视口），余量刚好归零；
  // 故把「3.2 万字」省成「3.2 万」再回收约 11px——「万」本身已表量级，不歧义。
  // 章数上万也压成「1.2 万章」；一万以下仍保留精确章数。
  // 一万以下仍保留「845 字」（纯数字看不懂）。fmtWords 是 store.js 的共享函数，
  // 书架总计 / 上传统计 / 章节编辑器等处照旧，这里只做卡片局部精简。
  // fmtChapters 恒返回非空（0 → 「0 章」），wc 恒非空，两段直接拼接即可。
  const chapters = fmtChapters(b.chapterCount);
  const wc = fmtWords(b.wordCount).replace(/ 万字$/, ' 万');
  const statsText = `${chapters} · ${wc}`;
  // 手机端 tags / stats 仍内联成一行；桌面端由 CSS 拆成两行，标签单行省略、字数恒完整。
  // 分隔符也放在 DOM 里，避免只改 CSS 时手机端丢掉「 · 」。
  if (hasTags) {
    const tagSpan = document.createElement('span');
    tagSpan.className = 'card-tags';
    tagList.forEach((tag, i) => {
      const item = document.createElement('span');
      item.className = 'card-tag';
      // 分隔符放在标签内部：手机隐藏第 3/4 个标签时，分隔符会一起隐藏，不会留下孤立的「·」。
      item.textContent = (i > 0 ? ' · ' : '') + tag;
      tagSpan.appendChild(item);
    });
    m.appendChild(tagSpan);
    const sep = document.createElement('span');
    sep.className = 'card-sep';
    sep.textContent = ' · ';
    m.appendChild(sep);
  }
  const statSpan = document.createElement('span');
  statSpan.className = 'card-stats';
  // 章数单独成 span 并在空间不足时先省略；字数固定不收缩，保证「N 章 · X 万」里的
  // 字数始终可见（原先整串尾部截断，先被吃掉的恰恰是字数）。title 兜住完整值。
  statSpan.title = statsText;
  const chapterSpan = document.createElement('span');
  chapterSpan.className = 'card-stats-chapters';
  chapterSpan.textContent = chapters;
  const statsSep = document.createElement('span');
  statsSep.className = 'card-stats-sep';
  statsSep.textContent = ' · ';
  const wordsSpan = document.createElement('span');
  wordsSpan.className = 'card-stats-words';
  wordsSpan.textContent = wc;
  statSpan.append(chapterSpan, statsSep, wordsSpan);
  // 统计与进度共用一条 nowrap 行：章数/字数再长，也只让统计文字省略，
  // 进度不会被 flex-wrap 推到下一行。手机上这个容器是 display:contents，
  // 统计/进度仍按原布局参与 .card-meta-row，不改变移动端列表。
  const statsLine = document.createElement('span');
  statsLine.className = 'card-stats-line';
  statsLine.appendChild(statSpan);
  if (hasTags) metaRow.appendChild(m);
  metaRow.appendChild(statsLine);
  info.appendChild(t);
  info.appendChild(metaRow);
  // 卡面不再放「完结」标记：它固定占 34px + 4px 间距 = 元信息行宽的 27%，
  // 一出现就把末尾的「3.2 万」挤掉（实测 `完结 · 仙侠 · 12 章 · 3.2 万字` 需 148px > 可用 143px）。
  // 它属于「书本身的属性」而不是我的标记，改成按需查看更合适——筛选行「完结 / 连载中」频道、
  // 编辑弹窗的「已完结」勾选框、批量标记三处都能看能改，服务端 finished 字段不受影响。
  c.appendChild(block);
  c.appendChild(info);
  if (batchMode) {
    const tick = document.createElement('span');
    tick.className = 'pick-tick';
    tick.textContent = selected.has(b.id) ? '✓' : '';
    c.appendChild(tick);
    // 批量模式下点卡片 = 勾选/取消（不进阅读）
    c.addEventListener('click', () => togglePick(b.id, c));
  } else {
    const badge = progBadgeText(b);
    if (badge) {
      const p = document.createElement('span');
      const state = readState(b);
      p.className = 'prog-badge' + (state === 'done' ? ' done' : state === 'reading' ? ' reading' : '');
      p.textContent = badge;
      let badgeTitle = badge;
      if (state === 'done') badgeTitle = '已读完';
      else if (state === 'reading' && badge !== '在读') badgeTitle = '阅读进度 ' + badge;
      p.title = badgeTitle;
      statsLine.appendChild(p);
      // <900 的旧卡用「有没有角标」决定 ★ 落点（有角标就下移一行）；
      // ≥900 的三段式由 CSS 把 ★ 固定到右上角，不参与这条旧规则。
      // 原先是 `.prog-badge + .card-star` 相邻选择器：角标一挪进 .card-meta-row 就失效，
      // 且相邻关系是静默的（插个元素就错位）。改成显式类，谁也不用再数兄弟顺序。
      c.classList.add('has-badge');
    } else {
      // 桌面三段式把「未读」并入章数字数行；手机端该节点默认 display:none，仍保持干净两行。
      const empty = document.createElement('span');
      empty.className = 'prog-empty';
      empty.textContent = '未读';
      statsLine.appendChild(empty);
    }
    // 星标＝金色 ★ 浮层（绝对定位，不进文档流）。原「★ 星标」胶囊与「完结」同行时，
    // 标记行会把卡片撑高 26px（桌面一排高低不齐、手机单卡多占 24px），浮层则完全不影响卡高。
    // 须是 .card 直接子元素：挂在 .card-block 里会被 `.read-done` 的 grayscale 一起灰掉。
    if (b.star) {
      const s = document.createElement('span');
      s.className = 'card-star';
      s.setAttribute('role', 'img');
      s.setAttribute('aria-label', '已加星标');
      s.title = '已加星标';
      s.textContent = '★';
      c.appendChild(s);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'card-more';
    more.textContent = '⋯';
    // P3-19：卡内嵌真按钮是可达性问题（role=button 的子树在部分读屏里不可达），
    // 除了下面的菜单键出口，至少要让这个按钮自己有个名字。
    more.setAttribute('aria-label', '更多操作：' + (b.title || ''));
    more.setAttribute('aria-haspopup', 'dialog');
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      // 传触发按钮本身：桌面端操作单要贴着它展开（右上角 ⋯ 就在右上角弹，卡片 ⋯ 就在卡片旁弹）
      openSheet(b, e.currentTarget);
    });
    c.appendChild(more);
    c.addEventListener('click', () => openRead(b.id, c));
    // 预热阅读器（见 warmReader）：意图出现就预取 53 KB，别等点了才现拉。
    // 每次重绘都会新建卡片节点，所以不需要 once；ensureReader 内部 Promise 去重。
    c.addEventListener('pointerenter', warmReader, { passive: true });
    c.addEventListener('focus', warmReader);
  }
  // div 卡片的键盘可达性（原 <button> 自带，改 div 后补上）：Enter/Space 触发与点击一致。
  // 只在本体聚焦时响应（e.target !== c 的按键属于卡内 ⋯ 按钮，由它自己处理）。
  c.setAttribute('role', 'button');
  c.tabIndex = 0;
  c.addEventListener('keydown', (e) => {
    // P3-19：卡片是 role=button，内部又嵌了真 <button>（⋯）—— 部分读屏在 button 模式下
    // 进不到内层。补一个标准键盘出口：菜单键 / Shift+F10 打开操作单（桌面读屏的通用姿势）。
    if (e.target === c && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
      e.preventDefault();
      openSheet(b, c);
      return;
    }
    if (e.target !== c || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (batchMode) togglePick(b.id, c);
    else openRead(b.id, c);
  });
  return c;
}

/** 打开一本书。卡面忙态 + 意图令牌：ensureReader 首次要下 ≈53 KB（弱网 1–3 秒），
 *  这段时间绝不能先把阅读页揭出来 —— bindReader 还没跑，顶栏「返回/目录/Aa」全都点不动，
 *  用户看到的是白屏。现在由 openBook 在书目到达后自己调 showView('read')（setShowView 注入）。 */
async function openRead(id, card) {
  const t = ++viewSeq;
  const myOpen = ++readOpenSeq;
  if (card) {
    card.classList.add('opening');
    card.setAttribute('aria-busy', 'true');
  }
  try {
    // 从点击书卡到阅读页揭出之间隔着「加载 reader 模块 + meta + 进度」三个异步段；
    // 历史层必须在这之前就压，否则其中任何一段按系统返回都会直接退出 PWA。
    pushReaderHistory();
    const m = await ensureReader();
    if (t !== viewSeq) {
      if (myOpen === readOpenSeq) clearReaderHistory(); // 已切去别的视图：这层不能留在历史里
      return; // 期间已切视图（P1-4）
    }
    if (myOpen !== readOpenSeq) return; // 返回/登出已作废本次打开
    await m.openBook(id);
    if (myOpen !== readOpenSeq) return; // 返回/登出/切视图已作废本次打开
    // openBook 自己会 showView('read')（因此上面的 t 已经推进），这里用「当前书」判定
    // 本次打开是否真的落地，避免并发点两本书时给失败的那次也压历史层。
    if (els.readRoot.classList.contains('hidden')) {
      // 例：openBook 等数据期间用户切去上传页；不能把阅读层留在历史里。
      clearReaderHistory();
      return;
    }
    if (m.getCurrentBookId && m.getCurrentBookId() === id) {
      pushReaderHistory();
    }
  } catch (e) {
    if (myOpen !== readOpenSeq) return; // 已被返回/登出/另一本书作废：不再补 toast 干扰当前视图
    if (handleAuth(e)) return; // expireSession → finishLogout 已完成视图切换（含回登录页）
    // 判据用「此刻是否还在阅读页」而不是令牌：openBook 内部那次 showView 自己也会推进令牌，
    // 拿 t !== viewSeq 判断会漏掉「已进阅读页但渲染失败」这一路，把用户留在白屏上。
    if (!els.readRoot.classList.contains('hidden')) {
      // 阅读页已经揭出过（openBook 在 renderChapter 之前就会 showView），失败时必须
      // 把 state / 浮层 / 历史层一起收掉，否则半开的阅读器会留在后台。
      closeReaderIfLoaded();
      showView('shelf');
    } else {
      // 开书前压的那层历史：meta/进度失败时还没进阅读页，必须独立收回。
      clearReaderHistory();
    }
    toast('打开失败：' + (e.message || e), 2500);
  } finally {
    if (card) {
      card.classList.remove('opening');
      card.removeAttribute('aria-busy');
    }
  }
}

/* ---------- 操作单（手机＝底部操作单 / 桌面＝贴着触发按钮的下拉） ---------- */
/** 操作单公共骨架：卡片操作单与顶栏「更多」菜单本是一对同构实现 ——
 *  清空 → 标题 → 逐项按钮 → 取消 → 摘 hidden → 定位。收敛到此处的原因：
 *  定位/关闭语义历来是高发事故点，两份各写一遍时「漏改一个分支」只在单路径显现。
 *  按钮统一「先 closeSheet() 再执行 act()」——原 openSheet 是每个 act 自己关、openMoreSheet
 *  是外层关，语义相同但一改就错开；现在由骨架保证。items: [{ text, act, danger? }] */
function mountSheet(titleText, items, anchor) {
  els.sheet.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'sheet-title';
  title.textContent = titleText;
  els.sheet.appendChild(title);
  for (const it of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (it.danger) btn.className = 'danger';
    btn.textContent = it.text;
    btn.addEventListener('click', () => { closeSheet(); it.act(); });
    els.sheet.appendChild(btn);
  }
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'dim';
  cancel.textContent = '取消';
  cancel.addEventListener('click', closeSheet);
  els.sheet.appendChild(cancel);
  els.sheet.classList.remove('hidden');
  placeSheet(anchor); // 必须摘掉 hidden 之后再量尺寸，否则宽高都是 0
}

function openSheet(b, anchor) {
  const isPin = !!b.pinned;
  const isDone = readState(b) === 'done';
  // 阅读状态三态在菜单上的完整映射：只给 true ⇄ false 两个入口时，一次误标就**永远摘不掉**，
  // 手动标记成了单向门。服务端用 readDone:null 表达「清除」——发 undefined 会被 JSON.stringify
  // 整个丢掉（服务端看到的是「没这个字段」= 什么都不做），客户端根本无法表达删除。
  const marked = b.readDone !== undefined;
  mountSheet(b.title, [
    { text: '阅读', act: () => openRead(b.id) },
    { text: isDone ? '标记为未读完' : '标记为已读完', act: async () => { await markReadDone(b, !isDone); } },
    ...(marked ? [{ text: '恢复自动判定', act: async () => { await markReadDone(b, null); } }] : []),
    { text: isPin ? '取消置顶' : '置顶到书架顶部', act: async () => { await safePatch(b.id, { pinned: !isPin }); } },
    { text: b.star ? '取消星标' : '标为星标', act: async () => { await safePatch(b.id, { star: !b.star }); } },
    // 没填作者的书不显示这一项（点了会筛出一本，等于没功能，还让人以为作者字段坏了）
    ...(b.author ? [{ text: `只看该作者（${b.author}）`, act: () => filterByAuthor(b.author) }] : []),
    { text: '编辑信息（书名/作者/标签/备注）', act: () => openEditModal(b) },
    { text: '编辑章节（标题/正文/增删章）', act: () => openChapterEditorLazy(b) },
    { text: '导出清洗后的 txt', act: () => exportBook(b) },
    { text: '重新清洗（用原件重排）', act: () => rewashConfirmLazy(b) },
    {
      text: '移入回收站',
      danger: true,
      act: async () => {
        if (await confirmModal(`把《${b.title}》移入回收站？${trashDays} 天内可恢复。`)) {
          // 乐观移除（2026-11-03 全站审计）：旧实现是「请求成功 → toast → loadShelf()」，
          // 而 loadShelf() 无参时先用旧快照渲染 —— 快照里这本书还在，于是「已移入回收站」的
          // 提示弹出来了、书卡却仍挂在架子上，慢网下用户会以为没删掉而再点一次。
          // 现在先摘卡再发请求，失败原位放回（位置不变，不是补到末尾）。
          const dropped = dropLocalBook(books, b.id);
          if (dropped) {
            // 标签云计数缓存立即失效（2026-12-03 审计）：其余写路径都会经 loadShelf 清它，
            // 唯独单本删除不清 —— 某标签只剩这一本时，删完标签云仍显示「科幻 1」并高亮。
            tagCache = null;
            local.setShelfCache(books);
            renderShelf();
          }
          try {
            await api.deleteBook(b.id);
            // 删除成功必须撤销本地整本离线副本：否则回收站/已删除的书仍能从 IndexedDB 打开并导出。
            offline.delBook(b.id).catch(() => {});
            // 筛选条件若因这本书删掉而失效，与 loadShelf 同款校正：admin 残留的 ui.tag/ui.author
            // 会让书架显示「没有匹配的书」，而筛选行里那个 chip 已经不在列表上了。
            // 走共用函数而不是就地复制一份 —— 将来加筛选维度（关键词/阅读状态/星标）才不用改两处。
            reconcileFilters();
            renderShelf();
            toast('已移入回收站', 1600);
          } catch (e) {
            if (restoreLocalBook(books, dropped)) {
              local.setShelfCache(books);
              renderShelf();
            }
            if (handleAuth(e)) return; // #145 P2-4：会话失效后重试永远失败，别弹误导性业务 toast
            toast('删除失败：' + (e.message || e), 2500);
          }
        }
      },
    },
  ], anchor);
}

/* ---------- 操作单定位 ----------
 * 手机（<900px）：底部操作单，拇指够得到，别动。
 * 桌面（≥900px）：改成贴住触发按钮的下拉——原来固定贴在屏幕底部居中，
 * 离右上角的 ⋯ 横跨半个屏幕，鼠标要跑一趟才够得着。
 * 定位相关样式一律写内联，关闭时清干净；否则残留的 left/top 会盖住响应式 CSS，
 * 手机端会莫名其妙跑到屏幕中间去。 */
const SHEET_POS_PROPS = ['left', 'top', 'right', 'bottom', 'transform', 'visibility'];
let sheetAnchor = null;

function clearSheetPos() {
  for (const k of SHEET_POS_PROPS) els.sheet.style.removeProperty(k);
}

function placeSheet(anchor) {
  // #144 P3：renderGrid 重建网格后旧锚点按钮已被 detach —— 对不在文档里的节点
  // getBoundingClientRect 全 0，操作单会飞到视口左上角。锚点失效即整个关掉。
  if (anchor && !anchor.isConnected) {
    closeSheet();
    return;
  }
  const s = els.sheet;
  if (window.innerWidth < 900 || !anchor) {
    sheetAnchor = null;
    s.classList.remove('anchored');
    clearSheetPos();
    return;
  }
  sheetAnchor = anchor;
  s.classList.add('anchored');
  s.style.visibility = 'hidden'; // 先量尺寸再摆位，避免在旧坐标上闪一下
  const w = s.offsetWidth;
  const h = s.offsetHeight;
  const a = anchor.getBoundingClientRect();
  const M = 12; // 离视口边缘的最小留白
  const left = Math.max(M, Math.min(a.right - w, window.innerWidth - M - w)); // 右边缘对齐按钮，再夹进视口
  let top = a.bottom + 8;
  if (top + h > window.innerHeight - M) {
    const up = a.top - 8 - h; // 下方放不下就翻到按钮上方；上下都放不下时贴住底边
    top = up >= M ? up : Math.max(M, window.innerHeight - M - h);
  }
  s.style.left = Math.round(left) + 'px';
  s.style.top = Math.round(top) + 'px';
  s.style.right = 'auto';
  s.style.bottom = 'auto';
  s.style.transform = 'none';
  s.style.visibility = '';
}

function closeSheet() {
  sheetAnchor = null;
  els.sheet.classList.remove('anchored');
  clearSheetPos();
  els.sheet.classList.add('hidden');
}

/** 纯本地可判定的 PATCH 字段：服务端只是把布尔值存下来，没有需要回读的派生数据。
 *  这类写成功后不必再拉一次 /api/books（整份书目 JSON，书多时几百 KB）—— 后者是
 *  「点个星标等一秒」的主要成本之一。其余字段（书名/作者/标签/备注/完结）仍走 loadShelf
 *  校正：它们影响标签云计数、预设 chips 与筛选项，交给服务端真值更稳。 */
const LOCAL_ONLY_PATCH = new Set(['star', 'pinned']);

async function safePatch(id, patch) {
  const localOnly = Object.keys(patch).every((k) => LOCAL_ONLY_PATCH.has(k));
  // 乐观更新（2026-11-03）：先把状态改在本地并同步快照，再发请求。
  // 不这么做的话，下面的 loadShelf() 会**先用旧快照渲染**（快照里星标/置顶还是旧值），
  // 慢网下表现为「点了星标先消失、过几秒才回来」；若该次刷新被并发刷新顶掉（seq 丢弃分支
  // 直接 return、不再重绘），星标就一直是没点上的样子 —— 用户只能刷新页面才看到。
  // updatedAt 服务端会在这条 PATCH 里刷新；本地一并改掉，按「最近更新」排序时才不会
  // 因为跳过了刷新而停在旧位置。
  const gen = shelfSeq; // 捕获进入时的世代：并发 loadShelf 会 ++shelfSeq（见下方成功分支）
  const optimistic = localOnly ? { ...patch, updatedAt: Date.now() } : patch;
  const backup = patchLocalBook(books, id, optimistic);
  if (backup) {
    local.setShelfCache(books); // 快照必须同步：否则 loadShelf 的快照渲染又把旧值画回来
    renderShelf();
  }
  try {
    const r = await api.patchBook(id, patch);
    // 服务端回吐**改完之后的索引摘要**（2026-12-03）：就地落地，不再重拉整份书架。
    // 旧实现没拿到摘要 → 改标签/书名只能 `await loadShelf()`（千本时 321KB / 20.8ms），
    // 而且那次重拉还会先用旧快照把界面画回去一遍。
    // 摘要即服务端最终形态（书名被 trim、标签被截断），所以它优先于本地乐观值；
    // 本地独有的 note 不在索引里，靠 spread 顺序保留乐观值。
    const entry = r && r.book;
    if (entry) {
      // 无论世代是否变化，合并真值都是对的：即便并发 loadShelf 抢先返回、把 books 换成旧快照，
      // 这一步也会把本次改动叠回去（等于原 `gen !== shelfSeq` 分支要做的事）。
      if (applyServerBook(id, { ...optimistic, ...entry })) {
        tagCache = null; // 书名/标签/作者可能变了 → 标签云与作者云下次重算
        reconcileFilters();
        renderShelf();
      }
      // ★ 作废「在本次 PATCH 之前发起」的 loadShelf（2026-12-03 上线前审计）：
      // 本路径不再重拉整份书架，于是在途的那次读只要在合并**之后**返回，它就是「最后发起的
      // 一次」，`seq === shelfSeq` 放行 → books 被整体换回写之前的样子（书名/标签/作者全回滚，
      // 直到下次刷新）。推进世代 = 明确宣布「比它更早发起的读都已过期」；之后发起的读仍照常赢。
      shelfSeq++;
      if (backup) local.setShelfCache(books);
    } else if (localOnly) {
      // 老服务端（不带 book 字段）兜底：沿用原来的乐观值 + 世代判据
      if (gen !== shelfSeq) {
        patchLocalBook(books, id, { ...optimistic, updatedAt: Date.now() });
        renderShelf();
      }
      local.setShelfCache(books);
    } else {
      await loadShelf();
    }
    if (patch.pinned !== undefined) toast(patch.pinned ? '已置顶' : '已取消置顶', 1400);
    if (patch.star !== undefined) toast(patch.star ? '已加星标' : '已取消星标', 1400);
  } catch (e) {
    // 失败回滚：本地已经先展示了成功态，不还原就会「界面说加上了、服务端其实没加成」，
    // 下次刷新又消失。回滚同样要写快照，否则快照留着错误值。
    if (backup) {
      patchLocalBook(books, id, backup);
      local.setShelfCache(books);
      renderShelf();
    }
    if (handleAuth(e)) return; // 会话过期：收敛到登录页，别把 401 报成「操作失败」让用户白重试
    toast('操作失败：' + (e.message || e), 2500);
  }
}

/** 手动标记「已读完」/ 摘掉标记 / 清除回自动判定（PATCH readDone）。
 * 存在的意义：自动判定依赖进度（停在末章且滚动过阈值），跳着看、听书、或想手动归档时
 * 手动标记是唯一可靠的兜底。
 * ⚠️ done 是**三态**：true 强制已读完 / false 强制未读完（摘掉自动判定出来的标记）/
 * nullable **null 清除**该字段回到自动判定。第三个状态必须能表达，否则手动标记就是单向门
 * ——标错过一次永远摘不掉。用 null 而不是省略字段：JSON.stringify 会把 undefined 键整个丢掉，
 * 服务端看到的是「没这个字段」= 什么都不做；而 false 的语义是「强制未读完」，与「没标过」不同。 */
async function markReadDone(b, done) {
  // 乐观更新（与 safePatch 同一配方，2026-11-03 全站审计）：readState 完全由客户端按
  // readDone + prog 判定，服务端只存这个布尔值（null = 清除），没有需要回读的派生数据。
  // 旧实现等 loadShelf() 回来才改角标，中间还会先被旧快照画回去 —— 「标了读完，角标没变」
  // 直到那次刷新成功为止。本地先改 + 不同步整份书架，两点一起省掉。
  // 注意 null 的落地形式：本地置 undefined（等价于「没这个字段」= 回落自动判定），
  // 这样卡片菜单里的「恢复自动判定」不会因为本地留着 null 而一直显示。
  const gen = shelfSeq; // 与 safePatch 同一套并发防护（2026-12-03 审计）
  const optimistic = { readDone: done === null ? undefined : done, updatedAt: Date.now() };
  const backup = patchLocalBook(books, b.id, optimistic);
  if (backup) {
    local.setShelfCache(books);
    renderShelf();
  }
  try {
    const r = await api.patchBook(b.id, { readDone: done });
    // 与 safePatch 同一配方：用服务端回吐的摘要就地落地（readDone:null = 已清除，mergeLocalBook
    // 会删键）。合并即包含「并发 loadShelf 把 books 换成旧值」时的重新叠加，故不再单列世代分支。
    const entry = r && r.book;
    if (entry) {
      if (applyServerBook(b.id, { ...optimistic, ...entry })) renderShelf();
      shelfSeq++; // 同 safePatch：作废在本次写之前发起的 loadShelf
      if (backup) local.setShelfCache(books);
    } else if (backup) {
      if (gen !== shelfSeq) {
        patchLocalBook(books, b.id, { ...optimistic, updatedAt: Date.now() });
        renderShelf();
      }
      local.setShelfCache(books);
    }
    toast(done === null ? '已恢复自动判定' : done ? '已标记为读完' : '已取消「已读完」标记', 1600);
  } catch (e) {
    if (backup) {
      patchLocalBook(books, b.id, backup);
      local.setShelfCache(books);
      renderShelf();
    }
    if (handleAuth(e)) return;
    toast('操作失败：' + (e.message || e), 2500);
  }
}

/* ---------- 编辑信息模态 ---------- */
/** 编辑信息：**先画表单、再补备注**（2026-11-03 全站审计）。
 *  旧实现要等 bookMeta 回来才 openModal —— 点完「编辑信息」，操作单收起、屏幕没有任何变化，
 *  慢网下这段空白能到一秒以上，用户以为没点中又点一次（还会叠成两次请求）。
 *  书名/作者/标签/完结本来就在 books 里，只有「备注」需要单独拉（它不在书架索引里）。
 *  所以：本地数据先把表单摆出来，备注框临时禁用并标注「载入中…」，拿到后回填并解锁。
 *  M7 语义不变：meta 没拉到就**不提交** note（提交空串会抹掉服务端真备注）。 */
async function openEditModal(b) {
  refreshPresetTags(); // 打开弹层顺带后台刷新可选标签（快照先显示，与进上传页同款逻辑）
  let metaLoaded = false; // M7：拉取失败时下面必须**省略** note 字段（否则保存即清空服务端的真备注）
  const finished0 = !!b.finished;
  openModal(`
    <h3>编辑信息</h3>
    <p class="modal-sub">《${esc(b.title)}》 · ${b.chapterCount || 0} 章</p>
    <div class="m-field"><label for="mdTitle">书名</label><input id="mdTitle" value="${esc(b.title)}"></div>
    <div class="m-field"><label for="mdAuthor">作者</label><input id="mdAuthor" value="${esc(b.author || '')}"></div>
    <div class="m-field"><label for="mdTags">标签（逗号分隔，可点选）</label><input id="mdTags" value="${esc((b.tags || []).join(', '))}">
      <div id="mdTagChips" class="tag-chips"></div>
    </div>
    <div class="m-field"><label class="finish-row"><span>已完结</span><input type="checkbox" id="mdFinished" ${finished0 ? 'checked' : ''}></label></div>
    <div class="m-field"><label for="mdNote">备注</label><input id="mdNote" value="" placeholder="备注载入中…" disabled></div>
    <div class="m-acts">
      <button class="ghost" id="mdCancel" type="button">取消</button>
      <button class="primary" id="mdOk" type="button">保存</button>
    </div>`);
  // ⚠️ 世代必须在 openModal **之后**取：openModal 自己会推进 modalSeq。用来判「这次回填还属于
  // 当前这个弹层吗」—— 迟到的备注不得写进用户已经换掉/关掉的那张表单（甲书备注写进乙书表单）。
  const gen = modalSeq;
  // 可选标签 chips：点选 toggle 写回输入框，高亮跟随输入值（该书已打的标签一眼可见）
  const mdTags = $('#mdTags', els.modalBox);
  const mdChips = $('#mdTagChips', els.modalBox);
  const syncMdChips = () => syncChipsOn(mdChips, mdTags);
  renderTagPickChips(mdChips, mdTags, syncMdChips);
  syncMdChips();
  // 备注异步回填：不 await，表单已经在用户手里了
  api
    .bookMeta(b.id)
    .then((meta) => {
      if (gen !== modalSeq) return; // 弹层已关/已换书：本次回填作废
      if (!meta) return;
      metaLoaded = true;
      const noteEl = $('#mdNote', els.modalBox);
      if (noteEl) {
        noteEl.value = meta.note || '';
        noteEl.disabled = false;
        noteEl.placeholder = '这本书的备注（个人备忘）';
      }
      // 完结状态：本地 books 可能落后于服务端。只在用户还没动过勾选框时纠正 ——
      // 用户刚点的勾不能被一次迟到的服务端值悄悄改掉。
      const finEl = $('#mdFinished', els.modalBox);
      if (finEl && typeof meta.finished === 'boolean' && finEl.checked === finished0) finEl.checked = meta.finished;
    })
    .catch((e) => {
      if (gen !== modalSeq) return;
      // #144 P3：401 必须进统一出口（handleAuth → finishLogout）—— 否则用户填完保存才发现全失败
      if (e instanceof ApiError && e.status === 401) {
        handleAuth(e);
        return;
      }
      const noteEl = $('#mdNote', els.modalBox);
      if (noteEl) noteEl.placeholder = '备注加载失败，本次保存不会改动备注';
    });
  $('#mdCancel', els.modalBox).addEventListener('click', closeModal);
  $('#mdOk', els.modalBox).addEventListener('click', async () => {
    const rawTags = parseTagInput(mdTags.value);
    const tags = rawTags.slice(0, TAG_MAX); // L14：超上限要当面说，不能提交后被服务端静默丢掉
    if (rawTags.length > TAG_MAX) toast(`标签最多 ${TAG_MAX} 个，已忽略多余的 ${rawTags.length - TAG_MAX} 个`, 2600);
    const patch = {
      title: $('#mdTitle', els.modalBox).value.trim(),
      author: $('#mdAuthor', els.modalBox).value.trim(),
      tags,
      finished: $('#mdFinished', els.modalBox).checked,
    };
    // M7：meta 没拉到就**不提交** note —— 服务端对 body.note !== undefined 一律赋值，
    // 提交空串会把服务端上真实存在的备注抹掉（用户只改了书名，备注却没了）。
    if (metaLoaded) patch.note = $('#mdNote', els.modalBox).value.trim();
    if (!patch.title) return toast('书名不能为空', 1600);
    closeModal();
    await safePatch(b.id, patch);
  });
}

/* ---------- 模态通用 ---------- */
let modalSeq = 0; // 弹层世代令牌（L12）：任何一次 open/close 都推进，使在途的异步弹层内容作废——
// 否则「标签管理」的迟到清单会把用户已经关掉或换掉的弹层重新内容化（复活）。
let modalReturnFocus = null; // 打开弹层前的焦点宿主（P3-19：关掉后要还回去）
let pendingConfirm = null; // 未决确认框的 resolve 句柄：被新弹层顶掉时视作「取消」，避免 Promise 永久挂起
function openModal(html) {
  modalSeq++;
  if (pendingConfirm) pendingConfirm(false); // 上一个确认框已被替换 → 先落地为「取消」
  // P3-19：记下触发者。弹层关掉后焦点若留在被移除的节点上，浏览器会把 activeElement 收回
  // <body> —— 读屏用户丢掉上下文（「取消」之后不知道自己在哪张卡上）。
  if (!els.modalMask.contains(document.activeElement)) modalReturnFocus = document.activeElement;
  els.modalBox.classList.remove('ce', 'diag'); // 清掉上个弹层可能加的加宽类
  els.modalBox.innerHTML = html;
  // 用弹层自己的标题做无障碍名（role=dialog 没有名字时读屏只会念「对话框」）
  const h = els.modalBox.querySelector('h3');
  if (h) {
    if (!h.id) h.id = 'modalTitle';
    els.modalBox.setAttribute('aria-labelledby', h.id);
    els.modalBox.removeAttribute('aria-label');
  } else {
    els.modalBox.removeAttribute('aria-labelledby');
    els.modalBox.setAttribute('aria-label', '对话框');
  }
  els.modalMask.classList.remove('hidden');
  // 焦点搬进弹层：不搬的话 Tab 会继续在**遮罩下面**的页面里走，键盘/读屏用户操作的是背景内容。
  // 有的调用方紧接着会自己 focus 某个输入框（如批量改标签），那属于精化，覆盖这里即可。
  const first = els.modalBox.querySelector(
    'input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  if (first) first.focus();
  else {
    els.modalBox.tabIndex = -1;
    els.modalBox.focus();
  }
}
/** 章节编辑器的「关闭前收尾」钩子（2026-12-03 审计）：编辑器的收尾（刷书架摘要 / 离线同步提示）
 *  只绑在「完成」按钮上，用户按 Esc / 点遮罩走 modalDismiss → closeModal 就整段跳过了 ——
 *  服务端已改、书架卡片还显示旧章数/字数。upload 域经 host().setModalCloseHook() 注册，关闭时回调。 */
let modalCloseHook = null;
function setModalCloseHook(fn) {
  modalCloseHook = fn;
}
function closeModal() {
  modalSeq++; // 关掉也让在途的异步弹层内容作废（否则迟到响应会把弹层"复活"）
  modalCloseHook = null; // 任何关闭都摘掉旧钩子，防止它在下一次弹层关闭时误触发
  els.modalBox.classList.remove('ce', 'diag');
  els.modalBox.innerHTML = ''; // 清掉内容，避免下次 openModal 前残留误读/误显
  els.modalMask.classList.add('hidden');
  // 焦点还回触发它的那个控件（P3-19）。元素可能已被重建（书架重渲）→ 判 isConnected 再还。
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && back.isConnected && typeof back.focus === 'function') {
    try {
      back.focus();
    } catch {
      /* 元素不可聚焦（disabled / 已移除）：保持现状，不抛 */
    }
  }
}
/* 世代令牌对 upload/ 域开放的两个入口（upload/ 不 import app.js，经 uploadCaps() 注入后
 * 写 host().modalGen()）。章节编辑器（upload/editor.js）每个动作都是「先 await 服务端、
 * 再照返回值写 DOM」，中间用户完全可能按 Esc / 点遮罩关掉弹层（modalDismiss → closeModal）：
 * 旧实现此时 $() 返回 null，在 null 上写 textContent 抛 TypeError 被 catch 吞成
 * 「保存失败 / 插入失败」——服务端其实已写成功，而「插入失败」还会诱导用户重试（真插两次）。
 * ⚠️ 与 openEditModal 的分工：那边在 openModal **之前** ++ 抢占（最后一次点击获胜）；
 * 这边在 openModal **之后**取只读号作基线（判「本弹层是否还活着」）。两者不可互换。 */
function modalGen() { return modalSeq; }
function modalTake() { return ++modalSeq; }
/** 遮罩点击 / Esc 的统一退出：优先点「取消」按钮，让弹层自己把 Promise resolve 掉；其余直接关。
 *  ⚠️ 必须同时认 #dpCancel —— 那是「发现同名书籍」弹层（askDup）的取消键。只认 #cfNo 的话，
 *  用遮罩/Esc 关掉同名弹层时既不 resolve 也不复位上传态：onConfirm 永久卡在 await askDup 上，
 *  isUploading() 恒真 → 确认按钮锁死、后续选文件/粘贴全被 isBusy() 拦掉，只能刷新页面。 */
function modalDismiss() {
  const cancel = $('#dpCancel', els.modalBox) || $('#cfNo', els.modalBox);
  if (cancel) {
    cancel.click();
    return;
  }
  // 先取钩子再关（closeModal 会清它）：章节编辑器据此在 Esc/遮罩关闭时也刷新书架摘要。
  const hook = modalCloseHook;
  modalCloseHook = null;
  if (hook) {
    try {
      hook();
    } catch {
      /* 收尾失败不影响关闭本身 */
    }
  }
  closeModal();
}
function confirmModal(text, okText = '确定') {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      if (pendingConfirm === fin) pendingConfirm = null;
      resolve(v);
    };
    openModal(`
      <h3>确认</h3>
      <p class="modal-sub confirm-text">${esc(text)}</p>
      <div class="m-acts">
        <button class="ghost" id="cfNo" type="button">取消</button>
        <button class="primary" id="cfYes" type="button">${esc(okText)}</button>
      </div>`);
    // 注册在 openModal 之后：上面那次 openModal 若顶掉了别的确认框，顶掉的是「上一个」而非自己
    pendingConfirm = fin;
    $('#cfNo', els.modalBox).addEventListener('click', () => { closeModal(); fin(false); });
    $('#cfYes', els.modalBox).addEventListener('click', () => { closeModal(); fin(true); });
  });
}

/* ---------- 书架批量操作（多选治理：加/去标签、完结状态、软删） ---------- */
let batchMode = false;
const selected = new Set();
const BATCH_PAGE = BATCH_BOOKS_MAX; // 与后端共享常量对齐（shared-const.js），分批避免子请求预算爆

function enterBatchMode() {
  batchMode = true;
  selected.clear();
  els.batchBar.classList.remove('hidden');
  syncBatchBar();
  renderShelf();
  toast('批量模式：点书勾选，再点取消', 2000);
}

function exitBatchMode(rerender = true) {
  batchMode = false;
  selected.clear();
  els.batchBar.classList.add('hidden');
  // #144 P3：batchRun 传 rerender=false —— 批量完成后紧接着 loadShelf() 会用服务端新数据
  // 渲染；这里先用**旧 books** 重渲染会让已删/已改的书闪现旧状态一帧（先闪现再刷新）。
  if (rerender) renderShelf();
}

/** 顶栏「⋯」收纳菜单：低频治理入口统一收进来，顶栏只留「＋ 上传」+「⋯」 */
function openMoreSheet(ev) {
  mountSheet('更多', [
    { text: '回收站', act: openTrash },
    { text: '标签管理', act: openTagMgr },
    { text: '检查残留', act: openDiag },
    { text: '批量管理', act: enterBatchMode },
    { text: '退出登录', act: logout, danger: true },
  ], ev && ev.currentTarget); // 桌面上贴住右上角那个 ⋯
}

/** 勾选状态变更的**唯一**出口（R150 P3-13）。
 *  以前「卡片点击」「卡片 Enter/Space」「全选/反选」是三份手写实现：改一处必忘另两处，
 *  而漏掉的后果是「点了没反应」「计数变了但卡片没变勾」这类只有单路径才复现的错。
 *  只管单个切换；整批（全选/反选）走 pickBatch，避免 N 次 syncBatchBar。 */
function togglePick(id, card) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  const on = selected.has(id);
  if (card) {
    card.classList.toggle('picked', on);
    const tick = card.querySelector('.pick-tick');
    if (tick) tick.textContent = on ? '✓' : '';
  }
  syncBatchBar();
}

/** 全选（invert=false）/ 反选（invert=true）：整批改选择集后重渲一次。
 *  逐卡 togglePick 会让 syncBatchBar 跑 N 次（千本 = 千次 DOM 写）。 */
function pickBatch(list, invert) {
  for (const b of list) {
    if (!invert) selected.add(b.id);
    else if (selected.has(b.id)) selected.delete(b.id);
    else selected.add(b.id);
  }
  syncBatchBar();
  renderGrid(list);
}

function syncBatchBar() {
  els.bbCount.textContent = String(selected.size);
  // 未选书时禁用全部动作按钮（视觉+语义同步）
  const dis = selected.size === 0;
  for (const b of [els.bbTags, els.bbDone, els.bbOngoing, els.bbDelete]) b.disabled = dis;
}

/** 批量执行：分批调用批量 API（每批 BATCH_PAGE 本 = BATCH_BOOKS_MAX），busy 进度反馈；完成后刷新书架。
 * 队列推进（含后端「48 子请求预算」裁剪后的 deferred 续调）在 batch-queue.js 里：纯逻辑、可单测，
 * 这里只管确认框 / 忙碌层 / 收尾刷新。**必须消费 deferred**——否则被裁掉的目标静默丢失（见该模块注释）。 */
async function batchRun(action, payload, confirmText) {
  if (!selected.size) return;
  const ids = Array.from(selected);
  if (!(await confirmModal(confirmText, '执行'))) return;
  busy(0, `批量操作中… 0/${ids.length}`);
  let ok = 0;
  let fail = 0;
  let expired = false; // 批内出现过 401：会话已死，本次「失败」与书无关，不能报成半成品书
  try {
    const r = await runBatched(
      ids,
      BATCH_PAGE,
      (batch) => api.batchBooks(batch, action, payload),
      (done, total) => busy(done / total, `批量操作中… ${done}/${total}`),
      (e) => {
        if (!(e instanceof ApiError && e.status === 401)) return false;
        expired = true;
        // P2-11：会话已死，后面每一批都注定 401 —— 立刻收手。旧实现只置标记、队列照跑到尾，
        // 1500 本选中 = 84 个必失败请求，遮罩从 0% 一路跑到 100% 才跳登录页。
        return true;
      }
    );
    ok = r.ok;
    fail = r.fail;
  } finally {
    busyDone();
  }
  // 批量删除成功后清掉这些书的整本离线缓存；失败项即使仍在架，重新打开时也会按需重建，
  // 不会把「已删正文」留在本地（与单本删除同一收尾）。
  if (action === 'delete') await Promise.all(ids.map((id) => offline.delBook(id).catch(() => {})));
  exitBatchMode(false); // #144 P3：不重渲染，后面 loadShelf 拉新数据只渲一次（避免旧状态闪现）
  // 会话过期优先处理：报「N 本失败（可能是半成品书）」会引导用户反复重试，而重试永远不会
  // 成功（cookie 已失效）。收敛到登录页并说明原因。
  if (expired) {
    expireSession();
    return;
  }
  // 书架刷新也可能 401（会话刚刚失效）：handleAuth 会收敛到登录页 → 其后不能再弹业务 toast，
  // 否则用户在登录页上看到一条与鉴权无关的「完成 N 本」提示。其余错误沿用「不打断结果提示」。
  const dead = await loadShelf().then(() => false).catch((e) => handleAuth(e));
  if (dead) return;
  refreshPresetTags(true); // 标签可能变了：chips 从刚刷新完的书架本地派生（顺序不能反）
  toast(fail ? `完成 ${ok} 本，${fail} 本未生效（可能不在书架或仍是半成品）` : `已更新 ${ok} 本`, 2600);
}

/** 批量改标签：输入标签（逗号分隔）→ 添加到所选书 / 从所选书移除 */
function batchEditTags() {
  if (!selected.size) return;
  openModal(`
    <h3>批量改标签 <span class="muted">(${selected.size} 本)</span></h3>
    <div class="m-field">
      <input id="btInput" type="text" placeholder="多个标签用逗号分隔，如：玄幻, 完结自用" autocomplete="off">
      <div id="btChips" class="tag-chips"></div>
      <p class="modal-sub">「添加」把标签加到所选书；「移除」从所选书去掉这些标签</p>
    </div>
    <div class="m-acts">
      <button class="ghost" id="btCancel" type="button">取消</button>
      <button class="ghost" id="btRemove" type="button" disabled>移除</button>
      <button class="primary" id="btAdd" type="button" disabled>添加</button>
    </div>`);
  const input = $('#btInput', els.modalBox);
  const chips = $('#btChips', els.modalBox);
  const btnAdd = $('#btAdd', els.modalBox);
  const btnRemove = $('#btRemove', els.modalBox);
  const parse = () => parseTagInput(input.value);
  const sync = () => {
    const has = parse().length > 0;
    btnAdd.disabled = !has;
    btnRemove.disabled = !has;
  };
  // 预设 chips 点选写入输入框（与上传表单/编辑信息共用同一数据源与交互）
  renderTagPickChips(chips, input, () => {
    syncChipsOn(chips, input);
    sync();
  });
  input.addEventListener('input', sync);
  $('#btCancel', els.modalBox).addEventListener('click', closeModal);
  const go = async (action) => {
    const raw = parse();
    if (!raw.length) return;
    const tags = raw.slice(0, TAG_MAX); // L14：超上限要当面说（服务端会截断，静默丢弃最容易被误解）
    if (raw.length > TAG_MAX) toast(`标签最多 ${TAG_MAX} 个，已忽略多余的 ${raw.length - TAG_MAX} 个`, 2600);
    closeModal();
    const verb = action === 'addTags' ? '添加' : '移除';
    await batchRun(action, { tags }, `给 ${selected.size} 本书${verb}标签：${tags.join('、')}？`);
  };
  btnAdd.addEventListener('click', () => go('addTags'));
  btnRemove.addEventListener('click', () => go('removeTags'));
}

/* ---------- 标签管理（全量清单 + 改名/合并/删除，治理碎片标签） ---------- */
async function openTagMgr(forceServer = false) {
  openModal('<h3>标签管理</h3><p class="modal-sub">加载中…</p>');
  // L12：记下本次弹层世代。⚠️ 必须在 openModal **之后**取——openModal 自己会推进 modalSeq，
  // 取在前面（++modalSeq）会让校验恒真失配，清单永远渲染不出来。
  const seq = modalSeq;
  let data;
  try {
    // 书架在内存里就直接派生（2026-12-03）：这份清单与 /api/tags 同源（索引条目的 tags），
    // 没必要为一次点击再让服务端全量解析一遍索引。内存里没有书架时才回落服务端。
    // forceServer：刚做完合并/改名但书架刷新失败时，内存里的 books 仍是合并前的 ——
    // 照常本地派生会把旧标签名摆回面板，用户下一步就是对着已不存在的源标签重放一次合并。
    const localTags = books.length && !forceServer ? countTags(books) : null;
    data = localTags ? { tags: localTags, total: localTags.length } : await api.tags();
  } catch (e) {
    if (handleAuth(e)) return; // 会话过期：收敛到登录页（store.js 抛的 message 是英文 'unauthorized'，
                                // 直接展示等于让用户对着一个永不消失的英文错误反复重试）
    if (seq !== modalSeq) return; // 已被关掉/换成别的弹层：整体作废，不得覆盖
    openModal(`<h3>标签管理</h3><p class="modal-sub">加载失败：${esc(e.message || e)}</p>
      <div class="m-acts"><button class="ghost" id="tmErrClose" type="button">关闭</button></div>`);
    $('#tmErrClose', els.modalBox).addEventListener('click', closeModal);
    return;
  }
  if (seq !== modalSeq) return; // 同上：迟到清单不得把弹层"复活"
  renderTagMgr(data);
}

function renderTagMgr(data) {
  const rows = (data.tags || [])
    .map(
      (t) => `
      <div class="tm-row" data-tag="${esc(t.tag)}">
        <span class="tm-name" title="${esc(t.tag)}">${esc(t.tag)}</span>
        <span class="tm-count">${t.count} 本</span>
        <input class="tm-input" type="text" placeholder="改名 / 合并到…" autocomplete="off">
        <button class="ghost slim tm-go" type="button" title="把「${esc(t.tag)}」改成或合并到左侧输入的标签">${IC.arrow}</button>
        <button class="ghost slim tm-del danger" type="button" title="从所有书上移除该标签">${IC.x}</button>
      </div>`
    )
    .join('');
  openModal(`
    <h3>标签管理 <span class="muted">(${data.total || 0} 个标签)</span></h3>
    <p class="modal-sub">输入新名字点 → 即改名；输入已有标签名点 → 即合并；点 × 从全部书上移除。所有改动会同步到每一本书。</p>
    <div class="tm-list">${rows || '<p class="empty muted">还没有任何标签</p>'}</div>
    <div class="m-acts">
      <button class="ghost" id="tmReload" type="button">刷新</button>
      <button class="primary" id="tmClose" type="button">完成</button>
    </div>`);
  $('#tmClose', els.modalBox).addEventListener('click', closeModal);
  // 「刷新」按钮语义就是回源（可能另一台设备刚改过）；写成箭头函数传 true ——
  // 直接把 openTagMgr 当监听器会把 click 事件对象塞进 forceServer（碰巧为真，但纯属巧合）
  $('#tmReload', els.modalBox).addEventListener('click', () => openTagMgr(true));
  for (const row of $$('.tm-row', els.modalBox)) {
    const tag = row.dataset.tag;
    const input = $('.tm-input', row);
    const go = async () => {
      const to = input.value.trim();
      if (!to) {
        toast('先输入新标签名', 1600);
        return;
      }
      if (to === tag) {
        toast('名字没变', 1600);
        return;
      }
      const existing = (data.tags || []).some((x) => x.tag === to);
      const verb = existing ? `合并进「${to}」` : `改名为「${to}」`;
      if (!(await confirmModal(`把「${tag}」${verb}？改动会应用到所有打了这个标签的书`, '执行'))) return;
      await tagMergeRun(tag, to);
    };
    $('.tm-go', row).addEventListener('click', go);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    $('.tm-del', row).addEventListener('click', async () => {
      if (!(await confirmModal(`从所有书上移除标签「${tag}」？`, '移除'))) return;
      await tagMergeRun(tag, '');
    });
  }
}

/** 标签合并执行：remaining>0 时自动续调直到清完（每批 18 本受子请求预算约束）；
 * guard 用尽仍有剩余 → 明确提示续跑，不再静默截断 */
async function tagMergeRun(from, to) {
  busy(0, '更新书籍标签…');
  let updated = 0;
  let left = 0;
  try {
    for (let guard = 0; guard < 60; guard++) {
      const before = updated; // 本轮增量判据：后端存在「remaining>0 但 updated=0」的返回
      // （router.js:2350 注释已记录：目标数 ≥20 时恒零进展），此时若不退出就是白跑 60 轮
      // 全库扫描（每轮一次 GET 标签清单），busy 遮罩又无关闭钮 → 用户被锁死看 0% 进度条。
      // 判据与 batch-queue.js 的零进展守卫同源。
      const r = await api.tagsMerge(from, to);
      updated += r.updated || 0;
      left = r.remaining || 0;
      // 总量需首轮响应后才能得知（updated + remaining）；无总量时只更新文案、不推进度条
      const total = updated + left;
      busy(total ? updated / total : 1, total ? `更新书籍标签… ${updated}/${total}` : '更新书籍标签…');
      if (!left) break;
      if (updated === before) break; // 零进展：不再空转，落到下方「仍有 N 本未处理——请重试一次」
    }
  } catch (e) {
    busyDone();
    // 会话过期：收敛到登录页，且**必须在这里 return** —— 下面的 openTagMgr() 必然再 401 一次，
    // 用户会看到 toast 与弹层两条互相矛盾的错误（2026-10-06 审计 P1-7）
    if (handleAuth(e)) return;
    toast('失败：' + (e.message || e), 2600);
    // 确认弹层已把标签管理弹层顶掉并关闭：失败时若不重建，用户会被留在
    // 「没有任何弹层」的书架上，看不到标签、也不知从哪重试
    await openTagMgr();
    return;
  }
  busyDone();
  // 刷新失败（弱网 / 会话已过期）时 books 还是合并前的：本地派生会把旧标签名摆回面板，
  // 用户下一步就可能对着已不存在的源标签重放一次合并（2026-12-03 上线前审计）。
  let fresh = true;
  await loadShelf().catch(() => { fresh = false; });
  refreshPresetTags(true); // 治理后 chips 必须立即跟进（本地派生 → 必须在 loadShelf 之后）
  toast(left ? `已更新 ${updated} 本，仍有 ${left} 本未处理——请重试一次` : to ? `已更新 ${updated} 本` : `已从 ${updated} 本书上移除`, 2600);
  // 确认弹层（confirmModal 共用 modalBox）已把标签管理弹层顶掉并关闭：
  // 无条件重新拉取渲染，既"操作后刷新结果"，也保证改名/合并后的后续操作基于最新行名
  await openTagMgr(!fresh);
}

/* ---------- 残留诊断（书架「检查残留」）→ panels/diag.js 懒加载 ----------
 * 面板实现（220 行：扫描、渲染、删除动作）搬到了 panels/diag.js —— 书架页永远用不到它，
 * 首屏不该为它付解析成本。这里只留加载壳与宿主能力表。
 * 与 uploadCaps() 同一形态：**函数返回**而不是对象字面量，且传的是 modalGen 这类取值函数，
 * 不是 modalSeq 变量 —— 拆出去后模块拿到的必须是「当前值」，不能是拆分那一刻的快照。 */
let diagP = null;

function diagCaps() {
  return { api, toast, handleAuth, openModal, closeModal, confirmModal, modalGen };
}

function ensureDiag() {
  if (!diagP) {
    diagP = import('./panels/diag.js')
      .then((m) => {
        m.init(diagCaps()); // init 幂等（模块内 _bound 守卫），重复调用只刷新宿主能力
        return m;
      })
      .catch((e) => {
        diagP = null;
        throw e;
      });
  }
  return diagP;
}

/** 打开残留检查（顶栏「⋯」菜单入口）。首次点击才加载 panels/diag.js。 */
function openDiag() {
  ensureDiag()
    .then((m) => m.open())
    .catch((e) => toast('残留检查加载失败：' + (e.message || e), 2400));
}

/* ---------- 导出清洗后 txt（F13，共用 exporter.js） ---------- */
async function exportBook(b) {
  try {
    busy(0.02, `正在导出《${b.title}》…`);
    const { title, missing } = await exportBookTxt(b.id, (p) => busy(p, `拉取章节… ${Math.round(p * 100)}%`));
    // 缺章必须说出来：此前只 console.warn、返回值里也没有它，界面照样提示「已导出」→
    // 用户拿到一本大量缺章的 txt 却以为成功（离线 / 网络抖动时最容易发生）。
    if (missing) toast(`《${title}》已导出，但有 ${missing} 章未取到（可联网后重试）`, 3200);
    else toast(`《${title}》已导出`, 1800);
  } catch (e) {
    if (handleAuth(e)) return;
    toast('导出失败：' + (e.message || e), 2800);
  } finally {
    busyDone();
  }
}

/* ---------- 回收站 ---------- */
async function openTrash() {
  showView('trash');
  try {
    await loadTrash();
  } catch (e) {
    if (handleAuth(e)) return; // 会话过期：直接回登录页，别在回收站页渲染「加载失败：unauthorized」
    els.trashList.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'empty muted';
    p.textContent = '加载失败：' + (e.message || e);
    els.trashList.appendChild(p);
  }
}

async function loadTrash() {
  const data = await api.trash();
  if (Number(data.trashDays) > 0) trashDays = Number(data.trashDays);
  applyTrashDaysText(); // 服务端生效值（env 可覆盖默认）
  const list = data.books || [];
  els.trashCount.textContent = list.length ? `${list.length} 本` : '';
  const wrap = els.trashList;
  wrap.innerHTML = '';
  if (!list.length) {
    const p = document.createElement('p');
    p.className = 'empty muted';
    p.textContent = '回收站是空的';
    wrap.appendChild(p);
    return;
  }
  for (const b of list) {
    wrap.appendChild(trashRow(b));
  }
}

function trashRow(b) {
  const row = document.createElement('div');
  row.className = 'trash-item';
  const info = document.createElement('div');
  info.className = 'grow';
  const t = document.createElement('div');
  t.className = 't-title';
  t.textContent = b.title;
  const sub = document.createElement('div');
  sub.className = 't-sub' + (b.restorable ? '' : ' warn');
  const when = new Date(b.deletedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  // R6：消费后端透出的 purging 占用标记 —— 在飞 purge（计数 0 + purging:true）时正文
  // 其实完好，旧文案「正文已部分清除（0 章待清）」语义错误；purge 字段缺失（老数据/
  // 游标残留）也不再显示「undefined 章待清」。
  sub.textContent = b.restorable
    ? `删除于 ${when} · ${b.chapterCount} 章`
    : b.purging && !b.purge
      ? '正在彻底删除，暂不可恢复'
      : b.purge
        ? `正文已部分清除（${b.purge} 章待清），无法恢复`
        : '正文已部分清除，无法恢复';
  info.appendChild(t);
  info.appendChild(sub);
  row.appendChild(info);
  const acts = document.createElement('div');
  acts.className = 't-acts';
  if (b.restorable) {
    // 保留期徽章：还剩几天可恢复（≤3 天红色警示）——免去用户心算保留期限
    const left = Math.max(0, trashDays - Math.floor((Date.now() - (b.deletedAt || 0)) / 86400000));
    const ttl = document.createElement('span');
    ttl.className = 'ttl-badge' + (left <= 3 ? ' warn' : '');
    ttl.textContent = left > 0 ? `剩 ${left} 天` : '即将清除';
    acts.appendChild(ttl);
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'ghost';
    restore.textContent = '恢复';
    restore.addEventListener('click', async () => {
      if (restore.disabled) return; // #144 P3：防连点 —— 恢复在飞时再点会重复 POST
      restore.disabled = true;
      try {
        await api.restore(b.id);
        toast('已恢复', 1400);
        await loadTrash();
      } catch (e) {
        if (handleAuth(e)) return;
        restore.disabled = false; // 失败放行重试（成功则列表已重建，无需还原）
        toast('恢复失败：' + (e.message || e), 2500);
      }
    });
    acts.appendChild(restore);
  }
  const purge = document.createElement('button');
  purge.type = 'button';
  purge.className = 'ghost';
  purge.textContent = '彻底删除';
  purge.addEventListener('click', () => purgeOne(b));
  acts.appendChild(purge);
  row.appendChild(acts);
  return row;
}

async function purgeOne(b) {
  if (!(await confirmModal(`彻底删除《${b.title}》？正文与原件将一并清除，无法恢复。`, '彻底删除'))) return;
  // 多章书要跑多轮 DELETE：挂上忙态遮罩防重入 —— 否则循环期间用户可再点「彻底删除/恢复」，
  // 形成两条并发的 purge/restore 请求流（toast 语义混乱、后到者覆盖先到者的 UI 态）
  busy(0.1, '正在彻底删除…');
  try {
    let remaining = 1;
    let total = 0; // 首次响应的 remaining 已是「删完这一轮后」的剩余量 → 总数要 +1（同 clearTrashFlow）
    let guard = 0;
    while (remaining > 0 && guard++ < 1000) {
      const r = await api.purgeTrash(b.id);
      remaining = r.remaining || 0;
      // P3-18：千章回收站要跑上千轮，旧实现全程只 busy(0.1) 一次 —— 进度条一动不动，
      // 用户以为卡死。这里按剩余量推进（到 99% 封顶，只有真删完才显示完成）。
      if (!total) total = Math.max(remaining + 1, 1);
      busy(Math.min(0.99, Math.max(0.05, 1 - remaining / total)), remaining ? `正在彻底删除…剩余 ${remaining} 项` : '完成');
    }
    toast(remaining ? '删除未完成，请重试' : '已彻底删除', 1400);
    await loadTrash();
  } catch (e) {
    if (handleAuth(e)) return;
    toast('删除失败：' + (e.message || e), 2500);
  } finally {
    busyDone();
  }
}

async function clearTrashFlow() {
  if (!(await confirmModal('清空回收站？所有书籍正文将彻底删除，无法恢复。', '清空'))) return;
  try {
    busy(0.1, '正在清空…');
    let remaining = 1;
    let total = 0; // 首次返回的剩余量即总数：此前 hardcode /10，书多时进度条全程卡在 5%
    let guard = 0;
    while (remaining > 0 && guard++ < 1000) {
      const r = await api.clearTrash();
      remaining = r.remaining || 0;
      // 后端每轮清 1 本再返回 remaining（router.js apiTrashClear：remaining = trash.books.length - 1），
  // 所以首次响应里的 remaining 已是「清完 1 本后」的剩余数，直接当总数会少算 1 本、进度条从
  // 5% 起步且永远到不了 100%（2026-10-06 审计 P3）。
  if (!total) total = Math.max(remaining + 1, 1);
      busy(Math.min(0.99, Math.max(0.05, 1 - remaining / total)), remaining ? `清空中…剩余 ${remaining} 本` : '完成');
    }
    toast(remaining ? '清空未完成，请重试' : '回收站已清空', 1500);
    await loadTrash();
  } catch (e) {
    if (handleAuth(e)) return;
    toast('清空失败：' + (e.message || e), 2500);
  } finally {
    busyDone();
  }
}

/* ================= 上传流程 ================= */

// 上传会话状态（会话对象 / uploading / importing / createdId / rawInflightReq）
// 统一由 upload/session.js 持有：本文件只通过它的 API 读写，不再有模块级裸变量。
// 会话对象形状：{ title, bytes, preview, updating:null|{id,op,book}, keepRaw }

