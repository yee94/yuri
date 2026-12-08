use std::net::Ipv6Addr;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const HEALTHCHECK_TIMEOUT: Duration = Duration::from_secs(3);

/// Probes `GET http://<host>:<port>/healthz` and returns `true` iff HTTP 200 is received.
pub async fn run_healthcheck(host: &str, port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let connect_host = match host {
        "0.0.0.0" | "*" | "" => "127.0.0.1",
        "::" => "::1",
        other => other,
    };
    let host_header = if connect_host.parse::<Ipv6Addr>().is_ok() {
        format!("[{connect_host}]:{port}")
    } else {
        format!("{connect_host}:{port}")
    };

    let fut = async {
        let mut stream = TcpStream::connect((connect_host, port)).await.ok()?;
        let req = format!(
            "GET /healthz HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\nUser-Agent: yuri-healthcheck\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.ok()?;
        let mut buf = [0u8; 256];
        let n = stream.read(&mut buf).await.ok()?;
        if n == 0 {
            return Some(false);
        }
        let header = std::str::from_utf8(&buf[..n]).ok()?;
        let first_line = header.lines().next()?;
        let status = first_line.split_whitespace().nth(1)?;
        Some(status == "200")
    };

    matches!(
        tokio::time::timeout(HEALTHCHECK_TIMEOUT, fut).await,
        Ok(Some(true))
    )
}
