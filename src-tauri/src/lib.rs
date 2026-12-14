use notify::{RecursiveMode, Watcher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(serde::Serialize)]
struct GitOut {
    code: i32,
    stdout: String,
    stderr: String,
}

fn cmd(program: &str) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

fn run_git(cwd: &str, args: &[String], stdin: Option<&str>, seq_editor: Option<&str>) -> Result<GitOut, String> {
    if !Path::new(cwd).is_dir() {
        return Err(format!("Pasta não existe: {cwd}"));
    }
    let mut c = cmd("git");
    c.current_dir(cwd)
        // --no-optional-locks: status não regrava o index, senão o watcher entra em loop
        .args(["--no-optional-locks", "-c", "core.quotepath=false", "-c", "color.ui=false"])
        .args(args)
        // nunca abrir editor (o core.editor do usuário é o VS Code --wait) nem prompt de terminal
        .env("GIT_EDITOR", "true")
        // o rebase interativo do app troca o "true" por um comando que copia o roteiro montado na tela
        .env("GIT_SEQUENCE_EDITOR", seq_editor.unwrap_or("true"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| format!("git não encontrado: {e}"))?;
    if let Some(input) = stdin {
        child.stdin.take().unwrap().write_all(input.as_bytes()).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok(GitOut {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

#[tauri::command]
async fn git(cwd: String, args: Vec<String>, stdin: Option<String>, seq_editor: Option<String>) -> Result<GitOut, String> {
    tauri::async_runtime::spawn_blocking(move || run_git(&cwd, &args, stdin.as_deref(), seq_editor.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// Conteúdo de um blob em bytes (preview de imagens). Chega no JS como ArrayBuffer, sem passar por texto.
#[tauri::command]
async fn blob(cwd: String, spec: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = cmd("git")
            .current_dir(&cwd)
            .args(["--no-optional-locks", "cat-file", "blob", &spec])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("git não encontrado: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(tauri::ipc::Response::new(out.stdout))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Arquivo da pasta de trabalho em bytes (preview da imagem ainda não commitada).
#[tauri::command]
async fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Grava texto num arquivo (conflito resolvido no app, roteiro do rebase interativo).
#[tauri::command]
async fn write_file(path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, content).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// GitHub CLI com o login que já existe no PC (lista de repositórios para clonar).
#[tauri::command]
async fn gh(args: Vec<String>, cwd: Option<String>) -> Result<GitOut, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut c = cmd("gh");
        if let Some(d) = &cwd {
            c.current_dir(d); // gh pr checkout roda git na pasta do repositório
        }
        let out = c
            .args(&args)
            .env("GH_PROMPT_DISABLED", "1")
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .output()
            .map_err(|_| "GitHub CLI (gh) não encontrado. Instale com: winget install GitHub.cli".to_string())?;
        Ok(GitOut {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Merge/rebase/cherry-pick/revert em andamento (lê o git-dir, que muda em worktrees).
#[tauri::command]
async fn repo_state(cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = run_git(&cwd, &["rev-parse".into(), "--absolute-git-dir".into()], None, None)?;
        if out.code != 0 {
            return Err(out.stderr);
        }
        let dir = PathBuf::from(out.stdout.trim());
        let state = [
            ("rebase-merge", "rebase"),
            ("rebase-apply", "rebase"),
            ("MERGE_HEAD", "merge"),
            ("CHERRY_PICK_HEAD", "cherry-pick"),
            ("REVERT_HEAD", "revert"),
        ]
        .iter()
        .find(|(f, _)| dir.join(f).exists())
        .map(|(_, s)| s.to_string())
        .unwrap_or_default();
        Ok(state)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Default)]
struct WatchState(Mutex<Option<notify::RecommendedWatcher>>);

/// Vigia a pasta do repo e emite "repo-changed" no máximo a cada 300 ms.
#[tauri::command]
fn watch(app: tauri::AppHandle, state: tauri::State<WatchState>, path: String) -> Result<(), String> {
    let pending = Arc::new(AtomicBool::new(false));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        let relevant = ev.paths.iter().any(|p| {
            let s = p.to_string_lossy().replace('\\', "/");
            if s.ends_with(".lock") {
                return false;
            }
            match s.find("/.git/") {
                Some(i) => {
                    let rest = &s[i + 6..];
                    !(rest.starts_with("objects") || rest.starts_with("logs") || rest.starts_with("fsmonitor"))
                }
                None => true,
            }
        });
        if relevant && !pending.swap(true, Ordering::SeqCst) {
            let app = app.clone();
            let pending = pending.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                pending.store(false, Ordering::SeqCst);
                let _ = app.emit("repo-changed", ());
            });
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(Path::new(&path), RecursiveMode::Recursive).map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = Some(watcher); // substitui (e para) o watcher anterior
    Ok(())
}

/// Repositórios git até 2 níveis abaixo de `root`.
#[tauri::command]
fn find_repos(root: String) -> Vec<String> {
    fn walk(dir: &Path, depth: u8, out: &mut Vec<String>) {
        if dir.join(".git").exists() {
            out.push(dir.to_string_lossy().into_owned());
            return;
        }
        if depth == 0 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                walk(&e.path(), depth - 1, out);
            }
        }
    }
    let mut out = vec![];
    walk(Path::new(&root), 2, &mut out);
    out.sort();
    out
}

/// Symlinks/junctions dentro de uma worktree. `git worktree remove` poderia apagar o conteúdo
/// para onde elas apontam, então o app recusa remover enquanto existirem.
#[tauri::command]
fn worktree_links(path: String) -> Vec<String> {
    fn walk(dir: &Path, depth: u8, out: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let name = e.file_name();
            if ft.is_symlink() {
                out.push(e.path().to_string_lossy().into_owned());
            } else if ft.is_dir() && depth > 0 && name != ".git" && name != "node_modules" {
                walk(&e.path(), depth - 1, out);
            }
        }
    }
    let mut out = vec![];
    walk(Path::new(&path), 5, &mut out);
    out
}

/// Remove só os links (nunca o conteúdo para onde apontam).
#[tauri::command]
fn remove_links(paths: Vec<String>) -> Result<(), String> {
    for p in paths {
        let meta = std::fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
        if !meta.file_type().is_symlink() {
            return Err(format!("Não é link: {p}"));
        }
        // junction/symlink de pasta sai com remove_dir; symlink de arquivo com remove_file
        std::fs::remove_dir(&p).or_else(|_| std::fs::remove_file(&p)).map_err(|e| format!("{p}: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn append_gitignore(repo: String, line: String) -> Result<(), String> {
    let path = Path::new(&repo).join(".gitignore");
    let cur = std::fs::read_to_string(&path).unwrap_or_default();
    if cur.lines().any(|l| l.trim() == line.trim()) {
        return Ok(());
    }
    let sep = if cur.is_empty() || cur.ends_with('\n') { "" } else { "\n" };
    std::fs::write(&path, format!("{cur}{sep}{line}\n")).map_err(|e| e.to_string())
}

/// Abre a pasta (ou arquivo, no VS Code) no VS Code ou num terminal.
#[tauri::command]
fn open_in(app: String, path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err(format!("Pasta não existe: {path}"));
    }
    let res = match app.as_str() {
        "code" => cmd("cmd").args(["/c", "code", &path]).spawn(),
        // sem CREATE_NO_WINDOW: aqui a janela é o objetivo
        "terminal" => Command::new("wt")
            .args(["-d", &path])
            .spawn()
            .or_else(|_| Command::new("powershell").arg("-NoExit").current_dir(&path).spawn()),
        _ => return Err(format!("app desconhecido: {app}")),
    };
    res.map(|_| ()).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(WatchState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            git,
            gh,
            blob,
            read_file,
            write_file,
            repo_state,
            watch,
            open_in,
            find_repos,
            worktree_links,
            remove_links,
            append_gitignore
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
