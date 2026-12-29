// SPDX-License-Identifier: AGPL-3.0-only
#![cfg(target_os = "linux")]

use std::{
    fs,
    io::Write,
    net::UdpSocket,
    process::{Command, Stdio},
    time::Duration,
};

#[test]
fn udp_probe_runs_with_bounded_resources() {
    let server = UdpSocket::bind("127.0.0.1:0").unwrap();
    server
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_rustdesk-udp-kcp"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input.write_all(&[127, 0, 0, 1]).unwrap();
    input
        .write_all(&server.local_addr().unwrap().port().to_be_bytes())
        .unwrap();
    input.write_all(&[0, 1, 42]).unwrap();
    // Receiving the first probe means startup and resource setup are complete.
    let probe = server.recv_from(&mut [0u8; 8]);
    let limits = fs::read_to_string(format!("/proc/{}/limits", child.id()));
    drop(input);
    let _ = child.kill();
    child.wait().unwrap();
    assert_eq!(probe.unwrap().0, 1);
    let limits = limits.unwrap();
    for (name, maximum) in [
        ("Max open files", 64),
        ("Max core file size", 0),
        ("Max address space", 256 * 1024 * 1024),
    ] {
        let row = limits.lines().find_map(|s| s.strip_prefix(name)).unwrap();
        let mut values = row.split_whitespace();
        for _ in 0..2 {
            assert!(
                values.next().unwrap().parse::<u64>().unwrap() <= maximum,
                "{name}: {row}"
            );
        }
    }
}
