//! 表格命令注册表（v0.357）——对标 GridCraft 的 agent-native 能力。
//!
//! 本项目是 Tauri + Univer 架构：编辑引擎在前端，Rust 侧只做文件读写。
//! 这一层是纯 Rust 增量：复用 `xlsx::read_xlsx_sync` / `write_xlsx_sync`，
//! 把它们包装成一套「命令 → JSON」的可调用面，供 CLI 与 MCP stdio 驱动，
//! 不碰前端编辑链、不碰五本账、不进安装包（独立 bin 目标）。
//!
//! 设计口径（与 GridCraft 对齐的部分）：
//!   - 每个能力都是一条命令：`CommandSpec { id, label, run }`，id 用点分命名空间。
//!   - 统一入口 `execute(session, id, params) -> Result<Value, CmdError>`。
//!   - `commands.list` 自描述 —— Agent 可先列举再调用。
//!   - `formula.eval` 是轻量求值器：单元格引用 + 四则 + 常用函数，递归展开依赖
//!     并带循环检测（GridCraft 依赖图的最小对标）。
//!
//! 诚实边界：不是 313 条命令、不是 500+ 函数；函数集刻意收窄到可测的十几枚。

use serde_json::{Value, json};
use std::collections::HashSet;

use crate::xlsx::{CellPayload, WorkbookPayload};

// ---------------------------------------------------------------------------
// 错误模型
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum CmdError {
    BadRef(String),
    NoSheet(String),
    BadArgs(String),
    Cycle(String),
    Eval(String),
    Io(String),
}

impl std::fmt::Display for CmdError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            CmdError::BadRef(s) => format!("引用非法: {s}"),
            CmdError::NoSheet(s) => format!("表不存在: {s}"),
            CmdError::BadArgs(s) => format!("参数错误: {s}"),
            CmdError::Cycle(s) => format!("循环引用: {s}"),
            CmdError::Eval(s) => format!("求值失败: {s}"),
            CmdError::Io(s) => format!("IO 失败: {s}"),
        };
        write!(f, "{s}")
    }
}

impl std::error::Error for CmdError {}

// ---------------------------------------------------------------------------
// A1 引用解析（0 基行/列；列 A=0）
// ---------------------------------------------------------------------------

/// "A1" -> (row=0, col=0)。支持绝对符号 `$A$1`；大小写不敏感。
pub fn parse_a1(s: &str) -> Result<(u32, u32), CmdError> {
    let t = s.trim().replace('$', "");
    let mut split = t.len();
    for (i, ch) in t.char_indices() {
        if ch.is_ascii_digit() {
            split = i;
            break;
        }
    }
    if split == 0 || split == t.len() {
        return Err(CmdError::BadRef(s.to_string()));
    }
    let (letters, digits) = t.split_at(split);
    if !letters.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(CmdError::BadRef(s.to_string()));
    }
    let mut col: u32 = 0;
    for b in letters.bytes() {
        col = col
            .checked_mul(26)
            .and_then(|x| x.checked_add((b.to_ascii_uppercase() - b'A' + 1) as u32))
            .ok_or_else(|| CmdError::BadRef(s.to_string()))?;
    }
    let row: u32 = digits
        .parse()
        .map_err(|_| CmdError::BadRef(s.to_string()))?;
    if row == 0 {
        return Err(CmdError::BadRef(s.to_string()));
    }
    Ok((row - 1, col - 1))
}

/// "A1:B2" -> (r1,c1,r2,c2)，自动规范两端顺序。
pub fn parse_range(s: &str) -> Result<(u32, u32, u32, u32), CmdError> {
    if let Some((a, b)) = s.split_once(':') {
        let (r1, c1) = parse_a1(a)?;
        let (r2, c2) = parse_a1(b)?;
        Ok((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)))
    } else {
        let (r, c) = parse_a1(s)?;
        Ok((r, c, r, c))
    }
}

/// (row=0,col=0) -> "A1"
pub fn col_letter(mut c: u32) -> String {
    let mut out = Vec::new();
    loop {
        out.push((b'A' + (c % 26) as u8) as char);
        if c < 26 {
            break;
        }
        c = c / 26 - 1;
    }
    out.iter().rev().collect()
}

pub fn a1_of(r: u32, c: u32) -> String {
    format!("{}{}", col_letter(c), r + 1)
}

// ---------------------------------------------------------------------------
// 轻量公式求值器
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Ref(String),
    Ident(String),
    /// 跨表引用的表名前缀（`Sheet2!A1` 里的 `Sheet2`），后接 Ref/区域。
    SheetName(String),
    Plus,
    Minus,
    Star,
    Slash,
    LParen,
    RParen,
    Comma,
    Colon,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

fn tokenize(src: &str) -> Result<Vec<Tok>, CmdError> {
    let mut out = Vec::new();
    let b = src.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let ch = b[i] as char;
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if ch.is_ascii_digit() || (ch == '.' && i + 1 < b.len() && b[i + 1].is_ascii_digit()) {
            let start = i;
            while i < b.len() && ((b[i] as char).is_ascii_digit() || b[i] == b'.') {
                i += 1;
            }
            let n: f64 = src[start..i]
                .parse()
                .map_err(|_| CmdError::Eval(format!("数字 {} 非法", &src[start..i])))?;
            out.push(Tok::Num(n));
            continue;
        }
        if ch == '"' {
            i += 1;
            let mut s = String::new();
            while i < b.len() && b[i] != b'"' {
                if b[i] == b'\\' && i + 1 < b.len() {
                    i += 1;
                }
                // v0.372：按 UTF-8 码点整体取。此前逐字节 `b[i] as char` 会把中文拆成
                // latin-1 乱码（「无」→ "æ"）；ASCII 单字节路径行为不变。
                let len = match b[i] {
                    0xC0..=0xDF => 2,
                    0xE0..=0xEF => 3,
                    0xF0..=0xF7 => 4,
                    _ => 1,
                };
                let end = (i + len).min(b.len());
                s.push_str(&src[i..end]);
                i = end;
            }
            if i >= b.len() {
                return Err(CmdError::Eval("字符串未闭合".into()));
            }
            i += 1;
            out.push(Tok::Str(s));
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' || ch == '$' || ch == '\'' {
            // 带引号的表名 'Sheet 1'!A1：先把引号内读到闭合，仍当 word 走后续 ! 判定
            let start = i;
            if ch == '\'' {
                i += 1;
                while i < b.len() && b[i] != b'\'' {
                    i += 1;
                }
                if i < b.len() {
                    i += 1; // 吃掉闭合引号
                }
            } else {
                while i < b.len()
                    && ((b[i] as char).is_ascii_alphanumeric()
                        || b[i] == b'_'
                        || b[i] == b'$'
                        || b[i] == b'.')
                {
                    i += 1;
                }
            }
            // 词后紧跟 `!` → 这是跨表引用的表名前缀（Sheet2!A1 / 'Sheet 1'!A1）
            if i < b.len() && b[i] == b'!' {
                let raw = &src[start..i];
                let name = if raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2 {
                    raw[1..raw.len() - 1].replace("''", "'")
                } else {
                    raw.to_string()
                };
                out.push(Tok::SheetName(name));
                i += 1; // 吃掉 `!`
                continue;
            }
            let word = &src[start..i];
            // 纯 A1 引用（可带 $）优先认成 Ref；否则 Ident（函数名）
            let bare = word.replace('$', "");
            if !word.starts_with('\'') && parse_a1(&bare).is_ok() && !bare.contains('.') {
                out.push(Tok::Ref(word.to_string()));
            } else {
                out.push(Tok::Ident(word.to_string()));
            }
            continue;
        }
        let two = if i + 1 < b.len() {
            &src[i..i + 2]
        } else {
            ""
        };
        match two {
            "<=" => {
                out.push(Tok::Le);
                i += 2;
                continue;
            }
            ">=" => {
                out.push(Tok::Ge);
                i += 2;
                continue;
            }
            "<>" => {
                out.push(Tok::Ne);
                i += 2;
                continue;
            }
            _ => {}
        }
        let tok = match ch {
            '+' => Tok::Plus,
            '-' => Tok::Minus,
            '*' => Tok::Star,
            '/' => Tok::Slash,
            '(' => Tok::LParen,
            ')' => Tok::RParen,
            ',' | ';' => Tok::Comma,
            ':' => Tok::Colon,
            '=' => Tok::Eq,
            '<' => Tok::Lt,
            '>' => Tok::Gt,
            _ => return Err(CmdError::Eval(format!("无法识别的字符 {ch}"))),
        };
        out.push(tok);
        i += 1;
    }
    Ok(out)
}

/// 区域实参的形状：起始行列 + 行数列数 + 行优先展平的值。
/// SUMIF/COUNTIF 只用 vals()（展平，行为不变）；查找函数需要形状才知道
/// 「第一列在哪、第 N 行/列是哪一行/列」。
#[derive(Clone)]
struct RangeVal {
    r1: u32,
    c1: u32,
    rows: usize,
    cols: usize,
    vals: Vec<Val>,
}

impl RangeVal {
    /// 区域内 (row, col) 的 0 基位置取值，越界返回 None。
    fn at(&self, row: usize, col: usize) -> Option<&Val> {
        if row < self.rows && col < self.cols {
            self.vals.get(row * self.cols + col)
        } else {
            None
        }
    }
}

/// 函数实参：标量或带形状的区域。保留边界，SUMIF/COUNTIF 才分得清「区域/条件/求和区域」。
#[derive(Clone)]
enum Arg {
    Scalar(Val),
    Range(RangeVal),
}

impl Arg {
    fn vals(&self) -> Vec<Val> {
        match self {
            Arg::Scalar(v) => vec![v.clone()],
            Arg::Range(r) => r.vals.clone(),
        }
    }
    fn scalar(&self) -> Val {
        match self {
            Arg::Scalar(v) => v.clone(),
            Arg::Range(r) => r.vals.first().cloned().unwrap_or(Val::Num(0.0)),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Val {
    Num(f64),
    Str(String),
    Bool(bool),
    Err(String),
}

impl Val {
    fn as_num(&self) -> f64 {
        match self {
            Val::Num(n) => *n,
            Val::Bool(b) => {
                if *b {
                    1.0
                } else {
                    0.0
                }
            }
            Val::Str(s) => s.parse().unwrap_or(0.0),
            Val::Err(_) => 0.0,
        }
    }
    fn text(&self) -> String {
        match self {
            Val::Num(n) => {
                if n.fract() == 0.0 {
                    format!("{}", *n as i64)
                } else {
                    format!("{n}")
                }
            }
            Val::Str(s) => s.clone(),
            Val::Bool(b) => b.to_string(),
            Val::Err(e) => e.clone(),
        }
    }
    fn truthy(&self) -> bool {
        match self {
            Val::Bool(b) => *b,
            Val::Num(n) => *n != 0.0,
            Val::Str(s) => !s.is_empty(),
            Val::Err(_) => false,
        }
    }
    fn to_json(&self) -> Value {
        match self {
            Val::Num(n) => json!(n),
            Val::Str(s) => json!(s),
            Val::Bool(b) => json!(b),
            Val::Err(e) => json!({ "error": e }),
        }
    }
}

/// 取某格的值：有缓存 v 用 v；只有公式 f 则递归求值（带循环检测）。
/// `book` 为整本工作簿（跨表引用需要）；单表调用传 None，遇跨表引用时如实报错。
/// 循环检测 key 带表名——`Sheet1!A1` 与 `Sheet2!A1` 不能混为一格。
fn cell_val(
    book: Option<&crate::xlsx::WorkbookPayload>,
    sheet: &crate::xlsx::SheetPayload,
    r: u32,
    c: u32,
    stack: &mut HashSet<String>,
) -> Result<Val, CmdError> {
    let key = format!("{}!{}", sheet.name, a1_of(r, c));
    if !stack.insert(key.clone()) {
        return Err(CmdError::Cycle(key));
    }
    let cell = sheet.cells.iter().find(|x| x.r == r && x.c == c);
    let out = match cell {
        None => Val::Num(0.0),
        Some(cp) => {
            // 重算优先（对标 GridCraft 依赖图）：有公式就现算，不读 xlsx 里的过时缓存 v。
            // 函数不认识/语法不支持时回落缓存值，保持可读；但循环引用必须如实上抛。
            if let Some(f) = cp.f.as_ref() {
                match eval_opt(f.trim_start_matches('='), book, sheet, stack) {
                    Ok(v) => v,
                    Err(e @ CmdError::Cycle(_)) => {
                        stack.remove(&key);
                        return Err(e);
                    }
                    Err(_) => cp.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0)),
                }
            } else {
                cp.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0))
            }
        }
    };
    stack.remove(&key);
    Ok(out)
}

/// 按表名在整本工作簿里找表；无工作簿上下文或找不到都如实报错。
fn resolve_sheet<'b>(
    book: Option<&'b crate::xlsx::WorkbookPayload>,
    name: &str,
) -> Result<&'b crate::xlsx::SheetPayload, CmdError> {
    let book = book.ok_or_else(|| CmdError::Eval("跨表引用需要工作簿上下文".into()))?;
    book.sheets
        .iter()
        .find(|s| s.name == name)
        .ok_or_else(|| CmdError::NoSheet(name.to_string()))
}

