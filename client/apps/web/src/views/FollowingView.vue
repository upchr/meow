<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { proxyImage } from '@/api'
import { fetchBiliFollowing, followBiliUser, type BiliFollowingUser } from '@/api/bili'
import EmptyState from '@/components/common/EmptyState.vue'
import { useReturnRestore } from '@/composables/useReturnRestore'

useReturnRestore('bili-following')

const route = useRoute()
const router = useRouter()
const site = computed(() => String(route.query.site || 'bili'))

const list = ref<BiliFollowingUser[]>([])
const page = ref(1)
const pagecount = ref(0)
const total = ref(0)
const loading = ref(true)
const loadingMore = ref(false)
const error = ref('')
const actionBusy = ref('')
const actionMsg = ref('')
const actionErr = ref('')
let seq = 0

const hasMore = computed(() => page.value < pagecount.value)

async function load(reset = true): Promise<void> {
  if (!reset && (loadingMore.value || !hasMore.value)) return
  if (reset) {
    seq++
    list.value = []
    page.value = 0
    pagecount.value = 0
    total.value = 0
    error.value = ''
    loading.value = true
  } else {
    loadingMore.value = true
    error.value = ''
  }
  const curSeq = seq
  const next = reset ? 1 : page.value + 1
  try {
    const r = await fetchBiliFollowing(site.value, next)
    if (curSeq !== seq) return
    const got = r.list || []
    if (reset) list.value = got
    else {
      const seen = new Set(list.value.map((u) => u.mid))
      list.value = [...list.value, ...got.filter((u) => !seen.has(u.mid))]
    }
    page.value = Number(r.page || next)
    pagecount.value = Number(r.pagecount || next)
    total.value = Number(r.total || 0) || list.value.length
  } catch (e) {
    if (curSeq !== seq) return
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (curSeq === seq) {
      loading.value = false
      loadingMore.value = false
    }
  }
}

async function unfollow(u: BiliFollowingUser): Promise<void> {
  if (!u.mid || actionBusy.value) return
  actionBusy.value = u.mid
  actionMsg.value = ''
  actionErr.value = ''
  try {
    await followBiliUser(site.value, u.mid, 2)
    list.value = list.value.filter((x) => x.mid !== u.mid)
    total.value = Math.max(0, total.value - 1)
    actionMsg.value = `已取消关注 ${u.uname}`
  } catch (e) {
    actionErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    actionBusy.value = ''
  }
}

function openSpace(u: BiliFollowingUser): void {
  void router.push({ name: 'bili-space', params: { mid: u.mid }, query: { site: site.value } })
}

function goBack(): void {
  router.back()
}

onMounted(() => void load(true))
watch(site, () => {
  actionMsg.value = ''
  actionErr.value = ''
  void load(true)
})
</script>

<template>
  <div class="mx-auto w-full max-w-[1000px] px-3 pb-16 pt-3 sm:px-6">
    <div class="mb-3 flex items-center gap-2">
      <button
        type="button"
        class="shrink-0 rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
        @click="goBack"
      >
        ← 返回
      </button>
      <h1 class="min-w-0 flex-1 truncate text-[length:var(--fs-lg)] font-semibold text-ink">我的关注</h1>
      <span v-if="total" class="shrink-0 text-xs text-ink-3">{{ total }} 人</span>
    </div>

    <div v-if="actionErr || actionMsg" class="mb-3 rounded-md px-2.5 py-2 text-xs" :class="actionErr ? 'bg-rose-500/10 text-rose-400' : 'bg-accent/10 text-accent'">
      {{ actionErr || actionMsg }}
    </div>

    <div v-if="loading" class="space-y-2">
      <div v-for="i in 6" :key="i" class="flex items-center gap-3 rounded-xl border border-line bg-card/60 p-3">
        <div class="skeleton h-11 w-11 shrink-0 rounded-full" />
        <div class="min-w-0 flex-1 space-y-2">
          <div class="skeleton h-3.5 w-1/4 rounded" />
          <div class="skeleton h-3 w-2/3 rounded" />
        </div>
      </div>
    </div>

    <EmptyState
      v-else-if="error && !list.length"
      icon="📭"
      :title="error"
      :hint="/登录/.test(error) ? '请先在首页 B 站「配置」中登录账号' : '关注列表加载失败'"
    >
      <button
        type="button"
        data-tv-first
        class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-dim"
        @click="load(true)"
      >
        重试
      </button>
    </EmptyState>

    <div
      v-else-if="!list.length"
      class="rounded-xl border border-line bg-card/70 px-4 py-8 text-center text-xs text-ink-3"
    >
      还没有关注任何 UP 主
    </div>

    <template v-else>
      <div class="space-y-2">
        <div
          v-for="u in list"
          :key="u.mid"
          class="flex items-center gap-3 rounded-xl border border-line bg-card/70 p-3"
        >
          <button type="button" class="flex min-w-0 flex-1 items-center gap-3 text-left" @click="openSpace(u)">
            <img
              v-if="u.face"
              :src="proxyImage(u.face)"
              :alt="u.uname"
              class="h-11 w-11 shrink-0 rounded-full bg-field object-cover"
              referrerpolicy="no-referrer"
              loading="lazy"
            />
            <div v-else class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-accent/15 text-sm font-semibold text-accent">
              {{ (u.uname || 'U').slice(0, 1) }}
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5">
                <span class="truncate text-sm font-medium text-ink">{{ u.uname || 'UP 主' }}</span>
                <span v-if="u.official" class="max-w-[11rem] truncate rounded bg-card px-1.5 py-0.5 text-[10px] text-ink-3">{{ u.official }}</span>
              </div>
              <p class="mt-0.5 line-clamp-1 text-xs text-ink-3">{{ u.sign || '这个人很神秘，什么都没写' }}</p>
            </div>
          </button>
          <button
            type="button"
            class="shrink-0 rounded-md border border-line bg-field px-2.5 py-1.5 text-xs text-ink-2 transition hover:border-hot/40 hover:text-hot disabled:opacity-50"
            :disabled="actionBusy === u.mid"
            @click="unfollow(u)"
          >
            {{ actionBusy === u.mid ? '处理中…' : '取消关注' }}
          </button>
        </div>
      </div>
      <div class="mt-4 flex items-center justify-center gap-2">
        <button
          v-if="hasMore"
          type="button"
          class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
          :disabled="loadingMore"
          @click="load(false)"
        >
          {{ loadingMore ? '正在加载…' : '加载更多' }}
        </button>
        <button
          v-else-if="error"
          type="button"
          class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
          @click="load(false)"
        >
          加载失败，点此重试
        </button>
        <span v-else class="text-xs text-ink-3">已经到底了</span>
      </div>
    </template>
  </div>
</template>