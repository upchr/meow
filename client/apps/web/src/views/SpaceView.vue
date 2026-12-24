<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { proxyImage } from '@/api'
import {
  fetchBiliSpaceCollections,
  fetchBiliSpaceDynamics,
  fetchBiliSpaceInfo,
  fetchBiliSpaceVideos,
  followBiliUser,
  type BiliCollection,
  type BiliSpaceInfo,
} from '@/api/bili'
import type { VodItem } from '@/api/types'
import PosterImage from '@/components/common/PosterImage.vue'
import EmptyState from '@/components/common/EmptyState.vue'
import { useReturnRestore } from '@/composables/useReturnRestore'

useReturnRestore('bili-space')

const route = useRoute()
const router = useRouter()
const site = computed(() => String(route.query.site || 'bili'))
const mid = computed(() => String(route.params.mid || '').replace(/[^\d]/g, ''))

const info = ref<BiliSpaceInfo | null>(null)
const infoLoading = ref(true)
const infoError = ref('')
let infoSeq = 0

type SpaceTab = 'videos' | 'dynamics' | 'collections'
const activeTab = ref<SpaceTab>('videos')

// 投稿视频
const list = ref<VodItem[]>([])
const page = ref(1)
const pagecount = ref(0)
const total = ref(0)
const order = ref<'pubdate' | 'click'>('pubdate')
const listLoading = ref(false)
const listLoadingMore = ref(false)
const listError = ref('')
let listSeq = 0
const keywordInput = ref('')
const spaceKeyword = ref('')

// 动态
const dynList = ref<VodItem[]>([])
const dynPage = ref(1)
const dynPageCount = ref(0)
const dynOffset = ref('')
const dynLoading = ref(false)
const dynLoadingMore = ref(false)
const dynError = ref('')
let dynSeq = 0

// 合集 / 系列
const colList = ref<BiliCollection[]>([])
const colPage = ref(1)
const colPageCount = ref(0)
const colTotal = ref(0)
const colLoading = ref(false)
const colLoadingMore = ref(false)
const colError = ref('')
let colSeq = 0
const selectedCol = ref<BiliCollection | null>(null)

const followBusy = ref(false)
const followErr = ref('')

function fmtCount(n: number): string {
  const v = Number(n) || 0
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + ' 亿'
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + ' 万'
  return String(v)
}

const hasMore = computed(() => list.value.length < total.value && page.value < pagecount.value)
const dynHasMore = computed(() => dynPage.value < dynPageCount.value)
const colHasMore = computed(() => colPage.value < colPageCount.value)

async function loadInfo(): Promise<void> {
  if (!mid.value) return
  const seq = ++infoSeq
  infoLoading.value = true
  infoError.value = ''
  try {
    const r = await fetchBiliSpaceInfo(site.value, mid.value)
    if (seq !== infoSeq) return
    if (!r.ok) {
      infoError.value = r.msg || 'UP主信息加载失败'
      info.value = null
      return
    }
    info.value = r
  } catch (e) {
    if (seq !== infoSeq) return
    info.value = null
    infoError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === infoSeq) infoLoading.value = false
  }
}

async function loadVideos(reset = true): Promise<void> {
  if (!mid.value) return
  if (!reset && (listLoadingMore.value || !hasMore.value)) return
  if (reset) {
    listSeq++
    list.value = []
    page.value = 0
    pagecount.value = 0
    total.value = 0
    listError.value = ''
    listLoading.value = true
  } else {
    listLoadingMore.value = true
    listError.value = ''
  }
  const seq = listSeq
  const next = reset ? 1 : page.value + 1
  try {
    const r = await fetchBiliSpaceVideos(site.value, mid.value, next, order.value, spaceKeyword.value)
    if (seq !== listSeq) return
    const got = r.list || []
    if (reset) {
      list.value = got
    } else {
      const seen = new Set(list.value.map((x) => x.vod_id))
      list.value = [...list.value, ...got.filter((x) => !seen.has(x.vod_id))]
    }
    page.value = Number(r.page || next)
    pagecount.value = Number(r.pagecount || 0)
    total.value = Number(r.total || 0) || list.value.length
  } catch (e) {
    if (seq !== listSeq) return
    listError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === listSeq) {
      listLoading.value = false
      listLoadingMore.value = false
    }
  }
}

