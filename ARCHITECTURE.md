# r2novel 架构契约（ARCHITECTURE.md）

> 本文档是**随仓库走的显性契约**：无论谁（另一台电脑的你、未来的你、AI 辅助）改这份代码，
> 先读这一页。核心原则：**这里列的守卫与约束是历次实测踩坑换来的，改动时只许搬移、不许重写。**
> 最后更新：2026-12-06（桌面书架三段式卡 / 左下角星标纯标记 / 桌面四标签回归；手机端保持横向列表）。

## 1. 全站地图

生产 `novel.114446.xyz` · GitHub `weipu2026/r2novel` · **部署唯一入口 = push main 触发 CI**
（不要手动 `npm run deploy`，会让线上领先于 GitHub，下次 CI 会回滚你的改动）。

```
src/router.js (331)   Workers 入口：~25 个 API 端点（apiXxx 函数 + 集中 dispatch）；
                        书架索引 v2 分片存储（openIndex/makeHandle/migrateV1/rebuildIdxRoot，见 §6）
public/
  index.html (305)      单页多视图：shelf / upload / read / trash / login，视图切换走 showView()
  js/
    main.js             入口：import { init } from './app.js'
    app.js (2,380)      宿主：登录/书架/批量/标签/诊断/回收站/阅读入口 + 8 个模块级可变状态（见 §2）
    dom.js (30)         共享 DOM 薄层：els 元素表 + $ / $$ / esc / normTitle + IC（图标字面量，两端共用）
    reader.js (1,428)     阅读器（交互禁区密度全站最高，改动前必读 §3）
    store.js (368)      api（fetch 封装）+ local（localStorage）+ fmtWords
    cleaner.js (674)    纯函数分章引擎（语义冻结：只动它必须先跑 cleaner.test）
    offline.js (177)    离线队列（进度/操作的回网补传）+ IndexedDB 书目/章节
    ui.js (61) / exporter.js / shared-const.js   通用薄层（bindBusy/bindToast/busy/toast）/ 导出 / 前后端共享常量
    sw.js (167)         PWA shell 缓存（CACHE 版本号由 CI 部署时 sed 替换成时间戳，本地字面量是占位符）
    upload/ (1,570)     上传域（2026-09-13 拆分完成）：
      index.js (76)       唯一对外入口：再导出 openUpload/rewashConfirm/openChapterEditor + init(caps) 注入宿主能力
      session.js (85)     上传会话状态唯一事实源（原 app.js 的 5 个上传裸变量，见 §2）
      ctx.js (21)         宿主注入点 provide(host) / host()（未注入即 fail loud）
      files.js (248)      上传页入口 openUpload + handleFiles（选文件/拖入/粘贴）+ importBatch
      prepare.js (67)     读字节建会话 / 编码选择
      preview.js (282)    预览面板（runPreview / 分章表 / 清洗选项）
      upload.js (327)     上传核心链路（onConfirm / 建书 / 逐章上传 / 原件 / 重试）
      payload.js (23)     建书 payload 的单一组装点（单文件上传与批量导入共用）
      editor.js (413)     编辑章节弹层（就地改标题/正文/插删章）
      rewash.js (28)      重洗确认 + 转交上传链路
    panels/diag.js (220)  残留检查面板（2026-12-03 自 app.js 拆出；宿主能力经 diagCaps() 注入，不 import app.js）
  css/style.css (1,264) 设计令牌化完毕（--accent 等），断点两套：移动 / ≥900px 桌面
scripts/dev-server.mjs  本地 :8088，自动读 .dev.vars；R2NOVEL_DATA=<不含斜杠的相对名> 换数据目录
scripts/verify-deploy.mjs 部署后核验：拉生产静态文件与仓库哈希比对（CI 最后一步自动跑）
test/                   746 项单测（65 文件；opds-2026-12-10.test.mjs = OPDS ETag/304·搜索·封面·长书原件兜底；index-shards.test.mjs = 分片专项；mobile-reader.test.mjs = 手机阅读器 P0–P2；ui-polish-2026-12-06.test.mjs = UI 收口；ui-filter-responsive.test.mjs = 筛选响应式；ui-card-2026-12-06.test.mjs = 桌面卡四标签/左下星标；trash-backup.test.mjs = 索引备份清理；_dom-stub.mjs = 前端 UI 模块的零依赖 DOM 桩）；.ui-tests/（gitignored）多套 Playwright 回归
数据布局（R2）: meta/idx/{root,s<N>}.json(+.bak) 书架索引 v2 分片 + meta/<id>.json + text/<id>/<key>.txt
                + raw/<id>.txt + progress/<id>.json + meta/trash.json + meta/index.json(v1 冻结快照)
```

依赖方向单向、无环：
`main → app → {store, cleaner, reader, ui, exporter, offline, shared-const, dom, upload}`；
`upload/index → {files, prepare, preview, upload, editor, rewash} → {dom, store, ui, cleaner, session, ctx}`；
`reader → {store, offline, ui, exporter}`；前后端共享 `shared-const.js`。
**upload/ 各模块一律不 import app.js**——需要宿主能力（切视图/刷书架/弹层/标签 chips）时走 `ctx.host()`。
禁止引入反向依赖或新依赖。

## 2. app.js 的 8 个共享可变状态 + upload/session.js 的 5 个上传态（bug 高发区）

改任何上传/书架逻辑前先对照这张表——**历史上 app.js 的 bug 几乎全部长在这些变量的交叉处**
（上传竞态、同名弹窗挂死、批量并发）。上传域 2026-09-13 拆分后，原 5 个上传裸变量收敛为
`upload/session.js` 的 API（`current/begin/clear`、`isBusy/isUploading/setUploading`、
`isImporting/setImporting`、`createdId/setCreatedId`、`rawReq/setRawReq`）；**语义与读写边界原样保留**
（尤其「能否开始新会话」的唯一判据 `isBusy()` 必须继续覆盖 change/drop/paste 三个入场口）。
表格上半部分（前 5 行）指的就是它：

