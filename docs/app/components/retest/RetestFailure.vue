<template>
  <!-- One failed run, three ways to read it: the card a person reads in the
       terminal, the report a coding agent is given, and the saved run read
       back with inspect, behind one switch in the window's strip, drawn like
       the code window's tabs. The card and inspect read one run; the agent's
       report is the same test run again with --agent. Each is in the
       prerendered page, and the window grows or shrinks to the one chosen. -->
  <Tabs
    v-model="reader"
    class="gap-0 overflow-hidden rounded-xl border border-border bg-surface-2 text-left shadow-sm dark:bg-surface-1"
  >
    <!-- On a phone the three labels are wider than the window, so the group
         scrolls sideways, as the docs' own groups do. It starts from its left
         edge: a centred group that overflows would spill past an edge no
         scroll reaches. -->
    <div class="flex h-12 min-w-0 items-center border-b border-border px-2">
      <TabsList class="max-w-full justify-start overflow-x-auto">
        <TabsTrigger class="px-3" value="person">
          In your terminal
        </TabsTrigger>
        <TabsTrigger class="px-3" value="agent">
          For your coding agent
        </TabsTrigger>
        <TabsTrigger class="px-3" value="inspect">
          Inspect the saved run
        </TabsTrigger>
      </TabsList>
    </div>

    <RetestTabFrame>
      <TabsContent
        v-for="view in VIEWS"
        :key="view"
        class="min-w-0 px-5 py-4 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset
          data-[state=inactive]:invisible data-[state=inactive]:absolute data-[state=inactive]:inset-x-0
          data-[state=inactive]:top-0"
        forceMount
        :value="view"
      >
        <RetestFailureCard v-if="view === 'person'" />
        <RetestAgentReport v-else-if="view === 'agent'" />
        <RetestInspectRun v-else />
      </TabsContent>
    </RetestTabFrame>
  </Tabs>
</template>

<script setup lang="ts">
const VIEWS = ['person', 'agent', 'inspect'] as const;

const reader = ref<string>('person');
</script>
