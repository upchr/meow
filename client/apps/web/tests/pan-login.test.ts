import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 网盘扫码登录（PC/Web）的三个硬契约。
 *
 * 这套功能最容易被"下一轮重构"悄悄改坏，而 typecheck / 普通单测都发现不了：
 *  1. 路由必须写成显式 equals，且排在 `/api/{site}/{action}` 分派之前，
 *     否则 `/api/pan/qrcode` 会被当成 site=pan 去加载类；
 *  2. play 分支必须调 `ensureInjected()`，否则扫码成功但 jar 仍"未登录"；
 *  3. 播放页必须在 r.msg 里认出「未登录」并弹层，否则用户只会看到错误页。
 */
const SRC = join(__dirname, '..', 'src')
const REPO = join(SRC, '..', '..', '..', '..')
const API = join(REPO, 'server', 'host', 'src', 'shared', 'ApiServer.java')
const PLAY = join(SRC, 'views', 'PlayView.vue')
const SETTINGS = join(SRC, 'views', 'SettingsView.vue')
const DIALOG = join(SRC, 'components', 'common', 'PanLoginDialog.vue')

function read(p: string): string {
  return readFileSync(p, 'utf8')
}

describe('网盘扫码登录：后端路由与注入', () => {
  it('四条 /api/pan/* 路由在显式表里，且排在 webdav 之前（站点分派更后）', () => {
    const src = read(API)
    const idx = (s: string) => src.indexOf(s)
    const qr = idx('"/api/pan/qrcode".equals(path)')
    const poll = idx('"/api/pan/qrcode/poll".equals(path)')
    const cookie = idx('"/api/pan/cookie".equals(path)')
    const status = idx('"/api/pan/status".equals(path)')
    for (const [n, v] of [['qrcode', qr], ['poll', poll], ['cookie', cookie], ['status', status]] as const) {
      expect(v, `缺少显式路由 ${n}`).toBeGreaterThan(-1)
    }
    // webdav 是已知位于站点分派之前的锚点；/api/pan 必须在它之前，
    // 否则会被 /api/{site}/{action} 兜底吃掉（AGENTS §4.3）。
    expect(qr).toBeLessThan(idx('"/api/webdav".equals(path)'))
    expect(cookie).toBeLessThan(idx('"/api/webdav".equals(path)'))
  })

  it('play 分支在调用 playerContent 之前注入 cookie', () => {
    const src = read(API)
    const play = src.indexOf('case "play": {')
    const inject = src.indexOf('routes.PanRoutes.ensureInjected();', play)
    const call = src.indexOf('"playerContent"', play)
    expect(play).toBeGreaterThan(-1)
    expect(inject, 'play 分支缺少 ensureInjected').toBeGreaterThan(play)
    expect(inject).toBeLessThan(call)
  })
})

describe('网盘扫码登录：前端弹层与播放页联动', () => {
  it('播放页识别「未登录」并打开弹层，成功后重试当前线路', () => {
    const src = read(PLAY)
    expect(src).toContain('maybeOpenPanLogin(r.msg')
    expect(src).toContain('PanLoginDialog')
    expect(src).toContain("if (!/未登录/.test(msg)) return")
    // TV 壳有 jar 原生弹窗，不能再弹 Web 弹层（双弹）
    expect(src).toContain('if (isTvShell()) return')
    expect(src).toContain('void load()')
  })

  it('弹层自己取二维码并轮询，不把二维码逻辑散在页面里', () => {
    const src = read(DIALOG)
    expect(src).toContain('createPanQr')
    expect(src).toContain('createPanQr(site, currentShell())')
    expect(src).toContain('pollPanQr')
    // 轮询间隔必须 < 服务端 5 分钟有效期，且不能每帧都打
    expect(src).toMatch(/setInterval\(async \(\) => \{[\s\S]*?\}, 1500\)/)
  })

  it('设置页入口全端显示（TV 也从设置管理全局账号），并挂载同一个弹层', () => {
    const src = read(SETTINGS)
    expect(src).toContain('panLoginSupported')
    expect(src).toContain('const panLoginSupported = true')
    expect(src).toContain('PanLoginDialog')
    // 入口文案是盘无关的「登录网盘」：弹层里再按盘切扫码/Cookie/Token/账号密码
    expect(src).toContain('登录网盘')
    expect(src).toContain('fetchPanStatus')
  })
})

/*
 * 多网盘弹层的渲染契约（真挂载，不是读源码字符串）。
 *
 * 为什么必须挂载：这一层最容易出的错是"列表渲染了但切盘没接上"，
 * 或者"某种 kind 落到空白面板"。只 grep 源码发现不了。
 */