fn json_to_val(v: &Value) -> Val {
    match v {
        Value::Number(n) => Val::Num(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => Val::Str(s.clone()),
        Value::Bool(b) => Val::Bool(*b),
        Value::Null => Val::Num(0.0),
        _ => Val::Str(v.to_string()),
    }
}

struct Parser<'a> {
    toks: Vec<Tok>,
    pos: usize,
    sheet: &'a crate::xlsx::SheetPayload,
    book: Option<&'a crate::xlsx::WorkbookPayload>,
    stack: &'a mut HashSet<String>,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }
    fn eat(&mut self, t: &Tok) -> bool {
        if self.peek() == Some(t) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn expr(&mut self) -> Result<Val, CmdError> {
        let mut lhs = self.comparison()?;
        while matches!(self.peek(), Some(Tok::Eq | Tok::Ne | Tok::Lt | Tok::Le | Tok::Gt | Tok::Ge))
        {
            let op = self.toks[self.pos].clone();
            self.pos += 1;
            let rhs = self.comparison()?;
            let (a, b) = (lhs.as_num(), rhs.as_num());
            let ord = match (&lhs, &rhs) {
                (Val::Str(x), Val::Str(y)) => x.cmp(y) as i32,
                _ => a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal) as i32,
            };
            let r = match op {
                Tok::Eq => ord == 0,
                Tok::Ne => ord != 0,
                Tok::Lt => ord < 0,
                Tok::Le => ord <= 0,
                Tok::Gt => ord > 0,
                Tok::Ge => ord >= 0,
                _ => false,
            };
            lhs = Val::Bool(r);
        }
        Ok(lhs)
    }
    fn comparison(&mut self) -> Result<Val, CmdError> {
        let mut lhs = self.term()?;
        loop {
            if self.eat(&Tok::Plus) {
                let rhs = self.term()?;
                lhs = Val::Num(lhs.as_num() + rhs.as_num());
            } else if self.eat(&Tok::Minus) {
                let rhs = self.term()?;
                lhs = Val::Num(lhs.as_num() - rhs.as_num());
            } else {
                break;
            }
        }
        Ok(lhs)
    }
    fn term(&mut self) -> Result<Val, CmdError> {
        let mut lhs = self.factor()?;
        loop {
            if self.eat(&Tok::Star) {
                let rhs = self.factor()?;
                lhs = Val::Num(lhs.as_num() * rhs.as_num());
            } else if self.eat(&Tok::Slash) {
                let rhs = self.factor()?;
                let d = rhs.as_num();
                lhs = if d == 0.0 {
                    Val::Err("#DIV/0!".into())
                } else {
                    Val::Num(lhs.as_num() / d)
                };
            } else {
                break;
            }
        }
        Ok(lhs)
    }
    fn factor(&mut self) -> Result<Val, CmdError> {
        if self.eat(&Tok::Minus) {
            return Ok(Val::Num(-self.factor()?.as_num()));
        }
        match self.peek().cloned() {
            Some(Tok::Num(n)) => {
                self.pos += 1;
                Ok(Val::Num(n))
            }
            Some(Tok::Str(s)) => {
                self.pos += 1;
                Ok(Val::Str(s))
            }
            Some(Tok::LParen) => {
                self.pos += 1;
                let v = self.expr()?;
                if !self.eat(&Tok::RParen) {
                    return Err(CmdError::Eval("缺少 )".into()));
                }
                Ok(v)
            }
            Some(Tok::Ref(name)) => {
                self.pos += 1;
                if self.eat(&Tok::Colon) {
                    if let Some(Tok::Ref(name2)) = self.peek().cloned() {
                        self.pos += 1;
                        return self.range_val(&name, &name2);
                    }
                    return Err(CmdError::Eval("范围端点非法".into()));
                }
                let (r, c) = parse_a1(&name)?;
                cell_val(self.book, self.sheet, r, c, self.stack)
            }
            // 跨表引用 Sheet2!A1 或区域 Sheet2!A1:B2
            Some(Tok::SheetName(sheet_name)) => {
                self.pos += 1;
                let target = resolve_sheet(self.book, &sheet_name)?;
                // 下一枚必须是 Ref（单格或区域起点）
                let first = match self.peek().cloned() {
                    Some(Tok::Ref(a)) => {
                        self.pos += 1;
                        a
                    }
                    _ => return Err(CmdError::Eval(format!("{sheet_name}! 后缺少单元格引用"))),
                };
                if self.eat(&Tok::Colon) {
                    // 区域：端点可省略表名（Sheet2!A1:B2 的 B2 沿用同表）
                    let second = match self.peek().cloned() {
                        Some(Tok::Ref(b)) => {
                            self.pos += 1;
                            b
                        }
                        _ => return Err(CmdError::Eval("范围端点非法".into())),
                    };
                    let (r1, c1, r2, c2) = parse_range(&format!("{first}:{second}"))?;
                    let mut sum = 0.0;
                    for r in r1..=r2 {
                        for c in c1..=c2 {
                            sum += cell_val(self.book, target, r, c, self.stack)?.as_num();
                        }
                    }
                    return Ok(Val::Num(sum));
                }
                let (r, c) = parse_a1(&first)?;
                cell_val(self.book, target, r, c, self.stack)
            }
            Some(Tok::Ident(name)) => {
                self.pos += 1;
                if self.eat(&Tok::LParen) {
                    self.call(&name)
                } else if name.eq_ignore_ascii_case("TRUE") {
                    Ok(Val::Bool(true))
                } else if name.eq_ignore_ascii_case("FALSE") {
                    Ok(Val::Bool(false))
                } else {
                    Err(CmdError::Eval(format!("未知标识 {name}")))
                }
            }
            _ => Err(CmdError::Eval("表达式不完整".into())),
        }
    }
    fn args(&mut self) -> Result<Vec<Arg>, CmdError> {
        let mut out = Vec::new();
        if self.eat(&Tok::RParen) {
            return Ok(out);
        }
        loop {
            // 范围 A1:B2 保留成一个 Arg::Range（SUMIF/COUNTIF 需要边界），
            // 标量成一个 Arg::Scalar。旧聚合函数用 vals() 展平，行为不变。
            // 跨表区域 Sheet2!A1:B2 同样收成一个 Arg::Range（表名只决定取哪张表）。
            if let Some(Tok::SheetName(sn)) = self.peek().cloned() {
                // 形如 Sheet2!A1[:B2]
                self.pos += 1;
                let target = resolve_sheet(self.book, &sn)?;
                let a = match self.peek().cloned() {
                    Some(Tok::Ref(a)) => {
                        self.pos += 1;
                        a
                    }
                    _ => return Err(CmdError::Eval(format!("{sn}! 后缺少单元格引用"))),
                };
                let (r1, c1, r2, c2) = if self.eat(&Tok::Colon) {
                    let b = match self.peek().cloned() {
                        Some(Tok::Ref(b)) => {
                            self.pos += 1;
                            b
                        }
                        _ => return Err(CmdError::Eval("范围端点非法".into())),
                    };
                    parse_range(&format!("{a}:{b}"))?
                } else {
                    let (r, c) = parse_a1(&a)?;
                    (r, c, r, c)
                };
                let mut vals = Vec::new();
                for r in r1..=r2 {
                    for c in c1..=c2 {
                        vals.push(cell_val(self.book, target, r, c, self.stack)?);
                    }
                }
                out.push(Arg::Range(RangeVal {
                    r1,
                    c1,
                    rows: (r2 - r1 + 1) as usize,
                    cols: (c2 - c1 + 1) as usize,
                    vals,
                }));
            } else if let (Some(Tok::Ref(a)), Some(Tok::Colon)) =
                (self.peek(), self.toks.get(self.pos + 1))
            {
                let a = a.clone();
                self.pos += 2;
                let b = match self.peek().cloned() {
                    Some(Tok::Ref(b)) => {
                        self.pos += 1;
                        b
                    }
                    _ => return Err(CmdError::Eval("范围端点非法".into())),
                };
                let (r1, c1, r2, c2) = parse_range(&format!("{a}:{b}"))?;
                let mut vals = Vec::new();
                for r in r1..=r2 {
                    for c in c1..=c2 {
                        vals.push(cell_val(self.book, self.sheet, r, c, self.stack)?);
                    }
                }
                out.push(Arg::Range(RangeVal {
                    r1,
                    c1,
                    rows: (r2 - r1 + 1) as usize,
                    cols: (c2 - c1 + 1) as usize,
                    vals,
                }));
            } else if matches!(self.peek(), Some(Tok::Ref(_)))
                && matches!(
                    self.toks.get(self.pos + 1),
                    None | Some(Tok::Comma) | Some(Tok::RParen)
                )
            {
                // v0.372：独立的单格引用（后跟 , 或 ) 收尾）收成 1×1 Arg::Range——
                // ROW/COLUMN 需要坐标，scalar()/vals() 取 first 与 Arg::Scalar 等价
                // （老函数不受影响）。A1>0 这类带后续运算符的仍走 expr() 整体解析。
                if let Some(Tok::Ref(a)) = self.peek().cloned() {
                    self.pos += 1;
                    let (r, c) = parse_a1(&a)?;
                    let v = cell_val(self.book, self.sheet, r, c, self.stack)?;
                    out.push(Arg::Range(RangeVal { r1: r, c1: c, rows: 1, cols: 1, vals: vec![v] }));
                }
            } else {
                out.push(Arg::Scalar(self.expr()?));
            }
            if self.eat(&Tok::Comma) {
                continue;
            }
            if !self.eat(&Tok::RParen) {
                return Err(CmdError::Eval("缺少 ) 或 ,".into()));
            }
            break;
        }
        Ok(out)
    }
    fn range_val(&mut self, a: &str, b: &str) -> Result<Val, CmdError> {
        let (r1, c1, r2, c2) = parse_range(&format!("{a}:{b}"))?;
        let mut sum = 0.0;
        for r in r1..=r2 {
            for c in c1..=c2 {
                sum += cell_val(self.book, self.sheet, r, c, self.stack)?.as_num();
            }
        }
        Ok(Val::Num(sum))
    }
    fn call(&mut self, name: &str) -> Result<Val, CmdError> {
        let args = self.args()?;
        let scalars: Vec<Val> = args.iter().map(|a| a.scalar()).collect();
        let nums: Vec<f64> = args.iter().flat_map(|a| a.vals()).map(|v| v.as_num()).collect();
        let n0 = || nums.first().copied().unwrap_or(0.0);
        let s0 = || scalars.first().map(|v| v.text()).unwrap_or_default();
        let u = name.to_ascii_uppercase();
        match u.as_str() {
            // --- 聚合（v0.357 原有，行为不变）---
            "SUM" => Ok(Val::Num(nums.iter().sum())),
            "AVG" | "AVERAGE" => Ok(Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().sum::<f64>() / nums.len() as f64 })),
            "MIN" => Ok(Val::Num(nums.iter().copied().fold(f64::INFINITY, f64::min))),
            "MAX" => Ok(Val::Num(nums.iter().copied().fold(f64::NEG_INFINITY, f64::max))),
            "COUNT" => Ok(Val::Num(nums.len() as f64)),
            "ABS" => Ok(Val::Num(n0().abs())),
            "ROUND" => {
                let f = 10f64.powi(nums.get(1).copied().unwrap_or(0.0) as i32);
                Ok(Val::Num((n0() * f).round() / f))
            }
            "IF" => {
                let cond = scalars.first().map(|v| v.truthy()).unwrap_or(false);
                Ok(scalars.get(if cond { 1 } else { 2 }).cloned().unwrap_or(Val::Num(0.0)))
            }
            "LEN" => Ok(Val::Num(s0().chars().count() as f64)),
            "CONCAT" | "CONCATENATE" => Ok(Val::Str(scalars.iter().map(|v| v.text()).collect::<Vec<_>>().join(""))),

            // --- v0.358 数学（标量）---
            "POWER" => Ok(Val::Num(n0().powf(nums.get(1).copied().unwrap_or(0.0)))),
            "SQRT" => {
                let x = n0();
                Ok(if x < 0.0 { Val::Err("#NUM!".into()) } else { Val::Num(x.sqrt()) })
            }
            "MOD" => {
                let d = nums.get(1).copied().unwrap_or(1.0);
                Ok(if d == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(n0() % d) })
            }
            "INT" => Ok(Val::Num(n0().floor())),

            // --- v0.369 数学（标量 + 区域） ---
            // PI()：圆周率（零参函数）
            "PI" => Ok(Val::Num(std::f64::consts::PI)),
            "EXP" => Ok(Val::Num(n0().exp())),
            // LN 自然对数；非正数报 #NUM!
            "LN" => {
                let x = n0();
                Ok(if x <= 0.0 { Val::Err("#NUM!".into()) } else { Val::Num(x.ln()) })
            }
            // LOG(x, [base])：缺省底 10（Excel 的 LOG10 在此用双参形式覆盖，避开 tokenizer 把 LOG10 误判成 A1 引用）
            "LOG" => {
                let x = n0();
                let base = nums.get(1).copied().unwrap_or(10.0);
                Ok(if x <= 0.0 || base <= 0.0 || base == 1.0 {
                    Val::Err("#NUM!".into())
                } else {
                    Val::Num(x.log(base))
                })
            }
            // CEILING/FLOOR(x, [significance])：向上/向下取到 significance 的倍数，缺省 1
            "CEILING" | "FLOOR" => {
                let x = n0();
                let sig = nums.get(1).copied().unwrap_or(1.0);
                Ok(if sig == 0.0 {
                    Val::Err("#DIV/0!".into())
                } else {
                    let q = x / sig;
                    let r = if u == "CEILING" { q.ceil() } else { q.floor() };
                    Val::Num(r * sig)
                })
            }
            // TRUNC(x, [digits])：向零截断到指定小数位
            "TRUNC" => {
                let x = n0();
                let digits = nums.get(1).copied().unwrap_or(0.0) as i32;
                let f = 10f64.powi(digits);
                Ok(Val::Num((x * f).trunc() / f))
            }
            // ROUNDUP/ROUNDDOWN(x, [digits])：远离零/向零舍入到指定小数位
            "ROUNDUP" | "ROUNDDOWN" => {
                let x = n0();
                let digits = nums.get(1).copied().unwrap_or(0.0) as i32;
                let f = 10f64.powi(digits);
                let scaled = x * f;
                let r = if u == "ROUNDUP" {
                    // 远离零：正数 ceil、负数 floor
                    if scaled >= 0.0 { scaled.ceil() } else { scaled.floor() }
                } else {
                    // 向零：正数 floor、负数 ceil
                    if scaled >= 0.0 { scaled.floor() } else { scaled.ceil() }
                };
                Ok(Val::Num(r / f))
            }
            // SIGN(x)：符号（-1/0/1）。注意 Rust 的 signum 把 +0.0 当正数返回 1.0，
            // 与 Excel SIGN(0)=0 不符，故显式判零。
            "SIGN" => {
                let x = n0();
                Ok(Val::Num(if x == 0.0 {
                    0.0
                } else if x > 0.0 {
                    1.0
                } else {
                    -1.0
                }))
            }
            // PRODUCT(...)：连乘；空集返回 0
            "PRODUCT" => Ok(Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().product() })),
            // SUMSQ(...)：平方和
            "SUMSQ" => Ok(Val::Num(nums.iter().map(|x| x * x).sum())),
            // QUOTIENT(num, den)：整数商（向零取整）；den=0 报 #DIV/0!
            "QUOTIENT" => {
                let den = nums.get(1).copied().unwrap_or(0.0);
                Ok(if den == 0.0 {
                    Val::Err("#DIV/0!".into())
                } else {
                    Val::Num((n0() / den).trunc())
                })
            }
            // GCD/LCM(a, b, ...)：非负整数；负数报 #NUM!，空集返回 0
            "GCD" | "LCM" => {
                if nums.iter().any(|x| *x < 0.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let ints: Vec<u64> = nums.iter().map(|x| x.floor() as u64).collect();
                if ints.is_empty() {
                    return Ok(Val::Num(0.0));
                }
                let gcd2 = |a: u64, b: u64| {
                    let (mut a, mut b) = (a, b);
                    while b != 0 {
                        let t = b;
                        b = a % b;
                        a = t;
                    }
                    a
                };
                let acc = if u == "GCD" {
                    ints.iter().copied().fold(0, gcd2)
                } else {
                    ints.iter()
                        .copied()
                        .fold(1, |acc, x| if acc == 0 || x == 0 { 0 } else { acc / gcd2(acc, x) * x })
                };
                Ok(Val::Num(acc as f64))
            }

            // --- v0.358 文本（标量）---
            "UPPER" => Ok(Val::Str(s0().to_uppercase())),
            "LOWER" => Ok(Val::Str(s0().to_lowercase())),
            "TRIM" => Ok(Val::Str(s0().split_whitespace().collect::<Vec<_>>().join(" "))),
            "LEFT" => {
                let n = nums.get(1).copied().unwrap_or(1.0).max(0.0) as usize;
                Ok(Val::Str(s0().chars().take(n).collect()))
            }
            "RIGHT" => {
                let n = nums.get(1).copied().unwrap_or(1.0).max(0.0) as usize;
                let s = s0();
                let len = s.chars().count();
                Ok(Val::Str(s.chars().skip(len.saturating_sub(n)).collect()))
            }
            "MID" => {
                // Excel MID 起点 1 基；这里按字符计
                let start = nums.get(1).copied().unwrap_or(1.0).max(1.0) as usize - 1;
                let len = nums.get(2).copied().unwrap_or(0.0).max(0.0) as usize;
                Ok(Val::Str(s0().chars().skip(start).take(len).collect()))
            }

            // --- v0.364 文本（查找/替换/拼接）---
            // FIND(needle, haystack, [start])：区分大小写，1 基位置，找不到 #VALUE!
            "FIND" | "SEARCH" => {
                let needle = scalars.first().map(|v| v.text()).unwrap_or_default();
                let hay = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let start = scalars.get(2).map(|v| v.as_num()).unwrap_or(1.0).max(1.0) as usize;
                // 跳过 start-1 个字符再找，偏移量按字符回算成 1 基
                let tail: String = hay.chars().skip(start - 1).collect();
                let found = if u == "FIND" {
                    tail.find(&needle)
                } else {
                    // SEARCH 不区分大小写：两边同时小写化再找（ASCII 场景成立，已记边界）
                    tail.to_lowercase().find(&needle.to_lowercase())
                };
                Ok(match found {
                    Some(byte_off) => Val::Num((start - 1 + tail[..byte_off].chars().count() + 1) as f64),
                    None => Val::Err("#VALUE!".into()),
                })
            }
            // SUBSTITUTE(text, old, new, [instance])：给 instance 只换第 N 个，否则全换
            "SUBSTITUTE" => {
                let text = scalars.first().map(|v| v.text()).unwrap_or_default();
                let old = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let new = scalars.get(2).map(|v| v.text()).unwrap_or_default();
                if old.is_empty() {
                    return Ok(Val::Str(text));
                }
                let instance = scalars.get(3).map(|v| v.as_num()).filter(|n| *n >= 1.0);
                let out = match instance {
                    None => text.replace(&old, &new),
                    Some(n) => {
                        // 只替换第 n 个匹配：逐个扫描替换
                        let mut count = 0usize;
                        let target = n as usize;
                        let mut result = String::new();
                        let mut rest = text.as_str();
                        loop {
                            if let Some(pos) = rest.find(&old) {
                                count += 1;
                                result.push_str(&rest[..pos]);
                                if count == target {
                                    result.push_str(&new);
                                } else {
                                    result.push_str(&old);
                                }
                                rest = &rest[pos + old.len()..];
                            } else {
                                result.push_str(rest);
                                break;
                            }
                        }
                        result
                    }
                };
                Ok(Val::Str(out))
            }
            // REPLACE(old_text, start_num, num_chars, new_text)：1 基起点按字符替换
            "REPLACE" => {
                let text = scalars.first().map(|v| v.text()).unwrap_or_default();
                let start = scalars.get(1).map(|v| v.as_num()).unwrap_or(1.0).max(1.0) as usize;
                let nchars = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0).max(0.0) as usize;
                let new = scalars.get(3).map(|v| v.text()).unwrap_or_default();
                let head: String = text.chars().take(start - 1).collect();
                let tail: String = text.chars().skip(start - 1 + nchars).collect();
                Ok(Val::Str(format!("{head}{new}{tail}")))
            }
            // REPT(text, n)：重复 n 次；n<0 报 #VALUE!，结果超 32767 字符按 Excel 上限截断
            "REPT" => {
                let text = s0();
                let n = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                if n < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let n = n as usize;
                if text.is_empty() || n == 0 {
                    return Ok(Val::Str(String::new()));
                }
                let times = n.min(32767 / text.chars().count().max(1));
                Ok(Val::Str(text.repeat(times)))
            }
            // EXACT(text1, text2)：区分大小写的相等比较
            "EXACT" => {
                let a = scalars.first().map(|v| v.text()).unwrap_or_default();
                let b = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                Ok(Val::Bool(a == b))
            }
            // TEXTJOIN(delimiter, ignore_empty, text1, [text2], ...)：可接区域，展平后按分隔符连接
            "TEXTJOIN" => {
                let delim = scalars.first().map(|v| v.text()).unwrap_or_default();
                let ignore_empty = scalars.get(1).map(|v| v.truthy()).unwrap_or(true);
                let parts: Vec<String> = args
                    .iter()
                    .skip(2)
                    .flat_map(|a| a.vals())
                    .map(|v| v.text())
                    .filter(|s| !(ignore_empty && s.is_empty()))
                    .collect();
                Ok(Val::Str(parts.join(&delim)))
            }
            // T(value)：值是文本则返回它，否则返回空串（Excel T 语义）
            "T" => Ok(Val::Str(match scalars.first() {
                Some(Val::Str(s)) => s.clone(),
                _ => String::new(),
            })),

            // --- v0.365 日期（Excel 1900 序列号，纯算法不读系统时钟）---
            // DATE(year, month, day)：返回序列号；月份可越界（Excel 会把 13 月滚到次年）。
            "DATE" => {
                let y = args.first().map(|a| a.scalar().as_num()).unwrap_or(1900.0) as i32;
                let m = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(1.0) as i64;
                let d = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(1.0) as i64;
                // 归一化月份（Excel 允许 month 超 12 或 <=0）
                let (y2, m0) = (y as i64 + (m - 1).div_euclid(12), ((m - 1).rem_euclid(12) + 1) as u32);
                // 日也可越界：从该月 1 号加 (d-1) 天
                let dim = days_in_month(y2 as i32, m0) as i64;
                let total_days = d - 1;
                let (yy, mm, dd) = if total_days >= 0 && total_days < dim {
                    (y2 as i32, m0, (total_days + 1) as u32)
                } else {
                    // 溢出到下/上个月：按日偏移换算
                    let base = days_from_civil(y2 as i32, m0, 1);
                    civil_from_days(base + total_days)
                };
                Ok(ymd_to_serial(yy, mm, dd).map(Val::Num).unwrap_or(Val::Err("#VALUE!".into())))
            }
            // YEAR/MONTH/DAY(serial)：拆序列号
            "YEAR" | "MONTH" | "DAY" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                Ok(match serial_to_ymd(serial) {
                    Some((y, m, d)) => Val::Num(match u.as_str() {
                        "YEAR" => y as f64,
                        "MONTH" => m as f64,
                        _ => d as f64,
                    }),
                    None => Val::Err("#NUM!".into()),
                })
            }
            // WEEKDAY(serial, [type])：默认 1=周日..7=周六；type=2 时 1=周一..7=周日。
            "WEEKDAY" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let typ = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(1.0) as i32;
                match serial_to_ymd(serial) {
                    Some((y, m, d)) => {
                        // 1970-01-01 是周四。计算该日距 1970-01-01 的天数，取 mod 7。
                        let days = days_from_civil(y, m, d) - days_from_civil(1970, 1, 1);
                        // 1970-01-01 周四 → Excel 默认口径（周日=1）是 5。
                        let sun1 = ((days % 7 + 7) % 7 + 4) % 7 + 1; // 0..6 -> 1..7，周日=1
                        let val = if typ == 2 {
                            if sun1 == 1 { 7 } else { sun1 - 1 } // 周一=1..周日=7
                        } else {
                            sun1
                        };
                        Ok(Val::Num(val as f64))
                    }
                    None => Ok(Val::Err("#NUM!".into())),
                }
            }
            // DAYS(end, start)：两日期相差天数（end - start）
            "DAYS" => {
                let end = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let start = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                Ok(Val::Num(end.floor() - start.floor()))
            }
            // DATEDIF(start, end, unit)：Y/M/D 整年/整月/整日差
            "DATEDIF" => {
                let start = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let end = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let unit = args.get(2).map(|a| a.scalar().text().to_uppercase()).unwrap_or_default();
                let (s, e) = (serial_to_ymd(start), serial_to_ymd(end));
                match (s, e) {
                    (Some((sy, sm, sd)), Some((ey, em, ed))) if end.floor() >= start.floor() => {
                        let total_days = (end.floor() - start.floor()) as f64;
                        match unit.as_str() {
                            "D" => Ok(Val::Num(total_days)),
                            "Y" => {
                                let mut yrs = ey - sy;
                                if (em, ed) < (sm, sd) { yrs -= 1; }
                                Ok(Val::Num(yrs.max(0) as f64))
                            }
                            "M" => {
                                let mut months = (ey - sy) * 12 + em as i32 - sm as i32;
                                if ed < sd { months -= 1; }
                                Ok(Val::Num(months.max(0) as f64))
                            }
                            _ => Ok(Val::Err("#NUM!".into())),
                        }
                    }
                    _ => Ok(Val::Err("#NUM!".into())),
                }
            }
            // EDATE(serial, months)：加 N 个月（保留日，月末夹取）
            "EDATE" | "EOMONTH" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let months = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0) as i64;
                match serial_to_ymd(serial) {
                    Some((y, m, d)) => {
                        let total = (y as i64) * 12 + (m as i64 - 1) + months;
                        let ny = total.div_euclid(12) as i32;
                        let nm = (total.rem_euclid(12) + 1) as u32;
                        let nd = if u == "EOMONTH" {
                            days_in_month(ny, nm)
                        } else {
                            d.min(days_in_month(ny, nm))
                        };
                        Ok(ymd_to_serial(ny, nm, nd).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
                    }
                    None => Ok(Val::Err("#NUM!".into())),
                }
            }

            // --- v0.373 日期时间族补全（TODAY/NOW 读本地时钟，其余纯算法）---
            // TIME(hour, minute, second)：日内小数序列号。总秒数对 86400 取模
            // （Excel TIME(27,0,0)=3 点），负值 #NUM!。
            "TIME" => {
                let h = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let m = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let s = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let total = h * 3600.0 + m * 60.0 + s;
                if total < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((total as i64 % 86400) as f64 / 86400.0))
            }
            // HOUR/MINUTE/SECOND(serial)：拆日内小数部分。秒数先取整对齐 Excel
            // 的舍入口径（0.5 恰好一半时进位）；负序列号 #NUM!。
            "HOUR" | "MINUTE" | "SECOND" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if serial < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let total_sec = ((serial - serial.floor()) * 86400.0).round() as i64;
                Ok(Val::Num(match u.as_str() {
                    "HOUR" => (total_sec / 3600) as f64,
                    "MINUTE" => (total_sec / 60 % 60) as f64,
                    _ => (total_sec % 60) as f64,
                }))
            }
            // TODAY()/NOW()：读本地时钟（易变函数按调用时刻现算，无缓存语义）。
            // 时区经 chrono Local；日期部分口径与 DATE 一致（ymd_to_serial 已含
            // >=1900-03-01 的 +1 修正）。
            "TODAY" | "NOW" => {
                use chrono::{Datelike, Timelike};
                let now = chrono::Local::now();
                let d = now.date_naive();
                let serial = ymd_to_serial(d.year(), d.month(), d.day()).unwrap_or(0.0);
                let time = if u == "NOW" {
                    let t = now.time();
                    (t.num_seconds_from_midnight() as f64 + t.nanosecond() as f64 / 1e9) / 86400.0
                } else {
                    0.0
                };
                Ok(Val::Num(serial + time))
            }
            // WEEKNUM(serial, [type])：年内第几周。type 1=周日起算（默认）、2=周一起算、
            // 11..17=周一..周日（17 与 1 等价）。第 1 周 = 1/1 所在周。
            // 公式：week = floor((doy + dow_jan1) / 7) + 1，dow_jan1 是 1/1 在该口径
            // 下的周内序数（0 基）。已在 2026 年 1 月样例上对齐 Excel。
            "WEEKNUM" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let typ = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(1.0) as i32;
                let start_dow: i64 = match typ {
                    1 | 17 => 0,                                       // 周日
                    2 | 11 => 1,                                       // 周一
                    12 => 2,                                           // 周二
                    13 => 3,                                           // 周三
                    14 => 4,                                           // 周四
                    15 => 5,                                           // 周五
                    16 => 6,                                           // 周六
                    _ => return Ok(Val::Err("#NUM!".into())),
                };
                match serial_to_ymd(serial) {
                    Some((y, m, d)) => {
                        let jan1 = days_from_civil(y, 1, 1);
                        let doy = days_from_civil(y, m, d) - jan1;
                        // (civil 天 + 4) % 7 = 周日 0 基的星期（1970-01-01 周四）
                        let dow_jan1 = ((jan1 + 4).rem_euclid(7) + 7 - start_dow) % 7;
                        Ok(Val::Num(((doy + dow_jan1) / 7 + 1) as f64))
                    }
                    None => Ok(Val::Err("#NUM!".into())),
                }
            }
            // NETWORKDAYS(start, end, [holidays])：含首尾的工作日数（排除周六/周日与
            // holidays）。start>end 返回负数（Excel 口径）。holidays 只减区间内且非周末的。
            "NETWORKDAYS" => {
                let s = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0).floor();
                let e = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0).floor();
                let (s_d, e_d) = match (serial_to_civil_days(s), serial_to_civil_days(e)) {
                    (Some(a), Some(b)) => (a, b),
                    _ => return Ok(Val::Err("#NUM!".into())),
                };
                let hols: HashSet<i64> = args
                    .get(2)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor()))
                    .collect();
                let sign = if s_d <= e_d { 1i64 } else { -1 };
                let (lo, hi) = if sign == 1 { (s_d, e_d) } else { (e_d, s_d) };
                let total = hi - lo + 1;
                let (weeks, rem) = (total / 7, total % 7);
                let mut days = weeks * 5;
                for off in 0..rem {
                    let dow = (lo + weeks * 7 + off + 4).rem_euclid(7); // 0=周日
                    if (1..=5).contains(&dow) {
                        days += 1;
                    }
                }
                for h in &hols {
                    if *h >= lo && *h <= hi && (1..=5).contains(&((*h + 4).rem_euclid(7))) {
                        days -= 1;
                    }
                }
                Ok(Val::Num((sign * days) as f64))
            }
            // WORKDAY(start, days, [holidays])：start 偏移 days 个工作日（跳过周末与
            // holidays）。days=0 返回 start 本身（不校正是否工作日）；负数向前回退。
            "WORKDAY" => {
                let start = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0).floor();
                let days = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0) as i64;
                let cur = match serial_to_civil_days(start) {
                    Some(d) => d,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                if days == 0 {
                    return Ok(Val::Num(start));
                }
                let hols: HashSet<i64> = args
                    .get(2)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor()))
                    .collect();
                let step = if days > 0 { 1i64 } else { -1 };
                let mut left = days.abs();
                let mut cur_d = cur;
                while left > 0 {
                    cur_d += step;
                    let dow = (cur_d + 4).rem_euclid(7);
                    if (1..=5).contains(&dow) && !hols.contains(&cur_d) {
                        left -= 1;
                    }
                }
                let (y, m, d) = civil_from_days(cur_d);
                Ok(ymd_to_serial(y, m, d).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
            }
            // YEARFRAC(start, end, [basis])：两日期间占全年的比例。0=US 30/360（默认）、
            // 1=实际/实际、2=实际/360、3=实际/365、4=欧洲 30/360。start>end #NUM!。
            // basis=1 的分母取区间所跨年份平均年长（365/366），与 Excel 的逐段精确口径
            // 在跨闰年边界处可能有微差——诚实边界。
            "YEARFRAC" => {
                let s = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0).floor();
                let e = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0).floor();
                let basis = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0) as i32;
                if e < s {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let (sy, sm, sd) = match serial_to_ymd(s) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let (ey, em, ed) = match serial_to_ymd(e) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let actual = e - s;
                let frac = match basis {
                    0 | 4 => {
                        let (mut d1, mut d2) = (sd as i64, ed as i64);
                        if d1 == 31 {
                            d1 = 30;
                        }
                        if basis == 0 {
                            if d1 >= 30 && d2 == 31 {
                                d2 = 30;
                            }
                        } else if d2 == 31 {
                            d2 = 30;
                        }
                        ((ey - sy) as f64 * 360.0 + (em - sm) as f64 * 30.0 + (d2 - d1) as f64) / 360.0
                    }
                    1 => {
                        let n = (ey - sy + 1) as f64;
                        let avg: f64 = (sy..=ey)
                            .map(|y| if is_leap(y) { 366.0 } else { 365.0 })
                            .sum::<f64>()
                            / n;
                        actual / avg
                    }
                    2 => actual / 360.0,
                    3 => actual / 365.0,
                    _ => return Ok(Val::Err("#NUM!".into())),
                };
                Ok(Val::Num(frac))
            }

            // --- v0.374 统计族二期（新函数只认数字格——filter Val::Num，与老统计的 as_num 展平语义不同）---
            // RANK(x, ref, [order])：x 在数字格列表中的排位。省略 order/0 = 降序（最大 1），
            // 1 = 升序；重复取最优（更靠前的）排位。x 不在列表 #N/A。
            "RANK" => {
                let x = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let list: Vec<f64> = args
                    .get(1)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|v| match v {
                        Val::Num(n) => Some(n),
                        _ => None,
                    })
                    .collect();
                let order = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if !list.iter().any(|&v| (v - x).abs() < 1e-9) {
                    return Ok(Val::Err("#N/A".into()));
                }
                let rank = if order == 0.0 {
                    list.iter().filter(|&&v| v > x + 1e-9).count() + 1
                } else {
                    list.iter().filter(|&&v| v < x - 1e-9).count() + 1
                };
                Ok(Val::Num(rank as f64))
            }
            // QUARTILE(range, quart)（INC 口径）：0=min、2=中位、4=max，其余线性插值
            // 位置 (n-1)*quart/4。quart ∉ 0..4 或空集 #NUM!。
            "QUARTILE" => {
                let q = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if !(0.0..=4.0).contains(&q) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut list: Vec<f64> = args
                    .first()
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|v| match v {
                        Val::Num(n) => Some(n),
                        _ => None,
                    })
                    .collect();
                list.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let n = list.len();
                if n == 0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(interp_sorted(&list, (n - 1) as f64 * q / 4.0)))
            }
            // PERCENTILE(range, k)（INC 口径）：位置 (n-1)*k 线性插值，k ∉ [0,1] #NUM!。
            "PERCENTILE" => {
                let k = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if !(0.0..=1.0).contains(&k) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut list: Vec<f64> = args
                    .first()
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|v| match v {
                        Val::Num(n) => Some(n),
                        _ => None,
                    })
                    .collect();
                list.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let n = list.len();
                if n == 0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(interp_sorted(&list, (n - 1) as f64 * k)))
            }
            // GEOMEAN：exp(avg(ln x))；任一值 ≤ 0 #NUM!（Excel 口径）。
            "GEOMEAN" => {
                let nums2: Vec<f64> = args
                    .iter()
                    .flat_map(|a| a.vals())
                    .filter_map(|v| match v {
                        Val::Num(n) => Some(n),
                        _ => None,
                    })
                    .collect();
                if nums2.is_empty() || nums2.iter().any(|&x| x <= 0.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let s: f64 = nums2.iter().map(|x| x.ln()).sum();
                Ok(Val::Num((s / nums2.len() as f64).exp()))
            }
            // HARMEAN：n / Σ(1/x)；任一值 ≤ 0 #NUM!（Excel 口径）。
            "HARMEAN" => {
                let nums2: Vec<f64> = args
                    .iter()
                    .flat_map(|a| a.vals())
                    .filter_map(|v| match v {
                        Val::Num(n) => Some(n),
                        _ => None,
                    })
                    .collect();
                if nums2.is_empty() || nums2.iter().any(|&x| x <= 0.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let s: f64 = nums2.iter().map(|x| 1.0 / x).sum();
                Ok(Val::Num(nums2.len() as f64 / s))
            }
            // COMBIN(n, k)：组合数，迭代乘避免阶乘溢出；k<0 或 k>n #NUM!（n/k 取整）。
            "COMBIN" => {
                let n = n0().floor();
                let k = nums.get(1).copied().unwrap_or(0.0).floor();
                if k < 0.0 || k > n {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut c = 1.0f64;
                for i in 1..=(k as i64) {
                    c *= (n - k as f64 + i as f64) / i as f64;
                }
                Ok(Val::Num(c))
            }
            // PERMUT(n, k)：排列数 Π(n-i)；k<0 或 k>n #NUM!。
            "PERMUT" => {
                let n = n0().floor();
                let k = nums.get(1).copied().unwrap_or(0.0).floor();
                if k < 0.0 || k > n {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut p = 1.0f64;
                for i in 0..(k as i64) {
                    p *= n - i as f64;
                }
                Ok(Val::Num(p))
            }
            // CORREL(array1, array2)：皮尔逊相关。按位配对，双方同为数字格才计；
            // 有效对 <2 或分母 0 #DIV/0!。
            "CORREL" => {
                let pairs = paired_vals(
                    args.first().ok_or_else(|| CmdError::Eval("CORREL 缺少第 1 区域".into()))?,
                    args.get(1).ok_or_else(|| CmdError::Eval("CORREL 缺少第 2 区域".into()))?,
                );
                let n = pairs.len() as f64;
                if n < 2.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let (mx, my) = (pairs.iter().map(|p| p.0).sum::<f64>() / n, pairs.iter().map(|p| p.1).sum::<f64>() / n);
                let (mut sxy, mut sxx, mut syy) = (0.0, 0.0, 0.0);
                for (x, y) in &pairs {
                    sxy += (x - mx) * (y - my);
                    sxx += (x - mx) * (x - mx);
                    syy += (y - my) * (y - my);
                }
                let denom = (sxx * syy).sqrt();
                if denom.abs() < 1e-12 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                Ok(Val::Num(sxy / denom))
            }
            // SLOPE(known_y, known_x) / INTERCEPT(known_y, known_x)：最小二乘回归。
            // SLOPE = Σ(dx·dy)/Σ(dx²)；INTERCEPT = ȳ − SLOPE·x̄；分母 0 #DIV/0!。
            "SLOPE" | "INTERCEPT" => {
                let pairs = paired_vals(
                    args.get(1).ok_or_else(|| CmdError::Eval(format!("{u} 缺少 x 区域")))?,
                    args.first().ok_or_else(|| CmdError::Eval(format!("{u} 缺少 y 区域")))?,
                );
                let n = pairs.len() as f64;
                if n < 1.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let (mx, my) = (pairs.iter().map(|p| p.0).sum::<f64>() / n, pairs.iter().map(|p| p.1).sum::<f64>() / n);
                let mut sxy = 0.0;
                let mut sxx = 0.0;
                for (x, y) in &pairs {
                    sxy += (x - mx) * (y - my);
                    sxx += (x - mx) * (x - mx);
                }
                if sxx.abs() < 1e-12 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let slope = sxy / sxx;
                Ok(Val::Num(if u == "SLOPE" { slope } else { my - slope * mx }))
            }


            // --- v0.375 统计族三期：分布与预测（erf/erfc + Acklam 逆正态 + Lanczos lgamma，零新依赖）---
            // NORMDIST(x, mean, sd, cumulative)：sd<=0 #NUM!；cumulative=0 给密度、否则给 CDF。
            "NORMDIST" => {
                let x = n0();
                let mean = nums.get(1).copied().unwrap_or(0.0);
                let sd = nums.get(2).copied().unwrap_or(1.0);
                let cumulative = nums.get(3).copied().unwrap_or(0.0) != 0.0;
                if sd <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let z = (x - mean) / sd;
                Ok(Val::Num(if cumulative { stat_normal_cdf(z) } else { stat_normal_pdf(z) / sd }))
            }
            // NORMSDIST(z)：标准正态 CDF。
            "NORMSDIST" => Ok(Val::Num(stat_normal_cdf(n0()))),
            // NORMINV(p, mean, sd) / NORMSINV(p)：p 必须落在 (0,1) 开区间，sd<=0 #NUM!。
            "NORMINV" | "NORMSINV" => {
                let p = n0();
                if p <= 0.0 || p >= 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if u == "NORMSINV" {
                    return Ok(Val::Num(stat_normsinv(p)));
                }
                let mean = nums.get(1).copied().unwrap_or(0.0);
                let sd = nums.get(2).copied().unwrap_or(1.0);
                if sd <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(mean + sd * stat_normsinv(p)))
            }
            // BINOMDIST(k, n, p, cumulative)：k/n 取 floor；越界 #NUM!；lgamma 写避免阶乘溢出。
            "BINOMDIST" => {
                let k = n0().floor();
                let n = nums.get(1).copied().unwrap_or(0.0).floor();
                let p = nums.get(2).copied().unwrap_or(0.0);
                let cumulative = nums.get(3).copied().unwrap_or(0.0) != 0.0;
                if k < 0.0 || n < 0.0 || k > n || p < 0.0 || p > 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if cumulative {
                    let mut sum = 0.0;
                    for i in 0..=(k as i64) {
                        sum += stat_binom_pmf(i as f64, n, p);
                    }
                    Ok(Val::Num(sum))
                } else {
                    Ok(Val::Num(stat_binom_pmf(k, n, p)))
                }
            }
            // POISSON(k, mean, cumulative)：k<0 或 mean<0 #NUM!。
            "POISSON" => {
                let k = n0().floor();
                let mean = nums.get(1).copied().unwrap_or(0.0);
                let cumulative = nums.get(2).copied().unwrap_or(0.0) != 0.0;
                if k < 0.0 || mean < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if cumulative {
                    let mut sum = 0.0;
                    for i in 0..=(k as i64) {
                        sum += stat_poisson_pmf(i as f64, mean);
                    }
                    Ok(Val::Num(sum))
                } else {
                    Ok(Val::Num(stat_poisson_pmf(k, mean)))
                }
            }
            // EXPONDIST(x, lambda, cumulative)：x<0 或 lambda<=0 #NUM!。
            "EXPONDIST" => {
                let x = n0();
                let lambda = nums.get(1).copied().unwrap_or(0.0);
                let cumulative = nums.get(2).copied().unwrap_or(0.0) != 0.0;
                if x < 0.0 || lambda <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(if cumulative {
                    1.0 - (-lambda * x).exp()
                } else {
                    lambda * (-lambda * x).exp()
                }))
            }
            // FORECAST(x, known_y, known_x)：沿 SLOPE/INTERCEPT 的最小二乘直线外推，x 常数列 #DIV/0!。
            "FORECAST" => {
                let x = n0();
                let pairs = paired_vals(
                    args.get(2).ok_or_else(|| CmdError::Eval("FORECAST 缺少 x 区域".into()))?,
                    args.get(1).ok_or_else(|| CmdError::Eval("FORECAST 缺少 y 区域".into()))?,
                );
                let n = pairs.len() as f64;
                if n < 1.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let (mx, my) = (pairs.iter().map(|p| p.0).sum::<f64>() / n, pairs.iter().map(|p| p.1).sum::<f64>() / n);
                let mut sxy = 0.0;
                let mut sxx = 0.0;
                for (x0, y0) in &pairs {
                    sxy += (x0 - mx) * (y0 - my);
                    sxx += (x0 - mx) * (x0 - mx);
                }
                if sxx.abs() < 1e-12 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                Ok(Val::Num(my + (sxy / sxx) * (x - mx)))
            }
            // RSQ(known_y, known_x)：皮尔逊相关的平方，分母 0 #DIV/0!。
            "RSQ" => {
                let pairs = paired_vals(
                    args.first().ok_or_else(|| CmdError::Eval("RSQ 缺少 y 区域".into()))?,
                    args.get(1).ok_or_else(|| CmdError::Eval("RSQ 缺少 x 区域".into()))?,
                );
                let n = pairs.len() as f64;
                if n < 2.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let (mx, my) = (pairs.iter().map(|p| p.0).sum::<f64>() / n, pairs.iter().map(|p| p.1).sum::<f64>() / n);
                let (mut sxy, mut sxx, mut syy) = (0.0, 0.0, 0.0);
                for (x0, y0) in &pairs {
                    sxy += (x0 - mx) * (y0 - my);
                    sxx += (x0 - mx) * (x0 - mx);
                    syy += (y0 - my) * (y0 - my);
                }
                let denom = (sxx * syy).sqrt();
                if denom.abs() < 1e-12 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let r = sxy / denom;
                Ok(Val::Num(r * r))
            }
            // GAMMALN(x)：ln Γ(x)，Lanczos g=7；x<=0 #NUM!。
            "GAMMALN" => {
                let x = n0();
                if x <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_lgamma(x)))
            }

            // --- v0.366 财务（Excel 符号：支出为负、收入为正；type=0 期末，type=1 期初）---
            // FV(rate, nper, pmt, [pv], [type])：到期终值
            "FV" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let nper = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pmt = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = -(pv * (1.0 + rate).powf(nper) + pmt * annuity_factor(rate, nper, typ));
                Ok(Val::Num(fv))
            }
            // PV(rate, nper, pmt, [fv], [type])：现值
            "PV" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let nper = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pmt = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = -(fv + pmt * annuity_factor(rate, nper, typ)) / (1.0 + rate).powf(nper);
                Ok(Val::Num(pv))
            }
            // PMT(rate, nper, pv, [fv], [type])：每期付款额
            "PMT" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let nper = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                if nper == 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let pmt = -(pv * (1.0 + rate).powf(nper) + fv) / annuity_factor(rate, nper, typ);
                Ok(Val::Num(pmt))
            }
            // NPER(rate, pmt, pv, [fv], [type])：期数
            "NPER" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let pmt = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                if rate.abs() < 1e-12 {
                    if pmt == 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    return Ok(Val::Num(-(pv + fv) / pmt));
                }
                if pmt * (1.0 + rate * typ) - fv * rate == 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = ((pmt * (1.0 + rate * typ) - fv * rate) / (pv * rate + pmt * (1.0 + rate * typ))).ln()
                    / (1.0 + rate).ln();
                Ok(Val::Num(n))
            }
            // RATE(nper, pmt, pv, [fv], [type], [guess])：每期利率（求根）
            "RATE" => {
                let nper = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let pmt = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let guess = scalars.get(5).map(|v| v.as_num()).unwrap_or(0.1);
                // f(rate) = pv*(1+r)^n + pmt*AF(r,n,typ) + fv = 0
                let f = |r: f64| pv * (1.0 + r).powf(nper) + pmt * annuity_factor(r, nper, typ) + fv;
                Ok(solve_root(f, guess).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
            }
            // NPV(rate, v1, v2, ...)：净现值，现金流从第 1 期起算
            "NPV" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                if rate <= -1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                // 第一个参数是 rate，其余展平金额；NPV 按期末贴现
                let flows: Vec<f64> = args
                    .iter()
                    .skip(1)
                    .flat_map(|a| a.vals())
                    .map(|v| v.as_num())
                    .collect();
                let mut npv = 0.0;
                for (i, cf) in flows.iter().enumerate() {
                    npv += cf / (1.0 + rate).powi((i + 1) as i32);
                }
                Ok(Val::Num(npv))
            }
            // IRR(values, [guess])：内部收益率（求根，现金流含第 0 期）
            "IRR" => {
                let flows: Vec<f64> = args
                    .first()
                    .map(|a| a.vals().iter().map(|v| v.as_num()).collect())
                    .unwrap_or_default();
                let guess = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.1);
                if flows.is_empty() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let f = |r: f64| {
                    if r <= -1.0 {
                        return f64::NAN;
                    }
                    flows.iter().enumerate().map(|(i, cf)| cf / (1.0 + r).powi(i as i32)).sum()
                };
                Ok(solve_root(f, guess).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
            }

            // --- v0.358 逻辑（标量）---
            "AND" => Ok(Val::Bool(scalars.iter().all(|v| v.truthy()))),
            "OR" => Ok(Val::Bool(scalars.iter().any(|v| v.truthy()))),
            "NOT" => Ok(Val::Bool(!scalars.first().map(|v| v.truthy()).unwrap_or(false))),
            "IFERROR" => {
                let v = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                Ok(if matches!(v, Val::Err(_)) {
                    scalars.get(1).cloned().unwrap_or(Val::Num(0.0))
                } else {
                    v
                })
            }
            // IFNA：只接 #N/A，其余错误原样透传
            "IFNA" => {
                let v = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                Ok(match &v {
                    Val::Err(e) if e == "#N/A" => {
                        scalars.get(1).cloned().unwrap_or(Val::Num(0.0))
                    }
                    _ => v,
                })
            }
            // IFS(cond1, val1, cond2, val2, ...)：返回第一个为真的条件对应的值
            "IFS" => {
                let mut i = 0;
                while i + 1 < scalars.len() {
                    if scalars[i].truthy() {
                        return Ok(scalars[i + 1].clone());
                    }
                    i += 2;
                }
                Ok(Val::Err("#N/A".into()))
            }
            // SWITCH(expr, val1, res1, val2, res2, ..., [default])
            "SWITCH" => {
                let subject = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                let mut i = 1;
                while i + 1 < scalars.len() {
                    if lookup_eq(&scalars[i], &subject) {
                        return Ok(scalars[i + 1].clone());
                    }
                    i += 2;
                }
                // 落单的最后一个参数当 default（参数个数为偶数时）
                if !scalars.is_empty() && (scalars.len() - 1) % 2 == 1 {
                    Ok(scalars[scalars.len() - 1].clone())
                } else {
                    Ok(Val::Err("#N/A".into()))
                }
            }
            // CHOOSE(index, v1, v2, ...)：1 基索引取值
            "CHOOSE" => {
                let idx = scalars.first().map(|v| v.as_num()).unwrap_or(0.0) as i64;
                if idx < 1 || (idx as usize) >= scalars.len() {
                    Ok(Val::Err("#VALUE!".into()))
                } else {
                    Ok(scalars[idx as usize].clone())
                }
            }
            // XOR(...)：真值个数为奇数则为真
            "XOR" => {
                let t = scalars.iter().filter(|v| v.truthy()).count();
                Ok(Val::Bool(t % 2 == 1))
            }

            // --- v0.371 信息 ---
            "ISBLANK" => Ok(Val::Bool(match scalars.first() {
                None => true,
                Some(Val::Str(s)) => s.is_empty(),
                _ => false,
            })),
            "ISNUMBER" => Ok(Val::Bool(matches!(scalars.first(), Some(Val::Num(_))))),
            "ISTEXT" => Ok(Val::Bool(matches!(scalars.first(), Some(Val::Str(_))))),
            "ISLOGICAL" => Ok(Val::Bool(matches!(scalars.first(), Some(Val::Bool(_))))),
            "ISERROR" => Ok(Val::Bool(matches!(scalars.first(), Some(Val::Err(_))))),
            "ISEVEN" => {
                let n = n0();
                Ok(Val::Bool((n as i64) % 2 == 0))
            }
            "ISODD" => {
                let n = n0();
                Ok(Val::Bool((n as i64) % 2 != 0))
            }
            // N(value)：数值原样、日期序列号原样（这里无日期类型）、文本转 0、布尔转 1/0
            "N" => Ok(Val::Num(n0())),
            // NA()：返回 #N/A（供 IFNA 等配合使用）
            "NA" => Ok(Val::Err("#N/A".into())),

            // --- v0.358 条件统计（区域 + 条件）---
            "SUMIF" | "COUNTIF" => {
                let range = args.first().map(|a| a.vals()).unwrap_or_default();
                let crit = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let sum_range: Vec<Val> = if u == "SUMIF" {
                    args.get(2).map(|a| a.vals()).unwrap_or_else(|| range.clone())
                } else {
                    range.clone()
                };
                let mut total = 0.0;
                let mut count = 0.0;
                for (i, v) in range.iter().enumerate() {
                    if criteria_matches(v, &crit) {
                        count += 1.0;
                        total += sum_range.get(i).map(|x| x.as_num()).unwrap_or(0.0);
                    }
                }
                Ok(Val::Num(if u == "COUNTIF" { count } else { total }))
            }

            // --- v0.363 统计聚合 ---
            "MEDIAN" => Ok(median(&nums).map(Val::Num).unwrap_or(Val::Num(0.0))),
            "MODE" => Ok(mode(&nums).map(Val::Num).unwrap_or(Val::Err("#N/A".into()))),
            "STDEV" | "STDEV.S" => Ok(var_sample(&nums)
                .map(|v| Val::Num(v.sqrt()))
                .unwrap_or(Val::Err("#DIV/0!".into()))),
            "STDEVP" | "STDEV.P" => Ok(var_population(&nums)
                .map(|v| Val::Num(v.sqrt()))
                .unwrap_or(Val::Num(0.0))),
            "VAR" | "VAR.S" => Ok(var_sample(&nums)
                .map(Val::Num)
                .unwrap_or(Val::Err("#DIV/0!".into()))),
            "VARP" | "VAR.P" => Ok(var_population(&nums).map(Val::Num).unwrap_or(Val::Num(0.0))),
            "LARGE" | "SMALL" => {
                // LARGE(array, k)：首参是数组（区域或单值），第二参是 k（标量，不能从展平 nums 取）
                let k = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0).max(0.0) as usize;
                let arr: Vec<f64> = args
                    .first()
                    .map(|a| a.vals().iter().map(|v| v.as_num()).collect())
                    .unwrap_or_default();
                let r = if u == "LARGE" { kth_largest(&arr, k) } else { kth_smallest(&arr, k) };
                Ok(r.map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
            }

            // --- v0.363 多条件聚合 ---
            // COUNTIFS(区域1,条件1,区域2,条件2,...)：所有条件同时满足的行/格计数。
            "COUNTIFS" => {
                let pairs = args.len() / 2;
                if pairs == 0 {
                    return Ok(Val::Num(0.0));
                }
                let cols: Vec<Vec<Val>> = (0..pairs).map(|i| args[i * 2].vals()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| scalars.get(i * 2 + 1).map(|v| v.text()).unwrap_or_default())
                    .collect();
                let n = cols.iter().map(|c| c.len()).min().unwrap_or(0);
                let mut count = 0.0;
                for row in 0..n {
                    let all = (0..pairs).all(|i| criteria_matches(&cols[i][row], &crits[i]));
                    if all {
                        count += 1.0;
                    }
                }
                Ok(Val::Num(count))
            }
            // SUMIFS(求和区域, 条件区域1,条件1, 条件区域2,条件2,...)：满足全部条件的求和。
            "SUMIFS" => {
                let sum_range = args.first().map(|a| a.vals()).unwrap_or_default();
                let pairs = (args.len() - 1) / 2;
                let cols: Vec<Vec<Val>> = (0..pairs).map(|i| args[1 + i * 2].vals()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| scalars.get(2 + i * 2).map(|v| v.text()).unwrap_or_default())
                    .collect();
                let n = cols.iter().map(|c| c.len()).min().unwrap_or(0);
                let mut total = 0.0;
                for row in 0..n {
                    let all = (0..pairs).all(|i| criteria_matches(&cols[i][row], &crits[i]));
                    if all {
                        total += sum_range.get(row).map(|x| x.as_num()).unwrap_or(0.0);
                    }
                }
                Ok(Val::Num(total))
            }
            // AVERAGEIF(条件区域, 条件, [均值区域])：满足条件的格求均值。
            "AVERAGEIF" => {
                let range = args.first().map(|a| a.vals()).unwrap_or_default();
                let crit = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let avg_range: Vec<Val> = args
                    .get(2)
                    .map(|a| a.vals())
                    .unwrap_or_else(|| range.clone());
                let mut sum = 0.0;
                let mut count = 0.0;
                for (i, v) in range.iter().enumerate() {
                    if criteria_matches(v, &crit) {
                        sum += avg_range.get(i).map(|x| x.as_num()).unwrap_or(0.0);
                        count += 1.0;
                    }
                }
                Ok(if count == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(sum / count) })
            }

            // --- v0.361 查找引用 ---
            "VLOOKUP" | "HLOOKUP" => {
                let table = arg_range(args.get(1).ok_or_else(|| CmdError::Eval(format!("{u} 缺少区域参数")))?, &u)?;
                let lookup = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                // Excel 的 col_index_num / row_index_num 是 1 基，lookup_scan 内部按 1 基处理
                let raw = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if raw.fract() != 0.0 || raw < 1.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let index = raw as usize;
                let approx = lookup_approx(&args, 3, false); // 省略 = 精确（Excel 默认 TRUE，此处收窄如实记边界）
                Ok(lookup_scan(&table, &lookup, index, u == "HLOOKUP", approx))
            }
            "INDEX" => {
                let table = arg_range(args.first().ok_or_else(|| CmdError::Eval("INDEX 缺少区域参数".into()))?, "INDEX")?;
                // INDEX(array, row_num, [col_num])：行列都是 1 基；单列/单行可只给一个序号。
                let row_n = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let col_n = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let (r, c) = if args.len() >= 3 {
                    ((row_n - 1.0) as isize, (col_n - 1.0) as isize)
                } else if table.cols == 1 {
                    ((row_n - 1.0) as isize, 0)
                } else if table.rows == 1 {
                    (0, (row_n - 1.0) as isize)
                } else {
                    return Ok(Val::Err("#REF!".into()));
                };
                if r < 0 || c < 0 {
                    return Ok(Val::Err("#REF!".into()));
                }
                Ok(table.at(r as usize, c as usize).cloned().unwrap_or(Val::Err("#REF!".into())))
            }
            "MATCH" => {
                let table = arg_range(args.get(1).ok_or_else(|| CmdError::Eval("MATCH 缺少查找区域".into()))?, "MATCH")?;
                let lookup = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                let approx = lookup_approx(&args, 2, true); // MATCH 第 3 参省略 = 近似（Excel 默认 1）
                // 只支持单行或单列的一维查找，返回 1 基位置；二维报 #REF!
                let pos = if table.rows == 1 {
                    (0..table.cols).find(|&c| table.at(0, c).map(|v| lookup_eq(v, &lookup)).unwrap_or(false))
                } else if table.cols == 1 {
                    (0..table.rows).find(|&r| table.at(r, 0).map(|v| lookup_eq(v, &lookup)).unwrap_or(false))
                } else {
                    return Ok(Val::Err("#REF!".into()));
                };
                // 精确分支：找不到再试近似（首行/首列升序，取最后 <= 的位置）
                let found = if approx && pos.is_none() {
                    if table.rows == 1 {
                        (0..table.cols)
                            .filter(|&c| table.at(0, c).map(|v| v.text() <= lookup.text()).unwrap_or(false))
                            .last()
                    } else {
                        (0..table.rows)
                            .filter(|&r| table.at(r, 0).map(|v| v.text() <= lookup.text()).unwrap_or(false))
                            .last()
                    }
                } else {
                    pos
                };
                Ok(found.map(|p| Val::Num((p + 1) as f64)).unwrap_or(Val::Err("#N/A".into())))
            }

            // --- v0.372 查找引用二期：XLOOKUP / ROW / COLUMN / ROWS / COLUMNS ---
            // XLOOKUP(lookup, lookup_array, return_array, [if_not_found], [match_mode], [search_mode])
            "XLOOKUP" => {
                let lookup = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                if let Val::Err(e) = &lookup {
                    return Ok(Val::Err(e.clone()));
                }
                let la = arg_range(args.get(1).ok_or_else(|| CmdError::Eval("XLOOKUP 缺少查找数组".into()))?, "XLOOKUP")?;
                let ra = arg_range(args.get(2).ok_or_else(|| CmdError::Eval("XLOOKUP 缺少返回数组".into()))?, "XLOOKUP")?;
                // 垂直：查找数组单列；水平：查找数组单行。返回数组须等长（多列/多行取首列/首行，
                // 与 Excel 单值返回语义最接近——本求值器无动态数组，不返回整行）。
                let vertical = la.cols == 1;
                let horizontal = !vertical && la.rows == 1;
                let len = if vertical { la.rows } else if horizontal { la.cols } else { 0 };
                let len_ok = if vertical {
                    ra.rows == la.rows
                } else if horizontal {
                    ra.cols == la.cols
                } else {
                    false
                };
                if !len_ok || len == 0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let match_mode = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0) as i64;
                let search_mode = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(1.0) as i64;
                let nth = |p: usize| -> Val {
                    if vertical { la.at(p, 0) } else { la.at(0, p) }
                        .cloned()
                        .unwrap_or(Val::Num(0.0))
                };
                let get = |p: usize| -> Val {
                    if vertical { ra.at(p, 0) } else { ra.at(0, p) }
                        .cloned()
                        .unwrap_or(Val::Err("#REF!".into()))
                };
                // search_mode：-1 从尾扫；1/-2/2 按线性（二分要求数据有序，线性结果对有序数据等价——诚实边界）
                let order: Vec<usize> = if search_mode == -1 {
                    (0..len).rev().collect()
                } else {
                    (0..len).collect()
                };
                let mut pos = order.iter().copied().find(|&p| lookup_eq(&nth(p), &lookup));
                // 近似：match_mode=-1 找 ≤ lookup 的最大值；1 找 ≥ lookup 的最小值；并列取沿搜索方向先到的。
                // match_mode=2（通配符）本轮按精确处理，如实记边界。
                if pos.is_none() && (match_mode == -1 || match_mode == 1) {
                    let mut best: Option<(usize, Val)> = None;
                    for &p in &order {
                        let v = nth(p);
                        if matches!(v, Val::Err(_)) {
                            continue;
                        }
                        let cmp = val_cmp(&v, &lookup);
                        let ok = if match_mode == -1 {
                            cmp != std::cmp::Ordering::Greater
                        } else {
                            cmp != std::cmp::Ordering::Less
                        };
                        let better = match &best {
                            None => ok,
                            Some((_, bv)) => {
                                let c2 = val_cmp(&v, bv);
                                ok && (if match_mode == -1 {
                                    c2 == std::cmp::Ordering::Greater
                                } else {
                                    c2 == std::cmp::Ordering::Less
                                })
                            }
                        };
                        if better {
                            best = Some((p, v));
                        }
                    }
                    pos = best.map(|(p, _)| p);
                }
                match pos {
                    Some(p) => Ok(get(p)),
                    None => Ok(args
                        .get(3)
                        .map(|a| a.scalar())
                        .unwrap_or_else(|| Val::Err("#N/A".into()))),
                }
            }
            // ROW(ref)/COLUMN(ref)：引用的行号/列号（1 基，parse_a1 返回 0 基故 +1）。
            // 无参形式需要当前格坐标，求值器不感知——不支持，如实记边界。
            "ROW" | "COLUMN" => match args.first() {
                Some(Arg::Range(r)) => {
                    let n = if u == "ROW" { r.r1 + 1 } else { r.c1 + 1 };
                    Ok(Val::Num(n as f64))
                }
                _ => Ok(Val::Err("#VALUE!".into())),
            },
            // ROWS(ref)/COLUMNS(ref)：区域的行数/列数；标量宽容按 1 计。
            "ROWS" | "COLUMNS" => match args.first() {
                Some(Arg::Range(r)) => Ok(Val::Num(if u == "ROWS" { r.rows } else { r.cols } as f64)),
                Some(Arg::Scalar(_)) => Ok(Val::Num(1.0)),
                None => Ok(Val::Err("#VALUE!".into())),
            },

            _ => Err(CmdError::Eval(format!("不支持的函数 {name}"))),
        }
    }
}

