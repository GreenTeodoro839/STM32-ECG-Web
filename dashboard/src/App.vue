<script setup>
import AppShell from './components/layout/AppShell.vue'
import ToastHost from './components/layout/ToastHost.vue'
</script>

<template>
  <RouterView v-slot="{ Component, route }">
    <component :is="Component" v-if="route.meta.shell === 'mobile' || route.meta.shell === 'bare'" />
    <AppShell v-else>
      <component :is="Component" />
    </AppShell>
  </RouterView>
  <ToastHost />
</template>
