/* smoke.mjs — 对运行中的 dev-server / 生产站点做端到端冒烟
 * 用法：npm run dev（另开终端）→ node scripts/smoke.mjs
 *       生产冒烟：SMOKE_BASE=https://… SMOKE_PASSWORD=… SMOKE_CLEANUP=1 node scripts/smoke.mjs
 * 完整走一遍：登录 → 建书 → 传章(3) → 传 raw → 发布 → 书架/目录/读章/进度 → M2 管理。
 * SMOKE_CLEANUP=1：结束后自动彻底删除本次创建的测试书（CI 生产冒烟用，不留垃圾）；
 *                  遇到同名遗留测试书也会先清掉再重建，保证可重复执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* 与 dev-server 同款：本地跑冒烟时自动读仓库根的 .dev.vars，省去手动 export。
 * 否则按文档「另开终端跑 node scripts/smoke.mjs」时 ADMIN_PASSWORD 为空 → 全部 401 假失败。
 * 已存在的环境变量优先（CI 用 SMOKE_PASSWORD/ADMIN_PASSWORD 注入，不受影响）。 */
function loadDevVars() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const t = fs.readFileSync(path.join(root, '.dev.vars'), 'utf8');
    for (const line of t.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || m[1] in process.env) continue;
      let v = m[2];
      // 剥引号 + 去内联注释（与 dev-server 同款，2026-10-01 审计）
      const q = /^"(.*)"\s*(?:#.*)?$/.exec(v) || /^'(.*)'\s*(?:#.*)?$/.exec(v);
      if (q) v = q[1];
      else {
        const c = /\s+#/.exec(v);
        if (c) v = v.slice(0, c.index);
      }
      process.env[m[1]] = v;
    }
  } catch {
    /* 没有 .dev.vars 也能跑（用环境变量） */
  }
}
loadDevVars();

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8088'; // dev-server 只绑回环，直接用 IP 免去 localhost 双栈解析歧义
const PASS = process.env.SMOKE_PASSWORD || process.env.ADMIN_PASSWORD || '';
const CLEANUP = process.env.SMOKE_CLEANUP === '1';
/* 冒烟测试书的书名判据（#146 P2-8）：收尾清理与「清理后残留核对」必须用**同一个**正则。
 * 原先清理按 ^(M2 测试书|冒烟测试书)、核对却按 /测试书/（子串）—— 用户真实书名里只要含
 * 「测试书」三个字（如《我的测试书记录》），核对就永远认为有残留 → CI 永久红，提示还是
 * 「清理后书架仍有测试书」，把人误导到清理逻辑上去查。 */
const SMOKE_TITLE_RE = /^(M2 测试书|冒烟测试书)/;

let cookie = '';
const failures = [];
const created = []; // 本次冒烟创建的书 id（收尾清理用）
function check(name, cond, extra) {
  if (cond) console.log('  ✓ ' + name);
  else {
    failures.push(name);
    console.error('  ✗ ' + name + (extra ? '  → ' + extra : ''));
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined && typeof body !== 'string') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers, body });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

/** 软删 + 彻底删除一本书（收尾清理用；对已删/不存在的 id 幂等无害） */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function purgeBook(id) {
  if (!id) return;
  await api(`/api/books/${id}`, { method: 'DELETE' }).catch(() => {});
  let r = await api(`/api/trash/${id}`, { method: 'DELETE' });
  // #144 P3：轮询间隔 200ms —— 零间隔连打是纯本地风暴（服务端每轮已清满一批，
  // 本地立刻重发只会把「批次推进」变成「排队洪峰」），也放大误判 remaining>0 的窗口。
  for (let i = 0; r && r.data && r.data.remaining > 0 && i < 60; i++) {
    await sleep(200);
    r = await api(`/api/trash/${id}`, { method: 'DELETE' });
  }
}

