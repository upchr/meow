import { reactive } from 'vue'
import {
  addHistory,
  fetchLyrics,
  fetchOnlineMeta,
  musicStreamUrl,
  onlineResolve,
  saveLyrics,
  speakerControl,
  speakerPlay,
  speakerStatus,
  type MusicTrack,
  type SpeakerDevice,
} from '@/api/music'

export interface PlayableTrack extends MusicTrack {
  /** 在线曲目解析后的播放地址 / 本地曲目直接 streamUrl */
  resolvedUrl?: string
  resolvedExt?: string
  lyricText?: string
  lyricSource?: string
  online?: boolean
}

export type OutputState = 'idle' | 'connecting' | 'playing' | 'paused' | 'stopped' | 'error'

export const musicPlayer = reactive({
  current: null as PlayableTrack | null,
  queue: [] as PlayableTrack[],
  index: -1,
  playing: false,
  loading: false,
  positionMs: 0,
  durationMs: 0,
  volume: 1,
  muted: false,
  repeat: 'off' as 'off' | 'one' | 'all',
  shuffle: false,
  error: '',
  ready: false,
  lyricLoading: false,
  /** null = 本机播放；否则把播放输出路由到所选音响 */
  output: null as SpeakerDevice | null,
  outputState: 'idle' as OutputState,
  playbackRate: 1,
  sleepEndsAt: 0,
  sleepRemainingMs: 0,
})

let audio: HTMLAudioElement | null = null
let loadingToken = 0
let lastHistoryAt = 0
let lastPersist = 0
/**
 * 后台播放状态（对齐 VideoPlayer 的后台保播）：
 * - Android TV/WebView：脱离 DOM 的 Audio 在 Activity 退后台后能继续解码播放，
 *   所以壳的 onPause 广播不能主动 pause 它（否则切后台就断音）。
 * - iOS：WKWebView 切后台时可能先 pause 再发 hidden；此时只要还有保播意图，
 *   就在后台补一次 play，并通知原生 AudioSession.setPlaying(true) 激活会话。
 * - 切回前台：若内核重置过进度，用恢复窗口拉回切后台前的位置再续播。
 */
let bgKeepPlaying = false
let playingBeforeHide = false
let hiddenAt = 0
let posBeforeHide = 0
let restorePos = 0
let restoreUntil = 0
let restoreShouldPlay = false
let lastGoodPos = 0
let lastTickAt = 0
let lastTickPos = 0
let lastAudioPlayingAt = 0
let userPausedAt = 0
/** 用户主动暂停（区别于切后台时系统暂停）：主动暂停进后台不应自动续播 */
let pausedByUser = false
let bgHooksInstalled = false
const bgTimers: number[] = []
let remotePollTimer: ReturnType<typeof setInterval> | null = null
let remotePollBusy = false
let remoteTickAt = 0
let remotePlayStartedAt = 0
let remoteEndNotifiedFor = ''
let remoteObservedPlaying = false
let remoteVolumeTimer: ReturnType<typeof setTimeout> | null = null
/** 小爱语音指令执行期间暂停远端状态轮询，避免后端打断小爱时把 Meow 播放误判为已结束而自动切歌。 */
let voiceHold = false
let fadeTimer: ReturnType<typeof setInterval> | null = null
let pauseFadeTimer: ReturnType<typeof setTimeout> | null = null
let sleepTick: ReturnType<typeof setInterval> | null = null

function stopAudioFade() {
  if (fadeTimer) {
    clearInterval(fadeTimer)
    fadeTimer = null
  }
}

/** 本机音频淡入：从当前音量滑到目标音量，减少起播爆音与突兀感。 */
function fadeAudioTo(target: number, ms = 260) {
  stopAudioFade()
  if (!audio) return
  const from = audio.volume
  const to = Math.max(0, Math.min(1, target))
  const steps = Math.max(1, Math.round(ms / 30))
  let i = 0
  fadeTimer = setInterval(() => {
    i++
    if (!audio) {
      stopAudioFade()
      return
    }
    audio.volume = Math.max(0, Math.min(1, from + ((to - from) * i) / steps))
    if (i >= steps) stopAudioFade()
  }, 30)
}

async function finishSleepTimer() {
  if (sleepTick) {
    clearInterval(sleepTick)
    sleepTick = null
  }
  musicPlayer.sleepEndsAt = 0
  musicPlayer.sleepRemainingMs = 0
  if (musicPlayer.playing) await togglePlay()
}

/** minutes=0 关闭定时；到时后停止/暂停当前播放（本机与音响输出都走同一 togglePlay）。 */
export function setSleepTimer(minutes: number) {
  if (sleepTick) {
    clearInterval(sleepTick)
    sleepTick = null
  }
  if (!minutes || minutes <= 0) {
    musicPlayer.sleepEndsAt = 0
    musicPlayer.sleepRemainingMs = 0
    return
  }
  const ms = Math.max(1, minutes) * 60000
  musicPlayer.sleepEndsAt = Date.now() + ms
  musicPlayer.sleepRemainingMs = ms
  sleepTick = setInterval(() => {
    musicPlayer.sleepRemainingMs = Math.max(0, musicPlayer.sleepEndsAt - Date.now())
    if (musicPlayer.sleepRemainingMs <= 0) void finishSleepTimer()
  }, 1000)
}

export function setPlaybackRate(rate: number) {
  const r = Math.max(0.5, Math.min(2, Number(rate) || 1))
  musicPlayer.playbackRate = r
  if (audio) audio.playbackRate = r
}

export function setVoiceHold(on: boolean) {
  voiceHold = !!on
}

function cancelBgTimers() {
  for (const id of bgTimers.splice(0)) window.clearTimeout(id)
}

