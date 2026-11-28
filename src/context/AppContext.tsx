import React, { createContext, useContext, useMemo, useState, useEffect, useRef } from 'react';
import { useDepartmentReadOnly } from './DepartmentAccess';
import { UserAccount, Order, Item, RepairTicket, RepairStatus, RepairLifecycleStatus, ServiceType, RouteCode, JobCategory, Product, StockPO, ProductCategory, getRouteByDistrict, ActivityLog, computeWarrantyExpire, REPAIR_LIFECYCLE_META, ReceivedChannel, ROUTE_DEFINITIONS, WarrantyLookupResult, lookupWarrantyBySerial as lookupWarrantyHelper, Project, ProjectItem, ProjectItemType, ProjectMaterialRequestStatus, Contract, ContractItem, BILLING_BADGE_META, getOrderBillingBadgeKey, SiteVisit, SiteVisitItemRef, SiteVisitPrepStatus, SiteVisitStatus } from '../types';
import { INITIAL_USERS, INITIAL_ORDERS, INITIAL_ITEMS, INITIAL_REPAIR_TICKETS, INITIAL_PRODUCTS, INITIAL_STOCK_POS, INITIAL_PROJECTS, INITIAL_CONTRACTS } from '../data/initialData';
import { createClient, SupabaseClient, type User } from '@supabase/supabase-js';
import { newUuid, isSerialDuplicate, isNonPrepCableOrConsumable, isServiceItem, canChangeDraftOrder, canConfigureSupabase } from '../utils/domainHelpers';
import type { OrderDraftEdit, OrderHeaderEdit } from '../types';
import { getLocalDateStr } from '../types';
import { isRepairReturnDispatched, worksInPosition } from '../utils/domainHelpers';
import { awaitsOnsiteFollowup, getOnsiteFollowup, type OnsiteFollowupChange, type OnsiteFollowupTarget } from '../utils/onsiteFollowup';

const safeLoadJson = <T,>(key: string, fallback: T): T => {
  try {
    const saved = localStorage.getItem(key);
    if (!saved) return fallback;
    return JSON.parse(saved) as T;
  } catch (err) {
    console.warn(`Failed to parse localStorage key "${key}":`, err);
    return fallback;
  }
};

const safeSaveJson = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`Failed to save localStorage key "${key}":`, err);
  }
};

