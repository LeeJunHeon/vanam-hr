// 화면용 API 사용법 안내 — 빌드 때 만든 lib/generated/api-catalog.json 으로 목록·상세 응답을 만든다.
// 이 파일은 여러 앱이 똑같이 쓴다(앱마다 다른 부분은 lib/api-catalog/session.ts 뿐).
import { NextResponse } from "next/server";
import generated from "@/lib/generated/api-catalog.json";

/** 생성기가 만드는 API 항목 하나 */
export interface CatalogItem {
  path: string;
  method: string;
  query: string[];
  body: string[];
  adminCheck: boolean;
  summary: string;
  errors: string[];
  source: string;
}

/** 화면 지도 한 줄: 메뉴 page 이름과 그 화면이 쓰는 API */
export interface CatalogScreen {
  page: string;
  apis: { path: string; methods: string[] }[];
}

/** 생성 파일 전체 형식 */
interface CatalogFile {
  app: string;
  generatedAt: string;
  count: number;
  items: CatalogItem[];
  /** 예전 생성 파일에는 없을 수 있다 */
  screens?: CatalogScreen[];
}

/** 목록에서 보여 주는 요약 항목 */
type CatalogListItem = Pick<CatalogItem, "path" | "method" | "query" | "body" | "adminCheck" | "summary">;

const CATALOG = generated as unknown as CatalogFile;
const NOT_FOUND_MESSAGE = "해당 API 를 찾을 수 없습니다.";

/** 목록용으로 줄인다(요약은 첫 줄만). */
function toListItem(item: CatalogItem): CatalogListItem {
  return {
    path: item.path,
    method: item.method,
    query: item.query,
    body: item.body,
    adminCheck: item.adminCheck,
    summary: item.summary.split("\n")[0] ?? "",
  };
}

/**
 * 쿼리에 따라 목록 또는 상세를 돌려준다.
 * - 쿼리 없음: 전체 목록 + 화면 지도(screens)
 * - ?path=&method=: 그 항목 전체(summary, errors, source)
 * - ?path= 만: 그 경로의 모든 메서드 전체
 * 찾지 못하면 404.
 */
export function catalogResponse(searchParams: URLSearchParams): NextResponse {
  const path = searchParams.get("path");
  const method = searchParams.get("method")?.toUpperCase() ?? null;
  if (!path && !method) {
    return NextResponse.json({
      app: CATALOG.app,
      generatedAt: CATALOG.generatedAt,
      count: CATALOG.items.length,
      items: CATALOG.items.map(toListItem),
      screens: CATALOG.screens ?? [],
    });
  }
  const matches = CATALOG.items.filter(
    (i) => i.path === path && (method === null || i.method === method),
  );
  if (matches.length === 0) {
    return NextResponse.json({ error: NOT_FOUND_MESSAGE }, { status: 404 });
  }
  if (method !== null) return NextResponse.json({ app: CATALOG.app, ...matches[0] });
  return NextResponse.json({ app: CATALOG.app, items: matches });
}
