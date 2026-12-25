<script setup lang="ts">
/**
 * 网盘片库添加 / 编辑弹框。
 *
 * 凭据统一由设置页「网盘登录」（全局账号中心）管理：这里只选择网盘、填写名称
 * 与根目录，不再让用户在片库里重复粘贴 Cookie/Token。未登录时直接复用现有的
 * PanLoginDialog 完成扫码/Cookie/Token 登录，登录成功后本弹框立即刷新状态。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { fetchLibraryMeta, saveLibrary, testLibrary, type LibraryInfo } from '@/api/library'
import { fetchPanStatus, type PanSiteStatus } from '@/api/pan'
import { tvInputDelegate } from '@/api/nativeBridge'
import PanLoginDialog from '@/components/common/PanLoginDialog.vue'

const props = withDefaults(defineProps<{ editId?: string }>(), { editId: '' })
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved'): void
}>()

interface ProviderDef {
  id: string
  /** 设置页 / /api/pan/status 使用的站点 id（历史命名与片库 provider 不完全一致） */
  siteId: string
  name: string
  hint: string
}

const PROVIDERS: ProviderDef[] = [
  {
    id: 'baidu',
    siteId: 'baidu',
    name: '百度网盘',
    hint: '使用设置页「网盘登录」保存的百度 Cookie',
  },
  {
    id: 'quark',
    siteId: 'quark',
    name: '夸克网盘',
    hint: '可在设置页扫码登录，或粘贴含 __pus 的 Cookie',
  },
  {
    id: 'uc',
    siteId: 'uc',
    name: 'UC 网盘',
    hint: '使用设置页「网盘登录」保存的 UC Cookie',
  },
  {
    id: 'aliyun',
    siteId: 'ali',
    name: '阿里云盘',
    hint: '使用设置页「网盘登录」保存的阿里云盘 Token',
  },
  {
    id: 'pan115',
    siteId: 'pan115',
    name: '115 网盘',
    hint: '使用设置页「网盘登录」保存的 115 Cookie',
  },
  {
    id: 'pan123',
    siteId: 'cloud123',
    name: '123 云盘',
    hint: '使用设置页「网盘登录」保存的 123 云盘登录态',
  },
  {
    id: 'tianyi',
    siteId: 'cloud189',
    name: '天翼云盘',
    hint: '使用设置页「网盘登录」保存的天翼云盘 Cookie',
  },
  {
    id: 'mobile139',
    siteId: 'mobile139',
    name: '中国移动云盘',
    hint: '使用设置页「网盘登录」保存的移动云盘 Authorization',
  },
  {
    id: 'thunder',
    siteId: 'xunlei',
    name: '迅雷云盘',
    hint: '使用设置页「网盘登录」保存的迅雷登录态',
  },
  {
    id: 'guangya',
    siteId: 'guangya',
    name: '光鸭云盘',
    hint: '使用设置页「网盘登录」保存的光鸭登录态',
  },
]

const stage = ref<'pick' | 'form'>(props.editId ? 'form' : 'pick')
const provider = ref('baidu')
const name = ref('')
const root = ref('')
const busy = ref(false)
const msg = ref('')
const msgOk = ref(false)
const firstEl = ref<HTMLElement | null>(null)
const sites = ref<PanSiteStatus[]>([])
const statusLoading = ref(false)
const statusErr = ref('')
const loginOpen = ref(false)

const currentProvider = computed(() => PROVIDERS.find((p) => p.id === provider.value) || PROVIDERS[0])
const isEdit = computed(() => !!props.editId)
const currentStatus = computed(() => sites.value.find((s) => s.id === currentProvider.value.siteId) || null)
const loggedIn = computed(() => !!currentStatus.value?.loggedIn)
const statusExtra = computed(() => {
  const s = currentStatus.value
  if (!s || !s.loggedIn) return ''
  if (s.invalid) return s.invalidReason ? `登录已失效：${s.invalidReason}` : '登录已失效，请重新登录'
  if (s.expired) return '凭据已过期，请重新登录'
  const bits: string[] = []
  if (s.hasRefreshToken) bits.push('含刷新令牌')
  if (s.expiresAt && s.expiresAt > Date.now()) {
    const d = new Date(s.expiresAt)
    bits.push(`${d.getMonth() + 1}月${d.getDate()}日到期`)
  } else if (s.savedAt && s.savedAt > 0) {
    const days = Math.floor((Date.now() - s.savedAt) / 86400000)
    bits.push(days >= 1 ? `保存于 ${days} 天前` : '刚刚保存')
  }
  return bits.join(' · ')
})

