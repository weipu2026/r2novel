/* upload/session.js — 上传会话状态的唯一事实源
 *
 * 这里只存 5 个值：当前会话对象 / uploading / importing / createdId / 在途原件请求。
 * 它们从前是 app.js 的模块级裸变量，被 900+ 行上传代码共享读写 —— 本项目历史上所有
 * 上传类竞态 BUG（换文件串台、同名弹窗挂死、批量并发）都长在这几个变量的交叉处。
 *
 * 收敛成 API 之后：
 *   1. 「现在能不能开始新一次会话」只有一个判据 isBusy()，三个入场口（选文件 / 拖入 / 粘贴）
 *      共用它 —— 新增入口不会再漏检查某个标志位；
 *   2. 上传链路只认自己手里的会话快照（begin 建立的那个对象），不认 current() 的当前值，
 *      从根上杜绝「标题取自 A、正文取自 B」；
 *   3. 谁在什么时候改了哪个标志，全库搜 API 名即可定位。
 *
 * 会话对象形状：{ title, bytes, preview, updating:null|{id,op,book}, keepRaw }
 */

let _sess = null; // 当前上传会话（预览 / 确认 / 上传全程用它）
let _uploading = false; // 单文件 / 重洗上传在飞 → 冻结「换文件 / 粘贴 / 拖入」
let _importing = false; // 批量导入循环进行中 → 冻结「确认入库」按钮
let _reading = false; // 选文件后「读字节 + 清洗预览」窗口（begin 之前）→ 同样冻结换文件
let _createdId = null; // 本次「新建」出来的书 id：入库中途失败时用它把半成品移入回收站
let _rawReq = null; // 在途的原件上传请求（仅用于进度文案）
let _cancelled = false; // 会话被登出/换会话终止（2026-12-03 上线前审计）：批量导入循环的唯一刹车

/** 当前会话对象（可变：调用方按需就地写 bytes / preview / updating）；无会话时 null */
export function current() {
  return _sess;
}

/** 建立（或替换）会话，返回该对象 */
export function begin(sess) {
  _sess = sess;
  return sess;
}

/** 丢弃会话（上传完成 / 批量结束 / 重新进入上传页） */
export function clear() {
  _sess = null;
}

/** 终止整条上传链路（登出 / 换会话）。与 clear() 的区别：clear 只丢当前会话对象，
 *  批量导入循环下一轮会 `begin()` 出一个新会话、继续拿 401 空转 —— 还会把每本正文
 *  重新读进内存（共享设备上的隐私残留）并最终在登录页弹「失败 N 本」。
 *  cancel 是不可逆闩锁：循环每轮开头查 cancelled()，直到下一次 handleFiles 调 resume()。 */
export function cancel() {
  _cancelled = true;
  _sess = null;
}

/** 新一次上传流程开始时复位取消态（handleFiles 入口调用；不放在 begin 里 ——
 *  否则循环自身的 begin 会把登出刚设的闩锁解除掉） */
export function resume() {
  _cancelled = false;
}

export function cancelled() {
  return _cancelled;
}

/** 是否有上传任务在飞：三个入场口的统一判据（uploading ∪ importing ∪ reading）
 * #145 P2-7：reading 覆盖 prepareFile 的 await file.arrayBuffer() 窗口 —— 旧判据只管
 * begin 之后，那段窗口里第二次选择/拖入可完整穿过 isBusy 并交错落地（A 填标题 + begin(A)，
 * B 后落地 → 标题非空不覆盖 + begin(B) → 会话 = B 的正文 + A 的书名，静默坏书）。 */
export function isBusy() {
  return _uploading || _importing || _reading;
}

/** 读字节窗口标记（prepareFile 前后由 handleFiles 成对置位） */
export function setReading(v) {
  _reading = !!v;
}

export function isUploading() {
  return _uploading;
}

export function setUploading(v) {
  _uploading = !!v;
}

export function isImporting() {
  return _importing;
}

export function setImporting(v) {
  _importing = !!v;
}

/** 半成品书 id：入库中途失败时用它移入回收站，避免留下「书架看不见、回收站也清不掉」的孤儿 */
export function createdId() {
  return _createdId;
}

export function setCreatedId(id) {
  _createdId = id;
}

/** 在途原件请求 promise（仅 uploadBulkAndRaw 期间非空） */
export function rawReq() {
  return _rawReq;
}

export function setRawReq(p) {
  _rawReq = p;
}
