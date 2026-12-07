import { useCallback, useMemo, useState } from 'react';
import { View, Text, TextInput, Pressable, StyleSheet, ActivityIndicator, Alert } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { Users, UserPlus, Mail, Lock, User } from 'lucide-react-native';
import { useTheme } from '../context/ThemeContext';
import { useAuth, PulseAuthError } from '../context/AuthContext';
import {
  listTeamUsers,
  createTeamUser,
  setTeamUserActive,
  updateTeamUser,
  type TeamRole,
  type TeamUser,
} from '../api/pulseTeam';
import type { ColorPalette } from '../theme';

/** Validación básica de formato de email (UX; el servidor valida de verdad). */
function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

const ROLE_LABELS: Record<TeamRole, string> = { Vendedor: 'Vendedor', Gerente: 'Gerente', Dueno: 'Dueño' };
const ROLES: TeamRole[] = ['Vendedor', 'Gerente', 'Dueno'];

function nombreVisible(u: TeamUser): string {
  return u.full_name?.trim() || u.email;
}

function rolActual(u: TeamUser): TeamRole {
  return ROLES.find((r) => u.roles.includes(r)) ?? 'Vendedor';
}

export default function EquipoSection() {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { accessToken, esDueno } = useAuth();

  const [usuarios, setUsuarios] = useState<TeamUser[] | null>(null);
  const [cargando, setCargando] = useState(false);
  const [mostrarForm, setMostrarForm] = useState(false);
  const [nombre, setNombre] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rol, setRol] = useState<TeamRole>('Vendedor');
  const [enviando, setEnviando] = useState(false);
  const [pendingUserId, setPendingUserId] = useState<string | null>(null);
  const [editando, setEditando] = useState<TeamUser | null>(null);
  const [editNombre, setEditNombre] = useState('');
  const [editRol, setEditRol] = useState<TeamRole>('Vendedor');
  const [guardando, setGuardando] = useState(false);

  const cargar = useCallback(() => {
    if (!accessToken) return;
    setCargando(true);
    listTeamUsers(accessToken)
      .then(setUsuarios)
      .catch((e) => {
        if (__DEV__) console.warn('[EquipoSection] listar', e);
      })
      .finally(() => setCargando(false));
  }, [accessToken]);

  useFocusEffect(
    useCallback(() => {
      cargar();
    }, [cargar])
  );

  const onAgregar = useCallback(async () => {
    if (!accessToken) return;
    if (!email.trim() || !password) {
      Alert.alert('Agregar usuario', 'Introduce correo y contraseña.');
      return;
    }
    if (!isValidEmail(email)) {
      Alert.alert('Agregar usuario', 'El correo no tiene un formato válido.');
      return;
    }
    setEnviando(true);
    try {
      await createTeamUser(accessToken, email.trim(), password, rol, nombre.trim() || null);
      setNombre('');
      setEmail('');
      setPassword('');
      setRol('Vendedor');
      setMostrarForm(false);
      cargar();
      Alert.alert('Agregar usuario', 'Usuario creado. Ya puede iniciar sesión con esa contraseña.');
    } catch (e) {
      const msg = e instanceof PulseAuthError ? e.message : 'Error inesperado';
      Alert.alert('Agregar usuario', msg);
    } finally {
      setEnviando(false);
    }
  }, [accessToken, nombre, email, password, rol, cargar]);

  const abrirEdicion = useCallback((u: TeamUser) => {
    setEditando(u);
    setEditNombre(u.full_name ?? '');
    setEditRol(rolActual(u));
    setMostrarForm(false);
  }, []);

  const onGuardarEdicion = useCallback(async () => {
    if (!accessToken || !editando) return;
    setGuardando(true);
    try {
      await updateTeamUser(accessToken, editando.id, editNombre.trim(), editRol);
      setEditando(null);
      cargar();
    } catch (e) {
      const msg = e instanceof PulseAuthError ? e.message : 'Error inesperado';
      Alert.alert('Editar usuario', msg);
    } finally {
      setGuardando(false);
    }
  }, [accessToken, editando, editNombre, editRol, cargar]);

  const onTocarUsuario = useCallback(
    (u: TeamUser) => {
      if (!accessToken || !esDueno) return;
      Alert.alert(nombreVisible(u), u.email, [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Editar nombre y rol', onPress: () => abrirEdicion(u) },
        {
          text: u.active ? 'Desactivar' : 'Activar',
          style: u.active ? 'destructive' : 'default',
          onPress: async () => {
            setPendingUserId(u.id);
            try {
              await setTeamUserActive(accessToken, u.id, !u.active);
              cargar();
            } catch (e) {
              const msg = e instanceof PulseAuthError ? e.message : 'Error inesperado';
              Alert.alert('Equipo', msg);
            } finally {
              setPendingUserId(null);
            }
          },
        },
      ]);
    },
    [accessToken, esDueno, cargar, abrirEdicion]
  );

  if (!accessToken) return null;

  return (
    <View style={[styles.card, { borderColor: colors.borde }]}>
      <View style={styles.headerRow}>
        <Users size={20} color={colors.verde} />
        <Text style={[styles.cardTitle, { color: colors.texto }]}>Mi equipo</Text>
      </View>
      <Text style={[styles.hint, { color: colors.textoSuave }]}>
        Los usuarios que agregues acá pueden iniciar sesión con su propio correo y ver los datos de
        tu negocio.
      </Text>

      {cargando && usuarios === null ? (
        <ActivityIndicator color={colors.verde} style={{ marginTop: 12 }} />
      ) : (
        <View style={styles.lista}>
          {(usuarios ?? []).map((u, i) => {
            const rolLabel = u.roles[0] ? (ROLE_LABELS[u.roles[0] as TeamRole] ?? u.roles[0]) : '—';
            return (
              <Pressable
                key={u.id}
                disabled={!esDueno || pendingUserId === u.id}
                onPress={() => onTocarUsuario(u)}
                style={[styles.itemFila, i === (usuarios?.length ?? 0) - 1 && styles.itemFilaLast]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.itemEmail, { color: colors.texto }]} numberOfLines={1}>
                    {nombreVisible(u)}
                  </Text>
                  <Text style={[styles.itemDetalle, { color: colors.textoSuave }]} numberOfLines={1}>
                    {u.full_name?.trim() ? `${u.email} · ` : ''}
                    {rolLabel} · {u.active ? 'Activo' : 'Inactivo'}
                  </Text>
                </View>
                {pendingUserId === u.id && <ActivityIndicator color={colors.verde} />}
              </Pressable>
            );
          })}
        </View>
      )}

      {esDueno && editando && (
        <View style={styles.form}>
          <Text style={[styles.formTitle, { color: colors.texto }]} numberOfLines={1}>
            Editar {editando.email}
          </Text>
          <View style={[styles.inputRow, { borderColor: colors.borde, backgroundColor: colors.fondo }]}>
            <User size={18} color={colors.textoSuave} />
            <TextInput
              style={[styles.inputField, { color: colors.texto }]}
              placeholder="Nombre (ej. Juan Pérez)"
              placeholderTextColor={colors.textoSuave}
              maxLength={120}
              value={editNombre}
              onChangeText={setEditNombre}
            />
          </View>
          <View style={styles.roleRow}>
            {ROLES.map((r) => (
              <Pressable
                key={r}
                onPress={() => setEditRol(r)}
                style={[
                  styles.roleChip,
                  { borderColor: colors.borde },
                  editRol === r && { borderColor: colors.verde, backgroundColor: colors.verde + '22' },
                ]}
              >
                <Text style={[styles.roleChipText, { color: editRol === r ? colors.verde : colors.textoSuave }]}>{ROLE_LABELS[r]}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            style={({ pressed }) => [
              styles.btnPrimary,
              { backgroundColor: colors.verde, opacity: pressed || guardando ? 0.85 : 1 },
            ]}
            disabled={guardando}
            onPress={() => void onGuardarEdicion()}
          >
            {guardando ? (
              <ActivityIndicator color={colors.onPrimario} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: colors.onPrimario }]}>Guardar cambios</Text>
            )}
          </Pressable>
          <Pressable
            style={({ pressed }) => [styles.btnSecondary, { borderColor: colors.borde, opacity: pressed ? 0.8 : 1, marginTop: 8 }]}
            disabled={guardando}
            onPress={() => setEditando(null)}
          >
            <Text style={[styles.btnSecondaryText, { color: colors.texto }]}>Cancelar</Text>
          </Pressable>
        </View>
      )}

      {esDueno &&
        !editando &&
        (mostrarForm ? (
          <View style={styles.form}>
            <View style={[styles.inputRow, { borderColor: colors.borde, backgroundColor: colors.fondo }]}>
              <User size={18} color={colors.textoSuave} />
              <TextInput
                style={[styles.inputField, { color: colors.texto }]}
                placeholder="Nombre (ej. Juan Pérez)"
                placeholderTextColor={colors.textoSuave}
                maxLength={120}
                value={nombre}
                onChangeText={setNombre}
              />
            </View>
            <View style={[styles.inputRow, { borderColor: colors.borde, backgroundColor: colors.fondo }]}>
              <Mail size={18} color={colors.textoSuave} />
              <TextInput
                style={[styles.inputField, { color: colors.texto }]}
                placeholder="Correo del nuevo usuario"
                placeholderTextColor={colors.textoSuave}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                value={email}
                onChangeText={setEmail}
              />
            </View>
            <View style={[styles.inputRow, { borderColor: colors.borde, backgroundColor: colors.fondo }]}>
              <Lock size={18} color={colors.textoSuave} />
              <TextInput
                style={[styles.inputField, { color: colors.texto }]}
                placeholder="Contraseña"
                placeholderTextColor={colors.textoSuave}
                secureTextEntry
                value={password}
                onChangeText={setPassword}
              />
            </View>
            <View style={styles.roleRow}>
              {ROLES.map((r) => (
                <Pressable
                  key={r}
                  onPress={() => setRol(r)}
                  style={[
                    styles.roleChip,
                    { borderColor: colors.borde },
                    rol === r && { borderColor: colors.verde, backgroundColor: colors.verde + '22' },
                  ]}
                >
                  <Text style={[styles.roleChipText, { color: rol === r ? colors.verde : colors.textoSuave }]}>{ROLE_LABELS[r]}</Text>
                </Pressable>
              ))}
            </View>
            <Pressable
              style={({ pressed }) => [
                styles.btnPrimary,
                { backgroundColor: colors.verde, opacity: pressed || enviando ? 0.85 : 1 },
              ]}
              disabled={enviando}
              onPress={() => void onAgregar()}
            >
              {enviando ? (
                <ActivityIndicator color={colors.onPrimario} />
              ) : (
                <Text style={[styles.btnPrimaryText, { color: colors.onPrimario }]}>Crear usuario</Text>
              )}
            </Pressable>
          </View>
        ) : (
          <Pressable
            style={({ pressed }) => [
              styles.btnSecondary,
              { borderColor: colors.borde, opacity: pressed ? 0.8 : 1 },
            ]}
            onPress={() => setMostrarForm(true)}
          >
            <UserPlus size={18} color={colors.texto} />
            <Text style={[styles.btnSecondaryText, { color: colors.texto }]}>Agregar usuario</Text>
          </Pressable>
        ))}
    </View>
  );
}

