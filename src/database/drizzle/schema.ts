import { sqliteTable, integer, real, text, primaryKey } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// Todas las tablas de negocio llevan `tenant_id`: un mismo dispositivo puede pasar por varias
// cuentas/negocios (logout + login con otro tenant), y cada uno cachea su propio catálogo, ventas,
// clientes, etc. sin pisar los de otro. Los repos SIEMPRE filtran/estampan por el tenant activo
// (ver `../tenantContext`) — ninguna query de acá para abajo debería tocar la tabla sin ese filtro.

export const productos = sqliteTable('productos', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  nombre: text('nombre').notNull(),
  precioVenta: real('precio_venta').notNull(),
  precioCosto: real('precio_costo').notNull().default(0),
  precioMinimo: real('precio_minimo'),
  stock: integer('stock').notNull().default(0),
  /** Id del archivo en Pulse (StoredFile) — se asocia con PUT /v1/productos/{id}/imagen, no viaja en el push normal. */
  imagenFileId: text('imagen_file_id'),
  /** URL firmada cacheada del último pull (expira; se refresca solo con el próximo pull). */
  imagenUrl: text('imagen_url'),
  remoteId: text('remote_id'),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
  dirty: integer('dirty').notNull().default(1),
  pendingDelete: integer('pending_delete').notNull().default(0),
});

export const ventas = sqliteTable('ventas', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  fecha: text('fecha').notNull(),
  total: real('total').notNull(),
  metodoPago: text('metodo_pago').notNull(),
  estado: text('estado').default('cobrado'),
  clienteId: integer('cliente_id'),
  /** Quién la vendió — solo viene poblado cuando el pull no está acotado a un vendedor (Dueño). */
  vendedorEmail: text('vendedor_email'),
  /** No nulo = esta venta ES un reverso (viene de un pull, nunca se crea localmente con esto seteado). */
  reversaDeVentaId: text('reversa_de_venta_id'),
  motivoReverso: text('motivo_reverso'),
  remoteId: text('remote_id'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  syncedAt: text('synced_at'),
  dirty: integer('dirty').notNull().default(1),
});

export const ventaDetalle = sqliteTable('venta_detalle', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  ventaId: integer('venta_id').notNull(),
  productoId: integer('producto_id'),
  descripcion: text('descripcion').notNull(),
  cantidad: real('cantidad').notNull(),
  precioUnitario: real('precio_unitario').notNull(),
  subtotal: real('subtotal').notNull(),
  /** No nulo = esta línea reversa (en negativo) una línea puntual de la venta original. */
  reversaDeVentaLineaId: text('reversa_de_venta_linea_id'),
  remoteId: text('remote_id'),
  syncedAt: text('synced_at'),
  dirty: integer('dirty').notNull().default(1),
});

export const clientes = sqliteTable('clientes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  nombre: text('nombre').notNull(),
  deudaInicial: real('deuda_inicial').default(0),
  saldoAFavor: real('saldo_a_favor').default(0),
  remoteId: text('remote_id'),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
  dirty: integer('dirty').notNull().default(0),
  pendingDelete: integer('pending_delete').notNull().default(0),
});

export const cobros = sqliteTable('cobros', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  clienteId: integer('cliente_id').notNull(),
  monto: real('monto').notNull(),
  fecha: text('fecha').notNull(),
  remoteId: text('remote_id'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  syncedAt: text('synced_at'),
  dirty: integer('dirty').notNull().default(1),
});

export const unidadesMedida = sqliteTable('unidades_medida', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  nombre: text('nombre').notNull(),
  unidades: integer('unidades').notNull().default(1),
  remoteId: text('remote_id'),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
  dirty: integer('dirty').notNull().default(0),
  pendingDelete: integer('pending_delete').notNull().default(0),
});

export const proveedores = sqliteTable('proveedores', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  nombre: text('nombre').notNull(),
  telefono: text('telefono'),
  notas: text('notas'),
  deudaInicial: real('deuda_inicial').notNull().default(0),
  remoteId: text('remote_id'),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
  dirty: integer('dirty').notNull().default(1),
  pendingDelete: integer('pending_delete').notNull().default(0),
});

/** Compra a crédito al proveedor: sube lo que se le debe, no mueve caja. */
export const comprasProveedor = sqliteTable('compras_proveedor', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  proveedorId: integer('proveedor_id').notNull(),
  monto: real('monto').notNull(),
  fecha: text('fecha').notNull(),
  nota: text('nota'),
  remoteId: text('remote_id'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  syncedAt: text('synced_at'),
  dirty: integer('dirty').notNull().default(1),
});

/**
 * Pago a proveedor: sale plata, se resta del total vendido del día (neto).
 * Comprobante (transferencias): `comprobanteUri` = foto local pendiente de subir;
 * `comprobanteFileId` = id en Pulse una vez subida; `comprobanteUrl` = URL firmada (temporal) para verla.
 */
export const pagosProveedor = sqliteTable('pagos_proveedor', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: text('tenant_id').notNull(),
  proveedorId: integer('proveedor_id').notNull(),
  monto: real('monto').notNull(),
  metodoPago: text('metodo_pago').notNull(),
  fecha: text('fecha').notNull(),
  nota: text('nota'),
  comprobanteUri: text('comprobante_uri'),
  comprobanteFileId: text('comprobante_file_id'),
  comprobanteUrl: text('comprobante_url'),
  remoteId: text('remote_id'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  syncedAt: text('synced_at'),
  dirty: integer('dirty').notNull().default(1),
});

export const syncState = sqliteTable(
  'sync_state',
  {
    tenantId: text('tenant_id').notNull(),
    resource: text('resource').notNull(),
    lastCursor: text('last_cursor'),
    lastPulledAt: text('last_pulled_at'),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.resource] })]
);

/** Negocios que tienen (o tuvieron) datos cacheados en este dispositivo — para el LRU de `tenantContext`. */
export const localTenants = sqliteTable('local_tenants', {
  tenantId: text('tenant_id').primaryKey(),
  lastUsedAt: text('last_used_at').notNull(),
});
