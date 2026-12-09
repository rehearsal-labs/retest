<template>
  <!-- One way to use AI with Retest: its title, what it does and where to
       read more, then the picture of it under a hairline. The picture takes
       whatever height the card has left, so cards that share a row end on one
       line. -->
  <article
    class="flex h-full flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xs
      dark:bg-surface-1"
  >
    <div class="p-6 md:p-7">
      <h3 class="text-lg font-medium leading-snug tracking-tight text-foreground">
        {{ title }}
      </h3>
      <div class="mt-2 space-y-3 text-pretty text-sm leading-relaxed text-muted-foreground">
        <slot />
      </div>
      <NuxtLink
        class="group mt-5 inline-flex items-center gap-1 rounded-sm text-sm font-medium text-foreground
          underline-offset-4 hover:underline"
        :to="to"
      >
        {{ link }}
        <ArrowRightIcon
          aria-hidden="true"
          class="size-3.5 transition-transform duration-200 ease-out group-hover:translate-x-0.5
            motion-reduce:transition-none"
        />
      </NuxtLink>
    </div>
    <div class="flex flex-1 flex-col border-t border-border">
      <slot name="visual" />
    </div>
  </article>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';

defineProps<{ title: string; link: string; to: string }>();
</script>
