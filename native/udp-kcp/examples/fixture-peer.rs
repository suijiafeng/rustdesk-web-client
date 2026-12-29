// SPDX-License-Identifier: AGPL-3.0-only

//! Loopback-only controlled peer for gateway integration tests.

use rustdesk_udp_kcp::{bridge, read_address, read_payload, run, Role};
use std::{io, net::Ipv4Addr};
use tokio::{
    io::{stdin, stdout, AsyncWriteExt},
    net::UdpSocket,
};

async fn fixture() -> io::Result<()> {
    let (mut input, mut output) = (stdin(), stdout());
    let peer = read_address(&mut input).await?;
    if !peer.ip().is_loopback() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    if std::env::args_os().nth(1).as_deref() == Some("--hbbs".as_ref()) {
        let server = read_address(&mut input).await?;
        if !server.ip().is_loopback() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let punch_sent = read_payload(&mut input, 1500).await?;
        socket.send_to(&punch_sent, server).await?;
    }
    output.write_u16(socket.local_addr()?.port()).await?;
    output.flush().await?;
    bridge(socket, peer, Role::Accept, input, output).await
}

fn main() -> std::process::ExitCode {
    run(fixture())
}
