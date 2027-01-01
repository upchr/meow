import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeSourceError } from '../src/utils/sourceError'

const ROOT = join(__dirname, '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('源异常文案规范化', () => {
  it('网络 / 超时 / 源站拒绝', () => {
    expect(
      normalizeSourceError('[POST] http://127.0.0.1:9978/api/x/play → 502 Failed to fetch'),
    ).toBe('网络连接失败，请检查网络或稍后重试')
    expect(normalizeSourceError('源站超时，请稍后重试')).toBe('源站响应超时，请稍后重试')
    expect(normalizeSourceError('无法连接源站，请稍后重试')).toBe('网络连接失败，请检查网络或稍后重试')
    expect(normalizeSourceError('源站返回 403 Forbidden')).toBe('源站拒绝访问（403），可能已失效')
    expect(normalizeSourceError('源站请求失败（HTTP 429）')).toBe('源站访问受限，请稍后重试')
    expect(normalizeSourceError('SSLError: certificate verify failed')).toBe(
      '源站安全连接失败，请稍后重试',
    )
    expect(normalizeSourceError('该源暂不支持搜索')).toBe(
      '该源暂不支持搜索，请浏览分类或换源',
    )
    expect(
      normalizeSourceError("MissingSchema: Invalid URL '/apptov5/v1/search/lists'"),
    ).toBe('该源缺少必要配置，暂不可用')
  })

  it('空数据 / 加密 / 待转换 / 缺依赖 / 缺运行时', () => {
    expect(normalizeSourceError('该源返回空数据')).toBe('该源没有返回内容（可能已失效或无结果）')
    expect(normalizeSourceError('未获取到详情')).toBe('该源没有返回内容（可能已失效或无结果）')
    expect(normalizeSourceError('加密接口，本构建不支持')).toBe('该源使用了加密接口，当前暂不支持')
    expect(normalizeSourceError('加密源包：后台正在 dex→class 转换，稍后点「读取」再试')).toBe(
      '加密源包正在后台转换，请稍后重试',
    )
    expect(normalizeSourceError('ClassNotFoundException: com.github.catvod.spider.X')).toBe(
      '该源缺少依赖，当前端暂不支持',
    )
    expect(normalizeSourceError('源站异常：jar 初始化未完成（Init.loader 为空）')).toBe(
      '该源依赖原生组件，当前设备暂不支持',
    )
    expect(normalizeSourceError('需要 Python 运行时')).toBe(
      '缺少运行时，请到「设置 → 运行时」安装',
    )
  })

  it('iOS 端内运行时未就绪时不要把用户导去下载安装', () => {
    const prev = document.documentElement.dataset.shell
    document.documentElement.dataset.shell = 'ios'
    try {
      expect(normalizeSourceError('需要 Python 运行时')).toBe('端内 Python 运行时尚未就绪，请稍后重试')
      expect(normalizeSourceError('缺少运行时')).toBe('端内 Node 运行时尚未就绪，请稍后重试')
    } finally {
      if (prev === undefined) delete document.documentElement.dataset.shell
      else document.documentElement.dataset.shell = prev
    }
  })

  it('脚本源缺依赖 / 不兼容 / 数据格式 / 内部类名都折叠成短句', () => {
    expect(
      normalizeSourceError('script eval failed: relative import only allowed inside a local source pack: ./drpy-core-lite.min.js'),
    ).toBe('该源脚本不兼容当前版本')
    expect(normalizeSourceError('script did not export __JS_SPIDER__')).toBe(
      '该源脚本不兼容当前版本',
    )
    expect(
      normalizeSourceError('script eval failed: assets not found: assets://js/lib/cat.js（把 cat.js 放进插件 lib/）'),
    ).toBe('该源缺少依赖脚本，当前端暂不支持')
    expect(normalizeSourceError('script eval failed: ReferenceError: foo is not defined')).toBe(
      '该源脚本运行失败，当前端暂不支持',
    )
    expect(
      normalizeSourceError('Expected BEGIN_OBJECT but was STRING at line 1 column 1 path $'),
    ).toBe('源站返回的数据格式异常')
    expect(normalizeSourceError('{}')).toBe('该源没有返回内容（可能已失效或无结果）')
    expect(normalizeSourceError('guard: NoClassDefFoundError: android/graphics/Shader')).toBe(
      '该加密源缺少运行环境组件，当前端暂不支持',
    )
    expect(normalizeSourceError('guard: SSLHandshakeException: handshake_failure')).toBe(
      '源站安全连接失败，请稍后重试',
    )
    expect(normalizeSourceError('guard: VerifyError: Bad type on operand stack')).toBe(
      '该加密源缺少运行环境组件，当前端暂不支持',
    )
    expect(normalizeSourceError('猫源站点未实现 search 接口')).toBe(
      '该源暂不支持搜索，请浏览分类或换源',
    )
    expect(normalizeSourceError('猫源返回 HTTP 444：stream has been aborted')).toBe(
      '网络连接失败，请检查网络或稍后重试',
    )
    expect(normalizeSourceError('猫源返回 HTTP 500：还没有配置夸克 Cookie，请先去配置中心登录夸克')).toBe(
      '该源需要登录或填写 Cookie 后才能使用',
    )
    expect(
      normalizeSourceError('源站异常：com.github.catvod.spider.merge.m.c'),
    ).toBe('该源内部异常，当前端可能不兼容')
  })

  it('登录限制先于空结果判断，技术原文不直接上屏', () => {
    expect(normalizeSourceError('返回：登录账号解锁完整功能')).toBe('该源需要登录后才能使用')
    expect(normalizeSourceError('java.lang.NullPointerException: boom at a.b(C.java:1)')).toBe(
      '源站异常，请稍后重试',
    )
    expect(normalizeSourceError('unknown gizmo exploded', { fallback: '加载失败，请稍后重试' })).toBe(
      '加载失败，请稍后重试',
    )
  })
})

