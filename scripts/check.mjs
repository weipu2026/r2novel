/* check.mjs — 跨平台门禁，`npm run check` 一次跑完六段：
 *   ① 语法门禁：node --check 递归遍历全仓库（跳过 node_modules / .git / .ui-tests / shots / .wrangler / data-*）
 *   ② 模块一致性：浏览器侧 public/**\/*.js + node 侧（src/、scripts/）反向导入白名单 ——
 *      node --check 只看语法，抓不到下面三类「运行时才炸」的缺陷，
 *      而且它们常常被 try/catch 吞成静默失败（页面零报错、功能静默失效），必须靠静态检查提前拦：
 *        a) 命名导入 / 再导出 的名字在目标模块里根本不存在（如 upload/rewash.js 漏 export）；
 *           副作用导入 `import './x.js'` 与 `export * from './y.js'` 无法校验名字，只校验**路径存在性**
 *        b) 全大写常量被引用却既没 import 也没声明（如 files.js 漏 import CHAPTER_MAX）。
 *           判据 = token 总长 ≥4，**或**该名字在 public/ 里确实被 export 过（覆盖 IC 这类短名常量）
 *        c) upload/ 里绕过 ctx.host() 直接调用宿主能力（app.js 顶层函数 / init 注入的那批）
 *      已知边界（有意不处理，改动前先想清楚）：`export { default as X } from` 会被 exp.names 判成
 *      未导出而误报（exportsOf 只记 hasDefault 布尔）；`host()['showName']` 括号式访问绕过规则 c。
 *   ③ 配置与常量一致性：CONST DUP（wrangler.toml [vars] 不得重复定义 shared-const 的默认值）
 *      + ENV PARSE（禁止 Number(env.X || D)——非数字串变 NaN 使上限静默失效）
 *   ④ 三端 store 原语一致性：生产 R2 / dev fs / 测试 memStore 的 async 方法集必须完全相同
 *   ⑤ SW SHELL 双向比对（service worker 预缓存清单 ↔ 实际 import 图）
 *   ⑥ WR RULES：wrangler.toml 的 run_worker_first 不许冗余（wrangler 会直接让 deploy 失败）、
 *      不许漏项（漏了请求直达 ASSETS 吃 404，鉴权门被绕过）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ══════════════ ① 语法门禁 ══════════════ */

const files = [];
function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    // .ui-tests 是 gitignored 的本地浏览器测试目录，一次性诊断脚本不参与语法门禁
    if (name === 'node_modules' || name === '.git' || name === '.ui-tests' || name === 'shots' || name === '.wrangler') continue;
    if (/^data(-|$)/.test(name)) continue; // 本地临时数据目录（data-dev / data-uireg / data-regX …）
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p);
    else if (p.endsWith('.js') || p.endsWith('.mjs')) files.push(p);
  }
}
walk(ROOT);
for (const f of files.sort()) {
  execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
}
console.log(`SYNTAX_OK · ${files.length} files`);

/* ══════════════ ② public 模块一致性 ══════════════ */

const PUBLIC = path.join(ROOT, 'public');
/** init() 注入给 upload/ 的宿主能力 —— 从 app.js 的 `uploadCaps()` 返回值里**自动抽取**，
 *  不再手写镜像（手写的那份在 app.js 改了注入名单后极易忘记同步）。识别 ES6 简写与 `k: v` 两种写法。 */
const HOST_CAPS = (() => {
  const p = path.join(PUBLIC, 'js', 'app.js');
  // #144 P3：文件缺失/括号配对失败都必须 fail loud —— 静默 return [] 会让「upload 域必须
  // 走 host()」的规则 c 整段空转、CI 照样全绿（与下方锚点缺失同罪）。
  if (!fs.existsSync(p)) {
    console.error('HOST CAPS 门禁失效：找不到 ' + p);
    process.exit(1);
  }
  const code = stripCode(fs.readFileSync(p, 'utf8')); // 函数声明会提升，可先用后定义
  // #149 代码分割：上传域改成按需加载后，宿主能力表改由 `uploadCaps()` 的返回值提供
  // （延迟到首次 openUpload 才注入）。锚点跟着搬，
  // 但 fail-loud 的纪律一点不变 —— 锚点找不到仍是硬失败，不静默空转。
  const i = code.indexOf('function uploadCaps()');
  if (i < 0) {
    // ⚠️ 锚点找不到**必须报错**（2026-10-06 审计 P2）：静默 return [] 会让规则 c（upload 域
    // 必须走 host()）整段空转、零告警 —— app.js 重构一次，这道门禁就永久失效而 CI 全绿。
    console.error('HOST CAPS 门禁失效：public/js/app.js 里找不到 uploadCaps() 定义，规则 c 已整体空转。'
      + '若 app.js 改了宿主能力表的承载方式，请同步更新本锚点。');
    process.exit(1);
  }
  const open = code.indexOf('{', i);
  let depth = 0, close = -1;
  for (let k = open; k < code.length; k++) {
    if (code[k] === '{') depth++;
    else if (code[k] === '}') { depth--; if (!depth) { close = k; break; } }
  }
  if (close < 0) {
    console.error('HOST CAPS 门禁失效：uploadCaps() 函数体花括号配对失败（app.js 可能被截断或语法损坏）。');
    process.exit(1);
  }
  const out = new Set();
  for (const m of code.slice(open + 1, close).matchAll(/(?:^|[,{\s])([A-Za-z_$][\w$]*)\s*(?=[:,}]|$)/g)) out.add(m[1]);
  return [...out];
})();

