// 근태 앱 메뉴 정의 — 사이드바·화면 가드(canOpenPage)·딥링크(?page=) 검증·포털 메뉴 목록 API 가 같이 쓴다.
// 서버(route)에서도 import 하므로 React/lucide 컴포넌트는 두지 않고 아이콘은 이름(문자열)으로만 둔다.
// 아이콘 이름은 포털 런처와 맞춘 목록(PortalIconName) 안에서만 쓴다. 사이드바가 이름 → lucide 컴포넌트로 바꾼다.

export type PageId =
  | "dashboard" | "my-attendance" | "request" | "approval"
  | "field-trip"
  | "attendance-overview"
  | "work-hours"
  | "schedule-overview"
  | "annual-leave"
  | "employees" | "org" | "devices" | "shifts" | "employee-shifts"
  | "approval-lines"
  | "system-settings"
  | "my-performance"
  | "performance-admin";

/** 포털 런처가 그릴 수 있는 아이콘 이름 (포털과 공통 계약 — 바꾸지 말 것) */
export type PortalIconName =
  | "Home" | "Package" | "BarChart3" | "Clock" | "QrCode" | "Search" | "Layers" | "Target"
  | "Droplet" | "Building2" | "Users" | "FileText" | "Wrench" | "Wind" | "Sparkles" | "Settings"
  | "Cpu" | "Calendar" | "Plane" | "CheckSquare" | "CalendarDays" | "CalendarCheck" | "Smartphone"
  | "Award" | "IdCard" | "LayoutDashboard" | "ListChecks" | "ClipboardList" | "History" | "Gauge";

/** 사이드바에서만 쓰는 아이콘 (포털 런처 목록에 없음 — 포털에는 icon 을 보낸다) */
export type SidebarOnlyIconName = "TrendingUp" | "Timer";

export interface MenuItem {
  id: PageId;
  label: string;
  icon: PortalIconName;
  /** 사이드바 아이콘이 포털 아이콘과 다를 때 */
  sidebarIcon?: SidebarOnlyIconName;
  group?: string;
  /** true면 admin role 사용자에게만 보임 + 라우팅 허용 */
  adminOnly?: boolean;
  /** true면 관리자가 아니어도 성과 상급자(담당 직원 1명 이상)에게 보임 — 그때는 그룹 제목 없이, adminOnly=false 로 */
  perfSupervisor?: boolean;
}

/** 메뉴 권한 판단에 필요한 사용자 정보 */
export interface MenuViewer {
  isAdmin: boolean;
  /** 성과 상급자로 지정돼 담당 직원이 1명 이상인지 (/api/me 의 isPerfSupervisor) */
  isPerfSupervisor: boolean;
}

/** 기본 화면 — 주소에 ?page= 가 없을 때 */
export const DEFAULT_PAGE: PageId = "dashboard";

/** 사이드바 순서 그대로 */
export const MENU_ITEMS: readonly MenuItem[] = [
  // 일반 (그룹 헤더 없음)
  { id: "dashboard",      label: "대시보드",      icon: "Home" },
  { id: "my-attendance",  label: "내 근태",        icon: "Calendar" },
  { id: "request",        label: "휴가 및 근태 신청", icon: "FileText" },
  { id: "field-trip",     label: "출장 및 외근 관리", icon: "Plane" },
  { id: "approval",       label: "결재함",         icon: "CheckSquare" },
  { id: "my-performance", label: "내 성과",        icon: "Target" },
  // 관리자
  { id: "attendance-overview", label: "전체 근태 조회", icon: "BarChart3",   group: "관리자", adminOnly: true },
  { id: "work-hours",     label: "전체 근무시간 조회", icon: "Clock", sidebarIcon: "Timer", group: "관리자", adminOnly: true },
  { id: "schedule-overview",   label: "전체 일정 조회", icon: "CalendarDays", group: "관리자", adminOnly: true },
  { id: "annual-leave",   label: "연차 및 지각 관리", icon: "CalendarCheck", group: "관리자", adminOnly: true },
  { id: "performance-admin", label: "성과 관리",   icon: "Gauge", sidebarIcon: "TrendingUp", group: "관리자", adminOnly: true, perfSupervisor: true },
  { id: "employees",      label: "직원 관리",      icon: "Users",       group: "관리자", adminOnly: true },
  { id: "org",            label: "부서/직급",      icon: "Building2",   group: "관리자", adminOnly: true },
  { id: "devices",        label: "디바이스 관리",  icon: "Smartphone",  group: "관리자", adminOnly: true },
  { id: "shifts",         label: "시프트 패턴",    icon: "Clock",       group: "관리자", adminOnly: true },
  { id: "employee-shifts", label: "직원별 시프트",  icon: "Clock",       group: "관리자", adminOnly: true },
  { id: "approval-lines", label: "결재라인 설정",  icon: "Users",       group: "관리자", adminOnly: true },
  { id: "system-settings", label: "시스템 설정",   icon: "Settings",    group: "관리자", adminOnly: true },
];

const PAGE_IDS: ReadonlySet<string> = new Set(MENU_ITEMS.map((i) => i.id));

/** 알 수 없는 문자열(주소·알림 linkPage)이 메뉴 키인지 */
export function isPageId(value: unknown): value is PageId {
  return typeof value === "string" && PAGE_IDS.has(value);
}

/**
 * admin role 이 아니면 (대부분) 접근할 수 없는 PageId 집합 — 성과 상급자에게 열리는 화면도 들어 있다.
 * 실제 허용 판단은 canOpenPage.
 */
export const ADMIN_ONLY_PAGES: ReadonlySet<PageId> = new Set(
  MENU_ITEMS.filter((i) => i.adminOnly).map((i) => i.id)
);

export function isAdminOnlyPage(page: PageId): boolean {
  return ADMIN_ONLY_PAGES.has(page);
}

/** 성과 상급자 여부(/api/me)를 알아야 허용 여부가 정해지는 화면인지 — 그 응답 전에는 튕기지 말고 기다린다 */
export function needsPerfSupervisorCheck(page: PageId): boolean {
  return MENU_ITEMS.some((i) => i.id === page && i.adminOnly && i.perfSupervisor);
}

/** 이 사용자가 화면을 열 수 있는지 — 사이드바·화면 가드·포털 메뉴가 같은 규칙 */
export function canOpenPage(page: PageId, viewer: MenuViewer): boolean {
  const item = MENU_ITEMS.find((i) => i.id === page);
  if (!item?.adminOnly) return true;
  return viewer.isAdmin || (!!item.perfSupervisor && viewer.isPerfSupervisor);
}

/**
 * 사이드바에 보이는 메뉴 (CEO와 ADMIN 둘 다 관리자 메뉴 접근 가능).
 * 관리자가 아닌 성과 상급자에게 열리는 메뉴는 그룹 제목 없이, adminOnly=false 로 돌려준다.
 */
export function visibleMenuItems(viewer: MenuViewer): MenuItem[] {
  return MENU_ITEMS.filter((i) => canOpenPage(i.id, viewer)).map((i) =>
    i.adminOnly && !viewer.isAdmin ? { ...i, group: undefined, adminOnly: false } : i
  );
}
