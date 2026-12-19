/* reader.js — 双端阅读器（桌面：左目录+右正文 / 手机：沉浸滚读）
 * 滚读 + 进度（8s 节流 / 切后台立即存 / 离线入队回网上送）+ 目录分页 + 4 主题/字号
 * + 键盘导航（桌面）+ 上下工具栏常驻 + 预取 + PWA 离线兜底 + 导出
 */
import { api, local, fetchChaptersAll, ApiError } from './store.js';
import { offline, bindOnlineFlush } from './offline.js';
import { busy, busyDone } from './ui.js';
import { exportBookTxt } from './exporter.js';

const THEMES = [
  { key: 'paper', name: '羊皮纸', bg: '#f6f1e5', fg: '#3b3424' },
  { key: 'white', name: '白', bg: '#ffffff', fg: '#26262a' },
  { key: 'green', name: '护眼绿', bg: '#dcecdd', fg: '#223324' },
  { key: 'night', name: '夜间', bg: '#16181c', fg: '#b8bec6' },
];
const DEFAULT_THEME_COLOR = '#20242c'; // 与 index.html 的 meta name="theme-color" 初始值一致
const FONT_OPTIONS = [
  { key: 'serif', name: '宋体' },
  { key: 'sans', name: '黑体' },
];
// 桌面版心宽度三档（手机不显示该行：屏宽本来就不会触到 max-width 上限）
const WIDTH_OPTIONS = [
  { key: 'narrow', name: '窄' },
  { key: 'normal', name: '标准' },
  { key: 'wide', name: '宽' },
];

const TOC_PAGE = 50; // 目录分页（移动抽屉 / 桌面侧栏各自独立）
let tocQuery = ''; // 移动抽屉搜索词；空串＝正常分页目录
let progressRaf = 0; // 章内滚动时合并进度线重绘
let progressPaintKey = ''; // 只在章号/总章数变化时更新 aria，滚动只改填充宽度
let progressTextKey = ''; // 底栏「第 x/y 章 · 本章 n%」只在文案变化时写（按整数百分比节流）
let helpReturnFocus = null; // 快捷键说明浮层的焦点宿主：关闭时还回去

const state = {
  book: null,
  chapters: [],
  cur: 0,
  cache: new Map(),
  inflight: new Map(), // 进行中的章节请求：同章并发合并，翻章可搭后台预取的顺风车
  toc: { draw: TOC_PAGE, side: TOC_PAGE }, // 两个目录容器各自的已渲染量
  dirty: false,
  lastSave: 0,
  failedIdx: null, // 加载失败的章（下标）：失败章不算「读到」，切后台/滚动不得把进度写过去
  renderPending: false, // 正在取正文/替换 DOM：此时 art 里的加载占位不算正文，比例不可测
  renderRestoring: false, // 已替换 DOM、正在 rAF 恢复滚动位置：恢复前滚动值仍是 0
  renderSeq: 0, // 渲染令牌：迟到的旧渲染不得清掉新渲染的 pending
  pref: { ...defaultPref(), ...local.getPref() },
};

const CACHE_MAX = 40; // 内存章缓存条数上限（LRU，防千章书无限膨胀）
const CACHE_MAX_CHARS = 4 * 1024 * 1024; // 总字符上限（P3-15）：40 章 × 单章 2 MB 的条数上限 = 80 MB 常驻

function defaultPref() {
  // tapPage：触屏轻点正文翻一屏（默认开）。关掉后恢复纯上下滑动，
  // 点击正文只负责收起浮层 —— 每个人翻页习惯不同，开关留在阅读设置里。
  // keepAwake：阅读时保持屏幕常亮（Screen Wake Lock，默认开；关闭后照常读，只是会按系统时间熄屏）。
  // width：桌面版心宽度 narrow / normal / wide。
  // zen：沉浸阅读（隐藏上下工具栏，手机端 Aa 面板可选；右下角保留退出按钮）。
  return { fs: 18, lh: 1.95, theme: 'paper', ff: 'serif', tapPage: true, keepAwake: true, width: 'normal', zen: false };
}

/* ---------- DOM ---------- */
let els = {};
let onNav = null;
let onExpire = null; // 会话过期收敛回调（app.js 注入）—— reader 不 import app.js（避免环依赖）
let onShowView = null; // 视图切换出口（app.js 注入，P1-4）—— 同上，避免环依赖
let onOpened = null; // 阅读页已经揭出（app.js 注入）：系统返回键要立刻有历史层可消费
const mqDesktop = () => matchMedia('(min-width: 900px)').matches;
const mqCoarse = () => matchMedia('(pointer: coarse)').matches; // 触屏：轻点翻页/进度线不渲染同一条判据

let flushBound = false;

/** app.js Boot 时注入：401 的统一出口（expireSession → finishLogout）。
 *  #145 P2-3：reader 内的下载/导出/翻章以前对 401 只透传英文 'unauthorized'，
 *  会话已死重试永远失败、用户被困阅读器。现在统一「中文提示 + 收敛到登录页」。 */
export function setOnExpire(fn) {
  onExpire = fn;
}

/** app.js 注入：视图切换的唯一出口（R150 P1-4）。
 *  openBook 尾部原本自己 `els.root.classList.remove('hidden')` —— 绕过 showView 就意味着
 *  其它视图的 hidden 不会被补回去，阅读页与书架/上传页纵向同屏（.view 是 height:100% 流式布局）。 */
export function setShowView(fn) {
  onShowView = fn;
}

/** 会话已死的统一处置：提示 + 收敛（不跳转的提示等于没修 —— 重试永远不会成功）。
 *  #145 R13：**幂等**。401 天然成串到达（并行请求、连点重试、翻章 + 进度对账同时失败），
 *  收敛入口放开到 renderChapter 之后更明显（goto 那条 catch 还会再调一次）—— 重复走
 *  finishLogout 本身无害但会重复 clearAll/建 IndexedDB 事务，且让「一次过期 = 一次收敛」
 *  这个语义变得没法讲。openBook 里重新武装（进入阅读器＝新的会话尝试）。 */
let expiredOnce = false;
function sessionExpired() {
  showTip('会话过期，请重新登录', 2000);
  if (expiredOnce) return;
  expiredOnce = true;
  if (onExpire) onExpire();
}

export function bindReader(root, navCb, openedCb = null) {
  els = {
    root,
    topTitle: root.querySelector('#readTopTitle'),
    scroll: root.querySelector('#readScroll'),
    art: root.querySelector('#readArt'),
    side: root.querySelector('#readSide'),
    sideTitle: root.querySelector('#sideTitle'),
    sideOpen: root.querySelector('#sideOpen'),
    sideOpenTitle: root.querySelector('#sideOpenTitle'),
    sideList: root.querySelector('#sideTocList'),
    sideMore: root.querySelector('#sideTocMore'),
    drawer: root.querySelector('#tocDrawer'),
    drawerList: root.querySelector('#tocList'),
    tocTitle: root.querySelector('#tocTitle'),
    tocMore: root.querySelector('#tocMore'),
    tocSearch: root.querySelector('#tocSearch'),
    tip: root.querySelector('#readTip'),
    prog: root.querySelector('#readProg'),
    progFill: root.querySelector('#readProgFill'),
    readPos: root.querySelector('#readPos'),
    more: root.querySelector('#readMore'),
    moreBtn: root.querySelector('#readMoreBtn'),
    offlineDownloadLabel: root.querySelector('#offlineDownloadLabel'),
    offlineState: root.querySelector('#offlineState'),
    offlineDelete: root.querySelector('#offlineDelete'),
    btnPrev: root.querySelector('[data-act="prev"]'),
    btnNext: root.querySelector('[data-act="next"]'),
    prefPanel: root.querySelector('#prefPanel'),
    ppFs: root.querySelector('#ppFs'),
    ppLh: root.querySelector('#ppLh'),
    ppFsRange: root.querySelector('#ppFsRange'),
    ppFsMinus: root.querySelector('#ppFsMinus'),
    ppFsPlus: root.querySelector('#ppFsPlus'),
    ppTap: root.querySelector('#ppTap'),
    ppAwake: root.querySelector('#ppAwake'),
    ppZen: root.querySelector('#ppZen'),
    ppLhRange: root.querySelector('#ppLhRange'),
    ppFonts: root.querySelector('#ppFonts'),
    ppWidths: root.querySelector('#ppWidths'),
    ppThemes: root.querySelector('#ppThemes'),
    help: root.querySelector('#readHelp'),
    ver: root.querySelector('#readVer'),
  };
  onNav = navCb;
  onOpened = typeof openedCb === 'function' ? openedCb : null;
  root.addEventListener('click', (e) => {
    syncWakeLock(); // 点击本身就是用户手势：Safari 要求 wakeLock.request 出自用户激活，这里补一次申请
    const ff = e.target.closest('[data-ff]');
    if (ff) {
      setFontFamily(ff.dataset.ff);
      return;
    }
    const th = e.target.closest('[data-th]');
    if (th) {
      setTheme(th.dataset.th);
      return;
    }
    const rw = e.target.closest('[data-rw]');
    if (rw) {
      setWidth(rw.dataset.rw);
      return;
    }
    // 快捷键说明开着时，点浮层外任意处先收起它（按钮本身的动作照常执行）。
    // 注意：target === root（整行分页底部露出的留白）必须留给下面的 onTapPage 统一处理 ——
    // 这里先 closeHelp 会让 onTapPage 的 hadLayer 变成 false，变成「关帮助 + 顺手翻一屏」。
    if (els.help && !els.help.classList.contains('hidden') && e.target !== els.root && !(e.target.closest && e.target.closest('#readHelp'))) {
      closeHelp();
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) {
      // 整行分页把 #readScroll 底部临时收窄后，露出的那一截是 #view-read 自身底色
      // （target === root）。这里统一交给 onTapPage：它先按「浮层还开着」判定只关浮层、
      // 不翻页 —— 不能再另挂一个 root 监听去转发（主委托先把 more 关了，转发时 hadLayer
      // 已变 false，关菜单会顺带翻一页）。
      if (e.target === els.root) onTapPage(e);
      else closeMore(); // 点正文/工具栏空白处：把「更多」也收起（设置面板与目录另有处理）
      return;
    }
    const act = btn.dataset.act;
    if (act === 'prev') goto(state.cur - 1);
    else if (act === 'next') goto(state.cur + 1);
    else if (act === 'toc') (mqDesktop() ? toggleSide : openToc)();
    else if (act === 'tocClose') closeToc();
    else if (act === 'back') {
      closeToc();
      closePref();
      closeMore();
      // 出口落盘：滚动保存是 8s 节流，而 onNav 立刻 closeReader（清掉 state.book）→ 之后所有
      // 写入路径失效。少这一次保存，丢的不是「8 秒的滚动量」，而是**最后一次节流保存之后的
      // 全部位置**：翻到新章后 8 秒内滚到 90% 就点返回，云端仍是「本章 0%」。
      saveProgress();
      // 带上书 id：宿主据此把刚落盘的本地进度合并进书架并立即重绘（见 app.js syncLocalProg），
      // 不用等 /api/books 往返就能看到书架排序位置前进。
      if (onNav) onNav(state.book ? state.book.id : '');
    }
    else if (act === 'pref') togglePref();
    else if (act === 'prefClose') closePref();
    else if (act === 'more') toggleMore();
    else if (act === 'help') { closeMore(); toggleHelp(); }
    else if (act === 'helpClose') closeHelp();
    else if (act === 'zenExit') setZen(false);
    else if (act === 'download') { closeMore(); downloadCurrent(); }
    else if (act === 'offlineDelete') { closeMore(); deleteOffline(); }
    else if (act === 'export') { closeMore(); exportCurrentText(); }
  });
  // 桌面侧栏
  root.querySelector('#sideClose').addEventListener('click', () => collapseSide());
  els.sideOpen.addEventListener('click', () => expandSide());
  els.sideMore.addEventListener('click', () => {
    state.toc.side += TOC_PAGE;
    fillToc(els.sideList, state.toc.side);
    els.sideMore.classList.toggle('hidden', state.chapters.length <= state.toc.side);
  });
  els.tocMore.addEventListener('click', () => {
    state.toc.draw += TOC_PAGE;
    fillToc(els.drawerList, state.toc.draw);
    els.tocMore.classList.toggle('hidden', state.chapters.length <= state.toc.draw);
  });
  // 目录搜索：章名过滤与「第 N 章」跳转都只查内存里的章表，不发请求。
  if (els.tocSearch) {
    els.tocSearch.addEventListener('input', () => {
      tocQuery = els.tocSearch.value.trim();
      renderDrawerToc();
    });
    els.tocSearch.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const first = els.drawerList.querySelector('.toc-item');
      if (!first) return;
      e.preventDefault();
      first.click();
    });
  }
  // 设置面板滑杆：拖动实时预览（值域与钳制在 setFontSize/setLineHeight 内）。
  // 拖动期间锁定同一个章内比例：每个 input 都重新取 curRatio 的话，上一次重排尚未恢复
  // 滚动位置，锚点会逐帧漂移，最后落点越来越偏。
  if (els.ppFsRange) {
    bindRangeAnchor(els.ppFsRange);
    els.ppFsRange.addEventListener('input', () => setFontSize(els.ppFsRange.value));
  }
  // 触屏上滑杆只有 16px 高、拖不准：两端各给一个 ±1 的步进按钮（与滑杆同一份状态）。
  if (els.ppFsMinus) els.ppFsMinus.addEventListener('click', () => setFontSize(state.pref.fs - 1));
  if (els.ppFsPlus) els.ppFsPlus.addEventListener('click', () => setFontSize(state.pref.fs + 1));
  // 触屏翻页开关：只改一个布尔偏好，点击处理器每次现读，不需要重绑事件。
  if (els.ppTap) els.ppTap.addEventListener('change', () => setTapPage(els.ppTap.checked));
  // 保持亮屏开关：切换即申请/释放 Wake Lock，并落盘。
  if (els.ppAwake) els.ppAwake.addEventListener('change', () => setKeepAwake(els.ppAwake.checked));
  if (els.ppZen) els.ppZen.addEventListener('change', () => setZen(els.ppZen.checked));
  if (els.ppLhRange) {
    bindRangeAnchor(els.ppLhRange);
    els.ppLhRange.addEventListener('input', () => setLineHeight(els.ppLhRange.value));
  }
  bindProgLine();
  // 点正文：关掉设置浮层 / 更多菜单；触屏设备再顺手翻一页。
  // 工具栏已改为常驻，不再轻点隐藏/唤出——原实现把 fixed 工具栏 translateY 滑出屏幕，
  // 但正文区 #readScroll 的 top/bottom 是写死的，滑走后上下反而露出与正文不同色的两条
  // 底带，正文区一点没变大：视觉脏、纯亏。详见 css 里 .read-top/.read-bar 处注释。
  const onTapPage = (e) => {
    // 点到交互元素（按钮/输入框/选择区）不算「轻点正文」
    if (e.target.closest && e.target.closest('button, a, input, textarea, select, .ch-retry')) return;
    // 浮层开着时，这一下只负责收起浮层：不能再顺手翻页，否则「关面板」会带着跳一屏。
    // drawer 也计入（它是全屏层，理论上点不到正文；算进来是为了将来改成半屏抽屉时不漏）。
    const hadLayer =
      (els.more && !els.more.classList.contains('hidden')) ||
      (els.prefPanel && !els.prefPanel.classList.contains('hidden')) ||
      (els.drawer && !els.drawer.classList.contains('hidden')) ||
      (els.help && !els.help.classList.contains('hidden'));
    closeMore();
    if (els.prefPanel && !els.prefPanel.classList.contains('hidden')) closePref();
    if (els.help && !els.help.classList.contains('hidden')) closeHelp();
    if (hadLayer) return;
    // 设置里关掉「触屏轻点翻页」：回到纯上下滑动。点击正文仍然只负责收起浮层（上面已做），
    // 不再翻屏、也不接管双击缩放（touch-action 只在 .tap-page 上关）。
    if (state.pref.tapPage === false) return;
    // 触屏轻点翻页：左侧 22% 上一页，其余区域下一页（拇指落在哪都能前进，回退留一条窄边）。
    // 只在触屏生效：桌面鼠标点击正文维持原样（没有「点一下跳一屏」的预期，
    // 且拖选文字后松手也会派发 click，容易误翻）。滚动不会产生 click，天然不冲突。
    if (!mqCoarse() && e.pointerType !== 'touch') return;
    // 正在换章加载：此刻 art 里还是旧章/占位，连点会把 state.cur 连着推两章。
    if (state.renderPending) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed && String(sel).trim()) return; // 正在选字/复制：不翻页
    const r = els.scroll.getBoundingClientRect();
    const back = e.clientX - r.left < r.width * 0.22;
    const el = els.scroll;
    const atTop = el.scrollTop <= 1;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    // 章首/章末的轻点不再「点了没反应」：往回越过章首 → 上一章末屏；越过章末 → 下一章首屏。
    // goto 自带「已经是第一章/最后一章」的提示，一屏到底的短章也走这里。
    if (!back && atBottom) { goto(state.cur + 1); return; }
    if (back && atTop) { goto(state.cur - 1, 1); return; }
    page(back ? -1 : 1);
  };
  els.scroll.addEventListener('click', onTapPage);
  // 快捷键说明是 aria-modal 浮层：Tab 只在浮层内循环，别落回背后的工具栏/正文。
  if (els.help) {
    els.help.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const focusables = Array.from(els.help.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter((el) => !el.disabled);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!els.help.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
  }
  // 收窄后底部留白（target === #view-read）的转发在 bindReader 开头的主点击委托里
  // 统一走 onTapPage（与正文点击同一条路径、同一份 hadLayer 判定）。
  els.scroll.addEventListener('scroll', onScroll);
  // visibilitychange 两个方向都要管（转后台落盘、转前台与服务端对账），故与 pagehide 分开绑：
  // pagehide 只有「离开」一个含义，继续用 onHidden。
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', onHidden);
  window.addEventListener('keydown', onKey);
  // 阅读中窗口跨断点：桌面 ⇄ 手机 自动切换侧栏显隐
  matchMedia('(min-width: 900px)').addEventListener?.('change', (e) => {
    if (!els.side) return;
    const on = e.matches;
    els.side.classList.toggle('hidden', !on);
    if (on && state.book) {
      els.root.classList.remove('side-collapsed');
      renderSideToc();
      requestAnimationFrame(() => scrollSideCur());
    }
  });
  if (!flushBound) {
    flushBound = true;
    bindOnlineFlush((id, p) => api.putProgress(id, p));
  }
}