| 变量 | 语义 | 谁写 / 谁读 | 禁忌 |
|---|---|---|---|
| `session.current()`（原 `pending`） | 当前上传会话 `{title,bytes,preview,updating,keepRaw}` | files.js 的 handleFiles/importBatch 写；onConfirm 起全程用快照 `session` | **上传链路函数（createAndUpload/uploadToExisting/uploadBulkAndRaw/uploadChapters/collectPayload）一律读 `session` 参数，禁止读 `session.current()`**——上传期间当前会话可能已被换掉 |
| `session.isUploading()`（原 `uploading`） | 单文件/重洗上传进行中 | onConfirm 置 true，成功路径提前置 false + finally 兜底 | handleFiles/paste/drop 见 `isBusy()` 必须拒绝；置 true 与 try 之间不得插入可抛语句 |
| `session.isImporting()`（原 `importing`） | 批量导入进行中 | importBatch 置位 | 同上；批量循环中当前会话被循环体自己换，受 importing 保护 |
| `session.createdId()`（原 `createdId`） | 「新建」出的书 id | createBook 成功后置，publish 成功置 null | 用途：入库中途失败把半成品移入回收站，否则成为不可见的孤儿数据 |
| `session.rawReq()`（原 `rawInflightReq`） | 在途的 raw 上传（进度提示用） | upload.js 的 uploadBulkAndRaw | — |
| `books` | 全量在架书 | loadShelf 写 | `shelfSeq` 并发去重：只应用最后一次 loadShelf 的结果，过期响应直接丢弃（该守卫不许删） |
| `ui` | 书架筛选/翻页状态 `{sort,q,tag,finished,readState,star,page}` | 筛选 chip / 搜索框 | 加新筛选维度时：**UI 元素挪容器/新增元素会打脸既有回归断言**，先 grep `.ui-tests/` 里的计数断言 |
| `tagCache` | 标签计数缓存 | loadShelf 时置 null 重算 | — |
| `presetTags` / `presetTagsAt` / `presetTagsInflight` | 常用分类 chips + 去重/并发守卫 | preset 加载 | `At` 防同一波操作连发 GET；`Inflight` 防并发重复请求 |
| `sheetAnchor` | 操作单锚定按钮 | placeSheet / closeSheet | 关闭时**必须清干净内联定位样式（left/top/transform）**，残留会盖住手机端响应式断点 |
| `batchMode` | 书架多选模式 | 批量操作 | — |
| `selected` | 批量模式下已勾选的书 id 集合（Set） | 卡片点击 / 键盘 Enter 切换、批量栏动作 | **筛选变化时必须与可见集合对账**（`pruneSelected()`）——它是批量删除的**直接依据**（按 `selected.size` 弹确认、按整个集合发送），残留的不可见 id 就是「看不见却删得掉」（L4）。原先它不在本表，正因如此长期无人察觉 |
| `diagData` | 最近一次残留诊断结果 | 诊断页 | 删除/回收动作读取它，须与扫描结果同会话 |
| `toastTimer` | toast 定时器 | ui.js 的 toast() | — |

`reader.js` 自持 `state`（book/chapters/cur/cache/inflight/toc/dirty/lastSave/failedIdx/pref），
与 app.js 的边界：`bindReader(root, navCb, openedCb)` + app 显式调 `reader.openBook/closeReader`。

## 3. 改动禁区（每条都有实测事故背书，删前先复现原 bug）

**进度写盘（reader.js）**
- `curRatio()` 三态 + art 空判据，一个都不能少：`sh===0&&ch===0 → null`（隐藏）；
  `!els.art.childElementCount → null`（**渲染窗口**：renderChapter 清空正文到填回之间
  scrollHeight===clientHeight，少了这行会误判「一屏装得下」把当前章写成 100%）；
  `max<=0 → 1`（短末章视为读完）。`saveProgress()` 见 null 直接 return——**宁可不写也不写坏值**
- `closeReader()` 清 state.book + 推进 openSeq；`openBook()` 落 state 必须在
  `await api.getProgress()` 与 seq 校验**之后**；`renderChapter` 的 `!state.book` 与
  `state.cur !== idx` 守卫在成功/失败两条路径都要有（防迟到渲染覆盖 + 写坏进度）
- 失败章 `failedIdx` 不算「读到」：切后台不得把进度写成失败章 0%

**系统返回与阅读浮层（reader.js / app.js，2026-12-04）**
- `openRead()` 在 `await openBook` **之前**先压 `{r2:'read'}`（覆盖 meta/进度两个往返）；`openBook` 在
  `onShowView('read')` 后再回调 `onOpened` 补一次（幂等）。**不能只靠后者**：弱网下“已点书卡、阅读页未揭”
  的几秒按系统返回会直接退出 PWA。`readOpenSeq` 作废在途 openBook；返回/登出/切视图后它不得再揭阅读页。
  若 `renderChapter` 失败，app 的 `openRead` catch 必须先 `closeReaderIfLoaded()` 再回书架，
  否则半开阅读器（state.book 仍在）留在后台。
- `onPopState` 的优先级固定：`closeTopLayer()`（更多/设置/目录任一开）→ 补回阅读层 → 不退出；
  否则 `saveProgressNow()` 后回书架。URL 不写 book id，历史层只放 `{r2:'read'}`。
- 顶部返回只调 `history.back()`，不放两条关闭路径；`readerBackPending` 防止双击/双事件重复退出。
  `finishLogout` / `closeReaderIfLoaded` 必须 `clearReaderHistory()`，否则会话过期后返回键会把登录页盖回书架。
- 目录搜索只查内存 `state.chapters`：纯数字/「第 N 章」直接给跳转项，其余标题过滤；空结果
  `li` 没有子按钮，`markCur()` 必须用 `firstElementChild` 并校验 `dataset.idx`（`firstChild` 是文本节点会抛错）。
- 字号/行距调整先取 `curRatio()` 存 `typographyAnchor`，应用样式后下一帧按新高度恢复 `scrollTop`；
  滑杆 `pointerdown` 捕获、`pointerup/pointercancel/blur` 释放。拖动期间不得每帧重取锚点
  （否则落点逐帧漂移）。`updateProgressLine()` 仍要同步 `syncStepBtns()`，测试按函数体钉住。
- **触屏轻点翻页按整行分页（2026-12-16）**：`page()` 不得再用 `scrollTop += clientHeight * 0.9`
  这类像素步长（必出顶/底半截行）。行位置由 `pageLayout()` 实测、切页由纯函数 `pageWindow()` 决定：
  新页首行顶对齐视口顶、末行底对齐视口底，零头用 `#readScroll.style.bottom` 把视口临时收窄吸收
  （`#view-read` 背景必须是 `var(--read-bg)`，露出的底边才与正文同色）。几个必须保留的坑：
  · 行距要用段落实测高度反推（`r.height / 行数`）——computed lineHeight 是 35.1px 而浏览器按 1/64px
    排版是 35.09375px，长段落按 computed 递推会累积出半行错位；
  · 测行坐标必须用 `art.offsetTop + (r.top - artRect.top)`——`#readArt.fade-in` 的 translateY(6px)
    会让 `getBoundingClientRect` 整体平移，直接和滚动容器相减会把动画中期的偏移写进缓存；
  · `resetPageLayout()` 必须在 `closeReader` / `renderChapter` / `applyPref` 调用（缓存键另有签名自愈）；
  · 收窄后的底部留白 ≠ `#readScroll` 内，点击要由 `#view-read` 转发给同一 `onTapPage`；
  · 末页不足一屏要从末行向上回填满屏，`pageWindow` 返回 null 且最后一行已完整可见时直接 `goto`
    下一章（不要滚到底——那一滚会破坏顶部行顶对齐）。
- `pageWindow` 的亚像素容差（EPS=1.5px）不能改回 0.5：收窄后 `clientHeight` 是取整整数，视口底
  可能比行底矮不到 1px，容差过小会把最后一行误判为「没放完」，下一页从同一行重翻（每页重复一行）。
