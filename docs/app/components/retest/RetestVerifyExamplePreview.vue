<template>
  <!-- The shop as the browser sees it during the run: the heading, the cart
       count, which the page updates itself with no request, and the lamp
       with its Add to cart button. The pointer clicks the button, or Retest
       skips the click. A green ring marks what a passing check looked at, a
       rose one a check that failed, and a dashed rose one the empty cart the
       test missed. The heading and the count stand on the left, nearest the
       editor the line comes from. -->
  <RetestSceneWindow address="localhost:3000">
    <div ref="screen" aria-hidden="true" class="relative px-4 py-3">
      <p class="flex items-center gap-2">
        <span
          class="rounded-md px-1 text-lg font-semibold text-foreground outline-2 outline-offset-2 transition-[outline-color] duration-300
            motion-reduce:transition-none"
          :class="looking === 'heading' ? 'outline-mark-pass' : 'outline-transparent'"
          :data-verify-to="scene.target === 'heading' ? '' : undefined"
        >Lamp shop</span>
        <StatusMark class="transition-opacity duration-300" :class="looking === 'heading' ? '' : 'opacity-0'" :size="16" status="passed" />
      </p>

      <div class="mt-1.5 flex items-center gap-2">
        <span
          class="flex h-8 items-center gap-2 rounded-full border border-border bg-surface-1 pr-0.5 pl-3 text-sm font-medium text-foreground outline-2
            outline-offset-2 transition-[outline-color] duration-300 motion-reduce:transition-none"
          :class="countRing"
          :data-verify-to="scene.target === 'count' ? '' : undefined"
        >
          <ShoppingCartIcon class="size-4 text-muted-foreground" />
          Cart
          <span
            class="flex size-7 items-center justify-center overflow-hidden rounded-full text-base font-semibold tabular-nums transition-colors
              duration-300 motion-reduce:transition-none"
            :class="scene.count ? 'bg-foreground text-background' : 'bg-surface-2 text-foreground'"
          ><span :key="scene.count" class="verify-roll block">{{ scene.count }}</span></span>
        </span>
        <span
          class="rounded-full bg-mark-fail/12 px-2 py-0.5 text-xs font-medium text-mark-fail-text transition-opacity duration-300
            motion-reduce:transition-none"
          :class="looking === 'count' && scene.check === 'failed' ? '' : 'opacity-0'"
        >Expected 1</span>
      </div>

      <div class="mt-3 flex items-center gap-3 rounded-lg border border-border p-2">
        <span class="hidden size-10 shrink-0 items-center justify-center rounded-md bg-surface-2 text-muted-foreground sm:flex">
          <LampDeskIcon class="size-5" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm font-medium text-foreground">Desk lamp</span>
          <span class="text-13 text-muted-foreground">$47</span>
        </span>
        <span class="relative shrink-0">
          <span
            class="flex h-8 items-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground outline-2 outline-offset-2
              transition-[opacity,scale] duration-150 motion-reduce:transition-none"
            :class="[scene.skipped ? 'opacity-45 outline-mark-fail outline-dashed' : 'outline-transparent', scene.pressed ? 'scale-95' : '']"
            data-stage-target="add"
          >Add to cart</span>
          <span
            class="absolute -top-2.5 -right-2 rounded-full bg-mark-fail px-1.5 text-10 font-semibold text-mark-fail-ink shadow-sm
              transition-opacity duration-200 motion-reduce:transition-none"
            :class="scene.skipped ? '' : 'opacity-0'"
          >Skipped</span>
        </span>
      </div>

      <RetestStagePointer :container="screen" :pressed="scene.pressed" :target="scene.pointing ? 'add' : null" />
    </div>
  </RetestSceneWindow>
</template>

<script setup lang="ts">
import type { VerifyScene } from './RetestVerifyExample.vue';
import { LampDeskIcon, ShoppingCartIcon } from '@lucide/vue';

const props = defineProps<{ scene: VerifyScene }>();

const screen = useTemplateRef<HTMLElement>('screen');

/** What the check has looked at, once it has a result. */
const looking = computed(() => (props.scene.check ? props.scene.target : null));

const countRing = computed(() => {
  if (looking.value === 'count') return props.scene.check === 'failed' ? 'outline-mark-fail' : 'outline-mark-pass';
  return props.scene.missed ? 'outline-mark-fail outline-dashed' : 'outline-transparent';
});
</script>

<style scoped>
/* A new count rolls up into place. */
@media (prefers-reduced-motion: no-preference) {
  .verify-roll {
    animation: verify-roll 360ms cubic-bezier(0.22, 1, 0.36, 1);
  }
}

@keyframes verify-roll {
  from {
    opacity: 0;
    transform: translateY(70%);
  }
}
</style>
