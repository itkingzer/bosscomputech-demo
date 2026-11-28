import { useState, type FormEvent } from 'react';
import { AlertCircle } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useDepartmentReadOnly } from '../context/DepartmentAccess';
import { formatDateDMY, getLocalDateStr, type ActivityLog, type UserAccount } from '../types';
import { getOnsiteFollowup, type OnsiteFollowupReport, type OnsiteFollowupTarget } from '../utils/onsiteFollowup';
import { Modal, modalInputClass, modalLabelClass, modalPrimaryBtnClass, modalSecondaryBtnClass } from './ui/Modal';

interface FollowupJob {
  target: OnsiteFollowupTarget;
  title: string;
  detail: string;
  logs?: ActivityLog[] | null;
}

type FollowupGroup = { report: OnsiteFollowupReport; jobs: FollowupJob[] };

export function FrontdeskOnsiteFollowups({ technicians, onSaved, onOpenDispatch }: {
  technicians: UserAccount[];
  onSaved: (message: string) => void;
  onOpenDispatch: (targets: OnsiteFollowupTarget[], report: OnsiteFollowupReport) => void;
}) {
  const { items, orders, repairTickets, projects, saveOnsiteFollowup } = useApp();
  const readOnly = useDepartmentReadOnly();
  const [selectedId, setSelectedId] = useState<string>();
  const [date, setDate] = useState('');
  const [timeSlot, setTimeSlot] = useState('ทั้งวัน');
  const [techs, setTechs] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const jobs: FollowupJob[] = [
    ...items.filter(item => item.status === 'assigned_onsite' && !item.project_id).map(item => {
      const order = orders.find(entry => entry.id === item.order_id);
      return {
        target: { kind: 'item' as const, id: item.id },
        title: order ? `${order.bill_no || order.id} · ${order.customer_name}` : item.model_name,
        detail: item.model_name,
        logs: item.activity_logs
      };
    }),
    ...repairTickets.filter(ticket => ticket.status !== 'returned_closed' && ticket.repair_status !== 'completed')
      .map(ticket => ({
        target: { kind: 'repair' as const, id: ticket.id },
        title: `${ticket.ticket_no} · ${ticket.customer_name}`,
        detail: ticket.device_model || 'งานซ่อม Onsite',
        logs: ticket.activity_logs
      })),
    ...projects.filter(project => project.status !== 'completed').flatMap(project =>
      (project.site_visits ?? []).filter(visit => visit.visit_status !== 'completed').map(visit => ({
        target: { kind: 'project' as const, id: project.id, visitId: visit.id },
        title: `${project.site_name} · ${project.customer_name}`,
        detail: visit.visit_scope,
        logs: project.activity_logs
      }))
    )
  ];

  const groups = new Map<string, FollowupGroup>();
  for (const job of jobs) {
    const report = getOnsiteFollowup(job.logs, job.target.kind === 'project' ? job.target.visitId : undefined);
    if (report?.status !== 'awaiting_schedule') continue;
    const group = groups.get(report.report_id);
    if (group) group.jobs.push(job);
    else groups.set(report.report_id, { report, jobs: [job] });
  }
  const selected = selectedId ? groups.get(selectedId) : undefined;
  const groupsByTechnician = new Map<string, FollowupGroup[]>();
  for (const group of groups.values()) {
    const technician = group.report.reported_by?.trim() || 'ไม่ระบุผู้แจ้ง';
    const technicianJobs = groupsByTechnician.get(technician);
    if (technicianJobs) technicianJobs.push(group);
    else groupsByTechnician.set(technician, [group]);
  }
  // Report dates use the local calendar. A follow-up can be scheduled starting the next day.
  const minDate = selected && selected.report.reported_date >= getLocalDateStr()
    ? getLocalDateStr(1)
    : getLocalDateStr();

  async function schedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !selectedId || readOnly || saving || !techs.length) return;
    setError('');
    setSaving(true);
    try {
      const results = await Promise.allSettled(selected.jobs.map(({ target }) =>
        saveOnsiteFollowup(target, { kind: 'schedule', reportId: selectedId, date, timeSlot, techs })
      ));
      const count = results.filter(result => result.status === 'fulfilled' && result.value).length;
      if (count === selected.jobs.length) {
        setSelectedId(undefined);
        onSaved(`มอบหมายงานรอบที่ ${selected.report.round + 1} วันที่ ${formatDateDMY(date)} แล้ว`);
      } else {
        setError(`บันทึกได้ ${count} จาก ${selected.jobs.length} รายการ กรุณาตรวจสอบคิวแล้วลองใหม่`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="งาน Onsite ที่ต้องนัดต่อ" className="space-y-3 rounded-3xl border border-slate-200 bg-slate-50/60 p-4 dark:border-white/[0.08] dark:bg-white/[0.02] sm:p-5">
      <h2 className="flex items-center gap-2.5 text-sm font-bold text-slate-900 dark:text-white sm:text-base">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border-l-4 border-amber-500 bg-white dark:bg-white/[0.05]">
          <AlertCircle className="size-5" aria-hidden="true" />
        </span>
        <span className="flex-1">งาน Onsite ไม่เสร็จ · รอนัดทำต่อ</span>
        <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-bold text-slate-600 dark:bg-white/[0.08] dark:text-slate-300">{groups.size}</span>
      </h2>
      {!groups.size && <p className="py-3 text-center text-xs italic text-slate-600 dark:text-slate-400">ไม่มีงาน Onsite ที่รอนัดทำต่อ</p>}
      {[...groupsByTechnician].sort(([a], [b]) => a.localeCompare(b, 'th')).map(([technician, technicianJobs]) => (
        <section key={technician} className="space-y-2 border-t border-slate-200 pt-3 dark:border-white/[0.08]">
          <h3 className="flex flex-wrap items-center gap-2 break-words font-bold">
            {technician}
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900 dark:bg-amber-900/60 dark:text-amber-100">
              {technicianJobs.length} งาน
            </span>
          </h3>
          <div className="grid gap-3 md:grid-cols-2">
            {technicianJobs.map(({ report, jobs: groupJobs }) => (
              <article key={report.report_id} className="min-w-0 space-y-2 break-words rounded-xl border border-slate-200 bg-white p-3 dark:border-white/10 dark:bg-white/[0.04]">
                <h4 className="font-bold">{groupJobs[0].title}</h4>
                <p className="text-sm">{groupJobs.map(job => job.detail).join(' · ')}</p>
                <p className="text-sm">รอบที่ {report.round} ไม่เสร็จ · {formatDateDMY(report.reported_date)}</p>
                <p className="whitespace-pre-wrap text-sm">{report.report_note}</p>
                <button type="button" disabled={readOnly} className={modalPrimaryBtnClass} onClick={() => {
                  if (groupJobs[0].target.kind !== 'project') {
                    onOpenDispatch(groupJobs.map(job => job.target), report);
                    return;
                  }
                  setSelectedId(report.report_id);
                  setDate(report.reported_date >= getLocalDateStr() ? getLocalDateStr(1) : getLocalDateStr());
                  setTimeSlot('ทั้งวัน');
                  setTechs([]);
                  setError('');
                }}>{groupJobs[0].target.kind === 'project' ? 'นัดงาน' : 'ส่งงาน'}รอบที่ {report.round + 1}</button>
              </article>
            ))}
          </div>
        </section>
      ))}
      {selected && (
        <Modal open onClose={() => { if (!saving) setSelectedId(undefined); }}
          title={`มอบหมายงาน Onsite รอบที่ ${selected.report.round + 1}`} subtitle={selected.jobs[0].title}>
          <form onSubmit={schedule} className="space-y-3">
            <label className={modalLabelClass}>
              วันที่เข้าทำต่อ
              <input type="date" required min={minDate} value={date} disabled={saving} className={modalInputClass}
                onChange={event => setDate(event.target.value)} />
            </label>
            <label className={modalLabelClass}>
              ช่วงเวลา
              <select value={timeSlot} disabled={saving} className={modalInputClass} onChange={event => setTimeSlot(event.target.value)}>
                <option>ทั้งวัน</option><option>เช้า</option><option>บ่าย</option>
              </select>
            </label>
            <fieldset disabled={saving} className="space-y-1">
              <legend className={modalLabelClass}>ทีมช่าง Onsite</legend>
              {!technicians.length && <p className="text-sm">ยังไม่มีช่าง Onsite ที่เปิดใช้งาน</p>}
              {technicians.map(tech => (
                <label key={tech.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" checked={techs.includes(tech.name)} onChange={event => {
                    const checked = event.target.checked;
                    setTechs(prev => checked ? [...prev, tech.name] : prev.filter(name => name !== tech.name));
                  }} />
                  {tech.name}
                </label>
              ))}
            </fieldset>
            {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="submit" disabled={readOnly || saving || !techs.length} className={modalPrimaryBtnClass}>
                {saving ? 'กำลังบันทึก…' : 'บันทึกนัดและมอบหมาย'}
              </button>
              <button type="button" disabled={saving} className={modalSecondaryBtnClass} onClick={() => setSelectedId(undefined)}>ยกเลิก</button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
