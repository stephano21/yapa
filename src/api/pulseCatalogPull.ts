import { sql, eq, and } from 'drizzle-orm';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getPulseApiBase } from '../config/pulse';
import { PulseAuthError, pulseAuthorizedHeaders } from './pulseAuth';
import { ensureFreshAccessToken } from './pulseSession';
import { decodeJwtRoles, parseJsonBody } from './httpUtils';
import { db } from '../database/drizzle/client';
import {
  productos,
  clientes,
  ventas,
  ventaDetalle,
  cobros,
  unidadesMedida,
  proveedores,
  comprasProveedor,
  pagosProveedor,
} from '../database/drizzle/schema';
import { syncStateRepo } from '../database/repositories/syncStateRepo';
import { cajasRepo } from '../database/repositories/cajasRepo';
import { ensureDeviceId } from '../storage/deviceId';
import { getFechaHoraLocalParaDb } from '../utils/dateLocal';
import { getCurrentTenantId } from '../database/tenantContext';

export type PullSummary = {
  productos: number;
  clientes: number;
  unidades: number;
  ventas: number;
  cobros: number;
  proveedores: number;
  comprasProveedor: number;
  pagosProveedor: number;
  cajas: number;
  cajaSesiones: number;
};

type PagedResponse<T> = { items: T[]; next_cursor: string | null };

type PulledProducto = {
  id: string;
  local_id: number | null;
  nombre: string;
  precio_venta: number;
  precio_costo: number;
  precio_minimo: number | null;
  stock: number;
  imagen_file_id: string | null;
  imagen_url: string | null;
  updated_at: string;
};

type PulledCliente = {
  id: string;
  local_id: number | null;
  nombre: string;
  deuda_inicial: number;
  saldo_a_favor: number;
  updated_at: string;
};

type PulledUnidad = {
  id: string;
  local_id: number | null;
  nombre: string;
  unidades: number;
  updated_at: string;
};

type PulledVentaLinea = {
  id: string;
  descripcion: string;
  cantidad: number;
  precio_unitario: number;
  subtotal: number;
  producto_id: string | null;
  reversa_de_venta_linea_id: string | null;
};

type PulledVenta = {
  id: string;
  local_id: number | null;
  fecha: string;
  total: number;
  metodo_pago: string;
  estado: string;
  cliente_id: string | null;
  vendedor_email: string | null;
  /** Backends anteriores no lo mandan. */
  vendedor_nombre?: string | null;
  reversa_de_venta_id: string | null;
  motivo_reverso: string | null;
  caja_sesion_id?: string | null;
  created_at: string;
  lineas: PulledVentaLinea[];
};

type PulledCobro = {
  id: string;
  local_id: number | null;
  cliente_id: string;
  monto: number;
  metodo_pago?: string | null;
  fecha: string;
  caja_sesion_id?: string | null;
  created_at: string;
};

type PulledProveedor = {
  id: string;
  local_id: number | null;
  nombre: string;
  telefono: string | null;
  notas: string | null;
  deuda_inicial: number;
  updated_at: string;
};

type PulledCompraProveedor = {
  id: string;
  local_id: number | null;
  proveedor_id: string;
  monto: number;
  fecha: string;
  nota: string | null;
  created_at: string;
};

type PulledPagoProveedor = {
  id: string;
  local_id: number | null;
  proveedor_id: string;
  monto: number;
  metodo_pago: string;
  fecha: string;
  nota: string | null;
  comprobante_file_id: string | null;
  comprobante_url: string | null;
  caja_sesion_id?: string | null;
  created_at: string;
};

type PulledCaja = {
  id: string;
  nombre: string;
  monto_apertura_sugerido: number;
  activa: boolean;
  sesion_abierta_id?: string | null;
  updated_at: string;
};

type PulledCajaSesion = {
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
};

function pullUrl(resource: string, params: Record<string, string>): string {
  const base = getPulseApiBase();
  if (!base) {
    throw new PulseAuthError('Configura EXPO_PUBLIC_PULSE_API_URL en .env', 0);
  }
  const qs = new URLSearchParams(params).toString();
  return `${base}/v1/${resource}${qs ? `?${qs}` : ''}`;
}

