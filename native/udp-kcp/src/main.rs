// SPDX-License-Identifier: AGPL-3.0-only

//! One private pipe, one UDP socket and one session. The gateway supplies an IPv4
//! endpoint and a u16-prefixed TestNatRequest. It checks the raw response and
//! sends the approved peer endpoint. After that both pipes carry BytesCodec data.

use rustdesk_udp_kcp::{bridge, read_address, read_payload, run, Role};
use std::{io, net::Ipv4Addr, time::Duration};
use tokio::{
    io::{stdin, stdout, AsyncWriteExt},
    net::UdpSocket,
    time::{interval, timeout, MissedTickBehavior},
};

const MAX_REPLY: usize = 1500;

// Limit only this helper, before opening any sockets or starting worker threads.
// A lower limit inherited from the service manager must survive unchanged.
#[cfg(unix)]
fn limit_resources() -> io::Result<()> {
    for (resource, ceiling) in [
        (libc::RLIMIT_CORE, 0),
        (libc::RLIMIT_NOFILE, 64),
        #[cfg(target_os = "linux")]
        (libc::RLIMIT_AS, 256 * 1024 * 1024),
    ] {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: the resource constants and live rlimit pointer use the native ABI.
        if unsafe { libc::getrlimit(resource, &mut limit) } != 0 {
            return Err(io::Error::last_os_error());
        }
        limit.rlim_cur = limit.rlim_cur.min(ceiling);
        limit.rlim_max = limit.rlim_max.min(ceiling);
        // SAFETY: the kernel only reads this initialized struct during the call.
        if unsafe { libc::setrlimit(resource, &limit) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

async fn discover(
    udp: &UdpSocket,
    server: std::net::SocketAddr,
    request: &[u8],
) -> io::Result<Vec<u8>> {
    let mut response = [0; MAX_REPLY + 1];
    let mut retry = interval(Duration::from_millis(100));
    retry.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = retry.tick() => { udp.send_to(request, server).await?; }
            result = udp.recv_from(&mut response) => {
                let (size, source) = result?;
                if source == server && (1..=MAX_REPLY).contains(&size) {
                    return Ok(response[..size].to_vec());
                }
            }
        }
    }
}

async fn gateway() -> io::Result<()> {
    if std::env::args_os().len() != 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let (mut input, mut output) = (stdin(), stdout());
    let server = read_address(&mut input).await?;
    let request = read_payload(&mut input, 128).await?;
    let udp = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
    let response = timeout(Duration::from_secs(1), discover(&udp, server, &request)).await??;
    output.write_u16(response.len() as u16).await?;
    output.write_all(&response).await?;
    output.flush().await?;

    // Rebinding here would invalidate the NAT mapping that hbbs just reported.
    let peer = read_address(&mut input).await?;
    bridge(udp, peer, Role::Connect, input, output).await
}

fn main() -> std::process::ExitCode {
    #[cfg(unix)]
    if limit_resources().is_err() {
        return std::process::ExitCode::FAILURE;
    }
    run(gateway())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn nat_probe_retries_on_same_port_and_filters_wrong_sources() {
        let bind = (Ipv4Addr::LOCALHOST, 0);
        let udp = UdpSocket::bind(bind).await.unwrap();
        let server = UdpSocket::bind(bind).await.unwrap();
        let other = UdpSocket::bind(bind).await.unwrap();
        let probe = discover(&udp, server.local_addr().unwrap(), b"request");
        let reply = async {
            let mut buf = [0; 128];
            let (n, client) = server.recv_from(&mut buf).await.unwrap();
            assert_eq!(&buf[..n], b"request");
            other.send_to(b"unrelated", client).await.unwrap();
            server.send_to(&[], client).await.unwrap();
            server.send_to(&[0; MAX_REPLY + 1], client).await.unwrap();
            let (_, retry_from) = server.recv_from(&mut buf).await.unwrap();
            assert_eq!(client, retry_from);
            server.send_to(b"nat", client).await.unwrap();
        };
        let (response, _) = timeout(Duration::from_secs(2), async { tokio::join!(probe, reply) })
            .await
            .unwrap();
        assert_eq!(response.unwrap(), b"nat");
    }
}
