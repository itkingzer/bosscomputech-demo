import type { ActivityLog } from '../types';

export type OnsiteFollowupTarget =
  | { kind: 'item' | 'repair'; id: string }
  | { kind: 'project'; id: string; visitId: string };

export type OnsiteFollowupChange =
  | { kind: 'report'; note: string; reportId: string }
  | { kind: 'schedule'; reportId: string; date: string; timeSlot: string; techs: string[]; routeZone?: string };

export type OnsiteFollowupReport = NonNullable<ReturnType<typeof getOnsiteFollowup>>;

export function getOnsiteFollowup(logs: ActivityLog[] | null | undefined, visitId?: string) {
  if (!logs) return;
  for (let index = logs.length - 1; index >= 0; index--) {
    const followup = logs[index].onsite_followup;
    if (followup && followup.visit_id === visitId) return followup;
  }
}

export function awaitsOnsiteFollowup(logs: ActivityLog[] | null | undefined, visitId?: string) {
  return getOnsiteFollowup(logs, visitId)?.status === 'awaiting_schedule';
}
