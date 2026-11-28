import { useState, type FormEvent } from 'react';
import { useApp } from '../context/AppContext';
import { useDepartmentReadOnly } from '../context/DepartmentAccess';
import { newUuid } from '../utils/domainHelpers';
import type { OnsiteFollowupTarget } from '../utils/onsiteFollowup';
import { modalInputClass, modalLabelClass, modalPrimaryBtnClass, modalSecondaryBtnClass } from './ui/Modal';

export function OnsiteFollowupReport({ targets, round, previousNote, onSaved, disabled }: {
  targets: OnsiteFollowupTarget[];
  round: number;
  previousNote?: string;
  onSaved: () => void;
  disabled?: boolean;
}) {
  const { saveOnsiteFollowup } = useApp();
  const readOnly = useDepartmentReadOnly();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reportId] = useState(newUuid);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || disabled || saving || !note.trim()) return;
    setSaving(true);
    setError('');
    try {
      const results = await Promise.allSettled(targets.map(target =>
        saveOnsiteFollowup(target, { kind: 'report', note, reportId })
      ));
      const saved = results.filter(result => result.status === 'fulfilled' && result.value).length;
      if (saved === targets.length) {
        onSaved();
      } else {
        setError(`ส่งสำเร็จ ${saved} จาก ${targets.length} รายการ กรุณาตรวจสอบคิวแล้วลองใหม่`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-sm font-semibold">เข้าทำรอบที่ {round}</p>
      {previousNote && <p className="whitespace-pre-wrap break-words text-sm">หมายเหตุรอบก่อน: {previousNote}</p>}
      {!readOnly && (open ? (
        <form onSubmit={submit} className="space-y-2">
          <label className={modalLabelClass}>
            หมายเหตุงานไม่เสร็จ
            <textarea className={modalInputClass} rows={3} required maxLength={1000} disabled={saving}
              value={note} onChange={event => setNote(event.target.value)} />
          </label>
          {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={modalPrimaryBtnClass} disabled={disabled || saving || !note.trim()}>
              {saving ? 'กำลังส่ง…' : `แจ้งหน้าร้านให้นัดรอบที่ ${round + 1}`}
            </button>
            <button type="button" className={modalSecondaryBtnClass} disabled={saving} onClick={() => setOpen(false)}>ยกเลิก</button>
          </div>
        </form>
      ) : (
        <button type="button" className={modalSecondaryBtnClass} disabled={disabled} onClick={() => setOpen(true)}>งานไม่เสร็จ</button>
      ))}
    </div>
  );
}
