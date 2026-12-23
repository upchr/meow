<script setup lang="ts">
/**
 * 网盘片库添加 / 编辑弹框。
 *
 * 与「本地片库」的 LibraryAddDialog 分开：网盘只需要选服务商 + 填凭据/根目录，
 * 不涉及 WebDAV/SMB 地址和本地目录选择器；验证码/扫码等登录能力后续可在这里
 * 继续加，不影响本地片库那一套弹框。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { fetchLibrary, saveLibrary, testLibrary, type LibraryInfo } from '@/api/library'
import { tvInputDelegate } from '@/api/nativeBridge'

const props = withDefaults(defineProps<{ editId?: string }>(), { editId: '' })
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved'): void
}>()

type FieldKey = 'cookie' | 'accessToken' | 'refreshToken' | 'clientId' | 'clientSecret' | 'driveId' | 'deviceId' | 'captchaToken'

interface ProviderDef {
  id: string
  name: string
  hint: string
  fields: FieldKey[]
}

const PROVIDERS: ProviderDef[] = [
  {
    id: 'baidu',
    name: '百度网盘',
    hint: '填 Refresh Token（配合 Client ID / Secret），或直接填已有 Access Token',
    fields: ['refreshToken', 'accessToken', 'clientId', 'clientSecret'],
  },
  {
    id: 'quark',
    name: '夸克网盘',
    hint: '浏览器登录夸克网盘后复制 Cookie（含 __pus）',
    fields: ['cookie'],
  },
  {
    id: 'uc',
    name: 'UC 网盘',
    hint: '浏览器登录 UC 网盘后复制 Cookie（含 __puus）',
    fields: ['cookie'],
  },
  {
    id: 'aliyun',
    name: '阿里云盘',
    hint: '填 Refresh Token + Client ID / Secret，或已有 Access Token；Drive ID 可选',
    fields: ['refreshToken', 'accessToken', 'clientId', 'clientSecret', 'driveId'],
  },
  {
    id: 'pan115',
    name: '115 网盘',
    hint: '填浏览器 Cookie；或填开放平台 Access Token / Refresh Token',
    fields: ['cookie', 'accessToken', 'refreshToken'],
  },
  {
    id: 'pan123',
    name: '123 云盘',
    hint: '填 Access Token，或填开放平台 Client ID / Client Secret 自动换取',
    fields: ['accessToken', 'clientId', 'clientSecret'],
  },
  {
    id: 'tianyi',
    name: '天翼云盘',
    hint: '浏览器登录 cloud.189.cn 后复制 Cookie',
    fields: ['cookie'],
  },
  {
    id: 'mobile139',
    name: '中国移动云盘',
    hint: '粘贴移动云盘 Authorization（可带 Basic 前缀）',
    fields: ['accessToken'],
  },
  {
    id: 'thunder',
    name: '迅雷云盘',
    hint: '填 Refresh Token；如有验证码 Token 可一并填写',
    fields: ['refreshToken', 'accessToken', 'captchaToken'],
  },
  {
    id: 'guangya',
    name: '光鸭云盘',
    hint: '填 Refresh Token + Client ID，或直接填 Access Token',
    fields: ['refreshToken', 'accessToken', 'clientId'],
  },
]

const FIELD_META: Record<FieldKey, { label: string; placeholder: string; secret: boolean }> = {
  cookie: { label: 'Cookie', placeholder: '浏览器登录后的完整 Cookie', secret: true },
  accessToken: { label: 'Access Token', placeholder: '留空 = 不修改', secret: true },
  refreshToken: { label: 'Refresh Token', placeholder: '留空 = 不修改', secret: true },
  clientId: { label: 'Client ID', placeholder: '开放平台应用的 Client ID', secret: false },
  clientSecret: { label: 'Client Secret', placeholder: '留空 = 不修改', secret: true },
  driveId: { label: 'Drive ID（可选）', placeholder: '留空自动获取默认网盘', secret: false },
  deviceId: { label: '设备 ID（可选）', placeholder: '留空自动生成', secret: false },
  captchaToken: { label: '验证码 Token（可选）', placeholder: '部分账号需要', secret: true },
}

const stage = ref<'pick' | 'form'>(props.editId ? 'form' : 'pick')
const provider = ref('baidu')
const name = ref('')
const root = ref('')
const creds = ref<Record<string, string>>({})
const busy = ref(false)
const msg = ref('')
const msgOk = ref(false)
const firstEl = ref<HTMLElement | null>(null)
const currentProvider = computed(() => PROVIDERS.find((p) => p.id === provider.value) || PROVIDERS[0])
const isEdit = computed(() => !!props.editId)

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

function pick(id: string) {
  provider.value = id
  if (!name.value) name.value = PROVIDERS.find((p) => p.id === id)?.name || id
  stage.value = 'form'
  void focusFirst()
}

function labelFor(key: FieldKey): string {
  if (provider.value === 'mobile139' && key === 'accessToken') return 'Authorization'
  return FIELD_META[key].label
}

function placeholderFor(key: FieldKey): string {
  if (provider.value === 'mobile139' && key === 'accessToken') return '粘贴移动云盘 Authorization'
  return FIELD_META[key].placeholder
}

function buildPayload(): Partial<LibraryInfo> {
  const id = props.editId || 'pan' + Date.now().toString(36)
  const item: Partial<LibraryInfo> = {
    id,
    name: name.value.trim() || currentProvider.value.name,
    type: 'pan',
    provider: provider.value,
    base: 'pan://' + provider.value,
    root: root.value.trim(),
  }
  for (const key of currentProvider.value.fields) {
    const v = (creds.value[key] || '').trim()
    if (v) (item as Record<string, unknown>)[key] = v
  }
  // 编辑时把已有、非密码类字段也保留上（后端仍会按 id 补未回传的密钥）
  if (isEdit.value) {
    if (!item.clientId && creds.value.clientId) item.clientId = creds.value.clientId
    if (!item.driveId && creds.value.driveId) item.driveId = creds.value.driveId
  }
  return item
}

async function test() {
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
      msg.value = r.msg || '连接失败，检查凭据和根目录'
    }
  } catch (e) {
    msgOk.value = false
    msg.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function save() {
  if (!name.value.trim() && !currentProvider.value.name) return
  busy.value = true
  msg.value = ''
  try {
    const cur = await fetchLibrary()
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
  if (props.editId) {
    try {
      const cur = await fetchLibrary()
      const l = (cur.libs || []).find((x) => x.id === props.editId)
      if (!l) {
        msgOk.value = false
        msg.value = '这个网盘片库已经不在了。'
        return
      }
      provider.value = l.provider || 'baidu'
      name.value = l.name || ''
      root.value = l.root || ''
      creds.value = { clientId: l.clientId || '', driveId: l.driveId || '' }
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
            class="rounded-md bg-card px-3 py-1.5 text-xs text-ink-2 transition hover:bg-card-hover hover:text-ink focus:ring-2 focus:ring-accent"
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
              <div class="font-medium">{{ o.name }}</div>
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

          <label v-for="key in currentProvider.fields" :key="key" class="block">
            <span class="text-xs text-ink-3">{{ labelFor(key) }}</span>
            <input
              v-model="creds[key]"
              data-tv-input-owner
              :type="FIELD_META[key].secret ? 'password' : 'text'"
              :placeholder="placeholderFor(key)"
              class="mt-1 w-full rounded-md border border-line bg-field px-3 py-2 text-sm outline-none focus:border-accent/60"
              autocomplete="off"
            />
          </label>

          <p v-if="msg" class="text-xs" :class="msgOk ? 'text-ok' : 'text-hot'">{{ msg }}</p>
          <p class="text-[11px] leading-relaxed text-ink-3">
            凭据保存在后端数据目录的 library.json，不会回显到页面，也不会进 git。
          </p>

          <div class="flex items-center gap-2 pt-1">
            <button
              type="button"
              class="rounded-md bg-card px-4 py-2 text-sm transition hover:bg-card-hover disabled:opacity-50"
              :disabled="busy"
              @click="test"
            >
              测试连接
            </button>
            <button
              type="button"
              class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50"
              :disabled="busy"
              @click="save"
            >
              保存
            </button>
            <span class="flex-1" />
            <button
              type="button"
              class="rounded-md bg-card px-4 py-2 text-sm text-ink-2 transition hover:bg-card-hover hover:text-ink"
              @click="back"
            >
              返回
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>