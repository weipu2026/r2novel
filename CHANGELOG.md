# 变更说明

> 本文件从 2026-12-03 起维护，一节对应一次发布；待发布/工作区会明确标注。最近功能部署：`3c75ea8`（Worker 代码与 `5423834` 相同，仅冒烟脚本 / 文档更新）。

---

## 2026-12-06 · 筛选密度与三行面板（工作区，待发布）

| 项 | 内容 |
|---|---|
| 密度 | 桌面作者 / 标签默认窗口各 12 个，手机仍各 5 个；900px 断点变化只重画作者与标签行，不重拉书架 |
| 排版 | 状态 / 作者 / 标签收进同一块浅底面板，行间用发丝线分隔；未选中 chip 改透明底，hover 才浮起；「更多」从虚线胶囊改为无边框文字，避免被误认成筛选维度 |
| 手机 | 作者 / 标签行改为单行横向滚动，溢出时显示右向提示；≤360px 状态行也收成单行滚动，避免 320px 下折成三行 |
| 缓存 | `sw.js` 壳缓存 `r2novel-shell-v22` → `v23`，确保已安装 PWA 能拿到新的 HTML/CSS/JS |
| 验证 | 新增 `ui-filter-responsive.test.mjs` 5 项；`npm run check` 全绿；本地 390 / 320 / 900 / 1050 / 1280 宽度预览；全量测试从 715 项 / 61 文件增至 720 项 / 62 文件 |

---

## 2026-12-06 · 全站 UI 收口：作者折叠、筛选空态与阅读器细节（工作区，待发布）

| 项 | 内容 |
|---|---|
| 筛选密度 | 作者行改为与标签行同款折叠：默认各显示 5 个，余下进「更多 N ▾」；选中的作者/标签即使被挤出窗口也强制置顶。作者计数不再硬截 12 位，展开能看到全部 |
| 触控 | 手机端筛选 chip 增加 `min-height: 32px` 与 6px 上下内边距，视觉仍轻薄；320px 下状态/作者/标签行由三行降到两行，页面无横向溢出 |
| 重置语义 | 「全部」补 `title` / `aria-label="清除全部筛选"`（它实际清搜索/标签/作者/完结/阅读状态/星标六维）；筛选无结果不再只留一句文案，增加「清除全部筛选」按钮，复用 `resetFilters()` |
| 章节收尾 | 非末章末尾加「本章完 · 下一章 →」，点击复用 reader 的 next 动作；末章只显示「本章完 · 已是最后一章」，不新增固定栏 |
| Aa 面板 | 新增宋体/黑体两档正文字体（`ff` 持久化）；浏览器/PWA `theme-color` 跟随阅读主题，离开阅读页恢复站点深色 |
| 视觉 | 8 色伪封面从高饱和糖果色收到低饱和书脊色（白字对比度 ≥4.4）；状态/作者/标签/作品 chip 收敛到 `.chip` 基类，避免样式漂移 |
| 缓存 | `sw.js` 壳缓存 `r2novel-shell-v20` → `v22`（v21 为本地中间版本，未发布） |
| 验证 | `npm test` 715/715（61 文件）；`npm run check` 全绿；本地 390/320/1050 宽度实测书架、筛选空态、阅读器章末、字体切换与主题色 |

---

## 2026-12-05 · 书架筛选归并 + 继续阅读移除（已推送 `ce488e6`）

| 项 | 内容 |
|---|---|
| 变更 | 星标 / 完结 / 连载中从搜索框后的「作品」弹层移入状态行，与「全部 / 未读 / 在读 / 已读完」同组；工具行只留搜索与排序 |
| 移除 | 删除「继续阅读」三张卡、`#continueWrap/#continueCard` DOM 与全部专属 CSS；默认最近阅读排序和置顶已覆盖续读入口，避免同一本书在首屏重复出现 |
| 布局 | 状态行内两组 chips 自动换行；窄屏收起中间分隔线，避免换行后悬空；≤360px 再收紧阅读状态 chip 间距，避免 320px 极窄屏 4 个状态多折一行 |
| 手机输入 | ≤899px 工具行搜索框/排序下拉提升到 16px，避免 iOS Safari 聚焦时自动放大页面；同断点收起状态分隔线，平板窄栏换行也不悬线 |
| 缓存 | `sw.js` 壳缓存 `r2novel-shell-v18` → `v20`，确保已安装 PWA 能拿到新 HTML/CSS/JS |
| 验证 | `npm test` 710/710；`npm run check` 全绿；本地移动宽度（390–438px）预览确认两组 chips 换行与对齐正常 |