function gbkBytes() {
  // '第一章 中文\n这是测试。\n第二章 小字' 的 GBK 码位（与单测同源）
  return Uint8Array.from([
    0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a,
    0xd5, 0xe2, 0xca, 0xc7, 0xb2, 0xe2, 0xca, 0xd4, 0xa1, 0xa3, 0x0a,
    0xb5, 0xda, 0xb6, 0xfe, 0xd5, 0xc2, 0x20, 0xd0, 0xa1, 0xd7, 0xd6,
  ]);
}

async function runAll() {
  console.log('r2novel smoke → ' + BASE);

  let r = await api('/');
  check('首页 HTML 可达', r.status === 200 && typeof r.text === 'string' && r.text.includes('书屋'));

  r = await api('/js/main.js');
  check('前端 JS 可达', r.status === 200);

  r = await api('/api/books');
  check('未登录 401', r.status === 401);

  r = await api('/api/login', { method: 'POST', body: { password: 'wrong' } });
  check('错口令 401', r.status === 401);

  r = await api('/api/login', { method: 'POST', body: { password: PASS } });
  check('登录成功', r.status === 200);
  const sc = r.headers.get('set-cookie') || '';
  const m = /rn_session=([^;]+)/.exec(sc);
  check('下发会话 cookie', !!m);
  // #146 P2-7：没有 cookie 就继续跑的话，后面几十条会全部 401 —— 真正的原因（会话没下发）被淹在
  // 「M2 链路失败 N 项」里，而且旧写法在这里直接 `m[1]` 会抛 TypeError（报成「冒烟异常：Cannot read
  // properties of null」）。直接收敛成一条带 smoke 标记的错误，main 的 finally 照常清理。
  if (!m) {
    const e = new Error(
      '登录返回 200 但没有下发会话 cookie（Set-Cookie: ' + (sc || '（空）') + '）——检查 SESSION_SECRET / ADMIN_PASSWORD 是否与部署一致'
    );
    e.smoke = true;
    throw e;
  }
  cookie = 'rn_session=' + m[1];

  const mkSmoke = () =>
    api('/api/books', { method: 'POST', body: { title: '冒烟测试书', author: 'smoke', tags: ['测试'], chapters: ['第一章 起', '第二章 承', '第三章 合'] } });
  r = await mkSmoke();
  if (r.data.duplicate && CLEANUP) {
    // CI 幂等：清掉上次冒烟遗留的同名书（含被改过名的）再重建
    const lr = await api('/api/books');
    for (const b of (lr.data.books || []).filter((x) => /^冒烟测试书/.test(x.title || ''))) await purgeBook(b.id);
    r = await mkSmoke();
  }
  check('建书', r.status === 200 && r.data.id, r.data && r.data.duplicate ? '已存在同名《冒烟测试书》（加 SMOKE_CLEANUP=1 可自动清理后重跑）' : '');
  const id = r.data.id;
  if (id) created.push(id);

  for (let i = 0; i < 3; i++) {
    r = await api(`/api/books/${id}/chapters/${i + 1}`, { method: 'PUT', body: '第' + (i + 1) + '章正文内容，用于端到端冒烟。' });
    check(`传章 ${i + 1}`, r.status === 200);
  }

  // raw：真实 GBK 原件直传
  r = await fetch(`${BASE}/api/books/${id}/raw`, { method: 'PUT', headers: { Cookie: cookie, 'content-type': 'application/octet-stream' }, body: gbkBytes() });
  check('raw 原件上传(GBK)', r.status === 200);

  r = await api(`/api/books/${id}/publish`, { method: 'POST' });
  check('发布', r.status === 200 && r.data.chapterCount === 3);

  r = await api('/api/books');
  check('书架可见', r.status === 200 && r.data.books.some((b) => b.id === id));

  r = await api(`/api/books/${id}`);
  check('目录（3 章）', r.status === 200 && r.data.chapters.length === 3);

  r = await api(`/api/books/${id}/chapters/2`);
  check('读第 2 章正文', r.status === 200 && r.text.includes('第2章正文内容'));

  r = await api(`/api/progress/${id}`, { method: 'PUT', body: { ch: 2, ratio: 0.6 } });
  check('存进度', r.status === 200);
  r = await api(`/api/progress/${id}`);
  check('读进度一致', r.status === 200 && r.data.ch === 2 && Math.abs(r.data.ratio - 0.6) < 1e-6);

  r = await api('/api/logout', { method: 'POST' });
  check('登出', r.status === 200);
  cookie = '';
  r = await api('/api/books');
  check('登出后 401', r.status === 401);

  if (failures.length) {
    // 改 throw 而非 process.exit（2026-10-01 审计）：exit 会跳过 finally，
    // SMOKE_CLEANUP=1 时测试书全留在库里，下次冒烟被迫撞 duplicate
    const e = new Error('\n冒烟失败 ' + failures.length + ' 项：' + failures.join('、'));
    e.smoke = true;
    throw e;
  }
  console.log('\n冒烟全部通过 ✓');

  /* ============== M2 书库管理链路 ============== */
  console.log('\n[ M2 书库管理 ]');
  failures.length = 0;
  cookie = '';
  r = await api('/api/login', { method: 'POST', body: { password: PASS } });
  const sc2 = r.headers.get('set-cookie') || '';
  const m2 = /rn_session=([^;]+)/.exec(sc2);
  // #144 P3：先空判再取 —— 登录失败（无 set-cookie）时 m2 为 null，旧写法直接 TypeError
  // 崩掉整个冒烟，而不是输出一条「M2 登录失败」。
  cookie = m2 ? 'rn_session=' + m2[1] : '';
  check('M2 登录', r.status === 200 && !!m2);

  // 建 3 本书，分别用于 duplicate / 替换 / 回收站测试
  async function mkBook(title, n = 3) {
    const chapters = Array.from({ length: n }, (_, i) => '第' + (i + 1) + '章');
    const body = { title, author: 'smoke', tags: ['测试'], chapters, wordCount: n * 10, cleanVer: 1 };
    let r1 = await api('/api/books', { method: 'POST', body });
    if (r1.data.duplicate && CLEANUP) {
      const lr = await api('/api/books');
      for (const b of (lr.data.books || []).filter((x) => x.title === title || /^M2 测试书/.test(x.title || ''))) await purgeBook(b.id);
      r1 = await api('/api/books', { method: 'POST', body });
    }
    if (r1.data.duplicate) throw new Error('M2 测试时检测到已有同名书《' + title + '》（加 SMOKE_CLEANUP=1 可自动清理后重跑）');
    const id = r1.data.id;
    created.push(id);
    for (let i = 0; i < n; i++) {
      await api(`/api/books/${id}/chapters/${i + 1}`, { method: 'PUT', body: '第' + (i + 1) + '章正文' + title });
    }
    await api(`/api/books/${id}/publish`, { method: 'POST' });
    return id;
  }
  const idDup = await mkBook('M2 测试书 A', 3);
  const idReplace = await mkBook('M2 测试书 B', 3);
  const idTrash = await mkBook('M2 测试书 C', 2);
  check('M2 建书 A/B/C', !!idDup && !!idReplace && !!idTrash);

  // 同名去重
  r = await api('/api/books', { method: 'POST', body: { title: 'M2 测试书 A', chapters: ['x'], wordCount: 1 } });
  check('M2 同名 → duplicate=true', r.status === 200 && r.data.duplicate === true);
  r = await api('/api/books', { method: 'POST', body: { title: 'M2 测试书 A（副本）', chapters: ['x'], wordCount: 1 } });
  check('M2 不同名 → duplicate=false', r.data.duplicate === false);

  // PATCH 改书名 / 作者 / 标签 / 置顶
  r = await api(`/api/books/${idDup}`, { method: 'PATCH', body: { title: 'M2 测试书 A（已改名）', tags: ['玄幻', '完结'], pinned: true } });
  check('M2 PATCH 元信息', r.status === 200);
  r = await api(`/api/books/${idDup}`);
  check('M2 改后 meta 生效', r.data.title === 'M2 测试书 A（已改名）' && r.data.pinned === true);
  r = await api('/api/books');
  const bA = r.data.books.find((x) => x.id === idDup);
  check('M2 置顶镜像进 index', bA && bA.pinned === true);
  check('M2 改标签镜像进 index', bA && bA.tags.includes('玄幻'));

  // 进度镜像（书架角标数据源）
  await api(`/api/progress/${idReplace}`, { method: 'PUT', body: { ch: 2, ratio: 0.5 } });
  r = await api('/api/books');
  const bR = r.data.books.find((x) => x.id === idReplace);
  check('M2 进度写入 index 镜像', bR && bR.prog && bR.prog.ch === 2);

  // 更新已有书 - 替换模式
  await api(`/api/progress/${idReplace}`, { method: 'PUT', body: { ch: 2, ratio: 0.7 } });
  r = await api(`/api/books/${idReplace}/chapters`, {
    method: 'POST',
    body: { op: 'replace', chapters: ['第2章', '第1章', '新章 终'], wordCount: 30 },
  });
  // replace 会给每一章生成独立 newId key（不再复用 1..N）：后续传正文/插入/编辑都必须
  // 以响应里的 chapterKeys 为准。这里曾硬编码 1..3，导致新 key 上线后冒烟全链路假失败。
  const replaceKeys = Array.isArray(r.data.chapterKeys) ? r.data.chapterKeys : [];
  check('M2 update replace 重建章表', r.status === 200 && replaceKeys.length === 3);
  check('M2 replace 使用独立章 key', replaceKeys.length === 3 && replaceKeys.every((k) => /^n_/.test(k)));
  for (let i = 0; i < replaceKeys.length; i++) {
    await api(`/api/books/${idReplace}/chapters/${encodeURIComponent(replaceKeys[i])}`, { method: 'PUT', body: '新正文' + i });
  }
  await api(`/api/books/${idReplace}/publish`, { method: 'POST' });
  r = await api(`/api/books/${idReplace}`);
  check('M2 replace 后 cleanVer+1', r.data.cleanVer === 2 && r.data.chapters[0].title === '第2章');
  r = await api(`/api/progress/${idReplace}`);
  check('M2 replace 进度按同名标题保留（第2章 → 新表第 1）', r.data.ch === 1 && Math.abs(r.data.ratio - 0.7) < 1e-6);

  // 更新已有书 - 追加模式
  r = await api(`/api/books/${idReplace}/chapters`, {
    method: 'POST',
    body: { op: 'append', chapters: ['追加1', '追加2'] },
  });
  const appendKeys = Array.isArray(r.data.chapterKeys) ? r.data.chapterKeys : [];
  check('M2 append key 续接', appendKeys.length === 5 && appendKeys[3] === '4' && appendKeys[4] === '5');
  for (const k of appendKeys.slice(3)) {
    await api(`/api/books/${idReplace}/chapters/${encodeURIComponent(k)}`, { method: 'PUT', body: '追加' + k });
  }
  await api(`/api/books/${idReplace}/publish`, { method: 'POST' });
  r = await api(`/api/books/${idReplace}`);
  check('M2 append 后共 5 章', r.data.chapterCount === 5);

  /* ============== v1.1 已发布书章节就地编辑 ============== */
  console.log('\n[ v1.1 章节编辑 ]');
  // 改标题 + 改正文（replace 后的章 key 是 newId，按响应 key 定位）
  r = await api(`/api/books/${idReplace}/chapters/${encodeURIComponent(replaceKeys[2])}`, { method: 'PATCH', body: { title: '新章 终（改名）' } });
  check('v1.1 PATCH 改标题', r.status === 200 && r.data.title === '新章 终（改名）' && r.data.cleanVer >= 3);
  const editBody = '这是就地编辑后的第2章正文内容。';
  r = await api(`/api/books/${idReplace}/chapters/${encodeURIComponent(replaceKeys[1])}`, { method: 'PATCH', body: { content: editBody } });
  check('v1.1 PATCH 改正文', r.status === 200 && r.data.wordCount > 0);
  r = await api(`/api/books/${idReplace}/chapters/${encodeURIComponent(replaceKeys[1])}`);
  check('v1.1 新正文可取', r.status === 200 && r.text === editBody);
  // 中间插入 + 末尾追加 + 删除
  r = await api(`/api/books/${idReplace}/chapters/insert`, { method: 'POST', body: { after: replaceKeys[2], title: '插入章', content: '插进来的正文。' } });
  check('v1.1 中部插入（独立 key）', r.status === 200 && r.data.chapterCount === 6 && /^n_/.test(r.data.key || ''));
  const insKey = r.data.key;
  r = await api(`/api/books/${idReplace}/chapters/${insKey}`);
  check('v1.1 插入章正文可取', r.status === 200 && r.text.includes('插进来的正文'));
  r = await api(`/api/books/${idReplace}/chapters/insert`, { method: 'POST', body: { title: '尾章', content: 'end' } });
  check('v1.1 末尾追加', r.status === 200 && r.data.chapterCount === 7);
  r = await api(`/api/books/${idReplace}/chapters/${insKey}`, { method: 'DELETE' });
  check('v1.1 删除插入章', r.status === 200 && r.data.chapterCount === 6);
  r = await api(`/api/books/${idReplace}`);
  check('v1.1 章表顺序正确且书可读', r.status === 200 && r.data.chapters.length === 6 && r.data.chapters[2].title === '新章 终（改名）');
  r = await api('/api/books');
  const bEdit = (r.data.books || []).find((x) => x.id === idReplace);
  check('v1.1 书架字数/章数镜像同步', bEdit && bEdit.chapterCount === 6 && bEdit.wordCount > 0);

  // 软删 + 回收站
  await api(`/api/books/${idTrash}`, { method: 'DELETE' });
  r = await api('/api/books');
  check('M2 软删后书架无此书', !r.data.books.some((x) => x.id === idTrash));
  r = await api('/api/trash');
  const trashed = (r.data.books || []).find((x) => x.id === idTrash);
  check('M2 回收站列出软删书', trashed && trashed.restorable === true);

  // 恢复
  await api(`/api/books/${idTrash}/restore`, { method: 'POST' });
  r = await api('/api/books');
  check('M2 恢复回书架', r.data.books.some((x) => x.id === idTrash));

  // 重新软删 → 彻底删除
  await api(`/api/books/${idTrash}`, { method: 'DELETE' });
  // 轮询必须带上限（与 purgeBook 的 i<60 同一纪律）：服务端若出现 remaining>0 但零进展的
  // 异常态，无上限的 while 会永久自旋 → 冒烟步骤跑到全局超时（2026-10-06 审计 P3）
  let pr = await api(`/api/trash/${idTrash}`, { method: 'DELETE' });
  for (let i = 0; pr && pr.data && pr.data.remaining > 0 && i < 60; i++) {
    await sleep(200);
    pr = await api(`/api/trash/${idTrash}`, { method: 'DELETE' });
  }
  check('M2 彻底删除至 remaining=0', pr.data.done === true && pr.data.remaining === 0);

  // 55 章大书 publish 不挂（子请求预算回归）
  const bigId = await mkBook('M2 测试书 大', 55);
  check('M2 55 章书已发布', !!bigId);
  r = await api(`/api/books/${bigId}`);
  check('M2 55 章大书目录完整', r.data.chapters.length === 55);

  /* ============== OPDS / 整本导出（第三方阅读器通道） ============== */
  console.log('\n[ OPDS ]');
  const basicAuth = 'Basic ' + Buffer.from('reader:' + PASS).toString('base64');
  const opdsFetch = (p, opts = {}) =>
    fetch(BASE + p, { headers: { authorization: basicAuth, ...(opts.headers || {}) } }).then(async (res) => ({
      status: res.status,
      text: await res.text(),
      headers: res.headers,
    }));

  r = await fetch(BASE + '/opds');
  check('OPDS 无凭据 401', r.status === 401 && (r.headers.get('www-authenticate') || '').startsWith('Basic'));

  r = await opdsFetch('/opds');
  check('OPDS Basic 拉取 feed', r.status === 200 && r.text.includes('M2 测试书 A（已改名）'));
  check('OPDS feed 带 acquisition 链接', r.text.includes('/export/') && r.text.includes('application/atom+xml'));

  r = await opdsFetch(`/export/${idDup}.txt`);
  check('OPDS 整本导出(3章)', r.status === 200 && r.text.startsWith('M2 测试书 A（已改名）') && r.text.includes('第1章正文M2 测试书 A'));
  const iEx1 = r.text.indexOf('第1章正文');
  const iEx2 = r.text.indexOf('第2章正文');
  const iEx3 = r.text.indexOf('第3章正文');
  check('OPDS 导出章节顺序', iEx1 >= 0 && iEx1 < iEx2 && iEx2 < iEx3);

  r = await api(`/export/${idDup}.txt`);
  check('OPDS 导出 Cookie 通道', r.status === 200 && r.text.includes('第2章正文'));

  r = await fetch(BASE + `/export/${idDup}.txt`, { headers: { authorization: 'Basic ' + Buffer.from('reader:wrong').toString('base64') } });
  check('OPDS 错口令 401', r.status === 401);

  if (failures.length) {
    // 收尾清理挪到 main 的 finally（见文件尾）：失败路径也照常清理
    const e = new Error('\nM2 链路失败 ' + failures.length + ' 项：' + failures.join('、'));
    e.smoke = true;
    throw e;
  }
  console.log('\nM2 链路全部通过 ✓');
}

