// 화면 이동 전 확인 — 저장하지 않은 글이 있는 화면이 확인 함수를 등록하면, app/page.tsx 의 navigate(왼쪽 메뉴·알림·대시보드 카드)가
// 옮기기 전에 부르고 false 면 옮기지 않는다. 등록한 화면이 없으면 그대로 옮긴다. 화면은 떠날 때 해제한다.

type LeaveGuard = () => boolean;
let current: LeaveGuard | null = null;

/** 확인 함수 등록 — 해제 함수를 돌려준다 (useEffect 정리에 그대로 쓴다). 그 사이 다른 함수가 등록됐으면 건드리지 않는다 */
export function setPageLeaveGuard(guard: LeaveGuard): () => void {
  current = guard;
  return () => {
    if (current === guard) current = null;
  };
}

/** 지금 화면을 떠나도 되는지 */
export function confirmPageLeave(): boolean {
  return current ? current() : true;
}
