/**
 * invoiceService — Invoice persistence & historical revision tracking with Supabase & local storage.
 *
 * Strictly aligned with verified live `public.invoices` schema:
 * - id (UUID PK)
 * - order_id (UUID FK -> orders.id)
 * - invoice_number (TEXT UNIQUE)
 * - invoice_date (DATE / TIMESTAMPTZ)
 * - total_amount (NUMERIC)
 * - created_at (TIMESTAMPTZ)
 *
 * Rich snapshot metadata (revisionNumber, paidAmount, balanceAmount, paymentStatus, paymentSnapshot,
 * generatedAt) is persisted in `localStorage` + `site_settings` (`setting_key: 'kanchi_invoice_snapshots'`)
 * and automatically merges onto DB rows — preventing HTTP 400 schema errors and HTTP 409 duplicate
 * invoice number conflicts under double-click or multi-admin concurrency.
 */
import type { Invoice, InvoiceStatus, Order } from '../types/admin';
import { supabase, isSupabaseConfigured, hasAuthenticatedSession } from '../lib/supabase';
import { orderService } from './orderService';
import { fetchVerifiedSiteSetting, upsertVerifiedSiteSetting } from './settingsService';
import { emitAdminDataUpdated } from '../utils/adminSync';
import {
  calculateOrderPaymentSummary,
  normalizePaymentStatus,
  roundCurrency,
} from '../utils/paymentCalculations';

const INVOICES_KEY = 'annapoorna_invoices';
const INV_COUNTER_KEY = 'annapoorna_invoice_counter';
const INV_SNAPSHOTS_KEY = 'kanchi_invoice_snapshots_v1';
const SITE_SETTING_SNAPSHOTS_KEY = 'kanchi_invoice_snapshots';
const unavailableInvoiceRpcs = new Set<string>();

function isMissingInvoiceRpc(err: { code?: string; message?: string; status?: number } | null): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    err.code === 'PGRST202' ||
    err.status === 404 ||
    msg.includes('could not find the function') ||
    (msg.includes('function') && msg.includes('does not exist'))
  );
}

const invoiceLocks = new Map<string, Promise<unknown>>();

function withInvoiceLock<T>(orderUuid: string, fn: () => Promise<T>): Promise<T> {
  const prev = invoiceLocks.get(orderUuid) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next
    .catch(() => {})
    .finally(() => {
      if (invoiceLocks.get(orderUuid) === cleanup) {
        invoiceLocks.delete(orderUuid);
      }
    });
  invoiceLocks.set(orderUuid, cleanup);
  return next;
}

export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

type StoredSnapshot = Pick<
  Invoice,
  | 'orderNumber'
  | 'revisionNumber'
  | 'status'
  | 'isArchived'
  | 'isTestInvoice'
  | 'archivedAt'
  | 'voidedAt'
  | 'voidReason'
  | 'totalAmount'
  | 'paidAmount'
  | 'balanceAmount'
  | 'paymentStatus'
  | 'paymentSnapshot'
  | 'generatedAt'
>;

function getLocalSnapshotMap(): Record<string, StoredSnapshot> {
  try {
    return JSON.parse(localStorage.getItem(INV_SNAPSHOTS_KEY) || '{}') as Record<string, StoredSnapshot>;
  } catch {
    return {};
  }
}