/// SUMIF/COUNTIF 的条件判定：支持 > >= < <= <> = 与裸值相等。
fn criteria_matches(v: &Val, crit: &str) -> bool {
    let c = crit.trim();
    for op in [">=", "<=", "<>", ">", "<", "="] {
        if let Some(rest) = c.strip_prefix(op) {
            let rhs = rest.trim();
            return match op {
                "<>" => v.text() != rhs,
                "=" => v.text() == rhs,
                _ => {
                    let (a, b) = (v.as_num(), rhs.parse::<f64>());
                    match (op, b) {
                        (">=", Ok(b)) => a >= b,
                        ("<=", Ok(b)) => a <= b,
                        (">", Ok(b)) => a > b,
                        ("<", Ok(b)) => a < b,
                        _ => false,
                    }
                }
            };
        }
    }
    v.text() == c
}

// ---------------------------------------------------------------------------
// 统计聚合辅助（v0.363，对标 GridCraft 统计类函数族）
// ---------------------------------------------------------------------------

/// 升序副本；统计函数都不改原序列。
fn sorted_nums(nums: &[f64]) -> Vec<f64> {
    let mut v = nums.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    v
}

/// 中位数：偶数个取中间两数平均；空集返回 None。
/// 排序数组上按小数位置线性插值（QUARTILE/PERCENTILE 的 INC 口径共用）。
/// pos 落在整数位取该值，否则在相邻两值间按小数部分插值。

