"""잔여 연차 마이너스 알림 스윕 시각 게이트 테스트 — aggregator.leave_negative_sweep_slot / _sweep_leave_negative.
DB·네트워크 불필요 (환경 변수가 없으면 HR 을 부르지 않는다).

실행: python tests/aggregator/test_leave_negative_gate.py   (프로젝트 루트에서, 실패 시 종료 코드 1)

규칙: KST 08~20시 사이에 한 시간에 한 번, 밤에는 부르지 않는다.
"""

import logging
import os
import sys
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "aggregator"))

import aggregator as A  # noqa: E402

KST = timezone(timedelta(hours=9))
RESULTS = []


def check(name, got, expect):
    ok = got == expect
    RESULTS.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}: {got}" + ("" if ok else f"  (기대: {expect})"))
    return ok


def k(h, mi=0, d=10):
    return datetime(2026, 12, d, h, mi, tzinfo=KST)


def test_slot():
    check("07:59 → 부르지 않음", A.leave_negative_sweep_slot(k(7, 59)), None)
    check("08:00 → 08시 칸", A.leave_negative_sweep_slot(k(8)), (k(8).date(), 8))
    check("20:59 → 20시 칸", A.leave_negative_sweep_slot(k(20, 59)), (k(20).date(), 20))
    check("21:00 → 부르지 않음", A.leave_negative_sweep_slot(k(21)), None)
    check("03:00 → 부르지 않음", A.leave_negative_sweep_slot(k(3)), None)
    assert all(RESULTS)


class FixedDT(datetime):
    fixed = None

    @classmethod
    def now(cls, tz=None):
        return cls.fixed.astimezone(tz) if tz else cls.fixed


def test_hourly_once():
    a = A.Aggregator.__new__(A.Aggregator)
    a.logger = logging.getLogger("test")
    a._last_leave_negative_sweep_slot = None
    calls = []
    real_urlopen = A.urllib.request.urlopen
    A.urllib.request.urlopen = lambda *x, **kw: calls.append(x) or (_ for _ in ()).throw(OSError("가짜"))
    old_env = {k_: os.environ.get(k_) for k_ in ("HR_INTERNAL_URL", "INTERNAL_API_TOKEN")}
    os.environ["HR_INTERNAL_URL"] = "http://hr.invalid"
    os.environ["INTERNAL_API_TOKEN"] = "t"
    A.datetime = FixedDT
    try:
        for t in (k(9, 0), k(9, 30), k(9, 59), k(10, 1), k(22, 0), k(23, 0), k(8, 0, d=11)):
            FixedDT.fixed = t
            a._sweep_leave_negative()
    finally:
        A.datetime = datetime
        A.urllib.request.urlopen = real_urlopen
        for k_, v in old_env.items():
            if v is None:
                os.environ.pop(k_, None)
            else:
                os.environ[k_] = v
    check("09:00·09:30·09:59·10:01·22:00·23:00·다음 날 08:00 → 3번 호출(09·10·다음 날 08)", len(calls), 3)
    assert all(RESULTS)


if __name__ == "__main__":
    logging.basicConfig(level=logging.CRITICAL)
    for fn in (test_slot, test_hourly_once):
        try:
            fn()
        except AssertionError:
            pass
    print(f"\n{sum(RESULTS)}/{len(RESULTS)} 통과")
    sys.exit(0 if all(RESULTS) else 1)