async function getPage<T>(
  resource: string,
  accessToken: string,
  sinceParamName: 'updated_since' | 'created_since',
  since: string | null,
  cursor: string | null,
  isRetry = false
): Promise<{ page: PagedResponse<T>; tokenUsed: string }> {
  const params: Record<string, string> = { limit: '200' };
  if (cursor) {
    params.cursor = cursor;
  } else if (since) {
    params[sinceParamName] = since;
  }

  const url = pullUrl(resource, params);
  if (__DEV__) console.log(`[PulseCatalogPull] GET ${resource}`, url);

  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers: pulseAuthorizedHeaders(accessToken) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PulseAuthError(`Sin conexión o red: ${msg}`, 0);
  }

  if (res.status === 401 && !isRetry) {
    const fresh = await ensureFreshAccessToken();
    if (fresh && fresh !== accessToken) {
      return getPage<T>(resource, fresh, sinceParamName, since, cursor, true);
    }
  }

  const body = await parseJsonBody(res);
  if (!res.ok || !body || typeof body !== 'object' || !Array.isArray((body as { items?: unknown }).items)) {
    const msg =
      (body && typeof body === 'object' && typeof (body as { detail?: string }).detail === 'string'
        ? (body as { detail: string }).detail
        : res.statusText) || 'Error al descargar catálogo';
    throw new PulseAuthError(msg, res.status);
  }
  return { page: body as PagedResponse<T>, tokenUsed: accessToken };
}

/** Recorre todas las páginas de un recurso, aplicando `upsert` a cada item y persistiendo el punto de retomo. */
async function pullResource<T>(
  resource: string,
  accessToken: string,
  sinceParamName: 'updated_since' | 'created_since',
  extractTimestamp: (item: T) => string,
  upsert: (item: T) => Promise<void>
): Promise<number> {
  const state = await syncStateRepo.get(resource);
  let cursor = state.lastCursor;
  const since = cursor ? null : state.lastPulledAt;
  let maxTimestamp: string | null = state.lastPulledAt;
  let count = 0;
  let token = accessToken;

  for (;;) {
    const { page, tokenUsed } = await getPage<T>(resource, token, sinceParamName, since, cursor);
    token = tokenUsed;
    for (const item of page.items) {
      await upsert(item);
      count += 1;
      const ts = extractTimestamp(item);
      if (!maxTimestamp || ts > maxTimestamp) maxTimestamp = ts;
    }

    if (page.next_cursor) {
      cursor = page.next_cursor;
      await syncStateRepo.setCursor(resource, cursor);
      continue;
    }

    if (maxTimestamp) await syncStateRepo.setLastPulledAt(resource, maxTimestamp);
    else await syncStateRepo.setCursor(resource, null);
    break;
  }

  return count;
}

async function findProductoLocalIdByRemote(remoteId: string): Promise<number | null> {
  const row = await db
    .select({ id: productos.id })
    .from(productos)
    .where(and(eq(productos.remoteId, remoteId), eq(productos.tenantId, getCurrentTenantId())))
    .then((r) => r[0] ?? null);
  return row?.id ?? null;
}

async function findClienteLocalIdByRemote(remoteId: string): Promise<number | null> {
  const row = await db
    .select({ id: clientes.id })
    .from(clientes)
    .where(and(eq(clientes.remoteId, remoteId), eq(clientes.tenantId, getCurrentTenantId())))
    .then((r) => r[0] ?? null);
  return row?.id ?? null;
}

async function findProveedorLocalIdByRemote(remoteId: string): Promise<number | null> {
  const row = await db
    .select({ id: proveedores.id })
    .from(proveedores)
    .where(and(eq(proveedores.remoteId, remoteId), eq(proveedores.tenantId, getCurrentTenantId())))
    .then((r) => r[0] ?? null);
  return row?.id ?? null;
}