- **双端阅读器体验（2026-12-16）**：
  · 底栏 `readPos` 文案 = `第 x/y 章 · 本章 n%`：`progressPaintKey` 只管章号级 aria（换章才写），
    百分比文案走独立的 `progressTextKey = 章号@整数百分比` 节流；`closeReader` 要清 `progressTextKey`。
  · 保持亮屏走 Screen Wake Lock：`wakeWanted(hasBook, keepAwake, hidden, supported)` 纯函数判据；
    只在「有书 + 偏好开 + 页面可见 + 浏览器支持」时申请。`await request()` 回来必须重新判一次
    `wakeWant()`，状态变了立刻 `sentinel.release()`（否则关书瞬间拿到的锁会把常亮带出阅读页）；
    `release` 事件清本地引用、`wakeRetryAt` 15s 冷却防被低电量策略拒绝后每次点击都重试；
    `openBook` / `onVis` / `bindReader` 的点击处理器补申请（Safari 要求用户手势），`closeReader` 释放。
  · `#readScroll` 的 `scrollbar-color` 与 `::-webkit-scrollbar-thumb` 用 `--read-scroll`（`th.fg + '66'`）
    / `--read-scroll-hover`（`+ '8C'`），由 `applyPref` 随主题写：全局 `* { scrollbar-color: rgba(0,0,0,.2) }`
    在夜间 `#16181c` 上几乎不可见，别删这两条覆盖。
  · 桌面快捷键在 `onKey`：`+`/`=`、`-`/`_` 字号；`M` 设置（设置面板开着时再按 M 收起——
    必须写在 `if (overlay) return` 的 overlay 分支里特判）；`F` 全屏 `#view-read`（`toggleFullscreen`）；
    `Home`/`End` 章首/章末（先 `resetPageLayout()` 撤销收窄再设 `scrollTop`）。
  · 版心三档：`WIDTH_OPTIONS` → `#readArt.rw-narrow`（32em）/ 默认（桌面 42em）/ `.rw-wide`（54em），
    纯 CSS 类不写内联宽度；`setWidth` 走 `applyTypography`（换行改了要锚定章内比例）；
    `@media (max-width: 899px)` 隐藏 `.pp-row-width`（手机够不着 max-width）。默认 `width:'normal'` 保持旧观感。
  · Aa 面板新增两行后 `.pref-panel` 必须保持 `max-height`（vh+dvh 兜底）+ `overflow-y:auto`：
    844×390 横屏实测面板内容高 333 / 可视 320，不滚会点不到底部「背景」行。

**书架状态与乐观更新（app.js）**
- `loadShelf()` 的本地快照**只在 `books` 为空时**使用。快照永远比内存旧，无条件拿它当第一帧，
  每个写操作（星标/置顶/读完/删除/批量/编辑章节/返回书架）都会先把界面倒回写之前；该次刷新
  被并发刷新顶掉时更是永久不恢复（只能刷新页面）。`test/stale-state.test.mjs` 钉住这一行
- 写操作**先本地改 + 同步 `local.setShelfCache`** 再发请求，失败回滚（`patchLocalBook`；
  删除用 `dropLocalBook` + `restoreLocalBook` **原位**还原，补到末尾同样是「看起来不对」）。
  `star`/`pinned`/`readDone` 属纯本地可判定字段，写成功后不必再拉整份 `/api/books`
- 入口若要先取网络数据才开界面（编辑信息 / 编辑章节），先出表单或骨架再回填；迟到回填必须
  过弹层世代号，且不得覆盖用户已经改过的输入
- 书架筛选共 6 维（关键词 / 标签 / **作者** / 完结 / 阅读状态 / 星标）。新增维度必须同步**四处**：
  `filteredBooks()`、`renderReadFilter()` 的「全部」判定+清空、`loadShelf()` 的失效校正、
  `renderShelf()` 的「筛选出 N 本」。漏掉任意一处 = 筛了取消不掉 / 筛出 0 本找不到原因。
  作者维度是**精确匹配**（`b.author.trim() === ui.author`），搜索框那条才是模糊匹配

**清洗器噪声判据（cleaner.js，2026-12-03）**
- 水印判据**不得再假设 token 长度、分隔符个数或出现位置**。七次实报的返工全都源于此：
  `{1,2}` 的长度上限让一个 3 字符 token（`[]&`）把整行判据废掉；只认「整行 / 段尾」两个
  位置则漏掉段首、句中、锚是字母三种。现判据是「可读性打分」——最长连续字母串 ≤2 或
  类别切换率 ≥0.6，长度下界 10，且**按中文岛切段**做到位置无关。`test/noise-seg.test.mjs`
  用 9 条用例钉住（含 17 个「一个字都不能少」的对照组）
- 删段时必须保留紧贴中文的对话收尾标点（`。"` / `?"`），否则引号会跟着水印一起消失
- 判据只在 ASCII 段上生效；纯中文正文逐字节不变

**上传链路（upload/，2026-09-13 拆分后）**
- 上传会话冻结三件套：`session.isBusy()` 拦换文件/粘贴/拖入（handleFiles 拒绝时必须复位
  `els.upFile.value=''`，否则同文件不再触发 change）；onConfirm 快照 `session` 全程透传；
  `uploadBulkAndRaw` 见 `!session` throw
- raw 失败不算上传失败（返回 `{rawFailed:true}` 由调用方决定文案）——旧实现 raw 失败删整本正文
- **宿主能力必须经 `host()`**：`upload/` 里出现 `showView(` / `loadShelf(` / `openModal(` /
  `confirmModal(` / `parseTagInput(` 之类的裸调用就是依赖倒挂。新增能力时先在 `upload/index.js`
  的 `init(caps)` 里注入，再在目标模块写 `host().xxx(`
- **搬函数必须连 import 一起搬**：`importBatch` 从 app.js 搬到 files.js 时漏带 `CHAPTER_MAX` 的
  import，ReferenceError 又被同函数 `catch { fail++ }` 吞掉 → 批量导入静默 0 本入库、页面无任何报错
  （只有 `verify-review-fixes` 的「两本均入库」抓得到）。**这类缺陷 `npm run check` 的 ② 模块一致性检查
  现在能拦住了**（报 `UNDEF CONST`），但静态检查只覆盖 `public/**/*.js` 的导入 / 常量 / 宿主调用三种模式，
  搬完仍要跑 §4 全套
- **搬常量同理，而且更隐蔽**：`IC`（图标字面量）原本是 app.js 的模块级常量，跟着 `pvIconBtnSvg`
  一起被搬进 `upload/preview.js`，但 app.js 的「标签管理」弹层还在用它 → app.js 成了「引用 `IC`
  却没 import」的悬空引用，**一开标签管理就 `ReferenceError`、弹层空白**。当时三层全漏：`npm run check`
  只查语法、`IC` 只有 2 字符、旧版大写常量正则要求总长 ≥4；`verify-review-fixes` 不碰标签管理，
  唯一覆盖它的 `batch-tags-ui` 报红却被当成「既有不稳定」。**判据：搬任何模块级声明前，先 grep 全仓库
  数一遍它的引用点，逐个确认引用方能拿到它**（本轮已把 `IC` 移到共享层 `dom.js`）
- **`ceBusy` 解锁会把控件还原成「加锁前的原值」**：所以「await 之后要设定按钮终态」必须写在
  `ceBusy('')` **之后**，写在之前会被解锁悄悄覆盖。editor.js 的「保存本章」栽在这 —— 保存成功后
  按钮被重新解锁，再点就对**零变化**内容发一次 PATCH（正文对象重写 + `cleanVer` 空转 +1 + 索引写）。
  也不能提到 `ceBusy` 之前：那样失败重试会被永久禁用（比原缺陷更严重）