/* ---------- 打开一本书 ---------- */
let openSeq = 0; // 递增令牌：只有最新一次 openBook 允许写 state/渲染

/** 关闭阅读器（返回书架时由 app.js 调用）：清空 state.book，让 saveProgress/onScroll 彻底停写。
 * 漏掉这一步的话，返回书架后切后台仍会走到 saveProgress —— 那时正文区已 display:none，
 * 比例读到 0，把云端「末章 + 读完比例」覆盖成「末章 0%」（跨设备跳回章首、已读完翻回在读）。
 * 同时推进 openSeq：作废任何仍在途的 openBook，否则它 await 回来会重新把 state.book 填上。 */
export function closeReader() {
  openSeq++;
  state.book = null;
  state.chapters = [];
  state.cur = 0;
  state.failedIdx = null;
  state.renderPending = false;
  state.renderRestoring = false;
  state.renderSeq++;
  state.cache.clear();
  state.inflight.clear();
  state.lastSave = 0;
  // #144 P3：正文区一并清空 —— 换书窗口（openBook 的 meta/进度还在拉）里旧书正文仍挂着，
  // 新书渲染完成前用户会先看到上一本书的正文闪现。openBook 渲染前会重填，无需保留。
  els.art.innerHTML = '';
  resetPageLayout(); // 整行分页缓存与收窄高度都是上一本书的，一并复位
  progressTextKey = ''; // 底栏百分比文本跟着下一本书重新写
  releaseWake(); // 离开阅读页即释放亮屏（不把常亮带进书架/登录页）
  progConfirmIdx = -1; // 确认态跨书残留的话，新书里第一次轻点进度线就会直接跳章（违反「轻点只预览」契约）
  // P2-9：设置面板与目录抽屉必须跟着关。旧实现只清 state 与正文：阅读中调完字号直接点返回，
  // 面板的「已展开」状态留在 DOM 上 → 开下一本书时它自己弹出来；抽屉里还挂着上一本书的
  // 目录（共享设备上的隐私残留，与 #144 P3 同一类问题）。
  closePref();
  closeToc();
  closeMore();
  closeHelp();
  tocQuery = '';
  typographyAnchor = null;
  if (els.tocSearch) els.tocSearch.value = '';
  if (progressRaf) { cancelAnimationFrame(progressRaf); progressRaf = 0; }
  setOfflineState(false);
  if (els.drawerList) els.drawerList.innerHTML = '';
  if (els.sideList) els.sideList.innerHTML = '';
  if (els.topTitle) els.topTitle.textContent = '';
  if (els.sideTitle) els.sideTitle.textContent = '';
  if (els.tocTitle) els.tocTitle.textContent = '';
  if (els.sideOpenTitle) els.sideOpenTitle.textContent = '目';
  els.root.dataset.book = '';
  state.toc = { draw: TOC_PAGE, side: TOC_PAGE };
  setThemeColor(DEFAULT_THEME_COLOR); // 离开阅读页：把浏览器/PWA 顶栏恢复成站点深色
}

export async function openBook(id) {
  const seq = ++openSeq;
  expiredOnce = false; // #145 R13：进入阅读器＝一次新的会话尝试 → 重新武装 401 收敛（见 sessionExpired）
  // 并行取「书目」与「进度」（2026-11-03 全站审计）：两者互不依赖，串行等于白多一个往返
  // （移动网络 200–600ms），而这段时间用户盯着的是书架 —— 阅读页还没揭，点完书卡像「没反应」。
  // 重试语义保持不变：第一次失败再试一次，两次都失败才算「读到 null」（→ failed 基线，拦下写）。
  // 注意：这里 catch 成 null 而非抛出 —— 401 的收敛由下面的 meta 请求负责（meta 先 await），
  // 这条支路即使拿到 401 也只是「基线未知」，不会把用户踢出去两次。
  const progP = api
    .getProgressStrict(id)
    .catch(() => api.getProgressStrict(id).catch(() => null));
  let meta;
  try {
    meta = await api.bookMeta(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw e;
    // 4xx（已软删 404 / 更新中 409）必须如实抛给调用方；只有网络错误/5xx 才回退离线缓存，
    // 否则已删除的书仍能从 IndexedDB 打开。
    if (e instanceof ApiError && e.status < 500) throw e;
    const off = await offline.getBook(id).catch(() => null);
    if (off) meta = { ...off, id }; // IndexedDB 记录只存 bookId，补齐 id 供后续取章
    else throw e;
  }
  if (seq !== openSeq) return; // meta 等待期间用户已开了别的书：本次打开整体作废
  if (!meta.chapters || !meta.chapters.length) throw new Error('这本书还没有可读章节');

  // 恢复进度（本地 / 云端均为 1-based 章节号，取较新；0/-1 视为未读首章）。
  // ⚠️ 顺序要紧：进度取回之后再落 state —— 若先落 state 再 await，期间用户点返回
  // （closeReader 已把 state.book 置 null）会被这次 await 回来重新填上，白修一场。
  // 统一走模块级 clampChapter（P3-14）：旧实现在这里少一个 Math.floor —— 本地镜像若出现
  // ch: 2.5（老版本脏数据 / 半同步），chapters[2.5] 是 undefined，打开书直接失败。
  const clampCh = (x) => clampChapter(x, meta.chapters.length);
  let ch = 0;
  let ratio = 0;
  const lp = local.getProg(id);
  const localAt = Number(lp && (lp.baseAt ?? lp.updatedAt)) || 0;
  // baseAt 可以是 0（服务端确认「没有进度」），不能用 `localAt` 的真值性判断本地有没有进度：
  // 离线读完第一章后 baseAt=0 是合法状态，漏掉它会让服务端空进度把本地位置盖回第 1 章 0%。
  if (lp && Number.isFinite(Number(lp.ch)) && (Number(lp.ch) > 0 || Number(lp.ratio) > 0)) {
    ch = clampCh((lp.ch || 1) - 1);
    ratio = lp.ratio || 0;
  }
  // 严格版（不吞错）：读不到 与 服务端「没有进度」必须分开——OCC 基线只能来自「真的读到了」，
  // 把读失败当成「服务端没有进度」会让这台设备的首次写入被服务端判成「拿旧认知来写」永久拒掉。
  // 请求在函数入口就已经发出（与 meta 并行），这里只剩等待；失败语义与重试次数不变。
  // 两次都失败则置 failed 基线（drainProgress 会拦下云端写，见下），绝不降级成「无基线写」。
  const sp = await progP;
  if (seq !== openSeq) return; // 进度请求等待期间已切书/已关闭：整次打开作废（state 尚未落，无需清理）
  // 语义单点：读失败 → failed 基线（known:false）；读到（哪怕只是 EMPTY_PROG）→ known 基线
  if (sp) progBases.set(id, progBaseline(id, sp));
  else progBases.set(id, { id, at: 0, known: false, failed: true });
  if (sp && sp.updatedAt && Number.isFinite(sp.ch) && sp.updatedAt > localAt) {
    ch = clampCh((sp.ch || 1) - 1);
    ratio = sp.ratio || 0;
    // 把服务端时间写进本地镜像：下次比较在同一个时间轴上，不再拿客户端时钟去比服务端时间。
    local.setProg(id, {
      ch: sp.ch || 1,
      ratio: sp.ratio || 0,
      updatedAt: Number(sp.updatedAt),
      baseAt: Number(sp.updatedAt),
    });
  }

  state.book = meta;
  state.chapters = meta.chapters.map((c, i) => ({ ...c, i }));
  state.cache.clear();
  state.inflight.clear();
  state.cur = ch;
  state.failedIdx = null;
  state.renderPending = false;
  state.renderRestoring = false;
  state.renderSeq++;
  state.toc = { draw: TOC_PAGE, side: TOC_PAGE };
  tocQuery = '';
  typographyAnchor = null;
  if (els.tocSearch) els.tocSearch.value = '';

  els.topTitle.textContent = meta.title;
  els.sideTitle.textContent = meta.title;
  els.sideOpenTitle.textContent = Array.from(meta.title || '目')[0];
  // 桌面：展开目录侧栏；移动端保持隐藏（走抽屉）
  const desktop = mqDesktop();
  els.side.classList.toggle('hidden', !desktop);
  els.root.classList.toggle('side-collapsed', !desktop);
  els.root.dataset.book = id;
  // 视图只由宿主一处控制（P1-4）：裸 remove('hidden') 不会给别的视图补 hidden
  if (onShowView) onShowView('read');
  else els.root.classList.remove('hidden');
  wakeRetryAt = 0;
  syncWakeLock(); // 阅读页可见即申请常亮（偏好关闭 / 浏览器不支持时为空操作）
  // 阅读页一旦可见就压历史层：不能等 renderChapter 的 network 往返完成——
  // 弱网下这几秒按系统返回键会直接退出 PWA（P0 时序缺口）。
  if (onOpened) {
    try {
      onOpened(id);
    } catch {
      /* 历史层失败不能阻断开书；app.js 的 openRead 仍会在成功后补一次 */
    }
  }
  renderDrawerToc();
  if (desktop) {
    renderSideToc();
    requestAnimationFrame(() => scrollSideCur());
  }
  applyPref();
  refreshOfflineState(id).catch(() => {}); // 状态晚到不阻塞正文；换书/登出由函数内 id 守卫丢弃
  await renderChapter(ch, ratio);
}

async function renderChapter(idx, restoreRatio) {
  // 令牌：本次渲染归属哪本书。守卫必须同时比「书」与「章」——只比章号时，甲书第 5 章的迟到
  // 响应会在「已切到乙书、且乙书恰好也停在第 5 章」时穿透：甲的正文渲染进乙，随后按甲正文的
  // 滚动量写乙的进度；失败的那一路更糟——把 failedIdx 置成乙的当前章，之后彻底停写乙的进度。
  const book = state.book;
  if (!book) return; // 已被 closeReader 关闭：迟到的渲染请求直接作废
  if (idx < 0 || idx >= state.chapters.length) return;
  const renderToken = ++state.renderSeq;
  state.cur = idx;
  state.failedIdx = null; // 新一次渲染先按「会成功」处理，失败路径再标记
  state.renderPending = true;
  state.renderRestoring = false;
  updateProgressLine(); // 章号此刻已定，成功/失败两路都该反映当前位置
  els.art.innerHTML = '';
  resetPageLayout(); // 换章后行位置全变：旧缓存/旧收窄不能带进新章
  const ch = state.chapters[idx];
  // 未命中内存缓存时先摆一句「正在载入…」（2026-11-03 全站审计）：正文区上面已经清空，
  // 旧实现在这个往返里就是一块空白 —— 预取只覆盖前向两章，往回翻 / 跳章 / 弱网都会命中这条路径，
  // 用户看到的是「点了目录，屏幕白了一下」而不是「在加载」。命中缓存时不插，避免闪一下。
  if (!state.cache.has(book.id + '#' + ch.key)) {
    const wait = document.createElement('p');
    wait.className = 'muted ch-loading';
    wait.textContent = '正在载入本章…';
    els.art.replaceChildren(wait);
  }
  let text;
  try {
    text = await loadChapter(idx);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      // #145 R13：401 在这里**自己**收敛，不再指望调用方。renderChapter 有三个调用方，只有
      // goto（895）收敛；另外两个是「静默重绘」路径 —— 重试按钮（284）与跨设备对账（814）都以
      // `.catch(() => {})` 收尾，抛出去的 401 被吃掉：正文区已在上面清空（401 分支又在重试提示
      // 之前 throw），用户看到的是空白正文 + 一句提示，人还困在阅读器里，点多少次「重试」都不会
      // 成功。收敛放这里 = 三个调用方一次全覆盖（重复触发由 sessionExpired 幂等去重）；throw 保留，
      // 供 goto/日志继续拿得到 401 这个事实。
      sessionExpired();
      if (state.book === book && state.cur === idx && state.renderSeq === renderToken) {
        state.renderPending = false;
      }
      throw e;
    }
    // 等待期间用户已翻到别的章 / 换了书：本次失败作废（否则重试提示会盖在新章正文上）
    if (state.book !== book || state.cur !== idx || state.renderSeq !== renderToken) return;
    // 失败章标记：saveProgress 见到「当前章＝失败章」一律跳过——否则切后台会把
    // 进度写成「读到该章 0%」，覆盖掉此前的真实位置（跨设备打开会跳错章）
    state.failedIdx = idx;
    state.renderPending = false; // 占位/重试提示都不是正文，比例不可测
    // 网络失败且无离线缓存：给出可点的重试入口（文案与行为对齐）
    const retry = document.createElement('p');
    retry.className = 'ch-retry';
    retry.textContent = '本章加载失败，点按重试';
    retry.addEventListener('click', () => {
      retry.textContent = '重试中…';
      renderChapter(idx, 0).catch(() => {});
    });
    els.art.replaceChildren(retry);
    return;
  }
  // 加载是异步的：若等待期间用户已翻到别的章（快速连点「下一章」/目录连点），
  // 本次结果直接作废——否则会出现「显示的是旧章正文，而 state.cur 与随后落盘的
  // 进度却记的是新章」，既错位又会把云端进度写坏。
  if (state.book !== book || state.cur !== idx || state.renderSeq !== renderToken) return;
  const docFrag = renderParas(text, els.art, makeChHead(idx));
  docFrag.appendChild(makeChEnd(idx));
  els.art.replaceChildren(docFrag);
  // 这里不再重复 resetPageLayout：进入本章时（fetch 前）已清过缓存与收窄，renderPending 期间
  // page()/fitChapterTop 都被拦住，不可能有人再施加收窄；行缓存 key 又含 art.scrollHeight，
  // 新正文天然未命中旧缓存。
  state.renderPending = false;
  // 翻章淡入：消除内容瞬间替换的生硬感（重排触发重播动画；系统减动效时 CSS 侧自动关闭）
  els.art.classList.remove('fade-in');
  void els.art.offsetWidth;
  els.art.classList.add('fade-in');
  els.scroll.scrollTop = 0;
  paintProgress(idx, 0);
  if (restoreRatio && restoreRatio > 0) {
    // 恢复滚动到目标比例后再存进度：若在此处（滚动位置仍是 0）就保存，
    // 会把云端进度比例覆盖成 0（章节号对、比例丢——跨设备打开会跳回章首）
    state.renderRestoring = true;
    requestAnimationFrame(() => {
      // 迟到帧守卫（L11）：后台标签页会暂停 rAF，切回时这一帧可能落在用户已翻过去的新章上，
      // 把新章的滚动位置按旧章的 restoreRatio 拽走。判据与渲染守卫一致（书 + 章）。
      if (state.book !== book || state.cur !== idx || state.renderSeq !== renderToken) return;
      const el = els.scroll;
      el.scrollTop = restoreRatio * (el.scrollHeight - el.clientHeight) || 0;
      state.renderRestoring = false;
      // 按比例落到的位置未必在行边界：吸附到整行并收窄底部，首屏上下不挂半截行。
      snapViewportToLines();
      const r = curRatio();
      paintProgress(idx, r === null ? restoreRatio : r);
      saveProgress();
    });
  } else {
    saveProgress(); // 翻章即同步云端（一章一次写，频率低）：保证「最近阅读」排序跨设备准确
    // 章首第一页：底部若会裁到半行，等一帧布局稳定后把视口底对齐到最后一个完整行。
    // 与 restoreRatio 分支走 rAF 同样的迟到守卫（书 + 章 + 渲染令牌）。
    requestAnimationFrame(() => {
      if (state.book !== book || state.cur !== idx || state.renderSeq !== renderToken) return;
      fitChapterTop();
    });
  }
  markCur();
  // 预取后续两章（静默）。为什么不是只 +1：连续翻页是阅读的常态，+1 只够覆盖「紧接着的
  // 那一次」，用户点第二次「下一章」时又要等一个往返。+2 让第二次也命中内存。
  // 命中 state.cache / state.inflight 时零网络（同章并发已合并），整本离线时顺带补写 IDB。
  // 成本边界：只多一次「读一章就退出」场景的预热读；同一 URL 的响应是 immutable，
  // 浏览器缓存命中后不再打 Worker，所以 R2 Class B 不会随翻页次数线性增长。
  for (let k = idx + 1; k <= idx + 2 && k < state.chapters.length; k++) {
    loadChapter(k).catch(() => {});
  }
}