function saveLocalSnapshotMap(map: Record<string, StoredSnapshot>): void {
  try {
    localStorage.setItem(INV_SNAPSHOTS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota failures
  }
}

async function fetchRemoteSnapshotMap(): Promise<Record<string, StoredSnapshot>> {
  if (!isSupabaseConfigured || !(await hasAuthenticatedSession())) {
    return getLocalSnapshotMap();
  }
  try {
    const remote = await fetchVerifiedSiteSetting<Record<string, StoredSnapshot>>(SITE_SETTING_SNAPSHOTS_KEY);
    if (remote && typeof remote === 'object') {
      const merged = {
        ...getLocalSnapshotMap(),
        ...remote,
      };
      saveLocalSnapshotMap(merged);
      return merged;
    }
  } catch {
    // non-fatal snapshot read
  }
  return getLocalSnapshotMap();
}

async function persistSnapshotEntry(invoiceNum: string, snapshot: StoredSnapshot): Promise<void> {
  const merged = {
    ...getLocalSnapshotMap(),
    [invoiceNum]: snapshot,
  };
  saveLocalSnapshotMap(merged);

  if (isSupabaseConfigured && (await hasAuthenticatedSession())) {
    try {
      await upsertVerifiedSiteSetting(SITE_SETTING_SNAPSHOTS_KEY, merged);
    } catch {
      // Snapshot already preserved in local cache
    }
  }
}

function parseRevisionFromInvoiceNumber(invNum?: string | null): number {
  const match = String(invNum || '').match(/-R(\d+)$/i);
  if (match) {
    const parsed = parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 1;
}

function extractMaxBaseInvoiceSeq(invoiceNumbers: string[]): number {
  let max = parseInt(localStorage.getItem(INV_COUNTER_KEY) || '0', 10) || 0;
  for (const raw of invoiceNumbers) {
    const match = String(raw || '').match(/^INV-(\d+)/i);
    if (match) {
      const parsed = parseInt(match[1], 10);
      if (!Number.isNaN(parsed) && parsed > max) {
        max = parsed;
      }
    }
  }
  return max;
}

function isUniqueConflictError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return code === '23505' || msg.includes('duplicate key') || msg.includes('unique constraint') || msg.includes('409');
}

function mapRowToInvoice(
  row: Record<string, any>,
  snapshotMap: Record<string, StoredSnapshot> = getLocalSnapshotMap()
): Invoice {
  const invNum = String(row.invoice_number || row.id);
  const snap = snapshotMap[invNum];
  const revFromRow = row.revision_number ? Number(row.revision_number) : undefined;
  const parsedRev = parseRevisionFromInvoiceNumber(invNum);

  return {
    id: invNum,
    dbId: row.id ? String(row.id) : undefined,
    orderId: String(row.order_id),
    orderNumber: (row.order_number ? String(row.order_number) : undefined) || snap?.orderNumber,
    revisionNumber: revFromRow || snap?.revisionNumber || parsedRev,
    status: ((row.status || snap?.status || (row.is_archived || snap?.isArchived ? 'Archived' : 'Active')) as InvoiceStatus),
    isArchived:
      row.is_archived !== null && row.is_archived !== undefined
        ? Boolean(row.is_archived)
        : Boolean(snap?.isArchived),
    isTestInvoice:
      row.is_test_invoice !== null && row.is_test_invoice !== undefined
        ? Boolean(row.is_test_invoice)
        : Boolean(snap?.isTestInvoice),
    archivedAt: row.archived_at ? String(row.archived_at) : snap?.archivedAt,
    voidedAt: row.voided_at ? String(row.voided_at) : snap?.voidedAt,
    voidReason: row.void_reason ? String(row.void_reason) : snap?.voidReason,
    totalAmount:
      row.total_amount !== null && row.total_amount !== undefined
        ? roundCurrency(row.total_amount)
        : snap?.totalAmount,
    paidAmount:
      row.paid_amount !== null && row.paid_amount !== undefined
        ? roundCurrency(row.paid_amount)
        : snap?.paidAmount,
    balanceAmount:
      row.balance_amount !== null && row.balance_amount !== undefined
        ? roundCurrency(row.balance_amount)
        : snap?.balanceAmount,
    paymentStatus: row.payment_status
      ? normalizePaymentStatus(row.payment_status)
      : snap?.paymentStatus,
    paymentSnapshot: Array.isArray(row.payment_snapshot)
      ? row.payment_snapshot
      : snap?.paymentSnapshot,
    generatedAt: String(
      row.created_at ||
        snap?.generatedAt ||
        row.generated_at ||
        row.invoice_date ||
        new Date().toISOString()
    ),
  };
}

function hasSnapshotChanged(latest: Invoice, order: Order): boolean {
  const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);

  if (latest.totalAmount === undefined || roundCurrency(latest.totalAmount) !== summary.totalAmount) {
    return true;
  }

  // If paid/status snapshot metadata exists locally or via site_settings, compare accurately
  if (latest.paidAmount !== undefined && roundCurrency(latest.paidAmount) !== summary.totalPaid) {
    return true;
  }
  if (latest.balanceAmount !== undefined && roundCurrency(latest.balanceAmount) !== summary.balanceDue) {
    return true;
  }
  if (latest.paymentStatus && normalizePaymentStatus(latest.paymentStatus) !== summary.paymentStatus) {
    return true;
  }

  const prevCount = Array.isArray(latest.paymentSnapshot) ? latest.paymentSnapshot.length : -1;
  if (prevCount >= 0 && prevCount !== summary.payments.length) {
    return true;
  }

  // If no detailed snapshot metadata was ever saved for a legacy DB row, compare total_amount only
  // so opening an unchanged existing invoice does not create duplicate rows.
  if (latest.paidAmount === undefined && latest.paymentStatus === undefined) {
    const orderTotal = roundCurrency(order.totalAmount);
    return roundCurrency(latest.totalAmount) !== orderTotal;
  }

  return false;
}