// vi.mock 的工厂会被提升到文件顶部，引用普通 const 会踩 TDZ，必须用 vi.hoisted
const STATUS = vi.hoisted(() => ({
  ok: true,
  sites: [
    { id: 'quark', name: '夸克网盘', kind: 'qr', hint: '扫码或粘贴 Cookie', loggedIn: true },
    { id: 'baidu', name: '百度网盘', kind: 'cookie', hint: '粘贴 BDUSS', loggedIn: false },
    { id: 'cloud123', name: '123 云盘', kind: 'password', hint: '手机号 + 密码', loggedIn: false },
    { id: 'cloud189', name: '天翼云盘', kind: 'unsupported', hint: '要图形验证码', loggedIn: false },
  ],
}))

/*
 * 不打桩 '@/api/pan' 这个模块：组件里是按别名声明的，模块 mock 与别名解析
 * 对不上时会静默失效（列表一片空白，看起来像组件写错）。直接桩 fetch 更贴近
 * 真实调用链——api/pan.ts 本来就是薄薄一层 fetch。
 */
function stubPanApi(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    const json = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })
    if (url.includes('/api/pan/status')) return json(STATUS)
    if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: 'pending' })
    if (url.includes('/api/pan/qrcode'))
      return json({ ok: true, site: 'quark', token: 'tk', qr: 'https://x', tip: '用夸克扫' })
    if (url.includes('/api/pan/paste/start'))
      return json({
        ok: true,
        token: 'ptk',
        url: 'http://192.168.1.10:45678/p/ptk',
        site: 'baidu',
        expiresIn: 240,
      })
    if (url.includes('/api/pan/paste/status')) return json({ ok: true, state: 'pending' })
    return json({ ok: true })
  }) as unknown as typeof fetch
}

describe('网盘登录弹层：多网盘渲染与切换', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  /*
   * 弹层内部是 Teleport to body（避免被顶栏盖住），所以断言必须读 document.body，
   * 不能读 wrapper.text()——那里永远只有注释节点，看起来像"渲染失败"。
   */
  async function openAt(site?: string) {
    stubPanApi()
    const w = mount(Dialog, { props: { open: true, site } })
    // 等一轮 fetchPanStatus 落定（列表来自 /api/pan/status）
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    return w
  }

  it('列出后端给的全部网盘，并标出已登录', async () => {
    const w = await openAt('baidu')
    const text = document.body.textContent || ''
    for (const s of STATUS.sites) expect(text).toContain(s.name)
    expect(text).toContain('已登录') // 夸克那条
    w.unmount()
  })

  it('按调用方指定的网盘打开（播放页从报错里认出来的那个）', async () => {
    const w = await openAt('cloud123')
    // 123 是账号密码型：应该有手机号和密码输入框
    expect(document.querySelector('input[type="tel"]')).not.toBeNull()
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
    w.unmount()
  })

  it('不支持的类型给出可读说明，不留空白面板', async () => {
    const w = await openAt('cloud189')
    expect(document.body.textContent || '').toContain('本端登录做不了')
    w.unmount()
  })

  it('Cookie/Token 型是粘贴框，夸克额外提供扫码与手动粘贴互切', async () => {
    const cookieW = await openAt('baidu')
    expect(document.querySelector('textarea')).not.toBeNull()
    // Cookie/Token 方式同时给出手机扫码粘贴页入口
    expect(document.body.textContent || '').toContain('手机扫码粘贴')
    expect(document.body.textContent || '').toContain('http://192.168.1.10:45678/p/ptk')
    cookieW.unmount()

    const qrW = await openAt('quark')
    const before = document.body.textContent || ''
    expect(before).toContain('手动粘贴 Cookie')
    expect(document.querySelector('textarea')).toBeNull()
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('手动粘贴 Cookie'),
    ) as HTMLButtonElement
    btn.click()
    await new Promise((r) => setTimeout(r, 10))
    await qrW.vm.$nextTick()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(document.body.textContent || '').toContain('手机扫码粘贴')
    qrW.unmount()
  })

  it('已登录网盘显示退出登录，二次确认后调用 DELETE 并刷新状态', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) return json(STATUS)
      if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: 'pending' })
      if (url.includes('/api/pan/qrcode')) {
        return json({ ok: true, site: 'quark', token: 'tk', qr: 'https://x', tip: '用夸克扫' })
      }
      if (url.includes('/api/pan/cookie')) return json({ ok: true })
      return json({ ok: true })
    }) as unknown as typeof fetch
    const w = mount(Dialog, { props: { open: true, site: 'quark' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const findBtn = () =>
      Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent || '').includes('退出登录') || (b.textContent || '').includes('再点一次确认退出'),
      ) as HTMLButtonElement | undefined
    const btn = findBtn()
    expect(btn?.textContent || '').toContain('退出登录')
    btn!.click()
    await w.vm.$nextTick()
    expect(findBtn()?.textContent || '').toContain('再点一次确认退出')
    findBtn()!.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(calls.some((c) => c.startsWith('DELETE ') && c.includes('/api/pan/cookie'))).toBe(true)
    w.unmount()
  })
})

/*
 * 多登录方式与新扫码状态的渲染契约：methods 优先于旧 kind；百度二维码是
 * data:image 图片而不是文本；后端报 scanned 时提示用户去手机确认。
 */
