/**
 * r2novel — 本地开发/联调服务器（零依赖 Node）
 *
 * 与生产 Worker 共用同一套路由核心（src/router.js），存储换成文件系统
 * （data-dev/ 目录，见 .gitignore），静态资源直接读 public/。
 *
 * 用法：
 *   ADMIN_PASSWORD=口令 SESSION_SECRET=xxx npm run dev   （默认 http://localhost:8088）
 *   或把口令写进 .dev.vars 后运行 scripts/dev-server.mjs（本脚本自动读取 .dev.vars）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { handleRequest } from '../src/router.js';
import { MAX_CHAPTER_BYTES, MAX_UPLOAD_BYTES } from '../public/js/shared-const.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
// ⚠️ 必须 resolve 成绝对路径：调用方传 `R2NOVEL_DATA=./x`（带 ./ 前缀）时，path.join 会把
// 前缀规整掉，而下面 keyPath 的越界判据用的是**未规整**的 `DATA + path.sep` → 永不命中 →
// 每个 key 都抛「key 越界」，建书/传章/索引迁移全 500（冒烟 12 项全红，且报错完全指错方向）。
const DATA = path.resolve(process.env.R2NOVEL_DATA || path.join(ROOT, 'data-dev'));
const PORT = Number(process.env.PORT) || 8088; // 复查 P2-4：与门禁 ENV PARSE 判据一致（非数字串回落默认）

/* ---- 读取 .dev.vars（如有），用真实 ADMIN_PASSWORD/SESSION_SECRET 模拟线上 ---- */
function loadDevVars() {
  try {
    const t = fs.readFileSync(path.join(ROOT, '.dev.vars'), 'utf8');
    for (const line of t.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || m[1] in process.env) continue;
      let v = m[2];
      // 剥引号 + 去内联注释（2026-10-01 审计）：此前整行原样塞进 env，
      // `SESSION_SECRET="xxx"` 会带着引号当密钥用、`X=yyy # 注释` 带着尾巴，全部静默失配。
      const q = /^"(.*)"\s*(?:#.*)?$/.exec(v) || /^'(.*)'\s*(?:#.*)?$/.exec(v);
      if (q) v = q[1]; // 引号整包：剥引号，行尾注释一并去掉
      else {
        const c = /\s+#/.exec(v); // 裸值：# 前有空白才算注释（# 本身是合法口令字符）
        if (c) v = v.slice(0, c.index);
      }
      process.env[m[1]] = v;
    }
  } catch {
    /* 没有 .dev.vars 也能跑（用环境变量） */
  }
}
loadDevVars();

if (!process.env.ADMIN_PASSWORD) {
  console.error('缺少 ADMIN_PASSWORD：设置环境变量或创建 .dev.vars（见 .dev.vars.example）');
  process.exit(1);
}

