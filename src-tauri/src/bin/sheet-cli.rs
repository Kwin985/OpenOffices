//! sheet-cli —— 表格命令行 / MCP stdio 入口（v0.357）
//!
//! 对标 GridCraft 的 agent-native：表格能力走统一命令注册表，
//! CLI 与 MCP 都调同一个 `sheet_cmd::execute`，GUI 与 CLI 同构。
//!
//! 独立 bin，不进安装包（Tauri 只打主 bin）。
//!
//! 用法：
//!   sheet-cli commands                       列举命令
//!   sheet-cli functions                      列举函数
//!   sheet-cli info <xlsx>                    工作簿信息
//!   sheet-cli read <xlsx> <sheet> <A1:B2>    读区域
//!   sheet-cli set <xlsx> <sheet> <A1> <值>   写单元格
//!   sheet-cli eval <xlsx> <sheet> <公式>     求值公式（公式含空格请整体加引号）
//!   sheet-cli mcp                            MCP stdio server（JSON-RPC 2.0）

use openoffices_lib::sheet_cmd as cmd;
use serde_json::{Value, json};

fn fail(msg: &str) -> ! {
    eprintln!("{msg}");
    std::process::exit(1);
}

fn open(path: &str) -> cmd::Session {
    match cmd::Session::open(path) {
        Ok(s) => s,
        Err(e) => fail(&e.to_string()),
    }
}

fn run_cli() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        fail("用法: sheet-cli <commands|functions|info|recalc|read|set|write|eval|sort|filter|flash|mcp> [参数]");
    }
    let out: Result<Value, cmd::CmdError> = match args[0].as_str() {
        "commands" | "functions" => {
            let mut s = cmd::Session {
                workbook: Default::default(),
                path: None,
                dirty: false,
            };
            let id = if args[0] == "commands" {
                "commands.list"
            } else {
                "functions.list"
            };
            cmd::execute(&mut s, id, &json!({}))
        }
        "info" if args.len() >= 2 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "workbook.info", &json!({}))
        }
        // recalc <文件>：全表重算并把公式结果写回缓存，随后存回文件
        "recalc" if args.len() >= 2 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "workbook.recalc", &json!({}));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        "read" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            cmd::execute(
                &mut s,
                "range.read",
                &json!({ "sheet": args[2], "range": args[3] }),
            )
        }
        "set" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let value: Value = args[4]
                .parse()
                .unwrap_or_else(|_| Value::String(args[4].clone()));
            let r = cmd::execute(
                &mut s,
                "cell.set",
                &json!({ "sheet": args[2], "cell": args[3], "value": value }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        "eval" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            cmd::execute(
                &mut s,
                "formula.eval",
                &json!({ "sheet": args[2], "formula": args[3] }),
            )
        }
        // write <文件> <sheet> <range> <valuesJSON>：批量写区域二维数组，写后存回文件
        "write" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let values: Value = serde_json::from_str(&args[4]).unwrap_or_else(|e| {
                fail(&format!("values 不是合法 JSON: {e}"));
            });
            let r = cmd::execute(
                &mut s,
                "range.write",
                &json!({ "sheet": args[2], "range": args[3], "values": values }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // sort <文件> <sheet> <range> <by> [desc]：按第 by 列（1 基）排序，desc 传 1/true 为降序
        "sort" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let by: Value = args[4].parse().unwrap_or(Value::from(1));
            let desc = args.get(5).map(|d| d == "1" || d.eq_ignore_ascii_case("true")).unwrap_or(false);
            cmd::execute(
                &mut s,
                "range.sort",
                &json!({ "sheet": args[2], "range": args[3], "by": by, "desc": desc }),
            )
        }
        // filter <文件> <sheet> <range> <col> <criteria>：第 col 列（1 基）按条件筛行
        "filter" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let col: Value = args[4].parse().unwrap_or(Value::from(1));
            cmd::execute(
                &mut s,
                "range.filter",
                &json!({ "sheet": args[2], "range": args[3], "col": col, "criteria": args[5] }),
            )
        }
        // flash <例子JSON> <源JSON>：例子 [[源, 填充],...]，源数组 ["...",...]
        "flash" if args.len() >= 3 => {
            let examples: Value = serde_json::from_str(&args[1]).unwrap_or_else(|e| {
                fail(&format!("examples 不是合法 JSON: {e}"));
            });
            let sources: Value = serde_json::from_str(&args[2]).unwrap_or_else(|e| {
                fail(&format!("sources 不是合法 JSON: {e}"));
            });
            let mut s = cmd::Session {
                workbook: Default::default(),
                path: None,
                dirty: false,
            };
            cmd::execute(&mut s, "flash.fill", &json!({ "examples": examples, "sources": sources }))
        }
        other => Err(cmd::CmdError::BadArgs(format!("未知子命令或参数不足: {other}"))),
    };
    match out {
        Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap()),
        Err(e) => fail(&e.to_string()),
    }
}

