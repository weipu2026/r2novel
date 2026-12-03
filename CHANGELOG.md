# 变更说明

> 本文件从 2026-12-03 起维护，一节对应一次发布；待发布/工作区会明确标注。当前发布基线：`d8166a4`（`ccf7170` 之后的文档提交）。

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
