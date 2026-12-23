//! PC 壳原生日志：shell / 更新器 / 插件安装器事件 + 插件 stderr。
//!
//! 统一写入 `<appData>/logs/shell.log`（`毫秒|级别|tag|正文`），由 `host_logs`
//! 命令连同各插件目录下的 `<id>.stderr.log` 一并回传；前端 logs.ts 解析后
//! 合并进日志页与 meow_logs，避免“壳里出的事页面完全看不到”。
//!
//! 插件 stderr 的降噪（2026-12-23）：
//! - 以前这里无条件把每一行都标成 `warn`，Java 异常堆栈的每个 `at ...` 行、
//!   第三方 spider 的 `[spider] result`/`D/UrlChecker` 调试输出全变成黄色警告；
//!   现在按内容分级（ERROR/WARN/普通/DEBUG），堆栈续行折叠成一条摘要；
//! - 清空日志时同时截断 shell.log 与各插件的 stderr.log，避免轮询又把旧行读回来；
//! - 插件 stderr 超过上限时在下次启动前轮转为 `.old`，避免无限增长。

use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

static PLUGIN_ROOT: OnceLock<PathBuf> = OnceLock::new();
static APP_DATA: OnceLock<PathBuf> = OnceLock::new();

const MAX_SHELL_LOG: u64 = 512 * 1024;
const MAX_STDERR_READ: u64 = 64 * 1024;
/// 单个插件 stderr 日志的上限；超过后下次启动前轮转为 `.old`。
pub const MAX_PLUGIN_STDERR: u64 = 2 * 1024 * 1024;
const MAX_STDERR_TAIL_LINES: usize = 60;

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

/// 启动插件前调用：stderr 日志过大时轮转，防止长期运行无限增长。
/// 必须在子进程打开日志文件之前调用（此时没有并发写入者）。
pub fn prepare_stderr_log(path: &Path) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() <= MAX_PLUGIN_STDERR {
        return;
    }
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("plugin.stderr.log");
    let old = path.with_file_name(format!("{name}.old"));
    let _ = fs::remove_file(&old);
    if fs::rename(path, &old).is_err() {
        let _ = truncate_file(path);
    }
}

fn truncate_file(path: &Path) -> bool {
    if OpenOptions::new().write(true).truncate(true).open(path).is_ok() {
        return true;
    }
    // Windows 下若子进程持有句柄不允许 truncate，退回删除；删不掉就算了。
    fs::remove_file(path).is_ok() || !path.exists()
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

fn is_stack_line(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("at ")
        || t.starts_with("Caused by:")
        || t.starts_with("Suppressed:")
        || (t.starts_with("... ") && (t.ends_with(" more") || t.ends_with("more")))
}

fn classify_plugin_line(line: &str) -> &'static str {
    let t = line.trim();
    let up = t.to_uppercase();
    if t.starts_with("FATAL")
        || t.starts_with("ERROR")
        || t.starts_with("[ERROR]")
        || t.starts_with("[FATAL]")
        || up.contains(" ERROR ")
        || up.contains(" FATAL ")
    {
        return "error";
    }
    // 只把真正的失败/异常/警告升级为 warn；普通启动输出、spider 调试输出、D/ 前缀保持 info。
    let looks_debug = t.starts_with("D/")
        || t.starts_with("DEBUG")
        || t.starts_with("[DEBUG]")
        || t.starts_with("[spider] result")
        || t.starts_with("[danmaku]");
    if looks_debug {
        return "info";
    }
    let looks_warn = t.starts_with("WARN")
        || t.starts_with("WARNING")
        || t.starts_with("[WARN]")
        || t.starts_with("[WARNING]")
        || t.contains("Exception")
        || t.contains("Error:")
        || t.contains("error=")
        || t.contains(" failed:")
        || t.contains(" failed ")
        || t.contains(" failed")
        || t.contains("不可用")
        || t.contains("解析失败")
        || t.contains("超时");
    if looks_warn {
        return "warn";
    }
    "info"
}

/// 把插件 stderr 的文本折叠成较少的日志条目（`ms|level|tag|text`）。
/// 单独拆成纯函数便于单测；调用方传入已经截好的尾部文本。
fn fold_plugin_stderr(id: &str, mtime: u128, text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(MAX_STDERR_TAIL_LINES);
    let mut entries: Vec<(String, String)> = Vec::new(); // (level, text)
    let mut stack_frames = 0usize;
    let mut first_frame = String::new();
    let mut cause = String::new();

    fn flush_stack(
        entries: &mut Vec<(String, String)>,
        stack_frames: &mut usize,
        first_frame: &mut String,
        cause: &mut String,
    ) {
        if *stack_frames == 0 {
            return;
        }
        let mut note = format!("[堆栈折叠 {} 行", *stack_frames);
        if !first_frame.is_empty() {
            note.push_str("；首帧 ");
            note.push_str(first_frame);
        }
        if !cause.is_empty() {
            note.push_str("；");
            note.push_str(cause);
        }
        note.push(']');
        if let Some(last) = entries.last_mut() {
            last.1.push(' ');
            last.1.push_str(&note);
        } else {
            entries.push(("info".to_string(), format!("stderr: {note}")));
        }
        *stack_frames = 0;
        first_frame.clear();
        cause.clear();
    }

    for line in &lines[start..] {
        let trimmed = line.trim();
        if is_stack_line(line) {
            stack_frames += 1;
            if first_frame.is_empty() && trimmed.starts_with("at ") {
                first_frame.push_str(&trimmed.chars().take(100).collect::<String>());
            }
            if trimmed.starts_with("Caused by:") {
                cause.push_str(&trimmed.chars().take(160).collect::<String>());
            }
            continue;
        }
        flush_stack(&mut entries, &mut stack_frames, &mut first_frame, &mut cause);
        // 第三方日志经常自己带时间戳/长 JSON；文本截断沿用旧上限 600，避免单行撑爆。
        let level = classify_plugin_line(trimmed).to_string();
        let body = format!("stderr: {}", clean(trimmed, 600));
        entries.push((level, body));
    }
    flush_stack(&mut entries, &mut stack_frames, &mut first_frame, &mut cause);

    entries
        .into_iter()
        .map(|(level, body)| format!("{mtime}|{level}|plugin/{id}|{body}"))
        .collect()
}

