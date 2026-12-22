import { useMemo } from "react";
import { useColorScheme } from "react-native";
import { Stack } from "expo-router/stack";
import { largeTitleHeader } from "@/components/headers";
import { useLocale } from "@/lib/locale";

export default function HomeStack() {
  const scheme = useColorScheme();
  const { pick } = useLocale();
  const screenOptions = useMemo(() => largeTitleHeader(scheme), [scheme]);
  return (
    <Stack screenOptions={screenOptions}>
      <Stack.Screen name="index" options={{ title: pick({ zh: "首页", en: "Home", ja: "ホーム" }), headerShown: false }} />
    </Stack>
  );
}
