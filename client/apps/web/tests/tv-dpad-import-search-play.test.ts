import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * TV 方向键主链路回归：导入源 / 搜索 / 播放。
 *
 * 这三条链路一旦哪里退化成不可聚焦元素（div 点击、缺少 data-tv-* 锚点、
 * 列/弹层规则失效），遥控器用户就会直接卡死。这里同时锁两层：
 *   1. 把 TV 壳真实的 tv-nav.js 加载进 jsdom，用接近实际页面的布局走一遍
 *      方向键与确认键，断言焦点确实能到、按键确实能点；
 *   2. 断言真实 SFC/播放器源码保留对应的可聚焦语义与锚点，避免运行时测试
 *      的合成 DOM 与线上页面脱节。
 */

const TV_NAV_SRC = readFileSync(
  join(__dirname, '..', '..', 'tv', 'app', 'src', 'main', 'assets', 'tv-nav.js'),
  'utf8',
)
const SETTINGS = readFileSync(join(__dirname, '..', 'src', 'views', 'SettingsView.vue'), 'utf8')
const SOURCE_DIALOG = readFileSync(
  join(__dirname, '..', 'src', 'components', 'common', 'SourceConfigDialog.vue'),
  'utf8',
)
const SEARCH = readFileSync(join(__dirname, '..', 'src', 'views', 'SearchView.vue'), 'utf8')
const KEYBOARD = readFileSync(
  join(__dirname, '..', 'src', 'components', 'common', 'TvSearchKeyboard.vue'),
  'utf8',
)
const DETAIL = readFileSync(join(__dirname, '..', 'src', 'views', 'DetailView.vue'), 'utf8')
const VIDEO_PLAYER = readFileSync(
  join(__dirname, '..', 'src', 'components', 'player', 'VideoPlayer.vue'),
  'utf8',
)

type Win = Window & {
  __meowTvNav?: (a: string) => boolean
  __meowTvFocus?: (t: Element | string, pin?: boolean) => boolean
  __meowTvDispose?: () => void
  __meowTvKeyOwner?: boolean
}

function bootTvNav(): Win {
  // eslint-disable-next-line no-new-func
  new Function(TV_NAV_SRC)()
  return window as Win
}

function giveBox(el: Element, left: number, top: number, width = 120, height = 40): void {
  ;(el as HTMLElement).getBoundingClientRect = () =>
    ({
      x: left,
      y: top,
      top,
      left,
      width,
      height,
      right: left + width,
      bottom: top + height,
      toJSON: () => ({}),
    }) as DOMRect
}

function focusId(): string {
  const el = document.querySelector('.meow-tv-focus')
  return el?.id || ''
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

beforeEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>'
  document.querySelectorAll('#meow-tv-focus-style').forEach((e) => e.remove())
})

afterEach(() => {
  try {
    ;(window as Win).__meowTvDispose?.()
  } catch {
    /* ignore */
  }
  delete (window as Win).__meowTvNav
  delete (window as Win).__meowTvFocus
  delete (window as Win).__meowTvDispose
  delete (window as Win).__meowTvKeyOwner
})

