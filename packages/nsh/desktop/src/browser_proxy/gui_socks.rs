use super::*;
use std::io::{Error, ErrorKind, Result};
use std::net::{Ipv4Addr, Ipv6Addr};

pub(crate) struct GuiSocks {
    pub port: u16,
    pub owners: HashSet<String>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for GuiSocks {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl GuiSocks {
    pub fn bind(rt: &Handle, conn: SavedConnection, tunnel: Option<RelayTunnel>, remote: Option<RemoteTarget>) -> Result<Self> {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let _guard = rt.enter();
        let listener = TcpListener::from_std(listener)?;
        let slot = Arc::new(SessionSlot {
            conn,
            tunnel,
            remote,
            active: AsyncMutex::new(None),
        });
        let task = rt.spawn(async move {
            // Dropping the last owner also closes established connections and pending handshakes.
            let mut clients = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept(), if clients.len() < 64 => {
                        let Ok((socket, _)) = accepted else { break };
                        let slot = slot.clone();
                        clients.spawn(async move { serve_gui_socks(socket, &slot).await });
                    }
                    _ = clients.join_next(), if !clients.is_empty() => {}
                }
            }
        });
        Ok(Self { port, owners: HashSet::new(), task })
    }
}

async fn target(socket: &mut TcpStream) -> Result<(String, u16)> {
    let invalid = || Error::from(ErrorKind::InvalidData);
    if socket.read_u8().await? != 5 { return Err(invalid()); }
    let mut methods = vec![0; socket.read_u8().await? as usize];
    socket.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        socket.write_all(&[5, 255]).await?;
        return Err(invalid());
    }
    socket.write_all(&[5, 0]).await?;
    let mut head = [0; 4];
    socket.read_exact(&mut head).await?;
    if head[..3] != [5, 1, 0] {
        reply(socket, 7).await?;
        return Err(invalid());
    }
    let host = match head[3] {
        1 => Ipv4Addr::from(socket.read_u32().await?).to_string(),
        4 => Ipv6Addr::from(socket.read_u128().await?).to_string(),
        3 => {
            let mut name = vec![0; socket.read_u8().await? as usize];
            socket.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| invalid())?
        }
        _ => {
            reply(socket, 8).await?;
            return Err(invalid());
        }
    };
    let port = socket.read_u16().await?;
    if port == 0 || host.is_empty() || host.contains(['\0', '/', '\\']) {
        reply(socket, 1).await?;
        return Err(invalid());
    }
    Ok((host, port))
}

async fn reply(socket: &mut TcpStream, status: u8) -> Result<()> {
    socket.write_all(&[5, status, 0, 1, 0, 0, 0, 0, 0, 0]).await
}

pub(super) async fn serve_gui_socks(mut socket: TcpStream, slot: &SessionSlot) -> Result<()> {
    let (host, port) = tokio::time::timeout(HANDSHAKE_TIMEOUT, target(&mut socket)).await??;
    // Leave DNS resolution to the target Host, including localhost and intranet names.
    let upstream = match open_target_stream(slot, &host, port).await {
        Ok(stream) => stream,
        Err(error) => {
            reply(&mut socket, 5).await?;
            return Err(Error::other(error));
        }
    };
    reply(&mut socket, 0).await?;
    pump_raw_tcp(socket, upstream, Vec::new()).await.map_err(Error::other)
}