async function upsertProducto(item: PulledProducto): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db.select().from(productos).where(and(eq(productos.remoteId, item.id), eq(productos.tenantId, tid))).then((r) => r[0] ?? null);
  if (existing) {
    if (existing.dirty === 1 || existing.pendingDelete === 1) return; // local-dirty-wins: se resuelve en el próximo push
    await db
      .update(productos)
      .set({
        nombre: item.nombre,
        precioVenta: item.precio_venta,
        precioCosto: item.precio_costo,
        precioMinimo: item.precio_minimo,
        stock: item.stock,
        imagenFileId: item.imagen_file_id,
        imagenUrl: item.imagen_url,
        updatedAt: item.updated_at,
        dirty: 0,
        pendingDelete: 0,
      })
      .where(eq(productos.id, existing.id));
    return;
  }
  await db.insert(productos).values({
    tenantId: tid,
    nombre: item.nombre,
    precioVenta: item.precio_venta,
    precioCosto: item.precio_costo,
    precioMinimo: item.precio_minimo,
    stock: item.stock,
    imagenFileId: item.imagen_file_id,
    imagenUrl: item.imagen_url,
    remoteId: item.id,
    updatedAt: item.updated_at,
    dirty: 0,
    pendingDelete: 0,
  });
}

async function upsertCliente(item: PulledCliente): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db.select().from(clientes).where(and(eq(clientes.remoteId, item.id), eq(clientes.tenantId, tid))).then((r) => r[0] ?? null);
  if (existing) {
    if (existing.dirty === 1 || existing.pendingDelete === 1) return;
    await db
      .update(clientes)
      .set({
        nombre: item.nombre,
        deudaInicial: item.deuda_inicial,
        saldoAFavor: item.saldo_a_favor,
        updatedAt: item.updated_at,
        dirty: 0,
        pendingDelete: 0,
      })
      .where(eq(clientes.id, existing.id));
    return;
  }
  await db.insert(clientes).values({
    tenantId: tid,
    nombre: item.nombre,
    deudaInicial: item.deuda_inicial,
    saldoAFavor: item.saldo_a_favor,
    remoteId: item.id,
    updatedAt: item.updated_at,
    dirty: 0,
    pendingDelete: 0,
  });
}

async function upsertUnidad(item: PulledUnidad): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db
    .select()
    .from(unidadesMedida)
    .where(and(eq(unidadesMedida.remoteId, item.id), eq(unidadesMedida.tenantId, tid)))
    .then((r) => r[0] ?? null);
  if (existing) {
    if (existing.dirty === 1 || existing.pendingDelete === 1) return;
    await db
      .update(unidadesMedida)
      .set({
        nombre: item.nombre,
        unidades: item.unidades,
        updatedAt: item.updated_at,
        dirty: 0,
        pendingDelete: 0,
      })
      .where(eq(unidadesMedida.id, existing.id));
    return;
  }
  await db.insert(unidadesMedida).values({
    tenantId: tid,
    nombre: item.nombre,
    unidades: item.unidades,
    remoteId: item.id,
    updatedAt: item.updated_at,
    dirty: 0,
    pendingDelete: 0,
  });
}

function firmaLinea(l: { descripcion: string; cantidad: number; precioUnitario: number; subtotal: number }): string {
  return `${l.descripcion}|${l.cantidad}|${l.precioUnitario}|${l.subtotal}`;
}

/**
 * Rellena el remote_id de líneas que quedaron sin él (venta creada y pusheada desde este mismo
 * dispositivo antes de que el push devolviera el id de cada línea — ver ReversarVenta). Empareja
 * por firma de contenido (descripción+cantidad+precio+subtotal): dentro de un mismo grupo el
 * orden da igual, son líneas indistinguibles entre sí, así que cualquier asignación es correcta.
 */
async function backfillLineaRemoteIds(ventaLocalId: number, pulledLineas: PulledVentaLinea[]): Promise<void> {
  const localLineas = await db.select().from(ventaDetalle).where(eq(ventaDetalle.ventaId, ventaLocalId));
  const faltantes = localLineas.filter((l) => !l.remoteId);
  if (faltantes.length === 0) return;

  const yaAsignados = new Set(localLineas.map((l) => l.remoteId).filter((id): id is string => !!id));
  const disponiblesPorFirma = new Map<string, string[]>();
  for (const pl of pulledLineas) {
    if (yaAsignados.has(pl.id)) continue;
    const firma = `${pl.descripcion}|${pl.cantidad}|${pl.precio_unitario}|${pl.subtotal}`;
    const arr = disponiblesPorFirma.get(firma) ?? [];
    arr.push(pl.id);
    disponiblesPorFirma.set(firma, arr);
  }

  for (const local of faltantes) {
    const disponibles = disponiblesPorFirma.get(firmaLinea(local));
    const remoteId = disponibles?.shift();
    if (!remoteId) continue; // sin match seguro — queda sin remote_id hasta el próximo pull
    await db.update(ventaDetalle).set({ remoteId }).where(eq(ventaDetalle.id, local.id));
  }
}