describe('TV 方向键回归：导入源', () => {
  it('导航→地址框→读取→确认导入：每步焦点可达，确认键能点', async () => {
    document.body.innerHTML = `
      <div>
        <aside data-tv-settings-nav>
          <button id="nav-conn" data-tv-first>01 连接</button>
          <button id="nav-source">04 搜索与源</button>
        </aside>
        <section data-sec="source">
          <div id="content" style="overflow-y:auto">
            <button id="guide">看《源包》说明</button>
            <input id="cfg-url" data-tv-input-owner />
            <button id="btn-history">源配置历史</button>
            <button id="btn-local">选本地包</button>
            <button id="btn-read">读取</button>
            <button id="btn-undo">可撤回</button>
            <div id="preview" data-cfg-preview style="display:none">
              <button id="mode-replace">切换（替换）</button>
              <button id="mode-merge">并入（追加）</button>
              <button id="confirm-import" data-cfg-confirm>确认导入</button>
              <button id="cancel-import">取消</button>
            </div>
          </div>
        </section>
      </div>`
    // 设置页右栏本身是独立滚动区（lg:overflow-y-auto）；上下键只在同区找，
    // 否则左导航和右栏恰好同高时会被几何算法当成“同一行”。
    const content = document.getElementById('content')!
    giveBox(content, 280, 80, 1100, 600)
    Object.defineProperty(content, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(content, 'clientHeight', { value: 400, configurable: true })
    giveBox(document.getElementById('nav-conn')!, 40, 90, 120, 40)
    giveBox(document.getElementById('nav-source')!, 40, 150, 120, 40)
    giveBox(document.getElementById('guide')!, 300, 130, 160, 40)
    giveBox(document.getElementById('cfg-url')!, 300, 200, 500, 40)
    giveBox(document.getElementById('btn-history')!, 820, 200, 120, 40)
    giveBox(document.getElementById('btn-local')!, 960, 200, 100, 40)
    giveBox(document.getElementById('btn-read')!, 1080, 200, 80, 40)
    giveBox(document.getElementById('btn-undo')!, 1180, 200, 80, 40)

    const w = bootTvNav()
    let reads = 0
    let confirms = 0
    document.getElementById('btn-read')!.addEventListener('click', () => {
      reads++
      const preview = document.getElementById('preview')!
      preview.style.display = 'block'
      giveBox(document.getElementById('mode-replace')!, 300, 300, 120, 36)
      giveBox(document.getElementById('mode-merge')!, 430, 300, 120, 36)
      giveBox(document.getElementById('confirm-import')!, 560, 340, 180, 40)
      giveBox(document.getElementById('cancel-import')!, 760, 340, 100, 40)
      // SettingsView.revealCfgPreview() 的等价动作：预览落地后把焦点钉到确认按钮
      w.__meowTvFocus!(document.getElementById('confirm-import')!, true)
    })
    document.getElementById('confirm-import')!.addEventListener('click', () => confirms++)

    // 模拟从左侧导航「04 搜索与源」进内容区
    w.__meowTvFocus!(document.getElementById('nav-source')!, true)
    w.__meowTvNav!('right')
    expect(focusId(), '从左侧导航右键应落到内容区说明/地址').toBe('guide')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('cfg-url')
    w.__meowTvNav!('right')
    expect(focusId()).toBe('btn-history')
    w.__meowTvNav!('right')
    expect(focusId()).toBe('btn-local')
    w.__meowTvNav!('right')
    expect(focusId(), '读取按钮必须能被方向键聚焦').toBe('btn-read')

    w.__meowTvNav!('enter')
    expect(reads, '确认键应触发读取').toBe(1)
    expect(focusId(), '预览落地后焦点应自动落到「确认导入」').toBe('confirm-import')

    // tv-nav 的确认键有 250ms 防连点；隔开后再按一次
    await wait(300)
    w.__meowTvNav!('enter')
    expect(confirms, '确认导入按钮必须能按确认键触发').toBe(1)
  })

  it('源码锚点：设置页读取/确认导入是真实 button，预览落点有显式聚焦', () => {
    expect(SETTINGS).toMatch(/class="set-btn set-btn--primary"[\s\S]{0,200}@click="doPreviewImport\(\)"/)
    expect(SETTINGS).toContain('data-cfg-confirm')
    expect(SETTINGS).toMatch(/<button[\s\S]{0,80}data-cfg-confirm[\s\S]{0,420}@click="doImportConfig"/)
    expect(SETTINGS).toContain("focusTvSelector('[data-cfg-preview] [data-cfg-confirm]')")

    // 源配置历史弹框：范围内收窄 + 列表项是 button 且首项可落焦
    expect(SOURCE_DIALOG).toContain('data-tv-scope')
    expect(SOURCE_DIALOG).toContain('data-tv-first')
    expect(SOURCE_DIALOG).toMatch(/<button[\s\S]{0,700}@click="emit\('pick', e\.url\)"/)
  })
})

describe('TV 方向键回归：搜索', () => {
  it('搜索框→内置键盘→确认搜索：键盘按键可聚焦、跨列可达、确认键能触发', async () => {
    document.body.innerHTML = `
      <div>
        <form id="search-form">
          <input id="q" data-tv-input-owner />
          <button id="submit" type="button">搜索</button>
          <button id="kb-trigger" data-tv-keyboard-trigger type="button">内置键盘</button>
        </form>
        <div id="kb-host"></div>
      </div>`
    giveBox(document.getElementById('q')!, 100, 60, 500, 44)
    giveBox(document.getElementById('submit')!, 620, 60, 80, 44)
    giveBox(document.getElementById('kb-trigger')!, 720, 60, 120, 44)

    const w = bootTvNav()
    let confirms = 0
    document.getElementById('kb-trigger')!.addEventListener('click', () => {
      // 真实页面里键盘是通过 v-if 打开在 Teleport 弹层里的；打开前 DOM 中
      // 不存在这些按键，避免合成测试把它们提前算进候选集。
      document.getElementById('kb-host')!.innerHTML = `
        <div id="kb-scope" data-tv-scope>
          <div data-tv-col="kb-0">
            <button id="k-a" data-tv-first>A</button>
            <button id="k-d">D</button>
          </div>
          <div data-tv-col="kb-1">
            <button id="k-b">B</button>
            <button id="k-e">E</button>
          </div>
          <div data-tv-col="kb-2">
            <button id="k-c">C</button>
            <button id="k-confirm">搜索</button>
          </div>
        </div>`
      giveBox(document.getElementById('k-a')!, 100, 400, 80, 60)
      giveBox(document.getElementById('k-b')!, 200, 400, 80, 60)
      giveBox(document.getElementById('k-c')!, 300, 400, 80, 60)
      giveBox(document.getElementById('k-d')!, 100, 480, 80, 60)
      giveBox(document.getElementById('k-e')!, 200, 480, 80, 60)
      giveBox(document.getElementById('k-confirm')!, 300, 480, 80, 60)
      document.getElementById('k-b')!.addEventListener('click', () => {
        ;(document.getElementById('q') as HTMLInputElement).value += 'B'
      })
      document.getElementById('k-confirm')!.addEventListener('click', () => confirms++)
      w.__meowTvFocus!(document.getElementById('k-a')!, true)
    })

    // 搜索页输入框 → 搜索 → 内置键盘
    w.__meowTvFocus!(document.getElementById('q')!, true)
    w.__meowTvNav!('right')
    expect(focusId()).toBe('submit')
    w.__meowTvNav!('right')
    expect(focusId()).toBe('kb-trigger')
    w.__meowTvNav!('enter')
    expect(focusId(), '打开内置键盘后焦点应落到键盘首键').toBe('k-a')

    // 键盘内：右移同排到 B，下移到 E，右移到搜索
    w.__meowTvNav!('right')
    expect(focusId()).toBe('k-b')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('k-e')
    w.__meowTvNav!('right')
    expect(focusId(), '键盘「搜索」按钮必须能被方向键聚焦').toBe('k-confirm')
    // 确认键有 250ms 防连点；打开键盘那次确认后要隔开
    await wait(300)
    w.__meowTvNav!('enter')
    expect(confirms, '键盘搜索键必须能触发搜索').toBe(1)
  })

  it('聚合结果：左侧源列表与右侧结果卡跨列可达，结果卡可打开', () => {
    document.body.innerHTML = `
      <div>
        <div>
          <button id="scope-all">全部站点</button>
          <button id="scope-cur">仅当前站点</button>
        </div>
        <div class="results">
          <aside data-tv-col="left">
            <button id="src-all">全部</button>
            <button id="src-1">哔哩哔哩</button>
            <button id="src-2">肥猫</button>
          </aside>
          <div data-tv-col="right">
            <div data-poster-card><button id="card-1" data-poster-card-action>打开 测试一</button></div>
            <div data-poster-card><button id="card-2" data-poster-card-action>打开 测试二</button></div>
          </div>
        </div>
      </div>`
    giveBox(document.getElementById('scope-all')!, 300, 80, 100, 36)
    giveBox(document.getElementById('scope-cur')!, 420, 80, 120, 36)
    giveBox(document.getElementById('src-all')!, 40, 180, 160, 44)
    giveBox(document.getElementById('src-1')!, 40, 232, 160, 44)
    giveBox(document.getElementById('src-2')!, 40, 284, 160, 44)
    giveBox(document.getElementById('card-1')!, 300, 190, 220, 120)
    giveBox(document.getElementById('card-2')!, 300, 330, 220, 120)

    const w = bootTvNav()
    let opened = ''
    document.getElementById('card-1')!.addEventListener('click', () => (opened = 'card-1'))
    document.getElementById('card-2')!.addEventListener('click', () => (opened = 'card-2'))

    w.__meowTvFocus!(document.getElementById('src-2')!, true)
    w.__meowTvNav!('right')
    // 区间距离按「真正重叠即 0」：src-2(y284-328) 与 card-1(y190-310) 纵向重叠，
    // 比间隔 2px 的 card-2 更近，应落到第一张结果卡。
    expect(focusId(), '左栏任意源右键都应落到右栏结果卡（列跨栏）').toBe('card-1')
    w.__meowTvNav!('down')
    expect(focusId(), '右栏结果卡上下仍可顺序到达第二张').toBe('card-2')
    w.__meowTvNav!('up')
    expect(focusId()).toBe('card-1')
    w.__meowTvNav!('enter')
    expect(opened).toBe('card-1')
    w.__meowTvNav!('left')
    expect(
      document.querySelector('.meow-tv-focus')?.closest('[data-tv-col]')?.getAttribute('data-tv-col'),
      '结果卡左键应回到源列表，不能卡死在右栏',
    ).toBe('left')
  })

  it('源码锚点：搜索输入/内置键盘/结果卡保留方向键语义', () => {
    expect(SEARCH).toContain('data-tv-input-owner')
    expect(SEARCH).toContain('data-tv-keyboard-trigger')
    expect(SEARCH).toMatch(/<button[\s\S]{0,300}data-tv-keyboard-trigger[\s\S]{0,300}@click="openTvKeyboard"/)
    expect(SEARCH).toContain('data-tv-col="left"')
    expect(SEARCH).toContain('data-tv-col="right"')
    expect(SEARCH).toMatch(/<button[\s\S]{0,300}data-poster-card-action[\s\S]{0,200}@click\.stop="openHit\(h\)"/)
    expect(SEARCH).toContain('data-tv-scope')

    expect(KEYBOARD).toContain(':data-tv-first="k.id === firstKeyId() ? true : undefined"')
    expect(KEYBOARD).toContain(':data-tv-col="\'kb-sogou-\' + ci"')
    expect(KEYBOARD).toContain('@click="pressKey(k)"')
  })
})

describe('TV 方向键回归：播放', () => {
  it('详情→立即播放→播放器控制栏：确认键起播、下键唤出控制栏、左右能移控制焦点', async () => {
    document.body.innerHTML = `
      <div id="detail">
        <button id="back">返回</button>
        <button id="play" data-tv-first>立即播放</button>
      </div>
      <div id="player" style="display:none">
        <button id="c-play" data-tv-primary data-tv-first>播放/暂停</button>
        <button id="c-next">下一集</button>
      </div>`
    giveBox(document.getElementById('back')!, 40, 80, 80, 40)
    giveBox(document.getElementById('play')!, 300, 400, 180, 48)
    giveBox(document.getElementById('c-play')!, 100, 900, 80, 48)
    giveBox(document.getElementById('c-next')!, 200, 900, 100, 48)

    const w = bootTvNav()
    let started = 0
    let toggles = 0
    let nexts = 0
    let sawArrowDown = false
    document.getElementById('play')!.addEventListener('click', () => {
      started++
      // 真实路由切换会把详情页整个卸载；这里也移除，避免隐藏页里的旧按钮
      // 在 jsdom 里仍因手写几何被当成“可见”的焦点残留。
      document.getElementById('detail')!.remove()
      const player = document.getElementById('player')!
      player.style.display = 'block'
      // 控制栏先隐藏，等着用户按 ↓ 唤出
      ;(document.getElementById('c-play') as HTMLElement).style.display = 'none'
      ;(document.getElementById('c-next') as HTMLElement).style.display = 'none'
      w.__meowTvKeyOwner = true
    })
    document.getElementById('c-play')!.addEventListener('click', () => toggles++)
    document.getElementById('c-next')!.addEventListener('click', () => nexts++)
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown') return
      sawArrowDown = true
      e.preventDefault()
      // VideoPlayer 的 ArrowDown 分支：唤出控制栏并把焦点落到主控按钮
      ;(document.getElementById('c-play') as HTMLElement).style.display = ''
      ;(document.getElementById('c-next') as HTMLElement).style.display = ''
      w.__meowTvFocus!(document.getElementById('c-play')!, true)
    })

    w.__meowTvFocus!(document.getElementById('play')!, true)
    w.__meowTvNav!('enter')
    expect(started, '详情页立即播放必须能被确认键触发').toBe(1)

    // 播放中：没有焦点框时，↓ 必须转发给播放器，控制栏才能被唤出
    w.__meowTvNav!('down')
    expect(sawArrowDown, '播放中按 ↓ 应转发 ArrowDown 给播放器').toBe(true)
    expect(focusId(), '唤出控制栏后焦点应落到主控按钮').toBe('c-play')
    await wait(300)
    w.__meowTvNav!('enter')
    expect(toggles, '主控按钮在焦点上按确认键应能点击').toBe(1)

    // 控制栏里有焦点框：→ 走焦点移动（不派发给播放器 seek）
    w.__meowTvNav!('right')
    expect(focusId(), '控制栏内右键应能移到下一控制按钮').toBe('c-next')

    await wait(300)
    w.__meowTvNav!('enter')
    expect(focusId()).toBe('c-next')
    expect(nexts, '下一集按钮在焦点上按确认键应能点击').toBe(1)
  })

  it('源码锚点：详情主按钮与播放器控制栏保留方向键/确认键入口', () => {
    // 详情页主按钮现在统一走 onPrimaryPlay（小窗态展开/续播/首播分流），但要保证 data-tv-first 落点仍在
    expect(DETAIL).toMatch(/<button[\s\S]{0,220}data-tv-first[\s\S]{0,800}@click="onPrimaryPlay"/)
    expect(DETAIL).toContain('@click="playFirst"')
    expect(DETAIL).toMatch(/function onPrimaryPlay\(\): void \{[\s\S]{0,600}playResume\(\)[\s\S]{0,120}playFirst\(\)/)

    expect(VIDEO_PLAYER).toContain('__meowTvKeyOwner = true')
    expect(VIDEO_PLAYER).toContain("window.addEventListener('keydown', onKey)")
    expect(VIDEO_PLAYER).toContain('data-tv-primary')
    expect(VIDEO_PLAYER).toContain('data-tv-first')
    expect(VIDEO_PLAYER).toContain('data-tv-dm-action')
    expect(VIDEO_PLAYER).toContain('data-tv-cast')
  })
})