async function loadChapter(idx) {
  // 令牌：本请求归属哪本书。缓存与在途表都按「书 + 章」隔离——章节 key 是位置序（'1'..'N'）
  // 跨书同名，只按 ch.key 索引时：甲书在途的请求会被乙书同章号直接搭上（拿到甲的正文），
  // 甲请求 await 回来还会把自己的正文 cachePut 进乙的内存缓存。离线缓存的 bookId 同理必须在
  // await **之前**取定，否则写进去的是「此刻的书」——甲书正文落进乙书的 IndexedDB 且不自愈。
  const book = state.book;
  if (!book) throw new Error('未打开书籍');
  const ch = state.chapters[idx];
  const ck = book.id + '#' + ch.key;
  const hit = state.cache.get(ck);
  if (hit !== undefined) return hit;
  // 同一章的并发请求合并为一次（翻章/目录跳转撞上后台预取时，直接搭同一请求）
  const pending = state.inflight.get(ck);
  if (pending) return pending;
  const task = (async () => {
    try {
      const t = await api.chapter(book.id, ch.key, book.cleanVer || 1);
      cachePut(ck, t);
      // 若该书已整本离线，顺带更新缓存（用捕获的 book.id，不用 await 之后的 state.book.id）
      offline.cacheChapterIfDownloaded(book.id, ch.key, t).catch(() => {});
      return t;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) throw e;
      // 404（章节已删）/409（书更新中）不能回退本地旧正文；只有网络错误/5xx 才离线兜底。
      if (e instanceof ApiError && e.status < 500) {
        // 404 顺手清掉这一章的离线副本，避免下次再命中已删除正文。
        if (e.status === 404) {
          try { offline.delChapter?.(book.id, ch.key)?.catch(() => {}); } catch { /* 老版本无 delChapter */ }
        }
        throw e;
      }
      const off = await offline.getChapter(book.id, ch.key).catch(() => null);
      if (off != null) {
        cachePut(ck, off);
        return off;
      }
      throw e;
    }
  })();
  state.inflight.set(ck, task);
  try {
    return await task;
  } finally {
    // #144 P3：closeReader 会整表 clear；旧会话任务迟到收尾时若直接 delete(ck)，会把
    // 新会话挂在同一章 key 上的在飞表项误删（同章合并失效、重复请求）。只删仍属于自己的项。
    if (state.inflight.get(ck) === task) state.inflight.delete(ck);
  }
}

/* ---------- 进度线（底栏上沿细线：看全书位置 + 跳章） ----------
 * 手机底栏按钮位已满，故不加按钮：细线同时承担「看进度」与「跳章」。
 * 防误触（2026-09-30）：轻点只预览「第 N 章 · 再点跳转」，CONFIRM_MS 内再点才跳；
 * 拖动维持松手即跳。拖动中只更新浮标文案，松手才真正 goto——拖动不触发渲染，长书也不卡。 */
function paintProgress(idx, ratio = 0) {
  const n = state.chapters.length || 1;
  const i = Math.max(0, Math.min(idx, n - 1));
  const r = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  // 触屏上进度线整条 display:none（见 CSS）：不再逐帧写一个不可见节点的宽度。
  // 章号文本与 aria 仍更新（readPos 在底栏可见，aria 留给外接键盘/读屏的桌面场景）。
  if (els.progFill && !mqCoarse()) els.progFill.style.width = Math.max(0.6, ((i + r) / n) * 100) + '%';
  const key = (i + 1) + '/' + n;
  if (key !== progressPaintKey) {
    progressPaintKey = key;
    if (els.prog) {
      els.prog.setAttribute('aria-valuemax', String(n));
      els.prog.setAttribute('aria-valuenow', String(i + 1));
      // 纯数字在 progressbar 上只会被念成「62%」；章号才是读者关心的信息
      els.prog.setAttribute('aria-valuetext', '第 ' + (i + 1) + ' / ' + n + ' 章');
    }
  }
  // 章内百分比写进底栏按钮（手机进度线隐藏后的常驻进度感知）：按整数百分比节流，
  // 文案没变就不写 DOM。桌面端同样显示，与进度线互为补充。
  const pct = Math.round(r * 100);
  const txtKey = key + '@' + pct;
  if (txtKey !== progressTextKey) {
    progressTextKey = txtKey;
    if (els.readPos) {
      els.readPos.textContent = '第 ' + (i + 1) + '/' + n + ' 章 · ' + pct + '%';
      els.readPos.setAttribute('aria-label', '打开目录，当前第 ' + (i + 1) + ' / ' + n + ' 章，本章 ' + pct + '%');
    }
  }
}

function updateProgressLine(ratio = 0) {
  paintProgress(state.cur, ratio);
  syncStepBtns(state.cur, state.chapters.length); // #147 B：翻页按钮的「到头」状态跟章号一起更新
}

/** 章内滚动时只重绘细线：rAF 合并逐帧 scroll，读一次布局，不写盘。 */
function scheduleProgressVisual() {
  if (!state.book || progressRaf) return;
  progressRaf = requestAnimationFrame(() => {
    progressRaf = 0;
    if (!state.book) return;
    const ratio = curRatio();
    if (ratio !== null) paintProgress(state.cur, ratio);
  });
}

/* #147 B：首/末章的翻页按钮必须看得出「到头了」。
 * 旧实现只在 goto() 里 `if (idx < 0 || idx >= len) return;` —— 按钮看着完全可用、点下去毫无反应，
 * 用户分不清「已经是最后一章」和「界面卡死了」；单章书（实测《荒》）两个箭头全是死键且无任何解释。
 * 用 aria-disabled 而不是原生 disabled：原生 disabled 不派发 click，点下去连提示都没有；
 * aria-disabled 保留可聚焦可点击，由 goto() 的越界分支给出「已经是第一章/最后一章」。 */
function syncStepBtns(i, len) {
  const atFirst = len <= 0 || i <= 0;
  const atLast = len <= 0 || i >= len - 1;
  if (els.btnPrev) els.btnPrev.setAttribute('aria-disabled', atFirst ? 'true' : 'false');
  if (els.btnNext) els.btnNext.setAttribute('aria-disabled', atLast ? 'true' : 'false');
}

/* 进度线轻点确认态（模块级：goto()/closeReader() 要能复位，见各自注释） */
let progConfirmIdx = -1; // 轻点预览挂起的目标章（-1 = 无）。手机误触高发：轻点不再直接跳章
let progConfirmAt = 0; // 挂起时刻：CONFIRM_MS 内再点一次才真正跳，超时懒失效（不占定时器）

function bindProgLine() {
  const p = els.prog;
  if (!p) return;
  let dragging = false;
  let activePid = -1; // 多指防混叠：只认第一个落下的手指。两指先后落在这根 16px 细线上时，
  // 第二指的 down 会覆写判定基线，第一指抬起位移必然 ≥8px → 走「拖动」直达跳章，
  // 防误触对多指形同虚设（2026-10-01 审计实锤）
  let lastTarget = -1; // 拖动中目标章去重：move 是逐像素事件，同章重复写 DOM 会让长书拖动掉帧
  let downX = 0, downY = 0; // 判「轻点」还是「拖动」：抬手位移 < TAP_PX 算轻点
  const TAP_PX = 8;
  const CONFIRM_MS = 2500;
  const targetOf = (e) => {
    const n = state.chapters.length;
    if (!n) return 0;
    const r = p.getBoundingClientRect();
    const t = (e.clientX - r.left) / Math.max(1, r.width); // 可能略微越界，下面夹取
    return Math.max(0, Math.min(n - 1, Math.round(t * (n - 1))));
  };
  const label = (i) => `第 ${i + 1}/${state.chapters.length} 章`;
  // 拖动中提示给足 3s：去重后同章不再重置定时器，时长太短会在停顿时淡出
  const tipFor = (i, ms = 3000) => {
    if (i === lastTarget) return; // 目标章没变 → 不重写文案（逐像素 move 的 DOM 写就去掉了）
    lastTarget = i;
    showTip(label(i), ms);
  };
  p.addEventListener('pointerdown', (e) => {
    if (!state.book || !state.chapters.length) return;
    if (dragging || activePid !== -1) return; // 已有手指在交互：忽略后续手指（多指只认第一根）
    dragging = true;
    activePid = e.pointerId;
    lastTarget = -1;
    downX = e.clientX;
    downY = e.clientY;
    if (Date.now() - progConfirmAt > CONFIRM_MS) progConfirmIdx = -1; // 预览挂起已超时 → 懒过期
    try {
      if (p.setPointerCapture) p.setPointerCapture(e.pointerId); // 移出热区仍能收到 move/up
    } catch {
      /* 个别老 WebView 对已释放的 pointer 抛错：吞掉即可，capture 只是体验优化 */
    }
    tipFor(targetOf(e));
    e.preventDefault(); // 防触发页面滚动（配合 CSS touch-action:none）
  });
  p.addEventListener('pointermove', (e) => {
    if (dragging && e.pointerId === activePid) tipFor(targetOf(e));
  });
  const finish = (e) => {
    if (!dragging || e.pointerId !== activePid) return;
    dragging = false;
    activePid = -1;
    const i = targetOf(e);
    const tap = Math.hypot(e.clientX - downX, e.clientY - downY) < TAP_PX;
    if (!tap) {
      // 拖动是有意识选章：维持「松手即跳」原行为
      progConfirmIdx = -1;
      if (i !== state.cur) goto(i); // 跳章后进度线由 renderChapter 统一刷新
      showTip(label(i), 1200);
      return;
    }
    // 轻点：拇指最易误触的路径 —— 只预览不跳，CONFIRM_MS 内再点一次才真正跳转
    if (progConfirmIdx >= 0) {
      progConfirmIdx = -1;
      if (i !== state.cur) goto(i); // 第二击落在哪就跳哪（第一击只是武装确认态）
      showTip(label(i), 1200);
    } else {
      progConfirmIdx = i;
      progConfirmAt = Date.now();
      showTip(label(i) + ' · 再点跳转', CONFIRM_MS);
    }
  };
  p.addEventListener('pointerup', finish);
  p.addEventListener('pointercancel', (e) => {
    if (e.pointerId !== activePid) return;
    dragging = false;
    activePid = -1;
  });
}

