import * as Crypto from 'expo-crypto';
import { getPulseApiBase } from '../config/pulse';
import {
  PulseAuthError,
  normalizePulseAccessToken,
  pulseAuthorizedHeaders,
} from './pulseAuth';
import { ensureFreshAccessToken } from './pulseSession';
import { parseJsonBody } from './httpUtils';
import { productosRepo } from '../database/repositories/productosRepo';
import { clientesRepo } from '../database/repositories/clientesRepo';
import { unidadesRepo } from '../database/repositories/unidadesRepo';
import { ventasRepo } from '../database/repositories/ventasRepo';
import { cobrosRepo } from '../database/repositories/cobrosRepo';
import { proveedoresRepo } from '../database/repositories/proveedoresRepo';
import { comprasProveedorRepo } from '../database/repositories/comprasProveedorRepo';
import { pagosProveedorRepo } from '../database/repositories/pagosProveedorRepo';
import { cajasRepo } from '../database/repositories/cajasRepo';
import { uploadFile, mimeTypeFromUri } from './pulseFiles';
import { setPulseAccountLinked } from '../storage/pulseLinkStorage';
import { ensureDeviceId } from '../storage/deviceId';

export type PulseSyncEntidad =
  | 'productos'
  | 'clientes'
  | 'unidades'
  | 'ventas'
  | 'cobros'
  | 'proveedores'
  | 'comprasProveedor'
  | 'pagosProveedor'
  | 'cajaSesiones'
  | 'movimientosCaja';

export type PulseSyncError = {
  entidad: PulseSyncEntidad;
  mensaje: string;
};

export type PulseSyncSummary = {
  productos: number;
  clientes: number;
  unidades: number;
  ventas: number;
  cobros: number;
  cobrosOmitidosSinClienteRemoto: number;
  proveedores: number;
  comprasProveedor: number;
  pagosProveedor: number;
  /** Compras/pagos a proveedores que esperan a que su proveedor tenga id remoto (se envían en el próximo ciclo). */
  movimientosProveedorOmitidosSinProveedorRemoto: number;
  /** Aperturas + cierres de turno de caja enviados. */
  cajaSesiones: number;
  movimientosCaja: number;
  /** Turnos que el servidor no aceptó (ej. caja inactiva); sus transacciones subieron sin turno. */
  cajaSesionesRechazadas: string[];
  /** Entidades que fallaron por red/servidor (no 401/403): el resto sí se envió. */
  errores: PulseSyncError[];
};

/** Lanza si el error es de autenticación (401/403): toda la tanda debe abortar. */
function isAuthError(e: unknown): boolean {
  return e instanceof PulseAuthError && (e.status === 401 || e.status === 403);
}

/**
 * Ejecuta el push de una entidad de forma aislada: un fallo de red/servidor
 * (no-auth) se registra en `summary.errores` y permite continuar con el resto.
 * Un 401/403 se propaga para abortar (la sesión es inválida o expiró).
 */
async function pushEntidad(
  entidad: PulseSyncEntidad,
  summary: PulseSyncSummary,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (isAuthError(e)) throw e;
    summary.errores.push({
      entidad,
      mensaje: e instanceof Error ? e.message : String(e),
    });
    if (__DEV__) console.warn(`[PulseSync] entidad ${entidad} falló (continúa el resto):`, e);
  }
}

type SyncResultItem = {
  local_id: number;
  remote_id: string;
  status: string;
  /** Solo en ventas recién creadas: id remoto de cada línea (venta_detalle), para guardarlo local. */
  lineas?: { local_id: number; remote_id: string }[] | null;
  /** Solo con status "rejected": motivo (ej. caja ya abierta en otro teléfono, caja inactiva). */
  error?: string | null;
};

const GUID_VACIO = '00000000-0000-0000-0000-000000000000';

/**
 * Campo de turno de caja para una transacción. `null` = esperar (la apertura todavía no subió):
 * la transacción se queda para el próximo ciclo en vez de subir sin turno.
 */
