#[path = "../src-tauri/src/plugin_host_lock.rs"]
mod plugin_host_lock;

use std::path::Path;
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() == 3 {
        return if plugin_host_lock::acquire(Path::new(&args[2])).is_ok() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    let path = Path::new("src-tauri/target").join(format!("plugin-lock-test-{}", std::process::id()));
    let first = plugin_host_lock::acquire(&path).expect("first process could not acquire lock");
    let child = || Command::new(std::env::current_exe().unwrap())
        .arg("child").arg(&path).status().expect("could not start second process");
    assert!(!child().success(), "second process acquired an active lock");
    drop(first);
    assert!(child().success(), "second process could not acquire a released lock");
    std::fs::remove_file(path.join("plugin-host.lock")).unwrap();
    std::fs::remove_dir(path).unwrap();
    ExitCode::SUCCESS
}
