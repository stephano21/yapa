import { db } from '../drizzle/client';
import { ventas, ventaDetalle, productos } from '../drizzle/schema';
import { eq, sql, and } from 'drizzle-orm';
import { getFechaHoraLocalParaDb, getFechaLocalYYYYMMDD } from '../../utils/dateLocal';
import { getCurrentTenantId } from '../tenantContext';

export type VentaLineaParaPush = {
  localId: number;
  descripcion: string;
  cantidad: number;
  precioUnitario: number;
  subtotal: number;
  productoLocalId: number | null;
  productoRemoteId: string | null;
};

export type VentaParaPush = {
  id: number;
  fecha: string;
  total: number;
  metodoPago: string;
  estado: string | null;
  clienteId: number | null;
  cajaSesionId: number | null;
  lineas: VentaLineaParaPush[];
};

export type Venta = typeof ventas.$inferSelect;
export type VentaDetalleRow = typeof ventaDetalle.$inferSelect;

export type ItemVentaInput = {
  nombre: string;
  cantidad: number;
  precio: number;
  productoId?: number;
};

export type ComprobanteVenta = {
  id: number;
  fecha: string;
  total: number;
  metodoPago: string;
  /** Id remoto en Pulse (null = todavía no se sincronizó, no se puede reversar). */
  remoteId: string | null;
  /** No nulo = este comprobante ES un reverso de otra venta — no se puede volver a reversar. */
  reversaDeVentaId: string | null;
  motivoReverso: string | null;
  items: {
    descripcion: string;
    cantidad: number;
    precio_unitario: number;
    subtotal: number;
    remoteId: string | null;
  }[];
};

export type ResumenVentas = {
  totalVentas: number;
  totalCobrado: number;
  porMetodo: Record<string, number>;
  cantidadVentas: number;
};

