/* diag-ui.test.mjs — 残留面板「全部移入回收站」的 DOM 级回归（2026-12-03）
 *
 * 为什么单独一条 DOM 级用例：这段交互有 5 个只有运行时才会暴露的接缝 ——
 *   ① 模板里 data-diag 属性是否真的挂到按钮上（源码正则看不出拼错）；
 *   ② 事件委托 `e.target.closest('[data-diag]')` 是否取得到动作名；
 *   ③ 确认框取消后必须一本都不发；
 *   ④ 单本失败不能中断整批（否则 20 本里第 3 本 404 就只剩 2 本被移走，用户还以为全成了）；
 *   ⑤ 关窗/换层后必须立刻停手，不能继续打后续请求。
 * 源码断言只能钉住「写了什么」，钉不住「跑起来对不对」，所以这里用 _dom-stub 走真实代码路径。
 *
 * 注意：批量语义落在服务端**已有的单本软删**上（无主书不在索引，batch.js 的 action:'delete'
 * 只处理在架书）。所以本文件断言的是「循环逐本调用」，而不是「一次批量接口」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, El, setModalHTML, clearModal, flush } from './_dom-stub.mjs';

installDom();

const { els } = await import('../public/js/dom.js');
const diag = await import('../public/js/panels/diag.js');

/* ── 弹层骨架（本文件内复用；init 的委托监听只绑一次，所以 box/mask 也只建一次） ── */
els.modalBox = new El('div');
els.modalBox.id = 'modalBox';
els.modalMask = new El('div');
els.modalMask.id = 'modalMask';
els.modalMask.classList.add('hidden');

const orphan = (i) => ({
  id: 'n_orphan' + i,
  key: `meta/n_orphan${i}.json`,
  size: 1024 * (i + 1),
  status: 'creating',
  title: '中断残书' + i,
  chapterCount: 1,
  wordCount: 10,
});

/** 每个用例一套干净的宿主桩：忠实复刻 app.js 的弹层世代语义（open/close 各推进一次） */
function makeHost({ orphans = [], confirm = true, onDelete = null } = {}) {
  const st = {
    gen: 0,
    scans: 0,
    deleted: [],
    toasts: [],
    confirms: 0,
    confirmAnswer: confirm,
    modalOpen: false,
  };
  st.host = {
    toast: (m) => st.toasts.push(m),
    handleAuth: () => false, // 本文件不测会话过期
    openModal: (html) => {
      st.gen++;
      st.modalOpen = true;
      els.modalMask.classList.remove('hidden');
      setModalHTML(els.modalBox, html);
    },
    closeModal: () => {
      st.gen++;
      st.modalOpen = false;
      els.modalMask.classList.add('hidden');
      clearModal(els.modalBox);
    },
    confirmModal: async () => {
      st.confirms++;
      return st.confirmAnswer;
    },
    modalGen: () => st.gen,
    api: {
      diagOrphans: async () => {
        st.scans++;
        return {
          residue: [],
          orphanBooks: orphans,
          chapterOrphans: [],
          unverified: [],
          liveBooks: 0,
          scannedAt: 1764000000000,
          incomplete: false,
        };
      },
      deleteBook: async (id) => {
        if (onDelete) await onDelete(id, st);
        st.deleted.push(id);
      },
      purgeOrphans: async () => ({ deleted: 0 }),
      purgeOrphansAll: async () => ({ done: 0, skipped: 0, pending: [] }),
    },
  };
  return st;
}

/** 打开面板（open() 会先扫描再渲染），返回当前弹层里所有 button */
async function openPanel(st) {
  diag.init(st.host);
  await diag.open();
  await flush(20);
  return els.modalBox.querySelectorAll('button');
}
const batchBtn = (st) => els.modalBox.querySelectorAll('button').find((b) => b.dataset.diag === 'trash-all-books') || null;
/** 模拟点按钮：事件委托绑在 modalBox 上，浏览器会把 click 冒泡上去 */
async function click(el) {
  els.modalBox.dispatch('click', { target: el });
  await flush(40);
}

test('无主书 ≥2 本：出现整组按钮，点一次按顺序把所有书逐本移入回收站', async () => {
  const orphans = [orphan(0), orphan(1), orphan(2)];
  const st = makeHost({ orphans });
  await openPanel(st);

  const btn = batchBtn(st);
  assert.ok(btn, '无主书超过一本时必须给出「全部移入回收站」');
  assert.match(btn.textContent, /全部移入回收站 3 本/, '按钮文案要带本数，用户才知道一次会动几本');

  await click(btn);
  assert.equal(st.confirms, 1, '整批只确认一次（逐本确认正是这次要解决的痛点）');
  assert.deepEqual(st.deleted, orphans.map((o) => o.id), '必须逐本、按清单顺序移入（串行，避免 trash CAS 互相覆盖）');
  assert.ok(st.scans >= 2, '移完后必须重扫，让失败/剩余的仍列在面板里');
  assert.match(st.toasts.at(-1) || '', /已移入回收站 3 本/);
});

test('取消确认：一本都不许发请求', async () => {
  const st = makeHost({ orphans: [orphan(0), orphan(1)], confirm: false });
  await openPanel(st);
  await click(batchBtn(st));
  assert.equal(st.deleted.length, 0, '取消 = 零副作用');
  assert.equal(st.scans, 1, '取消后不该重扫');
});

test('只有一本时不显示整组按钮（逐行按钮已够，别多长一个重复入口）', async () => {
  const st = makeHost({ orphans: [orphan(0)] });
  await openPanel(st);
  assert.equal(batchBtn(st), null);
  assert.ok(
    els.modalBox.querySelectorAll('button').some((b) => b.dataset.diag === 'move-book'),
    '单本仍保留行内「移入回收站」'
  );
});

test('单本失败不中断整批：其余照移，并在结果里报出失败数', async () => {
  const orphans = [orphan(0), orphan(1), orphan(2)];
  const st = makeHost({
    orphans,
    onDelete: async (id) => {
      if (id === orphans[1].id) throw new Error('HTTP 404');
    },
  });
  await openPanel(st);
  await click(batchBtn(st));

  assert.deepEqual(st.deleted.filter((id) => id !== orphans[1].id).length, 2, '第 2 本失败不得让第 3 本被跳过');
  assert.match(st.toasts.at(-1) || '', /已移入回收站 2 本，1 本失败/, '失败必须说出来，不能报「全部成功」');
  assert.ok(st.scans >= 2, '失败的那本仍在库中，重扫后要能再看到');
});

test('关窗即停手：用户中途关掉弹层，后续书不再发请求', async () => {
  const orphans = [orphan(0), orphan(1), orphan(2)];
  const st = makeHost({
    orphans,
    onDelete: async () => {
      st.host.closeModal(); // 第 1 本往返期间用户点了关闭/Esc
    },
  });
  await openPanel(st);
  await click(batchBtn(st));
  assert.equal(st.deleted.length, 1, '关窗后必须停止后续请求（关窗不是失败，剩余的书不该被继续动）');
});
