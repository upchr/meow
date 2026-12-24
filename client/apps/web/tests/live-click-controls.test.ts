import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 直播页「点一下画面控制栏闪一下就消失」门禁。
 *
 * 背景：触摸点击在 pointerup 之后、click 之前，Chrome 会补发合成 mousemove。
 * 根节点 `@mousemove` 如果直接 wake，click 再用当前 showCtrl 判断就会把刚
 * 打开的控制栏收起。这里锁两条：pointerdown 快照可见性；触摸后的合成
 * mousemove 不触发 wake。
 */
const LIVE_VIEW = readFileSync(
  join(__dirname, '..', 'src', 'views', 'LiveView.vue'),
  'utf8',
)

function codeOnly(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('直播页点画面：控制栏不再闪一下就消失', () => {
  const code = codeOnly(LIVE_VIEW)

  it('pointerdown 记录点击前的控制栏可见性', () => {
    expect(code).toContain('pressVisible = showCtrl.value')
    expect(code).toContain('pressAt = Date.now()')
    expect(code).toContain('lastDownPointerType = e.pointerType')
  })

  it('click 后的显隐判断使用 pointerdown 快照', () => {
    expect(code).toMatch(/Date\.now\(\)\s*-\s*pressAt\s*<\s*PRESS_SNAPSHOT_MS/)
    expect(code).toMatch(/if\s*\(wasVisible\)\s*hideCtrl\(\)/)
  })

  it('根节点 mousemove 不直接绑定 wake，并忽略触摸后的合成 mousemove', () => {
    expect(code).toContain('@mousemove="onStageMouseMove"')
    expect(code).not.toContain('@mousemove="wake"')
    expect(code).toContain("lastDownPointerType !== 'mouse'")
  })
})