- **弹层世代令牌对 upload/ 域开放**（`modalGen`/`modalTake`，经 `uploadCaps()` 注入）：editor.js
  每个动作都是「先 await 服务端、再照返回值写 DOM」，用户中途 Esc / 点遮罩关弹层
  （`modalDismiss → closeModal`）时 `$()` 返回 null，在 null 上写 textContent 抛 TypeError 被 catch
  吞成「保存失败 / 插入失败」——服务端其实已成功，而「插入失败」会诱导用户重试（真插两次）。
  ⚠️ `ceAliveAt(gen)` 必须比较**入口捕获的**世代号，不能每次重读模块级 `ceGen`：「关掉编辑器 →
  又打开同一个」时模块级值已被刷新，旧请求会误判成还活着（新弹层里同样有 `#ceStat`/`#ceList`），
  于是迟到重绘改写新弹层 —— 空值守卫 `if (el)` 挡不住这一类
- **正文编辑态必须分「基线」与「草稿」两层存**（`ceBase` / `ceDraft`）：合成一个缓存会让
  「插章/删章整表重绘」后的未保存改动静默丢失，且重绘后重新展开不回填（空白框 —— 在其中输入
  再保存等于把整章正文替换掉）。「保存本章」可点判据 = 草稿存在且 ≠ 基线

**模块拆分与宿主能力（2026-12-03 起）**
- `upload/` 与 `panels/` 一律**不 import app.js**，需要宿主能力时走 `host().xxx()`；注入表分别在
  `uploadCaps()` 与 `diagCaps()`。理由不只是怕循环依赖：直接 import 会让拆出去的代码仍随
  app.js 一起加载，拆分就只剩个文件形状
- **注入的世代令牌必须是取值函数**（`modalGen`），**不能传 `modalSeq` 变量**：跨模块读变量拿到的
  是拆分那一刻的快照，之后弹层换了它还是旧值 → 迟到的扫描/保存结果会把别人的弹层整块顶掉。
  2026-12-03 拆 diag 面板时踩过，`review-fix146` 的 P3-6 现在钉的就是 `host().modalGen()`
- 新增任何 `public/js/**` 文件必须同步 `sw.js` 的 SHELL 或 LAZY，否则 check.mjs ⑤ 报 SW MISSING
  （离线时该模块 404）。反过来：标进 LAZY 的模块**不得**出现在静态 import 图里，否则它其实是首屏
  依赖，「懒加载」只是骗门禁
- check.mjs 的 HOST CALL 规则**只扫 `upload/`**。`panels/` 由
  `test/perf-2026-12-03.test.mjs` 的「`host()` 调用 ⊆ `diagCaps()`」补上同一语义 —— 新增
  panels 模块时，把该用例的源文件指过去，别让它静默空转
- **书架列表暂不做虚拟化/分批渲染**（2026-12-03 评估后决定）：几十本时 `innerHTML` 全量重建
  无感，按 200 本阈值写分支等于留一段永不执行、也无测试覆盖的死代码。
  **触发条件**：书架 >200 本且实测 `renderShelf` 单次 >50 ms。届时优先做「服务端分页 +
  服务端排序」——书架的 `1+K` 次 R2 读在千本时已接近 10 ms CPU 上限，纯前端虚拟化绕不过它

**状态与并发（2026-12-03 全站审计）**
- **乐观写必须参与 `shelfSeq`**：`safePatch`/`markReadDone` 先改本地再发 PATCH，期间并发 `loadShelf`
  的 GET 可能先返回并把 `books` 换成服务端旧值 → 星标/读完角标「点了又变回去」，且错误值写进快照。
  成功分支必须比对进入时的 `gen`，变了就重新叠加 patch，别无脑写当前 `books`
- **单本删除要失效 `tagCache` 并校正 `ui.tag`/`ui.author`**：其余写路径都经 `loadShelf` 清缓存，
  唯独这条漏 —— 某标签只剩一本时删掉它，标签云仍显示旧计数、筛选残留导致「没有匹配的书」
- **章节编辑器的关闭收尾必须覆盖全部四条路径**（完成 / Esc / 点遮罩 / 被顶掉）：收尾只绑
  `#ceDone` 时，Esc/遮罩关闭后服务端已改、书架卡片还显示旧章数/字数。统一走 `modalCloseHook`
- **登出必须清模块级内存态**：`colorCache`、`reader.state.pref` 都不在 `local.clearAll()` 的范围内，
  不单独复位会在共享设备上残留书名/阅读偏好（下一用户一动控件还把旧偏好写回 localStorage）
- **批量剪选下沉为纯函数 `store.pruneSelection`**：筛选变化后不剪选，用户换关键词再点删除会
  连带删掉视野外的书 —— 这段逻辑必须在单测里真正执行，不能内联在 `renderShelf` 里
- **章节读取必须并发取「meta + 正文 + 在架守卫」**（`apiChapter` 的 `Promise.all`）：`meta` 决定错误码
  （404/409，2026-12-16 起状态副档已删），不决定正文要不要读，串行等于每次翻页白付一整轮 R2 往返。
  代价是 creating/已删时多读一次正文（多 1 次 Class B）；**但 creating 态必须仍返回 409、绝不回吐已读到的正文**。
  `test/perf-2026-12-03.test.mjs` 两头都钉：并发峰值 ≥2、正常路径读次数仍为 3（meta/正文/在架）

**千本规模与免费额度（2026-12-03 性能改造）**
- **`IDX_SHARD_MAX` 不得调回 500**：写传播半径 = 单片书数，PATCH/进度落盘只重写所在那一片。
  实测每本索引摘要约 248B → 250 本/片 ≈ 61KB、500 本/片 ≈ 121KB，1000 本时一次星标的
  服务端 stringify 从 7.2ms 降到 4.1ms。读总量与片大小无关（1+K 子请求，K=ceil(N/250)）。
  调小只影响**此后**的新增（满片追加才对半拆），存量片不会立刻重分 —— 这是刻意的，
  免得一次发布触发全库重写。`test/perf-2026-12-03.test.mjs` 钉了 `<= 250` 与「只写一片」
- **PATCH 必须回吐改完的索引摘要**（`{ ok, book }`），客户端 `applyServerBook()` 就地合并，
  **不得再 `loadShelf()`**：千本时整份书架 321KB，为改一个标签重拉一次纯属浪费，且重拉会先用
  旧快照把界面画回去一遍。两处细节：`readDone` 的「清除」在 JSON 里会整个消失，服务端必须
  显式回 `null`；合并后必须再过一次 `withLocalProg` —— index 的 `prog` 只在换章时写，
  直接覆盖会让章内滚动进度倒退。老服务端（无 `book` 字段）保留 `loadShelf` 兜底
- **`/api/books` 直通拼接只在「内存态 == 盘上原文」时可用**：分片文件与响应形状同为
  `{"books":[...]}`，切片拼接省掉「parse → 拼数组 → stringify」一趟（1000 本实测 20.5→17.2ms，
  本机口径）。三个闸口缺一不可：`!rootDirty`（死指针摘除改了 map）、`dirty.size === 0`
  （**跨片重复副本只进 dirty、不改 rootDirty**）、每片原文 `startsWith('{"books":[') && endsWith(']}')`。
  另外任何一次 `save()` 都要把快照置 null（内存态已变）。别改成 `Uint8Array` 分块流式：
  实测 28ms，比解析还慢
