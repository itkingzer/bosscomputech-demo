import { useState, type FormEvent, type ReactNode } from 'react';
import { useApp } from '../context/AppContext';
import { useDepartmentReadOnly } from '../context/DepartmentAccess';
import { newUuid } from '../utils/domainHelpers';
import type { OnsiteFollowupTarget } from '../utils/onsiteFollowup';
import { Modal, modalInputClass, modalLabelClass, modalSecondaryBtnClass } from './ui/Modal';

const incompleteButtonClass = 'inline-flex min-h-11 items-center justify-center rounded-xl bg-red-900 px-3 py-2 text-xs font-bold text-white transition-colors hover:bg-red-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-50';

export function OnsiteFollowupReport({ targets, round, previousNote, onSaved, disabled, children }: {
  targets: OnsiteFollowupTarget[];
  round: number;
  previousNote?: string;
  onSaved: () => void;
  disabled?: boolean;
  children?: ReactNode;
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
      {readOnly ? children : (
        <fieldset disabled={saving} className="grid min-w-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
          <button type="button" className={incompleteButtonClass} disabled={disabled} aria-haspopup="dialog"
            onClick={() => setOpen(true)}>งานไม่เสร็จ</button>
          {children}
        </fieldset>
      )}
      {!readOnly && open && (
        <Modal open title={`งานไม่เสร็จ รอบที่ ${round}`} maxWidthClass="max-w-md" lockScroll={false}
          accentClass="border-red-900/40" closeOnBackdrop={!saving} onClose={() => { if (!saving) setOpen(false); }}>
        <form onSubmit={submit} className="space-y-3">
          <label className={modalLabelClass}>
            หมายเหตุงานไม่เสร็จ
            <textarea autoFocus className={modalInputClass} rows={4} required maxLength={1000} disabled={saving}
              value={note} onChange={event => setNote(event.target.value)} />
          </label>
          {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-300">{error}</p>}
          <p className="text-xs text-slate-600 dark:text-slate-300">แจ้งหน้าร้านให้นัดรอบที่ {round + 1}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={modalSecondaryBtnClass} disabled={saving} onClick={() => setOpen(false)}>ยกเลิก</button>
            <button type="submit" className={incompleteButtonClass} disabled={disabled || saving || !note.trim()}>
              {saving ? 'กำลังส่ง…' : 'ยืนยันงานไม่เสร็จ'}
            </button>
          </div>
        </form>
        </Modal>
      )}
      {!open && <p className="text-xs font-semibold">เข้าทำรอบที่ {round}</p>}
      {previousNote && <p className="max-h-20 overflow-y-auto whitespace-pre-wrap break-words text-xs">หมายเหตุรอบก่อน: {previousNote}</p>}
    </div>
  );
}
