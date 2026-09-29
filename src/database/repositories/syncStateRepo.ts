import { db } from '../drizzle/client';
import { syncState } from '../drizzle/schema';
import { and, eq } from 'drizzle-orm';
import { getCurrentTenantId } from '../tenantContext';

export type SyncStateRow = {
  lastCursor: string | null;
  lastPulledAt: string | null;
};

/** Guarda el punto de retomo de cada recurso "pulleable" (productos/clientes/unidades/ventas/cobros), por tenant. */
export const syncStateRepo = {
  get: async (resource: string): Promise<SyncStateRow> => {
    const tid = getCurrentTenantId();
    const row = await db
      .select()
      .from(syncState)
      .where(and(eq(syncState.tenantId, tid), eq(syncState.resource, resource)))
      .then((r) => r[0] ?? null);
    return { lastCursor: row?.lastCursor ?? null, lastPulledAt: row?.lastPulledAt ?? null };
  },

  /** Cursor de una página en curso (permite retomar un pull interrumpido a mitad de paginación). */
  setCursor: async (resource: string, cursor: string | null): Promise<void> => {
    const tid = getCurrentTenantId();
    await db
      .insert(syncState)
      .values({ tenantId: tid, resource, lastCursor: cursor })
      .onConflictDoUpdate({ target: [syncState.tenantId, syncState.resource], set: { lastCursor: cursor } });
  },

  /** Marca de agua incremental: se actualiza solo cuando un pull termina de recorrer todas las páginas. */
  setLastPulledAt: async (resource: string, lastPulledAt: string): Promise<void> => {
    const tid = getCurrentTenantId();
    await db
      .insert(syncState)
      .values({ tenantId: tid, resource, lastCursor: null, lastPulledAt })
      .onConflictDoUpdate({ target: [syncState.tenantId, syncState.resource], set: { lastCursor: null, lastPulledAt } });
  },

  /** Fuerza que el próximo pull de este recurso vuelva a traer todo desde cero (paginado completo). */
  reset: async (resource: string): Promise<void> => {
    const tid = getCurrentTenantId();
    await db
      .insert(syncState)
      .values({ tenantId: tid, resource, lastCursor: null, lastPulledAt: null })
      .onConflictDoUpdate({ target: [syncState.tenantId, syncState.resource], set: { lastCursor: null, lastPulledAt: null } });
  },
};