fn read_from(shell_log: Option<&Path>, plugin_root: Option<&Path>, limit: usize) -> String {
    let cap = limit.clamp(20, 1000);
    let mut rows: Vec<(u128, String)> = Vec::new();

    if let Some(shell_path) = shell_log {
        let shell = read_tail(shell_path, MAX_SHELL_LOG);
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

    if let Some(root) = plugin_root {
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
                for line in fold_plugin_stderr(id, mtime, &text) {
                    rows.push((mtime, line));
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

/// 读原生日志尾巴：shell.log + 每个插件的 `<id>.stderr.log`（最多 limit 行）。
pub fn read(limit: usize) -> String {
    read_from(
        APP_DATA.get().map(|p| p.join("logs").join("shell.log")).as_deref(),
        PLUGIN_ROOT.get().map(|p| p.as_path()),
        limit,
    )
}

fn clear_in(app_data: Option<&Path>, plugin_root: Option<&Path>) {
    if let Some(app) = app_data {
        let shell = app.join("logs").join("shell.log");
        if shell.exists() {
            let _ = truncate_file(&shell);
        }
    }
    if let Some(root) = plugin_root {
        if let Ok(rd) = fs::read_dir(root) {
            for ent in rd.flatten() {
                let dir = ent.path();
                if !dir.is_dir() {
                    continue;
                }
                let id = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if id.is_empty() {
                    continue;
                }
                let stderr = dir.join(format!("{id}.stderr.log"));
                if stderr.is_file() {
                    let _ = truncate_file(&stderr);
                }
            }
        }
    }
}

/// 清空原生产生的日志文件（shell.log 与各插件 stderr.log）。
pub fn clear() {
    clear_in(
        APP_DATA.get().map(|p| p.as_path()),
        PLUGIN_ROOT.get().map(|p| p.as_path()),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "meow-hostlog-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn plugin_stderr_folds_stack_and_keeps_debug_info() {
        let text = "\
D/UrlChecker: URL available: http://www.example.com
[spider] result {\"ok\":1}
[api] /api/proxy/image failed: java.net.UnknownHostException: img.test.com
\tat ApiServer.handleImage(ApiServer.java:1)
\tat java.base/java.lang.Thread.run(Unknown Source)
Caused by: java.io.IOException: CreateProcess error=2, 系统找不到指定的文件
\tat java.base/java.lang.ProcessImpl.create(Native Method)
";
        let rows = fold_plugin_stderr("apiserver", 123, text);
        assert_eq!(rows.len(), 3, "debug + spider + exception folded: {:?}", rows);
        assert!(rows[0].contains("|info|plugin/apiserver|stderr: D/UrlChecker"));
        assert!(rows[1].contains("|info|plugin/apiserver|stderr: [spider] result"));
        assert!(rows[2].contains("|warn|plugin/apiserver|stderr: [api] /api/proxy/image failed"));
        assert!(rows[2].contains("堆栈折叠 4 行"));
        assert!(rows[2].contains("Caused by"));
        assert!(!rows.iter().any(|r| r.contains("|warn|plugin/apiserver|stderr: at ")));
    }

    #[test]
    fn plugin_stderr_marks_real_errors_only() {
        let rows = fold_plugin_stderr("x", 1, "ERROR boom\nnormal line\nWARN slow\n");
        assert!(rows[0].contains("|error|"));
        assert!(rows[1].contains("|info|"));
        assert!(rows[2].contains("|warn|"));
    }

    #[test]
    fn clear_truncates_shell_and_plugin_stderr() {
        let root = temp_dir("clear");
        let app = root.join("app");
        let plugins = root.join("plugins");
        fs::create_dir_all(app.join("logs")).unwrap();
        fs::create_dir_all(plugins.join("apiserver")).unwrap();
        let shell = app.join("logs").join("shell.log");
        let stderr = plugins.join("apiserver").join("apiserver.stderr.log");
        fs::write(&shell, "old shell\n").unwrap();
        fs::write(&stderr, "old stderr\n").unwrap();
        clear_in(Some(&app), Some(&plugins));
        assert!(fs::read_to_string(&shell).unwrap().is_empty());
        assert!(fs::read_to_string(&stderr).unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_rotates_oversized_stderr() {
        let root = temp_dir("rotate");
        let path = root.join("apiserver.stderr.log");
        fs::write(&path, vec![b'x'; (MAX_PLUGIN_STDERR + 1) as usize]).unwrap();
        prepare_stderr_log(&path);
        assert!(!path.exists());
        assert!(root.join("apiserver.stderr.log.old").exists());
        let _ = fs::remove_dir_all(&root);
    }
}