- **书架响应两级缓存的失效判据是「指纹」＝ root etag + 逐片 headEtag，绝不能只看 root**：
  第一版只拿 root etag 当判据，被自己的测试当场证伪——PATCH/进度/星标这些**最高频的写**只改
  分片内容，root.json（v/shards/map）字节不变 → etag 不变 → 缓存把旧书架吐回去（实测盘上
  star=true、GET 返回 false）。逐片 `headEtag`（新 store 原语，三端同构；R2 head 与 get 同价
  Class B，省的是几百 KB 流读取）后指纹才精确。L1 是 isolate 单槽（生产 store 每请求重建，
  不能按 store 键控），L2 是 Cache API + 合成内部 URL（`books.internal.invalid`，绝不用真实
  路径，否则边缘缓存按公开 URL 命中 = 私人书架公开）。命中路径 1000 本零 parse：本机 4.7ms
  （其中 ~2ms 是测试 mock 自算 sha1，真实 R2 的 etag 随 head 由服务端返回）→ 折 Worker 约
  1.4ms（整 handler 口径，本端点增量仅 0.2–0.3ms）；任何写后片 etag 变 → 指纹变 → 下次必 miss
  照常对账。★ 两条例外纪律：**headEtag 抛错必须降级成 miss**（少一次命中只是慢，抛上去是书架
  500）；**fp 为 null 时把槽置空而不是存 null 指纹**（否则顶掉上一份有效槽，白多一次全量）。
  ★ **OPDS 刻意不加指纹**（2026-12-10 实现后又撤掉）：指纹是「每个请求」的固定成本
  （K 次 head + 1 次 list），而 Calibre/ReadEra 这类轮询客户端根本不发 `If-None-Match` ——
  给它们加 1 个 RTT 换一个用不上的 304，方向是错的。OPDS 改用**响应体内容哈希**当 ETag：
  拼完 XML 再算（37KB ≈ 0.1ms），304 省的是带宽，不省读；省读靠 60s 边缘缓存
- **长书（>40 章）只能靠上传原件兜底，不能现场拼**（2026-12-10）：逐章流式导出 1 章 = 1 子请求，
  40 章就是 40 次读 + 鉴权/索引，贴着 50 硬顶。整本拼接的 CPU 又是几十到上百毫秒（600 万字），
  远超免费版 10ms —— `waitUntil` 也算同一个请求的预算，不是免费后台。唯一可行路径是
  **流式转发** `raw/<id>.txt`（上传时客户端本来就有全文，0 Worker CPU）。★ 别想着「首次请求时
  后台拼好下次用」：拼装本身就会把那个请求打死。★ **也不许 `getBytes` 整块读再吐**：50MB 原件
  复制一次就是几十毫秒 CPU（本机实测 5MB 整块 62.8ms vs 流式 handler 6.9ms，且后者几乎全是
  I/O 等待）——只把首块（≈64KB）过一遍编码探测，其余原样 pipe。短书（≤40 章）必须继续走站内
  正文，那是清洗后的干净版；原件是脏版（水印/广告、不含站内编辑），只能当长书的降级通道
- **原件下载必须探测编码并剥 BOM**：`raw/` 是客户端原文件字节，中文 TXT 大量是 GBK。
  标错 charset 的后果是整本乱码，比 409 更难排查。探测顺序 BOM(UTF-8/UTF-16LE/BE) →
  `new TextDecoder('utf-8',{fatal:true}).decode(head,{stream:true})` → 兜底 gbk。
  ★ `{stream:true}` 不能省：4KB 很可能切在多字节字符中间，不带它 fatal 会因「尾部序列不完整」
  抛错，把合法 UTF-8 误判成 GBK（3 字节汉字被切成 2+1 时必现）
  ★ 验 BOM 剥离**不能用 `Response.text()`**：它的解码器会自动吞 BOM，剥不剥都看不出来；
  必须 `arrayBuffer()` 看字节长度
- **指纹有子请求预算上限 `FP_MAX_SHARDS = 22`，超了就整体放弃（fp=null）**：命中 1+K、miss
  1+2K，再加 ≤2 次 Cache API；1+2K+2 ≤ 46 ⇒ K ≤ 22（≈5500 本）。**miss 路径的 1+2K 是本轮引入的
  真实代价**（原来只有 1+K），不设这条线，K>24 的库第一次读就会撞 50 硬顶报错。单测把
  「0 次 head」与「边界内逐片 head」都钉住了，别改成「尽量算一算」
- **ETag / 304 的三条硬约束**（2026-12-03 晚）：
  ① **响应头必须是 `private, no-cache`，不能是 `no-store`** —— no-store 让浏览器根本不存响应，
     它就不会发 `If-None-Match`，304 永远不触发。代价是私人书架可能落到用户磁盘缓存（已确认接受），
     换来千本每次刷新 267KB → 0 字节
  ② **ETag 必须把「不进指纹但会改 body」的 env 值拼进 salt**（书架＝`trashDays`）。漏了就是
     运维改 TRASH_DAYS 后客户端永远看不到新值——指纹没变，304 一直命中。专属用例钉住
  ③ **304 判断必须早于 L1，不能被 L1 遮住**：L1 命中会返回 200 + 267KB，把 304 的机会吃掉。
     次序是「指纹 → 304 → L1 → L2 → miss」，反向验证：把 304 挪到 L1 之后，3 条用例立刻变红
  （`if-none-match` 用弱比较、支持 `*` 与逗号列表；ETag 里不能有逗号，否则被列表语法切碎）
- **`/api/tags` 不再为首屏标签 chips 而全量解析索引**：标签计数就在 `books` 每条的 `tags` 里，
  `store.countTags()` 本地派生（排序与 `apiTagsList` 逐项一致，同次数按拼音）。
  ⚠️ `refreshPresetTags()` 必须排在 `loadShelf()` **之后** —— 反了就是拿上一版书架派生，chips 落后一次操作
- **`resetPref()` 只许在登出调用，绝不能放进 `closeReaderIfLoaded()`**（2026-12-03 上线前审计）：
  那个函数也被 `onNavBack`（阅读器「返回书架」）调用，放进去等于每读一章返回一次就把字号/主题/
  行距重置回默认；而 `resetPref` 不写 localStorage，刷新又"恢复"——表现为「设置时灵时不灵」。
  用例是双向断言：`finishLogout` 必须有、`closeReaderIfLoaded` 必须没有
- **PATCH 回吐摘要就地合并后必须 `shelfSeq++`**：不再重拉整份书架之后，「在 PATCH 之前发起」的
  那次 `loadShelf` 只要在合并**之后**返回，它就是「最后发起的一次」，世代校验放行 → 刚保存的
  书名/标签/作者被整体换回旧值。推进世代 = 宣布更早发起的读都已过期；之后发起的读仍照常赢
- **上传链路只有 `cancel()` 能真正刹车，`clear()` 不行**：`clear()` 只丢会话对象，批量导入循环
  下一轮 `begin()` 会重建会话继续跑（每本 401、正文重新读进内存、最后在登录页弹「失败 N 本」）。
  `cancel` 是不可逆闩锁，只在 `handleFiles` 入口 `resume()`；**别把复位放进 `begin()`**——
  循环自己的 begin 会把登出刚设的闩锁清掉。且 `disposeUpload()` 必须排在
  `await offline.clearAll()` **之前**（那个 await 是三次 IDB 事务，窗口内会话还活着）
- **Cache API 的副本带的是 `max-age`（不带就存不进去），命中时不许原样 return**：OPDS 的
  `cache.match()` 结果必须重包一层 `private, no-cache` 再给客户端（2026-12-10 从 no-store 放松，
  理由与书架相同：no-store 让客户端不存响应，ETag/304 就永远不触发），否则私人书目被浏览器/
  中间层留 60s。⚠️ 重包时用模块级 `OPDS_CT`，别引用函数体后面才声明的局部常量（命中路径会先
  求值 → TDZ 500）