const STATUS_MULTI = vi.hoisted(() => ({
  ok: true,
  sites: [
    { id: 'baidu', name: '百度网盘', kind: 'qr', methods: ['qr', 'cookie'], hint: '扫码或 Cookie', loggedIn: false },
    { id: 'cloud123', name: '123 云盘', kind: 'qr', methods: ['qr', 'password', 'token'], hint: '扫码 / 密码 / Token', loggedIn: false },
  ],
}))

function stubFetchMulti(pollState = 'pending'): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    const json = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })
    if (url.includes('/api/pan/status')) return json(STATUS_MULTI)
    if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: pollState })
    if (url.includes('/api/pan/qrcode')) {
      return json({
        ok: true,
        site: url.includes('baidu') ? 'baidu' : 'cloud123',
        token: 'tk2',
        qr: 'data:image/png;base64,iVBORw0KGgo=',
        qrType: 'image',
        tip: '用手机扫',
      })
    }
    return json({ ok: true })
  }) as unknown as typeof fetch
}

describe('网盘登录弹层：多方式切换与扫码状态', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  async function openWith(site: string, pollState = 'pending') {
    stubFetchMulti(pollState)
    const w = mount(Dialog, { props: { open: true, site } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    return w
  }

  it('123 按 methods 显示三个方式并能切到手机号密码', async () => {
    const w = await openWith('cloud123')
    const tabs = Array.from(document.querySelectorAll('button')).map((b) => b.textContent || '')
    expect(tabs.some((t) => t.includes('扫码登录'))).toBe(true)
    expect(tabs.some((t) => t.includes('手机号 + 密码'))).toBe(true)
    expect(tabs.some((t) => t.includes('粘贴 Token / JSON'))).toBe(true)
    expect(document.querySelector('img[alt="登录二维码"]')).not.toBeNull()
    const pwd = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('手机号 + 密码'),
    ) as HTMLButtonElement
    pwd.click()
    await w.vm.$nextTick()
    expect(document.querySelector('input[type="tel"]')).not.toBeNull()
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
    w.unmount()
  })

  it('百度二维码用 img 渲染 data URL，scanned 时提示手机确认', async () => {
    const w = await openWith('baidu', 'scanned')
    const img = document.querySelector('img[alt="登录二维码"]') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('data:image/png;base64,')
    await new Promise((r) => setTimeout(r, 1600))
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('已扫码，请在手机上确认登录')
    w.unmount()
  })
})

describe('网盘登录弹层：真正的 Token 刷新按钮', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  it('仅 canRefresh 的网盘显示刷新令牌，点击调用 /api/pan/refresh 并回显结果', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) {
        return json({
          ok: true,
          sites: [
            {
              id: 'quark',
              name: '夸克网盘',
              kind: 'qr',
              methods: ['qr', 'cookie'],
              hint: '扫码',
              loggedIn: true,
              hasRefreshToken: false,
              canRefresh: false,
            },
            {
              id: 'xunlei',
              name: '迅雷网盘',
              kind: 'token',
              methods: ['token'],
              hint: 'Token',
              loggedIn: true,
              hasRefreshToken: true,
              canRefresh: true,
            },
          ],
        })
      }
      if (url.includes('/api/pan/refresh')) return json({ ok: true, refreshed: true, msg: 'Token 已刷新' })
      return json({ ok: true })
    }) as unknown as typeof fetch

    // 夸克是 Cookie 登录，不能出现刷新令牌按钮
    const q = mount(Dialog, { props: { open: true, site: 'quark' } })
    await new Promise((r) => setTimeout(r, 20))
    await q.vm.$nextTick()
    expect(document.body.textContent || '').not.toContain('刷新令牌')
    q.unmount()

    const w = mount(Dialog, { props: { open: true, site: 'xunlei' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('刷新令牌'),
    ) as HTMLButtonElement | undefined
    expect(btn).toBeTruthy()
    btn!.click()
    await new Promise((r) => setTimeout(r, 30))
    await w.vm.$nextTick()
    expect(calls.some((c) => c.startsWith('POST ') && c.includes('/api/pan/refresh'))).toBe(true)
    expect(document.body.textContent || '').toContain('Token 已刷新')
    w.unmount()
  })

  it('登录态被标记失效时显示「已失效」并提示重新登录', async () => {
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) {
        return json({
          ok: true,
          sites: [
            {
              id: 'baidu',
              name: '百度网盘',
              kind: 'qr',
              methods: ['qr', 'cookie'],
              hint: '扫码',
              loggedIn: true,
              hasRefreshToken: false,
              canRefresh: false,
              invalid: true,
              invalidReason: 'Cookie 已失效',
            },
          ],
        })
      }
      return json({ ok: true })
    }) as unknown as typeof fetch)

    const w = mount(Dialog, { props: { open: true, site: 'baidu' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const text = document.body.textContent || ''
    expect(text).toContain('已失效')
    expect(text).toContain('登录已失效：Cookie 已失效')
    expect(text).toContain('请重新登录')
    w.unmount()
  })
})