let cleaning = false;
/** 收尾清理（可重入）。
 *  R150 P3-26：CI 被 timeout/cancel 时先发 SIGINT 再发 SIGTERM —— 只挂 finally 的话
 *  这两个信号一来进程就没了，《冒烟测试书》留在**生产**书架，直到下次冒烟靠 duplicate
 *  分支兜底清理。现在信号也走这里。 */
async function cleanup() {
  if (cleaning || !CLEANUP || !created.length) return;
  cleaning = true;
  try {
    console.log('\n[ 收尾清理 ]');
    // 失败路径可能已登出（cookie 被清空），重新登录保证清理可用
    cookie = '';
    const rl = await api('/api/login', { method: 'POST', body: { password: PASS } });
    const mc = /rn_session=([^;]+)/.exec(rl.headers.get('set-cookie') || '');
    if (!mc) throw new Error('清理阶段登录失败（检查 SMOKE_PASSWORD / ADMIN_PASSWORD）');
    cookie = 'rn_session=' + mc[1];
    for (const bid of created) {
      await purgeBook(bid);
      console.log('  · 已彻底删除测试书 ' + bid);
    }
    // 兜底：历次冒烟遗留（含被改过名的）测试书一并清走
    const lr = await api('/api/books');
    for (const b of (lr.data.books || []).filter((x) => SMOKE_TITLE_RE.test(x.title || ''))) {
      await purgeBook(b.id);
      console.log('  · 已清理遗留测试书 ' + b.id + '《' + b.title + '》');
    }
    const lr2 = await api('/api/books');
    const remain = (lr2.data.books || []).filter((x) => SMOKE_TITLE_RE.test(x.title || ''));
    if (remain.length) {
      console.error('  ✗ 清理后书架仍有测试书：' + remain.map((x) => x.id + '《' + x.title + '》').join('、'));
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('收尾清理异常：', e);
    process.exitCode = 1;
  } finally {
    cleaning = false;
  }
}

async function main() {
  try {
    await runAll();
  } finally {
    await cleanup();
  }
}

// 取消/超时也要清理，否则测试书留在生产书架
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n收到 ' + sig + '，先清理测试数据再退出');
    cleanup().finally(() => process.exit(1));
  });
}

main().catch((e) => {
  if (e && e.smoke) console.error(e.message);
  else console.error('冒烟异常：', e);
  process.exitCode = 1;
});