/* ---- 文件系统 store：key 即相对路径（router 已做白名单校验，这里再兜底防穿越） ---- */
const keyPath = (key) => {
  const p = path.join(DATA, ...key.split('/'));
  if (p !== DATA && !p.startsWith(DATA + path.sep)) throw new Error('key 越界: ' + key);
  return p;
};
const fsStore = {
  async getText(key) {
    try {
      return fs.readFileSync(keyPath(key), 'utf8');
    } catch {
      return null;
    }
  },
  async getBytes(key) {
    try {
      return new Uint8Array(fs.readFileSync(keyPath(key)));
    } catch {
      return null;
    }
  },
  /** 只取版本号不读正文（书架指纹用）：与 getTextWithEtag 同用内容 sha1（同语义），不 decode 全文。 */
  async headEtag(key) {
    let buf;
    try {
      buf = fs.readFileSync(keyPath(key));
    } catch {
      return null;
    }
    return createHash('sha1').update(buf).digest('hex');
  },
  async putText(key, str) {
    const p = keyPath(key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, str, 'utf8');
    fs.renameSync(tmp, p);
  },
  /** 读原文 + 版本号：etag 取内容 sha1 —— 与生产 R2（普通 put 的 etag = 内容 MD5）**同语义**：
   *  内容不变则 etag 不变。不能改成「自增版本号」：测试/脚本会直接改文件造数，那会让 etag 失真。 */
  async getTextWithEtag(key) {
    let buf;
    try {
      buf = fs.readFileSync(keyPath(key));
    } catch {
      return null;
    }
    return { text: buf.toString('utf8'), etag: createHash('sha1').update(buf).digest('hex') };
  },
  /** 条件写。三种语义（与 router.js 的 store 契约一致）：
   *   · etag 是字符串 → CAS：当前内容 etag 不等则不写、返回 null；
   *   · etag 为 null  → 「不存在才写」：文件已存在则返回 null；
   *   · etag 为 undefined → 无条件写。
   *  检查与写入之间**不得有 await**（dev-server 单进程、Node 单线程 → 这段同步代码不可被打断，
   *  等价于原子）；写入沿用 tmp+rename（崩溃不留半截文件）。 */
  async putTextIf(key, str, etag) {
    const p = keyPath(key);
    let cur = null;
    try {
      cur = createHash('sha1').update(fs.readFileSync(p)).digest('hex');
    } catch {
      cur = null;
    }
    if (etag === null && cur !== null) return null; // 不存在才写，但盘上已经有了
    if (typeof etag === 'string' && cur !== etag) return null; // CAS 版本不匹配
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, str, 'utf8');
    fs.renameSync(tmp, p);
    return { etag: createHash('sha1').update(Buffer.from(str, 'utf8')).digest('hex') };
  },
  async putBytes(key, bytes) {
    const p = keyPath(key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    fs.renameSync(tmp, p);
  },
  async openRead(key) {
    const p = keyPath(key);
    try {
      if (!fs.statSync(p).isFile()) return null;
    } catch {
      return null;
    }
    return Readable.toWeb(fs.createReadStream(p)); // Web ReadableStream，与生产 R2 body 同形
  },
  async delete(key) {
    try {
      fs.rmSync(keyPath(key), { force: true });
    } catch {
      /* ignore */
    }
  },
  /** 遍历对象清单（与生产 R2 list 同形）；walk 全树后按前缀过滤。
   *  分页语义与 worker.js 对齐（2026-10-01 审计）：按 R2 页大小（≤1000/页）切片，
   *  maxPages=0 不限；超出页数即置 truncated 并回传下一窗游标（Number 偏移量，opaque）。
   *  此前 dev 恒一页不分页，diag 分窗扫描的语义在本地永远走不到，上线才暴露分页 BUG。
   *  已知边界：walk 顺序是目录枚举序，非 R2 的字典序；单进程内两次调用间无并发写则
   *  游标切片稳定，与生产「游标窗口内一致性」语义在 dev 规模下等价。 */
  async list(prefix = '', maxPages = 0, startCursor = '') {
    const all = [];
    const walk = (dir, rel) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const relKey = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), relKey);
        else if (relKey.startsWith(prefix) && !relKey.endsWith('.tmp')) {
          // 跳过写入中断残留的 .tmp（putText 先写 tmp 再 rename，崩溃会留下）
          const st = fs.statSync(path.join(dir, e.name));
          all.push({ key: relKey, size: st.size });
        }
      }
    };
    walk(DATA, '');
    const PAGE = 1000; // 与生产 R2 list 单页上限一致
    let cursor = Number(startCursor) || 0;
    const out = [];
    let pages = 0;
    let truncated = false;
    do {
      if (maxPages > 0 && pages >= maxPages) {
        truncated = true;
        break;
      }
      out.push(...all.slice(cursor, cursor + PAGE));
      pages++;
      cursor = cursor + PAGE < all.length ? cursor + PAGE : 0; // 0 ≡ 生产语义的「已扫完」（返回 null）
    } while (cursor);
    return { objects: out, truncated, pages, cursor: cursor || null };
  },
};