async function campoCajaSesion(sesionLocalId: number | null): Promise<Record<string, string> | null> {
  const ref = await cajasRepo.referenciaParaPush(sesionLocalId);
  if ('esperar' in ref) return null;
  if ('remoteId' in ref) return { caja_sesion_id: ref.remoteId };
  return {};
}

type SyncBatchResponseBody = {
  results: SyncResultItem[];
};

function syncUrl(path: string): string {
  const base = getPulseApiBase();
  if (!base) {
    throw new PulseAuthError('Configura EXPO_PUBLIC_PULSE_API_URL en .env', 0);
  }
  return `${base}/v1/sync${path}`;
}

function sqliteDateToIso(s: string | null | undefined): string {
  if (!s?.trim()) return new Date().toISOString();
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function messageFromSyncErrorBody(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (typeof o.error === 'string' && o.error.trim()) return o.error;
    if (typeof o.detail === 'string' && o.detail.trim()) return o.detail;
    if (typeof o.title === 'string' && o.title.trim()) return o.title;
    if (typeof o.message === 'string' && o.message.trim()) return o.message;
  }
  return fallback;
}

function isSyncBatchBody(body: unknown): body is SyncBatchResponseBody {
  if (!body || typeof body !== 'object') return false;
  const r = (body as { results?: unknown }).results;
  return Array.isArray(r);
}

/** Solo dev + `EXPO_PUBLIC_PULSE_DEBUG_SHOW_TOKEN=1` en .env (reinicia Metro). No uses en producción. */
function pulseDebugShowToken(): boolean {
  if (!__DEV__) return false;
  const v = process.env.EXPO_PUBLIC_PULSE_DEBUG_SHOW_TOKEN?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

async function postSync(
  context: string,
  path: string,
  accessToken: string,
  jsonBody: unknown,
  idempotencyKey: string,
  isRetry = false
): Promise<SyncBatchResponseBody> {
  const url = syncUrl(path);
  const payload = JSON.stringify(jsonBody);
  if (__DEV__) {
    console.log(`[PulseSync] ${context}`, url);
    console.log(
      `[PulseSync] cuerpo (${context}, ${payload.length} bytes):\n`,
      JSON.stringify(jsonBody, null, 2)
    );
    const tok = accessToken?.trim() ?? '';
    const normalized = tok ? normalizePulseAccessToken(tok) : '';
    if (pulseDebugShowToken() && normalized) {
      console.warn(
        '[PulseSync] JWT completo (EXPO_PUBLIC_PULSE_DEBUG_SHOW_TOKEN): copia solo en entorno seguro; quita la variable después.'
      );
      console.log('[PulseSync] Bearer', normalized);
    } else {
      console.log(
        `[PulseSync] Authorization: Bearer <oculto> (${tok.length} caracteres). Para ver el JWT: EXPO_PUBLIC_PULSE_DEBUG_SHOW_TOKEN=1 en .env y reinicia Metro.`
      );
    }
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        ...pulseAuthorizedHeaders(accessToken),
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: payload,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PulseAuthError(`Sin conexión o red: ${msg}`, 0);
  }

  const body = await parseJsonBody(res);
  if (res.ok && isSyncBatchBody(body)) {
    return body;
  }

  if (res.status === 401 && !isRetry) {
    const fresh = await ensureFreshAccessToken();
    if (fresh && fresh !== accessToken) {
      return postSync(context, path, fresh, jsonBody, idempotencyKey, true);
    }
  }

  let msg = messageFromSyncErrorBody(body, res.statusText || 'Error de sincronización');
  if (res.status === 401) {
    msg += ' Si la sesión parece correcta, cierra sesión en la app y vuelve a iniciar; si sigue igual, el servidor debe validar el mismo JWT en /v1/auth y /v1/sync.';
  }
  if (__DEV__) {
    console.warn(`[PulseSync] Error ${context}`, { status: res.status, body });
  }
  throw new PulseAuthError(msg, res.status);
}

async function applyProductoResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.status === 'deleted') {
      await productosRepo.purgarLocal(r.local_id);
      continue;
    }
    if (r.remote_id && ['created', 'updated', 'duplicate'].includes(r.status)) {
      await productosRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyClienteResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.status === 'deleted') {
      await clientesRepo.purgarLocal(r.local_id);
      continue;
    }
    if (r.remote_id && ['created', 'updated', 'duplicate'].includes(r.status)) {
      await clientesRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyUnidadResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.status === 'deleted') {
      await unidadesRepo.purgarLocal(r.local_id);
      continue;
    }
    if (r.remote_id && ['created', 'updated', 'duplicate'].includes(r.status)) {
      await unidadesRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyVentaResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.remote_id && ['created', 'duplicate'].includes(r.status)) {
      await ventasRepo.marcarSynced(r.local_id, r.remote_id);
      await ventasRepo.marcarDetalleSynced(r.local_id);
      for (const ln of r.lineas ?? []) {
        await ventasRepo.marcarLineaSynced(ln.local_id, ln.remote_id);
      }
    }
  }
}

