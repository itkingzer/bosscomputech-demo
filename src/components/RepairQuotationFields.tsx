import { useId } from 'react';
import type { RepairTicket } from '../types';
import { modalInputClass, modalLabelClass } from './ui/Modal';

export const repairQuotationValidationMessage =
  'ระบุรายการที่เสนอราคาและยอดเงินให้ครบ โดยใช้ทศนิยมได้ไม่เกิน 2 ตำแหน่ง';

export function createRepairQuotation(description: string, amount: string): RepairTicket['repair_quotation'] {
  const total = Number(amount);
  if (!description.trim() || !/^\d+(\.\d{1,2})?$/.test(amount.trim()) || !Number.isSafeInteger(Math.round(total * 100))) {
    return null;
  }
  return { description: description.trim(), total, issued_at: new Date().toISOString() };
}

export function RepairQuotationFields({ description, amount, onDescriptionChange, onAmountChange }: {
  description: string;
  amount: string;
  onDescriptionChange: (value: string) => void;
  onAmountChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <>
      <div>
        <label htmlFor={`${id}-description`} className={modalLabelClass}>รายการซ่อมและอะไหล่ที่เสนอ</label>
        <textarea
          id={`${id}-description`}
          rows={3}
          maxLength={1000}
          className={modalInputClass}
          value={description}
          onChange={e => onDescriptionChange(e.target.value)}
        />
      </div>
      <div>
        <label htmlFor={`${id}-amount`} className={modalLabelClass}>ยอดเสนอราคารวม (บาท)</label>
        <input
          id={`${id}-amount`}
          inputMode="decimal"
          className={modalInputClass}
          value={amount}
          onChange={e => onAmountChange(e.target.value)}
        />
      </div>
    </>
  );
}
