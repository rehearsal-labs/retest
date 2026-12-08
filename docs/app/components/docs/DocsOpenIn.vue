<template>
  <!-- Opens the page in a chat assistant, which is handed the page's Markdown
       twin with one plain question. Each row leaves the site in a new tab. -->
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button
        aria-label="Open in a chat"
        class="shrink-0"
        size="icon-sm"
        variant="outline"
      >
        <ChevronDownIcon
          aria-hidden="true"
          class="text-muted-foreground"
        />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align="end"
      class="w-52"
    >
      <DropdownMenuItem
        v-for="service in SERVICES"
        :key="service.label"
        asChild
      >
        <a
          class="gap-2.5"
          :href="service.address(prompt)"
          rel="noopener"
          target="_blank"
        >
          <BrandMark
            v-if="service.mark"
            aria-hidden="true"
            class="size-4"
            :name="service.mark"
          />
          <MessageCircleIcon
            v-else
            aria-hidden="true"
          />
          <span class="flex-1">Open in {{ service.label }}<span class="sr-only">, opens in a new tab</span></span>
          <ExternalLinkIcon
            aria-hidden="true"
            class="size-3.5"
          />
        </a>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { ChevronDownIcon, ExternalLinkIcon, MessageCircleIcon } from '@lucide/vue';

const props = defineProps<{ mdPath: string }>();

type Service = {
  label: string;
  /** The service's own mark from Simple Icons; T3 Chat has none there, so it takes a chat icon. */
  mark?: BrandIconKey;
  address: (prompt: string) => string;
};

// The addresses each service documents for starting a chat with a prompt
// already written (the founder's list, 23 September 2026).
const SERVICES: Service[] = [
  { label: 'ChatGPT', mark: 'openai', address: prompt => `https://chatgpt.com/?q=${prompt}` },
  { label: 'Claude', mark: 'claude', address: prompt => `https://claude.ai/new?q=${prompt}` },
  { label: 'Cursor', mark: 'cursor', address: prompt => `https://cursor.com/link/prompt?text=${prompt}` },
  { label: 'T3 Chat', address: prompt => `https://t3.chat/new?q=${prompt}` },
];

// The same question for every service, naming the page's Markdown twin.
const prompt = computed(() => encodeURIComponent(
  `Read ${SITE_ORIGIN}${props.mdPath}. I want to ask questions about it.`,
));
</script>
