"""psycopg2 DB 연결/쿼리. autocommit=True 패턴으로 트랜잭션 누수 차단."""

from datetime import date, datetime, timedelta, timezone
from typing import Optional

import psycopg2
from psycopg2.extras import RealDictCursor

from day_rules import (
    LIVE_STATUSES,
    is_research_meeting_day,
    resolve_shift_point,
    work_date_for,
)


class Database:
    def __init__(self, host: str, port: int, dbname: str, user: str, password: str):
        self.conn_params = {
            "host": host,
            "port": port,
            "dbname": dbname,
            "user": user,
            "password": password,
        }
        self.conn = None
        self._connect()

    def _connect(self):
        """연결 + autocommit=True + 세션 timezone Asia/Seoul."""
        if self.conn:
            try:
                self.conn.close()
            except Exception:
                pass
        self.conn = psycopg2.connect(**self.conn_params)
        self.conn.autocommit = True

        with self.conn.cursor() as c:
            c.execute("SET TIME ZONE 'Asia/Seoul'")

    def _ensure_connected(self):
        """매 쿼리 전 ping. 끊겼으면 재연결."""
        try:
            with self.conn.cursor() as c:
                c.execute("SELECT 1")
        except psycopg2.Error:
            self._connect()

    def get_policy(self, key: str) -> Optional[str]:
        """hr.policy_settings에서 단일 정책 값 조회."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                "SELECT value FROM hr.policy_settings WHERE key = %s",
                (key,),
            )
            row = c.fetchone()
            return row[0] if row else None

    def get_active_employees(self) -> list[dict]:
        """활성 직원 목록. {id, employee_no, name, email}.

        hr.employees 실제 컬럼명은 employee_no (code 아님).
        email은 끊김 알림 발송에 사용(없으면 알림 스킵).
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT id, employee_no, name, email
                FROM hr.employees
                WHERE is_active = true
                ORDER BY id
                """
            )
            return [dict(r) for r in c.fetchall()]

    def get_presence_raw_by_work_date(
        self,
        employee_id: int,
        work_date: date,
        cutoff_hour: int,
    ) -> list[dict]:
        """특정 work_date의 presence_raw 모두. checked_at 오름차순.

        work_date 귀속 규칙 (cutoff_hour=4 기준):
        - 5/26 04:00 ~ 5/27 03:59:59 → work_date=5/26
        - 5/27 04:00 ~ 5/28 03:59:59 → work_date=5/27

        반환: [{checked_at: datetime, status: 'online'|'offline'}, ...]
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT checked_at, status
                FROM hr.presence_raw
                WHERE employee_id = %s
                  AND CASE
                      WHEN EXTRACT(HOUR FROM (checked_at AT TIME ZONE 'Asia/Seoul')) < %s
                      THEN ((checked_at AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '1 day')::date
                      ELSE (checked_at AT TIME ZONE 'Asia/Seoul')::date
                  END = %s
                ORDER BY checked_at ASC, id ASC
                """,
                (employee_id, cutoff_hour, work_date),
            )
            return [dict(r) for r in c.fetchall()]

    def get_work_date_kst(self, cutoff_hour: int) -> date:
        """현재 시각의 work_date 반환 (cutoff_hour 이전이면 전일로 귀속).

        예: cutoff_hour=4 일 때
        - 03:59 → 어제 work_date
        - 04:00 → 오늘 work_date (정확히 4시 정각부터 새 날)
        - 23:59 → 오늘 work_date

        야간 근무자가 새벽까지 일하는 케이스를 위한 정책.
        """
        # 계산은 day_rules.work_date_for (웹 kst-date.ts 와 같은 규칙 — npm run parity)
        return work_date_for(datetime.now(timezone.utc), cutoff_hour)

    def get_employee_shift(
        self,
        employee_id: int,
        work_date: date,
    ) -> Optional[dict]:
        """직원의 work_date 기준 시프트 schedule point 반환.

        employee_shifts에서 (start_date <= work_date) AND (end_date IS NULL OR end_date >= work_date)
        인 row를 찾고, 그 패턴의 schedule에서 (work_date - start_date).days % cycle_days
        인덱스의 point를 반환.

        반환: {patternId, patternName, dayIndex, start: 'HH:MM' | None, end: 'HH:MM' | None, type: str} or None
        - type='off' 또는 start/end가 None이면 그 날은 휴무 — 호출자가 판정
        - 매칭되는 시프트가 없으면 None (시프트 미배정)
        - 연구미팅 참여자이고 그날이 미팅일이면 근무일 point에 한해 09~18 등 정책 시간으로
          대체 (patternName='연구 미팅'). 휴무(off)/미배정은 대체하지 않는다.
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT es.pattern_id, sp.name AS pattern_name,
                       es.start_date, sp.cycle_days, sp.schedule,
                       e.attends_research_meeting
                FROM hr.employee_shifts es
                JOIN hr.shift_patterns sp ON sp.id = es.pattern_id
                JOIN hr.employees e ON e.id = es.employee_id
                WHERE es.employee_id = %s
                  AND es.start_date <= %s
                  AND (es.end_date IS NULL OR es.end_date >= %s)
                  AND sp.is_active = true
                ORDER BY es.start_date DESC
                LIMIT 1
                """,
                (employee_id, work_date, work_date),
            )
            row = c.fetchone()
            if not row:
                return None

            pattern_id = row["pattern_id"]
            pattern_name = row["pattern_name"]
            start_date = row["start_date"]
            cycle_days = row["cycle_days"]
            schedule = row["schedule"]

            # 배정 시작일이 속한 주의 월요일 기준 (경과일 % cycle_days) 번째 point
            # — day_rules.resolve_shift_point (웹 shift-schedule.ts 와 같은 규칙, npm run parity)
            point = resolve_shift_point(start_date, cycle_days, schedule, work_date)
            if point is None:
                return None
            day_offset = point.get("dayIndex")

            # 연구미팅 대체 — 우선순위: 휴가/신청(상위 레이어) > 시프트 휴무(off) > 연구미팅 > 일반 패턴.
            # 근무일 point일 때만 대체한다. off/미배정 경로는 기존 반환을 그대로 유지.
            is_work_point = (
                point.get("type") != "off" and point.get("start") and point.get("end")
            )
            if is_work_point and row["attends_research_meeting"]:
                rm = self._get_research_meeting_if_day(work_date)
                if rm is not None:
                    start_t, end_t = rm
                    return {
                        "patternId": pattern_id,
                        "patternName": "연구 미팅",  # 로그 shift= 라벨에 그대로 노출됨
                        "dayIndex": day_offset,
                        "start": start_t,
                        "end": end_t,
                        "type": point.get("type", "day"),
                    }

            return {
                "patternId": pattern_id,
                "patternName": pattern_name,
                "dayIndex": day_offset,
                "start": point.get("start"),
                "end": point.get("end"),
                "type": point.get("type", "day"),
            }

    def _get_research_meeting_if_day(self, work_date: date) -> Optional[tuple[str, str]]:
        """work_date가 연구미팅일이면 (start, end) 'HH:MM' 반환, 아니면 None.

        policy_settings의 research_meeting_* 5키로 판정한다. 키 누락/파싱 실패는
        기능 비활성(None)으로 처리하고 예외를 전파하지 않는다.
        lib/researchMeeting.ts의 isResearchMeetingDay와 판정이 동일해야 한다.
        """
        try:
            self._ensure_connected()
            with self.conn.cursor(cursor_factory=RealDictCursor) as c:
                c.execute(
                    """
                    SELECT key, value
                    FROM hr.policy_settings
                    WHERE key LIKE 'research_meeting_%%'
                    """
                )
                settings = {r["key"]: r["value"] for r in c.fetchall()}

            weekday = int(settings["research_meeting_weekday"])
            interval = int(settings["research_meeting_interval_weeks"])
            anchor = datetime.strptime(
                settings["research_meeting_anchor_date"], "%Y-%m-%d"
            ).date()
            start_t = settings["research_meeting_start"]
            end_t = settings["research_meeting_end"]
            if interval < 1 or not start_t or not end_t:
                return None
        except Exception:
            return None

        # 판정은 day_rules.is_research_meeting_day (웹 researchMeeting.ts 와 같은 규칙, npm run parity)
        return (start_t, end_t) if is_research_meeting_day(work_date, weekday, interval, anchor) else None

    def get_pending_attendance_alerts(self) -> list[dict]:
        """직전 근무일이 비정상(지각·조퇴·결근)이고 아직 알림을 안 보낸 활성 직원 목록.

        - 직전 근무일 = 오늘(KST) 이전, 공휴일 아님, 평가(auto_status)가 있는 가장 최근 행.
          구분(category)이 있는 날도 포함한다 — 종일 휴가 날은 정상이라 메일이 가지 않고,
          반차 + 결근, 오전 지각 + 오후 외근 같은 날은 메일이 간다.
        - 비정상 = 평가 키 기준(day_rules.eval_keys / 웹 evalKeys 와 같음):
          지각·조퇴 플래그가 하나라도 있으면 플래그(+ auto_status absent),
          둘 다 NULL 인 옛 행은 auto_status (absent/late/early_leave).
        - daily_attendance_alert_log에 (employee_id, work_date)가 이미 있으면 제외.

        반환: [{id, name, email, work_date(date), auto_status, is_late, is_early_leave, check_out,
               check_in, late_minutes}, ...]  — check_in·late_minutes 는 직원 지각 알림(late_watch) 본문용
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT e.id, e.name, e.email,
                       sub.work_date, sub.auto_status,
                       sub.is_late, sub.is_early_leave, sub.check_out,
                       sub.check_in, sub.late_minutes
                FROM hr.employees e
                JOIN LATERAL (
                    SELECT d.work_date, d.auto_status,
                           d.is_late, d.is_early_leave, d.check_out,
                           d.check_in, d.late_minutes
                    FROM hr.attendance_daily d
                    WHERE d.employee_id = e.id
                      AND d.auto_status IS NOT NULL
                      AND d.work_date < CURRENT_DATE
                      AND NOT EXISTS (
                          SELECT 1 FROM hr.holidays h
                          WHERE h.holiday_date = d.work_date
                      )
                    ORDER BY d.work_date DESC
                    LIMIT 1
                ) sub ON true
                WHERE e.is_active = true
                  AND e.email IS NOT NULL
                  AND (
                        ((sub.is_late IS NOT NULL OR sub.is_early_leave IS NOT NULL)
                          AND (COALESCE(sub.is_late, false)
                               OR COALESCE(sub.is_early_leave, false)
                               OR sub.auto_status = 'absent'))
                     OR (sub.is_late IS NULL AND sub.is_early_leave IS NULL
                          AND sub.auto_status IN ('absent', 'late', 'early_leave'))
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM hr.daily_attendance_alert_log l
                      WHERE l.employee_id = e.id
                        AND l.work_date = sub.work_date
                  )
                ORDER BY e.id
                """
            )
            return [dict(r) for r in c.fetchall()]

    def is_active_employee(self, employee_id: int) -> bool:
        """재직(is_active) 직원인지 — 없는 id 면 False."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                "SELECT 1 FROM hr.employees WHERE id = %s AND is_active = true",
                (employee_id,),
            )
            return c.fetchone() is not None

    def try_log_attendance_alert(
        self,
        employee_id: int,
        work_date: date,
        auto_status: str,
    ) -> bool:
        """발송 기록 INSERT. 새로 기록되면 True(발송해도 됨),
        이미 있으면(UNIQUE 충돌) False(이미 보냄 → 발송 금지).

        '로그 먼저 → 성공 시 발송' 패턴으로 중복 발송을 원천 차단한다.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                INSERT INTO hr.daily_attendance_alert_log
                    (employee_id, work_date, auto_status)
                VALUES (%s, %s, %s)
                ON CONFLICT (employee_id, work_date) DO NOTHING
                RETURNING id
                """,
                (employee_id, work_date, auto_status),
            )
            row = c.fetchone()
            return row is not None

    def try_log_prestart_alert(self, employee_id: int, work_date: date) -> bool:
        """발송 기록 INSERT. 새로 기록되면 True(발송 가능), UNIQUE 충돌이면 False(이미 보냄).

        daily_attendance_alert_log와 별도 테이블 — 그쪽은 UNIQUE(employee_id, work_date)를
        '전일 비정상 알림'이 쓰고 있어 재사용하면 서로 막힌다.
        try_log_attendance_alert와 동일한 '로그 먼저 → 성공 시 발송' 패턴.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                INSERT INTO hr.shift_prestart_alert_log
                    (employee_id, work_date)
                VALUES (%s, %s)
                ON CONFLICT (employee_id, work_date) DO NOTHING
                RETURNING id
                """,
                (employee_id, work_date),
            )
            row = c.fetchone()
            return row is not None

    def has_presence_on_work_date(
        self,
        employee_id: int,
        work_date: date,
        cutoff_hour: int,
    ) -> bool:
        """해당 work_date 창에 presence_raw 기록이 하나라도 있으면 True.

        work_date 귀속 규칙은 get_presence_raw_by_work_date와 동일(cutoff_hour 기준).
        전체 행을 가져오지 않는 가벼운 EXISTS 용도.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                SELECT 1
                FROM hr.presence_raw
                WHERE employee_id = %s
                  AND CASE
                      WHEN EXTRACT(HOUR FROM (checked_at AT TIME ZONE 'Asia/Seoul')) < %s
                      THEN ((checked_at AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '1 day')::date
                      ELSE (checked_at AT TIME ZONE 'Asia/Seoul')::date
                  END = %s
                LIMIT 1
                """,
                (employee_id, cutoff_hour, work_date),
            )
            return c.fetchone() is not None

    def get_auto_approved_request(
        self,
        employee_id: int,
        work_date: date,
    ) -> Optional[dict]:
        """캘린더에서 자동 등록된 attendance_request 조회 (Phase 6-2B 보정용).

        work_date가 start_date~end_date 범위에 들어가는 가장 최근 요청 반환.
        external_source='google_calendar' AND status='auto_approved' 만 대상.

        반환: {
            'id': int,
            'category_id': int,
            'start_date': date,
            'end_date': date,
            'corrected_check_in': datetime or None,     # 종일 일정은 None
            'corrected_check_out': datetime or None,
            'reason': str,
          } 또는 None (없을 때)
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                SELECT id, category_id, start_date, end_date,
                       corrected_check_in, corrected_check_out, reason
                FROM hr.attendance_requests
                WHERE employee_id = %s
                  AND status = 'auto_approved'
                  AND external_source = 'google_calendar'
                  AND start_date <= %s
                  AND end_date >= %s
                ORDER BY requested_at DESC
                LIMIT 1
                """,
                (employee_id, work_date, work_date),
            )
            row = c.fetchone()
            if row is None:
                return None
            return {
                "id": row[0],
                "category_id": row[1],
                "start_date": row[2],
                "end_date": row[3],
                "corrected_check_in": row[4],
                "corrected_check_out": row[5],
                "reason": row[6],
            }

    def get_active_requests(self, employee_id, work_date):
        """그날 겹치는 모든 유효 근태 요청(소스 무관) 반환.
        status IN (approved, auto_approved, auto_delegated),
        start_date <= work_date <= end_date.
        없으면 [].
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT r.id, r.category_id,
                       c.code AS category_code, c.type AS category_type,
                       r.corrected_check_in, r.corrected_check_out,
                       r.reason, r.external_source, r.requested_at
                FROM hr.attendance_requests r
                JOIN hr.attendance_categories c ON c.id = r.category_id
                WHERE r.employee_id = %s
                  AND r.status = ANY(%s)
                  AND r.start_date <= %s
                  AND r.end_date >= %s
                ORDER BY r.requested_at ASC
                """,
                (employee_id, list(LIVE_STATUSES), work_date, work_date),
            )
            return [dict(r) for r in c.fetchall()]

    def upsert_attendance_daily(
        self,
        employee_id: int,
        work_date: date,
        check_in: Optional[datetime],
        check_out: Optional[datetime],
        work_minutes: Optional[int],
        auto_status: Optional[str] = None,
        category_id: Optional[int] = None,        # Phase 6-2B: 캘린더 보정 카테고리
        is_overridden: bool = False,              # Phase 6-2B: 캘린더 보정이면 True
        override_source: Optional[str] = None,    # Phase 6-2L+ C: 'calendar' | 'manual' | None
        is_late: Optional[bool] = None,           # 지각 그림자 플래그 (None=미판정)
        is_early_leave: Optional[bool] = None,    # 조퇴 그림자 플래그 (None=미판정)
        late_minutes: Optional[int] = None,       # 지각 분 (judge_day — 0=지각 아님, None=미판정)
    ) -> Optional[int]:
        """attendance_daily UPSERT.

        auto_status: 자동 판정 결과 ('normal', 'absent' 등 또는 None).
        category_id: Phase 6-2B 캘린더 보정 시 카테고리 (ANNUAL, BUSINESS_TRIP 등).
        is_overridden: True면 이번 INSERT 자체가 is_overridden=true로 박힘.
        override_source: 보정 출처 — 'calendar'면 다음 사이클에 자기 자신을 갱신 가능,
                        'manual'(또는 NULL+is_overridden=true)이면 보호.

        WHERE 절 (Phase 6-2L+ C):
          - is_overridden=false → 일반 갱신 (기존 동작)
          - override_source='calendar' → 캘린더 보정 행은 매 사이클 재갱신 허용
            (캘린더 일정의 사후 수정이 근태에 반영되도록)
          - 그 외(수동정정, override_source='manual') → 보호
        반환: 새/갱신된 row id. WHERE 절에 막혀 변경 없으면 None.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                INSERT INTO hr.attendance_daily
                    (employee_id, work_date, check_in, check_out, work_minutes,
                     auto_status, category_id, is_overridden, override_source,
                     is_late, is_early_leave, late_minutes,
                     created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW(), NOW())
                ON CONFLICT (employee_id, work_date)
                DO UPDATE SET
                    check_in = EXCLUDED.check_in,
                    check_out = EXCLUDED.check_out,
                    work_minutes = EXCLUDED.work_minutes,
                    auto_status = EXCLUDED.auto_status,
                    category_id = EXCLUDED.category_id,
                    is_overridden = EXCLUDED.is_overridden,
                    override_source = EXCLUDED.override_source,
                    is_late = EXCLUDED.is_late,
                    is_early_leave = EXCLUDED.is_early_leave,
                    late_minutes = EXCLUDED.late_minutes,
                    updated_at = NOW()
                WHERE hr.attendance_daily.is_overridden = false
                   OR hr.attendance_daily.override_source = 'calendar'
                RETURNING id
                """,
                (employee_id, work_date, check_in, check_out, work_minutes,
                 auto_status, category_id, is_overridden, override_source,
                 is_late, is_early_leave, late_minutes),
            )
            row = c.fetchone()
            return row[0] if row else None

    def get_daily_for_backfill(self, employee_id: int, work_date: date):
        """부분 백필 판정용 현재 daily 행 조회. 없으면 None."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                SELECT check_in, check_out, original_check_in, original_check_out,
                       is_overridden, override_source
                FROM hr.attendance_daily
                WHERE employee_id = %s AND work_date = %s
                """,
                (employee_id, work_date),
            )
            row = c.fetchone()
            if row is None:
                return None
            return {
                "check_in": row[0], "check_out": row[1],
                "original_check_in": row[2], "original_check_out": row[3],
                "is_overridden": row[4], "override_source": row[5],
            }

    def get_daily_check_in(self, employee_id: int, work_date: date) -> Optional[datetime]:
        """해당 (employee_id, work_date) attendance_daily 행의 check_in 반환. 없으면 None."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                SELECT check_in
                FROM hr.attendance_daily
                WHERE employee_id = %s AND work_date = %s
                """,
                (employee_id, work_date),
            )
            row = c.fetchone()
            return row[0] if row else None

    def get_last_presence_status(self, employee_id: int, before=None) -> Optional[dict]:
        """직원의 가장 최근 presence_raw 전환 1건 {status, checked_at} 반환. 없으면 None.
        before(tz-aware datetime)가 주어지면 checked_at < before 범위에서 조회.
        용도: 04:00 경계를 넘어 연결이 유지된 기기(당일 전환 기록 0건) 감지."""
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            if before is None:
                c.execute(
                    """
                    SELECT status, checked_at FROM hr.presence_raw
                    WHERE employee_id = %s
                    ORDER BY checked_at DESC LIMIT 1
                    """,
                    (employee_id,),
                )
            else:
                c.execute(
                    """
                    SELECT status, checked_at FROM hr.presence_raw
                    WHERE employee_id = %s AND checked_at < %s
                    ORDER BY checked_at DESC LIMIT 1
                    """,
                    (employee_id, before),
                )
            row = c.fetchone()
            return dict(row) if row else None

    def backfill_missing_side_update(
        self, employee_id: int, work_date: date,
        check_in, check_out, work_minutes, auto_status,
        is_late: Optional[bool] = None, is_early_leave: Optional[bool] = None,
        late_minutes: Optional[int] = None,
    ):
        """manual 정정 행의 '안 고친 NULL 쪽'만 채우는 좁은 UPDATE.
        COALESCE로 이미 값이 있는 쪽은 유지, 다중 가드로 정정된 쪽/이미 채워진 쪽은 절대 안 건드림.
        변경된 행 id 반환, 가드에 막히면 None."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                UPDATE hr.attendance_daily
                SET check_in = COALESCE(check_in, %s),
                    check_out = COALESCE(check_out, %s),
                    work_minutes = %s,
                    auto_status = %s,
                    is_late = %s,
                    is_early_leave = %s,
                    late_minutes = %s,
                    updated_at = NOW()
                WHERE employee_id = %s AND work_date = %s
                  AND is_overridden = true AND override_source = 'manual'
                  AND (
                        (original_check_out IS NULL AND check_out IS NULL AND check_in IS NOT NULL)
                     OR (original_check_in  IS NULL AND check_in  IS NULL AND check_out IS NOT NULL)
                      )
                RETURNING id
                """,
                (check_in, check_out, work_minutes, auto_status,
                 is_late, is_early_leave, late_minutes, employee_id, work_date),
            )
            row = c.fetchone()
            return row[0] if row else None

    def has_correction_for_side(self, employee_id: int, work_date: date, side: str) -> bool:
        """승인된 근태정정 요청이 해당 면(in/out)의 시각을 지정했는지.

        지정했다면 그 면은 '사람 영역'이므로 자유면 지속 추적 대상에서 제외한다.
        (요청에는 corrected_check_out이 있는데 행의 original_check_out은 아직 NULL로
         남은 희귀 케이스를 막는 가드 — 이 경우 기존 one-shot 백필만 동작해야 한다.)
        """
        # col은 아래 화이트리스트 2값에서만 나온다 — 외부 입력이 SQL에 섞이지 않는다.
        col = "corrected_check_in" if side == "in" else "corrected_check_out"
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                f"""
                SELECT 1
                FROM hr.attendance_requests r
                JOIN hr.attendance_categories c ON c.id = r.category_id
                WHERE r.employee_id = %s
                  AND c.code = 'CORRECTION'
                  AND r.status = ANY(%s)
                  AND r.start_date <= %s
                  AND r.end_date >= %s
                  AND r.{col} IS NOT NULL
                LIMIT 1
                """,
                (employee_id, list(LIVE_STATUSES), work_date, work_date),
            )
            return c.fetchone() is not None

    def sync_free_side_update(
        self, employee_id: int, work_date: date, free_side: str,
        check_in, check_out, work_minutes, auto_status,
        is_late, is_early_leave, late_minutes=None,
    ):
        """반대편이 사람 정정으로 확정된 행에서, 자유면을 raw 계산값으로 동기화.

        SET 절에 자유면과 파생값만 포함 — 사람이 고친 면은 SQL 레벨에서 접근 불가다
        (컬럼 자체가 UPDATE 문에 등장하지 않으므로 어떤 인자를 넘겨도 덮이지 않는다).
        WHERE 가드로 '반대편이 사람 정정(original NOT NULL) + 이 면은 자유면(original NULL)'
        을 다시 확인한다 — 그 사이 사람이 2차 정정했다면 0행 갱신되고 None을 반환한다.

        backfill_missing_side_update와 달리 COALESCE를 쓰지 않는다: 자유면은 이미 값이
        있어도 raw 기준으로 계속 따라가야 하고, None으로 되돌아가는 것도 허용한다.
        변경된 행 id 반환, 가드에 막히면 None.
        """
        self._ensure_connected()
        if free_side == "out":
            sql = """
                UPDATE hr.attendance_daily
                SET check_out = %s,
                    work_minutes = %s,
                    auto_status = %s,
                    is_late = %s,
                    is_early_leave = %s,
                    late_minutes = %s,
                    updated_at = NOW()
                WHERE employee_id = %s AND work_date = %s
                  AND is_overridden = true AND override_source = 'manual'
                  AND original_check_in IS NOT NULL
                  AND original_check_out IS NULL
                RETURNING id
                """
            free_val = check_out
        else:
            sql = """
                UPDATE hr.attendance_daily
                SET check_in = %s,
                    work_minutes = %s,
                    auto_status = %s,
                    is_late = %s,
                    is_early_leave = %s,
                    late_minutes = %s,
                    updated_at = NOW()
                WHERE employee_id = %s AND work_date = %s
                  AND is_overridden = true AND override_source = 'manual'
                  AND original_check_out IS NOT NULL
                  AND original_check_in IS NULL
                RETURNING id
                """
            free_val = check_in
        with self.conn.cursor() as c:
            c.execute(
                sql,
                (free_val, work_minutes, auto_status, is_late, is_early_leave, late_minutes,
                 employee_id, work_date),
            )
            row = c.fetchone()
            return row[0] if row else None

    def set_manual_row_category(
        self, employee_id: int, work_date: date, category_id: int
    ) -> Optional[int]:
        """수동 정정으로 잠긴 행의 category_id 만 맞춘다.

        시각·상태·지각/조퇴 플래그·보정 출처·메모는 SET 절에 없어 절대 바뀌지 않는다.
        이미 같은 값이면 갱신하지 않는다(updated_at 불필요 갱신 방지).
        변경된 행 id 반환, 가드에 막히면 None.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                UPDATE hr.attendance_daily
                SET category_id = %s,
                    updated_at = NOW()
                WHERE employee_id = %s AND work_date = %s
                  AND is_overridden = true
                  AND coalesce(override_source, '') <> 'calendar'
                  AND category_id IS DISTINCT FROM %s
                RETURNING id
                """,
                (category_id, employee_id, work_date, category_id),
            )
            row = c.fetchone()
            return row[0] if row else None

    def cleanup_request_trace_row(self, employee_id: int, work_date: date) -> Optional[str]:
        """신청(정정 제외)이 없는 날의 '요청 흔적 행' 삭제.

        요청 흔적 행 = is_overridden=true AND override_source='calendar' AND 출퇴근 NULL
                       AND 미확정 AND status_reason NULL AND 사유 첨부 없음.
        반환:
          'deleted'   — 흔적 행을 지움
          'has_times' — calendar 행인데 출퇴근 시각이 있음(지우지 않음, 호출자가 warning)
          None        — 해당 없음(행 없음·calendar 아님·살아 있는 신청 있음·사람 흔적 있음)
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT d.id, d.check_in, d.check_out,
                       EXISTS (
                           SELECT 1
                           FROM hr.attendance_requests r
                           JOIN hr.attendance_categories cat ON cat.id = r.category_id
                           WHERE r.employee_id = d.employee_id
                             AND r.status = ANY(%s)
                             AND r.start_date <= d.work_date
                             AND r.end_date >= d.work_date
                             AND cat.type <> 'correction'
                       ) AS has_request
                FROM hr.attendance_daily d
                WHERE d.employee_id = %s AND d.work_date = %s
                  AND d.is_overridden = true
                  AND d.override_source = 'calendar'
                """,
                (list(LIVE_STATUSES), employee_id, work_date),
            )
            row = c.fetchone()
            if row is None or row["has_request"]:
                return None
            if row["check_in"] is not None or row["check_out"] is not None:
                return "has_times"
            c.execute(
                """
                DELETE FROM hr.attendance_daily d
                WHERE d.id = %s
                  AND d.is_overridden = true
                  AND d.override_source = 'calendar'
                  AND d.check_in IS NULL AND d.check_out IS NULL
                  AND d.is_confirmed = false
                  AND d.status_reason IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM hr.attendance_reason_files f
                      WHERE f.daily_id = d.id
                  )
                RETURNING d.id
                """,
                (row["id"],),
            )
            return "deleted" if c.fetchone() is not None else None

    def delete_trace_row_with_times(self, employee_id: int, work_date: date):
        """출퇴근 시각이 남은 calendar 흔적 행 삭제 (presence 검사는 호출자가 한다).

        조건은 cleanup_request_trace_row 와 같다(시각 조건만 빠짐): calendar 보정 + 살아 있는 신청
        (정정 제외) 없음 + 미확정 + status_reason NULL + 사유 첨부 없음.
        반환: 삭제한 (check_in, check_out) 또는 None.
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                DELETE FROM hr.attendance_daily d
                WHERE d.employee_id = %s AND d.work_date = %s
                  AND d.is_overridden = true
                  AND d.override_source = 'calendar'
                  AND d.is_confirmed = false
                  AND d.status_reason IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM hr.attendance_reason_files f
                      WHERE f.daily_id = d.id
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM hr.attendance_requests r
                      JOIN hr.attendance_categories cat ON cat.id = r.category_id
                      WHERE r.employee_id = d.employee_id
                        AND r.status = ANY(%s)
                        AND r.start_date <= d.work_date
                        AND r.end_date >= d.work_date
                        AND cat.type <> 'correction'
                  )
                RETURNING d.check_in, d.check_out
                """,
                (employee_id, work_date, list(LIVE_STATUSES)),
            )
            row = c.fetchone()
            return (row[0], row[1]) if row else None

    def clear_carry_times(self, employee_id: int, work_date: date):
        """오늘 출근이 없게 된 이월 날 전용 — 자동 행에 남은 출퇴근·근무시간·평가를 비운다.

        04:00 을 넘긴 연결이 근무 시작 전에 끝났거나(근무 시작 전 퇴근) 아직 판단 보류인데
        예전 계산(04:00 이월 출근)이 남긴 값이 있을 때만 해당한다.
        캘린더·수동 행(is_overridden=true)과 확정 행은 건드리지 않는다. 행을 지우지 않는다.
        반환: 비우기 전 (check_in, check_out) 또는 None(해당 없음).
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                WITH old AS (
                    SELECT id, check_in, check_out FROM hr.attendance_daily
                    WHERE employee_id = %s AND work_date = %s
                      AND is_overridden = false AND is_confirmed = false
                      AND (check_in IS NOT NULL OR check_out IS NOT NULL)
                    FOR UPDATE
                )
                UPDATE hr.attendance_daily d
                SET check_in = NULL, check_out = NULL, work_minutes = NULL,
                    auto_status = NULL, is_late = NULL, is_early_leave = NULL, late_minutes = NULL,
                    updated_at = NOW()
                FROM old WHERE d.id = old.id
                RETURNING old.check_in, old.check_out
                """,
                (employee_id, work_date),
            )
            row = c.fetchone()
            return (row[0], row[1]) if row else None

    def get_late_minutes_targets(self, before_date: date, limit: int = 200) -> list[dict]:
        """지각 분 채우기 대상 — is_late=true AND late_minutes IS NULL 이고 work_date < before_date 인 행.
        오래된 날짜 순. 반환: [{id, employee_id, work_date, check_in}, ...]
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT d.id, d.employee_id, d.work_date, d.check_in
                FROM hr.attendance_daily d
                WHERE d.is_late = true
                  AND d.late_minutes IS NULL
                  AND d.work_date < %s
                ORDER BY d.work_date ASC, d.employee_id ASC
                LIMIT %s
                """,
                (before_date, limit),
            )
            return [dict(r) for r in c.fetchall()]

    def set_late_minutes(self, daily_id: int, late_minutes: int) -> bool:
        """지각 분만 채운다 — late_minutes 외 컬럼(updated_at 포함)은 SET 절에 없어 바뀌지 않는다.
        그 사이 다른 경로가 채웠거나 지각이 풀렸으면 0행(False)."""
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                """
                UPDATE hr.attendance_daily
                SET late_minutes = %s
                WHERE id = %s AND is_late = true AND late_minutes IS NULL
                """,
                (late_minutes, daily_id),
            )
            return c.rowcount > 0

    def get_recalc_targets(self, before_date: date, limit: int = 200) -> list[dict]:
        """needs_recalc=true 이고 work_date < before_date 인 행. 오래된 날짜 순.

        퇴사자(is_active=false)도 포함 — 지난 날 기록은 퇴사와 무관하게 맞아야 한다.
        반환: [{id, employee_id, work_date, employee_no, name}, ...]
        """
        self._ensure_connected()
        with self.conn.cursor(cursor_factory=RealDictCursor) as c:
            c.execute(
                """
                SELECT d.id, d.employee_id, d.work_date, e.employee_no, e.name
                FROM hr.attendance_daily d
                JOIN hr.employees e ON e.id = d.employee_id
                WHERE d.needs_recalc = true
                  AND d.work_date < %s
                ORDER BY d.work_date ASC, d.employee_id ASC
                LIMIT %s
                """,
                (before_date, limit),
            )
            return [dict(r) for r in c.fetchall()]

    def finish_recalc(
        self, employee_id: int, work_date: date, drop_if_empty: bool
    ) -> str:
        """재계산 표시 해제. drop_if_empty 이고 행이 표시용 빈 행이면 삭제.

        빈 행 = check_in·check_out·auto_status·category_id 모두 NULL, is_overridden=false,
        note·status_reason NULL, 미확정, 사유 첨부파일 없음.
        반환: 'deleted' | 'cleared' | 'none'(행 없음).
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            if drop_if_empty:
                c.execute(
                    """
                    DELETE FROM hr.attendance_daily d
                    WHERE d.employee_id = %s AND d.work_date = %s
                      AND d.check_in IS NULL AND d.check_out IS NULL
                      AND d.auto_status IS NULL AND d.category_id IS NULL
                      AND d.is_overridden = false
                      AND d.note IS NULL AND d.status_reason IS NULL
                      AND d.is_confirmed = false
                      AND NOT EXISTS (
                          SELECT 1 FROM hr.attendance_reason_files f
                          WHERE f.daily_id = d.id
                      )
                    RETURNING d.id
                    """,
                    (employee_id, work_date),
                )
                if c.fetchone() is not None:
                    return "deleted"
            c.execute(
                """
                UPDATE hr.attendance_daily
                SET needs_recalc = false
                WHERE employee_id = %s AND work_date = %s
                  AND needs_recalc = true
                RETURNING id
                """,
                (employee_id, work_date),
            )
            return "cleared" if c.fetchone() is not None else "none"

    def get_holiday(self, work_date: date) -> Optional[str]:
        """Phase 6-2L+ B-3: 해당 날짜의 공휴일 이름 조회 (없으면 None).

        결근(absent) 판정 면제용. work_date당 1회만 호출(aggregate_today에서 캐싱).
        """
        self._ensure_connected()
        with self.conn.cursor() as c:
            c.execute(
                "SELECT name FROM hr.holidays WHERE holiday_date = %s",
                (work_date,),
            )
            row = c.fetchone()
            return row[0] if row else None