---

## 2026-12-05 · 部署冒烟修复（已推送 `3c75ea8`）

| 项 | 内容 |
|---|---|
| 状态 | Actions run `47374114418` 全绿；生产冒烟与部署后版本核验通过 |
| 根因 | replace 已改为 `newId()` 独立章 key，但 `scripts/smoke.mjs` 仍按旧契约硬编码 `1..N`：正文写不进新章表 → publish 抽样失败 → 后续 v1.1 编辑全链路 409 |
| 修复 | 冒烟统一使用 replace/append 响应里的 `chapterKeys` 定位正文、PATCH 与插入位置；补「replace 使用独立章 key」断言 |
| 验证 | 本地 dev-server + `SMOKE_CLEANUP=1`：55/55；单测 713/713；`npm run check` 全绿 |

---

## 2026-12-04 · 手机阅读器 P0–P2 + P1–P3 审计修复（已推送 `5423834`）

| 项 | 内容 |
|---|---|
| 状态 | 已推送并部署；Actions 因本文上一节的冒烟脚本旧契约在「生产冒烟」失败 |
| 范围 | 系统返回键 / 目录搜索与跳章 / 字号行距锚定 / 手机底栏收敛 / 章内进度线 / 离线状态与删除；上传 replace/append 回滚、发布快照、进度 OCC、root 滞后兜底、插章幂等 |
| 测试 | 713 项 / 60 文件；新增 `test/mobile-reader.test.mjs`（6 项）与 `test/review-fix-2026-12-04.test.mjs`（11 项）；`review-fix145c` 的切片宽度随 openRead 增长调整，`review-fix147` 由 `updateProgressLine` 保留 `syncStepBtns` 满足 |
| 门禁 | `npm run check`：`SYNTAX_OK · 114 files` / `CROSS_LAYER_OK · 25` / `MODULE_OK · 26` / `STORE_API_OK · 10 原语` / `SHELL_OK` |
| 同工作区 | 另含上一轮未提交的书架三行筛选（状态 / 作者 / 标签）与书卡标题两行截断 |

一句话：**把手机阅读从「能读」推到「敢用系统返回键、敢在长书里跳章、调字号不丢位置、断网知道哪本下过」；所有新交互都有源码级回归钉住。**

### P0 · 系统返回键
- 阅读页历史层分两道：`openRead` 在 `openBook` 前先压一层（覆盖 meta/进度两个往返，弱网下点完书卡按返回不会退出 PWA），`openBook` 揭页后再回调补一次（幂等）；URL 不写 book id。
- `readOpenSeq` 作废在途开书：系统返回/登出/切视图后，晚到的 `openBook` 不得再揭阅读页；开书失败按「阅读页是否已揭出」分别清历史层或回书架。
- 系统返回先 `closeTopLayer()`：更多菜单 / 设置 / 目录逐层关闭并把阅读层补回；再按一次才回书架。
- 顶部返回统一走 `history.back()`，`readerBackPending` 防双击重复退出；登出/会话过期/开书失败都会清历史层，登录页不会被返回键盖回书架。
- 真机尺寸验证覆盖：返回关更多、返回关目录、返回回书架、前进清理、弱网开书即返回。

### P1 · 目录、字号、底栏
- 目录抽屉新增搜索框：`42` / `第 42 章` 直接跳，章名模糊过滤最多 80 条；只查内存章表，不发请求。空结果不再让 `markCur()` 在文本节点上取 `dataset` 抛错。
- 字号/行距改为 `applyTypography` + `typographyAnchor`：变更前记章内比例，下一帧按新高度恢复 `scrollTop`，滑杆拖动锁同一锚点；移除 A−/A＋。
- 手机底栏 6 → 4：上一章 / `第 x/y 章`（点开目录）/ Aa / 下一章；下载、删除离线、导出进顶栏「⋯」，按钮最小触区 44px，320px 宽不溢出。

### P2 · 进度线与离线
- 底栏上沿 2px 进度线按「当前章 + 章内比例」连续填充；滚动用 rAF 合并，只重绘不写盘。
- 更多菜单显示离线状态：`N 章` / `缺 N 章`，支持更新与删除；顶栏「⋯」小圆点表示当前书已离线。
- 下载改为**先写正文、再写书目**；缺章空串不落库，`offline.getChapter` 把空串按缺失处理，断网显示「加载失败，点按重试」而不是白页。
- 下载期间换书/登出会中止写入，避免 `clearAll` 之后迟到的 IndexedDB 写把上一会话正文留在本地。
- `#readScroll` 加 `overscroll-behavior-y: contain`，章首继续下拉不触发页面刷新。

