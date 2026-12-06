# r2novel · 个人私有在线小说仓库

> **电脑上传 txt（支持批量导入）→ 浏览器自动清洗分章 → 手机优先网页阅读 · 进度云端同步 · 分类治理 · 整本离线**
> Cloudflare Workers + R2 免费层（约 $0/月）· 前端零依赖原生 JS · PWA 可安装 · 仓库零凭据

**主场景**：电脑上传为主 · 手机阅读为主。库完全私有（口令登录），R2 桶不公开、无直链，一切读写经 Worker 鉴权。

**品牌**：「私人书屋」—— 登录页 / 书架 / 浏览器标题 / PWA 安装名全部统一；桌面端浏览器访问自动启用左目录栏阅读布局。

---

## 功能说明

**核心流程**：电脑上传 txt → 浏览器本地自动识别编码、清洗排版、智能分章 → 上传清洗后章节到私有 R2 → 手机/电脑网页阅读、进度云端同步 → 整本可离线、可经 OPDS 喂给第三方阅读器。

### 📤 上传（电脑体验最佳）
- **导入方式**：点击选择（**支持一次多选，批量导入**）/ 拖拽多文件 / 单文件预览确认 / 直接粘贴文本；单文件 ≤ 50MB
- **批量导入**：一次选 N 个 txt，作者/标签/备注作为这批的统一默认值（可留空，之后用书架批量打标），串行逐本「清洗 → 自动入库」（书名取文件名，与书架同名自动跳过），进度逐本反馈；章节正文走 bulk 通道（40 章/请求、服务端并发写），请求数只有逐章上传的几十分之一
- **编码自动识别**：UTF-8 / GB18030 / Big5 三路解码 + 可读性打分判优（已规避 GBK 全字节合法陷阱），识别不准可手动切换重洗
- **8 项可勾选清理**：去 [1] 脚注、清乱码与替换符、合多余空行、段首缩进规范化、合并硬件断行、引号统一、去站点残留/广告行、去 Markdown 符号；「清洗排版」总开关可一键关闭（关闭则只解码 + 分章）
- **智能分章**：自适应识别 第X章/回/节/卷、Chapter N、「标题与正文同行」等格式，引号归章、单章书取书名、误抓修复；预览页可逐章核对再入库
- **去重提醒**：建书撞同名时弹窗选择 **替换 / 追加章节 / 另存副本**；替换尽量按同名标题保留阅读进度
- **超大单章自动分段**：分章引擎无法识别章标识（整本兜底为一章）且超过服务端单章 2MB 上限时，上传前按 UTF-8 字节边界自动切成 ≤1.9MB 连续段（切点绝不劈裂多字节字符，标题自动加「（1）（2）…」），不再因单章超限中断留下半成品书

### 📚 书架（百本量级治理）
- **分类导航栏**：`状态` 行含 `全部 / 未读 N / 在读 N / 已读完 N` 与作品状态 `★ 星标 N / 完结 / 连载中` 两组 chips；另有 `作者`、`标签` 两行；组内单选、维度间可叠加，标签列固定对齐
- **筛选行固定为三行**：状态行 / 作者行 / 标签行，收在同一块浅底面板中，行间发丝线分隔；作者或标签为空时整行收起；作者/标签行桌面默认各显示 12 个、手机各 5 个，余下用「更多 N」展开（展开时只重画本行，不重跑书架）；手机端作者/标签行单行横向滚动，避免长名字把「更多」单独顶到第二行；「全部」同时重置搜索/标签/作者/完结/阅读状态/星标六个维度，并带「清除全部筛选」的辅助语义；筛选无结果时给出明确的清除按钮
- 五种排序（最近阅读 / 最近更新 / 创建时间 / 书名 / 字数）+ **置顶**、书名/作者/标签即时搜索
- **桌面书架卡（≥900px）**：左侧首字母色卡、色卡下 `⋯`，右侧书名（默认两行高度，单行书名垂直居中、双行书名正好填满；两行时自动降一档字号以多露标题，超过两行截断）/ 标签 / 章数字数与阅读进度同一行；星标固定在右上角，不再保留底部状态栏；桌面卡约 112px，桌面最多显示 4 个短标签，手机/平板旧卡仍只显示前 2 个，避免挤掉章数字数
- **卡面标记**（三种语义、各一种形制）：**阅读状态**（`x/y` / `✓ 已读完` / 桌面未读显示“未读”，紧接在章数字数后面；章数上万显示 `1.2 万章`，桌面 `已读完` 胶囊缩到 10px，不遮挡标签）、**金色 ★ 纯标记**（星标；桌面右上角，不占预留位，手机端保留原位置）、**左侧金条**（置顶）；「完结」不占卡面，改由上方「完结 / 连载中」筛选查看。另有总字数统计、分页（60/页）
- **手动标记已读完**：书卡菜单可标「已读完」/「标记为未读完」（三态，手动优先于自动判定），自动判定＝停在末章且滚过 90%
- **星标（私人收藏）**：每本书的 `⋯` 菜单都有「标为星标 / 取消星标」，筛选行可单独筛出星标书；桌面星标只作为右上角纯标记出现，不预留空星位；与阅读状态、完结**互不相干**（一本「已读完」的书照样能打星），落 R2 后刷新/换设备都在
- **操作单（⋯ 菜单）**：桌面端贴着触发按钮下拉展开（原先是贴屏幕底部居中，鼠标得横跨半屏去够）；手机端仍是底部操作单——那是拇指够得到的位置，两端各有各的道理
- **批量操作**：多选（可全选/反选当前筛选结果）→ 批量加/移除标签、标完结/连载、移入回收站（后端单批 18 本，自动续调）
- **标签管理**：全量标签清单，改名 / 合并 / 删除自动同步到每一本书（单批 18 本续调）
- **检查残留**：全库扫描孤儿对象（无主书 / 已删书残留 / 章表外正文），确认后一键清理

