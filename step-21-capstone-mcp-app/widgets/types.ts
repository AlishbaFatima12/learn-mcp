// The shapes the tools return in structuredContent (src/inventory.ts), as the widgets read them.
export type StockStatus = "ok" | "low" | "out";

export interface StockRow {
  sku: string;
  name: string;
  category: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  reorderQty: number;
  onOrder: number;
  unitCost: number;
  salePrice: number;
  stockValue: number;
  status: StockStatus;
  supplier: string | null;
}

export interface PurchaseOrder {
  poNumber: string;
  status: string;
  supplier: string;
  supplierPhone: string | null;
  supplierEmail: string | null;
  leadTimeDays: number;
  notes: string | null;
  createdAt: string;
  approvalRequired: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  sentAt: string | null;
  expectedOn: string | null;
  receivedAt: string | null;
  remindersSent: number;
  lastReminderAt: string | null;
  overdue: boolean;
  total: number;
  currency: string;
  lines: { lineNo: number; sku: string; name: string; unit: string; quantity: number; unitCost: number; lineTotal: number }[];
}

export interface OrderSummary {
  poNumber: string;
  status: string;
  supplier: string;
  createdOn: string;
  expectedOn: string | null;
  overdue: boolean;
  total: number;
}