export const ventasRepo = {
  registrarConDetalle: (
    total: number,
    metodoPago: string,
    items: ItemVentaInput[],
    opciones?: { esFiado?: boolean; clienteId?: number; cajaSesionId?: number | null }
  ): Promise<ComprobanteVenta> => {
    const tid = getCurrentTenantId();
    return db.transaction(async (tx) => {
      const fecha = getFechaHoraLocalParaDb();
      const estado = opciones?.esFiado ? 'fiado' : 'cobrado';
      const clienteId =
        opciones?.esFiado && opciones?.clienteId != null ? opciones.clienteId : null;

      const [{ ventaId }] = await tx
        .insert(ventas)
        .values({ fecha, total, metodoPago, estado, clienteId, tenantId: tid, cajaSesionId: opciones?.cajaSesionId ?? null })
        .returning({ ventaId: ventas.id });

      for (const it of items) {
        const subtotal = it.precio * it.cantidad;
        const productoId =
          it.productoId != null && it.productoId > 0 ? it.productoId : null;

        await tx.insert(ventaDetalle).values({
          ventaId,
          tenantId: tid,
          productoId,
          descripcion: it.nombre,
          cantidad: it.cantidad,
          precioUnitario: it.precio,
          subtotal,
        });

        if (productoId) {
          await tx
            .update(productos)
            .set({
              stock: sql`MAX(0, COALESCE(${productos.stock}, 0) - ${it.cantidad})` as unknown as number,
            })
            .where(and(eq(productos.id, productoId), eq(productos.tenantId, tid)));
        }
      }

      return {
        id: ventaId,
        fecha,
        total,
        metodoPago,
        remoteId: null,
        reversaDeVentaId: null,
        motivoReverso: null,
        items: items.map((it) => ({
          descripcion: it.nombre,
          cantidad: it.cantidad,
          precio_unitario: it.precio,
          subtotal: it.precio * it.cantidad,
          remoteId: null,
        })),
      };
    });
  },

  getHoy: (): Promise<{ total: number; metodoPago: string; estado: string | null }[]> => {
    const hoy = getFechaLocalYYYYMMDD();
    return db
      .select({
        total: ventas.total,
        metodoPago: ventas.metodoPago,
        estado: ventas.estado,
      })
      .from(ventas)
      .where(and(eq(ventas.tenantId, getCurrentTenantId()), sql`date(${ventas.fecha}) = ${hoy}`));
  },

  getDelDiaConId: async (
    fecha?: string
  ): Promise<{ id: number; fecha: string; total: number; metodo_pago: string; vendedor_email: string | null; vendedor_nombre: string | null }[]> => {
    const dia = fecha ?? getFechaLocalYYYYMMDD();
    const tid = getCurrentTenantId();
    const rows = db.all(sql`
      SELECT id, fecha, total, metodo_pago, vendedor_email, vendedor_nombre
      FROM ventas
      WHERE date(fecha) = ${dia} AND tenant_id = ${tid}
      ORDER BY fecha DESC
    `);
    return rows as { id: number; fecha: string; total: number; metodo_pago: string; vendedor_email: string | null; vendedor_nombre: string | null }[];
  },

  getFiadasPorCliente: (
    clienteId: number
  ): Promise<{ id: number; fecha: string; total: number }[]> =>
    db
      .select({ id: ventas.id, fecha: ventas.fecha, total: ventas.total })
      .from(ventas)
      .where(
        and(
          eq(ventas.clienteId, clienteId),
          eq(ventas.tenantId, getCurrentTenantId()),
          sql`COALESCE(${ventas.estado}, 'cobrado') = 'fiado'`
        )
      )
      .orderBy(sql`${ventas.fecha} DESC`),

  getComprobantePorId: async (ventaId: number): Promise<ComprobanteVenta | null> => {
    const tid = getCurrentTenantId();
    const venta = await db
      .select()
      .from(ventas)
      .where(and(eq(ventas.id, ventaId), eq(ventas.tenantId, tid)))
      .then((r) => r[0] ?? null);
    if (!venta) return null;

    const items = await db
      .all(sql`
        SELECT descripcion, cantidad, precio_unitario, subtotal, remote_id as remoteId
        FROM venta_detalle
        WHERE venta_id = ${ventaId} AND tenant_id = ${tid}
        ORDER BY id
      `) as { descripcion: string; cantidad: number; precio_unitario: number; subtotal: number; remoteId: string | null }[];

    return {
      id: venta.id,
      fecha: venta.fecha,
      total: venta.total,
      metodoPago: venta.metodoPago,
      remoteId: venta.remoteId,
      reversaDeVentaId: venta.reversaDeVentaId,
      motivoReverso: venta.motivoReverso,
      items,
    };
  },

  /**
   * Cuánto queda pendiente de reversar por cada línea (remote_id) de una venta ya sincronizada,
   * restando lo ya cubierto por reversos previos (ventas ya conocidas localmente con
   * reversa_de_venta_id = ventaRemoteId). Si una línea no aparece acá, no tiene nada reversado.
   */
  getCantidadesReversadas: async (ventaRemoteId: string): Promise<Record<string, number>> => {
    const tid = getCurrentTenantId();
    const rows = await db.all(sql`
      SELECT vd.reversa_de_venta_linea_id as lineaId, SUM(vd.cantidad) as cantidad
      FROM venta_detalle vd
      JOIN ventas v ON v.id = vd.venta_id AND v.tenant_id = vd.tenant_id
      WHERE v.reversa_de_venta_id = ${ventaRemoteId} AND v.tenant_id = ${tid}
      GROUP BY vd.reversa_de_venta_linea_id
    `) as { lineaId: string | null; cantidad: number }[];

    const out: Record<string, number> = {};
    for (const r of rows) {
      if (r.lineaId == null) continue;
      out[r.lineaId] = -r.cantidad; // las líneas de un reverso quedan en negativo
    }
    return out;
  },

  getResumenPorFecha: async (
    fecha: string
  ): Promise<ResumenVentas & { totalFiadoPendiente: number }> => {
    const tid = getCurrentTenantId();
    const rows = await db
      .all(sql`
        SELECT total, metodo_pago, COALESCE(estado, 'cobrado') as estado
        FROM ventas
        WHERE date(fecha) = ${fecha} AND tenant_id = ${tid}
      `) as { total: number; metodo_pago: string; estado: string }[];

    const totalVentas = rows.reduce((s, v) => s + v.total, 0);
    const totalCobrado = rows
      .filter((v) => v.estado === 'cobrado')
      .reduce((s, v) => s + v.total, 0);
    const porMetodo: Record<string, number> = {};
    rows.forEach((v) => {
      porMetodo[v.metodo_pago] = (porMetodo[v.metodo_pago] ?? 0) + v.total;
    });

    return {
      totalVentas,
      totalCobrado,
      porMetodo,
      cantidadVentas: rows.length,
      totalFiadoPendiente: totalVentas - totalCobrado,
    };
  },

  getDiasConVentas: async (
    limite: number
  ): Promise<{ fecha: string; totalVentas: number; cantidadVentas: number }[]> => {
    const hoy = getFechaLocalYYYYMMDD();
    const tid = getCurrentTenantId();
    const rows = await db.all(sql`
      SELECT date(fecha) as fecha, SUM(total) as total, COUNT(*) as count
      FROM ventas
      WHERE date(fecha) != ${hoy} AND tenant_id = ${tid}
      GROUP BY date(fecha)
      ORDER BY fecha DESC
      LIMIT ${limite}
    `) as { fecha: string; total: number; count: number }[];

    return rows.map((r) => ({
      fecha: r.fecha,
      totalVentas: r.total,
      cantidadVentas: r.count,
    }));
  },

  getDirty: (): Promise<Venta[]> =>
    db.select().from(ventas).where(and(eq(ventas.tenantId, getCurrentTenantId()), eq(ventas.dirty, 1))),

  getDirtyDetalle: (ventaId: number): Promise<VentaDetalleRow[]> =>
    db
      .select()
      .from(ventaDetalle)
      .where(and(eq(ventaDetalle.ventaId, ventaId), eq(ventaDetalle.tenantId, getCurrentTenantId()))),

  /** Ventas pendientes de enviar a Pulse, con sus líneas y el remote_id del producto (si ya se sincronizó). */
  getPendientesParaPush: async (): Promise<VentaParaPush[]> => {
    const tid = getCurrentTenantId();
    const ventasRows = await db.select().from(ventas).where(and(eq(ventas.tenantId, tid), eq(ventas.dirty, 1))).orderBy(ventas.id);
    const out: VentaParaPush[] = [];
    for (const v of ventasRows) {
      const lineas = (await db
        .select({
          localId: ventaDetalle.id,
          descripcion: ventaDetalle.descripcion,
          cantidad: ventaDetalle.cantidad,
          precioUnitario: ventaDetalle.precioUnitario,
          subtotal: ventaDetalle.subtotal,
          productoLocalId: ventaDetalle.productoId,
          productoRemoteId: productos.remoteId,
        })
        .from(ventaDetalle)
        .leftJoin(productos, eq(ventaDetalle.productoId, productos.id))
        .where(and(eq(ventaDetalle.ventaId, v.id), eq(ventaDetalle.tenantId, tid)))
        .orderBy(ventaDetalle.id)) as VentaLineaParaPush[];

      out.push({
        id: v.id,
        fecha: v.fecha,
        total: v.total,
        metodoPago: v.metodoPago,
        estado: v.estado,
        clienteId: v.clienteId,
        cajaSesionId: v.cajaSesionId,
        lineas,
      });
    }
    return out;
  },

  marcarSynced: (id: number, remoteId: string): Promise<void> =>
    db
      .update(ventas)
      .set({ dirty: 0, remoteId, syncedAt: sql`(datetime('now'))` as unknown as string })
      .where(and(eq(ventas.id, id), eq(ventas.tenantId, getCurrentTenantId())))
      .then(() => undefined),

  marcarDetalleSynced: (ventaId: number): Promise<void> =>
    db
      .update(ventaDetalle)
      .set({ dirty: 0, syncedAt: sql`(datetime('now'))` as unknown as string })
      .where(and(eq(ventaDetalle.ventaId, ventaId), eq(ventaDetalle.tenantId, getCurrentTenantId())))
      .then(() => undefined),

  /** Guarda el id remoto de una línea puntual — el push de la venta lo devuelve por separado (no se conoce hasta ese momento). */
  marcarLineaSynced: (localId: number, remoteId: string): Promise<void> =>
    db
      .update(ventaDetalle)
      .set({ remoteId })
      .where(and(eq(ventaDetalle.id, localId), eq(ventaDetalle.tenantId, getCurrentTenantId())))
      .then(() => undefined),
};
