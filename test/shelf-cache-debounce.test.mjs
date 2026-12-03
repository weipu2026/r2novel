/* shelf-cache-debounce.test.mjs — 书架快照写入防抖（2026-12-03 性能改造⑤）
 *
 * 背景：`setShelfCache` 每次都要 `JSON.stringify(books)` + `setItem`。千本时 books ≈ 250KB，
 * 这一步是**同步**的 5–10ms 主线程卡顿；而触发它的调用常常连着来（乐观写 → 成功 → 合并 → 重绘）。
 * 改成攒 300ms 写一次之后，有三件事必须钉住，任何一条破了都比不做更糟：
 *   1. 合并写：连发多次只落盘一次，且内容是**最新**那份（不是第一次那份）；
 *   2. 不丢数据：页面隐藏/卸载前必须同步补写（用 flushShelfCache 直接验证这条路）；
 *   3. 登出不留痕：clearAll 必须**撤销**待写，否则定时器醒来会把前任的书架写回去 ——
 *      共享设备上这是真实的隐私问题，比性能重要得多。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

/** 最小 localStorage 桩（带写入计数，用来证明「只写了一次」） */
function installStorage() {
  const bag = new Map();
  const writes = [];
  const orig = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (bag.has(k) ? bag.get(k) : null),
      setItem: (k, v) => {
        writes.push(k);
        bag.set(k, String(v));
      },
      removeItem: (k) => bag.delete(k),
      clear: () => bag.clear(),
      get length() {
        return bag.size;
      },
      key: (i) => Array.from(bag.keys())[i] ?? null,
    },
  });
  return {
    bag,
    writes,
    restore() {
      if (orig) Object.defineProperty(globalThis, 'localStorage', orig);
      else delete globalThis.localStorage;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkBook = (id, title) => ({ id, title, tags: [], chapterCount: 1, wordCount: 10 });

test('setShelfCache：连发多次只落盘一次，且写的是最新那份', async () => {
  const { local, flushShelfCache } = await import('../public/js/store.js');
  flushShelfCache(); // 清掉上个用例可能残留的待写
  const st = installStorage();
  try {
    local.setShelfCache([mkBook('a', '第一版')]);
    local.setShelfCache([mkBook('a', '第二版')]);
    local.setShelfCache([mkBook('a', '第三版')]);
    assert.equal(st.writes.length, 0, '调用当下不该立刻写盘（否则防抖没生效）');
    await sleep(400);
    assert.equal(st.writes.length, 1, `300ms 内只该写一次，实际 ${st.writes.length} 次`);
    const saved = JSON.parse(st.bag.get('rn_shelf_cache'));
    assert.equal(saved.books[0].title, '第三版', '必须写最新的那份（先到的不算）');
  } finally {
    st.restore();
  }
});

test('flushShelfCache：页面隐藏/卸载前的同步补写（不能等 300ms）', async () => {
  const { local, flushShelfCache } = await import('../public/js/store.js');
  flushShelfCache();
  const st = installStorage();
  try {
    local.setShelfCache([mkBook('b', '待补写')]);
    assert.equal(st.writes.length, 0);
    flushShelfCache(); // 模拟 pagehide
    assert.equal(st.writes.length, 1, 'flush 必须同步落盘');
    assert.equal(JSON.parse(st.bag.get('rn_shelf_cache')).books[0].title, '待补写');
    flushShelfCache();
    assert.equal(st.writes.length, 1, '没有待写时 flush 不该重复写');
  } finally {
    st.restore();
  }
});

test('clearAll：登出必须撤销待写，定时器醒来不得把前任书架写回去', async () => {
  const { local, flushShelfCache } = await import('../public/js/store.js');
  flushShelfCache();
  const st = installStorage();
  try {
    local.setShelfCache([mkBook('c', '前任的书')]);
    local.clearAll(); // 登出
    await sleep(400); // 等过防抖窗口
    assert.equal(st.writes.length, 0, '登出后仍发生了快照写入 —— 共享设备上等于把前任书架留在本机');
    assert.equal(st.bag.get('rn_shelf_cache'), undefined, '登出后 localStorage 里不得残留书架快照');
  } finally {
    st.restore();
  }
});

test('getShelfCache：写完立刻能读到（读穿到待写队列，不是上一版磁盘快照）', async () => {
  const { local, flushShelfCache } = await import('../public/js/store.js');
  flushShelfCache();
  const st = installStorage();
  try {
    local.setShelfCache([mkBook('d', '已落盘')]);
    flushShelfCache();
    local.setShelfCache([mkBook('d', '还在队列里')]);
    // 防抖不能牺牲「写完立刻能读到」这条引用不变式：loadShelf 的快照兜底就是在写完紧邻处读它，
    // 读到旧值等于把刚做的改动又画回去（那正是 2026-11-03 审计修掉的那类「点了又变回去」）。
    assert.equal(local.getShelfCache().books[0].title, '还在队列里', '必须读穿到待写队列');
    assert.equal(JSON.parse(st.bag.get('rn_shelf_cache')).books[0].title, '已落盘', '此刻磁盘上还是上一版');
    flushShelfCache();
    assert.equal(JSON.parse(st.bag.get('rn_shelf_cache')).books[0].title, '还在队列里', 'flush 后磁盘追上');
  } finally {
    st.restore();
  }
});
