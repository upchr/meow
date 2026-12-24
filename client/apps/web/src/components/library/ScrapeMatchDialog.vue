<script setup lang="ts">
/**
 * 手动选择豆瓣条目弹框。
 *
 * 自动刮削兜不住时（别名、繁琐课程名、同名错配），让用户手动输入片名检索，
 * 从候选海报里选一个绑定。绑定结果写回后端 scrape 缓存并标 manual=true，
 * 之后自动刮削只读不改，直到用户解除绑定或重新搜刮。
 *
 * 沿用片库弹框的 TV 约定：Teleport to body、data-tv-scope 收窄方向键、
 * 首项 data-tv-first 并在渲染后调 __meowTvFocus（Vue 重渲染会抹掉焦点框）。
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  bindScrapeCandidate,
  posterUrl,
  searchScrapeCandidates,
  type ScrapeCandidate,
  type ScrapedMeta,
} from '@/api/library'
import { tvInputDelegate } from '@/api/nativeBridge'

const props = withDefaults(
  defineProps<{
    lib: string
    /** 绑定使用的原片名（海报 key 也按它存） */
    bindTitle: string
    bindYear?: number
    /** 检索框初始值，默认等于 bindTitle */
    initialTitle?: string
    /** 弹框里展示的目标名称（如「教父 第1部」） */
    targetName?: string
  }>(),
  { bindYear: 0, initialTitle: '', targetName: '' },
)

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'picked', meta: ScrapedMeta, candidate: ScrapeCandidate): void
}>()

const dialogEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLInputElement | null>(null)
const q = ref(props.initialTitle || props.bindTitle)
const items = ref<ScrapeCandidate[]>([])
const searching = ref(false)
const picking = ref('')
const searchMsg = ref('')
const pickErr = ref('')
let reqSeq = 0

function focusEl(el: Element | null): void {
  if (!el) return
  void nextTick(() => {
    const w = window as unknown as {
      __meowTvNav?: unknown
      __meowTvFocus?: (t: Element, pin?: boolean) => boolean
    }
    if (typeof w.__meowTvNav === 'function' && typeof w.__meowTvFocus === 'function') {
      w.__meowTvFocus(el, true)
    } else if (el instanceof HTMLElement) {
      el.focus()
    }
  })
}

function focusFirst(): void {
  focusEl(inputEl.value)
}

async function runSearch(): Promise<void> {
  const text = q.value.trim()
  pickErr.value = ''
  if (!text) {
    items.value = []
    searchMsg.value = '请输入片名'
    return
  }
  const mySeq = ++reqSeq
  searching.value = true
  searchMsg.value = ''
  try {
    const r = await searchScrapeCandidates(text)
    if (mySeq !== reqSeq) return
    items.value = r.items || []
    searchMsg.value = r.ok
      ? items.value.length
        ? ''
        : '没搜到豆瓣条目，换个片名再试试'
      : r.msg || '搜索失败，请稍后重试'
  } catch (e) {
    if (mySeq !== reqSeq) return
    items.value = []
    searchMsg.value = e instanceof Error && e.message
      ? e.message
      : '搜索失败，请检查网络后重试'
  } finally {
    if (mySeq === reqSeq) searching.value = false
  }
}

function candidateKey(c: ScrapeCandidate): string {
  return `${c.id || ''}|${c.title}|${c.year || 0}`
}

function candidatePoster(c: ScrapeCandidate): string {
  return c.poster ? posterUrl(c.poster, 'm') : ''
}

function typeLabel(t?: string): string {
  if (t === 'movie') return '电影'
  if (t === 'tv') return '剧集'
  if (t === 'book') return '图书'
  if (t === 'music') return '音乐'
  return t || ''
}

async function pick(c: ScrapeCandidate): Promise<void> {
  if (picking.value) return
  const key = candidateKey(c)
  picking.value = key
  pickErr.value = ''
  try {
    const meta = await bindScrapeCandidate(props.lib, props.bindTitle, props.bindYear || 0, c)
    if (!meta) {
      pickErr.value = '保存绑定失败，请检查后端后重试'
      return
    }
    if (!meta.ok) {
      pickErr.value = meta.msg || '保存绑定失败，请重试'
      return
    }
    emit('picked', meta, c)
  } catch (e) {
    pickErr.value = e instanceof Error && e.message
      ? e.message
      : '保存绑定失败，请检查网络后重试'
  } finally {
    picking.value = ''
  }
}

function close(): void {
  emit('close')
}

/* TV 返回键：只在本弹框打开期间接管，关闭后还原下层处理器。 */
let prevBackHandler: (() => boolean) | null = null
function takeOverBackKey(): void {
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  prevBackHandler = w.__meowTvConsumeBack || null
  w.__meowTvConsumeBack = () => {
    close()
    return true
  }
}
function releaseBackKey(): void {
  const w = window as unknown as { __meowTvConsumeBack?: (() => boolean) | null }
  w.__meowTvConsumeBack = prevBackHandler
  prevBackHandler = null
}

