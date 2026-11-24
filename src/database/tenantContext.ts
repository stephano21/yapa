import * as SecureStore from 'expo-secure-store';
import { and, desc, eq } from 'drizzle-orm';
import { db } from './drizzle/client';
import {
  productos,
  ventas,
  ventaDetalle,
  clientes,
  cobros,
  unidadesMedida,
  proveedores,
  comprasProveedor,
  pagosProveedor,
  cajas,
  cajaSesiones,
  movimientosCaja,
  syncState,
  localTenants,
} from './drizzle/schema';
import { useYapaStore } from '../store/useYapaStore';

/**
 * Dueño de "qué tenant está activo" en este dispositivo. Cada tabla de negocio tiene su propia
 * columna `tenant_id`, así que un mismo teléfono puede tener catálogo/ventas/clientes cacheados
 * de varios negocios a la vez sin que se mezclen entre sí — cada uno queda invisible hasta que
 * ese tenant vuelve a iniciar sesión acá. Para que eso no crezca sin límite, se conserva como
 * mucho `MAX_TENANTS_EN_CACHE` negocios; el resto se purga (solo si ya no tienen cambios sin
 * sincronizar) cada vez que se activa un tenant nuevo.
 */

/** Sobrevive al logout a propósito: es el último tenant que tuvo sesión en este dispositivo. */
const KEY_LAST_TENANT = 'yapa_pulse_last_tenant_id';
const MAX_TENANTS_EN_CACHE = 2;

let currentTenantId: string | null = null;

/** Lectura síncrona para los repos. Solo válida después de activateTenant()/restoreCurrentTenantId(). */
export function getCurrentTenantId(): string {
  if (!currentTenantId) {
    throw new Error('No hay tenant activo: activateTenant() debe correr antes de usar los repos locales.');
  }
  return currentTenantId;
}

export function hasCurrentTenantId(): boolean {
  return currentTenantId != null;
}

/** Restaura el tenant activo en memoria al reabrir la app con una sesión ya vigente (sin disparar limpieza). */
export function restoreCurrentTenantId(tenantId: string): void {
  currentTenantId = tenantId;
}

async function tocarUltimoUso(tenantId: string): Promise<void> {
  const now = new Date().toISOString();
  await db
    .insert(localTenants)
    .values({ tenantId, lastUsedAt: now })
    .onConflictDoUpdate({ target: localTenants.tenantId, set: { lastUsedAt: now } });
}

async function tenantTieneCambiosSinSincronizar(tenantId: string): Promise<boolean> {
  const filtro = <T extends { tenantId: unknown; dirty: unknown }>(tabla: T) =>
    and(eq(tabla.tenantId as never, tenantId), eq(tabla.dirty as never, 1));

  const resultados = await Promise.all([
    db.select({ id: productos.id }).from(productos).where(filtro(productos)).limit(1),
    db.select({ id: ventas.id }).from(ventas).where(filtro(ventas)).limit(1),
    db.select({ id: clientes.id }).from(clientes).where(filtro(clientes)).limit(1),
    db.select({ id: cobros.id }).from(cobros).where(filtro(cobros)).limit(1),
    db.select({ id: unidadesMedida.id }).from(unidadesMedida).where(filtro(unidadesMedida)).limit(1),
    db.select({ id: proveedores.id }).from(proveedores).where(filtro(proveedores)).limit(1),
    db.select({ id: comprasProveedor.id }).from(comprasProveedor).where(filtro(comprasProveedor)).limit(1),
    db.select({ id: pagosProveedor.id }).from(pagosProveedor).where(filtro(pagosProveedor)).limit(1),
    db.select({ id: cajaSesiones.id }).from(cajaSesiones).where(filtro(cajaSesiones)).limit(1),
    db.select({ id: movimientosCaja.id }).from(movimientosCaja).where(filtro(movimientosCaja)).limit(1),
  ]);
  return resultados.some((r) => r.length > 0);
}

/** Vacía TODO lo local de un tenant específico (catálogo, ventas, clientes, cursores de sync). */
async function purgarTenant(tenantId: string): Promise<void> {
  await db.delete(ventaDetalle).where(eq(ventaDetalle.tenantId, tenantId));
  await db.delete(ventas).where(eq(ventas.tenantId, tenantId));
  await db.delete(cobros).where(eq(cobros.tenantId, tenantId));
  await db.delete(comprasProveedor).where(eq(comprasProveedor.tenantId, tenantId));
  await db.delete(pagosProveedor).where(eq(pagosProveedor.tenantId, tenantId));
  await db.delete(movimientosCaja).where(eq(movimientosCaja.tenantId, tenantId));
  await db.delete(cajaSesiones).where(eq(cajaSesiones.tenantId, tenantId));
  await db.delete(cajas).where(eq(cajas.tenantId, tenantId));
  await db.delete(productos).where(eq(productos.tenantId, tenantId));
  await db.delete(clientes).where(eq(clientes.tenantId, tenantId));
  await db.delete(unidadesMedida).where(eq(unidadesMedida.tenantId, tenantId));
  await db.delete(proveedores).where(eq(proveedores.tenantId, tenantId));
  await db.delete(syncState).where(eq(syncState.tenantId, tenantId));
  await db.delete(localTenants).where(eq(localTenants.tenantId, tenantId));
}