### ✏️ 编辑章节（已发布书就地编辑）
- 改章节标题 / 替换本章正文 / 任意位置插入 / 删除章（正文一并清理），既有章节 key 永不重排
- 正文编辑区带 **「清洗排版」**：与上传页同一套规则一键清洗本章（所见即所得，点保存才入库）
- 插入 / 删除自动迁移云端进度；每次编辑 `cleanVer+1` 失效阅读缓存

### 📖 阅读 · 手机端（主场景）
- 全屏滚读，**顶/底栏常驻**（不做「轻点隐藏」：工具栏滑出屏幕后正文区并不变大，反而在上下露出两条异色底带）
- **手机底栏只留四控件**：上一章 / `第 x/y 章`（点开目录）/ Aa / 下一章；低频的下载、删除离线、导出收进顶栏「⋯」，书名不再被挤成一两个字
- **目录抽屉**：分页 50/页增量渲染、当前章自动定位展开、已读标记；搜索框按章名过滤，或直接输入 `42` / `第 42 章` 跳章（只查内存章表，不发请求）；长书不用点十几次「加载更多」
- Aa 面板：字号 10–30px（默认 18）、行距 1.5–2.6（默认 1.95）、**宋体/黑体**两档正文字体、**4 主题**（羊皮纸 / 白 / 护眼绿 / 夜间）；调字号/行距时按章内比例锚定，不会跳回章首；浏览器/PWA 顶栏颜色跟随主题
- 正文保留段首缩进；章节头显示「第 x / y 章 · 全文百分比」；章名最多两行，超长截断；章末给「本章完 · 下一章 →」，末章只显示「已是最后一章」，不用把拇指移回底栏
- **底栏上沿 2px 进度线**：按「当前章 + 章内滚动比例」连续填充；轻点预览、再点跳章，拖动松手跳章
- 切后台立即存进度；8 秒节流；离线时进度入队、回网自动补传
- **系统返回键接 History**：目录 / 设置 / 更多逐层关闭，阅读页回书架，不把 PWA 直接退到桌面；URL 不写 book id
- **刘海屏安全区适配**：上下栏高度 = 基准 + `env(safe-area-inset-*)`（配合 `viewport-fit=cover`），顶/底内容不被圆角与指示条遮挡
- 正文区 `overscroll-behavior-y: contain`，章首继续下拉不触发页面级刷新

### 🖥 阅读 · 电脑端
- **左侧常驻章节目录**（可一键收起成竖排书脊，`T` 键切换），右侧正文加宽至 42em
- **键盘导航**：`Space` / `PgDn` / `PgUp` 翻页，`←` / `→` 切章，`Esc` 关面板，`T` 收展目录
- 目录点章即时跳转，当前章高亮跟随

### 📴 离线（PWA）
- 可安装到主屏（manifest + 图标全平台），打开即全屏
- **顶栏「⋯ → 下载整本离线」** 一键把整本写入 IndexedDB（localStorage 装不下整本），断网也能读；下载后菜单显示 `N 章 / 缺 N 章`，可「更新离线缓存」或直接「删除离线缓存」
- 顶栏「⋯」上的小圆点表示当前书已在本地离线；缺章下载不会冒充完整，断网时缺章走「加载失败，点按重试」
- Service Worker 只缓存静态壳（stale-while-revalidate），正文永不进 SW 缓存

