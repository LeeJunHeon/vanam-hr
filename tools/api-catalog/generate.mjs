#!/usr/bin/env node
// 화면용 API 사용법 안내 생성기
// app/api 아래 route.ts 를 읽어 lib/generated/api-catalog.json 을 만든다.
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

/** 결과 파일을 쓴다. 실패해도 경고만 남긴다. */
function writeCatalog(items) {
  const catalog = { app: readAppName(), generatedAt: new Date().toISOString(), count: items.length, items };
  try {
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(catalog, null, 1) + "\n", "utf8");
    console.log(`[api-catalog] ${items.length}개 항목 → ${path.relative(ROOT, OUT_FILE)}`);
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
