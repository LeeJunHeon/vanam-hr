"""기존 지각 행의 지각 분 채우기 테스트 — day_rules.backfill_late_minutes(순수 함수)와
aggregator._fill_late_minutes(가짜 DB). DB·네트워크 불필요.

실행: python tests/aggregator/test_late_minutes.py   (프로젝트 루트에서, 실패 시 종료 코드 1)

규칙: 저장된 check_in(분 절삭)과 그날 판정 맥락의 기준 출근 시각(반차 등 유효 근무 구간이면 그 구간의
기준 출근, 아니면 시프트 시작)의 차이(분). 유예는 빼지 않는다. 0 이하·맥락 없음 → 0.
late_minutes 만 쓰고 다른 컬럼은 바꾸지 않는다. presence_raw 는 읽지 않는다.
"""

import logging
import os
import sys
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "aggregator"))

import aggregator as A  # noqa: E402
from day_rules import backfill_late_minutes, build_judge_ctx  # noqa: E402

KST = timezone(timedelta(hours=9))
UTC = timezone.utc
CUTOFF = 4
WD = date(2026, 9, 29)
NOW = datetime(2026, 10, 5, 12, 0, tzinfo=KST)
SHIFT = {"patternName": "주간", "start": "09:00", "end": "18:00", "type": "day"}
OFF = {"patternName": "주간", "start": None, "end": None, "type": "off"}


def k(h, mi=0, s=0, d=WD):
    return datetime(d.year, d.month, d.day, h, mi, s, tzinfo=KST)


def leave(ci, co):
    return {"category_id": 41, "category_type": "leave", "corrected_check_in": ci, "corrected_check_out": co}


def ctx(requests=(), shift=SHIFT, holiday=False, grace_in=10):
    return build_judge_ctx(list(requests), shift, WD, CUTOFF, holiday, NOW, grace_in_minutes=grace_in)


RESULTS = []


def check(name, got, expect):
    ok = got == expect
    RESULTS.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}: {got}" + ("" if ok else f"  (기대: {expect})"))
    return ok


def test_pure():
    check("시프트 09:00·09:15 → 15분", backfill_late_minutes(k(9, 15), ctx()), 15)
    check("초는 버림 09:15:59 → 15분", backfill_late_minutes(k(9, 15, 59), ctx()), 15)
    check("유예 빼지 않음(유예 10·09:11) → 11분", backfill_late_minutes(k(9, 11), ctx(grace_in=10)), 11)
    check("유예 안에 든 출근(09:05)도 계산값 그대로 5분", backfill_late_minutes(k(9, 5), ctx()), 5)
    check("UTC 로 읽힌 check_in(00:20Z = 09:20 KST) → 20분",
          backfill_late_minutes(datetime(2026, 9, 29, 0, 20, tzinfo=UTC), ctx()), 20)
    am = [leave(k(9), k(13))]
    check("오전반차 뒤 13:25 → 구간 기준 13:00 대비 25분", backfill_late_minutes(k(13, 25), ctx(am)), 25)
    pm = [leave(k(13), k(18))]
    check("오후반차 날 09:20 → 시프트 시작 대비 20분", backfill_late_minutes(k(9, 20), ctx(pm)), 20)
    check("0 이하(08:55) → 0", backfill_late_minutes(k(8, 55), ctx()), 0)
    check("정각(09:00:30) → 0", backfill_late_minutes(k(9, 0, 30), ctx()), 0)
    check("check_in 없음 → 0", backfill_late_minutes(None, ctx()), 0)
    check("맥락 없음 → 0", backfill_late_minutes(k(9, 30), None), 0)
    check("휴무 시프트 → 0", backfill_late_minutes(k(9, 30), ctx(shift=OFF)), 0)
    check("시프트 미배정 → 0", backfill_late_minutes(k(9, 30), ctx(shift=None)), 0)
    check("공휴일 → 0", backfill_late_minutes(k(9, 30), ctx(holiday=True)), 0)
    check("시프트 시각 깨짐 → 0",
          backfill_late_minutes(k(9, 30), ctx(shift={**SHIFT, "start": "9시"})), 0)
    check("휴가가 시프트 전체를 덮음 → 0", backfill_late_minutes(k(9, 30), ctx([leave(k(9), k(18))])), 0)
    assert all(RESULTS)


