#!/usr/bin/env node
// 화면용 API 사용법 안내 생성기
// app/api 아래 route.ts 를 읽어 lib/generated/api-catalog.json 을 만든다.
// 화면 지도(screens)도 함께 만든다: 화면을 고르는 파일에서 화면 이름 → 컴포넌트를 읽고,
// 그 컴포넌트에서 import 를 따라가며 쓰는 "/api/..." 를 모아 이 앱의 API 목록과 맞춘다.
// 순수 Node 만 쓰며, 어떤 경우에도 결과 파일을 쓰고 종료 코드 0 으로 끝난다.
// 이 파일은 여러 앱이 똑같이 쓴다(앱마다 고치지 않는다).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const API_DIR = path.join(ROOT, "app", "api");
const OUT_FILE = path.join(ROOT, "lib", "generated", "api-catalog.json");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const EXCLUDE_PREFIXES = ["/api/auth", "/api/internal", "/api/api-catalog"];
const MAX_SOURCE_LINES = 200;
const MAX_ERRORS = 15;
const SUMMARY_LINES = 3;
const OMITTED_MARK = "…(생략)";
const ADMIN_CALL_RE =
  /\b(isAdmin\w*|requireAdmin\w*|requirePersonalInfo\w*|requireCeo\w*|isCeo\w*)\s*\(/;
const EXPORT_START_RE = /^export\s+(?:async\s+)?(?:function\s+(\w+)\s*\(|const\s+(\w+)\s*[:=])/;

/** 디렉터리를 돌며 route.ts 경로 목록을 만든다. 읽기 실패한 폴더는 건너뛴다. */
function findRouteFiles(dir) {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.warn(`[api-catalog] 폴더를 읽지 못해 건너뜀: ${dir} (${err.message})`);
    return found;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findRouteFiles(full));
    else if (entry.name === "route.ts") found.push(full);
  }
  return found;
}

/** 파일 경로를 /api/... 경로로 바꾼다. 라우트 그룹 (이름) 은 빼고 [id] 는 그대로 둔다. */
function toApiPath(file) {
  const rel = path.relative(path.join(ROOT, "app"), path.dirname(file));
  const parts = rel.split(path.sep).filter((p) => p && !/^\(.*\)$/.test(p));
  return "/" + parts.join("/");
}

/** 제외 대상 경로인지 확인한다. */
function isExcluded(apiPath) {
  return EXCLUDE_PREFIXES.some((p) => apiPath === p || apiPath.startsWith(p + "/"));
}

/** 주석 줄에서 표시 문자(//, /*, *, *\/)를 걷어 낸다. */
function stripCommentMarks(line) {
  return line
    .replace(/^\s*\/\*\*?/, "")
    .replace(/\*\/\s*$/, "")
    .replace(/^\s*\/\/\s?/, "")
    .replace(/^\s*\*\s?/, "")
    .trim();
}

/** idx 줄 바로 위에 붙은 주석 덩어리를 위에서부터 순서대로 돌려준다. */
function commentAbove(lines, idx) {
  const block = [];
  let i = idx - 1;
  while (i >= 0 && /^\s*(\/\/|\/\*|\*)/.test(lines[i])) {
    block.unshift(lines[i]);
    i -= 1;
  }
  return block.map(stripCommentMarks).filter(Boolean);
}