### 📡 OPDS 订阅（第三方阅读器 App）
- 标准 **OPDS 1.2** 目录：ReadEra / Librera / 静读天下等支持 OPDS 的阅读器可订阅私人书库——拉书目、整本下载 TXT 本地读
- 订阅地址 `https://你的域名/opds`：**用户名任意、口令即 `ADMIN_PASSWORD`**（HTTP Basic Auth；与网页登录共用同一把防爆破 IP 锁，恒时比较）
- 整本下载走服务端**流式拼章**（书头 + 逐章标题 + 正文，字节流直转不经 JS 编解码，不烧 Worker CPU），章节顺序由章表保证
- 免费计划单请求子请求上限：整本流式导出仅支持 **≤40 章** 的书，更大书请用网页端「导出」（自动逐章拉取拼接，无此限制）
- 注意：第三方 App 内的阅读**进度不会回传**——与网页/PWA 的云端进度不同步，介意请在浏览器里读

### 🧰 书库管理（数据安全）
- **回收站软删**：删除进回收站保留 15 天，可随时恢复；过期惰性清理（挂在回收站页，书架加载永不等待），多章书自动分批删（单批 ≤30 章、并发执行）
- **raw 原件留档**：上传的原件永远在 R2，**一键重新清洗**（换分章规则/清理项后整本重洗，进度按同名章保留）
- **索引 .bak 快照与写序保护**：`root.json` 与既有脏分片在写前各留 `.bak`（新片以首份内容作基线）；只改既有片时指针先落、数据后写，涉及新片时新片先落、root 最后提交；失败会 CAS 回滚或由盘上分片重建，避免半写把书架指针推进到错误布局
- **导出清洗后 txt**：书架菜单或阅读页一键导出（含书名/作者/章节标题）

## 快速开始（本地联调）

```bash
git clone <你的仓库> r2novel && cd r2novel
npm ci                          # 安装 wrangler（唯一依赖，仅部署用）
cp .dev.vars.example .dev.vars  # 填 ADMIN_PASSWORD / SESSION_SECRET

npm run dev                     # → http://localhost:8088（数据落 data-dev/）

npm test                        # 单测 725 项（另开终端）
SMOKE_PASSWORD=<.dev.vars 里的 ADMIN_PASSWORD> npm run smoke    # 端到端冒烟 55 项
SMOKE_PASSWORD=<口令> SMOKE_CLEANUP=1 npm run smoke             # 冒烟 + 自动清走测试书（可重复执行）
```

## 命令一览

| 命令 | 说明 |
|---|---|
| `npm run dev` | 本地联调服务器（端口 8088，与生产共用同一套路由核心代码） |
| `npm test` | 725 项单测（`test/*.test.mjs`，64 个文件）：编码清洗分章 + API 全链路 + OPDS + 书库管理 + 审计回归 + 残留诊断 + 批量/标签治理 + 请求体护栏 + 阅读状态 + 星标 + 索引分片 + CSS 规范 + 章节编辑器 DOM 桩回归 + 状态滞后/乐观更新回归 + 作者筛选回归 + 筛选响应式回归 + 部署预检回归 + 手机阅读器（History/目录搜索/字号锚定/进度线/离线状态）+ UI 收口回归 + 桌面卡四标签/两行书名降字号/右上星标/统计行进度回归 + 索引备份清理 + 逐轮修复回归（review-fix*） |
| `npm run smoke` | 端到端冒烟 55 项：M1 全链路 + M2 管理整套 + v1.1 章节编辑 + OPDS 通道；`SMOKE_CLEANUP=1` 结束自动清理测试书 |
| `npm run check` | 五道门禁：① 跨平台语法检查 ② 跨层依赖白名单（node 侧反向导入）③ 模块一致性（命名导入/再导出存在性、全大写常量漏 import、上传域宿主能力、import/export 路径存在性）④ 三端存储原语同构（10 原语）⑤ SW SHELL 双向比对（静态资源必须预缓存、清单不得指向不存在文件），任一违规 RC=1 |
| `npm run icons` | 重新生成 PWA 图标（零依赖 zlib 手写 PNG） |
| `npm run deploy` | 本地 `wrangler deploy`（日常部署走 GitHub Actions，见下） |