- **OPDS 的 ETag 是内容哈希，不是指纹**（2026-12-10）：`etag = sha256(xml)`，body 一致必同值，
  页码/搜索词已经体现在 body 里，**不需要 salt**（也就不存在「salt 漏了某一维」的坑）。
  代价：未命中边缘缓存时，304 仍要读索引拼 XML（省带宽不省 CPU）；命中缓存副本则靠副本里
  带回来的 ETag 直接 304，连索引都不读。
  ⚠️ 别把 ETag 拼成「指纹 + salt」：salt 里放中文（搜索词）会让 `new Response(..., { headers })`
  抛 ByteString 转换错误，表现是「一搜索就 502」；而且指纹方案会给每个非条件请求加 K 次 head
- **`/opds/search` 与 `/cover/<id>.svg` 必须进 `run_worker_first` 与 SW 白名单**：漏了前者，
  搜索请求直达 ASSETS 吃 404（阅读器把「没有搜索」理解成服务端故障）；漏了后者，封面全裂。
  SW 里 `/opds` 用「等于 + startsWith('/opds/')」两种判据，单写 `=== '/opds/'` 覆盖不到搜索
- **封面只由书名/作者决定，必须鉴权**：草稿/更新中/已软删的书一律 404（否则等于泄露书名）。
  ⚠️ 色相派生不能用 `h*31+c`：顺序 id（c1/c2/c3）取模后几乎同色（实测 238/239/240），
  书架一排像同一个模板。用 FNV-1a + 两轮雪崩
- **Basic 鉴权的 isolate 记忆只给封面开**：一次同步要拉 100 张封面，每张 4 次 R2 读写纯属浪费；
  但目录/导出必须保持「锁定期内正确口令也 429」的语义（`api.test` 钉着），不能一起开
- **章节编辑器关窗（Esc/点遮罩）不受 `ceApplyLock` 约束**：有写在飞时不能立刻 `loadShelf`
  （读到的是写之前的摘要，还会抢在失败之前弹「已保存」）。`ceCollectWhenIdle()` 等锁归零再收，
  延后路径走 `quiet` 模式、不弹提示
- **「全部移入回收站」只能串行逐本调 `DELETE /api/books/:id`，不许并发、也不许改用 `batch.js`**
  （2026-12-03）：① 无主书**不在索引里**，`batch.js` 的 `action:'delete'` 只处理在架书
  （`idx.get(id)` 取不到的进 skipped），给不了这个能力；② `updateTrash` 是 CAS，重试 3 次仍冲突
  会跌进「再读一次 + 无条件写」的兜底，**两条并发都进兜底时后写者会覆盖前者的记录** ——
  书既不在架也不在回收站。串行没有竞争者，单本一次往返，几十本可接受。
  另：整批只确认一次；**单本失败不中断**（记失败数并继续），**关窗/换层必须立刻停手**
  （世代 + `modalMask` 判据，关窗不算失败）；进度写在弹层里而不是 toast
  （toast 的 z-index 60 低于遮罩 70，开着弹层时会被压暗）
- **书架快照写入是防抖的（300ms）**：千本时 `JSON.stringify` + `setItem` 是同步 5–10ms 主线程卡顿，
  而触发它的调用常常连着来。三条不变式：① `getShelfCache()` 要**读穿**到待写队列（否则「写完立刻读」
  会拿到上一版）；② 页面隐藏/卸载前 `flushShelfCache()` 同步补写；③ **`clearAll()` 必须先撤销待写**，
  否则定时器醒来把前任书架写回 localStorage —— 共享设备上是隐私问题

**存储与清理（2026-12-03 全站审计）**
- **批量软删先写 trash、再摘索引**：反过来一旦 trash 写失败，书同时从书架和回收站消失，
  重试时 `shardNoOf` 返回 null 归 offShelf，永久不可见
- **`cleaner` 胜出编码的整篇解码只做一次**：`detectEncoding` 里数 U+FFFD 与取 `text` 必须复用同一份
  结果，50MB 书两遍 100MB 级分配是移动端 OOM 诱因
- **`disposeCleaner` 必须是「取消态」**：`killWorker` 拒绝在途请求后，`processBookOff` 的 catch
  不得回退主线程同步重跑 —— 那会在 `clearDetMemo()` 之后把整本正文重新写回检测缓存
- **忙碌遮罩要记归属（`maskGen`）**：作废轮不得撤新一轮的遮罩，否则解析中界面「看起来已就绪」

**UI/CSS（改元素位置或容器时必查）**
- 安全区：`.read-top`/`.read-bar` 的 env(safe-area-inset-*) 必须加在 **height** 上
  （`height: calc(44px + env(...))`），写「固定高度+padding」会被 box-sizing:border-box 压成 0
- 元素挪容器/换父级后：grep CSS 里挂原容器的选择器（`.readfilter button.star-chip` 类事故），
  并比特异性与源码顺序；承载状态的属性从子元素搬父元素要重查 :hover 级联（`.card.pinned` 事故）
- 移动端工具栏**常驻不隐藏**（`bars-hid` 整体删除是有意为之，别再加回「轻点隐藏」）
- `reader.js renderChapter` 的 `state.cur !== idx` 竞态守卫、`placeSheet` 的内联定位清理：
  复现必须用 `page.route` 网关式扣响应，固定延时测不出来

**测试基建纪律**
- `.ui-tests` 必须串行（互踩 8088）；启服与跑测试写**同一条命令**（后台 `&` 进程随命令结束被回收）
- `R2NOVEL_DATA` 必须用**相对路径**（`path.join` 归一化会让绝对路径前缀校验失败 → 建书 500）
- 跑 UI 套件前先确认它是否会改真实数据（用独立数据目录，跑完删）；多轮造书用唯一文件名（防同名弹窗挂死）
- **要求空书架的套件（feat-ui / ui-desktop）各自单独用一个干净数据目录**：和别的套件共用目录会因为
  书架里已有书而假失败（feat-ui 13/18、ui-desktop 报「书库空态为全宽引导卡」），换干净目录即 18/18、20/20
- 改 UI 后先 grep `.ui-tests/` 里受影响的计数/位置断言同步更新——**断言失败先用旧代码复跑**，
  数值一字不差 = 探针过时，不是产品 bug
- `scripts/dev-server.mjs` 的请求体桥接已改成自管 `ReadableStream`（`reqBodyStream`）：
  handler 早退时 `dropBody()` 会 `req.body.cancel()`，原来的 `Readable.toWeb(req)` 会把后续分片
  enqueue 到已关闭的 controller 抛未捕获异常、**直接打死 dev-server**，把 401/400 伪装成
  「测试莫名 Failed to fetch」。别改回 `Readable.toWeb(req)`

## 4. 验证命令（改动后按此顺序，缺一不可）