const STAT_SQRT_PI: f64 = 1.7724538509055160273;
const STAT_SQRT_2PI: f64 = 2.5066282746310005024;

/// 标准正态密度。
fn stat_normal_pdf(z: f64) -> f64 {
    (-0.5 * z * z).exp() / STAT_SQRT_2PI
}

/// erf 的泰勒级数腿（|x|<3）：erf(x)=2/√π Σ (−1)^n x^(2n+1)/(n!(2n+1))，双精度收敛。
fn stat_erf_series(x: f64) -> f64 {
    let mut term = x;
    let mut sum = 0.0;
    let mut n = 0.0;
    loop {
        let add = term / (2.0 * n + 1.0);
        sum += add;
        if add.abs() < 1e-17 || n >= 80.0 {
            break;
        }
        n += 1.0;
        term *= -x * x / n;
    }
    2.0 * sum / STAT_SQRT_PI
}

/// erfc 的连分式腿（x>=3）：erfc(x)=e^(−x²)/√π · 1/(x + (1/2)/(x + (2/2)/(x + …)))。
/// 反向求值 120 层，大 x 下不会先算出 erf≈1 再相减丢精度。
fn stat_erfc_cf(x: f64) -> f64 {
    let mut cf = 0.0;
    for n in (1..=120).rev() {
        let a = n as f64 / 2.0;
        cf = a / (x + cf);
    }
    (-x * x).exp() / (x + cf) / STAT_SQRT_PI
}

fn stat_erfc_pos(x: f64) -> f64 {
    if x < 3.0 {
        1.0 - stat_erf_series(x)
    } else {
        stat_erfc_cf(x)
    }
}

/// 标准正态 CDF：0.5·erfc(−z/√2)，尾部用 erfc 直算而非 1−cdf。
fn stat_normal_cdf(z: f64) -> f64 {
    if z >= 0.0 {
        1.0 - 0.5 * stat_erfc_pos(z / std::f64::consts::SQRT_2)
    } else {
        0.5 * stat_erfc_pos(-z / std::f64::consts::SQRT_2)
    }
}

/// Acklam 逆正态近似 + 两步 Newton（cdf/pdf 修正），p∈(0,1)。
fn stat_normsinv(p: f64) -> f64 {
    const A: [f64; 6] = [
        -3.969683028665376e+01,
        2.209460984245205e+02,
        -2.759285104469687e+02,
        1.383577518672690e+02,
        -3.066479806614716e+01,
        2.506628277459239e+00,
    ];
    const B: [f64; 5] = [
        -5.447609879822406e+01,
        1.615858368580409e+02,
        -1.556989798598866e+02,
        6.680131188771972e+01,
        -1.328068155288572e+01,
    ];
    const C: [f64; 6] = [
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e+00,
        -2.549732539343734e+00,
        4.374664141464968e+00,
        2.938163982698783e+00,
    ];
    const D: [f64; 4] = [
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e+00,
        3.754408661907416e+00,
    ];
    let mut x = if p < 0.02425 {
        let q = (-2.0 * p.ln()).sqrt();
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else if p > 0.97575 {
        let q = (-2.0 * (1.0 - p).ln()).sqrt();
        -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else {
        let q = p - 0.5;
        let r = q * q;
        ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q)
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    };
    for _ in 0..2 {
        x -= (stat_normal_cdf(x) - p) / stat_normal_pdf(x);
    }
    x
}

/// ln Γ(x)：Lanczos g=7 九系数；x<0.5 走反射公式 Γ(x)Γ(1−x)=π/sin(πx)。
fn stat_lgamma(x: f64) -> f64 {
    const G: [f64; 9] = [
        0.99999999999980993,
        676.5203681218851,
        -1259.1392167224028,
        771.32342877765313,
        -176.61502916214059,
        12.507343278686905,
        -0.13857109526572012,
        9.9843695780195716e-6,
        1.5056327351493116e-7,
    ];
    if x < 0.5 {
        return std::f64::consts::PI.ln()
            - (std::f64::consts::PI * x).sin().ln()
            - stat_lgamma(1.0 - x);
    }
    let z = x - 1.0;
    let mut a = G[0];
    for i in 1..9 {
        a += G[i] / (z + i as f64);
    }
    let t = z + 7.5;
    0.91893853320467274178 + (z + 0.5) * t.ln() - t + a.ln()
}

/// 二项 pmf：p=0/1 退化到确定事件，其余走 lgamma 避免阶乘溢出。
fn stat_binom_pmf(k: f64, n: f64, p: f64) -> f64 {
    if p == 0.0 {
        return if k == 0.0 { 1.0 } else { 0.0 };
    }
    if p == 1.0 {
        return if k == n { 1.0 } else { 0.0 };
    }
    (stat_lgamma(n + 1.0) - stat_lgamma(k + 1.0) - stat_lgamma(n - k + 1.0)
        + k * p.ln()
        + (n - k) * (1.0 - p).ln())
    .exp()
}

/// 泊松 pmf：mean=0 退化为 k=0 恒 1。
fn stat_poisson_pmf(k: f64, mean: f64) -> f64 {
    if mean == 0.0 {
        return if k == 0.0 { 1.0 } else { 0.0 };
    }
    (k * mean.ln() - mean - stat_lgamma(k + 1.0)).exp()
}

fn interp_sorted(sorted: &[f64], pos: f64) -> f64 {
    let i = pos.floor() as usize;
    let frac = pos - i as f64;
    let lo = sorted[i.min(sorted.len() - 1)];
    let hi = sorted[(i + 1).min(sorted.len() - 1)];
    lo + (hi - lo) * frac
}

/// 双区域按位配对取数（CORREL/SLOPE/INTERCEPT）：双方同为 Val::Num 的对才计入
/// （Excel 对文本/空格配对跳过；本求值器空格是 Num(0)，会参与配对——如实记边界）。
fn paired_vals(a: &Arg, b: &Arg) -> Vec<(f64, f64)> {
    let (va, vb) = (a.vals(), b.vals());
    va.iter()
        .zip(vb.iter())
        .filter_map(|(x, y)| match (x, y) {
            (Val::Num(x), Val::Num(y)) => Some((*x, *y)),
            _ => None,
        })
        .collect()
}

fn median(nums: &[f64]) -> Option<f64> {
    if nums.is_empty() {
        return None;
    }
    let v = sorted_nums(nums);
    let n = v.len();
    Some(if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    })
}

