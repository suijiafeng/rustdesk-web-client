// SPDX-License-Identifier: AGPL-3.0-only

//! RustDesk UDP rendezvous probes and the kcp-sys transport. The gateway
//! handles RustDesk framing and authentication, exactly as on its TCP path.

use bytes::{Bytes, BytesMut};
use kcp_sys::{
    endpoint::{ConnId, KcpEndpoint},
    packet_def::{KcpPacket, KcpPacketHeader},
    stream::KcpStream,
};
use std::{
    cell::Cell,
    future::Future,
    io,
    mem::size_of,
    net::{Ipv4Addr, SocketAddr},
    process::ExitCode,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    net::UdpSocket,
    runtime::Builder,
    sync::Notify,
    time::{interval, sleep, timeout, MissedTickBehavior},
};

const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
const PUNCH_TIMEOUT: Duration = Duration::from_secs(3);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DATAGRAM: usize = 1500;
const CLOSE_TIMEOUT: Duration = Duration::from_millis(250);

pub fn run(task: impl Future<Output = io::Result<()>>) -> ExitCode {
    let Ok(runtime) = Builder::new_current_thread()
        .max_blocking_threads(4)
        .enable_all()
        .build()
    else {
        return ExitCode::FAILURE;
    };
    let result = runtime.block_on(task);
    // Tokio stdio uses blocking workers. A peer closing with a stdin read
    // pending must also close stdout without waiting for the gateway to write.
    runtime.shutdown_background();
    if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

pub async fn read_address(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<SocketAddr> {
    let mut bytes = [0; 6];
    timeout(HELLO_TIMEOUT, reader.read_exact(&mut bytes)).await??;
    let ip = Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]);
    let port = u16::from_be_bytes([bytes[4], bytes[5]]);
    if port == 0 || ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok((ip, port).into())
}