/** 写入章缓存（LRU：命中提升为最新，超上限淘汰最久未读的章）。
 *  P3-15：淘汰判据是「条数 + 总字符」双阈值 —— 只按条数封顶时，40 章 × 单章 2 MB = 80 MB 常驻
 *  （移动端 OOM 诱因），而 3000 字的短章 40 章才 0.1 MB（条数封顶反而过于保守）。
 *  永远保留最新那一章：否则刚读的章会立刻被自己淘汰，翻回上一章又要重下。 */
function cachePut(key, text) {
  state.cache.delete(key);
  state.cache.set(key, text);
  let chars = 0;
  for (const t of state.cache.values()) chars += t.length;
  while (state.cache.size > 1 && (state.cache.size > CACHE_MAX || chars > CACHE_MAX_CHARS)) {
    const oldest = state.cache.keys().next().value;
    if (oldest === undefined) break;
    chars -= (state.cache.get(oldest) || '').length;
    state.cache.delete(oldest);
  }
}

/* 章节头：章名 + 第 x/y 章 + 全文进度（章首计） */
function makeChHead(idx) {
  const len = state.chapters.length;
  const head = document.createElement('header');
  head.className = 'ch-head';
  const h = document.createElement('h2');
  h.textContent = state.chapters[idx].title || ('第' + (idx + 1) + '章');
  const meta = document.createElement('div');
  meta.className = 'ch-meta';
  meta.textContent = `第 ${idx + 1} / ${len} 章 · 全文 ${Math.max(0, Math.min(99, Math.round((idx / len) * 100)))}%`;
  head.appendChild(h);
  head.appendChild(meta);
  return head;
}

/** 章末收束：给滚到正文底部的读者一个不挪拇指就能继续的出口。
 *  末章不生成按钮（生成也没有下一章可跳），只留一句「本章完」。 */
function makeChEnd(idx) {
  const wrap = document.createElement('div');
  wrap.className = 'ch-end';
  const atLast = idx >= state.chapters.length - 1;
  if (atLast) {
    const p = document.createElement('p');
    p.className = 'ch-end-note';
    p.textContent = '本章完 · 已是最后一章';
    wrap.appendChild(p);
    return wrap;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ch-next';
  btn.dataset.act = 'next';
  btn.textContent = '本章完 · 下一章 →';
  wrap.appendChild(btn);
  return wrap;
}

function renderParas(text, target, head) {
  const frag = document.createDocumentFragment();
  if (head) frag.appendChild(head);
  for (const line of String(text).split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const p = document.createElement('p');
    p.textContent = s;
    frag.appendChild(p);
  }
  if (!frag.childNodes.length || frag.childNodes.length === 1) {
    const p = document.createElement('p');
    p.textContent = '（本章无内容）';
    frag.appendChild(p);
  }
  return frag;
}

/* ---------- 目录（移动抽屉 + 桌面侧栏共用渲染） ---------- */
function buildTocItem(i, label) {
  const c = state.chapters[i];
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'toc-item' + (i === state.cur ? ' cur' : '') + (i < state.cur ? ' read' : '');
  b.textContent = label || c.title;
  b.dataset.idx = String(i);
  b.addEventListener('click', () => {
    const fromSide = !!(b.closest && b.closest('#readSide'));
    if (!fromSide) closeToc();
    goto(i);
  });
  return b;
}

function tocEmpty(text) {
  const li = document.createElement('li');
  li.className = 'toc-empty';
  li.textContent = text;
  return li;
}

/** 目录搜索：纯数字/“第 N 章”直接给跳转结果，其余按章名过滤（只查内存，最多 80 条）。 */
function renderTocSearch(q) {
  const ul = els.drawerList;
  ul.innerHTML = '';
  ul.scrollTop = 0;
  const len = state.chapters.length;
  const jump = /^第?\s*(\d+)\s*章?$/.exec(q);
  if (jump) {
    const n = Number(jump[1]);
    if (n >= 1 && n <= len) {
      const li = document.createElement('li');
      li.dataset.idx = String(n - 1);
      const title = state.chapters[n - 1].title || `第 ${n} 章`;
      li.appendChild(buildTocItem(n - 1, `第 ${n} 章 · ${title}`));
      ul.appendChild(li);
    } else {
      ul.appendChild(tocEmpty(`没有第 ${n} 章（共 ${len} 章）`));
    }
    els.tocMore.classList.add('hidden');
    return;
  }
  const needle = q.toLowerCase();
  let hits = 0;
  for (let i = 0; i < len && hits < 80; i++) {
    if ((state.chapters[i].title || '').toLowerCase().includes(needle)) {
      const li = document.createElement('li');
      li.dataset.idx = String(i);
      const title = state.chapters[i].title || `第 ${i + 1} 章`;
      li.appendChild(buildTocItem(i, `第 ${i + 1} 章 · ${title}`));
      ul.appendChild(li);
      hits++;
    }
  }
  if (!hits) ul.appendChild(tocEmpty(`没有找到包含“${q}”的章节`));
  els.tocMore.classList.add('hidden');
}

/** 增量渲染目录到 until（从已有列表末尾续接） */
function fillToc(ul, until) {
  const end = Math.min(until, state.chapters.length);
  const children = ul.children;
  const start = children.length ? Number(children[children.length - 1].dataset.idx) + 1 : 0;
  for (let i = start; i < end; i++) {
    const li = document.createElement('li');
    li.dataset.idx = String(i); // 增量续接时按 li 上的 idx 定位，避免读错层级
    li.appendChild(buildTocItem(i));
    ul.appendChild(li);
  }
}

function renderDrawerToc() {
  // 已加载量只增不减：重开抽屉保留「加载更多」进度，只需保证当前章可见
  state.toc.draw = Math.max(state.toc.draw, TOC_PAGE, state.cur + 1);
  els.tocTitle.textContent = state.book.title;
  if (tocQuery) {
    renderTocSearch(tocQuery);
    return;
  }
  els.drawerList.innerHTML = '';
  fillToc(els.drawerList, state.toc.draw);
  els.tocMore.classList.toggle('hidden', state.chapters.length <= state.toc.draw);
}

function renderSideToc() {
  state.toc.side = Math.max(state.toc.side, TOC_PAGE, state.cur + 1);
  els.sideList.innerHTML = '';
  fillToc(els.sideList, state.toc.side);
  els.sideMore.classList.toggle('hidden', state.chapters.length <= state.toc.side);
}

/** 翻章后同步两处目录的 当前章/已读 高亮 */
function markCur() {
  for (const ul of [els.drawerList, els.sideList]) {
    if (!ul) continue;
    for (const li of ul.children) {
      const item = li.firstElementChild;
      if (!item || !item.dataset || item.dataset.idx === undefined) continue;
      const i = Number(item.dataset.idx);
      item.classList.toggle('cur', i === state.cur);
      item.classList.toggle('read', i < state.cur);
    }
  }
}

/** 桌面侧栏滚动到当前章（保持可视） */
function scrollSideCur() {
  const cur = els.sideList && els.sideList.querySelector('.cur');
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'center' });
}

function openToc() {
  closePref();
  closeMore();
  closeHelp();
  tocQuery = '';
  if (els.tocSearch) els.tocSearch.value = '';
  renderDrawerToc();
  const list = els.drawerList;
  list.scrollTop = 0;
  const item = list.querySelectorAll('.toc-item')[Math.min(state.cur, state.toc.draw - 1)];
  if (item && item.scrollIntoView) {
    setTimeout(() => item.scrollIntoView({ block: 'center' }), 30);
  }
  els.drawer.classList.remove('hidden');
}

function closeToc() {
  els.drawer.classList.add('hidden');
}

/* ---------- 桌面目录侧栏 折叠/展开 ---------- */
function toggleSide() {
  if (els.root.classList.contains('side-collapsed')) expandSide();
  else collapseSide();
}

function collapseSide() {
  closePref();
  els.root.classList.add('side-collapsed');
}

function expandSide() {
  els.root.classList.remove('side-collapsed');
  requestAnimationFrame(() => scrollSideCur());
}

/* ---------- 字号 / 行距 / 字体 / 背景 ---------- */
let appliedTheme = null; // 主题未变时跳过重建偏好面板
let appliedTypoKey = ''; // 上次生效的排版签名（字号|行距|字体|版心）：只有它变了才复位整行分页
let typographyAnchor = null; // 滑杆拖动期间锁定的章内比例（见 bindRangeAnchor）
let typographyChanged = false; // 本次拖动/聚焦期间是否真的改过排版（决定松手后是否要吸附整行）

/** 浏览器/PWA 顶栏颜色跟随阅读主题；离开阅读页时由 closeReader 恢复站点默认。 */
function setThemeColor(color) {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', color);
}

function fontKey() {
  return state.pref.ff === 'sans' ? 'sans' : 'serif';
}

/** 只同步两块字体按钮的选中态，不重建 DOM —— 拖字号滑杆时每帧都会走 applyPref，
 *  重建按钮会打断焦点，也会让 :focus-visible 闪烁。 */
