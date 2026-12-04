/* upload/files.js — 上传页入口与文件处理（选文件 / 拖入 / 粘贴 / 批量导入）
 *
 * 三条入场口（input change / drop / paste）最终都汇到 handleFiles：
 *   · 多个文件 → importBatch（串行逐本，一次一本避免内存峰值叠加）
 *   · 单个文件 → prepareFile（读字节建会话 → runPreview）
 * 上传进行中一律在 handleFiles 里被 isBusy() 拦下（防当前会话被换掉后串台）。
 */
import { els } from '../dom.js';
import { api } from '../store.js';
import { busy, busyDone, toast } from '../ui.js';
import { CHAPTER_MAX } from '../shared-const.js';
import { host } from './ctx.js';
import { buildBookPayload } from './payload.js';
import { hint, isAutoTitle, prepareFile, resetAutoTitle, setAutoTitle } from './prepare.js';
import { resetEncChoice, runPreview } from './preview.js';
import { cleanupCreatedBook, setProg, uploadChapters } from './upload.js';
import * as upSession from './session.js';

export function openUpload(opts = {}) {
  // 上传/批量导入在飞：此刻 begin 新会话会顶掉正在用的那份 —— 重洗的原件下载回调会被
  // 静默丢弃（用户的重洗无声死亡），批量循环也会反复重绘上传页控件。长任务不锁界面
  // （可以离开上传页），但重入必须挡（2026-10-01 审计实锤）。
  if (upSession.isBusy()) {
    toast('上传/导入进行中，请等它结束后再操作', 2200);
    return;
  }
  host().showView('upload');
  host().refreshPresetTags(); // 每次进上传页后台刷新 top20（快照先显示，不阻塞；打了新标签立刻跟进）
  els.upForm.reset();
  // #146 P2-3：标题框被 reset 清空，「自动填的书名」记忆也要一起清 —— 否则上一次的文件名还被
  // 当成「我们填的」，下次换文件时会把用户新输的书名覆盖掉。
  resetAutoTitle();
  els.upFile.value = '';
  els.upClean.checked = true;
  els.upCleanOpts.classList.remove('off');
  els.upKeepRaw.checked = true;
  els.upPrev.classList.add('hidden');
  els.upDetected.textContent = '';
  els.encWrap.classList.add('hidden');
  els.encManual.classList.add('hidden');
  els.upEncoding.innerHTML = '<option value="auto">自动检测</option>';
  els.upUpdateHint.classList.add('hidden');
  els.upProgWrap.classList.add('hidden');
  els.upConfirm.disabled = true;
  upSession.clear();
  host().syncPresetChips(); // 重洗/新建都会重置标签输入 → 同步常用分类 chips 高亮
  if (opts.book) {
    // 重新清洗入口
    upSession.begin({
      updating: { id: opts.book.id, op: 'replace', book: opts.book },
      // title 必须带上：runPreview 用它做 fallbackTitle，缺失时 cleaners 检测不到书名会退成 "undefined"
      title: opts.book.title || '',
      bytes: null,
      keepRaw: true,
    });
    els.upHead.textContent = '重新清洗';
    els.upTitle.value = opts.book.title || '';
    els.upAuthor.value = opts.book.author || '';
    els.upTags.value = (opts.book.tags || []).join(', ');
    host().syncPresetChips();
    els.upNote.value = opts.book.note || '';
    hint(`正在用原件重新清洗《${opts.book.title}》，确认后整本替换`);
    busy(0.05, '下载原件…');
    const bookId = opts.book.id;
    const sameSession = () => {
      const s = upSession.current();
      return !!(s && s.updating && s.updating.id === bookId);
    };
    api.rawBytes(bookId)
      .then((bytes) => {
        // 下载期间用户可能又选了别的文件（会话已被替换）→ 丢弃这次回调，避免数据串台
        if (!sameSession()) return;
        upSession.current().bytes = bytes;
        runPreview();
      })
      .catch((e) => {
        if (!sameSession()) return; // 同理：会话已切换就别把用户踢回书架
        toast('原件下载失败（可能未留档）：' + (e.message || e), 3000);
        host().showView('shelf');
      })
      .finally(busyDone);
    return;
  }
  els.upHead.textContent = '上传小说';
  els.upUpdateHint.classList.add('hidden');
}

