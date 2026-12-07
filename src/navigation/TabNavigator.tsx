import React from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import HomeScreen from '../screens/HomeScreen';
import InventarioScreen from '../screens/InventarioScreen';
import BalanceScreen from '../screens/BalanceScreen';
import CajaScreen from '../screens/CajaScreen';
import SyncScreen from '../screens/SyncScreen';
import { useTheme } from '../context/ThemeContext';
import type { TabParamList } from './types';

const Tab = createBottomTabNavigator<TabParamList>();

const ICONS: Record<string, { focused: keyof typeof Ionicons.glyphMap; unfocused: keyof typeof Ionicons.glyphMap }> = {
  Ventas: { focused: 'cart', unfocused: 'cart-outline' },
  Inventario: { focused: 'cube', unfocused: 'cube-outline' },
  Caja: { focused: 'cash', unfocused: 'cash-outline' },
  Balance: { focused: 'wallet', unfocused: 'wallet-outline' },
  Sincronización: { focused: 'cloud-upload', unfocused: 'cloud-upload-outline' },
};

export default function TabNavigator() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();

  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarStyle: {
          backgroundColor: colors.superficie,
          borderTopColor: colors.borde,
          borderTopWidth: 1,
          height: 56 + insets.bottom,
          paddingBottom: Math.max(insets.bottom, 8),
          paddingTop: 8,
        },
        tabBarActiveTintColor: colors.verde,
        tabBarInactiveTintColor: colors.textoSuave,
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '500',
        },
        tabBarIcon: ({ focused, color, size }) => {
          const names = ICONS[route.name];
          const iconName = names ? (focused ? names.focused : names.unfocused) : 'ellipse';
          return <Ionicons name={iconName} size={size ?? 24} color={color} />;
        },
      })}
    >
      <Tab.Screen name="Ventas" component={HomeScreen} />
      <Tab.Screen name="Inventario" component={InventarioScreen} />
      <Tab.Screen name="Caja" component={CajaScreen} />
      <Tab.Screen name="Balance" component={BalanceScreen} />
      <Tab.Screen name="Sincronización" component={SyncScreen} />
    </Tab.Navigator>
  );
}