function syncFontChoices() {
  if (!els.ppFonts) return;
  const cur = fontKey();
  for (const b of els.ppFonts.querySelectorAll('[data-ff]')) {
    const on = b.dataset.ff === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function renderFontChoices() {
  if (!els.ppFonts) return;
  els.ppFonts.innerHTML = '';
  for (const f of FONT_OPTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pp-font' + (fontKey() === f.key ? ' on' : '');
    b.dataset.ff = f.key;
    b.textContent = f.name;
    b.title = `正文使用${f.name}`;
    b.setAttribute('aria-pressed', fontKey() === f.key ? 'true' : 'false');
    els.ppFonts.appendChild(b);
  }
}

/* ---------- 版心宽度（桌面三档：窄 / 标准 / 宽） ---------- */
function widthKey() {
  const k = state.pref.width;
  return k === 'narrow' || k === 'wide' ? k : 'normal';
}

function syncWidthChoices() {
  if (!els.ppWidths) return;
  const cur = widthKey();
  for (const b of els.ppWidths.querySelectorAll('[data-rw]')) {
    const on = b.dataset.rw === cur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function renderWidthChoices() {
  if (!els.ppWidths) return;
  els.ppWidths.innerHTML = '';
  for (const w of WIDTH_OPTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pp-font';
    b.dataset.rw = w.key;
    b.textContent = w.name;
    b.title = `版心宽度：${w.name}`;
    els.ppWidths.appendChild(b);
  }
  syncWidthChoices(); // 选中态/aria-pressed 只由 syncWidthChoices 一处写（与 applyPref 同一来源）
}

function applyPref() {
  const root = els.root;
  const th = THEMES.find((t) => t.key === state.pref.theme) || THEMES[0];
  // 注：字号/行距直接写在 #readArt 的内联样式上（下面两行）——曾往根节点设 --fs/--lh
  // 但全 CSS 无消费者，纯属死变量，已删
  root.style.setProperty('--read-bg', th.bg);
  root.style.setProperty('--read-fg', th.fg);
  // 正文滚动条颜色跟随主题前景色（40% / 55% 不透明度）：全局滚动条是半透明黑，
  // 夜间主题深底上几乎看不见；这里按主题覆盖 #readScroll 的 scrollbar-color。
  root.style.setProperty('--read-scroll', th.fg + '66');
  root.style.setProperty('--read-scroll-hover', th.fg + '8C');
  // 工具栏/设置面板的毛玻璃底：当前主题色 + 97% 不透明（hex8）。
  // 移动端 backdrop-filter 在 transform 动画中可能丢采样被合成成白条，
  // 可读性必须不依赖 blur——97% 近实色兜底，blur 只做质感增强
  root.style.setProperty('--read-chrome', th.bg + 'F7');
  setThemeColor(th.bg);
  els.art.style.fontSize = state.pref.fs + 'px';
  els.art.style.lineHeight = String(state.pref.lh);
  els.art.classList.toggle('ff-sans', fontKey() === 'sans');
  syncFontChoices();
  const wk = widthKey();
  els.art.classList.toggle('rw-narrow', wk === 'narrow');
  els.art.classList.toggle('rw-wide', wk === 'wide');
  syncWidthChoices();
  if (els.ppFsRange) els.ppFsRange.value = String(state.pref.fs);
  if (els.ppLhRange) els.ppLhRange.value = String(state.pref.lh);
  // 步进按钮到头即灰：与 setFontSize 的钳制同一份上下限（FS_MIN/FS_MAX 声明在下方，
  // 但 applyPref 只在开书/改设置时调用，模块求值阶段不会触发，不存在 TDZ）。
  if (els.ppFsMinus) els.ppFsMinus.disabled = state.pref.fs <= FS_MIN;
  if (els.ppFsPlus) els.ppFsPlus.disabled = state.pref.fs >= FS_MAX;
  // 数字标签必须在**每次** applyPref 时更新（2026-12-03 审计）：旧实现只在主题变化时
  // 走 renderPrefPanel，于是拖字号/行距滑杆时正文与滑杆都变了、<b id="ppFs"> 还停在旧值，
  // 用户看到「滑杆 24 / 正文 24 / 数字 18」三者不一致，须关掉面板再开才刷新。
  if (els.ppFs) els.ppFs.textContent = state.pref.fs;
  if (els.ppLh) els.ppLh.textContent = state.pref.lh.toFixed(2);
  // 触屏翻页：开关状态与正文区的 tap-page 类必须同源（关掉后双击缩放也一并恢复）。
  const tapPage = state.pref.tapPage !== false;
  if (els.ppTap) els.ppTap.checked = tapPage;
  els.scroll.classList.toggle('tap-page', tapPage);
  if (els.ppAwake) els.ppAwake.checked = state.pref.keepAwake !== false;
  const zen = state.pref.zen === true;
  if (els.ppZen) els.ppZen.checked = zen;
  root.classList.toggle('read-zen', zen);
  if (appliedTheme !== state.pref.theme) {
    appliedTheme = state.pref.theme;
    // 切主题只重建背景色块：字体/版心按钮不受影响，避免每次点色块都无谓重建整块设置面板。
    renderThemeChoices();
  }
  // 只有真正改排版的设置（字号 / 行距 / 字体 / 版心）才复位整行分页。切主题、开关触屏翻页 /
  // 保持亮屏都不改布局：无条件复位会把当前页的底部收窄清掉，页底重新露出半截行，要等下次
  // 翻页才对齐。首帧 / 换书由 openBook→renderChapter 的 resetPageLayout 兜底。
  const typoKey = state.pref.fs + '|' + state.pref.lh + '|' + fontKey() + '|' + wk;
  if (typoKey !== appliedTypoKey) {
    appliedTypoKey = typoKey;
    resetPageLayout();
  }
}

const FS_MIN = 10, FS_MAX = 30, LH_MIN = 1.5, LH_MAX = 2.6;

/** 字号/行距改变会重排全文；scrollTop 是像素，不是文字位置。
 *  改前记下章内比例，下一帧按新高度恢复，读者视线仍停在原来那段。 */
function restoreReadingAnchor(ratio) {
  if (ratio === null || ratio === undefined) return;
  const idx = state.cur;
  requestAnimationFrame(() => {
    if (!state.book || state.cur !== idx) return;
    const el = els.scroll;
    const max = el.scrollHeight - el.clientHeight;
    if (max > 0) el.scrollTop = Math.min(1, Math.max(0, ratio)) * max;
    // 滑杆拖动中每帧量全文行位置太贵：拖动中先只恢复比例，松手后 bindRangeAnchor.end 统一吸附；
    // 键盘 +/-、切版心、切字体这类单次重排（anchor 为 null）则当帧吸附到整行边界。
    if (typographyAnchor === null) snapViewportToLines();
    const r = curRatio();
    paintProgress(idx, r === null ? ratio : r);
  });
}

function applyTypography(mutator) {
  const anchor = typographyAnchor !== null ? typographyAnchor : curRatio();
  mutator();
  savePref();
  applyPref();
  if (typographyAnchor !== null) typographyChanged = true; // 拖动中先不吸附，松手后由 bindRangeAnchor.end 补
  restoreReadingAnchor(anchor);
}

/** 滑杆按住期间锁定同一锚点：每个 input 都重取 curRatio 会在上一帧尚未恢复时逐帧漂移。 */
function bindRangeAnchor(el) {
  if (!el) return;
  const begin = () => { typographyAnchor = curRatio(); typographyChanged = false; };
  const end = () => {
    const dirty = typographyChanged;
    typographyAnchor = null;
    typographyChanged = false;
    // 拖动期间 restoreReadingAnchor 跳过了整行吸附；真的改过排版才在松手后补一次，
    // 只点了一下滑杆（没改值）不应把自由滚动的位置莫名吸到行边界。
    if (!dirty) return;
    requestAnimationFrame(() => { if (state.book && !state.renderPending) snapViewportToLines(); });
  };
  el.addEventListener('pointerdown', begin);
  el.addEventListener('focus', begin);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('blur', end);
}

/** 滑杆直接设定（设置面板拖动实时预览） */
function setFontSize(v) {
  applyTypography(() => {
    state.pref.fs = Math.min(FS_MAX, Math.max(FS_MIN, Math.round(Number(v) || state.pref.fs)));
  });
}
function setLineHeight(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return;
  applyTypography(() => {
    state.pref.lh = Math.round(Math.min(LH_MAX, Math.max(LH_MIN, n)) * 100) / 100;
  });
}

/** 触屏轻点翻页开关（默认开）。关掉后恢复上下滑动阅读，偏好随其他阅读设置一起落盘。 */
function setTapPage(on) {
  state.pref.tapPage = !!on;
  savePref();
  applyPref();
}

/** 保持亮屏开关（默认开）：只改偏好并立即申请/释放，不触发正文重排。 */
function setKeepAwake(on) {
  state.pref.keepAwake = !!on;
  savePref();
  wakeRetryAt = 0; // 用户主动改开关：清掉失败冷却，立即按新偏好生效
  if (els.ppAwake) els.ppAwake.checked = state.pref.keepAwake;
  syncWakeLock();
}

/** 沉浸阅读（隐藏上下工具栏）。会改变可视高度 → 按章内比例锚定并重新吸附整行分页。 */
function setZen(on) {
  const next = !!on;
  if ((state.pref.zen === true) === next) return;
  const anchor = curRatio();
  state.pref.zen = next;
  savePref();
  applyPref();
  resetPageLayout();
  restoreReadingAnchor(anchor);
  if (next) closePref(); // 打开即收起设置，立刻看到沉浸效果；退出靠右下角按钮
  showTip(next ? '已隐藏上下工具栏，右下角可退出' : '已恢复上下工具栏', 1600);
}

function setTheme(key) {
  if (!THEMES.some((t) => t.key === key)) return;
  state.pref.theme = key;
  savePref();
  applyPref();
  showTip('背景：' + (THEMES.find((t) => t.key === key) || {}).name, 900);
}

/** 正文字体：只保留宋体/黑体两档，不扩成字体商店。 */
function setFontFamily(key) {
  if (!FONT_OPTIONS.some((f) => f.key === key)) return;
  if (fontKey() === key) return;
  state.pref.ff = key;
  savePref();
  applyPref();
  showTip('字体：' + (FONT_OPTIONS.find((f) => f.key === key) || {}).name, 900);
}

/** 桌面版心宽度三档（窄/标准/宽）。改版心会重排换行：走 applyTypography 锚定章内比例。 */
function setWidth(key) {
  if (!WIDTH_OPTIONS.some((w) => w.key === key)) return;
  if (widthKey() === key) return;
  applyTypography(() => {
    state.pref.width = key;
  });
  showTip('版心：' + (WIDTH_OPTIONS.find((w) => w.key === key) || {}).name, 900);
}

/* 阅读设置面板：重建背景色块与字体按钮（字号/行距数字由 applyPref 无条件同步，见该函数注释） */
function renderThemeChoices() {
  if (!els.ppThemes) return;
  const cur = state.pref.theme;
  els.ppThemes.innerHTML = '';
  for (const t of THEMES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.th = t.key;
    b.className = 'pp-theme' + (t.key === cur ? ' on' : '');
    b.title = t.name;
    b.style.background = t.bg;
    b.style.color = t.fg;
    els.ppThemes.appendChild(b);
  }
}

function renderPrefPanel() {
  if (!els.ppFs || !els.ppLh || !els.ppThemes) return;
  renderFontChoices();
  renderWidthChoices();
  renderThemeChoices();
}

function togglePref() {
  const panel = els.prefPanel;
  if (!panel) return;
  if (panel.classList.contains('hidden')) {
    closeMore();
    closeHelp();
    renderPrefPanel();
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
  }
}

function closePref() {
  if (els.prefPanel) els.prefPanel.classList.add('hidden');
  typographyAnchor = null; // 面板收起后不再沿用上一轮的拖动锚点
}

/* ---------- 阅读页「更多」：离线 / 导出等低频动作 ---------- */
function toggleMore() {
  if (!els.more) return;
  if (els.more.classList.contains('hidden')) {
    closePref();
    closeToc();
    closeHelp();
    if (els.ver) els.ver.textContent = buildVerLabel();
    els.more.classList.remove('hidden');
    if (els.moreBtn) els.moreBtn.setAttribute('aria-expanded', 'true');
  } else {
    closeMore();
  }
}

function closeMore() {
  if (els.more) els.more.classList.add('hidden');
  if (els.moreBtn) els.moreBtn.setAttribute('aria-expanded', 'false');
}

/* ---------- 键盘快捷键说明浮层 ---------- */
function toggleHelp() {
  if (!els.help) return;
  if (els.help.classList.contains('hidden')) {
    closePref();
    closeMore();
    closeToc();
    const ae = document.activeElement;
    // 从「更多」菜单点进来时菜单已被收起，触发按钮不可见 → 退到更多按钮，关闭时焦点不丢。
    helpReturnFocus = ae && ae !== document.body && ae.offsetParent !== null ? ae : (els.moreBtn || null);
    els.help.classList.remove('hidden');
    const closeBtn = els.help.querySelector('[data-act="helpClose"]');
    if (closeBtn) closeBtn.focus();
  } else {
    closeHelp();
  }
}

function closeHelp() {
  if (!els.help || els.help.classList.contains('hidden')) return;
  const hadFocus = els.help.contains(document.activeElement);
  els.help.classList.add('hidden');
  const back = helpReturnFocus;
  helpReturnFocus = null;
  // 只有焦点还在浮层内时才归还，避免抢走用户刚点击的其它控件/正文焦点。
  if (hadFocus && back && back.isConnected && typeof back.focus === 'function') {
    try {
      back.focus();
    } catch {
      /* 元素不可聚焦：忽略 */
    }
  }
}

/** 「更多」菜单里的构建版本：meta[name="app-version"] 由 CI 部署时写成时间戳
 *  （仓库内是 dev），格式化成 YYYY-MM-DD HH:mm，用于判断当前页是否旧版。 */
function buildVerLabel() {
  const meta = typeof document !== 'undefined' && document.querySelector('meta[name="app-version"]');
  const raw = meta && meta.content ? meta.content.trim() : '';
  if (/^\d{10,}$/.test(raw)) {
    const d = new Date(Number(raw) * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `版本 ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return raw && raw !== 'dev' ? `版本 ${raw}` : '版本 开发预览';
}

/** 系统返回键的第一层消费：关掉当前浮层，返回 true 表示这次返回不该退出阅读器。 */
export function closeTopLayer() {
  if (els.help && !els.help.classList.contains('hidden')) { closeHelp(); return true; }
  if (els.more && !els.more.classList.contains('hidden')) { closeMore(); return true; }
  if (els.prefPanel && !els.prefPanel.classList.contains('hidden')) { closePref(); return true; }
  if (els.drawer && !els.drawer.classList.contains('hidden')) { closeToc(); return true; }
  // 沉浸阅读下系统返回先退出沉浸（恢复工具栏），再按一次才离开阅读页
  if (els.root && els.root.classList.contains('read-zen')) { setZen(false); return true; }
  return false;
}

export function getCurrentBookId() {
  return state.book ? state.book.id : '';
}

/** 系统返回键路径的出口落盘：返回书 id，供宿主合并刚写的本地进度。 */
export function saveProgressNow() {
  if (!state.book) return '';
  saveProgress();
  return state.book.id;
}

/* ---------- 离线缓存状态 / 删除（阅读页「更多」内） ---------- */
function setOfflineState(downloaded, rec) {
  if (!els.moreBtn) return;
  els.moreBtn.classList.toggle('offline-on', !!downloaded);
  els.moreBtn.title = downloaded ? '更多（已离线）' : '更多';
  if (els.offlineDownloadLabel) {
    els.offlineDownloadLabel.textContent = downloaded ? '更新离线缓存' : '下载整本离线';
  }
  if (els.offlineDelete) els.offlineDelete.classList.toggle('hidden', !downloaded);
  if (els.offlineState) {
    if (!downloaded) els.offlineState.textContent = '';
    else if (rec && rec.complete === false) els.offlineState.textContent = '缺 ' + (Number(rec.missing) || 0) + ' 章';
    else els.offlineState.textContent = rec && rec.chapterCount ? rec.chapterCount + ' 章' : '已离线';
  }
}

async function refreshOfflineState(id) {
  let rec = null;
  try { rec = await offline.getBook(id); } catch { /* IDB 不可用：按未离线显示 */ }
  if (state.book && state.book.id === id) setOfflineState(!!rec, rec);
}

async function deleteOffline() {
  const book = state.book;
  if (!book) return;
  try {
    await offline.delBook(book.id);
    if (!state.book || state.book.id !== book.id) return;
    setOfflineState(false);
    showTip('已删除离线缓存', 1800);
  } catch (e) {
    showTip('删除离线缓存失败：' + (e.message || e), 2400);
  }
}

function savePref() {
  local.setPref(state.pref);
}

/** 登出时重置阅读偏好（2026-12-03 审计）：`state.pref` 是模块加载时从 localStorage 求值一次的
 *  模块级状态，而 finishLogout 的 `local.clearAll()` 只删持久层 —— 内存里还是上一会话的字号/
 *  主题，下一用户打开书直接看到别人的设置，且一动控件 `savePref()` 又把旧偏好写回 localStorage，
 *  清理被完整绕过。由 app.js 的 closeReaderIfLoaded → resetPref 在登出路径调用。 */
export function resetPref() {
  state.pref = defaultPref();
  appliedTheme = null; // 强制下一次 applyPref 重建面板色块
  if (els.art) applyPref();
  // 登出路径 closeReader 已先恢复站点深色；resetPref 的 applyPref 又会把它刷成默认
  // 羊皮纸色。阅读器已关闭时必须再恢复一次，否则登录页/PWA 顶栏会停在浅色。
  if (!state.book) setThemeColor(DEFAULT_THEME_COLOR);
}

/* ---------- 进度 ---------- */
/** 当前章滚动比例；不可测时返回 null（调用方一律跳过写盘）。三种情形必须分开：
 *  ① 阅读器已隐藏（返回书架后切后台/锁屏）：display:none 子树 scrollHeight 与 clientHeight
 *     同时为 0 —— 原实现 max>0 不成立就返 0，等于写下「末章 0%」，跨设备续读跳回章首、
 *     已读完翻回在读（见 .ui-tests/verify-3bugs.mjs）。
 *  ② 内容不足一屏（短末章/尾声）：有内容但无滚动量，整章都在眼前 → 就是读完了，返 1；
 *     原实现同样返 0，使这类书的「已读完」结构上永远点不亮。
 *  ③ 正常：scrollTop / (scrollHeight - clientHeight)。 */
function curRatio() {
  const el = els.scroll;
  const sh = el.scrollHeight;
  const rawH = el.clientHeight;
  if (sh === 0 && rawH === 0) return null; // 已隐藏：比例不可测
  // 整行分页会把 #readScroll 临时收窄 pageCut 像素（底部留白是排版手段，不是视口变短）：
  // 按未收窄的可视高算比例，否则末页 scrollTop 即使已到内容底，比例也到不了 100%，略偏小。
  const ch = rawH + (rawH > 0 ? pageCut : 0);
  // 正文未渲染/渲染中/正在恢复滚动：art 里的加载占位、重试提示、刚替换但尚未恢复
  // scrollTop 的正文都不代表真实阅读位置。尤其占位只有一行时 max<=0 会误判成「读完」写 100%。
  if (state.renderPending || state.renderRestoring) return null;
  if (!els.art.childElementCount) return null;
  if (els.art.querySelector('.ch-loading, .ch-retry')) return null;
  const max = sh - ch;
  if (max <= 0) return 1; // 一屏装得下 → 视为已读到底
  return Math.min(1, Math.max(0, el.scrollTop / max));
}

function onScroll() {
  if (!state.book) return;
  scheduleProgressVisual();
  // 进度节流保存（上下工具栏已常驻，滚动只负责存进度）
  const now = Date.now();
  if (now - state.lastSave > 8000) {
    state.lastSave = now;
    saveProgress();
  }
}

/** pagehide 专用：页面即将销毁时的**最后一次**落盘。不复用 saveProgress() 的两个理由：
 *  ① 它把写交给串行队列（progFlight / progQueued），而队列的推进依赖 Promise 的 .finally ——
 *     页面销毁后不保证执行，在途期间入队的那份待写会**永久丢失**；旧实现是立即 fire-and-forget，
 *     虽然会与在途写并发，但至少发得出去（#138 的串行化把它换成了「可能永远不发」）。
 *  ② 普通 fetch 在文档卸载时会被浏览器中止。
 *  所以这里绕开队列，用 keepalive fetch 直发（浏览器保证文档销毁后仍把请求发完；请求体远低于 64KB 上限）。
 *  ⚠️ 仍然**带上 baseAt** —— 绕开的是队列，不是并发控制。云端若已有他机的更新，这次照样被拒；
 *  被拒时页面正在销毁、对账跑不了，但「云端保持对方的新位置」本就是正确结果。反过来若不带基线
 *  无条件覆盖，就等于给「后台久置的旧标签页被关闭」开了一个覆盖新进度的后门，正是 #138 要修的事
 *  （实测：verify-fix138 §2 的跨设备保护当场翻红）。
 *  与在途写的自撞交给服务端的时间判据：两者都在飞时，后到的那个才可能被拒。 */
function onHidden() {
  const book = state.book;
  if (!book) return;
  if (state.failedIdx !== null && state.failedIdx === state.cur) return; // 失败章不算读到
  const ratio = curRatio();
  if (ratio === null) return; // 阅读器已隐藏/未渲染：比例不可测，宁可不写也不写 0
  const p = { ch: state.cur + 1, ratio, updatedAt: Date.now() };
  // baseAt 是服务端时间轴上的「本设备已知版本」；没有基线时才退回本地时钟。
  const bbase = getBase(book.id);
  if (bbase.known) p.baseAt = bbase.at;
  const baseAt = bbase.known ? bbase.at : p.updatedAt;
  local.setProg(book.id, { ...p, baseAt });
  if (navigator.onLine === false) {
    offline.queueProgress(book.id, p, book.cleanVer).catch(() => {});
    return;
  }
  const occ = bbase.known ? { baseAt: bbase.at } : {};
  if (bbase.failed) return; // 基线未知（读进度失败）：不发无判据写，同 drainProgress 的拦截
  // 该书已有一笔在途：不要并发直发（两个请求会带同一旧基线，后到的被自己的写判成旧认知）。
  // 把最终位置留给队列；页面若没被销毁，在途请求落地后会由 drainProgress 发出。
  if (progFlight.has(book.id)) {
    progQueued.set(book.id, { cleanVer: book.cleanVer, p });
    return;
  }
  try {
    fetch('/api/progress/' + encodeURIComponent(book.id), {
      method: 'PUT', // 与 api.putProgress 一致（路由只接受 PUT，POST 会 404）
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ch: p.ch, ratio: p.ratio, ...occ }),
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => offline.queueProgress(book.id, p, book.cleanVer).catch(() => {}));
  } catch {
    /* 卸载路径：失败落到离线队列，下次联网补传 */
    offline.queueProgress(book.id, p, book.cleanVer).catch(() => {});
  }
}

/** visibilitychange 处理器：**两个方向都要处理**。
 *  转后台＝落盘（最后一次写盘机会）；转前台＝与服务端对账（另一台设备可能在这期间读过了，
 *  本标签页的基线已过期，继续写就是拿旧认知覆盖新进度）。
 *  saveProgress 不做方向判断、两个方向都调：它的守卫（无书/未渲染/比例不可测）已经足够精确，
 *  而「少写一次」恰是会真丢进度的那个方向。 */
function onVis() {
  saveProgress();
  if (document.visibilityState !== 'hidden') wakeRetryAt = 0; // 回到前台：允许重新申请亮屏
  syncWakeLock(); // 转后台释放、回前台重新申请（浏览器隐藏页面时会自动释放唤醒锁）
  // 这个读请求只在「不是转后台」时发（省一次往返）。该判据只决定「要不要多发一个读」，
  // 判错也不影响写盘正确性，所以不用它决定是否保存进度。
  if (document.visibilityState !== 'hidden') syncFromServer();
}

/* ---------- 保持亮屏（Screen Wake Lock API，零依赖、零费用） ----------
 * 阅读时屏幕不自动熄灭；离开阅读页 / 切后台立即释放。要点：
 *  · 浏览器不支持（旧 Safari / 部分 WebView）或被系统策略拒绝（低电量模式）时静默放弃，不影响阅读；
 *  · 浏览器切后台会自动释放唤醒锁，回前台要重新申请（onVis）；
 *  · 申请是异步的：await 回来时用户可能已关书/关开关/切后台 → 拿到的哨兵立刻还回去；
 *  · Safari 要求 request() 出自用户手势：bindReader 的点击处理器补申请；失败后 15s 内不重复申请。 */
let wakeLock = null; // 当前持有的 WakeLockSentinel
let wakePending = false; // 申请在途：避免 openBook 与点击 / visibilitychange 并发重复申请
let wakeRetryAt = 0; // 申请失败后的冷却截止时刻（ms）

function wakeSupported() {
  return typeof navigator !== 'undefined' && !!navigator.wakeLock && typeof navigator.wakeLock.request === 'function';
}

/** 纯函数：此刻是否应该持有亮屏锁（单测直接验；判据与 syncWakeLock 现读同源） */
export function wakeWanted(hasBook, keepAwake, hidden, supported) {
  return !!hasBook && keepAwake !== false && !hidden && !!supported;
}

function wakeWant() {
  return wakeWanted(!!state.book, state.pref.keepAwake !== false, !!document.hidden, wakeSupported());
}

function releaseWake() {
  const w = wakeLock;
  wakeLock = null;
  if (w && typeof w.release === 'function') {
    try {
      const p = w.release();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* 已释放 */
    }
  }
}

async function syncWakeLock() {
  if (!wakeWant()) {
    releaseWake();
    return;
  }
  if (wakeLock && wakeLock.released) wakeLock = null; // 哨兵已被浏览器/系统释放：清掉陈旧引用才能重新申请
  if (wakeLock || wakePending || Date.now() < wakeRetryAt) return;
  wakePending = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    if (!wakeWant()) {
      // await 期间状态已变（关阅读器 / 关开关 / 切后台）：拿到的锁立刻还回去，别把常亮带出阅读页
      try {
        const p = sentinel && typeof sentinel.release === 'function' ? sentinel.release() : null;
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        /* ignore */
      }
      return;
    }
    wakeLock = sentinel;
    if (sentinel && typeof sentinel.addEventListener === 'function') {
      // 系统策略/切后台会自行释放：监听 release 把本地引用清掉，回前台才能重新申请
      sentinel.addEventListener('release', () => {
        if (wakeLock === sentinel) wakeLock = null;
      });
    }
  } catch {
    wakeRetryAt = Date.now() + 15000; // 被策略拒绝（低电量等）：15s 内不重复申请
  } finally {
    wakePending = false;
  }
}

/* ---------- 进度并发控制（OCC：跨设备不互相覆盖） ----------
 * 问题：在线写入原本只发 {ch, ratio}，服务端**无条件覆盖**。于是后台久置的旧标签页一醒
 * （visibilitychange / pagehide 都会触发保存）就把另一台设备刚写的新进度盖掉，读者看到
 * 「读到哪跳回去了」；同一设备上的旧快照同理。
 * 做法：客户端带上「本设备上次从服务端读到的 progress.updatedAt」（baseAt），服务端发现盘上
 * 更新就拒写（见 src/router.js 的 apiProgressPut）。baseAt 是**服务端自己的时间**，与客户端
 * 时钟快慢无关——这比「带上客户端时间戳」可靠：客户端时钟慢时，后者会把正常写入误判成过期。
 * 基线只推进、不回灌：被拒时**不**采用服务端真值当新 baseAt（那等于「拒一次、下一次照样覆盖」），
 * 而是走一次对账，把位置与基线一起同步过来。
 * 基线按书 id 记住：返回书架再打开另一本书时旧基线自动失效，不必依赖 closeReader 清理。 */
// 每本书一份服务端基线：A 书在途时切到 B，B 的写入不能拿 A 的 at 当 if-match，
// 也不能因为 A 读失败就把 B 的写永久拦掉。
const progBases = new Map(); // bookId -> { id, at, known, failed }
function getBase(id) {
  let b = progBases.get(id);
  if (!b) {
    b = { id, at: 0, known: false, failed: false };
    progBases.set(id, b);
  }
  return b;
}
let lastSyncAt = 0;

/** 由「一次进度读的结果」推出 OCC 基线（#146 P2-4）。三态语义，混掉任何两态都会静默丢进度：
 *  · sp 为空（null/undefined）⇒ **读失败**：返回 null = 「别动现有基线」。此时若原基线是 failed，
 *    必须继续 failed —— 把读失败当成「服务端没有进度」正是 #138 修的跨设备覆盖，不能从侧面绕回来。
 *  · sp 存在但 updatedAt 为 0 ⇒ 服务端**确认这本书还没有进度**（router 的 EMPTY_PROG）：
 *    { at:0, known:true, failed:false } —— 关键是 known:true，它负责把 failed 洗掉。
 *  · sp 带 updatedAt ⇒ 真值，基线推进到它。 */
export function progBaseline(id, sp) {
  if (!sp) return null;
  return { id, at: Number(sp.updatedAt) || 0, known: true, failed: false };
}

/** 章节下标钳制：**唯一**实现（P3-14）。原先是两份：openBook 里的 clampCh 不 floor、
 *  这里的 clampChapter 会 floor —— 同一份脏数据在两处得到不同结果，而 2.5 这种值在下标
 *  访问上就是 undefined（打开书直接失败）。len 可显式传入：openBook 在 state 落地前就要钳制。 */
const clampChapter = (x, len = state.chapters.length) =>
  Math.max(0, Math.min(Math.max(0, len - 1), Math.floor(x) || 0));

/** 与服务端进度对账（转回前台 / 写入被拒时调用）。
 *  serverProg 可由调用方直接传入（拒写响应里已带回真值，省一次读）。
 *  服务端更新了 → **位置与基线一起同步**：只推进基线不改位置的话，下一次写入会把这个已经
 *  过期的位置写上去，等于没修。 */
async function syncFromServer(serverProg, forBookId) {
  const book = state.book;
  if (!book) return;
  // serverProg 是**产生这次拒绝的那本书**的进度（拒写响应带回），而 book 是**此刻**的当前书。
  // 两者不同就整条丢弃——少了这道闸的后果是跨书污染：正在读 A、一次写在途时切到 B，A 的拒写
  // 响应回来后会拿 A 的位置改写 B（云端进度 + 本地镜像 + 跳章三处都错，且持久化）。
  // 注意下面那道 `state.book !== book` 挡不住它：入参路径没有 await，取 book 与用它落在同一 tick。
  if (forBookId && forBookId !== book.id) return;
  if (!serverProg) {
    // 纯节流：频繁切标签页不重复发请求。真漏了一次也有自愈——写入会被服务端拒
    //（skipped:'occ'），那条路径带着真值回调进来，不受节流限制。
    const now = Date.now();
    if (now - lastSyncAt < 10000) return;
    lastSyncAt = now;
  }
  const sp = serverProg || (await api.getProgressStrict(book.id).catch(() => null));
  if (state.book !== book) return; // await 期间已切书/已关闭
  const nb = progBaseline(book.id, sp);
  // 读失败 → 原样保留基线。⚠️ 不得在这里 return 掉「updatedAt === 0」那种**成功**读：
  // 服务端对无进度的书回 EMPTY_PROG（updatedAt:0，不是 null），旧写法的 `!sp.updatedAt` 把
  // 「确认没有进度」和「读失败」混成一类 → progBase.failed 永远洗不掉 → drainProgress 的
  // `if (progBase.failed) return` 会把本设备对**整本**的进度写全部丢弃（读完都不落盘，且无提示）。
  if (!nb) return;
  // 已知基线且服务端没有更新 → 基线只推进不回灌；若队列里还有因基线失败而压住的写，
  // 现在基线可用，补发它（否则最后一次位置要等下一次滚动才落盘）。
  const bbase = getBase(book.id);
  if (bbase.known && nb.at <= bbase.at) {
    if (progQueued.has(book.id)) drainProgress(book.id);
    return;
  }
  progBases.set(book.id, nb);
  // 服务端确实没有进度（EMPTY_PROG）：基线归零 + 解除 failed 就够了，没有位置可同步；
  // 但本地队列里可能正是这本书的离线进度，基线恢复后要补发。
  if (!nb.at) {
    if (progQueued.has(book.id)) drainProgress(book.id);
    return;
  }
  // 服务端有更新的进度：队列里排队的写产生于「得知这次服务端更新之前」，基线已被推进，
  // 继续发会用新基线把旧位置写回去 → 丢弃。位置以刚读到的服务端真值为准。
  progQueued.delete(book.id);
  // 本地镜像写**服务端时间**：openBook 里「本地 vs 云端谁新」的比较才落在同一条时间轴上
  local.setProg(book.id, {
    ch: sp.ch || 1,
    ratio: sp.ratio || 0,
    updatedAt: Number(sp.updatedAt),
    baseAt: Number(sp.updatedAt),
  });
  const idx = clampChapter((sp.ch || 1) - 1);
  const ratio = Number(sp.ratio) || 0;
  const cur = curRatio();
  // 位置确实不同才打断阅读：只差一点点（或此刻比例不可测）就只更新基线
  if (idx === state.cur && (cur === null || Math.abs(cur - ratio) <= 0.02)) return;
  showTip('进度已在其他设备更新，已同步到最新位置', 2200);
  renderChapter(idx, ratio).catch(() => {});
}

/* 进度：state.cur 为数组下标（0-based），落盘统一转 1-based 章节号。
 * 本地镜像 + 云端同步一体：翻章立即上云（保证「最近阅读」排序跨设备准确），
 * 滚动中由 8s 节流与切后台触发；离线入队、回网补传。
 *
 * ⚠️ 写入必须**串行**（progFlight / progQueued）。理由不是性能，是 OCC 的正确性：
 * `goto()` 会先 saveProgress()（旧位置、保留离开前的真实滚动比例）再 renderChapter() → 又
 * saveProgress()（新位置）——**同一 tick 两次写**。若让它们并发，第二次会带着「第一次写之前的
 * 基线」发出，而服务端此时已被第一次写推进过 → 被自己的写判成「旧认知」拒掉（实测：翻章后云端
 * 停在上一章，还会触发一次多余的对账回跳）。旧的无条件覆盖实现里这无害（后写者胜），加了 OCC
 * 之后就变成自撞。串行化后：第二次等第一次响应回来、基线已推进再发 → 既保住两次写各自的语义
 * （离开章的比例 + 新章的位置），也不再有自撞。在途期间只保留**最后一份**待写负载：
 * 中间的滚动位置没有单独保留的价值，最终位置才是要写的。 */
// 按书隔离：A 书在途时切到 B，B 的进度写不能被 A 挡住或覆盖。
const progFlight = new Set(); // 正在途的书 id
const progQueued = new Map(); // bookId -> 最新待写负载 { cleanVer, p }

function saveProgress() {
  const book = state.book;
  if (!book) return;
  if (state.failedIdx !== null && state.failedIdx === state.cur) return; // 失败章不算读到
  const ratio = curRatio();
  if (ratio === null) return; // 阅读器已隐藏/未渲染：比例不可测，宁可不写也不写 0（防覆盖真实进度）
  const p = { ch: state.cur + 1, ratio, updatedAt: Date.now() };
  // baseAt 是服务端时间轴上的「本设备已知版本」；没有基线时才退回本地时钟。
  const bbase = getBase(book.id);
  if (bbase.known) p.baseAt = bbase.at;
  const baseAt = bbase.known ? bbase.at : p.updatedAt;
  local.setProg(book.id, { ...p, baseAt });
  if (navigator.onLine === false) {
    // 离线：入队，回网自动上送
    offline.queueProgress(book.id, p, book.cleanVer).catch(() => {});
    return;
  }
  // 队列里带上书 id 与 cleanVer：`back` 会 saveProgress() 之后立刻 closeReader()（state.book 清空），
  // 若用 state.book 取参数，这一次出口落盘会被整条丢掉 —— 正是 P2-4 要修的那个丢失。
  progQueued.set(book.id, { cleanVer: book.cleanVer, p });
  if (progFlight.has(book.id)) return; // 该书在途：只留最新一份，等它落地（基线已推进）再发
  drainProgress(book.id);
}

/** 发一本书的排队进度写（按书串行队列的唯一出口）。 */
function drainProgress(id) {
  if (progFlight.has(id)) return;
  const q = progQueued.get(id);
  if (!q) return;
  // 基线未知（打开时进度读失败、重试仍失败）：宁可不写也不发「无判据写」——无条件覆盖
  // 正是 #138 要消灭的行为。本地镜像已存，转前台 onVis → syncFromServer 会重读补基线，
  // 之后写入恢复带 baseAt；**队列必须保留**，否则 sync 成功时这份最新位置已经被丢弃。
  const bbase = getBase(id);
  if (bbase.failed) return;
  progQueued.delete(id);
  progFlight.add(id);
  // baseAt 只在「本设备确实从服务端读到过」时才带：没读到（离线打开 / 读进度失败）就不带，
  // 退回旧的无条件覆盖语义——那种情况下服务端真值未知，拿 0 当基线会把正常写入永久拒掉。
  // 必须在**发送时刻**取（而不是 saveProgress 调用时刻）：排队的这一份要拿到最新基线才不自撞。
  const occ = bbase.known ? { baseAt: bbase.at } : {};
  api
    .putProgress(id, { ch: q.p.ch, ratio: q.p.ratio, ...occ })
    .then((r) => {
      if (r && r.updatedAt) {
        // 落盘成功 → 服务端版本就是我们刚写的这个，基线跟上（否则下一次写会被自己刚写的拒掉）。
        // 但只允许**前进**：同步读可能已经在这次响应回来前把基线推进到更新的服务端版本，
        // 用这笔记账较旧的 updatedAt 回写会让基线倒退，下一次写又把对方的新位置盖掉。
        const nextAt = Number(r.updatedAt) || 0;
        const b = getBase(id);
        if (!b.known || nextAt >= b.at) {
          b.at = nextAt;
          b.known = true;
          b.failed = false;
        }
        return;
      }
      // 被拒＝另一台设备写过了 → 用响应里带回的真值立刻对账（位置与基线一起同步）。
      // 必须传 id：这份 prog 属于**产生这次拒绝的那本书**，而用户此刻可能已经切到别的书
      //（A 的写在途时返回书架开 B）。不传的话就会拿 A 的位置改写 B —— 云端、本地镜像、跳章三处全错。
      if (r && r.skipped === 'occ') {
        // 排队中的那份是「得知服务端更新之前」的位置，已过期 → 丢弃（否则对账完又用它盖回去）。
        // 只丢同一本书的：换书后队列里那本是另一本书的合法位置，不能连带丢掉。
        progQueued.delete(id);
        syncFromServer(r.prog, id).catch(() => {});
      }
    })
    .catch(() => offline.queueProgress(id, q.p, q.cleanVer).catch(() => {}))
    .finally(() => {
      progFlight.delete(id);
      if (progQueued.has(id)) drainProgress(id);
    });
}

/** 跳章。ratio 是目标章内的落点比例（0=章首；1=章末），触屏轻点「章首继续往回」
 *  需要落在上一章末屏，所以不能一律 0。 */
function goto(idx, ratio = 0) {
  if (idx < 0 || idx >= state.chapters.length) {
    // #147 B：到头必须有声音。按钮已被 aria-disabled 标灰但仍可点（原生 disabled 收不到 click，
    // 点了连提示都没有），键盘 ←/→ 走的也是这条路 —— 提示统一在这里给，一处覆盖三条入口。
    // chapters 为空（尚未加载完）不算「到头」，不提示。
    if (state.chapters.length) showTip(idx < 0 ? '已经是第一章' : '已经是最后一章', 1400);
    return;
  }
  progConfirmIdx = -1; // 换章后挂起的「再点跳转」目标已失去上下文：不清的话下一次轻点会被当成第二击直接跳章
  saveProgress();
  renderChapter(idx, ratio).catch((e) => {
    // #145 P2-3：原来只提示不收敛 —— 翻章 401 后用户还停在阅读器里，每次翻章都是新的一次
    // 失败。提示保留（loadChapter 的范式），补上收敛。
    if (e instanceof ApiError && e.status === 401) sessionExpired();
  });
  markCur();
  if (mqDesktop() && !els.root.classList.contains('side-collapsed')) {
    requestAnimationFrame(() => scrollSideCur());
  }
}

/* ---------- 键盘导航（桌面；连键盘手机同样生效） ---------- */
/** 全屏阅读（F）：全屏 #view-read 而不是整页 —— 其它视图不会跟着露出；
 *  退出用同一键或 Esc（浏览器原生 Esc 退全屏，不依赖这里的 Esc 分支）。
 *  不支持的浏览器给一句提示，不静默失败。 */
function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      const p = document.exitFullscreen && document.exitFullscreen();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      return;
    }
    const el = els.root;
    if (!el || typeof el.requestFullscreen !== 'function') {
      showTip('当前浏览器不支持全屏', 1600);
      return;
    }
    const p = el.requestFullscreen();
    if (p && typeof p.catch === 'function') p.catch(() => showTip('全屏失败', 1600));
  } catch {
    showTip('当前浏览器不支持全屏', 1600);
  }
}

function onKey(e) {
  if (!els.root || els.root.classList.contains('hidden')) return;
  // 带 Ctrl/⌘/Alt 的组合键属于浏览器/系统快捷键（Ctrl+T 新标签、Ctrl+PageUp/Down 切标签、
  // Alt+←/→ 前进后退），必须整类放行：这些分支里 't'/' '/PageUp/PageDown 的 key 与单键相同，
  // 不挡就会「顺手」把侧栏或抽屉掀开、把章节翻掉。Shift 刻意不排除——下面的 'T' 分支
  // 就是为了 CapsLock/Shift 敲出来的大写 T 仍然能开目录。
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') {
    closePref();
    closeToc();
    closeMore();
    closeHelp();
    if (els.root.classList.contains('read-zen')) setZen(false);
    e.preventDefault();
    return;
  }
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  const inBtn = !!(t && t.closest && t.closest('button, a'));
  const overlay = !els.drawer.classList.contains('hidden')
    || !els.prefPanel.classList.contains('hidden')
    || (els.more && !els.more.classList.contains('hidden'))
    || (els.help && !els.help.classList.contains('hidden'));

  if (overlay) {
    // 设置面板开着时按 M 再收起（与按钮/点击同一开关语义）；快捷键说明按 ? 收起；其余浮层与按键不劫持
    if ((e.key === 'm' || e.key === 'M') && !els.prefPanel.classList.contains('hidden')) {
      e.preventDefault();
      togglePref();
    } else if (e.key === '?' && els.help && !els.help.classList.contains('hidden')) {
      e.preventDefault();
      closeHelp();
    }
    return;
  }

  switch (e.key) {
    case ' ': {
      if (inBtn) return; // 让空格正常触发聚焦按钮
      e.preventDefault();
      page(1);
      break;
    }
    case 'PageDown': {
      if (!inBtn) {
        e.preventDefault();
        page(1);
      }
      break;
    }
    case 'PageUp': {
      if (!inBtn) {
        e.preventDefault();
        page(-1);
      }
      break;
    }
    case 'ArrowRight': {
      if (inBtn) break;
      e.preventDefault();
      if (e.shiftKey) goto(state.cur + 1);
      else page(1);
      break;
    }
    case 'ArrowLeft': {
      if (inBtn) break;
      e.preventDefault();
      if (e.shiftKey) goto(state.cur - 1);
      else page(-1);
      break;
    }
    case ']':
      if (!inBtn) { e.preventDefault(); goto(state.cur + 1); }
      break;
    case '[':
      if (!inBtn) { e.preventDefault(); goto(state.cur - 1); }
      break;
    case '?':
      e.preventDefault();
      toggleHelp();
      break;
    case '+':
    case '=': {
      e.preventDefault();
      setFontSize(state.pref.fs + 1);
      showTip('字号 ' + state.pref.fs, 700);
      break;
    }
    case '-':
    case '_': {
      e.preventDefault();
      setFontSize(state.pref.fs - 1);
      showTip('字号 ' + state.pref.fs, 700);
      break;
    }
    case 'Home': {
      if (inBtn) break;
      e.preventDefault();
      resetPageLayout();
      els.scroll.scrollTop = 0;
      requestAnimationFrame(() => { if (state.book) fitChapterTop(); });
      scheduleProgressVisual();
      break;
    }
    case 'End': {
      if (inBtn) break;
      e.preventDefault();
      resetPageLayout();
      els.scroll.scrollTop = els.scroll.scrollHeight;
      scheduleProgressVisual();
      break;
    }
    case 'm':
    case 'M': togglePref(); break;
    case 'f':
    case 'F': toggleFullscreen(); break;
    case 't':
    case 'T': (mqDesktop() ? toggleSide : toggleDrawerKey)(); break;
  }
}

/* ---------- 触屏翻页：按整行分页（2026-12-16） ----------
 * 旧实现 `scrollTop += dir * clientHeight * 0.9`：步长既不是行高整数倍，也不看当前停在
 * 行内哪个位置 → 翻出来的新页顶部/底部各挂半截行，再翻一次误差随机累积、还是半截。
 * 现在实测当前章正文每一行的顶部 y（段落高度 = 行数 × lineHeight，段间 margin 由各段
 * 首行真实 rect 体现，不假设等距网格），把视口当窗口按整行切页：新页首行顶对齐视口顶、
 * 末行底对齐视口底；「行底到原始视口底」的零头用临时收窄 #readScroll 底部吸收（露出的是
 * #view-read 的阅读主题底色，等同底部页脚留白），这样上下边缘都只出现完整行。
 * 页面缓存按排版签名自愈（章 / 宽度 / 行高 / 字体 / 内容总高），换章、改字号行距、
 * 转屏或地址栏伸缩后自动重新量，无需在各处挂失效钩子。 */

let pageCache = null; // { key, lh, tops }
let pageBaseBottom = null; // 未收窄时 #readScroll 的 computed bottom（px，含安全区）
let pageCut = 0; // 当前施加在 bottom 上的收窄量（px）

/** 清掉整行分页缓存并恢复被收窄的视口高度（换章 / 改字号行距 / 关阅读器） */
function resetPageLayout() {
  pageCache = null;
  pageBaseBottom = null;
  pageCut = 0;
  if (els.scroll && els.scroll.style) els.scroll.style.bottom = '';
}

/** 按整行切页（纯函数，供 page() 与单测共用）。
 *  tops：每行顶部 y（升序，行高恒为 lh）；top：当前 scrollTop；curH：当前可视高；
 *  maxH：未收窄时的可视高；dir：+1 下一页 / -1 上一页。
 *  返回 { y, h }（新 scrollTop 与新可视高）或 null（该方向已无整行可翻）。 */
export function pageWindow(tops, lh, top, curH, maxH, dir) {
  const n = tops ? tops.length : 0;
  if (!n || !(lh > 0) || !(maxH > 0)) return null;
  // 1.5px 亚像素余量：浏览器按 1/64px 排版、clientHeight 又是四舍五入的整数，
  // 收窄后的视口底可比最后一行行底矮不到 1px —— 0.5px 容差会把它误判成「没放完」，
  // 下一页从同一行再翻起（每页重复最后一行）。行盒底部有半行距空白，裁 1.5px 不碰字。
  const EPS = 1.5;
  const bottomOf = (i) => tops[i] + lh;
  // 最后一个 bottom <= limit 的行（二分；lo 以下不参与）
  const lastFitting = (lo, limit) => {
    let a = lo, b = n - 1, ans = lo - 1;
    while (a <= b) {
      const m = (a + b) >> 1;
      if (bottomOf(m) <= limit + EPS) { ans = m; a = m + 1; } else b = m - 1;
    }
    return ans;
  };
  if (dir > 0) {
    const limit = top + Math.max(lh, Number(curH) || 0);
    const j = lastFitting(0, limit); // 当前视口底部最后一个完整行
    let start = j + 1; // 新页首行
    if (start < 0) start = 0;
    if (start >= n || tops[start] <= top + EPS) {
      // 异常窄屏 / 视口内连一行都装不下：退而取「当前页顶部之后的第一行」，保证不后退
      let a = 0, b = n;
      while (a < b) {
        const m = (a + b) >> 1;
        if (tops[m] <= top + EPS) a = m + 1; else b = m;
      }
      if (a <= start) return null;
      start = a;
      if (start >= n) return null;
    }
    const y = tops[start];
    let k = lastFitting(start, y + maxH);
    if (k < start) k = start;
    const h = Math.min(maxH, Math.max(lh, bottomOf(k) - y));
    return { y, h };
  }
  // 向上：当前页首行 = 第一个 bottom > top 的行（顶部露出半截时也是它）
  let a = 0, b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (bottomOf(m) <= top + EPS) a = m + 1; else b = m;
  }
  const p = a - 1; // 新页最后一行（当前页首行的上一行）
  if (p < 0) return null;
  let h = p;
  while (h > 0 && bottomOf(p) - tops[h - 1] <= maxH + EPS) h--;
  if (h === 0 && tops[0] > 0 && bottomOf(p) <= maxH + EPS) {
    // 翻回第一页：页顶回到内容 0，把章头/顶部留白一并带出来（否则首行以上的章名被跳过）
    return { y: 0, h: bottomOf(p) };
  }
  const y = tops[h];
  return { y, h: Math.min(maxH, Math.max(lh, bottomOf(p) - y)) };
}

/** 实测当前章正文每一行顶部 y（内容坐标）并缓存。段落内行距 = #readArt 的 line-height；
 *  章末按钮区 .ch-end、加载/重试占位不是正文行，不参与对齐。 */
function pageLayout() {
  const el = els.scroll, art = els.art;
  if (!el || !art) return null;
  const lh = parseFloat(getComputedStyle(art).lineHeight);
  if (!(lh > 0)) return null;
  const key = [state.book ? state.book.id : '', state.cur, el.clientWidth, lh, fontKey(), art.scrollHeight].join('|');
  // 未收窄的可视高度实时算（clientHeight 已被我们收窄时加回 pageCut），地址栏伸缩也准确
  const maxH = el.clientHeight + pageCut;
  if (pageCache && pageCache.key === key) {
    return { lh: pageCache.lh, tops: pageCache.tops, maxH, baseBottom: pageBaseBottom || 0 };
  }
  // 重建前先撤销收窄，确保量到的是未收窄布局
  if (pageCut || el.style.bottom) { el.style.bottom = ''; pageCut = 0; }
  const baseBottom = parseFloat(getComputedStyle(el).bottom);
  pageBaseBottom = Number.isFinite(baseBottom) ? baseBottom : 0;
  const maxH0 = el.clientHeight;
  const artRect = art.getBoundingClientRect();
  // 坐标基准用「相对 #readArt 的偏移 + art 的布局起点」：换章淡入的 artFade 是
  // translateY(6px) 动画，getBoundingClientRect 会把整棵子树一起平移，直接拿
  // r.top - 滚动容器 top 会把动画中期的几像素偏移写进缓存（首屏到底行位置全错位）。
  // artRect 与 r 受同一 transform，差值把它抵消；art.offsetTop 是布局值不受 transform 影响。
  const artTop = art.offsetTop || 0;
  const tops = [];
  let realLh = 0; // 实测行距（见下）
  const ps = art.querySelectorAll('p');
  for (let n = 0; n < ps.length; n++) {
    const p = ps[n];
    if (p.classList.contains('ch-retry') || p.classList.contains('ch-loading')) continue;
    if (p.closest && p.closest('.ch-end')) continue;
    const r = p.getBoundingClientRect();
    if (r.height <= 0) continue;
    const top = artTop + (r.top - artRect.top);
    const lines = Math.max(1, Math.round(r.height / lh));
    // 行距必须用该段实测高度反推（r.height / 行数），不能直接拿 computed lineHeight：
    // 浏览器按 1/64px 排版，18px × 1.95 的 computed 是 35.1px 而真实行距是 35.09375px —
    // 单段上千行时按 35.1 递推会累积出近 10px 错位，页底又被裁出半截行。
    const step = r.height / lines;
    if (!realLh) realLh = step;
    for (let k = 0; k < lines; k++) tops.push(top + k * step);
  }
  tops.sort((a, b) => a - b);
  const lhReal = realLh || lh;
  pageCache = { key, lh: lhReal, tops };
  return { lh: lhReal, tops, maxH: maxH0, baseBottom: pageBaseBottom };
}

/** 应用新页：把视口高度收窄到 h 像素整行（多出的零头变成同背景的底部留白），
 *  并把新页首行顶对齐视口顶。h 向下取整：宁可裁掉行底不到 1px 的空白，
 *  也不能多露 1px 让下一行冒头。 */
function applyPage(el, y, h, lay) {
  const hh = Math.max(1, Math.min(lay.maxH, Math.floor(h)));
  const cut = lay.maxH - hh;
  pageCut = cut;
  el.style.bottom = (lay.baseBottom + cut) + 'px';
  el.scrollTop = Math.max(0, y);
}

/** 章首（scrollTop=0）底部若会裁到半行，把视口底对齐到最后一个完整行。
 *  只在确实有正文行超出视口时收窄；短章（正文全装得下）不动，避免凭空造出滚动量。 */
function fitChapterTop() {
  const el = els.scroll;
  if (!state.book || state.renderPending || !el) return;
  if (el.scrollTop > 1) return;
  const lay = pageLayout();
  if (!lay || !lay.tops.length) return;
  const lastBottom = lay.tops[lay.tops.length - 1] + lay.lh;
  if (lastBottom <= lay.maxH + 0.5) return; // 正文全装得下
  let k = -1;
  for (let i = 0; i < lay.tops.length; i++) {
    if (lay.tops[i] + lay.lh <= lay.maxH + 0.5) k = i;
    else break;
  }
  if (k < 0) return;
  const h = lay.tops[k] + lay.lh;
  if (h >= lay.maxH - 1) return;
  applyPage(el, 0, h, lay);
}

/** 把当前视口吸附到整行边界：scrollTop 回退到不超过它的最近行顶，底部按整行收窄。
 *  恢复进度（restoreRatio）与改字号/行距/版心后按比例锚定落到的位置未必是行边界 ——
 *  不吸附的话首屏顶部/底部挂半截行，要等用户第一次翻页才对齐。章首（scrollTop≈0）
 *  复用 fitChapterTop（带回章头并收窄到底部整行）。滑杆拖动期间逐帧调用会反复实测全文
 *  行位置，故调用方在拖动中跳过、松手后再吸附一次（见 bindRangeAnchor）。 */
function snapViewportToLines() {
  const el = els.scroll;
  if (!el || !state.book || state.renderPending) return;
  const lay = pageLayout();
  if (!lay || !lay.tops.length) return;
  if (el.scrollTop <= 1) { fitChapterTop(); return; }
  const EPS = 1.5; // 与 pageWindow 同源的亚像素容差
  // 当前页首行 = 顶部不超过 scrollTop 的最大行顶
  let a = 0, b = lay.tops.length - 1, pick = 0;
  while (a <= b) {
    const m = (a + b) >> 1;
    if (lay.tops[m] <= el.scrollTop + EPS) { pick = m; a = m + 1; } else b = m - 1;
  }
  const y = lay.tops[pick];
  // 本页能完整放下的最后一行
  let c = pick, d = lay.tops.length - 1, k = pick;
  while (c <= d) {
    const m = (c + d) >> 1;
    if (lay.tops[m] + lay.lh <= y + lay.maxH + EPS) { k = m; c = m + 1; } else d = m - 1;
  }
  const h = Math.min(lay.maxH, Math.max(lay.lh, lay.tops[k] + lay.lh - y));
  applyPage(el, y, h, lay);
}

function page(dir) {
  const el = els.scroll;
  if (!el || !state.book || state.renderPending) return;
  const lay = pageLayout();
  if (!lay || !lay.tops.length) return;
  const win = pageWindow(lay.tops, lay.lh, el.scrollTop, el.clientHeight, lay.maxH, dir);
  if (!win) {
    const firstTop = lay.tops[0];
    const lastBottom = lay.tops[lay.tops.length - 1] + lay.lh;
    if (dir > 0) {
      // 最后一行已经完整在视口内 → 直接进下一章（末章由 goto 给提示），
      // 不再滚到底 —— 那一滚会把顶部行顶对齐破坏掉，冒出半截行。
      if (lastBottom <= el.scrollTop + el.clientHeight + 2) { goto(state.cur + 1); return; }
      // 兜底：只有可视高度比一行还矮（maxH < lh，applyPage 把高度钳到 maxH）时，
      // 「末行已完整可见」判据不成立才会走到这里 —— 退化视口下滚到底总比点了没反应强。
      el.style.bottom = '';
      pageCut = 0;
      el.scrollTop = el.scrollHeight;
    } else if (el.scrollTop <= firstTop + 2) {
      goto(state.cur - 1, 1); // 已在章首再往回翻 → 上一章末屏
    }
    return;
  }
  if (dir > 0) {
    // 最后一页（本页已盖住最后一行）：剩下的内容往往不足一屏 —— 直接按整行高收窄会把
    // 视口缩成只剩几行、下方一大片空白。改为「从最后一行向上回填到满屏」：页首取
    // 不超过 scrollHeight - maxH 的最大行顶（顶部仍是整行、不触发 scrollTop 钳制），
    // 章末按钮完整露出，页高保持满屏 —— 上一页内容可能有重叠（电子书末页的常规做法）。
    const last = lay.tops.length - 1;
    const lastBottom = lay.tops[last] + lay.lh;
    if (win.y + win.h >= lastBottom - 1 && el.scrollHeight > lay.maxH + 2) {
      const floorY = el.scrollHeight - lay.maxH;
      let a = 0, b = last, pick = 0;
      while (a <= b) {
        const m = (a + b) >> 1;
        if (lay.tops[m] <= floorY + 0.01) { pick = m; a = m + 1; } else b = m - 1;
      }
      applyPage(el, lay.tops[pick], lay.maxH, lay);
      return;
    }
  }
  applyPage(el, win.y, win.h, lay);
}

/** 键盘 T 在移动端开/关目录抽屉 */
function toggleDrawerKey() {
  if (els.drawer.classList.contains('hidden')) openToc();
  else closeToc();
}

/* ---------- 下载整本离线（PWA）/ 导出 txt ---------- */
async function downloadCurrent() {
  const book = state.book;
  if (!book) return;
  if (navigator.onLine === false) {
    showTip('当前离线，请联网后下载整本', 2000);
    return;
  }
  busy(0.02, `下载《${book.title}》整本…`);
  try {
    const { meta, texts, missing = 0 } = await fetchChaptersAll(
      book.id,
      (p) => busy(p, `拉取章节… ${Math.round(p * 100)}%`),
      // 离线兜底源：已经下过的章直接从 IndexedDB 补，网络抖一下不必整本重来
      { book: () => offline.getBook(book.id), chapter: (key) => offline.getChapter(book.id, key) }
    );
    // 下载是长异步：期间用户可能已经返回书架/登出/换书。此时不能把上一本书写进
    // IndexedDB —— 登出后 clearAll 已跑完，迟到的写会留下上一会话的正文。
    if (!state.book || state.book.id !== book.id) return;
    // 不再「先删旧缓存、再写新缓存」：重洗后 cleanVer/章节 key 变化时，delBook 一旦遇到
    // 配额或事务中断，用户会失去整本离线副本。现在直接 upsert 新章、saveBook 后再裁剪旧 key；
    // 任何一步失败，旧书目与旧正文仍在，最多是多占一点空间。
    // 先写正文再写书目：书目记录是「已离线」的可见状态。反过来写的话，putChapters
    // 一旦失败（配额/事务中断），菜单会显示「已离线 60 章」，实际一章正文都没有。
    // 缺章的空串不落库：否则断网时 getChapter 会命中空串，正文显示空白而不是走「加载失败」。
    const items = meta.chapters
      .map((c, i) => ({ key: c.key, text: texts[i] }))
      .filter((it) => typeof it.text === 'string' && it.text.length > 0);
    const missingTotal = Math.max(Number(missing) || 0, meta.chapters.length - items.length);
    await offline.putChapters(meta.id, items);
    if (!state.book || state.book.id !== book.id) return;
    await offline.saveBook(meta, { complete: missingTotal === 0, missing: missingTotal });
    if (!state.book || state.book.id !== book.id) return;
    // 书目已指向新章表，再删旧章 key：顺序反了会在中断时留下「新正文没写、旧正文已删」。
    await offline.pruneChapters(meta.id, meta.chapters.map((c) => c.key)).catch(() => {});
    state.cache.clear(); // 离线缓存已含全部章
    await refreshOfflineState(meta.id);
    if (!state.book || state.book.id !== book.id) return;
    showTip(missingTotal ? `已离线《${meta.title}》，但有 ${missingTotal} 章缺失，请更新补齐` : `已离线《${meta.title}》共 ${meta.chapters.length} 章，断网也能读`, 2600);
  } catch (e) {
    // #145 P2-3：401 单独收敛（showTip 的 'unauthorized' 是英文且不跳登录，用户被困阅读器）
    if (e instanceof ApiError && e.status === 401) {
      sessionExpired();
      return;
    }
    showTip('下载失败：' + (e.message || e), 2800);
  } finally {
    busyDone();
  }
}

async function exportCurrentText() {
  const book = state.book;
  if (!book) return;
  busy(0.02, `导出《${book.title}》…`);
  try {
    const { title, missing } = await exportBookTxt(book.id, (p) => busy(p, `拉取章节… ${Math.round(p * 100)}%`));
    // 缺章要说出来：此前只 console.warn，界面照样显示「已导出」→ 用户拿到大量缺章的 txt 却以为成功
    if (missing) showTip(`已导出《${title}》，但有 ${missing} 章未取到`, 3000);
    else showTip('已导出《' + title + '》，可在下载中查看', 2000);
  } catch (e) {
    // #145 P2-3：同 downloadCurrent
    if (e instanceof ApiError && e.status === 401) {
      sessionExpired();
      return;
    }
    showTip('导出失败：' + (e.message || e), 2800);
  } finally {
    busyDone();
  }
}

let tipTimer = null;
function showTip(msg, ms = 2000) {
  els.tip.textContent = msg;
  els.tip.classList.add('show');
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => els.tip.classList.remove('show'), ms);
}
