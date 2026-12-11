"""직원 지각 알림(late_watch) 테스트 — 판단 순수 함수와 _check_attendance_alerts 연동(가짜 DB·가짜 _notify).
DB·네트워크 불필요.

실행: python tests/aggregator/test_late_watch.py   (프로젝트 루트에서, 실패 시 종료 코드 1)

규칙: 본인에게 "근태 확인 요청"을 보낼 때 평가 키에 지각이 있으면 지정한 사람에게도 한 번.
지정 안 함·퇴사·본인이면 보내지 않고, 결근만·조퇴만도 보내지 않는다.
"""

import logging
import os
import sys
from datetime import date, datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "aggregator"))

import aggregator as A  # noqa: E402

KST = timezone(timedelta(hours=9))
RESULTS = []


def check(name, got, expect):
    ok = got == expect
    RESULTS.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}: {got!r}" + ("" if ok else f"  (기대: {expect!r})"))
    return ok


def test_parse():
    check("'7' → 7", A.parse_late_watch_employee_id("7"), 7)
    check("' 7 ' → 7", A.parse_late_watch_employee_id(" 7 "), 7)
    for raw in (None, "", "  ", "abc", "0", "-3", "1.5"):
        check(f"{raw!r} → 지정 안 함", A.parse_late_watch_employee_id(raw), None)
    assert all(RESULTS)


def test_recipient():
    r = A.late_watch_recipient
    check("지각 → 보냄", r(9, True, 1, ["late"]), 9)
    check("지각+조퇴 → 보냄", r(9, True, 1, ["late", "early_leave"]), 9)
    check("결근만 → 안 보냄", r(9, True, 1, ["absent"]), None)
    check("조퇴만 → 안 보냄", r(9, True, 1, ["early_leave"]), None)
    check("지정 안 함 → 안 보냄", r(None, False, 1, ["late"]), None)
    check("퇴사(비활성) → 안 보냄", r(9, False, 1, ["late"]), None)
    check("지각한 본인 → 안 보냄", r(1, True, 1, ["late"]), None)
    assert all(RESULTS)


def test_body():
    ci = datetime(2026, 12, 1, 0, 17, tzinfo=timezone.utc)  # KST 09:17
    wd = date(2026, 12, 1)
    check("본문 기본", A.late_watch_body("HWANG Jinseok", wd, ci, 17),
          "HWANG Jinseok 님의 2026-12-01(화) 근태가 '지각'으로 기록되었습니다. 출근 09:17 (17분 지각)")
    check("지각 분 NULL → 지각 시간 뺌", A.late_watch_body("A", wd, ci, None),
          "A 님의 2026-12-01(화) 근태가 '지각'으로 기록되었습니다. 출근 09:17")
    check("지각 시간 표기", [A.fmt_late_duration(m) for m in (17, 60, 124)], ["17분", "1시간", "2시간 4분"])
    assert all(RESULTS)


class FakeDB:
    def __init__(self, pending, policy, active):
        self.pending = pending
        self.policy = policy
        self.active = active
        self.logged = set()

    def get_pending_attendance_alerts(self):
        return [dict(p) for p in self.pending]

    def get_policy(self, key):
        return self.policy.get(key)

    def is_active_employee(self, eid):
        return eid in self.active

    def get_employee_shift(self, emp_id, today):
        return {"type": "work", "start": "09:00"}

    def try_log_attendance_alert(self, emp_id, work_date, status):
        if (emp_id, work_date) in self.logged:
            return False
        self.logged.add((emp_id, work_date))
        return True


def row(eid, name, is_late, is_early=False, absent=False):
    return {
        "id": eid, "name": name, "email": f"{eid}@x", "work_date": date(2026, 12, 1),
        "auto_status": "absent" if absent else ("late" if is_late else "normal"),
        "is_late": None if absent else is_late, "is_early_leave": None if absent else is_early,
        "check_out": None if absent else datetime(2026, 12, 1, 9, 0, tzinfo=timezone.utc),
        "check_in": None if absent else datetime(2026, 12, 1, 0, 17, tzinfo=timezone.utc),
        "late_minutes": 17 if is_late else None,
    }


def run(db, fail_watch=False):
    a = A.Aggregator.__new__(A.Aggregator)
    a.logger = logging.getLogger("test")
    a.db = db
    sent = []

    def fake_notify(ids, type, title, body, link_page=None):
        if fail_watch and type == "late_watch":
            raise RuntimeError("가짜 실패")
        sent.append((tuple(ids), type, link_page))

    a._notify = fake_notify
    now = datetime(2026, 12, 2, 10, 0, tzinfo=KST)
    a._check_attendance_alerts(now.date(), now)
    return sent


def test_cycle():
    pending = [row(1, "지각", True), row(2, "지각조퇴", True, is_early=True),
               row(3, "조퇴", False, is_early=True), row(4, "결근", False, absent=True), row(9, "관리자", True)]
    db = FakeDB(pending, {"late_watch_employee_id": "9"}, {9})
    sent = run(db)
    watch = [s for s in sent if s[1] == "late_watch"]
    check("지각·지각+조퇴만 지정한 사람에게 (관리자 본인 지각은 제외)",
          watch, [((9,), "late_watch", "attendance-overview")] * 2)
    check("본인 알림 5건 그대로", sum(1 for s in sent if s[1] == "attendance_alert"), 5)
    check("같은 사이클 다시 → 로그로 막혀 0건", run(db), [])

    check("지정 안 함 → late_watch 없음",
          [s for s in run(FakeDB(pending, {}, {9})) if s[1] == "late_watch"], [])
    check("퇴사 → late_watch 없음",
          [s for s in run(FakeDB(pending, {"late_watch_employee_id": "9"}, set())) if s[1] == "late_watch"], [])
    sent = run(FakeDB(pending, {"late_watch_employee_id": "9"}, {9}), fail_watch=True)
    check("지정한 사람 발송 실패 → 본인 알림 5건은 그대로", sum(1 for s in sent if s[1] == "attendance_alert"), 5)
    assert all(RESULTS)


if __name__ == "__main__":
    logging.basicConfig(level=logging.CRITICAL)
    for fn in (test_parse, test_recipient, test_body, test_cycle):
        try:
            fn()
        except AssertionError:
            pass
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} 통과")
    sys.exit(0 if all(RESULTS) else 1)
