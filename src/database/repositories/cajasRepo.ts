import AsyncStorage from '@react-native-async-storage/async-storage';
import { and, desc, eq, isNull, isNotNull, sql } from 'drizzle-orm';
import { db } from '../drizzle/client';
import { cajas, cajaSesiones, cobros, movimientosCaja, pagosProveedor, ventas } from '../drizzle/schema';
import { getFechaHoraLocalParaDb } from '../../utils/dateLocal';
import { getCurrentTenantId } from '../tenantContext';

export type Caja = typeof cajas.$inferSelect;
export type CajaSesion = typeof cajaSesiones.$inferSelect;
export type MovimientoCaja = typeof movimientosCaja.$inferSelect;
export type TipoMovimientoCaja = 'Ingreso' | 'Retiro' | 'Gasto';

/**
 * Arqueo calculado con lo que hay en este teléfono:
 * esperado = fondo + ventas cobradas en efectivo (los reversos restan solos) + cobros en efectivo
 *          + ingresos − pagos a proveedor en efectivo − retiros − gastos.
 * El Vendedor nunca lo ve (arqueo ciego); el número oficial es el del servidor.
 */
export type ArqueoLocal = {
  montoApertura: number;
  ventasEfectivo: number;
  ventasTransferencia: number;
  ventasFiado: number;
  cobrosEfectivo: number;
  cobrosTransferencia: number;
  pagosEfectivo: number;
  ingresos: number;
  retiros: number;
  gastos: number;
  esperado: number;
};

/** Marca de "turno adoptado cuyo local_id en el servidor todavía no conocemos". */
const ORIGEN_DESCONOCIDO = -1;

/** Turno en uso en ESTE teléfono, por negocio. Las ventas/cobros/pagos nuevos se atan a él. */
const keySesionActual = () => `yapa_caja_sesion_actual_${getCurrentTenantId()}`;

async function getSesion(id: number): Promise<CajaSesion | null> {
  return db
    .select()
    .from(cajaSesiones)
    .where(and(eq(cajaSesiones.id, id), eq(cajaSesiones.tenantId, getCurrentTenantId())))
    .then((r) => r[0] ?? null);
}