function createStyles(colors: ColorPalette) {
  return StyleSheet.create({
    card: {
      backgroundColor: colors.superficie,
      borderRadius: 16,
      padding: 16,
      marginBottom: 20,
      borderWidth: 1,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginBottom: 6,
    },
    cardTitle: {
      fontSize: 17,
      fontWeight: '700',
    },
    hint: {
      fontSize: 13,
      lineHeight: 19,
      marginBottom: 12,
    },
    lista: {
      marginBottom: 12,
    },
    itemFila: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderBottomColor: colors.borde,
      gap: 8,
    },
    itemFilaLast: {
      borderBottomWidth: 0,
    },
    itemEmail: {
      flex: 1,
      fontSize: 14,
      fontWeight: '500',
    },
    itemDetalle: {
      fontSize: 12,
    },
    form: {
      marginTop: 4,
    },
    formTitle: {
      fontSize: 14,
      fontWeight: '600',
      marginBottom: 10,
    },
    roleRow: {
      flexDirection: 'row',
      gap: 8,
      marginBottom: 10,
    },
    roleChip: {
      flex: 1,
      alignItems: 'center',
      paddingVertical: 8,
      borderRadius: 10,
      borderWidth: 1,
    },
    roleChipText: {
      fontSize: 13,
      fontWeight: '600',
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      marginBottom: 10,
    },
    inputField: {
      flex: 1,
      paddingVertical: 12,
      fontSize: 15,
    },
    btnPrimary: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingVertical: 12,
      borderRadius: 12,
      marginTop: 4,
    },
    btnPrimaryText: {
      fontSize: 16,
      fontWeight: '600',
    },
    btnSecondary: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingVertical: 12,
      borderRadius: 12,
      borderWidth: 1,
    },
    btnSecondaryText: {
      fontSize: 15,
      fontWeight: '600',
    },
  });
}