> 桌面 UI 回归（开发期自测，不随 CI）：`node .ui-tests/ui-desktop.mjs` —— Playwright + 系统 Chrome，20 项断言（`.ui-tests/` 不入库）。

## 架构

```
浏览器 SPA（原生 JS，零依赖；编码/清洗/分章全在浏览器端做——免费 Worker 单请求 10ms CPU 装不下）
   │  /api/*  (fetch, 同源 HMAC Cookie 会话)
   ▼
Cloudflare Worker（src/worker.js 薄壳；业务在 src/{core,store,api}/，router.js 只留路由表——本地 dev-server 共用同一套）
   │  鉴权 + 存储；静态资源由 CF 边缘直出（不消耗请求数）
   ▼
R2 桶（私有；无公开读、无直链）
```

## API 一览（除 login / opds / export 外全部需会话；opds 与 export 支持 Cookie 或 Basic Auth）

| 方法/路径 | 作用 |
|---|---|
| POST `/api/login` · `/api/logout` | 口令登录（HMAC 无状态 Cookie，防爆破锁定） / 登出 |
| GET `/api/books` | 书架摘要（pinned/星标 star/标签/字数/完结/阅读状态 readDone/进度镜像） |
| POST `/api/books` | 建书（同名 → `duplicate:true`，客户端引导 替换/追加/副本） |
| GET / PATCH / DELETE `/api/books/:id` | 章节表 / 改书名·作者·标签·备注·置顶·完结·**星标（star）**·**已读完标记（readDone 三态）** / 软删进回收站 |
| POST `/api/books/batch` | 批量操作（加/移除/清空标签、标完结·连载、软删；单批 18 本，超出 `rest` 续调） |
| GET / POST `/api/tags` | 全量标签清单 / 标签改名·合并·删除（单批 18 本，`remaining` 续调） |
| POST `/api/books/:id/restore` | 从回收站恢复 |
| POST `/api/books/:id/chapters` | 重建章表（`op: replace\|append`；replace 记录孤儿章节惰性清理，字数累加） |
| POST `/api/books/:id/chapters/bulk` | 批量传正文（≤40 章/批、服务端并发写、全部校验通过才落盘） |
| PUT / GET `/api/books/:id/chapters/:key` | 传/读一章正文（UTF-8，≤2MB/章） |
| PATCH / DELETE `/api/books/:id/chapters/:key` · POST `.../chapters/insert` | 就地编辑：改标题·正文 / 删章 / 插章（进度自动迁移，cleanVer+1） |
| PUT / GET `/api/books/:id/raw` | 上传/取原件（≤50MB，重洗依据） |
| POST `/api/books/:id/publish` | 发布（并发抽样校验 3 章 + root/分片 `.bak` 快照 + 孤儿章节续清） |
| GET `/api/trash` · DELETE `/api/trash/:id` | 回收站列表（触发惰性清扫）/ 彻底删除（单批 ≤30 章并发删，按 `remaining` 续调） |
| GET / PUT `/api/progress/:id` | 阅读进度 `{ch(1-based), ratio}`；PUT 仅在**换章/读完翻转**时同步书架镜像（越界章号服务端压回末章） |
| GET / DELETE `/api/diag/orphans` | 残留扫描（无主书/残留/章表外正文三类分报）/ 批量删无主对象（活书引用回验拒删） |
| GET `/opds` | OPDS 1.2 书目目录（全量书 + 每书 acquisition 下载链接） |
| GET `/export/:id.txt` | 整本 TXT 流式下载（书头 + 逐章标题 + 正文；≤40 章，超限 409 引导网页端导出） |

**路由参数安全**：`/api/books/:id` 与章节 key 一律白名单 `[A-Za-z0-9_-]{1,80}`，非白名单直接 404（杜绝存储 key 注入与路径穿越）。

### 登录与安全