export const cajasRepo = {
  // ─────────────── Cajas (solo llegan por pull) ───────────────

  getActivas: (): Promise<Caja[]> =>
    db
      .select()
      .from(cajas)
      .where(and(eq(cajas.tenantId, getCurrentTenantId()), eq(cajas.activa, 1)))
      .orderBy(cajas.nombre),

  /** true si el negocio usa cajas: entonces no se puede vender sin un turno abierto. */
  hayCajasConfiguradas: async (): Promise<boolean> => {
    const r = await db
      .select({ id: cajas.id })
      .from(cajas)
      .where(and(eq(cajas.tenantId, getCurrentTenantId()), eq(cajas.activa, 1)))
      .limit(1);
    return r.length > 0;
  },

  getNombre: async (cajaRemoteId: string): Promise<string> => {
    const r = await db
      .select({ nombre: cajas.nombre })
      .from(cajas)
      .where(and(eq(cajas.remoteId, cajaRemoteId), eq(cajas.tenantId, getCurrentTenantId())))
      .then((x) => x[0] ?? null);
    return r?.nombre ?? 'Caja';
  },

  upsertDesdePull: async (item: {
    id: string;
    nombre: string;
    monto_apertura_sugerido: number;
    activa: boolean;
    sesion_abierta_id?: string | null;
    updated_at: string;
  }): Promise<void> => {
    const tid = getCurrentTenantId();
    const values = {
      nombre: item.nombre,
      montoAperturaSugerido: item.monto_apertura_sugerido,
      activa: item.activa ? 1 : 0,
      sesionAbiertaRemoteId: item.sesion_abierta_id ?? null,
      updatedAt: item.updated_at,
    };
    const existing = await db
      .select({ id: cajas.id })
      .from(cajas)
      .where(and(eq(cajas.remoteId, item.id), eq(cajas.tenantId, tid)))
      .then((r) => r[0] ?? null);
    if (existing) await db.update(cajas).set(values).where(eq(cajas.id, existing.id));
    else await db.insert(cajas).values({ ...values, tenantId: tid, remoteId: item.id });
  },

  // ─────────────── Turno actual de este teléfono ───────────────

  /** Turno en uso en este teléfono, si sigue abierto (y no fue rechazado por el servidor). */
  getSesionActual: async (): Promise<CajaSesion | null> => {
    let raw: string | null = null;
    try {
      raw = await AsyncStorage.getItem(keySesionActual());
    } catch {
      return null;
    }
    const id = raw ? Number(raw) : NaN;
    if (!Number.isFinite(id)) return null;
    const s = await getSesion(id);
    if (!s || s.cerradaAt || s.syncError) return null;
    return s;
  },

  getSesionActualId: async (): Promise<number | null> => (await cajasRepo.getSesionActual())?.id ?? null,

  /** Abre un turno nuevo en este teléfono (offline) y lo deja como el turno actual. */
  abrir: async (cajaRemoteId: string, montoApertura: number): Promise<number> => {
    if (!Number.isFinite(montoApertura) || montoApertura < 0) throw new Error('Monto de apertura inválido');
    const id = await db
      .insert(cajaSesiones)
      .values({
        tenantId: getCurrentTenantId(),
        cajaRemoteId,
        montoApertura,
        abiertaAt: getFechaHoraLocalParaDb(),
        dirty: 1,
      })
      .returning({ id: cajaSesiones.id })
      .then((r) => r[0].id);
    await AsyncStorage.setItem(keySesionActual(), String(id));
    return id;
  },

  /** Usa en este teléfono un turno que ya está abierto (abierto en otro teléfono, llegó por pull). */
  unirse: async (sesionLocalId: number): Promise<void> => {
    await AsyncStorage.setItem(keySesionActual(), String(sesionLocalId));
  },

  /** Turno abierto (conocido localmente) de una caja, sea de este teléfono o de otro. */
  getAbiertaDeCaja: (cajaRemoteId: string): Promise<CajaSesion | null> =>
    db
      .select()
      .from(cajaSesiones)
      .where(
        and(
          eq(cajaSesiones.tenantId, getCurrentTenantId()),
          eq(cajaSesiones.cajaRemoteId, cajaRemoteId),
          isNull(cajaSesiones.cerradaAt),
          isNull(cajaSesiones.syncError)
        )
      )
      .orderBy(desc(cajaSesiones.abiertaAt))
      .then((r) => r[0] ?? null),

  /** Cierra el turno con el efectivo contado. Sube en el próximo sync. */
  cerrar: async (sesionId: number, montoContado: number, nota: string | null): Promise<void> => {
    if (!Number.isFinite(montoContado) || montoContado < 0) throw new Error('Monto contado inválido');
    await db
      .update(cajaSesiones)
      .set({
        cerradaAt: getFechaHoraLocalParaDb(),
        montoContado,
        notaCierre: nota?.trim() || null,
        dirty: 1,
        updatedAt: sql`(datetime('now'))` as unknown as string,
      })
      .where(and(eq(cajaSesiones.id, sesionId), eq(cajaSesiones.tenantId, getCurrentTenantId())));
    try {
      await AsyncStorage.removeItem(keySesionActual());
    } catch {
      // el getSesionActual igual descarta turnos cerrados
    }
  },

  getSesion,

  getHistorial: (limite = 20): Promise<CajaSesion[]> =>
    db
      .select()
      .from(cajaSesiones)
      .where(and(eq(cajaSesiones.tenantId, getCurrentTenantId()), isNotNull(cajaSesiones.cerradaAt)))
      .orderBy(desc(cajaSesiones.cerradaAt))
      .limit(limite),

  // ─────────────── Movimientos ───────────────

  registrarMovimiento: (input: { sesionId: number; tipo: TipoMovimientoCaja; monto: number; concepto: string }): Promise<number> => {
    if (!Number.isFinite(input.monto) || input.monto <= 0) throw new Error('Monto inválido');
    if (!input.concepto.trim()) throw new Error('Falta el concepto');
    return db
      .insert(movimientosCaja)
      .values({
        tenantId: getCurrentTenantId(),
        cajaSesionId: input.sesionId,
        tipo: input.tipo,
        monto: input.monto,
        concepto: input.concepto.trim(),
        fecha: getFechaHoraLocalParaDb(),
        dirty: 1,
      })
      .returning({ id: movimientosCaja.id })
      .then((r) => r[0].id);
  },

  getMovimientos: (sesionId: number): Promise<MovimientoCaja[]> =>
    db
      .select()
      .from(movimientosCaja)
      .where(and(eq(movimientosCaja.cajaSesionId, sesionId), eq(movimientosCaja.tenantId, getCurrentTenantId())))
      .orderBy(desc(movimientosCaja.fecha)),

  // ─────────────── Arqueo local ───────────────

  calcularArqueoLocal: async (sesion: CajaSesion): Promise<ArqueoLocal> => {
    const tid = getCurrentTenantId();
    const sid = sesion.id;
    const vs = (await db.all(sql`
      SELECT total, metodo_pago, estado FROM ${ventas} WHERE caja_sesion_id = ${sid} AND tenant_id = ${tid}
    `)) as { total: number; metodo_pago: string; estado: string | null }[];
    const cs = (await db.all(sql`
      SELECT monto, metodo_pago FROM ${cobros} WHERE caja_sesion_id = ${sid} AND tenant_id = ${tid}
    `)) as { monto: number; metodo_pago: string }[];
    const ps = (await db.all(sql`
      SELECT monto, metodo_pago FROM ${pagosProveedor} WHERE caja_sesion_id = ${sid} AND tenant_id = ${tid}
    `)) as { monto: number; metodo_pago: string }[];
    const ms = (await db.all(sql`
      SELECT monto, tipo FROM ${movimientosCaja} WHERE caja_sesion_id = ${sid} AND tenant_id = ${tid}
    `)) as { monto: number; tipo: string }[];

    const a: ArqueoLocal = {
      montoApertura: sesion.montoApertura,
      ventasEfectivo: 0,
      ventasTransferencia: 0,
      ventasFiado: 0,
      cobrosEfectivo: 0,
      cobrosTransferencia: 0,
      pagosEfectivo: 0,
      ingresos: 0,
      retiros: 0,
      gastos: 0,
      esperado: 0,
    };
    for (const v of vs) {
      if (v.estado === 'fiado') a.ventasFiado += v.total;
      else if (v.metodo_pago === 'Efectivo') a.ventasEfectivo += v.total;
      else a.ventasTransferencia += v.total;
    }
    for (const c of cs) {
      if (c.metodo_pago === 'Efectivo') a.cobrosEfectivo += c.monto;
      else a.cobrosTransferencia += c.monto;
    }
    for (const p of ps) if (p.metodo_pago === 'Efectivo') a.pagosEfectivo += p.monto;
    for (const m of ms) {
      if (m.tipo === 'Ingreso') a.ingresos += m.monto;
      else if (m.tipo === 'Retiro') a.retiros += m.monto;
      else if (m.tipo === 'Gasto') a.gastos += m.monto;
    }
    a.esperado = a.montoApertura + a.ventasEfectivo + a.cobrosEfectivo + a.ingresos - a.pagosEfectivo - a.retiros - a.gastos;
    return a;
  },

  // ─────────────── Sync ───────────────

  /** Turnos abiertos en este teléfono que el servidor todavía no conoce. */
  getAperturasPendientes: (): Promise<CajaSesion[]> =>
    db
      .select()
      .from(cajaSesiones)
      .where(
        and(
          eq(cajaSesiones.tenantId, getCurrentTenantId()),
          eq(cajaSesiones.dirty, 1),
          isNull(cajaSesiones.remoteId),
          isNull(cajaSesiones.syncError)
        )
      ),

  /** Turnos ya conocidos por el servidor que se cerraron en este teléfono y falta subir el cierre. */
  getCierresPendientes: (): Promise<CajaSesion[]> =>
    db
      .select()
      .from(cajaSesiones)
      .where(
        and(
          eq(cajaSesiones.tenantId, getCurrentTenantId()),
          eq(cajaSesiones.dirty, 1),
          isNotNull(cajaSesiones.remoteId),
          isNotNull(cajaSesiones.cerradaAt),
          sql`COALESCE(${cajaSesiones.origenLocalId}, 0) <> ${ORIGEN_DESCONOCIDO}`
        )
      ),

  getDirty: (): Promise<CajaSesion[]> =>
    db
      .select()
      .from(cajaSesiones)
      .where(and(eq(cajaSesiones.tenantId, getCurrentTenantId()), eq(cajaSesiones.dirty, 1), isNull(cajaSesiones.syncError))),

  /**
   * La apertura llegó al servidor. Si ya se cerró localmente, el cierre queda pendiente (dirty).
   * `adoptada` = el servidor ya tenía un turno abierto en esa caja (de otro teléfono) y este se sumó:
   * el servidor no conoce nuestro local_id, así que el cierre espera a que el pull traiga el suyo.
   */
  marcarAperturaSynced: async (id: number, remoteId: string, adoptada = false): Promise<void> => {
    const s = await getSesion(id);
    if (!s) return;
    await db
      .update(cajaSesiones)
      .set({ remoteId, dirty: s.cerradaAt ? 1 : 0, ...(adoptada ? { origenLocalId: ORIGEN_DESCONOCIDO } : {}) })
      .where(eq(cajaSesiones.id, id));
  },

  marcarCierreSynced: (id: number): Promise<void> =>
    db
      .update(cajaSesiones)
      .set({ dirty: 0 })
      .where(and(eq(cajaSesiones.id, id), eq(cajaSesiones.tenantId, getCurrentTenantId())))
      .then(() => undefined),

  /** El servidor no aceptó la apertura (ej. caja inactiva): sus transacciones suben sin turno. */
  marcarRechazada: (id: number, error: string): Promise<void> =>
    db
      .update(cajaSesiones)
      .set({ syncError: error, dirty: 0 })
      .where(and(eq(cajaSesiones.id, id), eq(cajaSesiones.tenantId, getCurrentTenantId())))
      .then(() => undefined),

  /**
   * Cómo referenciar un turno local al subir una transacción:
   * - `{ remoteId }`: el servidor ya lo conoce.
   * - `{ sinTurno: true }`: fue rechazado o no hay turno → la transacción sube sin caja.
   * - `{ esperar: true }`: todavía no subió la apertura → la transacción espera al próximo ciclo.
   */
  referenciaParaPush: async (
    sesionId: number | null
  ): Promise<{ remoteId: string } | { sinTurno: true } | { esperar: true }> => {
    if (sesionId == null) return { sinTurno: true };
    const s = await getSesion(sesionId);
    if (!s || s.syncError) return { sinTurno: true };
    if (s.remoteId) return { remoteId: s.remoteId };
    return { esperar: true };
  },

  getMovimientosDirty: (): Promise<MovimientoCaja[]> =>
    db
      .select()
      .from(movimientosCaja)
      .where(and(eq(movimientosCaja.tenantId, getCurrentTenantId()), eq(movimientosCaja.dirty, 1))),

  marcarMovimientoSynced: (id: number, remoteId: string | null): Promise<void> =>
    db
      .update(movimientosCaja)
      .set({ dirty: 0, remoteId, syncedAt: sql`(datetime('now'))` as unknown as string })
      .where(and(eq(movimientosCaja.id, id), eq(movimientosCaja.tenantId, getCurrentTenantId())))
      .then(() => undefined),

  /** Fusiona un turno del pull: actualiza los datos del servidor o lo crea si se abrió en otro teléfono. */
  upsertSesionDesdePull: async (item: {
    id: string;
    local_id?: number | null;
    caja_id: string;
    abierta_por_user_id: string;
    abierta_at: string;
    monto_apertura: number;
    cerrada_at?: string | null;
    monto_contado?: number | null;
    monto_esperado?: number | null;
    diferencia?: number | null;
    nota_cierre?: string | null;
    updated_at: string;
  }): Promise<void> => {
    const tid = getCurrentTenantId();
    const existing = await db
      .select()
      .from(cajaSesiones)
      .where(and(eq(cajaSesiones.remoteId, item.id), eq(cajaSesiones.tenantId, tid)))
      .then((r) => r[0] ?? null);

    const cerradaAt = item.cerrada_at ? getFechaHoraLocalParaDb(new Date(item.cerrada_at)) : null;
    if (existing) {
      // Turno al que este teléfono se sumó: ahora sí sabemos con qué local_id lo conoce el servidor.
      if (existing.origenLocalId === ORIGEN_DESCONOCIDO && item.local_id != null) {
        await db.update(cajaSesiones).set({ origenLocalId: item.local_id }).where(eq(cajaSesiones.id, existing.id));
      }
      // Un cierre local sin subir manda: el servidor todavía no lo conoce.
      if (existing.dirty === 1) {
        await db
          .update(cajaSesiones)
          .set({ montoEsperado: item.monto_esperado ?? null, diferencia: item.diferencia ?? null })
          .where(eq(cajaSesiones.id, existing.id));
        return;
      }
      await db
        .update(cajaSesiones)
        .set({
          cerradaAt,
          montoContado: item.monto_contado ?? null,
          notaCierre: item.nota_cierre ?? null,
          montoEsperado: item.monto_esperado ?? null,
          diferencia: item.diferencia ?? null,
          updatedAt: item.updated_at,
        })
        .where(eq(cajaSesiones.id, existing.id));
      return;
    }

    await db.insert(cajaSesiones).values({
      tenantId: tid,
      cajaRemoteId: item.caja_id,
      montoApertura: item.monto_apertura,
      abiertaAt: getFechaHoraLocalParaDb(new Date(item.abierta_at)),
      cerradaAt,
      montoContado: item.monto_contado ?? null,
      notaCierre: item.nota_cierre ?? null,
      montoEsperado: item.monto_esperado ?? null,
      diferencia: item.diferencia ?? null,
      abiertaPorUserId: item.abierta_por_user_id,
      origenLocalId: item.local_id ?? null,
      remoteId: item.id,
      updatedAt: item.updated_at,
      dirty: 0,
    });
  },

  /** Id local de un turno a partir de su id remoto (para enlazar ventas/cobros/pagos que llegan por pull). */
  findLocalIdByRemote: async (remoteId: string | null | undefined): Promise<number | null> => {
    if (!remoteId) return null;
    const r = await db
      .select({ id: cajaSesiones.id })
      .from(cajaSesiones)
      .where(and(eq(cajaSesiones.remoteId, remoteId), eq(cajaSesiones.tenantId, getCurrentTenantId())))
      .then((x) => x[0] ?? null);
    return r?.id ?? null;
  },
};
