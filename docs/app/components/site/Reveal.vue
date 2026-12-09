<template>
  <!-- How every section below the opening arrives: one quiet fade and a short
       lift, once, drawn by the `reveal` rules in tailwind.css. The server
       renders the settled section, so it reads without scripts; a page whose
       scripts run holds it back until it comes into view. -->
  <div
    ref="root"
    class="reveal"
    :class="props.class"
    :data-revealed="revealed ? '' : undefined"
    :style="props.delay ? { '--reveal-delay': `${props.delay}s` } : undefined"
  >
    <slot />
  </div>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';

const props = withDefaults(defineProps<{ delay?: number; class?: HTMLAttributes['class'] }>(), {
  delay: 0,
});

/** When the stylesheet shows every section on its own, in case the app never loads. */
const FALLBACK_MS = 2000;

const root = useTemplateRef<HTMLDivElement>('root');
const revealed = ref(false);

// The first sections to mount tell the stylesheet the app is live, which turns
// its timed fallback off. On a page that took longer than the fallback to
// load, the sections are already showing, so they stay shown.
onMounted(() => {
  const html = document.documentElement;
  if (html.classList.contains('reveal-live')) return;
  if (performance.now() >= FALLBACK_MS) revealed.value = true;
  requestAnimationFrame(() => html.classList.add('reveal-live'));
});

const { stop } = useIntersectionObserver(root, (entries) => {
  if (!entries.some(entry => entry.isIntersecting)) return;
  revealed.value = true;
  stop();
}, { threshold: 0.15 });
</script>
