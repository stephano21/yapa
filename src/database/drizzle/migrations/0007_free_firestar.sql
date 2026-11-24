CREATE TABLE `caja_sesiones` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` text NOT NULL,
	`caja_remote_id` text NOT NULL,
	`monto_apertura` real NOT NULL,
	`abierta_at` text NOT NULL,
	`cerrada_at` text,
	`monto_contado` real,
	`nota_cierre` text,
	`monto_esperado` real,
	`diferencia` real,
	`abierta_por_user_id` text,
	`origen_local_id` integer,
	`sync_error` text,
	`remote_id` text,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	`dirty` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `cajas` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` text NOT NULL,
	`remote_id` text NOT NULL,
	`nombre` text NOT NULL,
	`monto_apertura_sugerido` real DEFAULT 0 NOT NULL,
	`activa` integer DEFAULT 1 NOT NULL,
	`sesion_abierta_remote_id` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `movimientos_caja` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` text NOT NULL,
	`caja_sesion_id` integer NOT NULL,
	`tipo` text NOT NULL,
	`monto` real NOT NULL,
	`concepto` text NOT NULL,
	`fecha` text NOT NULL,
	`remote_id` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`synced_at` text,
	`dirty` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE `cobros` ADD `metodo_pago` text DEFAULT 'Efectivo' NOT NULL;--> statement-breakpoint
ALTER TABLE `cobros` ADD `caja_sesion_id` integer;--> statement-breakpoint
ALTER TABLE `pagos_proveedor` ADD `caja_sesion_id` integer;--> statement-breakpoint
ALTER TABLE `ventas` ADD `caja_sesion_id` integer;