```bash
npm run check          # 门禁一次跑完六段，任一有问题即 CHECK_FAIL 且 RC=1
#   ① 语法：全仓库 node --check（SYNTAX_OK · 50 files；易漂移计数以门禁实际输出为准）
#      跳过 node_modules / data-* / .git / .ui-tests / .wrangler / shots
#   ② 模块一致性（MODULE_OK · 23 files）：只查 public/**/*.js，补 ① 抓不到的运行时缺陷
#      a) 命名 import / 再导出的名字在目标模块里不存在（rewash.js 漏 export 事故）；
#         副作用 import `import './x.js'` 与 `export * from './y.js'` 只校验**路径存在性**
#      b) 全大写常量被引用却未 import / 未声明（files.js 漏 CHAPTER_MAX、app.js 悬空 IC 事故）；
#         判据 = 名字总长 ≥4 **或** 它在 public/ 里确实被 export 过（后半句才抓得到 2 字符的 IC）
#      c) upload/ 里绕过 ctx.host() 裸调宿主能力（含 app.js 顶层函数）；宿主能力名单从
#         app.js 的 `uploadCaps()` 返回值**自动抽取**，不再手写镜像
#   ③ 配置与常量一致性：CONST DUP（wrangler.toml [vars] 不得再写一遍 shared-const 的默认值 ——
#      副本会让「本地改了、线上没改」静默漂移）+ ENV PARSE（禁止 Number(env.X || D)：非数字串
#      会变 NaN 使上限静默消失，应为 Number(env.X) || D）
#   ④ 三端 store 原语一致性（STORE_API_OK）：生产 R2 / dev fs / 测试 memStore 的 async 方法集
#      必须完全相同（任一端漏实现一个原语，症状是测试静默失真、零覆盖）
#   ⑤ SW SHELL 双向比对（SHELL_OK）：public/ 全部静态资源必须在 SHELL 预缓存清单里
#      （SW MISSING），SHELL 条目必须真实存在（SW UNKNOWN）——手写清单漂移在此被拦
#   ⑥ WR RULES（WR_RULES_OK）：wrangler.toml 的 run_worker_first 不许冗余、不许漏项。
#      ★ 这两条 wrangler **只在 deploy 时**检查：写 `"/opds/"` 又写了 `"/opds/*"` 会直接
#      `✘ Invalid routes in run_worker_first: '/opds/' is redundant` 让部署失败，而单测与
#      前五段门禁全绿（2026-12-10 CI 48508427104 实际发生）。漏项则请求直达 ASSETS 吃 404，
#      鉴权门被绕过。本地可用 `npx wrangler@4.129.0 deploy --dry-run --outdir /tmp/d` 复现
npm test               # 746 项单测（含 index-shards 分片专项、opds-2026-12-10 OPDS ETag/搜索/封面/长书兜底、mobile-reader 手机阅读器、cleaner 清洗（含水印可读性判据）、editor-ui 章节编辑器 DOM 桩回归、ui-polish UI 收口、ui-filter-responsive 筛选响应式、ui-card-2026-12-06 桌面卡四标签/左下星标、trash-backup 索引备份清理）
# UI 回归（每套独立数据目录、串行跑）：一条命令 `.ui-tests/run-full-regression.sh`
#   （启服 + 冒烟 + 21 套 UI 同一进程树；⚠️ 沙箱守卫会拦「一次删 >50 文件」，`data-*` 上千文件必撞
#    → 需 CODEBUDDY_SAFE_DELETE_ENABLED=0。该变量写在脚本**内部 export 无效**（守卫在工具层看
#    命令串），必须写成 `CODEBUDDY_SAFE_DELETE_ENABLED=0 bash .ui-tests/run-full-regression.sh`）
# verify-fix-3bugs(27) / audit-render-window(5) / verify-readstate / audit-marks(21)
# audit-star-chip(10) / verify-iter3(33) / verify-batch(12) / verify-prelaunch(17)
# verify-audit(14) / verify-audit4(12) / verify-review-fixes(11) / verify-0915-fixes(7)
# verify-fix11-ui(13) / feat-ui(18)* / ui-desktop(20)*
# verify-fix138(35) / verify-fix139(16) / verify-fix140(20) / ui-150c(21) / ui-150d(7) / ui-150e(17)
# * 这两套要求空书架，各自单独用一个干净数据目录
npm run smoke          # 需 SMOKE_PASSWORD（.dev.vars 里的口令），55 项
# CI 部署链：单测+门禁 → 建桶 → 部署 → 同步密钥 → 生产冒烟(55) → verify-deploy.mjs 哈希核验
```

> 已知与重构无关的既有失败（用旧代码复跑基线同样红，别误判成回归）：`verify-publish` 12/13
> （C2「章内滚动不更新镜像 updatedAt」时间敏感，三轮实测抖动 5 / 6 / 76ms）、`batch-tags-ui` 12 项里
> 「批量软删后书架少一本」偶发时序抖动（实测数值正确：3 本 + batchBar 已隐藏 + 共 3 本）。
> ⚠️ `batch-tags-ui` 的「标签管理列出全量标签」曾长期报红并被归因于「不稳定」，实际是 app.js
> 悬空 `IC` 的真 BUG（见 §3，已修）。**「既有失败」必须先量出实际数值再定性**，否则会把真回归写进基线。

发布：单 commit 一次 push（一次 push = 一次 CI run）；推前 `git ls-remote origin main` 确认快进；
推后用 REST API `?head_sha=<sha>` 轮询 CI（total_count 必须=1）；CI 末步自动跑
`scripts/verify-deploy.mjs`（生产静态文件与仓库哈希比对，排除 sw.js——部署时会改写 CACHE 版本号），
本地抽查仍可 cache-buster + 下载比对（行尾归一化后比）。

## 5. 何时拆分（触发条件，满足才动，不为整洁而整洁）

- **上传域已于 2026-09-13 拆出**（触发条件 ② 命中：上传竞态反复出事）。6 步、每步一个独立
  commit + 全量回归：①session 状态收敛 ②dom.js + ctx.js，搬出 prepare/preview ③上传核心链路 +
  toast 提到 ui.js ④editor.js ⑤files/rewash/index 装配 + 上传页事件迁移 ⑥文档与推送。
  app.js 2464 → 1509 行，§2 的 5 个上传裸变量收敛为 `upload/session.js`。
  **2026-09-15 复审又修掉两处遗留**（悬空 `IC`、同名弹窗被遮罩关闭后上传页死锁）→ 现 1512 行
- app.js 其余部分暂不拆（域分节清晰、系统全绿）。后续触发条件：① 新增功能域时先拆相关旧域再叠加；
  ③ 两台电脑并行开发冲突变频繁 → 按域拆文件降低合并冲突面
- 不动：cleaner.js（纯函数语义冻结）、store/offline/sw（稳定薄层）、CSS（刚令牌化）
- 拆分纪律：函数+注释**整体搬家**、一个 commit 只搬一个域、每步跑 §4 全量回归后才推；
  **搬完先跑 §4 的 `npm run check`（1 秒出结果，含模块一致性检查）再跑 UI 套件**（十几分钟）

## 6. 书架索引 v2 分片契约（2026-09-15 落地，改存储层前必读）

**布局**：`meta/idx/root.json`（`{v:2, shards:n, map:{书id:分片号}}`）+ `meta/idx/s<N>.json`
（≤250 本/片，`{books:[摘要]}`），各带 `.bak`。**v1 的 `meta/index.json` 迁移后冻结**：
不再读不再写，本体保留（旧代码回滚窗口）+ 原文另存 `meta/index.json.v1.bak` 双保险。

