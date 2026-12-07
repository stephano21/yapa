import { migrate } from 'drizzle-orm/expo-sqlite/migrator';
import { db } from './client';
import migrations from './migrations/migrations';
import { backfillTenantIdDespuesDeMigrar } from '../tenantContext';

/**
 * Corre las migraciones de schema y, si la que agregó `tenant_id` (0003) recién corrió por
 * primera vez en este dispositivo, completa esa columna (ver tenantContext.ts). El seed de
 * unidades por defecto ahora es por tenant — se maneja en tenantContext.activateTenant(), no acá.
 */
export async function runMigrations(): Promise<void> {
  await migrate(db, migrations);
  await backfillTenantIdDespuesDeMigrar();
}
