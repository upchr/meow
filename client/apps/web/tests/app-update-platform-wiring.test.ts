import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 平台隔离接线契约：应用更新与插件更新都必须按各自平台过滤/展示，
 * 不允许再出现「macOS 显示 Windows / 取 packages.json」的硬编码分支。
 */
const ROOT = join(__dirname, '..', '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(ROOT, 'client', 'apps', 'web', 'src', ...p), 'utf8')

describe('更新链路按平台接线（Win / macOS）', () => {
  it('更新中心应用行把 darwin 标成 macOS，不落进 TV 分支', () => {
    const src = read('components', 'common', 'UpdateCenter.vue')
    expect(src).toContain("updPlatform.startsWith('darwin') ? 'macOS'")
  })

  it('更新弹框把 darwin 标成 macOS', () => {
    const src = read('components', 'common', 'UpdateDialog.vue')
    expect(src).toContain("platform.value.startsWith('darwin')) return 'macOS'")
  })

  it('设置页插件列表/升级按本机平台过滤，并排除 macOS 应用条目', () => {
    const src = read('views', 'SettingsView.vue')
    expect(src).toContain('!isAppPackageId(e.id)')
    expect(src).toContain('e.platform.includes(updPlatform.value)')
    expect(src).toContain('!remote.platform.includes(updPlatform.value)')
    expect(src).toContain('packageIdFor(updPlatform)')
    expect(src).not.toContain("updPlatform === 'windows-x64' ? 'meow-pc' : 'meow-tv'")
  })

  it('更新中心插件检查按本机平台过滤远端条目', () => {
    const src = read('stores', 'updateCenter.ts')
    expect(src).toContain('const cur = currentPlatform()')
    expect(src).toContain('!remote.platform.includes(cur)')
  })

  it('应用更新源镜像在 macOS 上取按架构清单，不回落主清单', () => {
    const src = read('api', 'appUpdate.ts')
    expect(src).toContain(
      "DEFAULT_MIRROR_SOURCE.replace(/packages\\.json$/, manifestAssetName())",
    )
  })
})