async function loadDynamics(reset = true): Promise<void> {
  if (!mid.value) return
  if (!reset && (dynLoadingMore.value || !dynHasMore.value)) return
  if (reset) {
    dynSeq++
    dynList.value = []
    dynPage.value = 0
    dynPageCount.value = 0
    dynOffset.value = ''
    dynError.value = ''
    dynLoading.value = true
  } else {
    dynLoadingMore.value = true
    dynError.value = ''
  }
  const seq = dynSeq
  const next = reset ? 1 : dynPage.value + 1
  try {
    const r = await fetchBiliSpaceDynamics(site.value, mid.value, next, reset ? '' : dynOffset.value)
    if (seq !== dynSeq) return
    const got = r.list || []
    if (reset) {
      dynList.value = got
    } else {
      const seen = new Set(dynList.value.map((x) => x.vod_id))
      dynList.value = [...dynList.value, ...got.filter((x) => !seen.has(x.vod_id))]
    }
    dynPage.value = Number(r.page || next)
    dynPageCount.value = Number(r.pagecount || next)
    dynOffset.value = String(r.offset || '')
  } catch (e) {
    if (seq !== dynSeq) return
    dynError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === dynSeq) {
      dynLoading.value = false
      dynLoadingMore.value = false
    }
  }
}

async function loadCollections(reset = true): Promise<void> {
  if (!mid.value) return
  if (!reset && (colLoadingMore.value || !colHasMore.value)) return
  if (reset) {
    colSeq++
    colList.value = []
    colPage.value = 0
    colPageCount.value = 0
    colTotal.value = 0
    colError.value = ''
    selectedCol.value = null
    colLoading.value = true
  } else {
    colLoadingMore.value = true
    colError.value = ''
  }
  const seq = colSeq
  const next = reset ? 1 : colPage.value + 1
  try {
    const r = await fetchBiliSpaceCollections(site.value, mid.value, next)
    if (seq !== colSeq) return
    const got = r.list || []
    if (reset) {
      colList.value = got
    } else {
      const seen = new Set(colList.value.map((x) => x.id + '|' + x.name))
      colList.value = [...colList.value, ...got.filter((x) => !seen.has(x.id + '|' + x.name))]
    }
    colPage.value = Number(r.page || next)
    colPageCount.value = Number(r.pagecount || next)
    colTotal.value = Number(r.total || 0) || colList.value.length
  } catch (e) {
    if (seq !== colSeq) return
    colError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === colSeq) {
      colLoading.value = false
      colLoadingMore.value = false
    }
  }
}

function switchOrder(o: 'pubdate' | 'click'): void {
  if (order.value === o) return
  order.value = o
  void loadVideos(true)
}

function applySpaceSearch(): void {
  spaceKeyword.value = keywordInput.value.trim()
  void loadVideos(true)
}

function clearSpaceSearch(): void {
  keywordInput.value = ''
  if (!spaceKeyword.value) return
  spaceKeyword.value = ''
  void loadVideos(true)
}

function switchTab(tab: SpaceTab): void {
  if (activeTab.value === tab) return
  activeTab.value = tab
  selectedCol.value = null
  if (tab === 'dynamics' && !dynList.value.length && !dynLoading.value) void loadDynamics(true)
  if (tab === 'collections' && !colList.value.length && !colLoading.value) void loadCollections(true)
}