describe('各页异常复用全局 Toast 且不再只靠页面内错误字', () => {
  it('DetailView：空详情跳搜索必弹提示，并区分源返回空', () => {
    const detail = read('src/views/DetailView.vue')
    expect(detail).toContain("from '@/utils/sourceError'")
    expect(detail).toContain('showToast(')
    expect(detail).toContain('该源返回空数据，已为你搜索')
    expect(detail).toContain('该源未返回详情，已为你搜索')
    expect(detail).toContain('showSourceErrorToast(r.msg')
    expect(detail).toContain('该源未提供播放线路，正在查找其他源')
  })

  it('SearchView / PlayView / HomeView / CategoryView 都接入全局 Toast', () => {
    for (const file of [
      'src/views/SearchView.vue',
      'src/views/PlayView.vue',
      'src/views/HomeView.vue',
      'src/views/CategoryView.vue',
    ]) {
      expect(read(file), file).toMatch(/from '@\/stores\/toast'/)
    }
    const search = read('src/views/SearchView.vue')
    expect(search).toContain('该源返回了空数据（可能已失效或无结果）')
    expect(search).toContain('showToast(text')
    expect(search).toContain('所有站点都没有找到相关内容')
    const play = read('src/views/PlayView.vue')
    expect(play).toContain('showToast(withTrace.userMessage')
    expect(play).toContain('const userMessage = normalizeSourceError(f.userMessage')
    const category = read('src/views/CategoryView.vue')
    expect(category).toContain("r.srcEmpty")
    expect(category).toContain('showSourceErrorToast(e')
  })

  it('后端空兜底带 srcEmpty，与正常无结果区分', () => {
    const api = read('../../../server/host/src/shared/ApiServer.java')
    expect(api).toContain('"{\\"list\\":[],\\"srcEmpty\\":true}"')
    expect(api).toContain('"{\\"class\\":[],\\"filters\\":{},\\"srcEmpty\\":true}"')
  })
})
