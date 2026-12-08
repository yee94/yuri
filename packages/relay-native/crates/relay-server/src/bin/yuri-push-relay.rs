use std::io::{self, Write};
use std::process::ExitCode;

use serde_json::json;
use tokio::sync::oneshot;
use yuri_relay_server::config::{
    PUSH_HELP_TEXT, build_push_config, collect_env, format_http_url, parse_push_args,
    resolve_push_healthcheck_target,
};
use yuri_relay_server::healthcheck::run_healthcheck;
use yuri_relay_server::push::BoundPushServer;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn write_json_stdout(val: &serde_json::Value) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{val}");
    let _ = out.flush();
}

fn emit_error(json_mode: bool, msg: &str) {
    if json_mode {
        write_json_stdout(&json!({ "status": "error", "error": msg }));
    } else {
        let _ = writeln!(io::stderr(), "{msg}");
    }
}

async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT handler");
        tokio::select! {
            _ = sigterm.recv() => {}
            _ = sigint.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let raw_json = argv.iter().any(|a| a == "--json");

    let parsed = match parse_push_args(&argv) {
        Ok(p) => p,
        Err(err) => {
            emit_error(raw_json, &err);
            return ExitCode::from(1);
        }
    };

    if parsed.help {
        if parsed.json {
            write_json_stdout(&json!({ "status": "ok", "help": PUSH_HELP_TEXT }));
        } else {
            println!("{PUSH_HELP_TEXT}");
        }
        return ExitCode::SUCCESS;
    }

    if parsed.version {
        if parsed.json {
            write_json_stdout(&json!({ "status": "ok", "version": VERSION }));
        } else {
            println!("{VERSION}");
        }
        return ExitCode::SUCCESS;
    }

    let env = collect_env();

    if parsed.healthcheck {
        let (host, port) = match resolve_push_healthcheck_target(&parsed, &env) {
            Ok(target) => target,
            Err(err) => {
                emit_error(parsed.json, &err);
                return ExitCode::from(1);
            }
        };
        if run_healthcheck(&host, port).await {
            if parsed.json {
                write_json_stdout(&json!({ "status": "ok" }));
            }
            return ExitCode::SUCCESS;
        }
        if parsed.json {
            write_json_stdout(&json!({ "status": "error", "error": "healthcheck failed" }));
        }
        return ExitCode::from(1);
    }

    let config = match build_push_config(&parsed, &env, false) {
        Ok(c) => c,
        Err(err) => {
            emit_error(parsed.json, &err);
            return ExitCode::from(1);
        }
    };

    let server = match BoundPushServer::bind(&config).await {
        Ok(s) => s,
        Err(err) => {
            emit_error(parsed.json, &err);
            return ExitCode::from(1);
        }
    };

    let bound_port = server.local_addr.port();
    let url = format_http_url(&config.host, bound_port);

    if parsed.json {
        write_json_stdout(&json!({
            "status": "ok",
            "url": url,
            "host": config.host,
            "port": bound_port,
        }));
    } else if !parsed.quiet {
        println!("Push relay listening at {url}");
    }

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        wait_shutdown_signal().await;
        let _ = shutdown_tx.send(());
    });

    server.serve(shutdown_rx).await;
    ExitCode::SUCCESS
}