### P1 · 数据安全（本轮审计）
- 整本替换不再复用旧 `1..N` key：新表用 `newId()` 独立 key，旧正文在 publish 成功前保持原样；replace 首次把原书快照写入 `meta.prev`，连续 replace / 重试保留最早快照。
- `apiRollback` 的 replace 分支真正恢复 `meta.prev` 的标题/作者/备注/标签/章表/字数/cleanVer/置顶/完结/状态，并恢复每章 `words` 基线；append 只有令牌匹配且整表与 pending 一致时才截断，否则返回 `rolledBack:false / degraded:true`。
- publish 的 `meta.prev` 与 append `pending` 保留到回收站/同名终判全部通过之后才清理；发布中途 409 仍能完整回滚。
- 上传 `uploadToExisting()` 在 updateChapters 成功后的 bulk/publish 4xx 也先探测真实状态再决定回滚；`cleanupCreatedBook()` 只在 `creating/missing` 时删，`ready` 不误删。
- 阅读器 `curRatio()` 排除 `.ch-loading/.ch-retry`，加载占位不再被当成正文写 100%。

### P2 · 逻辑与移动端（本轮审计）
- 阅读进度队列按书隔离（`progQueued` Map / `progFlight` Set / `progBase` Map）；`onHidden` 在飞时入队；离线队列带 `baseAt` 并按服务端时间轴判新旧，基线未知时保留队列等 `syncFromServer()` 补发；写成功基线只前进不倒退。
- `apiProgressPut` 的 clamp 写回先比较当前 `updatedAt`，旧比例不覆盖新进度；`apiProgressGet` 对 root 滞后/损坏的 ready 书不再误判 404。
- `apiChapter` 改为读完整 meta 并校验 key 仍在当前章表；章节响应 `private, no-store`，登出后不再命中浏览器 HTTP 缓存。
- root.map 滞后时，`apiBookMeta` / `apiChapter` / `apiRawGet` 会经回收站与全量索引复核，ready 书不再被误杀；creating 草稿统一回 409。
- 单本超过 `CHAPTER_MAX` 时 `wordCount` 按**实际收下的章**重算，不再把被截掉章节的字数算进书架。
- 标签写入/统计去重；批量改书与标签合并的 `updatedAt` 移入 CAS transform，重试不写回旧时间。
- 书架/标签 ETag 增加 schema salt（`bv2`/`tv2`），旧客户端不会凭旧 ETag 拿 304 用旧结构。
- 三行筛选固定为状态 / 作者 / 标签，作品筛选移入工具行；标签云不再截断 12 个；书名与正文标题两行截断。

### P3 · 一致性与冗余清理（本轮审计）
- 插章增加 `opId` 幂等：客户端按「书 + 章表 + 插入位」派生 16 位 hex，服务端用 `i+opId` 作 key；响应丢失/双击重试只落一章，CAS 内也有重复 key 短路。
- 建书 meta 补 `chapterCount`，并改为先写 meta 再写 status；status 写失败清理刚写的 meta，少留无人认领草稿。
- `sweepOrphans()` 的 live 集合加入 `meta.prev.chapters`，防止惰性清扫删掉回滚仍需的正文。
- 删除无调用方的 `readStatus()`；`apiTrashList()` 的 restorable 按状态区分 creating；OPDS 缺章给提示；`migrateV1()` 条件写失败采用远程 root。
- 新增回归：`review-fix-2026-12-04.test.mjs` 覆盖建书草稿 409、root 滞后四端点、超限字数、chapterCount、插章串行/并发幂等。

### P3 · 二次审计收口（工作区）
- `readIndex()` 补回 `incomplete` / `shards`，让 `apiBookMeta` / `apiChapter` / `apiRawGet` / OPDS / 标签 / 建书的 503 fail-closed 分支真正生效；建书只拒绝 `broken` 分片，`missing`（无内容可丢）仍允许重建写入。
- `editableMeta()` 与 `apiBookMeta()` 共用同一套 root 滞后兜底：`root.map` 漏书时先查回收站，再全量分片确认；分片不完整 503，不再把「能读」的书判成「不能改」。
- `apiPatchBook()` 的 `idx.save()` 失败不再把已落盘的 meta 报成 500，返回 `503 + indexPending`；重放撞并发软删返回 409，客户端回滚并刷新书架。
- 插章 `opId` 回放前重读当前 meta/回收站，写后再次复核；章节在回放窗口被并发删除时回收刚写出的正文并返回 409，不再留下无人引用的对象。
- 书架搜索只匹配书名 / 作者 / 标签：备注不在索引里，移除 `matchTerms` 的 `b.note` 死分支及对应“备注可搜”测试，避免刷新/换设备后语义不一致。