function statusOf(siteId: string): PanSiteStatus | null {
  return sites.value.find((s) => s.id === siteId) || null
}

function statusLabel(s: PanSiteStatus | null): string {
  if (!s) return ''
  if (!s.loggedIn) return '未登录'
  if (s.invalid) return '已失效'
  if (s.expired) return '已过期'
  return '已登录'
}

function tvNav(): ((t: Element, pin?: boolean) => boolean) | null {
  const w = window as unknown as { __meowTvNav?: unknown; __meowTvFocus?: (t: Element, pin?: boolean) => boolean }
  return typeof w.__meowTvNav === 'function' && typeof w.__meowTvFocus === 'function'
    ? w.__meowTvFocus
    : null
}

async function focusFirst(pin = true) {
  await nextTick()
  const el = firstEl.value
  if (!el) return
  const f = tvNav()
  if (f) f(el, pin)
  else el.focus()
}

async function loadStatus() {
  statusLoading.value = true
  try {
    const r = await fetchPanStatus()
    sites.value = r.sites || []
    statusErr.value = ''
  } catch (e) {
    statusErr.value = e instanceof Error ? e.message : String(e)
  } finally {
    statusLoading.value = false
  }
}

function pick(id: string) {
  provider.value = id
  if (!name.value) name.value = PROVIDERS.find((p) => p.id === id)?.name || id
  stage.value = 'form'
  msg.value = ''
  void focusFirst()
}

function openLogin() {
  loginOpen.value = true
}

async function onLoginSuccess() {
  loginOpen.value = false
  await loadStatus()
  msgOk.value = loggedIn.value
  msg.value = loggedIn.value
    ? `已登录${currentProvider.value.name}，将使用设置页的全局账号`
    : '登录已完成，但还没有拿到有效登录态，请重试或检查网络'
}

function buildPayload(): Partial<LibraryInfo> {
  const id = props.editId || 'pan' + Date.now().toString(36)
  return {
    id,
    name: name.value.trim() || currentProvider.value.name,
    type: 'pan',
    provider: provider.value,
    base: 'pan://' + provider.value,
    root: root.value.trim(),
  }
}

