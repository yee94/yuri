//! Sidecar and benchmarking entrypoint.
//!
//! `--ndjson` reads `{"id", "method", "params"}` lines and answers each with
//! `{"id", "result"}` or `{"id", "error": {"message"}}`.

use std::io::{self, BufRead, Write};
use std::panic::catch_unwind;
use std::process::ExitCode;

use serde::Deserialize;
use serde_json::{Map, Value, json};
use yuri_gateway_native::rpc::dispatch;

const USAGE: &str = "usage: yuri-gateway-native <command>
  version
  fs-find <root> [query] [--limit N] [--type file|directory|all] [--hidden] [--no-gitignore]
  fs-search <root> <query> [--regex] [--case-sensitive] [--max N] [--hidden] [--no-gitignore]
  git-status <dir>
  git-diff-summary <dir> [--staged]
  git-worktrees <dir>
  --ndjson";

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

fn respond(line: &str) -> Value {
    let request: Request = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(error) => {
            return json!({ "id": null, "error": { "message": format!("invalid request: {error}") } });
        }
    };
    let result = catch_unwind(|| dispatch(&request.method, request.params))
        .unwrap_or_else(|_| Err("native panic".into()));
    match result {
        Ok(result) => json!({ "id": request.id, "result": result }),
        Err(message) => json!({ "id": request.id, "error": { "message": message } }),
    }
}

fn serve_ndjson() -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        writeln!(stdout, "{}", respond(&line))?;
        stdout.flush()?;
    }
    Ok(())
}

fn command_params(command: &str, args: &[String]) -> Result<Value, String> {
    let (positional_names, required): (&[&str], usize) = match command {
        "version" => (&[], 0),
        "fs-find" => (&["root", "query"], 1),
        "fs-search" => (&["root", "query"], 2),
        "git-status" | "git-diff-summary" | "git-worktrees" => (&["dir"], 1),
        _ => return Err(USAGE.into()),
    };
    let mut params = Map::new();
    let mut positional = 0;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let mut number = || {
            args.next()
                .and_then(|value| value.parse::<usize>().ok())
                .ok_or_else(|| format!("{arg} needs a number"))
        };
        let (key, value) = match (command, arg.as_str()) {
            ("fs-find", "--limit") => ("limit", json!(number()?)),
            ("fs-search", "--max") => ("maxMatches", json!(number()?)),
            ("fs-find", "--type") => ("type", json!(args.next().ok_or("--type needs a value")?)),
            ("fs-search", "--regex") => ("regex", json!(true)),
            ("fs-search", "--case-sensitive") => ("caseSensitive", json!(true)),
            ("fs-find" | "fs-search", "--hidden") => ("includeHidden", json!(true)),
            ("fs-find" | "fs-search", "--no-gitignore") => ("respectGitignore", json!(false)),
            ("git-diff-summary", "--staged") => ("staged", json!(true)),
            (_, value) => {
                let name = positional_names.get(positional).ok_or(USAGE)?;
                positional += 1;
                (*name, json!(value))
            }
        };
        params.insert(key.to_owned(), value);
    }
    if positional < required {
        return Err(USAGE.into());
    }
    Ok(Value::Object(params))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some((command, rest)) = args.split_first() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    if command == "--ndjson" {
        return match serve_ndjson() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("ndjson transport failed: {error}");
                ExitCode::FAILURE
            }
        };
    }
    let params = match command_params(command, rest) {
        Ok(params) => params,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match dispatch(command, params).and_then(|result| {
        writeln!(io::stdout(), "{result}").map_err(|e| e.to_string())
    }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
