import { useState, type FormEvent } from 'react';
import { useApp } from '../context/AppContext';
import { useDepartmentReadOnly } from '../context/DepartmentAccess';
import type { RepairTicket } from '../types';
import {
  createRepairQuotation, RepairQuotationFields, repairQuotationValidationMessage
} from './RepairQuotationFields';
import { modalPrimaryBtnClass } from './ui/Modal';

export function FrontdeskRepairQuotation({ ticket, onSaved }: {
  ticket: RepairTicket;
  onSaved: () => void;
}) {
  const { saveRepairTicket } = useApp();
  const readOnly = useDepartmentReadOnly();
  const [description, setDescription] = useState(ticket.repair_quotation?.description ?? '');
  const [amount, setAmount] = useState(String(ticket.repair_quotation?.total ?? ''));
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const hasChanges = description.trim() !== (ticket.repair_quotation?.description ?? '') ||
    amount.trim() !== String(ticket.repair_quotation?.total ?? '');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (readOnly || isSaving || !hasChanges) return;
    const quotation = createRepairQuotation(description, amount);
    if (!quotation) {
      setError(repairQuotationValidationMessage);
      return;
    }
    setError('');
    setIsSaving(true);
    try {
      const saved = await saveRepairTicket(ticket.id, { repair_quotation: quotation });
      if (!saved) throw new Error('Repair quotation save failed');
      onSaved();
    } catch {
      setError('บันทึกใบเสนอราคาไม่สำเร็จ กรุณาตรวจสอบข้อมูลงานล่าสุดแล้วลองอีกครั้ง');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <fieldset disabled={readOnly || isSaving} className="space-y-3 rounded-xl border border-slate-200 p-4 dark:border-white/10">
        <legend className="px-1 font-bold">ใบเสนอราคาซ่อม</legend>
        <RepairQuotationFields
          description={description}
          amount={amount}
          onDescriptionChange={setDescription}
          onAmountChange={setAmount}
        />
        {error && <p role="alert" className="text-sm font-semibold text-rose-700 dark:text-rose-300">{error}</p>}
        {!readOnly && (
          <button type="submit" disabled={!hasChanges} className={modalPrimaryBtnClass}>
            {isSaving ? 'กำลังบันทึก…' : 'บันทึกใบเสนอราคา'}
          </button>
        )}
      </fieldset>
    </form>
  );
}
