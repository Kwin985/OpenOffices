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
//!   sheet-cli merge <xlsx> <sheet> <A1:B2>   合并区域
//!   sheet-cli unmerge <xlsx> <sheet> <A1:B2> 取消相交的合并
//!   sheet-cli rangecopy <xlsx> <源sheet> <源A1> <目标sheet> <目标左上> [all|values|formats] [adjust]  复制区域（adjust=平移公式相对引用）
//!   sheet-cli rowset <xlsx> <sheet> <start> <count|-> <height|-> <hidden:1|0|->
//!   sheet-cli colset <xlsx> <sheet> <start> <count|-> <width|-> <hidden:1|0|->
//!   sheet-cli note <xlsx> <sheet> <cell> <正文> [作者]   写批注
//!   sheet-cli notes <xlsx> <sheet> [range]             列批注
//!   sheet-cli link <xlsx> <sheet> <cell> <url> [tip]    外链
//!   sheet-cli linkloc <xlsx> <sheet> <cell> <表名!A1> [tip]
//!   sheet-cli links <xlsx> <sheet> [range]              列超链接
//!   sheet-cli dvset <xlsx> <sheet> <range> <type> <f1> [f2|-] [optionsJSON]
//!   sheet-cli dvs <xlsx> <sheet> [range]                列数据验证
//!   sheet-cli dvclear <xlsx> <sheet> <range>            清数据验证
//!   sheet-cli cfadd <xlsx> <sheet> <range> <ruleJSON>   加条件格式
//!   sheet-cli cfs <xlsx> <sheet> [range]                列条件格式
//!   sheet-cli cfclear <xlsx> <sheet> <range>            清条件格式
//!   sheet-cli printget <xlsx> <sheet>                   读打印设置
//!   sheet-cli printset <xlsx> <sheet> <patchJSON>       增量改打印设置
//!   sheet-cli printclear <xlsx> <sheet>                 清打印设置
//!   sheet-cli new <xlsx> [表名1,表名2]                   从零建工作簿并存盘
//!   sheet-cli exportcsv <xlsx> <sheet> <out.csv>        单表导出 CSV
//!   sheet-cli cell <xlsx> <sheet> <A1>                  单格详情
//!   sheet-cli namedef <xlsx> <name> <value> [sheet|-] [optionsJSON]  定义命名区域
//!   sheet-cli names <xlsx>                             列命名区域
//!   sheet-cli namedel <xlsx> <name> [sheet|-]          删命名区域
//!   sheet-cli freezeget <xlsx> <sheet>                 读冻结窗格
//!   sheet-cli freezeset <xlsx> <sheet> <rows> [cols]   设冻结窗格
//!   sheet-cli freezeclear <xlsx> <sheet>               清冻结窗格
//!   sheet-cli filterget <xlsx> <sheet>                 读自动筛选
//!   sheet-cli filterset <xlsx> <sheet> <A1> [columnsJSON]  设自动筛选
//!   sheet-cli filterclear <xlsx> <sheet>               清自动筛选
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
        fail("用法: sheet-cli <commands|functions|info|recalc|read|set|write|format|clear|replace|merge|unmerge|rangecopy|rowset|colset|note|notes|link|linkloc|links|dvset|dvs|dvclear|cfadd|cfs|cfclear|printget|printset|printclear|new|exportcsv|cell|namedef|names|namedel|freezeget|freezeset|freezeclear|filterget|filterset|filterclear|addsheet|renamesheet|delsheet|dupsheet|movesheet|eval|sort|filter|flash|mcp> [参数]");
    }
    let out: Result<Value, cmd::CmdError> = match args[0].as_str() {
        // new <文件> [表名1,表名2]：从零建工作簿并立即存盘
        "new" if args.len() >= 2 => {
            let mut s = cmd::Session {
                workbook: Default::default(),
                path: None,
                dirty: false,
            };
            let mut params = json!({ "path": args[1] });
            if let Some(names) = args.get(2) {
                let list: Vec<Value> = names
                    .split(',')
                    .map(|x| x.trim())
                    .filter(|x| !x.is_empty())
                    .map(|x| json!(x))
                    .collect();
                params["sheets"] = json!(list);
            }
            let r = cmd::execute(&mut s, "workbook.create", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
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
            let styles = args.get(4).map(|x| x.eq_ignore_ascii_case("styles")).unwrap_or(false);
            cmd::execute(
                &mut s,
                "range.read",
                &json!({ "sheet": args[2], "range": args[3], "styles": styles }),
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
            // v0.426：第 5 个参数可选，是公式所在格的 A1 地址（如 C5）——
            // ROW()/COLUMN() 无参、CELL 缺省引用、INDIRECT 的 R1C1 相对坐标靠它。
            let mut params = json!({ "sheet": args[2], "formula": args[3] });
            if let Some(cell) = args.get(4) {
                params["cell"] = json!(cell);
            }
            cmd::execute(&mut s, "formula.eval", &params)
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
        // format <文件> <sheet> <range> <样式JSON>：区域格式，字段缺省不动、null 清除，写后存回文件
        "format" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let style: Value = serde_json::from_str(&args[4]).unwrap_or_else(|e| {
                fail(&format!("样式不是合法 JSON: {e}"));
            });
            // 先铺样式再盖 sheet/range：样式里若也带了同名键，命令行参数说了算
            let mut params = match style {
                Value::Object(map) => Value::Object(map),
                _ => fail("样式必须是 JSON 对象，如 {\"bold\":true}"),
            };
            if let Some(dst) = params.as_object_mut() {
                dst.insert("sheet".into(), json!(args[2]));
                dst.insert("range".into(), json!(args[3]));
            }
            let r = cmd::execute(&mut s, "range.format", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // clear <文件> <sheet> <range> [what]：清扫区域，what 缺省 all
        "clear" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let what = args.get(4).map(|s| s.as_str()).unwrap_or("all");
            let r = cmd::execute(
                &mut s,
                "range.clear",
                &json!({ "sheet": args[2], "range": args[3], "what": what }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // replace <文件> <sheet> <range> <find> <replace> [matchCase] [wholeCell] [inFormulas]
        "replace" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let flag = |i: usize| {
                args.get(i)
                    .map(|x| x == "1" || x.eq_ignore_ascii_case("true"))
                    .unwrap_or(false)
            };
            let r = cmd::execute(
                &mut s,
                "range.replace",
                &json!({
                    "sheet": args[2], "range": args[3],
                    "find": args[4], "replace": args[5],
                    "matchCase": flag(6), "wholeCell": flag(7), "inFormulas": flag(8),
                }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // merge <文件> <sheet> <range>：合并区域，存盘在后
        "merge" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "range.merge", &json!({ "sheet": args[2], "range": args[3] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // unmerge <文件> <sheet> <range>：取消与区域相交的合并
        "unmerge" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "range.unmerge", &json!({ "sheet": args[2], "range": args[3] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // rangecopy <文件> <源sheet> <源A1> <目标sheet> <目标左上> [all|values|formats] [adjust]：复制区域，写后存回
        "rangecopy" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let mut params = json!({
                "sheet": args[2],
                "range": args[3],
                "toSheet": args[4],
                "to": args[5],
            });
            if let Some(what) = args.get(6) {
                params["what"] = json!(what);
            }
            // v0.392：第 7 参 adjust（或 1/true）→ 按位移平移公式相对引用
            if let Some(a) = args.get(7) {
                if a == "adjust" || a == "1" || a.eq_ignore_ascii_case("true") {
                    params["adjust"] = json!(true);
                }
            }
            let r = cmd::execute(&mut s, "range.copy", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // rowset <文件> <sheet> <start> <count|-> <height|-> <hidden:1|0|->
        "rowset" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            params["start"] = json!(args[3].parse::<u64>().unwrap_or_else(|_| fail("start 必须是整数")));
            if args[4] != "-" {
                params["count"] = json!(args[4].parse::<u64>().unwrap_or_else(|_| fail("count 必须是整数")));
            }
            if args[5] != "-" {
                params["height"] = json!(args[5].parse::<f64>().unwrap_or_else(|_| fail("height 必须是数字")));
            }
            if let Some(h) = args.get(6) {
                if h != "-" {
                    params["hidden"] = json!(h == "1" || h.eq_ignore_ascii_case("true"));
                }
            }
            let r = cmd::execute(&mut s, "rows.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // colset <文件> <sheet> <start> <count|-> <width|-> <hidden:1|0|->
        "colset" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            params["start"] = json!(args[3].parse::<u64>().unwrap_or_else(|_| fail("start 必须是整数")));
            if args[4] != "-" {
                params["count"] = json!(args[4].parse::<u64>().unwrap_or_else(|_| fail("count 必须是整数")));
            }
            if args[5] != "-" {
                params["width"] = json!(args[5].parse::<f64>().unwrap_or_else(|_| fail("width 必须是数字")));
            }
            if let Some(h) = args.get(6) {
                if h != "-" {
                    params["hidden"] = json!(h == "1" || h.eq_ignore_ascii_case("true"));
                }
            }
            let r = cmd::execute(&mut s, "cols.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // note <文件> <sheet> <cell> <正文> [作者]：写批注
        "note" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2], "cell": args[3], "text": args[4] });
            if let Some(a) = args.get(5) {
                params["author"] = json!(a);
            }
            let r = cmd::execute(&mut s, "note.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // notes <文件> <sheet> [range]：列批注
        "notes" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            if let Some(rg) = args.get(3) {
                params["range"] = json!(rg);
            }
            cmd::execute(&mut s, "note.list", &params)
        }
        // link <文件> <sheet> <cell> <url> [tip]：外链
        "link" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2], "cell": args[3], "url": args[4] });
            if let Some(t) = args.get(5) {
                params["tip"] = json!(t);
            }
            let r = cmd::execute(&mut s, "link.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // linkloc <文件> <sheet> <cell> <表名!A1> [tip]：本簿内跳转
        "linkloc" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2], "cell": args[3], "location": args[4] });
            if let Some(t) = args.get(5) {
                params["tip"] = json!(t);
            }
            let r = cmd::execute(&mut s, "link.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // links <文件> <sheet> [range]：列超链接
        "links" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            if let Some(rg) = args.get(3) {
                params["range"] = json!(rg);
            }
            cmd::execute(&mut s, "link.list", &params)
        }
        // dvset <文件> <sheet> <range> <type> <f1> [f2|-] [optionsJSON]
        "dvset" if args.len() >= 6 => {
            let mut s = open(&args[1]);
            let mut params = match args.get(7) {
                Some(raw) => match serde_json::from_str::<Value>(raw) {
                    Ok(Value::Object(map)) => Value::Object(map),
                    Ok(_) => fail("options 必须是 JSON 对象"),
                    Err(e) => fail(&format!("options 不是合法 JSON: {e}")),
                },
                None => json!({}),
            };
            params["sheet"] = json!(args[2]);
            params["range"] = json!(args[3]);
            params["type"] = json!(args[4]);
            params["f1"] = json!(args[5]);
            if let Some(f2) = args.get(6) {
                if f2 != "-" {
                    params["f2"] = json!(f2);
                }
            }
            let r = cmd::execute(&mut s, "validation.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // dvs <文件> <sheet> [range]：列数据验证
        "dvs" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            if let Some(rg) = args.get(3) {
                params["range"] = json!(rg);
            }
            cmd::execute(&mut s, "validation.list", &params)
        }
        // dvclear <文件> <sheet> <range>：清相交的数据验证
        "dvclear" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(
                &mut s,
                "validation.clear",
                &json!({ "sheet": args[2], "range": args[3] }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // cfadd <文件> <sheet> <range> <ruleJSON>：加条件格式
        "cfadd" if args.len() >= 5 => {
            let mut s = open(&args[1]);
            let mut params = match serde_json::from_str::<Value>(&args[4]) {
                Ok(Value::Object(map)) => Value::Object(map),
                Ok(_) => fail("规则必须是 JSON 对象"),
                Err(e) => fail(&format!("规则不是合法 JSON: {e}")),
            };
            params["sheet"] = json!(args[2]);
            params["range"] = json!(args[3]);
            let r = cmd::execute(&mut s, "condfmt.add", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // cfs <文件> <sheet> [range]：列条件格式
        "cfs" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            if let Some(rg) = args.get(3) {
                params["range"] = json!(rg);
            }
            cmd::execute(&mut s, "condfmt.list", &params)
        }
        // cfclear <文件> <sheet> <range>：清条件格式
        "cfclear" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(
                &mut s,
                "condfmt.clear",
                &json!({ "sheet": args[2], "range": args[3] }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // printget <文件> <sheet>：读打印设置
        "printget" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "print.get", &json!({ "sheet": args[2] }))
        }
        // printset <文件> <sheet> <patchJSON>：增量改打印设置
        "printset" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let mut params = match serde_json::from_str::<Value>(&args[3]) {
                Ok(Value::Object(map)) => Value::Object(map),
                Ok(_) => fail("打印设置必须是 JSON 对象"),
                Err(e) => fail(&format!("打印设置不是合法 JSON: {e}")),
            };
            params["sheet"] = json!(args[2]);
            let r = cmd::execute(&mut s, "print.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // printclear <文件> <sheet>：清打印设置
        "printclear" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "print.clear", &json!({ "sheet": args[2] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // exportcsv <文件> <sheet> <out.csv>：单表导出 CSV
        "exportcsv" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            cmd::execute(
                &mut s,
                "workbook.exportCsv",
                &json!({ "sheet": args[2], "path": args[3] }),
            )
        }
        // cell <文件> <sheet> <A1>：单格详情
        "cell" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "cell.get", &json!({ "sheet": args[2], "cell": args[3] }))
        }
        // namedef <文件> <name> <value> [sheet|-] [optionsJSON]：定义/替换命名区域
        "namedef" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "name": args[2], "value": args[3] });
            if let Some(sh) = args.get(4) {
                if sh != "-" {
                    params["sheet"] = json!(sh);
                }
            }
            if let Some(extra) = args.get(5) {
                let opt: Value = serde_json::from_str(extra).unwrap_or_else(|e| {
                    fail(&format!("options 不是合法 JSON: {e}"));
                });
                if let Value::Object(map) = opt {
                    for (k, v) in map {
                        params[&k] = v;
                    }
                } else {
                    fail("options 必须是 JSON 对象");
                }
            }
            let r = cmd::execute(&mut s, "name.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // names <文件>：列命名区域
        "names" if args.len() >= 2 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "name.list", &json!({}))
        }
        // namedel <文件> <name> [sheet|-]：删命名区域
        "namedel" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "name": args[2] });
            if let Some(sh) = args.get(3) {
                if sh != "-" {
                    params["sheet"] = json!(sh);
                }
            }
            let r = cmd::execute(&mut s, "name.delete", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // freezeget <文件> <sheet>：读冻结窗格
        "freezeget" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "freeze.get", &json!({ "sheet": args[2] }))
        }
        // freezeset <文件> <sheet> <rows> [cols]：设冻结窗格，写后存回
        "freezeset" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let rows: u64 = args[3].parse().unwrap_or_else(|_| fail("rows 必须是非负整数"));
            let cols: u64 = match args.get(4) {
                Some(x) => x.parse().unwrap_or_else(|_| fail("cols 必须是非负整数")),
                None => 0,
            };
            let r = cmd::execute(&mut s, "freeze.set", &json!({
                "sheet": args[2], "rows": rows, "cols": cols
            }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // freezeclear <文件> <sheet>：清冻结窗格
        "freezeclear" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "freeze.clear", &json!({ "sheet": args[2] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // filterget <文件> <sheet>：读自动筛选
        "filterget" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            cmd::execute(&mut s, "filter.get", &json!({ "sheet": args[2] }))
        }
        // filterset <文件> <sheet> <A1> [columnsJSON]：设自动筛选，写后存回
        "filterset" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2], "range": args[3] });
            if let Some(cols) = args.get(4) {
                let v: Value = serde_json::from_str(cols).unwrap_or_else(|e| {
                    fail(&format!("columns 不是合法 JSON: {e}"));
                });
                params["columns"] = v;
            }
            let r = cmd::execute(&mut s, "filter.set", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // filterclear <文件> <sheet>：清自动筛选并放回筛掉的行
        "filterclear" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "filter.clear", &json!({ "sheet": args[2] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // addsheet <文件> [名字] [index]：新建工作表，名字缺省取 SheetN，写后存回
        "addsheet" if args.len() >= 2 => {
            let mut s = open(&args[1]);
            let mut params = json!({});
            if let Some(name) = args.get(2) {
                params["name"] = json!(name);
            }
            if let Some(idx) = args.get(3) {
                let n: u64 = idx.parse().unwrap_or_else(|_| fail("index 必须是整数"));
                params["index"] = json!(n);
            }
            let r = cmd::execute(&mut s, "sheet.add", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // renamesheet <文件> <旧名> <新名>：改名并跟改公式里的表名
        "renamesheet" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(
                &mut s,
                "sheet.rename",
                &json!({ "sheet": args[2], "name": args[3] }),
            );
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // delsheet <文件> <表名>：删除工作表，回悬空公式数
        "delsheet" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let r = cmd::execute(&mut s, "sheet.delete", &json!({ "sheet": args[2] }));
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // dupsheet <文件> <源表> [新名]：复制工作表，名字缺省原名 (2)
        "dupsheet" if args.len() >= 3 => {
            let mut s = open(&args[1]);
            let mut params = json!({ "sheet": args[2] });
            if let Some(name) = args.get(3) {
                params["name"] = json!(name);
            }
            let r = cmd::execute(&mut s, "sheet.duplicate", &params);
            if r.is_ok() {
                if let Err(e) = s.save(None) {
                    fail(&e.to_string());
                }
            }
            r
        }
        // movesheet <文件> <表名> <index>：调整表顺序，写后存回
        "movesheet" if args.len() >= 4 => {
            let mut s = open(&args[1]);
            let n: u64 = args[3].parse().unwrap_or_else(|_| fail("index 必须是整数"));
            let r = cmd::execute(
                &mut s,
                "sheet.move",
                &json!({ "sheet": args[2], "index": n }),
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
                    json!({
                        "name": "session.new",
                        "description": "从零新建工作簿并立即存盘，成功后成为当前会话",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "sheets": { "type": "array", "items": { "type": "string" }, "description": "缺省 [\"Sheet1\"]" }
                            },
                            "required": ["path"]
                        }
                    }),
                ];
                tools.extend(cmd::catalog()
                    .iter()
                    .map(|c| {
                        let required = match c.id {
                            "workbook.info" | "sheet.list" | "commands.list" | "functions.list" => vec![],
                            "range.read" => vec!["sheet", "range"],
                            "range.format" => vec!["sheet", "range"],
                            "range.clear" => vec!["sheet", "range"],
                            "range.copy" => vec!["sheet", "range", "to"],
                            "range.replace" => vec!["sheet", "find"],
                            "range.merge" => vec!["sheet", "range"],
                            "range.unmerge" => vec!["sheet", "range"],
                            "rows.set" => vec!["sheet", "start"],
                            "cols.set" => vec!["sheet", "start"],
                            "note.set" => vec!["sheet", "cell", "text"],
                            "note.list" => vec!["sheet"],
                            "link.set" => vec!["sheet", "cell"],
                            "link.list" => vec!["sheet"],
                            "validation.set" => vec!["sheet", "range", "type", "f1"],
                            "validation.list" => vec!["sheet"],
                            "validation.clear" => vec!["sheet", "range"],
                            "condfmt.add" => vec!["sheet", "range", "kind"],
                            "condfmt.list" => vec!["sheet"],
                            "condfmt.clear" => vec!["sheet", "range"],
                            "print.get" => vec!["sheet"],
                            "print.set" => vec!["sheet"],
                            "print.clear" => vec!["sheet"],
                            "workbook.create" => vec!["path"],
                            "workbook.exportCsv" => vec!["sheet", "path"],
                            "cell.get" => vec!["sheet", "cell"],
                            "name.set" => vec!["name", "value"],
                            "name.delete" => vec!["name"],
                            "freeze.get" => vec!["sheet"],
                            "freeze.set" => vec!["sheet"],
                            "freeze.clear" => vec!["sheet"],
                            "filter.get" => vec!["sheet"],
                            "filter.set" => vec!["sheet", "range"],
                            "filter.clear" => vec!["sheet"],
                            "sheet.rename" => vec!["sheet", "name"],
                            "sheet.delete" => vec!["sheet"],
                            "sheet.duplicate" => vec!["sheet"],
                            "sheet.move" => vec!["sheet", "index"],
                            "cell.set" => vec!["sheet", "cell", "value"],
                            "formula.eval" => vec!["sheet", "formula"],
                            "flash.fill" => vec!["examples", "sources"],
                            "workbook.save" => vec![],
                            _ => vec![],
                        };
                        // v0.376：给读样式与区域格式两枚补真参数面（其余命令仍是宽松空 schema）
                        let properties = match c.id {
                            "range.read" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string" },
                                "styles": { "type": "boolean", "description": "true 时额外返回 styles 矩阵" }
                            }),
                            "range.format" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string" },
                                "bold": { "type": ["boolean", "null"] },
                                "italic": { "type": ["boolean", "null"] },
                                "fontSize": { "type": ["number", "null"], "description": "(0,409]" },
                                "fontName": { "type": ["string", "null"] },
                                "fontColor": { "type": ["string", "null"], "description": "#rrggbb" },
                                "fillColor": { "type": ["string", "null"], "description": "#rrggbb" },
                                "numberFormat": { "type": ["string", "null"] },
                                "horizontalAlign": { "type": ["string", "null"], "description": "left/center/right/justify" },
                                "verticalAlign": { "type": ["string", "null"], "description": "top/middle/bottom" },
                                "wrapText": { "type": ["boolean", "null"] },
                                "border": { "description": "线型字符串或 {style,color} 对象；null 清除" }
                            }),
                            "range.clear" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string" },
                                "what": { "type": "string", "description": "all/contents/formats/comments/hyperlinks，缺省 all" }
                            }),
                            "range.copy" => json!({
                                "sheet": { "type": "string", "description": "源工作表" },
                                "range": { "type": "string", "description": "源区域 A1" },
                                "toSheet": { "type": "string", "description": "目标工作表，缺省与源同表" },
                                "to": { "type": "string", "description": "目标左上格 A1" },
                                "what": { "type": "string", "description": "all/values/formats，缺省 all" },
                                "adjust": { "type": "boolean", "description": "true 时平移公式相对引用（$ 锁定列/行，越界写 #REF!）" }
                            }),
                            "range.replace" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "缺省整张已用区域" },
                                "find": { "type": "string" },
                                "replace": { "type": "string", "description": "缺省空串（删字）" },
                                "matchCase": { "type": "boolean", "description": "缺省 false" },
                                "wholeCell": { "type": "boolean", "description": "缺省 false" },
                                "inFormulas": { "type": "boolean", "description": "缺省 false，只替换字面值" }
                            }),
                            "range.merge" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "至少两格；与已有合并区相交会报错" }
                            }),
                            "range.unmerge" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "取消所有与区域相交的合并" }
                            }),
                            "rows.set" => json!({
                                "sheet": { "type": "string" },
                                "start": { "type": "integer", "description": "1 基行号" },
                                "count": { "type": "integer", "description": "行数，缺省 1" },
                                "height": { "type": "number", "description": "像素高，(0,1000]" },
                                "hidden": { "type": "boolean", "description": "true 隐藏 / false 取消隐藏" }
                            }),
                            "cols.set" => json!({
                                "sheet": { "type": "string" },
                                "start": { "type": "integer", "description": "1 基列号" },
                                "count": { "type": "integer", "description": "列数，缺省 1" },
                                "width": { "type": "number", "description": "像素宽，(0,2000]" },
                                "hidden": { "type": "boolean", "description": "true 隐藏 / false 取消隐藏" }
                            }),
                            "sheet.add" => json!({
                                "name": { "type": "string", "description": "缺省 SheetN；≤31 字，不含 []:*?/\\" },
                                "index": { "type": "integer", "description": "0 基插入位，缺省追加到末尾" }
                            }),
                            "sheet.rename" => json!({
                                "sheet": { "type": "string" },
                                "name": { "type": "string", "description": "新表名；公式里的旧表名会跟着换" }
                            }),
                            "sheet.delete" => json!({
                                "sheet": { "type": "string", "description": "不能删最后一枚表" }
                            }),
                            "sheet.duplicate" => json!({
                                "sheet": { "type": "string" },
                                "name": { "type": "string", "description": "缺省「原名 (2)」" },
                                "index": { "type": "integer", "description": "缺省插在源表之后" }
                            }),
                            "sheet.move" => json!({
                                "sheet": { "type": "string" },
                                "index": { "type": "integer", "description": "0 基目标位" }
                            }),
                            "note.set" => json!({
                                "sheet": { "type": "string" },
                                "cell": { "type": "string", "description": "单格 A1" },
                                "text": { "type": "string", "description": "正文，≤32767 字；同格再写即改" },
                                "author": { "type": "string", "description": "作者，≤255 字" },
                                "width": { "type": "number", "description": "气泡宽 px，(0,1000]" },
                                "height": { "type": "number", "description": "气泡高 px，(0,1000]" },
                                "show": { "type": "boolean", "description": "是否常显气泡" }
                            }),
                            "note.list" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "缺省整张表" }
                            }),
                            "link.set" => json!({
                                "sheet": { "type": "string" },
                                "cell": { "type": "string", "description": "单格 A1" },
                                "url": { "type": "string", "description": "外部地址，≤2083 字；与 location 至少一个" },
                                "location": { "type": "string", "description": "本簿内跳转，如 Sheet1!A1" },
                                "tip": { "type": "string", "description": "悬停提示，≤255 字" }
                            }),
                            "link.list" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "缺省整张表" }
                            }),
                            "validation.set" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "单块 A1 区域" },
                                "type": { "type": "string", "description": "whole/decimal/textLength/list/date/custom" },
                                "op": { "type": "string", "description": "between/notBetween/equal/…；缺省 between（list/custom 不用）" },
                                "f1": { "type": "string", "description": "判定值/列表串/表达式" },
                                "f2": { "type": "string", "description": "between/notBetween 的第二个判定值" },
                                "blank": { "type": "boolean", "description": "是否允许空值" },
                                "dropdown": { "type": "boolean", "description": "仅 list：是否显示下拉箭头" },
                                "errStyle": { "type": "string", "description": "stop/warning/information" },
                                "errTitle": { "type": "string", "description": "≤32 字" },
                                "err": { "type": "string", "description": "≤255 字" },
                                "promptTitle": { "type": "string", "description": "≤32 字" },
                                "prompt": { "type": "string", "description": "≤255 字" }
                            }),
                            "validation.list" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "缺省整张表；按相交过滤" }
                            }),
                            "validation.clear" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "清所有与区域相交的验证" }
                            }),
                            "condfmt.add" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "规则作用的单块 A1 区域" },
                                "kind": { "type": "string", "description": "cell/colorScale/dataBar/iconSet" },
                                "sub": { "type": "string", "description": "cell 专用：number/text/timePeriod/rank/average/uniqueValues/duplicateValues/formula" },
                                "op": { "type": "string", "description": "cell 数值规则的比较符" },
                                "v1": { "description": "第一个判定值，任意 JSON 标量" },
                                "v2": { "description": "between/notBetween 的第二个判定值" },
                                "fmt": { "type": "object", "description": "cell 高亮样式 {bg,cl,bl,it,ul,st,nf,bd,ho,vo}" },
                                "scale": { "type": "array", "description": "colorScale 的色阶 [{color,t,v}]" },
                                "bar": { "type": "object", "description": "dataBar 的 {min,max,pos,neg,grad}" },
                                "iconStyle": { "type": "string", "description": "iconSet 家族名，如 3TrafficLights1" },
                                "icons": { "type": "array", "description": "iconSet 的分档 [{op,t,v}]" },
                                "showValue": { "type": "boolean" },
                                "stop": { "type": "boolean", "description": "命中即停" }
                            }),
                            "condfmt.list" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "缺省整张表；按相交过滤" }
                            }),
                            "condfmt.clear" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "清所有与区域相交的条件格式" }
                            }),
                            "print.get" => json!({
                                "sheet": { "type": "string" }
                            }),
                            "print.set" => json!({
                                "sheet": { "type": "string" },
                                "orientation": { "type": "string", "description": "landscape/portrait" },
                                "paperSize": { "type": "integer", "description": "OOXML paperSize，9=A4" },
                                "scale": { "type": "integer", "description": "10~400；与 fitToPage 二选一" },
                                "fitToPage": { "type": "boolean" },
                                "fitToWidth": { "type": "integer" },
                                "fitToHeight": { "type": "integer" },
                                "pageOrder": { "type": "string", "description": "downThenOver/overThenDown" },
                                "margins": { "type": "object", "description": "top/right/bottom/left/header/footer，英寸" },
                                "hCentered": { "type": "boolean" },
                                "vCentered": { "type": "boolean" },
                                "gridLines": { "type": "boolean" },
                                "printArea": { "type": ["string", "object"], "description": "A1 串或 {startRow…}；null 清除" },
                                "titleRows": { "type": "array", "description": "重复标题行 [起,止]，0 基" },
                                "titleCols": { "type": "array", "description": "重复标题列 [起,止]，0 基" },
                                "header": { "type": "object", "description": "odd/even/first 三槽页眉" },
                                "footer": { "type": "object", "description": "odd/even/first 三槽页脚" }
                            }),
                            "print.clear" => json!({
                                "sheet": { "type": "string" }
                            }),
                            "workbook.create" => json!({
                                "path": { "type": "string", "description": "新工作簿落盘路径" },
                                "sheets": { "type": "array", "items": { "type": "string" }, "description": "缺省 [\"Sheet1\"]；重名/非法名会挡" }
                            }),
                            "workbook.exportCsv" => json!({
                                "sheet": { "type": "string" },
                                "path": { "type": "string", "description": "目标 .csv 路径" }
                            }),
                            "cell.get" => json!({
                                "sheet": { "type": "string" },
                                "cell": { "type": "string", "description": "单格 A1" }
                            }),
                            "name.set" => json!({
                                "name": { "type": "string", "description": "字母/下划线开头，≤255 字；不能像 A1/R1C1" },
                                "value": { "type": "string", "description": "引用或公式，可带前导 =；例 Sheet1!$A$1:$A$5" },
                                "sheet": { "type": ["string", "null"], "description": "作用域表；省略/null 为工作簿级" },
                                "hidden": { "type": "boolean", "description": "名字管理器里隐藏" },
                                "comment": { "type": ["string", "null"], "description": "备注，≤255 字" }
                            }),
                            "name.list" => json!({}),
                            "name.delete" => json!({
                                "name": { "type": "string" },
                                "sheet": { "type": ["string", "null"], "description": "作用域表；省略/null 为工作簿级" }
                            }),
                            "freeze.get" => json!({
                                "sheet": { "type": "string" }
                            }),
                            "freeze.set" => json!({
                                "sheet": { "type": "string" },
                                "rows": { "type": "integer", "description": "冻结顶部行数，0 表示不冻，缺省 0" },
                                "cols": { "type": "integer", "description": "冻结左侧列数，0 表示不冻，缺省 0" }
                            }),
                            "freeze.clear" => json!({
                                "sheet": { "type": "string" }
                            }),
                            "filter.get" => json!({
                                "sheet": { "type": "string" }
                            }),
                            "filter.set" => json!({
                                "sheet": { "type": "string" },
                                "range": { "type": "string", "description": "筛选区 A1，含表头" },
                                "columns": {
                                    "type": "array",
                                    "description": "每列 {col(1 基), list?, blank?, custom?}；同一列 list/custom 二选一",
                                    "items": { "type": "object" }
                                }
                            }),
                            "filter.clear" => json!({
                                "sheet": { "type": "string" }
                            }),
                            _ => json!({}),
                        };
                        json!({
                            "name": c.id,
                            "description": c.label,
                            "inputSchema": {
                                "type": "object",
                                "properties": properties,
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
                // open/save/new 是会话级命令：从参数里取 path 管理 session
                let builtin_open = name == "session.open";
                let builtin_save = name == "session.save";
                let builtin_new = name == "session.new";
                if builtin_new {
                    let mut fresh = cmd::Session {
                        workbook: Default::default(),
                        path: None,
                        dirty: false,
                    };
                    match cmd::execute(&mut fresh, "workbook.create", &arguments) {
                        Ok(v) => match fresh.save(None) {
                            Ok(_) => {
                                let path = v["path"].as_str().unwrap_or("").to_string();
                                session = Some(fresh);
                                json!({
                                    "content": [{ "type": "text", "text": format!("已新建 {path}") }]
                                })
                            }
                            Err(e) => {
                                let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}});
                                let _ = writeln!(stdout, "{}", r);
                                let _ = stdout.flush();
                                continue;
                            }
                        },
                        Err(e) => {
                            let r = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":e.to_string()}});
                            let _ = writeln!(stdout, "{}", r);
                            let _ = stdout.flush();
                            continue;
                        }
                    }
                } else if builtin_open {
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
