ALTER TABLE `venta_detalle` ADD `reversa_de_venta_linea_id` text;--> statement-breakpoint
ALTER TABLE `ventas` ADD `reversa_de_venta_id` text;--> statement-breakpoint
ALTER TABLE `ventas` ADD `motivo_reverso` text;