/** 告诉 iOS 壳"页面现在是否在播"：只有 true 时进后台才激活 AVAudioSession */
function notifyIosPlaying(on: boolean) {
  const ios = (window as unknown as { meowIos?: { setPlaying?: (v: boolean) => void } }).meowIos
  if (!ios || typeof ios.setPlaying !== 'function') return
  try {
    ios.setPlaying(on)
  } catch {
    /* 老壳没有这个桥：忽略 */
  }
}

/** 音频元素是否"看起来在播"（iOS 后台恢复时 paused 可能滞后于 timeupdate） */
function audioLooksPlaying(): boolean {
  if (!audio) return false
  if (!audio.paused) return true
  return Date.now() - lastTickAt < 800 && audio.currentTime > lastTickPos + 0.03
}

function applyRestoreSeek(el: HTMLAudioElement) {
  if (!restoreUntil) return
  if (Date.now() > restoreUntil) {
    restoreUntil = 0
    restoreShouldPlay = false
    return
  }
  if (restorePos <= 2) return
  // 只在明显被内核重置（差 3 秒以上）时拉回；后台一直播则 currentTime 更大，不倒退
  if (el.currentTime < restorePos - 3) {
    try {
      el.currentTime = restorePos
      musicPlayer.positionMs = Math.round(restorePos * 1000)
    } catch {
      /* metadata 未就绪，下一次重试再补 */
    }
  }
}

/** 回前台恢复窗口内：若内核后置把进度重置并暂停，补一次 seek + play */
function maybeResumeRestore() {
  if (!restoreShouldPlay || !audio || musicPlayer.output) return
  if (!restoreUntil || Date.now() > restoreUntil) {
    restoreUntil = 0
    restoreShouldPlay = false
    return
  }
  if (document.visibilityState === 'hidden') return
  if (userPausedAt && Date.now() - userPausedAt < 2500) return
  applyRestoreSeek(audio)
  if (audio.paused && !audio.ended) {
    if (pauseFadeTimer) {
      clearTimeout(pauseFadeTimer)
      pauseFadeTimer = null
    }
    audio.volume = musicPlayer.volume
    void audio.play().catch(() => {})
  }
}

/** 切后台时记下播放意图与位置（不主动 pause：TV WebView 的后台解码靠这一点） */
function rememberForBackground() {
  if (!audio || musicPlayer.output || !musicPlayer.current) return
  if (audio.ended || pausedByUser) {
    playingBeforeHide = false
    bgKeepPlaying = false
    return
  }
  const recentlyPlaying = audioLooksPlaying() || Date.now() - lastAudioPlayingAt < 3000
  if (!recentlyPlaying) {
    playingBeforeHide = false
    bgKeepPlaying = false
    return
  }
  if (userPausedAt && Date.now() - userPausedAt < 800) {
    playingBeforeHide = false
    bgKeepPlaying = false
    return
  }
  playingBeforeHide = true
  bgKeepPlaying = true
  if (!hiddenAt) {
    hiddenAt = Date.now()
    restorePos = 0
    restoreUntil = 0
    restoreShouldPlay = false
  }
  posBeforeHide = Math.max(audio.currentTime || 0, lastGoodPos)
  lastGoodPos = posBeforeHide
  notifyIosPlaying(true)
  // iOS 可能已经先把媒体 pause 了：立刻按后台保播补播
  if (audio.paused) maybeKeepPlayingInBackground()
}

/**
 * iOS/WKWebView 切后台时会把媒体暂停：只要保播意图还在，
 * 就在后台补一次 play，并在内核重置进度时拉回原位置。
 * （Android TV/浏览器后台仍照常播放，这里的 paused 检查会直接跳过）
 */
function maybeKeepPlayingInBackground() {
  if (!bgKeepPlaying) return
  if (!hiddenAt || Date.now() - hiddenAt > 3000) return
  if (userPausedAt && Date.now() - userPausedAt < 2500) return
  const replay = (delay: number) => {
    const id = window.setTimeout(() => {
      if (!audio || !bgKeepPlaying || audio.ended) return
      if (document.visibilityState !== 'hidden') return
      if (!audio.paused) return
      if (posBeforeHide > 2 && audio.currentTime < posBeforeHide - 3 && audio.readyState >= 1) {
        try {
          audio.currentTime = posBeforeHide
          musicPlayer.positionMs = Math.round(posBeforeHide * 1000)
        } catch {
          /* 等下一次重试 */
        }
      }
      if (pauseFadeTimer) {
        clearTimeout(pauseFadeTimer)
        pauseFadeTimer = null
      }
      audio.volume = musicPlayer.volume
      void audio.play().catch(() => {})
    }, delay)
    bgTimers.push(id)
  }
  replay(0)
  replay(600)
  replay(1400)
}

/** 后台期间的 pause：3 秒内视为系统切后台那一停，补播；更晚视为用户主动暂停 */
function handleBackgroundPause() {
  if (document.visibilityState !== 'hidden') return
  if (bgKeepPlaying && hiddenAt && Date.now() - hiddenAt < 3000) {
    if (audio?.paused) maybeKeepPlayingInBackground()
    return
  }
  bgKeepPlaying = false
  playingBeforeHide = false
  notifyIosPlaying(false)
}

/** 回前台：把隐藏前正在播的续上，并在内核重置进度时拉回切后台位置 */
function resumeAfterVisibility() {
  if (!audio || musicPlayer.output || !musicPlayer.current) return
  const a = audio
  if (!a.src || a.ended) return
  const keepRestore = restoreShouldPlay && restoreUntil > Date.now()
  restorePos = Math.max(restorePos, posBeforeHide, lastGoodPos, a.currentTime || 0)
  restoreUntil = Date.now() + 15000
  if (!playingBeforeHide) {
    // 可能先后收到 visibilitychange 与 iOS 原生 active 两个信号：
    // 第二次不要清掉第一次已经开启的恢复窗口
    if (!keepRestore) restoreShouldPlay = false
    return
  }
  playingBeforeHide = false
  if (userPausedAt && Date.now() - userPausedAt < 2500) {
    restoreShouldPlay = false
    return
  }
  restoreShouldPlay = true
  const retry = (delay: number) => {
    const id = window.setTimeout(() => {
      maybeResumeRestore()
    }, delay)
    bgTimers.push(id)
  }
  retry(250)
  retry(1200)
  retry(2800)
}