export async function handleFiles(files) {
  if (!files.length) return;
  // 上传进行中冻结会话：此时换文件会把当前会话换掉，而正文与原件要等到 await 之后才读
  // → 章节表来自旧文件、正文与原件来自新文件，产出「标题A/正文B」的坏书且全程无报错。
  if (upSession.isBusy()) {
    els.upFile.value = ''; // 复位，否则下次选同一个文件 change 不再触发
    toast('上传进行中，请等本次完成后再换文件', 2600);
    return;
  }
  // #145 P2-7：冻结窗口前移到同步段。isBusy() 以前只覆盖 begin 之后，而 prepareFile 读字节
  // （大文件数百 ms）与 runPreview 清洗都在 begin **之前** —— 两次快速选择/拖入可并发重叠：
  // A 先落地（标题框空 → 填 A 的文件名、begin(A)），B 后落地（标题非空不覆盖、begin(B)）
  // → 会话 = B 的正文 + A 的书名。预览面板有部分可发现性，但同一本书两个版本几乎不可辨。
  // setReading(true) 在此期间让第二个入口被 isBusy 拦下（粘贴入口的判据同在监听层）。
  upSession.setReading(true);
  // 新一次上传流程：解除上一次登出留下的取消闩锁（放在 begin 之外，见 session.js 的注释）
  upSession.resume();
  try {
    if (files.length > 1) {
      // 「不分章」是逐本预览时的一次性选择（勾选前用户看到的是这一本的章数）。批量导入没有
      // 逐本 UI：预览面板整段隐藏、确认弹窗又整屏遮罩住复选框 —— 沿用上一本的勾选态会**静默**
      // 把整批都变成 1 章，用户既看不见也改不了。批量一律回到自动分章。
      // #145 P3-12b：记住用户原勾选态 —— 弹窗**取消**时必须还原（#141 的复位发生在弹窗前，
      // 取消后checkbox 停在false，用户下次单选发现「不分章」被悄悄关掉）。
      const prevNoSplit = els.upNoSplit.checked;
      els.upNoSplit.checked = false;
      await importBatch(files, prevNoSplit);
      return;
    }
    const f = files[0];
    upSession.clear();
    els.upPrev.classList.add('hidden');
    // #146 P2-1：编码选择是**跨文件**残留的模块状态，换内容必须复位到「自动检测」—— 上一本手选的
    // gb18030 会原样套到这一本 UTF-8 文件上，整本乱码且检测行还写着「已按 gb18030 编码解析」。
    resetEncChoice();
    // #146 P2-1b：单文件分支原先漏了复位 input.value（批量在取消/结束时都有）→ 重选同一个文件
    // 不触发 change 事件，表现为「点了没反应」。
    els.upFile.value = '';
    await prepareFile(f);
  } finally {
    upSession.setReading(false);
  }
}

/** 多文件批量导入（P1）：串行逐本 cleaner → 自动入库，一次一本避免浏览器内存峰值叠加。
 * 作者/标签/备注取上传表单当前值，作为这一批的统一默认值；书名取文件名；
 * 与书架同名的自动跳过（批量不逐本弹窗）。上传复用 bulk 通道。 */
