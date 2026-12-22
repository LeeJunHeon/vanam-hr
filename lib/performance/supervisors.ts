// 성과 상급자 지정 (서버 전용) — 읽기·저장. 검사·그룹 묶기는 lib/performance/rules 의 순수 함수.
// 저장은 perf_supervisors 의 직원·상급자 쌍으로, 바뀐 쌍만 넣고 지운다(한 트랜잭션).
// 마지막으로 바꾼 사람과 시각은 policy_settings "perf_supervisors_changed_by"(값 = 직원 id, updated_at = 시각).
import { prisma } from "@/lib/prisma";
import {
  checkSupervisorGroups,
  diffSupervisorPairs,
  groupsToPairs,
  pairsToGroups,
  type SupervisorGroup,
  type SupervisorPair,
} from "@/lib/performance/rules";
import { loadPerfAutoExcludeIds } from "@/lib/performance/auto-cycle";
import { EMPLOYEE_ORDER, PERF_TARGET_WHERE, loadEmployeeNames } from "@/lib/performance/server";

const CHANGED_BY_KEY = "perf_supervisors_changed_by";

export interface SupervisorPerson {
  id: number;
  name: string;
  departmentName: string | null;
}

export interface SupervisorsView {
  groups: SupervisorGroup[];
  /** 상급자 후보 = 재직자 누구나 */
  supervisorCandidates: SupervisorPerson[];
  /** 담당 직원 후보 = 회차 대상자 후보(PERF_TARGET_WHERE) */
  employeeCandidates: SupervisorPerson[];
  /** 상급자가 없는 담당 직원 후보 (자동 회차 설정에서 제외한 직원은 뺀다) */
  unassignedIds: number[];
  changedBy: { name: string | null; at: string } | null;
}

async function loadCandidates() {
  const [sups, emps] = await Promise.all([
    prisma.employee.findMany({
      where: { isActive: true },
      orderBy: EMPLOYEE_ORDER,
      select: { id: true, name: true, department: { select: { name: true } } },
    }),
    prisma.employee.findMany({
      where: PERF_TARGET_WHERE,
      orderBy: EMPLOYEE_ORDER,
      select: { id: true, name: true, department: { select: { name: true } } },
    }),
  ]);
  const map = (e: { id: number; name: string; department: { name: string } | null }): SupervisorPerson => ({
    id: e.id,
    name: e.name,
    departmentName: e.department?.name ?? null,
  });
  return { supervisorCandidates: sups.map(map), employeeCandidates: emps.map(map) };
}

/** 화면에 보이는(둘 다 후보인) 쌍 — 퇴사자 등이 낀 쌍은 보이지도, 저장 때 건드리지도 않는다 */
async function loadVisiblePairs(supIds: Set<number>, empIds: Set<number>): Promise<SupervisorPair[]> {
  const pairs = await prisma.perfSupervisor.findMany({ select: { employeeId: true, supervisorId: true } });
  return pairs.filter((p) => supIds.has(p.supervisorId) && empIds.has(p.employeeId));
}

export async function getSupervisorsView(): Promise<SupervisorsView> {
  const [{ supervisorCandidates, employeeCandidates }, excluded, changed] = await Promise.all([
    loadCandidates(),
    loadPerfAutoExcludeIds(),
    prisma.policySetting.findUnique({ where: { key: CHANGED_BY_KEY }, select: { value: true, updatedAt: true } }),
  ]);
  const supIds = new Set(supervisorCandidates.map((e) => e.id));
  const empIds = new Set(employeeCandidates.map((e) => e.id));
  const pairs = await loadVisiblePairs(supIds, empIds);
  const assigned = new Set(pairs.map((p) => p.employeeId));
  const excludedSet = new Set(excluded);
  const changedById = changed ? Number(changed.value) : NaN;
  const names = Number.isInteger(changedById) ? await loadEmployeeNames([changedById]) : new Map<number, string>();
  return {
    groups: pairsToGroups(pairs),
    supervisorCandidates,
    employeeCandidates,
    unassignedIds: employeeCandidates.map((e) => e.id).filter((id) => !assigned.has(id) && !excludedSet.has(id)),
    changedBy: changed ? { name: names.get(changedById) ?? null, at: changed.updatedAt.toISOString() } : null,
  };
}

/** 저장 — 검사 → 바뀐 쌍만 넣고 지우기 + 마지막으로 바꾼 사람 기록 (바뀐 것이 없으면 아무것도 쓰지 않는다) */
export async function saveSupervisorGroups(
  raw: unknown,
  actorId: number | null
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const { supervisorCandidates, employeeCandidates } = await loadCandidates();
  const names = new Map([...supervisorCandidates, ...employeeCandidates].map((e) => [e.id, e.name]));
  const supIds = new Set(supervisorCandidates.map((e) => e.id));
  const empIds = new Set(employeeCandidates.map((e) => e.id));
  const checked = checkSupervisorGroups(raw, { supervisorCandidates: supIds, employeeCandidates: empIds, names });
  if (!checked.ok) return checked;

  const before = await loadVisiblePairs(supIds, empIds);
  const { add, remove } = diffSupervisorPairs(before, groupsToPairs(checked.groups));
  if (add.length === 0 && remove.length === 0) return { ok: true, changed: false };

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    if (remove.length > 0) {
      await tx.perfSupervisor.deleteMany({
        where: { OR: remove.map((p) => ({ employeeId: p.employeeId, supervisorId: p.supervisorId })) },
      });
    }
    if (add.length > 0) {
      await tx.perfSupervisor.createMany({
        data: add.map((p) => ({ ...p, createdById: actorId })),
        skipDuplicates: true,
      });
    }
    const value = actorId != null ? String(actorId) : "";
    await tx.policySetting.upsert({
      where: { key: CHANGED_BY_KEY },
      create: { key: CHANGED_BY_KEY, value, description: "성과 상급자 지정 — 마지막으로 바꾼 직원 id(자동 기록)", updatedAt: now },
      update: { value, updatedAt: now },
    });
  });
  return { ok: true, changed: true };
}
