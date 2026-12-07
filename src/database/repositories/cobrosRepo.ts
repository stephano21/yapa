import { db } from '../drizzle/client';
import { cobros } from '../drizzle/schema';
import { and, eq, sql } from 'drizzle-orm';
import { getFechaHoraLocalParaDb } from '../../utils/dateLocal';
import { getCurrentTenantId } from '../tenantContext';

export type Cobro = typeof cobros.$inferSelect;

export type MetodoPagoCobro = 'Efectivo' | 'Transferencia';

export const cobrosRepo = {
  /** Solo los cobros en efectivo entran al cajón (cuentan en el arqueo del turno). */
  registrar: (
    clienteId: number,
    monto: number,
    opciones?: { metodoPago?: MetodoPagoCobro; cajaSesionId?: number | null }
  ): Promise<number> =>
    db
      .insert(cobros)
      .values({
        clienteId,
        tenantId: getCurrentTenantId(),
        monto,
        metodoPago: opciones?.metodoPago ?? 'Efectivo',
        cajaSesionId: opciones?.cajaSesionId ?? null,
        fecha: getFechaHoraLocalParaDb(),
        dirty: 1,
        createdAt: sql`(datetime('now'))` as unknown as string,
      })
      .returning({ id: cobros.id })
      .then((r) => r[0].id),

  getPorCliente: (clienteId: number): Promise<Cobro[]> =>
    db.select().from(cobros).where(and(eq(cobros.clienteId, clienteId), eq(cobros.tenantId, getCurrentTenantId()))),

  getTotalPorCliente: async (clienteId: number): Promise<number> => {
    const tid = getCurrentTenantId();
    const r = db.all(sql`SELECT COALESCE(SUM(monto), 0) as total FROM cobros WHERE cliente_id = ${clienteId} AND tenant_id = ${tid}`);
    return (r[0] as { total: number })?.total ?? 0;
  },

  getDirty: (): Promise<Cobro[]> =>
    db.select().from(cobros).where(and(eq(cobros.tenantId, getCurrentTenantId()), eq(cobros.dirty, 1))),

  marcarSynced: (id: number, remoteId: string): Promise<void> =>
    db
      .update(cobros)
      .set({ dirty: 0, remoteId, syncedAt: sql`(datetime('now'))` as unknown as string })
      .where(and(eq(cobros.id, id), eq(cobros.tenantId, getCurrentTenantId())))
      .then(() => undefined),
};
