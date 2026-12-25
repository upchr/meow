<p align="center">
  <img src="client/brand/logo.svg" width="96" height="96" alt="Meow" />
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/upchr/meow/releases/latest"><img src="https://img.shields.io/github/v/release/upchr/meow?label=release" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/upchr/meow?label=license" alt="License" /></a>
  <img src="https://img.shields.io/badge/platform-lightgrey" alt="Platforms" /><a href="https://upchr.github.io/meow/guide/pc.html"><img src="https://img.shields.io/badge/Windows-2ea44f" alt="Windows" /></a><a href="https://upchr.github.io/meow/guide/macos.html"><img src="https://img.shields.io/badge/macOS-2ea44f" alt="macOS" /></a><a href="https://upchr.github.io/meow/guide/ios.html"><img src="https://img.shields.io/badge/iOS-2ea44f" alt="iOS" /></a><a href="https://upchr.github.io/meow/guide/tv.html"><img src="https://img.shields.io/badge/Android-2ea44f" alt="Android" /></a><a href="https://upchr.github.io/meow/guide/fnos.html"><img src="https://img.shields.io/badge/fnOS-2ea44f" alt="fnOS" /></a><a href="https://upchr.github.io/meow/guide/web-docker.html"><img src="https://img.shields.io/badge/Docker-2ea44f" alt="Docker" /></a>
  <a href="https://github.com/upchr/meow/stargazers"><img src="https://img.shields.io/github/stars/upchr/meow?label=stars" alt="Stars" /></a>
</p>

<p align="center">
  <a href="https://github.com/upchr/meow/releases/latest"><strong>⬇️ Download latest</strong></a>
  · <a href="https://upchr.github.io/meow/guide/quick-start.html">Quick start</a>
  · <a href="https://upchr.github.io/meow/">Docs</a>
  · <a href="https://upchr.github.io/meow/reference/changelog.html">Changelog</a>
</p>

<p align="center">
  <a href="https://upchr.github.io/meow/reference/contributing.html">Contributing</a>
  · <a href="#community">Community</a>
  · <a href="docs/00-目录索引.md">Dev Docs</a>
</p>

# Meow

**One frontend, every screen: phone, desktop, TV and NAS share the same sources and progress.** Danmaku, live TV, cloud-drive libraries and the AI assistant work out of the box across Web, Windows, macOS, iOS, Android TV and fnOS.

- 🎨 **One UI**: the browser, Windows / macOS, iOS and Android TV share a single Vue frontend — identical layout, interactions and settings.
- ⚙️ **One feature set**: playback, danmaku, live TV, library cache and the AI assistant ship across every client together, with no forks.
- 🔌 **One source stack**: the same spider jar and config semantics, and the same source pack loads on every client.

<table align="center">
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/readme-home.jpg" alt="Desktop home · Continue watching and categories" /><br /><sub>Home · Continue watching &amp; categories</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/readme-player.jpg" alt="Player · Danmaku and episodes" /><br /><sub>Player · Danmaku &amp; episodes</sub></td>
  </tr>
</table>

---

## Download & install

