use std::io::{self, Write};
use std::process::ExitCode;

use serde_json::json;
use tokio::sync::oneshot;
use yuri_relay_server::config::{
    ParsedPushArgs, RELAY_HELP_TEXT, build_push_config, build_relay_config, collect_env,
    format_ws_url, has_push_apns_env, parse_relay_args, resolve_relay_healthcheck_target,
};
use yuri_relay_server::healthcheck::run_healthcheck;
use yuri_relay_server::push::PushRelayService;
use yuri_relay_server::relay::BoundRelayServer;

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

    let parsed = match parse_relay_args(&argv) {
        Ok(p) => p,
        Err(err) => {
            emit_error(raw_json, &err);
            return ExitCode::from(1);
        }
    };

    if parsed.help {
        if parsed.json {
            write_json_stdout(&json!({ "status": "ok", "help": RELAY_HELP_TEXT }));
        } else {
            println!("{RELAY_HELP_TEXT}");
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
        let (host, port) = match resolve_relay_healthcheck_target(&parsed, &env) {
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

    let config = match build_relay_config(&parsed, &env) {
        Ok(c) => c,
        Err(err) => {
            emit_error(parsed.json, &err);
            return ExitCode::from(1);
        }
    };

    let push_service = if has_push_apns_env(&env) {
        let push_cfg = match build_push_config(&ParsedPushArgs::default(), &env, true) {
            Ok(c) => c,
            Err(err) => {
                emit_error(parsed.json, &err);
                return ExitCode::from(1);
            }
        };
        match PushRelayService::new(&push_cfg, false) {
            Ok(svc) => Some(svc),
            Err(err) => {
                emit_error(parsed.json, &err);
                return ExitCode::from(1);
            }
        }
    } else {
        None
    };

    let combined_push = push_service.is_some();

    let server = match BoundRelayServer::bind(&config, push_service).await {
        Ok(s) => s,
        Err(err) => {
            emit_error(parsed.json, &err);
            return ExitCode::from(1);
        }
    };

    let bound_port = server.local_addr.port();
    let ws_url = format_ws_url(&config.host, bound_port, &config.path);
    let url = config.public_url.as_deref().unwrap_or(&ws_url);

    if parsed.json {
        let mut payload = json!({
            "status": "ok",
            "url": url,
            "host": config.host,
            "port": bound_port,
            "path": config.path,
        });
        if combined_push {
            payload["push"] = json!(true);
        }
        write_json_stdout(&payload);
    } else if !parsed.quiet {
        println!("Relay listening at {url}");
        if combined_push {
            println!("Push relay mounted at /v1/push/*");
        }
    }

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        wait_shutdown_signal().await;
        let _ = shutdown_tx.send(());
    });

    server.serve(shutdown_rx).await;
    ExitCode::SUCCESS
}
