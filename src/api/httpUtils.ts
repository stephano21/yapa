export async function parseJsonBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function decodeJwtPayload<T = Record<string, unknown>>(token: string): T | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const atobFn = globalThis.atob as ((d: string) => string) | undefined;
    if (!atobFn) return null;
    const binary = atobFn(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

export function decodeJwtEmail(token: string): string | undefined {
  const payload = decodeJwtPayload<{ email?: string }>(token);
  return typeof payload?.email === 'string' ? payload.email : undefined;
}

export function decodeJwtTenantId(token: string): string | undefined {
  const payload = decodeJwtPayload<{ tenant_id?: string }>(token);
  return typeof payload?.tenant_id === 'string' ? payload.tenant_id : undefined;
}

/** ClaimTypes.Role de .NET (namespace 2008/06) — ver backend TokenService. Puede venir como string o string[]. */
const ROLE_CLAIM_TYPE = 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role';

export function decodeJwtRoles(token: string): string[] {
  const payload = decodeJwtPayload<Record<string, unknown>>(token);
  const value = payload?.[ROLE_CLAIM_TYPE];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return [value];
  return [];
}
