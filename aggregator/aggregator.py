"""presence_raw → attendance_daily 변환 데몬 (메인 entry point).

매 60초마다 활성 직원 각각의 오늘+어제 work_date presence_raw를 분석해
출퇴근 시각을 계산하고 attendance_daily에 UPSERT.
is_overridden=true 인 row는 건드리지 않음.

무기록 결근(absent) 자동 생성:
- 캘린더 없음 + 출퇴근 없음 + 어제(마감된 날) + 근무 시프트일(type != 'off',
  start·end 존재) + 공휴일 아님 → auto_status='absent' 행을 UPSERT.
- 04:00 에 연결 중이던 날은 그 연결이 근무 시작까지 이어졌으면 출근 = 근무 시작이라 결근이 아니다.
  근무 시작 전에 나갔고 그 뒤 출근이 없으면 결근 조건대로 판정한다.
- 무단 미출근일이 근태 조회에 남고, 직전 근무일 비정상 알림의 대상이 된다.
- 진행 중인 오늘·시프트 미배정·휴무·공휴일에는 생성하지 않음.

당일 출근 미감지(no-show) 실시간 알림:
- 오늘 시프트 출근시각 + 유예분(no_show_alert_minutes, 기본 0(정시))이 지나도 출근
  기록(check_in)이 없으면 본인에게 당일 1회 알림 발송.
- 공휴일·시프트 미배정·휴무·휴가/외근 등록자·이미 출근한 직원은 제외.
  (직전 근무일 알림과 달리 '다음 날'이 아닌 '당일' 실시간)

지난 날 재계산 (needs_recalc):
- 웹이 needs_recalc=true 로 표시한 오늘 이전 날짜를 매 사이클 최대 200건, 오래된 순으로
  같은 하루 계산(_process_employee_work_date)으로 다시 계산한 뒤 표시를 내린다.
- 결과가 no_data 이고 표시용 빈 행이면 행을 지운다. 이 경로는 알림을 보내지 않는다.

기존 지각 행의 지각 분 채우기 (late_minutes):
- is_late=true AND late_minutes IS NULL 인 오늘 이전 행을 매 사이클 최대 200건, 저장된 check_in 과
  그날 판정 맥락(시프트·휴가 구간)으로 지각 분만 계산해 late_minutes 만 UPDATE (day_rules.backfill_late_minutes).
- presence_raw 를 다시 읽지 않는다(원본 기록이 없는 옛 날짜 보호). 다른 컬럼은 바꾸지 않는다.
- 0 이하·맥락 없음 → 0 (다시 고르지 않게).

요청 흔적 행 정리:
- 신청(정정 제외)이 없는 날이 no_data 로 끝나면, calendar 보정만 남은 빈 행(출퇴근 없음·미확정·
  사유 없음)을 지운다(취소된 휴가·외근의 흔적). 매 사이클과 재계산 경로 모두.
- 근태 정정 신청은 하루 계산에서 일정으로 치지 않는다(정정은 웹이 수동 보호 행으로 반영).

수동 정정 행의 구분(category) 맞춤:
- 수동 보호로 upsert 가 막힌 날에 휴가·출장 등(type leave·long_leave·work) 신청이 있으면
  category_id 만 대표 카테고리로 바꾼다. 시각·상태·보정 출처·메모는 그대로.

출퇴근 정의 (employee 단위 통합 timeline, location 무관, day_rules.day_presence):
- 근무일 창 [S, E): S = work_date 의 cutoff 시각(04:00), E = S + 1일.
- 출근: 창 안 첫 'online'. 이월(S 직전 마지막 기록이 online — 04:00 에 연결 중)이면 아래
  "근무일 경계(cutoff)를 넘긴 연결" 규칙(근무 시작 시각 P 또는 나간 뒤 첫 online).
- 퇴근:
  1) 창 안 마지막=offline + grace 경과 → 그 offline 시각이 퇴근 (정상)
  2) 창 안 마지막=offline + grace 미경과 → None (잠깐 자리 비움, 근무중 유지)
  3) 마지막 상태=online(창 안 마지막 online, 또는 기록 없이 이월) → E 가 지났으면 다음 날 규칙으로
     정한다(다음 날 근무 시작 전에 나간 시각 / 다음 날 근무 시작 P / 다음 날 근무 시작 없으면 E),
     아니면 None (근무중)
     ※ poller는 상태 전환 시에만 INSERT하므로 침묵은 "online 유지" 의미.
       가만히 있는 사람을 퇴근 처리하지 않는다.
- 출근이 없으면 퇴근도 쓰지 않는다 (퇴근만 있는 기록 — 폰 여러 대 등록자 등 이상 기록 무시).
- 전제: 폰을 회사에 두고 가는 경우는 고려하지 않는다 (연결 = 근무 중).
- grace_minutes는 hr.policy_settings.debounce_minutes에서 읽음 (기본 60)
- 새벽 cutoff(4시) 전 재online은 work_date 귀속 + UPSERT로 자동 취소됨
  (퇴근 확정 후 야간 재방문 시 working으로 자동 복원)
- auto_status: 시프트 매칭 후 정책 A 판정 (지각/조퇴 정교화)
- 시프트 없음 또는 휴무: 단순 (normal/working/absent/None)
- 시프트 있음:
  - check_in > 시프트시작 + grace_in_minutes → 'late'
  - 근무시간 < 시프트시간 - grace_out_minutes → 'early_leave'
  - 그 외 둘 다 있음 → 'normal'
  - 둘 다 없음 → 'absent'
  - check_in만 있음 → 'working' (근무중)
  - check_out만 있음 → None (판정 보류)
- grace_in_minutes는 hr.policy_settings (기본 10)
- grace_out_minutes는 hr.policy_settings (기본 0)

work_date 귀속 (야간 근무자 정책):
- 새벽 cutoff_hour 시 이전 활동은 전일 work_date로 귀속
- cutoff_hour는 hr.policy_settings.work_date_cutoff_hour 에서 읽음 (기본 4)
- 예: 5/27 03:30 활동 → work_date=5/26 (어제 야간 시프트의 연장)
- aggregator는 매 사이클마다 어제+오늘 두 work_date 모두 처리하여
  04:00~05:00 사이 grace 60분 도달 시점도 정확히 잡힌다.

근무일 경계(cutoff)를 넘긴 연결 (day_rules.carry_end):
- 04:00 에 연결 중이면(이월) "실제로 나간 시각, 또는 그날 근무 시작 시각 P"에서 나눈다.
  P = 알림의 기준 출근(day_alert_context ref_in — 보통 시프트 시작, 오전반차면 반차 끝).
  P 없음 = 공휴일·휴무·시프트 미배정·알림 없는 날(종일 휴가·근무 등)·P <= 04:00.
  나감 = offline 뒤 grace 분 넘게 재연결 없음 (퇴근 판정과 같은 기준).
  · P 없음 → 04:00 에서 나눔 (출근 = 04:00, 전날 퇴근 = 04:00)
  · P 전에 나감 → 전날 퇴근 = 나간 시각, 그날은 나간 뒤 기록으로 이월 아님 계산
  · P 까지 안 나감 → 전날 퇴근 = P, 그날 출근 = P
  · 아직 모름(P 전 연결 중, 또는 끊긴 뒤 grace 전) → 판단 보류: 그날 출퇴근 없음, 전날 퇴근 비움.
    판단 보류 중인 직원에게는 출근 전·출근 미감지 알림을 보내지 않는다.
- 예: KANG — 9/30 06:55 출근, 밤새 연결 → 10/1 근무 시작 07:00 에서 나눔
  (9/30 퇴근 10/01 07:00, 10/1 출근 07:00).
- 예: LEE — 밤샘 뒤 7/28 05:58 퇴근, 15:56 출근(시프트 15:00) → 전날 퇴근 05:58, 7/28 출근 15:56(지각).

sync 단순 루프. asyncio 의존성 없음.
"""

import json
import os
import signal
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta
from typing import Optional

from config import load_config
from db import Database
from logger import setup_logger
from day_rules import (
    LEAVE_WORK_TYPES,
    backfill_late_minutes,
    build_judge_ctx,
    carry_end,
    day_presence,
    day_alert_context,
    eval_keys,
    floor_minute,
    judge_day,
    judge_shift,
    shift_bounds,
)

# 한국 시간대 (UTC+9, DST 없음) — 끊김 알림에서 KST 비교용
KST = timezone(timedelta(hours=9))

# 사이클당 지난 날 재계산(needs_recalc) 최대 처리 건수
RECALC_BATCH_LIMIT = 200

# 사이클당 기존 지각 행 지각 분 채우기 최대 처리 건수
LATE_MINUTES_BATCH_LIMIT = 200

# 잔여 연차 마이너스 알림 스윕 시각 (KST, 이 시각들 사이에만 한 시간에 한 번 — 밤에는 부르지 않는다)
LEAVE_NEGATIVE_SWEEP_FIRST_HOUR = 8
LEAVE_NEGATIVE_SWEEP_LAST_HOUR = 20


def leave_negative_sweep_slot(now_kst: datetime):
    """잔여 연차 마이너스 스윕 시각 게이트 — KST 08~20시면 (날짜, 시) 를 돌려주고 밖이면 None.
    같은 (날짜, 시) 에는 한 번만 부른다(호출자가 마지막 값과 비교)."""
    if not (LEAVE_NEGATIVE_SWEEP_FIRST_HOUR <= now_kst.hour <= LEAVE_NEGATIVE_SWEEP_LAST_HOUR):
        return None
    return (now_kst.date(), now_kst.hour)


# 분기 성과 회차 자동 생성 스윕 시각 (KST, 이 시각들 사이에만 한 시간에 한 번 — 알림이 밤에 나가지 않게)
PERF_CYCLE_SWEEP_FIRST_HOUR = 9
PERF_CYCLE_SWEEP_LAST_HOUR = 18


def perf_cycle_sweep_slot(now_kst: datetime):
    """성과 회차 자동 생성 스윕 시각 게이트 — KST 09~18시면 (날짜, 시) 를 돌려주고 밖이면 None.
    같은 (날짜, 시) 에는 한 번만 부른다(호출자가 마지막 값과 비교)."""
    if not (PERF_CYCLE_SWEEP_FIRST_HOUR <= now_kst.hour <= PERF_CYCLE_SWEEP_LAST_HOUR):
        return None
    return (now_kst.date(), now_kst.hour)


# 직원 지각 알림(late_watch) — 받을 사람 설정 키(hr.policy_settings, 값 = 직원 id, 빈 값/행 없음 = 지정 안 함)
LATE_WATCH_POLICY_KEY = "late_watch_employee_id"
LATE_WATCH_LINK_PAGE = "attendance-overview"  # 관리자 전체 근태 조회 (lib/menus.ts)
WEEKDAY_KR = ["월", "화", "수", "목", "금", "토", "일"]


