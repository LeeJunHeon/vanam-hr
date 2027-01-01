// 시프트가 바뀐 뒤 반차 시각 맞추기 (서버 전용) — 본인 시프트 변경(lib/my-shift changeMyShift),
// 관리자 배정 추가·수정·삭제(app/api/employee-shifts), 시프트 패턴 수정(app/api/shifts PUT),
// 연구미팅 참여 변경(app/api/employees/research-meeting)이 쓴다.
//
// 직원은 반차 시각을 고칠 수 없으므로, 시프트가 바뀌면 오늘 이후의 반차(승인·결재 대기, external_source 가 NULL 또는 'hr')를
// 새 시프트 기준으로 다시 정한다. DB 컬럼은 따로 두지 않는다:
//   1. 시프트를 바꾸기 전에 captureHalfDayBaselines — 반차마다 그때 기준 시각을 구해 둔다.
//   2. 시프트 저장이 끝난 뒤 syncHalfDaysAfterShiftChange — 다시 구해, 저장 시각이 바꾸기 전 기준 시각과 같은 것만 바꾼다
//      (다르면 관리자가 따로 고친 것으로 보고 둔다). 새 시프트에서 계산할 수 없는 날은 그대로 두고 로그.
// 고를 판정은 lib/half-day planHalfDayRetimes(순수 함수). 바꾼 반차는 구글 캘린더 일정 시각도 맞추고,
// 직원에게 request_retime 알림을 한 번 보낸다. 이 처리는 예외를 밖으로 던지지 않는다 — 시프트 변경은 그대로 성공한다.
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { LIVE_REQUEST_STATUSES } from "@/lib/attendance-live-requests";
import { kstHHMM, kstTodayYmd } from "@/lib/kst-date";
import { createNotifications } from "@/lib/notify";
import { RETIME_NOTIFY_TYPE, syncRequestCalendarTime } from "@/lib/attendance-request-retime";
import { computeHalfDayTimes, loadLunchBreak } from "@/lib/half-day-info";
import {
  isHalfDayCode,
  planHalfDayRetimes,
  shiftRetimeNotificationBody,
  type HalfDayCode,
  type TimeRange,
} from "@/lib/half-day";

type Db = Prisma.TransactionClient | typeof prisma;

/** 맞출 대상 상태 — 승인(살아 있는 신청)과 결재 대기 */
export const HALF_DAY_SYNC_STATUSES: string[] = [...LIVE_REQUEST_STATUSES, "pending"];

interface BaselineItem {
  id: number;
  ymd: string;
  code: HalfDayCode;
  status: string;
  storedIn: Date;
  storedOut: Date;
  externalSource: string | null;
  externalEventId: string | null;
  calendarSourceId: number | null;
  before: TimeRange | null;
}

export interface HalfDayBaseline {
  employeeId: number;
  todayYmd: string;
  items: BaselineItem[];
}

const ymdOf = (d: Date) => d.toISOString().slice(0, 10);

/** 시프트를 바꾸기 전에 — 그 직원의 오늘 이후 반차와 그때 기준 시각. 실패하면 null(로그, 시프트 변경은 막지 않는다) */
export async function captureHalfDayBaselines(
  db: Db,
  employeeId: number,
  todayYmd: string = kstTodayYmd()
): Promise<HalfDayBaseline | null> {
  try {
    const rows = await db.attendanceRequest.findMany({
      where: {
        employeeId,
        status: { in: HALF_DAY_SYNC_STATUSES },
        startDate: { gte: new Date(`${todayYmd}T00:00:00.000Z`) },
        correctedCheckIn: { not: null },
        correctedCheckOut: { not: null },
        OR: [{ externalSource: null }, { externalSource: "hr" }],
        category: { code: { in: ["HALF_AM", "HALF_PM"] } },
      },
      select: {
        id: true,
        status: true,
        startDate: true,
        endDate: true,
        correctedCheckIn: true,
        correctedCheckOut: true,
        externalSource: true,
        externalEventId: true,
        calendarSourceId: true,
        category: { select: { code: true } },
      },
      orderBy: { startDate: "asc" },
    });
    const targets = rows.filter(
      (r) => isHalfDayCode(r.category.code) && ymdOf(r.startDate) === ymdOf(r.endDate) && r.correctedCheckIn && r.correctedCheckOut
    );
    if (targets.length === 0) return { employeeId, todayYmd, items: [] };
    const lunch = await loadLunchBreak(db);
    const items: BaselineItem[] = [];
    for (const r of targets) {
      const ymd = ymdOf(r.startDate);
      const code = r.category.code as HalfDayCode;
      items.push({
        id: r.id,
        ymd,
        code,
        status: r.status,
        storedIn: r.correctedCheckIn!,
        storedOut: r.correctedCheckOut!,
        externalSource: r.externalSource,
        externalEventId: r.externalEventId,
        calendarSourceId: r.calendarSourceId,
        before: await computeHalfDayTimes(db, employeeId, ymd, code, lunch),
      });
    }
    return { employeeId, todayYmd, items };
  } catch (e) {
    console.error(`[half-day-sync] 직원 #${employeeId} 반차 기준 시각 조회 실패 (시프트 변경은 계속):`, e);
    return null;
  }
}