class FakeDB:
    """_fill_late_minutes 가 쓰는 함수만. 행은 id -> dict."""

    def __init__(self, rows, shift=SHIFT, requests=None, fail_ctx=()):
        self.rows = rows
        self.shift = shift
        self.requests = requests or {}
        self.fail_ctx = set(fail_ctx)
        self.presence_reads = 0

    def get_late_minutes_targets(self, before, limit):
        out = [
            {"id": i, "employee_id": r["employee_id"], "work_date": r["work_date"], "check_in": r["check_in"]}
            for i, r in sorted(self.rows.items())
            if r["is_late"] is True and r.get("late_minutes") is None and r["work_date"] < before
        ]
        return out[:limit]

    def get_holiday(self, wd):
        return None

    def get_active_requests(self, emp, wd):
        return [dict(r) for r in self.requests.get((emp, wd), [])]

    def get_employee_shift(self, emp, wd):
        if emp in self.fail_ctx:
            raise RuntimeError("시프트 조회 실패")
        return dict(self.shift)

    def get_presence_raw_by_work_date(self, *a):
        self.presence_reads += 1
        return []

    def set_late_minutes(self, daily_id, minutes):
        r = self.rows[daily_id]
        if r["is_late"] is not True or r.get("late_minutes") is not None:
            return False
        r["late_minutes"] = minutes
        return True


def make(db):
    a = A.Aggregator.__new__(A.Aggregator)
    a.db = db
    a.logger = logging.getLogger("test")
    return a


def test_fill():
    today = date(2026, 10, 5)
    base = {"check_out": k(18, 30), "work_minutes": 555, "auto_status": "late", "is_early_leave": False,
            "is_overridden": False}
    rows = {
        1: {**base, "employee_id": 1, "work_date": WD, "check_in": k(9, 15), "is_late": True},
        2: {**base, "employee_id": 2, "work_date": WD, "check_in": k(13, 25), "is_late": True},
        3: {**base, "employee_id": 3, "work_date": WD, "check_in": k(8, 50), "is_late": True},   # 0 이하
        4: {**base, "employee_id": 4, "work_date": WD, "check_in": k(9, 40), "is_late": True},   # 맥락 예외
        5: {**base, "employee_id": 5, "work_date": WD, "check_in": k(9, 40), "is_late": False},  # 대상 아님
        6: {**base, "employee_id": 6, "work_date": WD, "check_in": k(9, 40), "is_late": True,
            "late_minutes": 7},                                                                    # 이미 있음
        7: {**base, "employee_id": 7, "work_date": today, "check_in": k(9, 40, d=today),
            "is_late": True},                                                                      # 오늘
        8: {**base, "employee_id": 8, "work_date": WD, "check_in": k(9, 30), "is_late": True,
            "is_overridden": True, "override_source": "manual"},                                  # 수동 행도 분만
    }
    before = {i: dict(r) for i, r in rows.items()}
    db = FakeDB(rows, requests={(2, WD): [leave(k(9), k(13))]}, fail_ctx={4})
    n = make(db)._fill_late_minutes(today, CUTOFF, NOW)
    got = {i: r.get("late_minutes") for i, r in rows.items()}
    check("채운 건수", n, 5)
    check("지각 분", got, {1: 15, 2: 25, 3: 0, 4: 0, 5: None, 6: 7, 7: None, 8: 30})
    changed = {
        i: sorted(c for c in set(r) | set(before[i]) if r.get(c) != before[i].get(c))
        for i, r in rows.items()
    }
    check("late_minutes 외 컬럼은 그대로",
          {i: c for i, c in changed.items() if c and c != ["late_minutes"]}, {})
    check("presence_raw 를 읽지 않음", db.presence_reads, 0)
    check("다시 돌리면 대상 없음", make(db)._fill_late_minutes(today, CUTOFF, NOW), 0)

    # 한 사이클 최대 200건
    many = {i: {**base, "employee_id": 100 + i, "work_date": WD, "check_in": k(9, 20), "is_late": True}
            for i in range(250)}
    db = FakeDB(many)
    check("사이클당 최대 200건", make(db)._fill_late_minutes(today, CUTOFF, NOW), 200)
    check("남은 50건은 다음 사이클", make(db)._fill_late_minutes(today, CUTOFF, NOW), 50)
    assert all(RESULTS)


if __name__ == "__main__":
    logging.basicConfig(level=logging.CRITICAL)
    for fn in (test_pure, test_fill):
        try:
            fn()
        except AssertionError:
            pass
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} 통과")
    sys.exit(0 if all(RESULTS) else 1)