function installBgHooks() {
  if (bgHooksInstalled || typeof document === 'undefined') return
  bgHooksInstalled = true
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (!hiddenAt) rememberForBackground()
    } else {
      bgKeepPlaying = false
      hiddenAt = 0
      resumeAfterVisibility()
    }
  })
  // TV 壳 onPause/onResume（mediaExclusive.__meowWebviewPause/Resume 广播）。
  // ★ 这里不能 pause 本机 audio：Android WebView 允许脱离 DOM 的 Audio 在后台
  //   继续播放，主动 pause 会把"切后台继续播"直接掐掉（实测 .78 可行）。
  window.addEventListener('meow:webview-hidden', () => {
    if (!hiddenAt) rememberForBackground()
  })
  window.addEventListener('meow:webview-shown', () => {
    bgKeepPlaying = false
    hiddenAt = 0
    resumeAfterVisibility()
  })
  // iOS 壳 scenePhase == .active 补发的信号（比 visibilitychange 可靠）
  window.addEventListener('meow:ios-active', () => {
    if (document.visibilityState === 'hidden') return
    bgKeepPlaying = false
    hiddenAt = 0
    resumeAfterVisibility()
  })
}

function ensureAudio(): HTMLAudioElement | null {
  if (typeof window === 'undefined') return null
  if (audio) return audio
  audio = new Audio()
  audio.preload = 'metadata'
  audio.volume = musicPlayer.volume
  audio.addEventListener('play', () => {
    if (musicPlayer.output) return
    // 用户刚按暂停的 2.5s 内被系统/异步拉起的 play 一律压回去
    if (userPausedAt && Date.now() - userPausedAt < 2500) {
      try {
        audio?.pause()
      } catch {
        /* 忽略 */
      }
      return
    }
    lastAudioPlayingAt = Date.now()
    lastTickAt = Date.now()
    lastTickPos = audio?.currentTime || 0
    pausedByUser = false
    musicPlayer.playing = true
    musicPlayer.error = ''
    notifyIosPlaying(true)
    if (document.visibilityState !== 'hidden') {
      bgKeepPlaying = false
      playingBeforeHide = false
    }
  })
  audio.addEventListener('pause', () => {
    if (musicPlayer.output) return
    musicPlayer.playing = false
    if (audio && audio.currentTime > 0) lastGoodPos = audio.currentTime
    if (audio?.ended) {
      restoreShouldPlay = false
      notifyIosPlaying(false)
      return
    }
    const userInitiated = pausedByUser || !!(userPausedAt && Date.now() - userPausedAt < 2500)
    if (userInitiated) {
      bgKeepPlaying = false
      playingBeforeHide = false
      notifyIosPlaying(false)
      return
    }
    if (document.visibilityState === 'hidden') {
      // 系统可能先派 pause 再派 visibilitychange（或反过来）：先补记后台保播意图再判断
      if (!hiddenAt) rememberForBackground()
      handleBackgroundPause()
      return
    }
    /*
     * iOS 切后台可能先派 pause 再派 visibilitychange：稍等一拍看是否已 hidden。
     * 若仍在前台（换源/内核重载/手动停止），再通知原生停播；
     * 否则会误清 iOS 后台音频会话的播放心愿。
     */
    const id = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') {
        if (!hiddenAt) rememberForBackground()
        handleBackgroundPause()
        return
      }
      if (audio?.paused) notifyIosPlaying(false)
    }, 120)
    bgTimers.push(id)
  })
  audio.addEventListener('timeupdate', () => {
    if (musicPlayer.output) return
    if (audio && !audio.paused) {
      lastAudioPlayingAt = Date.now()
      lastTickAt = Date.now()
      lastTickPos = audio.currentTime
      if (audio.currentTime > 0) lastGoodPos = audio.currentTime
      applyRestoreSeek(audio)
    }
    if (restoreShouldPlay && document.visibilityState !== 'hidden') maybeResumeRestore()
    musicPlayer.positionMs = Math.round((audio?.currentTime || 0) * 1000)
    maybePersist()
    const cur = musicPlayer.current
    if (cur && Date.now() - lastHistoryAt > 10000) {
      lastHistoryAt = Date.now()
      if (!cur.online) void addHistory(cur.id, musicPlayer.positionMs).catch(() => {})
    }
  })
  audio.addEventListener('durationchange', () => {
    if (musicPlayer.output) return
    const d = audio?.duration
    musicPlayer.durationMs = Number.isFinite(d) && d && d > 0 ? Math.round(d * 1000) : 0
  })
  // 内核异步重建元数据后可能把进度重置：恢复窗口内补 seek + play
  audio.addEventListener('loadedmetadata', () => {
    if (musicPlayer.output) return
    if (restoreShouldPlay) maybeResumeRestore()
  })
  audio.addEventListener('canplay', () => {
    if (musicPlayer.output) return
    if (restoreShouldPlay) maybeResumeRestore()
  })
  audio.addEventListener('ended', () => {
    if (musicPlayer.output) return
    restoreShouldPlay = false
    if (musicPlayer.repeat === 'one') {
      if (audio) {
        audio.currentTime = 0
        void audio.play().catch(() => {})
      }
      return
    }
    void nextTrack(true)
  })
  audio.addEventListener('error', () => {
    if (musicPlayer.output) return
    musicPlayer.playing = false
    musicPlayer.loading = false
    restoreShouldPlay = false
    notifyIosPlaying(false)
    musicPlayer.error = '音频播放失败：格式不支持、文件丢失或链接已过期'
  })
  installBgHooks()
  musicPlayer.ready = true
  return audio
}

