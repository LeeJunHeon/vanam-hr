import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/auth-helpers";
import { checkCycleDates } from "@/lib/performance/rules";
import { dateToYmd, parseEmployeeIds, ymdToDate } from "@/lib/performance/server";
import { notifyPerfOpen } from "@/lib/performance/open-notify";
import { cycleDatesChanged } from "@/lib/performance/open-notify-plan";

export const dynamic = "force-dynamic";

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// PUT /api/performance/cycles/[id] — 제출 기간·초안 마감·대상자 변경 { submitStart, draftEnd, submitEnd, targetEmployeeIds, notify? }
// 초안 마감이 있는 회차에서 지울 수 없다. 없던 회차에 넣는 것은 최종 제출한 직원이 없을 때만 — 처음 넣으면
// 재직 중인 대상자 전원에게 "제출 일정 안내"(perf_open) 1회. 초안 마감을 바꾸면 초안·의견 마감 안내를,
// 최종 마감을 바꾸면 최종 마감 안내를 다시 보낼 수 있게 되돌린다.
// 날짜는 제출한 직원이 있어도 바꿀 수 있다 (성과표는 그대로). notify === true 이고 세 날짜 중 하나라도 바뀌었으면
// 저장 뒤 전에도 지금도 대상자이며 재직 중인 사람에게 "제출 일정 변경"(perf_open) 1회 — 응답 notified: 보낸 사람 수
// (보내지 않았으면 null). notify 가 없거나 true 가 아니면 날짜 변경 알림은 보내지 않는다 (예전 화면 호환).
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;

    const { id: idRaw } = await params;
    const id = parseId(idRaw);
    if (!id) return NextResponse.json({ error: "잘못된 회차 id입니다." }, { status: 400 });

    const cycle = await prisma.perfCycle.findUnique({ where: { id } });
    if (!cycle) return NextResponse.json({ error: "회차를 찾을 수 없습니다." }, { status: 404 });

    const body = await request.json().catch(() => ({}));
    const { submitStart, submitEnd } = body ?? {};
    const draftEnd: unknown = body?.draftEnd === "" ? null : body?.draftEnd ?? null;
    const hadDraft = cycle.draftEnd != null;
    const dateError = checkCycleDates({ submitStart, draftEnd, submitEnd }, { draftRequired: hadDraft });
    if (dateError) {
      return NextResponse.json(
        { error: hadDraft && draftEnd == null ? "초안 마감이 있는 회차에서 초안 마감을 지울 수 없습니다." : dateError },
        { status: 400 }
      );
    }
    const addingDraft = !hadDraft && typeof draftEnd === "string";
    if (addingDraft) {
      // 이미 최종 제출한 직원이 있으면 초안 단계를 넣을 수 없다 (그 직원의 이름을 알려 준다)
      const finals = await prisma.perfSheet.findMany({
        where: { year: cycle.year, quarter: cycle.quarter, submittedAt: { not: null } },
        select: { employeeId: true },
      });
      if (finals.length > 0) {
        const emps = await prisma.employee.findMany({
          where: { id: { in: finals.map((f) => f.employeeId) } },
          select: { name: true },
        });
        return NextResponse.json(
          {
            error: `이미 최종 제출한 직원이 있어 초안 마감을 넣을 수 없습니다: ${emps.map((e) => e.name).join(", ")}`,
          },
          { status: 409 }
        );
      }
    }
    const ids = parseEmployeeIds(body?.targetEmployeeIds);
    if (!ids || ids.length === 0) {
      return NextResponse.json({ error: "대상자를 1명 이상 선택해 주세요." }, { status: 400 });
    }
    const found = await prisma.employee.count({ where: { id: { in: ids } } });
    if (found !== ids.length) {
      return NextResponse.json({ error: "존재하지 않는 직원이 포함되어 있습니다." }, { status: 400 });
    }

    // 초안·최종 제출 이력이 있는 직원은 대상에서 뺄 수 없다
    const next = new Set(ids);
    const removed = cycle.targetEmployeeIds.filter((eid) => !next.has(eid));
    if (removed.length > 0) {
      const blocked = await prisma.perfSheet.findMany({
        where: {
          year: cycle.year,
          quarter: cycle.quarter,
          employeeId: { in: removed },
          OR: [{ submittedAt: { not: null } }, { draftSubmittedAt: { not: null } }],
        },
        select: { employeeId: true },
      });
      if (blocked.length > 0) {
        const emps = await prisma.employee.findMany({
          where: { id: { in: blocked.map((b) => b.employeeId) } },
          select: { name: true },
        });
        return NextResponse.json(
          { error: `제출 이력이 있는 직원은 대상에서 뺄 수 없습니다: ${emps.map((e) => e.name).join(", ")}` },
          { status: 409 }
        );
      }
    }

    const beforeDates = {
      submitStart: dateToYmd(cycle.submitStart),
      submitEnd: dateToYmd(cycle.submitEnd),
      draftEnd: cycle.draftEnd ? dateToYmd(cycle.draftEnd) : null,
    };
    const datesChanged = cycleDatesChanged(beforeDates, {
      submitStart,
      submitEnd,
      draftEnd: typeof draftEnd === "string" ? draftEnd : null,
    });
    const draftChanged = (cycle.draftEnd ? dateToYmd(cycle.draftEnd) : null) !== draftEnd;
    const finalChanged = dateToYmd(cycle.submitEnd) !== submitEnd;
    await prisma.perfCycle.update({
      where: { id },
      data: {
        submitStart: ymdToDate(submitStart),
        submitEnd: ymdToDate(submitEnd),
        draftEnd: typeof draftEnd === "string" ? ymdToDate(draftEnd) : null,
        targetEmployeeIds: ids,
        // 마감일을 바꾸면 그 마감의 안내를 다시 보낼 수 있게
        ...(draftChanged ? { draftRemindedAt: null, feedbackRemindedAt: null } : {}),
        ...(finalChanged ? { finalRemindedAt: null } : {}),
        updatedAt: new Date(),
      },
    });
    // 초안 마감을 처음 넣었으면 대상자 전원에게 제출 일정 안내 1회, 아니면 새로 추가된 대상자에게만 회차 등록 알림 1회
    // — 그 밖에 날짜만 바뀌면 보내지 않는다 (실패해도 수정은 성공 — 로그만)
    let notified: number | null = null;
    if (addingDraft) await notifyPerfOpen(id, "schedule");
    else {
      await notifyPerfOpen(id, "update", cycle.targetEmployeeIds);
      // 관리자가 바뀐 일정을 알리기로 했을 때만 (초안 마감을 처음 넣을 때는 위의 일정 안내가 대신한다)
      if (body?.notify === true && datesChanged) {
        const n = await notifyPerfOpen(id, "change", cycle.targetEmployeeIds, beforeDates);
        notified = n > 0 ? n : null;
      }
    }
    return NextResponse.json({ ok: true, notified });
  } catch (error) {
    console.error("PUT /api/performance/cycles/[id] error:", error);
    return NextResponse.json({ error: "회차 수정 실패" }, { status: 500 });
  }
}

// DELETE /api/performance/cycles/[id] — 그 분기에 초안·최종 제출 이력이 없을 때만. 성과표는 지우지 않는다.
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;

    const { id: idRaw } = await params;
    const id = parseId(idRaw);
    if (!id) return NextResponse.json({ error: "잘못된 회차 id입니다." }, { status: 400 });

    const cycle = await prisma.perfCycle.findUnique({ where: { id } });
    if (!cycle) return NextResponse.json({ error: "회차를 찾을 수 없습니다." }, { status: 404 });

    const submittedCount = await prisma.perfSheet.count({
      where: {
        year: cycle.year,
        quarter: cycle.quarter,
        OR: [{ submittedAt: { not: null } }, { draftSubmittedAt: { not: null } }],
      },
    });
    if (submittedCount > 0) {
      return NextResponse.json(
        { error: "제출 이력이 있는 회차는 삭제할 수 없습니다." },
        { status: 409 }
      );
    }

    await prisma.perfCycle.delete({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DELETE /api/performance/cycles/[id] error:", error);
    return NextResponse.json({ error: "회차 삭제 실패" }, { status: 500 });
  }
}