async function upsertVenta(item: PulledVenta): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db.select().from(ventas).where(and(eq(ventas.remoteId, item.id), eq(ventas.tenantId, tid))).then((r) => r[0] ?? null);
  if (existing) {
    // No se re-edita una venta ya conocida, pero sí se completa el remote_id de sus líneas si
    // faltaba (venta creada en este dispositivo antes de que el push lo devolviera), y la
    // atribución (nombre del vendedor) si cambió o no la teníamos.
    await backfillLineaRemoteIds(existing.id, item.lineas);
    const nombre = item.vendedor_nombre ?? null;
    if (item.vendedor_email && (existing.vendedorNombre !== nombre || existing.vendedorEmail !== item.vendedor_email)) {
      await db
        .update(ventas)
        .set({ vendedorEmail: item.vendedor_email, vendedorNombre: nombre })
        .where(eq(ventas.id, existing.id));
    }
    return;
  }

  const clienteLocalId = item.cliente_id ? await findClienteLocalIdByRemote(item.cliente_id) : null;

  const [{ ventaId }] = await db
    .insert(ventas)
    .values({
      tenantId: tid,
      fecha: item.fecha,
      total: item.total,
      metodoPago: item.metodo_pago,
      estado: item.estado,
      clienteId: clienteLocalId,
      vendedorEmail: item.vendedor_email,
      vendedorNombre: item.vendedor_nombre ?? null,
      reversaDeVentaId: item.reversa_de_venta_id,
      motivoReverso: item.motivo_reverso,
      cajaSesionId: await cajasRepo.findLocalIdByRemote(item.caja_sesion_id),
      remoteId: item.id,
      createdAt: item.created_at,
      syncedAt: sql`(datetime('now'))` as unknown as string,
      dirty: 0,
    })
    .returning({ ventaId: ventas.id });

  for (const ln of item.lineas) {
    const productoLocalId = ln.producto_id ? await findProductoLocalIdByRemote(ln.producto_id) : null;
    await db.insert(ventaDetalle).values({
      tenantId: tid,
      ventaId,
      productoId: productoLocalId,
      descripcion: ln.descripcion,
      cantidad: ln.cantidad,
      precioUnitario: ln.precio_unitario,
      subtotal: ln.subtotal,
      reversaDeVentaLineaId: ln.reversa_de_venta_linea_id,
      remoteId: ln.id,
      syncedAt: sql`(datetime('now'))` as unknown as string,
      dirty: 0,
    });
  }
}

async function upsertCobro(item: PulledCobro): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db.select().from(cobros).where(and(eq(cobros.remoteId, item.id), eq(cobros.tenantId, tid))).then((r) => r[0] ?? null);
  if (existing) return;

  const clienteLocalId = await findClienteLocalIdByRemote(item.cliente_id);
  if (clienteLocalId == null) return; // el cliente aún no llegó por su propio pull; se reintenta en el próximo ciclo

  await db.insert(cobros).values({
    tenantId: tid,
    clienteId: clienteLocalId,
    monto: item.monto,
    metodoPago: item.metodo_pago ?? 'Efectivo',
    fecha: item.fecha,
    cajaSesionId: await cajasRepo.findLocalIdByRemote(item.caja_sesion_id),
    remoteId: item.id,
    createdAt: item.created_at,
    syncedAt: sql`(datetime('now'))` as unknown as string,
    dirty: 0,
  });
}

