<template>
  <!-- Retest's repository and the number of people who starred it. The count
       is GitHub's own, read live (use-github-stars.ts). A page that never got
       one shows the label alone, never a zero or a dash. -->
  <Button
    as="a"
    :class="cn('dark:bg-surface-1 dark:hover:bg-surface-2', props.class)"
    :href="RETEST_REPOSITORY_URL"
    rel="noopener"
    :size="size"
    target="_blank"
    variant="outline"
  >
    <BrandMark aria-hidden="true" class="size-4" name="github" />
    GitHub
    <template v-if="stars">
      <span aria-hidden="true" class="h-4 w-px shrink-0 bg-border" />
      <StarIcon aria-hidden="true" class="size-3.5 text-muted-foreground" />
      <span class="tabular-nums">{{ stars }}</span>
      <span class="sr-only">stars</span>
    </template>
  </Button>
</template>

<script setup lang="ts">
import type { ButtonVariants } from '~/components/ui/button';
import type { HTMLAttributes } from 'vue';
import { StarIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

const props = withDefaults(defineProps<{
  size?: ButtonVariants['size'];
  class?: HTMLAttributes['class'];
}>(), {
  size: 'sm',
  class: undefined,
});

const stars = useGithubStars();
</script>