/** Purga (LRU) los tenants cacheados de más, siempre que ya no tengan cambios pendientes de enviar. */
async function evictarTenantsViejos(tenantActivo: string): Promise<void> {
  const conocidos = await db.select().from(localTenants).orderBy(desc(localTenants.lastUsedAt));
  const otros = conocidos.filter((t) => t.tenantId !== tenantActivo);
  const candidatos = otros.slice(Math.max(0, MAX_TENANTS_EN_CACHE - 1));
  for (const t of candidatos) {
    if (await tenantTieneCambiosSinSincronizar(t.tenantId)) continue; // se reintenta en el próximo cambio de tenant
    await purgarTenant(t.tenantId);
  }
}

/** La primera vez que se activa un tenant en este dispositivo, arranca con las unidades por defecto. */
async function seedUnidadesSiHaceFalta(tenantId: string): Promise<void> {
  const existente = await db.select({ id: unidadesMedida.id }).from(unidadesMedida).where(eq(unidadesMedida.tenantId, tenantId)).limit(1);
  if (existente.length > 0) return;
  await db.insert(unidadesMedida).values([
    { tenantId, nombre: 'Unidad', unidades: 1, dirty: 0 },
    { tenantId, nombre: 'Docena', unidades: 12, dirty: 0 },
  ]);
}

/**
 * Activa un tenant como "el de ahora" para todos los repos: se llama al terminar un login
 * exitoso. No borra nada del tenant que se activa (si ya tenía caché de una sesión anterior en
 * este dispositivo, se reusa tal cual); solo puede purgar OTROS tenants que quedaron de más.
 */
export async function activateTenant(tenantId: string): Promise<void> {
  if (currentTenantId === tenantId) return; // ya activo (p. ej. un refresh de token de la misma sesión): nada que hacer
  const esCambioDeTenant = currentTenantId !== null;
  currentTenantId = tenantId;
  await SecureStore.setItemAsync(KEY_LAST_TENANT, tenantId);
  await tocarUltimoUso(tenantId);
  await seedUnidadesSiHaceFalta(tenantId);
  await evictarTenantsViejos(tenantId);
  if (esCambioDeTenant) {
    useYapaStore.getState().clearCart();
  }
}

/** El último tenant conocido en este dispositivo (sobrevive al logout). Usado por el backfill de migración. */
export async function getLastKnownTenantId(): Promise<string | null> {
  return SecureStore.getItemAsync(KEY_LAST_TENANT);
}

/**
 * Corre una sola vez, justo después de la migración que agregó `tenant_id` (ver
 * 0003_next_victor_mancha.sql): esa migración lo rellenó con '' porque SQLite no permite un
 * ADD COLUMN ... NOT NULL sin default. Acá se completa con el último tenant conocido del
 * dispositivo (si existe) o, si no hay forma de saber de quién es esa caché, se borra —
 * exactamente lo que ya hacía el fix anterior (resetLocalDatabase), pero ahora por fila en vez
 * de vaciar toda la base.
 */
export async function backfillTenantIdDespuesDeMigrar(): Promise<void> {
  const lastTenant = await getLastKnownTenantId();

  if (!lastTenant) {
    await db.delete(ventaDetalle).where(eq(ventaDetalle.tenantId, ''));
    await db.delete(ventas).where(eq(ventas.tenantId, ''));
    await db.delete(cobros).where(eq(cobros.tenantId, ''));
    await db.delete(comprasProveedor).where(eq(comprasProveedor.tenantId, ''));
    await db.delete(pagosProveedor).where(eq(pagosProveedor.tenantId, ''));
    await db.delete(productos).where(eq(productos.tenantId, ''));
    await db.delete(clientes).where(eq(clientes.tenantId, ''));
    await db.delete(unidadesMedida).where(eq(unidadesMedida.tenantId, ''));
    await db.delete(proveedores).where(eq(proveedores.tenantId, ''));
    await db.delete(syncState).where(eq(syncState.tenantId, ''));
    return;
  }

  await db.update(ventaDetalle).set({ tenantId: lastTenant }).where(eq(ventaDetalle.tenantId, ''));
  await db.update(ventas).set({ tenantId: lastTenant }).where(eq(ventas.tenantId, ''));
  await db.update(cobros).set({ tenantId: lastTenant }).where(eq(cobros.tenantId, ''));
  await db.update(comprasProveedor).set({ tenantId: lastTenant }).where(eq(comprasProveedor.tenantId, ''));
  await db.update(pagosProveedor).set({ tenantId: lastTenant }).where(eq(pagosProveedor.tenantId, ''));
  await db.update(productos).set({ tenantId: lastTenant }).where(eq(productos.tenantId, ''));
  await db.update(clientes).set({ tenantId: lastTenant }).where(eq(clientes.tenantId, ''));
  await db.update(unidadesMedida).set({ tenantId: lastTenant }).where(eq(unidadesMedida.tenantId, ''));
  await db.update(proveedores).set({ tenantId: lastTenant }).where(eq(proveedores.tenantId, ''));
  await db.update(syncState).set({ tenantId: lastTenant }).where(eq(syncState.tenantId, ''));
  await tocarUltimoUso(lastTenant);
}
