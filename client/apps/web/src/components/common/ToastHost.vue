<script setup lang="ts">
import { activeToast } from '@/stores/toast'
</script>

<template>
  <Teleport to="body">
    <div class="meow-toast-host" aria-live="polite" aria-atomic="true">
      <Transition name="meow-toast">
        <div
          v-if="activeToast"
          :key="activeToast.id"
          class="meow-toast-pill"
          :class="{ 'is-error': activeToast.kind === 'error' }"
          data-meow-toast
          role="status"
        >
          {{ activeToast.text }}
        </div>
      </Transition>
    </div>
  </Teleport>
</template>

<style scoped>
.meow-toast-host {
  position: fixed;
  left: 0;
  right: 0;
  bottom: calc(96px + env(safe-area-inset-bottom, 0px));
  z-index: 220;
  display: flex;
  justify-content: center;
  padding: 0 16px;
  pointer-events: none;
}

.meow-toast-pill {
  max-width: min(90vw, 32rem);
  padding: 9px 18px;
  border-radius: 9999px;
  background: rgba(0, 0, 0, 0.86);
  color: #fff;
  font-size: max(13px, var(--fs-sm, 13px));
  line-height: 1.4;
  text-align: center;
  word-break: break-word;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
  backdrop-filter: blur(8px);
}

.meow-toast-pill.is-error {
  background: rgba(185, 28, 28, 0.94);
}

.meow-toast-enter-active,
.meow-toast-leave-active {
  transition:
    opacity 0.16s ease,
    transform 0.16s ease;
}

.meow-toast-enter-from,
.meow-toast-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

@media (prefers-reduced-motion: reduce) {
  .meow-toast-enter-active,
  .meow-toast-leave-active {
    transition: none;
  }
}
</style>