**读写形态**（`openIndex(store, opts)`）：
- full（默认）：root + 全部分片聚合，`GET /api/books`/publish 响应/opds/标签清单用——响应形状与 v1 完全一致
- `{ single: id }` 单书模式：root + 该书所在片（热路径：进度镜像/PATCH/就地编辑同步/软删/恢复）
- `{ ids }` 并集模式：批量治理用，只载目标所在片
- `{ rootRaw }`：调用方已读过 root（批量接口核预算）→ 传进来复用，省 1 子请求（否则公式得算两次读）
- `{ single: id }` / `{ ids }` 都是 **partial**（只加载部分分片）→ 对账只做「补/改 map」，不做死指针摘除

**预算纪律**（48 子请求软顶）：
- 单书写 = root 1 读 + 1 片读 + 片写 + bak ≈ 4~5，永远安全
- 批量/标签：`1 + 3k + 2N ≤ 48`（k=目标跨片数），超出贪心裁剪，**被裁的 id 必须原样回传**
  （`deferred`，客户端 `public/js/batch-queue.js` 排回队列续调）；标签治理用 `remaining`，同款语义。
  「只回传数量、前端不消费」＝静默丢书（v2 实测：书库 ≥1501 本时 18 本散在 5 片只处理 16 本，
  且前端把 2 本计成「失败（可能是半成品书）」→ 用户不会重试）
- diag/purgeOrphans：预算基数 = `2 + idx.shardCount`（root+分片+trash）

**自愈链**（读路径只读回退，不在读时写盘）：root 坏 → root.bak → 由分片重建（`rebuildIdxRoot`）；
分片坏 → 片 .bak → 双坏则该片按空处理且 **save() 拒绝写入**（`shardRaw===undefined` throw）——
绝不允许把空片固化（v1 的真数据丢失路径）。书 meta 都在 R2，可经「检查残留→无主书→回收站→恢复」重建。
片与片 bak **都不存在**（missing，迁移半途/被外部删除）→ **允许重建写入**：没有可丢的内容，
否则一个缺失的片文件会让全库永久无法发布（save 一律 throw）。此时全量模式还会尝试 `resumeMigration`。

**构造期对账**（`reconcileIdx`，makeHandle 构造时跑）：分片内容与 `root.map` 是**两处真相**
（bak 回落、写盘半途失败都会让二者错位），错位即「书架看得见、点进去 404」，下一次成员变更还会
把错位 map 固化。以「已读到的片内容」为准：① 片里有、map 缺失或指错片 → 补/改（同 id 多片副本以
片号最小者为准，其余摘除）；② map 里有、但该片内容确凿读到却没这本书 → 摘除死指针
（片缺失/双坏时跳过：那是「读不到」，不是「确认没有」）。

**禁忌**：
- **禁止再读写 `meta/index.json`**（测试也走 `_harness.mjs` 的 `readIdxBooks/writeIdxBooks`）
- root bak 只在「写前 root 是有效布局且 `shards>0`」时写：迁移首写、以及**迁移空库后发布第一本书**
  （root 存在但 shards:0）都没有可备份的旧状态——拿空布局当 bak 会伪造「合法但空」的书架
  （回退即清空书架 + 再发布覆盖首片，已实测）
- 迁移必须**均匀整块切**（500/片），不要逐本 append+拆分（会留 251/250 参差片）
- 迁移写序：分片（含片 bak）与 v1 留档先落，**root 最后提交**（并发写中断会留下「root 说有 N 片、
  分片一个都没落」，而 root 看着合法 → 自愈链永不重迁 → 书架永久为空且发布必 500）
- 新增 API 的 index 读写一律走 `openIndex` 三种模式，别绕过 handle 直接拼 key

**CAS 与冲突重放（opLog）**：R2 没有事务，而「读—改—写」遍布索引与计数文件（两个标签页同时发布，
后写者会静默吃掉前者的改动 → 其中一本从书架消失）。`store` 契约因此含两个乐观锁原语，**三端必须同构**
（生产 R2 / dev fs / 测试 memStore；④ 门禁静态核对，缺一端即 FAIL）：
- `getTextWithEtag(key)` → `{ text, etag }`：一次读拿两样，不多花子请求
- `putTextIf(key, text, etag)` → 三态条件写：**字符串** = CAS（版本相等才写）、**null** = 不存在才写、
  **undefined** = 无条件写；条件不满足返回 `null`（不抛错），调用方据此重读重放
etag 必须**内容派生**（R2 普通 put = MD5 / fs·mem = sha1，内容不变则 etag 不变）——不能改成自增版本号：
测试与脚本会直接改存储造数，内容派生才不会被绕过。CAS 是**可选能力**：老 store / 外部探针没实现时
退化为无条件写（等价旧版行为）。

`makeHandle().save()` 把本轮改动记进 `opLog`（upsert / patch / remove）；CAS 失败 → 重开索引拿新盘面 →
按 opLog **重放**本轮的改动 → 再写一次。`replay` 参数决定策略：`true`（默认，最多 `IDX_SAVE_TRIES-1` 次）、
`false`（不重放，冲突直接抛给调用方，全量模式端点用）、数字 `N`（预算敏感端点最多重放 N 次）。
两条铁律：
- **嵌套重放必须把 `replay` 带下去** —— 否则内层用默认值，限次形同虚设（实测会多写一次 root）
- **落盘成功必须清空 `opLog`** —— 留着它，后续失败会把**陈旧意图**重放到新盘面上（R4）

**写序判据（多对象写入，唯一依据是「哪一侧有自愈代码」）**：

> 任何多对象写入，失败后的状态必须落在**自愈链已覆盖**的那一侧。落盘顺序的选择依据不是
> 「哪个更符合直觉」，而是「**哪一侧有自愈代码**」。

**判据不是「创建 vs 更新」，而是「本轮是否新建了分片」（saveOnce 的 `fresh` 脏片；2026-09-18 复查更正——
旧版这里写的二分法与代码不符，照它实现会在拆片场景复刻 P1-1）**：

> 任何多对象写入，失败后的状态必须落在**自愈链已覆盖**的那一侧。落盘顺序的选择依据不是
> 「哪个更符合直觉」，而是「**哪一侧有自愈代码**」。

两种情形的正确写序**相反**，别照抄：
- **本轮新建了分片**（首片 / 拆片 / missing 片重建，`shardRaw[si] == null`）：**新片 → 既有片 → root**
  （数据先、指针后）—— 新片写失败 ⇒ root 与既有片都没动，等于本次没发生；root 写失败 ⇒ 盘上分片数
  > root.shards，指针**落后**于盘，预筛走 `rebuildIdxRoot` 按盘重建，自愈覆盖
- **只改既有片**（分片布局不变，含大多数「更新」）：**root 先、数据后**（指针先）—— 数据写失败时
  指针指着的仍是旧内容，等于本次没生效，对账（`reconcileIdx`）可自愈。
  ⚠️ 这条**不等于**「更新一律指针先」：更新路径若伴随拆片/首书进新片，同样走上面的「新片先」序

反例（审计 P1-1）：把 root 与全部新分片塞进同一个 `Promise.all` → root 可能先落盘而分片未落。危害不在
指针本身，而在**兜底逻辑会据此误判**：`reconcileIdx` ② 的判据是「指针说这本书在本片、而本片**确凿读到**
却没有它 ⇒ 判为死指针并摘除」，于是那批书被当成死指针摘掉、残缺指针随即落盘固化
（实测 501 本 → 251 本：文件还在，索引不认）。