- **全站 HTTPS**（workers.dev / 自定义域均自动），明文不落线
- **会话**：HMAC-SHA256 签名的无状态 Cookie（`HttpOnly` + `Secure` + `SameSite=Lax`，30 天）；服务器不存会话表，**换 `SESSION_SECRET` 即全员下线**（改口令泄漏后的应急开关）
- **口令比较恒时**：长度差也进比较累积值，时间侧信道不泄露口令长度
- **OPDS / 整本下载通道**：`/opds` 与 `/export/*` 接受浏览器会话 Cookie 或 HTTP Basic Auth（用户名任意，口令即 `ADMIN_PASSWORD`，恒时比较）；错口令走同一把防爆破 IP 锁，锁定期内即使口令正确也 429
- **防暴力破解**（持久化，跨重启/多机房有效）：
  - 按**客户端 IP 的 SHA-256 哈希**计数（不存明文 IP）；
  - 连错 5 次（`BRUTE_LIMIT`）锁定 10 分钟（`BRUTE_LOCK_MS`），**每再锁一轮时长翻倍**，封顶 1 小时（`BRUTE_LOCK_MAX_MS`）——拖死撞库脚本又不至于把自己永久锁死；
  - 失败计数带 15 分钟滑动窗口（隔一刻钟重新计次，不累积冤枉）；
  - **锁定期内即使口令正确也 429**（不给绕过限速逐位试探的机会），响应带剩余分钟数与 `Retry-After`；
  - **成功登录即清零**该 IP 记录；
  - 状态存 R2 `meta/sec/brute.json`（极小文件，过期条目自动清理）。
- **安全响应头**：`_headers` 下发 CSP（default-src 'self'）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`

## 数据布局（R2）

| Key | 内容 |
|---|---|
| `meta/idx/root.json`（+.bak） | 书架索引布局：`{v:2, shards:n, map:{书id:分片号}}`；成员变化才写 |
| `meta/idx/s<N>.json`（+.bak） | 书架摘要分片（≤250 本/片）；写只碰脏分片，改动前快照到片 `.bak` |
| `meta/index.json`（+.bak） | **迁移后冻结保留**（旧代码回滚窗口）；原文另存 `meta/index.json.v1.bak` |
| `meta/trash.json` | 回收站（含分批清理进度） |
| `meta/sec/brute.json` | 防爆破计数状态（IP 只存 SHA-256 哈希前缀，不落明文） |
| `meta/<bookId>.json` | 单书元数据（章节表/作者/备注/标签/置顶/完结/星标/已读完/cleanVer/孤儿章节表） |
| `text/<bookId>/<key>.txt` | 清洗后正文章节 |
| `raw/<bookId>.txt` | 上传原件留档 |
| `progress/<bookId>.json` | 阅读进度 `{ch, ratio, updatedAt}` |

---

## 安装说明（GitHub Actions 一键部署）

填好 Secrets 后，**push 到 main 即自动发布**（也可在 Actions 页手动 Run workflow）。CI 流程：跑单测+语法检查 → 自动建 R2 桶（幂等）→ 部署 Worker → 同步密钥 → **对生产环境跑端到端冒烟（自动清走测试书）**。

### 部署前置
- **Node.js 22+**（`package.json` 的 `engines` 已声明）：本地联调需 `npm ci` 装 wrangler（纯部署可交给 CI，无需本地安装）
- **Cloudflare 账号**：含可用 R2 额度，免费层即可
- **Private GitHub 仓库**：凭据零入库，域名也不入库

### 第 1 步：准备 Cloudflare 侧信息

1. **R2 桶（可跳过）**：桶名已固定为 `r2novel-7d1a`（`wrangler.toml`），CI 首次部署自动创建；要换名就同时改 `wrangler.toml` 与 `deploy.yml`。
2. **Account ID**：[dash.cloudflare.com](https://dash.cloudflare.com) 首页右侧「**账户 ID**」（或 Workers & Pages 概览页右侧）。

### 第 2 步：创建 API Token

dash.cloudflare.com → 右上角头像 → **My Profile → API Tokens → Create Token** → 拉到底 **Create Custom Token**：

| 权限项 | 选择 |
|---|---|
| Account · **Workers Scripts** | Edit（部署 Worker + 写 secrets，必填） |
| Account · **R2** | Edit（自动建桶 + 读写正文，必填） |
| Zone · **Workers Routes** | Edit（仅绑自定义域名时需要；Zone Resources 选 Include → 你的域名所在 zone） |

Continue → Create → **复制 Token**（只显示这一次）。

### 第 3 步：建 GitHub 仓库并填 Secrets

建一个 **Private** 仓库，把本项目 push 上去。然后仓库页 **Settings → Secrets and variables → Actions → New repository secret**，逐条添加：

| Secret 名 | 必填 | 填什么 / 怎么来 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | ✅ | 第 2 步创建的 Token |
| `CLOUDFLARE_ACCOUNT_ID` | ✅ | 第 1 步的账户 ID（32 位十六进制） |
| `ADMIN_PASSWORD` | ✅ | 网站登录口令，自己定（建议 ≥12 位；改后须重新部署才生效） |
| `SESSION_SECRET` | ✅ | Cookie 签名密钥：`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 或 `openssl rand -hex 32`（换新值会让所有已登录会话失效，无害） |
| `CUSTOM_DOMAIN` | 可选 | 自定义域名，如 `novel.example.com`；**留空**则用 `https://r2novel.<你的子域>.workers.dev`。要求域名 DNS 托管在同一 Cloudflare 账号（CI 自动注入路由并建 DNS 记录） |

