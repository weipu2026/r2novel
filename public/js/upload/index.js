/* upload/index.js — 上传域的对外唯一入口
 *
 * app.js 只 import 这一个文件：
 *   init(caps) —— 注入宿主能力（切视图 / 刷书架 / 弹层 / 标签 chips）并绑定上传页自己的
 *                 DOM 事件。上传页有哪些控件、点了谁触发什么，从此是 upload/ 内部的事。
 *   openUpload / rewashConfirm / openChapterEditor —— 书架侧要用的三个入口。
 *
 * 依赖方向：app.js → upload/（单向）。upload/ 各模块之间也只向下依赖 dom / store / ui / cleaner。
 */
import { els } from '../dom.js';
import { toast } from '../ui.js';
import { provide } from './ctx.js';
import { handleFiles, onFileChosen, onPasteText } from './files.js';
import { runPreview } from './preview.js';
import { openEncPick } from './prepare.js';
import { onConfirm } from './upload.js';
import { disposeCleaner } from '../cleaner-client.js';
import * as upSession from './session.js';

export { openUpload } from './files.js';
export { rewashConfirm } from './rewash.js';

/** 章节编辑器 21.4 KB，是上传域首包里最大的一块，而它只有「点某本书 → 编辑章节」才用。
 *  原先写成 `export { openChapterEditor } from './editor.js'` 静态 re-export，会把它
 *  拖进**每一次**点「上传」的下载里（首包 ≈76 KB 中占 1/4 强）。改成真正调用时才拉。
 *  调用方（app.js openChapterEditorLazy）必须接住这个 Promise。 */
export async function openChapterEditor(b) {
  return (await import('./editor.js')).openChapterEditor(b);
}

/** 登出 / 换会话：清上传会话 + 终止 Worker + 释放检测缓存（2026-12-03 审计）。
 *  旧实现只 disposeCleaner()，会话对象（含 bytes 与 preview 全量正文）没清 ——
 *  Worker 被拒后在途的 runPreview 迟到结果仍会写回 sess.preview（共享设备隐私残留）。 */
export function disposeUpload() {
  // 必须 cancel 而不是 clear：clear 只丢会话对象，批量导入循环下一轮 begin() 会重建会话继续跑
  // （每本都 401、把正文重新读进内存、最后在登录页弹「失败 N 本」）。cancel 是不可逆闩锁。
  upSession.cancel();
  disposeCleaner();
}

/** app.init 调用一次：注入宿主能力 + 绑定上传页事件。重复调用只刷新宿主能力，绝不重复绑事件 */
let _bound = false;
export function init(caps) {
  provide(caps);
  if (_bound) return; // 幂等守卫：document 级 paste 等全局监听尤其不能叠绑

  // 上传事件
  els.upCancel.addEventListener('click', () => caps.showView('shelf'));
  els.upFile.addEventListener('change', onFileChosen);
  els.upConfirm.addEventListener('click', onConfirm);
  // 清洗控件统一加 isBusy 守卫：上传/批量导入在飞时改控件会触发 runPreview 就地替换
  // session.preview —— 章节标题已按旧表建书、正文才按新表上传，会产出标题/正文错位的坏书
  //（2026-10-01 审计实锤）。数据面已在 onConfirm/importBatch 冻结 frozenChapters 兜底，
  // 这里拦的是「改了不生效」的困惑面：在飞期间控件一律不动。
  els.upClean.addEventListener('change', () => {
    if (upSession.isBusy()) return;
    els.upCleanOpts.classList.toggle('off', !els.upClean.checked);
    runPreview();
  });
  els.upCleanOpts.addEventListener('change', () => {
    if (upSession.isBusy()) return;
    runPreview();
  });
  els.upNoSplit.addEventListener('change', () => {
    if (upSession.isBusy()) return;
    runPreview();
  });
  els.upEncoding.addEventListener('change', () => {
    if (upSession.isBusy()) return;
    runPreview();
  });
  els.encManual.addEventListener('click', openEncPick);
  els.upForm.addEventListener('submit', (e) => e.preventDefault());
  // 拖拽
  for (const ev of ['dragenter', 'dragover']) {
    els.upDrop.addEventListener(ev, (e) => { e.preventDefault(); els.upDrop.classList.add('over'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    els.upDrop.addEventListener(ev, (e) => { e.preventDefault(); els.upDrop.classList.remove('over'); });
  }
  els.upDrop.addEventListener('drop', (e) => {
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    if (files.length) handleFiles(files).catch((err) => toast('读取失败：' + err.message, 2500));
  });
  // 上传页内任意处粘贴整段文本 → 直接当书（书名输入框等表单控件内粘贴除外）
  document.addEventListener('paste', (e) => {
    if (els.upload.classList.contains('hidden')) return; // 仅上传页生效
    if (upSession.isBusy()) return; // 上传进行中：一律不换会话
    if (!els.upPrev.classList.contains('hidden')) return; // 预览已出则忽略（避免误触覆盖已选文件）
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    onPasteText(e);
  });
}