function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  e.preventDefault()
  close()
}

onMounted(() => {
  window.addEventListener('keydown', onKey)
  takeOverBackKey()
  focusFirst()
  void runSearch()
})

onBeforeUnmount(() => {
  reqSeq++
  window.removeEventListener('keydown', onKey)
  releaseBackKey()
})
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-[130] grid place-items-center bg-black/60 px-4 py-6"
      @click.self="close"
    >
      <div
        ref="dialogEl"
        data-tv-scope
        role="dialog"
        aria-modal="true"
        aria-label="选择豆瓣条目"
        class="glass-dialog max-h-dialog-lg dialog-enter flex w-full max-w-[44rem] flex-col overflow-hidden rounded-panel border border-line-hover shadow-2xl"
        @click="tvInputDelegate"
      >
        <div class="flex shrink-0 items-start gap-3 border-b border-line px-4 py-3">
          <div class="min-w-0 flex-1">
            <h2 class="text-sm font-medium text-ink">选择豆瓣条目</h2>
            <p class="mt-0.5 truncate text-[11px] text-ink-3">
              为「{{ targetName || bindTitle }}」手动选择海报和条目
            </p>
          </div>
          <button
            type="button"
            class="shrink-0 whitespace-nowrap rounded-md border border-line bg-field px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink"
            @click="close"
          >
            关闭
          </button>
        </div>

        <div class="shrink-0 border-b border-line px-4 py-3">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              ref="inputEl"
              v-model="q"
              type="search"
              data-tv-input-owner
              data-tv-first
              placeholder="输入片名检索豆瓣，例如：教父"
              class="h-9 min-w-0 flex-1 rounded-md border border-line bg-field px-3 text-sm text-ink outline-none transition placeholder:text-ink-3 focus:border-accent/60"
              @click="tvInputDelegate"
              @keyup.enter="runSearch()"
            />
            <button
              type="button"
              class="h-9 shrink-0 whitespace-nowrap rounded-md bg-accent px-4 text-sm font-medium text-on-accent transition hover:bg-accent-dim disabled:opacity-40"
              :disabled="searching || !q.trim()"
              @click="runSearch()"
            >
              {{ searching ? '搜索中…' : '搜索' }}
            </button>
          </div>
          <p v-if="searchMsg" class="mt-2 text-[11px]" :class="items.length ? 'text-warn' : 'text-ink-3'">
            {{ searchMsg }}
          </p>
          <p v-if="!searching && items.length && !searchMsg" class="mt-2 text-[11px] text-ink-3">
            找到 {{ items.length }} 个豆瓣条目，点选要绑定的那一个
          </p>
          <p v-if="pickErr" class="mt-2 text-[11px] text-hot">{{ pickErr }}</p>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <div v-if="searching" class="grid place-items-center py-12 text-center">
            <div>
              <div class="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-white/20 border-t-accent" />
              <p class="mt-2 text-xs text-ink-3">正在检索豆瓣…</p>
            </div>
          </div>
          <div v-else-if="!items.length" class="py-10 text-center text-xs text-ink-3">
            {{ q.trim() ? '没有可选择的条目，输入更准确的片名再试一次' : '输入片名后点「搜索」' }}
          </div>
          <div v-else class="grid grid-cols-2 gap-2.5 max-sm:gap-2 sm:grid-cols-3 md:grid-cols-4">
            <button
              v-for="c in items"
              :key="candidateKey(c)"
              type="button"
              class="group flex min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-card text-left transition hover:border-accent/50 hover:bg-card-hover focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-50"
              :disabled="!!picking"
              :title="`使用「${c.title}」${c.year ? `（${c.year}）` : ''}`"
              @click="pick(c)"
            >
              <div class="relative aspect-[2/3] w-full overflow-hidden bg-field">
                <img
                  v-if="candidatePoster(c)"
                  :src="candidatePoster(c)"
                  :alt="c.title"
                  class="h-full w-full object-cover transition duration-300 group-hover:brightness-110"
                  loading="lazy"
                  decoding="async"
                />
                <div
                  v-else
                  class="flex h-full w-full items-center justify-center px-2 text-center text-[length:var(--fs-mini)] text-ink-3"
                >
                  {{ c.title }}
                </div>
                <span
                  v-if="picking === candidateKey(c)"
                  class="absolute inset-0 grid place-items-center bg-black/55 text-xs font-medium text-white"
                >
                  应用中…
                </span>
              </div>
              <div class="min-w-0 px-2 py-2">
                <div class="line-clamp-2 text-xs font-medium leading-snug text-ink">{{ c.title }}</div>
                <div class="mt-1 truncate text-[11px] text-ink-3">
                  {{ [c.year ? String(c.year) : '', typeLabel(c.type)].filter(Boolean).join(' · ') || '豆瓣条目' }}
                </div>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>