async function importBatch(files, prevNoSplit = false) {
  const n = files.length;
  const author = els.upAuthor.value.trim();
  const tags = host().parseTagInput(els.upTags.value);
  const note = els.upNote.value.trim();
  const keepRaw = els.upKeepRaw.checked;
  const summary = `作者「${author || '空'}」· 标签「${tags.join('、') || '空'}」· 备注「${note || '空'}」`;
  if (!(await host().confirmModal(`将对 ${n} 本书批量导入。书名取文件名，以下信息统一应用到这批：${summary}。与书架同名的自动跳过。继续？`, `导入 ${n} 本`))) {
    // 取消：必须复位文件输入（L10）。否则 input.value 仍是这一批文件名，
    // 用户改主意后重选同一批文件不触发 change 事件 —— 表现为"点了没反应"。
    els.upFile.value = '';
    els.upNoSplit.checked = !!prevNoSplit; // #145 P3-12b：还原「不分章」勾选态
    return;
  }

  let ok = 0;
  let skip = 0;
  let fail = 0;
  let rawFail = 0; // 原件上传失败本数（书仍入库，重洗不可用）
  const failTitles = []; // #145 P3-12c：解析出 0 章的文件要留名 —— 只计 fail++ 时用户看到
  // 「失败 N 本」却不知道哪本、为什么，只能对着一批文件名逐个猜。
  upSession.setImporting(true);
  els.upProgWrap.classList.remove('hidden');
  els.upConfirm.disabled = true;
  let lastBooks = null;
  try {
    // 清上一条链路残留的半成品 id（2026-10-06 审计 P0）：本循环每本书都在 createBook 成功后
    // setCreatedId，catch 里按它删书。循环前不清 → 第一本就失败时 catch 读到的是**上一次成功入库的
    // 书**，把它移进回收站。单文件路径靠 onConfirm 开头那次清零侥幸掩盖，批量这里没有这道清场。
    upSession.setCreatedId(null);
    for (let i = 0; i < n; i++) {
      // 登出 / 换会话已终止本次导入：立刻停手。不刹车的话每本都 401，且每轮都会 begin() 重建
      // 会话把正文重新读进内存（共享设备隐私残留），最后在登录页弹「失败 N 本」。
      if (upSession.cancelled()) break;
      const file = files[i];
      const title = file.name.replace(/\.(txt|text)$/i, '').trim() || ('未命名_' + (i + 1));
      // #146 P2-1：逐本复位。批量没有下拉 UI，上一本切到手选编码会静默把整批都带歪。
      resetEncChoice();
      setProg(i / n, `处理 ${i + 1}/${n}：《${title}》`);
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        const sess = { title, bytes: buf, updating: null, keepRaw };
        upSession.begin(sess);
        // #149 P1-B：runPreview 对大文件是异步的（走 Worker），而下面几行**马上**要读
        // sess.preview.chapters 冻结快照 —— 不 await 会读到 undefined 直接抛。
        await runPreview();
        els.upConfirm.disabled = true; // runPreview→updateConfirmBtn 会重启用按钮，这里再压住
        // 冻结章节数组（与单文件 onConfirm 同一判据）：uploadMany 在 createBook 的 await
        // 窗口后才读正文，期间控件切换会就地替换 preview 造成标题/正文错位
        // 深拷贝而非同引用：同引用时用户在上传中改标题/删章会就地改写冻结数组 → 标题已按旧值发给
        // 服务端、正文却按新表读 → 错配；splice 更是整体错位一格（2026-10-06 审计 P1-3）
        sess.frozenChapters = sess.preview.chapters.slice(0, CHAPTER_MAX).map((c) => ({ ...c }));
        const preview = upSession.current().preview;
        if (!preview || !preview.chapters.length) {
          fail++;
          failTitles.push(title);
          continue;
        }
        // 字段来源（文件解析值，非 DOM）在此决定；组装单点在 payload.js，与单文件上传同一份
        const payload = buildBookPayload({ title, author, tags, note, chapters: preview.chapters, words: preview.words });
        const created = await api.createBook(payload);
        if (created.duplicate && created.needCreate && created.book) {
          skip++; // 同名 → 跳过（批量不弹窗确认）
          continue;
        }
        upSession.setCreatedId(created.id);
        const pub = await uploadChapters(created.id, created.chapterKeys, keepRaw, sess);
        if (pub && pub.books) lastBooks = pub.books; // 旧版 worker 才回传快照；新版不回传 → 收尾统一 loadShelf()
        upSession.setCreatedId(null);
        ok++;
        if (pub && pub.rawFailed) rawFail++; // raw 失败不算失败：书已入库，仅重洗不可用
      } catch (e) {
        fail++;
        if (upSession.createdId()) {
          // 只清理确认未发布的草稿；publish 已成功但响应丢失时 probe 会报 ready，不能误删。
          await cleanupCreatedBook(upSession.createdId());
          upSession.setCreatedId(null);
        }
      } finally {
        // 放 finally 而不是循环体末尾：同名跳过走的是 continue，旧写法会连这次进度更新一起跳过，
        // 进度条文案停在上一本书上直到下一轮（2026-12-02 复审）。
        setProg((i + 1) / n, `完成 ${ok + skip + fail}/${n}（成功 ${ok}）`);
      }
    }
  } finally {
    upSession.setImporting(false);
    els.upProgWrap.classList.add('hidden');
    els.upConfirm.disabled = false;
  }
  const aborted = upSession.cancelled();
  upSession.clear();
  els.upFile.value = '';
  if (aborted) return; // 已被登出终止：界面已回登录页，别把「成功 0 本 · 失败 N 本」打上去
  toast([`成功 ${ok} 本`, skip ? `同名跳过 ${skip} 本` : '', fail ? `失败 ${fail} 本` : '', rawFail ? `原件缺失 ${rawFail} 本（重洗不可用）` : ''].filter(Boolean).join(' · '), 3200);
  // #145 P3-12c：0 章文件逐本留名（通常是编码识别失败/空文件）。
  if (failTitles.length) toast(`未解析出章节：${failTitles.join('、')}`, 4200);
  // 批量是分钟级长任务，用户可能中途点「取消」回书架读书了：只刷新数据，别把人从阅读页拽走
  if (!els.upload.classList.contains('hidden')) host().showView('shelf');
  if (lastBooks) await host().loadShelf({ books: lastBooks }).catch(() => {});
  else await host().loadShelf().catch(() => {}); // 刷新失败不吞结果提示
}

export function onFileChosen() {
  handleFiles(Array.from(els.upFile.files || [])).catch((e) => toast('读取失败：' + e.message, 2500));
}

export function onPasteText(e) {
  const txt = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
  if (!txt || !txt.trim()) return;
  e.preventDefault();
  // #146 P2-3：粘贴也是「换了内容」—— 标题框里若是上一本书自动带出的文件名，必须换成粘贴标题，
  // 否则又是「标题A/正文B」；用户手输的书名一律不动。
  const autoTitle = '粘贴文本_' + new Date().toISOString().slice(0, 10);
  if (!els.upTitle.value.trim() || isAutoTitle(els.upTitle.value.trim())) setAutoTitle(autoTitle);
  // #146 P2-1：粘贴的文本按上一本手选的编码解会整篇乱码（粘贴内容本来就是 UTF-8 内存字节）
  resetEncChoice();
  upSession.begin({
    title: els.upTitle.value.trim(),
    bytes: new TextEncoder().encode(txt),
    keepRaw: false,
    updating: null,
  });
  hint('已粘贴文本（不计原件留档）');
  runPreview();
}