const publicFiles = [];
(function walkPublic(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walkPublic(p);
    else if (e.name.endsWith('.js')) publicFiles.push(path.resolve(p));
  }
})(PUBLIC);

/** public/ 下所有被 export 的全大写常量名 —— 规则 b 靠它覆盖「短名常量漏 import」（如 2 字符的 IC） */
const exportedCaps = (() => {
  const out = new Set();
  for (const f of publicFiles) {
    const s = fs.readFileSync(f, 'utf8');
    for (const m of s.matchAll(/^[ \t]*export\s+(?:const|let|var)\s+([A-Z][A-Z0-9_]*)/gm)) out.add(m[1]);
    for (const m of s.matchAll(/^[ \t]*export\s*\{([^}]*)\}/gm)) {
      for (const part of m[1].split(',')) {
        const t = part.trim(); if (!t) continue;
        const n = t.split(/\s+as\s+/).pop().trim();
        if (/^[A-Z][A-Z0-9_]*$/.test(n)) out.add(n);
      }
    }
  }
  return out;
})();

/** 去掉注释与字符串字面量（模板串保留 ${...} 内的表达式），避免把文案当成标识符 */
function stripCode(src) {
  let s = src.replace(/\/\*[\s\S]*?\*\//g, ' ');
  s = s.replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1 ');
  s = s.replace(/`(?:[^`\\]|\\.)*`/g, (m) => {
    const exprs = [...m.matchAll(/\$\{([\s\S]*?)\}/g)].map((x) => x[1]).join('; ');
    return ' ' + exprs + ' ';
  });
  s = s.replace(/'(?:[^'\\\n]|\\.)*'/g, ' ');
  s = s.replace(/"(?:[^"\\\n]|\\.)*"/g, ' ');
  return s;
}

function exportsOf(src) {
  const names = new Set();
  let hasDefault = false;
  for (const m of src.matchAll(/^[ \t]*export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^[ \t]*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^[ \t]*export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const t = part.trim(); if (!t) continue;
      const n = t.split(/\s+as\s+/).pop().trim();
      if (n) names.add(n);
    }
  }
  for (const m of src.matchAll(/^[ \t]*export\s+default\b/gm)) hasDefault = true;
  const starReexport = /^[ \t]*export\s*\*\s*from/m.test(src);
  return { names, hasDefault, starReexport };
}

const cache = new Map();
function getExports(abs) {
  if (!cache.has(abs)) cache.set(abs, fs.existsSync(abs) ? exportsOf(fs.readFileSync(abs, 'utf8')) : null);
  return cache.get(abs);
}

/** app.js 顶层「函数」名（函数声明 + 箭头函数常量）：这些是上传域只能经 host() 访问的宿主能力 */
const appTopFns = (() => {
  const p = path.join(PUBLIC, 'js', 'app.js');
  if (!fs.existsSync(p)) {
    console.error('appTopFns 门禁失效：找不到 ' + p);
    process.exit(1);
  }
  const code = stripCode(fs.readFileSync(p, 'utf8'));
  const out = new Set();
  for (const m of code.matchAll(/(?:^|\n)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) out.add(m[1]);
  for (const m of code.matchAll(/(?:^|\n)(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) out.add(m[1]);
  return [...out];
})();

let problems = 0;
const say = (tag, msg) => { console.log(`${tag.padEnd(14)} ${msg}`); problems++; };

for (const f of publicFiles) {
  const raw = fs.readFileSync(f, 'utf8');
  const rel = path.relative(PUBLIC, f);
  const code = stripCode(raw);

  // ---- 收集本模块的导入绑定 ----
  const imported = new Set();
  const reImport = /^[ \t]*import\s+([^;]*?)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of raw.matchAll(reImport)) {
    const clause = m[1].trim();
    const spec = m[2];
    const braced = clause.match(/\{([^}]*)\}/);
    if (braced) for (const part of braced[1].split(',')) {
      const t = part.trim(); if (!t) continue;
      imported.add(t.split(/\s+as\s+/).pop().trim());
    }
    const side = clause.replace(/\{[^}]*\}/, '').replace(/^\*/, '').trim();
    if (side) {
      const nm = side.split(/\s+as\s+/).pop().replace(/[,\s]/g, '');
      if (nm) imported.add(nm);
    }
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(f), spec);
      const exp = getExports(target);
      if (!exp) say('MISSING FILE', `${rel} -> ${spec}`);
      else if (!exp.starReexport) {
        if (/^[A-Za-z_$][\w$]*\s*(?:,|$)/.test(clause) && !exp.hasDefault) say('NO DEFAULT', `${rel} -> ${spec}`);
        if (braced) for (const part of braced[1].split(',')) {
          const t = part.trim(); if (!t) continue;
          const name = t.split(/\s+as\s+/)[0].trim();
          if (!exp.names.has(name)) say('NO EXPORT', `${rel} 引入 { ${name} } 但 ${path.relative(PUBLIC, target)} 未导出`);
        }
      }
    }
  }
  // 副作用导入（无绑定）与 `export * from`：名字无从校验，但**路径存在性必须校验**——
  // 路径写错时整张模块图在运行时才炸，node --check 完全看不到
  for (const m of raw.matchAll(/^[ \t]*import\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue;
    if (!getExports(path.resolve(path.dirname(f), spec))) say('MISSING FILE', `${rel} -> ${spec}（副作用导入）`);
  }
  for (const m of raw.matchAll(/^[ \t]*export\s*\*\s*from\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1];
    if (!spec.startsWith('.')) continue;
    if (!getExports(path.resolve(path.dirname(f), spec))) say('MISSING FILE', `${rel} -> ${spec}（export * 再导出）`);
  }
  // 再导出链
  for (const m of raw.matchAll(/^[ \t]*export\s*\{([^}]*)\}\s*from\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    const target = path.resolve(path.dirname(f), spec);
    const exp = getExports(target);
    if (!exp) { say('MISSING FILE', `${rel} -> ${spec}`); continue; }
    if (exp.starReexport) continue;
    for (const part of m[1].split(',')) {
      const t = part.trim(); if (!t) continue;
      const [orig, alias] = t.split(/\s+as\s+/).map((x) => x.trim());
      if (!exp.names.has(orig)) say('NO RE-EXPORT', `${rel} 再导出 { ${orig}${alias ? ' as ' + alias : ''} } 但 ${path.relative(PUBLIC, target)} 未导出`);
      imported.add(alias || orig);
    }
  }
  // 本模块任何位置声明的标识符（含函数内、含 `const A = 1, B = 2` 多声明符）
  const declared = new Set();
  for (const m of code.matchAll(/(?:^|[^\w$.])(?:const|let|var)\s+([^;]{0,400})/g)) {
    let depth = 0, cur = '';
    const parts = [];
    for (const ch of m[1]) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    for (const p of parts) {
      const id = p.trim().match(/^\{?\s*([A-Za-z_$][\w$]*)/);
      if (id) declared.add(id[1]);
    }
  }
  for (const m of code.matchAll(/(?:^|[^\w$.])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of code.matchAll(/(?:^|[^\w$.])class\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
  for (const m of code.matchAll(/(?:^|[^\w$.])import\s*\{([^}]*)\}/g)) for (const p of m[1].split(',')) { const t = p.trim(); if (t) declared.add(t.split(/\s+as\s+/).pop().trim()); }

  // ---- a/b) 全大写常量被引用却既没导入也没声明（排除成员访问 a.B 与 JS 内建全局）----
  // 判据 = token 总长 ≥4 **或** 该名字在 public/ 里确实被 export 过。后者让 IC 这类短名常量漏 import
  // 也能被抓到，同时不会把 GET / ID / OK 之类「不是常量」的大写词误报成未定义。
  const GLOBAL_OK = new Set(['JSON', 'URLSearchParams', 'NaN', 'Infinity']);
  const usedCaps = new Set([...code.matchAll(/(?<![\w$.])([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1]));
  for (const n of usedCaps) {
    if (imported.has(n) || declared.has(n) || GLOBAL_OK.has(n)) continue;
    if (n.length >= 4 || exportedCaps.has(n)) say('UNDEF CONST', `${rel} 引用 ${n} 但既未 import 也未声明（运行时 ReferenceError）`);
  }

  // ---- c) upload/ 里调用宿主能力必须走 host().NAME( ----
  if (rel.includes(`upload${path.sep}`)) {
    for (const cap of HOST_CAPS) {
      const re = new RegExp(`(?<![\\w$.])${cap}\\s*\\(`, 'g');
      if (re.test(code)) say('HOST CALL', `${rel} 直接调用 ${cap}( )，应改成 host().${cap}( )`);
    }
    for (const n of appTopFns) {
      if (imported.has(n) || declared.has(n)) continue;
      const re = new RegExp(`(?<![\\w$.])${n}\\s*\\(`, 'g');
      if (re.test(code)) say('HOST CALL', `${rel} 直接调用 app.js 的 ${n}( )，应改成 host().${n}( )`);
    }
  }
}

// ---- d) node 侧（src/、scripts/）反向导入 public/ 必须落在白名单共享模块上 ----
  // shared-const.js / shared-text.js 是刻意做成「三端同构」的共享模块；public/js 其余模块
  // 是浏览器专属（顶层摸 document/window、语义按浏览器写）。node 侧一旦图省事 import 了
  // 浏览器模块，本地 dev 可能能跑（Node 容忍度高），部署到 Workers 才炸，且常被
  // try/catch 吞成静默失败。白名单有新增共享模块时必须显式改这里。
  {
    const SHARED_OK = new Set(['shared-const.js', 'shared-text.js']);
    const noCmt = (s) => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1 '); // 只去注释、保字符串（import 说明符会被 stripCode 吃掉）
    const nodeSide = files.filter((f) => {
      const rel = path.relative(ROOT, f);
      return rel.startsWith('src' + path.sep) || rel.startsWith('scripts' + path.sep);
    });
    let cross = 0;
    for (const f of nodeSide) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      const nc = noCmt(fs.readFileSync(f, 'utf8'));
      const specs = [
        ...[...nc.matchAll(/(?:^|[^\w$.])(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
        ...[...nc.matchAll(/(?:^|[^\w$.])import\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
      ];
      for (const spec of specs) {
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(f), spec);
        const relT = path.relative(PUBLIC, target).split(path.sep).join('/');
        if (relT.startsWith('..') || path.isAbsolute(relT)) continue; // 目标不在 public/ 下
        if (!SHARED_OK.has(relT.split('/').pop())) {
          say('CROSS LAYER', `${rel} 反向导入浏览器模块 public/${relT}（node 侧只允许 import 白名单共享模块）`);
          cross++;
          continue;
        }
        // #144 P3：白名单共享模块的**命名导入**也要校验名字存在性 —— node --check 只查语法，
        // src/ 里 import { X } from shared-const.js 的 X 写错（或目标模块改名/漏导出）会一路
        // 拖到 Workers 部署才炸（本地 node --check 与 CROSS_LAYER 全绿）。与 public 侧 ②
        // 的 getExports 同一判据。
        const exp = getExports(target);
        if (!exp || exp.starReexport) continue;
        const esc = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const imRe = new RegExp(`(?:import|export)\\s*\\{([^}]*)\\}\\s*from\\s*['"]${esc}['"]`, 'g');
        for (const m of nc.matchAll(imRe)) {
          for (const part of m[1].split(',')) {
            const t = part.trim();
            if (!t) continue;
            const n = t.split(/\s+as\s+/)[0].trim();
            if (n && n !== 'default' && !exp.names.has(n)) {
              say('CROSS LAYER', `${rel} 从 public/${relT} 导入了不存在的名字「${n}」`);
              cross++;
            }
          }
        }
      }
    }
    if (!cross && nodeSide.length) console.log(`CROSS_LAYER_OK · node 侧 ${nodeSide.length} 文件反向导入全部落在白名单`);
}