function persist() {
  try {
    if (typeof localStorage === 'undefined') return
    const cur = musicPlayer.current
    localStorage.setItem(
      'meow.music.session',
      JSON.stringify({
        current: cur,
        queue: musicPlayer.queue.slice(0, 200),
        index: musicPlayer.index,
        positionMs: musicPlayer.positionMs,
        volume: musicPlayer.volume,
        repeat: musicPlayer.repeat,
        shuffle: musicPlayer.shuffle,
        playbackRate: musicPlayer.playbackRate,
        output: musicPlayer.output,
      }),
    )
  } catch {
    /* 忽略配额/隐私模式 */
  }
}

function maybePersist() {
  const now = Date.now()
  if (now - lastPersist < 3000) return
  lastPersist = now
  persist()
}

export function restoreMusicSession() {
  if (musicPlayer.current) return
  try {
    if (typeof localStorage === 'undefined') return
    const raw = localStorage.getItem('meow.music.session')
    if (!raw) return
    const s = JSON.parse(raw) as {
      current?: PlayableTrack | null
      queue?: PlayableTrack[]
      index?: number
      positionMs?: number
      volume?: number
      repeat?: 'off' | 'one' | 'all'
      shuffle?: boolean
      playbackRate?: number
      output?: SpeakerDevice | null
    }
    if (!s || !s.current) return
    musicPlayer.queue = Array.isArray(s.queue) ? s.queue.slice(0, 200) : [s.current]
    musicPlayer.index = typeof s.index === 'number' ? s.index : Math.max(0, musicPlayer.queue.findIndex((t) => t.id === s.current?.id))
    if (musicPlayer.index < 0) musicPlayer.index = 0
    musicPlayer.current = s.current
    musicPlayer.positionMs = Math.max(0, s.positionMs || 0)
    musicPlayer.durationMs = s.current.durationMs || 0
    musicPlayer.volume = typeof s.volume === 'number' ? Math.min(1, Math.max(0, s.volume)) : 1
    musicPlayer.repeat = s.repeat === 'one' || s.repeat === 'all' ? s.repeat : 'off'
    musicPlayer.shuffle = !!s.shuffle
    musicPlayer.playbackRate = typeof s.playbackRate === 'number' ? Math.max(0.5, Math.min(2, s.playbackRate)) : 1
    // 输出设备也恢复；恢复后保持暂停，首次点播放会继续推到该音响（设备离线时可在正在播放里切回本机）。
    if (s.output && typeof s.output === 'object' && s.output.id) {
      musicPlayer.output = s.output
      musicPlayer.outputState = 'idle'
    } else {
      musicPlayer.output = null
      musicPlayer.outputState = 'idle'
    }
    // 恢复会话保持暂停、不自动抢播；首次点击播放时再加载地址
  } catch {
    /* 损坏会话忽略 */
  }
}

async function resolvePlayable(track: PlayableTrack): Promise<PlayableTrack> {
  if (track.streamUrl) {
    return { ...track, resolvedUrl: musicStreamUrl(track), online: false }
  }
  if (track.previewUrl) {
    return { ...track, resolvedUrl: track.previewUrl, online: true }
  }
  if (track.platform && track.remoteId) {
    const r = await onlineResolve(track)
    if (!r.ok || !r.url) throw new Error(r.msg || '在线播放地址解析失败')
    return {
      ...track,
      coverUrl: track.coverUrl || r.coverUrl || '',
      resolvedUrl: r.url,
      online: true,
      lyricText: r.lyric || track.lyricText || '',
      lyricSource: r.lyric ? 'online' : track.lyricSource,
      resolvedExt: r.format || 'mp3',
      streamFormat: r.format || track.streamFormat || '',
    }
  }
  throw new Error('该曲目没有可播放地址')
}

async function loadLyricsFor(track: PlayableTrack): Promise<void> {
  if (track.lyricText && (!track.online || track.coverUrl)) {
    musicPlayer.current = { ...track, lyricText: track.lyricText, lyricSource: track.lyricSource || 'online' }
    return
  }
  if (track.online && track.platform && track.remoteId) {
    const token = loadingToken
    musicPlayer.lyricLoading = true
    if (musicPlayer.current?.id === track.id && !track.lyricText) {
      musicPlayer.current = { ...musicPlayer.current, lyricText: '', lyricSource: 'none' }
    }
    try {
      const m = await fetchOnlineMeta(track)
      if (loadingToken === token && musicPlayer.current?.id === track.id) {
        const next = { ...musicPlayer.current }
        if (m.lyric && !next.lyricText) {
          next.lyricText = m.lyric
          next.lyricSource = 'online'
        }
        if (m.coverUrl && !next.coverUrl) next.coverUrl = m.coverUrl
        musicPlayer.current = next
      }
    } catch {
      /* 封面/歌词补全失败不影响播放 */
    } finally {
      if (loadingToken === token) musicPlayer.lyricLoading = false
    }
    return
  }
  if (track.online && !track.id.startsWith('tr-')) {
    musicPlayer.current = { ...track, lyricText: '', lyricSource: 'none' }
    return
  }
  try {
    const r = await fetchLyrics(track.id)
    const text = r.text || ''
    if (musicPlayer.current?.id === track.id) {
      musicPlayer.current = { ...musicPlayer.current, lyricText: text, lyricSource: r.source }
    }
    if (text) void saveLyrics(track.id, text).catch(() => {})
  } catch {
    if (musicPlayer.current?.id === track.id) {
      musicPlayer.current = { ...musicPlayer.current, lyricText: '', lyricSource: 'none' }
    }
  }
}

// ------------------------------------------------------------ 音响输出（DLNA / 小爱）

function speakerTrackPayload(track: PlayableTrack): MusicTrack {
  return {
    ...track,
    artist: (track.artists || []).join(' / '),
    online: !!track.online,
    resolvedUrl: track.resolvedUrl || '',
    resolvedExt: track.resolvedExt || track.ext || '',
  } as MusicTrack
}

