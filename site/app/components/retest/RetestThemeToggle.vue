<template>
  <Button
    :aria-label="label"
    size="icon-sm"
    variant="ghost"
    @click="toggle"
  >
    <ClientOnly>
      <MoonIcon v-if="isDark" />
      <SunIcon v-else />
      <template #fallback>
        <SunIcon />
      </template>
    </ClientOnly>
  </Button>
</template>

<script setup lang="ts">
import { MoonIcon, SunIcon } from '@lucide/vue';

const colorMode = useColorMode();
const mounted = useMounted();
const isDark = computed(() => colorMode.value === 'dark');

const label = computed(() => {
  if (!mounted.value) return 'Change theme';
  return isDark.value ? 'Use light theme' : 'Use dark theme';
});

function toggle() {
  colorMode.preference = isDark.value ? 'light' : 'dark';
}
</script>