pub async fn read_payload(
    reader: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> io::Result<Vec<u8>> {
    let len = timeout(HELLO_TIMEOUT, reader.read_u16()).await?? as usize;
    if !(1..=limit).contains(&len) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut payload = vec![0; len];
    timeout(HELLO_TIMEOUT, reader.read_exact(&mut payload)).await??;
    Ok(payload)
}

#[derive(Clone, Copy, PartialEq)]
pub enum Role {
    Connect,
    Accept,
}

// RustDesk 1.5.5 uses 4 bytes of magic and an opaque 64-bit transaction ID.
// On a connected socket, queued NAT replies can still arrive from the old
// destination. Verify both the source and the exact transaction before dialing.
async fn punch(udp: &UdpSocket, peer: SocketAddr, role: Role) -> io::Result<Option<KcpPacket>> {
    let mut request = *b"RDP?00000000";
    request[4..].copy_from_slice(&rand::random::<u64>().to_le_bytes());
    let mut response = request;
    response[3] = b'!';
    let mut retry = interval(Duration::from_millis(60));
    retry.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut buf = [0; MAX_DATAGRAM + 1];
    loop {
        tokio::select! {
            _ = retry.tick() => { let _ = udp.send(&request).await; }
            result = udp.recv_from(&mut buf) => {
                let Ok((size, addr)) = result else {
                    // A connected UDP socket can receive ICMP while the NAT
                    // binding on the other side is still being established.
                    sleep(Duration::from_millis(10)).await;
                    continue;
                };
                if addr != peer || size > MAX_DATAGRAM { continue; }
                let packet = &mut buf[..size];
                if role == Role::Connect && packet == response {
                    return Ok(None);
                }
                if size == request.len() && packet.starts_with(b"RDP?") {
                    packet[3] = b'!';
                    let _ = udp.send(packet).await;
                } else if role == Role::Accept && size >= size_of::<KcpPacketHeader>() {
                    // The listener must keep answering probes until the first SYN.
                    let syn = KcpPacket::from(BytesMut::from(&packet[..]));
                    if syn.header().is_syn() && !syn.header().is_ack() { return Ok(Some(syn)); }
                }
            }
        }
    }
}

/// Pump the two pipe directions independently, maintaining bounded queues in
/// kcp-sys. Dropping any part of the session cancels the other tasks.
pub async fn bridge(
    udp: UdpSocket,
    peer: SocketAddr,
    role: Role,
    mut parent_in: impl AsyncRead + Unpin,
    mut parent_out: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    udp.connect(peer).await?;
    let first = timeout(PUNCH_TIMEOUT, punch(&udp, peer, role)).await??;
    let mut endpoint = KcpEndpoint::new();
    endpoint.run().await;
    let sink = endpoint.input_sender();
    let mut outgoing = endpoint
        .output_receiver()
        .ok_or(io::ErrorKind::BrokenPipe)?;
    if let Some(syn) = first {
        sink.send(syn)
            .await
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
    }
    let peer_fin = Cell::new(None);
    let receive = async {
        let mut buf = [0; MAX_DATAGRAM + 1];
        loop {
            match udp.recv_from(&mut buf).await {
                Ok((len, addr))
                    if addr == peer
                        && (size_of::<KcpPacketHeader>()..=MAX_DATAGRAM).contains(&len) =>
                {
                    let packet = KcpPacket::from(BytesMut::from(&buf[..len]));
                    if role == Role::Connect
                        && packet.header().is_syn()
                        && !packet.header().is_ack()
                    {
                        continue;
                    }
                    if packet.header().is_fin() && !packet.header().is_rst() {
                        peer_fin.set(Some(ConnId::from(&packet)));
                    }
                    sink.send(packet)
                        .await
                        .map_err(|_| io::ErrorKind::BrokenPipe)?;
                }
                Ok(_) => {}
                Err(_) => sleep(Duration::from_millis(10)).await,
            }
        }
    };
    let fin_sent = Notify::new();
    let send = async {
        while let Some(packet) = outgoing.recv().await {
            let fin = packet.header().is_fin();
            if udp.send(&packet.inner()).await.is_err() {
                sleep(Duration::from_millis(10)).await;
            } else if fin {
                fin_sent.notify_one();
            }
        }
        Err(io::ErrorKind::BrokenPipe.into())
    };
    let session = async {
        let connection = match role {
            Role::Connect => endpoint.connect(CONNECT_TIMEOUT, 0, 0, Bytes::new()).await,
            Role::Accept => timeout(CONNECT_TIMEOUT, endpoint.accept()).await?,
        }
        .map_err(io::Error::other)?;
        let stream = KcpStream::new(&endpoint, connection).ok_or(io::ErrorKind::NotConnected)?;
        let (mut peer_in, mut peer_out) = tokio::io::split(stream);
        // On Unix the gateway closes both pipes and signals its child together.
        // Leave the endpoint alive just long enough to send the close packet.
        #[cfg(unix)]
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        #[cfg(unix)]
        let stop = term.recv();
        #[cfg(not(unix))]
        let stop = std::future::pending::<()>();
        let result = tokio::select! {
            _ = stop => Ok(()),
            n = tokio::io::copy(&mut parent_in, &mut peer_out) => n.map(|_| ()),
            // kcp-sys reports BrokenPipe even after draining a graceful FIN.
            // Keep resets and unexpected disconnects visible as failures.
            n = tokio::io::copy(&mut peer_in, &mut parent_out) => match n {
                Err(err) if err.kind() == io::ErrorKind::BrokenPipe
                    && peer_fin.get() == Some(connection) => Ok(()),
                other => other.map(|_| ()),
            },
        };
        drop((peer_in, peer_out));
        let _ = timeout(CLOSE_TIMEOUT, fin_sent.notified()).await;
        result
    };
    tokio::select! {
        result = receive => result,
        result = send => result,
        result = session => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, split, AsyncWriteExt};

    #[tokio::test]
    async fn pipe_headers_are_bounded_and_network_order() {
        let mut input: &[u8] = &[127, 0, 0, 1, 0x52, 0x7c, 0, 2, 10, 20];
        assert_eq!(read_address(&mut input).await.unwrap().port(), 21116);
        assert_eq!(read_payload(&mut input, 128).await.unwrap(), [10, 20]);
        assert!(read_payload(&mut &[0, 0][..], 128).await.is_err());
        assert!(read_payload(&mut &[0, 129][..], 128).await.is_err());
        assert!(read_address(&mut &[127, 0, 0, 1, 0, 0][..]).await.is_err());
        assert!(read_address(&mut &[224, 1, 0, 1, 1, 0][..]).await.is_err());
    }

    async fn loopback() -> UdpSocket {
        UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap()
    }

    #[tokio::test]
    async fn peer_probe_and_unrelated_ack_do_not_complete_the_punch() {
        let client = loopback().await;
        let host = loopback().await;
        let addr = host.local_addr().unwrap();
        client.connect(addr).await.unwrap();
        let dial = punch(&client, addr, Role::Connect);
        let answer = async {
            let mut buf = [0; 32];
            let (size, from) = host.recv_from(&mut buf).await.unwrap();
            assert_eq!(size, 12);
            assert_eq!(&buf[..4], b"RDP?");
            let mut ack = buf[..12].to_vec();
            ack[3] = b'!';
            ack[4] ^= 1;
            host.send_to(&ack, from).await.unwrap();
            host.send_to(b"RDP?12345678", from).await.unwrap();
            loop {
                let (n, _) = host.recv_from(&mut buf).await.unwrap();
                if &buf[..n] == b"RDP!12345678" {
                    break;
                }
            }
            ack[4] ^= 1;
            host.send_to(&ack, from).await.unwrap();
        };
        let (result, _) = timeout(Duration::from_secs(2), async { tokio::join!(dial, answer) })
            .await
            .unwrap();
        assert!(result.unwrap().is_none());
    }

    #[tokio::test]
    async fn kcp_carries_binary_frames_in_both_directions_and_exits_on_pipe_eof() {
        let client = loopback().await;
        let server = loopback().await;
        let (client_addr, server_addr) =
            (client.local_addr().unwrap(), server.local_addr().unwrap());
        let (mut gateway, a) = duplex(4096);
        let (mut host, b) = duplex(4096);
        let (a_in, a_out) = split(a);
        let (b_in, b_out) = split(b);
        let dial = bridge(client, server_addr, Role::Connect, a_in, a_out);
        let listen = bridge(server, client_addr, Role::Accept, b_in, b_out);
        let flow = async move {
            let frame: Vec<u8> = (0..512 * 1024).map(|i| i as u8).collect();
            let mut received = vec![0; frame.len()];
            tokio::try_join!(host.write_all(&frame), gateway.read_exact(&mut received)).unwrap();
            assert_eq!(frame, received);
            gateway.write_all(b"\0input\xff").await.unwrap();
            let mut control = [0; 7];
            host.read_exact(&mut control).await.unwrap();
            assert_eq!(&control, b"\0input\xff");
            // Leave gateway stdin open. Only a FIN from the host ends the dialer.
            host.shutdown().await.unwrap();
            assert_eq!(gateway.read(&mut control).await.unwrap(), 0);
        };
        let (a, b, _) = timeout(Duration::from_secs(8), async {
            tokio::join!(dial, listen, flow)
        })
        .await
        .unwrap();
        a.unwrap();
        b.unwrap();
    }
}