async function applyCobroResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.remote_id && ['created', 'duplicate'].includes(r.status)) {
      await cobrosRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyProveedorResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.status === 'deleted') {
      await proveedoresRepo.purgarLocal(r.local_id);
      continue;
    }
    if (r.remote_id && ['created', 'updated', 'duplicate'].includes(r.status)) {
      await proveedoresRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyCompraProveedorResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.remote_id && ['created', 'duplicate'].includes(r.status)) {
      await comprasProveedorRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

async function applyPagoProveedorResults(results: SyncResultItem[]): Promise<void> {
  for (const r of results) {
    if (r.remote_id && ['created', 'duplicate'].includes(r.status)) {
      await pagosProveedorRepo.marcarSynced(r.local_id, r.remote_id);
    }
  }
}

/** La foto elegida vive en el caché de la app: el sistema puede haberla limpiado antes de sincronizar. */
async function archivoLocalExiste(uri: string): Promise<boolean> {
  try {
    const res = await fetch(uri);
    return res.ok || res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Envía pendientes locales a Pulse en orden: productos → clientes → unidades → ventas → cobros.
 * Requiere JWT (sesión Pulse). El API usa JSON snake_case y enums como string (`Efectivo`, `fiado`, …).
 * Cada lote lleva una `Idempotency-Key` propia: un reintento de red del mismo lote nunca se procesa dos veces.
 */
export async function sincronizarPendientesConPulse(accessToken: string): Promise<PulseSyncSummary> {
  await ensureDeviceId(); // antes del primer request: viaja en el header X-Device-Id
  const summary: PulseSyncSummary = {
    productos: 0,
    clientes: 0,
    unidades: 0,
    ventas: 0,
    cobros: 0,
    cobrosOmitidosSinClienteRemoto: 0,
    proveedores: 0,
    comprasProveedor: 0,
    pagosProveedor: 0,
    movimientosProveedorOmitidosSinProveedorRemoto: 0,
    cajaSesiones: 0,
    movimientosCaja: 0,
    cajaSesionesRechazadas: [],
    errores: [],
  };

  await pushEntidad('productos', summary, async () => {
    const prods = await productosRepo.getDirty();
    if (prods.length === 0) return;
    const body = {
      items: prods.map((p) => ({
        local_id: p.id,
        ...(p.remoteId ? { remote_id: p.remoteId } : {}),
        nombre: p.nombre,
        precio_venta: p.precioVenta,
        precio_costo: p.precioCosto,
        precio_minimo: p.precioMinimo,
        stock: p.stock,
        client_updated_at: sqliteDateToIso(p.updatedAt),
        deleted: p.pendingDelete === 1,
      })),
    };
    const batch = await postSync('POST productos', '/productos', accessToken, body, Crypto.randomUUID());
    await applyProductoResults(batch.results);
    summary.productos = prods.length;
  });

  await pushEntidad('clientes', summary, async () => {
    const clis = await clientesRepo.getDirty();
    if (clis.length === 0) return;
    const body = {
      items: clis.map((c) => ({
        local_id: c.id,
        ...(c.remoteId ? { remote_id: c.remoteId } : {}),
        nombre: c.nombre,
        deuda_inicial: c.deudaInicial ?? 0,
        saldo_a_favor: c.saldoAFavor ?? 0,
        client_updated_at: sqliteDateToIso(c.updatedAt),
        deleted: c.pendingDelete === 1,
      })),
    };
    const batch = await postSync('POST clientes', '/clientes', accessToken, body, Crypto.randomUUID());
    await applyClienteResults(batch.results);
    summary.clientes = clis.length;
  });

  await pushEntidad('unidades', summary, async () => {
    const unis = await unidadesRepo.getDirty();
    if (unis.length === 0) return;
    const body = {
      items: unis.map((u) => ({
        local_id: u.id,
        ...(u.remoteId ? { remote_id: u.remoteId } : {}),
        nombre: u.nombre,
        unidades: u.unidades,
        client_updated_at: sqliteDateToIso(u.updatedAt),
        deleted: u.pendingDelete === 1,
      })),
    };
    const batch = await postSync('POST unidades', '/unidades', accessToken, body, Crypto.randomUUID());
    await applyUnidadResults(batch.results);
    summary.unidades = unis.length;
  });

  // Aperturas de turno ANTES que las ventas/cobros/pagos: estos necesitan el id remoto del turno.
  await pushEntidad('cajaSesiones', summary, async () => {
    const aperturas = await cajasRepo.getAperturasPendientes();
    if (aperturas.length === 0) return;
    const items = aperturas.map((s) => ({
      local_id: s.id,
      caja_id: s.cajaRemoteId,
      monto_apertura: s.montoApertura,
      abierta_at: sqliteDateToIso(s.abiertaAt),
    }));
    const batch = await postSync('POST caja-sesiones (aperturas)', '/caja-sesiones', accessToken, { items }, Crypto.randomUUID());
    for (const r of batch.results) {
      if (r.status === 'rejected') {
        // Ya había un turno abierto en esa caja (otro teléfono): este teléfono se suma a ese turno.
        if (r.remote_id && r.remote_id !== GUID_VACIO) {
          await cajasRepo.marcarAperturaSynced(r.local_id, r.remote_id);
        } else {
          await cajasRepo.marcarRechazada(r.local_id, r.error ?? 'El servidor no aceptó la apertura.');
          summary.cajaSesionesRechazadas.push(r.error ?? 'Apertura rechazada');
        }
        continue;
      }
      if (r.remote_id) await cajasRepo.marcarAperturaSynced(r.local_id, r.remote_id);
    }
    summary.cajaSesiones += aperturas.length;
  });

  await pushEntidad('ventas', summary, async () => {
    const ventasPendientes = await ventasRepo.getPendientesParaPush();
    if (ventasPendientes.length === 0) return;
    const items: Record<string, unknown>[] = [];
    for (const v of ventasPendientes) {
      const caja = await campoCajaSesion(v.cajaSesionId);
      if (caja == null) continue; // su turno todavía no subió: próximo ciclo
      const estado = (v.estado ?? 'cobrado') as 'cobrado' | 'fiado';
      const base: Record<string, unknown> = {
        local_id: v.id,
        fecha: sqliteDateToIso(v.fecha),
        total: v.total,
        metodo_pago: v.metodoPago,
        estado,
        line_items: v.lineas.map((ln) => ({
          local_id: ln.localId,
          descripcion: ln.descripcion,
          cantidad: ln.cantidad,
          precio_unitario: ln.precioUnitario,
          subtotal: ln.subtotal,
          ...(ln.productoLocalId != null ? { producto_local_id: ln.productoLocalId } : {}),
          ...(ln.productoRemoteId ? { producto_remote_id: ln.productoRemoteId } : {}),
        })),
      };
      if (v.clienteId != null && v.clienteId > 0) {
        const clienteRemoteId = await clientesRepo.getRemoteId(v.clienteId);
        if (clienteRemoteId) base.cliente_id = clienteRemoteId;
        else base.cliente_local_id = v.clienteId;
      }
      items.push({ ...base, ...caja });
    }
    if (items.length === 0) return;
    const batch = await postSync('POST ventas', '/ventas', accessToken, { items }, Crypto.randomUUID());
    await applyVentaResults(batch.results);
    summary.ventas = items.length;
  });

  await pushEntidad('cobros', summary, async () => {
    const cobrosRaw = await cobrosRepo.getDirty();
    const cobrosItems: Record<string, unknown>[] = [];
    for (const c of cobrosRaw) {
      const rid = await clientesRepo.getRemoteId(c.clienteId);
      if (!rid) {
        summary.cobrosOmitidosSinClienteRemoto += 1;
        continue;
      }
      const caja = await campoCajaSesion(c.cajaSesionId);
      if (caja == null) continue;
      cobrosItems.push({
        local_id: c.id,
        cliente_id: rid,
        monto: c.monto,
        metodo_pago: c.metodoPago,
        fecha: sqliteDateToIso(c.fecha),
        ...caja,
      });
    }
    if (cobrosItems.length === 0) return;
    const body = { items: cobrosItems };
    const batch = await postSync('POST cobros', '/cobros', accessToken, body, Crypto.randomUUID());
    await applyCobroResults(batch.results);
    summary.cobros = cobrosItems.length;
  });

  await pushEntidad('proveedores', summary, async () => {
    const provs = await proveedoresRepo.getDirty();
    if (provs.length === 0) return;
    const body = {
      items: provs.map((p) => ({
        local_id: p.id,
        ...(p.remoteId ? { remote_id: p.remoteId } : {}),
        nombre: p.nombre,
        telefono: p.telefono,
        notas: p.notas,
        deuda_inicial: p.deudaInicial,
        client_updated_at: sqliteDateToIso(p.updatedAt),
        deleted: p.pendingDelete === 1,
      })),
    };
    const batch = await postSync('POST proveedores', '/proveedores', accessToken, body, Crypto.randomUUID());
    await applyProveedorResults(batch.results);
    summary.proveedores = provs.length;
  });

  await pushEntidad('comprasProveedor', summary, async () => {
    const comprasRaw = await comprasProveedorRepo.getDirty();
    const items: { local_id: number; proveedor_id: string; monto: number; fecha: string; nota: string | null }[] = [];
    for (const c of comprasRaw) {
      const rid = await proveedoresRepo.getRemoteId(c.proveedorId);
      if (!rid) {
        summary.movimientosProveedorOmitidosSinProveedorRemoto += 1;
        continue;
      }
      items.push({ local_id: c.id, proveedor_id: rid, monto: c.monto, fecha: sqliteDateToIso(c.fecha), nota: c.nota });
    }
    if (items.length === 0) return;
    const batch = await postSync('POST compras-proveedor', '/compras-proveedor', accessToken, { items }, Crypto.randomUUID());
    await applyCompraProveedorResults(batch.results);
    summary.comprasProveedor = items.length;
  });

  await pushEntidad('pagosProveedor', summary, async () => {
    const pagosRaw = await pagosProveedorRepo.getDirty();
    const items: Record<string, unknown>[] = [];
    for (const pago of pagosRaw) {
      const rid = await proveedoresRepo.getRemoteId(pago.proveedorId);
      if (!rid) {
        summary.movimientosProveedorOmitidosSinProveedorRemoto += 1;
        continue;
      }
      const caja = await campoCajaSesion(pago.cajaSesionId);
      if (caja == null) continue;

      // La foto del comprobante se sube ANTES de enviar el pago: el servidor solo recibe su id.
      let fileId = pago.comprobanteFileId;
      if (!fileId && pago.comprobanteUri) {
        if (await archivoLocalExiste(pago.comprobanteUri)) {
          try {
            const up = await uploadFile(accessToken, pago.comprobanteUri, mimeTypeFromUri(pago.comprobanteUri));
            fileId = up.id;
            await pagosProveedorRepo.setComprobanteSubido(pago.id, up.id, up.url);
          } catch (e) {
            if (isAuthError(e)) throw e;
            // Sin red / servidor: este pago espera al próximo ciclo (los demás siguen). No se manda sin foto.
            summary.errores.push({
              entidad: 'pagosProveedor',
              mensaje: `comprobante del pago #${pago.id}: ${e instanceof Error ? e.message : String(e)}`,
            });
            continue;
          }
        } else {
          await pagosProveedorRepo.descartarComprobanteLocal(pago.id);
        }
      }

      items.push({
        local_id: pago.id,
        proveedor_id: rid,
        monto: pago.monto,
        metodo_pago: pago.metodoPago,
        fecha: sqliteDateToIso(pago.fecha),
        nota: pago.nota,
        comprobante_file_id: fileId ?? null,
        ...caja,
      });
    }
    if (items.length === 0) return;
    const batch = await postSync('POST pagos-proveedor', '/pagos-proveedor', accessToken, { items }, Crypto.randomUUID());
    await applyPagoProveedorResults(batch.results);
    summary.pagosProveedor = items.length;
  });

  await pushEntidad('movimientosCaja', summary, async () => {
    const movs = await cajasRepo.getMovimientosDirty();
    const items: Record<string, unknown>[] = [];
    for (const m of movs) {
      const ref = await cajasRepo.referenciaParaPush(m.cajaSesionId);
      if ('esperar' in ref) continue;
      if ('sinTurno' in ref) {
        // El turno fue rechazado: el movimiento no tiene dónde ir en el servidor.
        await cajasRepo.marcarMovimientoSynced(m.id, null);
        continue;
      }
      items.push({
        local_id: m.id,
        caja_sesion_id: ref.remoteId,
        tipo: m.tipo,
        monto: m.monto,
        concepto: m.concepto,
        fecha: sqliteDateToIso(m.fecha),
      });
    }
    if (items.length === 0) return;
    const batch = await postSync('POST movimientos-caja', '/movimientos-caja', accessToken, { items }, Crypto.randomUUID());
    for (const r of batch.results) {
      if (r.remote_id && ['created', 'duplicate'].includes(r.status)) await cajasRepo.marcarMovimientoSynced(r.local_id, r.remote_id);
    }
    summary.movimientosCaja = items.length;
  });

  // Cierres AL FINAL: así el esperado que calcula el servidor ya incluye todo lo de este turno.
  await pushEntidad('cajaSesiones', summary, async () => {
    const cierres = await cajasRepo.getCierresPendientes();
    if (cierres.length === 0) return;
    // Por id remoto: así también se cierra un turno que se abrió en otro teléfono.
    const items = cierres.map((x) => ({
      local_id: x.id,
      caja_sesion_id: x.remoteId,
      caja_id: x.cajaRemoteId,
      monto_apertura: x.montoApertura,
      abierta_at: sqliteDateToIso(x.abiertaAt),
      cerrada_at: sqliteDateToIso(x.cerradaAt),
      monto_contado: x.montoContado ?? 0,
      nota_cierre: x.notaCierre,
    }));
    const batch = await postSync('POST caja-sesiones (cierres)', '/caja-sesiones', accessToken, { items }, Crypto.randomUUID());
    for (const r of batch.results) {
      const x = cierres.find((c) => c.id === r.local_id);
      if (x && ['closed', 'unchanged', 'duplicate'].includes(r.status)) await cajasRepo.marcarCierreSynced(x.id);
    }
    summary.cajaSesiones += cierres.length;
  });

  await setPulseAccountLinked();
  return summary;
}