function openCollection(c: BiliCollection): void {
  selectedCol.value = c
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function openDetail(v: VodItem): void {
  void router.push({
    name: 'detail',
    params: { site: site.value, id: v.vod_id },
    query: v.vod_name ? { name: v.vod_name } : undefined,
  })
}

function goBack(): void {
  router.back()
}

function goFollowing(): void {
  void router.push({ name: 'bili-following', query: { site: site.value } })
}

async function toggleFollow(): Promise<void> {
  if (!info.value || followBusy.value) return
  followBusy.value = true
  followErr.value = ''
  const next = !info.value.followed
  try {
    await followBiliUser(site.value, mid.value, next ? 1 : 2)
    info.value = { ...info.value, followed: next }
  } catch (e) {
    followErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    followBusy.value = false
  }
}

function reloadAll(): void {
  void loadInfo()
  if (activeTab.value === 'videos') void loadVideos(true)
  else if (activeTab.value === 'dynamics') void loadDynamics(true)
  else void loadCollections(true)
}

onMounted(() => {
  void loadInfo()
  void loadVideos(true)
})

watch([site, mid], () => {
  followErr.value = ''
  activeTab.value = 'videos'
  keywordInput.value = ''
  spaceKeyword.value = ''
  selectedCol.value = null
  dynList.value = []
  colList.value = []
  void loadInfo()
  void loadVideos(true)
})
</script>

<template>
  <div class="mx-auto w-full max-w-[1200px] px-3 pb-16 pt-3 sm:px-6">
    <div class="mb-3 flex items-center gap-2">
      <button
        type="button"
        class="shrink-0 rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
        @click="goBack"
      >
        ← 返回
      </button>
      <h1 class="min-w-0 flex-1 truncate text-[length:var(--fs-lg)] font-semibold text-ink">UP主空间</h1>
      <button
        type="button"
        class="shrink-0 rounded-md border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-[#fb7299]/40 hover:text-[#fb7299]"
        @click="goFollowing"
      >
        我的关注
      </button>
    </div>

    <div v-if="infoLoading && !info" class="rounded-xl border border-line bg-card/70 p-4">
      <div class="flex items-center gap-3">
        <div class="skeleton h-16 w-16 shrink-0 rounded-full" />
        <div class="min-w-0 flex-1 space-y-2">
          <div class="skeleton h-4 w-1/3 rounded" />
          <div class="skeleton h-3 w-2/3 rounded" />
        </div>
      </div>
    </div>

    <EmptyState
      v-else-if="infoError && !info"
      icon="📭"
      :title="infoError"
      hint="UP主空间信息读取失败，可稍后重试"
    >
      <button
        type="button"
        data-tv-first
        class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-dim"
        @click="reloadAll"
      >
        重试
      </button>
    </EmptyState>

    <div v-else-if="info" class="rounded-xl border border-line bg-card/70 p-4 max-sm:px-3">
      <div class="flex flex-wrap items-start gap-4">
        <img
          v-if="info.face"
          :src="proxyImage(info.face)"
          :alt="info.name"
          class="h-16 w-16 shrink-0 rounded-full bg-field object-cover"
          referrerpolicy="no-referrer"
        />
        <div
          v-else
          class="grid h-16 w-16 shrink-0 place-items-center rounded-full bg-accent/15 text-xl font-semibold text-accent"
        >
          {{ (info.name || 'U').slice(0, 1) }}
        </div>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="truncate text-[length:var(--fs-lg)] font-semibold text-ink">{{ info.name }}</h2>
            <span v-if="info.level" class="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
              LV{{ info.level }}
            </span>
            <span
              v-if="info.official"
              class="max-w-[14rem] truncate rounded bg-card px-1.5 py-0.5 text-[10px] text-ink-3"
            >{{ info.official }}</span>
          </div>
          <p v-if="info.sign" class="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-ink-2">
            {{ info.sign }}
          </p>
          <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-3">
            <span><b class="font-medium text-ink">{{ fmtCount(info.fans) }}</b> 粉丝</span>
            <span><b class="font-medium text-ink">{{ fmtCount(info.following) }}</b> 关注</span>
            <span>UID {{ info.mid }}</span>
          </div>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="rounded-md border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50"
              :class="
                info.followed
                  ? 'border-line bg-field text-ink-2 hover:bg-card-hover'
                  : 'border-accent/50 bg-accent text-on-accent hover:bg-accent-dim'
              "
              :disabled="followBusy"
              :aria-pressed="info.followed"
              @click="toggleFollow"
            >
              {{ followBusy ? '提交中…' : info.followed ? '已关注' : '关注 UP 主' }}
            </button>
            <span v-if="followErr" class="text-[11px] leading-snug text-rose-400">{{ followErr }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 页签：投稿视频 / 动态 / 合集·系列 -->
    <div class="mt-4 flex flex-wrap items-center gap-1.5 border-b border-line pb-2">
      <button
        type="button"
        class="rounded-full px-3 py-1 text-xs transition"
        :class="activeTab === 'videos' ? 'bg-accent/15 font-medium text-accent' : 'text-ink-3 hover:bg-card-hover hover:text-ink'"
        @click="switchTab('videos')"
      >
        投稿视频
      </button>
      <button
        type="button"
        class="rounded-full px-3 py-1 text-xs transition"
        :class="activeTab === 'dynamics' ? 'bg-accent/15 font-medium text-accent' : 'text-ink-3 hover:bg-card-hover hover:text-ink'"
        @click="switchTab('dynamics')"
      >
        动态
      </button>
      <button
        type="button"
        class="rounded-full px-3 py-1 text-xs transition"
        :class="activeTab === 'collections' ? 'bg-accent/15 font-medium text-accent' : 'text-ink-3 hover:bg-card-hover hover:text-ink'"
        @click="switchTab('collections')"
      >
        合集·系列
      </button>
    </div>

    <!-- 投稿视频 -->
    <template v-if="activeTab === 'videos'">
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <h2 class="text-sm font-medium text-ink">投稿视频</h2>
        <span v-if="total" class="text-xs text-ink-3">{{ fmtCount(total) }} 个</span>
        <div class="ml-auto flex items-center gap-1">
          <button
            type="button"
            class="rounded-md px-2.5 py-1 text-xs transition"
            :class="
              order === 'pubdate'
                ? 'bg-accent/15 font-medium text-accent'
                : 'text-ink-3 hover:bg-card-hover hover:text-ink'
            "
            :disabled="listLoading"
            @click="switchOrder('pubdate')"
          >
            最新发布
          </button>
          <button
            type="button"
            class="rounded-md px-2.5 py-1 text-xs transition"
            :class="
              order === 'click'
                ? 'bg-accent/15 font-medium text-accent'
                : 'text-ink-3 hover:bg-card-hover hover:text-ink'
            "
            :disabled="listLoading"
            @click="switchOrder('click')"
          >
            最多播放
          </button>
        </div>
      </div>
      <!-- 空间内搜索 -->
      <div class="mt-2 flex items-center gap-2">
        <input
          v-model="keywordInput"
          data-tv-native-input
          type="search"
          enterkeyhint="search"
          placeholder="在空间内搜索视频…"
          class="h-9 min-w-0 flex-1 rounded-full border border-line bg-field px-3.5 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent/50"
          @keyup.enter="applySpaceSearch"
        />
        <button
          type="button"
          class="shrink-0 rounded-full border border-line bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:border-accent/40 hover:text-accent"
          @click="applySpaceSearch"
        >
          搜索
        </button>
        <button
          v-if="spaceKeyword"
          type="button"
          class="shrink-0 rounded-full border border-line bg-card px-2.5 py-1.5 text-xs text-ink-3 transition hover:text-ink"
          @click="clearSpaceSearch"
        >
          清除
        </button>
      </div>
      <div v-if="spaceKeyword" class="mt-1.5 text-[11px] text-ink-3">
        当前筛选：<span class="text-ink-2">“{{ spaceKeyword }}”</span>
      </div>

      <div v-if="listLoading" class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <div v-for="i in 8" :key="i">
          <div class="skeleton aspect-video rounded-lg" />
          <div class="skeleton mt-2 h-3.5 w-4/5 rounded" />
          <div class="skeleton mt-1.5 h-3 w-1/2 rounded" />
        </div>
      </div>

      <EmptyState
        v-else-if="listError && !list.length"
        icon="📭"
        :title="listError"
        hint="投稿列表加载失败"
      >
        <button
          type="button"
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-dim"
          @click="loadVideos(true)"
        >
          重试
        </button>
      </EmptyState>

      <div
        v-else-if="!list.length"
        class="mt-3 rounded-xl border border-line bg-card/70 px-4 py-8 text-center text-xs text-ink-3"
      >
        {{ spaceKeyword ? `没有找到包含“${spaceKeyword}”的投稿视频` : '该 UP 主暂无投稿视频' }}
      </div>

      <template v-else>
        <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <button
            v-for="v in list"
            :key="v.vod_id"
            type="button"
            class="group min-w-0 rounded-lg text-left"
            @click="openDetail(v)"
          >
            <div class="aspect-video overflow-hidden rounded-lg bg-field">
              <PosterImage :src="v.vod_pic" :alt="v.vod_name" />
            </div>
            <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
              {{ v.vod_name }}
            </div>
            <div class="mt-1 truncate text-[11px] text-ink-3">
              {{ v.vod_remarks }}
            </div>
          </button>
        </div>
        <div class="mt-4 flex items-center justify-center gap-2">
          <button
            v-if="hasMore"
            type="button"
            class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
            :disabled="listLoadingMore"
            @click="loadVideos(false)"
          >
            {{ listLoadingMore ? '正在加载…' : '加载更多' }}
          </button>
          <button
            v-else-if="listError"
            type="button"
            class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="loadVideos(false)"
          >
            加载失败，点此重试
          </button>
          <span v-else class="text-xs text-ink-3">已经到底了</span>
        </div>
      </template>
    </template>

    <!-- 动态 -->
    <template v-else-if="activeTab === 'dynamics'">
      <div v-if="dynLoading" class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <div v-for="i in 4" :key="i">
          <div class="skeleton aspect-video rounded-lg" />
          <div class="skeleton mt-2 h-3.5 w-4/5 rounded" />
          <div class="skeleton mt-1.5 h-3 w-1/2 rounded" />
        </div>
      </div>
      <EmptyState
        v-else-if="dynError && !dynList.length"
        icon="📭"
        :title="dynError"
        hint="动态加载失败"
      >
        <button
          type="button"
          class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-dim"
          @click="loadDynamics(true)"
        >
          重试
        </button>
      </EmptyState>
      <div
        v-else-if="!dynList.length"
        class="mt-3 rounded-xl border border-line bg-card/70 px-4 py-8 text-center text-xs text-ink-3"
      >
        该 UP 主暂无动态
      </div>
      <template v-else>
        <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <button
            v-for="v in dynList"
            :key="v.vod_id"
            type="button"
            class="group min-w-0 rounded-lg text-left"
            @click="openDetail(v)"
          >
            <div class="aspect-video overflow-hidden rounded-lg bg-field">
              <PosterImage :src="v.vod_pic" :alt="v.vod_name" />
            </div>
            <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
              {{ v.vod_name }}
            </div>
            <div class="mt-1 truncate text-[11px] text-ink-3">
              {{ v.vod_remarks || v.vod_tag }}
            </div>
          </button>
        </div>
        <div class="mt-4 flex items-center justify-center gap-2">
          <button
            v-if="dynHasMore"
            type="button"
            class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
            :disabled="dynLoadingMore"
            @click="loadDynamics(false)"
          >
            {{ dynLoadingMore ? '正在加载…' : '加载更多动态' }}
          </button>
          <button
            v-else-if="dynError"
            type="button"
            class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="loadDynamics(false)"
          >
            加载失败，点此重试
          </button>
          <span v-else class="text-xs text-ink-3">已经到底了</span>
        </div>
      </template>
    </template>

    <!-- 合集 / 系列 -->
    <template v-else>
      <!-- 某个合集/系列详情 -->
      <template v-if="selectedCol">
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="rounded-md border border-line bg-card px-2.5 py-1 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="selectedCol = null"
          >
            ← 合集列表
          </button>
          <h2 class="min-w-0 flex-1 truncate text-sm font-medium text-ink">{{ selectedCol.name }}</h2>
          <span class="text-xs text-ink-3">{{ selectedCol.total || selectedCol.list.length }} 个视频</span>
        </div>
        <p v-if="selectedCol.desc" class="mt-1.5 text-xs leading-relaxed text-ink-3">
          {{ selectedCol.desc }}
        </p>
        <div v-if="selectedCol.list.length" class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <button
            v-for="v in selectedCol.list"
            :key="v.vod_id"
            type="button"
            class="group min-w-0 rounded-lg text-left"
            @click="openDetail(v)"
          >
            <div class="aspect-video overflow-hidden rounded-lg bg-field">
              <PosterImage :src="v.vod_pic" :alt="v.vod_name" />
            </div>
            <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
              {{ v.vod_name }}
            </div>
            <div class="mt-1 truncate text-[11px] text-ink-3">{{ v.vod_remarks }}</div>
          </button>
        </div>
        <div v-else class="mt-3 rounded-xl border border-line bg-card/70 px-4 py-8 text-center text-xs text-ink-3">
          该{{ selectedCol.kind || '合集' }}暂无视频
        </div>
      </template>
      <template v-else>
        <div v-if="colLoading" class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <div v-for="i in 4" :key="i">
            <div class="skeleton aspect-video rounded-lg" />
            <div class="skeleton mt-2 h-3.5 w-4/5 rounded" />
            <div class="skeleton mt-1.5 h-3 w-1/2 rounded" />
          </div>
        </div>
        <EmptyState
          v-else-if="colError && !colList.length"
          icon="📭"
          :title="colError"
          hint="合集加载失败"
        >
          <button
            type="button"
            class="rounded-md bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-dim"
            @click="loadCollections(true)"
          >
            重试
          </button>
        </EmptyState>
        <div
          v-else-if="!colList.length"
          class="mt-3 rounded-xl border border-line bg-card/70 px-4 py-8 text-center text-xs text-ink-3"
        >
          该 UP 主暂无合集或系列
        </div>
        <template v-else>
          <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <button
              v-for="c in colList"
              :key="c.id + '|' + c.name"
              type="button"
              class="group min-w-0 rounded-lg text-left"
              @click="openCollection(c)"
            >
              <div class="relative aspect-video overflow-hidden rounded-lg bg-field">
                <PosterImage :src="c.cover" :alt="c.name" />
                <span class="absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">
                  {{ c.kind || '合集' }}
                </span>
                <span class="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">
                  {{ c.total || c.list.length }} 集
                </span>
              </div>
              <div class="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug text-ink group-hover:text-accent">
                {{ c.name }}
              </div>
              <div v-if="c.desc" class="mt-1 line-clamp-1 text-[11px] text-ink-3">{{ c.desc }}</div>
            </button>
          </div>
          <div class="mt-4 flex items-center justify-center gap-2">
            <button
              v-if="colHasMore"
              type="button"
              class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink disabled:opacity-50"
              :disabled="colLoadingMore"
              @click="loadCollections(false)"
            >
              {{ colLoadingMore ? '正在加载…' : '加载更多合集' }}
            </button>
            <button
              v-else-if="colError"
              type="button"
              class="rounded-md border border-line bg-field px-4 py-2 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
              @click="loadCollections(false)"
            >
              加载失败，点此重试
            </button>
            <span v-else class="text-xs text-ink-3">已经到底了</span>
          </div>
        </template>
      </template>
    </template>
  </div>
</template>