/**
 * r2novel — 单书元数据读取
 *
 * 由 src/router.js 拆分而来（#149 P2）。这里只放这一件事的实现；
 * 路由/参数校验留在 src/router.js，跨模块约定见各函数注释。
 */

import { KEY } from '../core/const.js';

async function readBook(store, id) {
  const raw = await store.getText(KEY.book(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/* 供其他模块 / router.js 使用（集中导出，避免改动声明行） */
export { readBook };
