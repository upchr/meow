//! PC 壳原生日志：shell / 更新器 / 插件安装器事件 + 插件 stderr。
//!
//! 统一写入 `<appData>/logs/shell.log`（`毫秒|级别|tag|正文`），由 `host_logs`
//! 命令连同各插件目录下的 `<id>.stderr.log` 一并回传；前端 logs.ts 解析后
//! 合并进日志页与 meow_logs，避免“壳里出的事页面完全看不到”。

use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

static PLUGIN_ROOT: OnceLock<PathBuf> = OnceLock::new();
static APP_DATA: OnceLock<PathBuf> = OnceLock::new();

const MAX_SHELL_LOG: u64 = 512 * 1024;
const MAX_STDERR_READ: u64 = 64 * 1024;

pub fn init(plugin_root: &Path, app_data: &Path) {
    let _ = PLUGIN_ROOT.set(plugin_root.to_path_buf());
    let _ = APP_DATA.set(app_data.to_path_buf());
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn clean(s: &str, max: usize) -> String {
    s.chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .take(max)
        .collect()
}

/// 追加一行原生日志。日志失败永远不影响主流程。
pub fn log(level: &str, tag: &str, msg: &str) {
    let Some(app) = APP_DATA.get() else { return };
    let dir = app.join("logs");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("shell.log");
    if fs::metadata(&path).map(|m| m.len() > MAX_SHELL_LOG).unwrap_or(false) {
        let _ = fs::remove_file(&path);
    }
    let lvl = match level {
        "warn" | "error" => level,
        _ => "info",
    };
    let tag = if tag.trim().is_empty() { "shell" } else { tag.trim() };
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{}|{}|{}|{}", now_ms(), lvl, tag, clean(msg, 800));
    }
}

fn read_tail(path: &Path, max_bytes: u64) -> String {
    let Ok(mut f) = fs::File::open(path) else {
        return String::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = len.saturating_sub(max_bytes);
    let _ = f.seek(SeekFrom::Start(from));
    let mut buf = Vec::new();
    let _ = f.take(max_bytes).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn file_mtime_ms(path: &Path) -> u128 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or_else(now_ms)
}

/// 读原生日志尾巴：shell.log + 每个插件的 `<id>.stderr.log`（最多 limit 行）。
pub fn read(limit: usize) -> String {
    let cap = limit.clamp(20, 1000);
    let mut rows: Vec<(u128, String)> = Vec::new();

    if let Some(app) = APP_DATA.get() {
        let shell = read_tail(&app.join("logs").join("shell.log"), MAX_SHELL_LOG);
        for line in shell.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let ms = line
                .split('|')
                .next()
                .and_then(|s| s.parse::<u128>().ok())
                .unwrap_or(0);
            rows.push((ms, line.to_string()));
        }
    }

    if let Some(root) = PLUGIN_ROOT.get() {
        if let Ok(rd) = fs::read_dir(root) {
            for ent in rd.flatten() {
                let dir = ent.path();
                if !dir.is_dir() {
                    continue;
                }
                let id = dir.file_name().and_then(|s| s.to_str()).unwrap_or("plugin");
                let stderr = dir.join(format!("{id}.stderr.log"));
                if !stderr.is_file() {
                    continue;
                }
                let mtime = file_mtime_ms(&stderr);
                let text = read_tail(&stderr, MAX_STDERR_READ);
                let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
                let start = lines.len().saturating_sub(60);
                for line in &lines[start..] {
                    rows.push((
                        mtime,
                        format!("{}|warn|plugin/{}|stderr: {}", mtime, id, clean(line, 600)),
                    ));
                }
            }
        }
    }

    rows.sort_by_key(|(ms, _)| *ms);
    let start = rows.len().saturating_sub(cap);
    let mut out = String::new();
    for (_, line) in &rows[start..] {
        out.push_str(line);
        out.push('\n');
    }
    out
}