/// 四次方差的期望值基础量：Σ(x-μ)²。
fn sum_sq_dev(nums: &[f64]) -> Option<f64> {
    if nums.is_empty() {
        return None;
    }
    let mean = nums.iter().sum::<f64>() / nums.len() as f64;
    Some(nums.iter().map(|x| (x - mean) * (x - mean)).sum())
}

/// 样本方差（除以 n-1）；n<2 返回 None（与 Excel 的 #DIV/0! 对应）。
fn var_sample(nums: &[f64]) -> Option<f64> {
    if nums.len() < 2 {
        return None;
    }
    sum_sq_dev(nums).map(|s| s / (nums.len() - 1) as f64)
}

/// 总体方差（除以 n）；空集返回 None。
fn var_population(nums: &[f64]) -> Option<f64> {
    sum_sq_dev(nums).map(|s| s / nums.len() as f64)
}

/// 众数：出现次数最多的值；并列取最先达到最大频次者；全不重复返回 None（对应 Excel #N/A）。
fn mode(nums: &[f64]) -> Option<f64> {
    use std::collections::HashMap;
    let mut freq: HashMap<u64, (f64, usize)> = HashMap::new();
    for &x in nums {
        // 用位模式做键，避免浮点不能 Hash；NaN 已由调用侧过滤
        let key = x.to_bits();
        let e = freq.entry(key).or_insert((x, 0));
        e.1 += 1;
    }
    let mut best: Option<(f64, usize)> = None;
    for (_, (val, cnt)) in freq {
        match best {
            Some((_, bc)) if cnt <= bc => {}
            _ => best = Some((val, cnt)),
        }
    }
    match best {
        Some((_, cnt)) if cnt >= 2 => Some(best.unwrap().0),
        _ => None,
    }
}

/// 第 k 大的值（k 1 基）；k 越界返回 None。降序取第 k-1 位。
fn kth_largest(nums: &[f64], k: usize) -> Option<f64> {
    if k == 0 || k > nums.len() {
        return None;
    }
    let mut v = sorted_nums(nums);
    v.reverse();
    Some(v[k - 1])
}

/// 第 k 小的值（k 1 基）；k 越界返回 None。
fn kth_smallest(nums: &[f64], k: usize) -> Option<f64> {
    if k == 0 || k > nums.len() {
        return None;
    }
    Some(sorted_nums(nums)[k - 1])
}

// ---------------------------------------------------------------------------
// 日期辅助（v0.365，对标 GridCraft 日期时间函数族）
// ---------------------------------------------------------------------------
//
// 用 Excel 1900 日期系统：序列号 1 = 1900-01-01，但 Excel 保留了「1900 是闰年」
// 的历史 bug（序列号 60 = 虚构的 1900-02-29）。这里实现的是**正确**的公历换算，
// 并对 1900-03-01 之前的序列号按 Excel 口径偏移 +1（见 serial_to_ymd）。只做纯
// 算法，不读系统时钟——TODAY/NOW 这类依赖运行时的函数不做（不猜时区）。

/// 公历闰年判定。
fn is_leap(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

/// 月份天数（1-12）。
fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// 从 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil），用于序列号互转。
fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as i64; // [0, 399]
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64; // [0, 11]
    let doy = (153 * mp + 2) / 5 + d as i64 - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146097 + doe - 719468
}

/// 从 1970-01-01 起的天数反推 (年, 月, 日)。
fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    ((if m <= 2 { y + 1 } else { y }) as i32, m as u32, d as u32)
}

/// Excel 序列号 → (年, 月, 日)。序列号 1 = 1900-01-01。
/// 1899-12-31 对应序列号 0；1900-03-01 起 = 61（跳过虚构的 2-29，故 1..59 与
/// 真实公历一致、60 之后偏移回 +1，这里用「序列号≤59 直接按 1899-12-31 加天数」实现）。
fn serial_to_ymd(serial: f64) -> Option<(i32, u32, u32)> {
    let n = serial.floor() as i64;
    if n < 0 {
        return None;
    }
    // Excel: 1900-01-01 = 1。以 1899-12-31 为序列 0 的基准。
    // 对 n<=59 用真实日期（1900-01-01..1900-02-28 正好对应 n=1..59）；
    // 对 n>=60 因为 Excel 多算了虚构的 1900-02-29，真实日期要减 1 天。
    let real_days = if n <= 59 { n } else { n - 1 };
    // 1899-12-31 的 days_from_civil 基准
    let base = days_from_civil(1899, 12, 31);
    Some(civil_from_days(base + real_days))
}

/// (年, 月, 日) → Excel 序列号；非法日期返回 None。
fn ymd_to_serial(y: i32, m: u32, d: u32) -> Option<f64> {
    if !(1..=12).contains(&m) || d == 0 || d > days_in_month(y, m) {
        return None;
    }
    let base = days_from_civil(1899, 12, 31);
    let mut serial = days_from_civil(y, m, d) - base;
    // Excel 把 1900-03-01 记为 61（多算了虚构的 1900-02-29）；真实公历里它距
    // 1899-12-31 是 60 天。故 >= 1900-03-01 的日期序列号要 +1 以对齐 Excel。
    if days_from_civil(y, m, d) >= days_from_civil(1900, 3, 1) {
        serial += 1;
    }
    Some(serial as f64)
}

/// 序列号 → 距 1970-01-01 的 civil 天数（非法/负序列号返回 None）。
/// 判星期（(civil+4)%7，0=周日）与工作日循环用；虚构的序列号 60 会落到前一真实日。
fn serial_to_civil_days(serial: f64) -> Option<i64> {
    serial_to_ymd(serial).map(|(y, m, d)| days_from_civil(y, m, d))
}

// ---------------------------------------------------------------------------
// 财务辅助（v0.366，对标 GridCraft 财务函数族）
// ---------------------------------------------------------------------------
//
// Excel 财务函数符号约定：现金流出为负、流入为正。PV/FV/PMT 的公式按 Excel 的
// 统一 annuity 形式，type=0 期末（默认）、type=1 期初。RATE/IRR 用 Newton 迭代
// + 二分兜底求根，不收敛返回 None（调用侧报 #NUM!），不做「猜一个近似值」。

/// 年金现值系数：((1+r)^n - 1) / r；r=0 时退化为 n。带上 type（1 期初）乘 (1+r)。
fn annuity_factor(rate: f64, nper: f64, typ: f64) -> f64 {
    let base = if rate.abs() < 1e-12 {
        nper
    } else {
        ((1.0 + rate).powf(nper) - 1.0) / rate
    };
    base * (1.0 + rate * typ)
}

/// 求根：Newton 迭代，失败退二分；区间默认 [-0.999999, 10]。不收敛返回 None。
fn solve_root(f: impl Fn(f64) -> f64, initial: f64) -> Option<f64> {
    // Newton（数值导数）
    let mut x = initial;
    for _ in 0..60 {
        let fx = f(x);
        if fx.abs() < 1e-9 {
            return Some(x);
        }
        let h = 1e-6_f64.max(x.abs() * 1e-6);
        let d = (f(x + h) - f(x - h)) / (2.0 * h);
        if !d.is_finite() || d.abs() < 1e-12 {
            break;
        }
        let next = x - fx / d;
        if !next.is_finite() {
            break;
        }
        // 收敛判据
        if (next - x).abs() < 1e-10 {
            return Some(next);
        }
        x = next;
        if x <= -1.0 {
            break;
        }
    }
    // 二分兜底：在 (-0.999999, 10) 内找符号变化
    let (mut lo, mut hi) = (-0.999999_f64, 10.0_f64);
    let mut flo = f(lo);
    let fhi = f(hi);
    if !flo.is_finite() || !fhi.is_finite() || flo * fhi > 0.0 {
        return None;
    }
    for _ in 0..200 {
        let mid = (lo + hi) / 2.0;
        let fm = f(mid);
        if fm.abs() < 1e-9 {
            return Some(mid);
        }
        if flo * fm <= 0.0 {
            hi = mid;
        } else {
            lo = mid;
            flo = fm;
        }
    }
    Some((lo + hi) / 2.0)
}

// ---------------------------------------------------------------------------
// 查找引用辅助（v0.361，对标 GridCraft 方向的查找函数族）
// ---------------------------------------------------------------------------

/// 查找用的值相等：数值按数值比（容差 1e-9），其余按文本比。
/// 与 criteria_matches 的条件语义分开——查找只认「完全相等」，不解析比较符。
fn lookup_eq(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::Num(x), Val::Num(y)) => (x - y).abs() < 1e-9,
        (Val::Bool(x), Val::Bool(y)) => x == y,
        (Val::Err(_), _) | (_, Val::Err(_)) => false,
        _ => a.text() == b.text(),
    }
}

/// 类型感知比较（v0.372 XLOOKUP 近似匹配用）：同为数字按数值比，否则按文本比。
/// 老查找（VLOOKUP/MATCH）的近似是纯文本比较，数字 9 vs 10 会比错——新函数用类型感知版。
fn val_cmp(a: &Val, b: &Val) -> std::cmp::Ordering {
    if let (Val::Num(x), Val::Num(y)) = (a, b) {
        x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal)
    } else {
        a.text().cmp(&b.text())
    }
}

/// 从区域实参里取出形状；不是区域（纯字面标量）就报错。
/// v0.372 起单格引用也是 1×1 区域（此前单格引用被标量化，ROW/COLUMN 拿不到坐标）——
/// 副作用：VLOOKUP 等把单格当查找表时从「整条命令报错」变成 Excel 语义 #N/A。
fn arg_range(a: &Arg, fname: &str) -> Result<RangeVal, CmdError> {
    match a {
        Arg::Range(r) => Ok(r.clone()),
        Arg::Scalar(_) => Err(CmdError::Eval(format!("{fname} 需要区域参数"))),
    }
}

/// 匹配模式：FALSE / 0 / "FALSE" / 省略 → 精确；TRUE / 1 / "TRUE" → 近似。
/// 查找函数的第 4 参数（VLOOKUP/HLOOKUP）与 MATCH 的第 3 参数共用。
fn lookup_approx(args: &[Arg], idx: usize, default: bool) -> bool {
    match args.get(idx) {
        None => default,
        Some(a) => match &a.scalar() {
            Val::Bool(b) => *b,
            Val::Num(n) => *n != 0.0,
            Val::Str(s) => s.eq_ignore_ascii_case("TRUE") || s == "1",
            _ => default,
        },
    }
}

/// VLOOKUP / HLOOKUP 共用：在首列（或首行）扫描找 lookup，返回第 index 列（或行）的格。
/// approx=true 时要求首列/首行升序——与 Excel 一致，不校验有序性（诚实边界）。
fn lookup_scan(table: &RangeVal, lookup: &Val, index: usize, horizontal: bool, approx: bool) -> Val {
    let not_found = Val::Err("#N/A".into());
    if horizontal {
        // 在首行（row 0）逐列找
        if index == 0 || index > table.rows {
            return Val::Err("#REF!".into());
        }
        if !approx {
            for c in 0..table.cols {
                if let Some(v) = table.at(0, c) {
                    if lookup_eq(v, lookup) {
                        return table.at(index - 1, c).cloned().unwrap_or(not_found);
                    }
                }
            }
            return not_found;
        }
        // 近似：首行升序，取「<= lookup 的最后一列」，首列即默认兜底
        let mut best: Option<usize> = None;
        for c in 0..table.cols {
            if let Some(v) = table.at(0, c) {
                let le = match (v, lookup) {
                    (Val::Num(x), Val::Num(y)) => x <= y,
                    _ => v.text() <= lookup.text(),
                };
                if le {
                    best = Some(c);
                }
            }
        }
        match best {
            Some(c) => table.at(index - 1, c).cloned().unwrap_or(not_found),
            None => not_found,
        }
    } else {
        // 在首列（col 0）逐行找
        if index == 0 || index > table.cols {
            return Val::Err("#REF!".into());
        }
        if !approx {
            for r in 0..table.rows {
                if let Some(v) = table.at(r, 0) {
                    if lookup_eq(v, lookup) {
                        return table.at(r, index - 1).cloned().unwrap_or(not_found);
                    }
                }
            }
            return not_found;
        }
        let mut best: Option<usize> = None;
        for r in 0..table.rows {
            if let Some(v) = table.at(r, 0) {
                let le = match (v, lookup) {
                    (Val::Num(x), Val::Num(y)) => x <= y,
                    _ => v.text() <= lookup.text(),
                };
                if le {
                    best = Some(r);
                }
            }
        }
        match best {
            Some(r) => table.at(r, index - 1).cloned().unwrap_or(not_found),
            None => not_found,
        }
    }
}

/// 求值入口（单表，无跨表上下文）。既有测试与单表调用用它，行为不变。
fn eval_with(src: &str, sheet: &crate::xlsx::SheetPayload, stack: &mut HashSet<String>) -> Result<Val, CmdError> {
    eval_opt(src, None, sheet, stack)
}

/// 求值入口（带可选工作簿上下文，跨表引用靠它）。
fn eval_opt(
    src: &str,
    book: Option<&crate::xlsx::WorkbookPayload>,
    sheet: &crate::xlsx::SheetPayload,
    stack: &mut HashSet<String>,
) -> Result<Val, CmdError> {
    let toks = tokenize(src)?;
    let mut p = Parser { toks, pos: 0, sheet, book, stack };
    p.expr()
}

/// 求值入口（整本工作簿 + 目标表名），供命令层在跨表场景下调用。
fn eval_in_book(
    src: &str,
    book: &crate::xlsx::WorkbookPayload,
    sheet_name: &str,
    stack: &mut HashSet<String>,
) -> Result<Val, CmdError> {
    let sheet = book
        .sheets
        .iter()
        .find(|s| s.name == sheet_name)
        .ok_or_else(|| CmdError::NoSheet(sheet_name.to_string()))?;
    eval_opt(src, Some(book), sheet, stack)
}

// ---------------------------------------------------------------------------
// Session 与命令注册表
// ---------------------------------------------------------------------------

pub struct Session {
    pub workbook: WorkbookPayload,
    pub path: Option<String>,
    pub dirty: bool,
}

impl Session {
    pub fn open(path: &str) -> Result<Self, CmdError> {
        let wb = crate::xlsx::read_xlsx_sync(path.to_string()).map_err(|e| CmdError::Io(e.0))?;
        Ok(Self {
            workbook: wb,
            path: Some(path.to_string()),
            dirty: false,
        })
    }
    pub fn save(&mut self, path: Option<&str>) -> Result<Vec<String>, CmdError> {
        let p = path
            .map(|s| s.to_string())
            .or_else(|| self.path.clone())
            .ok_or_else(|| CmdError::BadArgs("未指定保存路径".into()))?;
        let warnings = crate::xlsx::write_xlsx_sync(p.clone(), std::mem::take(&mut self.workbook))
            .map_err(|e| CmdError::Io(e.0))?;
        // write 消费了 workbook，重新读入以供后续命令继续操作
        self.workbook = crate::xlsx::read_xlsx_sync(p).map_err(|e| CmdError::Io(e.0))?;
        self.dirty = false;
        Ok(warnings)
    }
    fn sheet_mut(&mut self, name: &str) -> Result<&mut crate::xlsx::SheetPayload, CmdError> {
        self.workbook
            .sheets
            .iter_mut()
            .find(|s| s.name == name)
            .ok_or_else(|| CmdError::NoSheet(name.to_string()))
    }
    fn sheet(&self, name: &str) -> Result<&crate::xlsx::SheetPayload, CmdError> {
        self.workbook
            .sheets
            .iter()
            .find(|s| s.name == name)
            .ok_or_else(|| CmdError::NoSheet(name.to_string()))
    }
}

pub struct CommandSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub run: fn(&mut Session, &Value) -> Result<Value, CmdError>,
}

fn param<'a>(p: &'a Value, key: &str) -> Result<&'a Value, CmdError> {
    p.get(key).ok_or_else(|| CmdError::BadArgs(format!("缺少参数 {key}")))
}
fn param_str<'a>(p: &'a Value, key: &str) -> Result<&'a str, CmdError> {
    param(p, key)?
        .as_str()
        .ok_or_else(|| CmdError::BadArgs(format!("{key} 必须是字符串")))
}

fn cmd_info(s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    let sheets: Vec<Value> = s
        .workbook
        .sheets
        .iter()
        .map(|sh| {
            let max_r = sh.cells.iter().map(|c| c.r).max().map(|x| x + 1).unwrap_or(0);
            let max_c = sh.cells.iter().map(|c| c.c).max().map(|x| x + 1).unwrap_or(0);
            json!({ "name": sh.name, "rows": max_r, "cols": max_c, "cells": sh.cells.len() })
        })
        .collect();
    Ok(json!({ "sheets": sheets, "path": s.path, "dirty": s.dirty }))
}

fn cmd_sheet_list(s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    Ok(json!(s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>()))
}

fn cmd_read(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let a1 = param_str(p, "range")?;
    let (r1, c1, r2, c2) = parse_range(a1)?;
    // 公式格重算可能跨表，读矩阵时带整本工作簿
    let sh = resolve_sheet(Some(&s.workbook), name)?;
    let rows: Vec<Value> = read_matrix(sh, Some(&s.workbook), r1, c1, r2, c2)?
        .iter()
        .map(|row| json!(row.iter().map(|v| v.to_json()).collect::<Vec<_>>()))
        .collect();
    Ok(json!({ "sheet": name, "range": a1, "values": rows }))
}

fn cmd_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "cell")?.to_string();
    let (r, c) = parse_a1(&a1)?;
    let value = param(p, "value")?.clone();
    let sh = s.sheet_mut(&name)?;
    if let Some(cell) = sh.cells.iter_mut().find(|x| x.r == r && x.c == c) {
        cell.v = if value.is_null() { None } else { Some(value.clone()) };
    } else {
        sh.cells.push(CellPayload {
            r,
            c,
            v: if value.is_null() { None } else { Some(value.clone()) },
            f: None,
            s: None,
        });
    }
    s.dirty = true;
    Ok(json!({ "sheet": name, "cell": a1, "value": value }))
}

/// range.write：以区域左上角为锚点，把二维 values 批量铺开写入。
/// 字符串以 `=` 开头写成公式（f 字段、清空 v）；其余写值；null 清空该格。
/// 只改内存工作簿（与 cell.set 同构），写不写回文件由 workbook.save 决定。
fn cmd_write_range(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r0, c0, _r1, _c1) = parse_range(&a1)?;
    let values = param(p, "values")?
        .as_array()
        .ok_or_else(|| CmdError::BadArgs("values 必须是二维数组".into()))?;
    let sh = s.sheet_mut(&name)?;
    let mut written = 0usize;
    let mut max_r = r0;
    let mut max_c = c0;
    for (i, row) in values.iter().enumerate() {
        let row = row
            .as_array()
            .ok_or_else(|| CmdError::BadArgs("values 每行必须是数组".into()))?;
        for (j, val) in row.iter().enumerate() {
            let r = r0 + i as u32;
            let c = c0 + j as u32;
            max_r = max_r.max(r);
            max_c = max_c.max(c);
            // 目标格已存在就复用（避免重复 push），保持与 cell.set 一致的写入位置语义
            let idx = sh.cells.iter().position(|x| x.r == r && x.c == c);
            let (v, f) = cell_from_json(val);
            match idx {
                Some(k) => {
                    sh.cells[k].v = v;
                    sh.cells[k].f = f;
                }
                None => sh.cells.push(CellPayload { r, c, v, f, s: None }),
            }
            written += 1;
        }
    }
    s.dirty = true;
    let covered = format!("{}:{}", a1_of(r0, c0), a1_of(max_r, max_c));
    Ok(json!({ "sheet": name, "range": a1, "covered": covered, "written": written }))
}

/// 把 JSON 值拆成 (缓存值 v, 公式 f)：字符串以 `=` 开头视为公式（v 清空交求值器现算），
/// null 视为清空，其余作为字面值。
fn cell_from_json(val: &Value) -> (Option<Value>, Option<String>) {
    match val {
        Value::Null => (None, None),
        Value::String(s) if s.starts_with('=') => (None, Some(s.clone())),
        other => (Some(other.clone()), None),
    }
}

/// workbook.recalc：把整本工作簿所有公式格现算一遍，把数值结果写回缓存 v。
/// 两阶段：先借 `&workbook` 收集 (表序, 格序, 公式, 算出的值)，再借 `&mut workbook` 写回——
/// 避开「不可变借整本查公式 / 可变改写」的冲突。非数值结果（文本/布尔/错误）不写回缓存，
/// 只统计数量——xlsx 写手的 `<v>` 缓存只认数字，写别的会被当成非公式格落盘。
fn cmd_recalc(s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    // 阶段一：只读收集
    let mut updates: Vec<(usize, usize, Val)> = Vec::new();
    let mut formula_cells = 0usize;
    for (si, sh) in s.workbook.sheets.iter().enumerate() {
        let sheet_name = sh.name.clone();
        for (ci, cell) in sh.cells.iter().enumerate() {
            let Some(f) = cell.f.as_ref() else { continue };
            formula_cells += 1;
            // 逐格现算：eval_in_book 借 &s.workbook（与 sh 同为不可变，允许多重共享）
            let v = eval_in_book(f.trim_start_matches('='), &s.workbook, &sheet_name, &mut HashSet::new())
                .unwrap_or_else(|e| Val::Err(e.to_string()));
            updates.push((si, ci, v));
        }
    }
    // 阶段二：写回（仅数值）
    let mut written = 0usize;
    let mut errors = 0usize;
    for (si, ci, v) in updates {
        match v {
            Val::Num(n) => {
                s.workbook.sheets[si].cells[ci].v = Some(json!(n));
                written += 1;
            }
            Val::Err(_) => errors += 1,
            // 文本/布尔结果不写回（xlsx 缓存只认数字），计入 errors 之外单独忽略
            _ => {}
        }
    }
    s.dirty = true;
    Ok(json!({ "formula_cells": formula_cells, "written": written, "errors": errors }))
}