function stopLocalAudio() {
  const a = audio
  if (!a) return
  bgKeepPlaying = false
  playingBeforeHide = false
  hiddenAt = 0
  restoreUntil = 0
  restoreShouldPlay = false
  pausedByUser = true
  cancelBgTimers()
  notifyIosPlaying(false)
  try {
    a.pause()
    a.removeAttribute('src')
    a.load()
  } catch {
    /* ignore */
  }
}

function startRemotePoll() {
  if (remotePollTimer || typeof window === 'undefined') return
  remotePollTimer = window.setInterval(() => {
    void pollRemote()
  }, 1500)
}

function stopRemotePoll() {
  if (remotePollTimer) {
    clearInterval(remotePollTimer)
    remotePollTimer = null
  }
  remotePollBusy = false
}

async function pollRemote() {
  if (remotePollBusy) return
  if (voiceHold) return
  const out = musicPlayer.output
  if (!out) {
    stopRemotePoll()
    return
  }
  remotePollBusy = true
  try {
    const r = await speakerStatus(out)
    if (!musicPlayer.output || musicPlayer.output.id !== out.id) return
    if (!r.ok) return
    const now = Date.now()
    const prev = remoteTickAt || now
    // 音量以音响为准（用户用遥控器/语音/本机旋钮改过时同步回 UI）；正在拖动音量条时不覆盖。
    if (typeof r.volume === 'number' && !remoteVolumeTimer) {
      const v = Math.max(0, Math.min(1, r.volume / 100))
      if (Math.abs(v - musicPlayer.volume) > 0.01) musicPlayer.volume = v
    }
    const prevPositionMs = musicPlayer.positionMs
    const hasDevicePos =
      typeof r.position === 'number' && r.position >= 0 && typeof r.duration === 'number' && r.duration > 0
    if (hasDevicePos) {
      musicPlayer.positionMs = Math.round((r.position as number) * 1000)
      musicPlayer.durationMs = Math.round((r.duration as number) * 1000)
    } else if (musicPlayer.playing && r.state !== 'paused' && r.state !== 'stopped') {
      musicPlayer.positionMs += Math.max(0, now - prev)
    }
    remoteTickAt = now

    const startedFor = now - remotePlayStartedAt
    const trackDur = Math.max(musicPlayer.durationMs || 0, typeof r.duration === 'number' ? Math.round(r.duration * 1000) : 0)
    const nearEnd = trackDur > 0 && Math.max(prevPositionMs, musicPlayer.positionMs) >= trackDur - 2000
    // 语音/音响端提前停止（如说「关闭播放」）不是播完：同步为暂停，不自动续播也不继续滚进度。
    const syncExternalStop = () => {
      if (musicPlayer.positionMs <= 0 && prevPositionMs > 0) musicPlayer.positionMs = prevPositionMs
      musicPlayer.playing = false
      musicPlayer.outputState = 'paused'
    }
    if (out.provider === 'dlna') {
      if (r.state === 'playing') {
        remoteObservedPlaying = true
        musicPlayer.outputState = 'playing'
      } else if (r.state === 'paused') {
        if (remoteObservedPlaying || musicPlayer.playing) syncExternalStop()
        else musicPlayer.outputState = 'paused'
      } else if (r.state === 'buffering') {
        musicPlayer.outputState = 'connecting'
      } else if (r.state === 'stopped' && musicPlayer.playing) {
        if (remoteObservedPlaying && startedFor > 2500 && nearEnd) {
          void handleRemoteEnded()
          return
        }
        if (remoteObservedPlaying && startedFor > 2500) {
          syncExternalStop()
          return
        }
        if (!remoteObservedPlaying && startedFor > 10000) {
          musicPlayer.playing = false
          musicPlayer.outputState = 'error'
          musicPlayer.error = 'DLNA 音响没有开始播放，请确认设备在线且与本机处于同一 Wi-Fi'
          return
        }
      }
      if (!remoteObservedPlaying && startedFor > 10000) {
        musicPlayer.playing = false
        musicPlayer.outputState = 'error'
        musicPlayer.error = 'DLNA 音响没有响应播放请求，请重新扫描设备后再试'
        return
      }
    } else {
      if (r.state === 'playing') {
        remoteObservedPlaying = true
        if (!musicPlayer.playing) {
          musicPlayer.playing = true
          remoteTickAt = now
          remotePlayStartedAt = now
        }
        musicPlayer.outputState = 'playing'
      } else if (r.state === 'paused') {
        // 小爱经 DLNA 桥接时状态可能来自 DLNA；云接口只有 0/1 两态，播完也会报 paused。
        if (remoteObservedPlaying && musicPlayer.playing) {
          if (nearEnd) {
            void handleRemoteEnded()
            return
          }
          syncExternalStop()
        } else if (!musicPlayer.playing) musicPlayer.outputState = 'paused'
      } else if (r.state === 'stopped') {
        // 语音说「关闭播放」或小爱原生停止后设备会报 stopped：同步暂停，不能当成播完自动下一首。
        if (remoteObservedPlaying && musicPlayer.playing) {
          if (nearEnd && trackDur > 0) {
            void handleRemoteEnded()
            return
          }
          syncExternalStop()
          return
        }
      }
      if (!remoteObservedPlaying && startedFor > 12000) {
        musicPlayer.playing = false
        musicPlayer.outputState = 'error'
        musicPlayer.error = '小爱音箱没有开始播放，请确认设备在线且能访问本机局域网地址'
        return
      }
    }
    const dur = musicPlayer.durationMs
    if (musicPlayer.playing && dur > 0 && musicPlayer.positionMs >= dur - 600) {
      void handleRemoteEnded()
    }
  } catch {
    /* 单次轮询失败忽略，下一次继续 */
  } finally {
    remotePollBusy = false
  }
}