async function test() {
  if (!loggedIn.value) {
    msgOk.value = false
    msg.value = `尚未登录${currentProvider.value.name}，请先点「去登录」或在设置页完成登录`
    return
  }
  busy.value = true
  msg.value = ''
  try {
    const payload = buildPayload()
    if (isEdit.value) payload.id = props.editId
    const r = await testLibrary(payload)
    msgOk.value = !!r.ok
    if (r.ok) {
      msg.value = `连接成功，根目录发现 ${r.entries || 0} 项`
    } else {
      msg.value = r.msg || '连接失败，检查根目录或重新登录网盘'
    }
  } catch (e) {
    msgOk.value = false
    msg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function save() {
  if (!loggedIn.value) {
    msgOk.value = false
    msg.value = `尚未登录${currentProvider.value.name}，请先点「去登录」或在设置页完成登录`
    return
  }
  busy.value = true
  msg.value = ''
  try {
    const cur = await fetchLibraryMeta()
    const all = cur.libs || []
    const item = buildPayload()
    const others = all.filter((x) => x.id !== item.id)
    const ok = await saveLibrary([...others, item])
    if (!ok) {
      msgOk.value = false
      msg.value = '保存失败：可能已存在同一网盘与根目录的片库'
      return
    }
    emit('saved')
  } catch (e) {
    msgOk.value = false
    msg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

function close() {
  emit('close')
}

function back() {
  if (stage.value === 'form' && !isEdit.value) {
    stage.value = 'pick'
    void focusFirst()
    return
  }
  close()
}

function onKey(e: KeyboardEvent) {
  if (loginOpen.value) return
  if (e.key !== 'Escape' && e.key !== 'Backspace') return
  if (e.key === 'Backspace') {
    const ae = document.activeElement
    const tag = ae && ae.tagName ? ae.tagName.toLowerCase() : ''
    if (tag === 'input' || tag === 'textarea') return
  }
  e.preventDefault()
  back()
}

onMounted(async () => {
  window.addEventListener('keydown', onKey)
  await loadStatus()
  if (props.editId) {
    try {
      const cur = await fetchLibraryMeta()
      const l = (cur.libs || []).find((x) => x.id === props.editId)
      if (!l) {
        msgOk.value = false
        msg.value = '这个网盘片库已经不在了。'
        return
      }
      provider.value = l.provider || 'baidu'
      name.value = l.name || ''
      root.value = l.root || ''
      stage.value = 'form'
      void focusFirst()
    } catch (e) {
      msgOk.value = false
      msg.value = e instanceof Error ? e.message : String(e)
    }
  } else {
    void focusFirst()
  }
})

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-[120] grid place-items-center bg-black/55 px-4 py-6"
      @click.self="close"
    >
      <div
        data-tv-scope
        role="dialog"
        aria-modal="true"
        class="glass-dialog max-h-dialog-lg dialog-enter flex w-full max-w-[34rem] flex-col overflow-hidden rounded-panel border border-line-hover shadow-2xl"
        @click="tvInputDelegate"
      >
        <div class="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
          <h2 class="text-sm font-medium text-ink">{{ isEdit ? '编辑网盘片库' : '添加网盘片库' }}</h2>
          <span class="flex-1" />
          <button
            type="button"
            class="shrink-0 whitespace-nowrap rounded-md bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink focus:ring-2 focus:ring-accent"
            @click="close"
          >
            关闭
          </button>
        </div>

        <div v-if="stage === 'pick'" class="min-h-0 flex-1 overflow-y-auto p-4">
          <p class="mb-3 text-center text-sm text-ink">选择要直接连接的网盘</p>
          <div class="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <button
              v-for="(o, i) in PROVIDERS"
              :key="o.id"
              :ref="(el) => { if (i === 0) firstEl = el as HTMLElement | null }"
              :data-tv-first="i === 0 ? '' : null"
              type="button"
              class="w-full rounded-lg bg-card px-4 py-3 text-left text-sm text-ink transition hover:bg-card-hover focus:outline-none focus:ring-2 focus:ring-accent"
              :title="o.hint"
              @click="pick(o.id)"
            >
              <div class="flex items-center gap-2">
                <span class="font-medium">{{ o.name }}</span>
                <span
                  v-if="statusOf(o.siteId)"
                  class="ml-auto rounded px-1.5 py-0.5 text-[10px]"
                  :class="
                    statusOf(o.siteId)?.loggedIn
                      ? statusOf(o.siteId)?.invalid || statusOf(o.siteId)?.expired
                        ? 'bg-card text-warn'
                        : 'bg-card text-ok'
                      : 'bg-card text-ink-3'
                  "
                >
                  {{ statusLabel(statusOf(o.siteId)) }}
                </span>
              </div>
              <div class="mt-1 line-clamp-2 text-[length:var(--fs-mini)] leading-snug text-ink-3">{{ o.hint }}</div>
            </button>
          </div>
          <button
            type="button"
            class="mt-3 w-full rounded-lg px-4 py-2 text-xs text-ink-3 transition hover:bg-card focus:ring-2 focus:ring-accent"
            @click="close"
          >
            取消
          </button>
        </div>

        <div v-else class="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <div class="text-xs text-ink-3">
            网盘：<span class="text-ink-2">{{ currentProvider.name }}</span>
            <span v-if="isEdit" class="ml-2">（服务商不可修改）</span>
          </div>

          <div
            class="rounded-lg border border-line bg-card/60 px-3 py-2 text-xs leading-relaxed"
            :class="
              currentStatus?.invalid || currentStatus?.expired
                ? 'text-warn'
                : loggedIn
                  ? 'text-ok'
                  : 'text-ink-2'
            "
          >
            <template v-if="statusLoading">正在检查网盘登录状态…</template>
            <template v-else-if="statusErr">
              <span class="text-hot">获取登录状态失败：{{ statusErr }}</span>
            </template>
            <template v-else-if="loggedIn">
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1">
                  {{ statusLabel(currentStatus) }} {{ currentProvider.name }}：将直接使用「设置 → 网盘登录」中的全局账号
                  <span v-if="statusExtra" class="ml-1 text-[11px] text-ink-3">{{ statusExtra }}</span>
                </span>
                <button
                  type="button"
                  class="shrink-0 whitespace-nowrap rounded-md bg-card px-3 py-1 text-xs text-ink transition hover:bg-card-hover focus:ring-2 focus:ring-accent"
                  @click="openLogin"
                >
                  管理登录
                </button>
              </div>
            </template>
            <template v-else>
              <div class="flex flex-wrap items-center gap-2">
                <span>尚未登录 {{ currentProvider.name }}。网盘片库只使用「设置 → 网盘登录」的全局账号。</span>
                <button
                  type="button"
                  class="shrink-0 whitespace-nowrap rounded-md bg-card px-3 py-1 text-xs text-ink transition hover:bg-card-hover focus:ring-2 focus:ring-accent"
                  @click="openLogin"
                >
                  去登录
                </button>
              </div>
            </template>
          </div>

          <label class="block">
            <span class="text-xs text-ink-3">名称</span>
            <input
              ref="firstEl"
              v-model="name"
              data-tv-input-owner
              data-tv-first
              :placeholder="currentProvider.name"
              class="mt-1 w-full rounded-md border border-line bg-field px-3 py-2 text-sm outline-none focus:border-accent/60"
            />
          </label>

          <label class="block">
            <span class="text-xs text-ink-3">根目录 / 文件夹 ID（可选）</span>
            <input
              v-model="root"
              data-tv-input-owner
              placeholder="留空 = 网盘根目录；也可填文件夹 ID"
              class="mt-1 w-full rounded-md border border-line bg-field px-3 py-2 font-mono text-sm outline-none focus:border-accent/60"
            />
            <span class="mt-1 block text-[length:var(--fs-mini)] leading-relaxed text-ink-3">
              {{ currentProvider.hint }}
            </span>
          </label>

          <p v-if="msg" class="text-xs" :class="msgOk ? 'text-ok' : 'text-hot'">{{ msg }}</p>
          <p class="text-[11px] leading-relaxed text-ink-3">
            片库不再单独保存 Cookie/Token；登出或切换账号会同步影响所有引用该网盘的片库。
          </p>

          <div class="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              class="shrink-0 whitespace-nowrap rounded-md bg-card px-4 py-2 text-sm transition hover:bg-card-hover disabled:opacity-50"
              :disabled="busy || statusLoading || !loggedIn"
              @click="test"
            >
              测试连接
            </button>
            <button
              type="button"
              class="shrink-0 whitespace-nowrap rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50"
              :disabled="busy || statusLoading || !loggedIn"
              @click="save"
            >
              保存
            </button>
            <span class="flex-1" />
            <button
              type="button"
              class="shrink-0 whitespace-nowrap rounded-md bg-card px-4 py-2 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink"
              @click="back"
            >
              返回
            </button>
          </div>
        </div>
      </div>
    </div>

    <PanLoginDialog
      :open="loginOpen"
      :site="currentProvider.siteId"
      @close="loginOpen = false"
      @success="onLoginSuccess"
    />
  </Teleport>
</template>