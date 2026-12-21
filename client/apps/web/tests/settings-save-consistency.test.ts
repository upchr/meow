import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { useSavedFlash } from '../src/composables/useSavedFlash'
import { activeToast, clearToast } from '../src/stores/toast'

const VIEW = readFileSync(join(__dirname, '..', 'src', 'views', 'SettingsView.vue'), 'utf8')
const GIT_ACCEL = readFileSync(
  join(__dirname, '..', 'src', 'components', 'common', 'GitAccelPanel.vue'),
  'utf8',
)

describe('useSavedFlash', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearToast()
  })
  afterEach(() => {
    clearToast()
    vi.useRealTimers()
  })

  it('默认显示「已保存」，2 秒后自动消失', () => {
    const s = useSavedFlash()
    s.show()
    expect(s.msg.value).toBe('已保存')
    vi.advanceTimersByTime(1999)
    expect(s.msg.value).toBe('已保存')
    vi.advanceTimersByTime(1)
    expect(s.msg.value).toBe('')
  })

  it('show 同时驱动全局 toast（供底部居中浮层展示）', () => {
    const s = useSavedFlash()
    s.show()
    expect(s.msg.value).toBe('已保存')
    expect(activeToast.value?.text).toBe('已保存')
    vi.advanceTimersByTime(2000)
    expect(s.msg.value).toBe('')
    expect(activeToast.value).toBeNull()
  })

  it('连续提示会重置计时，失败提示可按 3 秒显示', () => {
    const s = useSavedFlash()
    s.show('保存失败：x', 3000)
    vi.advanceTimersByTime(2000)
    s.show('已保存')
    vi.advanceTimersByTime(1500)
    expect(s.msg.value).toBe('已保存')
    vi.advanceTimersByTime(500)
    expect(s.msg.value).toBe('')
  })

  it('clear 会立即清掉文案和计时器', () => {
    const s = useSavedFlash()
    s.show('保存失败：x', 3000)
    s.clear()
    expect(s.msg.value).toBe('')
    s.show('已保存')
    vi.advanceTimersByTime(2000)
    expect(s.msg.value).toBe('')
  })
})