fn cmd_eval(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let formula = param_str(p, "formula")?;
    // 带整本工作簿上下文：formula 里可跨表引用 Sheet2!A1
    let v = eval_in_book(formula.trim_start_matches('='), &s.workbook, name, &mut HashSet::new())?;
    Ok(json!({ "sheet": name, "formula": formula, "result": v.to_json() }))
}

fn cmd_save(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let path = p.get("path").and_then(|v| v.as_str());
    let warnings = s.save(path)?;
    Ok(json!({ "ok": true, "warnings": warnings }))
}

fn cmd_commands(_s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    let list: Vec<Value> = catalog()
        .iter()
        .map(|c| json!({ "id": c.id, "label": c.label }))
        .collect();
    Ok(json!(list))
}

fn cmd_functions(_s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    let names = [
        "SUM", "AVG", "AVERAGE", "MIN", "MAX", "COUNT", "ABS", "ROUND", "IF", "LEN", "CONCAT",
        "POWER", "SQRT", "MOD", "INT", "UPPER", "LOWER", "TRIM", "LEFT", "RIGHT", "MID",
        "AND", "OR", "NOT", "IFERROR", "SUMIF", "COUNTIF",
        "VLOOKUP", "HLOOKUP", "INDEX", "MATCH",
        "MEDIAN", "MODE", "STDEV", "STDEVP", "VAR", "VARP", "LARGE", "SMALL",
        "COUNTIFS", "SUMIFS", "AVERAGEIF",
        "FIND", "SEARCH", "SUBSTITUTE", "REPLACE", "REPT", "EXACT", "TEXTJOIN", "T",
        "DATE", "YEAR", "MONTH", "DAY", "WEEKDAY", "DAYS", "DATEDIF", "EDATE", "EOMONTH",
        "FV", "PV", "PMT", "NPER", "RATE", "NPV", "IRR",
        "PI", "EXP", "LN", "LOG", "CEILING", "FLOOR", "TRUNC", "ROUNDUP", "ROUNDDOWN",
        "SIGN", "PRODUCT", "SUMSQ", "QUOTIENT", "GCD", "LCM",
        "IFS", "IFNA", "SWITCH", "CHOOSE", "XOR",
        "ISBLANK", "ISNUMBER", "ISTEXT", "ISLOGICAL", "ISERROR", "ISEVEN", "ISODD", "N", "NA",
        "XLOOKUP", "ROW", "COLUMN", "ROWS", "COLUMNS",
        "TIME", "HOUR", "MINUTE", "SECOND", "TODAY", "NOW", "WEEKNUM", "NETWORKDAYS", "WORKDAY", "YEARFRAC",
        "RANK", "QUARTILE", "PERCENTILE", "GEOMEAN", "HARMEAN", "COMBIN", "PERMUT", "CORREL", "SLOPE", "INTERCEPT",
        "NORMDIST", "NORMSDIST", "NORMINV", "NORMSINV", "BINOMDIST", "POISSON", "EXPONDIST", "FORECAST", "RSQ", "GAMMALN"
    ];
    Ok(Value::Array(names.iter().map(|n| json!(n)).collect()))
}

/// 快速填充（v0.358）：从若干 (源, 例子) 对推断变换，应用到一批源值。
/// 与 UI 无关——Agent 传值进来、拿值回去，写不写表由调用方决定（也可接 cell.set）。
fn cmd_flash_fill(_s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let examples = param(p, "examples")?
        .as_array()
        .ok_or_else(|| CmdError::BadArgs("examples 必须是 [[源,例子],...] 数组".into()))?;
    let mut pairs = Vec::new();
    for pair in examples {
        let arr = pair
            .as_array()
            .filter(|a| a.len() == 2)
            .ok_or_else(|| CmdError::BadArgs("每条例子必须是 [源,例子] 两元数组".into()))?;
        let to_text = |v: &Value| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            x => x.to_string(),
        };
        pairs.push((to_text(&arr[0]), to_text(&arr[1])));
    }
    let transform = crate::flash_fill::infer(&pairs)
        .ok_or_else(|| CmdError::BadArgs("例子不足以确定唯一规则，请多给几组".into()))?;
    let sources: Vec<String> = param(p, "sources")?
        .as_array()
        .ok_or_else(|| CmdError::BadArgs("sources 必须是数组".into()))?
        .iter()
        .map(|v| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            x => x.to_string(),
        })
        .collect();
    let filled = crate::flash_fill::apply_all(&transform, &sources);
    Ok(json!({
        "rule": transform.describe(),
        "sources": sources,
        "filled": filled
    }))
}

// ---------------------------------------------------------------------------
// 排序与筛选（v0.362，对标 GridCraft 的 sort_range / filter 两枚 MCP 工具）
// ---------------------------------------------------------------------------

/// 把区域读成行优先的 Val 矩阵（公式格按重算口径取值，与 range.read 一致）。
/// `book` 传整本工作簿以支持公式里的跨表引用；纯单表场景可传 None。
fn read_matrix(
    sheet: &crate::xlsx::SheetPayload,
    book: Option<&crate::xlsx::WorkbookPayload>,
    r1: u32,
    c1: u32,
    r2: u32,
    c2: u32,
) -> Result<Vec<Vec<Val>>, CmdError> {
    let mut rows = Vec::new();
    for r in r1..=r2 {
        let mut row = Vec::new();
        for c in c1..=c2 {
            row.push(cell_val(book, sheet, r, c, &mut HashSet::new())?);
        }
        rows.push(row);
    }
    Ok(rows)
}

/// 排序用的值次序：同类按值比，跨类按「数值 < 文本 < 布尔 < 错误」定序。
/// 这样一列混排（数字+文本+布尔）也有确定结果，不会因类型不同而无序。
fn sort_cmp(a: &Val, b: &Val) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a, b) {
        (Val::Num(x), Val::Num(y)) => x.partial_cmp(y).unwrap_or(Ordering::Equal),
        (Val::Str(x), Val::Str(y)) => x.cmp(y),
        (Val::Bool(x), Val::Bool(y)) => x.cmp(y),
        (Val::Err(x), Val::Err(y)) => x.cmp(y),
        _ => sort_rank(a).cmp(&sort_rank(b)),
    }
}

fn sort_rank(v: &Val) -> u8 {
    match v {
        Val::Num(_) => 0,
        Val::Str(_) => 1,
        Val::Bool(_) => 2,
        Val::Err(_) => 3,
    }
}

/// 1 基列号参数：接受 JSON 整数或浮点（Agent 常传 1.0），缺省为 1。
fn col_param(p: &Value, key: &str) -> usize {
    p.get(key).and_then(|v| v.as_f64()).unwrap_or(1.0).max(1.0) as usize
}

/// range.sort：按区域第 by 列（1 基）稳定排序，desc 控制升降。
/// 只返回排序后的行矩阵，不写回表格——写不写由调用方决定（与 flash.fill 同构）。
fn cmd_sort(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let a1 = param_str(p, "range")?;
    let (r1, c1, r2, c2) = parse_range(a1)?;
    let cols = (c2 - c1 + 1) as usize;
    let by = col_param(p, "by");
    if by > cols {
        return Err(CmdError::BadArgs(format!("by={by} 超出区域列数 {cols}")));
    }
    let desc = p.get("desc").and_then(|v| v.as_bool()).unwrap_or(false);
    let sh = resolve_sheet(Some(&s.workbook), name)?;
    let mut rows = read_matrix(sh, Some(&s.workbook), r1, c1, r2, c2)?;
    let k = by - 1;
    // sort_by 是稳定排序：等键行保持原相对顺序，与 Excel 稳定排序一致。
    rows.sort_by(|a, b| {
        let ord = sort_cmp(&a[k], &b[k]);
        if desc { ord.reverse() } else { ord }
    });
    let out: Vec<Value> = rows
        .iter()
        .map(|row| json!(row.iter().map(|v| v.to_json()).collect::<Vec<_>>()))
        .collect();
    Ok(json!({ "sheet": name, "range": a1, "by": by, "desc": desc, "rows": out }))
}

/// range.filter：按区域第 col 列（1 基）的条件筛行，条件语义复用 criteria_matches
/// （支持 > >= < <= <> = 与裸值相等）。返回命中的行矩阵与计数，不写回。
fn cmd_filter(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let a1 = param_str(p, "range")?;
    let (r1, c1, r2, c2) = parse_range(a1)?;
    let cols = (c2 - c1 + 1) as usize;
    let col = col_param(p, "col");
    if col > cols {
        return Err(CmdError::BadArgs(format!("col={col} 超出区域列数 {cols}")));
    }
    let criteria = param_str(p, "criteria")?;
    let sh = resolve_sheet(Some(&s.workbook), name)?;
    let rows = read_matrix(sh, Some(&s.workbook), r1, c1, r2, c2)?;
    let k = col - 1;
    let kept: Vec<Value> = rows
        .iter()
        .filter(|row| criteria_matches(&row[k], criteria))
        .map(|row| json!(row.iter().map(|v| v.to_json()).collect::<Vec<_>>()))
        .collect();
    Ok(json!({
        "sheet": name, "range": a1, "col": col, "criteria": criteria,
        "count": kept.len(), "rows": kept
    }))
}

pub fn catalog() -> Vec<CommandSpec> {
    vec![
        CommandSpec { id: "commands.list", label: "列举所有命令", run: cmd_commands },
        CommandSpec { id: "functions.list", label: "列举可用函数", run: cmd_functions },
        CommandSpec { id: "workbook.info", label: "工作簿信息", run: cmd_info },
        CommandSpec { id: "sheet.list", label: "列举工作表", run: cmd_sheet_list },
        CommandSpec { id: "range.read", label: "读单元格区域", run: cmd_read },
        CommandSpec { id: "cell.set", label: "写单个单元格", run: cmd_set },
        CommandSpec { id: "range.write", label: "批量写区域（值/公式）", run: cmd_write_range },
        CommandSpec { id: "formula.eval", label: "求值公式", run: cmd_eval },
        CommandSpec { id: "workbook.recalc", label: "全表重算（公式结果写回缓存）", run: cmd_recalc },
        CommandSpec { id: "flash.fill", label: "快速填充（从例子推断变换）", run: cmd_flash_fill },
        CommandSpec { id: "range.sort", label: "按列排序区域（返回结果矩阵）", run: cmd_sort },
        CommandSpec { id: "range.filter", label: "按条件筛选区域（返回命中行）", run: cmd_filter },
        CommandSpec { id: "workbook.save", label: "保存工作簿", run: cmd_save },
    ]
}

/// 统一执行入口。未知 id 报 BadArgs（Agent 应先 commands.list）。
pub fn execute(s: &mut Session, id: &str, params: &Value) -> Result<Value, CmdError> {
    let spec = catalog()
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| CmdError::BadArgs(format!("未知命令 {id}")))?;
    (spec.run)(s, params)
}

/// 命令是否存在（供 CLI 预检）。
pub fn has_command(id: &str) -> bool {
    catalog().iter().any(|c| c.id == id)
}