if (problems) {
  console.log(`\nMODULE_FAIL · scanned=${publicFiles.length} problems=${problems}`);
  process.exit(1);
}
console.log(`MODULE_OK · ${publicFiles.length} files`);

/* ══════════════ ③ 配置与常量一致性 ══════════════
 * 两条「手写镜像必漂移」的守卫：
 *   CONST DUP：shared-const.js 已提供默认值的 env 键，不得再出现在 wrangler.toml [vars]。
 *             副本的症状是「本地改了、线上没改」——改 shared-const 后测试/前端按新值走、
 *             生产仍读 wrangler.toml 旧值（线上莫名 413）。默认值单点 + `env.X || DEFAULT` 回落。
 *   ENV PARSE：禁止 `Number(env.X || DEFAULT)` —— `||` 只挡空字符串，挡不住非数字串
 *             （`Number('2MB')` = NaN，`len > NaN` 恒 false → 上限静默消失且不报任何错）。
 *             正确写法 `Number(env.X) || DEFAULT`（空串与非数字串都回落）。
 */
{
  // 判据前去掉注释与字符串字面量 —— 本段自己的说明文案里就写着这个反例模式，不去掉必然自报。
  // 替换保持字符数（非换行字符→空格），所以报错行号仍然准确。
  const stripLits = (src) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:\\])\/\/[^\n]*/gm, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
      .replace(/`(?:[^`\\]|\\.)*`/g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/'(?:[^'\\\n]|\\.)*'/g, (m) => ' '.repeat(m.length))
      .replace(/"(?:[^"\\\n]|\\.)*"/g, (m) => ' '.repeat(m.length));
  const scSrc = fs.readFileSync(path.join(PUBLIC, 'js', 'shared-const.js'), 'utf8');
  const mk = scSrc.match(/ENV_DEFAULT_KEYS\s*=\s*\[([^\]]*)\]/);
  const owned = mk ? [...mk[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]) : [];
  if (!owned.length) say('CONST DUP', 'shared-const.js 里找不到 ENV_DEFAULT_KEYS（门禁失去依据，勿删该导出）');
  const varsBlock = (fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8').match(/\[vars\]([\s\S]*?)(?=\n\[|$)/) || [, ''])[1];
  for (const k of owned) {
    if (new RegExp(`^[ \t]*${k}[ \t]*=`, 'm').test(varsBlock)) {
      say('CONST DUP', `wrangler.toml [vars] 重复定义 ${k}：默认值只在 shared-const.js 一处，副本会让生产与本地静默漂移`);
    }
  }
  // 第二类「代码兜底键」（2026-12-03 审计）：默认值不在 shared-const.js，而在 src 代码的
  // `Number(env.X) || <默认>` 里（auth.js 的 SESSION_DAYS、brute.js 的三个 BRUTE_*）。
  // 它们同样不允许在 wrangler.toml 写副本 —— 改代码兜底忘改 toml（或反之）就是线上/本地
  // 静默漂移，而旧门禁只认 ENV_DEFAULT_KEYS，盖不到这几个键。要改就改代码兜底并发版
  //（别用 dashboard 覆盖：wrangler deploy 会按配置同步 vars，未声明的 dashboard 变量每次部署即被删）。
  const CODE_FALLBACK_KEYS = ['SESSION_DAYS', 'BRUTE_LIMIT', 'BRUTE_LOCK_MS', 'BRUTE_LOCK_MAX_MS'];
  for (const k of CODE_FALLBACK_KEYS) {
    if (new RegExp(`^[ \t]*${k}[ \t]*=`, 'm').test(varsBlock)) {
      say('CONST DUP', `wrangler.toml [vars] 重复定义 ${k}：默认值在 src 代码兜底，副本会让生产与本地静默漂移`);
    }
  }
  for (const f of files) {
    const src = stripLits(fs.readFileSync(f, 'utf8'));
    // 复查 P2-4：旧模式只认「Number( 紧跟 env.」一种形态，漏掉 process.env 前缀（dev-server 的
    // PORT 就是一处漏网实例）、parseInt/parseFloat、`??` 兜底、`env?.X` 与 `env['X']` 取值。
    // 判据核心不变：**env 取值表达式与 || / ?? 之间不允许有 `)`**（Number(env.X) || D 是正确写法）。
    // 已知边界（有意不处理）：解构后再 Number(MAX || D) 静态不可判，靠 review。
    for (const mm of src.matchAll(/(?<![A-Za-z_$.\]])(?:Number|parseInt|parseFloat)\(\s*(?:process\.)?\s*env\s*(?:(?:\?\.\s*|\.\s*)[A-Za-z_$][\w$]*\s*|\[[^\]\n]*\]\s*)(?:\|\||\?\?)/g)) {
      const ln = src.slice(0, mm.index).split('\n').length;
      say('ENV PARSE', `${path.relative(ROOT, f).split(path.sep).join('/')}:${ln} 用了 Number(env.X ${mm[1]} D)：非数字串会变 NaN 使上限静默失效 → 改成 Number(env.X) || D`);
    }
  }
}

/* ══════════════ ④ 三端 store 原语一致性 ══════════════
 * 同一份 store 契约有三个实现：生产 R2（src/worker.js）/ 本地 dev（scripts/dev-server.mjs）/
 * 测试内存（test/_harness.mjs）。任一端漏实现一个原语，症状都是**静默的**：测试失真
 * （memStore 漏 CAS 原语 → CAS 路径零覆盖，实测那是"6 个用例齐挂"才反向发现的）。
 * 做法：静态抽出三端 store 对象内的 async 方法名，要求三端集合完全一致。
 */
{
  const mark = problems;
  const targets = [
    ['生产 R2', path.join(ROOT, 'src', 'worker.js'), /function\s+r2Store\s*\(/],
    ['dev fs', path.join(ROOT, 'scripts', 'dev-server.mjs'), /const\s+fsStore\s*=\s*\{/],
    ['测试 mem', path.join(ROOT, 'test', '_harness.mjs'), /function\s+memStore\s*\(/],
  ];
  const sets = [];
  for (const [label, p, anchor] of targets) {
    const src = fs.readFileSync(p, 'utf8');
    const i = src.search(anchor);
    if (i < 0) { say('STORE API', `${label}：找不到 store 定义锚点（${path.relative(ROOT, p)}）`); continue; }
    const open = src.indexOf('{', i);
    let depth = 0, close = -1;
    for (let k = open; k < src.length; k++) {
      if (src[k] === '{') depth++;
      else if (src[k] === '}') { depth--; if (!depth) { close = k; break; } }
    }
    const block = close < 0 ? src.slice(open) : src.slice(open, close + 1);
    // 除了方法名，还要比**形参个数**（2026-12-03 审计）：旧门禁只抽 async 方法名，于是
    // test/_harness.mjs 的 list(prefix = '') 少 maxPages/startCursor 两参、恒 truncated:false，
    // 照样判 STORE_API_OK —— 依赖分页的 API 行为在测试里永远跑不到真实语义。
    // 形参名三端可以不同（生产 maxPages / 桩 maxPages），但个数必须一致。
    const arity = (params) => {
      const p = params.trim();
      if (!p) return 0;
      let depth = 0, n = 1;
      for (const ch of p) {
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth--;
        else if (ch === ',' && depth === 0) n++;
      }
      return n;
    };
    sets.push({
      label,
      names: new Map([...block.matchAll(/^[ \t]*async\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/gm)].map((m) => [m[1], arity(m[2])])),
    });
  }
  if (sets.length === targets.length) {
    const base = sets[0];
    for (const s of sets.slice(1)) {
      for (const [n, a] of base.names) {
        if (!s.names.has(n)) { say('STORE API', `${s.label} 缺原语 ${n}（${base.label} 有）`); continue; }
        const b = s.names.get(n);
        if (b !== a) say('STORE API', `${s.label} 的 ${n} 形参 ${b} 个 ≠ ${base.label} 的 ${a} 个（签名漂移，测试桩跑不到真实语义）`);
      }
      for (const [n] of s.names) if (!base.names.has(n)) say('STORE API', `${base.label} 缺原语 ${n}（${s.label} 有）`);
    }
    if (problems === mark) console.log(`STORE_API_OK · 三端同构 · ${base.names.size} 原语（${[...base.names.keys()].join(' ')}）`);
  }
}

/* ══════════════ ⑤ SW SHELL 清单一致性 ══════════════
 * SHELL 是离线壳的预缓存清单，历来靠手写维护——「新增模块忘了加进 SHELL」与
 * 「漏搬常量」同族（手写镜像必漂移），且离线用户只会表现为断网后打不开，平时毫无症状。
 * 这里不做手写镜像，而是**双向比对**：
 *   期望集合 = public/ 下全部可预缓存静态资源（js / css / manifest / icons / index.html；
 *             排除 _headers —— CF 配置文件非页面资源；排除 sw.js —— SW 不预缓存自身；
 *             排除 robots.txt —— 只给爬虫看，页面运行时用不到）。
 *   SW_MISSING：期望集合里有、SHELL 与 LAZY 都没有 → 离线壳缺文件（新模块上线离线不可用）
 *   SW_UNKNOWN：SHELL/LAZY 里有、public/ 没有 → 清单指向已删除/改名文件（404 白缓存）
 * index.html 特例：'/' 与 '/index.html' 都算覆盖（现清单两者并存，不必二选一）。
 *
 * #149 代码分割后新增两条判据（防止"懒加载清单"被滥用）：
 *   SW OVERLAP：同一文件既在 SHELL 又 在 LAZY（装两份、白占空间，还掩盖真实首屏依赖）
 *   SW LAZY   ：LAZY 里的模块出现在**静态** import 图里 —— 它其实是首屏依赖，
 *               标成懒加载只是把门禁骗过去，实际首屏照样下载（等于优化没做还背锅）
 */

/** 只删注释、保留字符串字面量（stripCode 会把字符串一起删，import 路径就没了） */
function stripCommentsOnly(src) {
  let s = src.replace(/\/\*[\s\S]*?\*\//g, ' ');
  s = s.replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1 ');
  return s;
}

/** 从 public/js/main.js 出发的**静态** import 图，返回 '/js/x.js' 形式的集合。
 *  判据的由来：代码分割对不对没法靠"文件里有没有 import( 字样"判断，唯一可靠的问法是
 *  "这个模块能不能被首屏静态拉到"。动态 import() 不进这张图，静态 import / re-export 才进。 */
function staticReach() {
  const seen = new Set();
  const stack = ['/js/main.js'];
  while (stack.length) {
    const url = stack.pop();
    if (seen.has(url)) continue;
    seen.add(url);
    const abs = path.join(PUBLIC, url.slice(1));
    if (!fs.existsSync(abs)) continue;
    const code = stripCommentsOnly(fs.readFileSync(abs, 'utf8'));
    // R150 P2-13：原分支只认 `export * from`，漏了 `export { x } from` —— dom.js 的 normTitle
    // 正是这么从 shared-text 转出的。漏掉它不只是"少一条断言"：shared-text 被挪进 LAZY 时
    // 下面那条 reach ∩ LAZY 门禁**不会响**，首屏离线缺文件，而门禁全绿。
    const re = /(?:^|\n)[ \t]*(?:import\s*(?:[^;\n]*?\sfrom\s*)?|export\s*(?:\*\s*|\{[^}]*\}\s*)from\s*)['"]([^'"]+)['"]/g;
    for (const m of code.matchAll(re)) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue; // 本项目没有裸包名依赖
      stack.push(path.posix.normalize(path.posix.join(path.posix.dirname(url), spec)));
    }
  }
  return seen;
}

{
  const swPath = path.join(PUBLIC, 'sw.js');
  const swSrc = fs.readFileSync(swPath, 'utf8');
  const m = swSrc.match(/const\s+SHELL\s*=\s*\[([\s\S]*?)\]/);
  if (!m) {
    say('SW SHELL', 'sw.js 里找不到 SHELL 数组定义');
  } else {
    const shell = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    const shellSet = new Set(shell);
    if (shellSet.size !== shell.length) say('SW SHELL', `SHELL 存在重复条目：${shell.filter((v, i) => shell.indexOf(v) !== i).join(' ')}`);

    // 按需加载清单（#149）：首屏不下载，第一次用到时由 fetch handler 的 SWR 自动入缓存
    const mLazy = swSrc.match(/const\s+LAZY\s*=\s*\[([\s\S]*?)\]/);
    if (!mLazy) say('SW LAZY', 'sw.js 里找不到 LAZY 数组定义（代码分割后必须显式声明懒加载清单）');
    const lazy = mLazy ? [...mLazy[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]) : [];
    const lazySet = new Set(lazy);
    if (lazySet.size !== lazy.length) say('SW LAZY', `LAZY 存在重复条目：${lazy.filter((v, i) => lazy.indexOf(v) !== i).join(' ')}`);
    for (const s of shellSet) if (lazySet.has(s)) say('SW OVERLAP', `${s} 同时在 SHELL 与 LAZY 里（只能二选一）`);

    // 期望集合：public/ 下静态资源（排除 _headers / sw.js / robots.txt）
    const assets = [];
    (function walkAssets(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkAssets(p);
        else {
          const rel = '/' + path.relative(PUBLIC, p).split(path.sep).join('/');
          // ⚠️ 期望集用**排除法**而非扩展名白名单（2026-10-06 审计 P2）：白名单只认
          // js/css/webmanifest/png/svg/woff2? + index.html，于是新增 public/img/x.webp
          // 之类资源时 ① 不会被报 SW MISSING（离线壳缺文件，静默漏绿），
          // ② 写进 SHELL 反而报 SW UNKNOWN 假阳性（作者会误删正确的清单条目）。
          // 非页面资源都排除：_headers 是平台配置、sw.js 不预缓存自身、
          // robots.txt 只给爬虫看（页面运行时不需要它，缓存它反而让 SW 清单混入非页面项）。
          if (rel === '/_headers' || rel === '/sw.js' || rel === '/robots.txt') continue;
          assets.push(rel);
        }
      }
    })(PUBLIC);

    const covered = (asset) =>
      asset === '/index.html' ? shellSet.has('/') || shellSet.has('/index.html') : shellSet.has(asset);
    for (const a of assets) {
      if (!covered(a) && !lazySet.has(a)) say('SW MISSING', `静态资源 ${a} 既不在 SHELL 也不在 LAZY（首屏漏文件 / 离线不可用）`);
    }

    const expected = new Set(assets);
    for (const s of shellSet) {
      if (s === '/' || s === '/index.html') continue; // index.html 的两种写法都合法
      if (!expected.has(s)) say('SW UNKNOWN', `SHELL 条目 ${s} 在 public/ 下不存在（404 白缓存，多为改名/删除后忘清）`);
    }
    for (const s of lazySet) {
      if (!expected.has(s)) say('SW UNKNOWN', `LAZY 条目 ${s} 在 public/ 下不存在（404 白缓存）`);
    }

    const reach = staticReach();
    for (const s of lazySet) {
      if (reach.has(s)) say('SW LAZY', `${s} 出现在静态 import 图里（它其实是首屏依赖，不该标成懒加载）`);
    }
    // 同一条不变式的另一侧（R150 P2-13）：静态可达 ⇔ 必须预缓存。LAZY 只在「用过一次」之后
    // 才有缓存，把首屏依赖错标成懒加载 = 首访断网少一块。原先只有方向一，反向全靠人工把关。
    for (const s of reach) {
      if (!shellSet.has(s)) say('SW SHELL', `首屏静态可达的 ${s} 不在 SHELL（离线首访缺文件）`);
    }
  }
}

/* ══════════════ ⑥ run_worker_first 路由规则 ══════════════
 * wrangler 对 run_worker_first 有两条只在 `deploy` 时才检查的硬规则，本地单测与其它门禁都碰不到：
 *   a) 冗余即报错：`"/opds/*"` 存在时再写 `"/opds/"`，deploy 直接
 *      `✘ [ERROR] Invalid routes in run_worker_first: '/opds/' is redundant`（2026-12-10 实际踩到，
 *      CI 48508427104 红在「部署 Worker」这一步，而 746 项单测 + 五门禁全绿）。
 *   b) 漏项不报错但功能坏：路径不在清单里 → 请求直达 ASSETS 吃 404，Worker 鉴权门根本不经过，
 *      阅读器看到的是「资源不存在」而不是「鉴权失败」，排查方向完全被带偏。
 * 所以这里把「必须覆盖的路径」写成清单，两头都卡住。
 */
{
  const WR = path.join(ROOT, 'wrangler.toml');
  const toml = fs.existsSync(WR) ? fs.readFileSync(WR, 'utf8') : '';
  const before = problems;
  const m = /^[ \t]*run_worker_first\s*=\s*\[([^\]]*)\]/m.exec(toml);
  if (!m) {
    say('WR_RULES', 'wrangler.toml 里找不到 run_worker_first（ASSETS 会绕过 Worker 鉴权门）');
  } else {
    const rules = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
    // 去重（同一路径写两次也是 wrangler 报错的形态之一）
    const dup = rules.filter((v, i) => rules.indexOf(v) !== i);
    if (dup.length) say('WR_RULES', `run_worker_first 存在重复条目：${[...new Set(dup)].join(' ')}`);
    // 冗余：通配规则 `X/*` 已经覆盖 `X/` 及其下所有路径
    for (const a of rules) {
      if (!a.endsWith('/*')) continue;
      const prefix = a.slice(0, -1); // '/opds/'
      for (const b of rules) {
        if (b === a) continue;
        if (b === prefix || b.startsWith(prefix)) {
          say('WR_RULES', `${b} 被 ${a} 完全覆盖 → wrangler deploy 会报 Invalid routes in run_worker_first`);
        }
      }
    }
    // 漏项：这几条路由由 Worker 提供，必须进清单（顺序与含义见 wrangler.toml 注释）
    for (const need of ['/api/*', '/opds', '/opds/*', '/export/*', '/cover/*']) {
      if (!rules.includes(need)) say('WR_RULES', `缺少 ${need}（请求会直达 ASSETS 吃 404，而不是走 Worker 鉴权）`);
    }
    if (problems === before) console.log(`WR_RULES_OK · ${rules.length} 条（${rules.join(' ')}）`);
  }
}

if (problems) {
  console.log(`\nCHECK_FAIL · total problems=${problems}`);
  process.exit(1);
}
console.log('SHELL_OK · 清单与 public/ 静态资源一致');