describe('设置页保存交互规则', () => {
  it('AI 简单文本：失焦/回车自动保存 + 全局 toast 反馈，无独立保存按钮', () => {
    expect(VIEW).toContain('const { show: showLlmSaved, clear: clearLlmSaved } = useSavedFlash()')
    expect(VIEW).toContain('@keyup.enter="onEnterSave($event, persistLlm)"')
    expect(VIEW).not.toContain('v-else-if="llmSavedMsg"')
    expect(VIEW).toContain('onEnterSave(e: KeyboardEvent')
    expect(VIEW).toContain('e.isComposing')
    // 测试按钮先保存但不抢着闪「已保存」
    expect(VIEW).toContain('async function testLlm() {\n  persistLlm(false)')
    expect(VIEW).toContain('showLlmSaved(\'已保存\')')
    // 配置变化要清掉旧测试结果（toast 由全局浮层展示）
    expect(VIEW).toContain('llmMsg.value = \'\'')
  })

  it('写操作令牌保持显式保存（敏感凭据例外），保存后弹全局 toast', () => {
    expect(VIEW).toContain('@keyup.enter="saveAuthToken"')
    expect(VIEW).toContain('@click="saveAuthToken"')
    expect(VIEW).toContain("function saveAuthToken()")
    expect(VIEW).toContain("showToast('已保存')")
    const start = VIEW.indexOf('function saveAuthToken()')
    const end = VIEW.indexOf('\n}', start)
    expect(VIEW.slice(start, end)).toContain("showToast('已保存')")
  })

  it('WebDAV 凭据先编辑草稿，点保存才落盘；测试用当前草稿', () => {
    expect(VIEW).toContain('v-model="davDraft.url"')
    expect(VIEW).toContain('v-model="davDraft.pass"')
    expect(VIEW).not.toContain('@input="patchDav({ url: dav.url })"')
    expect(VIEW).not.toContain('@input="patchDav({ pass: dav.pass })"')
    expect(VIEW).toContain('const davDraftDirty = computed')
    expect(VIEW).toContain('function saveDavCredentials()')
    expect(VIEW).toContain('@click="saveDavCredentials"')
    expect(VIEW).toContain('有未保存修改')
    expect(VIEW).toContain("showDavSaved('已保存')")
    expect(VIEW).not.toContain('v-else-if="davSavedMsg"')
  })

  it('代理测试前先保存当前地址，避免测到旧配置', () => {
    const testStart = VIEW.indexOf('async function testProxy()')
    const savePos = VIEW.indexOf('await saveProxy()', testStart)
    const fetchPos = VIEW.indexOf('/api/proxy/test', testStart)
    expect(testStart).toBeGreaterThan(-1)
    expect(savePos).toBeGreaterThan(testStart)
    expect(fetchPos).toBeGreaterThan(savePos)
    expect(VIEW).toContain('@keyup.enter="onEnterSave($event, saveProxy)"')
    expect(VIEW).toContain("showProxySaved(url ? '已保存' : '已关闭代理')")
    expect(VIEW).not.toContain('v-else-if="proxySavedMsg"')
  })

  it('更新源/备用源失焦或回车保存并弹全局 toast 反馈', () => {
    expect(VIEW).toContain('@keyup.enter="onEnterSave($event, saveUpdateSource)"')
    expect(VIEW).toContain("showUpdateSourceSaved('已保存')")
    expect(VIEW).not.toContain('updateSourceSavedMsg')
  })

  it('JS 运行时与噪音词不再用独立保存按钮；磁贴改为选完即存', () => {
    expect(VIEW).toContain('@change="saveAdvanced()"')
    expect(VIEW).toContain('@keyup.enter="onEnterSave($event, saveAdvanced)"')
    expect(VIEW).not.toContain('@click="saveAdvanced"')
    expect(VIEW).toContain('@blur="saveNoise"')
    expect(VIEW).toContain("noiseMode = v as 'filter' | 'rank'; saveNoise()")
    expect(VIEW).not.toContain('@click="saveNoise"')
    expect(VIEW).toContain('advSaveChain')
    expect(VIEW).toContain('noiseSaveChain')
    expect(VIEW).toContain("showToast('已保存')")
    expect(VIEW).not.toContain('{{ noiseMsg }}')
    expect(VIEW).not.toContain('{{ advMsg }}')
  })

  it('弹幕屏蔽词去掉保存按钮；弹幕来源保留批量保存并提示未保存修改', () => {
    expect(VIEW).toContain('@keyup.ctrl.enter="onEnterSave($event, saveDmBlock)"')
    expect(VIEW).not.toContain('@click="saveDmBlock"')
    expect(VIEW).toContain('保存来源设置')
    expect(VIEW).toContain('danmakuDirty')
    expect(VIEW).toContain('有未保存修改')
    expect(VIEW).toContain("showToast('已保存')")
    expect(VIEW).not.toContain('{{ dmBlockMsg }}')
    expect(VIEW).not.toContain('{{ danmakuMsg }}')
  })

  it('全局 toast 挂在 App 根部，设置页保存反馈走底部居中浮层', () => {
    const app = readFileSync(join(__dirname, '..', 'src', 'App.vue'), 'utf8')
    const host = readFileSync(
      join(__dirname, '..', 'src', 'components', 'common', 'ToastHost.vue'),
      'utf8',
    )
    expect(app).toContain("import ToastHost from '@/components/common/ToastHost.vue'")
    expect(app).toContain('<ToastHost />')
    expect(host).toContain('position: fixed')
    expect(host).toContain('left: 0')
    expect(host).toContain('right: 0')
    expect(host).toContain('justify-content: center')
    expect(host).toContain('data-meow-toast')
  })

  it('网盘登录的条件模板只包住登录块，不能把 TV 的搜索行为/噪音过滤一起隐藏', () => {
    const panOpen = VIEW.indexOf('<template v-if="panLoginSupported">')
    expect(panOpen).toBeGreaterThan(-1)
    const panClose = VIEW.indexOf('</template>', panOpen)
    const searchStart = VIEW.indexOf('搜索相关', panOpen)
    expect(panClose).toBeGreaterThan(panOpen)
    expect(searchStart).toBeGreaterThan(panClose)
    expect(VIEW).toContain('title="高级搜索设置"')
  })

  it('GitHub 访问令牌失焦/回车保存，统一走已保存 toast', () => {
    expect(GIT_ACCEL).toContain('@keyup.enter="saveToken()"')
    expect(GIT_ACCEL).toContain("showToast('已保存')")
    expect(GIT_ACCEL).not.toContain('令牌已保存')
  })
})