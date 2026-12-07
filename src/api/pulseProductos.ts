import { getPulseApiBase } from '../config/pulse';
import { PulseAuthError, pulseAuthorizedHeaders } from './pulseAuth';
import { ensureFreshAccessToken } from './pulseSession';
import { parseJsonBody } from './httpUtils';

export type ProductoRemoto = {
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

function productosUrl(path: string): string {
  const base = getPulseApiBase();
  if (!base) {
    throw new PulseAuthError('Configura EXPO_PUBLIC_PULSE_API_URL en .env', 0);
  }
  return `${base}/v1/productos${path}`;
}

function messageFromBody(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (typeof o.detail === 'string' && o.detail.trim()) return o.detail;
    if (typeof o.title === 'string' && o.title.trim()) return o.title;
  }
  return fallback;
}

/**
 * Subí el archivo primero con uploadFile() (pulseFiles.ts) y pasá acá el id que devuelve.
 * `productoRemoteId` es el id de Pulse (no el local de SQLite) — el producto debe estar
 * sincronizado al menos una vez antes de poder ponerle imagen.
 */
export async function setProductoImagen(
  accessToken: string,
  productoRemoteId: string,
  fileId: string,
  isRetry = false
): Promise<ProductoRemoto> {
  let res: Response;
  try {
    res = await fetch(productosUrl(`/${productoRemoteId}/imagen`), {
      method: 'PUT',
      headers: { ...pulseAuthorizedHeaders(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId }),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PulseAuthError(`Sin conexión o red: ${msg}`, 0);
  }

  const body = await parseJsonBody(res);
  if (res.ok) return body as ProductoRemoto;

  if (res.status === 401 && !isRetry) {
    const fresh = await ensureFreshAccessToken();
    if (fresh && fresh !== accessToken) return setProductoImagen(fresh, productoRemoteId, fileId, true);
  }

  throw new PulseAuthError(messageFromBody(body, res.statusText || 'No se pudo actualizar la imagen'), res.status);
}