const generateUniqueTicketNo = (existingTickets: RepairTicket[]): string => {
  const thaiYear = new Date().getFullYear() + 543;
  const used = new Set(existingTickets.map(t => t.ticket_no).filter(Boolean));
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = `REP-${thaiYear}-${Math.floor(100 + Math.random() * 900)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `REP-${thaiYear}-${String(Date.now()).slice(-5)}`;
};

// ==============================================================================
// Activity & Audit Log helpers
// สร้าง log entry ใหม่ (ISO timestamp + ชื่อพนักงานผู้กระทำ + บทบาท + หมายเหตุ)
// ==============================================================================
const makeLog = (
  action: string,
  actor: string,
  role: string | undefined,
  note?: string
): ActivityLog => ({
  timestamp: new Date().toISOString(),
  action,
  actor: actor || 'ระบบ',
  role: role as ActivityLog['role'],
  note
});

// ต่อ log ใหม่เข้ากับ array เดิม (immutable)
const appendLog = (logs: ActivityLog[] | undefined | null, entry: ActivityLog): ActivityLog[] => [
  ...(logs || []),
  entry
];

function hasPendingSiteVisitPrep(
  items: Item[], projectId: string, refs: SiteVisitItemRef[], visitId?: string, preparedItemId?: string
) {
  return items.some(item => {
    if (item.project_id !== projectId || item.status !== 'pending_prep' || item.id === preparedItemId) return false;
    if (item.site_visit_id) return item.site_visit_id === visitId;
    return refs.some(ref => ref.project_item_id && item.project_item_id
      ? ref.project_item_id === item.project_item_id
      : ref.name === item.model_name);
  });
}

export function canCompleteSiteVisit(visit: SiteVisit) {
  return visit.visit_status !== 'completed'
    && (visit.prep_status === 'ready_for_pickup' || visit.prep_status === 'dispatched');
}

export function canCompleteProjectHandover(project: Project, items: Item[]) {
  return project.status !== 'completed'
    && (project.site_visits || []).every(visit => visit.visit_status === 'completed')
    && !items.some(item => item.project_id === project.id
      && (item.status === 'pending_prep' || item.status === 'raw_stock'));
}

const recordPrepEvent = (
  entry: ActivityLog, kind: NonNullable<ActivityLog['prep_event']>['kind'], item: Item,
  actorId: string | undefined, serial = item.serial_number
) => {
  entry.prep_event = {
    kind,
    model: item.model_name,
    actor_id: actorId,
    serial,
    reference: item.project_id || item.order_id || item.po_no
  };
};

// ------------------------------------------------------------------------------
// Onsite -> In-House Repair handoff payload
// ------------------------------------------------------------------------------
export interface OnsiteHandoffPayload {
  /** งาน Onsite ต้นทาง (ถ้ามี) — จะถูกปิดงานทันทีหลังส่งต่อ */
  origin?: {
    kind: 'item' | 'ticket';
    id: string;
  } | null;
  customer_name: string;
  customer_phone?: string;
  district: string;
  delivery_location?: string;
  province_custom?: string;
  device_model?: string;
  walkin_sn?: string;
  accessories?: string[];
  accessories_other?: string;
  fault_symptom: string;
  received_channel?: ReceivedChannel;
  send_to_repair_shop?: boolean;
  photo_urls?: string[];
}

type ServiceSheetAction =
  | { kind: 'edit'; fields: Pick<RepairTicket, 'customer_name' | 'customer_phone' | 'device_model' | 'walkin_sn' | 'fault_symptom' | 'delivery_location'> }
  | { kind: 'withdraw' | 'delete' };

interface AppContextType {
  serviceSheetHistory: RepairTicket[];
  manageServiceSheet: (ticketId: string, action: ServiceSheetAction) => Promise<void>;
  currentUser: UserAccount | null;
  login: (username: string, password: string) => Promise<string | null>;
  usesSupabaseAuth: boolean;
  databaseError: string | null;
  manageStaff: (input: { action: 'save' | 'invite-admin'; id?: string; name: string; username: string; password: string; role: UserAccount['role']; work_positions: UserAccount['role'][] }
    | { action: 'set-active'; id: string; active: boolean }
    | { action: 'update-profile'; id: string; profile: Partial<UserAccount> }
    | { action: 'grant-superadmin'; id: string }
    | { action: 'delete'; id: string }) => Promise<string | null>;
  requestPasswordReset: (email: string) => Promise<string | null>;
  passwordRecovery: 'checking' | 'ready' | 'invalid' | 'complete' | null;
  updateRecoveredPassword: (password: string) => Promise<string | null>;
  closePasswordRecovery: () => void;
  logout: () => void;
  users: UserAccount[];
  addUser: (user: Omit<UserAccount, 'id'>) => Promise<boolean>;
  updateUser: (id: string, updates: Partial<UserAccount>) => Promise<boolean>;
  deleteUser: (id: string) => void;
  markOrderBilled: (orderId: string, taxInvoiceNo?: string) => void;
  markProjectBilled: (projectId: string, taxInvoiceNo?: string) => void;

  orders: Order[];
  items: Item[];
  repairTickets: RepairTicket[];
  products: Product[];
  stockPOs: StockPO[];
  projects: Project[];
  contracts: Contract[];
  addContract: (payload: Omit<Contract, 'id' | 'created_at' | 'items'> & { items: Omit<ContractItem, 'id' | 'contract_id'>[] }) => Contract;
  updateContractStatus: (contractId: string, status: Contract['status']) => void;

  // Project & Site Installation Module (PRJ-2026-XXX)
  createProject: (payload: {
    id?: string;
    site_name: string;
    customer_name: string;
    phone: string;
    location: string;
    district?: string;
    created_by: string;
    start_date: string;
    due_date: string;
    assigned_techs?: string[];
    items: {
      product_id?: string;
      model_name: string;
      item_type: ProjectItemType;
      unit?: Product['unit'];
      qty_required: number;
      unit_cost: number;
      unit_price: number;
      warranty_years?: number;
    }[];
  }) => Promise<Project>;
  addProjectAddonItems: (
    projectId: string,
    payload: {
      added_by: string;
      items: {
        product_id?: string;
        model_name: string;
        item_type: ProjectItemType;
        unit?: Product['unit'];
        qty_required: number;
        unit_cost: number;
        unit_price: number;
        warranty_years?: number;
      }[];
      note?: string;
    }
  ) => void;
  releaseProjectBatch: (
    projectId: string,
    payload: {
      items: { project_item_id: string; qty: number }[];
      note?: string;
      site_visit_id?: string;
    }
  ) => Promise<{ batchNo: number; equipmentCount: number; consumableCount: number } | null>;
  removeProjectItem: (projectId: string, projectItemId: string) => void;
  scheduleSiteVisit: (
    projectId: string,
    payload: {
      visit_date: string;
      time_slot: string;
      assigned_techs: string[];
      visit_scope: string;
      items_to_take: SiteVisitItemRef[];
    }
  ) => SiteVisit | null;
  cutStockForSiteVisit: (
    projectId: string,
    visitId: string
  ) => Promise<{ batchNo: number; equipmentCount: number; consumableCount: number } | null>;
  updateSiteVisit: (
    projectId: string,
    visitId: string,
    patch: {
      prep_status?: SiteVisitPrepStatus;
      visit_status?: SiteVisitStatus;
      progress_note?: string;
      photo_urls?: string[];
      assigned_techs?: string[];
      visit_date?: string;
      time_slot?: string;
      visit_scope?: string;
    }
  ) => Promise<boolean>;
  prepFinishProjectEquipment: (
    itemId: string,
    serialNumber: string,
    voidDate: string,
    prepNote?: string
  ) => Promise<boolean>;
  addProjectDailyLog: (
    projectId: string,
    payload: {
      date?: string;
      tech_name: string;
      progress_percent: number;
      note: string;
      photo_urls: string[];
    }
  ) => void;
  createProjectMaterialRequest: (
    projectId: string,
    payload: {
      item_name: string;
      product_id?: string;
      qty: number;
      reason: string;
      requested_by: string;
    }
  ) => void;
  updateProjectMaterialRequestStatus: (
    projectId: string,
    requestId: string,
    status: ProjectMaterialRequestStatus
  ) => void;
  completeProjectHandover: (
    projectId: string,
    payload: {
      note?: string;
      photo_urls?: string[];
    }
  ) => Promise<boolean>;

  // Product Catalog CRUD (สินค้า/บริการที่ใช้ซ้ำได้)
  addProduct: (product: Omit<Product, 'id' | 'created_at' | 'updated_at'>) => void;
  updateProduct: (id: string, patch: Partial<Omit<Product, 'id'>>) => void;
  deleteProduct: (id: string) => void;

  createOrder: (order: Omit<Order, 'id' | 'created_at' | 'order_status'> & { planned_model?: string; planned_quantity?: number }) => Promise<boolean>;
  editOrder: (original: Order, changes: OrderHeaderEdit, draftChanges?: OrderDraftEdit) => Promise<boolean>;
  deleteDraftOrder: (orderId: string) => Promise<boolean>;
  updateOrderPOStatus: (orderId: string, status: 'waiting_po' | 'pending_purchasing' | 'po_received_in_stock', supplier?: string, poNo?: string) => void;
  receivePOIntoStock: (
    orderId: string,
    supplier?: string,
    poNo?: string,
    missingItems?: { model_name: string; qty: number; category?: ProductCategory; unit_cost?: number }[]
  ) => void;
  updateOrderCosts: (orderId: string, extraCost: number, itemCosts: Record<number, number>) => void;
  cutStock: (
    orderId: string,
    billNo: string,
    itemsToCut: { model_name: string; quantity: number; item_type?: 'hardware' | 'service'; supplier?: string; po_no?: string; prep_note?: string; unit_cost?: number; stockItemId?: string }[]
  ) => Promise<void>;

  // Proactive Stock Replenishment (Stock PO -> Storage Room raw_stock -> Prep -> In-Stock Ready -> Sales)
  createStockPO: (
    lines: Omit<StockPO, 'id' | 'status' | 'created_at' | 'received_at'>[],
    document: Omit<NonNullable<ActivityLog['stock_po_document']>, 'line'>
  ) => Promise<void>;
  receiveStockPOToStorage: (stockPoId: string, receipt?: ActivityLog['stock_po_receipt']) => Promise<void>;
  cancelStockPO: (stockPoId: string) => void;
  sendRawStockToPrep: (itemId: string) => void;
  movePrepStockToReady: (itemId: string, serialNumber: string, notes?: string) => Promise<boolean>;
  allocateStockToOrder: (orderId: string, billNo: string, stockItemIds: string[]) => void;

  // Prep operations
  acceptPrepTask: (itemId: string, techName: string) => Promise<void>;
  prepFinishToStock: (itemId: string, serialNumber: string, prepNote?: string) => Promise<boolean>;
  prepFinishToReadyStock: (itemId: string, serialNumber: string, prepNote?: string) => boolean;
  prepFinishLogoToStageB: (itemId: string, serialNumber: string, prepNote?: string) => Promise<boolean>;
  prepFinishAndDispatch: (itemId: string, serialNumber: string, voidDate: string, prepNote?: string) => Promise<boolean>;
  applyVoidAndDispatch: (itemId: string, voidDate: string) => Promise<void>;
  prepInboundStock: (modelName: string, serialNumber: string, notes?: string) => boolean;
  prepOutboundDispatch: (itemId: string, serialNumber: string, voidDate: string) => boolean;

  // DOA Defect Reporting & Supplier Replacement Tracking
  reportItemDOA: (itemId: string, payload: { serialNumber?: string; reason: string; notes?: string; photoUrls?: string[] }) => Promise<void>;
  markDoaSentToSupplier: (itemId: string, payload: { rmaNo: string; sentDate: string; notes?: string }) => Promise<void>;
  receiveDoaReplacement: (itemId: string, payload?: { sendDirectlyToPrep?: boolean; notes?: string }) => Promise<void>;

  assignOnsite: (itemId: string, techs: string[], jobCategory?: JobCategory) => void;
  scheduleItemDispatch: (
    itemId: string,
    payload: {
      scheduled_date: string;
      scheduled_time_slot: string;
      dispatch_route_zone: string;
      assigned_techs: string[];
      job_category?: JobCategory;
    }
  ) => Promise<void>;
  unscheduleItemDispatch: (itemId: string) => Promise<void>;
  scheduleRepairDispatch: (
    ticketId: string,
    payload: {
      scheduled_date: string;
      scheduled_time_slot: string;
      dispatch_route_zone: string;
      assigned_techs: string[];
      route_code?: RouteCode;
      due_date?: string | null;
      note?: string;
    }
  ) => Promise<void>;
  unscheduleRepairDispatch: (ticketId: string) => Promise<void>;
  removeSiteVisit: (projectId: string, visitId: string) => void;
  assignRepairTicketOnsite: (ticketId: string, techs: string[], jobCategory?: JobCategory) => void;
  acceptOnsiteJob: (itemId: string, techName: string) => Promise<boolean>;
  saveOnsiteFollowup: (target: OnsiteFollowupTarget, change: OnsiteFollowupChange) => Promise<boolean>;
  confirmOnsiteDelivery: (entries: { id: string; note?: string }[], photoUrls: string[], signatureUrl?: string) => Promise<void>;
  /**
   * ช่าง Onsite ส่งต่อเครื่องเข้าคิวซ่อมหน้าร้าน (Handoff to Repair Tech)
   * - สร้างใบรับซ่อมใหม่ (REP-...) ด้วย received_channel = 'onsite_pickup'
   * - ปิดงาน Onsite เดิมทันที (item -> delivered / ticket -> returned_closed)
   * - บันทึก activity log ฝั่งงาน Onsite ว่า "รับเครื่องกลับซ่อมและส่งต่อให้ช่างหน้าร้าน (ปิดงาน Onsite)"
   */
  completeOnsiteJobHandoff: (payload: OnsiteHandoffPayload) => Promise<{ ticketNo: string; ticket: RepairTicket }>;

  /**
   * รับแจ้งเหตุ / นัดช่างออกหน้างาน (Onsite Service / Pickup Call) จากฝ่ายหน้าร้าน
   * - สร้างใบงาน Onsite (REP-...) ด้วย intake_channel = 'onsite_pickup'
   * - มอบหมายทีมช่าง Onsite ทันที (assigned_techs + assigned_onsite_tech + assigned_at)
   * - งานจะไปปรากฏในคิว OnsiteView (assignedPickups) ให้ช่างกดรับงานต่อ
   * คืนค่า ticket ที่สร้างขึ้นเพื่อให้หน้าร้านพิมพ์ใบรับแจ้งงานได้ทันที
   */
  createOnsiteServiceCall: (payload: {
    customer_name: string;
    customer_phone?: string;
    district: string;
    delivery_location?: string;
    device_model?: string;
    walkin_sn?: string;
    fault_symptom: string;
    job_category?: JobCategory;
    assigned_techs: string[];
    accessories?: string[];
    accessories_other?: string;
  }) => Promise<RepairTicket>;

  createRepairTicket: (ticket: Omit<RepairTicket, 'id' | 'ticket_no' | 'created_at' | 'received_at' | 'status'>) => Promise<RepairTicket>;
  completeRepairTicket: (ticketId: string, status: RepairStatus, outcome: string, detail: string, parts: string) => void;
  closeRepairTicket: (ticketId: string) => void;
  /**
   * ส่งเครื่องซ่อมที่เสร็จแล้วเข้าคิวจัดสายรถ (Route & Technician Dispatch Queue)
   * - status = 'awaiting_dispatch', is_repair_return = true
   * - บันทึก activity log: "ส่งเข้าคิวจัดสายรถเพื่อมอบหมายช่าง Onsite ส่งคืนลูกค้า โดย [ชื่อพนักงาน]"
   */
  queueRepairTicketForDispatch: (ticketId: string) => Promise<void>;
  updateOrderDeliveryDate: (orderId: string, deliveryDate: string) => void;
  updateOrderRoute: (orderId: string, routeCode: RouteCode) => Promise<void>;
  updateOrderMap: (order: Order, changes: Pick<Order, 'delivery_map_url' | 'onsite_map_pin'>) => Promise<boolean>;
  confirmCustomerPickup: (itemId: string, voidDate?: string) => Promise<void>;
  updateRepairTicketDueDate: (ticketId: string, dueDate: string) => void;
  /**
   * ลูกค้ารับเครื่องซ่อมเองที่หน้าร้าน (ปิดงานทันที)
   * - repair_status = 'completed', status = 'returned_closed', returned_by = 'รับเองหน้าร้าน'
   * - บันทึก activity log + ย้ายเข้า CompletedLogsView
   */
  selfPickupRepairTicket: (ticketId: string, note?: string) => Promise<void>;
  /**
   * มอบหมายช่าง Onsite นำเครื่องซ่อมที่ซ่อมเสร็จแล้วไปส่งคืนลูกค้า
   * - ตั้ง is_repair_return = true, assigned_techs, route_code, status = 'dispatched_onsite'
   * - งานจะไปปรากฏใน OnsiteView (คิวส่งคืนเครื่องซ่อม)
   */
  dispatchRepairReturnOnsite: (
    ticketId: string,
    techs: string[],
    routeCode?: RouteCode,
    dueDate?: string
  ) => Promise<void>;
  /**
   * ช่าง Onsite ยืนยันส่งมอบเครื่องซ่อมคืนลูกค้าเสร็จสิ้น
   * - repair_status = 'completed', status = 'returned_closed', returned_by = ชื่อช่าง Onsite
   * - บันทึก activity log + ย้ายเข้า CompletedLogsView
   */
  completeRepairReturnOnsite: (ticketId: string, note?: string, photoUrls?: string[]) => Promise<void>;
  /** อัปเดตสถานะวงจรชีวิตงานซ่อม/RMA + บันทึก activity log อัตโนมัติ */
  updateRepairLifecycle: (ticketId: string, repairStatus: RepairLifecycleStatus, note?: string) => void;
  /** อัปเดตข้อมูล RMA (Supplier / Tracking / วันที่ส่ง-รับคืน / S/N ใหม่) + activity log อัตโนมัติ */
  updateRmaTracking: (
    ticketId: string,
    patch: {
      service_type?: ServiceType;
      included_accessories?: string | null;
      rma_supplier?: string | null;
      rma_tracking_no?: string | null;
      rma_sent_date?: string | null;
      rma_returned_date?: string | null;
      replacement_sn?: string | null;
      repair_status?: RepairLifecycleStatus;
    },
    note?: string
  ) => void;
  /**
   * บันทึกข้อมูลงานซ่อมทั้งหมดในครั้งเดียว (สถานะ + RMA + รายละเอียด/อะไหล่/ค่าใช้จ่าย)
   * พร้อม append activity log เพียง 1 รายการ และ sync legacy status ให้ CompletedLogsView
   */
  saveRepairTicket: (
    ticketId: string,
    patch: {
      service_type?: ServiceType;
      included_accessories?: string | null;
      rma_supplier?: string | null;
      rma_tracking_no?: string | null;
      rma_sent_date?: string | null;
      rma_returned_date?: string | null;
      replacement_sn?: string | null;
      repair_status?: RepairLifecycleStatus;
      repair_detail?: string | null;
      parts_used?: string | null;
      repair_cost?: number | null;
      repair_quotation?: RepairTicket['repair_quotation'];
      repaired_by?: string | null;
    }
  ) => Promise<boolean>;
  /**
   * แก้ไขข้อมูลใบรับซ่อมเบื้องต้น (ลูกค้า / อุปกรณ์ / S/N / อาการเสีย / อุปกรณ์ที่ติดมา)
   * พร้อมบันทึก activity log "แก้ไขข้อมูลใบรับซ่อม"
   */
  updateRepairTicket: (
    ticketId: string,
    patch: {
      customer_name?: string;
      customer_phone?: string | null;
      device_model?: string | null;
      walkin_sn?: string;
      fault_symptom?: string;
      included_accessories?: string | null;
      accessories?: string[];
      accessories_other?: string | null;
    }
  ) => void;
  /** ลบใบรับซ่อมออกจาก state + localStorage / Supabase */
  deleteRepairTicket: (ticketId: string) => void;

  // Settings & DB
  isSupabaseLive: boolean;
  /** True while remote Supabase data is being fetched/refreshed (drives skeleton UI) */
  isSyncing: boolean;
  databaseStatusLabel: string;
  supabaseUrl: string;
  supabaseKey: string;
  updateSupabaseConfig: (url: string, key: string) => void;
  disconnectSupabase: () => void;
  resetAllDemoData: (options?: { preserveCatalog?: boolean }) => void;
  clearDemoKeepStock: () => void;

  // Theme Mode (Liquid Glass Dark / Light)
  theme: 'dark' | 'light';
  toggleTheme: () => void;

  // Print Repair Receipt Portal State
  printingRepairTicket: RepairTicket | null;
  triggerPrintRepairReceipt: (ticket: RepairTicket) => void;
  closePrintRepairReceipt: () => void;

  // S/N Warranty Lookup
  lookupWarrantyBySerial: (serialNumber: string | null | undefined) => WarrantyLookupResult;
}

const STAFF_DIRECTORY_COLUMNS = 'id,username,name,nickname,role,assigned_route,is_active,department,phone,email,address,badge,avatar,profile_details,employment_start_date,work_positions,auth_user_id,auth_invite_pending';

async function loadStaffDirectory(client: SupabaseClient, signal?: AbortSignal) {
  const usersQuery = client.from('users').select(STAFF_DIRECTORY_COLUMNS).order('created_at', { ascending: true });
  const levelsQuery = client.rpc('boss_staff_superadmin_ids');
  const [{ data }, { data: levelIds }] = await Promise.all([
    (signal ? usersQuery.abortSignal(signal) : usersQuery).throwOnError(),
    signal ? levelsQuery.abortSignal(signal) : levelsQuery
  ]);
  const superadminIds = new Set<string>(levelIds ?? []);
  return (data as UserAccount[]).map(user => ({ ...user, is_superadmin: superadminIds.has(user.id) }));
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // A saved empty value explicitly selects Demo Local, even on a configured deployment.
  const [supabaseUrl, setSupabaseUrl] = useState(
    () => (localStorage.getItem('boss_sb_url') ?? import.meta.env.VITE_SUPABASE_URL ?? '').trim()
  );
  const [supabaseKey, setSupabaseKey] = useState(
    () => (localStorage.getItem('boss_sb_key') ?? import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim()
  );
  const [isSupabaseLive, setIsSupabaseLive] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const usesSupabaseAuth = Boolean(supabaseUrl || supabaseKey);
  const [authClient, setAuthClient] = useState<SupabaseClient | null>(null);
  const [passwordRecovery, setPasswordRecovery] = useState<AppContextType['passwordRecovery']>(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const query = new URLSearchParams(window.location.search);
    if (hash.has('error_code') || query.has('error_code')) return 'invalid';
    const passwordSetupTypes = ['recovery', 'invite'];
    if (!passwordSetupTypes.some(type => hash.get('type') === type || query.get('type') === type)) return null;
    return hash.has('access_token') || query.has('access_token') || query.has('code') ? 'checking' : 'invalid';
  });
  const recoveryPending = useRef(passwordRecovery === 'checking');
  const recoveryAccessToken = useRef(
    new URLSearchParams(window.location.hash.slice(1)).get('access_token')
      ?? new URLSearchParams(window.location.search).get('access_token'),
  );
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [staffProfile, setStaffProfile] = useState<UserAccount | null>(null);
  const [databaseError, setDatabaseError] = useState<string | null>(null);
  const [supabaseClient, setSupabaseClient] = useState<SupabaseClient | null>(null);

  // Auth state
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(() =>
    usesSupabaseAuth ? null : safeLoadJson<UserAccount | null>('boss_current_user', null)
  );

  // Ref เก็บผู้ใช้ปัจจุบัน เพื่อให้ async action บันทึกชื่อผู้กระทำได้ถูกต้องเสมอ
  const currentUserRef = useRef<UserAccount | null>(currentUser);
  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  // Users state
  const [users, setUsers] = useState<UserAccount[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<UserAccount[]>('boss_users', INITIAL_USERS)
  );

  // Data states
  const [orders, setOrders] = useState<Order[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<Order[]>('boss_orders', INITIAL_ORDERS)
  );

  const [items, setItems] = useState<Item[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<Item[]>('boss_items', INITIAL_ITEMS)
  );

  const [repairTickets, setRepairTickets] = useState<RepairTicket[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<RepairTicket[]>('boss_repair_tickets', INITIAL_REPAIR_TICKETS)
  );

  // Product Catalog (localStorage Demo Mode + Supabase `products` sync)
  const [products, setProducts] = useState<Product[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<Product[]>('boss_products', INITIAL_PRODUCTS)
  );

  // Stock POs (Proactive Stock Replenishment - localStorage Demo Mode + Supabase `stock_pos` sync)
  const [stockPOs, setStockPOs] = useState<StockPO[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<StockPO[]>('boss_stock_pos', INITIAL_STOCK_POS)
  );

  // Projects (Project & Site Installation Module PRJ-2026-XXX - localStorage Demo Mode)
  const [projects, setProjects] = useState<Project[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<Project[]>('boss_projects', INITIAL_PROJECTS)
  );

  // Contracts (Rental / MA Recurring Billing Contracts - localStorage Demo Mode + Supabase)
  const [contracts, setContracts] = useState<Contract[]>(() =>
    usesSupabaseAuth ? [] : safeLoadJson<Contract[]>('boss_contracts', INITIAL_CONTRACTS)
  );

  // Theme state: dark / light
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('boss_theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return 'dark';
  });

  const toggleTheme = () => {
    setTheme(prev => (prev === 'dark' ? 'light' : 'dark'));
  };

  // Dedicated Print Repair Receipt State (mounts in #repair-print-root portal outside any closing modal)
  const [printingRepairTicket, setPrintingRepairTicket] = useState<RepairTicket | null>(null);

  const closePrintRepairReceipt = () => {
    setPrintingRepairTicket(null);
  };

  const triggerPrintRepairReceipt = (ticket: RepairTicket) => {
    if (!ticket) return;
    setPrintingRepairTicket(ticket);
    const cleanup = () => setPrintingRepairTicket(null);
    window.addEventListener('afterprint', cleanup, { once: true });
    // Double requestAnimationFrame guarantees the DOM inside #repair-print-root is fully painted before opening print dialog
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.print();
      });
    });
  };

  const lookupWarrantyBySerial = (serialNumber: string | null | undefined): WarrantyLookupResult => {
    return lookupWarrantyHelper(serialNumber, items, orders, projects);
  };

  useEffect(() => {
    localStorage.setItem('boss_theme', theme);
    const root = document.documentElement;
    if (theme === 'light') {
      root.classList.add('light');
      root.classList.remove('dark');
      root.setAttribute('data-theme', 'light');
    } else {
      root.classList.add('dark');
      root.classList.remove('light');
      root.setAttribute('data-theme', 'dark');
    }
  }, [theme]);

  // Sync to localStorage
  useEffect(() => {
    if (usesSupabaseAuth) return;
    if (currentUser) {
      safeSaveJson('boss_current_user', currentUser);
    } else {
      localStorage.removeItem('boss_current_user');
    }
  }, [currentUser, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_users', users);
  }, [users, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_orders', orders);
  }, [orders, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_items', items);
  }, [items, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_repair_tickets', repairTickets);
  }, [repairTickets, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_products', products);
  }, [products, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_stock_pos', stockPOs);
  }, [stockPOs, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_projects', projects);
  }, [projects, usesSupabaseAuth]);

  useEffect(() => {
    if (usesSupabaseAuth) return;
    safeSaveJson('boss_contracts', contracts);
  }, [contracts, usesSupabaseAuth]);

  useEffect(() => {
    if (!supabaseUrl || !supabaseKey) return;

    let active = true;
    let cleanup: (() => void) | undefined;
    // Defer client creation so Strict Mode's discarded effect cannot consume the recovery link.
    queueMicrotask(() => {
      if (!active) return;
      try {
        const client = createClient(supabaseUrl, supabaseKey);
        setAuthClient(client);
        const { data: { subscription } } = client.auth.onAuthStateChange((event, session) => {
          const isRecoveryCallback = event === 'PASSWORD_RECOVERY' || (
            event === 'SIGNED_IN' && recoveryAccessToken.current && session?.access_token === recoveryAccessToken.current
          );
          if (isRecoveryCallback && session && recoveryPending.current) {
            recoveryAccessToken.current = null;
            setPasswordRecovery('ready');
          }
          if (event === 'SIGNED_OUT' && recoveryPending.current) setPasswordRecovery('invalid');
          const user = session?.user ?? null;
          setAuthUser(previous =>
            previous?.id === user?.id && previous?.email === user?.email
              && previous?.app_metadata.boss_role === user?.app_metadata.boss_role ? previous : user
          );
        });
        if (recoveryPending.current) {
          void client.auth.initialize().then(({ error }) => {
            if (active && error) setPasswordRecovery('invalid');
          });
        }
        cleanup = () => {
          subscription.unsubscribe();
          void client.auth.stopAutoRefresh();
        };
      } catch (error) {
        console.error('Supabase setup error:', error);
        setDatabaseError('Invalid Supabase configuration');
        if (recoveryPending.current) setPasswordRecovery('invalid');
      }
    });
    return () => {
      active = false;
      cleanup?.();
    };
  }, [supabaseUrl, supabaseKey]);

  useEffect(() => {
    if (passwordRecovery || !authClient || !authUser) return;
    let active = true;
    let checking = false;
    const checkAccess = async () => {
      if (checking) return;
      checking = true;
      try {
        const { data, error } = await authClient.rpc('boss_staff_profile');
        if (!active) return;
        if (error) {
          setDatabaseError(error.message);
          return;
        }
        const profile = data as UserAccount | null;
        setStaffProfile(previous => JSON.stringify(previous) === JSON.stringify(profile) ? previous : profile);
        if (!profile) setDatabaseError('บัญชีนี้ยังไม่ได้รับสิทธิ์ หรือถูกพักการใช้งาน');
      } catch (error) {
        if (active) console.error('Staff access check failed:', error);
      } finally {
        checking = false;
      }
    };
    const refresh = () => void checkAccess();
    refresh();
    const interval = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [authClient, authUser, passwordRecovery]);

  useEffect(() => {
    if (!passwordRecovery && authClient && authUser && staffProfile?.auth_user_id === authUser.id) {
      const client = authClient;
      const connection = new AbortController();
      const { signal } = connection;
      let channel: ReturnType<SupabaseClient['channel']> | undefined;
      const refreshTimers: Record<string, number> = {};

      const loadTable = async (table: 'orders' | 'items' | 'repair_tickets' | 'products' | 'stock_pos' | 'projects' | 'users' | 'contracts') => {
        if (table === 'orders') {
          const { data } = await client.from('orders').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError();
          if (!signal.aborted && data) setOrders(data);
        } else if (table === 'items') {
          const { data } = await client.from('items').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError();
          if (!signal.aborted && data) setItems(data);
        } else if (table === 'repair_tickets') {
          const { data } = await client.from('repair_tickets').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError();
          if (!signal.aborted && data) setRepairTickets(data);
        } else if (table === 'products') {
          const pageSize = 500;
          const catalog: Product[] = [];
          for (let offset = 0; !signal.aborted; offset += pageSize) {
            const { data } = await client.from('products').select('*')
              .order('created_at', { ascending: false }).order('id')
              .range(offset, offset + pageSize - 1).abortSignal(signal).throwOnError();
            const page = data as Product[];
            catalog.push(...page);
            if (page.length < pageSize) break;
          }
          if (!signal.aborted) setProducts(catalog);
        } else if (table === 'stock_pos') {
          const { data } = await client.from('stock_pos').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError();
          if (!signal.aborted && data) setStockPOs(data as StockPO[]);
        } else if (table === 'projects') {
          const { data } = await client.from('projects').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError();
          if (!signal.aborted && data) setProjects(data as Project[]);
        } else if (table === 'users') {
          const canReadDirectory = staffProfile.role === 'admin' || staffProfile.role === 'hr'
            || staffProfile.work_positions?.includes('hr');
          const data = canReadDirectory
            ? await loadStaffDirectory(client, signal)
            : (await client.rpc('boss_assignment_directory').abortSignal(signal).throwOnError()).data as UserAccount[] | null;
          if (!signal.aborted && data) setUsers(data);
        } else if (table === 'contracts') {
          const [{ data: cData }, { data: ciData }] = await Promise.all([
            client.from('contracts').select('*').order('created_at', { ascending: false }).abortSignal(signal).throwOnError(),
            client.from('contract_items').select('*').abortSignal(signal).throwOnError()
          ]);
          if (!signal.aborted && cData) {
            const itemsByContract = new Map<string, ContractItem[]>();
            ((ciData || []) as ContractItem[]).forEach((ci) => {
              const list = itemsByContract.get(ci.contract_id) || [];
              list.push(ci);
              itemsByContract.set(ci.contract_id, list);
            });
            setContracts(
              (cData as Omit<Contract, 'items'>[]).map((c) => ({
                ...c,
                items: itemsByContract.get(c.id) || []
              }))
            );
          }
        }
      };

      const loadRemote = async () => {
        setIsSyncing(true);
        setIsSupabaseLive(false);
        setSupabaseClient(null);
        setDatabaseError(null);
        try {
          await Promise.all([
            loadTable('orders'),
            loadTable('items'),
            loadTable('repair_tickets'),
            loadTable('products'),
            loadTable('stock_pos'),
            loadTable('projects'),
            loadTable('users'),
            loadTable('contracts')
          ]);
          if (signal.aborted) return;
          channel = subscribeToChanges();
          setSupabaseClient(client);
          setIsSupabaseLive(true);
          setCurrentUser(staffProfile);
        } catch (error) {
          if (!signal.aborted) {
            console.error('Supabase data load error:', error);
            const message = error && typeof error === 'object' && 'message' in error
              ? String(error.message) : 'Unable to load Supabase data';
            setDatabaseError(message);
          }
        } finally {
          if (!signal.aborted) setIsSyncing(false);
        }
      };

      // Debounced per-table refresh avoids refetching all tables on every single row change
      const scheduleTableRefresh = (
        table: 'orders' | 'items' | 'repair_tickets' | 'products' | 'stock_pos' | 'projects' | 'users' | 'contracts'
      ) => {
        if (refreshTimers[table]) {
          window.clearTimeout(refreshTimers[table]);
        }
        refreshTimers[table] = window.setTimeout(() => {
          delete refreshTimers[table];
          void loadTable(table).catch(error => console.error('Supabase refresh error:', error));
        }, 350);
      };

      const subscribeToChanges = () => client.channel('schema-db-changes')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => scheduleTableRefresh('orders'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'items' }, () => scheduleTableRefresh('items'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'repair_tickets' }, () => scheduleTableRefresh('repair_tickets'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, () => scheduleTableRefresh('products'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'stock_pos' }, () => scheduleTableRefresh('stock_pos'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'projects' }, () => scheduleTableRefresh('projects'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'users' }, () => scheduleTableRefresh('users'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'contracts' }, () => scheduleTableRefresh('contracts'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'contract_items' }, () => scheduleTableRefresh('contracts'))
        .subscribe();

      void loadRemote();
      return () => {
        connection.abort();
        Object.values(refreshTimers).forEach((t) => window.clearTimeout(t));
        if (channel) void client.removeChannel(channel);
      };
    } else if (usesSupabaseAuth) {
      setCurrentUser(null);
      setSupabaseClient(null);
      setIsSupabaseLive(false);
      setIsSyncing(false);
    }
  }, [authClient, authUser, staffProfile, usesSupabaseAuth, passwordRecovery]);

  const updateRecoveredPassword = async (password: string) => {
    if (passwordRecovery !== 'ready' || !authClient) return 'ลิงก์ตั้งรหัสผ่านหมดอายุ กรุณาขอลิงก์ใหม่';
    const { data: profile, error: accessError } = await authClient.rpc('boss_staff_profile');
    if (accessError || profile?.role !== 'admin') return 'พนักงานสามารถขอให้แอดมินหรือ HR ตั้งรหัสผ่านใหม่';
    const { error } = await authClient.auth.updateUser({ password });
    if (error) return error.message;
    recoveryPending.current = false;
    setPasswordRecovery('complete');
    return null;
  };

  const closePasswordRecovery = () => {
    recoveryPending.current = false;
    recoveryAccessToken.current = null;
    const url = new URL(window.location.href);
    url.hash = '';
    for (const name of ['error', 'error_code', 'error_description', 'type', 'code']) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url);
    setPasswordRecovery(null);
  };

  const login = async (username: string, password: string) => {
    if (usesSupabaseAuth) {
      if (!authClient) return 'Supabase setup is incomplete or invalid';
      const identifier = username.toLowerCase();
      const isAdminLogin = identifier.includes('@');
      if (identifier.endsWith('@staff.bosscomputech.invalid')) return 'กรุณาใช้ชื่อผู้ใช้พนักงาน';
      const email = isAdminLogin ? identifier : `${identifier}@staff.bosscomputech.invalid`;
      const { data, error } = await authClient.auth.signInWithPassword({ email, password });
      if (error) return error.message;
      const { data: profile, error: accessError } = await authClient.rpc('boss_staff_profile');
      if (accessError || !profile || (isAdminLogin && profile.role !== 'admin')) {
        await authClient.auth.signOut({ scope: 'local' });
        return accessError?.message ?? 'บัญชีนี้ยังไม่ได้รับสิทธิ์ หรือถูกพักการใช้งาน';
      }
      setStaffProfile(profile as UserAccount);
      setAuthUser(data.user);
      return null;
    }

    const user = users.find(u => u.username.toLowerCase() === username.toLowerCase());
    if (!user) return 'Unknown demo username';
    setCurrentUser(user);
    return null;
  };

  const requestPasswordReset = async (email: string) => {
    if (!authClient) return 'ยังไม่ได้ตั้งค่า Supabase';
    return runStaffFunction(authClient, { action: 'recover-admin', email });
  };

  const runStaffFunction = async (client: SupabaseClient, input: object) => {
    const { error } = await client.functions.invoke('manage-staff', { body: input });
    if (!error) return null;
    if (error.context instanceof Response) {
      const body = await error.context.json().catch(() => null);
      if (typeof body?.error === 'string') return body.error;
    }
    return error.message;
  };

  const manageStaff: AppContextType['manageStaff'] = async input => {
    if (!supabaseClient || !currentUser) return 'กรุณาเข้าสู่ระบบก่อน';
    if (input.action === 'grant-superadmin') {
      const { data, error } = await supabaseClient.rpc('boss_grant_staff_superadmin', { target_id: input.id });
      if (error) return error.code === '42501' ? 'เฉพาะ Super Admin เท่านั้นที่มอบสิทธิ์นี้ได้' : error.message;
      if (!data) return 'บัญชีนี้ต้องเป็น Admin ที่เปิดใช้งานและยืนยันการเข้าสู่ระบบแล้ว';
      setUsers(previous => previous.map(user => user.id === input.id ? { ...user, is_superadmin: true } : user));
      return null;
    }
    const error = await runStaffFunction(supabaseClient, input);
    const directory = await loadStaffDirectory(supabaseClient).catch(() => null);
    if (directory) setUsers(directory);
    return error;
  };


  const logout = () => {
    setCurrentUser(null);
    if (!usesSupabaseAuth) return;
    clearRemoteState();
    if (authClient) void authClient.auth.signOut({ scope: 'local' }).then(({ error }) => {
      if (error) console.error('Supabase sign-out error:', error);
    });
  };

  const addUser = async (userData: Omit<UserAccount, 'id'>) => {
    const newUser: UserAccount = {
      is_active: true,
      ...userData,
      id: 'u-' + Date.now()
    };
    if (isSupabaseLive && supabaseClient) {
      const { password: _password, ...profile } = newUser;
      const { error } = await supabaseClient.from('users').insert(profile);
      if (error) {
        console.warn('Supabase users insert warning:', error.message);
        return false;
      }
    }
    setUsers(prev => prev.some(user => user.id === newUser.id) ? prev : [...prev, newUser]);
    return true;
  };

  const updateUser = async (id: string, updates: Partial<UserAccount>) => {
    if (isSupabaseLive && supabaseClient) {
      if (id === staffProfile?.id) {
        const { data, error } = await supabaseClient.rpc('boss_update_own_profile', { changes: updates });
        if (error || !data) return false;
        setStaffProfile(previous => ({ ...(data as UserAccount), is_superadmin: previous?.is_superadmin }));
        return true;
      }
      const { password: _password, ...profile } = updates;
      const { error } = await supabaseClient.from('users').update(profile).eq('id', id).select('id').single();
      if (error) {
        console.warn('Supabase users update warning:', error.message);
        return false;
      }
    }
    setUsers(prev => prev.map(u => (u.id === id ? { ...u, ...updates } : u)));
    if (!usesSupabaseAuth) {
      setCurrentUser(previous => previous?.id === id ? { ...previous, ...updates } : previous);
    }
    return true;
  };

  const deleteUser = (id: string) => {
    if (id === 'u-admin') return;
    setUsers(prev => prev.filter(u => u.id !== id));
    if (isSupabaseLive && supabaseClient) {
      void supabaseClient.from('users').delete().eq('id', id).then(({ error }) => {
        if (error) console.warn('Supabase users delete warning:', error.message);
      });
    }
  };

  const markOrderBilled = async (orderId: string, taxInvoiceNo?: string) => {
    const nowIso = new Date().toISOString();
    const actor = currentUserRef.current?.name || 'ฝ่ายบัญชี';
    const cleanInv = (taxInvoiceNo || '').trim() || null;
    const logEntry = makeLog(
      'วางบิล / ออกใบกำกับภาษีแล้ว',
      actor,
      currentUserRef.current?.role,
      cleanInv ? `เลขที่ใบกำกับ/วางบิล: ${cleanInv}` : 'อัปเดตสถานะเป็นวางบิลเรียบร้อย'
    );
    const target = orders.find(o => o.id === orderId);
    const nextLogs = appendLog(target?.activity_logs, logEntry);
    const resolvedInv = cleanInv ?? target?.tax_invoice_no ?? null;

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({
        billing_status: 'billed',
        billed_at: nowIso,
        billed_by: actor,
        tax_invoice_no: resolvedInv,
        updated_at: nowIso,
        activity_logs: nextLogs
      }).eq('id', orderId);
    }
    setOrders(prev =>
      prev.map(o =>
        o.id === orderId
          ? {
              ...o,
              billing_status: 'billed',
              billed_at: nowIso,
              billed_by: actor,
              tax_invoice_no: cleanInv ?? o.tax_invoice_no ?? null,
              updated_at: nowIso,
              activity_logs: appendLog(o.activity_logs, logEntry)
            }
          : o
      )
    );
  };

  const toProjectRow = (proj: Project) => ({
    id: proj.id,
    site_name: proj.site_name,
    customer_name: proj.customer_name,
    phone: proj.phone || null,
    location: proj.location || null,
    district: proj.district || null,
    route_code: proj.route_code || null,
    created_by: proj.created_by,
    start_date: proj.start_date || null,
    due_date: proj.due_date || null,
    status: proj.status,
    assigned_techs: proj.assigned_techs || [],
    billing_status: proj.billing_status || 'pending',
    billed_at: proj.billed_at || null,
    billed_by: proj.billed_by || null,
    tax_invoice_no: proj.tax_invoice_no || null,
    items: proj.items || [],
    batches: proj.batches || [],
    material_requests: proj.material_requests || [],
    daily_logs: proj.daily_logs || [],
    site_visits: proj.site_visits || [],
    handover_photo_urls: proj.handover_photo_urls || [],
    handover_note: proj.handover_note || null,
    completed_at: proj.completed_at || null,
    activity_logs: proj.activity_logs || [],
    updated_at: proj.updated_at || new Date().toISOString()
  });

  const syncProjectRow = (proj: Project) => {
    if (!isSupabaseLive || !supabaseClient) return;
    void supabaseClient
      .from('projects')
      .upsert(toProjectRow(proj), { onConflict: 'id' })
      .then(({ error }) => {
        if (error) console.warn('Supabase projects upsert warning:', error.message);
      });
  };

  const updateProjectById = (projectId: string, updater: (p: Project) => Project) => {
    setProjects(prev =>
      prev.map(p => {
        if (p.id !== projectId) return p;
        const updated = updater(p);
        if (updated !== p) syncProjectRow(updated);
        return updated;
      })
    );
  };

  const markProjectBilled = (projectId: string, taxInvoiceNo?: string) => {
    const nowIso = new Date().toISOString();
    const actor = currentUser?.name || 'ฝ่ายบัญชี';
    const cleanInv = (taxInvoiceNo || '').trim() || null;
    const logEntry = makeLog(
      'วางบิล / ออกใบกำกับภาษีโปรเจกต์แล้ว',
      actor,
      currentUser?.role,
      cleanInv ? `เลขที่ใบกำกับ/วางบิล: ${cleanInv}` : 'อัปเดตสถานะโปรเจกต์เป็นวางบิลเรียบร้อย'
    );
    updateProjectById(projectId, p => ({
      ...p,
      billing_status: 'billed',
      billed_at: nowIso,
      billed_by: actor,
      tax_invoice_no: cleanInv ?? p.tax_invoice_no ?? null,
      updated_at: nowIso,
      activity_logs: appendLog(p.activity_logs, logEntry)
    }));
  };

  // Product Catalog CRUD
  const addProduct = async (productData: Omit<Product, 'id' | 'created_at' | 'updated_at'>) => {
    const newProduct: Product = {
      ...productData,
      id: 'prod-' + Date.now(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    if (isSupabaseLive && supabaseClient) {
      const { data } = await supabaseClient.from('products').insert([{
        name: newProduct.name,
        category: newProduct.category,
        item_type: newProduct.item_type,
        unit: newProduct.unit,
        cost_price: newProduct.cost_price,
        sell_price: newProduct.sell_price
      }]).select();
      if (data && data[0]) setProducts(prev => [data[0] as Product, ...prev]);
    } else {
      setProducts(prev => [newProduct, ...prev]);
    }
  };

  const updateProduct = async (id: string, patch: Partial<Omit<Product, 'id'>>) => {
    const updatedAt = new Date().toISOString();
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('products').update({ ...patch, updated_at: updatedAt }).eq('id', id);
    }
    setProducts(prev => prev.map(p => p.id === id ? { ...p, ...patch, updated_at: updatedAt } : p));
  };

  const deleteProduct = async (id: string) => {
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('products').delete().eq('id', id);
    }
    setProducts(prev => prev.filter(p => p.id !== id));
  };

  // Actions
  const addContract = (
    payload: Omit<Contract, 'id' | 'created_at' | 'items'> & { items: Omit<ContractItem, 'id' | 'contract_id'>[] }
  ): Contract => {
    const now = new Date().toISOString();
    const contractId = newUuid();
    const contractItems: ContractItem[] = (payload.items || []).map((it, idx) => ({
      id: `${contractId}-item-${idx + 1}`,
      contract_id: contractId,
      product_id: it.product_id,
      model_name: it.model_name,
      item_type: it.item_type,
      unit: it.unit,
      quantity: it.quantity,
      unit_price: it.unit_price,
      unit_cost: it.unit_cost,
      description: it.description
    }));
    const newContract: Contract = {
      ...payload,
      id: contractId,
      items: contractItems,
      created_at: now,
      updated_at: now
    };
    setContracts(prev => [newContract, ...prev]);

    if (isSupabaseLive && supabaseClient) {
      const { items: _ci, ...dbContract } = newContract;
      void _ci;
      void supabaseClient.from('contracts').insert([dbContract]).then(({ error }) => {
        if (error) console.warn('Supabase contracts insert warning:', error.message);
        else if (contractItems.length > 0) {
          void supabaseClient.from('contract_items').insert(contractItems).then(({ error: ciErr }) => {
            if (ciErr) console.warn('Supabase contract_items insert warning:', ciErr.message);
          });
        }
      });
    }
    return newContract;
  };

  const updateContractStatus = (contractId: string, status: Contract['status']) => {
    const now = new Date().toISOString();
    setContracts(prev => prev.map(c => c.id === contractId ? { ...c, status, updated_at: now } : c));
    if (isSupabaseLive && supabaseClient) {
      void supabaseClient.from('contracts').update({ status, updated_at: now }).eq('id', contractId);
    }
  };

  const createOrder = async (orderData: Omit<Order, 'id' | 'created_at' | 'order_status'> & { planned_model?: string; planned_quantity?: number }) => {
    const routeCode = orderData.district ? getRouteByDistrict(orderData.district) : ('route_5' as RouteCode);
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const billingBadge = BILLING_BADGE_META[getOrderBillingBadgeKey({
      billing_type: orderData.billing_type || 'sales',
      sub_type: orderData.sub_type || 'standard'
    })];
    const logAction = orderData.billing_type && orderData.billing_type !== 'sales'
      ? `เปิดบิล (${billingBadge.label})`
      : 'เปิดบิลขาย';
    const createdLog = makeLog(
      logAction,
      actor?.name || orderData.salesperson || 'ระบบ',
      actor?.role,
      `ลูกค้า: ${orderData.customer_name}${orderData.billing_period ? ` | งวด: ${orderData.billing_period}` : ''}${orderData.district ? ` | พื้นที่: ${orderData.district}` : ''}`
    );

    const resolvedItems = orderData.items_list || (orderData.planned_model ? [{ model_name: orderData.planned_model, quantity: orderData.planned_quantity || 1 }] : []);
    const isServiceOnlyContractBill =
      (orderData.billing_type === 'rental' || orderData.billing_type === 'ma') &&
      resolvedItems.length > 0 &&
      resolvedItems.every(it => it.item_type === 'service');

    const newOrder: Order = {
      id: newUuid(),
      sales_ref: orderData.sales_ref,
      salesperson: orderData.salesperson || currentUser?.name,
      customer_id: orderData.customer_id ?? null,
      customer_name: orderData.customer_name,
      customer_type: orderData.customer_type,
      customer_contact_name: orderData.customer_contact_name,
      customer_phone: orderData.customer_phone,
      delivery_location: orderData.delivery_location,
      delivery_map_url: orderData.delivery_map_url,
      district: orderData.district,
      route_code: routeCode,
      province_custom: orderData.province_custom,
      delivery_date: orderData.delivery_date,
      bill_type: orderData.bill_type || 'tax_invoice',
      payment_term: orderData.payment_term || 'cash',
      delivery_mode: orderData.delivery_mode || 'install',
      site_notes: orderData.site_notes,
      items_list: resolvedItems,
      extra_cost: orderData.extra_cost || 0,
      deposit_amount: Math.max(0, orderData.deposit_amount || 0),
      bill_no: null,
      order_status: isServiceOnlyContractBill ? 'fulfilled' : 'pending_purchasing',
      fulfilled_at: isServiceOnlyContractBill ? now : null,
      billing_status: orderData.billing_status || 'pending',
      billing_type: orderData.billing_type || 'sales',
      sub_type: orderData.sub_type || 'standard',
      contract_id: orderData.contract_id ?? null,
      billing_period: orderData.billing_period ?? null,
      period_start: orderData.period_start ?? null,
      period_end: orderData.period_end ?? null,
      issue_date: orderData.issue_date ?? null,
      due_date: orderData.due_date ?? null,
      created_at: now,
      _planned_model: orderData.planned_model || (orderData.items_list && orderData.items_list[0]?.model_name),
      _planned_quantity: orderData.planned_quantity || (orderData.items_list && orderData.items_list.reduce((sum, item) => sum + (item.quantity || 1), 0)) || 1,
      activity_logs: [createdLog],
      created_by: createdLog.actor,
      created_at_log: now
    };

    if (isSupabaseLive && supabaseClient) {
      const { _planned_model: _pm, _planned_quantity: _pq, ...dbOrder } = newOrder;
      void _pm;
      void _pq;
      const { data, error } = await supabaseClient.from('orders').insert([dbOrder]).select().single();
      if (error) {
        console.error('Failed to create order:', error);
        return false;
      }
      setOrders(prev => prev.some(order => order.id === data.id) ? prev : [data as Order, ...prev]);
    } else {
      setOrders(prev => [newOrder, ...prev]);
    }
    return true;
  };

  const editOrder: AppContextType['editOrder'] = async (original, changes, draftChanges) => {
    const orderId = original.id;
    const target = orders.find(order => order.id === orderId);
    if (!target || target.updated_at !== original.updated_at) return false;
    if (draftChanges && !canChangeDraftOrder(target, items)) return false;
    const actor = currentUserRef.current;
    const entry = makeLog('แก้ไขข้อมูลใบสั่งขาย', actor?.name || 'ระบบ', actor?.role);
    const updates = { ...changes, ...draftChanges, activity_logs: [...(target.activity_logs || []), entry] };

    if (isSupabaseLive && supabaseClient) {
      const query = supabaseClient.from('orders').update({
        ...updates,
        ...(draftChanges ? { delivery_date: draftChanges.delivery_date || null } : {}),
      }).eq('id', orderId);
      if (draftChanges) {
        const linked = await supabaseClient.from('items').select('id').eq('order_id', orderId).limit(1);
        if (linked.error || linked.data?.length) return false;
        query.eq('order_status', 'pending_purchasing').is('bill_no', null)
          .is('po_created_at', null).or('billing_status.is.null,billing_status.eq.pending');
      }
      if (target.updated_at) query.eq('updated_at', target.updated_at);
      const { data, error } = await query.select();
      if (error || !data?.length) return false;
      setOrders(prev => prev.map(order => order.id === orderId ? data[0] as Order : order));
      return true;
    }

    setOrders(prev => prev.map(order => order.id === orderId ? {
      ...order,
      ...updates,
      ...(draftChanges?.items_list ? {
        _planned_model: draftChanges.items_list[0]?.model_name,
        _planned_quantity: draftChanges.items_list.reduce((sum, item) => sum + item.quantity, 0),
      } : {}),
    } : order));
    return true;
  };

  const deleteDraftOrder: AppContextType['deleteDraftOrder'] = async (orderId) => {
    const target = orders.find(order => order.id === orderId);
    if (!target || !canChangeDraftOrder(target, items)) return false;

    if (isSupabaseLive && supabaseClient) {
      const linked = await supabaseClient.from('items').select('id').eq('order_id', orderId).limit(1);
      if (linked.error || linked.data?.length) return false;
      const { data, error } = await supabaseClient.from('orders').delete()
        .eq('id', orderId).eq('order_status', 'pending_purchasing').is('bill_no', null)
        .is('po_created_at', null).or('billing_status.is.null,billing_status.eq.pending').select('id');
      if (error || !data?.length) return false;
    }

    setOrders(prev => prev.filter(order => order.id !== orderId));
    return true;
  };

  const updateOrderPOStatus = async (
    orderId: string,
    status: 'waiting_po' | 'pending_purchasing' | 'po_received_in_stock',
    supplier?: string,
    poNo?: string
  ) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const actionLabel = status === 'waiting_po' ? 'สั่งซื้อ PO' : status === 'po_received_in_stock' ? 'รับของเข้าสต๊อก' : 'อัปเดตสถานะจัดซื้อ';
    const noteParts = [supplier ? `Supplier: ${supplier}` : '', poNo ? `PO: ${poNo}` : ''].filter(Boolean).join(' | ');
    const entry = makeLog(actionLabel, actor?.name || 'ระบบ', actor?.role, noteParts || undefined);
    const target = orders.find(o => o.id === orderId);
    const nextItemsList = (supplier || poNo) && target?.items_list
      ? target.items_list.map(it => ({
        ...it,
        supplier: supplier || it.supplier,
        po_no: poNo || it.po_no
      }))
      : undefined;

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({
        order_status: status,
        activity_logs: appendLog(target?.activity_logs, entry),
        ...(nextItemsList ? { items_list: nextItemsList } : {}),
        ...(status === 'waiting_po' ? { po_created_at: now } : {}),
        ...(status === 'po_received_in_stock' ? { po_received_at: now } : {})
      }).eq('id', orderId);
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        order_status: status,
        activity_logs: appendLog(o.activity_logs, entry),
        ...(supplier || poNo ? {
          items_list: o.items_list?.map(it => ({
            ...it,
            supplier: supplier || it.supplier,
            po_no: poNo || it.po_no
          }))
        } : {}),
        ...(status === 'waiting_po' ? { po_created_at: now } : {}),
        ...(status === 'po_received_in_stock' ? { po_received_at: now } : {})
      } : o));
    }
  };

  const receivePOIntoStock = async (
    orderId: string,
    supplier?: string,
    poNo?: string,
    missingItems?: { model_name: string; qty: number; category?: ProductCategory; unit_cost?: number }[]
  ) => {
    const receivedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog(
      'รับของเข้าสต๊อก',
      actor?.name || 'ระบบ',
      actor?.role,
      [supplier ? `Supplier: ${supplier}` : '', poNo ? `PO: ${poNo}` : ''].filter(Boolean).join(' | ') || undefined
    );

    const newRawItems: Item[] = [];
    if (missingItems && missingItems.length > 0) {
      missingItems.forEach((m, mIdx) => {
        for (let i = 0; i < Math.max(0, m.qty); i++) {
          newRawItems.push({
            id: `itm-po-${Date.now()}-${mIdx}-${i}-${Math.random().toString(36).slice(2, 6)}`,
            order_id: null,
            model_name: m.model_name,
            serial_number: null,
            status: 'raw_stock',
            prep_type: 'stock_po',
            category: m.category || 'general',
            unit_cost: m.unit_cost || 0,
            supplier: supplier || 'Supplier',
            po_no: poNo || 'PO',
            received_at: receivedAt,
            prep_note: 'รับของตาม PO เข้าห้องสต๊อก (นับถอยหลังเทส 7 วัน DOA)',
            assigned_prep_tech: null,
            prep_accepted_at: null,
            assigned_techs: [],
            prepped_at: null,
            void_date: null,
            notes: `รับของจาก PO ${poNo || '-'} (${supplier || '-'}) เข้าห้องสต๊อก`,
            created_at: receivedAt,
            activity_logs: [entry],
            received_into_storage_at: receivedAt
          });
        }
      });
    }

    if (isSupabaseLive && supabaseClient) {
      const target = orders.find(o => o.id === orderId);
      await supabaseClient.from('orders').update({
        order_status: 'po_received_in_stock',
        updated_at: receivedAt,
        po_received_at: receivedAt,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', orderId);
      if (newRawItems.length > 0) {
        await supabaseClient.from('items').insert(newRawItems.map(it => ({
          model_name: it.model_name,
          status: it.status,
          prep_type: it.prep_type,
          category: it.category,
          unit_cost: it.unit_cost,
          supplier: it.supplier,
          po_no: it.po_no,
          received_at: it.received_at,
          prep_note: it.prep_note,
          notes: it.notes,
          activity_logs: it.activity_logs,
          received_into_storage_at: it.received_into_storage_at
        })));
      }
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        order_status: 'po_received_in_stock',
        updated_at: receivedAt,
        po_received_at: receivedAt,
        activity_logs: appendLog(o.activity_logs, entry),
        items_list: o.items_list?.map(it => ({
          ...it,
          supplier: supplier || it.supplier,
          po_no: poNo || it.po_no
        }))
      } : o));
      if (newRawItems.length > 0) {
        setItems(prev => [...newRawItems, ...prev]);
      }
    }
  };

  // บันทึกราคาทุน (INTERNAL ONLY) - ต้นทุนต่อหน่วยของแต่ละรายการ + ต้นทุนค่าแรง/ค่าดำเนินการอื่นต่อออเดอร์
  const updateOrderCosts = async (orderId: string, extraCost: number, itemCosts: Record<number, number>) => {
    const updatedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog(
      'แก้ไขราคา/ต้นทุน',
      actor?.name || 'ระบบ',
      actor?.role,
      `ต้นทุนค่าแรง/ดำเนินการ: ${extraCost.toLocaleString('th-TH')} บาท`
    );
    if (isSupabaseLive && supabaseClient) {
      const target = orders.find(o => o.id === orderId);
      const nextItems = (target?.items_list || []).map((it, idx) => ({
        ...it,
        unit_cost: itemCosts[idx] !== undefined ? itemCosts[idx] : it.unit_cost
      }));
      await supabaseClient.from('orders').update({
        extra_cost: extraCost,
        items_list: nextItems,
        updated_at: updatedAt,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', orderId);
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        extra_cost: extraCost,
        updated_at: updatedAt,
        activity_logs: appendLog(o.activity_logs, entry),
        items_list: o.items_list?.map((it, idx) => ({
          ...it,
          unit_cost: itemCosts[idx] !== undefined ? itemCosts[idx] : it.unit_cost
        }))
      } : o));
    }
  };

  const cutStock = async (
    orderId: string,
    billNo: string,
    itemsToCut: { model_name: string; quantity: number; item_type?: 'hardware' | 'service'; supplier?: string; po_no?: string; prep_note?: string; unit_cost?: number; stockItemId?: string }[]
  ) => {
    const targetOrder = orders.find(o => o.id === orderId);
    const newItems: Item[] = [];
    // รายการที่ดึง/ตัดจากสต๊อก (in_stock / raw_stock) ที่มีอยู่จริงในคลัง (ไม่สร้างใหม่ แต่แปลงสถานะ -> pending_prep)
    const consumedStockIds: string[] = [];
    const consumedPlanByStockId: Record<string, typeof itemsToCut[number]> = {};
    const alreadyClaimedIds = new Set<string>();
    const actor = currentUserRef.current;
    const cutAt = new Date().toISOString();
    const cutLog = makeLog(
      'ตัดสต๊อกส่งช่างเตรียม',
      actor?.name || 'ระบบ',
      actor?.role,
      `บิล: ${billNo} | จำนวนรายการ: ${itemsToCut.reduce((s, p) => s + (p.quantity || 1), 0)} ชิ้น`
    );

    itemsToCut.forEach((plan) => {
      const qtyNeeded = Math.max(1, plan.quantity || 1);
      const normalizedModel = (plan.model_name || '').trim().toLowerCase();
      const matchedOrderItem = (targetOrder?.items_list || []).find(
        oi => (oi.model_name || '').trim().toLowerCase() === normalizedModel
      );
      const isService = isServiceItem(
        plan.model_name,
        plan.item_type ?? matchedOrderItem?.item_type,
        products
      );
      if (isService) return; // บริการ/ค่าแรง ไม่ต้องตัดสต๊อกและไม่สร้าง Item เข้าคลัง
      const bypassPrep = isNonPrepCableOrConsumable(plan.model_name);

      // หาสต๊อกจริงในคลังที่ตรงรุ่น (ให้ความสำคัญ in_stock ก่อน raw_stock)
      const availablePool = isService
        ? []
        : items
          .filter(
            it => (it.status === 'in_stock' || it.status === 'raw_stock')
              && !alreadyClaimedIds.has(it.id)
              && (it.model_name || '').trim().toLowerCase() === normalizedModel
          )
          .sort((a, b) => {
            if (a.status === b.status) return 0;
            return a.status === 'in_stock' ? -1 : 1;
          });

      // ถ้าผู้ใช้ระบุ stockItemId มาเจาะจง ให้นำมาใช้เป็นลำดับแรก
      if (!isService && plan.stockItemId && !alreadyClaimedIds.has(plan.stockItemId)) {
        const explicitIdx = availablePool.findIndex(it => it.id === plan.stockItemId);
        if (explicitIdx > 0) {
          const [explicitItem] = availablePool.splice(explicitIdx, 1);
          availablePool.unshift(explicitItem);
        }
      }

      for (let i = 0; i < qtyNeeded; i++) {
        const stockMatch = availablePool.shift();
        if (stockMatch) {
          alreadyClaimedIds.add(stockMatch.id);
          consumedStockIds.push(stockMatch.id);
          consumedPlanByStockId[stockMatch.id] = plan;
          continue;
        }

        newItems.push({
          id: newUuid(),
          order_id: orderId,
          model_name: plan.model_name,
          serial_number: null,
          status: bypassPrep ? 'ready_for_dispatch' : 'pending_prep',
          prep_type: 'outbound_dispatch',
          unit_cost: plan.unit_cost ?? matchedOrderItem?.unit_cost ?? 0,
          supplier: plan.supplier || 'สต๊อกร้าน',
          po_no: plan.po_no || billNo,
          prep_note: plan.prep_note || '',
          delivery_mode: targetOrder?.delivery_mode || 'install',
          assigned_prep_tech: null,
          prep_accepted_at: null,
          assigned_techs: [],
          prepped_at: bypassPrep ? cutAt : null,
          void_date: null,
          warranty_years: matchedOrderItem?.warranty_years ?? 0,
          warranty_months: matchedOrderItem?.warranty_months ?? 0,
          warranty_void_date: null,
          warranty_expire_date: null,
          notes: bypassPrep
            ? `ตัดสต๊อกตรงเข้าจุดเตรียมส่งมอบตามบิล ${billNo} (สาย/วัสดุไม่ต้องเทส)`
            : `เบิกตัดสต๊อกตามบิล ${billNo} | PO: ${plan.po_no || '-'} | แหล่ง: ${plan.supplier || 'สต๊อก'}`,
          created_at: cutAt,
          activity_logs: [
            makeLog(
              bypassPrep ? 'ตัดสต๊อกพร้อมส่ง (ไม่ต้องเทส)' : 'ตัดสต๊อกส่งช่างเตรียม',
              actor?.name || 'ระบบ',
              actor?.role,
              `บิล: ${billNo}`
            )
          ]
        });
      }
    });

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({
        bill_no: billNo,
        order_status: 'approved_for_prep',
        stock_cut_at: cutAt,
        activity_logs: appendLog(targetOrder?.activity_logs, cutLog)
      }).eq('id', orderId);
      if (newItems.length > 0) {
        await supabaseClient.from('items').insert(newItems);
      }
      // แปลง item (in_stock / raw_stock) ที่มีอยู่ → pending_prep (หรือ ready_for_dispatch สำหรับสาย/อุปกรณ์ไม่ต้องเทส)
      for (const stockId of consumedStockIds) {
        const plan = consumedPlanByStockId[stockId];
        const target = items.find(i => i.id === stockId);
        const isFromReadyStock = target?.status === 'in_stock';
        const bypassPrep = isNonPrepCableOrConsumable(plan?.model_name || target?.model_name);
        const matchedOrderItem = (targetOrder?.items_list || []).find(
          oi => (oi.model_name || '').trim().toLowerCase() === (plan?.model_name || '').trim().toLowerCase()
        );
        await supabaseClient.from('items').update({
          order_id: orderId,
          status: bypassPrep ? 'ready_for_dispatch' : 'pending_prep',
          prep_type: 'outbound_dispatch',
          supplier: plan?.supplier || target?.supplier || 'สต๊อกร้าน',
          po_no: plan?.po_no || target?.po_no || billNo,
          prep_note: plan?.prep_note || '',
          delivery_mode: targetOrder?.delivery_mode || 'install',
          assigned_prep_tech: null,
          prep_accepted_at: null,
          logo_applied: isFromReadyStock ? true : Boolean(target?.logo_applied),
          logo_scanned_at: target?.logo_scanned_at || (isFromReadyStock ? cutAt : null),
          prepped_at: bypassPrep ? cutAt : (isFromReadyStock ? target?.prepped_at : null),
          void_date: null,
          warranty_years: matchedOrderItem?.warranty_years ?? 0,
          warranty_months: matchedOrderItem?.warranty_months ?? 0,
          warranty_void_date: null,
          warranty_expire_date: null,
          notes: bypassPrep
            ? `ตัดสต๊อกตรงเข้าจุดเตรียมส่งมอบตามบิล ${billNo} (สาย/วัสดุไม่ต้องเทส)`
            : isFromReadyStock
              ? `ตัดสต๊อกพร้อมขายตามบิล ${billNo} (ติดโลโก้ & S/N แล้ว - รอติดวอย/ส่งมอบ)`
              : `ตัดสต๊อกจากคลังตามบิล ${billNo} | PO: ${plan?.po_no || '-'}`
        }).eq('id', stockId);
      }
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        bill_no: billNo,
        order_status: 'approved_for_prep',
        stock_cut_at: cutAt,
        activity_logs: appendLog(o.activity_logs, cutLog)
      } : o));
      setItems(prev => {
        const consumedSet = new Set(consumedStockIds);
        const updated = prev.map(it => {
          if (!consumedSet.has(it.id)) return it;
          const plan = consumedPlanByStockId[it.id];
          const isFromReadyStock = it.status === 'in_stock';
          const bypassPrep = isNonPrepCableOrConsumable(plan?.model_name || it.model_name);
          const matchedOrderItem = (targetOrder?.items_list || []).find(
            oi => (oi.model_name || '').trim().toLowerCase() === (it.model_name || '').trim().toLowerCase()
          );
          return {
            ...it,
            order_id: orderId,
            status: (bypassPrep ? 'ready_for_dispatch' : 'pending_prep') as Item['status'],
            prep_type: 'outbound_dispatch' as const,
            supplier: plan?.supplier || it.supplier || 'สต๊อกร้าน',
            po_no: plan?.po_no || it.po_no || billNo,
            prep_note: plan?.prep_note || '',
            delivery_mode: targetOrder?.delivery_mode || 'install',
            assigned_prep_tech: null,
            prep_accepted_at: null,
            logo_applied: isFromReadyStock ? true : Boolean(it.logo_applied),
            logo_scanned_at: it.logo_scanned_at || (isFromReadyStock ? cutAt : null),
            prepped_at: bypassPrep ? cutAt : (isFromReadyStock ? it.prepped_at : null),
            void_date: null,
            warranty_years: matchedOrderItem?.warranty_years ?? 0,
            warranty_months: matchedOrderItem?.warranty_months ?? 0,
            warranty_void_date: null,
            warranty_expire_date: null,
            notes: bypassPrep
              ? `ตัดสต๊อกตรงเข้าจุดเตรียมส่งมอบตามบิล ${billNo} (สาย/วัสดุไม่ต้องเทส)`
              : isFromReadyStock
              ? `ตัดสต๊อกพร้อมขายตามบิล ${billNo} (ติดโลโก้ & S/N แล้ว - รอติดวอย/ส่งมอบ)`
              : `ตัดสต๊อกจากคลังตามบิล ${billNo} | PO: ${plan?.po_no || it.po_no || '-'}`,
            activity_logs: appendLog(it.activity_logs, makeLog('ตัดสต๊อกส่งช่างเตรียม', actor?.name || 'ระบบ', actor?.role, `บิล: ${billNo}`))
          };
        });
        return [...updated, ...newItems];
      });
    }
  };

  // ==========================================================================
  // Proactive Stock Replenishment: Stock PO -> Prep Staging -> In-Stock Ready
  // ==========================================================================

  // 1. จัดซื้อเปิดใบสั่งซื้อเข้าสต๊อก (Stock PO) ล่วงหน้า ไม่ผูกกับออเดอร์ลูกค้า
  const createStockPO = async (
    lines: Omit<StockPO, 'id' | 'status' | 'created_at' | 'received_at'>[],
    document: Omit<NonNullable<ActivityLog['stock_po_document']>, 'line'>
  ) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const newPOs = lines.map((poData, index): StockPO => {
      const poLog = makeLog(
        'สั่งซื้อ PO',
        actor?.name || 'ระบบ',
        actor?.role,
        `PO: ${document.number} | ${poData.product_name} x${poData.qty} | Supplier: ${poData.supplier || '-'}`
      );
      return {
        ...poData,
        id: 'spo-' + newUuid(),
        status: 'ordered',
        received_at: null,
        created_at: now,
        activity_logs: [{ ...poLog, stock_po_document: { ...document, line: index + 1 } }],
        created_by: poLog.actor,
        ordered_at: now
      };
    });
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('stock_pos').insert(newPOs.map(newPO => ({
        po_number: newPO.po_number,
        product_name: newPO.product_name,
        category: newPO.category,
        qty: newPO.qty,
        unit_cost: newPO.unit_cost,
        supplier: newPO.supplier,
        status: newPO.status,
        notes: newPO.notes || null,
        project_id: newPO.project_id || null,
        activity_logs: newPO.activity_logs,
        created_by: newPO.created_by,
        ordered_at: newPO.ordered_at
      })));
      if (error) throw error;
    } else {
      setStockPOs(prev => [...newPOs, ...prev]);
    }
  };

  // 2. รับของ Stock PO เข้าห้องสต๊อกตรงๆ -> สร้าง item จำนวน qty ชิ้น สถานะ raw_stock (ยังไม่เตรียม)
  //    ไม่ส่งเข้า PrepView อัตโนมัติ - นับถอยหลังเทส 7 วัน (DOA) ก่อน
  const receiveStockPOToStorage = async (stockPoId: string, receipt?: ActivityLog['stock_po_receipt']) => {
    const po = stockPOs.find(p => p.id === stockPoId);
    if (!po || po.status !== 'ordered') return;

    const receivedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const bypassPrep = isNonPrepCableOrConsumable(po.product_name);
    const receiveLog = makeLog(
      bypassPrep
        ? 'รับของเข้าคลังพร้อมใช้ (ไม่ต้องเทส/ติดโลโก้)'
        : 'รับของเข้าห้องสต๊อก / เริ่มนับ DOA 7 วัน',
      actor?.name || 'ระบบ',
      actor?.role,
      `PO: ${po.po_number} | ${po.product_name} x${po.qty}`
    );
    if (receipt?.deliveryNote || receipt?.taxInvoice) receiveLog.stock_po_receipt = receipt;
    const newItems: Item[] = Array.from({ length: Math.max(1, po.qty) }).map((_, i) => ({
      id: 'itm-spo-' + Date.now() + '-' + i + '-' + Math.random().toString(36).slice(2, 5),
      order_id: null,
      model_name: po.product_name,
      serial_number: bypassPrep ? `STK-${po.po_number}-${i + 1}` : null,
      status: bypassPrep ? 'in_stock' : 'raw_stock',
      prep_type: 'stock_po',
      category: po.category,
      stock_po_id: po.id,
      unit_cost: po.unit_cost,
      supplier: po.supplier,
      po_no: po.po_number,
      received_at: receivedAt,
      prep_note: bypassPrep
        ? 'ตู้ Rack / สายสัญญาณ / วัสดุสิ้นเปลือง — เก็บเข้าคลังพร้อมใช้ทันที (ไม่ต้องเทส/ติดโลโก้)'
        : 'เก็บในห้องสต๊อก - ยังไม่เตรียม (นับถอยหลังเทส 7 วัน DOA)',
      assigned_prep_tech: null,
      prep_accepted_at: null,
      logo_applied: false,
      assigned_techs: [],
      prepped_at: bypassPrep ? receivedAt : null,
      void_date: null,
      notes: bypassPrep
        ? `รับของจาก Stock PO ${po.po_number} (${po.supplier || '-'}) เก็บเข้าคลังพร้อมใช้ (ไม่ต้องเทส/ติดโลโก้)`
        : `รับของจาก Stock PO ${po.po_number} (${po.supplier || '-'}) เข้าห้องสต๊อก`,
      created_at: receivedAt,
      activity_logs: [receiveLog],
      received_into_storage_at: receivedAt
    }));

    // 2.2) ซิงก์ออเดอร์ที่สถานะ waiting_po และผูกกับใบ Stock PO นี้:
    //      หาก Stock PO ที่ผูกกับออเดอร์นั้นรับเข้าคลังครบทุกใบแล้ว ให้เปลี่ยนสถานะออเดอร์เป็น po_received_in_stock อัตโนมัติ
    const remainingOrderedPOs = stockPOs.filter(p => p.id !== stockPoId && p.status === 'ordered');
    const matchedWaitingOrders = orders.filter(o => {
      if (o.order_status !== 'waiting_po') return false;
      const orderPoNos = Array.from(
        new Set((o.items_list || []).map(it => (it.po_no || '').trim()).filter(Boolean))
      );
      if (orderPoNos.length === 0) return false;
      const matchesThisPo = orderPoNos.some(
        op => po.po_number === op || po.po_number.startsWith(`${op}-`)
      );
      if (!matchesThisPo) return false;
      const stillHasPendingPo = remainingOrderedPOs.some(rp =>
        orderPoNos.some(op => rp.po_number === op || rp.po_number.startsWith(`${op}-`))
      );
      return !stillHasPendingPo;
    });

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('stock_pos').update({
        status: 'received',
        received_at: receivedAt,
        activity_logs: appendLog(po.activity_logs, receiveLog)
      }).eq('id', stockPoId);
      await supabaseClient.from('items').insert(newItems.map(it => ({
        model_name: it.model_name,
        status: it.status,
        prep_type: it.prep_type,
        category: it.category,
        stock_po_id: it.stock_po_id,
        unit_cost: it.unit_cost,
        supplier: it.supplier,
        po_no: it.po_no,
        received_at: it.received_at,
        prep_note: it.prep_note,
        notes: it.notes,
        activity_logs: it.activity_logs,
        received_into_storage_at: it.received_into_storage_at
      })));
      for (const ord of matchedWaitingOrders) {
        const ordLog = makeLog(
          'รับของ PO เข้าคลังแล้ว',
          actor?.name || 'ระบบ',
          actor?.role,
          `รับของจาก Stock PO ${po.po_number} เข้าคลังเรียบร้อย พร้อมส่งช่างเตรียม`
        );
        await supabaseClient.from('orders').update({
          order_status: 'po_received_in_stock',
          updated_at: receivedAt,
          po_received_at: receivedAt,
          activity_logs: appendLog(ord.activity_logs, ordLog)
        }).eq('id', ord.id);
      }
    } else {
      setStockPOs(prev => prev.map(p => p.id === stockPoId ? {
        ...p,
        status: 'received' as const,
        received_at: receivedAt,
        activity_logs: appendLog(p.activity_logs, receiveLog)
      } : p));
      setItems(prev => [...newItems, ...prev]);
      if (matchedWaitingOrders.length > 0) {
        const matchedIds = new Set(matchedWaitingOrders.map(o => o.id));
        const ordLog = makeLog(
          'รับของ PO เข้าคลังแล้ว',
          actor?.name || 'ระบบ',
          actor?.role,
          `รับของจาก Stock PO ${po.po_number} เข้าคลังเรียบร้อย พร้อมส่งช่างเตรียม`
        );
        setOrders(prev => prev.map(o => matchedIds.has(o.id) ? {
          ...o,
          order_status: 'po_received_in_stock',
          updated_at: receivedAt,
          po_received_at: receivedAt,
          activity_logs: appendLog(o.activity_logs, ordLog)
        } : o));
      }
    }
  };

  // 2.1 จัดซื้อสั่งส่งช่างเทส & ติดโลโก้ล่วงหน้า (ก่อนครบ 7 วัน) -> raw_stock => pending_prep
  const sendRawStockToPrep = async (itemId: string) => {
    const actor = currentUserRef.current;
    const entry = makeLog('ส่งช่างเตรียม (ก่อนครบ DOA)', actor?.name || 'ระบบ', actor?.role, 'จัดซื้อส่งช่างเทส & ติดโลโก้ล่วงหน้า');
    if (isSupabaseLive && supabaseClient) {
      const target = items.find(i => i.id === itemId);
      await supabaseClient.from('items').update({
        status: 'pending_prep',
        prep_type: 'stock_po',
        prep_note: 'จัดซื้อส่งช่างเทส & ติดโลโก้ล่วงหน้า (ก่อนครบ 7 วัน DOA)',
        assigned_prep_tech: null,
        prep_accepted_at: null,
        logo_applied: false,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
    } else {
      setItems(prev => prev.map(i => i.id === itemId ? {
        ...i,
        status: 'pending_prep' as const,
        prep_type: 'stock_po' as const,
        prep_note: 'จัดซื้อส่งช่างเทส & ติดโลโก้ล่วงหน้า (ก่อนครบ 7 วัน DOA)',
        assigned_prep_tech: null,
        prep_accepted_at: null,
        logo_applied: false,
        activity_logs: appendLog(i.activity_logs, entry)
      } : i));
    }
  };

  const cancelStockPO = async (stockPoId: string) => {
    const actor = currentUserRef.current;
    const entry = makeLog('ยกเลิก PO', actor?.name || 'ระบบ', actor?.role);
    if (isSupabaseLive && supabaseClient) {
      const target = stockPOs.find(p => p.id === stockPoId);
      await supabaseClient.from('stock_pos').update({
        status: 'cancelled',
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', stockPoId);
    } else {
      setStockPOs(prev => prev.map(p => p.id === stockPoId ? {
        ...p,
        status: 'cancelled' as const,
        activity_logs: appendLog(p.activity_logs, entry)
      } : p));
    }
  };

  // 3. ช่างเตรียมตรวจเช็ก + ติดโลโก้ + ยิง S/N -> ย้ายเข้าสต๊อกพร้อมขาย (in_stock, ยังไม่ติดวอย)
  const movePrepStockToReady = async (itemId: string, serialNumber: string, notes?: string): Promise<boolean> => {
    const sn = serialNumber.trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) return false;

    const preppedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const target = items.find(i => i.id === itemId);
    if (!target) return false;
    const entry = makeLog('ติดโลโก้ & สแกน S/N', actor?.name || 'ระบบ', actor?.role, `S/N: ${sn} | เก็บเข้าคลังพร้อมขาย`);
    const finalNotes = notes || 'ตรวจเช็ก/ติดโลโก้/ยิง S/N ผ่าน เก็บเข้าสต๊อกพร้อมขาย (ยังไม่ติดวอย)';
    recordPrepEvent(entry, 'stock', target, actor?.id, sn);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        serial_number: sn,
        status: 'in_stock',
        order_id: null,
        logo_applied: true,
        prepped_at: preppedAt,
        logo_scanned_at: preppedAt,
        moved_to_ready_at: preppedAt,
        notes: finalNotes,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      status: 'in_stock' as const,
      order_id: null,
      logo_applied: true,
      prepped_at: preppedAt,
      logo_scanned_at: preppedAt,
      moved_to_ready_at: preppedAt,
      notes: finalNotes,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  // 3.0 Stage A -> Stage B (สำหรับสินค้าที่ผูกออเดอร์หรือโปรเจกต์แล้ว และยังไม่ได้ติดโลโก้)
  // เทส + สแกน S/N + ติดโลโก้เสร็จ -> คง status 'pending_prep' แต่ตั้ง logo_applied: true เพื่อส่งต่อเข้า Stage B (ติดวอย)
  const prepFinishLogoToStageB = async (itemId: string, serialNumber: string, prepNote?: string): Promise<boolean> => {
    const target = items.find(i => i.id === itemId);
    if (!target) return false;
    const sn = (serialNumber || target?.serial_number || '').trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) return false;

    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog(
      'ติดโลโก้ & สแกน S/N (ส่งต่อ Stage B)',
      actor?.name || 'ระบบ',
      actor?.role,
      `S/N: ${sn} | ส่งต่อ Stage B เพื่อติดวอยประกัน`
    );

    recordPrepEvent(entry, 'stageB', target, actor?.id, sn);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        serial_number: sn,
        logo_applied: true,
        prepped_at: target?.prepped_at || now,
        logo_scanned_at: now,
        notes: prepNote || 'เทส + ติดโลโก้ + สแกน S/N แล้ว -> ส่งต่อ Stage B ติดวอยประกัน',
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      logo_applied: true,
      prepped_at: i.prepped_at || now,
      logo_scanned_at: now,
      notes: prepNote || 'เทส + ติดโลโก้ + สแกน S/N แล้ว -> ส่งต่อ Stage B ติดวอยประกัน',
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  // 3.1 ช่างเตรียมพบปัญหา DOA ระหว่างเทสสินค้า Stock PO -> แจ้งกลับฝ่ายจัดซื้อ PO (doa_reported)
  const reportItemDOA = async (
    itemId: string,
    payload: { serialNumber?: string; reason: string; notes?: string; photoUrls?: string[] }
  ) => {
    const target = items.find(i => i.id === itemId);
    if (!target) throw new Error('Prep item unavailable');

    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const techName = actor?.name || target.assigned_prep_tech || 'ช่างเตรียมสินค้า';
    const reasonText = (payload.reason || '').trim() || 'พบปัญหา DOA';
    const cleanSn = (payload.serialNumber ?? target.serial_number ?? '').trim() || null;
    const cleanNotes = (payload.notes || '').trim() || null;
    const cleanPhotos = payload.photoUrls && payload.photoUrls.length > 0 ? payload.photoUrls.slice(0, 3) : null;

    const actionText = `พบของเสีย DOA (${reasonText}) แจ้งกลับฝ่ายจัดซื้อ PO โดย ${techName}`;
    const detailParts = [
      cleanSn ? `S/N: ${cleanSn}` : null,
      target.po_no ? `PO: ${target.po_no}` : null,
      cleanPhotos ? `แนบรูป ${cleanPhotos.length} รูป` : null,
      cleanNotes
    ].filter(Boolean);
    const entry = makeLog(actionText, techName, actor?.role, detailParts.join(' | ') || undefined);

    recordPrepEvent(entry, 'doa', target, actor?.id, cleanSn);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        status: 'doa_reported',
        serial_number: cleanSn,
        doa_reason: reasonText,
        doa_notes: cleanNotes,
        doa_reported_at: now,
        doa_reported_by: techName,
        photo_urls: cleanPhotos,
        activity_logs: appendLog(target.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      status: 'doa_reported' as const,
      serial_number: cleanSn,
      doa_reason: reasonText,
      doa_notes: cleanNotes,
      doa_reported_at: now,
      doa_reported_by: techName,
      photo_urls: cleanPhotos,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
  };

  // 3.2 จัดซื้อบันทึกแจ้งเคลม / ส่งคืน Supplier แล้ว (doa_sent_supplier)
  const markDoaSentToSupplier = async (
    itemId: string,
    payload: { rmaNo: string; sentDate: string; notes?: string }
  ) => {
    const target = items.find(i => i.id === itemId);
    if (!target) return;

    const actor = currentUserRef.current;
    const actorName = actor?.name || 'ฝ่ายจัดซื้อ';
    const rmaNo = payload.rmaNo.trim();
    const sentDate = payload.sentDate || new Date().toISOString().split('T')[0];
    const cleanNotes = (payload.notes || '').trim() || target.doa_notes || null;

    const entry = makeLog(
      'บันทึกแจ้งเคลม Supplier แล้ว (doa_sent_supplier)',
      actorName,
      actor?.role,
      `RMA/Tracking: ${rmaNo || '-'} | วันที่ส่ง: ${sentDate}${payload.notes?.trim() ? ` | ${payload.notes.trim()}` : ''}`
    );

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('items').update({
        status: 'doa_sent_supplier',
        doa_rma_no: rmaNo || null,
        doa_sent_date: sentDate,
        doa_notes: cleanNotes,
        activity_logs: appendLog(target.activity_logs, entry)
      }).eq('id', itemId);
    } else {
      setItems(prev => prev.map(i => i.id === itemId ? {
        ...i,
        status: 'doa_sent_supplier' as const,
        doa_rma_no: rmaNo || null,
        doa_sent_date: sentDate,
        doa_notes: cleanNotes,
        activity_logs: appendLog(i.activity_logs, entry)
      } : i));
    }
  };

  // 3.3 จัดซื้อยืนยันรับตัวใหม่จาก Supplier แล้ว (doa_replaced) -> ส่งตัวใหม่กลับเข้า raw_stock (หรือคิวช่าง Prep)
  const receiveDoaReplacement = async (
    itemId: string,
    payload?: { sendDirectlyToPrep?: boolean; notes?: string }
  ) => {
    const target = items.find(i => i.id === itemId);
    if (!target) return;

    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const actorName = actor?.name || 'ฝ่ายจัดซื้อ';
    const sendToPrep = Boolean(payload?.sendDirectlyToPrep);
    const newItemId = newUuid();

    const oldEntry = makeLog(
      'รับตัวใหม่จาก Supplier แล้ว (doa_replaced)',
      actorName,
      actor?.role,
      `ส่งตัวใหม่เข้า${sendToPrep ? 'คิวช่าง Prep' : 'ห้องสต๊อก (raw_stock)'} เพื่อเทสและติดโลโก้ใหม่`
    );
    const newEntry = makeLog(
      sendToPrep ? 'รับตัวใหม่จากเคลม DOA → ส่งช่างเทส' : 'รับตัวใหม่จากเคลม DOA เข้าห้องสต๊อก / เริ่มนับ DOA 7 วัน',
      actorName,
      actor?.role,
      `PO: ${target.po_no || '-'} | แทนเครื่องเสีย S/N: ${target.serial_number || '-'}`
    );

    const replacementItem: Item = {
      id: newItemId,
      order_id: null,
      model_name: target.model_name,
      serial_number: null,
      status: sendToPrep ? 'pending_prep' : 'raw_stock',
      prep_type: 'stock_po',
      category: target.category,
      stock_po_id: target.stock_po_id ?? null,
      unit_cost: target.unit_cost,
      supplier: target.supplier,
      po_no: target.po_no,
      received_at: now,
      received_into_storage_at: now,
      prep_note: (payload?.notes || '').trim() || `เครื่องเปลี่ยนใหม่จากเคลม DOA (${target.po_no || 'Stock PO'}) — เทส & ติดโลโก้ใหม่`,
      assigned_prep_tech: null,
      prep_accepted_at: null,
      logo_applied: false,
      assigned_techs: [],
      prepped_at: null,
      void_date: null,
      notes: `รับเครื่องเปลี่ยนใหม่จาก Supplier (แทน S/N: ${target.serial_number || '-'} | RMA: ${target.doa_rma_no || '-'})`,
      created_at: now,
      activity_logs: [newEntry]
    };

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('items').update({
        status: 'doa_replaced',
        doa_replaced_at: now,
        doa_replacement_item_id: newItemId,
        activity_logs: appendLog(target.activity_logs, oldEntry)
      }).eq('id', itemId);

      const { data: insertedRow, error: insertError } = await supabaseClient.from('items').insert([{
        id: newItemId,
        order_id: null,
        model_name: replacementItem.model_name,
        serial_number: null,
        status: replacementItem.status,
        prep_type: replacementItem.prep_type,
        category: replacementItem.category,
        stock_po_id: replacementItem.stock_po_id,
        unit_cost: replacementItem.unit_cost,
        supplier: replacementItem.supplier,
        po_no: replacementItem.po_no,
        received_at: replacementItem.received_at,
        received_into_storage_at: replacementItem.received_into_storage_at,
        prep_note: replacementItem.prep_note,
        assigned_prep_tech: null,
        prep_accepted_at: null,
        logo_applied: false,
        assigned_techs: [],
        prepped_at: null,
        void_date: null,
        notes: replacementItem.notes,
        activity_logs: replacementItem.activity_logs
      }]).select().single();

      if (insertError) {
        console.error('receiveDoaReplacement insert error:', insertError.message);
      } else if (insertedRow) {
        setItems(prev => [
          insertedRow as Item,
          ...prev.map(i => i.id === itemId ? {
            ...i,
            status: 'doa_replaced' as const,
            doa_replaced_at: now,
            doa_replacement_item_id: (insertedRow as Item).id,
            activity_logs: appendLog(i.activity_logs, oldEntry)
          } : i)
        ]);
      }
    } else {
      setItems(prev => [
        replacementItem,
        ...prev.map(i => i.id === itemId ? {
          ...i,
          status: 'doa_replaced' as const,
          doa_replaced_at: now,
          doa_replacement_item_id: newItemId,
          activity_logs: appendLog(i.activity_logs, oldEntry)
        } : i)
      ]);
    }
  };
  //    - raw_stock (ยังไม่เตรียม) => pending_prep (ส่งเข้า PrepView ให้ช่างเทส/ติดโลโก้/ยิง S/N)
  //    - in_stock / prepped_in_stock (เตรียมแล้ว) => prepped_in_stock (รอแปะวอย & ปล่อยของ)
  const allocateStockToOrder = async (orderId: string, billNo: string, stockItemIds: string[]) => {
    if (stockItemIds.length === 0) return;
    const targetOrder = orders.find(o => o.id === orderId);
    const idSet = new Set(stockItemIds);
    const rawIds = new Set(
      items.filter(i => idSet.has(i.id) && i.status === 'raw_stock').map(i => i.id)
    );

    const actor = currentUserRef.current;
    const allocAt = new Date().toISOString();
    const allocLog = makeLog('ตัดสต๊อกส่งช่างเตรียม', actor?.name || 'ระบบ', actor?.role, `จัดสรรสต๊อกตามบิล ${billNo} | ${stockItemIds.length} ชิ้น`);

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({
        bill_no: billNo,
        order_status: 'approved_for_prep',
        stock_cut_at: allocAt,
        activity_logs: appendLog(targetOrder?.activity_logs, allocLog)
      }).eq('id', orderId);
      for (const stockId of stockItemIds) {
        const isRaw = rawIds.has(stockId);
        const target = items.find(i => i.id === stockId);
        // ผูกระยะเวลาประกันจากรายการขาย (OrderItem) เข้ากับเครื่อง (Item)
        const matchedOrderItem = (targetOrder?.items_list || []).find(oi => oi.model_name === target?.model_name);
        await supabaseClient.from('items').update({
          order_id: orderId,
          status: isRaw ? 'pending_prep' : 'prepped_in_stock',
          prep_type: 'outbound_dispatch',
          delivery_mode: targetOrder?.delivery_mode || 'install',
          assigned_prep_tech: null,
          prep_accepted_at: null,
          void_date: null,
          warranty_years: matchedOrderItem?.warranty_years ?? 0,
          warranty_months: matchedOrderItem?.warranty_months ?? 0,
          warranty_void_date: null,
          warranty_expire_date: null,
          notes: isRaw
            ? `จัดสรรจากห้องสต๊อกตามบิล ${billNo} -> ส่งช่างเทส/ติดโลโก้/ยิง S/N`
            : `ตัดสต๊อกพร้อมส่งตามบิล ${billNo} (เครื่องเตรียมแล้ว - รอแปะวอย)`,
          activity_logs: appendLog(target?.activity_logs, makeLog('ตัดสต๊อกส่งช่างเตรียม', actor?.name || 'ระบบ', actor?.role, `บิล: ${billNo}`))
        }).eq('id', stockId);
      }
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        bill_no: billNo,
        order_status: 'approved_for_prep',
        stock_cut_at: allocAt,
        activity_logs: appendLog(o.activity_logs, allocLog)
      } : o));
      setItems(prev => prev.map(it => {
        if (!idSet.has(it.id)) return it;
        const isRaw = it.status === 'raw_stock';
        const matchedOrderItem = (targetOrder?.items_list || []).find(oi => oi.model_name === it.model_name);
        return {
          ...it,
          order_id: orderId,
          status: (isRaw ? 'pending_prep' : 'prepped_in_stock') as Item['status'],
          prep_type: 'outbound_dispatch' as const,
          delivery_mode: targetOrder?.delivery_mode || 'install',
          assigned_prep_tech: null,
          prep_accepted_at: null,
          void_date: null,
          warranty_years: matchedOrderItem?.warranty_years ?? 0,
          warranty_months: matchedOrderItem?.warranty_months ?? 0,
          warranty_void_date: null,
          warranty_expire_date: null,
          notes: isRaw
            ? `จัดสรรจากห้องสต๊อกตามบิล ${billNo} -> ส่งช่างเทส/ติดโลโก้/ยิง S/N`
            : `ตัดสต๊อกพร้อมส่งตามบิล ${billNo} (เครื่องเตรียมแล้ว - รอแปะวอย)`,
          activity_logs: appendLog(it.activity_logs, makeLog('ตัดสต๊อกส่งช่างเตรียม', actor?.name || 'ระบบ', actor?.role, `บิล: ${billNo}`))
        };
      }));
    }
  };

  // ช่างเตรียมรับงาน
  const acceptPrepTask = async (itemId: string, techName: string) => {
    const target = items.find(i => i.id === itemId);
    if (!target || target.assigned_prep_tech) throw new Error('Prep task unavailable');
    const acceptedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog('ช่างกดรับงาน', actor?.name || techName || 'ระบบ', actor?.role, `ช่างผู้รับงาน: ${techName}`);
    recordPrepEvent(entry, 'accept', target, actor?.id);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        assigned_prep_tech: techName,
        prep_accepted_at: acceptedAt,
        prep_accepted_log_at: acceptedAt,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      assigned_prep_tech: techName,
      prep_accepted_at: acceptedAt,
      prep_accepted_log_at: acceptedAt,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
  };

  // จังหวะที่ 1/Stage B: เก็บเข้าสต๊อกรอวันส่งมอบ (ยังไม่ติดวอยประกัน) -> prepped_in_stock
  const prepFinishToStock = async (itemId: string, serialNumber: string, prepNote?: string): Promise<boolean> => {
    const target = items.find(i => i.id === itemId);
    if (!target) return false;
    const sn = (serialNumber || target?.serial_number || '').trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) {
      return false;
    }

    const preppedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const alreadyLogoApplied = Boolean(target?.logo_applied || target?.logo_scanned_at);
    const entry = makeLog(
      alreadyLogoApplied ? 'เก็บรอวันส่งมอบ' : 'ติดโลโก้ & สแกน S/N',
      actor?.name || 'ระบบ',
      actor?.role,
      `S/N: ${sn} | เก็บรอวันส่งมอบ (ยังไม่ติดวอย)`
    );
    const finalNotes = prepNote || 'เก็บรอวันส่งมอบตามออเดอร์ (ยังไม่ติดวอยประกัน)';
    recordPrepEvent(entry, 'hold', target, actor?.id, sn);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        serial_number: sn,
        status: 'prepped_in_stock',
        logo_applied: true,
        prepped_at: target?.prepped_at || preppedAt,
        logo_scanned_at: target?.logo_scanned_at || preppedAt,
        moved_to_ready_at: preppedAt,
        notes: finalNotes,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      status: 'prepped_in_stock',
      logo_applied: true,
      prepped_at: i.prepped_at || preppedAt,
      logo_scanned_at: i.logo_scanned_at || preppedAt,
      moved_to_ready_at: preppedAt,
      notes: finalNotes,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  // Stage A (สำหรับของเข้าสต๊อก): ติดโลโก้ + ยิง S/N เสร็จ -> เก็บเข้าคลังพร้อมขาย (in_stock, ยังไม่ติดวอย)
  // ปลดผูกออเดอร์ออก (order_id = null) เพื่อให้เครื่องไปโผล่ในสต๊อกพร้อมขายให้ฝ่ายขาย/จัดซื้อดึงไปขายภายหลัง
  const prepFinishToReadyStock = (itemId: string, serialNumber: string, prepNote?: string): boolean => {
    const sn = serialNumber.trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) return false;

    const preppedAt = new Date().toISOString();
    const defaultNote = 'ติดโลโก้ & ยิง S/N เสร็จ เก็บเข้าคลังพร้อมขาย (ยังไม่ติดวอย)';
    const actor = currentUserRef.current;
    const entry = makeLog('เก็บเข้าคลังพร้อมขาย / เก็บรอส่งมอบ', actor?.name || 'ระบบ', actor?.role, `S/N: ${sn} | ติดโลโก้ & สแกน S/N เสร็จ`);
    if (isSupabaseLive && supabaseClient) {
      const target = items.find(i => i.id === itemId);
      void supabaseClient.from('items').update({
        serial_number: sn,
        status: 'in_stock',
        order_id: null,
        logo_applied: true,
        prepped_at: preppedAt,
        logo_scanned_at: preppedAt,
        moved_to_ready_at: preppedAt,
        notes: prepNote || defaultNote,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      status: 'in_stock' as const,
      order_id: null,
      logo_applied: true,
      prepped_at: preppedAt,
      logo_scanned_at: preppedAt,
      moved_to_ready_at: preppedAt,
      notes: prepNote || defaultNote,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  // Stage B: ติดวอยประกัน & พร้อมส่งออกเลย -> ส่งตรงไปหน้าร้าน/จัดส่ง (ready_for_dispatch)
  const prepFinishAndDispatch = async (itemId: string, serialNumber: string, voidDate: string, prepNote?: string): Promise<boolean> => {
    const target = items.find(i => i.id === itemId);
    if (!target) return false;
    const sn = (serialNumber || target?.serial_number || '').trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) return false;

    const preppedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    // เริ่มนับประกันตั้งแต่วันแปะวอย (timestamp จริง) + คำนวณวันหมดประกัน
    const warrantyExpire = computeWarrantyExpire(preppedAt, target?.warranty_years, target?.warranty_months);
    const entry = makeLog('แปะวอยประกัน', actor?.name || 'ระบบ', actor?.role, `S/N: ${sn} | วอยประกัน: ${voidDate}`);
    const finalNotes = prepNote || 'ติดวอยประกัน & พร้อมส่งออกเลย (ส่งตรงหน้าร้านจัดสายรถ)';
    recordPrepEvent(entry, 'dispatch', target, actor?.id, sn);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        serial_number: sn,
        status: 'ready_for_dispatch',
        logo_applied: true,
        void_date: voidDate,
        prepped_at: target?.prepped_at || preppedAt,
        logo_scanned_at: target?.logo_scanned_at || preppedAt,
        warranty_applied_at: preppedAt,
        warranty_void_date: preppedAt,
        warranty_expire_date: warrantyExpire,
        notes: finalNotes,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      status: 'ready_for_dispatch' as const,
      logo_applied: true,
      void_date: voidDate,
      prepped_at: i.prepped_at || preppedAt,
      logo_scanned_at: i.logo_scanned_at || preppedAt,
      warranty_applied_at: preppedAt,
      warranty_void_date: preppedAt,
      warranty_expire_date: warrantyExpire,
      notes: finalNotes,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  // จังหวะที่ 2: แปะวอยประกัน & ยืนยันปล่อยของออก (ready_for_dispatch)
  const applyVoidAndDispatch = async (itemId: string, voidDate: string) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const target = items.find(i => i.id === itemId);
    if (!target) throw new Error('Prep item unavailable');
    // เริ่มนับประกันตั้งแต่วันแปะวอย (timestamp จริง) + คำนวณวันหมดประกัน
    const warrantyExpire = computeWarrantyExpire(now, target?.warranty_years, target?.warranty_months);
    const entry = makeLog('แปะวอยประกัน', actor?.name || 'ระบบ', actor?.role, `วอยประกัน: ${voidDate}`);
    recordPrepEvent(entry, 'dispatch', target, actor?.id);
    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('items').update({
        status: 'ready_for_dispatch',
        void_date: voidDate,
        warranty_applied_at: now,
        warranty_void_date: now,
        warranty_expire_date: warrantyExpire,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
      if (error) throw error;
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      status: 'ready_for_dispatch',
      void_date: voidDate,
      warranty_applied_at: now,
      warranty_void_date: now,
      warranty_expire_date: warrantyExpire,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
  };

  // 1. เตรียมของเข้าสต๊อก (Inbound Stock)
  const prepInboundStock = (modelName: string, serialNumber: string, notes?: string): boolean => {
    const sn = serialNumber.trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn)) {
      return false;
    }

    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const newItem: Item = {
      id: newUuid(),
      order_id: null,
      model_name: modelName,
      serial_number: sn,
      status: 'in_stock',
      prep_type: 'inbound_stock',
      logo_applied: true,
      assigned_techs: [],
      prepped_at: now,
      void_date: null,
      notes: notes || 'ประกอบเทสผ่าน ติดโลโก้ เก็บเข้าสต๊อกพร้อมขาย',
      created_at: now,
      logo_scanned_at: now,
      moved_to_ready_at: now,
      activity_logs: [makeLog('ติดโลโก้ & สแกน S/N', actor?.name || 'ระบบ', actor?.role, `S/N: ${sn} | เก็บเข้าคลังพร้อมขาย`)]
    };

    if (isSupabaseLive && supabaseClient) {
      void supabaseClient.from('items').insert([newItem]);
    }
    setItems(prev => [newItem, ...prev]);
    return true;
  };

  // 2. เตรียมของออกไปส่ง (Outbound Dispatch + ช่างเตรียมเป็นคนติดวอยประกันที่นี่)
  const prepOutboundDispatch = (itemId: string, serialNumber: string, voidDate: string): boolean => {
    const sn = serialNumber.trim();
    if (!sn) return false;
    if (isSerialDuplicate(items, sn, itemId)) {
      return false;
    }

    const preppedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const target = items.find(i => i.id === itemId);
    // เริ่มนับประกันตั้งแต่วันแปะวอย (timestamp จริง) + คำนวณวันหมดประกัน
    const warrantyExpire = computeWarrantyExpire(preppedAt, target?.warranty_years, target?.warranty_months);
    const entry = makeLog('แปะวอยประกัน', actor?.name || 'ระบบ', actor?.role, `S/N: ${sn} | วอยประกัน: ${voidDate}`);
    if (isSupabaseLive && supabaseClient) {
      void supabaseClient.from('items').update({
        serial_number: sn,
        status: 'ready_for_dispatch',
        void_date: voidDate,
        prepped_at: preppedAt,
        warranty_applied_at: preppedAt,
        warranty_void_date: preppedAt,
        warranty_expire_date: warrantyExpire,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
    }
    setItems(prev => prev.map(i => i.id === itemId ? {
      ...i,
      serial_number: sn,
      status: 'ready_for_dispatch',
      void_date: voidDate,
      prepped_at: preppedAt,
      warranty_applied_at: preppedAt,
      warranty_void_date: preppedAt,
      warranty_expire_date: warrantyExpire,
      activity_logs: appendLog(i.activity_logs, entry)
    } : i));
    return true;
  };

  const assignOnsite = async (itemId: string, techs: string[], jobCategory?: JobCategory) => {
    const techsArr = Array.isArray(techs) ? techs : [techs];
    const primaryTech = techsArr[0] || '';
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const entry = makeLog('จัดสายรถ & มอบหมายช่าง', actor?.name || 'ระบบ', actor?.role, `ทีมช่าง: ${techsArr.join(', ') || '-'}`);
    if (isSupabaseLive && supabaseClient) {
      const target = items.find(i => i.id === itemId);
      await supabaseClient.from('items').update({
        status: 'assigned_onsite',
        assigned_techs: techsArr,
        job_category: jobCategory || 'delivery',
        assigned_onsite_tech: primaryTech, // backward compat
        assigned_at: now,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
    } else {
      setItems(prev => prev.map(i => i.id === itemId ? {
        ...i,
        status: 'assigned_onsite',
        assigned_techs: techsArr,
        job_category: jobCategory || 'delivery',
        assigned_onsite_tech: primaryTech,
        assigned_at: now,
        activity_logs: appendLog(i.activity_logs, entry)
      } : i));
    }
  };

  const saveOnsiteFollowup = async (target: OnsiteFollowupTarget, change: OnsiteFollowupChange) => {
    const actor = currentUserRef.current;
    const reporting = change.kind === 'report';
    if (!actor || (actor.role !== 'admin' && !worksInPosition(actor, reporting ? 'onsite' : 'frontdesk'))) return false;
    const item = target.kind === 'item' ? items.find(row => row.id === target.id) : undefined;
    const ticket = target.kind === 'repair' ? repairTickets.find(row => row.id === target.id) : undefined;
    const project = target.kind === 'project' ? projects.find(row => row.id === target.id) : undefined;
    const visitId = target.kind === 'project' ? target.visitId : undefined;
    const visit = project?.site_visits?.find(row => row.id === visitId);
    const row = item ?? ticket ?? project;
    if (!row) return false;
    if (item && (item.project_id || item.status !== 'assigned_onsite' || !item.scheduled_date)) return false;
    if (ticket && (ticket.status === 'returned_closed' || ticket.repair_status === 'completed' ||
      !(ticket.assigned_techs?.length || ticket.assigned_onsite_tech))) return false;
    if (project && (project.status === 'completed' || !visit || visit.visit_status === 'completed')) return false;

    const previous = getOnsiteFollowup(row.activity_logs, visitId);
    const today = getLocalDateStr();
    const now = new Date().toISOString();
    let patch: Partial<Item> | Partial<RepairTicket> | Partial<Project> = {};
    let entry: ActivityLog;

    if (change.kind === 'report') {
      const note = change.note.trim();
      if (!note || note.length > 1000 || previous?.status === 'awaiting_schedule') return false;
      const round = previous?.round ?? 1;
      entry = {
        ...makeLog(`งาน Onsite รอบที่ ${round} ไม่เสร็จ · รอหน้าร้านนัดรอบที่ ${round + 1}`, actor.name, actor.role, note),
        onsite_followup: {
          status: 'awaiting_schedule', report_id: change.reportId, round, reported_date: today,
          report_note: note, reported_by: actor.name, visit_id: visitId
        }
      };
    } else {
      if (previous?.status !== 'awaiting_schedule' || previous.report_id !== change.reportId ||
        !/^\d{4}-\d{2}-\d{2}$/.test(change.date) || change.date < today ||
        change.date <= previous.reported_date ||
        !['เช้า', 'บ่าย', 'ทั้งวัน'].includes(change.timeSlot) || !change.techs.length ||
        change.techs.some(name => !users.some(user => user.name === name && user.is_active !== false && worksInPosition(user, 'onsite')))) return false;
      const round = previous.round + 1;
      entry = {
        ...makeLog(`นัดงาน Onsite รอบที่ ${round} (${change.date})`, actor.name, actor.role,
          [change.routeZone, `ช่วง: ${change.timeSlot}`, `ช่าง: ${change.techs.join(', ')}`].filter(Boolean).join(' | ')),
        onsite_followup: {
          ...previous, status: 'scheduled', round
        }
      };
      patch = project ? {
        site_visits: project.site_visits?.map(current => current.id === visitId ? {
          ...current, visit_date: change.date, time_slot: change.timeSlot, assigned_techs: change.techs
        } : current),
        assigned_techs: Array.from(new Set([...(project.assigned_techs || []), ...change.techs]))
      } : {
        scheduled_date: change.date,
        scheduled_time_slot: change.timeSlot,
        ...(change.routeZone && { dispatch_route_zone: change.routeZone }),
        assigned_techs: change.techs,
        assigned_onsite_tech: change.techs[0],
        assigned_at: now,
        ...(item && { onsite_accepted_at: null, onsite_accepted_by: null })
      };
    }

    const changes = { ...patch, updated_at: now, activity_logs: appendLog(row.activity_logs, entry) };
    let saved = { ...row, ...changes };
    if (usesSupabaseAuth) {
      if (!isSupabaseLive || !supabaseClient) return false;
      const table = item ? 'items' : ticket ? 'repair_tickets' : 'projects';
      let query = supabaseClient.from(table).update(changes).eq('id', row.id);
      query = row.updated_at ? query.eq('updated_at', row.updated_at) : query.is('updated_at', null);
      const { data, error } = await query.select().maybeSingle();
      if (error || !data) return false;
      saved = data;
    }
    if (item) setItems(prev => prev.map(current => current.id === item.id ? saved as Item : current));
    if (ticket) setRepairTickets(prev => prev.map(current => current.id === ticket.id ? saved as RepairTicket : current));
    if (project) setProjects(prev => prev.map(current => current.id === project.id ? saved as Project : current));
    return true;
  };

  const scheduleItemDispatch = async (
    itemId: string,
    payload: {
      scheduled_date: string;
      scheduled_time_slot: string;
      dispatch_route_zone: string;
      assigned_techs: string[];
      job_category?: JobCategory;
    }
  ) => {
    const techsArr = payload.assigned_techs || [];
    const primaryTech = techsArr[0] || '';
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const target = items.find(i => i.id === itemId);
    if (!target || target.scheduled_date || (
      target.status !== 'ready_for_dispatch' && target.status !== 'assigned_onsite'
    )) {
      throw new Error('Item is no longer available for scheduling');
    }
    if (target.project_id) throw new Error('Project work must be scheduled as a site visit');
    const entry = makeLog(
      `ลงตารางวิ่งงานล่วงหน้า (${payload.scheduled_date})`,
      actor?.name || 'หน้าร้าน',
      actor?.role || 'frontdesk',
      `สาย/โซน: ${payload.dispatch_route_zone} | ช่วง: ${payload.scheduled_time_slot} | ช่าง: ${techsArr.join(', ') || '-'}`
    );
    const patch = {
      status: 'assigned_onsite' as const,
      scheduled_date: payload.scheduled_date,
      scheduled_time_slot: payload.scheduled_time_slot,
      dispatch_route_zone: payload.dispatch_route_zone,
      assigned_techs: techsArr,
      assigned_onsite_tech: primaryTech,
      job_category: payload.job_category || target?.job_category || 'delivery',
      assigned_at: now
    };
    const activityLogs = appendLog(target.activity_logs, entry);
    if (isSupabaseLive && supabaseClient) {
      const { data, error } = await supabaseClient.from('items')
        .update({ ...patch, activity_logs: activityLogs })
        .eq('id', itemId)
        .eq('status', target.status)
        .is('scheduled_date', null)
        .select('id')
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('Item is no longer available for scheduling');
    }
    setItems(prev => prev.map(i => i.id === itemId && i.status === target.status && !i.scheduled_date
      ? { ...i, ...patch, activity_logs: activityLogs }
      : i));
  };

  const unscheduleItemDispatch = async (itemId: string) => {
    const actor = currentUserRef.current;
    const target = items.find(i => i.id === itemId);
    const entry = makeLog('ถอดออกจากตารางวิ่งงาน', actor?.name || 'หน้าร้าน', actor?.role || 'frontdesk', 'ย้ายกลับคิวรอจัดตาราง');
    const patch = {
      status: 'ready_for_dispatch' as const,
      scheduled_date: null,
      scheduled_time_slot: null,
      dispatch_route_zone: null,
      assigned_techs: [] as string[],
      assigned_onsite_tech: null
    };
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('items').update({
        ...patch,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', itemId);
    } else {
      setItems(prev => prev.map(i => i.id === itemId ? {
        ...i,
        ...patch,
        activity_logs: appendLog(i.activity_logs, entry)
      } : i));
    }
  };

  const saveRepairHandover = async (ticket: RepairTicket, patch: Partial<RepairTicket>, entry: ActivityLog) => {
    const changes = { ...patch, updated_at: new Date().toISOString(), activity_logs: appendLog(ticket.activity_logs, entry) };
    let saved: RepairTicket = { ...ticket, ...changes };
    if (usesSupabaseAuth) {
      if (!isSupabaseLive || !supabaseClient) throw new Error('Repair ticket database unavailable');
      let query = supabaseClient.from('repair_tickets').update(changes).eq('id', ticket.id);
      query = ticket.updated_at ? query.eq('updated_at', ticket.updated_at) : query.is('updated_at', null);
      const { data, error } = await query.select().maybeSingle<RepairTicket>();
      if (error || !data) throw error ?? new Error('Repair ticket changed');
      saved = data;
    }
    setRepairTickets(prev => prev.map(current => current.id === ticket.id ? saved : current));
  };

  const scheduleRepairDispatch = async (
    ticketId: string,
    payload: {
      scheduled_date: string;
      scheduled_time_slot: string;
      dispatch_route_zone: string;
      assigned_techs: string[];
      route_code?: RouteCode;
      due_date?: string | null;
      note?: string;
    }
  ) => {
    const techsArr = payload.assigned_techs || [];
    const primaryTech = techsArr[0] || '';
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const target = repairTickets.find(t => t.id === ticketId);
    if (!target || !techsArr.length || !payload.scheduled_date || target.scheduled_date ||
      target.delivered_at || target.status === 'returned_closed' || target.repair_status === 'completed' ||
      (target.repair_status !== 'ready_pickup' && target.status !== 'awaiting_dispatch' && !isRepairReturnDispatched(target))) {
      throw new Error('Repair ticket is no longer available for scheduling');
    }
    const entry = makeLog(
      `ลงตารางวิ่งงานส่งคืนเครื่องซ่อม (${payload.scheduled_date})`,
      actor?.name || 'หน้าร้าน',
      actor?.role || 'frontdesk',
      `สาย/โซน: ${payload.dispatch_route_zone} | ช่วง: ${payload.scheduled_time_slot} | ช่าง: ${techsArr.join(', ') || '-'}`
    );
    const patch: Partial<RepairTicket> = {
      status: 'dispatched_onsite',
      is_repair_return: true,
      scheduled_date: payload.scheduled_date,
      scheduled_time_slot: payload.scheduled_time_slot,
      dispatch_route_zone: payload.dispatch_route_zone,
      assigned_techs: techsArr,
      assigned_onsite_tech: primaryTech,
      job_category: 'repair_return',
      assigned_at: now
    };
    if (payload.route_code) patch.route_code = payload.route_code;
    if (payload.due_date !== undefined) patch.due_date = payload.due_date;
    await saveRepairHandover(target, patch, entry);
  };

  const unscheduleRepairDispatch = async (ticketId: string) => {
    const actor = currentUserRef.current;
    const target = repairTickets.find(t => t.id === ticketId);
    const entry = makeLog('ถอดใบซ่อมออกจากตารางวิ่งงาน', actor?.name || 'หน้าร้าน', actor?.role || 'frontdesk', 'ย้ายกลับคิวรอจัดตาราง');
    const patch: Partial<RepairTicket> = {
      status: 'awaiting_dispatch',
      scheduled_date: null,
      scheduled_time_slot: null,
      dispatch_route_zone: null,
      assigned_techs: [],
      assigned_onsite_tech: null
    };
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').update({
        ...patch,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        ...patch,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // ช่าง Onsite กดรับงานก่อนเริ่มทำ (บันทึกชื่อช่างผู้รับงาน + เวลา แยกจากช่างเตรียม)
  const acceptOnsiteJob = async (itemId: string, techName: string) => {
    const target = items.find(i => i.id === itemId);
    if (!target || target.status !== 'assigned_onsite' || awaitsOnsiteFollowup(target.activity_logs)) return false;
    const acceptedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog('ช่าง Onsite กดรับงาน', actor?.name || techName || 'ระบบ', actor?.role, `ช่างผู้รับงาน: ${techName}`);
    const patch = {
      onsite_accepted_by: techName,
      onsite_accepted_at: acceptedAt,
      updated_at: acceptedAt,
      activity_logs: appendLog(target.activity_logs, entry)
    };
    let saved: Item = { ...target, ...patch };
    if (isSupabaseLive && supabaseClient) {
      let query = supabaseClient.from('items').update(patch).eq('id', itemId);
      query = target.updated_at ? query.eq('updated_at', target.updated_at) : query.is('updated_at', null);
      const { data, error } = await query.select().maybeSingle<Item>();
      if (error || !data) return false;
      saved = data;
    }
    setItems(prev => prev.map(i => i.id === itemId ? saved : i));
    return true;
  };

  // หน้าร้านยืนยันลูกค้ารับสินค้าเองหน้าร้าน -> ปิดงานเป็น delivered + ปิดบิลถ้าครบทุกชิ้น
  // (หน้าร้านไม่มีสิทธิ์แปะวอย — คงข้อมูลวอยประกันจากช่างเตรียมเท่านั้น)
  const confirmCustomerPickup = async (itemId: string, _voidDate?: string) => {
    const targetItem = items.find(i => i.id === itemId);
    if (!targetItem) return;
    const orderId = targetItem.order_id;
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const entry = makeLog(
      'ลูกค้ารับสินค้าเองหน้าร้าน (ปิดงาน)',
      actor?.name || 'หน้าร้าน',
      actor?.role,
      targetItem.void_date ? `วอยประกัน (จากช่างเตรียม): ${targetItem.void_date}` : 'ลูกค้ารับสินค้าหน้าร้าน'
    );

    const updatedItems = items.map(i =>
      i.id === itemId
        ? {
            ...i,
            status: 'delivered' as const,
            dispatched_at: i.dispatched_at || now,
            delivered_at: now,
            activity_logs: appendLog(i.activity_logs, entry),
          }
        : i
    );

    const relatedOrderItems = updatedItems.filter(i => i.order_id === orderId);
    const allDelivered = relatedOrderItems.length > 0 && relatedOrderItems.every(i => i.status === 'delivered');
    const orderEntry = makeLog('ลูกค้ารับสินค้าครบแล้ว (ปิดบิล)', actor?.name || 'หน้าร้าน', actor?.role, 'รับสินค้าเองหน้าร้านครบทุกชิ้น');

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('items').update({
        status: 'delivered',
        dispatched_at: targetItem.dispatched_at || now,
        delivered_at: now,
        activity_logs: appendLog(targetItem.activity_logs, entry),
      }).eq('id', itemId);

      if (orderId && allDelivered) {
        const targetOrder = orders.find(o => o.id === orderId);
        await supabaseClient.from('orders').update({
          order_status: 'fulfilled',
          fulfilled_at: now,
          activity_logs: appendLog(targetOrder?.activity_logs, orderEntry),
        }).eq('id', orderId);
      }
    }
    setItems(updatedItems);
    if (orderId && allDelivered) {
      setOrders(prev => prev.map(o => o.id === orderId ? {
        ...o,
        order_status: 'fulfilled',
        fulfilled_at: now,
        activity_logs: appendLog(o.activity_logs, orderEntry),
      } : o));
    }
  };

  // อัปเดตสายรถของออเดอร์ (กรณีหน้าร้านปรับสายรถตอนจ่ายงาน)
  const updateOrderRoute = async (orderId: string, routeCode: RouteCode) => {
    const targetOrder = orders.find(o => o.id === orderId);
    if (!targetOrder || targetOrder.route_code === routeCode) return;
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({ route_code: routeCode }).eq('id', orderId);
    }
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, route_code: routeCode } : o));
  };

  const updateOrderMap: AppContextType['updateOrderMap'] = async (order, changes) => {
    if (usesSupabaseAuth) {
      if (!isSupabaseLive || !supabaseClient) return false;
      const query = supabaseClient.from('orders').update(changes).eq('id', order.id);
      if (order.updated_at) query.eq('updated_at', order.updated_at);
      const { data, error } = await query.select().maybeSingle();
      if (error || !data) return false;
      setOrders(prev => prev.map(row => row.id === order.id ? data as Order : row));
      return true;
    }
    setOrders(prev => prev.map(row => row.id === order.id ? { ...row, ...changes } : row));
    return true;
  };

  const assignRepairTicketOnsite = async (ticketId: string, techs: string[], jobCategory?: JobCategory) => {
    const techsArr = Array.isArray(techs) ? techs : [techs];
    const primaryTech = techsArr[0] || '';
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const entry = makeLog('จัดสายรถ & มอบหมายช่าง', actor?.name || 'ระบบ', actor?.role, `ทีมช่าง: ${techsArr.join(', ') || '-'}`);
    if (isSupabaseLive && supabaseClient) {
      const target = repairTickets.find(t => t.id === ticketId);
      await supabaseClient.from('repair_tickets').update({
        assigned_techs: techsArr,
        job_category: jobCategory || 'repair_pickup',
        assigned_onsite_tech: primaryTech,
        assigned_at: now,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        assigned_techs: techsArr,
        job_category: jobCategory || 'repair_pickup',
        assigned_onsite_tech: primaryTech,
        assigned_at: now,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // 3. ช่าง Onsite ส่งมอบสินค้าถึงมือลูกค้า
  const confirmOnsiteDelivery = async (entries: { id: string; note?: string }[], photoUrls: string[], signatureUrl?: string) => {
    const notes = new Map(entries.map(entry => [entry.id, entry.note]));
    const targets = items.filter(item => notes.has(item.id));
    if (targets.length !== notes.size || targets.some(item =>
      item.status !== 'assigned_onsite' || awaitsOnsiteFollowup(item.activity_logs))) {
      throw new Error('Onsite work is no longer available for completion');
    }
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const deliveryPhotos = photoUrls.slice(0, 3);
    const updates = new Map(targets.filter(item => item.status === 'assigned_onsite').map(item => {
      const note = notes.get(item.id);
      const action = item.delivery_mode === 'drop_off' ? 'ส่งมอบสินค้าเสร็จสิ้น' : 'ส่งมอบติดตั้งเสร็จสิ้น';
      const detail = [note, `รูปหลักฐานการส่งมอบ ${deliveryPhotos.length} รูป`].filter(Boolean).join(' | ');
      return [item.id, {
        status: 'delivered' as const,
        delivered_at: now,
        notes: note ? [item.notes, note].filter(Boolean).join(' | ') : item.notes,
        photo_urls: Array.from(new Set([...deliveryPhotos, ...(signatureUrl ? [signatureUrl] : []), ...(item.photo_urls || [])])),
        activity_logs: appendLog(item.activity_logs, makeLog(action, actor?.name || 'ระบบ', actor?.role, detail))
      }] as const;
    }));
    const applyUpdates = (source: Item[]) => source.map(item => ({ ...item, ...updates.get(item.id) }));
    const orderId = targets[0]?.order_id;
    const orderEntry = makeLog('ส่งมอบสินค้าครบทั้งออเดอร์', actor?.name || 'ระบบ', actor?.role);

    if (isSupabaseLive && supabaseClient) {
      const client = supabaseClient;
      const results = await Promise.all(targets.map(item => {
        let query = client.from('items').update(updates.get(item.id)!).eq('id', item.id);
        query = item.updated_at ? query.eq('updated_at', item.updated_at) : query.is('updated_at', null);
        return query.select().maybeSingle<Item>();
      }));
      const saved = new Map(results.flatMap(result => result.data ? [[result.data.id, result.data] as const] : []));
      setItems(prev => prev.map(item => saved.get(item.id) ?? item));
      if (results.some(result => result.error || !result.data)) throw new Error('Onsite work changed before completion');

      if (orderId) {
        const { data, error } = await client.from('items').select('status').eq('order_id', orderId);
        if (error) throw error;
        if (data?.length && data.every(item => item.status === 'delivered')) {
          const targetOrder = orders.find(order => order.id === orderId);
          const { error: orderError } = await client.from('orders').update({
            order_status: 'fulfilled',
            fulfilled_at: now,
            activity_logs: appendLog(targetOrder?.activity_logs, orderEntry)
          }).eq('id', orderId).neq('order_status', 'fulfilled');
          if (orderError) throw orderError;
        }
      }
    } else {
      const relatedItems = applyUpdates(items).filter(item => item.order_id === orderId);
      if (orderId && relatedItems.length && relatedItems.every(item => item.status === 'delivered')) {
        setOrders(prev => prev.map(order => order.id === orderId ? {
          ...order,
          order_status: 'fulfilled',
          fulfilled_at: now,
          activity_logs: appendLog(order.activity_logs, orderEntry)
        } : order));
      }
    }
    if (!isSupabaseLive) setItems(applyUpdates);
  };

  // ---------------------------------------------------------------------------
  // Onsite -> In-House Repair handoff
  // สร้างใบรับซ่อมใหม่ + ปิดงาน Onsite ต้นทางทันที (ย้ายเข้า CompletedLogsView)
  // ---------------------------------------------------------------------------
  const completeOnsiteJobHandoff = async (
    payload: OnsiteHandoffPayload
  ): Promise<{ ticketNo: string; ticket: RepairTicket }> => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const techName = actor?.name || 'ช่าง Onsite';
    const generatedTicketNo = generateUniqueTicketNo(repairTickets);
    const routeCode = payload.district ? getRouteByDistrict(payload.district) : ('route_5' as RouteCode);
    const finalSn = payload.walkin_sn?.trim() || `SN-ONSITE-${Math.floor(1000 + Math.random() * 9000)}`;
    const accessories = payload.accessories || [];
    const accessoriesOther = payload.accessories_other?.trim() || '';

    const receivedChannel: ReceivedChannel =
      payload.received_channel || (payload.origin ? 'onsite_pickup' : 'onsite_service_sheet');

    const logAction =
      receivedChannel === 'onsite_service_sheet'
        ? `ออกใบ Service Sheet รับฝาก/งานเพิ่มหน้างาน โดย ${techName}`
        : `รับเครื่องซ่อมจากหน้างาน โดย ${techName}`;

    const intakeLog = makeLog(
      logAction,
      techName,
      actor?.role,
      `ใบงาน: ${generatedTicketNo} | ลูกค้า: ${payload.customer_name}`
    );

    const newTicket: RepairTicket = {
      id: newUuid(),
      item_id: null,
      ticket_no: generatedTicketNo,
      walkin_sn: finalSn,
      customer_name: payload.customer_name.trim(),
      customer_phone: payload.customer_phone?.trim() || null,
      // ใบรับซ่อมที่สร้างจากการส่งต่อ/ออก Service Sheet ถือเป็นงานส่งเข้าห้องช่างหน้าร้าน (in_house_repair)
      // ไม่ใช่คิว Onsite — จึงไม่ใช้ intake_channel = 'onsite_pickup' เพื่อไม่ให้การ์ดค้างในคิวช่าง Onsite
      intake_channel: 'front_desk_walkin',
      received_by: techName,
      received_channel: receivedChannel,
      device_model: payload.device_model?.trim() || null,
      accessories,
      accessories_other: accessoriesOther || null,
      picked_up_by: techName,
      fault_symptom: payload.fault_symptom.trim(),
      repair_detail:
        receivedChannel === 'onsite_service_sheet'
          ? `งาน Service Sheet เพิ่มเติมหน้างาน บันทึกโดย ${techName}`
          : `รับเครื่องจากหน้างานโดย ${techName} ส่งเข้าห้องช่างซ่อม`,
      parts_used: null,
      repair_outcome: null,
      district: payload.district,
      route_code: routeCode,
      delivery_location: payload.delivery_location?.trim() || '',
      province_custom: routeCode === 'route_6' ? payload.province_custom : undefined,
      job_category: 'repair_pickup',
      assigned_techs: [],
      assigned_onsite_tech: null,
      status: 'open',
      received_at: now,
      finished_at: null,
      created_at: now,
      started_at: now,
      activity_logs: [intakeLog],
      service_type: 'in_house_repair',
      included_accessories:
        [...accessories, accessoriesOther].filter(Boolean).join(', ') || null,
      repair_status: 'pending_check',
      photo_urls: payload.photo_urls && payload.photo_urls.length > 0 ? payload.photo_urls.slice(0, 3) : null
    };

    // 1) สร้างใบรับซ่อมใหม่ (REP-...) เข้าคิวช่างหน้าร้าน
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').insert([newTicket]);
    } else {
      setRepairTickets(prev => [newTicket, ...prev]);
    }

    // 2) ปิดงาน Onsite ต้นทางทันที + บันทึก activity log
    //    ใช้ functional setState (prev) เพื่ออ่านข้อมูลล่าสุดเสมอ — ไม่ใช้ closure ที่อาจ stale
    const origin = payload.origin;
    if (origin) {
      const closeAction = `รับเครื่องกลับซ่อมและส่งต่อให้ช่างหน้าร้าน (ปิดงาน Onsite) โดย ${techName}`;
      const closeNote = `ส่งต่อเป็นใบรับซ่อม ${generatedTicketNo}`;
      const closeEntry = makeLog(closeAction, techName, actor?.role, closeNote);

      if (origin.kind === 'item') {
        if (isSupabaseLive && supabaseClient) {
          const { data: freshItem } = await supabaseClient
            .from('items').select('activity_logs').eq('id', origin.id).single();
          await supabaseClient.from('items').update({
            status: 'delivered',
            delivered_at: now,
            activity_logs: appendLog(freshItem?.activity_logs, closeEntry)
          }).eq('id', origin.id);
        } else {
          setItems(prev => prev.map(i => i.id === origin.id ? {
            ...i,
            status: 'delivered' as const,
            delivered_at: now,
            activity_logs: appendLog(i.activity_logs, closeEntry)
          } : i));
        }
      } else {
        if (isSupabaseLive && supabaseClient) {
          const { data: freshTicket } = await supabaseClient
            .from('repair_tickets').select('activity_logs').eq('id', origin.id).single();
          await supabaseClient.from('repair_tickets').update({
            status: 'returned_closed',
            repair_status: 'completed',
            delivered_at: now,
            activity_logs: appendLog(freshTicket?.activity_logs, closeEntry)
          }).eq('id', origin.id);
        } else {
          setRepairTickets(prev => prev.map(t => t.id === origin.id ? {
            ...t,
            status: 'returned_closed' as const,
            repair_status: 'completed' as const,
            delivered_at: now,
            activity_logs: appendLog(t.activity_logs, closeEntry)
          } : t));
        }
      }
    }

    return { ticketNo: generatedTicketNo, ticket: newTicket };
  };

  const createRepairTicket = async (ticketData: Omit<RepairTicket, 'id' | 'ticket_no' | 'created_at' | 'received_at' | 'status'>) => {
    const routeCode = ticketData.district ? getRouteByDistrict(ticketData.district) : ('route_5' as RouteCode);
    const generatedTicketNo = generateUniqueTicketNo(repairTickets);

    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    // ระบุช่องทางผู้รับเครื่อง: ช่าง Onsite รับกลับมาจากหน้างาน หรือ รับที่หน้าร้าน
    const receivedChannel: ReceivedChannel =
      ticketData.received_channel ||
      (ticketData.intake_channel === 'onsite_pickup' ? 'onsite_pickup' : 'front_desk');
    const receivedByName = ticketData.received_by || actor?.name || 'ระบบ';
    const intakeAction =
      receivedChannel === 'onsite_service_sheet'
        ? 'ออกใบ Service Sheet และส่งเข้าคิวห้องช่าง'
        : receivedChannel === 'onsite_pickup'
        ? `รับเครื่องซ่อมจากหน้างาน โดย ${receivedByName}`
        : 'เริ่มปฏิบัติงาน / รับเครื่องซ่อม';
    const intakeLog = makeLog(
      intakeAction,
      receivedByName,
      actor?.role,
      `ใบงาน: ${generatedTicketNo} | ลูกค้า: ${ticketData.customer_name}`
    );
    const newTicket: RepairTicket = {
      ...ticketData,
      id: newUuid(),
      ticket_no: generatedTicketNo,
      route_code: routeCode,
      status: 'open',
      received_at: now,
      finished_at: null,
      created_at: now,
      activity_logs: [intakeLog],
      received_by: receivedByName,
      received_channel: receivedChannel,
      started_at: now,
      // --- In-House Repair / RMA defaults ---
      service_type: ticketData.service_type || 'in_house_repair',
      included_accessories:
        ticketData.included_accessories ??
        [...(ticketData.accessories || []), ticketData.accessories_other || ''].filter(Boolean).join(', '),
      repair_status: ticketData.repair_status || 'pending_check'
    };

    if (isSupabaseLive && supabaseClient) {
      const { error } = await supabaseClient.from('repair_tickets').insert([newTicket]);
      if (receivedChannel === 'onsite_service_sheet') {
        if (error) throw error;
        setRepairTickets(prev => [newTicket, ...prev.filter(ticket => ticket.id !== newTicket.id)]);
      }
    } else {
      setRepairTickets(prev => [newTicket, ...prev]);
    }
    return newTicket;
  };

  // ---------------------------------------------------------------------------
  // Front-Desk -> Onsite Service / Pickup Call
  // รับแจ้งเหตุทางโทรศัพท์/หน้าร้าน แล้วสร้างใบงาน Onsite + มอบหมายช่างทันที
  // ---------------------------------------------------------------------------
  const createOnsiteServiceCall = async (payload: {
    customer_name: string;
    customer_phone?: string;
    district: string;
    delivery_location?: string;
    device_model?: string;
    walkin_sn?: string;
    fault_symptom: string;
    job_category?: JobCategory;
    assigned_techs: string[];
    accessories?: string[];
    accessories_other?: string;
  }): Promise<RepairTicket> => {
    const routeCode = payload.district ? getRouteByDistrict(payload.district) : ('route_5' as RouteCode);
    const generatedTicketNo = generateUniqueTicketNo(repairTickets);

    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const techsArr = Array.isArray(payload.assigned_techs) ? payload.assigned_techs : [];
    const primaryTech = techsArr[0] || '';
    const jobCategory: JobCategory = payload.job_category || 'repair_pickup';
    const receivedByName = actor?.name || 'ระบบ';

    const intakeLog = makeLog(
      'รับแจ้งเหตุ / นัดช่างออกหน้างาน',
      receivedByName,
      actor?.role,
      `ใบงาน: ${generatedTicketNo} | ลูกค้า: ${payload.customer_name} | ทีมช่าง: ${techsArr.join(', ') || '-'}`
    );
    const assignLog = makeLog(
      'จัดสายรถ & มอบหมายช่าง',
      receivedByName,
      actor?.role,
      `ทีมช่าง: ${techsArr.join(', ') || '-'}`
    );

    const newTicket: RepairTicket = {
      id: newUuid(),
      item_id: null,
      ticket_no: generatedTicketNo,
      walkin_sn: payload.walkin_sn || '',
      customer_name: payload.customer_name,
      customer_phone: payload.customer_phone || null,
      intake_channel: 'onsite_pickup',
      device_model: payload.device_model || null,
      accessories: payload.accessories || [],
      accessories_other: payload.accessories_other || null,
      fault_symptom: payload.fault_symptom,
      repair_detail: null,
      parts_used: null,
      repair_outcome: null,
      district: payload.district,
      route_code: routeCode,
      delivery_location: payload.delivery_location || '',
      job_category: jobCategory,
      assigned_techs: techsArr,
      assigned_onsite_tech: primaryTech,
      status: 'open',
      received_at: now,
      finished_at: null,
      created_at: now,
      activity_logs: [intakeLog, assignLog],
      received_by: receivedByName,
      received_channel: 'onsite_pickup',
      started_at: now,
      assigned_at: now,
      service_type: 'in_house_repair',
      included_accessories:
        [...(payload.accessories || []), payload.accessories_other || ''].filter(Boolean).join(', '),
      repair_status: 'pending_check'
    };

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').insert([newTicket]);
    } else {
      setRepairTickets(prev => [newTicket, ...prev]);
    }
    return newTicket;
  };

  const completeRepairTicket = async (
    ticketId: string,
    status: RepairStatus,
    outcome: string,
    detail: string,
    parts: string
  ) => {
    const finishedAt = new Date().toISOString();
    const actor = currentUserRef.current;
    const entry = makeLog('ปิดงานซ่อม', actor?.name || 'ระบบ', actor?.role, `ผล: ${outcome}${parts ? ` | อะไหล่: ${parts}` : ''}`);
    // ซ่อมเสร็จ / ส่งเคลม -> พร้อมส่งมอบ (รอลูกค้ารับ)
    const nextLifecycle: RepairLifecycleStatus =
      status === 'returned_closed' ? 'completed' : 'ready_pickup';
    if (isSupabaseLive && supabaseClient) {
      const target = repairTickets.find(t => t.id === ticketId);
      await supabaseClient.from('repair_tickets').update({
        status,
        repair_outcome: outcome,
        repair_detail: detail,
        parts_used: parts,
        finished_at: finishedAt,
        repair_status: nextLifecycle,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        status,
        repair_outcome: outcome,
        repair_detail: detail,
        parts_used: parts,
        finished_at: finishedAt,
        repair_status: nextLifecycle,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  const closeRepairTicket = async (ticketId: string) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const entry = makeLog('ส่งมอบติดตั้งเสร็จสิ้น / ปิดงานซ่อม', actor?.name || 'ระบบ', actor?.role, 'ส่งมอบคืนลูกค้าเรียบร้อย');
    if (isSupabaseLive && supabaseClient) {
      const target = repairTickets.find(t => t.id === ticketId);
      await supabaseClient.from('repair_tickets').update({
        status: 'returned_closed',
        repair_status: 'completed',
        delivered_at: now,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        status: 'returned_closed',
        repair_status: 'completed',
        delivered_at: now,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // ---------------------------------------------------------------------------
  // Repair Return / Handover (ready_pickup -> completed)
  // 1) ส่งเข้าคิวจัดสายรถ  2) ลูกค้ารับเองหน้าร้าน  3) มอบหมายช่าง Onsite ไปส่งคืน  4) ช่าง Onsite ส่งมอบเสร็จ
  // ---------------------------------------------------------------------------
  const queueRepairTicketForDispatch = async (ticketId: string) => {
    const target = repairTickets.find(t => t.id === ticketId);
    if (!target || target.delivered_at || target.status === 'returned_closed' || target.repair_status === 'completed' ||
      isRepairReturnDispatched(target) || target.scheduled_date ||
      (target.status !== 'awaiting_dispatch' && target.repair_status !== 'ready_pickup')) {
      throw new Error('Repair ticket is no longer available for handover');
    }
    if (target.status === 'awaiting_dispatch') return;
    const actor = currentUserRef.current;
    const actorName = actor?.name || 'หน้าร้าน';
    const entry = makeLog(
      `ส่งเข้าคิวจัดสายรถเพื่อมอบหมายช่าง Onsite ส่งคืนลูกค้า โดย ${actorName}`,
      actorName,
      actor?.role,
      'ย้ายเข้าคิวจัดสายรถ & มอบหมายช่าง Onsite'
    );
    const patch: Partial<RepairTicket> = {
      status: 'awaiting_dispatch',
      is_repair_return: true
    };
    await saveRepairHandover(target, patch, entry);
  };

  const updateOrderDeliveryDate = async (orderId: string, deliveryDate: string) => {
    const clean = deliveryDate.trim() || undefined;
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('orders').update({ delivery_date: clean || null }).eq('id', orderId);
    } else {
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, delivery_date: clean } : o));
    }
  };

  const updateRepairTicketDueDate = async (ticketId: string, dueDate: string) => {
    const clean = dueDate.trim() || null;
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').update({ due_date: clean }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? { ...t, due_date: clean } : t));
    }
  };

  const selfPickupRepairTicket = async (ticketId: string, note?: string) => {
    const target = repairTickets.find(t => t.id === ticketId);
    if (!target || target.repair_status !== 'ready_pickup' || isRepairReturnDispatched(target) ||
      target.scheduled_date || target.delivered_at || target.status === 'returned_closed') {
      throw new Error('Repair ticket is no longer available for pickup');
    }
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const entry = makeLog(
      'ลูกค้ารับเครื่องซ่อมเองที่หน้าร้าน / ปิดงาน',
      actor?.name || 'ระบบ',
      actor?.role,
      note || 'ส่งมอบคืนลูกค้าเรียบร้อย (รับเองหน้าร้าน)'
    );
    await saveRepairHandover(target, {
      status: 'returned_closed',
      repair_status: 'completed',
      returned_by: 'รับเองหน้าร้าน',
      delivered_at: now
    }, entry);
  };

  const dispatchRepairReturnOnsite = async (ticketId: string, techs: string[], routeCode?: RouteCode, dueDate?: string) =>
    scheduleRepairDispatch(ticketId, {
      scheduled_date: dueDate || getLocalDateStr(),
      scheduled_time_slot: 'ทั้งวัน',
      dispatch_route_zone: ROUTE_DEFINITIONS[routeCode ?? 'route_5'].name,
      assigned_techs: techs,
      route_code: routeCode,
      due_date: dueDate || null
    });

  const completeRepairReturnOnsite = async (ticketId: string, note?: string, photoUrls?: string[]) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const techName = actor?.name || 'ช่าง Onsite';
    const target = repairTickets.find(t => t.id === ticketId);
    if (!target || target.status === 'returned_closed' || target.repair_status === 'completed' ||
      awaitsOnsiteFollowup(target.activity_logs)) throw new Error('Onsite work is no longer available for completion');
    const cleanPhotos = photoUrls && photoUrls.length > 0
      ? Array.from(new Set([...(target?.photo_urls || []), ...photoUrls.slice(0, 3)]))
      : (target?.photo_urls || null);
    const logNoteParts = [
      note || 'ช่าง Onsite ส่งคืนเครื่องซ่อมให้ลูกค้าเรียบร้อย',
      photoUrls?.length ? `แนบรูปหลักฐานส่งคืน ${Math.min(photoUrls.length, 3)} รูป` : null
    ].filter(Boolean);
    const entry = makeLog(
      `ส่งมอบเครื่องซ่อมคืนลูกค้าเสร็จสิ้น โดย ${techName}`,
      techName,
      actor?.role,
      logNoteParts.join(' | ')
    );
    const patch: Partial<RepairTicket> = {
      status: 'returned_closed',
      repair_status: 'completed',
      returned_by: techName,
      delivered_at: now,
      photo_urls: cleanPhotos,
      updated_at: now,
      activity_logs: appendLog(target.activity_logs, entry)
    };
    let saved: RepairTicket = { ...target, ...patch };
    if (isSupabaseLive && supabaseClient) {
      let query = supabaseClient.from('repair_tickets').update(patch).eq('id', ticketId);
      query = target.updated_at ? query.eq('updated_at', target.updated_at) : query.is('updated_at', null);
      const { data, error } = await query.select().maybeSingle<RepairTicket>();
      if (error || !data) throw new Error('Onsite work changed before completion');
      saved = data;
    }
    setRepairTickets(prev => prev.map(t => t.id === ticketId ? saved : t));
  };

  // อัปเดตสถานะวงจรชีวิตงานซ่อม/RMA (พร้อมบันทึก activity log อัตโนมัติ)
  const updateRepairLifecycle = async (
    ticketId: string,
    repairStatus: RepairLifecycleStatus,
    note?: string
  ) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const label = REPAIR_LIFECYCLE_META[repairStatus]?.label || repairStatus;
    const target = repairTickets.find(t => t.id === ticketId);

    // เมื่อช่างเริ่มลงมือซ่อม (repairing) และยังไม่มีช่างผู้ซ่อม -> มอบหมายให้ผู้ใช้ปัจจุบันเป็นช่างผู้ซ่อม
    const assignRepairedBy =
      (repairStatus === 'repairing' || repairStatus === 'waiting_parts') && !target?.repaired_by
        ? (actor?.name || null)
        : undefined;

    // ready_pickup = จบงานฝั่งช่าง ส่งเครื่องคืนห้องหน้าร้าน -> log ข้อความ handoff ที่ชัดเจน
    const techName = target?.repaired_by || actor?.name || 'ระบบ';
    const entry =
      repairStatus === 'ready_pickup'
        ? makeLog(
          `ซ่อม/เคลมเสร็จ ส่งเครื่องคืนห้องหน้าร้าน (จบงานฝั่งช่าง) โดย ${techName}`,
          actor?.name || 'ระบบ',
          actor?.role,
          note
        )
        : makeLog(`อัปเดตสถานะ: ${label}`, actor?.name || 'ระบบ', actor?.role, note);

    // สถานะซ่อมเสร็จ/ส่งมอบ -> sync กับ legacy status ให้หน้าร้าน/Onsite เห็นตรงกัน
    const legacyPatch: Partial<RepairTicket> = {};
    if (assignRepairedBy) legacyPatch.repaired_by = assignRepairedBy;
    if (repairStatus === 'ready_pickup') {
      legacyPatch.status = 'repaired';
      legacyPatch.finished_at = now;
    } else if (repairStatus === 'completed') {
      legacyPatch.status = 'returned_closed';
      legacyPatch.delivered_at = now;
    } else if (repairStatus === 'repairing' || repairStatus === 'waiting_parts') {
      legacyPatch.status = 'in_progress';
    } else if (repairStatus === 'pending_check') {
      legacyPatch.status = 'open';
    }

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').update({
        repair_status: repairStatus,
        ...legacyPatch,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        repair_status: repairStatus,
        ...legacyPatch,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // อัปเดตข้อมูล RMA (Supplier / Tracking / วันที่ / S/N ใหม่) + activity log อัตโนมัติ
  const updateRmaTracking = async (
    ticketId: string,
    patch: {
      service_type?: ServiceType;
      included_accessories?: string | null;
      rma_supplier?: string | null;
      rma_tracking_no?: string | null;
      rma_sent_date?: string | null;
      rma_returned_date?: string | null;
      replacement_sn?: string | null;
      repair_status?: RepairLifecycleStatus;
    },
    note?: string
  ) => {
    const actor = currentUserRef.current;
    const target = repairTickets.find(t => t.id === ticketId);

    // สร้างข้อความ log อธิบายสิ่งที่เปลี่ยน
    const changes: string[] = [];
    if (patch.service_type && patch.service_type !== target?.service_type) {
      changes.push(patch.service_type === 'rma_claim' ? 'เปลี่ยนเป็นส่งเคลมประกัน (RMA)' : 'เปลี่ยนเป็นซ่อมเองหน้าร้าน');
    }
    if (patch.rma_supplier !== undefined && patch.rma_supplier !== target?.rma_supplier) {
      changes.push(`Supplier: ${patch.rma_supplier || '-'}`);
    }
    if (patch.rma_tracking_no !== undefined && patch.rma_tracking_no !== target?.rma_tracking_no) {
      changes.push(`เลขใบส่งเคลม: ${patch.rma_tracking_no || '-'}`);
    }
    if (patch.rma_sent_date !== undefined && patch.rma_sent_date !== target?.rma_sent_date) {
      changes.push(`วันที่ส่งเคลม: ${patch.rma_sent_date ? new Date(patch.rma_sent_date).toLocaleDateString('th-TH') : '-'}`);
    }
    if (patch.rma_returned_date !== undefined && patch.rma_returned_date !== target?.rma_returned_date) {
      changes.push(`วันที่ได้ของคืน: ${patch.rma_returned_date ? new Date(patch.rma_returned_date).toLocaleDateString('th-TH') : '-'}`);
    }
    if (patch.replacement_sn !== undefined && patch.replacement_sn !== target?.replacement_sn) {
      changes.push(`S/N ใหม่: ${patch.replacement_sn || '-'}`);
    }
    if (patch.repair_status && patch.repair_status !== target?.repair_status) {
      changes.push(`สถานะ: ${REPAIR_LIFECYCLE_META[patch.repair_status]?.label || patch.repair_status}`);
    }

    const entry = makeLog(
      'อัปเดตข้อมูล RMA / การส่งเคลม',
      actor?.name || 'ระบบ',
      actor?.role,
      note || changes.join(' | ') || 'อัปเดตข้อมูล RMA'
    );

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').update({
        ...patch,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        ...patch,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // บันทึกข้อมูลงานซ่อมทั้งหมดในครั้งเดียว (สถานะ + RMA + รายละเอียด/อะไหล่/ค่าใช้จ่าย)
  // -> append activity log เพียง 1 รายการ และ sync legacy status ให้ CompletedLogsView
  const saveRepairTicket = async (
    ticketId: string,
    patch: {
      service_type?: ServiceType;
      included_accessories?: string | null;
      rma_supplier?: string | null;
      rma_tracking_no?: string | null;
      rma_sent_date?: string | null;
      rma_returned_date?: string | null;
      replacement_sn?: string | null;
      repair_status?: RepairLifecycleStatus;
      repair_detail?: string | null;
      parts_used?: string | null;
      repair_cost?: number | null;
      repair_quotation?: RepairTicket['repair_quotation'];
      repaired_by?: string | null;
    }
  ) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const target = repairTickets.find(t => t.id === ticketId);
    if (!target) return false;

    const isQuotationOnly = Boolean(patch.repair_quotation) && patch.repair_status === undefined;
    if (patch.repair_quotation &&
      ((patch.repair_status ?? target.repair_status) !== 'awaiting_quote' || target.status === 'returned_closed')) {
      return false;
    }

    // กำหนดช่างผู้ซ่อม: ใช้ค่าที่ส่งมา ถ้าไม่มีให้ใช้ผู้ใช้ปัจจุบัน (ช่างที่กดบันทึก)
    const repairedByName =
      patch.repaired_by !== undefined ? patch.repaired_by : (target?.repaired_by || actor?.name || null);

    // สรุปสิ่งที่เปลี่ยนแปลงเพื่อเขียน log เดียวให้อ่านง่าย
    const changes: string[] = [];
    if (patch.repaired_by !== undefined && patch.repaired_by !== target?.repaired_by) {
      changes.push(`ช่างผู้ซ่อม: ${patch.repaired_by || '-'}`);
    }
    if (patch.repair_status && patch.repair_status !== target?.repair_status) {
      changes.push(`สถานะ: ${REPAIR_LIFECYCLE_META[patch.repair_status]?.label || patch.repair_status}`);
    }
    if (patch.service_type && patch.service_type !== target?.service_type) {
      changes.push(patch.service_type === 'rma_claim' ? 'เปลี่ยนเป็นส่งเคลมประกัน (RMA)' : 'เปลี่ยนเป็นซ่อมเองหน้าร้าน');
    }
    if (patch.rma_supplier !== undefined && patch.rma_supplier !== target?.rma_supplier) {
      changes.push(`Supplier: ${patch.rma_supplier || '-'}`);
    }
    if (patch.rma_tracking_no !== undefined && patch.rma_tracking_no !== target?.rma_tracking_no) {
      changes.push(`เลขใบส่งเคลม: ${patch.rma_tracking_no || '-'}`);
    }
    if (patch.rma_sent_date !== undefined && patch.rma_sent_date !== target?.rma_sent_date) {
      changes.push(`วันที่ส่งเคลม: ${patch.rma_sent_date ? new Date(patch.rma_sent_date).toLocaleDateString('th-TH') : '-'}`);
    }
    if (patch.rma_returned_date !== undefined && patch.rma_returned_date !== target?.rma_returned_date) {
      changes.push(`วันที่ได้ของคืน: ${patch.rma_returned_date ? new Date(patch.rma_returned_date).toLocaleDateString('th-TH') : '-'}`);
    }
    if (patch.replacement_sn !== undefined && patch.replacement_sn !== target?.replacement_sn) {
      changes.push(`S/N ใหม่: ${patch.replacement_sn || '-'}`);
    }
    if (patch.repair_detail !== undefined && patch.repair_detail !== target?.repair_detail) {
      changes.push('อัปเดตรายละเอียดการซ่อม');
    }
    if (patch.parts_used !== undefined && patch.parts_used !== target?.parts_used) {
      changes.push(`อะไหล่: ${patch.parts_used || '-'}`);
    }
    if (patch.repair_cost !== undefined && patch.repair_cost !== target?.repair_cost) {
      changes.push(`ค่าใช้จ่าย: ${patch.repair_cost ?? 0} บาท`);
    }
    if (patch.repair_quotation) {
      changes.push(`บันทึกใบเสนอราคาซ่อม ${patch.repair_quotation.total} บาท`);
    }

    // ถ้ามีการรับช่วงซ่อม (ยังไม่มีช่างผู้ซ่อมเดิม หรือเปลี่ยนช่าง) ให้ log ชัดเจนว่า "รับช่วงซ่อม"
    const isTakeover = !isQuotationOnly &&
      (!target?.repaired_by || (patch.repaired_by !== undefined && patch.repaired_by !== target?.repaired_by));
    // ready_pickup = จบงานฝั่งช่าง ส่งเครื่องคืนห้องหน้าร้าน -> log ข้อความ handoff ที่ชัดเจน
    const isHandoffToFrontdesk =
      patch.repair_status === 'ready_pickup' && target?.repair_status !== 'ready_pickup';
    const entry = isHandoffToFrontdesk
      ? makeLog(
        `ซ่อม/เคลมเสร็จ ส่งเครื่องคืนห้องหน้าร้าน (จบงานฝั่งช่าง) โดย ${repairedByName || actor?.name || 'ระบบ'}`,
        actor?.name || 'ระบบ',
        actor?.role,
        changes.join(' | ') || undefined
      )
      : makeLog(
        isTakeover ? `รับช่วงซ่อม / อัปเดตงานซ่อม โดย ${repairedByName || actor?.name || 'ระบบ'}` : 'บันทึกข้อมูลงานซ่อม',
        actor?.name || 'ระบบ',
        actor?.role,
        changes.join(' | ') || 'บันทึกข้อมูลงานซ่อม'
      );

    // sync legacy status ให้หน้าร้าน / Onsite / CompletedLogsView เห็นตรงกัน
    const legacyPatch: Partial<RepairTicket> = {};
    const rs = patch.repair_status;
    if (rs === 'ready_pickup') {
      legacyPatch.status = 'repaired';
      legacyPatch.finished_at = now;
    } else if (rs === 'completed') {
      legacyPatch.status = 'returned_closed';
      legacyPatch.delivered_at = now;
      legacyPatch.finished_at = target?.finished_at || now;
    } else if (rs === 'repairing' || rs === 'waiting_parts' || rs === 'awaiting_quote') {
      legacyPatch.status = 'in_progress';
    } else if (rs === 'pending_check') {
      legacyPatch.status = 'open';
    }

    const fullPatch = {
      ...patch,
      ...legacyPatch,
      ...(!isQuotationOnly && { repaired_by: repairedByName }),
      updated_at: now,
    };

    if (isSupabaseLive && supabaseClient) {
      let query = supabaseClient.from('repair_tickets').update({
        ...fullPatch,
        activity_logs: appendLog(target.activity_logs, entry)
      }).eq('id', ticketId);
      if (patch.repair_quotation) {
        query = target.updated_at ? query.eq('updated_at', target.updated_at) : query.is('updated_at', null);
      }
      const { data, error } = await query.select().single();
      if (error || !data) return false;
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? data as RepairTicket : t));
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        ...fullPatch,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
    return true;
  };

  // แก้ไขข้อมูลใบรับซ่อมเบื้องต้น (ลูกค้า / อุปกรณ์ / S/N / อาการเสีย / อุปกรณ์ที่ติดมา)
  const updateRepairTicket = async (
    ticketId: string,
    patch: {
      customer_name?: string;
      customer_phone?: string | null;
      device_model?: string | null;
      walkin_sn?: string;
      fault_symptom?: string;
      included_accessories?: string | null;
      accessories?: string[];
      accessories_other?: string | null;
    }
  ) => {
    const actor = currentUserRef.current;
    const now = new Date().toISOString();
    const target = repairTickets.find(t => t.id === ticketId);

    const changes: string[] = [];
    if (patch.customer_name !== undefined && patch.customer_name !== target?.customer_name) {
      changes.push(`ลูกค้า: ${patch.customer_name}`);
    }
    if (patch.customer_phone !== undefined && patch.customer_phone !== target?.customer_phone) {
      changes.push(`โทร: ${patch.customer_phone || '-'}`);
    }
    if (patch.device_model !== undefined && patch.device_model !== target?.device_model) {
      changes.push(`อุปกรณ์: ${patch.device_model || '-'}`);
    }
    if (patch.walkin_sn !== undefined && patch.walkin_sn !== target?.walkin_sn) {
      changes.push(`S/N: ${patch.walkin_sn || '-'}`);
    }
    if (patch.fault_symptom !== undefined && patch.fault_symptom !== target?.fault_symptom) {
      changes.push('อัปเดตอาการเสีย');
    }
    if (patch.included_accessories !== undefined && patch.included_accessories !== target?.included_accessories) {
      changes.push('อัปเดตอุปกรณ์ที่ติดมา');
    }

    const entry = makeLog(
      'แก้ไขข้อมูลใบรับซ่อม',
      actor?.name || 'ระบบ',
      actor?.role,
      changes.join(' | ') || `แก้ไขข้อมูลใบรับซ่อม ${target?.ticket_no || ''}`.trim()
    );

    const fullPatch = { ...patch, updated_at: now };

    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').update({
        ...fullPatch,
        activity_logs: appendLog(target?.activity_logs, entry)
      }).eq('id', ticketId);
    } else {
      setRepairTickets(prev => prev.map(t => t.id === ticketId ? {
        ...t,
        ...fullPatch,
        activity_logs: appendLog(t.activity_logs, entry)
      } : t));
    }
  };

  // ลบใบรับซ่อมออกจากระบบ (state + localStorage / Supabase)
  const deleteRepairTicket = async (ticketId: string) => {
    if (isSupabaseLive && supabaseClient) {
      await supabaseClient.from('repair_tickets').delete().eq('id', ticketId);
    }
    setRepairTickets(prev => prev.filter(t => t.id !== ticketId));
  };

  const manageServiceSheet: AppContextType['manageServiceSheet'] = async (ticketId, action) => {
    const actor = currentUserRef.current;
    const ticket = repairTickets.find(row => row.id === ticketId && row.received_channel === 'onsite_service_sheet');
    if (!ticket || !actor || (actor.role !== 'admin' && ticket.received_by !== actor.name)) {
      throw new Error('ไม่พบ Service Sheet ที่คุณจัดการได้');
    }
    if (action.kind !== 'edit' && !ticket.service_sheet_withdrawn_at &&
        (ticket.status !== 'open' || (ticket.repair_status && ticket.repair_status !== 'pending_check') || ticket.repaired_by)) {
      throw new Error('ใบงานนี้ออกจากคิวรอตรวจแล้ว');
    }
    if (action.kind === 'withdraw' && ticket.service_sheet_withdrawn_at) return;

    const now = new Date().toISOString();
    const patch = {
      ...(action.kind === 'edit' ? action.fields : { service_sheet_withdrawn_at: now }),
      updated_at: now,
      activity_logs: appendLog(ticket.activity_logs, makeLog(
        action.kind === 'edit' ? 'แก้ไข Service Sheet' : 'ถอน Service Sheet จากคิวห้องช่าง',
        actor.name, actor.role
      ))
    };

    if (isSupabaseLive && supabaseClient) {
      const table = supabaseClient.from('repair_tickets');
      let query = (action.kind === 'delete' ? table.delete() : table.update(patch))
        .eq('id', ticketId).eq('received_channel', 'onsite_service_sheet');
      if (actor.role !== 'admin') query = query.eq('received_by', actor.name);
      if (action.kind !== 'edit') {
        query = ticket.service_sheet_withdrawn_at
          ? query.eq('service_sheet_withdrawn_at', ticket.service_sheet_withdrawn_at)
          : query.is('service_sheet_withdrawn_at', null).eq('status', 'open')
            .eq('repair_status', 'pending_check').is('repaired_by', null);
      }
      const { data, error } = await query.select('id').maybeSingle();
      if (error || !data) throw new Error('บันทึกการเปลี่ยนแปลงไม่ได้ กรุณาตรวจสอบสถานะใบงานแล้วลองอีกครั้ง');
    }

    setRepairTickets(prev => action.kind === 'delete'
      ? prev.filter(row => row.id !== ticketId)
      : prev.map(row => row.id === ticketId ? { ...row, ...patch } : row));
  };

  const clearRemoteState = () => {
    setAuthUser(null);
    setStaffProfile(null);
    setSupabaseClient(null);
    setIsSupabaseLive(false);
    setIsSyncing(false);
    setDatabaseError(null);
    setUsers([]);
    setOrders([]);
    setItems([]);
    setRepairTickets([]);
    setProducts([]);
    setStockPOs([]);
    setProjects([]);
    setContracts([]);
  };

  const updateSupabaseConfig = (url: string, key: string) => {
    if (!canConfigureSupabase(currentUser)) return;
    if (url === supabaseUrl && key === supabaseKey) {
      if (authUser) setAuthUser({ ...authUser });
      return;
    }
    if (authClient) void authClient.auth.signOut({ scope: 'local' });
    setCurrentUser(null);
    clearRemoteState();
    setAuthClient(null);
    localStorage.setItem('boss_sb_url', url);
    localStorage.setItem('boss_sb_key', key);
    setSupabaseUrl(url);
    setSupabaseKey(key);
  };

  const disconnectSupabase = () => {
    if (!usesSupabaseAuth || !canConfigureSupabase(currentUser)) return;
    updateSupabaseConfig('', '');
    setUsers(safeLoadJson('boss_users', INITIAL_USERS));
    setOrders(safeLoadJson('boss_orders', INITIAL_ORDERS));
    setItems(safeLoadJson('boss_items', INITIAL_ITEMS));
    setRepairTickets(safeLoadJson('boss_repair_tickets', INITIAL_REPAIR_TICKETS));
    setProducts(safeLoadJson('boss_products', INITIAL_PRODUCTS));
    setStockPOs(safeLoadJson('boss_stock_pos', INITIAL_STOCK_POS));
    setProjects(safeLoadJson('boss_projects', INITIAL_PROJECTS));
    setContracts(safeLoadJson('boss_contracts', INITIAL_CONTRACTS));
  };

  const resetAllDemoData = (options?: { preserveCatalog?: boolean }) => {
    if (isSupabaseLive || (supabaseUrl && supabaseKey)) return;
    const preserveCatalog = options?.preserveCatalog ?? false;
    localStorage.removeItem('boss_orders');
    localStorage.removeItem('boss_items');
    localStorage.removeItem('boss_repair_tickets');
    localStorage.removeItem('boss_users');
    if (!preserveCatalog) {
      localStorage.removeItem('boss_products');
    }
    localStorage.removeItem('boss_stock_pos');
    localStorage.removeItem('boss_projects');
    localStorage.removeItem('boss_contracts');
    setOrders(INITIAL_ORDERS);
    setItems(INITIAL_ITEMS);
    setRepairTickets(INITIAL_REPAIR_TICKETS);
    setUsers(INITIAL_USERS);
    if (!preserveCatalog) {
      setProducts(INITIAL_PRODUCTS);
    }
    setStockPOs(INITIAL_STOCK_POS);
    setProjects(INITIAL_PROJECTS);
    setContracts(INITIAL_CONTRACTS);
  };

  /**
   * ล้างข้อมูล Demo เชิงธุรกรรมทั้งหมด (บิลขาย, PO, คิวงานเตรียม/Onsite, งานซ่อม, โปรเจกต์ PRJ-..., ประวัติ Log)
   * โดยคง Product Catalog (`products`) และสต๊อกคลังสินค้า (`in_stock`, `raw_stock`) ไว้
   * พร้อมปลดล็อกการจองออเดอร์/แท็กงานเดิมให้พร้อมขายทันที
   */
  const clearDemoKeepStock = () => {
    if (!canConfigureSupabase(currentUser)) return;

    const cleanedStockItems: Item[] = items
      .filter((item) => {
        const isWarehouseStock = item.status === 'in_stock' || item.status === 'raw_stock';
        const qty = (item as Item & { qty?: number }).qty;
        const hasPositiveQty = typeof qty === 'number' ? qty > 0 : true;
        return isWarehouseStock && hasPositiveQty;
      })
      .map((item) => ({
        ...item,
        order_id: null,
        project_id: null,
        project_batch_no: null,
        project_item_id: null,
        stock_po_id: null,
        assigned_prep_tech: null,
        prep_accepted_at: null,
        assigned_techs: [],
        assigned_onsite_tech: null,
        void_date: null,
        warranty_void_date: null,
        warranty_expire_date: null,
        activity_logs: []
      }));

    localStorage.setItem('boss_orders', JSON.stringify([]));
    localStorage.setItem('boss_stock_pos', JSON.stringify([]));
    localStorage.setItem('boss_repair_tickets', JSON.stringify([]));
    localStorage.setItem('boss_projects', JSON.stringify([]));
    localStorage.setItem('boss_contracts', JSON.stringify([]));
    localStorage.setItem('boss_items', JSON.stringify(cleanedStockItems));

    setOrders([]);
    setStockPOs([]);
    setRepairTickets([]);
    setProjects([]);
    setContracts([]);
    setItems(cleanedStockItems);
  };

  // ==========================================================================
  // Project & Site Installation Module (PRJ-2026-XXX)
  // ==========================================================================
  const createProject = async (payload: {
    id?: string;
    site_name: string;
    customer_name: string;
    phone: string;
    location: string;
    district?: string;
    created_by: string;
    start_date: string;
    due_date: string;
    assigned_techs?: string[];
    items: {
      product_id?: string;
      model_name: string;
      item_type: ProjectItemType;
      unit?: Product['unit'];
      qty_required: number;
      unit_cost: number;
      unit_price: number;
      warranty_years?: number;
    }[];
  }): Promise<Project> => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const currentYear = new Date().getFullYear();
    const existingMax = projects.reduce((max, p) => {
      const m = p.id.match(/^PRJ-\d{4}-(\d+)$/);
      return m ? Math.max(max, parseInt(m[1], 10)) : max;
    }, 0);
    const firstSequence = Math.max(projects.length, existingMax) + 1;
    const formatProjectId = (sequence: number) => `PRJ-${currentYear}-${String(sequence).padStart(3, '0')}`;
    const requestedId = payload.id?.trim();
    const projectId = requestedId || formatProjectId(firstSequence);
    const routeCode = payload.district ? getRouteByDistrict(payload.district) : ('route_5' as RouteCode);
    const createdBy = payload.created_by || actor?.name || 'ฝ่ายขาย';

    const prjItems: ProjectItem[] = payload.items.map((it, idx) => ({
      id: `pitem-${Date.now()}-${idx}`,
      product_id: it.product_id,
      model_name: it.model_name,
      item_type: it.item_type,
      unit: it.unit || (it.item_type === 'consumable' ? 'รายการ' : 'เครื่อง'),
      qty_required: Math.max(1, it.qty_required || 1),
      qty_allocated: 0,
      qty_prepared: 0,
      unit_cost: Math.max(0, it.unit_cost || 0),
      unit_price: Math.max(0, it.unit_price || 0),
      warranty_years: it.warranty_years ?? (it.item_type === 'equipment' ? 1 : 0),
      is_addon: false,
      serial_numbers: []
    }));

    const initLog = makeLog(
      'เปิดโปรเจกต์รับเหมา / ติดตั้งใหม่',
      createdBy,
      actor?.role || 'sales',
      `${projectId} | ${payload.site_name} | ลูกค้า: ${payload.customer_name} (${prjItems.length} รายการ)`
    );

    const newProject: Project = {
      id: projectId,
      site_name: payload.site_name.trim(),
      customer_name: payload.customer_name.trim(),
      phone: payload.phone.trim(),
      location: payload.location.trim(),
      district: payload.district || 'เมืองสุราษฎร์ธานี',
      route_code: routeCode,
      created_by: createdBy,
      start_date: payload.start_date,
      due_date: payload.due_date,
      status: 'planning',
      assigned_techs: payload.assigned_techs || [],
      items: prjItems,
      batches: [],
      material_requests: [],
      daily_logs: [],
      site_visits: [],
      created_at: now,
      updated_at: now,
      activity_logs: [initLog]
    };

    if (usesSupabaseAuth) {
      if (!isSupabaseLive || !supabaseClient) {
        throw new Error('ยังเชื่อมต่อฐานข้อมูลไม่ได้ กรุณาลองอีกครั้ง');
      }
      for (let attempt = 0; ; attempt++) {
        const { error } = await supabaseClient.from('projects').insert(toProjectRow(newProject));
        if (!error) break;
        if (error.code !== '23505' || requestedId || attempt >= 4) {
          throw new Error('บันทึกโครงการไม่สำเร็จ กรุณาลองอีกครั้ง');
        }
        newProject.id = formatProjectId(firstSequence + attempt + 1);
        newProject.activity_logs = [{ ...initLog, note: initLog.note?.replace(projectId, newProject.id) }];
      }
    }
    setProjects(prev => [newProject, ...prev.filter(project => project.id !== newProject.id)]);
    return newProject;
  };

  const addProjectAddonItems = (
    projectId: string,
    payload: {
      added_by: string;
      items: {
        product_id?: string;
        model_name: string;
        item_type: ProjectItemType;
        unit?: Product['unit'];
        qty_required: number;
        unit_cost: number;
        unit_price: number;
        warranty_years?: number;
      }[];
      note?: string;
    }
  ) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const addedBy = payload.added_by.trim() || actor?.name || 'ฝ่ายขาย';
    const addonItems: ProjectItem[] = payload.items.map((it, idx) => ({
      id: `pitem-addon-${Date.now()}-${idx}`,
      product_id: it.product_id,
      model_name: it.model_name,
      item_type: it.item_type,
      unit: it.unit || (it.item_type === 'consumable' ? 'รายการ' : 'เครื่อง'),
      qty_required: Math.max(1, it.qty_required || 1),
      qty_allocated: 0,
      qty_prepared: 0,
      unit_cost: Math.max(0, it.unit_cost || 0),
      unit_price: Math.max(0, it.unit_price || 0),
      warranty_years: it.warranty_years ?? (it.item_type === 'equipment' ? 1 : 0),
      is_addon: true,
      added_by: addedBy,
      added_at: now,
      serial_numbers: []
    }));

    const totalAddonValue = addonItems.reduce((s, it) => s + it.unit_price * it.qty_required, 0);
    const summaryText = addonItems.map(it => `${it.model_name} x${it.qty_required}`).join(', ');
    const entry = makeLog(
      'แอดรายการเพิ่มเข้าโปรเจกต์ (Add-on)',
      addedBy,
      actor?.role || 'sales',
      `แอดเพิ่มโดย ${addedBy}: ${summaryText} (฿${totalAddonValue.toLocaleString('th-TH')})${payload.note ? ` | ${payload.note}` : ''}`
    );

    updateProjectById(projectId, p => ({
      ...p,
      items: [...p.items, ...addonItems],
      updated_at: now,
      activity_logs: appendLog(p.activity_logs, entry)
    }));
  };

  const releaseProjectBatch = async (
    projectId: string,
    payload: {
      items: { project_item_id: string; qty: number }[];
      note?: string;
      site_visit_id?: string;
    }
  ): Promise<{ batchNo: number; equipmentCount: number; consumableCount: number } | null> => {
    const targetProject = projects.find(p => p.id === projectId);
    if (!targetProject || targetProject.status === 'completed') return null;
    const visit = targetProject.site_visits?.find(v => v.id === payload.site_visit_id);
    if (payload.site_visit_id && (!visit || visit.prep_status !== 'pending_stock' || visit.visit_status === 'completed')) return null;

    const requestedByItem = new Map<string, number>();
    for (const { project_item_id, qty } of payload.items) {
      if (!Number.isSafeInteger(qty) || qty <= 0) continue;
      requestedByItem.set(project_item_id, (requestedByItem.get(project_item_id) ?? 0) + qty);
    }

    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const actorName = actor?.name || 'ฝ่ายจัดซื้อ & สต๊อก';
    const nextBatchNo = (targetProject.batches?.length || 0) + 1;

    const claimedStockIds = new Set<string>();
    const consumedStockMap: Record<string, { projectItem: ProjectItem }> = {};
    const consumedConsumableIds = new Set<string>();
    const batchLineRecords: Project['batches'][number]['items'] = [];

    let equipmentCount = 0;
    let consumableCount = 0;

    requestedByItem.forEach((requestedQty, projectItemId) => {
      const prjItem = targetProject.items.find(it => it.id === projectItemId);
      if (!prjItem) return;
      const remainingQty = Math.max(0, (prjItem.qty_required || 0) - (prjItem.qty_allocated || 0));
      if (remainingQty <= 0) return;
      const qtyToRelease = Math.min(remainingQty, requestedQty);
      const normModel = (prjItem.model_name || '').trim().toLowerCase();

      const availablePool = items
        .filter(
          it =>
            (it.status === 'in_stock' || it.status === 'raw_stock') &&
            !claimedStockIds.has(it.id) &&
            (it.model_name || '').trim().toLowerCase() === normModel
        )
        .sort((a, b) => Number(b.status === 'in_stock') - Number(a.status === 'in_stock'));

      const isLabor = /ค่าบริการ|ค่าแรง/.test(prjItem.model_name || '');
      const actualQtyToRelease = isLabor
        ? qtyToRelease
        : Math.min(qtyToRelease, availablePool.length);
      if (actualQtyToRelease <= 0) return;

      if (!isLabor && prjItem.item_type === 'equipment' && !isNonPrepCableOrConsumable(prjItem.model_name)) {
        equipmentCount += actualQtyToRelease;
        const createdItemIds: string[] = [];
        for (let i = 0; i < actualQtyToRelease; i++) {
          const stockMatch = availablePool.shift();
          if (stockMatch) {
            claimedStockIds.add(stockMatch.id);
            consumedStockMap[stockMatch.id] = { projectItem: prjItem };
            createdItemIds.push(stockMatch.id);
          }
        }
        batchLineRecords.push({
          project_item_id: prjItem.id,
          model_name: prjItem.model_name,
          item_type: 'equipment',
          qty: actualQtyToRelease,
          item_ids: createdItemIds
        });
      } else {
        // Consumable / Labor: bypass Prep Tech directly to Onsite Tech
        consumableCount += actualQtyToRelease;
        for (let i = 0; i < actualQtyToRelease; i++) {
          const stockMatch = availablePool.shift();
          if (stockMatch) {
            claimedStockIds.add(stockMatch.id);
            consumedConsumableIds.add(stockMatch.id);
          }
        }
        batchLineRecords.push({
          project_item_id: prjItem.id,
          model_name: prjItem.model_name,
          item_type: 'consumable',
          qty: actualQtyToRelease
        });
      }
    });

    if (batchLineRecords.length === 0 && !visit) return null;

    const updatedEquipment = items.flatMap<Item>(it => {
      const match = consumedStockMap[it.id];
      if (!match) return [];
      const isFromReady = it.status === 'in_stock';
      return {
        ...it,
        order_id: null,
        project_id: projectId,
        project_batch_no: nextBatchNo,
        project_item_id: match.projectItem.id,
        site_visit_id: payload.site_visit_id || null,
        status: 'pending_prep' as const,
        prep_type: 'outbound_dispatch' as const,
        po_no: `${projectId} • งวดที่ ${nextBatchNo}`,
        prep_note: `[โปรเจกต์] ${projectId} • งวดเบิกที่ ${nextBatchNo}${payload.note ? ` — ${payload.note}` : ''}`,
        delivery_mode: 'project' as const,
        job_category: 'installation' as const,
        assigned_techs: visit?.assigned_techs ?? targetProject.assigned_techs ?? [],
        assigned_onsite_tech: (visit?.assigned_techs ?? targetProject.assigned_techs)?.[0] || null,
        assigned_prep_tech: null,
        prep_accepted_at: null,
        logo_applied: isFromReady ? true : Boolean(it.logo_applied),
        warranty_years: match.projectItem.warranty_years ?? 1,
        notes: `ตัดสต๊อกเข้าโปรเจกต์ ${projectId} (${targetProject.site_name}) งวดเบิกที่ ${nextBatchNo}`,
        activity_logs: appendLog(
          it.activity_logs,
          makeLog(
            `ปล่อยของงวดเบิกโปรเจกต์ (Batch #${nextBatchNo})`,
            actorName,
            actor?.role,
            `โปรเจกต์ ${projectId} • งวดเบิกที่ ${nextBatchNo} ส่งให้ช่างเตรียม`
          )
        )
      };
    });

    const batchLog = makeLog(
      `ปล่อยของออกเป็นงวดเบิก (Batch #${nextBatchNo})`,
      actorName,
      actor?.role,
      `อุปกรณ์หลักส่งช่าง Prep ${equipmentCount} ชิ้น | วัสดุสิ้นเปลือง/ค่าแรงส่งตรง Onsite ${consumableCount} รายการ${payload.note ? ` | ${payload.note}` : ''}`
    );

    const p = targetProject;
    const nextItems = p.items.map(it => {
      const rel = batchLineRecords.find(r => r.project_item_id === it.id);
      if (!rel) return it;
      const nextAlloc = it.qty_allocated + rel.qty;
      const isDirectReady = rel.item_type === 'consumable';
      const nextPrep = isDirectReady ? Math.min(it.qty_required, it.qty_prepared + rel.qty) : it.qty_prepared;
      return {
        ...it,
        qty_allocated: nextAlloc,
        qty_prepared: nextPrep
      };
    });
    const released = batchLineRecords.length > 0;
    const nextPrepStatus = equipmentCount > 0 || (visit && hasPendingSiteVisitPrep(items, projectId, visit.items_to_take, visit.id))
      ? 'prepping' as const
      : 'ready_for_pickup' as const;
    const nextProject: Project = {
      ...p,
      status: released && p.status === 'planning' ? 'in_progress' : p.status,
      items: nextItems,
      batches: released ? [
        ...(p.batches || []),
        {
          id: newUuid(),
          batch_no: nextBatchNo,
          released_at: now,
          released_by: actorName,
          note: payload.note,
          items: batchLineRecords
        }
      ] : p.batches,
      site_visits: visit ? p.site_visits?.map(v => v.id === visit.id
        ? { ...v, prep_status: nextPrepStatus, batch_no: released ? nextBatchNo : v.batch_no }
        : v) : p.site_visits,
      updated_at: now,
      activity_logs: released ? appendLog(p.activity_logs, batchLog) : p.activity_logs
    };

    let savedProject = nextProject;
    let savedEquipment = updatedEquipment;
    if (isSupabaseLive && supabaseClient) {
      const { data, error } = await supabaseClient.rpc('release_project_stock', {
        project_id_input: projectId,
        expected_updated_at: targetProject.updated_at,
        project_patch: nextProject,
        equipment_rows: updatedEquipment,
        consumable_ids: [...consumedConsumableIds]
      }).single<{ project: Project; equipment: Item[] }>();
      if (error || !data) throw error ?? new Error('Project stock update returned no data');
      savedProject = data.project;
      savedEquipment = data.equipment;
    }
    const equipmentById = new Map(savedEquipment.map(item => [item.id, item]));
    setItems(prev => prev.filter(it => !consumedConsumableIds.has(it.id)).map(it => equipmentById.get(it.id) ?? it));
    setProjects(prev => prev.map(project => project.id === projectId ? savedProject : project));
    return { batchNo: released ? nextBatchNo : visit?.batch_no ?? 0, equipmentCount, consumableCount };
  };

  const prepFinishProjectEquipment = async (
    itemId: string,
    serialNumber: string,
    voidDate: string,
    prepNote?: string
  ): Promise<boolean> => {
    const target = items.find(i => i.id === itemId);
    if (!target?.project_id || target.status !== 'pending_prep') return false;
    const sn = (serialNumber || target.serial_number || '').trim();
    if (!sn) return false;
    const duplicate = items.find(
      i => i.id !== itemId && i.serial_number && i.serial_number.toLowerCase() === sn.toLowerCase()
    );
    if (duplicate) return false;

    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const techName = actor?.name || target.assigned_prep_tech || 'ช่างเตรียมสินค้า';
    const parentProject = projects.find(p => p.id === target.project_id);
    if (!parentProject || parentProject.status === 'completed') return false;
    const siteVisit = parentProject?.site_visits?.find(visit => visit.id === target.site_visit_id);
    const assignedTechs =
      siteVisit?.assigned_techs ?? (parentProject && parentProject.assigned_techs.length > 0
        ? parentProject.assigned_techs
        : target.assigned_techs);
    const warrantyExpire = computeWarrantyExpire(now, target.warranty_years, target.warranty_months);

    const itemLog = makeLog(
      'ติดวอยประกัน & พร้อมส่งเข้าไซต์งาน',
      techName,
      actor?.role || 'prep',
      `S/N: ${sn} | วอยประกัน: ${voidDate} | โปรเจกต์ ${target.project_id} • งวดที่ ${target.project_batch_no || 1}`
    );
    recordPrepEvent(itemLog, 'project', target, actor?.id, sn);

    const changes = {
      serial_number: sn,
      status: 'ready_for_dispatch' as const,
      logo_applied: true,
      void_date: voidDate,
      prepped_at: now,
      warranty_applied_at: now,
      warranty_void_date: now,
      warranty_expire_date: warrantyExpire,
      assigned_techs: assignedTechs || [],
      assigned_onsite_tech: assignedTechs?.[0] || null,
      assigned_at: now,
      dispatched_at: now,
      notes: prepNote || `ติดวอยประกัน & ส่งเข้าไซต์งาน ${target.project_id} งวดที่ ${target.project_batch_no || 1}`,
      activity_logs: appendLog(target.activity_logs, itemLog)
    };
    const nextProject = (p: Project): Project => {
      const nextItems = p.items.map(pi => {
        const isMatched =
          (target.project_item_id && pi.id === target.project_item_id) ||
          (!target.project_item_id && pi.model_name === target.model_name && pi.item_type === 'equipment');
        if (!isMatched || pi.serial_numbers?.includes(sn)) return pi;
        const existingSns = pi.serial_numbers || [];
        return {
          ...pi,
          qty_prepared: Math.min(pi.qty_required, pi.qty_prepared + 1),
          serial_numbers: [...existingSns, sn]
        };
      });
      const nextSiteVisits = (p.site_visits || []).map(sv => {
        if (sv.visit_status === 'completed' || sv.prep_status !== 'prepping') return sv;
        return !hasPendingSiteVisitPrep(items, p.id, sv.items_to_take, sv.id, itemId)
          ? { ...sv, prep_status: 'ready_for_pickup' as const }
          : sv;
      });
      return {
        ...p,
        status: p.status === 'planning' ? 'in_progress' : p.status,
        items: nextItems,
        site_visits: nextSiteVisits,
        updated_at: now,
        activity_logs: appendLog(p.activity_logs, itemLog)
      };
    };

    let savedItem: Item = { ...target, ...changes };
    let savedProject = nextProject(parentProject);
    if (isSupabaseLive && supabaseClient) {
      const { data, error } = await supabaseClient.rpc('finish_project_stock_prep', {
        project_id_input: parentProject.id,
        expected_updated_at: parentProject.updated_at,
        project_patch: savedProject,
        item_patch: savedItem
      }).single<{ project: Project; equipment: Item }>();
      if (error || !data) throw error ?? new Error('Project preparation returned no data');
      savedProject = data.project;
      savedItem = data.equipment;
    }
    setItems(prev => prev.map(item => item.id === itemId ? savedItem : item));
    setProjects(prev => prev.map(project => project.id === parentProject.id ? savedProject : project));

    return true;
  };

  const scheduleSiteVisit = (
    projectId: string,
    payload: {
      visit_date: string;
      time_slot: string;
      assigned_techs: string[];
      visit_scope: string;
      items_to_take: SiteVisitItemRef[];
    }
  ): SiteVisit | null => {
    const target = projects.find(p => p.id === projectId);
    if (!target) return null;
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const visitNo = (target.site_visits?.length || 0) + 1;
    const visitId = `VST-${new Date().getFullYear()}-${String(Date.now()).slice(-4)}-${visitNo}`;
    const validVisitItems = payload.items_to_take.filter(it => it.qty > 0);
    // หากทุกรายการที่จะนำเข้าไซต์ถูก Stock เบิก/ตัดเข้าโปรเจกต์ครบแล้ว ไม่ต้องเด้งกลับไปให้ Stock กดซ้ำอีก
    const needsStockAllocation = validVisitItems.some(ref => {
      if (/ค่าบริการ|ค่าแรง/.test(ref.name || '')) return false;
      const pi =
        (ref.project_item_id && target.items.find(i => i.id === ref.project_item_id)) ||
        target.items.find(i => i.model_name === ref.name);
      if (!pi) return true;
      return (pi.qty_allocated || 0) < (pi.qty_required || 0);
    });
    const hasPendingPrep = hasPendingSiteVisitPrep(items, projectId, validVisitItems);
    const initialPrepStatus: SiteVisitPrepStatus = needsStockAllocation
      ? 'pending_stock'
      : hasPendingPrep
        ? 'prepping'
        : 'ready_for_pickup';

    const newVisit: SiteVisit = {
      id: visitId,
      visit_date: payload.visit_date,
      time_slot: payload.time_slot || '09:00 - 17:00',
      assigned_techs: payload.assigned_techs,
      visit_scope: payload.visit_scope.trim(),
      items_to_take: validVisitItems,
      prep_status: initialPrepStatus,
      visit_status: 'scheduled',
      created_by: actor?.name || 'หน้าร้าน / จัดคิว',
      created_at: now
    };
    const visitLog = makeLog(
      `นัดเข้าไซต์งาน (${visitId})`,
      actor?.name || 'หน้าร้าน',
      actor?.role || 'frontdesk',
      `วันที่ ${payload.visit_date} (${newVisit.time_slot}) • ช่าง: ${payload.assigned_techs.join(', ') || '-'} • ขอบเขต: ${newVisit.visit_scope}`
    );

    updateProjectById(projectId, p => {
      const mergedTechs = Array.from(new Set([...(p.assigned_techs || []), ...payload.assigned_techs]));
      return {
        ...p,
        assigned_techs: mergedTechs,
        site_visits: [...(p.site_visits || []), newVisit],
        updated_at: now,
        activity_logs: appendLog(p.activity_logs, visitLog)
      };
    });
    return newVisit;
  };

  const removeProjectItem = (projectId: string, projectItemId: string) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    setProjects(prev =>
      prev.map(p => {
        if (p.id !== projectId) return p;
        const targetItem = p.items.find(it => it.id === projectItemId);
        if (!targetItem || (targetItem.qty_allocated || 0) > 0) return p;
        const log = makeLog(
          'ลบรายการที่ยังไม่เบิกออกจากโปรเจกต์',
          actor?.name || 'จัดซื้อ & สต๊อก',
          actor?.role,
          `ลบ "${targetItem.model_name}" x${targetItem.qty_required} (ไม่มีของในสต๊อก/ยกเลิก)`
        );
        return {
          ...p,
          items: p.items.filter(it => it.id !== projectItemId),
          updated_at: now,
          activity_logs: appendLog(p.activity_logs, log)
        };
      })
    );
  };

  const cutStockForSiteVisit = async (
    projectId: string,
    visitId: string
  ): Promise<{ batchNo: number; equipmentCount: number; consumableCount: number } | null> => {
    const target = projects.find(p => p.id === projectId);
    if (!target) return null;
    const visit = (target.site_visits || []).find(v => v.id === visitId);
    if (!visit || visit.prep_status !== 'pending_stock' || visit.visit_status === 'completed') return null;

    // ตรวจสอบเฉพาะส่วนที่ "ยังไม่ได้เบิกเข้าโปรเจกต์" ว่ามีในคลัง (in_stock + raw_stock) ครบหรือไม่
    // (หาก Stock เบิกให้โปรเจกต์นี้ครบแล้วก่อนหน้าร้านนัดคิว จะไม่นับว่าขาดและไม่ตัดสต๊อกซ้ำ)
    const releaseItems: { project_item_id: string; qty: number }[] = [];
    const requestedByModel = new Map<string, number>();
    const hasAllStock = (visit.items_to_take || []).every(ref => {
      if (/ค่าบริการ|ค่าแรง/.test(ref.name || '')) return true;
      const pi =
        (ref.project_item_id && target.items.find(i => i.id === ref.project_item_id)) ||
        target.items.find(i => i.model_name === ref.name);
      if (!pi) return false;
      const unallocatedInPrj = Math.max(0, (pi.qty_required || 0) - (pi.qty_allocated || 0));
      const neededFromWarehouse = Math.min(ref.qty || 0, unallocatedInPrj);
      if (neededFromWarehouse <= 0) return true;
      const norm = pi.model_name.trim().toLowerCase();
      const requested = (requestedByModel.get(norm) || 0) + neededFromWarehouse;
      requestedByModel.set(norm, requested);
      const avail = items.filter(
        it =>
          (it.status === 'in_stock' || it.status === 'raw_stock') &&
          (it.model_name || '').trim().toLowerCase() === norm
      ).length;
      if (avail < requested) return false;
      releaseItems.push({ project_item_id: pi.id, qty: neededFromWarehouse });
      return true;
    });
    if (!hasAllStock) return null;

    return releaseProjectBatch(projectId, {
      items: releaseItems,
      note: `ตัดสต๊อกรอบเข้าไซต์ ${visit.visit_date} (${visit.id})`,
      site_visit_id: visit.id
    });
  };

  const updateSiteVisit = async (
    projectId: string,
    visitId: string,
    patch: {
      prep_status?: SiteVisitPrepStatus;
      visit_status?: SiteVisitStatus;
      progress_note?: string;
      photo_urls?: string[];
      assigned_techs?: string[];
      visit_date?: string;
      time_slot?: string;
      visit_scope?: string;
    }
  ) => {
    const p = projects.find(project => project.id === projectId);
    const targetVisit = p?.site_visits?.find(v => v.id === visitId);
    if (!p || !targetVisit || p.status === 'completed') return false;
    if (patch.visit_status === 'completed' && awaitsOnsiteFollowup(p.activity_logs, visitId)) return false;
    if (patch.visit_status === 'completed' && !canCompleteSiteVisit(targetVisit)) return false;
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const nextVisits = (p.site_visits || []).map(v => {
      if (v.id !== visitId) return v;
      return {
        ...v,
        ...patch,
        completed_at: patch.visit_status === 'completed' ? (v.completed_at || now) : v.completed_at
      };
    });
    const mergedTechs = patch.assigned_techs
      ? Array.from(new Set([...(p.assigned_techs || []), ...patch.assigned_techs]))
      : p.assigned_techs;
    const logNote = [
      `รอบวันที่ ${patch.visit_date || targetVisit.visit_date}`,
      patch.visit_status ? `สถานะงาน: ${patch.visit_status}` : '',
      patch.prep_status ? `สถานะเตรียม: ${patch.prep_status}` : '',
      patch.progress_note || ''
    ]
      .filter(Boolean)
      .join(' | ');
    const nextLog = makeLog(
      patch.visit_status === 'completed' ? `ปิดรอบเข้าไซต์ (${visitId})` : `อัปเดตรอบเข้าไซต์ (${visitId})`,
      actor?.name || 'ระบบ',
      actor?.role,
      logNote || undefined
    );
    const changes = {
      assigned_techs: mergedTechs,
      site_visits: nextVisits,
      updated_at: now,
      activity_logs: appendLog(p.activity_logs, nextLog)
    };
    let savedProject: Project = { ...p, ...changes };
    if (isSupabaseLive && supabaseClient) {
      if (!p.updated_at) return false;
      const { data, error } = await supabaseClient.from('projects')
        .update(changes)
        .eq('id', projectId)
        .eq('updated_at', p.updated_at)
        .select()
        .maybeSingle<Project>();
      if (error) throw error;
      if (!data) return false;
      savedProject = data;
    }
    setProjects(prev => prev.map(project => project.id === projectId ? savedProject : project));
    return true;
  };

  const removeSiteVisit = (projectId: string, visitId: string) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const log = makeLog('ยกเลิกรอบนัดเข้าไซต์', actor?.name || 'หน้าร้าน', actor?.role || 'frontdesk', `ยกเลิกรอบ ${visitId}`);
    updateProjectById(projectId, p => ({
      ...p,
      site_visits: (p.site_visits || []).filter(v => v.id !== visitId),
      updated_at: now,
      activity_logs: appendLog(p.activity_logs, log)
    }));
  };

  const addProjectDailyLog = (
    projectId: string,
    payload: {
      date?: string;
      tech_name: string;
      progress_percent: number;
      note: string;
      photo_urls: string[];
    }
  ) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const techName = payload.tech_name || actor?.name || 'ช่าง Onsite';
    const progress = Math.max(0, Math.min(100, payload.progress_percent));
    const logDate = payload.date || now.split('T')[0];

    const activityEntry = makeLog(
      `อัปเดตความคืบหน้าหน้างาน (${progress}%)`,
      techName,
      actor?.role || 'onsite',
      `${payload.note}${payload.photo_urls.length > 0 ? ` | แนบรูปหน้างาน ${payload.photo_urls.length} รูป` : ''}`
    );

    updateProjectById(projectId, p => {
      const nextStatus =
        p.status === 'completed'
          ? 'completed'
          : progress >= 100
            ? 'handover_pending'
            : 'in_progress';
      return {
        ...p,
        status: nextStatus,
        daily_logs: [
          ...(p.daily_logs || []),
          {
            id: `dlog-${Date.now()}`,
            date: logDate,
            tech_name: techName,
            progress_percent: progress,
            note: payload.note.trim(),
            photo_urls: payload.photo_urls
          }
        ],
        updated_at: now,
        activity_logs: appendLog(p.activity_logs, activityEntry)
      };
    });
  };

  const createProjectMaterialRequest = (
    projectId: string,
    payload: {
      item_name: string;
      product_id?: string;
      qty: number;
      reason: string;
      requested_by: string;
    }
  ) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const requester = payload.requested_by || actor?.name || 'ช่าง Onsite';
    const entry = makeLog(
      'ช่างหน้างานขอเบิกของเพิ่ม (Field Material Request)',
      requester,
      actor?.role || 'onsite',
      `ขอเบิก: ${payload.item_name} x${payload.qty} — ${payload.reason}`
    );

    updateProjectById(projectId, p => ({
      ...p,
      material_requests: [
        ...(p.material_requests || []),
        {
          id: `mreq-${Date.now()}`,
          item_name: payload.item_name.trim(),
          product_id: payload.product_id,
          qty: Math.max(1, payload.qty),
          reason: payload.reason.trim(),
          requested_by: requester,
          requested_at: now,
          status: 'pending'
        }
      ],
      updated_at: now,
      activity_logs: appendLog(p.activity_logs, entry)
    }));
  };

  const updateProjectMaterialRequestStatus = (
    projectId: string,
    requestId: string,
    status: ProjectMaterialRequestStatus
  ) => {
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const actorName = actor?.name || 'ฝ่ายจัดซื้อ';
    const targetProject = projects.find(p => p.id === projectId);
    const req = targetProject?.material_requests.find(r => r.id === requestId);
    const statusLabel =
      status === 'approved_ordered'
        ? 'อนุมัติ / สั่งซื้อของเพิ่มให้หน้างานแล้ว'
        : status === 'fulfilled'
          ? 'จัดส่งของเบิกเพิ่มเข้าไซต์งานแล้ว'
          : 'รอดำเนินการ';

    const entry = makeLog(
      `อัปเดตคำขอเบิกหน้างาน: ${statusLabel}`,
      actorName,
      actor?.role,
      req ? `${req.item_name} x${req.qty} (ขอโดย ${req.requested_by})` : undefined
    );

    updateProjectById(projectId, p => ({
      ...p,
      material_requests: p.material_requests.map(r =>
        r.id === requestId ? { ...r, status } : r
      ),
      updated_at: now,
      activity_logs: appendLog(p.activity_logs, entry)
    }));
  };

  const completeProjectHandover = async (
    projectId: string,
    payload: {
      note?: string;
      photo_urls?: string[];
    }
  ) => {
    const project = projects.find(p => p.id === projectId);
    if (!project || !canCompleteProjectHandover(project, items)) return false;
    const now = new Date().toISOString();
    const actor = currentUserRef.current;
    const techName = actor?.name || 'ช่าง Onsite';
    const entry = makeLog(
      'ส่งมอบปิดโปรเจกต์เสร็จสมบูรณ์ (Final Handover)',
      techName,
      actor?.role || 'onsite',
      `${payload.note || 'ลูกค้าตรวจรับงานติดตั้งเรียบร้อย 100%'}${payload.photo_urls && payload.photo_urls.length > 0 ? ` | รูปส่งมอบ ${payload.photo_urls.length} รูป` : ''}`
    );

    let savedProject: Project = {
      ...project,
      status: 'completed',
      completed_at: now,
      handover_note: payload.note?.trim() || 'ส่งมอบปิดโปรเจกต์เรียบร้อย',
      handover_photo_urls: payload.photo_urls || [],
      daily_logs: [
        ...(project.daily_logs || []),
        {
          id: `dlog-handover-${Date.now()}`,
          date: now.split('T')[0],
          tech_name: techName,
          progress_percent: 100,
          note: `[ส่งมอบปิดโปรเจกต์] ${payload.note?.trim() || 'ติดตั้งและส่งมอบงานครบถ้วน 100%'}`,
          photo_urls: payload.photo_urls || []
        }
      ],
      updated_at: now,
      activity_logs: appendLog(project.activity_logs, entry)
    };

    let savedEquipment = items.filter(item => item.project_id === projectId
      && (item.status === 'ready_for_dispatch' || item.status === 'assigned_onsite' || item.status === 'delivered')
    ).map<Item>(it => ({
      ...it,
      status: 'delivered',
      delivered_at: it.delivered_at || now,
      photo_urls: payload.photo_urls?.length ? payload.photo_urls : it.photo_urls,
      activity_logs: appendLog(it.activity_logs, entry)
    }));
    if (isSupabaseLive && supabaseClient) {
      const { data, error } = await supabaseClient.rpc('finish_project_handover', {
        project_id_input: projectId,
        expected_updated_at: project.updated_at,
        project_patch: savedProject
      }).single<{ project: Project; equipment: Item[] }>();
      if (error || !data) throw error ?? new Error('Project handover returned no data');
      savedProject = data.project;
      savedEquipment = data.equipment;
    }
    const equipmentById = new Map(savedEquipment.map(item => [item.id, item]));
    setItems(prev => prev.map(item => equipmentById.get(item.id) ?? item));
    setProjects(prev => prev.map(p => p.id === projectId ? savedProject : p));
    return true;
  };

  return (
    <AppContext.Provider value={{
      currentUser: usesSupabaseAuth && (
        !isSupabaseLive || staffProfile?.auth_user_id !== authUser?.id || !staffProfile || currentUser !== staffProfile
      ) ? null : currentUser,
      login,
      manageStaff,
      requestPasswordReset,
      passwordRecovery,
      updateRecoveredPassword,
      closePasswordRecovery,
      logout,
      users,
      addUser,
      updateUser,
      deleteUser,
      markOrderBilled,
      markProjectBilled,
      orders,
      items,
      repairTickets: repairTickets.filter(ticket => !ticket.service_sheet_withdrawn_at),
      serviceSheetHistory: repairTickets.filter(ticket => ticket.received_channel === 'onsite_service_sheet' &&
        (currentUser?.role === 'admin' || ticket.received_by === currentUser?.name)),
      manageServiceSheet,
      products,
      stockPOs,
      projects,
      contracts,
      addContract,
      updateContractStatus,
      createProject,
      addProjectAddonItems,
      releaseProjectBatch,
      removeProjectItem,
      scheduleSiteVisit,
      cutStockForSiteVisit,
      updateSiteVisit,
      prepFinishProjectEquipment,
      addProjectDailyLog,
      createProjectMaterialRequest,
      updateProjectMaterialRequestStatus,
      completeProjectHandover,
      addProduct,
      updateProduct,
      deleteProduct,
      createOrder,
      editOrder,
      deleteDraftOrder,
      updateOrderPOStatus,
      receivePOIntoStock,
      updateOrderCosts,
      cutStock,
      createStockPO,
      receiveStockPOToStorage,
      cancelStockPO,
      sendRawStockToPrep,
      movePrepStockToReady,
      allocateStockToOrder,
      acceptPrepTask,
      prepFinishToStock,
      prepFinishToReadyStock,
      prepFinishLogoToStageB,
      prepFinishAndDispatch,
      applyVoidAndDispatch,
      prepInboundStock,
      prepOutboundDispatch,
      reportItemDOA,
      markDoaSentToSupplier,
      receiveDoaReplacement,
      assignOnsite,
      scheduleItemDispatch,
      unscheduleItemDispatch,
      scheduleRepairDispatch,
      unscheduleRepairDispatch,
      removeSiteVisit,
      assignRepairTicketOnsite,
      acceptOnsiteJob,
      saveOnsiteFollowup,
      confirmOnsiteDelivery,
      completeOnsiteJobHandoff,
      createOnsiteServiceCall,
      createRepairTicket,
      completeRepairTicket,
      closeRepairTicket,
      queueRepairTicketForDispatch,
      updateOrderDeliveryDate,
      updateOrderRoute,
      updateOrderMap,
      confirmCustomerPickup,
      updateRepairTicketDueDate,
      selfPickupRepairTicket,
      dispatchRepairReturnOnsite,
      completeRepairReturnOnsite,
      updateRepairLifecycle,
      updateRmaTracking,
      saveRepairTicket,
      updateRepairTicket,
      deleteRepairTicket,
      isSupabaseLive,
      isSyncing,
      usesSupabaseAuth,
      databaseError,
      databaseStatusLabel: isSyncing ? 'Checking…'
        : isSupabaseLive ? 'Connected'
        : databaseError ? 'Connection failed'
        : supabaseUrl && supabaseKey ? 'Sign in to connect'
        : supabaseUrl || supabaseKey ? 'Incomplete setup'
        : 'Demo Local',
      supabaseUrl,
      supabaseKey,
      updateSupabaseConfig,
      disconnectSupabase,
      resetAllDemoData,
      clearDemoKeepStock,
      theme,
      toggleTheme,
      printingRepairTicket,
      triggerPrintRepairReceipt,
      closePrintRepairReceipt,
      lookupWarrantyBySerial
    }}>
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  const readOnly = useDepartmentReadOnly();
  const scopedContext = useMemo(() => {
    if (!context || !readOnly) return context;
    return new Proxy(context, {
      get(target, key: keyof AppContextType) {
        const value = target[key];
        if (typeof value !== 'function' || key === 'lookupWarrantyBySerial' || key === 'triggerPrintRepairReceipt'
          || key === 'closePrintRepairReceipt') return value;
        return () => { throw new Error('หน้านี้เปิดดูได้อย่างเดียว'); };
      },
    });
  }, [context, readOnly]);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return scopedContext!;
};
