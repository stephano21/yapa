import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { addDatabaseChangeListener } from 'expo-sqlite';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Modal,
  Pressable,
  TextInput,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
} from 'react-native';
import { X, Lock, LockOpen, ArrowDownCircle, ArrowUpCircle, Store } from 'lucide-react-native';
import { cajasRepo, type ArqueoLocal, type Caja, type CajaSesion, type MovimientoCaja, type TipoMovimientoCaja } from '../database/repositories/cajasRepo';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { runSyncCycle } from '../sync/SyncOrchestrator';
import type { ColorPalette } from '../theme';

const money = (n: number) => `$${n.toFixed(2)}`;

function hora(fechaLocal: string): string {
  return new Date(fechaLocal).toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit' });
}

function fechaHora(fechaLocal: string): string {
  return new Date(fechaLocal).toLocaleString('es-EC', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function parseMonto(s: string): number {
  return parseFloat(s.replace(',', '.'));
}

const TIPOS: { tipo: TipoMovimientoCaja; label: string; ayuda: string }[] = [
  { tipo: 'Gasto', label: 'Gasto', ayuda: 'Ej: botellón de agua, taxi' },
  { tipo: 'Retiro', label: 'Retiro', ayuda: 'Ej: depósito al banco' },
  { tipo: 'Ingreso', label: 'Ingreso', ayuda: 'Ej: sencillo que trajo el dueño' },
];

/**
 * Caja: abrir turno con el fondo, registrar gastos/retiros/ingresos y cerrar contando el efectivo.
 * Arqueo ciego: el Vendedor nunca ve cuánto "debería" haber; solo Dueño/Gerente ven el esperado.
 */
export default function CajaScreen() {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const { esVendedor, accessToken } = useAuth();
  const puedeVerArqueo = !esVendedor;

  const [cargando, setCargando] = useState(true);
  const [refrescando, setRefrescando] = useState(false);
  const [cajas, setCajas] = useState<Caja[]>([]);
  const [abiertasPorCaja, setAbiertasPorCaja] = useState<Record<string, CajaSesion | null>>({});
  const [sesion, setSesion] = useState<CajaSesion | null>(null);
  const [cajaNombre, setCajaNombre] = useState('');
  const [movimientos, setMovimientos] = useState<MovimientoCaja[]>([]);
  const [arqueo, setArqueo] = useState<ArqueoLocal | null>(null);
  const [historial, setHistorial] = useState<CajaSesion[]>([]);
  const [nombresCaja, setNombresCaja] = useState<Record<string, string>>({});

  // Abrir
  const [abrirCaja, setAbrirCaja] = useState<Caja | null>(null);
  const [montoApertura, setMontoApertura] = useState('');
  // Movimiento
  const [movTipo, setMovTipo] = useState<TipoMovimientoCaja | null>(null);
  const [movMonto, setMovMonto] = useState('');
  const [movConcepto, setMovConcepto] = useState('');
  // Cierre
  const [showCierre, setShowCierre] = useState(false);
  const [contado, setContado] = useState('');
  const [nota, setNota] = useState('');
  const [resultadoCierre, setResultadoCierre] = useState<{ contado: number; arqueo: ArqueoLocal | null } | null>(null);
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(async () => {
    try {
      const [activas, actual, hist] = await Promise.all([cajasRepo.getActivas(), cajasRepo.getSesionActual(), cajasRepo.getHistorial(15)]);
      setCajas(activas);
      setSesion(actual);
      setHistorial(hist);

      const abiertas: Record<string, CajaSesion | null> = {};
      const nombres: Record<string, string> = {};
      for (const c of activas) {
        abiertas[c.remoteId] = await cajasRepo.getAbiertaDeCaja(c.remoteId);
        nombres[c.remoteId] = c.nombre;
      }
      for (const h of hist) if (!nombres[h.cajaRemoteId]) nombres[h.cajaRemoteId] = await cajasRepo.getNombre(h.cajaRemoteId);
      setAbiertasPorCaja(abiertas);
      setNombresCaja(nombres);

      if (actual) {
        setCajaNombre(nombres[actual.cajaRemoteId] ?? (await cajasRepo.getNombre(actual.cajaRemoteId)));
        setMovimientos(await cajasRepo.getMovimientos(actual.id));
        setArqueo(puedeVerArqueo ? await cajasRepo.calcularArqueoLocal(actual) : null);
      } else {
        setMovimientos([]);
        setArqueo(null);
      }
    } finally {
      setCargando(false);
    }
  }, [puedeVerArqueo]);

  // Mientras la pantalla está visible, se refresca sola cuando el sync en segundo plano toca cajas
  // (ej. "sin sincronizar" → sincronizado, turnos/cajas que llegan por pull).
  const enFoco = useRef(false);
  useFocusEffect(
    useCallback(() => {
      enFoco.current = true;
      void cargar();
      return () => {
        enFoco.current = false;
      };
    }, [cargar])
  );
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = addDatabaseChangeListener((ev) => {
      if (!enFoco.current || !['caja_sesiones', 'movimientos_caja', 'cajas'].includes(ev.tableName)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void cargar(), 400);
    });
    return () => {
      if (timer) clearTimeout(timer);
      sub.remove();
    };
  }, [cargar]);

  const refrescar = useCallback(async () => {
    setRefrescando(true);
    try {
      if (accessToken) await runSyncCycle(accessToken, { silent: true });
      await cargar();
    } finally {
      setRefrescando(false);
    }
  }, [accessToken, cargar]);

  // ─────────── acciones ───────────

  const onElegirCaja = (c: Caja) => {
    const abierta = abiertasPorCaja[c.remoteId];
    if (abierta) {
      Alert.alert(c.nombre, 'Esta caja ya tiene un turno abierto. ¿Quieres trabajar en ese turno desde este teléfono?', [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Usar este turno',
          onPress: async () => {
            await cajasRepo.unirse(abierta.id);
            await cargar();
          },
        },
      ]);
      return;
    }
    setAbrirCaja(c);
    setMontoApertura(c.montoAperturaSugerido.toFixed(2));
  };

  const confirmarApertura = async () => {
    if (!abrirCaja) return;
    const monto = parseMonto(montoApertura);
    if (!Number.isFinite(monto) || monto < 0) {
      Alert.alert('Abrir caja', 'Ingresa con cuánto efectivo abres la caja.');
      return;
    }
    setGuardando(true);
    try {
      await cajasRepo.abrir(abrirCaja.remoteId, monto);
      setAbrirCaja(null);
      await cargar();
    } catch (e) {
      Alert.alert('Abrir caja', e instanceof Error ? e.message : 'No se pudo abrir la caja.');
    } finally {
      setGuardando(false);
    }
  };

  const guardarMovimiento = async () => {
    if (!sesion || !movTipo) return;
    const monto = parseMonto(movMonto);
    if (!Number.isFinite(monto) || monto <= 0) {
      Alert.alert(movTipo, 'Ingresa un monto mayor a cero.');
      return;
    }
    if (!movConcepto.trim()) {
      Alert.alert(movTipo, 'Escribe el concepto (para qué fue).');
      return;
    }
    setGuardando(true);
    try {
      await cajasRepo.registrarMovimiento({ sesionId: sesion.id, tipo: movTipo, monto, concepto: movConcepto });
      setMovTipo(null);
      await cargar();
    } finally {
      setGuardando(false);
    }
  };

  const confirmarCierre = () => {
    if (!sesion) return;
    const monto = parseMonto(contado);
    if (!Number.isFinite(monto) || monto < 0) {
      Alert.alert('Cerrar caja', 'Cuenta el efectivo del cajón e ingresa el total.');
      return;
    }
    Alert.alert('Cerrar caja', `¿Cerrar ${cajaNombre} con ${money(monto)} contados? Ya no podrás vender en este turno.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Cerrar caja',
        style: 'destructive',
        onPress: async () => {
          setGuardando(true);
          try {
            const arq = puedeVerArqueo ? await cajasRepo.calcularArqueoLocal(sesion) : null;
            await cajasRepo.cerrar(sesion.id, monto, nota);
            setShowCierre(false);
            setResultadoCierre({ contado: monto, arqueo: arq });
            await cargar();
          } finally {
            setGuardando(false);
          }
        },
      },
    ]);
  };

  // ─────────── render ───────────

  if (cargando) {
    return (
      <View style={[styles.container, styles.centro, { paddingTop: insets.top }]}>
        <ActivityIndicator color={colors.verde} />
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={<RefreshControl refreshing={refrescando} onRefresh={refrescar} tintColor={colors.verde} />}
      >
        <Text style={styles.titulo}>Caja</Text>

        {sesion ? (
          <>
            <View style={styles.card}>
              <View style={styles.filaTitulo}>
                <LockOpen size={20} color={colors.verde} />
                <Text style={styles.cardTitulo}>{cajaNombre}</Text>
                <View style={styles.badgeAbierta}>
                  <Text style={styles.badgeAbiertaTexto}>Abierta</Text>
                </View>
              </View>
              <Text style={styles.suave}>
                Desde las {hora(sesion.abiertaAt)} · fondo {money(sesion.montoApertura)}
              </Text>
              {!sesion.remoteId && <Text style={styles.pendiente}>Pendiente de sincronizar</Text>}

              {arqueo && (
                <View style={styles.arqueoBox}>
                  <Linea styles={styles} label="Fondo" valor={arqueo.montoApertura} />
                  <Linea styles={styles} label="Ventas en efectivo" valor={arqueo.ventasEfectivo} signo="+" />
                  {arqueo.cobrosEfectivo !== 0 && <Linea styles={styles} label="Cobros en efectivo" valor={arqueo.cobrosEfectivo} signo="+" />}
                  {arqueo.ingresos !== 0 && <Linea styles={styles} label="Ingresos" valor={arqueo.ingresos} signo="+" />}
                  {arqueo.pagosEfectivo !== 0 && <Linea styles={styles} label="Pagos a proveedores" valor={arqueo.pagosEfectivo} signo="−" />}
                  {arqueo.retiros !== 0 && <Linea styles={styles} label="Retiros" valor={arqueo.retiros} signo="−" />}
                  {arqueo.gastos !== 0 && <Linea styles={styles} label="Gastos" valor={arqueo.gastos} signo="−" />}
                  <View style={styles.separador} />
                  <Linea styles={styles} label="Debería haber" valor={arqueo.esperado} fuerte />
                  {arqueo.ventasTransferencia !== 0 && (
                    <Text style={styles.suaveChico}>Además {money(arqueo.ventasTransferencia)} en transferencias (no pasan por el cajón)</Text>
                  )}
                </View>
              )}

              <View style={styles.botonesMov}>
                {TIPOS.map((t) => (
                  <TouchableOpacity
                    key={t.tipo}
                    style={styles.btnMov}
                    activeOpacity={0.8}
                    onPress={() => {
                      setMovTipo(t.tipo);
                      setMovMonto('');
                      setMovConcepto('');
                    }}
                  >
                    {t.tipo === 'Ingreso' ? (
                      <ArrowDownCircle size={18} color={colors.verde} />
                    ) : (
                      <ArrowUpCircle size={18} color={colors.naranja} />
                    )}
                    <Text style={styles.btnMovTexto}>{t.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <TouchableOpacity
                style={styles.btnCerrar}
                activeOpacity={0.85}
                onPress={() => {
                  setContado('');
                  setNota('');
                  setShowCierre(true);
                }}
              >
                <Lock size={18} color={colors.onPrimario} />
                <Text style={styles.btnCerrarTexto}>Cerrar caja</Text>
              </TouchableOpacity>
            </View>

            <Text style={styles.seccion}>Movimientos del turno</Text>
            {movimientos.length === 0 ? (
              <Text style={styles.vacio}>Sin gastos, retiros ni ingresos todavía.</Text>
            ) : (
              <View style={styles.card}>
                {movimientos.map((m) => (
                  <View key={m.id} style={styles.movFila}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.movConcepto}>{m.concepto}</Text>
                      <Text style={styles.suaveChico}>
                        {m.tipo} · {hora(m.fecha)}
                        {m.dirty === 1 ? ' · sin sincronizar' : ''}
                      </Text>
                    </View>
                    <Text style={[styles.movMonto, { color: m.tipo === 'Ingreso' ? colors.verde : colors.naranja }]}>
                      {m.tipo === 'Ingreso' ? '+' : '−'}
                      {money(m.monto)}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </>
        ) : cajas.length === 0 ? (
          <View style={[styles.card, styles.centro]}>
            <Store size={36} color={colors.textoSuave} />
            <Text style={styles.cardTitulo}>Tu negocio no usa cajas todavía</Text>
            <Text style={[styles.suave, { textAlign: 'center' }]}>
              El dueño puede crearlas desde el panel web (Mi negocio → Caja). Mientras tanto puedes vender normalmente.
            </Text>
          </View>
        ) : (
          <>
            <Text style={styles.suave}>Elige la caja con la que vas a trabajar. Necesitas una caja abierta para vender.</Text>
            {cajas.map((c) => {
              const abierta = abiertasPorCaja[c.remoteId];
              return (
                <TouchableOpacity key={c.id} style={styles.card} activeOpacity={0.85} onPress={() => onElegirCaja(c)}>
                  <View style={styles.filaTitulo}>
                    {abierta ? <LockOpen size={20} color={colors.verde} /> : <Lock size={20} color={colors.textoSuave} />}
                    <Text style={styles.cardTitulo}>{c.nombre}</Text>
                  </View>
                  <Text style={styles.suave}>
                    {abierta ? `Turno abierto desde ${fechaHora(abierta.abiertaAt)}` : `Fondo sugerido ${money(c.montoAperturaSugerido)}`}
                  </Text>
                  <Text style={styles.accion}>{abierta ? 'Usar este turno' : 'Abrir caja'}</Text>
                </TouchableOpacity>
              );
            })}
          </>
        )}

        {historial.length > 0 && (
          <>
            <Text style={styles.seccion}>Turnos cerrados</Text>
            <View style={styles.card}>
              {historial.map((h) => (
                <View key={h.id} style={styles.movFila}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.movConcepto}>{nombresCaja[h.cajaRemoteId] ?? 'Caja'}</Text>
                    <Text style={styles.suaveChico}>
                      {h.cerradaAt ? fechaHora(h.cerradaAt) : ''} · contado {money(h.montoContado ?? 0)}
                      {h.dirty === 1 ? ' · sin sincronizar' : ''}
                    </Text>
                  </View>
                  {puedeVerArqueo && h.diferencia != null && <Diferencia styles={styles} colors={colors} diferencia={h.diferencia} />}
                </View>
              ))}
            </View>
          </>
        )}
      </ScrollView>

      {/* Abrir caja */}
      <Modal visible={abrirCaja !== null} transparent animationType="fade" onRequestClose={() => setAbrirCaja(null)}>
        <Pressable style={styles.overlay} onPress={() => setAbrirCaja(null)}>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <Pressable style={styles.modal} onPress={(e) => e.stopPropagation()}>
              <Cabecera styles={styles} colors={colors} titulo={`Abrir ${abrirCaja?.nombre ?? 'caja'}`} onCerrar={() => setAbrirCaja(null)} />
              <Text style={styles.label}>¿Con cuánto efectivo abres? ($)</Text>
              <TextInput
                style={styles.input}
                value={montoApertura}
                onChangeText={setMontoApertura}
                keyboardType="decimal-pad"
                selectTextOnFocus
                placeholderTextColor={colors.textoSuave}
              />
              <Text style={styles.suaveChico}>Es el sencillo para dar cambio. Cuéntalo antes de empezar.</Text>
              <BotonPrimario styles={styles} texto={guardando ? 'Abriendo…' : 'Abrir caja'} disabled={guardando} onPress={confirmarApertura} />
            </Pressable>
          </KeyboardAvoidingView>
        </Pressable>
      </Modal>

      {/* Movimiento */}
      <Modal visible={movTipo !== null} transparent animationType="fade" onRequestClose={() => setMovTipo(null)}>
        <Pressable style={styles.overlay} onPress={() => setMovTipo(null)}>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <Pressable style={styles.modal} onPress={(e) => e.stopPropagation()}>
              <Cabecera styles={styles} colors={colors} titulo={`Registrar ${movTipo?.toLowerCase() ?? ''}`} onCerrar={() => setMovTipo(null)} />
              <Text style={styles.label}>Monto ($)</Text>
              <TextInput
                style={styles.input}
                value={movMonto}
                onChangeText={setMovMonto}
                keyboardType="decimal-pad"
                placeholder="0.00"
                placeholderTextColor={colors.textoSuave}
              />
              <Text style={styles.label}>Concepto</Text>
              <TextInput
                style={styles.input}
                value={movConcepto}
                onChangeText={setMovConcepto}
                placeholder={TIPOS.find((t) => t.tipo === movTipo)?.ayuda}
                placeholderTextColor={colors.textoSuave}
              />
              <BotonPrimario styles={styles} texto={guardando ? 'Guardando…' : 'Guardar'} disabled={guardando} onPress={guardarMovimiento} />
            </Pressable>
          </KeyboardAvoidingView>
        </Pressable>
      </Modal>

      {/* Cierre (ciego para el Vendedor: no se muestra el esperado) */}
      <Modal visible={showCierre} transparent animationType="fade" onRequestClose={() => setShowCierre(false)}>
        <Pressable style={styles.overlay} onPress={() => setShowCierre(false)}>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <Pressable style={styles.modal} onPress={(e) => e.stopPropagation()}>
              <Cabecera styles={styles} colors={colors} titulo={`Cerrar ${cajaNombre}`} onCerrar={() => setShowCierre(false)} />
              <Text style={styles.suave}>Cuenta todo el efectivo del cajón (incluido el fondo) e ingresa el total.</Text>
              <Text style={styles.label}>Efectivo contado ($)</Text>
              <TextInput
                style={styles.input}
                value={contado}
                onChangeText={setContado}
                keyboardType="decimal-pad"
                placeholder="0.00"
                placeholderTextColor={colors.textoSuave}
                autoFocus
              />
              <Text style={styles.label}>Nota (opcional)</Text>
              <TextInput
                style={styles.input}
                value={nota}
                onChangeText={setNota}
                placeholder="Ej: faltó cambio de un billete"
                placeholderTextColor={colors.textoSuave}
              />
              <BotonPrimario styles={styles} texto={guardando ? 'Cerrando…' : 'Cerrar caja'} disabled={guardando} onPress={confirmarCierre} />
            </Pressable>
          </KeyboardAvoidingView>
        </Pressable>
      </Modal>

      {/* Resultado del cierre */}
      <Modal visible={resultadoCierre !== null} transparent animationType="fade" onRequestClose={() => setResultadoCierre(null)}>
        <Pressable style={styles.overlay} onPress={() => setResultadoCierre(null)}>
          <Pressable style={styles.modal} onPress={(e) => e.stopPropagation()}>
            <Cabecera styles={styles} colors={colors} titulo="Caja cerrada" onCerrar={() => setResultadoCierre(null)} />
            {resultadoCierre && (
              <>
                <Linea styles={styles} label="Contaste" valor={resultadoCierre.contado} fuerte />
                {resultadoCierre.arqueo ? (
                  <>
                    <Linea styles={styles} label="Debería haber" valor={resultadoCierre.arqueo.esperado} />
                    <View style={[styles.filaEntre, { marginTop: 8 }]}>
                      <Text style={styles.lineaTexto}>Diferencia</Text>
                      <Diferencia styles={styles} colors={colors} diferencia={resultadoCierre.contado - resultadoCierre.arqueo.esperado} />
                    </View>
                    <Text style={styles.suaveChico}>Calculado con lo de este teléfono; el panel web muestra el arqueo oficial.</Text>
                  </>
                ) : (
                  <Text style={[styles.suave, { marginTop: 8 }]}>Listo. El dueño revisará el arqueo.</Text>
                )}
                <BotonPrimario styles={styles} texto="Entendido" onPress={() => setResultadoCierre(null)} />
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

type Styles = ReturnType<typeof createStyles>;

function Linea({ styles, label, valor, signo, fuerte }: { styles: Styles; label: string; valor: number; signo?: '+' | '−'; fuerte?: boolean }) {
  return (
    <View style={styles.filaEntre}>
      <Text style={[styles.lineaTexto, fuerte && styles.fuerte]}>{label}</Text>
      <Text style={[styles.lineaTexto, fuerte && styles.fuerte]}>
        {signo && valor !== 0 ? `${signo} ` : ''}
        {money(valor)}
      </Text>
    </View>
  );
}

function Diferencia({ styles, colors, diferencia }: { styles: Styles; colors: ColorPalette; diferencia: number }) {
  if (Math.abs(diferencia) < 0.005) return <Text style={[styles.badgeDif, { color: colors.verde }]}>Cuadra</Text>;
  return diferencia > 0 ? (
    <Text style={[styles.badgeDif, { color: colors.verde }]}>Sobran {money(diferencia)}</Text>
  ) : (
    <Text style={[styles.badgeDif, { color: colors.naranja }]}>Faltan {money(-diferencia)}</Text>
  );
}

function Cabecera({ styles, colors, titulo, onCerrar }: { styles: Styles; colors: ColorPalette; titulo: string; onCerrar: () => void }) {
  return (
    <View style={styles.modalHeader}>
      <Text style={styles.modalTitulo}>{titulo}</Text>
      <TouchableOpacity onPress={onCerrar} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
        <X size={24} color={colors.texto} />
      </TouchableOpacity>
    </View>
  );
}

function BotonPrimario({ styles, texto, onPress, disabled }: { styles: Styles; texto: string; onPress: () => void; disabled?: boolean }) {
  return (
    <TouchableOpacity style={[styles.btnPrimario, disabled && { opacity: 0.65 }]} onPress={onPress} disabled={disabled} activeOpacity={0.85}>
      <Text style={styles.btnPrimarioTexto}>{texto}</Text>
    </TouchableOpacity>
  );
}

function createStyles(colors: ColorPalette) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.fondo },
    centro: { alignItems: 'center', justifyContent: 'center', gap: 8 },
    scroll: { padding: 16, gap: 12, paddingBottom: 32 },
    titulo: { fontSize: 26, fontWeight: '700', color: colors.texto, marginBottom: 4 },
    seccion: { fontSize: 15, fontWeight: '700', color: colors.textoSuave, marginTop: 8 },
    card: {
      backgroundColor: colors.superficie,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.borde,
      gap: 6,
    },
    filaTitulo: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    cardTitulo: { fontSize: 18, fontWeight: '700', color: colors.texto, flexShrink: 1 },
    badgeAbierta: { backgroundColor: colors.verde, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 2, marginLeft: 'auto' },
    badgeAbiertaTexto: { fontSize: 12, fontWeight: '700', color: colors.onPrimario },
    suave: { fontSize: 14, color: colors.textoSuave },
    suaveChico: { fontSize: 12, color: colors.textoSuave, marginTop: 2 },
    pendiente: { fontSize: 12, color: colors.naranja, fontWeight: '600' },
    accion: { fontSize: 15, fontWeight: '700', color: colors.verde, marginTop: 4 },
    vacio: { fontSize: 14, color: colors.textoSuave, fontStyle: 'italic' },
    arqueoBox: { marginTop: 10, padding: 12, borderRadius: 12, backgroundColor: colors.fondo, gap: 4 },
    separador: { height: 1, backgroundColor: colors.borde, marginVertical: 4 },
    filaEntre: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    lineaTexto: { fontSize: 15, color: colors.texto },
    fuerte: { fontWeight: '700', fontSize: 16 },
    botonesMov: { flexDirection: 'row', gap: 8, marginTop: 12 },
    btnMov: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: 12,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.borde,
      backgroundColor: colors.fondo,
    },
    btnMovTexto: { fontSize: 14, fontWeight: '600', color: colors.texto },
    btnCerrar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: colors.naranja,
      borderRadius: 12,
      paddingVertical: 14,
      marginTop: 10,
    },
    btnCerrarTexto: { fontSize: 16, fontWeight: '700', color: colors.onPrimario },
    movFila: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
    movConcepto: { fontSize: 15, fontWeight: '600', color: colors.texto },
    movMonto: { fontSize: 15, fontWeight: '700' },
    badgeDif: { fontSize: 14, fontWeight: '700' },
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', padding: 24 },
    modal: { backgroundColor: colors.superficie, borderRadius: 16, padding: 20, borderWidth: 1, borderColor: colors.borde, gap: 4 },
    modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
    modalTitulo: { fontSize: 18, fontWeight: '700', color: colors.texto, flexShrink: 1 },
    label: { fontSize: 14, fontWeight: '600', color: colors.textoSuave, marginTop: 12, marginBottom: 6 },
    input: {
      backgroundColor: colors.fondo,
      borderRadius: 12,
      paddingHorizontal: 16,
      paddingVertical: 14,
      fontSize: 17,
      color: colors.texto,
      borderWidth: 1,
      borderColor: colors.borde,
    },
    btnPrimario: { backgroundColor: colors.verde, borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
    btnPrimarioTexto: { fontSize: 16, fontWeight: '700', color: colors.onPrimario },
  });
}