export const invoiceService = {
  /**
   * Synchronize all invoices and revisions from Supabase cleanly using `created_at`.
   */
  async syncFromSupabase(): Promise<Invoice[]> {
    if (!(await hasAuthenticatedSession())) return this.getAll();

    try {
      const [{ data, error }, snapshotMap] = await Promise.all([
        supabase
          .from('invoices')
          .select('id, order_id, invoice_number, invoice_date, total_amount, created_at')
          .order('created_at', { ascending: false }),
        fetchRemoteSnapshotMap(),
      ]);

      if (!error && Array.isArray(data)) {
        const mapped: Invoice[] = data
          .map((r) => mapRowToInvoice(r, snapshotMap))
          .sort((a, b) => new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime());
        localStorage.setItem(INVOICES_KEY, JSON.stringify(mapped));
        const maxSeq = extractMaxBaseInvoiceSeq(mapped.map((m) => m.id));
        localStorage.setItem(INV_COUNTER_KEY, String(maxSeq));
        return mapped;
      }
      if (error) {
        console.warn('[invoiceService] Sync warning:', error.message);
      }
    } catch (err) {
      console.warn('[invoiceService] Sync exception:', err);
    }
    return this.getAll();
  },

  getAll(): Invoice[] {
    try {
      return JSON.parse(localStorage.getItem(INVOICES_KEY) || '[]') as Invoice[];
    } catch {
      return [];
    }
  },

  getRevisionsForOrder(orderId: string): Invoice[] {
    return this.getAll()
      .filter((i) => i.orderId === orderId || i.orderNumber === orderId)
      .sort((a, b) => {
        const revDiff = (b.revisionNumber || 1) - (a.revisionNumber || 1);
        if (revDiff !== 0) return revDiff;
        return new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime();
      });
  },

  getByOrderId(orderId: string): Invoice | undefined {
    return this.getRevisionsForOrder(orderId)[0];
  },

  /**
   * Concurrency-locked, collision-safe invoice retrieval / revision creation.
   * - Never triggers 400 on `generated_at` or unmigrated snapshot columns.
   * - Never creates duplicate records when reopening an unchanged order.
   * - Retries on PostgreSQL 23505 (HTTP 409) using authoritative DB sequence check.
   * - Surfaces genuine DB failures clearly instead of silently swallowing errors.
   */
  async issueOrGetLatestInvoice(order: Order): Promise<Invoice> {
    const orderUuid = await orderService.resolveOrderUuid(order.id);

    return withInvoiceLock(orderUuid, async () => {
      const summary = calculateOrderPaymentSummary(order.totalAmount, order.payments);
      const snapshotMap = isSupabaseConfigured ? await fetchRemoteSnapshotMap() : getLocalSnapshotMap();

      const fetchOrderInvoicesFromDb = async (): Promise<Invoice[]> => {
        if (!isSupabaseConfigured) return this.getRevisionsForOrder(orderUuid);
        const { data, error } = await supabase
          .from('invoices')
          .select('id, order_id, invoice_number, invoice_date, total_amount, created_at')
          .eq('order_id', orderUuid)
          .order('created_at', { ascending: false });

        if (error) {
          throw new Error(`Unable to verify existing invoices in Supabase: ${error.message}`);
        }
        return (Array.isArray(data) ? data : [])
          .map((r) => mapRowToInvoice(r, snapshotMap))
          .sort((a, b) => {
            const revDiff = (b.revisionNumber || 1) - (a.revisionNumber || 1);
            if (revDiff !== 0) return revDiff;
            return new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime();
          });
      };

      const fetchAllInvoiceNumbersFromDb = async (): Promise<string[]> => {
        if (!isSupabaseConfigured) return this.getAll().map((i) => i.id);
        const { data, error } = await supabase
          .from('invoices')
          .select('invoice_number');
        if (error || !Array.isArray(data)) {
          return this.getAll().map((i) => i.id);
        }
        return data.map((r) => String(r.invoice_number || ''));
      };

      let existingRevisions = isSupabaseConfigured
        ? await fetchOrderInvoicesFromDb()
        : this.getRevisionsForOrder(orderUuid);

      const latest = existingRevisions[0];
      if (latest && !hasSnapshotChanged(latest, order)) {
        return latest;
      }

      const now = new Date().toISOString();
      const todayIso = now.split('T')[0];

      if (!isSupabaseConfigured) {
        const allLocal = this.getAll();
        const baseMatch = existingRevisions.find((r) => r.id)?.id?.replace(/-R\d+$/i, '');
        const nextRev = latest ? Math.max(...existingRevisions.map((r) => r.revisionNumber || 1)) + 1 : 1;
        const baseSeq = extractMaxBaseInvoiceSeq(allLocal.map((i) => i.id)) + 1;
        localStorage.setItem(INV_COUNTER_KEY, String(baseSeq));
        const baseNumber = baseMatch || `INV-${String(baseSeq).padStart(4, '0')}`;
        const invoiceNum = nextRev === 1 ? baseNumber : `${baseNumber}-R${nextRev}`;
        const uuid = generateUUID();

        const localInvoice: Invoice = {
          id: invoiceNum,
          dbId: uuid,
          orderId: orderUuid,
          orderNumber: order.orderNumber || undefined,
          revisionNumber: nextRev,
          totalAmount: summary.totalAmount,
          paidAmount: summary.totalPaid,
          balanceAmount: summary.balanceDue,
          paymentStatus: summary.paymentStatus,
          paymentSnapshot: summary.payments,
          generatedAt: now,
        };
        await persistSnapshotEntry(invoiceNum, {
          orderNumber: localInvoice.orderNumber,
          revisionNumber: nextRev,
          totalAmount: summary.totalAmount,
          paidAmount: summary.totalPaid,
          balanceAmount: summary.balanceDue,
          paymentStatus: summary.paymentStatus,
          paymentSnapshot: summary.payments,
          generatedAt: now,
        });
        const updatedLocal = [localInvoice, ...allLocal.filter((inv) => inv.id !== invoiceNum)];
        localStorage.setItem(INVOICES_KEY, JSON.stringify(updatedLocal));
        await orderService.markInvoiceGenerated(orderUuid).catch(() => {});
        return localInvoice;
      }

      // Concurrency-safe insert with bounded collision recovery (HTTP 409 / PG 23505)
      let savedInvoice: Invoice | null = null;
      let lastDbError: any = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) {
          existingRevisions = await fetchOrderInvoicesFromDb();
          const refreshedLatest = existingRevisions[0];
          if (refreshedLatest && !hasSnapshotChanged(refreshedLatest, order)) {
            savedInvoice = refreshedLatest;
            break;
          }
        }

        const baseInvMatch = existingRevisions.find((r) => r.id)?.id?.replace(/-R\d+$/i, '');
        const maxRevForOrder = existingRevisions.reduce(
          (max, r) => Math.max(max, r.revisionNumber || parseRevisionFromInvoiceNumber(r.id)),
          0
        );
        const nextRevision = maxRevForOrder > 0 ? maxRevForOrder + 1 + (baseInvMatch ? attempt : 0) : 1;

        let baseNumber = baseInvMatch;
        if (!baseNumber) {
          const allDbNumbers = await fetchAllInvoiceNumbersFromDb();
          const nextSeq = extractMaxBaseInvoiceSeq(allDbNumbers) + 1 + attempt;
          localStorage.setItem(INV_COUNTER_KEY, String(nextSeq));
          baseNumber = `INV-${String(nextSeq).padStart(4, '0')}`;
        }

        const candidateInvNumber = nextRevision === 1 ? baseNumber : `${baseNumber}-R${nextRevision}`;
        const uuid = generateUUID();

        const { data: insertedRow, error } = await supabase
          .from('invoices')
          .insert({
            id: uuid,
            invoice_number: candidateInvNumber,
            order_id: orderUuid,
            invoice_date: todayIso,
            total_amount: summary.totalAmount,
          })
          .select('id, order_id, invoice_number, invoice_date, total_amount, created_at')
          .single();

        if (!error && insertedRow) {
          const snap: StoredSnapshot = {
            orderNumber: order.orderNumber || undefined,
            revisionNumber: nextRevision,
            totalAmount: summary.totalAmount,
            paidAmount: summary.totalPaid,
            balanceAmount: summary.balanceDue,
            paymentStatus: summary.paymentStatus,
            paymentSnapshot: summary.payments,
            generatedAt: insertedRow.created_at || now,
          };
          await persistSnapshotEntry(candidateInvNumber, snap);
          savedInvoice = mapRowToInvoice(insertedRow, {
            ...snapshotMap,
            [candidateInvNumber]: snap,
          });
          lastDbError = null;
          break;
        }

        lastDbError = error;
        if (isUniqueConflictError(error)) {
          console.warn(`[invoiceService] Invoice number ${candidateInvNumber} conflicted (409), retrying with next sequence...`);
          continue;
        }

        // Non-conflict error (RLS permission, FK failure, network, etc.) — surface explicitly
        break;
      }

      if (lastDbError && !savedInvoice) {
        console.error('[invoiceService] Failed to persist invoice revision in Supabase:', lastDbError);
        throw new Error(`Failed to save invoice record in Supabase: ${lastDbError.message}`);
      }

      if (!savedInvoice) {
        throw new Error('Could not generate a unique invoice number after multiple attempts. Please retry.');
      }

      const allLocal = this.getAll();
      const updatedLocal = [savedInvoice, ...allLocal.filter((inv) => inv.id !== savedInvoice!.id)];
      localStorage.setItem(INVOICES_KEY, JSON.stringify(updatedLocal));

      await orderService.markInvoiceGenerated(orderUuid).catch(() => {});
      return savedInvoice;
    });
  },

  async create(orderId: string): Promise<Invoice> {
    const { order } = await orderService.getFreshOrderWithPayments(orderId).catch(() => {
      const fallback = orderService.getById(orderId);
      if (!fallback) throw new Error(`Order "${orderId}" was not found.`);
      return { order: fallback, summary: calculateOrderPaymentSummary(fallback.totalAmount, fallback.payments) };
    });
    return this.issueOrGetLatestInvoice(order);
  },

  async _findInvoiceRecord(idOrNumber: string): Promise<Invoice> {
    let localMatch = this.getAll().find((i) => i.id === idOrNumber || i.dbId === idOrNumber);
    if (localMatch) return localMatch;
    if (isSupabaseConfigured) {
      const synced = await this.syncFromSupabase();
      localMatch = synced.find((i) => i.id === idOrNumber || i.dbId === idOrNumber);
      if (localMatch) return localMatch;
    }
    throw new Error(`Invoice "${idOrNumber}" was not found.`);
  },

  async archiveInvoiceSafely(idOrNumber: string): Promise<Invoice> {
    const inv = await this._findInvoiceRecord(idOrNumber);
    const nowIso = new Date().toISOString();
    const nextStatus: InvoiceStatus = inv.status === 'Voided' ? 'Voided' : 'Archived';

    if (isSupabaseConfigured) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to archive invoices.');
      }
      let rpcHandled = false;
      if (inv.dbId && !unavailableInvoiceRpcs.has('archive_invoice_safely')) {
        const { data, error } = await supabase.rpc('archive_invoice_safely', {
          p_invoice_id: inv.dbId,
        });
        if (!error && (data as any)?.archived) {
          rpcHandled = true;
        } else if (error && isMissingInvoiceRpc(error)) {
          unavailableInvoiceRpcs.add('archive_invoice_safely');
        } else if (error) {
          throw new Error(`Failed to archive invoice in Supabase: ${error.message}`);
        }
      }
      if (!rpcHandled) {
        const snapMap = await fetchRemoteSnapshotMap();
        const prev = snapMap[inv.id] || {};
        snapMap[inv.id] = {
          ...prev,
          status: nextStatus,
          isArchived: true,
          archivedAt: nowIso,
        };
        saveLocalSnapshotMap(snapMap);
        const { error: setErr } = await upsertVerifiedSiteSetting(SITE_SETTING_SNAPSHOTS_KEY, snapMap);
        if (setErr) {
          throw new Error(`Failed to persist archived invoice state: ${setErr.message}`);
        }
      }
    }

    const updated: Invoice = {
      ...inv,
      status: nextStatus,
      isArchived: true,
      archivedAt: inv.archivedAt || nowIso,
    };
    await persistSnapshotEntry(inv.id, {
      orderNumber: updated.orderNumber,
      revisionNumber: updated.revisionNumber,
      status: updated.status,
      isArchived: true,
      isTestInvoice: updated.isTestInvoice,
      archivedAt: updated.archivedAt,
      voidedAt: updated.voidedAt,
      voidReason: updated.voidReason,
      totalAmount: updated.totalAmount,
      paidAmount: updated.paidAmount,
      balanceAmount: updated.balanceAmount,
      paymentStatus: updated.paymentStatus,
      paymentSnapshot: updated.paymentSnapshot,
      generatedAt: updated.generatedAt,
    });
    const list = this.getAll().map((i) => (i.id === inv.id ? updated : i));
    localStorage.setItem(INVOICES_KEY, JSON.stringify(list));
    emitAdminDataUpdated(['invoices', 'orders', 'dashboard']);
    return updated;
  },

  async restoreInvoiceSafely(idOrNumber: string): Promise<Invoice> {
    const inv = await this._findInvoiceRecord(idOrNumber);
    const nextStatus: InvoiceStatus = inv.status === 'Voided' ? 'Voided' : 'Active';

    if (isSupabaseConfigured) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to restore invoices.');
      }
      let rpcHandled = false;
      if (inv.dbId && !unavailableInvoiceRpcs.has('restore_invoice_safely')) {
        const { data, error } = await supabase.rpc('restore_invoice_safely', {
          p_invoice_id: inv.dbId,
        });
        if (!error && (data as any)?.restored) {
          rpcHandled = true;
        } else if (error && isMissingInvoiceRpc(error)) {
          unavailableInvoiceRpcs.add('restore_invoice_safely');
        } else if (error) {
          throw new Error(`Failed to restore invoice in Supabase: ${error.message}`);
        }
      }
      if (!rpcHandled) {
        const snapMap = await fetchRemoteSnapshotMap();
        const prev = snapMap[inv.id] || {};
        snapMap[inv.id] = {
          ...prev,
          status: nextStatus,
          isArchived: false,
        };
        saveLocalSnapshotMap(snapMap);
        const { error: setErr } = await upsertVerifiedSiteSetting(SITE_SETTING_SNAPSHOTS_KEY, snapMap);
        if (setErr) {
          throw new Error(`Failed to persist restored invoice state: ${setErr.message}`);
        }
      }
    }

    const updated: Invoice = {
      ...inv,
      status: nextStatus,
      isArchived: false,
    };
    await persistSnapshotEntry(inv.id, {
      orderNumber: updated.orderNumber,
      revisionNumber: updated.revisionNumber,
      status: updated.status,
      isArchived: false,
      isTestInvoice: updated.isTestInvoice,
      archivedAt: undefined,
      voidedAt: updated.voidedAt,
      voidReason: updated.voidReason,
      totalAmount: updated.totalAmount,
      paidAmount: updated.paidAmount,
      balanceAmount: updated.balanceAmount,
      paymentStatus: updated.paymentStatus,
      paymentSnapshot: updated.paymentSnapshot,
      generatedAt: updated.generatedAt,
    });
    const list = this.getAll().map((i) => (i.id === inv.id ? updated : i));
    localStorage.setItem(INVOICES_KEY, JSON.stringify(list));
    emitAdminDataUpdated(['invoices', 'orders', 'dashboard']);
    return updated;
  },

  async voidInvoiceSafely(idOrNumber: string, reason?: string): Promise<Invoice> {
    const inv = await this._findInvoiceRecord(idOrNumber);
    const cleanReason = reason?.trim() || undefined;
    const nowIso = new Date().toISOString();

    if (isSupabaseConfigured) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to void invoices.');
      }
      let rpcHandled = false;
      if (inv.dbId && !unavailableInvoiceRpcs.has('void_invoice_safely')) {
        const { data, error } = await supabase.rpc('void_invoice_safely', {
          p_invoice_id: inv.dbId,
          p_reason: cleanReason || null,
        });
        if (!error && (data as any)?.voided) {
          rpcHandled = true;
        } else if (error && isMissingInvoiceRpc(error)) {
          unavailableInvoiceRpcs.add('void_invoice_safely');
        } else if (error) {
          throw new Error(`Failed to void invoice in Supabase: ${error.message}`);
        }
      }
      if (!rpcHandled) {
        const snapMap = await fetchRemoteSnapshotMap();
        const prev = snapMap[inv.id] || {};
        snapMap[inv.id] = {
          ...prev,
          status: 'Voided',
          voidedAt: nowIso,
          voidReason: cleanReason || prev.voidReason,
        };
        saveLocalSnapshotMap(snapMap);
        const { error: setErr } = await upsertVerifiedSiteSetting(SITE_SETTING_SNAPSHOTS_KEY, snapMap);
        if (setErr) {
          throw new Error(`Failed to save voided invoice state: ${setErr.message}`);
        }
      }
    }

    const updated: Invoice = {
      ...inv,
      status: 'Voided',
      voidedAt: inv.voidedAt || nowIso,
      voidReason: cleanReason || inv.voidReason,
    };
    await persistSnapshotEntry(inv.id, {
      orderNumber: updated.orderNumber,
      revisionNumber: updated.revisionNumber,
      status: 'Voided',
      isArchived: updated.isArchived,
      isTestInvoice: updated.isTestInvoice,
      archivedAt: updated.archivedAt,
      voidedAt: updated.voidedAt,
      voidReason: updated.voidReason,
      totalAmount: updated.totalAmount,
      paidAmount: updated.paidAmount,
      balanceAmount: updated.balanceAmount,
      paymentStatus: updated.paymentStatus,
      paymentSnapshot: updated.paymentSnapshot,
      generatedAt: updated.generatedAt,
    });
    const list = this.getAll().map((i) => (i.id === inv.id ? updated : i));
    localStorage.setItem(INVOICES_KEY, JSON.stringify(list));
    emitAdminDataUpdated(['invoices', 'orders', 'dashboard', 'payments']);
    return updated;
  },

  async deleteInvoiceSafely(
    idOrNumber: string,
    options: { confirmTestCleanup?: boolean } = {}
  ): Promise<{ deleted: true; invoiceNumber: string; orderId: string }> {
    const confirmTestCleanup = Boolean(options.confirmTestCleanup);
    const inv = await this._findInvoiceRecord(idOrNumber);
    const linkedOrder = orderService.getById(inv.orderId) || (inv.orderNumber ? orderService.getById(inv.orderNumber) : undefined);

    const isDraftOrVoid = ['Draft', 'Voided', 'Cancelled'].includes(inv.status || 'Active');
    const isEligibleClean = isDraftOrVoid || Boolean(inv.isTestInvoice);
    const orderPaidAmt = linkedOrder
      ? calculateOrderPaymentSummary(linkedOrder.totalAmount, linkedOrder.payments).totalPaid
      : roundCurrency(inv.paidAmount || 0);
    const canDeleteAsTest =
      confirmTestCleanup &&
      (orderPaidAmt === 0 || !linkedOrder || linkedOrder.status === 'Pending' || linkedOrder.status === 'Cancelled' || Boolean(linkedOrder.isTestOrder));

    if (!isEligibleClean && !canDeleteAsTest) {
      throw new Error(
        `ISSUED_INVOICE_PROTECTED: Invoice ${inv.id} is an active issued invoice (${inv.status || 'Active'}). Void or Archive it instead of deleting, or explicitly confirm test-invoice cleanup.`
      );
    }

    if (isSupabaseConfigured) {
      if (!(await hasAuthenticatedSession())) {
        throw new Error('Admin authentication required to delete invoices from Supabase.');
      }
      if (inv.dbId) {
        let deletedConfirmed = false;
        if (!unavailableInvoiceRpcs.has('delete_invoice_safely')) {
          const { data, error } = await supabase.rpc('delete_invoice_safely', {
            p_invoice_id: inv.dbId,
            p_confirm_test_cleanup: confirmTestCleanup,
          });
          if (!error && (data as any)?.deleted) {
            deletedConfirmed = true;
          } else if (error && isMissingInvoiceRpc(error)) {
            unavailableInvoiceRpcs.add('delete_invoice_safely');
          } else if (error) {
            throw new Error(`Failed to delete invoice in Supabase: ${error.message}`);
          }
        }

        if (!deletedConfirmed) {
          const { data: deletedRows, error: delErr } = await supabase
            .from('invoices')
            .delete()
            .eq('id', inv.dbId)
            .select('id');
          if (delErr) {
            throw new Error(`Failed to delete invoice from Supabase: ${delErr.message}`);
          }
          if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
            throw new Error('Invoice could not be deleted in Supabase (0 rows affected). Verify admin permissions.');
          }
        }
      }

      const snapMap = await fetchRemoteSnapshotMap();
      if (snapMap[inv.id]) {
        delete snapMap[inv.id];
        saveLocalSnapshotMap(snapMap);
        await upsertVerifiedSiteSetting(SITE_SETTING_SNAPSHOTS_KEY, snapMap).catch(() => {});
      }
    } else {
      const snapMap = getLocalSnapshotMap();
      if (snapMap[inv.id]) {
        delete snapMap[inv.id];
        saveLocalSnapshotMap(snapMap);
      }
    }

    const remainingInvoices = this.getAll().filter((i) => i.id !== inv.id && i.dbId !== inv.dbId);
    localStorage.setItem(INVOICES_KEY, JSON.stringify(remainingInvoices));

    // If order has zero remaining invoices locally, clear stale cached invoiceGenerated flag cleanly
    const stillHasInv = remainingInvoices.some(
      (i) => i.orderId === inv.orderId || (inv.orderNumber && i.orderNumber === inv.orderNumber)
    );
    if (!stillHasInv && linkedOrder) {
      const cachedOrders = orderService.getAll().map((o) =>
        o.id === linkedOrder.id ? { ...o, invoiceGenerated: false } : o
      );
      localStorage.setItem('annapoorna_orders', JSON.stringify(cachedOrders));
    }

    emitAdminDataUpdated(['invoices', 'orders', 'dashboard', 'customers']);
    return {
      deleted: true,
      invoiceNumber: inv.id,
      orderId: inv.orderId,
    };
  },
};

// Initial background sync
if (typeof window !== 'undefined' && isSupabaseConfigured) {
  setTimeout(() => {
    invoiceService.syncFromSupabase().catch(() => {});
  }, 2400);
}