async function handleRemoteEnded() {
  const cur = musicPlayer.current
  if (!cur || !musicPlayer.output) return
  if (remoteEndNotifiedFor === cur.id) return
  remoteEndNotifiedFor = cur.id
  if (musicPlayer.repeat === 'one') {
    await playTrack(cur)
    return
  }
  await nextTrack(true)
}

async function playOnRemote(out: SpeakerDevice, playable: PlayableTrack, token: number) {
  musicPlayer.loading = true
  musicPlayer.outputState = 'connecting'
  const r = await speakerPlay(out, speakerTrackPayload(playable))
  if (token !== loadingToken) return
  if (!r.ok) throw new Error(r.msg || '音响播放失败')
  musicPlayer.loading = false
  musicPlayer.playing = true
  musicPlayer.outputState = 'playing'
  musicPlayer.positionMs = 0
  remoteTickAt = Date.now()
  remotePlayStartedAt = Date.now()
  remoteEndNotifiedFor = ''
  remoteObservedPlaying = false
  startRemotePoll()
}

/**
 * 切换播放输出：传 null 回本机；传音响设备则把当前曲目推过去。
 * 只切设备不会打断当前正在进行的本地播放（停本机 → 推音响）。
 */
export async function setOutput(device: SpeakerDevice | null, opts: { attachOnly?: boolean } = {}) {
  const attachOnly = !!opts.attachOnly
  const prev = musicPlayer.output
  const same = (prev?.provider || '') === (device?.provider || '') && (prev?.id || '') === (device?.id || '')
  if (same) {
    if (attachOnly) return
    return
  }
  const cur = musicPlayer.current
  const wasPlaying = musicPlayer.playing
  const pos = musicPlayer.positionMs
  musicPlayer.output = device
  musicPlayer.outputState = device ? 'connecting' : 'idle'
  musicPlayer.error = ''
  remoteEndNotifiedFor = ''
  remoteObservedPlaying = false
  persist()
  if (prev && (!device || prev.id !== device.id)) {
    void speakerControl(prev, 'stop').catch(() => {})
  }
  if (remoteVolumeTimer) {
    clearTimeout(remoteVolumeTimer)
    remoteVolumeTimer = null
  }
  if (!device) {
    stopRemotePoll()
    musicPlayer.loading = false
    const a = ensureAudio()
    if (!cur || !a) {
      musicPlayer.playing = false
      return
    }
    const token = ++loadingToken
    musicPlayer.loading = true
    try {
      const playable = await resolvePlayable(cur)
      if (token !== loadingToken) return
      musicPlayer.current = playable
      a.src = playable.resolvedUrl || musicStreamUrl(playable)
      a.load()
      const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : (playable.durationMs || 0) / 1000
      const sec = Math.max(0, Math.min(dur || pos / 1000, pos / 1000))
      try {
        a.currentTime = sec
      } catch {
        /* metadata 未就绪时忽略 */
      }
      musicPlayer.loading = false
      musicPlayer.positionMs = Math.round(sec * 1000)
      if (wasPlaying) {
        await a.play()
        musicPlayer.playing = true
      } else {
        musicPlayer.playing = false
      }
    } catch (e) {
      musicPlayer.loading = false
      musicPlayer.playing = false
      musicPlayer.error = friendlyPlayError(e)
    }
    return
  }

  // 切到音响：停掉本机音频，避免双声道同时响
  stopLocalAudio()
  stopRemotePoll()
  musicPlayer.playing = false
  if (attachOnly) {
    // 只把输出设备挂到目标音响，不重推当前曲目；调用方随后会 playTrack 新曲目（语音点歌）。
    musicPlayer.loading = false
    musicPlayer.outputState = 'idle'
    return
  }
  if (!cur || !wasPlaying) {
    musicPlayer.loading = false
    musicPlayer.outputState = 'idle'
    return
  }
  const token = ++loadingToken
  musicPlayer.loading = true
  try {
    const playable = token === loadingToken ? await resolvePlayable(cur) : cur
    if (token !== loadingToken) return
    await playOnRemote(device, playable, token)
    if (token !== loadingToken) return
    musicPlayer.current = playable
    musicPlayer.durationMs = playable.durationMs || musicPlayer.durationMs || 0
    musicPlayer.positionMs = pos > 500 ? pos : 0
    if (pos > 500 && device.provider === 'dlna') {
      void speakerControl(device, 'seek', { seconds: Math.round(pos / 1000) }).catch(() => {})
    } else if (pos > 500 && device.provider === 'xiaomi') {
      musicPlayer.positionMs = 0
    }
    if (!playable.online) void addHistory(playable.id, 0).catch(() => {})
    persist()
    void loadLyricsFor(playable)
  } catch (e) {
    if (token !== loadingToken) return
    musicPlayer.loading = false
    musicPlayer.playing = false
    musicPlayer.outputState = 'error'
    musicPlayer.error = e instanceof Error ? e.message : String(e)
  }
}

// ------------------------------------------------------------ 播放控制

function friendlyPlayError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? '')
  if (/no supported source|NotSupportedError|DEMUXER_ERROR|format.*not supported/i.test(raw)) {
    return '音频加载失败：当前设备不支持该格式或链接已过期，请重试或换一首'
  }
  if (/NotAllowedError|user didn't interact|play\(\) failed because/i.test(raw)) {
    return '请点击播放按钮开始播放'
  }
  return raw || '音频播放失败'
}

