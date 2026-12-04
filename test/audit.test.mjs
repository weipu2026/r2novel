/* audit.test.mjs — 全站审计回归测试（路径注入 / sweep 续清 / 进度语义 / 发布镜像） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/router.js';
import { ENV, memStore, req, call, login } from './_harness.mjs';

async function makeBook(store, cookie, title, n, chapters) {
  const chs = chapters || Array.from({ length: n }, (_, i) => '第' + (i + 1) + '章 章' + (i + 1));
  let r = await call(store, req('/api/books', { method: 'POST', cookie, body: { title, author: '作者', chapters: chs, wordCount: n * 10, cleanVer: 1 } }));
  assert.equal(r.status, 200);
  const id = r.data.id;
  for (let i = 0; i < chs.length; i++) {
    await call(store, req(`/api/books/${id}/chapters/${i + 1}`, { method: 'PUT', cookie, body: '正文' + (i + 1) }));
  }
  await call(store, req(`/api/books/${id}/raw`, { method: 'PUT', cookie, body: new TextEncoder().encode('raw-' + title) }));
  r = await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  assert.equal(r.status, 200);
  return { id, title };
}

test('审计：路径注入 —— 含 .. / 非法字符的 id 与 key 一律 404', async () => {
  const store = memStore();
  const cookie = await login(store);
  const evil = [
    ['PUT', '/api/books/..%2F..%2Fetc/chapters/1'],
    ['GET', '/api/books/..%2Fsecret/chapters/1'],
    ['GET', '/api/books/..%2Fsecret'],
    ['GET', '/api/books/a%2Fb'],
    ['GET', '/api/progress/..%2F..%2Findex'],
    ['DELETE', '/api/trash/..%2F..%2Fmeta'],
    ['GET', '/api/books/ok-id/raw/../x'],
    ['POST', '/api/books/..%2F..%2Fmeta/restore'],
  ];
  for (const [method, p] of evil) {
    // decodeURIComponent 后 URL.pathname 仍是字面 ..；正则 [^/]+ 会被 '/' 隔断
    // 这里模拟真实恶意请求（未编码的 .. 路径段）
    const r = await call(store, req(p, { method, cookie }));
    assert.equal(r.status, 404, `${method} ${p} 应为 404，实际 ${r.status}`);
  }
  // URL 编码的 %2E%2E 也不能进入存储 key
  const enc = await call(store, req('/api/books/%2e%2e%2fsecret', { cookie }));
  assert.equal(enc.status, 404);
  // 未登录也不能探测
  const anon = await call(store, req('/api/books/..%2Fsecret'));
  assert.equal(anon.status, 401, '未登录应先 401');
});

test('审计：sweep —— 已进入 purge 分段的过期书会被继续清理直至清空', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '多章书', 45);
  await call(store, req(`/api/books/${id}`, { method: 'DELETE', cookie })); // 软删

  // 手动删一批制造 purge 中段（45 章 > 30 上限）
  let r = await call(store, req(`/api/trash/${id}`, { method: 'DELETE', cookie }));
  assert.equal(r.data.done, false, '首删 30 章未完');
  assert.equal(r.data.remaining, 15);

  // 把这本书的 deletedAt 改到 16 天前（过期）
  const trash = JSON.parse(store._map.get('meta/trash.json'));
  trash.books[0].deletedAt = Date.now() - 16 * 86400000;
  store._map.set('meta/trash.json', JSON.stringify(trash));

  // 回收站列表触发 sweep（清扫只挂回收站页，书架 GET 不再等待）：purge 中的过期书也继续删
  r = await call(store, req('/api/trash', { cookie }));
  assert.equal(r.status, 200);
  assert.ok(!store._map.has(`text/${id}/41.txt`), 'sweep 应继续删除 purge 中剩余的章');
  assert.ok(!store._map.has(`meta/${id}.json`), '清完后 meta 应被删除');
  assert.ok(!store._map.has('meta/trash.json') || JSON.parse(store._map.get('meta/trash.json')).books.length === 0, 'trash 应已移除该书');
});

test('审计：彻底删除时 meta 丢失 —— 按前缀回收正文，不留残留', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '丢meta书', 2);
  await call(store, req(`/api/books/${id}`, { method: 'DELETE', cookie })); // 软删
  store._map.delete(`meta/${id}.json`); // 模拟 meta 丢失/损坏（旧实现：章表为空 → 正文永久残留）
  const r = await call(store, req(`/api/trash/${id}`, { method: 'DELETE', cookie }));
  assert.equal(r.status, 200);
  assert.ok(!store._map.has(`text/${id}/1.txt`), 'meta 丢失也应删掉第 1 章正文');
  assert.ok(!store._map.has(`text/${id}/2.txt`), 'meta 丢失也应删掉第 2 章正文');
  assert.equal(r.data.done, true, '应一次清完');
});

test('审计：replace 重洗 —— 进度越界旧值不覆盖；同名迁移保持 ratio', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '迁移书', 3, ['第A章', '第B章', '第C章']);
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 2, ratio: 0.4 } })); // 在第 2 章

  // 新表：第A章 保住了、B/C 被改
  let r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['第A章', '全新章X', '全新章Y'] } }));
  assert.equal(r.status, 200);
  for (let i = 0; i < 3; i++) await call(store, req(`/api/books/${id}/chapters/${r.data.chapterKeys[i]}`, { method: 'PUT', cookie, body: '新' + i }));
  await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  r = await call(store, req(`/api/progress/${id}`, { cookie }));
  assert.equal(r.data.ch, 1, '旧进度在第 2 章（第B章），新表无同名 → 应回首章');

  // 再重洗：把进度迁到有同名标题的位置
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 1, ratio: 0.7 } })); // 第 1 章 = 第A章
  r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['序章', '第A章', '尾章'] } }));
  for (const k of r.data.chapterKeys) await call(store, req(`/api/books/${id}/chapters/${k}`, { method: 'PUT', cookie, body: 'x' }));
  await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  r = await call(store, req(`/api/progress/${id}`, { cookie }));
  assert.equal(r.data.ch, 2, '第A章 同名迁移到新表第 2 章');
  assert.ok(Math.abs(r.data.ratio - 0.7) < 1e-6, 'ratio 应保留');
});

test('审计：publish 后书架镜像以 progress 文件实时值为准', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '镜像书', 3);
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 2, ratio: 0.3 } }));
  // 重洗（replace 重排章节）后 publish
  const up = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['甲', '乙', '丙'] } }));
  for (const k of up.data.chapterKeys) await call(store, req(`/api/books/${id}/chapters/${k}`, { method: 'PUT', cookie, body: 't' }));
  await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  const r = await call(store, req('/api/books', { cookie }));
  const b = r.data.books.find((x) => x.id === id);
  assert.ok(b && b.prog, '书架应有进度镜像');
  assert.equal(b.prog.ch, 1, '重洗后进度重置为第 1 章，镜像应同步而非保留旧值 2');
});

test('审计：append 追章 —— 全书字数 = 旧字数 + 新增字数（而非被覆盖）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '追章书', 3); // wordCount = 30
  // 追加 2 章，客户端只上报新增部分字数 20
  let r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'append', chapters: ['第4章', '第5章'], wordCount: 20 } }));
  assert.equal(r.status, 200);
  for (const k of ['4', '5']) await call(store, req(`/api/books/${id}/chapters/${k}`, { method: 'PUT', cookie, body: '追加正文' + k }));
  r = await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  assert.equal(r.status, 200);
  assert.equal(r.data.wordCount, 50, '追章后应为 30 + 20 = 50，而非 20');
  const shelf = await call(store, req('/api/books', { cookie }));
  const b = shelf.data.books.find((x) => x.id === id);
  assert.equal(b.wordCount, 50, '书架镜像应一致');
});

test('审计：append 传负数 wordCount —— 总字数夹到 ≥0，不写负值', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '负数字数书', 3); // wordCount = 30
  // 恶意/异常客户端：append 上报 -1000（旧实现会算成 30 - 1000 = -970 写进 meta/index）
  const r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'append', chapters: ['第4章'], wordCount: -1000 } }));
  assert.equal(r.status, 200);
  const meta = JSON.parse(store._map.get(`meta/${id}.json`));
  assert.ok(meta.wordCount >= 0, `总字数不应为负，实际 ${meta.wordCount}`);
  // 再补一次正常追加以确认累加仍正确（不因夹取而丢增量）
  await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'append', chapters: ['第5章'], wordCount: 10 } }));
  const meta2 = JSON.parse(store._map.get(`meta/${id}.json`));
  assert.equal(meta2.wordCount, Math.max(0, meta.wordCount) + 10, '夹取后增量累加仍准确');
});

test('审计：replace 章节数变少 —— 旧正文不在 CAS 前删，只登记孤儿、惰性清空', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '缩水书', 45); // 原 45 章（key 1..45）
  const r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['新的一章'] } }));
  assert.equal(r.status, 200);
  // 第四轮审计 P1：被新表挤掉的旧章**绝不在 CAS 之前物理删除**。R2 删除不可逆，而 mutateMeta 随时
  // 可能因并发冲突返回 409 —— 那时章表一个字都没改、仍引用这些 key，正文却已没了（书显示 45 章、
  // 点开 404，用户只看到一句「并发冲突，请重试」）。改为 CAS 成功后登记孤儿、由惰性清扫兜底。
  for (const k of [2, 25, 26, 45]) assert.ok(store._map.has(`text/${id}/${k}.txt`), `孤儿章 ${k} 不得在 CAS 前删除`);
  const raw = JSON.parse(store._map.get(`meta/${id}.json`));
  assert.equal(raw.orphans.length, 45, 'replace 使用全新 key，原 45 章全部登记为孤儿');
  assert.ok(raw.orphans.includes('1'), '原第 1 章也不再被新表引用，必须登记');
  assert.ok(raw.orphans.includes('45'), '原末章也必须登记');
  // replace 把 status 打回 creating（publish 前不可读）→ 此刻目录 GET 是 409，惰性清扫根本跑不到。
  // 正因为清不掉，才更不能在 CAS 前删：没发布的中间态可能一直挂着，甚至被 409 打断后永远不发布。
  const g = await call(store, req(`/api/books/${id}`, { cookie }));
  assert.equal(g.status, 409, 'replace 后到 publish 前不可读');
  for (let k = 1; k <= 45; k++) assert.ok(store._map.has(`text/${id}/${k}.txt`), `章 ${k} 的正文一个都不该少`);
});

test('审计：replace 撞 CAS 冲突 409 → 45 章正文逐章仍可读（正文绝不能先于 CAS 落盘/删除）', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '冲突书', 45);
  const metaKey = `meta/${id}.json`;
  const origIf = store.putTextIf.bind(store);
  // 让 meta CAS 永远失败：并发方持续改无关字段推进版本号 → mutateMeta 重试耗尽 → 409
  store.putTextIf = async (k, s, etag) => {
    if (k === metaKey) {
      const cur = JSON.parse(await store.getText(k));
      cur.note = '并发方';
      await origIf(k, JSON.stringify(cur), undefined);
      return null;
    }
    return origIf(k, s, etag);
  };
  let status = 0;
  try {
    const r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['新的一章'] } }));
    status = r.status;
  } finally {
    store.putTextIf = origIf;
  }
  assert.equal(status, 409, 'CAS 重试耗尽应当 409（用户会原样重试）');
  // 关键：409 之后盘面必须仍然自洽 —— 章表没变（45 章）、正文也一个都不能少
  for (let k = 1; k <= 45; k++) assert.ok(store._map.has(`text/${id}/${k}.txt`), `章 ${k} 的正文不得因 409 丢失`);
  const g = await call(store, req(`/api/books/${id}/chapters/2`, { cookie }));
  assert.equal(g.status, 200, '409 之后老章仍必须可读（旧实现此刻 24 章已 404）');
});

test('审计：replace 成功路径的 publish 只清已登记孤儿，且不残留 orphans 字段', async () => {
  const store = memStore();
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '缩水发布书', 30);
  let r = await call(store, req(`/api/books/${id}/chapters`, { method: 'POST', cookie, body: { op: 'replace', chapters: ['新的一章'] } }));
  assert.equal(r.status, 200);
  const newKey = r.data.chapterKeys[0];
  await call(store, req(`/api/books/${id}/chapters/${newKey}`, { method: 'PUT', cookie, body: '新正文' }));
  r = await call(store, req(`/api/books/${id}/publish`, { method: 'POST', cookie }));
  assert.equal(r.status, 200);
  const meta = JSON.parse(store._map.get(`meta/${id}.json`));
  assert.equal(meta.status, 'ready');
  assert.equal(meta.chapterCount, 1, '章表应是新的 1 章');
  let rounds = 0;
  for (; rounds < 8; rounds++) {
    await call(store, req(`/api/books/${id}`, { cookie }));
    if (!('orphans' in JSON.parse(store._map.get(`meta/${id}.json`)))) break;
  }
  // 旧章在 publish 成功后登记为孤儿，由目录 GET 分批清掉（每批 ORPHAN_BATCH）
  for (const k of [1, 24, 30]) assert.ok(!store._map.has(`text/${id}/${k}.txt`), `旧章 ${k} 应被惰性清掉`);
  const last = JSON.parse(store._map.get(`meta/${id}.json`));
  assert.ok(!('orphans' in last), '清空后不应残留 orphans 字段');
  assert.ok(store._map.has(`text/${id}/${newKey}.txt`), '在用的新章正文不能丢');
});

test('审计：进度镜像 —— 书不在架不写索引分片；位置无变化跳过分片重写', async () => {
  const writes = { index: 0 };
  const raw = memStore();
  const store = {
    ...raw,
    async putText(k, s) {
      if (/^meta\/idx\/s\d+\.json$/.test(k)) writes.index++; // 只计分片本体（bak/root 另计）
      return raw.putText(k, s);
    },
  };
  const cookie = await login(store);
  const { id } = await makeBook(store, cookie, '进度降频书', 3);
  writes.index = 0; // 建书阶段的写不计
  // 首次上报：书在架且无镜像 → 应写 1 次 index
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 1, ratio: 0.5 } }));
  assert.equal(writes.index, 1, '首次上报应写一次 index');
  // 同位置重复上报（阅读中 8s 节流的重复值）→ 跳过
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 1, ratio: 0.5 } }));
  assert.equal(writes.index, 1, '位置无变化不应重写 index');
  // 换章 → 写
  await call(store, req(`/api/progress/${id}`, { method: 'PUT', cookie, body: { ch: 2, ratio: 0 } }));
  assert.equal(writes.index, 2, '换章应更新镜像');
  // 不在架的书（未发布的新 id）→ 不写 index
  await call(store, req('/api/progress/n_ghostbook', { method: 'PUT', cookie, body: { ch: 1, ratio: 0.1 } }));
  assert.equal(writes.index, 2, '书不在书架不应重写 index');
});

test('安全：防爆破（连错锁定 / 锁定期正确口令也 429 / 状态持久化 / 指数退避 / 成功登录清零）', async () => {
  const store = memStore();
  const env = { ...ENV, BRUTE_LIMIT: '3', BRUTE_LOCK_MS: '30000', BRUTE_LOCK_MAX_MS: '600000' };
  const call2 = async (r) => {
    const res = await handleRequest(r, env, store);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };
  const bad = () => req('/api/login', { method: 'POST', body: { password: 'wrong' } });

  // 连错 3 次 → 第 4 次被锁
  for (let i = 0; i < 3; i++) {
    const r = await call2(bad());
    assert.equal(r.status, 401, '第 ' + (i + 1) + ' 次错口令应 401');
  }
  let r = await call2(bad());
  assert.equal(r.status, 429, '达到上限后应 429');
  assert.ok(r.data.error.includes('分钟'), '429 应带等待时间提示');
  assert.ok(r.headers.get('Retry-After'), '429 应带 Retry-After');

  // 锁定期内即使口令正确也拒绝（防绕过限速试探）
  r = await call2(req('/api/login', { method: 'POST', body: { password: ENV.ADMIN_PASSWORD } }));
  assert.equal(r.status, 429, '锁定期内正确口令也应 429');

  // 状态持久化到 store（跨重启/机房有效），且 IP 已哈希不落明文
  const raw = store._map.get('meta/sec/brute.json');
  assert.ok(raw, '锁定状态应持久化到 meta/sec/brute.json');
  assert.ok(!raw.includes('127.0.0.1') && !raw.includes('unknown'), '不应存明文 IP');

  // 模拟第一轮锁过期 → 再连错 3 次 → strikes=2，锁定时长翻倍（30s×2=60s）
  const bf = JSON.parse(raw);
  const h = Object.keys(bf.ips)[0];
  bf.ips[h].until = Date.now() - 1;
  store._map.set('meta/sec/brute.json', JSON.stringify(bf));
  for (let i = 0; i < 3; i++) await call2(bad());
  const bf2 = JSON.parse(store._map.get('meta/sec/brute.json'));
  assert.equal(bf2.ips[h].strikes, 2, '第二次锁定 strikes 应为 2');
  assert.ok(bf2.ips[h].until - Date.now() > 45000, '锁定时长应指数翻倍（约 60s）');

  // 成功登录清零：新库失败 2 次（未达上限）→ 正确登录 → 失败记录应被清掉
  const store2 = memStore();
  const call3 = async (r) => (await handleRequest(r, env, store2)).status;
  await call3(bad());
  await call3(bad());
  assert.equal(await call3(req('/api/login', { method: 'POST', body: { password: ENV.ADMIN_PASSWORD } })), 200);
  const bf3 = JSON.parse(store2._map.get('meta/sec/brute.json') || '{"ips":{}}');
  assert.equal(Object.keys(bf3.ips).length, 0, '成功登录应清掉失败记录');
});

/* ── M2（2026-09-17 外部审计）：防爆破计数器的并发丢失更新 ─────────────────────
 * brute.json 的「读—改—写」不重读状态，N 个并发失败各自从同一快照累加后整文件覆盖
 * → 一波并发只让计数 +1，爆破预算被放大 N 倍（README 宣称的「不给逐位试探的机会」不成立）。
 * 修复：updateBrute 走 CAS 乐观锁（每轮重读最新值再叠自己这一次失败）。
 * 这里用「读 brute.json 时多等 2ms」把并发窗口撑开，让所有请求都读到同一份旧快照。 */
test('M2：并发失败登录不得互相覆盖（brute.json 读—改—写走 CAS 重放）', async () => {
  const BRUTE = 'meta/sec/brute.json';
  const base = memStore();
  const slam = {
    ...base,
    async getText(k) {
      const t = await base.getText(k);
      if (k === BRUTE) await new Promise((r) => setTimeout(r, 2)); // 撑开读—改—写窗口
      return t;
    },
  };
  const bad = () => call(slam, req('/api/login', { method: 'POST', body: { password: 'wrong' } }));
  const rs = await Promise.all([bad(), bad(), bad()]);
  assert.deepEqual(
    rs.map((r) => r.status),
    [401, 401, 401],
    '三次都应是口令错误（BRUTE_LIMIT=100，不会触发锁定）'
  );
  const rec = Object.values(JSON.parse(base._map.get(BRUTE)).ips)[0];
  assert.equal(
    rec.fail,
    3,
    '3 次并发失败必须记满 3 次（旧实现各自从同一快照写回 → 只留 1 次，爆破预算放大 3 倍）'
  );
});
