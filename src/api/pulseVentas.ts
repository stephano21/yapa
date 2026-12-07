import { getPulseApiBase } from '../config/pulse';
import { PulseAuthError, pulseAuthorizedHeaders } from './pulseAuth';
import { ensureFreshAccessToken } from './pulseSession';
import { parseJsonBody } from './httpUtils';

export type ReversarVentaLinea = { venta_linea_id: string; cantidad: number };

export type VentaRemota = {
  id: string;
  local_id: number | null;
  fecha: string;
  total: number;
  metodo_pago: string;
  estado: string;
  cliente_id: string | null;
  vendedor_id: string | null;
  vendedor_email: string | null;
  vendedor_nombre?: string | null;
  reversa_de_venta_id: string | null;
  motivo_reverso: string | null;
  created_at: string;
};

function messageFromBody(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (typeof o.detail === 'string' && o.detail.trim()) return o.detail;
    if (typeof o.title === 'string' && o.title.trim()) return o.title;
  }
  return fallback;
}

/**
 * Crea una venta compensatoria (en negativo) que anula total o parcialmente `ventaRemoteId`.
 * Un Vendedor solo puede reversar sus propias ventas; el Dueño, cualquiera del tenant — el
 * backend valida esto, acá solo se llama al endpoint y se propaga el error si lo rechaza.
 */
export async function reversarVenta(
  accessToken: string,
  ventaRemoteId: string,
  lineas: ReversarVentaLinea[],
  motivo: string | null,
  isRetry = false
): Promise<VentaRemota> {
  const base = getPulseApiBase();
  if (!base) {
    throw new PulseAuthError('Configura EXPO_PUBLIC_PULSE_API_URL en .env', 0);
  }

  let res: Response;
  try {
    res = await fetch(`${base}/v1/ventas/${ventaRemoteId}/reverso`, {
      method: 'POST',
      headers: { ...pulseAuthorizedHeaders(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ lineas, motivo }),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new PulseAuthError(`Sin conexión o red: ${msg}`, 0);
  }

  const body = await parseJsonBody(res);
  if (res.ok) return body as VentaRemota;

  if (res.status === 401 && !isRetry) {
    const fresh = await ensureFreshAccessToken();
    if (fresh && fresh !== accessToken) return reversarVenta(fresh, ventaRemoteId, lineas, motivo, true);
  }

  throw new PulseAuthError(messageFromBody(body, res.statusText || 'No se pudo reversar la venta'), res.status);
}