export async function playTrack(track: PlayableTrack, queue?: PlayableTrack[], index?: number) {
  const a = ensureAudio()
  if (!a) return
  const token = ++loadingToken
  bgKeepPlaying = false
  playingBeforeHide = false
  hiddenAt = 0
  restoreUntil = 0
  restorePos = 0
  restoreShouldPlay = false
  posBeforeHide = 0
  lastGoodPos = 0
  cancelBgTimers()
  userPausedAt = 0
  pausedByUser = false
  musicPlayer.error = ''
  musicPlayer.loading = true
  try {
    const playable = await resolvePlayable(track)
    if (token !== loadingToken) return
    if (queue && queue.length) {
      musicPlayer.queue = queue.map((t) => (t.id === track.id ? playable : { ...t }))
      const idx = typeof index === 'number' ? index : queue.findIndex((t) => t.id === track.id)
      musicPlayer.index = idx >= 0 ? idx : 0
    } else if (!musicPlayer.queue.some((t) => t.id === playable.id)) {
      musicPlayer.queue = [...musicPlayer.queue, playable]
      musicPlayer.index = musicPlayer.queue.length - 1
    } else {
      const idx = musicPlayer.queue.findIndex((t) => t.id === playable.id)
      musicPlayer.queue.splice(idx, 1, playable)
      musicPlayer.index = idx
    }
    musicPlayer.current = playable
    musicPlayer.positionMs = 0
    musicPlayer.durationMs = playable.durationMs || 0
    lastHistoryAt = Date.now()
    if (musicPlayer.output) {
      const out = musicPlayer.output
      stopLocalAudio()
      remoteEndNotifiedFor = ''
      remoteObservedPlaying = false
      await playOnRemote(out, playable, token)
      if (token !== loadingToken) return
      if (!playable.online) void addHistory(playable.id, 0).catch(() => {})
      persist()
      void loadLyricsFor(playable)
      return
    }
    a.src = playable.resolvedUrl || musicStreamUrl(playable)
    a.playbackRate = musicPlayer.playbackRate
    a.volume = 0
    if (pauseFadeTimer) {
      clearTimeout(pauseFadeTimer)
      pauseFadeTimer = null
    }
    a.load()
    await a.play()
    fadeAudioTo(musicPlayer.volume, 260)
    musicPlayer.playing = true
    musicPlayer.loading = false
    if (!playable.online) void addHistory(playable.id, 0).catch(() => {})
    persist()
    void loadLyricsFor(playable)
  } catch (e) {
    if (token !== loadingToken) return
    musicPlayer.loading = false
    musicPlayer.playing = false
    if (musicPlayer.output) musicPlayer.outputState = 'error'
    musicPlayer.error = friendlyPlayError(e)
    // 首次自动播放被浏览器拦截时仍加载歌词/封面，用户点播放后无需重新打开播放台
    if (musicPlayer.current?.id === track.id) void loadLyricsFor(musicPlayer.current)
  }
}

export async function togglePlay() {
  const a = ensureAudio()
  if (!a || !musicPlayer.current) return
  const out = musicPlayer.output
  if (out) {
    if (musicPlayer.loading) return
    if (musicPlayer.playing) {
      const prevState = musicPlayer.outputState
      musicPlayer.playing = false
      musicPlayer.outputState = 'paused'
      try {
        const r = await speakerControl(out, 'pause')
        if (!r.ok) {
          musicPlayer.playing = true
          musicPlayer.outputState = prevState
          musicPlayer.error = r.msg || '暂停音响失败'
        }
      } catch (e) {
        musicPlayer.playing = true
        musicPlayer.outputState = prevState
        musicPlayer.error = e instanceof Error ? e.message : String(e)
      }
      return
    }
    if (musicPlayer.outputState === 'paused' && musicPlayer.positionMs > 0) {
      musicPlayer.playing = true
      musicPlayer.outputState = 'playing'
      remoteTickAt = Date.now()
      remotePlayStartedAt = Date.now()
      try {
        const r = await speakerControl(out, 'resume')
        if (!r.ok) {
          musicPlayer.playing = false
          musicPlayer.outputState = 'paused'
          musicPlayer.error = r.msg || '继续播放音响失败'
        }
      } catch (e) {
        musicPlayer.playing = false
        musicPlayer.outputState = 'paused'
        musicPlayer.error = e instanceof Error ? e.message : String(e)
      }
      return
    }
    await playTrack(musicPlayer.current)
    return
  }
  if (!a.src) {
    await playTrack(musicPlayer.current)
    return
  }
  if (a.paused) {
    userPausedAt = 0
    pausedByUser = false
    bgKeepPlaying = false
    playingBeforeHide = false
    restoreUntil = 0
    restoreShouldPlay = false
    cancelBgTimers()
    a.playbackRate = musicPlayer.playbackRate
    a.volume = 0
    await a.play().catch((e) => {
      musicPlayer.error = friendlyPlayError(e)
    })
    fadeAudioTo(musicPlayer.volume, 220)
  } else {
    // 用户主动暂停：清掉后台续播意图，切后台再回来不要替用户续上
    userPausedAt = Date.now()
    pausedByUser = true
    bgKeepPlaying = false
    playingBeforeHide = false
    restoreUntil = 0
    restoreShouldPlay = false
    cancelBgTimers()
    stopAudioFade()
    fadeAudioTo(0, 120)
    if (pauseFadeTimer) clearTimeout(pauseFadeTimer)
    pauseFadeTimer = setTimeout(() => {
      pauseFadeTimer = null
      if (a && !a.paused) a.pause()
      if (a) a.volume = musicPlayer.volume
    }, 140)
  }
}

function nextIndex(auto: boolean): number {
  const n = musicPlayer.queue.length
  if (!n) return -1
  if (musicPlayer.shuffle && n > 1) {
    let i = musicPlayer.index
    for (let k = 0; k < 10 && i === musicPlayer.index; k++) i = Math.floor(Math.random() * n)
    return i
  }
  const i = musicPlayer.index + 1
  if (i < n) return i
  if (musicPlayer.repeat === 'all' || !auto) return 0
  return -1
}

