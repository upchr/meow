<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  musicPlayer,
  nextTrack,
  prevTrack,
  togglePlay,
} from '@/stores/musicPlayer'
import { formatTime } from '@/utils/lyrics'

const route = useRoute()
const router = useRouter()

const show = computed(
  () =>
    !!musicPlayer.current &&
    route.name !== 'ktvRemote' &&
    !(route.path === '/music' && route.query.tab === 'ktv'),
)
const pct = computed(() => {
  const d = musicPlayer.durationMs || 0
  return d > 0 ? Math.min(100, Math.max(0, (musicPlayer.positionMs / d) * 100)) : 0
})
const artistText = computed(() => (musicPlayer.current?.artists || []).join(' / '))

function openNow() {
  if (route.path === '/music') {
    window.dispatchEvent(new CustomEvent('meow:music-now'))
  } else {
    void router.push({ path: '/music', query: { now: '1' } })
  }
}
</script>

<template>
  <div v-if="show" class="music-mini" data-tv-dock="bottom" :class="{ 'is-on-music': route.name === 'music' }" role="region" aria-label="音乐播放控制">
    <button type="button" class="mm-main" title="打开正在播放" @click="openNow">
      <span class="mm-cover">
        <img v-if="musicPlayer.current?.coverUrl" :src="musicPlayer.current.coverUrl" alt="" />
        <span v-else aria-hidden="true">♪</span>
      </span>
      <span class="mm-text">
        <span class="mm-title">{{ musicPlayer.current?.title }}</span>
        <span class="mm-sub">{{ artistText || musicPlayer.current?.sourceName || '音乐' }}</span>
      </span>
    </button>
    <span class="mm-time">{{ formatTime(musicPlayer.positionMs) }} / {{ formatTime(musicPlayer.durationMs) }}</span>
    <span class="mm-progress" aria-hidden="true"><i :style="{ width: pct + '%' }" /></span>
    <span class="mm-actions">
      <button type="button" class="mm-btn" title="上一首" @click="prevTrack()">⏮</button>
      <button type="button" class="mm-btn mm-play" :title="musicPlayer.playing ? '暂停' : '播放'" @click="togglePlay()">
        {{ musicPlayer.loading ? '…' : musicPlayer.playing ? '⏸' : '▶' }}
      </button>
      <button type="button" class="mm-btn" title="下一首" @click="nextTrack()">⏭</button>
    </span>
  </div>
</template>

<style scoped>
.music-mini {
  position: fixed;
  left: 0.75rem;
  right: 0.75rem;
  bottom: 0.75rem;
  z-index: 35;
  display: flex;
  align-items: center;
  gap: 0.6rem;
  min-height: 3.4rem;
  padding: 0.45rem 0.65rem;
  border-radius: 1rem;
  background: var(--color-card);
  border: 1px solid var(--color-line);
  box-shadow: 0 12px 30px -16px rgba(0, 0, 0, 0.7);
  backdrop-filter: var(--mat-regular);
  -webkit-backdrop-filter: var(--mat-regular);
}
.mm-main {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  flex: 1;
  background: transparent;
  border: 0;
  color: inherit;
  text-align: left;
  padding: 0;
  cursor: pointer;
}
.mm-cover {
  width: 2.4rem;
  height: 2.4rem;
  border-radius: 0.6rem;
  background: var(--color-surface);
  display: grid;
  place-items: center;
  overflow: hidden;
  flex-shrink: 0;
  color: var(--color-accent);
  font-size: 1.1rem;
}
.mm-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.mm-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.mm-title {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--color-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mm-sub {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mm-time {
  font-size: var(--fs-mini);
  color: var(--color-ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.mm-progress {
  position: absolute;
  left: 0.85rem;
  right: 0.85rem;
  bottom: 0.18rem;
  height: 2px;
  background: var(--color-line);
  border-radius: 999px;
  overflow: hidden;
}
.mm-progress > i {
  display: block;
  height: 100%;
  background: var(--color-accent);
}
.mm-actions {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  flex-shrink: 0;
}
.mm-btn {
  min-width: 2rem;
  height: 2rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--color-ink-2);
  font-size: var(--fs-md);
  cursor: pointer;
}
.mm-btn:hover {
  background: var(--color-card-hover);
  color: var(--color-ink);
}
.mm-play {
  background: var(--color-accent);
  color: var(--color-on-accent);
}
.mm-play:hover {
  background: var(--color-accent);
  color: var(--color-on-accent);
  opacity: 0.92;
}
/* 焦点框统一交给 tv-nav 的 .meow-tv-focus，避免 outline 与 box-shadow 环叠加 */
html[data-tv='1'] .music-mini {
  left: 1rem;
  /* 2027-01-01：右下角 AI 悬浮球会压住「下一首」，右侧给悬浮球留出空位 */
  right: 5.6rem;
  bottom: 0.9rem;
  min-height: 3.9rem;
  padding: 0.55rem 0.85rem;
  border-radius: 1.15rem;
}
html[data-tv='1'] .mm-sub,
html[data-tv='1'] .mm-time {
  /* TV 观看距离更远，次要文字从 ink-3 提到 ink-2 保证可读 */
  color: var(--color-ink-2);
}
html[data-tv='1'] .mm-cover {
  width: 2.9rem;
  height: 2.9rem;
}
html[data-tv='1'] .mm-title {
  font-size: var(--fs-base);
}
html[data-tv='1'] .mm-btn {
  min-width: 2.7rem;
  height: 2.7rem;
  font-size: var(--fs-lg);
}
@media (max-width: 639px) {
  .music-mini {
    bottom: calc(6.6rem + env(safe-area-inset-bottom));
    gap: 0.45rem;
    padding: 0.45rem 0.55rem;
  }
  /* 竖屏音乐页隐藏了底栏：迷你条贴底，不再为底栏预留 6.6rem */
  .music-mini.is-on-music {
    bottom: calc(0.85rem + env(safe-area-inset-bottom));
  }
  .music-mini .mm-cover {
    width: 2.6rem;
    height: 2.6rem;
  }
  .music-mini .mm-btn {
    min-width: 2.4rem;
    height: 2.4rem;
  }
  .music-mini .mm-play {
    min-width: 2.8rem;
    height: 2.8rem;
  }
  .mm-time {
    display: none;
  }
}
</style>