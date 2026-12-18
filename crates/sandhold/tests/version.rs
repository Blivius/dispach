//! `--version` is what each release path checks it shipped, so it must print the crate's version.

use std::process::Command;

#[test]
fn version_prints_the_crate_version() {
    let out = Command::new(env!("CARGO_BIN_EXE_sandhold"))
        .arg("--version")
        .output()
        .expect("sandhold runs");
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!("sandhold {}\n", env!("CARGO_PKG_VERSION"))
    );
}