### 验证
- `npm run check`：`SYNTAX_OK · 114 files` / `CROSS_LAYER_OK · 25` / `MODULE_OK · 26` / `STORE_API_OK · 10 原语` / `SHELL_OK` 全绿。
- `npm test`：713/713；`mobile-reader.test.mjs` 6 项覆盖 P0–P2 的结构契约，`review-fix-2026-12-04.test.mjs` 11 项覆盖本轮 P1–P3 与二次审计收口的关键回归。
- Playwright/Edge 390×844、320×700、1280×900：书架、阅读页、更多菜单、目录搜索、字号锚定、离线下载/删除、返回/前进脚本通过。

### 已知边界
- 离线只做「显式下载整本 + 已下载书的当前章/后 2 章预取」；未下载书不自动缓存，「当前章 + 后 N 章」的自动离线仍是后续项。
- 书架搜索只覆盖书名 / 作者 / 标签；备注仍保存、可编辑，但不进书架索引，暂不支持备注搜索。
- 字体族、自动夜间、书签、Wake Lock、超长章虚拟化仍属后续体验项。
- 本轮未提交/未推送，线上仍是 `26fce74`。

---

## 2026-12-03 · 索引/回收站/容量第二轮审计修复

| 项 | 内容 |
|---|---|
| 状态 | 本次发布提交，随 `main` 推送由 GitHub Actions 部署 |
| 规模 | 37 个已跟踪文件 + 2 个新增测试文件（精确行数见 `git diff --stat`；新增测试在本次提交纳入） |
| 测试 | 690 项 / 57 文件，690/690 通过（本机用 Git Bash 提供 `deploy-precheck` 所需的 `bash`） |
| 门禁 | 111 files / 25 交叉层 / 26 模块 / 10 存储原语 / SHELL 全绿 |
| 新增回归 | `post-review-2026-12-03`（10 项，第一轮）+ `post-review-2026-12-03b`（4 项，第二轮） |
| 部署 | GitHub Actions `deploy.yml`，push `main` 自动执行 |

一句话：**把「读不到当没有」「半写当完整」两类索引事故收口；补上高号孤儿片、旧 304、41 片容量、回收站损坏等第二轮审计漏洞，并把复现固化为回归测试。**

---

### 一、P0：索引数据完整性

- **分片缺失/双坏不再伪装空书架**：`loadIdxShard` 保留 `missing/broken` 语义；全量 `openIndex` 标记 `incomplete`，`GET /api/books` 返回 503；`saveOnce` 对缺失的已声明分片拒写，避免下一次发布把老片覆盖成空片。
- **root 与分片半写可回滚**：既有片路径 root CAS 成功后分片失败时，用写前 root 快照按新 etag 回滚；root.bak 也改为主 root CAS 成功后再写，失败方不动 bak；`repairRootFromDisk` 只以盘上实际读得出的分片重建，0 片时拒绝写空 root。
- **彻底删除在架守卫**：`purgeOnce` 改用 `indexHasStrict`，移除「1 小时内不检查」；root 损坏、片缺失、map 命中但片内无书都按未知处理，不清理；已软删/恢复后 `idx.save` 失败会标记 `blocked`，交给全量核验。
- **发布不再半上架**：`apiPublish` 的 `idx.save` 失败会回滚 root，老书不消失、新书不留下指针；发布前容量预检拒绝第 41 片。

### 二、P1：回收站、草稿与前端缓存

- **trash JSON 语法损坏 fail-closed**：`parseTrash` 仅把「合法 JSON 但结构不对」归一为空表；语法损坏抛 `TRASH_CORRUPT`，上传/发布/删除/清空/列表全部 503，原文不覆盖。
- **append 回滚缺 pending 不再标 ready**：无 `meta.pending` 的 append rollback 返回 409，章表不截断；有 pending 但 batch 不匹配仍只恢复 ready，不误截。
- **已软删 creating 草稿的 `/raw` 404**：`apiRawGet` 补 `inTrash`，已删草稿不再能读原件。
- **残留清理保护无主草稿**：`apiPurgeOrphans` 未命中 `live` 的 id 先按预算读 meta，有 meta 一律保护；预算不足 deferred。
- **分片 `.bak` 写序**：主片 CAS 成功后才写 `.bak`；新片把首份内容作 bak 基线，失败方不覆盖 bak。
- **前端 4xx 不回退离线**：`fetchChaptersAll`、`reader.openBook`、`loadChapter` 对 401/404/409 不再读 IndexedDB 旧正文；删除书/批量删除清离线缓存；新增 `offline.delChapter`。
- **就地编辑可安全重试**：插入/删除/改章的索引/进度同步失败降级为可重试；删除正文失败登记 `meta.orphans` 并返回 ok；PATCH 正文改为旧 ETag 条件写，避免并发正文/meta 顺序错位。
- **`idx.save` 的 `skipped` 不再被忽略**：发布/回滚命中 skipped 返回 409，不谎报成功。