/* ---- 静态服务 ---- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, url) {
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    return null; // 非法 % 序列
  }
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(PUBLIC, p);
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return new Response('Forbidden', { status: 403 });
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const ext = path.extname(file).toLowerCase();
    const body = fs.readFileSync(file);
    // ETag = 内容 sha1（与线上 Cloudflare 静态资源同语义：内容变则 etag 变）。
    // 为什么必须有：线上 CF 的静态资源带 ETag、支持 If-None-Match→304，而本地原先
    // 无条件 200 全量 —— 于是「SW install 的 cache 选项到底省了多少字节」这类结论
    // 在本地永远测不出来（请求数一样，只是每个都完整重下）。补上后本地与线上同判据。
    const etag = '"' + createHash('sha1').update(body).digest('hex') + '"';
    const base = { etag, 'cache-control': 'no-cache' };
    // R150 P3-23：If-None-Match 的三种合法形态都要认 —— `*`（任意当前表示）、弱校验
    // `W/"…"`（弱比较只比语义不比字节）、以及逗号分隔的列表。原先只做精确字符串相等：
    // 浏览器缓存 / SW 常发弱校验，本地就退化成「每次 200 全量」，与线上（CF 对 W/"…" 回 304）
    // 不同构 —— 于是「SW install 的缓存选项到底省了多少字节」这类结论在本地测不出来。
    const inm = req.headers.get('if-none-match');
    const stripWeak = (s) => s.trim().replace(/^W\//i, '');
    const inmMatch = !!inm && (inm.trim() === '*' || inm.split(',').some((s) => stripWeak(s) === stripWeak(etag)));
    if (inmMatch) {
      return new Response(null, { status: 304, headers: base });
    }
    return new Response(body, {
      status: 200,
      headers: { ...base, 'content-type': MIME[ext] || 'application/octet-stream' },
    });
  } catch {
    return null;
  }
}

/* ---- 启动 ---- */
if (!process.env.SESSION_SECRET) {
  console.warn('· 未设置 SESSION_SECRET：本地开发暂用 ADMIN_PASSWORD 作 Cookie 签名密钥（生产必须单独设，见 .dev.vars.example）');
}
fs.mkdirSync(DATA, { recursive: true });
// ⚠️ env 键集必须与 wrangler.toml [vars] 对齐（2026-10-06 审计 P2）：原先缺 BRUTE_LIMIT /
// BRUTE_LOCK_MS / BRUTE_LOCK_MAX_MS / TRASH_DAYS，本地恒走 router.js 里的硬编码兜底。
// 当前两处数值恰好相同（5 / 10min / 1h / 15 天），属**巧合对齐** —— 运维一旦调
// wrangler.toml，本地 dev 仍按旧值跑，防爆破与保留期测试结论失真且无任何提示。
// 这里显式从环境变量取（缺省交给 router 的兜底），本地要试不同值时直接设环境变量即可。
const env = {
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  SESSION_SECRET: process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD,
  // #144 P3：SESSION_DAYS 不再手写镜像 '30'（router.js 兜底改值时这里必然忘同步 → 本地
  // 与生产会话时长静默漂移）。缺省交给 router 兜底；本地要试不同值时设 SESSION_DAYS 环境变量。
  SESSION_DAYS: process.env.SESSION_DAYS,
  MAX_UPLOAD: String(MAX_UPLOAD_BYTES),
  MAX_CHAPTER: String(MAX_CHAPTER_BYTES),
  BRUTE_LIMIT: process.env.BRUTE_LIMIT,
  BRUTE_LOCK_MS: process.env.BRUTE_LOCK_MS,
  BRUTE_LOCK_MAX_MS: process.env.BRUTE_LOCK_MAX_MS,
  TRASH_DAYS: process.env.TRASH_DAYS,
  serveStatic,
};

const server = http.createServer((req, res) => {
  handleRequest(toWeb(req), env, fsStore)
    .then((r) => fromWeb(res, r))
    .catch((e) => {
      console.error('handler error:', e);
      res.writeHead(500).end('Internal Server Error');
    });
});

/* Node req/res <-> Web Request/Response 的最小适配 */
import { Readable } from 'node:stream';
function toWeb(req) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers.set(k, v);
    else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : reqBodyStream(req);
  return new Request(url.href, { method: req.method, headers, body, duplex: 'half' });
}
/**
 * Node IncomingMessage → Web ReadableStream（自管，不用 Readable.toWeb）。
 *
 * 为什么不用 Readable.toWeb(req)：它的 onData 是裸 enqueue，没有「已关闭」判断。
 * 消费者一旦提前取消（典型：未鉴权/参数非法的 POST 早退时 handler 调 dropBody() →
 * req.body.cancel()），controller 被关闭，而此后到达的分片仍会 enqueue 到已关闭的
 * controller，抛出未捕获的 ERR_INVALID_STATE("Controller is already closed")，
 * 直接把 dev-server 进程打死 —— 现场表现为「测试莫名 Failed to fetch」，
 * 把真正的 401/400 伪装成服务崩溃。
 * 这里自己接管：关闭后不再 enqueue，改为 resume() 排空丢弃，进程不受影响。
 */
function reqBodyStream(req) {
  let closed = false;
  return new ReadableStream({
    start(c) {
      req.on('data', (chunk) => {
        if (closed) return;
        try { c.enqueue(chunk); } catch { closed = true; req.resume(); return; }
        // 背压：队列满则暂停读取，消费者 pull 时再恢复（否则大文件会全量堆在内存里）
        if (c.desiredSize !== null && c.desiredSize <= 0) req.pause();
      });
      req.on('end', () => { if (closed) return; closed = true; try { c.close(); } catch {} });
      req.on('error', (e) => { if (closed) return; closed = true; try { c.error(e); } catch {} });
    },
    pull() { if (!closed) req.resume(); },
    cancel() { closed = true; req.resume(); },
  });
}

function fromWeb(res, r) {
  res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
  if (r.body) {
    Readable.fromWeb(r.body).pipe(res);
  } else {
    res.end();
  }
}

// 只绑回环（2026-10-01 审计）：此前听全网卡，局域网内任何机器都能直连这个带完整
// 管理能力的 dev 实例。Node fetch / 浏览器 / curl 对 localhost 会自动回退另一栈，
// 本地访问不受影响；smoke 默认 BASE 也已同步改为 127.0.0.1。
server.listen(PORT, '127.0.0.1', () => {
  console.log(`r2novel dev server: http://127.0.0.1:${PORT}   数据目录: ${DATA}`);
  console.log(`  浏览器打开上方地址，口令即 ADMIN_PASSWORD`);
});