/** 머리 주석을 찾을 때 건너뛰는 줄인지(빈 줄·지시문·import 구간). */
function isPreambleLine(line, state) {
  const t = line.trim();
  if (state.inImport) {
    if (/\bfrom\s+["']/.test(t) || t.endsWith(";")) state.inImport = false;
    return true;
  }
  if (t === "" || /^["']use \w+["'];?$/.test(t)) return true;
  if (/^import\b/.test(t)) {
    state.inImport = !/\bfrom\s+["']|^import\s+["']/.test(t) && !t.endsWith(";");
    return true;
  }
  return false;
}

/**
 * 파일 머리 주석: 파일 맨 앞(import 구간 포함)에서 처음 나오는 주석 덩어리.
 * import 뒤의 주석이 바로 아래 선언(const 등)에 붙어 있으면 그 선언의 주석이므로 뺀다.
 */
function fileHeaderComment(lines) {
  const block = [];
  const state = { inImport: false, seenImport: false };
  let nextLine = "";
  for (const line of lines) {
    if (/^\s*(\/\/|\/\*|\*)/.test(line) && !state.inImport) block.push(line);
    else if (block.length > 0) {
      nextLine = line;
      break;
    } else if (!isPreambleLine(line, state)) break;
    else if (/^\s*import\b/.test(line)) state.seenImport = true;
  }
  const attached = state.seenImport && nextLine.trim() !== "" && !/^export\s/.test(nextLine);
  return attached ? [] : block.map(stripCommentMarks).filter(Boolean);
}

/** 파일을 export 구간으로 나눈다. 구간 = export 줄부터 다음 export 직전(또는 끝)까지. */
function splitExports(lines) {
  const starts = [];
  lines.forEach((line, i) => {
    const m = line.match(EXPORT_START_RE);
    starts.push(m ? { idx: i, name: m[1] || m[2] } : null);
  });
  const marks = starts.filter(Boolean);
  return marks.map((s, k) => ({
    name: s.name,
    start: s.idx,
    end: k + 1 < marks.length ? marks[k + 1].idx : lines.length,
  }));
}

/** 구조분해 { a, b = 1, c: d, ...rest } 에서 최상위 키 이름만 뽑는다(전개 제외). */
function destructuredKeys(inner) {
  const keys = [];
  let depth = 0;
  let token = "";
  for (const ch of inner + ",") {
    if ("{[(".includes(ch)) depth += 1;
    if ("}])".includes(ch)) depth -= 1;
    if (ch === "," && depth === 0) {
      const name = token.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (name && !token.trim().startsWith("...")) keys.push(name[1]);
      token = "";
    } else token += ch;
  }
  return keys;
}

/** 정규식에 맞는 첫 번째 묶음 값을 모두 모은다. */
function collect(re, text) {
  const out = [];
  for (const m of text.matchAll(re)) out.push(m[1]);
  return out;
}

/** 변수 이름을 정규식에 안전하게 넣는다. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 메서드 코드에서 쿼리 이름을 뽑는다(searchParams.get("x") 와 그 별칭). */
function extractQuery(src) {
  const names = collect(/searchParams\.get\(\s*["'`]([^"'`]+)["'`]/g, src);
  const aliases = collect(/(?:const|let)\s+(\w+)\s*=\s*[\w.]*searchParams\b(?!\.)/g, src);
  for (const a of aliases) {
    names.push(...collect(new RegExp(`\\b${escapeRe(a)}\\.get\\(\\s*["'\`]([^"'\`]+)["'\`]`, "g"), src));
  }
  return [...new Set(names)];
}

/** 본문 JSON 을 받은 변수 이름들(const body = await request.json() 등). */
function jsonBodyVars(src) {
  const re = /(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*\(?\s*await\s+(?:req|request)\.json\(\)/g;
  return [...new Set(collect(re, src))];
}

/** 메서드 코드에서 본문 키를 뽑는다(구조분해, body.x, formData.get("x")). */
function extractBody(src) {
  const keys = [];
  const direct = /const\s*\{([^}]*)\}\s*(?::[^=]+)?=\s*\(?\s*await\s+(?:req|request)\.json\(\)/g;
  for (const inner of collect(direct, src)) keys.push(...destructuredKeys(inner));
  for (const v of jsonBodyVars(src)) {
    const name = escapeRe(v);
    for (const inner of collect(new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${name}\\b`, "g"), src)) {
      keys.push(...destructuredKeys(inner));
    }
    keys.push(...collect(new RegExp(`\\b${name}\\??\\.([A-Za-z_$][\\w$]*)`, "g"), src));
  }
  const formVars = collect(/(?:const|let)\s+(\w+)\s*=\s*await\s+(?:req|request)\.formData\(\)/g, src);
  for (const f of formVars) {
    keys.push(...collect(new RegExp(`\\b${escapeRe(f)}\\.get(?:All)?\\(\\s*["'\`]([^"'\`]+)["'\`]`, "g"), src));
  }
  return [...new Set(keys)];
}

/** NextResponse.json({ error: "..." }) 의 문구를 최대 15개 모은다. */
function extractErrors(src) {
  const re = /NextResponse\.json\(\s*\{\s*error\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  const msgs = [];
  for (const m of src.matchAll(re)) msgs.push(m[2]);
  return [...new Set(msgs)].slice(0, MAX_ERRORS);
}

/** 코드가 200줄을 넘으면 앞 200줄만 남긴다. */
function limitSource(segLines) {
  if (segLines.length <= MAX_SOURCE_LINES) return segLines.join("\n");
  return segLines.slice(0, MAX_SOURCE_LINES).join("\n") + "\n" + OMITTED_MARK;
}

/** route.ts 한 개를 읽어 메서드별 항목 목록을 만든다. */
function parseRouteFile(file) {
  const apiPath = toApiPath(file);
  if (isExcluded(apiPath)) return [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const segments = splitExports(lines);
  const header = fileHeaderComment(lines);
  return segments
    .filter((s) => METHODS.includes(s.name))
    .map((s) => {
      const segLines = lines.slice(s.start, s.end);
      const src = segLines.join("\n");
      const above = commentAbove(lines, s.start);
      return {
        path: apiPath,
        method: s.name,
        query: extractQuery(src),
        body: extractBody(src),
        adminCheck: ADMIN_CALL_RE.test(src),
        summary: (above.length ? above : header).slice(0, SUMMARY_LINES).join("\n"),
        errors: extractErrors(src),
        source: limitSource(segLines),
      };
    });
}

/** package.json 의 name 을 읽는다. 실패하면 폴더 이름. */
function readAppName() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).name;
  } catch (err) {
    console.warn(`[api-catalog] package.json 을 읽지 못함 (${err.message})`);
    return path.basename(ROOT);
  }
}

/** 모든 route.ts 를 읽어 항목 목록을 만든다. 파일 하나가 실패하면 그 파일만 건너뛴다. */
function buildItems() {
  const items = [];
  if (!fs.existsSync(API_DIR)) return items;
  for (const file of findRouteFiles(API_DIR).sort()) {
    try {
      items.push(...parseRouteFile(file));
    } catch (err) {
      console.warn(`[api-catalog] 건너뜀: ${path.relative(ROOT, file)} (${err.message})`);
    }
  }
  items.sort((a, b) => a.path.localeCompare(b.path) || METHODS.indexOf(a.method) - METHODS.indexOf(b.method));
  return items;
}

// ── 화면 지도 ──

const SCREEN_ROOTS = ["app", "components", "hooks", "lib"];
const SCREEN_PICK_ROOTS = ["app", "components"];
const SOURCE_EXTS = [".tsx", ".ts", ".jsx", ".js"];
// 화면 변수 이름: page, currentPage, activePage 처럼 page 로 끝나는 것
const SCREEN_VAR = "[A-Za-z_$]*[Pp]age";
const SCREEN_NAME = "[A-Za-z0-9_-]+";
const SCREEN_CMP_RE = new RegExp(`\\b(${SCREEN_VAR})\\s*===?\\s*["'](${SCREEN_NAME})["']`, "g");
const SCREEN_CASE_RE = new RegExp(
  `((?:case\\s+["']${SCREEN_NAME}["']\\s*:\\s*)+)(?:\\{\\s*)?return\\s*\\(?\\s*<([A-Z][\\w.]*)`,
  "g",
);
// && 사이에 낀 다른 조건 하나(이름·멤버·부정·괄호 없는 호출)
const SCREEN_TERM_RE = /^!*[A-Za-z_$][\w$.?]*(?:\([^()<>{}]*\))?/;
// 동적 부분 자리표
const DYN = "\u0000";
// 화면 지도에서 빼는 API(모든 화면 공통)
const SCREEN_SKIP_RE = /^\/api\/(me|portal-[^/]*)(\/|$)/;

/** 폴더 아래 소스 파일(.tsx 등) 목록. app/api 와 생성 폴더는 뺀다. */
function listSources(dir, exts) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "generated" || full === API_DIR) continue;
      out.push(...listSources(full, exts));
    } else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

/** 위치 i 부터 공백을 건너뛴다. */
function skipWs(src, i) {
  while (i < src.length && /\s/.test(src[i])) i += 1;
  return i;
}

/**
 * X === "이름" && <Comp> 꼴을 읽는다(사이에 다른 조건, 여러 이름을 || 로 묶은 것, 괄호·줄바꿈 포함).
 * 돌려주는 것: [{ names, comp }]
 */
function readJsxScreens(src) {
  const found = [];
  let consumed = 0;
  for (const m of src.matchAll(SCREEN_CMP_RE)) {
    if (m.index < consumed) continue;
    const names = [m[2]];
    let i = m.index + m[0].length;
    const more = new RegExp(`^\\s*\\|\\|\\s*\\(?\\s*${escapeRe(m[1])}\\s*===?\\s*["'](${SCREEN_NAME})["']`);
    for (let mm = more.exec(src.slice(i, i + 200)); mm; mm = more.exec(src.slice(i, i + 200))) {
      names.push(mm[1]);
      i += mm[0].length;
    }
    i = skipWs(src, i);
    while (src[i] === ")") i = skipWs(src, i + 1);
    if (!src.startsWith("&&", i)) continue;
    i += 2;
    for (let guard = 0; guard < 8; guard += 1) {
      i = skipWs(src, i);
      while (src[i] === "(") i = skipWs(src, i + 1);
      const comp = /^<([A-Z][\w.]*)/.exec(src.slice(i, i + 80));
      if (comp) {
        found.push({ names, comp: comp[1] });
        consumed = i;
        break;
      }
      const term = SCREEN_TERM_RE.exec(src.slice(i, i + 200));
      if (!term) break;
      i = skipWs(src, i + term[0].length);
      if (!src.startsWith("&&", i)) break;
      i += 2;
    }
  }
  return found;
}

/** case "이름": return <Comp> 꼴을 읽는다(case 여러 개를 이어 쓴 것 포함). */
function readCaseScreens(src) {
  const found = [];
  for (const m of src.matchAll(SCREEN_CASE_RE)) {
    const names = collect(new RegExp(`case\\s+["'](${SCREEN_NAME})["']`, "g"), m[1]);
    found.push({ names, comp: m[2] });
  }
  return found;
}

/** 파일 하나에서 화면 → 컴포넌트 조각들 */
function readScreens(src) {
  return [...readJsxScreens(src), ...readCaseScreens(src)];
}

/** 화면을 고르는 파일: 화면 이름으로 컴포넌트를 그리는 곳이 가장 많은 .tsx. 없으면 null. */
function findScreenFile() {
  let best = null;
  for (const root of SCREEN_PICK_ROOTS) {
    for (const file of listSources(path.join(ROOT, root), [".tsx"]).sort()) {
      let count = 0;
      try {
        count = readScreens(fs.readFileSync(file, "utf8")).length;
      } catch {
        continue;
      }
      if (count > 0 && (!best || count > best.count)) best = { file, count };
    }
  }
  return best ? best.file : null;
}

/** 확장자·index 를 붙여 실제 파일을 찾는다. 앱 소스 폴더(app·components·hooks·lib) 밖이면 null. */
function resolveSource(fromFile, spec) {
  let base;
  if (spec.startsWith("@/")) base = path.join(ROOT, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec);
  else return null;
  const inRoots = SCREEN_ROOTS.some((r) => base.startsWith(path.join(ROOT, r) + path.sep));
  if (!inRoots || base.startsWith(API_DIR + path.sep)) return null;
  const tries = [base, ...SOURCE_EXTS.map((e) => base + e), ...SOURCE_EXTS.map((e) => path.join(base, "index" + e))];
  return tries.find((t) => fs.existsSync(t) && fs.statSync(t).isFile()) ?? null;
}

/** 파일이 불러오는 모듈 이름들(정적·동적 import, export from). */
function importSpecs(src) {
  return [
    ...collect(/\bfrom\s*["']([^"']+)["']/g, src),
    ...collect(/\bimport\s*["']([^"']+)["']/g, src),
    ...collect(/\bimport\(\s*["']([^"']+)["']\s*\)/g, src),
  ];
}

/** 화면 고르는 파일에서 컴포넌트 이름 → 모듈 이름(기본·이름 import, dynamic/lazy). */
function componentSpecs(src) {
  const out = new Map();
  for (const m of src.matchAll(/\bimport\s+([^"';]*?)\s+from\s*["']([^"']+)["']/g)) {
    const clause = m[1];
    const def = clause.match(/^([A-Za-z_$][\w$]*)/);
    if (def) out.set(def[1], m[2]);
    const named = clause.match(/\{([^}]*)\}/);
    for (const part of named ? named[1].split(",") : []) {
      const alias = part.trim().match(/(?:[\w$]+\s+as\s+)?([A-Za-z_$][\w$]*)$/);
      if (alias) out.set(alias[1], m[2]);
    }
  }
  const lazy = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:dynamic|lazy|React\.lazy)\s*\(\s*(?:async\s*)?\(\s*\)\s*=>\s*import\(\s*["']([^"']+)["']/g;
  for (const m of src.matchAll(lazy)) out.set(m[1], m[2]);
  return out;
}

/** 글자 속 "/api/..." 를 모은다. ${...} 는 동적 부분(DYN)으로 바꾸고 ? # 뒤는 뗀다. */
function apiStrings(src) {
  const out = [];
  for (const m of src.matchAll(/["'`](\/api\/[^"'`\s]*)/g)) {
    let p = m[1].replace(/\$\{[^}]*\}/g, DYN).replace(/\$\{.*$/, DYN);
    p = p.split(/[?#]/)[0].replace(/\/+$/, "");
    if (p.length > "/api".length) out.push(p);
  }
  return out;
}

/** 컴포넌트 파일에서 import 를 따라가며 쓰는 API 글자를 모은다. */
function screenApiStrings(startFile) {
  const seen = new Set([startFile]);
  const queue = [startFile];
  const found = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    let src = "";
    try {
      src = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const p of apiStrings(src)) found.add(p);
    for (const spec of importSpecs(src)) {
      const next = resolveSource(file, spec);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return found;
}

/** 목록 경로 조각과 코드 경로 조각이 맞는지([id]·[...x] 는 동적 부분과 같다). */
function segmentsMatch(catalogSegs, codeSegs) {
  for (let k = 0; k < catalogSegs.length; k += 1) {
    const c = catalogSegs[k];
    const s = codeSegs[k];
    if (/^\[\[?\.\.\./.test(c)) return s !== undefined;
    if (s === undefined) return false;
    if (/^\[.+\]$/.test(c) ? !s.includes(DYN) : c !== s) return false;
  }
  return catalogSegs.length === codeSegs.length;
}

/** 코드 경로에 맞는 목록 경로(없으면 null). 끝 조각 뒤에 붙은 동적 부분(쿼리 문자열일 수 있음)은 떼고도 본다. */
function matchCatalogPath(code, catalogPaths) {
  const variants = [code];
  const tail = code.match(/^(.*\/[^/]*?[^/\u0000])\u0000$/);
  if (tail) variants.push(tail[1]);
  for (const v of variants) {
    const segs = v.split("/");
    const hit = catalogPaths.find((c) => segmentsMatch(c.split("/"), segs));
    if (hit) return hit;
  }
  return null;
}

/** 화면 지도를 만든다: [{ page, apis: [{ path, methods }] }] */
function buildScreens(items) {
  const screenFile = findScreenFile();
  if (!screenFile) return [];
  const src = fs.readFileSync(screenFile, "utf8");
  const specs = componentSpecs(src);
  const methodsByPath = new Map();
  for (const it of items) methodsByPath.set(it.path, [...(methodsByPath.get(it.path) ?? []), it.method]);
  const catalogPaths = [...methodsByPath.keys()];
  const pages = new Map();
  for (const { names, comp } of readScreens(src)) {
    const spec = specs.get(comp.split(".")[0]);
    const file = spec ? resolveSource(screenFile, spec) : null;
    for (const name of names) {
      if (!pages.has(name)) pages.set(name, new Set());
      if (file) pages.get(name).add(file);
    }
  }
  const toCatalog = (codes) =>
    new Set([...codes].map((c) => matchCatalogPath(c, catalogPaths)).filter((h) => h && !SCREEN_SKIP_RE.test(h)));
  const raw = [...pages.entries()].map(([page, files]) => {
    const apis = new Set();
    const direct = new Set();
    for (const f of files) {
      for (const a of toCatalog(screenApiStrings(f))) apis.add(a);
      for (const a of toCatalog(apiStrings(fs.readFileSync(f, "utf8")))) direct.add(a);
    }
    return { page, apis, direct };
  });
  const withApis = raw.filter((s) => s.apis.size > 0);
  const counts = new Map();
  for (const s of withApis) for (const a of s.apis) counts.set(a, (counts.get(a) ?? 0) + 1);
  const common = new Set([...counts].filter(([, n]) => n > withApis.length / 2).map(([a]) => a));
  return withApis
    .map((s) => ({
      page: s.page,
      // 여러 화면이 같이 쓰는 API 는 빼되, 화면 컴포넌트 파일에 직접 적힌 것은 그 화면의 API 로 남긴다
      apis: [...s.apis]
        .filter((a) => !common.has(a) || s.direct.has(a))
        .sort()
        .map((a) => ({ path: a, methods: methodsByPath.get(a) })),
    }))
    .filter((s) => s.apis.length > 0);
}

/** 화면 지도. 어떤 오류가 나도 빈 배열(빌드는 그대로). */
function safeScreens(items) {
  try {
    return buildScreens(items);
  } catch (err) {
    console.warn(`[api-catalog] 화면 지도 생성 오류, 빈 배열로 씀 (${err.message})`);
    return [];
  }
}

/** 결과 파일을 쓴다. 실패해도 경고만 남긴다. */
function writeCatalog(items) {
  const screens = safeScreens(items);
  const catalog = { app: readAppName(), generatedAt: new Date().toISOString(), count: items.length, items, screens };
  try {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(catalog, null, 1) + "\n", "utf8");
    console.log(`[api-catalog] ${items.length}개 항목, 화면 ${screens.length}개 → ${path.relative(ROOT, OUT_FILE)}`);
  } catch (err) {
    console.warn(`[api-catalog] 결과 파일을 쓰지 못함 (${err.message})`);
  }
}

/** 진입점. 어떤 오류가 나도 빈 목록이라도 쓰고 종료 코드 0. */
function main() {
  let items = [];
  try {
    items = buildItems();
  } catch (err) {
    console.warn(`[api-catalog] 목록 생성 오류, 빈 목록으로 씀 (${err.message})`);
    items = [];
  }
  writeCatalog(items);
  process.exitCode = 0;
}

main();