### 三、P2/P3：容量、自愈与脏数据

- **容量口径统一**：`IDX_SHARD_CAP=40`、`IDX_SHARD_MAX=250`；迁移/建书/发布/恢复/批量接口超限 409；末片满时 upsert 不再拆出第 41 片。
- **索引自愈**：root 缺失/形状损坏/`shards:0` 但盘上有片/盘上有更高号片/v1Bak 半迁移/清单截断，分别走迁移、重建或明确失败；`rebuildIdxRoot` 按「最大片号+1」判上限，null 条目不 500。
- **指纹与 304**：`idxFingerprint` 加入盘上最大片号；高号孤儿片存在时不再按旧 root 指纹命中 304；`/api/books` 与 `/api/tags` 都不会缓存不完整布局。
- **数值与字段防御**：`wordCount`/`cleanVer`/进度 `ch`/时间戳/tags/OPDS 计数全部夹取有限数或类型；`safeStr` 保留书名/章节标题里的 `/` 与 `\`。
- **进度与鉴权**：`apiProgressPut` 写前校验 root/meta/trash；`apiProgressGet` 对已删/不在架有进度返回 404；无 `CF-Connecting-IP` 时 `clientIp` 不再信任可伪造 XFF；爆破与 trash 重试耗尽后走最后一次 CAS，不无条件覆盖。
- **前端细节**：回收站「保留 15 天」跟随 env；章节缓存只有 URL 真带 `?v` 时才发一年 immutable；空分片直通拼接不再产生尾逗号。

### 四、第二轮新增发现（本轮补齐）

- root 合法但盘上出现更高号孤儿片时，全量读只读 `0..root.shards-1`，高号片里的书永远不出现；现在全量打开先 list 探测并由分片重建。
- 同一场景旧 ETag 会命中 304，缓存把孤儿片永久遮住；指纹加入 diskMax，且 diskMax ≥ root.shards 时直接放弃缓存。
- `root.shards:0` + 盘上已有 `s0` 时，single/append 不读盘上首片，可能覆盖老书；现在 single/ids 也先自愈。
- `rebuildIdxRoot` 只数片数不数最大片号，单个高号片可导致一次自愈读上千片；现在按最大片号+1 拒绝。
- 分片里的 null 条目会被 `spliceTexts` 原样拼进 `/api/books`；现在标脏并退回解析路径。
- `repairRootFromDisk` 在 0 片时可能写空 root；现在直接返回 false，交给下一次 openIndex 自愈。

### 五、验证

- `npm run check`：`SYNTAX_OK · 111 files` / `CROSS_LAYER_OK · 25` / `MODULE_OK · 26` / `STORE_API_OK · 10 原语` / `SHELL_OK`。
- `npm test`：690/690 通过；`deploy-precheck` 的 bash 用例用本机 Git Bash 跑通。
- 索引事故复现：缺片书架/发布 503、s0 不被重建；trash 损坏写路径 503 且原文不变；append 无 pending rollback 409；purge 在架守卫保留书与 meta；发布分片失败 root 回滚；高号孤儿片/旧 304 两本书都可见。
- `git diff --check` 通过。

### 六、升级与回滚

- 升级：直接部署，无数据迁移、无索引重写；容量上限只影响此后的新增。
- 回滚：按本次发布 commit revert，或部署上一版 `d8166a4`；前端 SW 会随内容哈希换版，无需手动清缓存。

### 七、已知边界（有意保留）

- `apiBookMeta` 的同源 GET 仍会惰性清理 `orphans`，`apiTrashList` 仍会惰性推进回收站清理；这是既有语义，现有测试依赖。
- `apiPatchChapter` 是 meta CAS + 正文旧 ETag 条件写，没有跨对象事务；极端并发 PATCH 仍可能让其中一个返回 409，客户端重试收敛。
- 免费版 10ms CPU 的建议规模仍按千本级留余量；40 片/1 万本是索引硬上限，不等于性能舒适区。

---

## 2026-12-03 · 书架缓存与 304、上线前审计、残留整批清理

| 项 | 内容 |
|---|---|
| 提交 | `ccf7170`（父 `23f3cbf`），推送 `3eb4cdc..ccf7170` |
| 规模 | 47 个文件，+3118 / −431 |
| 测试 | 676 项 / 55 文件全绿（上一版 598 项；本轮新增 7 个测试文件共 75 项，另在既有文件补 3 项） |
| 门禁 | 109 files / 25 交叉层 / 26 模块 / 10 存储原语 / SHELL 全绿 |
| 部署 | GitHub Actions `deploy.yml` run 47066142456 成功；线上 `novel.114446.xyz` 抽验 304 生效 |
| SW | 缓存版本随内容哈希更新（`diag.js` 属懒加载清单，内容变化必须换版本） |

一句话：**书架千本刷新的成本从「每次付 CPU + 0.3MB 流量」改为「没变就 0 字节」，并修掉 12 处上线前审计发现的缺陷，残留检查支持一次清空。**

---

### 一、书架读取：指纹 → 304 → L1 → L2 → miss

#### 改造前的账

1000 本 / 4 片实测（本机飞腾 D2000/8，约等于 Worker 的 2 倍耗时）：

- miss 一次 **10.0–10.9 ms**（折 Worker ≈ 5.4 ms），成本随本数线性增长约 **11 µs/本**；
- 免费版 10 ms CPU 硬顶对应的红线约 **1900 本**，建议按 1500 本留余量；
- 每次刷新都要传整份书架 **约 0.3 MB**，CPU 之外还压着流量。

#### 改造后的四条路径

| 路径 | 触发条件 | 本机耗时 | 折 Worker | 传输 |
|---|---|---|---|---|
| **304** | 浏览器带 `If-None-Match` 且 ETag 未变 | 2.8 ms | **0.3–0.5 ms** | **0 字节** |
| **200 命中** | 无校验器，但指纹未变 | 4.1 ms | ≈1.4 ms | 全量 |
| **miss** | 任何写操作之后第一次 | 10.0 ms | ≈5.4 ms | 全量 |
| 纯指纹 | 只发 `head` 探针 | 2.4 ms | — | — |

其中本机数字含测试 mock 自算 SHA-1 的约 2 ms，真实 R2 的 etag 由服务端随 `head` 返回，不付这笔。指纹本身只有 2.45 ms，却能让一次刷新彻底免掉正文传输。

#### 实现位置与关键判据

新增 `src/api/idx-cache.js`，`/api/books` 与 `/api/tags` 共用同一套逻辑，避免两处各写一份：

- **指纹 = root etag + 逐片 etag**。只看 root 是错的：PATCH / 进度 / 星标这些最高频的写只改分片内容，`root.json`（v/shards/map）字节不变 → 缓存会把旧书架吐回去（首版即被自己的测试证伪：盘上 `star=true`、GET 返回 `false`）。
- **次序固定为 指纹 → 304 → L1 → L2 → miss**。304 必须早于 L1，否则 L1 命中直接返回 200 + 全量，304 永远没机会。
- 响应头 `private, no-cache`（**不能是 `no-store`**，否则浏览器不存响应、永不发 `If-None-Match`）。
- ETag 的 salt 必须含 `trashDays` —— 它不进指纹但会改 body，漏了就是运维改 `TRASH_DAYS` 后客户端永远看不到新值。
- `If-None-Match` 用弱比较，支持 `*` 与逗号列表；ETag 内部不得出现逗号。

#### 两条自我设限

- **`FP_MAX_SHARDS = 22`**：命中是 `1+K` 个子请求，miss 是 `1+2K`（探针 + 正文重读），再加 ≤2 次 Cache API，`1+2K+2 ≤ 46` 才不会撞 Workers 的 50 子请求硬顶。超限直接放弃指纹、退回一次全量读（**0 次 head**），不是「尽量算一算」。
- **`headEtag` 抛错一律降级为 miss**：少一次命中只是慢，抛上去就是书架 500。同理，指纹为 null 时把缓存槽置空，而不是存一个 null 指纹顶掉有效槽。

#### 需要知情的代价

- 私人书架可能被浏览器落到磁盘缓存（`private, no-cache` 的语义）。换来的是千本刷新 0 字节，已确认接受。
- miss 路径多付 K 次 `head`。R2 的 `head` 与 `get` 同为 Class B 计费，「省的是几百 KB 的流读取，不是操作次数」；因此**不给 OPDS 加同样指纹**（它 miss 本来就是 1+K 次 get，加完变 1+2K，40 片时 81 > 50）。

---

### 二、上线前审计：12 处缺陷

#### 服务端

| # | 现象 | 根因 | 处理 |
|---|---|---|---|
| 1 | 批量操作漏处理某些书，被计成失败 | 指针错位（map 命中但分片内容缺书）后既不在目标列表也不在 deferred | 回传 `deferred`（幽灵 id + 超单批上限的尾巴），客户端排回队列；整批零进展即收手，不空转 |
| 2 | 删除失败后书「书架没有、回收站也没有」 | 先摘索引再写 trash，trash 写失败即永久不可见 | 顺序改为 **先写 trash、再摘索引**；失败时最多留一条可幂等清理的记录 |
| 3 | 恢复阅读定位到不存在的章节 | `PUT /api/progress` 原样存客户端给的越界 `ch` | 越界时把钳制后的真值一并写回（仅越界时多一次写） |
| 4 | 翻页每次白付一轮 R2 往返 | 状态副档与正文串行读 | 改 `Promise.all` 并发；**creating 态仍返回 409、绝不回吐已读到的正文** |
| 5 | OPDS 命中时把私人书目缓存 60 s | 缓存副本带 `max-age`，命中直接 `return hit` | 命中重包 `no-store`；content-type 提为模块级常量，避免引用函数后部局部变量导致 TDZ 500 |
| 6 | `chapters: null` 返回 500 | 直接取 `body.chapters.length` | 字面量 null 返回 400 |

#### 前端

| # | 现象 | 根因 | 处理 |
|---|---|---|---|
| 7 | 每读一章返回书架，字号/主题/行距被重置，刷新又「恢复」 | `resetPref()` 被放进 `closeReaderIfLoaded()`，而它也被「返回书架」调用 | 复位挪到 `finishLogout`；用例双向断言（登出必须有、返回书架必须没有） |
| 8 | 刚保存的书名/标签被旧值换回 | 乐观更新后并发 `loadShelf` 后返回，世代校验放行 | `safePatch` / `markReadDone` 合并服务端摘要后 `shelfSeq++`，更早发起的读全部作废 |
| 9 | 删掉某标签最后一本书后，标签云仍显示旧计数、筛选残留 | 单本删除没清 `tagCache`，也没校正 `ui.tag` / `ui.author` | 删除成功后置空缓存并校正筛选，统一走 `reconcileFilters()` |
| 10 | 换关键词再点删除，连带删掉视野外的书 | 剪选逻辑内联在渲染里 | 下沉为纯函数 `store.pruneSelection`，只剪不可见的 |
| 11 | 登出后批量导入仍在跑，最后在登录页弹「失败 N 本」 | `clear()` 只丢会话对象，循环下一轮 `begin()` 又重建 | 新增不可逆 `cancel()` 闩锁，循环每轮检查；**复位只在 `handleFiles` 入口**，不能放进 `begin()` |
| 12 | 编辑器 Esc 关窗后提示「已保存」，实际还在写 | 关窗不收尾，`loadShelf` 读到写前摘要 | 关闭钩子改 `ceCollectWhenIdle`（等写锁归零，≤5 s），延后路径静默不提示 |

附带：登出清 `colorCache` 与阅读偏好；`reader.applyPref` 的字号/行距文本改为无条件同步；标签治理时若 `loadShelf` 失败强制回源，避免对着旧标签重放合并；清洗器的 `detectEncoding` 只解一次胜出编码，取消态不回退主线程；忙碌遮罩记录归属，作废轮不撤新一轮的遮罩。

---

### 三、新功能：残留检查「全部移入回收站」

「检查残留」面板里，无主书 ≥ 2 本时多出一个整组按钮，整批只确认一次，弹层内显示「正在移入… 3/12」并可随时停止。

实现纪律（不是随手写的并发）：

- **只能串行逐本调 `DELETE /api/books/:id`**。① 无主书不在索引里，`batch.js` 的 `action:'delete'` 只处理在架书（取不到就进 skipped）；② `updateTrash` 是 CAS，重试耗尽会跌进「再读 + 无条件写」兜底，两条并发都进兜底时**后写者覆盖前者**，书会同时从书架和回收站消失。
- 单本失败不中断（记失败数继续）；关窗/换层立即停手（世代 + 遮罩判据，关窗不计失败）。
- 进度写在弹层里而不是 toast —— toast 的 `z-index: 60` 低于遮罩 `70`，会被压暗。

---

### 四、其他改动

| 项 | 说明 |
|---|---|
| `IDX_SHARD_MAX` 500 → **250** | 写传播半径 = 单片书数。1000 本时一次星标的 stringify 从 7.2 ms 降到 4.1 ms。只影响此后新增，存量片不重分 |
| PATCH 回吐索引摘要 `{ ok, book }` | 客户端就地合并，不再为改一个标签重拉 0.3 MB 整份书架；`readDone` 清除必须显式回 `null` |
| `/api/tags` 改为本地派生 | 标签计数就在每条书目的 `tags` 里，`countTags()` 与接口排序逐项一致；chips 不再为首屏多发一次全量解析 |
| 书架快照写入防抖 300 ms | 三条不变式：读穿待写队列、页面隐藏前同步 flush、`clearAll()` 先撤销待写（否则登出后把前任书架写回） |
| 前端模块拆分 | `panels/diag.js` 从 `app.js` 拆出（300 行），宿主能力经 `diagCaps()` 注入；`upload/` 与 `panels/` 一律不 import `app.js`，注入的世代令牌必须是取值函数 |
| `verify-deploy` | 文件清单补上根路径 `/` |

---

### 五、配置与运维变更

- `wrangler.toml` 的 `[vars]` 删除 `SESSION_DAYS`、`BRUTE_LIMIT`、`BRUTE_LOCK_MS`、`BRUTE_LOCK_MAX_MS`，默认值统一由代码兜底（30 天 / 5 次 / 10 分钟 / 1 小时），与本轮删除值完全一致，**不改变线上行为**。门禁会拦「配置里再写一份默认值」。
- ⚠️ 改会话时长/防爆破阈值请改 `src/api/auth.js` / `src/core/brute.js` 的兜底值并发版。**不要改 Dashboard**：`wrangler deploy` 会按配置文件同步 `[vars]`，未声明的 dashboard 变量每次部署都会被删除。
- 冒烟口令环境变量为 `SMOKE_PASSWORD`（与 `.dev.vars` 里的 `ADMIN_PASSWORD` 同值）。

---

### 六、验证

- **单测 676/676**（较上一版 +78），新增 7 个文件：`books-cache`（21 项）、`audit-2026-12-03`（19 项）、`perf-2026-12-03`（19 项）、`preflight-2026-12-03`（7 项）、`diag-ui`（5 项）、`shelf-cache-debounce`（4 项）；另在 `diag` 补 2 项、`stale-state` 补 1 项。
- **五道门禁全绿**：109 files 语法、25 文件跨层白名单、26 模块一致性、10 存储原语三端同构、SW 清单双向比对。
- **反向验证 12 条全部变红**（改坏必被抓住）：去掉 ETag salt、永不 304、304 挪到 L1 之后、去掉 `headEtag` 降级、指纹超预算、`resetPref` 放回原处、去掉 `shelfSeq++`、`cancel` 改回 `clear`、批量改并发、去掉关窗判据、失败即中断、OPDS 命中不重包。
- **线上抽验**：`/` 带 `If-None-Match` 返回 304 + 0 字节；`/api/books` 无会话返回 401 + `no-store`；`/sw.js` 已换新缓存版本。

---

### 七、已知边界（有意不做）

| 项 | 结论 |
|---|---|
| 书架上限 | 免费版 10 ms CPU 对应约 **1900 本**，建议按 1500 本留余量。要上 3000 本需做「零解析快路径」（只读 root + 拼文本，不 parse 不对账），本轮未做 |
| 万本书 | `FP_MAX_SHARDS = 22` 约支持 5500 本；再往上 CPU 先撞顶，不是子请求先撞 |
| OPDS 加指纹 | 不做，miss 会变 1+2K，40 片时超 50 子请求硬顶 |
| 书架前端虚拟化 | 不做。触发条件：>200 本且 `renderShelf` 单次 >50 ms；届时优先「服务端分页 + 服务端排序」 |
| `l2Put` 改 `waitUntil` | 不做，需要把 `executionCtx` 透传到 handler，收益小于改动面 |
| 私有书架落磁盘缓存 | 接受，换取 304 零传输 |

---

### 八、升级与回滚

- 升级：直接部署即可，无数据迁移、无索引重写（分片容量调小只影响此后新增）。
- 回滚：`git revert ccf7170` 或部署 `23f3cbf`。前端 SW 会因内容哈希变化自动换版，无需手动清缓存。
- 回滚后：旧版本不发 ETag，浏览器只会按普通请求重新拉全量，不会读到脏数据；代价是千本刷新回到约 0.3 MB/次。