def parse_late_watch_employee_id(raw) -> Optional[int]:
    """설정값 해석 — 양의 정수 문자열만 직원 id, 그 밖(None·빈 값·깨진 값)은 None(지정 안 함)."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s.isdigit():
        return None
    n = int(s)
    return n if n > 0 else None


def late_watch_recipient(watcher_id, watcher_active: bool, employee_id: int, keys) -> Optional[int]:
    """직원 지각 알림을 받을 사람 id — 보내지 않으면 None.
    - 평가 키에 지각(late)이 있을 때만 (결근만·조퇴만은 안 보냄, 지각+조퇴는 보냄)
    - 지정 안 함·비활성(퇴사)·지각한 본인이면 안 보냄"""
    if watcher_id is None or not watcher_active:
        return None
    if watcher_id == employee_id:
        return None
    if "late" not in keys:
        return None
    return watcher_id


def fmt_late_duration(minutes: int) -> str:
    """지각 시간 표기 — 17분 / 2시간 / 2시간 4분."""
    h, m = divmod(int(minutes), 60)
    if h and m:
        return f"{h}시간 {m}분"
    if h:
        return f"{h}시간"
    return f"{m}분"


def late_watch_body(name, work_date, check_in, late_minutes) -> str:
    """직원 지각 알림 본문.
    예: "홍길동 님의 2026-12-01(화) 근태가 '지각'으로 기록되었습니다. 출근 09:17 (17분 지각)"
    출근 시각이 없으면 출근 부분을, late_minutes 가 NULL(또는 0 이하)이면 지각 시간 부분을 뺀다."""
    try:
        wd_str = f"{work_date.strftime('%Y-%m-%d')}({WEEKDAY_KR[work_date.weekday()]})"
    except Exception:
        wd_str = str(work_date)
    body = f"{name} 님의 {wd_str} 근태가 '지각'으로 기록되었습니다."
    tail = []
    if check_in is not None:
        ci = check_in.astimezone(KST) if check_in.tzinfo else check_in
        tail.append(f"출근 {ci.strftime('%H:%M')}")
    if late_minutes is not None and late_minutes > 0:
        dur = fmt_late_duration(late_minutes)
        tail.append(f"({dur} 지각)" if tail else f"{dur} 지각")
    if tail:
        body += " " + " ".join(tail)
    return body


# 수동 정정 행에서 구분(category)을 맞출 신청 카테고리 type (근태 정정 'correction' 제외)
MANUAL_ROW_CATEGORY_TYPES = LEAVE_WORK_TYPES


# 분 단위 절삭 — day_rules.floor_minute (화면 표시 HH:MM 과 같은 기준)
_floor_minute = floor_minute


class Aggregator:
    def __init__(self):
        self.config = load_config()
        self.logger = setup_logger(self.config.log_level, self.config.log_file)
        self.db = Database(
            host=self.config.db_host,
            port=self.config.db_port,
            dbname=self.config.db_name,
            user=self.config.db_user,
            password=self.config.db_password,
        )
        self.running = True
        # 끊김 알림 중복 발송 방지용 메모리 상태: {emp_id: "YYYY-MM-DD"}
        # - 끊김이면 오늘 날짜 기록(이미 같은 날짜면 재발송 X)
        # - 연결 복귀 시 해당 emp 제거 → 다시 끊기면 같은 날에도 재발송
        # - 날짜가 바뀌면 기록값이 오늘과 달라 자동으로 재발송 허용
        self._disconnect_notified: dict[int, str] = {}
        # 출퇴근 시각이 남은 calendar 흔적 행 warning 을 하루 1번만: {(emp_id, work_date): 오늘 date}
        self._trace_times_warned: dict = {}
        # 출근 미감지(no-show) 알림 중복 발송 방지용 메모리 상태: {emp_id: "YYYY-MM-DD"}
        # - 출근시각+유예분 경과 후 출근 기록 없으면 오늘 날짜 기록(같은 날 재발송 X)
        # - 날짜가 바뀌면 기록값이 오늘과 달라 자동으로 재발송 허용
        # - 데몬 재시작 시 최악 1회 중복 발송 tradeoff 허용 (끊김 알림과 동일한 결정)
        self._no_show_notified: dict[int, str] = {}
        # 이번 사이클에 오늘 work_date 가 '이월 판단 보류'(04:00 을 넘긴 연결이 근무 시작 전인지 아직 모름)인
        # 직원 id — 출근 전·출근 미감지 알림을 보내지 않는다. 사이클마다 직원 루프 시작 직전에 비운다.
        self._carry_pending: set = set()
        # 대리 위임 자동 마감 스윕 날짜 게이트 (KST 기준 하루 1회)
        self._last_sweep_date = None
        # 출장보고서 미제출 리마인더 스윕 날짜 게이트 (KST 기준 하루 1회)
        self._last_trip_report_sweep_date = None
        # 잔여 연차 마이너스 알림 스윕 시각 게이트 ((날짜, 시) — KST 08~20시 한 시간에 한 번)
        self._last_leave_negative_sweep_slot = None
        # 분기 성과 회차 자동 생성 스윕 시각 게이트 ((날짜, 시) — KST 09~18시 한 시간에 한 번)
        self._last_perf_cycle_sweep_slot = None

    def aggregate_today(self):
        """매 사이클 1회 실행. 활성 직원 각각에 대해 어제+오늘 두 work_date 처리."""
        cycle_start = time.time()

        # 정책 로드: grace_minutes (마지막 online 이후 N분 무재연결 = 퇴근 확정)
        grace_raw = self.db.get_policy("debounce_minutes")
        try:
            grace_minutes = int(grace_raw) if grace_raw else 60
        except ValueError:
            self.logger.warning(
                f"debounce_minutes 값 파싱 실패 ({grace_raw}), 기본 60 사용"
            )
            grace_minutes = 60

        # 정책 로드: cutoff_hour (새벽 N시 이전은 전일 work_date)
        cutoff_raw = self.db.get_policy("work_date_cutoff_hour")
        try:
            cutoff_hour = int(cutoff_raw) if cutoff_raw else 4
        except ValueError:
            self.logger.warning(
                f"work_date_cutoff_hour 값 파싱 실패 ({cutoff_raw}), 기본 4 사용"
            )
            cutoff_hour = 4

        # 시프트 매칭 정책 (정책 A 기반)
        grace_in_raw = self.db.get_policy("grace_in_minutes")
        try:
            grace_in_minutes = int(grace_in_raw) if grace_in_raw else 10
        except ValueError:
            self.logger.warning(
                f"grace_in_minutes 값 파싱 실패 ({grace_in_raw}), 기본 10 사용"
            )
            grace_in_minutes = 10

        grace_out_raw = self.db.get_policy("grace_out_minutes")
        try:
            grace_out_minutes = int(grace_out_raw) if grace_out_raw else 0
        except ValueError:
            self.logger.warning(
                f"grace_out_minutes 값 파싱 실패 ({grace_out_raw}), 기본 0 사용"
            )
            grace_out_minutes = 0

        # 시간형 출장/외근 판정 정책 (전부 기본 OFF — 현재 동작 유지)
        timed_trip_exempt_raw = self.db.get_policy("timed_trip_exempt")
        timed_trip_exempt = str(timed_trip_exempt_raw).strip().lower() == "true"

        lunch_deduct_raw = self.db.get_policy("lunch_deduct_enabled")
        lunch_deduct_enabled = str(lunch_deduct_raw).strip().lower() == "true"

        margin_raw = self.db.get_policy("timed_event_margin_hours")
        try:
            timed_event_margin_hours = float(margin_raw) if margin_raw else 0.0
        except (ValueError, TypeError):
            timed_event_margin_hours = 0.0

        # 근무 시작 전 'WiFi 연결 확인' 알림 (기본 OFF면 기능 전체 no-op)
        prestart_raw = self.db.get_policy("prestart_alert_enabled")
        prestart_alert_enabled = str(prestart_raw).strip().lower() == "true"
        try:
            prestart_alert_minutes = int(self.db.get_policy("prestart_alert_minutes") or 5)
        except (TypeError, ValueError):
            prestart_alert_minutes = 5

        # 점심 시각 (정책 2가 켜졌을 때만 사용; 기존 lunch_start/lunch_end 정책 재사용)
        lunch_start_str = self.db.get_policy("lunch_start") or "12:00"
        lunch_end_str = self.db.get_policy("lunch_end") or "13:00"

        today = self.db.get_work_date_kst(cutoff_hour)
        yesterday = today - timedelta(days=1)
        self.logger.info(
            f"=== Aggregate 사이클 시작 "
            f"(work_date today={today}, yesterday={yesterday}, "
            f"grace={grace_minutes}분, cutoff={cutoff_hour}시, "
            f"grace_in={grace_in_minutes}분, grace_out={grace_out_minutes}분) ==="
        )

        # 모든 직원 동일 기준 시각 사용 (UTC timezone-aware)
        now = datetime.now(timezone.utc)

        # 활성 직원 조회
        t0 = time.time()
        employees = self.db.get_active_employees()
        self.logger.info(
            f"  [1] 활성 직원 조회: {time.time()-t0:.3f}s ({len(employees)}건)"
        )

        if not employees:
            self.logger.debug("활성 직원 0건 — 사이클 건너뜀")
            return

        # Phase 6-2L+ B-3: work_date당 공휴일 조회 1회 캐싱 (직원 루프 밖에서)
        # 결근(absent) 판정 면제용. 출근기록 있으면 평소대로 처리.
        holiday_cache: dict = {
            yesterday: self.db.get_holiday(yesterday),
            today: self.db.get_holiday(today),
        }
        if holiday_cache[today]:
            self.logger.info(f"  공휴일 (오늘): {holiday_cache[today]}")
        if holiday_cache[yesterday]:
            self.logger.info(f"  공휴일 (어제): {holiday_cache[yesterday]}")

        # 직원별 처리 (어제 + 오늘 두 work_date)
        upsert_count = 0
        skip_no_data = 0
        skip_overridden = 0

        self._carry_pending = set()
        for emp in employees:
            for work_date in (yesterday, today):
                result = self._process_employee_work_date(
                    emp,
                    work_date,
                    grace_minutes,
                    cutoff_hour,
                    grace_in_minutes,
                    grace_out_minutes,
                    now,
                    cycle_today=today,
                    holiday_name=holiday_cache.get(work_date),
                    timed_trip_exempt=timed_trip_exempt,
                    lunch_deduct_enabled=lunch_deduct_enabled,
                    timed_event_margin_hours=timed_event_margin_hours,
                    lunch_start_str=lunch_start_str,
                    lunch_end_str=lunch_end_str,
                )
                if result == "upsert":
                    upsert_count += 1
                elif result == "overridden":
                    skip_overridden += 1
                else:
                    skip_no_data += 1
                if result == "no_data":
                    self._cleanup_request_trace_row(
                        emp, work_date, cutoff_hour=cutoff_hour, allow_times_delete=True
                    )

            # 근무중 끊김 알림 — 오늘 work_date 에 대해서만 점검
            try:
                self._check_disconnect_alert(
                    emp, today, cutoff_hour, now,
                    holiday_name=holiday_cache.get(today),
                )
            except Exception as e:
                # 알림 로직 어떤 예외도 메인 루프 절대 중단시키지 않음
                self.logger.error(
                    f"_check_disconnect_alert 예외 (emp_id={emp.get('id')}): {e}"
                )

            # 당일 출근 미감지(no-show) 알림 — 오늘 work_date 기준
            try:
                self._check_no_show_alert(
                    emp, today, holiday_cache.get(today), now
                )
            except Exception as e:
                # 알림 로직 어떤 예외도 메인 루프 절대 중단시키지 않음
                self.logger.error(
                    f"_check_no_show_alert 예외 (emp_id={emp.get('id')}): {e}"
                )

        # 지난 날 재계산 — 웹이 needs_recalc 로 표시한 오늘 이전 날짜를 같은 하루 계산 함수로 다시 계산.
        # 정책 값은 이번 사이클 값 그대로, 알림은 보내지 않는다.
        recalc_count = 0
        try:
            recalc_targets = self.db.get_recalc_targets(today, RECALC_BATCH_LIMIT)
        except Exception as e:
            self.logger.error(f"get_recalc_targets 예외: {e}")
            recalc_targets = []
        recalc_holidays: dict = {}
        for target in recalc_targets:
            t_emp_id = target["employee_id"]
            t_date = target["work_date"]
            try:
                if t_date not in recalc_holidays:
                    recalc_holidays[t_date] = self.db.get_holiday(t_date)
                result = self._process_employee_work_date(
                    {
                        "id": t_emp_id,
                        "employee_no": target.get("employee_no"),
                        "name": target.get("name"),
                    },
                    t_date,
                    grace_minutes,
                    cutoff_hour,
                    grace_in_minutes,
                    grace_out_minutes,
                    now,
                    cycle_today=today,
                    holiday_name=recalc_holidays[t_date],
                    timed_trip_exempt=timed_trip_exempt,
                    lunch_deduct_enabled=lunch_deduct_enabled,
                    timed_event_margin_hours=timed_event_margin_hours,
                    lunch_start_str=lunch_start_str,
                    lunch_end_str=lunch_end_str,
                )
                if result == "no_data":
                    self._cleanup_request_trace_row(
                        {"id": t_emp_id, "employee_no": target.get("employee_no"),
                         "name": target.get("name")},
                        t_date,
                    )
                finished = self.db.finish_recalc(
                    t_emp_id, t_date, drop_if_empty=(result == "no_data")
                )
                recalc_count += 1
                self.logger.info(
                    f"  [재계산] 직원 {t_emp_id}({target.get('employee_no')}/{target.get('name')}) "
                    f"work_date={t_date} — {result}, 표시 {finished}"
                )
            except Exception as e:
                # 무한 재시도 방지: 실패해도 표시는 내린다. 다음 행은 계속.
                self.logger.error(
                    f"  [재계산] 직원 {t_emp_id} work_date={t_date} 처리 예외: {e}"
                )
                try:
                    self.db.finish_recalc(t_emp_id, t_date, drop_if_empty=False)
                except Exception as e2:
                    self.logger.error(
                        f"  [재계산] 직원 {t_emp_id} work_date={t_date} 표시 해제 실패: {e2}"
                    )

        # 기존 지각 행의 지각 분 채우기 — late_minutes 만 UPDATE (하루 재계산은 쓰지 않는다)
        late_fill_count = 0
        try:
            late_fill_count = self._fill_late_minutes(today, cutoff_hour, now)
        except Exception as e:
            self.logger.error(f"_fill_late_minutes 예외: {e}")

        # 직전 근무일 비정상 알림 — 직원 루프 밖에서 사이클당 1회 (대상은 DB가 추림)
        try:
            self._check_attendance_alerts(today, now, holiday_name=holiday_cache.get(today))
        except Exception as e:
            self.logger.error(f"_check_attendance_alerts 예외: {e}")

        # 근무 시작 전 WiFi 연결 확인 알림 — 사이클당 1회.
        # 정책이 꺼져 있으면 호출 자체를 하지 않는다(완전 no-op).
        if prestart_alert_enabled:
            try:
                self._check_prestart_alerts(
                    employees, today, holiday_cache.get(today),
                    prestart_alert_minutes,
                )
            except Exception as e:
                self.logger.error(f"_check_prestart_alerts 예외: {e}")

        # 대리 위임 자동 마감 스윕 — 사이클당 1회 (대리 승인 + 위임창 경과 pending 확정)
        try:
            self._sweep_delegations()
        except Exception as e:
            self.logger.error(f"_sweep_delegations 예외: {e}")

        # 출장보고서 미제출 리마인더 스윕 — 사이클당 1회 (실제 발송은 HR이 영업일만 판정)
        try:
            self._sweep_trip_reports()
        except Exception as e:
            self.logger.error(f"_sweep_trip_reports 예외: {e}")

        # 잔여 연차 마이너스 알림 스윕 — KST 08~20시 한 시간에 한 번 (판단·발송은 HR 쪽)
        try:
            self._sweep_leave_negative()
        except Exception as e:
            self.logger.error(f"_sweep_leave_negative 예외: {e}")

        # 분기 성과 회차 자동 생성 스윕 — KST 09~18시 한 시간에 한 번 (판단·생성·알림은 HR 쪽)
        try:
            self._sweep_perf_cycles()
        except Exception as e:
            self.logger.error(f"_sweep_perf_cycles 예외: {e}")

        total = time.time() - cycle_start
        self.logger.info(
            f"=== 사이클 종료: {total:.3f}s "
            f"(upsert {upsert_count}, no_data {skip_no_data}, overridden {skip_overridden}, "
            f"recalc {recalc_count}, late_minutes {late_fill_count}) ==="
        )

    def _fill_late_minutes(self, today, cutoff_hour: int, now: datetime) -> int:
        """기존 지각 행(is_late=true, late_minutes NULL, 오늘 이전)의 지각 분만 채운다. 반환: 채운 건수.

        행에 저장된 check_in 과 그날 판정 맥락(시프트·살아 있는 신청·공휴일)으로 계산한다
        (day_rules.backfill_late_minutes). presence_raw 를 다시 읽는 _process_employee_work_date 는 쓰지 않는다.
        행 하나의 예외는 0 을 써서 다시 고르지 않게 하고 다음 행으로 넘어간다.
        """
        targets = self.db.get_late_minutes_targets(today, LATE_MINUTES_BATCH_LIMIT)
        if not targets:
            return 0
        filled = 0
        zero = 0
        holidays: dict = {}
        for t in targets:
            emp_id, wd = t["employee_id"], t["work_date"]
            try:
                if wd not in holidays:
                    holidays[wd] = self.db.get_holiday(wd)
                requests = [
                    r for r in self.db.get_active_requests(emp_id, wd)
                    if r.get("category_type") != "correction"
                ]
                ctx = build_judge_ctx(
                    requests, self.db.get_employee_shift(emp_id, wd), wd, cutoff_hour,
                    holidays[wd] is not None, now,
                )
                minutes = backfill_late_minutes(t["check_in"], ctx)
            except Exception as e:
                self.logger.error(
                    f"  [지각분] 직원 {emp_id} work_date={wd} 맥락 계산 예외: {e} — 0 으로 채움"
                )
                minutes = 0
            try:
                if self.db.set_late_minutes(t["id"], minutes):
                    filled += 1
                    if minutes == 0:
                        zero += 1
            except Exception as e:
                self.logger.error(f"  [지각분] 직원 {emp_id} work_date={wd} UPDATE 예외: {e}")
        self.logger.info(
            f"  [지각분] 기존 지각 행 지각 분 채움 {filled}/{len(targets)}건 (0분 {zero}건)"
        )
        return filled

    def _process_employee_work_date(
        self,
        emp: dict,
        work_date,
        grace_minutes: int,
        cutoff_hour: int,
        grace_in_minutes: int,
        grace_out_minutes: int,
        now: datetime,
        cycle_today=None,
        holiday_name: Optional[str] = None,
        timed_trip_exempt: bool = False,
        lunch_deduct_enabled: bool = False,
        timed_event_margin_hours: float = 0.0,
        lunch_start_str: str = "12:00",
        lunch_end_str: str = "13:00",
    ) -> str:
        """단일 직원 + 단일 work_date 처리. 반환: 'upsert' | 'overridden' | 'no_data'.

        Phase 6-2B: presence_raw가 없어도 캘린더에 휴가/외근 등록되어 있으면 처리.
        Phase 6-2L+ B-3: 공휴일이면 결근(absent) 면제 — 출근기록 없으면 daily 행을
                       만들지 않고(no_data), 출근기록 있으면 평소대로 처리.
        무기록 결근: 캘린더 없음 + presence 없음 + 어제(마감된 날) + 근무 시프트일
                    (type != 'off' & start/end 존재) + 공휴일 아님 → absent 행 생성.
                    무단 미출근일을 근태 조회에 남기고, 직전 근무일 비정상 알림
                    (get_pending_attendance_alerts)의 대상이 되게 한다.
                    cycle_today(진행 중인 오늘)에는 절대 생성하지 않는다.
        흐름:
          1) 근무일 창 [S, E) presence_raw → check_in/out (_presence_with_carry)
             - 이월(S 직전 마지막 기록이 online — 04:00 에 연결 중)이면 근무 시작 P 기준으로 나눈다:
               P 없음 → 출근 S / P 전에 나감 → 나간 뒤 기록으로 계산 / P 까지 안 나감 → 출근 P /
               아직 모름 → 판단 보류(출퇴근 없음)
             - 마지막 상태가 online 이고 E 가 지났으면 퇴근은 다음 날 규칙(나간 시각 / P / E / 비움)
             - 출근이 없으면 퇴근도 쓰지 않음 (퇴근만 있는 기록 무시)
             - 오늘 work_date 가 판단 보류·근무 시작 전 퇴근으로 출퇴근이 없으면, 예전 계산이 남긴
               자동 행의 출퇴근을 비운다(_clear_carry_today)
          2) 캘린더 보정 확인 (get_auto_approved_request)
          3) 캘린더 있음 → category_id 적용, auto_status='normal',
             is_overridden=true, override_source='calendar'
          4) 캘린더 없음 + 출퇴근 없음:
             - work_date < cycle_today(어제) + 근무 시프트일 + 공휴일 아님
               → 무기록 결근(absent) 행 생성 ('upsert'/'overridden')
             - 그 외(오늘·시프트 미배정·휴무·공휴일) → no_data
          5) 캘린더 없음 + 출퇴근 있음 → judge_day
             - 공휴일 + auto_status='absent' → no_data (daily 행 만들지 않음)
             - 그 외 → 평소대로 INSERT
        """
        emp_id = emp["id"]
        emp_no = emp.get("employee_no", "?")
        emp_name = emp.get("name", "?")

        # 1) presence_raw 기반 check_in/out (없으면 둘 다 None)
        raw = self.db.get_presence_raw_by_work_date(emp_id, work_date, cutoff_hour)

        # 그날 살아 있는 신청 — 1-a(이월의 근무 시작 P)와 2)(캘린더 보정)가 같이 쓴다.
        # 근태 정정(type 'correction')은 일정으로 치지 않는다 — 정정은 웹이 수동 보호 행으로 반영한다.
        # (보호가 풀린 행에서 한쪽만 적힌 정정이 '종일 일정'처럼 처리돼 지각이 정상으로 바뀌고
        #  구분에 '근태정정'이 찍히던 문제, 2026-07-29 사례)
        active_requests = [
            r for r in self.db.get_active_requests(emp_id, work_date)
            if r.get("category_type") != "correction"
        ]

        # 시프트 로깅에 쓰일 정보 (분기 둘 다에서 필요) — 1-a 의 근무 시작 P 에도 쓴다
        shift_info = self.db.get_employee_shift(emp_id, work_date)

        # 1-a) 근무일 창 [S, E) 출퇴근 — _presence_with_carry (day_presence + 이월 규칙 carry_end)
        #   이월: S 직전 마지막 기록이 online 이면 04:00 에 연결 중이던 것 → 근무 시작 P 기준으로 나눈다.
        #   마지막 상태가 online 이면 E 가 지난 뒤 퇴근은 다음 날 규칙. 출근이 없으면 퇴근도 쓰지 않는다.
        from datetime import time as _time_b
        S = datetime.combine(work_date, _time_b(hour=cutoff_hour), tzinfo=KST)
        E = S + timedelta(days=1)
        try:
            before_s = self.db.get_last_presence_status(emp_id, before=S)
        except Exception as e:
            self.logger.debug(
                f"  get_last_presence_status 실패 (emp={emp_id}, work_date={work_date}): {e}"
            )
            before_s = None
        carried_in = bool(before_s and before_s["status"] == "online")
        check_in, check_out, carry_state, carry_label = self._presence_with_carry(
            emp_id, work_date, raw, carried_in, S, E, shift_info, active_requests,
            holiday_name, grace_minutes, cutoff_hour, now)
        is_cycle_today = cycle_today is not None and work_date == cycle_today
        if carry_state == "pending" and is_cycle_today:
            self._carry_pending.add(emp_id)
        # 오늘 출근이 없게 된 이월 날 — no_data 로 끝나면 예전 계산(04:00 이월 출근)이 남긴 자동 행을 비운다
        clear_carry_today = is_cycle_today and carry_state in ("pending", "ended") and check_in is None

        # 초 단위 절삭 — 폴링 사이클 오프셋(초)이 판정/근무시간에 섞이지 않도록 원천 차단
        check_in = _floor_minute(check_in)
        check_out = _floor_minute(check_out)

        # WiFi 단독 산출값 보존(아래 cal_in 융합이 check_in을 변형하므로 라이브 변수 말고 이 값 사용).
        wifi_check_in, wifi_check_out = check_in, check_out
        # "현재 사무실 재실 중" 판별: WiFi로 출근이 잡혔고(왔었고) WiFi 기준 아직 퇴근 안 함
        # (online 이거나, offline이어도 grace 이내) → 지금 재실 중으로 본다.
        # 재실 중이면 외근이 끝났어도 외근 종료시각을 퇴근으로 굳히지 않는다(복귀 후 조퇴 오판 방지).
        currently_present = (wifi_check_in is not None) and (wifi_check_out is None)

        # 2) 캘린더 자동 등록 보정 확인 (Phase 6-2B) — active_requests·shift_info 는 1-a 앞에서 읽었다

        # 그날 판정 맥락 — (직원, work_date)마다 한 번. 메인 경로·자유면 동기화가 같은 ctx 로 judge_day 를 쓴다.
        # (여러 날 시간형 → 종일, 이 work_date 창의 시간형만 휴가/근무로 나눔, 반차 유효 근무 구간)
        judge_ctx = build_judge_ctx(
            active_requests, shift_info, work_date, cutoff_hour,
            holiday_name is not None, now,
            grace_in_minutes=grace_in_minutes, grace_out_minutes=grace_out_minutes,
            lunch_deduct_enabled=lunch_deduct_enabled,
            lunch_start_str=lunch_start_str, lunch_end_str=lunch_end_str,
            timed_trip_exempt=timed_trip_exempt,
            timed_event_margin_hours=timed_event_margin_hours,
        )
        active_requests = judge_ctx["requests"]
        # 반차 등 시간형 휴가가 있는 날의 유효 근무 구간 (day_rules.effective_work_window)
        leave_window = judge_ctx["leave_window"]

        if active_requests:
            in_range_timed = judge_ctx["in_range_timed"]
            # 시간형 휴가(반차 등)는 출퇴근에 합치지 않고 유효 근무 구간으로 판정한다.
            # 시간형 근무(외근·출장·재택)는 기존 그대로(출퇴근 합치기, exempt·margin 정책, 진행 중 보류).
            in_range_work = judge_ctx["in_range_work"]
            # 이미 시작된 시간형 휴가 — WiFi 가 없어도 행을 만든다(화면이 반차 중임을 보여 주도록)
            started_leave = judge_ctx["started_leave"]
            has_allday = judge_ctx["has_allday"]

            # 정책1: 이미 시작된 부분만 합산 (미래 시작 제외) + work_date 범위 내 시간형 근무만
            #        (시간형 휴가는 합치지 않는다 — 오전반차 뒤 늦게 와도 출근이 09:00 으로 잡히던 문제)
            cal_in_candidates = []
            cal_out_candidates = []
            for r in in_range_work:
                ci = r["corrected_check_in"]
                co = r["corrected_check_out"]
                if ci <= now:
                    cal_in_candidates.append(ci)
                if co <= now:
                    cal_out_candidates.append(co)

            # WiFi + 캘린더 융합 (가장 빠른 시작 ~ 가장 늦은 종료)
            if cal_in_candidates:
                check_in = (
                    min([check_in] + cal_in_candidates)
                    if check_in is not None
                    else min(cal_in_candidates)
                )
            # 재실 중(currently_present)이면 외근 종료를 퇴근으로 융합하지 않는다.
            # → check_out은 WiFi값(None) 그대로 유지되어 '근무중'으로 남는다(복귀 후 조퇴 오판 방지).
            # 복귀 안 하고 귀가(오프라인 유지·grace 경과)면 currently_present=False라 기존처럼 융합한다.
            if cal_out_candidates and not currently_present:
                check_out = (
                    max([check_out] + cal_out_candidates)
                    if check_out is not None
                    else max(cal_out_candidates)
                )

            # 정책1: 시작된 것도 없고 종일도 없고 WiFi도 없으면 → 아직 기록 없음
            #        (시간형 휴가가 시작됐으면 행을 만든다)
            if not has_allday and check_in is None and check_out is None and not started_leave:
                if clear_carry_today:
                    self._clear_carry_today(emp_id, emp_no, emp_name, work_date, carry_state)
                return "no_data"

            # 정책2: 대표 카테고리 — work_date 범위 내 시간형 + 종일 일정만 후보.
            #        (다른 날의 시간형이 카테고리로 새는 것도 방지)
            allday_reqs = [
                r for r in active_requests
                if r["corrected_check_in"] is None or r["corrected_check_out"] is None
            ]
            category_candidates = in_range_timed + allday_reqs
            if category_candidates:
                category_id = self._pick_category_for_now(category_candidates, now)
            else:
                # 범위 내 시간형도 종일도 없으면(이론상 드묾) 기존 전체에서 첫 요청
                category_id = self._pick_category_for_now(active_requests, now)
            is_overridden = True
            override_source = "calendar"

            # 판정 — day_rules.judge_day (종일 → 전체 덮는 휴가 → exempt → 외근 진행 중 → 구간/시프트 판정)
            judged = judge_day(check_in, check_out, judge_ctx)
            auto_status = judged["status"]
            is_late_flag, is_early_flag = judged["is_late"], judged["is_early_leave"]
            late_minutes = judged["late_minutes"]
            if judged["reason"] == "ongoing":
                # 외근/출장 진행 중 → 퇴근/조퇴 확정 보류, '근무중(외근중)'으로 둔다.
                # check_out도 비워 점심 끊김 시각이 퇴근으로 굳지 않게 한다.
                check_out = None
            if judged["reason"] == "no_checkin" and started_leave:
                # 시간형 휴가만 있고 출근 기록 없음:
                #  - 진행 중인 오늘 → 평가 보류
                #  - 마감된 지난 날 → 결근(구분은 휴가 그대로). 조건은 무기록 결근 행과 같다.
                is_late_flag, is_early_flag = None, None
                late_minutes = None
                auto_status = None
                if (
                    cycle_today is not None
                    and work_date < cycle_today
                    and shift_bounds(work_date, shift_info) is not None
                    and holiday_name is None
                ):
                    auto_status = "absent"
        else:
            # 4) 캘린더 없음 + 출퇴근 없음 → 원칙적으로 INSERT 의미 없음.
            #    (이월이 근무 시작까지 이어진 날은 출근 P(또는 S)가 있어 여기로 오지 않는다.
            #     근무 시작 전에 나갔고 그 뒤 출근이 없거나, 아직 판단 보류면 여기로 온다)
            if check_in is None and check_out is None:
                # 다만 '어제(마감된 날)' + '근무 시프트일' + '공휴일 아님'이면
                # 무기록 결근(absent) 행을 남긴다 (무단 미출근 기록 + 직전 근무일 알림 연동).
                # 진행 중인 오늘(cycle_today)·시프트 미배정·휴무(off)·공휴일에는 생성 금지.
                # (active_requests 없음은 이 분기 진입 조건상 이미 보장됨)
                # 이월 판단 보류는 진행 중인 오늘에만 생긴다(지난 날은 now >= P) — 결근 조건은 그대로.
                is_work_shift = bool(
                    shift_info is not None
                    and shift_info.get("type") != "off"
                    and shift_info.get("start")
                    and shift_info.get("end")
                )
                if (
                    cycle_today is not None
                    and work_date < cycle_today
                    and is_work_shift
                    and holiday_name is None
                ):
                    new_id = self.db.upsert_attendance_daily(
                        employee_id=emp_id,
                        work_date=work_date,
                        check_in=None,
                        check_out=None,
                        work_minutes=None,
                        auto_status="absent",
                        category_id=None,
                        is_overridden=False,
                        override_source=None,
                        is_late=None,
                        is_early_leave=None,
                        late_minutes=None,
                    )
                    if new_id is not None:
                        self.logger.info(
                            f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                            f"— 무기록 결근(absent) 행 생성, id={new_id}"
                        )
                        return "upsert"
                    # None → 수동 정정으로 보호된 행. 백필할 raw가 없으므로 그대로 둔다.
                    return "overridden"
                if clear_carry_today:
                    self._clear_carry_today(emp_id, emp_no, emp_name, work_date, carry_state)
                return "no_data"

            # 5) 캘린더 없음 + presence_raw 있음 → 기존 로직
            category_id = None
            is_overridden = False
            override_source = None
            judged = judge_day(check_in, check_out, judge_ctx)
            auto_status = judged["status"]
            is_late_flag, is_early_flag = judged["is_late"], judged["is_early_leave"]
            late_minutes = judged["late_minutes"]

            # Phase 6-2L+ B-3: 공휴일이면 결근(absent) 면제 → daily 행 만들지 않음.
            # 출근기록이 있어 normal/working/late/early_leave가 나오면 평소대로 INSERT.
            if holiday_name and auto_status == "absent":
                self.logger.debug(
                    f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                    f"— 공휴일({holiday_name}) absent 면제, 행 생성 안 함"
                )
                return "no_data"

        # work_minutes 계산 (분기 무관)
        work_minutes = None
        if check_in is not None and check_out is not None:
            delta = check_out - check_in
            work_minutes = int(delta.total_seconds() // 60)
            if work_minutes < 0:
                # 출근 > 퇴근 역전. 음수를 저장하면 화면·월간합계가 오염되므로
                # None으로 두고 경고만 남긴다.
                self.logger.warning(
                    f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                    f"— 근무시간 음수({work_minutes}분) 차단: "
                    f"check_in={check_in}, check_out={check_out}"
                )
                work_minutes = None

        new_id = self.db.upsert_attendance_daily(
            employee_id=emp_id,
            work_date=work_date,
            check_in=check_in,
            check_out=check_out,
            work_minutes=work_minutes,
            auto_status=auto_status,
            category_id=category_id,
            is_overridden=is_overridden,
            override_source=override_source,
            is_late=is_late_flag,
            is_early_leave=is_early_flag,
            late_minutes=late_minutes,
        )

        if new_id is None:
            backfilled = self._try_backfill_missing_side(
                emp_id=emp_id, emp_no=emp_no, emp_name=emp_name, work_date=work_date,
                computed_check_in=check_in, computed_check_out=check_out,
                judge_ctx=judge_ctx,
            )
            # 정정(original_* 존재)으로 보호된 쪽을 덮어쓰려던 것은 정상 동작이므로
            # warning 대상에서 제외한다. 정정하지 않은 쪽인데 값이 못 들어가는 경우만 이상 신호.
            existing_row = self.db.get_daily_for_backfill(emp_id, work_date)
            if existing_row is None:
                drop_in = check_in is not None
                drop_out = check_out is not None
            else:
                drop_in = (
                    check_in is not None
                    and existing_row["check_in"] != check_in
                    and existing_row["original_check_in"] is None
                )
                drop_out = (
                    check_out is not None
                    and existing_row["check_out"] != check_out
                    and existing_row["original_check_out"] is None
                )
            if not backfilled and (drop_in or drop_out):
                db_in = existing_row["check_in"] if existing_row else None
                db_out = existing_row["check_out"] if existing_row else None
                self.logger.warning(
                    f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                    f"— is_overridden=true 로 보호됨, 계산값 폐기: "
                    f"check_in: DB={db_in} vs 계산={check_in}, "
                    f"check_out: DB={db_out} vs 계산={check_out} (backfill 실패)"
                )
            else:
                self.logger.debug(
                    f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                    f"— is_overridden=true 로 보호됨, 스킵 (backfill={backfilled})"
                )
            # 수동 정정 행의 구분 맞춤 — 그날 휴가·출장 등 신청이 있으면 category_id 만 바꾼다.
            # 시각·상태·플래그·보정 출처·메모는 그대로. 신청이 없으면 기존 구분을 지우지 않는다.
            if active_requests:
                self._sync_manual_row_category(
                    emp_id, emp_no, emp_name, work_date,
                    category_candidates or active_requests, now,
                )
            return "backfilled" if backfilled else "overridden"
        else:
            shift_label = (
                f"shift={shift_info['patternName']}({shift_info['start']}~{shift_info['end']})"
                if shift_info and shift_info.get("start") and shift_info.get("end")
                else "shift=none"
            )
            calendar_label = (
                f", 보정(category_id={category_id}, 요청 {len(active_requests)}건)"
                if active_requests else ""
            )
            # 기준 출근·퇴근이 시프트와 다른 날(반차 등)은 기준 시각을 덧붙인다
            if leave_window is not None and (
                leave_window["ref_in"] != leave_window["shift_start"]
                or leave_window["ref_out"] != leave_window["shift_end"]
                or leave_window["middle_minutes"]
            ):
                _ri = leave_window["ref_in"].astimezone(KST).strftime("%H:%M")
                _ro = leave_window["ref_out"].astimezone(KST).strftime("%H:%M")
                calendar_label += f", 기준 {_ri}~{_ro}"
                if leave_window["middle_minutes"]:
                    calendar_label += f"(가운데 휴가 {leave_window['middle_minutes']}분)"
            # 근무일 경계 표시 — 이월 나눔 / 다음 날 규칙으로 정한 퇴근 (_presence_with_carry)
            calendar_label += carry_label
            self.logger.info(
                f"  직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} — "
                f"check_in={check_in}, check_out={check_out}, "
                f"work_minutes={work_minutes}, auto_status={auto_status}, "
                f"{shift_label}, id={new_id}{calendar_label}"
            )
            return "upsert"

    def _expected_start(self, work_date, day_start, shift_info, requests, holiday_name, now):
        """그날 근무 시작 예정 시각 P — 알림의 기준 출근과 같은 값(day_alert_context ref_in).

        보통 시프트 시작, 오전반차처럼 시작을 덮는 시간형 휴가가 있으면 그 휴가 끝.
        None(P 없음): 공휴일 / 휴무·시프트 미배정(ref_in 없음) / 알림 없는 날(종일 휴가·근무,
        시프트 전체를 덮는 휴가) / P <= 그날 04:00(day_start).
        """
        if holiday_name:
            return None
        ctx = day_alert_context(requests, shift_info, work_date, now)
        if ctx["no_alert_today"] or ctx["ref_in"] is None:
            return None
        return ctx["ref_in"] if ctx["ref_in"] > day_start else None

    def _presence_with_carry(self, emp_id, work_date, raw, carried_in, S, E, shift_info, requests,
                             holiday_name, grace_minutes, cutoff_hour, now) -> tuple:
        """근무일 창 [S, E) 출퇴근 + 04:00 을 넘긴 연결(이월) 나누기.

        반환 (check_in, check_out, carry_state, label).
        carry_state: None(이월 아님) | 'boundary'(P 없음 — 04:00 에서 나눔) | 'ended'(P 전에 나감) |
                     'open'(P 까지 안 나감 — P 에서 나눔) | 'pending'(아직 모름 — 판단 보류)
        - 이월 날: P = _expected_start.
          · P 없음 → day_presence(raw, True) — 출근 = S
          · P 전에 나감 → 나간 기록 다음부터 이월 아님으로 day_presence (전날 퇴근 = 나간 시각)
          · P 까지 안 나감 → 출근 = P, 퇴근은 day_presence(raw, True) 의 퇴근
          · 아직 모름 → 출퇴근 없음
        - 퇴근 = E 로 나온 경우(마지막 상태 online)만 다음 날에 같은 규칙을 적용한다:
          다음 날 P 없음 → E / P 전에 나감 → 나간 시각 / P 까지 안 나감 → P / 아직 모름 → 퇴근 비움.
        이월이 아니고 퇴근이 E 가 아니면 day_presence 결과 그대로(지금까지와 같다).
        """
        label = ""
        state = None
        if carried_in:
            P = self._expected_start(work_date, S, shift_info, requests, holiday_name, now)
            if P is None:
                state = "boundary"
                check_in, check_out = day_presence(raw, True, S, E, grace_minutes, now)
                label = f", 이월 {S.astimezone(KST):%H:%M}(근무 시작 없는 날)"
            else:
                state, t, i = carry_end(raw, P, grace_minutes, now)
                if state == "ended":
                    check_in, check_out = day_presence(raw[i:], False, S, E, grace_minutes, now)
                    label = f", 이월 → 전날 퇴근 {t.astimezone(KST):%H:%M}"
                elif state == "open":
                    _, check_out = day_presence(raw, True, S, E, grace_minutes, now)
                    check_in = P
                    label = f", 이월 → 근무 시작 {P.astimezone(KST):%H:%M} 에서 나눔"
                else:
                    check_in, check_out = None, None
        else:
            check_in, check_out = day_presence(raw, False, S, E, grace_minutes, now)
        if check_out is not None and check_out == E:
            d1 = work_date + timedelta(days=1)
            P1 = self._expected_start(
                d1, E, self.db.get_employee_shift(emp_id, d1),
                self.db.get_active_requests(emp_id, d1), self.db.get_holiday(d1), now)
            if P1 is None:
                label += f", 경계 퇴근 {E.astimezone(KST):%m/%d %H:%M}"
            else:
                raw1 = self.db.get_presence_raw_by_work_date(emp_id, d1, cutoff_hour)
                s1, t1, _ = carry_end(raw1, P1, grace_minutes, now)
                if s1 == "ended":
                    check_out = t1
                    label += f", 다음 날 {t1.astimezone(KST):%m/%d %H:%M} 퇴근"
                elif s1 == "open":
                    check_out = P1
                    label += f", 다음 날 근무 시작 {P1.astimezone(KST):%m/%d %H:%M} 에서 나눔"
                else:
                    check_out = None
                    label += ", 다음 날 판단 보류(퇴근 미정)"
        return check_in, check_out, state, label

    def _clear_carry_today(self, emp_id, emp_no, emp_name, work_date, carry_state) -> None:
        """오늘 출근이 없게 된 이월 날(판단 보류 / 근무 시작 전 퇴근) — 남은 자동 행의 출퇴근을 비운다.

        평소에는 행이 없어 아무 일도 없다. 배포 직후 남은 04:00 이월 출근 행, 시프트가 바뀌어
        근무 시작이 늦춰진 날만 해당. 자동 행만 — 캘린더·수동 행은 건드리지 않는다(db.clear_carry_times).
        """
        try:
            cleared = self.db.clear_carry_times(emp_id, work_date)
        except Exception as e:
            self.logger.error(
                f"  [이월정리] 직원 {emp_id} work_date={work_date} 출퇴근 비우기 실패: {e}"
            )
            return
        if cleared is not None:
            reason = "전날 근무 판단 보류" if carry_state == "pending" else "근무 시작 전 퇴근"
            self.logger.info(
                f"  [이월정리] 직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} — "
                f"{reason}, 남은 출퇴근 비움: check_in={cleared[0]}, check_out={cleared[1]}"
            )

    def _try_backfill_missing_side(
        self, emp_id, emp_no, emp_name, work_date,
        computed_check_in, computed_check_out,
        judge_ctx,
    ) -> bool:
        """manual 정정으로 잠긴 행에서 정정하지 않은 쪽('자유면')을 raw로 추적한다.
        정정된 쪽은 안 건드리고 병합값으로 auto_status/work_minutes 재계산.
        실제로 바꿨으면 True.

        재판정은 메인 경로와 같은 judge_day(같은 ctx — 반차 구간·종일 휴가·시간형 근무 정책 포함).
        시간형 근무 진행 중(판정 보류)이면 그 사이클은 동기화를 건너뛰고 값을 유지한다.

        두 경로가 있다:
        1) 자유면 지속 동기화 — 반대편이 사람 정정으로 확정된 half-corrected 행이면,
           자유면은 일반 행과 동일하게 매 사이클 raw를 따라간다(값이 달라졌을 때만 UPDATE).
           한 번 채워진 뒤 고착되지 않으며, raw 기준 None으로 되돌아가는 것도 허용한다
           (재출근 → working). 대상은 아래 3중 조건을 전부 만족할 때만이다:
             (a) is_overridden=true AND override_source='manual'
             (b) 반대편 original_check_X 가 NOT NULL — 사람이 그쪽을 고친 흔적이 실재
             (c) 자유면에 대해 승인된 근태정정 요청이 시각을 지정한 게 없음
           (b)가 핵심 안전장치다: 관리자가 직접 SQL로 잠근 행(양쪽 original NULL)은
           (b)에서 걸러져 이 경로를 절대 타지 않고, 아래 2)의 기존 동작만 유지된다.
        2) 기존 one-shot 백필(P0-1) — 위 조건에 해당하지 않는 행의 기존 동작 그대로.
        """
        existing = self.db.get_daily_for_backfill(emp_id, work_date)
        if not existing:
            return False
        if not existing["is_overridden"] or existing["override_source"] != "manual":
            return False

        ex_in = existing["check_in"]
        ex_out = existing["check_out"]
        orig_in = existing["original_check_in"]
        orig_out = existing["original_check_out"]

        # ── 자유면 지속 동기화 (half-corrected 행 전용) ──
        # 반대편에 사람 정정 흔적(original NOT NULL)이 있고, 이 면은 사람이 손대지
        # 않았으며((c) 요청에도 지정 없음), 그러면 이 면은 일반 행처럼 raw를 따라간다.
        free_side = None
        if orig_in is not None and orig_out is None and not self.db.has_correction_for_side(
            emp_id, work_date, "out"
        ):
            free_side = "out"
        elif orig_out is not None and orig_in is None and not self.db.has_correction_for_side(
            emp_id, work_date, "in"
        ):
            free_side = "in"

        if free_side is not None:
            # 사람 면은 DB값 고정, 자유면은 computed 값(None 허용)
            final_in = ex_in if free_side == "out" else computed_check_in
            final_out = ex_out if free_side == "in" else computed_check_out
            final_in = _floor_minute(final_in)
            final_out = _floor_minute(final_out)

            current_free = ex_out if free_side == "out" else ex_in
            new_free = final_out if free_side == "out" else final_in
            if new_free == current_free:
                return False  # 변화 없음 — 무의미한 updated_at 갱신 금지

            sync_j = judge_day(final_in, final_out, judge_ctx)
            if sync_j["reason"] == "ongoing":
                return False  # 시간형 근무 진행 중 — 이번 사이클은 값 유지
            sync_status, sync_is_late, sync_is_early = (
                sync_j["status"], sync_j["is_late"], sync_j["is_early_leave"]
            )
            sync_work_minutes = None
            if final_in is not None and final_out is not None:
                sync_work_minutes = int((final_out - final_in).total_seconds() // 60)
                if sync_work_minutes < 0:
                    # 수동 정정값 + 계산값 조합에서 역전이 생긴 경우. 음수는 저장하지 않는다.
                    self.logger.warning(
                        f"  [자유면동기화] 직원 {emp_id}({emp_no}/{emp_name}) "
                        f"work_date={work_date} — 근무시간 음수({sync_work_minutes}분) 차단: "
                        f"in={final_in}, out={final_out}"
                    )
                    sync_work_minutes = None

            new_id = self.db.sync_free_side_update(
                employee_id=emp_id, work_date=work_date, free_side=free_side,
                check_in=final_in, check_out=final_out,
                work_minutes=sync_work_minutes, auto_status=sync_status,
                is_late=sync_is_late, is_early_leave=sync_is_early,
                late_minutes=sync_j["late_minutes"],
            )
            if new_id is not None:
                self.logger.info(
                    f"  [자유면동기화] 직원 {emp_id}({emp_no}/{emp_name}) "
                    f"work_date={work_date} — {free_side}: {current_free} → {new_free}, "
                    f"auto_status={sync_status}"
                )
                return True
            return False

        # ── 이하 기존 one-shot 백필 로직 (무수정) ──
        # 채울 수 있는 쪽: 정정 안 됨(original NULL) + 현재 NULL + raw에 값 있음 + 반대쪽 존재
        fill_out = (orig_out is None and ex_out is None
                    and computed_check_out is not None and ex_in is not None)
        fill_in = (orig_in is None and ex_in is None
                   and computed_check_in is not None and ex_out is not None)
        if not (fill_out or fill_in):
            return False

        # 병합값 (정정된 쪽은 기존 DB값 유지 — 재계산의 핵심)
        final_in = ex_in if ex_in is not None else computed_check_in
        final_out = ex_out if ex_out is not None else computed_check_out
        # DB 기존값(과거 데이터)에 초가 남아있을 수 있어 병합 후에도 절삭
        final_in = _floor_minute(final_in)
        final_out = _floor_minute(final_out)

        bf_j = judge_day(final_in, final_out, judge_ctx)
        if bf_j["reason"] == "ongoing":
            return False  # 시간형 근무 진행 중 — 이번 사이클은 값 유지
        new_auto_status, new_is_late, new_is_early = (
            bf_j["status"], bf_j["is_late"], bf_j["is_early_leave"]
        )
        new_work_minutes = None
        if final_in is not None and final_out is not None:
            new_work_minutes = int((final_out - final_in).total_seconds() // 60)
            if new_work_minutes < 0:
                # 수동 정정값 + 계산값 조합에서 역전이 생긴 경우. 음수는 저장하지 않는다.
                self.logger.warning(
                    f"  [backfill] 직원 {emp_id}({emp_no}/{emp_name}) "
                    f"work_date={work_date} — 근무시간 음수({new_work_minutes}분) 차단: "
                    f"in={final_in}, out={final_out}"
                )
                new_work_minutes = None

        side = "퇴근" if fill_out else "출근"
        new_id = self.db.backfill_missing_side_update(
            employee_id=emp_id, work_date=work_date,
            check_in=final_in, check_out=final_out,
            work_minutes=new_work_minutes, auto_status=new_auto_status,
            is_late=new_is_late, is_early_leave=new_is_early,
            late_minutes=bf_j["late_minutes"],
        )
        if new_id is not None:
            self.logger.info(
                f"  [부분백필] 직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                f"— {side} 백필: check_in={final_in}, check_out={final_out}, "
                f"work_minutes={new_work_minutes}, auto_status={new_auto_status}"
            )
            return True
        return False

    def _cleanup_request_trace_row(
        self, emp: dict, work_date, cutoff_hour: int = 4, allow_times_delete: bool = False
    ) -> None:
        """no_data 로 끝난 날의 '요청 흔적 행' 정리.

        신청(정정 제외)이 하나도 없는 날에만 적용한다 — 신청이 있는 날의 no_data(시간형 일정이
        아직 시작 전)는 웹이 미리 적어둔 행을 지키기 위해 건드리지 않는다(판정은 SQL 이 한다).
        - 요청 흔적 행(calendar 보정 + 출퇴근 없음 + 미확정 + 사유 없음·첨부 없음) → 삭제 + info
        - 출퇴근 시각이 있는 calendar 흔적 행(시간형 일정 때문에 시각이 붙었던 행):
          · 메인 루프(allow_times_delete=True)에서, 그 work_date 창에 presence_raw 가 0건이면 삭제 + info
            (이월이 근무 시작까지 이어진 날은 출근이 생겨 no_data 가 아니므로 여기까지 오지 않는다)
          · 그 외(창에 기록 있음, 재계산 루프 등)는 남기고 warning (같은 직원·날짜 하루 1번)
            재계산 루프는 오래된 raw 가 보관기간 정리로 없을 수 있어 지우지 않는다.
        """
        emp_id = emp["id"]
        label = f"직원 {emp_id}({emp.get('employee_no')}/{emp.get('name')}) work_date={work_date}"
        try:
            outcome = self.db.cleanup_request_trace_row(emp_id, work_date)
        except Exception as e:
            self.logger.error(
                f"  [흔적정리] 직원 {emp_id} work_date={work_date} 예외: {e}"
            )
            return
        if outcome == "deleted":
            self.logger.info(f"  [흔적정리] {label} — 신청 없는 요청 흔적 행 삭제")
            return
        if outcome != "has_times":
            return

        if allow_times_delete:
            try:
                has_raw = self.db.has_presence_on_work_date(emp_id, work_date, cutoff_hour)
                if not has_raw:
                    deleted = self.db.delete_trace_row_with_times(emp_id, work_date)
                    if deleted is not None:
                        self.logger.info(
                            f"  [흔적정리] {label} — 출퇴근 시각이 남은 calendar 흔적 행 삭제 "
                            f"(그날 창 기록 없음): check_in={deleted[0]}, check_out={deleted[1]}"
                        )
                        return
            except Exception as e:
                self.logger.error(f"  [흔적정리] {label} 시각 있는 흔적 행 처리 예외: {e}")
                return

        today_key = datetime.now(KST).date()
        if self._trace_times_warned.get((emp_id, work_date)) != today_key:
            self._trace_times_warned[(emp_id, work_date)] = today_key
            self.logger.warning(
                f"  [흔적정리] {label} — 출퇴근 시각이 있는 calendar 행인데 신청 없음, 유지"
                f"{'' if allow_times_delete else ' (재계산 경로)'}"
            )

    def _sync_manual_row_category(
        self, emp_id, emp_no, emp_name, work_date, requests, now,
    ) -> bool:
        """수동 정정(is_overridden=true, override_source != 'calendar') 행의 category_id 를
        그날 휴가·출장 등 신청의 대표 카테고리로 맞춘다. 실제로 바꿨으면 True.

        대상 신청은 카테고리 type 이 leave·long_leave·work 인 것만(근태 정정 제외).
        대표 카테고리는 캘린더 보정과 같은 _pick_category_for_now 로 고른다.
        """
        candidates = [
            r for r in requests
            if r.get("category_type") in MANUAL_ROW_CATEGORY_TYPES
        ]
        if not candidates:
            return False
        existing = self.db.get_daily_for_backfill(emp_id, work_date)
        if (
            existing is None
            or not existing["is_overridden"]
            or existing["override_source"] == "calendar"
        ):
            return False
        category_id = self._pick_category_for_now(candidates, now)
        new_id = self.db.set_manual_row_category(emp_id, work_date, category_id)
        if new_id is not None:
            self.logger.info(
                f"  [구분맞춤] 직원 {emp_id}({emp_no}/{emp_name}) work_date={work_date} "
                f"— 수동 정정 행 category_id={category_id} (시각·상태 유지)"
            )
            return True
        return False

    def _pick_category_for_now(self, requests, now):
        """현재 시각 기준 대표 카테고리.
        1)지금 진행 중 시간형 → 2)이미 끝난 시간형 중 가장 늦게 끝난 것
        → 3)종일 일정 → 4)첫 요청.
        """
        for r in requests:
            ci, co = r["corrected_check_in"], r["corrected_check_out"]
            if ci is not None and co is not None and ci <= now < co:
                return r["category_id"]
        ended = [
            r for r in requests
            if r["corrected_check_in"] is not None
            and r["corrected_check_out"] is not None
            and r["corrected_check_out"] <= now
        ]
        if ended:
            ended.sort(key=lambda r: r["corrected_check_out"])
            return ended[-1]["category_id"]
        allday = [
            r for r in requests
            if r["corrected_check_in"] is None or r["corrected_check_out"] is None
        ]
        if allday:
            return allday[0]["category_id"]
        return requests[0]["category_id"]

    def _determine_auto_status(self, check_in, check_out, shift_info, grace_in_minutes,
                               grace_out_minutes, **kwargs):
        """시프트·반차 구간 판정 — day_rules.judge_shift 로 옮김(호환용 래퍼).
        하루 판정은 judge_day 를 쓸 것."""
        return judge_shift(check_in, check_out, shift_info, grace_in_minutes,
                           grace_out_minutes, **kwargs)

    def _alert_context(self, emp_id, today, shift, now: datetime) -> dict:
        """알림 공용 판단 (day_rules.day_alert_context) — 출근 전·출근 미감지·근무 중 끊김이 같이 쓴다.
        대상 신청 = 살아 있는 휴가·근무(정정 제외, 결재 대기는 get_active_requests 가 돌려주지 않음)."""
        requests = self.db.get_active_requests(emp_id, today)
        return day_alert_context(requests, shift, today, now)

    def _check_attendance_alerts(self, today, now: datetime, holiday_name=None) -> None:
        """직전 근무일이 비정상인 직원에게 '근태 확인 요청' 메일 발송.

        - 직원 루프 밖에서 사이클당 1회 호출.
        - 오늘이 공휴일이면 발송을 연기(return). '로그-먼저' 방식이라 스킵해도
          다음 근무일에 자연히 발송된다.
        - 발송 대상은 get_pending_attendance_alerts()가 DB에서 추려준다(보통 0명).
          공휴일 work_date는 직전 근무일 탐색에서 제외된다.
        - 각 대상에 대해 '오늘 시프트 출근시각'을 지났을 때만 발송.
          · 시프트 없음/휴무(off)/시작시각 없음 → 발송 안 함(스킵).
          · 아직 출근시각 전 → 스킵(다음 사이클에 재시도).
        - 중복 방지: try_log_attendance_alert로 '로그 먼저' 성공 시에만 발송.
        - 메일 형식은 기존 끊김 알림과 동일 톤. 날짜는 실제 직전 근무일을 표기.
        """
        if holiday_name:
            # 공휴일 → 발송 연기. 로그-먼저 방식이므로 다음 근무일에 자연 발송.
            return
        try:
            pending = self.db.get_pending_attendance_alerts()
        except Exception as e:
            self.logger.error(f"  [attn-alert] 대상 조회 실패: {e}")
            return

        if not pending:
            return

        now_kst = now.astimezone(KST)
        # 직원 지각 알림 받을 사람 — 사이클마다 다시 읽어 설정 변경이 바로 반영된다
        watcher_id, watcher_active = self._load_late_watch()
        status_kr = {"absent": "결근", "late": "지각", "early_leave": "조퇴"}
        weekday_kr = ["월", "화", "수", "목", "금", "토", "일"]

        for p in pending:
            emp_id = p["id"]
            email = p.get("email")
            if not email:
                continue

            # 오늘 시프트 출근시각 확인 (시프트 없거나 휴무면 발송 안 함 — 결정사항 A)
            try:
                shift = self.db.get_employee_shift(emp_id, today)
            except Exception as e:
                self.logger.error(f"  [attn-alert] 시프트 조회 실패 (emp={emp_id}): {e}")
                continue
            if not shift or shift.get("type") == "off" or not shift.get("start"):
                continue
            try:
                sh_h, sh_m = map(int, str(shift["start"]).split(":"))
            except (ValueError, AttributeError):
                continue
            shift_start_dt = now_kst.replace(
                hour=sh_h, minute=sh_m, second=0, microsecond=0
            )
            if now_kst < shift_start_dt:
                # 아직 출근시각 전 → 다음 사이클에 재시도
                continue

            work_date = p["work_date"]
            # 비정상 판단은 평가 키로 (day_rules.eval_keys — 웹 evalKeys 와 같음)
            keys = eval_keys(
                p["auto_status"], p.get("is_late"), p.get("is_early_leave"),
                p.get("check_out") is not None,
            )
            bad = [k for k in keys if k in ("absent", "late", "early_leave")]
            if not bad:
                continue
            status = "absent" if "absent" in bad else ("late" if "late" in bad else "early_leave")

            # 로그 먼저 → 성공(새 기록) 시에만 발송 (중복 차단)
            try:
                ok_to_send = self.db.try_log_attendance_alert(emp_id, work_date, status)
            except Exception as e:
                self.logger.error(f"  [attn-alert] 로그 기록 실패 (emp={emp_id}): {e}")
                continue
            if not ok_to_send:
                # 이미 보냄
                continue

            # 알림 본문 작성 (기존 톤 유지) → createNotifications 경유로 발송
            name = p.get("name", "")
            # 문구는 평가 키(지각·조퇴 플래그 우선)를 조합한다 — 화면(전체 근태 조회)과 동일 기준.
            # 결근은 지각·조퇴와 동시에 나올 수 없어 단독 표시.
            status_label = "·".join(status_kr[k] for k in bad)
            try:
                dow = weekday_kr[work_date.weekday()]
                wd_str = f"{work_date.strftime('%Y-%m-%d')}({dow})"
            except Exception:
                wd_str = str(work_date)
            body = (
                f"{name} 님,\n\n"
                f"{wd_str} 근태가 '{status_label}'(으)로 기록되었습니다.\n"
                f"확인이 필요하시면 근태 시스템에서 정정을 신청해주세요.\n\n"
                f"[해당 메일은 자동 전송 되었습니다.]"
            )
            self._notify([emp_id], "attendance_alert", "근태 확인 요청", body, "attendance")
            self.logger.info(
                f"  [attn-alert] 알림 발송 (emp={emp_id}, name={name}, "
                f"work_date={work_date}, status={status})"
            )

            # 직원 지각 알림 — 같은 로그 기록에 묶여 직원·날짜당 한 번. 실패해도 본인 알림·루프에 영향 없음.
            target = late_watch_recipient(watcher_id, watcher_active, emp_id, keys)
            if target is not None:
                try:
                    self._notify(
                        [target], "late_watch", "직원 지각 알림",
                        late_watch_body(name, work_date, p.get("check_in"), p.get("late_minutes")),
                        LATE_WATCH_LINK_PAGE,
                    )
                    self.logger.info(
                        f"  [late-watch] 알림 발송 (emp={emp_id}, to={target}, work_date={work_date})"
                    )
                except Exception as e:
                    self.logger.error(f"  [late-watch] 알림 실패 (emp={emp_id}, to={target}): {e}")

    def _load_late_watch(self):
        """직원 지각 알림 받을 사람 (id, 재직 여부). 지정 안 함·조회 실패면 (None, False)."""
        try:
            watcher_id = parse_late_watch_employee_id(self.db.get_policy(LATE_WATCH_POLICY_KEY))
            if watcher_id is None:
                return None, False
            return watcher_id, self.db.is_active_employee(watcher_id)
        except Exception as e:
            self.logger.error(f"  [late-watch] 설정 조회 실패: {e}")
            return None, False

    def _check_no_show_alert(self, emp: dict, today, holiday_name, now: datetime) -> None:
        """당일 출근 미감지(no-show) 알림 — 오늘 work_date 기준.

        시프트 출근시각 + 유예분이 지나도 출근 기록(check_in)이 없으면 본인에게
        당일 1회 발송. 직전 근무일 알림(_check_attendance_alerts)과 달리 '당일' 실시간.
        아래 조건 중 하나라도 걸리면 return(발송 안 함):
          a) 오늘 이미 발송함
          b) 공휴일
          c) 시프트 없음/휴무(off)/시작시각 없음
          d) 아직 기준 출근 + 유예분(no_show_alert_minutes, 기본 0(정시)) 전
             기준 출근 = 유효 근무 구간 시작(오전반차면 반차 끝, day_rules.day_alert_context)
          e) 알림 없는 날(종일 휴가·근무, 시프트 전체를 덮는 휴가)이거나 지금 면제 구간
             (시간형 휴가 중, 시간형 근무 시작 후). 정정·결재 대기는 보지 않는다.
          f) 이월 판단 보류 중(04:00 을 넘긴 연결이 근무 시작 전에 끝났는지 아직 모름 — _carry_pending)
          g) 이미 출근 기록(check_in) 있음 — 근무 시작까지 이어진 이월은 출근 P 가 있어 여기서 걸러진다
        """
        emp_id = emp["id"]

        # a) 오늘 이미 보냄
        today_str = today.isoformat()
        if self._no_show_notified.get(emp_id) == today_str:
            return

        # b) 공휴일 제외
        if holiday_name:
            return

        # c) 시프트 조회 — 없음/휴무/시작시각 없음이면 제외
        try:
            shift = self.db.get_employee_shift(emp_id, today)
        except Exception as e:
            self.logger.debug(
                f"  [no-show] get_employee_shift 실패 (emp={emp_id}): {e}"
            )
            return
        if not shift or shift.get("type") == "off" or not shift.get("start"):
            return

        # d) 유예분 정책 (기본 0(정시)) — 시프트 시작 + 유예분 전이면 다음 사이클 재시도
        try:
            threshold = int(self.db.get_policy("no_show_alert_minutes") or 0)
        except (TypeError, ValueError):
            threshold = 0

        now_kst = now.astimezone(KST)
        try:
            ctx = self._alert_context(emp_id, today, shift, now)
        except Exception as e:
            self.logger.debug(f"  [no-show] 알림 판단 실패 (emp={emp_id}): {e}")
            return
        if ctx["ref_in"] is None:
            return
        ref_in_kst = ctx["ref_in"].astimezone(KST)
        sh_h, sh_m = ref_in_kst.hour, ref_in_kst.minute
        if now_kst < ref_in_kst + timedelta(minutes=threshold):
            return

        # e) 알림 없는 날 / 지금 면제 구간 (종일 외근 등 check_in NULL 오발송 방지)
        if ctx["no_alert_today"] or ctx["exempt_now"]:
            return

        # f) 이월 판단 보류 중이면 제외 (그날 출근을 아직 정할 수 없음)
        if emp_id in self._carry_pending:
            self.logger.debug(f"  [no-show] 이월 판단 보류 중 — 스킵 (emp={emp_id})")
            return

        # g) 이미 출근 기록 있으면 제외
        try:
            check_in = self.db.get_daily_check_in(emp_id, today)
        except Exception as e:
            self.logger.debug(
                f"  [no-show] get_daily_check_in 실패 (emp={emp_id}): {e}"
            )
            return
        if check_in is not None:
            return

        # h) 전부 통과 → '먼저 기록' 후 발송 (중복 차단). email 없으면 발송 생략.
        self._no_show_notified[emp_id] = today_str

        email = emp.get("email")
        if not email:
            return

        name = emp.get("name", "")
        weekday_kr = ["월", "화", "수", "목", "금", "토", "일"]
        try:
            dow = weekday_kr[today.weekday()]
            wd_str = f"{today.strftime('%Y-%m-%d')}({dow})"
        except Exception:
            wd_str = str(today)
        shift_start_str = f"{sh_h:02d}:{sh_m:02d}"
        if threshold == 0:
            no_show_line = (
                f"{wd_str} 출근 예정 시각({shift_start_str})이 지났지만 "
                f"아직 출근 기록이 감지되지 않았습니다.\n"
            )
        else:
            no_show_line = (
                f"{wd_str} 출근 예정 시각({shift_start_str})에서 {threshold}분이 지났지만 "
                f"아직 출근 기록이 감지되지 않았습니다.\n"
            )
        body = (
            f"{name} 님,\n\n"
            f"{no_show_line}"
            f"출근하셨다면 휴대폰의 Wi-Fi 연결 상태와 사설 Wi-Fi 주소(MAC) 설정을 "
            f"확인해주세요. 휴가·외근은 근태 시스템에 등록되어 있으면 이 알림이 "
            f"발송되지 않습니다.\n\n"
            f"[해당 메일은 자동 전송 되었습니다.]"
        )
        self._notify([emp_id], "no_show", "출근 미감지 알림", body, "attendance")
        self.logger.info(
            f"  [no-show] 알림 발송 (emp={emp_id}, name={name}, "
            f"work_date={today}, threshold={threshold}분)"
        )

    def _check_prestart_alerts(self, employees, today, holiday_name,
                               alert_minutes) -> None:
        """근무 시작 alert_minutes분 전에 WiFi 연결 확인 알림 1회 발송.

        발송 조건(전부 AND):
          - 오늘이 공휴일이 아님
          - 그 직원의 오늘 시프트가 존재하고 type != 'off' 이며 start 파싱 가능
          - 현재 시각(KST)이 [기준 출근 - alert_minutes, 기준 출근) 구간 안
            (기준 출근 = 유효 근무 구간 시작 — 오전반차면 반차 끝, day_rules.day_alert_context)
          - 오늘 attendance_daily.check_in 이 아직 없음 — 출근 기록(행) 기준.
          - 이월 판단 보류 중이 아님(04:00 을 넘긴 연결이 근무 시작 전에 끝났는지 아직 모름 — _carry_pending)
          - 알림 없는 날이 아님(종일 휴가·근무, 시프트 전체를 덮는 휴가) — 정정·결재 대기는 보지 않는다
          - shift_prestart_alert_log에 오늘 기록이 없음

        중복 발송은 '로그 먼저 INSERT → 성공 시 발송'(try_log_prestart_alert)으로 차단.
        직원 단위 예외는 그 직원만 skip하고 사이클은 계속한다.
        """
        # 공휴일이면 전원 스킵
        if holiday_name:
            return

        now_kst = datetime.now(KST)
        # 진단 카운터 — 발송 0건일 때 '왜 안 갔는지'를 로그로 남기기 위함
        considered = 0        # 시프트가 있어 검토 대상이 된 인원
        skip_no_shift = 0     # 시프트 없음/휴무/start 없음
        skip_parse = 0        # 시작시각 파싱 실패
        skip_window = 0       # 발송 창 밖
        skip_checked_in = 0   # 이미 출근
        skip_carry = 0        # 이월 판단 보류 중
        skip_allday = 0       # 종일 휴가/출장
        skip_dup = 0          # 오늘 이미 발송
        sent = 0

        for emp in employees:
            emp_id = emp.get("id")
            try:
                # 1) 시프트 — 없음/휴무/시작시각 없음이면 제외
                shift = self.db.get_employee_shift(emp_id, today)
                if not shift or shift.get("type") == "off" or not shift.get("start"):
                    skip_no_shift += 1
                    continue
                considered += 1

                # 2) 기준 출근 (유효 근무 구간) — 시프트 파싱 실패면 그 직원만 skip
                ctx = self._alert_context(emp_id, today, shift, now_kst)
                if ctx["ref_in"] is None:
                    self.logger.warning(
                        f"  [prestart] 시프트 시각 파싱 실패 "
                        f"(emp={emp_id}, start={shift.get('start')}) — 스킵"
                    )
                    skip_parse += 1
                    continue

                # 3) 발송 창: [기준 출근 - alert_minutes, 기준 출근)
                ref_in_kst = ctx["ref_in"].astimezone(KST)
                window_open = ref_in_kst - timedelta(minutes=alert_minutes)
                if not (window_open <= now_kst < ref_in_kst):
                    skip_window += 1
                    continue

                # 4) 이미 출근했으면(check_in 있음) 불필요 — 출근 기록(행) 기준.
                if self.db.get_daily_check_in(emp_id, today) is not None:
                    skip_checked_in += 1
                    continue

                # 4-1) 이월 판단 보류 중이면 제외 (그날 출근을 아직 정할 수 없음)
                if emp_id in self._carry_pending:
                    skip_carry += 1
                    continue

                # 5) 알림 없는 날(종일 휴가·근무, 시프트 전체를 덮는 휴가) 제외
                if ctx["no_alert_today"]:
                    skip_allday += 1
                    continue

                # 6) 로그 먼저 → 새로 기록됐을 때만 발송 (하루 1회 보장)
                if not self.db.try_log_prestart_alert(emp_id, today):
                    skip_dup += 1
                    continue

                self._notify(
                    employee_ids=[emp_id],
                    type="shift_prestart",
                    title="출근 전 알림",
                    body=f"출근 {alert_minutes}분 전입니다. WiFi 연결 상태를 확인해 주세요.",
                    link_page="attendance",
                )
                sent += 1
            except Exception as e:
                # 직원 단위 예외는 그 직원만 스킵 — 사이클/다른 직원 발송에 영향 없음
                self.logger.error(f"  [prestart] 처리 실패 (emp={emp_id}): {e}")
                continue

        # 창 밖은 거의 모든 사이클에서 전원 해당이라 로그 조건에서 제외(매분 로그 방지).
        if sent or skip_checked_in or skip_carry or skip_allday or skip_dup or skip_parse:
            self.logger.info(
                f"  [prestart] 검토 {considered}명 → 발송 {sent}건 "
                f"(스킵: 창밖 {skip_window}, 이미출근 {skip_checked_in}, 이월보류 {skip_carry}, "
                f"종일 {skip_allday}, 중복 {skip_dup}, 파싱실패 {skip_parse}, "
                f"시프트없음 {skip_no_shift})"
            )

    def _notify(self, employee_ids, type, title, body, link_page=None):
        """HR 내부 알림 API(/api/internal/notify) 호출 → createNotifications로 위임.

        HR_INTERNAL_URL/INTERNAL_API_TOKEN 미설정 시 경고 후 return(데몬 중단 금지).
        모든 예외 흡수하고 error 로그만 남긴다.
        """
        hr_url = os.environ.get("HR_INTERNAL_URL")
        token = os.environ.get("INTERNAL_API_TOKEN")
        if not hr_url or not token:
            self.logger.warning(
                "[notify] HR_INTERNAL_URL 또는 INTERNAL_API_TOKEN 미설정 — 알림 스킵"
            )
            return
        try:
            payload = json.dumps({
                "employeeIds": employee_ids,
                "type": type,
                "title": title,
                "body": body,
                "linkPage": link_page,
            }).encode("utf-8")
            req = urllib.request.Request(
                f"{hr_url}/api/internal/notify",
                data=payload,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status >= 400:
                    self.logger.error(f"[notify] HR 응답 오류: {resp.status}")
        except Exception as e:
            self.logger.error(f"[notify] 발송 실패: {e}")

    def _sweep_delegations(self):
        """대리 위임 자동 마감 스윕 — HR 내부 API(/api/internal/sweep-delegations) 호출.

        KST 기준 하루 1회만 실행(날짜 게이트). 매 사이클 호출돼도 실제 발송은 하루 1회.
        HR_INTERNAL_URL/INTERNAL_API_TOKEN 미설정 시 return(데몬 중단 금지).
        모든 예외 흡수하고 error 로그만 남긴다.
        """
        # 날짜 게이트: 하루 1회. env 체크보다 먼저 통과 처리해야 재시도 폭주를 막는다.
        today = datetime.now(KST).date()
        if self._last_sweep_date == today:
            return
        self._last_sweep_date = today

        hr_url = os.environ.get("HR_INTERNAL_URL")
        token = os.environ.get("INTERNAL_API_TOKEN")
        if not hr_url or not token:
            return
        try:
            req = urllib.request.Request(
                f"{hr_url}/api/internal/sweep-delegations",
                data=json.dumps({}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status >= 400:
                    self.logger.error(f"[sweep] HR 응답 오류: {resp.status}")
        except Exception as e:
            self.logger.error(f"[sweep] 발송 실패: {e}")

    def _sweep_trip_reports(self):
        """출장보고서 미제출 리마인더 — HR 내부 API(/api/internal/sweep-trip-reports) 호출.

        KST 기준 하루 1회만 실행(날짜 게이트). 매 사이클 호출돼도 실제 발송은 하루 1회.
        영업일(주말·공휴일) 판정과 대상 선정은 HR 쪽에서 한다.
        HR_INTERNAL_URL/INTERNAL_API_TOKEN 미설정 시 return(데몬 중단 금지).
        모든 예외 흡수하고 error 로그만 남긴다.
        """
        # 발송 시각 가드: 설정 시각(기본 09시, KST) 이전에는 날짜 게이트를 소비하지
        # 않고 return → 다음 사이클에 재시도. 자정 발송 방지.
        try:
            remind_hour = int(self.db.get_policy("trip_report_remind_hour") or "9")
        except Exception:
            remind_hour = 9
        if datetime.now(KST).hour < remind_hour:
            return

        # 날짜 게이트: 하루 1회. env 체크보다 먼저 통과 처리해야 재시도 폭주를 막는다.
        today = datetime.now(KST).date()
        if self._last_trip_report_sweep_date == today:
            return
        self._last_trip_report_sweep_date = today

        hr_url = os.environ.get("HR_INTERNAL_URL")
        token = os.environ.get("INTERNAL_API_TOKEN")
        if not hr_url or not token:
            return
        try:
            req = urllib.request.Request(
                f"{hr_url}/api/internal/sweep-trip-reports",
                data=json.dumps({}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status >= 400:
                    self.logger.error(f"[trip-report-sweep] HR 응답 오류: {resp.status}")
        except Exception as e:
            self.logger.error(f"[trip-report-sweep] 발송 실패: {e}")

    def _sweep_leave_negative(self):
        """잔여 연차 마이너스 알림 — HR 내부 API(/api/internal/sweep-leave-negative) 호출.

        KST 08~20시 사이에 한 시간에 한 번(시각 게이트 leave_negative_sweep_slot), 밤에는 부르지 않는다.
        대상·기록·발송 판단은 HR 쪽(lib/leave-negative-notice)에서 한다.
        HR_INTERNAL_URL/INTERNAL_API_TOKEN 미설정 시 return(데몬 중단 금지). 모든 예외 흡수하고 error 로그만.
        """
        slot = leave_negative_sweep_slot(datetime.now(KST))
        if slot is None or self._last_leave_negative_sweep_slot == slot:
            return
        # 시각 게이트: env 체크보다 먼저 통과 처리해야 재시도 폭주를 막는다.
        self._last_leave_negative_sweep_slot = slot

        hr_url = os.environ.get("HR_INTERNAL_URL")
        token = os.environ.get("INTERNAL_API_TOKEN")
        if not hr_url or not token:
            return
        try:
            req = urllib.request.Request(
                f"{hr_url}/api/internal/sweep-leave-negative",
                data=json.dumps({}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                if resp.status >= 400:
                    self.logger.error(f"[leave-negative-sweep] HR 응답 오류: {resp.status}")
                else:
                    r = json.loads(resp.read().decode("utf-8") or "{}")
                    if r.get("notified") or r.get("cleared"):
                        self.logger.info(
                            f"[leave-negative-sweep] 알림 {r.get('notified', 0)}건, 정리 {r.get('cleared', 0)}건"
                        )
        except Exception as e:
            self.logger.error(f"[leave-negative-sweep] 호출 실패: {e}")

    def _sweep_perf_cycles(self):
        """분기 성과 회차 자동 생성 — HR 내부 API(/api/internal/sweep-perf-cycles) 호출.

        KST 09~18시 사이에 한 시간에 한 번(시각 게이트 perf_cycle_sweep_slot), 그 밖에는 부르지 않는다.
        켜짐 여부·날짜 판단·생성·알림은 HR 쪽(lib/performance/auto-cycle)에서 한다.
        HR_INTERNAL_URL/INTERNAL_API_TOKEN 미설정 시 return(데몬 중단 금지). 모든 예외 흡수하고 error 로그만.
        """
        slot = perf_cycle_sweep_slot(datetime.now(KST))
        if slot is None or self._last_perf_cycle_sweep_slot == slot:
            return
        # 시각 게이트: env 체크보다 먼저 통과 처리해야 재시도 폭주를 막는다.
        self._last_perf_cycle_sweep_slot = slot

        hr_url = os.environ.get("HR_INTERNAL_URL")
        token = os.environ.get("INTERNAL_API_TOKEN")
        if not hr_url or not token:
            return
        try:
            req = urllib.request.Request(
                f"{hr_url}/api/internal/sweep-perf-cycles",
                data=json.dumps({}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                if resp.status >= 400:
                    self.logger.error(f"[perf-cycle-sweep] HR 응답 오류: {resp.status}")
                else:
                    r = json.loads(resp.read().decode("utf-8") or "{}")
                    if r.get("error"):
                        self.logger.error(f"[perf-cycle-sweep] HR 처리 실패: {r['error']}")
                    for c in r.get("created") or []:
                        self.logger.info(
                            f"[perf-cycle-sweep] {c.get('year')}년 {c.get('quarter')}분기 회차 생성 "
                            f"(대상 {c.get('targetCount', 0)}명, 알림 {c.get('notified', 0)}건)"
                        )
        except Exception as e:
            self.logger.error(f"[perf-cycle-sweep] 호출 실패: {e}")

    def _check_disconnect_alert(
        self,
        emp: dict,
        today,
        cutoff_hour: int,
        now: datetime,
        holiday_name=None,
    ) -> None:
        """근무중 끊김 알림 점검 — 오늘 work_date 기준.

        조건이 모두 맞으면 메일 1통 발송하고 self._disconnect_notified에 기록.
        - 알림 안 함 조건(아래 중 하나라도 해당):
          · 직원 이메일 없음
          · 오늘이 공휴일
          · 알림 없는 날(종일 휴가·근무, 시프트 전체를 덮는 휴가) 또는 지금 면제 구간
            (시간형 휴가 중, 시간형 근무 시작 후) — day_rules.day_alert_context
          · 오늘 시프트가 휴무/미배정
          · 현재 시각이 유효 근무 구간 [기준 출근, 기준 퇴근] 밖
          · 현재 시각이 점심시간 [lunch_start, lunch_end] 안
          · 오늘 presence_raw 마지막이 'online' (연결됨)
          · 오늘 전환 기록 0건이나 마지막 전환이 'online' (경계 넘어 연결 유지 중)
        - 끊김 판정:
          A) raw 마지막 'offline' + (now - 마지막.checked_at) >= 임계분
          B) raw 비어있음 + (기준 출근 + 임계분) <= now
          (경과 시간에서 점심·가운데 휴가 겹침은 뺀다)
        - 임계분: hr.policy_settings.disconnect_alert_minutes (기본 30)
        - 점심: lunch_start/lunch_end (기본 12:00/13:00)
        """
        email = emp.get("email")
        if not email:
            return

        emp_id = emp["id"]

        # 공휴일이면 끊김 알림 스킵 (근무일이 아니므로) — 상태도 리셋.
        if holiday_name:
            self._disconnect_notified.pop(emp_id, None)
            return

        # 1) 오늘 시프트 조회
        try:
            shift = self.db.get_employee_shift(emp_id, today)
        except Exception as e:
            self.logger.debug(
                f"  [disconnect] get_employee_shift 실패 (emp={emp_id}): {e}"
            )
            return
        if (
            not shift
            or shift.get("type") == "off"
            or not shift.get("start")
            or not shift.get("end")
        ):
            # 휴무/미배정 → 상태 리셋
            self._disconnect_notified.pop(emp_id, None)
            return

        # 2) 현재 KST 시각 — now가 timezone-aware(UTC)면 KST로 변환
        if now.tzinfo is not None:
            now_kst = now.astimezone(KST)
        else:
            # 비정상 케이스: tz 없으면 system tz 가정 (컨테이너 TZ=Asia/Seoul)
            now_kst = now

        # 3) 시프트 시각 [start, end] 밖이면 알림 안 함 (KST today 기준)
        try:
            sh_h, sh_m = map(int, str(shift["start"]).split(":"))
            eh_h, eh_m = map(int, str(shift["end"]).split(":"))
        except (ValueError, AttributeError):
            return

        # 야간 시프트(end <= start, 예: 22:00~06:00)는 끊김 알림 대상 X — 복잡해서 skip
        if (eh_h * 60 + eh_m) <= (sh_h * 60 + sh_m):
            self._disconnect_notified.pop(emp_id, None)
            return

        # 0) 알림 공용 판단 — 종일 휴가·근무 등 알림 없는 날이면 상태 리셋 후 스킵,
        #    시간형 휴가 중·시간형 근무 시작 후면 스킵. 회사 WiFi에 안 잡히는 게 정상인 시간.
        try:
            ctx = self._alert_context(emp_id, today, shift, now)
        except Exception as e:
            self.logger.debug(f"  [disconnect] 알림 판단 실패 (emp={emp_id}): {e}")
            return
        if ctx["no_alert_today"]:
            self._disconnect_notified.pop(emp_id, None)
            return
        if ctx["exempt_now"]:
            return

        # 근무 시간 = 유효 근무 구간 [기준 출근, 기준 퇴근]
        shift_start_dt = ctx["ref_in"].astimezone(KST)
        shift_end_dt = ctx["ref_out"].astimezone(KST)
        # 가운데 휴가 구간 — 끊김 경과 시간에서 뺀다
        middle_leaves = [
            (r["corrected_check_in"].astimezone(KST), r["corrected_check_out"].astimezone(KST))
            for r in ctx["timed_leave"]
        ]

        def _minus_leaves(start_dt, end_dt, sec):
            for ls, le in middle_leaves:
                _s, _e = max(start_dt, ls), min(end_dt, le)
                sec -= max(0.0, (_e - _s).total_seconds())
            return sec

        if now_kst < shift_start_dt or now_kst > shift_end_dt:
            # 근무시간 밖 → 상태 리셋 (다음 근무시간에 깨끗하게 시작)
            self._disconnect_notified.pop(emp_id, None)
            return

        # 4) 점심시간 안이면 알림 안 함 (+ 끊김 계산에서 점심 제외용으로 구간 보존)
        lunch_start_raw = self.db.get_policy("lunch_start") or "12:00"
        lunch_end_raw = self.db.get_policy("lunch_end") or "13:00"
        lunch_start_dt = None
        lunch_end_dt = None
        try:
            ls_h, ls_m = map(int, str(lunch_start_raw).split(":"))
            le_h, le_m = map(int, str(lunch_end_raw).split(":"))
            lunch_start_dt = now_kst.replace(
                hour=ls_h, minute=ls_m, second=0, microsecond=0
            )
            lunch_end_dt = now_kst.replace(
                hour=le_h, minute=le_m, second=0, microsecond=0
            )
            if lunch_start_dt <= now_kst <= lunch_end_dt:
                return
        except (ValueError, AttributeError):
            lunch_start_dt = None
            lunch_end_dt = None

        # 5) 임계분 정책 (기본 30)
        try:
            threshold_min = int(self.db.get_policy("disconnect_alert_minutes") or 30)
        except (TypeError, ValueError):
            threshold_min = 30

        # 6) 오늘 presence_raw 조회 (오름차순)
        try:
            raw = self.db.get_presence_raw_by_work_date(emp_id, today, cutoff_hour)
        except Exception as e:
            self.logger.debug(
                f"  [disconnect] get_presence_raw_by_work_date 실패 (emp={emp_id}): {e}"
            )
            return

        # 7) 끊김 판정
        disconnected = False
        disconnect_at: Optional[datetime] = None  # 연결 끊김 감지 시각(마지막 offline checked_at)

        if not raw:
            # 오늘 전환 기록이 0건이어도, 마지막 전환이 'online'이면 04:00 경계를 넘어
            # 연결이 유지된 기기(전환이 안 일어나 침묵)일 뿐 미감지가 아니다 → 스킵.
            try:
                last = self.db.get_last_presence_status(emp_id)
            except Exception as e:
                self.logger.debug(
                    f"  [disconnect] get_last_presence_status 실패 (emp={emp_id}): {e}"
                )
                last = None
            if last and last["status"] == "online":
                self._disconnect_notified.pop(emp_id, None)
                return

            # B) 오늘 한 번도 안 잡힘 — 시프트 시작 + 임계분이 지났는지 확인
            #     비교는 같은 timezone 기준(now_kst aware vs shift_start_dt aware → OK)
            _eff_sec_b = (now_kst - shift_start_dt).total_seconds()
            if lunch_start_dt is not None and lunch_end_dt is not None:
                _ovs = max(shift_start_dt, lunch_start_dt)
                _ove = min(now_kst, lunch_end_dt)
                _eff_sec_b -= max(0.0, (_ove - _ovs).total_seconds())
            _eff_sec_b = _minus_leaves(shift_start_dt, now_kst, _eff_sec_b)
            if _eff_sec_b >= threshold_min * 60:
                disconnected = True
        else:
            last_record = raw[-1]
            if last_record["status"] == "online":
                # 연결됨 → 상태 리셋 후 return (재연결 후 또 끊기면 다시 발송)
                self._disconnect_notified.pop(emp_id, None)
                return
            elif last_record["status"] == "offline":
                # A) 마지막 offline 이후 임계분 경과 여부
                last_offline_at = last_record["checked_at"]
                # presence_raw.checked_at은 timezone-aware (DB timestamptz)
                # 경과는 유효 근무 구간 시작부터 센다(오전반차 중 끊긴 것은 세지 않음).
                _lo_kst = (
                    last_offline_at.astimezone(KST)
                    if last_offline_at.tzinfo is not None
                    else last_offline_at
                )
                _from = max(_lo_kst, shift_start_dt)
                elapsed = (now_kst - _from).total_seconds()
                if lunch_start_dt is not None and lunch_end_dt is not None:
                    _ovs = max(_from, lunch_start_dt)
                    _ove = min(now_kst, lunch_end_dt)
                    elapsed -= max(0.0, (_ove - _ovs).total_seconds())
                elapsed = _minus_leaves(_from, now_kst, elapsed)
                if elapsed >= threshold_min * 60:
                    disconnected = True
                    disconnect_at = last_offline_at

        if not disconnected:
            return

        # 8) 오늘 이미 보낸 적 있으면 스킵
        today_str = today.isoformat()
        if self._disconnect_notified.get(emp_id) == today_str:
            return

        # 9) 알림 발송 (createNotifications 경유)
        emp_name = emp.get("name", "")
        body_lines = [
            f"{emp_name} 님,",
            "",
            f"사내 WiFi 연결이 {threshold_min}분 이상 확인되지 않았습니다.",
            "현재 연결 상태를 확인해주세요.",
            "",
            "[해당 메일은 자동 전송 되었습니다.]",
        ]
        if disconnect_at is not None:
            try:
                disconnect_at_kst = (
                    disconnect_at.astimezone(KST)
                    if disconnect_at.tzinfo is not None
                    else disconnect_at
                )
                body_lines.insert(
                    2,
                    f"연결 끊김 감지 시각: {disconnect_at_kst.strftime('%Y-%m-%d %H:%M:%S')} (KST)",
                )
            except Exception:
                pass
        body = "\n".join(body_lines)

        self._notify([emp_id], "disconnect", "WIFI 연결 끊김 알림", body, "attendance")
        self._disconnect_notified[emp_id] = today_str
        self.logger.info(
            f"  [disconnect] 알림 발송 (emp={emp_id}, name={emp_name}, "
            f"email={email}, threshold={threshold_min}분)"
        )

    def run(self):
        """메인 루프. time.monotonic() 기반 fixed-rate scheduling.

        run_once() 소요 시간이 sleep에 누적되지 않도록 다음 wake-up 시각을 절대값으로 계산.
        근태 분 단위 정확성 위해 정확히 interval을 유지.
        """
        self.logger.info("Aggregator 시작")
        self.logger.info(
            f"INTERVAL_SECONDS={self.config.interval_seconds}, "
            f"LOG_LEVEL={self.config.log_level}"
        )

        next_run_at = time.monotonic()
        interval = self.config.interval_seconds

        while self.running:
            try:
                now = time.monotonic()

                if now >= next_run_at:
                    next_run_at += interval
                    self.aggregate_today()

                    behind = time.monotonic() - next_run_at
                    if behind > 0:
                        skip_count = int(behind // interval) + 1
                        self.logger.warning(
                            f"사이클이 {behind:.1f}초 지연됨 — {skip_count}회 skip"
                        )
                        next_run_at += skip_count * interval
                else:
                    sleep_time = min(1.0, next_run_at - now)
                    time.sleep(sleep_time)

            except Exception as e:
                self.logger.exception(f"Aggregate 루프 예외: {e}")
                time.sleep(60)
                next_run_at = time.monotonic()

        self.logger.info("Aggregator 정상 종료")

    def stop(self, sig=None, frame=None):
        self.logger.info(f"종료 시그널 수신 ({sig}) — 다음 루프에서 종료")
        self.running = False


def main():
    aggregator = Aggregator()
    signal.signal(signal.SIGINT, aggregator.stop)
    if hasattr(signal, "SIGTERM"):
        try:
            signal.signal(signal.SIGTERM, aggregator.stop)
        except (ValueError, OSError):
            pass
    try:
        aggregator.run()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