### 第 4 步：部署

- push 到 `main` → 自动部署；或 Actions → **Deploy** → **Run workflow** 手动触发。
- 全绿即部署完成 + 生产冒烟通过，日志里能看到访问地址。
- **改了任意 Secret 后**：重新跑一次部署（push 或手动），CI 会把新值 `wrangler secret put` 同步到 Worker——Secret 填了不会自动生效。

> **本地 wrangler 部署（备选）**：`export CLOUDFLARE_API_TOKEN=…`，自定义域名取消 `wrangler.toml` 里 `[[routes]]` 注释，然后 `npm run deploy`。
> **部署纪律**：凭据只进 GitHub Secrets / `.dev.vars`，账户与域名标识绝不提交进 git。

## 目录结构

```
r2novel/
├── src/
│   ├── router.js          路由表（handleRequest/handleApi 分发）+ 对外 re-export；本地与线上共用
│   ├── worker.js          Cloudflare Worker 入口（R2 适配 + ASSETS 透传，薄壳）
│   ├── core/              基础层：无业务语义，被其余层单向依赖
│   │   ├── const.js       R2 key 布局 / 单片书数上限 / 批大小
│   │   ├── base.js        HTTP 响应·请求体·编码·客户端 IP·etag 存储助手（mutateMeta 收口在此）
│   │   ├── brute.js       防爆破（IP 哈希计数 + 指数退避锁）
│   │   └── auth.js        会话鉴权（HMAC 无状态 Cookie）
│   ├── store/             存储层：索引与回收站的真源，不碰 HTTP
│   │   ├── shard.js       书架索引 v2：分片 / 摘要对账 / handle 保存（CAS 重放收口在 save 内）
│   │   ├── open.js        索引打开与自愈：v1 迁移 / root 重建 / openIndex
│   │   ├── book.js        单书 meta 与可读性副档读取
│   │   ├── entry.js       meta → 书架索引摘要条目
│   │   └── gc.js          彻底删除 / 孤儿章节惰性清扫
│   └── api/               接口层：一类端点一个文件，参数校验 + 调 store
│       ├── auth.js        登录 / 登出
│       ├── books.js       书架列表 / 建书
│       ├── chapters.js    章节增删改查 / 上传 / 发布
│       ├── progress.js    阅读进度
│       ├── batch.js       批量操作 / 标签治理
│       ├── trash.js       回收站
│       ├── diag.js        残留扫描 / 页分配诊断
│       └── opds.js        OPDS 目录 / 整本流式导出
├── public/
│   ├── index.html         SPA 单页（登录/书架/上传/回收站/阅读；含桌面左目录栏）
│   ├── manifest.webmanifest / sw.js / icons/*.png
│   ├── css/style.css      手机优先 + 桌面（≥900px）三栏阅读布局
│   └── js/
│       ├── main.js        启动入口 + PWA 注册
│       ├── app.js         登录/书架（分类·批量·标签治理）/回收站；上传域经 uploadCaps() 注入 12 项宿主能力
│       ├── dom.js         共享 DOM 层（els/$/$$/esc + IC 图标常量，app 与 upload 共用）
│       ├── reader.js      阅读器（目录双容器/键盘导航/进度/Aa 面板/离线兜底）
│       ├── store.js       API 客户端 + localStorage 镜像 + 并发拉全章
│       ├── cleaner.js     编码识别 + 清理规则 + 智能分章引擎
│       ├── offline.js     IndexedDB 封装（章/书目/离线进度队列）
│       ├── ui.js          共用：忙碌层 + toast + 文件下载
│       ├── exporter.js    共用：导出清洗后 txt
│       ├── shared-const.js 前后端共用数值协议（唯一来源：批大小/上限/已读完阈值，防数字漂移）
│       ├── upload/        上传域（自 app.js 拆分，单向依赖 app→index→各模块→dom/store/ui，无环）
│           ├── index.js   装配入口：事件接线 + 宿主能力经 ctx 注入
│           ├── ctx.js     宿主注入点（provide/host，未注入 fail loud）
│           ├── session.js 上传会话状态（isBusy/clear，init 幂等守卫）
│           ├── files.js   文件选择/拖拽/粘贴收集
│           ├── prepare.js 建书准备（去重 弹窗、预设标签）
│           ├── preview.js 清洗分章预览（逐章核对/重洗）
│           ├── upload.js  上传核心链路（逐章 + bulk 通道）
│           ├── editor.js  就地编辑章节（搬自 app.js）
│           └── rewash.js  重新清洗入口
│       └── panels/        低频治理面板（懒加载，点开才下载）
│           └── diag.js    残留检查（自 app.js 拆出 220 行；宿主能力经 diagCaps() 注入）
├── scripts/
│   ├── dev-server.mjs     本地联调服务器（fs store，与生产同一 router）
│   ├── smoke.mjs          端到端冒烟（SMOKE_CLEANUP=1 自动清理测试书，CI 幂等）
│   ├── check.mjs          五道门禁：语法 / 跨层依赖白名单 / 模块一致性 / 存储原语同构 / SW SHELL
│   ├── verify-deploy.mjs  部署后核验：生产静态文件哈希比对（CI 自动跑）
│   └── gen-icon.mjs       零依赖手写 PNG 图标
├── test/                  64 个单测文件，725 项（`test/*.test.mjs`，公共脚手架见 _harness.mjs 与 _dom-stub.mjs）
├── .github/workflows/deploy.yml   push main → 测试 → 部署 → 生产冒烟
├── wrangler.toml          Worker/R2/限额配置（无凭据无域名）
└── .dev.vars.example      本地开发变量模板
```

## 实现纪律（质量约束，审计后固化）

1. **编码判定叠可读性打分**：GB18030 全字节合法，fatal 试错永远"成功"→ 必须叠汉字密度/常用字命中/替换符惩罚打分判优。
2. **清洗分章只在浏览器端**（10ms CPU 红线）；Worker 只鉴权 + 存储。
3. **桶不公开**，一切经 Worker 会话；路由参数白名单；UI 一律 `textContent`/`createElement` 防注入。
4. **子请求预算 ≤50/请求**：发布只抽样 3 章（并发）、字数信任客户端上报；删除单批 30、批量上传 40/批（批内并发写）、书架批量操作 18/批——前后端交互数值协议全部收敛在 `public/js/shared-const.js`（单一来源，杜绝漂移），R2 批量读写并发执行。
5. **进度语义统一 1-based**：落盘/上送/迁移/角标全 1-based，无 ±1 错位；书架镜像只在**换章**或**读完状态翻转**时写 index（同一章内滚动不再重写，消除写放大；代价是镜像百分比停在最后一次换章的值——角标章号与状态仍准确，恢复阅读读 progress 真值）。
6. **离线**：正文进 IndexedDB，SW 只管静态壳；离线进度入队回网补传；书目记录写 `complete/missing`，缺章不冒充完整，空串不落下（断网走加载失败而不是白屏）。
7. **手机端书架卡片是 flex 换行行**：`.card-info` 的 `flex-basis` 必须是 `0`、不能是 `auto`——换行判定取的是「假想主轴尺寸」，`auto` 会拿书名的 max-content 宽度去算，长书名时整块被顶到下一行、色点与徽标各掉一行（一张卡从 57px 涨到 114px）。
8. **镜像字段一律「meta 为准 + index 摘要」**：`pinned / finished / readDone / star` 都是写 meta 的同时写 index——书架筛选只读 index，不同步就会出现「标了、刷新就丢」。新增同类字段时四处都要改：`indexEntryFromMeta`、`apiPatchBook` 白名单与 index 映射、`syncIndexAfterEdit`（后者复用 `indexEntryFromMeta`，通常无需改）。
9. **阅读页历史层**：`openRead` 在 `openBook` 前就先压 `{r2:'read'}`（覆盖 meta/进度往返），`openBook` 一 `showView('read')` 再回调补一次（幂等）；系统返回先关浮层再回书架；URL 不得写 book id。返回/登出/切视图用 `readOpenSeq` 作废在途 `openBook`，失败时按视图是否揭出分别清层。改动阅读器入口/收尾时先跑 `mobile-reader.test.mjs`。
10. **排版调整锚定章内比例**：字号/行距变更前取 `curRatio()`，应用样式后下一帧按新高度恢复 `scrollTop`；滑杆拖动期间锁定同一锚点，禁止逐帧重取（否则落点越拖越偏）。

## 已知事项 / 边界

- 手工 PUT 不存在的 `bookId/key` 会留下孤儿正文对象（仅限已登录者自操作；replace 重建产生的孤儿已自动追踪清理，也可用「检查残留」扫描清理）。
- 清洗质量依赖分章正则；极冷门目录格式会在预览页显示「未识别（整本一章）」——超大文件会自动分段入库（不再 413 中断）。分章引擎内置自定义正则通道（`opts.pattern='custom'` + `opts.customSrc`），但**UI 尚未开放入口**。
- 免费计划下 OPDS / `/export` 整本流式导出仅支持 ≤40 章的书；更大书请用网页端「导出」（自动逐章拉取，无此限制）。
- 书架镜像的**百分比**只在换章时刷新（消除写放大），故角标百分比可能滞后于真实滚动位置；「读到第几章」与阅读状态始终准确，点进去即读真实进度。
- **索引容量硬上限 40 片 × 250 本 = 1 万本**：建书、发布、恢复在达到上限后会返回 409，不会拆出第 41 片让书「存在但永远读不到」。免费版 10ms CPU 的实际建议规模仍按千本级留余量。
- **索引不完整时书架会明确 503**（root/分片缺失、双坏或自愈失败），不会用 200 空书架覆盖本地快照；先刷新书架触发自愈，仍失败再检查 R2 对象或走「检查残留」。
- 小说内容仅限本人合法持有；库不公开、无分享功能。

---

## 质量基线（本轮工作区 / 待发布）

| 验证 | 结果 |
|---|---|
| 单测（`test/*.test.mjs`，64 个文件，含索引分片专项、章节编辑器 DOM 桩回归、手机阅读器回归、筛选响应式回归、桌面卡四标签/两行书名降字号/右上星标/统计行进度回归、索引备份清理与逐轮修复回归） | 725 项（CI Linux 全量；本机 Windows 无 bash 时 deploy-precheck 4 项无法执行，其余 719/719 ✓） |
| 端到端冒烟（M1 全链路 + M2 管理整套 + v1.1 章节编辑 + OPDS 通道） | 55/55 ✓ |
| 浏览器实测（本轮 Playwright/Edge） | 390×844 / 320×700 / 1280×900：书架、阅读页、更多菜单、目录搜索、字号锚定、离线下载/删除、系统返回逐层关闭 ✓ |
| 手机阅读器 P0（History） | `mobile-reader.test.mjs` 结构断言 + 真机尺寸返回/前进脚本 ✓ |
| 手机阅读器 P1（目录搜索 / 字号锚定 / 四按钮底栏） | 单测 + 390px 交互截图 ✓ |
| 手机阅读器 P2（章内进度线 / 离线状态可删除） | 单测 + 390px 交互 / 离线下载删除脚本 ✓ |
| 五道门禁（语法 / 跨层依赖 / 模块一致性 / 存储原语同构 / SW SHELL）+ 部署后哈希核验 / wrangler 打包 dry-run | ✓ |
| OPDS / 整本导出（Basic Auth + 流式拼章 + XML 转义 + 防爆破覆盖 + 40 章护栏） | 单测 + 冒烟覆盖 ✓ |
| 超大单章自动分段（UTF-8 边界安全，>2MB 不再 413 中断） | cleaner 单测覆盖 ✓ |
| 登录安全加固（恒时口令比较 / 防爆破持久锁定 / 安全响应头） | 审计用例覆盖 ✓ |
| 前后端数值协议（shared-const.js 单一来源：bulk / 批量操作 / 导出护栏） | 回归测试覆盖 ✓ |
| 品牌统一「私人书屋」（index.html / manifest） | ✓ |
| 阅读状态（未读/在读/已读完判定 + 手动标记 + 状态筛选） | 单测 + 浏览器实测 ✓ |
| 星标（标/取消往返 + 独立维度筛选 + 计数 + 落盘持久） | 单测 6 项 + 浏览器实测 ✓ |
| 桌面操作单贴住触发按钮展开（关闭后内联定位清干净） | 浏览器实测 ✓ |
| 手机端卡片换行（长书名不再打散色点/徽标，高度只随书名行数变化） | 浏览器实测 ✓ |
| 手机端工具栏常驻 + 刘海屏安全区（env inset 加进高度） | 浏览器实测（CDP 模拟刘海） ✓ |
| 阅读器并发翻章竞态（迟到章节不得覆盖当前章、不写坏进度） | 浏览器实测（闸门式回归） ✓ |

日常使用：浏览器打开站点 → 用 `ADMIN_PASSWORD` 登录 → 上传（支持多选批量导入）→ 书架分类 / 批量治理 → 手机阅读、进度云端同步。