async function upsertProveedor(item: PulledProveedor): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db.select().from(proveedores).where(and(eq(proveedores.remoteId, item.id), eq(proveedores.tenantId, tid))).then((r) => r[0] ?? null);
  if (existing) {
    if (existing.dirty === 1 || existing.pendingDelete === 1) return;
    await db
      .update(proveedores)
      .set({
        nombre: item.nombre,
        telefono: item.telefono ?? null,
        notas: item.notas ?? null,
        deudaInicial: item.deuda_inicial,
        updatedAt: item.updated_at,
        dirty: 0,
        pendingDelete: 0,
      })
      .where(eq(proveedores.id, existing.id));
    return;
  }
  await db.insert(proveedores).values({
    tenantId: tid,
    nombre: item.nombre,
    telefono: item.telefono ?? null,
    notas: item.notas ?? null,
    deudaInicial: item.deuda_inicial,
    remoteId: item.id,
    updatedAt: item.updated_at,
    dirty: 0,
    pendingDelete: 0,
  });
}

async function upsertCompraProveedor(item: PulledCompraProveedor): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db
    .select()
    .from(comprasProveedor)
    .where(and(eq(comprasProveedor.remoteId, item.id), eq(comprasProveedor.tenantId, tid)))
    .then((r) => r[0] ?? null);
  if (existing) return;

  const proveedorLocalId = await findProveedorLocalIdByRemote(item.proveedor_id);
  if (proveedorLocalId == null) return; // el proveedor llega por su propio pull (que corre antes en el mismo ciclo)

  await db.insert(comprasProveedor).values({
    tenantId: tid,
    proveedorId: proveedorLocalId,
    monto: item.monto,
    // El servidor manda la fecha con offset/UTC; el corte por día es local, igual que las ventas creadas en el teléfono.
    fecha: getFechaHoraLocalParaDb(new Date(item.fecha)),
    nota: item.nota ?? null,
    remoteId: item.id,
    createdAt: item.created_at,
    syncedAt: sql`(datetime('now'))` as unknown as string,
    dirty: 0,
  });
}

async function upsertPagoProveedor(item: PulledPagoProveedor): Promise<void> {
  const tid = getCurrentTenantId();
  const existing = await db
    .select()
    .from(pagosProveedor)
    .where(and(eq(pagosProveedor.remoteId, item.id), eq(pagosProveedor.tenantId, tid)))
    .then((r) => r[0] ?? null);
  if (existing) return; // un pago ya conocido (p. ej. creado en este teléfono) nunca se re-edita desde un pull

  const proveedorLocalId = await findProveedorLocalIdByRemote(item.proveedor_id);
  if (proveedorLocalId == null) return;

  await db.insert(pagosProveedor).values({
    tenantId: tid,
    proveedorId: proveedorLocalId,
    monto: item.monto,
    metodoPago: item.metodo_pago,
    fecha: getFechaHoraLocalParaDb(new Date(item.fecha)),
    nota: item.nota ?? null,
    comprobanteFileId: item.comprobante_file_id ?? null,
    comprobanteUrl: item.comprobante_url ?? null,
    cajaSesionId: await cajasRepo.findLocalIdByRemote(item.caja_sesion_id),
    remoteId: item.id,
    createdAt: item.created_at,
    syncedAt: sql`(datetime('now'))` as unknown as string,
    dirty: 0,
  });
}

/**
 * Descarga de Pulse lo nuevo desde el último pull (productos → clientes → unidades → ventas → cobros → proveedores → compras → pagos)
 * y lo fusiona en la base local. Regla de conflicto: si una fila local está `dirty`/`pending_delete`,
 * el pull la deja intacta (se resuelve sola en el próximo push).
 */
const BACKFILL_LINEAS_FLAG_PREFIX = 'yapa_backfill_venta_lineas_v1_';

/**
 * Migración de una sola vez: las ventas creadas y pusheadas antes de este fix se guardaron sin el
 * remote_id de cada línea (el push no lo devolvía), lo que impedía reversar una venta puntual.
 * Fuerza un re-pull completo de ventas una única vez por tenant para que `upsertVenta` pueda
 * completarlo vía `backfillLineaRemoteIds`.
 */