export interface HalfDaySyncResult {
  changed: { id: number; ymd: string; code: HalfDayCode; from: TimeRange; to: TimeRange }[];
  kept: { id: number; reason: "same" | "edited" | "unavailable" | "conflict" }[];
}

/**
 * 직원 여러 명의 기준 시각을 먼저 구한다 → save(변경 저장) → 직원마다 맞춘다.
 * 한 직원은 한 번만 한다. save 의 예외는 그대로 던지고(저장 실패), 맞춤의 실패는 로그만 남긴다(저장은 성공).
 * 실제로 달라진 것이 없으면 맞춤이 아무것도 바꾸지 않는다 (바꾸기 전·뒤 기준 시각이 같다).
 */
export async function withHalfDaySync<T>(
  db: Db,
  employeeIds: readonly number[],
  save: () => Promise<T>,
  todayYmd: string = kstTodayYmd()
): Promise<T> {
  const ids = [...new Set(employeeIds)];
  const baselines: (HalfDayBaseline | null)[] = [];
  for (const id of ids) baselines.push(await captureHalfDayBaselines(db, id, todayYmd));
  const saved = await save();
  for (const b of baselines) await syncHalfDaysAfterShiftChange(db, b);
  return saved;
}

/** 시프트 저장이 끝난 뒤 — 기준 시각 그대로인 반차만 새 기준 시각으로. 예외를 던지지 않는다 */
export async function syncHalfDaysAfterShiftChange(
  db: Db,
  baseline: HalfDayBaseline | null
): Promise<HalfDaySyncResult> {
  const result: HalfDaySyncResult = { changed: [], kept: [] };
  if (!baseline || baseline.items.length === 0) return result;
  const { employeeId } = baseline;
  try {
    const lunch = await loadLunchBreak(db);
    const plan = planHalfDayRetimes(
      await Promise.all(
        baseline.items.map(async (it) => ({
          id: it.id,
          ymd: it.ymd,
          code: it.code,
          stored: { in: kstHHMM(it.storedIn), out: kstHHMM(it.storedOut) },
          before: it.before,
          after: await computeHalfDayTimes(db, employeeId, it.ymd, it.code, lunch),
        }))
      )
    );
    const byId = new Map(baseline.items.map((it) => [it.id, it]));

    for (const d of plan) {
      const it = byId.get(d.id)!;
      if (d.action === "keep") {
        if (d.reason === "unavailable") {
          console.warn(`[half-day-sync] 신청 #${d.id} ${it.ymd} — 새 시프트에서 반차 시각을 정할 수 없어 그대로 둠`);
        }
        result.kept.push({ id: d.id, reason: d.reason });
        continue;
      }
      const newIn = new Date(`${it.ymd}T${d.to.in}:00+09:00`);
      const newOut = new Date(`${it.ymd}T${d.to.out}:00+09:00`);
      // 낙관적 잠금 — 그사이 시각이 바뀌었거나 맞출 대상 상태(승인·결재 대기)가 아니게 되면(취소·반려) 0건 → 건너뜀.
      // 기준 시각을 구한 뒤 결재 대기가 승인된 것은 시각이 그대로면 맞춘다.
      const upd = await db.attendanceRequest.updateMany({
        where: {
          id: d.id,
          status: { in: HALF_DAY_SYNC_STATUSES },
          correctedCheckIn: it.storedIn,
          correctedCheckOut: it.storedOut,
        },
        data: { correctedCheckIn: newIn, correctedCheckOut: newOut, updatedAt: new Date() },
      });
      if (upd.count === 0) {
        result.kept.push({ id: d.id, reason: "conflict" });
        continue;
      }
      result.changed.push({ id: d.id, ymd: it.ymd, code: it.code, from: d.from, to: d.to });
      // 캘린더 정보는 바꾼 뒤 다시 읽는다 — 기준 시각을 구한 뒤 승인되며 일정이 생겼을 수 있다
      const cal = await db.attendanceRequest.findUnique({
        where: { id: d.id },
        select: { externalSource: true, externalEventId: true, calendarSourceId: true },
      });
      if (cal) await syncRequestCalendarTime({ id: d.id, ...cal }, newIn, newOut, "half-day-sync");
    }

    if (result.changed.length > 0) {
      console.info(
        `[half-day-sync] 직원 #${employeeId} 시프트 변경으로 반차 ${result.changed.length}건 시각 변경: ` +
          result.changed.map((c) => `#${c.id} ${c.ymd} ${c.from.in}~${c.from.out}→${c.to.in}~${c.to.out}`).join(", ")
      );
      try {
        await createNotifications({
          employeeIds: [employeeId],
          type: RETIME_NOTIFY_TYPE,
          title: "근태 신청 시각 변경",
          body: shiftRetimeNotificationBody(result.changed),
          linkPage: "request",
          linkRefId: result.changed.length === 1 ? result.changed[0].id : null,
          sourceType: "attendance_request",
        });
      } catch (e) {
        console.warn(`[half-day-sync] 직원 #${employeeId} 반차 시각 변경 알림 실패 (변경은 유지):`, e);
      }
    }
  } catch (e) {
    console.error(`[half-day-sync] 직원 #${employeeId} 반차 시각 맞춤 실패 (시프트 변경은 유지):`, e);
  }
  return result;
}