export async function nextTrack(auto = false) {
  if (!musicPlayer.queue.length) return
  const idx = nextIndex(auto)
  if (idx < 0) {
    musicPlayer.playing = false
    if (musicPlayer.output) musicPlayer.outputState = 'stopped'
    return
  }
  await playTrack(musicPlayer.queue[idx], musicPlayer.queue, idx)
}

export async function prevTrack() {
  if (!musicPlayer.queue.length) return
  const n = musicPlayer.queue.length
  const curIdx = musicPlayer.index < 0 ? 0 : musicPlayer.index
  const idx = (curIdx - 1 + n) % n
  await playTrack(musicPlayer.queue[idx], musicPlayer.queue, idx)
}

export function seekToMs(ms: number) {
  const out = musicPlayer.output
  if (out) {
    if (out.provider === 'xiaomi') {
      musicPlayer.error = '小爱音箱暂不支持拖动进度，可切歌或暂停/继续'
      return
    }
    const dur = musicPlayer.durationMs / 1000
    const sec = Math.max(0, Math.min(dur || Number.MAX_SAFE_INTEGER, ms / 1000))
    musicPlayer.positionMs = Math.round(sec * 1000)
    remoteTickAt = Date.now()
    void speakerControl(out, 'seek', { seconds: Math.round(sec) })
      .then((r) => {
        if (!r.ok) musicPlayer.error = r.msg || '音响拖动进度失败'
      })
      .catch((e) => {
        musicPlayer.error = e instanceof Error ? e.message : String(e)
      })
    return
  }
  const a = ensureAudio()
  if (!a || !musicPlayer.current) return
  // 用户主动拖动：取消回前台恢复窗口，别把进度又拉回去
  restoreUntil = 0
  restoreShouldPlay = false
  const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : musicPlayer.durationMs / 1000
  const sec = Math.max(0, Math.min(dur || 0, ms / 1000))
  try {
    a.currentTime = sec
  } catch {
    /* 尚未加载 metadata 时忽略 */
  }
  musicPlayer.positionMs = Math.round(sec * 1000)
}

export function setVolume(v: number) {
  const vol = Math.max(0, Math.min(1, v))
  musicPlayer.volume = vol
  const out = musicPlayer.output
  if (out) {
    if (remoteVolumeTimer) clearTimeout(remoteVolumeTimer)
    remoteVolumeTimer = setTimeout(() => {
      remoteVolumeTimer = null
      const dev = musicPlayer.output
      if (!dev) return
      void speakerControl(dev, 'volume', { volume: Math.round(musicPlayer.volume * 100) })
        .then((r) => {
          if (!r.ok) musicPlayer.error = r.msg || '音响调音量失败'
        })
        .catch((e) => {
          musicPlayer.error = e instanceof Error ? e.message : String(e)
        })
    }, 260)
  } else {
    stopAudioFade()
    const a = ensureAudio()
    if (a) a.volume = vol
  }
  persist()
}

export function setRepeat(mode: 'off' | 'one' | 'all') {
  musicPlayer.repeat = mode
  persist()
}

export function toggleShuffle() {
  musicPlayer.shuffle = !musicPlayer.shuffle
  persist()
}

export function playQueueItem(idx: number) {
  const t = musicPlayer.queue[idx]
  if (t) void playTrack(t, musicPlayer.queue, idx)
}

export function moveQueueItem(from: number, to: number) {
  const q = musicPlayer.queue
  if (from < 0 || from >= q.length || to < 0 || to >= q.length || from === to) return
  const cur = musicPlayer.current
  const [item] = q.splice(from, 1)
  if (!item) return
  q.splice(to, 0, item)
  if (cur) {
    const idx = q.indexOf(cur)
    if (idx >= 0) musicPlayer.index = idx
  }
  persist()
}

export function removeQueueItem(idx: number) {
  if (idx < 0 || idx >= musicPlayer.queue.length) return
  const removingCurrent = idx === musicPlayer.index
  musicPlayer.queue.splice(idx, 1)
  if (!musicPlayer.queue.length) {
    stopPlayer()
    return
  }
  if (removingCurrent) {
    musicPlayer.index = Math.min(idx, musicPlayer.queue.length - 1)
    musicPlayer.current = musicPlayer.queue[musicPlayer.index]
    musicPlayer.playing = false
    if (musicPlayer.output) {
      const out = musicPlayer.output
      musicPlayer.outputState = 'stopped'
      void speakerControl(out, 'stop').catch(() => {})
    } else {
      const a = ensureAudio()
      if (a) a.pause()
    }
  } else if (idx < musicPlayer.index) {
    musicPlayer.index -= 1
  }
  persist()
}

export function stopPlayer() {
  const out = musicPlayer.output
  if (out) {
    void speakerControl(out, 'stop').catch(() => {})
    stopRemotePoll()
    musicPlayer.outputState = 'idle'
  }
  const a = ensureAudio()
  if (a) {
    pausedByUser = true
    bgKeepPlaying = false
    playingBeforeHide = false
    hiddenAt = 0
    restoreUntil = 0
    restoreShouldPlay = false
    cancelBgTimers()
    notifyIosPlaying(false)
    a.pause()
    a.removeAttribute('src')
    a.load()
  }
  musicPlayer.current = null
  musicPlayer.playing = false
  musicPlayer.positionMs = 0
  musicPlayer.durationMs = 0
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem('meow.music.session')
  } catch {
    /* ignore */
  }
}

export function clearError() {
  musicPlayer.error = ''
}

/** KTV 房间播放端直接设置音频 URL（不走个人队列/历史） */
export function setDirectAudio(url: string, volume = 1) {
  const a = ensureAudio()
  if (!a) return
  loadingToken += 1
  musicPlayer.current = null
  musicPlayer.queue = []
  musicPlayer.index = -1
  musicPlayer.error = ''
  a.src = url
  a.volume = Math.max(0, Math.min(1, volume))
  a.load()
}

export function directAudioEl(): HTMLAudioElement | null {
  return ensureAudio()
}