async function ensureVentaLineaBackfillPull(): Promise<void> {
  const key = `${BACKFILL_LINEAS_FLAG_PREFIX}${getCurrentTenantId()}`;
  try {
    const done = await AsyncStorage.getItem(key);
    if (done) return;
    await syncStateRepo.reset('ventas');
    await AsyncStorage.setItem(key, '1');
  } catch {
    // si falla no bloquea el pull normal — se reintenta en el próximo ciclo
  }
}

/**
 * El servidor oculta esperado/diferencia de los turnos al Vendedor (arqueo ciego). Si en este
 * teléfono cambia el tipo de vista (otro usuario con otro rol inicia sesión), los turnos ya bajados
 * quedarían con los datos de la vista anterior: se fuerza a bajarlos de nuevo completos.
 */
const VISTA_CAJA_PREFIX = 'yapa_caja_vista_';

async function ensureVistaCajaActual(accessToken: string): Promise<void> {
  const roles = decodeJwtRoles(accessToken);
  const ciego = roles.includes('Vendedor') && !roles.some((r) => r === 'Dueno' || r === 'Gerente' || r === 'SuperAdmin');
  const vista = ciego ? 'ciega' : 'completa';
  const key = `${VISTA_CAJA_PREFIX}${getCurrentTenantId()}`;
  try {
    const anterior = await AsyncStorage.getItem(key);
    if (anterior === vista) return;
    await syncStateRepo.reset('caja-sesiones');
    await AsyncStorage.setItem(key, vista);
  } catch {
    // si falla, el próximo ciclo lo reintenta; no bloquea el pull
  }
}

export async function pullCatalogoDeSpulse(accessToken: string): Promise<PullSummary> {
  await ensureDeviceId();
  await ensureVentaLineaBackfillPull();
  await ensureVistaCajaActual(accessToken);
  const productosCount = await pullResource<PulledProducto>(
    'productos',
    accessToken,
    'updated_since',
    (i) => i.updated_at,
    upsertProducto
  );
  const clientesCount = await pullResource<PulledCliente>(
    'clientes',
    accessToken,
    'updated_since',
    (i) => i.updated_at,
    upsertCliente
  );
  const unidadesCount = await pullResource<PulledUnidad>(
    'unidades',
    accessToken,
    'updated_since',
    (i) => i.updated_at,
    upsertUnidad
  );
  // Cajas y turnos antes que las ventas/cobros/pagos: estos se enlazan a su turno local.
  const cajasCount = await pullResource<PulledCaja>('cajas', accessToken, 'updated_since', (i) => i.updated_at, (i) =>
    cajasRepo.upsertDesdePull(i)
  );
  const cajaSesionesCount = await pullResource<PulledCajaSesion>(
    'caja-sesiones',
    accessToken,
    'updated_since',
    (i) => i.updated_at,
    (i) => cajasRepo.upsertSesionDesdePull(i)
  );
  const ventasCount = await pullResource<PulledVenta>(
    'ventas',
    accessToken,
    'created_since',
    (i) => i.created_at,
    upsertVenta
  );
  const cobrosCount = await pullResource<PulledCobro>(
    'cobros',
    accessToken,
    'created_since',
    (i) => i.created_at,
    upsertCobro
  );

  // Proveedores antes que sus compras/pagos: estos necesitan el proveedor local para enlazarse.
  const proveedoresCount = await pullResource<PulledProveedor>(
    'proveedores',
    accessToken,
    'updated_since',
    (i) => i.updated_at,
    upsertProveedor
  );
  const comprasProveedorCount = await pullResource<PulledCompraProveedor>(
    'compras-proveedor',
    accessToken,
    'created_since',
    (i) => i.created_at,
    upsertCompraProveedor
  );
  const pagosProveedorCount = await pullResource<PulledPagoProveedor>(
    'pagos-proveedor',
    accessToken,
    'created_since',
    (i) => i.created_at,
    upsertPagoProveedor
  );

  return {
    productos: productosCount,
    clientes: clientesCount,
    unidades: unidadesCount,
    ventas: ventasCount,
    cobros: cobrosCount,
    proveedores: proveedoresCount,
    comprasProveedor: comprasProveedorCount,
    pagosProveedor: pagosProveedorCount,
    cajas: cajasCount,
    cajaSesiones: cajaSesionesCount,
  };
}