// ---------------------------------------------------------------------------
// 单测
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn wb(cells: Vec<(u32, u32, Value, Option<String>)>) -> WorkbookPayload {
        WorkbookPayload {
            sheets: vec![crate::xlsx::SheetPayload {
                name: "Sheet1".into(),
                cells: cells
                    .into_iter()
                    .map(|(r, c, v, f)| CellPayload { r, c, v: Some(v), f, s: None })
                    .collect(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }
    fn session(cells: Vec<(u32, u32, Value, Option<String>)>) -> Session {
        Session { workbook: wb(cells), path: None, dirty: false }
    }

    #[test]
    fn a1_roundtrip() {
        for (s, r, c) in [("A1", 0, 0), ("B2", 1, 1), ("Z1", 0, 25), ("AA1", 0, 26), ("AB3", 2, 27)] {
            assert_eq!(parse_a1(s).unwrap(), (r, c), "parse {s}");
            assert_eq!(a1_of(r, c), s, "format {s}");
        }
        assert_eq!(parse_a1("$C$4").unwrap(), (3, 2));
        assert_eq!(parse_a1("a1").unwrap(), (0, 0));
        assert!(parse_a1("1A").is_err());
        assert!(parse_a1("A0").is_err());
    }

    #[test]
    fn range_normalizes_order() {
        assert_eq!(parse_range("B2:A1").unwrap(), (0, 0, 1, 1));
        assert_eq!(parse_range("A1").unwrap(), (0, 0, 0, 0));
    }

    #[test]
    fn eval_arithmetic_and_refs() {
        let s = session(vec![
            (0, 0, json!(10), None),
            (1, 0, json!(20), None),
            (2, 0, json!(5), None),
        ]);
        let sh = &s.workbook.sheets[0];
        assert_eq!(eval_with("A1+A2", sh, &mut HashSet::new()).unwrap().as_num(), 30.0);
        assert_eq!(eval_with("A1*A3-2", sh, &mut HashSet::new()).unwrap().as_num(), 48.0);
        assert_eq!(eval_with("(A1+A2)/A3", sh, &mut HashSet::new()).unwrap().as_num(), 6.0);
    }

    #[test]
    fn eval_functions_and_range() {
        let s = session(vec![
            (0, 0, json!(1), None),
            (1, 0, json!(2), None),
            (2, 0, json!(3), None),
        ]);
        let sh = &s.workbook.sheets[0];
        assert_eq!(eval_with("SUM(A1:A3)", sh, &mut HashSet::new()).unwrap().as_num(), 6.0);
        assert_eq!(eval_with("MAX(A1:A3)", sh, &mut HashSet::new()).unwrap().as_num(), 3.0);
        assert_eq!(eval_with("IF(A1>0,100,200)", sh, &mut HashSet::new()).unwrap().as_num(), 100.0);
        assert_eq!(eval_with("ROUND(1.45,1)", sh, &mut HashSet::new()).unwrap().as_num(), 1.5);
    }

    #[test]
    fn eval_extended_functions() {
        let s = session(vec![
            (0, 0, json!(5), None),
            (1, 0, json!("Hello World"), None),
            (2, 0, json!(0), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // 数学
        assert_eq!(ev("POWER(A1,2)").as_num(), 25.0);
        assert_eq!(ev("SQRT(A1)").as_num(), 5f64.sqrt());
        assert_eq!(ev("MOD(A1,3)").as_num(), 2.0);
        assert_eq!(ev("INT(-1.2)").as_num(), -2.0);
        // 文本
        assert_eq!(ev("UPPER(A2)"), Val::Str("HELLO WORLD".into()));
        assert_eq!(ev("LEFT(A2,5)"), Val::Str("Hello".into()));
        assert_eq!(ev("RIGHT(A2,5)"), Val::Str("World".into()));
        assert_eq!(ev("MID(A2,7,5)"), Val::Str("World".into()));
        assert_eq!(ev("TRIM(\"  a   b \")"), Val::Str("a b".into()));
        // 逻辑
        assert_eq!(ev("AND(A1>0,A1<10)"), Val::Bool(true));
        assert_eq!(ev("OR(A1<0,A1>10)"), Val::Bool(false));
        assert_eq!(ev("NOT(A1>0)"), Val::Bool(false));
        assert_eq!(ev("IFERROR(1/C3,99)").as_num(), 99.0, "除零被 IFERROR 兜住");
    }

    #[test]
    fn eval_conditional_stats() {
        let s = session(vec![
            (0, 0, json!(10), None),
            (1, 0, json!(20), None),
            (2, 0, json!(30), None),
            (0, 1, json!(1), None),
            (1, 1, json!(2), None),
            (2, 1, json!(3), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        assert_eq!(ev("COUNTIF(A1:A3,\">15\")").as_num(), 2.0);
        assert_eq!(ev("SUMIF(A1:A3,\">15\")").as_num(), 50.0);
        assert_eq!(ev("SUMIF(A1:A3,\">15\",B1:B3)").as_num(), 5.0);
        assert_eq!(ev("COUNTIF(A1:A3,\"=20\")").as_num(), 1.0);
    }

    #[test]
    fn eval_lookup_functions() {
        // A 列是升序键（名字），B 列是值，C 列是附加文本
        let s = session(vec![
            (0, 0, json!("Apple"), None),  (0, 1, json!(10), None), (0, 2, json!("red"), None),
            (1, 0, json!("Banana"), None), (1, 1, json!(20), None), (1, 2, json!("yellow"), None),
            (2, 0, json!("Cherry"), None), (2, 1, json!(30), None), (2, 2, json!("red"), None),
            // D1:F3 横向表：首行是键，供 HLOOKUP
            (0, 3, json!("Apple"), None),  (0, 4, json!("Banana"), None), (0, 5, json!("Cherry"), None),
            (1, 3, json!(10), None),       (1, 4, json!(20), None),       (1, 5, json!(30), None),
            (2, 3, json!("red"), None),    (2, 4, json!("yellow"), None), (2, 5, json!("red"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // VLOOKUP 精确：省略第 4 参即精确
        assert_eq!(ev("VLOOKUP(\"Banana\",A1:C3,2)").as_num(), 20.0);
        assert_eq!(ev("VLOOKUP(\"Cherry\",A1:C3,3)"), Val::Str("red".into()));
        assert_eq!(ev("VLOOKUP(\"Banana\",A1:C3,2,FALSE)").as_num(), 20.0);
        // VLOOKUP 近似：升序，取 <= lookup 的最后一行
        assert_eq!(ev("VLOOKUP(\"Blueberry\",A1:C3,2,TRUE)").as_num(), 20.0);
        // 找不到 → #N/A
        assert_eq!(ev("VLOOKUP(\"Durian\",A1:C3,2)"), Val::Err("#N/A".into()));
        // 索引越界 → #REF!
        assert_eq!(ev("VLOOKUP(\"Apple\",A1:C3,9)"), Val::Err("#REF!".into()));
        // HLOOKUP：在 D1:F3 首行找键，返回第 2/3 行
        assert_eq!(ev("HLOOKUP(\"Banana\",D1:F3,3,FALSE)"), Val::Str("yellow".into()));
        assert_eq!(ev("HLOOKUP(\"Apple\",D1:F3,2,FALSE)").as_num(), 10.0);
        assert_eq!(ev("HLOOKUP(\"Zebra\",D1:F3,2,FALSE)"), Val::Err("#N/A".into()));
        // INDEX：二维行列 + 单行/单列省略
        assert_eq!(ev("INDEX(A1:C3,2,2)").as_num(), 20.0);
        assert_eq!(ev("INDEX(A1:C3,3,3)"), Val::Str("red".into()));
        assert_eq!(ev("INDEX(B1:B3,2)").as_num(), 20.0); // 单列省略列号
        assert_eq!(ev("INDEX(D1:F1,3)"), Val::Str("Cherry".into())); // 单行省略行号
        assert_eq!(ev("INDEX(A1:C3,9,9)"), Val::Err("#REF!".into()));
        // MATCH：精确 + 近似 + 找不到
        assert_eq!(ev("MATCH(\"Cherry\",A1:A3,0)").as_num(), 3.0);
        assert_eq!(ev("MATCH(\"Banana\",A1:A3,0)").as_num(), 2.0);
        assert_eq!(ev("MATCH(\"Blue\",A1:A3,1)").as_num(), 2.0); // 近似取 <= 最后位置
        assert_eq!(ev("MATCH(\"Durian\",A1:A3,0)"), Val::Err("#N/A".into()));
    }

    #[test]
    fn eval_xlookup_and_ref_functions() {
        // A 列升序键 + B 列值；A4/B4 放重复键验证 search_mode=-1
        let s = session(vec![
            (0, 0, json!("Apple"), None),  (0, 1, json!(10), None),
            (1, 0, json!("Banana"), None), (1, 1, json!(20), None),
            (2, 0, json!("Cherry"), None), (2, 1, json!(30), None),
            (3, 0, json!("Banana"), None), (3, 1, json!(40), None),
            // D1:F2 横向表：首行键、次行值
            (0, 3, json!("Apple"), None),  (0, 4, json!("Banana"), None), (0, 5, json!("Cherry"), None),
            (1, 3, json!(10), None),       (1, 4, json!(20), None),       (1, 5, json!(30), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // XLOOKUP 精确（垂直，默认从头扫）
        assert_eq!(ev("XLOOKUP(\"Banana\",A1:A3,B1:B3)").as_num(), 20.0);
        assert_eq!(ev("XLOOKUP(\"Cherry\",A1:A3,B1:B3)").as_num(), 30.0);
        // 找不到：省略 not_found → #N/A；给了 → 原样返回
        assert_eq!(ev("XLOOKUP(\"Durian\",A1:A3,B1:B3)"), Val::Err("#N/A".into()));
        assert_eq!(ev("XLOOKUP(\"Durian\",A1:A3,B1:B3,\"无\")"), Val::Str("无".into()));
        // 近似 match_mode=-1：≤ lookup 的最大值
        assert_eq!(ev("XLOOKUP(\"Blueberry\",A1:A3,B1:B3,\"x\",-1)").as_num(), 20.0);
        // 近似 match_mode=1：≥ lookup 的最小值（Apricot 介于 Apple/Banana 之间）
        assert_eq!(ev("XLOOKUP(\"Apricot\",A1:A3,B1:B3,\"x\",1)").as_num(), 20.0);
        // 数值键类型感知比较：9.5 按数值比 10 大 → 无 ≤ 候选（纯文本比较会误命中 10）
        assert_eq!(ev("XLOOKUP(9.5,B1:B3,A1:A3,\"x\",-1,1)"), Val::Str("x".into()));
        assert_eq!(ev("XLOOKUP(15,B1:B3,A1:A3,\"x\",-1,1)"), Val::Str("Apple".into()));
        // 水平查找：首行键、次行值
        assert_eq!(ev("XLOOKUP(\"Banana\",D1:F1,D2:F2)").as_num(), 20.0);
        // search_mode=-1 从尾扫：重复键取最后一个
        assert_eq!(ev("XLOOKUP(\"Banana\",A1:A4,B1:B4)").as_num(), 20.0);
        assert_eq!(ev("XLOOKUP(\"Banana\",A1:A4,B1:B4,\"x\",0,-1)").as_num(), 40.0);
        // 形状不符 → #VALUE!
        assert_eq!(ev("XLOOKUP(\"Banana\",A1:A2,A1:A3)"), Val::Err("#VALUE!".into()));
        // ROW / COLUMN（1 基，parse_a1 返回 0 基故 +1；多格引用取左上）
        assert_eq!(ev("ROW(A5)"), Val::Num(5.0), "ROW(A5) 应为 5");
        assert_eq!(ev("COLUMN(B1)").as_num(), 2.0);
        assert_eq!(ev("ROW(A3:B5)").as_num(), 3.0);
        assert_eq!(ev("COLUMN(B1:C2)").as_num(), 2.0);
        assert_eq!(ev("ROW(5)"), Val::Err("#VALUE!".into()), "无参形式不支持（无当前格坐标），标量也报 #VALUE!");
        // ROWS / COLUMNS
        assert_eq!(ev("ROWS(A1:C3)").as_num(), 3.0);
        assert_eq!(ev("COLUMNS(A1:C3)").as_num(), 3.0);
        assert_eq!(ev("ROWS(B1:B10)").as_num(), 10.0);
        assert_eq!(ev("COLUMNS(B10)").as_num(), 1.0);
    }

    #[test]
    fn eval_datetime_functions_ext() {
        // A5/B5 假日格（2026-01-06 周二、01-07 周三），供 NETWORKDAYS/WORKDAY 第 3 参
        let s = session(vec![
            (4, 0, json!(0), Some("=DATE(2026,1,6)".into())),
            (4, 1, json!(0), Some("=DATE(2026,1,7)".into())),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // TIME：日内小数、24h 取模、负值 #NUM!
        assert_eq!(ev("TIME(12,0,0)").as_num(), 0.5);
        assert_eq!(ev("TIME(27,0,0)").as_num(), 0.125, "27h 取模 24h = 3 点");
        assert_eq!(ev("TIME(0,0,86400)").as_num(), 0.0);
        assert_eq!(ev("TIME(-1,0,0)"), Val::Err("#NUM!".into()));
        // HOUR/MINUTE/SECOND：拆日内小数（秒数取整口径）
        assert_eq!(ev("HOUR(TIME(18,0,0))").as_num(), 18.0);
        assert_eq!(ev("MINUTE(TIME(14,15,0))").as_num(), 15.0);
        assert_eq!(ev("SECOND(TIME(14,15,30))").as_num(), 30.0);
        assert_eq!(ev("HOUR(0.75)").as_num(), 18.0);
        assert_eq!(ev("HOUR(-1)"), Val::Err("#NUM!".into()));
        // TODAY/NOW：读本地时钟，与 chrono 现算的当日序列号一致
        use chrono::Datelike;
        let now = chrono::Local::now();
        let d = now.date_naive();
        let expect = ymd_to_serial(d.year(), d.month(), d.day()).unwrap();
        assert_eq!(ev("TODAY()"), Val::Num(expect), "TODAY 应为本地当日序列号");
        assert!(ev("NOW()").as_num() >= ev("TODAY()").as_num(), "NOW 含日内小数不小于 TODAY");
        let h = ev("HOUR(NOW())").as_num();
        assert!((0.0..=23.0).contains(&h), "HOUR(NOW) 应在 0..23: {h}");
        // WEEKNUM：2026-01-01 周四。type1（周日起算）第 1 周 = 1/1..1/3，1/4 起第 2 周
        assert_eq!(ev("WEEKNUM(DATE(2026,1,1))").as_num(), 1.0);
        assert_eq!(ev("WEEKNUM(DATE(2026,1,3))").as_num(), 1.0);
        assert_eq!(ev("WEEKNUM(DATE(2026,1,4))").as_num(), 2.0);
        // type2（周一起算）：第 1 周 = 1/1..1/4，1/5 起第 2 周
        assert_eq!(ev("WEEKNUM(DATE(2026,1,4),2)").as_num(), 1.0);
        assert_eq!(ev("WEEKNUM(DATE(2026,1,5),2)").as_num(), 2.0);
        // type17（周日）与 type1 等价；非法 type 报 #NUM!
        assert_eq!(ev("WEEKNUM(DATE(2026,1,4),17)").as_num(), 2.0);
        assert_eq!(ev("WEEKNUM(DATE(2026,1,1),9)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("WEEKNUM(-5)"), Val::Err("#NUM!".into()));
        // NETWORKDAYS：2026-01-05(周一)..01-09(周五) = 5
        assert_eq!(ev("NETWORKDAYS(DATE(2026,1,5),DATE(2026,1,9))").as_num(), 5.0);
        assert_eq!(ev("NETWORKDAYS(DATE(2026,1,3),DATE(2026,1,4))").as_num(), 0.0, "周六..周日全排");
        // 整周 14 天 = 2 整周 ×5
        assert_eq!(ev("NETWORKDAYS(DATE(2026,1,5),DATE(2026,1,18))").as_num(), 10.0);
        // 假日格 A5/B5（01-06 周二、01-07 周三）各减一天 → 3
        assert_eq!(ev("NETWORKDAYS(DATE(2026,1,5),DATE(2026,1,9),A5:B5)").as_num(), 3.0);
        // 负区间返回负数（Excel 口径）
        assert_eq!(ev("NETWORKDAYS(DATE(2026,1,9),DATE(2026,1,5))").as_num(), -5.0);
        // WORKDAY：周一 +5 工作日 = 下周一；周五 +1 跳周末；负数向前回退
        assert_eq!(ev("WORKDAY(DATE(2026,1,5),5)").as_num(), ev("DATE(2026,1,12)").as_num());
        assert_eq!(ev("WORKDAY(DATE(2026,1,9),1)").as_num(), ev("DATE(2026,1,12)").as_num());
        assert_eq!(ev("WORKDAY(DATE(2026,1,12),-1)").as_num(), ev("DATE(2026,1,9)").as_num());
        // 假日跳过：第 1/2 个工作日依次是 01-08、01-09（01-06/01-07 均为假日）→ 01-09
        assert_eq!(ev("WORKDAY(DATE(2026,1,5),2,A5:B5)").as_num(), ev("DATE(2026,1,9)").as_num());
        // days=0 返回 start 本身（不校正是否工作日）
        assert_eq!(ev("WORKDAY(DATE(2026,1,3),0)").as_num(), ev("DATE(2026,1,3)").as_num());
        // YEARFRAC basis0（US 30/360）：半年 = 180/360
        assert_eq!(ev("YEARFRAC(DATE(2026,1,1),DATE(2026,7,1))").as_num(), 0.5);
        assert_eq!(ev("YEARFRAC(DATE(2026,1,1),DATE(2027,1,1),0)").as_num(), 1.0);
        // US 规则 d1=31→30：1/31..2/28 = (30*1 + 28-30)/360 = 28/360
        assert_eq!(ev("YEARFRAC(DATE(2026,1,31),DATE(2026,2,28),0)").as_num(), 28.0 / 360.0);
        // basis3（实际/365）：2026-01-01..07-01 = 181 天
        assert_eq!(ev("YEARFRAC(DATE(2026,1,1),DATE(2026,7,1),3)").as_num(), 181.0 / 365.0);
        // basis0 与 basis4 的 d2=31 差异：d1<30 时 US 保留 31、欧洲强制 30
        assert_eq!(ev("YEARFRAC(DATE(2026,3,29),DATE(2026,3,31),0)").as_num(), 2.0 / 360.0);
        assert_eq!(ev("YEARFRAC(DATE(2026,3,29),DATE(2026,3,31),4)").as_num(), 1.0 / 360.0);
        // start>end 报 #NUM!
        assert_eq!(ev("YEARFRAC(DATE(2026,7,1),DATE(2026,1,1))"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_stats_functions_ext() {
        // A1:A5 = 5x+3 对 x=C1:C5（完美线性供 CORREL/SLOPE/INTERCEPT）
        // E1:E5 含重复 90 供 RANK 重复取最优；G1:G3 常数列供分母 0 路径
        let s = session(vec![
            (0, 0, json!(8), None),  (0, 2, json!(1), None), (0, 4, json!(90), None), (0, 6, json!(7), None),
            (1, 0, json!(13), None), (1, 2, json!(2), None), (1, 4, json!(70), None), (1, 6, json!(7), None),
            (2, 0, json!(18), None), (2, 2, json!(3), None), (2, 4, json!(90), None), (2, 6, json!(7), None),
            (3, 0, json!(23), None), (3, 2, json!(4), None), (3, 4, json!(80), None),
            (4, 0, json!(28), None), (4, 2, json!(5), None), (4, 4, json!(50), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // RANK：降序（省略 order）最大 1；重复取最优；order=1 升序；不在列表 #N/A
        assert_eq!(ev("RANK(90,E1:E5)").as_num(), 1.0);
        assert_eq!(ev("RANK(70,E1:E5)").as_num(), 4.0, "90,90,80 三个大于 70 → 第 4");
        assert_eq!(ev("RANK(70,E1:E5,1)").as_num(), 2.0);
        assert_eq!(ev("RANK(99,E1:E5)"), Val::Err("#N/A".into()));
        // QUARTILE（INC 口径）：min/中位/max + 插值；越界 #NUM!
        assert_eq!(ev("QUARTILE(E1:E5,0)").as_num(), 50.0);
        assert_eq!(ev("QUARTILE(E1:E5,2)").as_num(), 80.0);
        assert_eq!(ev("QUARTILE(E1:E5,4)").as_num(), 90.0);
        assert_eq!(ev("QUARTILE(E1:E5,1)").as_num(), 70.0);
        assert_eq!(ev("QUARTILE(E1:E5,3)").as_num(), 90.0);
        assert_eq!(ev("QUARTILE(E1:E5,5)"), Val::Err("#NUM!".into()));
        // PERCENTILE：pos=(n-1)*k 线性插值（0.125 → pos 0.5 → (50+70)/2）
        assert_eq!(ev("PERCENTILE(E1:E5,0.25)").as_num(), 70.0);
        assert_eq!(ev("PERCENTILE(E1:E5,0.5)").as_num(), 80.0);
        assert_eq!(ev("PERCENTILE(E1:E5,0.125)").as_num(), 60.0);
        assert_eq!(ev("PERCENTILE(E1:E5,1.5)"), Val::Err("#NUM!".into()));
        // GEOMEAN/HARMEAN：任一值 ≤0 #NUM!
        assert_eq!(ev("GEOMEAN(1,4,16)").as_num(), 4.0);
        assert_eq!(ev("GEOMEAN(-1,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("HARMEAN(1,2,4)").as_num(), 12.0 / 7.0);
        assert_eq!(ev("HARMEAN(1,0,2)"), Val::Err("#NUM!".into()));
        // COMBIN/PERMUT：小数 floor、k>n #NUM!
        assert_eq!(ev("COMBIN(5,2)").as_num(), 10.0);
        assert_eq!(ev("COMBIN(5.9,2.9)").as_num(), 10.0, "Excel 对小数取 floor");
        assert_eq!(ev("COMBIN(2,5)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERMUT(5,2)").as_num(), 20.0);
        assert_eq!(ev("PERMUT(5,6)"), Val::Err("#NUM!".into()));
        // CORREL：完美线性 =1；常数列分母 0 #DIV/0!
        assert_eq!(ev("CORREL(A1:A5,C1:C5)").as_num(), 1.0);
        assert_eq!(ev("CORREL(C1:C5,C1:C5)").as_num(), 1.0);
        assert_eq!(ev("CORREL(G1:G3,C1:C3)"), Val::Err("#DIV/0!".into()));
        // SLOPE/INTERCEPT：y=5x+3；x 常数 #DIV/0!
        assert_eq!(ev("SLOPE(A1:A5,C1:C5)").as_num(), 5.0);
        assert_eq!(ev("INTERCEPT(A1:A5,C1:C5)").as_num(), 3.0);
        assert_eq!(ev("SLOPE(C1:C5,C1:C5)").as_num(), 1.0);
        // y 常数（水平线）：SLOPE=0、INTERCEPT=7；x 常数（竖直线）分母 0 #DIV/0!
        assert_eq!(ev("SLOPE(G1:G3,C1:C3)").as_num(), 0.0);
        assert_eq!(ev("INTERCEPT(G1:G3,C1:C3)").as_num(), 7.0);
        assert_eq!(ev("SLOPE(C1:C3,G1:G3)"), Val::Err("#DIV/0!".into()));
    }


    #[test]
    fn eval_distribution_functions() {
        // A1:A5 = 5x+3 对 x=C1:C5（FORECAST/RSQ 的完美线性）
        let s = session(vec![
            (0, 0, json!(8), None), (0, 2, json!(1), None),
            (1, 0, json!(13), None), (1, 2, json!(2), None),
            (2, 0, json!(18), None), (2, 2, json!(3), None),
            (3, 0, json!(23), None), (3, 2, json!(4), None),
            (4, 0, json!(28), None), (4, 2, json!(5), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |f: &str, want: f64| {
            let got = ev(f).as_num();
            assert!((got - want).abs() < 1e-8, "{f}: {got} != {want}");
        };
        close("NORMSDIST(0)", 0.5);
        close("NORMDIST(0,0,1,0)", 0.3989422804014327);
        close("NORMDIST(1,0,1,1)", 0.8413447460685429);
        close("NORMSINV(0.5)", 0.0);
        close("NORMINV(0.8413447460685429,0,1)", 1.0);
        close("BINOMDIST(2,5,0.5,0)", 0.3125);
        close("BINOMDIST(2,5,0.5,1)", 0.5);
        close("POISSON(2,3,0)", 0.22404180765538775);
        close("POISSON(2,3,1)", 0.42319008112684364);
        close("EXPONDIST(1,2,0)", 0.2706705664732254);
        close("EXPONDIST(1,2,1)", 0.8646647167633873);
        close("FORECAST(6,A1:A5,C1:C5)", 33.0);
        close("RSQ(A1:A5,C1:C5)", 1.0);
        close("GAMMALN(5)", 3.1780538303479458);
        close("GAMMALN(0.5)", 0.5723649429247001);
        assert_eq!(ev("NORMDIST(1,0,0,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("NORMSINV(0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BINOMDIST(6,5,0.5,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("POISSON(2,-1,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("EXPONDIST(-1,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("GAMMALN(0)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_depends_on_formula_cell() {
        let s = session(vec![
            (0, 0, json!(10), None),
            (1, 0, json!(0), Some("=A1*2".into())),
        ]);
        let sh = &s.workbook.sheets[0];
        assert_eq!(eval_with("A2+5", sh, &mut HashSet::new()).unwrap().as_num(), 25.0);
    }

    #[test]
    fn eval_detects_cycle() {
        let s = session(vec![
            (0, 0, json!(0), Some("=A2+1".into())),
            (1, 0, json!(0), Some("=A1+1".into())),
        ]);
        let sh = &s.workbook.sheets[0];
        let r = eval_with("A1", sh, &mut HashSet::new());
        assert!(matches!(r, Err(CmdError::Cycle(_))), "循环引用应报错: {r:?}");
    }

    #[test]
    fn evaluate_by_div_zero() {
        let s = session(vec![(0, 0, json!(0), None)]);
        let sh = &s.workbook.sheets[0];
        assert_eq!(eval_with("1/A1", sh, &mut HashSet::new()).unwrap(), Val::Err("#DIV/0!".into()));
    }

    #[test]
    fn commands_are_self_describing() {
        assert!(has_command("commands.list"));
        assert!(has_command("formula.eval"));
        assert!(!has_command("no.such"));
        let mut s = session(vec![]);
        let list = execute(&mut s, "commands.list", &json!({})).unwrap();
        assert!(list.as_array().unwrap().len() >= 8);
    }

    #[test]
    fn flash_fill_via_execute() {
        let mut s = session(vec![]);
        let r = execute(
            &mut s,
            "flash.fill",
            &json!({
                "examples": [["Doe, John", "John Doe"], ["Smith, Ann", "Ann Smith"]],
                "sources": ["Lee, Bruce", "King, Martin"]
            }),
        )
        .unwrap();
        assert_eq!(r["filled"][0], "Bruce Lee");
        assert_eq!(r["filled"][1], "Martin King");
        assert!(r["rule"].as_str().unwrap().contains("重排"));
        // 例子矛盾时如实报错，不猜
        assert!(execute(
            &mut s,
            "flash.fill",
            &json!({"examples": [["a", "X"], ["b", "?"]], "sources": ["c"]}),
        )
        .is_err());
    }

    #[test]
    fn sort_and_filter_via_execute() {
        // A 列键（文本）、B 列值（数字）
        let mut s = session(vec![
            (0, 0, json!("delta"), None), (0, 1, json!(4), None),
            (1, 0, json!("alpha"), None), (1, 1, json!(1), None),
            (2, 0, json!("charlie"), None), (2, 1, json!(3), None),
            (3, 0, json!("bravo"), None), (3, 1, json!(2), None),
        ]);
        // 按第 1 列文本升序 → alpha/bravo/charlie/delta
        let r = execute(&mut s, "range.sort", &json!({"sheet":"Sheet1","range":"A1:B4","by":1})).unwrap();
        assert_eq!(r["rows"][0][0], "alpha");
        assert_eq!(r["rows"][3][0], "delta");
        // 按第 2 列数字降序 → 4/3/2/1
        let r = execute(&mut s, "range.sort", &json!({"sheet":"Sheet1","range":"A1:B4","by":2,"desc":true})).unwrap();
        assert_eq!(r["rows"][0][1], 4.0);
        assert_eq!(r["rows"][3][1], 1.0);
        // 筛选：B 列 > 2 命中 3 与 4 两行
        let r = execute(&mut s, "range.filter", &json!({"sheet":"Sheet1","range":"A1:B4","col":2,"criteria":">2"})).unwrap();
        assert_eq!(r["count"], 2);
        assert_eq!(r["rows"][0][1], 4.0);
        // 筛选：A 列等于 charlie 命中 1 行
        let r = execute(&mut s, "range.filter", &json!({"sheet":"Sheet1","range":"A1:B4","col":1,"criteria":"=charlie"})).unwrap();
        assert_eq!(r["count"], 1);
        assert_eq!(r["rows"][0][0], "charlie");
        // 列号越界如实报错
        assert!(execute(&mut s, "range.sort", &json!({"sheet":"Sheet1","range":"A1:B4","by":9})).is_err());
        assert!(execute(&mut s, "range.filter", &json!({"sheet":"Sheet1","range":"A1:B4","col":9,"criteria":">0"})).is_err());
    }

    #[test]
    fn sort_is_stable_and_orders_mixed_types() {
        // 键全部相同（都 1），B 列记录原序，排序后应保持 0,1,2 原相对顺序（稳定）
        let mut s = session(vec![
            (0, 0, json!(1), None), (0, 1, json!(100), None),
            (1, 0, json!(1), None), (1, 1, json!(200), None),
            (2, 0, json!(1), None), (2, 1, json!(300), None),
        ]);
        let r = execute(&mut s, "range.sort", &json!({"sheet":"Sheet1","range":"A1:B3","by":1})).unwrap();
        assert_eq!(r["rows"][0][1], 100.0);
        assert_eq!(r["rows"][2][1], 300.0);

        // 混排类型：数值 < 文本 < 布尔 < 错误，定序确定不 panic
        let mut s2 = session(vec![
            (0, 0, json!("text"), None),
            (1, 0, json!(5), None),
            (2, 0, json!(true), None),
        ]);
        let r = execute(&mut s2, "range.sort", &json!({"sheet":"Sheet1","range":"A1:A3","by":1})).unwrap();
        assert_eq!(r["rows"][0][0], 5.0); // 数值最前
        assert_eq!(r["rows"][1][0], "text");
        assert_eq!(r["rows"][2][0], true);
    }

    #[test]
    fn eval_cross_sheet_reference() {
        // 两表工作簿：Sheet1 有键值，Sheet2 引用 Sheet1
        use crate::xlsx::{CellPayload, SheetPayload, WorkbookPayload};
        let mk = |name: &str, cells: Vec<(u32, u32, Value, Option<String>)>| SheetPayload {
            name: name.into(),
            cells: cells
                .into_iter()
                .map(|(r, c, v, f)| CellPayload { r, c, v: Some(v), f, s: None })
                .collect(),
            ..Default::default()
        };
        let book = WorkbookPayload {
            sheets: vec![
                mk("Sheet1", vec![
                    (0, 0, json!(10), None),
                    (1, 0, json!(20), None),
                    (2, 0, json!(30), None),
                ]),
                mk("Sheet2", vec![
                    (0, 0, json!(0), Some("=Sheet1!A1+1".into())),
                ]),
            ],
            ..Default::default()
        };
        let stack = &mut HashSet::new();
        // 跨表单格：Sheet1!A1 = 10
        assert_eq!(eval_in_book("Sheet1!A1", &book, "Sheet2", stack).unwrap().as_num(), 10.0);
        // 跨表区域求和：Sheet1!A1:A3 = 60
        assert_eq!(eval_in_book("SUM(Sheet1!A1:A3)", &book, "Sheet2", &mut HashSet::new()).unwrap().as_num(), 60.0);
        // 跨表 + 本地运算：Sheet1!A2 * 2 = 40
        assert_eq!(eval_in_book("Sheet1!A2*2", &book, "Sheet2", &mut HashSet::new()).unwrap().as_num(), 40.0);
        // 被引用的单元格自身是公式（Sheet2!A1 公式引用 Sheet1!A1）→ 11
        assert_eq!(eval_in_book("Sheet2!A1", &book, "Sheet1", &mut HashSet::new()).unwrap().as_num(), 11.0);
        // 不存在的表 → NoSheet
        assert!(matches!(
            eval_in_book("Nope!A1", &book, "Sheet2", &mut HashSet::new()),
            Err(CmdError::NoSheet(_))
        ));
        // 无工作簿上下文的单表 eval 遇跨表引用 → 如实报错
        let sh1 = &book.sheets[0];
        assert!(eval_with("Sheet2!A1", sh1, &mut HashSet::new()).is_err());
    }

    #[test]
    fn eval_math_functions_ext() {
        let s = session(vec![
            (0, 0, json!(2.5), None),
            (1, 0, json!(-2.5), None),
            (2, 0, json!(12), None),
            (3, 0, json!(18), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        // PI / EXP / LN / LOG
        assert!(close(ev("PI()").as_num(), std::f64::consts::PI));
        assert!(close(ev("EXP(0)").as_num(), 1.0));
        assert!(close(ev("LN(1)").as_num(), 0.0));
        assert!(close(ev("LOG(100)").as_num(), 2.0)); // 缺省底 10
        assert!(close(ev("LOG(8,2)").as_num(), 3.0));
        assert_eq!(ev("LN(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("LN(0)"), Val::Err("#NUM!".into()));
        // CEILING / FLOOR
        assert!(close(ev("CEILING(2.1)").as_num(), 3.0));
        assert!(close(ev("FLOOR(2.9)").as_num(), 2.0));
        assert!(close(ev("CEILING(7,5)").as_num(), 10.0));
        assert!(close(ev("FLOOR(7,5)").as_num(), 5.0));
        assert_eq!(ev("CEILING(1,0)"), Val::Err("#DIV/0!".into()));
        // TRUNC / ROUNDUP / ROUNDDOWN
        assert!(close(ev("TRUNC(-2.7)").as_num(), -2.0)); // 向零
        assert!(close(ev("ROUNDUP(2.1)").as_num(), 3.0));
        assert!(close(ev("ROUNDDOWN(2.9)").as_num(), 2.0));
        assert!(close(ev("ROUNDUP(-2.1)").as_num(), -3.0)); // 远离零
        assert!(close(ev("ROUNDDOWN(2.345,2)").as_num(), 2.34));
        // SIGN
        assert!(close(ev("SIGN(-5)").as_num(), -1.0));
        assert!(close(ev("SIGN(0)").as_num(), 0.0));
        // PRODUCT / SUMSQ
        assert!(close(ev("PRODUCT(A1:A4)").as_num(), 2.5 * -2.5 * 12.0 * 18.0));
        assert!(close(ev("SUMSQ(A3,A4)").as_num(), 144.0 + 324.0));
        // QUOTIENT / GCD / LCM
        assert!(close(ev("QUOTIENT(12,5)").as_num(), 2.0));
        assert_eq!(ev("QUOTIENT(1,0)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("GCD(A3,A4)").as_num(), 6.0)); // gcd(12,18)=6
        assert!(close(ev("LCM(A3,A4)").as_num(), 36.0)); // lcm(12,18)=36
        assert_eq!(ev("GCD(-1,2)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_financial_functions() {
        // A 列放现金流：-1000, 500, 500, 500（供 IRR 用区域引用）
        let s = session(vec![
            (0, 0, json!(-1000), None),
            (1, 0, json!(500), None),
            (2, 0, json!(500), None),
            (3, 0, json!(500), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-4;

        // FV(0.05, 10, -100, -1000)：期末付款 100、初值 1000，10 期 5%
        // 手算：1000*1.05^10 + 100*((1.05^10-1)/0.05)
        let fv_expect = 1000.0 * 1.05_f64.powi(10) + 100.0 * ((1.05_f64.powi(10) - 1.0) / 0.05);
        assert!(close(ev("FV(0.05,10,-100,-1000)").as_num(), fv_expect), "FV");
        // 分期付款终值应为正（付款方向为负，终值为正）
        assert!(ev("FV(0.05,10,-100)").as_num() > 0.0);
        // PV：FV 的逆运算，PV(0.05,10,-100,0) 应约等于 772.17（年金现值）
        let pv = ev("PV(0.05,10,-100)").as_num();
        let pv_expect = 100.0 * ((1.0 - 1.05_f64.powi(-10)) / 0.05);
        assert!(close(pv, pv_expect), "PV: got {pv} expect {pv_expect}");
        // PMT：10000 本金、10 期、5% 的年金付款（负数）
        let pmt = ev("PMT(0.05,10,10000)").as_num();
        assert!(pmt < 0.0, "PMT 应为负");
        // PMT 与 PV 互逆：PV(0.05,10,PMT) ≈ 10000
        let back = ev(&format!("PV(0.05,10,{})", pmt)).as_num();
        assert!(close(back, 10000.0), "PV(PMT) 回不到本金: {back}");
        // NPER：rate=0 时 1000/100=10 期
        assert!(close(ev("NPER(0,100,-1000)").as_num(), 10.0), "NPER 零利率");
        // RATE：已知 PMT 反解回 5%
        let rate = ev(&format!("RATE(10,{},10000)", pmt)).as_num();
        assert!(close(rate, 0.05), "RATE 应约 5%: {rate}");
        // NPV：rate=0 时等于各期求和
        assert!(close(ev("NPV(0,100,200,300)").as_num(), 600.0), "NPV 零利率");
        assert!(close(ev("NPV(0.1,110)").as_num(), 100.0), "NPV 单期折现");
        // IRR：初始 -1000、后续 500,500,500 → 约 23.375%
        let irr = ev("IRR(A1:A4)").as_num();
        assert!(close(irr, 0.23375), "IRR: {irr}");
    }

    #[test]
    fn eval_date_functions() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // Excel 基准：DATE(2024,1,15) 序列号 = 45306（2024-01-15）
        // 先核对往返：DATE 造序列号，再拆 YEAR/MONTH/DAY
        assert_eq!(ev("YEAR(DATE(2024,1,15))").as_num(), 2024.0);
        assert_eq!(ev("MONTH(DATE(2024,1,15))").as_num(), 1.0);
        assert_eq!(ev("DAY(DATE(2024,1,15))").as_num(), 15.0);
        // 已知锚点：DATE(2024,1,1) 序列号 = 45292
        assert_eq!(ev("DATE(2024,1,1)").as_num(), 45292.0);
        // Excel 虚构闰日：DATE(1900,1,1)=1, DATE(1900,2,28)=59, DATE(1900,3,1)=61
        assert_eq!(ev("DATE(1900,1,1)").as_num(), 1.0);
        assert_eq!(ev("DATE(1900,2,28)").as_num(), 59.0);
        assert_eq!(ev("DATE(1900,3,1)").as_num(), 61.0);
        // 月份越界滚动：DATE(2024,13,1) = 2025-01-01
        assert_eq!(ev("YEAR(DATE(2024,13,1))").as_num(), 2025.0);
        assert_eq!(ev("MONTH(DATE(2024,13,1))").as_num(), 1.0);
        // 非法日期：2023 不是闰年，2-29 越界 → 滚动到 3-1
        assert_eq!(ev("MONTH(DATE(2023,2,29))").as_num(), 3.0);
        assert_eq!(ev("DAY(DATE(2023,2,29))").as_num(), 1.0);
        // WEEKDAY：2024-01-15 是周一 → type=2 得 1，type=1（默认）周日=1 得 2
        assert_eq!(ev("WEEKDAY(DATE(2024,1,15),2)").as_num(), 1.0);
        assert_eq!(ev("WEEKDAY(DATE(2024,1,15),1)").as_num(), 2.0);
        // DAYS：2024-01-15 - 2024-01-01 = 14
        assert_eq!(ev("DAYS(DATE(2024,1,15),DATE(2024,1,1))").as_num(), 14.0);
        // DATEDIF：2020-01-01 到 2024-01-15 整 4 年
        assert_eq!(ev("DATEDIF(DATE(2020,1,1),DATE(2024,1,15),\"Y\")").as_num(), 4.0);
        // EDATE：2024-01-31 加 1 月 → 2024-02-29（闰年夹取）
        assert_eq!(ev("DAY(EDATE(DATE(2024,1,31),1))").as_num(), 29.0);
        assert_eq!(ev("MONTH(EDATE(DATE(2024,1,31),1))").as_num(), 2.0);
        // EOMONTH：2024-02 月末 = 29
        assert_eq!(ev("DAY(EOMONTH(DATE(2024,2,1),0))").as_num(), 29.0);
        assert_eq!(ev("DAY(EOMONTH(DATE(2023,2,1),0))").as_num(), 28.0);
    }

    #[test]
    fn eval_text_functions() {
        let s = session(vec![
            (0, 0, json!("Hello World"), None),
            (1, 0, json!("hello"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // FIND 区分大小写：W 在 "Hello World" 第 7 位
        assert_eq!(ev("FIND(\"W\",A1)").as_num(), 7.0);
        // FIND 找不到 → #VALUE!
        assert_eq!(ev("FIND(\"z\",A1)"), Val::Err("#VALUE!".into()));
        // SEARCH 不区分大小写：小写 w 也命中第 7 位
        assert_eq!(ev("SEARCH(\"w\",A1)").as_num(), 7.0);
        // FIND 带起点：从第 8 位起找不到 W（W 在第 7）
        assert_eq!(ev("FIND(\"W\",A1,8)"), Val::Err("#VALUE!".into()));
        // SUBSTITUTE 全换 / 只换第 2 个
        assert_eq!(ev("SUBSTITUTE(A1,\"l\",\"L\")"), Val::Str("HeLLo WorLd".into()));
        assert_eq!(ev("SUBSTITUTE(A1,\"l\",\"L\",2)"), Val::Str("HelLo World".into()));
        // REPLACE：把第 1~5 字换成 "Bye"
        assert_eq!(ev("REPLACE(A1,1,5,\"Bye\")"), Val::Str("Bye World".into()));
        // REPT
        assert_eq!(ev("REPT(\"ab\",3)"), Val::Str("ababab".into()));
        assert_eq!(ev("REPT(\"x\",-1)"), Val::Err("#VALUE!".into()));
        // EXACT 区分大小写
        assert_eq!(ev("EXACT(\"a\",\"a\")"), Val::Bool(true));
        assert_eq!(ev("EXACT(\"a\",\"A\")"), Val::Bool(false));
        // T：文本返回本身、数字返回空串
        assert_eq!(ev("T(\"abc\")"), Val::Str("abc".into()));
        assert_eq!(ev("T(123)"), Val::Str("".into()));
    }

    #[test]
    fn eval_textjoin_and_region() {
        // A 列三个值，含一个空串
        let s = session(vec![
            (0, 0, json!("a"), None),
            (1, 0, json!(""), None),
            (2, 0, json!("c"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // 忽略空：a|c
        assert_eq!(ev("TEXTJOIN(\"|\",TRUE,A1:A3)"), Val::Str("a|c".into()));
        // 不忽略空：a||c
        assert_eq!(ev("TEXTJOIN(\"|\",FALSE,A1:A3)"), Val::Str("a||c".into()));
        // 多参拼接
        assert_eq!(ev("TEXTJOIN(\"-\",TRUE,\"x\",\"y\",\"z\")"), Val::Str("x-y-z".into()));
    }

    #[test]
    fn eval_statistical_functions() {
        // A 列：1,2,3,4,5,5（众数为 5，中位数 3.5）
        let s = session(vec![
            (0, 0, json!(1), None),
            (1, 0, json!(2), None),
            (2, 0, json!(3), None),
            (3, 0, json!(4), None),
            (4, 0, json!(5), None),
            (5, 0, json!(5), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // 中位数：6 个数取中间两数(3,4)平均 = 3.5
        assert_eq!(ev("MEDIAN(A1:A6)").as_num(), 3.5);
        // 众数：5 出现两次
        assert_eq!(ev("MODE(A1:A6)").as_num(), 5.0);
        // 第 2 大 = 5，第 2 小 = 2
        assert_eq!(ev("LARGE(A1:A6,2)").as_num(), 5.0);
        assert_eq!(ev("SMALL(A1:A6,2)").as_num(), 2.0);
        // 越界 k → #NUM!
        assert_eq!(ev("LARGE(A1:A6,9)"), Val::Err("#NUM!".into()));
        // 样本方差：值 1..5,5 均值 = 20/6 = 3.333…，Σdev² 用同值核对
        let mean = 20.0 / 6.0;
        let sq: f64 = [1.0, 2.0, 3.0, 4.0, 5.0, 5.0].iter().map(|x| (x - mean) * (x - mean)).sum();
        let var_s = sq / 5.0;
        let var_p = sq / 6.0;
        assert!((ev("VAR(A1:A6)").as_num() - var_s).abs() < 1e-9);
        assert!((ev("VARP(A1:A6)").as_num() - var_p).abs() < 1e-9);
        assert!((ev("STDEV(A1:A6)").as_num() - var_s.sqrt()).abs() < 1e-9);
        assert!((ev("STDEVP(A1:A6)").as_num() - var_p.sqrt()).abs() < 1e-9);
    }

    #[test]
    fn eval_multi_criteria_aggregate() {
        // A 列类别、B 列数值、C 列标记
        let s = session(vec![
            (0, 0, json!("x"), None), (0, 1, json!(10), None), (0, 2, json!("y"), None),
            (1, 0, json!("x"), None), (1, 1, json!(20), None), (1, 2, json!("n"), None),
            (2, 0, json!("y"), None), (2, 1, json!(30), None), (2, 2, json!("y"), None),
            (3, 0, json!("x"), None), (3, 1, json!(40), None), (3, 2, json!("y"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // COUNTIFS：A=x 且 C=y → 第 0、3 行（10 和 40 那两行里 A=x,C=y）
        assert_eq!(ev("COUNTIFS(A1:A4,\"x\",C1:C4,\"y\")").as_num(), 2.0);
        // COUNTIFS 单条件退化
        assert_eq!(ev("COUNTIFS(A1:A4,\"x\")").as_num(), 3.0);
        // SUMIFS：求和区 B，条件 A=x 且 C=y → 10+40=50
        assert_eq!(ev("SUMIFS(B1:B4,A1:A4,\"x\",C1:C4,\"y\")").as_num(), 50.0);
        // AVERAGEIF：A=x 的 B 均值 → (10+20+40)/3
        assert_eq!(ev("AVERAGEIF(A1:A4,\"x\",B1:B4)").as_num(), 70.0 / 3.0);
        // AVERAGEIF 无命中 → #DIV/0!
        assert_eq!(ev("AVERAGEIF(A1:A4,\"z\",B1:B4)"), Val::Err("#DIV/0!".into()));
    }

    #[test]
    fn eval_logic_info_functions() {
        let s = session(vec![
            (0, 0, json!(5), None),
            (1, 0, json!("text"), None),
            (2, 0, json!(true), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // IFS：第一个为真的条件取值
        assert_eq!(ev("IFS(A1>10,\"big\",A1>3,\"mid\",TRUE,\"small\")"), Val::Str("mid".into()));
        assert_eq!(ev("IFS(A1>10,\"big\")"), Val::Err("#N/A".into()));
        // SWITCH：匹配分支；无匹配取 default
        assert_eq!(ev("SWITCH(A1,1,\"one\",5,\"five\",\"other\")"), Val::Str("five".into()));
        assert_eq!(ev("SWITCH(A1,1,\"one\",2,\"two\",\"other\")"), Val::Str("other".into()));
        // CHOOSE：1 基
        assert_eq!(ev("CHOOSE(2,\"a\",\"b\",\"c\")"), Val::Str("b".into()));
        assert_eq!(ev("CHOOSE(9,\"a\",\"b\")"), Val::Err("#VALUE!".into()));
        // XOR：真值个数为奇数则为真
        assert_eq!(ev("XOR(TRUE,TRUE,FALSE)"), Val::Bool(false)); // 2 真=偶
        assert_eq!(ev("XOR(TRUE,FALSE,FALSE)"), Val::Bool(true)); // 1 真=奇
        // IFNA：只接 #N/A
        assert_eq!(ev("IFNA(NA(),99)"), Val::Num(99.0));
        assert_eq!(ev("IFNA(1/0,99)"), Val::Err("#DIV/0!".into()));
        // 信息函数
        assert_eq!(ev("ISNUMBER(A1)"), Val::Bool(true));
        assert_eq!(ev("ISTEXT(A2)"), Val::Bool(true));
        assert_eq!(ev("ISLOGICAL(A3)"), Val::Bool(true));
        assert_eq!(ev("ISBLANK(\"\")"), Val::Bool(true));
        assert_eq!(ev("ISERROR(1/0)"), Val::Bool(true));
        assert_eq!(ev("ISEVEN(A1)"), Val::Bool(false)); // 5 是奇数
        assert_eq!(ev("ISODD(A1)"), Val::Bool(true));
        assert_eq!(ev("N(TRUE)").as_num(), 1.0);
        assert_eq!(ev("N(A2)").as_num(), 0.0); // 文本转 0
    }

    #[test]
    fn recalc_writes_formula_cache() {
        // A1=10, A2 公式 =A1*2（缓存 0 过时）, A3 公式 =A2+5（缓存 0 过时）
        let mut s = session(vec![
            (0, 0, json!(10), None),
            (1, 0, json!(0), Some("=A1*2".into())),
            (2, 0, json!(0), Some("=A2+5".into())),
        ]);
        let r = execute(&mut s, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(r["formula_cells"], 2);
        assert_eq!(r["written"], 2);
        assert_eq!(r["errors"], 0);
        // 缓存已写回：A2 = 20、A3 = A2+5 = 25
        assert_eq!(s.workbook.sheets[0].cells[1].v, Some(json!(20.0)));
        assert_eq!(s.workbook.sheets[0].cells[2].v, Some(json!(25.0)));
        assert!(s.dirty);
        // 错误格不计入 written：A4 = "=1/0"
        let mut s2 = session(vec![(0, 0, json!(0), Some("=1/0".into()))]);
        let r2 = execute(&mut s2, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(r2["formula_cells"], 1);
        assert_eq!(r2["errors"], 1);
        assert_eq!(r2["written"], 0);
    }

    #[test]
    fn range_write_bulk_and_formula() {
        let mut s = session(vec![]);
        // 批量写 2x2 值矩阵到 B2 锚点
        let r = execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"B2","values":[[1,2],[3,4]]}),
        )
        .unwrap();
        assert_eq!(r["written"], 4);
        assert_eq!(r["covered"], "B2:C3");
        assert!(s.dirty);
        // 读回：B2=1, C3=4
        let got = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":"B2:C3"})).unwrap();
        assert_eq!(got["values"][0][0], json!(1.0));
        assert_eq!(got["values"][1][1], json!(4.0));
        // 写公式：字符串以 = 开头 → 存 f，求值时现算
        execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"D1","values":[["=B2+C2"]]}),
        )
        .unwrap();
        let ev = execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=D1"})).unwrap();
        assert_eq!(ev["result"], json!(3.0)); // B2=1 + C2=2 → 3
        // null 清空：把 B2 清空后读回为 0
        execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"B2","values":[[null]]}),
        )
        .unwrap();
        let got2 = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":"B2"})).unwrap();
        assert_eq!(got2["values"][0][0], json!(0.0));
    }

    #[test]
    fn read_write_and_eval_via_execute() {
        let mut s = session(vec![(0, 0, json!(2), None), (1, 0, json!(3), None)]);
        execute(&mut s, "cell.set", &json!({"sheet":"Sheet1","cell":"C1","value":99})).unwrap();
        assert!(s.dirty);
        let got = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":"C1"})).unwrap();
        assert_eq!(got["values"][0][0], json!(99.0));
        let ev = execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=A1+A2+C1"})).unwrap();
        assert_eq!(ev["result"], json!(104.0));
        assert!(execute(&mut s, "nope", &json!({})).is_err());
        assert!(execute(&mut s, "range.read", &json!({"sheet":"Nope","range":"A1"})).is_err());
    }
}
