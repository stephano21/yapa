import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';

/**
 * Identificador de esta instalación de la app. Viaja en el header `X-Device-Id` de cada request a
 * Pulse: los `local_id` que mandamos son autoincrementales de nuestra SQLite, así que dos teléfonos
 * del mismo negocio repiten números; el servidor los distingue por (negocio, dispositivo, local_id).
 *
 * Se guarda en AsyncStorage: sobrevive a actualizaciones de la app y se pierde al reinstalarla,
 * igual que la base local (que es justamente la dueña de esos local_id).
 */
const KEY = 'yapa_device_id';
let cached: string | null = null;
let loading: Promise<string> | null = null;

export function ensureDeviceId(): Promise<string> {
  if (cached) return Promise.resolve(cached);
  loading ??= (async () => {
    let id: string | null = null;
    try {
      id = await AsyncStorage.getItem(KEY);
    } catch {
      // sin storage: se genera uno para esta sesión
    }
    if (!id) {
      id = Crypto.randomUUID();
      try {
        await AsyncStorage.setItem(KEY, id);
      } catch {
        // se reintenta guardar la próxima vez que arranque la app
      }
    }
    cached = id;
    return id;
  })();
  return loading;
}

/** Lectura síncrona para armar headers; null si todavía no se cargó (ver ensureDeviceId). */
export function getDeviceIdSync(): string | null {
  return cached;
}
