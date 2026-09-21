CREATE TABLE `local_tenants` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`last_used_at` text NOT NULL
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_sync_state` (
	`tenant_id` text NOT NULL,
	`resource` text NOT NULL,
	`last_cursor` text,
	`last_pulled_at` text,
	PRIMARY KEY(`tenant_id`, `resource`)
);
--> statement-breakpoint
INSERT INTO `__new_sync_state`("tenant_id", "resource", "last_cursor", "last_pulled_at") SELECT "tenant_id", "resource", "last_cursor", "last_pulled_at" FROM `sync_state`;--> statement-breakpoint
DROP TABLE `sync_state`;--> statement-breakpoint
ALTER TABLE `__new_sync_state` RENAME TO `sync_state`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
-- SQLite no permite ADD COLUMN ... NOT NULL sin DEFAULT. Se agrega con un default temporal
-- ('' = "sin tenant asignado todavía") y runMigrations() lo completa justo después: usa el último
-- tenant_id conocido de este dispositivo si existe, o borra la fila si no hay forma de saber de
-- quién es (ver database/tenantContext.ts#backfillTenantIdDespuesDeMigrar).
ALTER TABLE `clientes` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `cobros` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `compras_proveedor` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `pagos_proveedor` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `productos` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `proveedores` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `unidades_medida` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `venta_detalle` ADD `tenant_id` text NOT NULL DEFAULT '';--> statement-breakpoint
ALTER TABLE `ventas` ADD `tenant_id` text NOT NULL DEFAULT '';