/**
 * 应用内「帮助与指南」的唯一主题表。
 *
 * 文档正文只在站点 `site/docs/guide/` 维护；这里只存「标题 + 一句话 + 文档路径
 * + 检索关键词」，避免同一份说明在 App 与文档站各写一遍（必然漂移）。
 * `HelpGuideDialog` 与 AI 的 `/指南` 命令共用这份表。
 */
export const GUIDE_BASE = 'https://upchr.github.io/meow'

export interface GuideTopic {
  /** 稳定 id：深链用 `?help=1&topic=playback` 这类参数聚焦 */
  id: string
  title: string
  /** 一句话说明：弹框里展示，也是 `/指南` 的短答 */
  desc: string
  /** 相对文档站的路径（以 / 开头） */
  path: string
  /** `/指南 关键词` 的匹配词（小写，中文直接写） */
  keywords: string[]
}

export const GUIDE_TOPICS: GuideTopic[] = [
  {
    id: 'quick-start',
    title: '快速开始',
    desc: '第一次用：先确认后端已连接，再导入源包；三步内就能开始搜片。',
    path: '/guide/quick-start',
    keywords: ['快速', '开始', '新手', '第一次', '安装', '启动', '怎么用'],
  },
  {
    id: 'source-pack',
    title: '导入源包 / 多仓',
    desc: 'jar / dex 源包的导入、替换源包、多仓索引与切换仓。',
    path: '/guide/source-pack',
    keywords: ['源包', 'jar', 'dex', '多仓', '仓', '导入', '替换', '配置地址'],
  },
  {
    id: 'library',
    title: '本地 / NAS 片库',
    desc: '添加本机、WebDAV、SMB 片库；共享名与根路径怎么填。',
    path: '/guide/library',
    keywords: ['片库', 'webdav', 'smb', 'nas', '目录', '根路径', '共享', '挂载'],
  },
  {
    id: 'playback',
    title: '播放与转码',
    desc: '为什么播不了、什么时候需要转码、没有 ffmpeg 怎么办。',
    path: '/guide/playback',
    keywords: ['播放', '转码', 'ffmpeg', 'mkv', 'dts', '黑屏', '卡', '换线', '线路'],
  },
  {
    id: 'live',
    title: '直播 / 弹幕',
    desc: '直播源配置、频道加载失败、弹幕源与时间偏移。',
    path: '/guide/vod-live',
    keywords: ['直播', '频道', '弹幕', '弹幕源', '偏移', '台'],
  },
  {
    id: 'update-backup',
    title: '更新 / 备份 / 撤回',
    desc: '检查更新、WebDAV 备份，以及导入前的配置快照怎么撤回。',
    path: '/guide/backup',
    keywords: ['更新', '升级', '备份', '恢复', '撤回', '快照', 'webdav'],
  },
  {
    id: 'faq',
    title: '常见问题（FAQ）',
    desc: '安装、源失效、播放、片库等高频问题的汇总。',
    path: '/guide/faq',
    keywords: ['faq', '常见', '问题', '为什么', '失败', '错误', '报错'],
  },
  {
    id: 'pc',
    title: 'Windows / macOS PC',
    desc: 'PC 端安装、本机插件、托盘与在线更新；卡住先看诊断中心。',
    path: '/guide/pc',
    keywords: ['pc', 'windows', 'macos', 'mac', '电脑', '桌面', '托盘', 'dmg', 'exe'],
  },
  {
    id: 'tv',
    title: 'TV / 机顶盒',
    desc: 'Android TV 安装、遥控器操作与手机扫码推送设置。',
    path: '/guide/tv',
    keywords: ['tv', '电视', '盒子', '遥控器', '扫码', 'apk'],
  },
  {
    id: 'ios',
    title: 'iOS 安装与更新',
    desc: 'iPhone / iPad 安装、签名更新与常见问题。',
    path: '/guide/ios',
    keywords: ['ios', 'iphone', 'ipad', 'ipa', '苹果'],
  },
  {
    id: 'fnos',
    title: '飞牛 fnOS fpk',
    desc: '飞牛 NAS 的 fpk 安装、升级与独立使用/配合 TV 的注意事项。',
    path: '/guide/fnos',
    keywords: ['飞牛', 'fnos', 'fpk', 'nas'],
  },
  {
    id: 'plugins',
    title: '本机插件',
    desc: 'PC / TV 本机插件的安装、适配与在线更新。',
    path: '/guide/plugins',
    keywords: ['插件', 'plugin', '本机插件', 'mcp', '运行时'],
  },
  {
    id: 'web-docker',
    title: '纯 Web / Docker',
    desc: '用浏览器访问或 Docker 部署后端，以及自建地址配置。',
    path: '/guide/web-docker',
    keywords: ['web', 'docker', '浏览器', '服务端', '自建', '端口'],
  },
  {
    id: 'network',
    title: '网络与加速',
    desc: '代理、DNS、GitHub 加速与播放网络排查。',
    path: '/guide/network',
    keywords: ['网络', '代理', 'dns', '加速', 'github', '连不上', '超时'],
  },
  {
    id: 'upgrade',
    title: '在线更新与失败处理',
    desc: '应用/插件更新、检查更新失败与版本说明。',
    path: '/guide/upgrade',
    keywords: ['在线更新', '更新失败', '升级', '版本', '检查更新'],
  },
]

/** 按关键词找主题：先精确命中关键词，再退回标题/描述包含。 */
export function findGuideTopic(query: string): GuideTopic | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const byKey = GUIDE_TOPICS.find((t) => t.keywords.some((k) => q.includes(k) || k.includes(q)))
  if (byKey) return byKey
  return (
    GUIDE_TOPICS.find(
      (t) => t.title.toLowerCase().includes(q) || t.desc.toLowerCase().includes(q),
    ) ?? null
  )
}

export function guideTopicById(id: string): GuideTopic | null {
  return GUIDE_TOPICS.find((t) => t.id === id) ?? null
}