All installers are on [GitHub Releases · latest](https://github.com/upchr/meow/releases/latest) (`latest` always points to the newest release). Pick by device (the docs site is in Chinese):

| Device | What to get | How to install |
|---|---|---|
| fnOS (Feiniu) | `MeowTV_01_fnos_x86_*.fpk` / `MeowTV_01_fnos_arm_*.fpk` | [fnOS guide](https://upchr.github.io/meow/guide/fnos.html) |
| Android TV / projector / phone | `MeowTV_02_tv_*.apk` | [TV guide](https://upchr.github.io/meow/guide/tv.html) |
| iPhone / iPad | `MeowTV_03_ios_*.ipa` (unsigned; self-sign required) | [iPhone / iPad guide](https://upchr.github.io/meow/guide/ios.html) |
| Windows | `MeowTV_04_win_setup_*.exe` (installer) / `MeowTV_04_win_portable_*.zip` (portable) | [PC guide](https://upchr.github.io/meow/guide/pc.html) |
| macOS | `MeowTV_05_macos_arm64_*.dmg` (Apple silicon) / `MeowTV_05_macos_x64_*.dmg` (Intel) | [macOS guide](https://upchr.github.io/meow/guide/macos.html) |
| NAS / server / browser | Nothing to download: run the backend with Docker, open `http://<host>:30010` | [Web Docker](https://upchr.github.io/meow/guide/web-docker.html) |

Not sure which one? See [Quick start · choose a route](https://upchr.github.io/meow/guide/quick-start.html). Full asset list and checksums: [Downloads & versions](https://upchr.github.io/meow/reference/downloads.html).

> After startup, built-in Douban, Hongguo and Bilibili entries are ready to use; other common sites still need your own source config imported in Settings.

For build, source-pack and deployment details, see the [docs site](https://upchr.github.io/meow/).

<details>
<summary><strong>Development notice &amp; content boundary</strong> (click to expand)</summary>

> **AI end-to-end development notice**: code, documentation, tests and releases in this project are developed end-to-end with AI assistance, and the author has limited capacity to verify every release. Evaluate upgrade risks yourself; file an issue or roll back to an earlier version if you hit a problem.
>
> This project ships no third-party scraper sources; it only includes a few zero-config public entry points (Douban metadata, Hongguo short dramas, Bilibili). Bilibili supports guest browsing; signing in with your own account unlocks higher quality, danmaku, comments and triple-action, etc.; other site configs, spider jars and danmaku are imported and updated by you.

</details>

---

## What it does

1. 🧩 **One frontend, every client** — phone, desktop, TV, NAS and fnOS share the same UI and source ecosystem. Watch progress syncs over WebDAV.
2. 🌐 **Open source ecosystem** — supports TVBox / Fongmi spider packs, drpy, Python, Cat sources and more.
3. 🅱️ **Built-in Bilibili + Hongguo short dramas** — zero config; sign in to Bilibili for danmaku, comments, triple-action and other account features.
4. ▶️ **Click and play, auto-switch when stuck** — HLS / DASH / HTTP-FLV; line switching, resume, subtitles and casting.
5. 📺 **Live TV + danmaku** — aggregated live sites / IPTV / webpage live channels with EPG, catch-up and dead-channel skipping; multi-source danmaku with customizable styles.
6. 🗂️ **Cloud-drive & NAS library** — 10 cloud drives plus WebDAV / SMB / local, with poster scraping, on-demand transcoding and offline cache.
7. 🧠 **AI assistant** — search, source health and diagnostics.

<details>
<summary><strong>Known limitations (read before installing)</strong> (click to expand)</summary>

- **Source freshness**: many playback URLs are bound to client IP and expire within minutes.
- **Line liveness**: upstream sources often die entirely; manual line switching is required.
- **type 0 sources**: the Web / PC backend has no WebView and only approximates resolution by server-side HTML sniffing (Apple CMS `player_aaaa`, m3u8 embedded in JSON, etc.); URLs assembled by pure front-end JS are out of reach, while TV can resolve them natively.
- **Multiple qualities**: most third-party sources only offer a "try another quality" option on the playback-failure page, with no persistent selector; the **built-in Bilibili source** does support quality/codec switching in the player's B menu.
- **Some projectors**: the 32-bit aggregated-search GC crash on Android 9 / armeabi-v7a is not fully fixed; it is isolated in a `:spider` process with automatic backoff retry, so the main UI stays up.
- **iPhone / iPad**: the IPA is unsigned and must be self-signed; a free Apple ID expires after 7 days; no on-device ffmpeg transcoding, and pure ARM32 shell packs / Guard site forwarding are still unsupported.

For the complete list (per-client boundaries, cache / danmaku, TV specifics), see [Known limitations](https://upchr.github.io/meow/reference/limits.html).

</details>

---

## Latest updates

<!-- Update this section on each release -->

- **Cloud-drive library**: browse and play from 10 cloud drives with unified login, encrypted credentials and automatic token refresh.
- **Built-in Bilibili + Hongguo**: zero config, with account login, danmaku, comments and triple-action.
- **Live TV & TV experience**: webpage live channels with a virtual cursor, per-line headers, EPG / catch-up, TVBox / source-pack import.

[Full changelog →](https://upchr.github.io/meow/reference/changelog.html)

---

## Source ecosystem & packs

Meow ships no third-party scraper sources or pirated source packs; apart from a few zero-config public entry points (Douban metadata, Hongguo short dramas and the built-in Bilibili source), site configs, spider jars and tokens are prepared, imported and updated by you. The table lists common ecosystem names, config entry points and upstream references (upstream only means format/protocol origin, not bundled or endorsed content):

<details>
<summary><strong>Supported source ecosystem &amp; packs</strong> (CatVod/TVBox/Fongmi, drpy / drpy2, Python, Park, HGhubX, HPP, cat media / Cat source, Apple CMS, multi-repo / source service, live sources) (click to expand)</summary>

**1. No extra runtime**

| Source type | Config / site form | How it works | Upstream / reference |
|---|---|---|---|
| 🅱️ Douban metadata | Built in (zero config) | Fallback metadata and search; no playback lines | — (built in) |
| 🍎 Apple CMS V10 direct | `type: 1`, `api` pointing to `/api.php/provide/vod` | Backend calls `ac=list/detail` directly; no spider jar needed | [maccms10](https://github.com/magicblack/maccms10) |
| 📦 Multi-repo / source-repo index & source service | `{"urls":[...]}`; static-directory source service | Probes repos and lets you pick one; can publish `config.all.json` + spider jars + engine source dirs; supports image packs / Base64 wrapping | [Fongmi/TV](https://github.com/Fongmi/TV) (`parseDepot` semantics) |
| 📺 Live sources | IPTV `m3u` / `txt`, TVBox / source-pack `lives[]`, webpage live channels | Managed, refreshed and sorted in Settings; per-line headers, EPG / catch-up, liveness summary; virtual cursor on TV web live | [Fongmi/TV](https://github.com/Fongmi/TV) (`lives[]` compatibility) |

**2. Requires a spider pack (jar / dex)**

| Source type | Config / site form | How it works | Upstream / reference |
|---|---|---|---|
| 🔌 CatVod / TVBox / Fongmi spider packs | `csp_XXX`; `config.json` / `config.all.json` + top-level `spider` jar | dex / class, per-site extension jars, hardened Guard shells and `spiderJvm` compatibility field | [Fongmi/TV](https://github.com/Fongmi/TV), [CatVodSpider](https://github.com/FongMi/CatVodSpider) |

**3. Requires Node runtime**

| Source type | Config / site form | How it works | Upstream / reference |
|---|---|---|---|
| 🅱️ Built-in Hongguo short dramas / Bilibili | Built in (Bilibili `bili:`) | Zero config; both need Node; Bilibili supports login, danmaku, comments, triple-action and more | Official public endpoints (built-in adapters) |
| 🧩 drpy / drpy2 rule sources | `api` ending in `.js` / `.mjs` or prefixed `js:` / `node:` | Executed by the drpy Node runtime (in-app on TV / iOS, plugin on PC / Docker); plain `.js` on TV can fall back to QuickJS | [hjdhnx/dr_py](https://github.com/hjdhnx/dr_py) |
| 🎡 Park sources | `park:<key>`, top-level `parkSources` | Built-in Park engine for standard-DOM plugins; `index.json` + per-file downloads | [twobirdsfly/Hentai-Park](https://github.com/twobirdsfly/Hentai-Park) |
| 🧬 HGhubX packs (v1) | `hgx:<id>`, top-level `hgxSources` | Built-in HGhubX engine, whole-pack JSON (manifest + code) | [zxsos/HGhubX](https://github.com/zxsos/HGhubX) |
| ⚡ HPP plugin sources | `hpp:<id>`, top-level `hppSources` | Built-in HPP 1.0 engine, single-file ES modules with manifest / plugin directory | [Minireel/HGhub](https://github.com/Minireel/HGhub) (HGhub Plugin Protocol) |
| 🐱 Cat media / Cat source bundle | `index.js.md5` entry (with `index.js` / `index.config.js` alongside) | Built-in Cat source engine in an isolated Node worker; expands into standard sites; Node only, no QuickJS fallback | [qfw66/xiugou-tv](https://github.com/qfw66/xiugou-tv) (`.js.md5` entry form) |

**4. Requires Python runtime**

| Source type | Config / site form | How it works | Upstream / reference |
|---|---|---|---|
| 🐍 Python script sources | `api` ending in `.py` or prefixed `py:` | Executed by pyrt (CPython); TV installs the Python runtime module, iOS / PC / Docker / fnOS bundle it | — (built into pyrt) |

> **Dependency notes**: `Node runtime` = drpy / Node (PC: install Node + drpy under Local plugins; TV: install the Node runtime module; Docker / fnOS / iOS bundle it); `Python runtime` = pyrt / Python (PC plugin, TV runtime module, bundled elsewhere); `spider pack` = the dex / class jar referenced by top-level `spider`.

</details>

Import entry: `Settings → 搜索与源` (Search & Sources): enter the config URL → Read → Confirm import. For TV local execution, start the on-device gateway under `Settings → 本机执行` or use its quick-import section. For Cat sources, enter the `.js.md5` URL directly as the config address; no source service is needed (do not enter `index.js`, which is the bootstrap script).

More docs: [Import source packs](https://upchr.github.io/meow/guide/source-pack.html) · [Source pack & config format](https://upchr.github.io/meow/ecosystem/source-format.html) · [Source service mirror](https://upchr.github.io/meow/ecosystem/source-service.html) · [`deploy/source-pack/`](deploy/source-pack/README.md)

---

## Repository layout

```
meow/
├── client/          frontend + client shells
│   ├── apps/web/       Vue 3 + TypeScript + Vite + Tailwind v4
│   ├── apps/desktop/   Tauri 2 shell (Windows / macOS)
│   ├── apps/tv/        Android WebView shell + on-device ExoPlayer + local jar execution
│   ├── apps/ios/       iOS shell (in-app OpenJDK + the same frontend)
│   ├── apps/fnos/      fnOS suite (meowd + fpk packaging)
│   └── brand/          single source of icons (SVG) + generation scripts
├── server/          backend host, source runtimes, plugin builds
│   ├── host/           ApiServer.java + routes + android.* stubs
│   ├── drpy/           external drpy Node runtime
│   ├── pyrt/           Python source runtime
│   └── qqbot/          QQ group assistant bot (deployed separately)
├── site/            docs site (VitePress)
├── deploy/          Docker, compose, standalone and release scripts
└── data/            runtime data mount
```

`node_modules/`, `build/`, `data/` and other local artifacts are not committed.

<details>
<summary><strong>Local development & build</strong> (click to expand)</summary>

```bash
# Backend: build and start on 127.0.0.1:9979
cd server/host && ./build.bat && ./start-api.bat

# Frontend: Vite proxies /api to 127.0.0.1:9979 by default
cd client && pnpm install && pnpm dev
```

See the [developer docs](https://upchr.github.io/meow/dev/) for architecture, build and deployment details.

</details>



---

## Acknowledgements & upstream

This project stands on the shoulders of these open-source projects. They are grouped by how their work is used; each licence and attribution belongs to its original authors.

### A. Code derived from / embedded components

The following projects' code or build output is included directly in this project (some are under copyleft terms that apply when you redistribute derivatives):

| Project | Used for | License |
|---|---|---|
| [Fongmi/TV](https://github.com/Fongmi/TV) | `com/github/catvod/` derived source and QuickJS wrapper, TV contract (nine fields of `/config.json`, `spider;md5` semantics) | GPL-3.0 |
| [huangxd-/danmu_api](https://github.com/huangxd-/danmu_api) | Danmaku aggregation protocol and binary payloads, two-stage danmaku fetch | AGPL-3.0 |
| [FongMi/CatVodSpider](https://github.com/FongMi/CatVodSpider) | spider jar class structure and `Class.forName` dynamic loading model | — |
| [pxb1988/dex2jar](https://github.com/pxb1988/dex2jar) | dex→class conversion for loading external source packs on the JVM (`Dex2Jvm` and bundled tools) | Apache-2.0 |

<details>
<summary><strong>B. Third-party runtimes distributed with packages</strong> (click to expand)</summary>

The following runtime binaries are distributed with the installers of each client (taken from upstream releases or built with upstream scripts); this project does not modify their licence terms:

| Project | Used for | License |
|---|---|---|
| [Oct4Pie/lib-openjdk-9-ios](https://github.com/Oct4Pie/lib-openjdk-9-ios) | iOS JVM (OpenJDK 9 Zero static library), forked from openjdk/mobile | GPLv2+CPE |
| [openjdk/mobile](https://github.com/openjdk/mobile) | Upstream source of the JVM above | Dual licence |
| [nodejs-mobile/nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | TV `:node` process and iOS drpy / danmaku runtime | MIT |
| [beeware/Python-Apple-support](https://github.com/beeware/Python-Apple-support) | Prebuilt CPython for iOS / TV (`.py` extension sources) | PSF |
| [videolan/vlc](https://github.com/videolan/vlc) | iOS native player MobileVLCKit | LGPL |

> Full licences and notices for the runtimes shipped with each client are in `client/apps/ios/THIRD-PARTY-NOTICES.md`.

</details>

<details>
<summary><strong>C. Read-only references</strong> (click to expand)</summary>

The following projects are used only as protocol / contract / interaction references, not as runtime dependencies; the public repo contains none of their source:

| Project | Referenced for |
|---|---|
| [xyoye/DanDanPlayForAndroid](https://github.com/xyoye/DanDanPlayForAndroid) | Danmaku track scheduling and density control |
| [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) | Line selection rules and season-aware filtering ideas |
| [MoonTechLab/LunaTV](https://github.com/MoonTechLab/LunaTV) | User-scoped storage interface ideas |
| [orion-lib/OrionTV](https://github.com/orion-lib/OrionTV) | Three-level TV back-key semantics, long-press repeat, control-bar visibility |
| [l429609201/misaka_danmu_server](https://github.com/l429609201/misaka_danmu_server) | Danmaku service protocol comparison |
| [motao123/webtv](https://github.com/motao123/webtv) | Android client source management, live TV and drpy support comparison |
| [qfw66/xiugou-tv](https://github.com/qfw66/xiugou-tv) | Cat source `.js.md5` bundle entry format and play / config protocol reference |
| [Nwflower/Reims-Go](https://github.com/Nwflower/Reims-Go) | macOS virtual build machine setup |
| [XingYunStar/NapCatQQ](https://github.com/XingYunStar/NapCatQQ) | QQ group bot approach (deployed separately, not in this repo) |

> Thanks to all the projects above, and to the many open-source works that provided reference without individual attribution.

</details>

---

## License

This project is open source under [GNU General Public License v3.0](LICENSE) (GPL-3.0-only):

- Free to use, modify and distribute, including commercial use.
- When distributing, you must provide the corresponding source code, retain copyright and license notices, and license derivative works under the same license.
- The "猫窝 / Meow" name and icons are not covered by the GPL; modified versions must use a different name and icon.
- This project ships no third-party scraper sources; it only includes a few zero-config public entry points, and you are responsible for the compliance of what you import and how you use your accounts.

---

## Community

For usage questions and bug reports, join 猫窝 MeowTV (QQ group 93217947), or [click to join the group chat](https://qm.qq.com/q/jSIVeE6uAw). If you find it useful, a Star ⭐ is appreciated.

<p align="center">
  <img src="docs/qq-group.png" width="300" alt="MeowTV QQ group QR code (group 93217947)" />
</p>

---

## ⭐ Star history

<p align="center">
  <a href="https://star-history.com/#upchr/meow&Date">
    <img src="https://api.star-history.com/svg?repos=upchr/meow&type=Date" alt="Star History Chart" width="760">
  </a>
</p>
