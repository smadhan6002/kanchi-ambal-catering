/**
 * Lightweight cross-module synchronization bus for the Admin Portal.
 * Triggers immediate data refreshes across Dashboard, Orders, Customers, Leads,
 * Kitchen Order Sheets, Payments & Revenue, Invoices, and Customer Messages.
 */
export type AdminSyncScope =
  | 'dashboard'
  | 'orders'
  | 'customers'
  | 'leads'
  | 'kitchen'
  | 'payments'
  | 'invoices'
  | 'messages';

const ADMIN_SYNC_EVENT = 'kanchi:admin-data-updated';

export function emitAdminDataUpdated(scopes: AdminSyncScope[]): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(
      new CustomEvent<{ scopes: AdminSyncScope[] }>(ADMIN_SYNC_EVENT, {
        detail: { scopes },
      })
    );
  } catch {
    // Ignore SSR/test environments without CustomEvent constructor
  }
}

export function subscribeAdminDataUpdated(
  watchScopes: AdminSyncScope[],
  onSync: () => void
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const listener = (evt: Event) => {
    const custom = evt as CustomEvent<{ scopes?: AdminSyncScope[] }>;
    const emitted = custom.detail?.scopes;
    if (!emitted || emitted.some((s) => watchScopes.includes(s))) {
      onSync();
    }
  };
  window.addEventListener(ADMIN_SYNC_EVENT, listener);
  return () => window.removeEventListener(ADMIN_SYNC_EVENT, listener);
}
