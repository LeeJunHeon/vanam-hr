import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession, isAdminSession, isCeoSession } from "@/lib/auth-helpers";
import { isPerfSupervisor } from "@/lib/performance/server";

// GET /api/me
// 현재 로그인 세션 기반 본인 정보 반환.
// useCurrentEmployee 훅이 이 엔드포인트를 호출한다.
// isPerfSupervisor = 성과 상급자로 지정돼 담당 직원(재직자)이 1명 이상인지 — "성과 관리" 메뉴 표시(lib/menus).
export async function GET() {
  const r = await requireSession();
  if (!r.ok) return r.response;
  const { session } = r;

  const employeeId = session.user.employeeId;
  const isAdmin = isAdminSession(session);
  const isCeo = isCeoSession(session);

  // employeeId가 없으면 매핑되지 않은 사용자
  if (!Number.isInteger(employeeId)) {
    return NextResponse.json({
      id: null,
      employeeNo: session.user.employeeNo ?? null,
      name: session.user.name ?? null,
      email: session.user.email ?? null,
      departmentId: null,
      departmentName: null,
      positionId: null,
      positionName: null,
      positionCode: null,
      isActive: false,
      role: session.user.role ?? "employee",
      isAdmin,
      isCeo,
      isMapped: false,
      isPerfSupervisor: false,
    });
  }

  const employee = await prisma.employee.findUnique({
    where: { id: employeeId as number },
    include: {
      department: { select: { id: true, name: true } },
      position: { select: { id: true, name: true, code: true } },
    },
  });

  if (!employee) {
    // 세션에 employeeId가 있는데 DB에는 없는 (삭제된) 경우
    return NextResponse.json({
      id: null,
      employeeNo: session.user.employeeNo ?? null,
      name: session.user.name ?? null,
      email: session.user.email ?? null,
      departmentId: null,
      departmentName: null,
      positionId: null,
      positionName: null,
      positionCode: null,
      isActive: false,
      role: session.user.role ?? "employee",
      isAdmin,
      isCeo,
      isMapped: false,
      isPerfSupervisor: false,
    });
  }

  return NextResponse.json({
    id: employee.id,
    employeeNo: employee.employeeNo,
    name: employee.name,
    email: employee.email ?? session.user.email ?? null,
    departmentId: employee.departmentId,
    departmentName: employee.department?.name ?? null,
    positionId: employee.positionId,
    positionName: employee.position?.name ?? null,
    positionCode: employee.position?.code ?? null,
    isActive: employee.isActive,
    role: session.user.role ?? "employee",
    isAdmin,
    isCeo,
    isMapped: true,
    isPerfSupervisor: employee.isActive ? await perfSupervisorOrFalse(employee.id) : false,
  });
}

/** 상급자 여부 — 조회가 실패해도 /api/me 전체를 실패시키지 않는다 (로그, false) */
async function perfSupervisorOrFalse(employeeId: number): Promise<boolean> {
  try {
    return await isPerfSupervisor(employeeId);
  } catch (e) {
    console.error(`GET /api/me — 직원 #${employeeId} 성과 상급자 여부 조회 실패 (false 로 응답):`, e);
    return false;
  }
}