/// MCP stdio server：手写 JSON-RPC 2.0，零依赖。
/// 暴露 tools/list 与 tools/call；每条请求一行 JSON，每条响应一行 JSON。
fn run_mcp() {
    use std::io::{BufRead, Write};
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut session: Option<cmd::Session> = None;

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                let r = json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}});
                let _ = writeln!(stdout, "{}", r);
                let _ = stdout.flush();
                continue;
            }
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let result: Value = match method {
            "initialize" => json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "openoffices-sheet", "version": "0.357.0" }
            }),
            "tools/list" => {
                // 先 advertise 会话级两枚（Agent 必须先 open 才能调业务命令），再列业务命令
                let mut tools: Vec<Value> = vec![
                    json!({
                        "name": "session.open",
                        "description": "打开 xlsx/ods/csv 工作簿到会话",
                        "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }
                    }),
                    json!({
                        "name": "session.save",
                        "description": "保存当前会话工作簿",
                        "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "required": [] }
                    }),
                ];
                tools.extend(cmd::catalog()
                    .iter()
                    .map(|c| {
                        let required = match c.id {
                            "workbook.info" | "sheet.list" | "commands.list" | "functions.list" => vec![],
                            "range.read" => vec!["sheet", "range"],
                            "cell.set" => vec!["sheet", "cell", "value"],
                            "formula.eval" => vec!["sheet", "formula"],
                            "flash.fill" => vec!["examples", "sources"],
                            "workbook.save" => vec![],
                            _ => vec![],
                        };
                        json!({
                            "name": c.id,
                            "description": c.label,
                            "inputSchema": {
                                "type": "object",
                                "properties": {},
                                "required": required
                            }
                        })
                    })
                    .collect::<Vec<Value>>());
                json!({ "tools": tools })
            }
            "tools/call" => {
                let name = req
                    .get("params")
                    .and_then(|p| p.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let arguments = req
                    .get("params")
                    .and_then(|p| p.get("arguments"))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                // open/save 是会话级命令：从参数里取 path 管理 session
                let builtin_open = name == "session.open";
                let builtin_save = name == "session.save";
                if builtin_open {
                    let path = arguments.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    match cmd::Session::open(path) {
                        Ok(s) => {
                            session = Some(s);
                            json!({ "content": [{ "type": "text", "text": format!("已打开 {path}") }] })
                        }
                        Err(e) => {
                            let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}});
                            let _ = writeln!(stdout, "{}", r);
                            let _ = stdout.flush();
                            continue;
                        }
                    }
                } else if builtin_save {
                    match session.as_mut() {
                        None => {
                            let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"未打开工作簿"}});
                            let _ = writeln!(stdout, "{}", r);
                            let _ = stdout.flush();
                            continue;
                        }
                        Some(s) => {
                            let p = arguments.get("path").and_then(|v| v.as_str());
                            match s.save(p) {
                                Ok(_) => json!({ "content": [{ "type": "text", "text": "saved" }] }),
                                Err(e) => {
                                    let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}});
                                    let _ = writeln!(stdout, "{}", r);
                                    let _ = stdout.flush();
                                    continue;
                                }
                            }
                        }
                    }
                } else if cmd::has_command(name) {
                    match session.as_mut() {
                        None => {
                            let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"请先调用 session.open"}});
                            let _ = writeln!(stdout, "{}", r);
                            let _ = stdout.flush();
                            continue;
                        }
                        Some(s) => match cmd::execute(s, name, &arguments) {
                            Ok(v) => json!({
                                "content": [{ "type": "text", "text": serde_json::to_string(&v).unwrap() }]
                            }),
                            Err(e) => {
                                let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}});
                                let _ = writeln!(stdout, "{}", r);
                                let _ = stdout.flush();
                                continue;
                            }
                        },
                    }
                } else {
                    let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"unknown tool"}});
                    let _ = writeln!(stdout, "{}", r);
                    let _ = stdout.flush();
                    continue;
                }
            }
            "ping" => json!({}),
            _ => {
                let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"method not found"}});
                let _ = writeln!(stdout, "{}", r);
                let _ = stdout.flush();
                continue;
            }
        };
        let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result });
        let _ = writeln!(stdout, "{}", resp);
        let _ = stdout.flush();
    }
}

fn main() {
    let first = std::env::args().nth(1).unwrap_or_default();
    if first == "mcp" {
        run_mcp();
    } else {
        run_cli();
    }
}
