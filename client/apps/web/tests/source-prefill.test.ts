/**
 * 源导入输入框预填（2026-11-12，2026-12-04 改为"空 + placeholder"）。
 *
 * 需求演变：
 *  - 原做法：默认值显示一个可用示例地址（http://肥猫.net），但不自动导入。
 *  - 2026-12-04：用户切到肥猫仓后重开设置页，看到输入框里是"肥猫"，
 *    分不清是"我没填的示例"还是"当前源"。默认值因此改空，示例只留在
 *    placeholder；有多仓索引缓存时回填**真实索引地址**（见 loadDepotCache）。
 *
 * 另一条约束不变：TV 连接设置弹层不能在用户没改过输入框时被带入内容
 * （否则保存连接等于悄悄导入了示例源）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(__dirname, '..', 'src')
const view = readFileSync(join(SRC, 'views', 'SettingsView.vue'), 'utf8')

describe('源导入输入框', () => {
  it('默认空 + 示例只在 placeholder；输入框标记了"用户改过"', () => {
    expect(view).toContain("const cfgUrl = ref('')")
    expect(view).toContain('（多仓索引也行）')
    // 本机执行旧配置入口已移除，只剩 搜索与源 一个输入框共用 cfgUrl
    expect((view.match(/@input="onCfgUrlInput"/g) || []).length).toBe(1)
  })

  it('重启后从多仓缓存回填真实索引地址（不靠进程内 lastImport）', () => {
    expect(view).toContain(
      'if (!cfgUrlDirty.value && !cfgUrl.value.trim() && depotIndex.value)',
    )
    expect(view).toContain('cfgUrl.value = depotIndex.value')
  })

  /**
   * 「确认导入」优先用 cfgPreview.url，所以地址一改旧面板必须作废。
   * 否则用户改了地址、看着旧面板点确认，导入的还是旧地址（实测路径）。
   */
  it('地址改了立刻作废旧预览，防止"看着 A 的面板导入 B"', () => {
    expect(view).toContain('if (p && cfgUrl.value.trim() !== p.url) cfgPreview.value = null')
  })

  it('连接设置弹层只在用户改过之后才沿用输入框内容', () => {
    expect(view).toContain('connDialog.config = s.config || (cfgUrlDirty.value ? cfgUrl.value : \'\')')
    expect(view).toContain('connDialog.config = cfgUrlDirty.value ? cfgUrl.value : \'\'')
  })

  it('不自动导入：启动路径里没有 importConfig 调用', () => {
    const main = readFileSync(join(SRC, 'main.ts'), 'utf8')
    expect(main).not.toContain('importConfig')
    expect(main).not.toContain('肥猫.net')
  })
})
