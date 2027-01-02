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
use std::collections::{HashMap, HashSet};

use crate::xlsx::{
    BorderSide, CellBorder, CellLinkPayload, CellNotePayload, CellPayload, CellStyle,
    CondFormatPayload, DataValidationPayload, MergeRange, RangeRect, SheetPayload,
    SheetPrintPayload, WorkbookPayload,
};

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

/// v0.392：A1 引用按 (dr, dc) 平移（`$` 锁定列/行；越界返回 `#REF!`）。
/// 不是合法「[ $ ]字母[ $ ]数字」引用形状、或原坐标已超 Excel 界限的返回 None（调用方原样保留）。
fn translate_ref_word(word: &str, dr: i64, dc: i64) -> Option<String> {
    let w = word.as_bytes();
    let mut i = 0usize;
    let col_abs = if w.get(i) == Some(&b'$') {
        i += 1;
        true
    } else {
        false
    };
    let ls = i;
    while i < w.len() && w[i].is_ascii_alphabetic() {
        i += 1;
    }
    if i == ls {
        return None;
    }
    let letters = &word[ls..i];
    let row_abs = if w.get(i) == Some(&b'$') {
        i += 1;
        true
    } else {
        false
    };
    let ds = i;
    while i < w.len() && w[i].is_ascii_digit() {
        i += 1;
    }
    if i == ds || i != w.len() {
        return None;
    }
    let digits = &word[ds..i];
    let mut col: i64 = 0;
    for b in letters.bytes() {
        col = col * 26 + (b.to_ascii_uppercase() - b'A' + 1) as i64;
        if col > 16_384 {
            return None; // 不像合法列（A..XFD），原样保留
        }
    }
    let row: i64 = digits.parse().ok()?;
    if !(1..=1_048_576).contains(&row) {
        return None;
    }
    let new_col = if col_abs { col } else { col + dc };
    let new_row = if row_abs { row } else { row + dr };
    if !(1..=16_384).contains(&new_col) || !(1..=1_048_576).contains(&new_row) {
        return Some("#REF!".to_string());
    }
    let mut out = String::new();
    if col_abs {
        out.push('$');
    }
    out.push_str(&col_letter((new_col - 1) as u32));
    if row_abs {
        out.push('$');
    }
    out.push_str(&new_row.to_string());
    Some(out)
}

/// v0.392：把公式里的 A1 引用按 (dr, dc) 平移——Excel 剪贴板语义。
/// - `$A$1` 行列都锁、`$A1` 锁列、`A$1` 锁行，未锁的轴才加位移；
/// - 跨表前缀（`Sheet2!` / `'Sheet 1'!`）原样保留，只平移后面的引用；
/// - 双引号字符串字面量、引号表名、函数名（词后紧跟 `(`，如 LOG10( )）不碰；
/// - 平移后越界写 `#REF!`。
fn translate_formula(src: &str, dr: i64, dc: i64) -> String {
    let b = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0usize;
    while i < b.len() {
        let ch = src[i..].chars().next().unwrap();
        let clen = ch.len_utf8();
        if ch == '"' {
            // 字符串字面量原样搬（沿用求值器的 \ 转义口径）
            out.push('"');
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' && i + 1 < b.len() {
                    let c2 = src[i + 1..].chars().next().unwrap();
                    out.push('\\');
                    out.push(c2);
                    i += 1 + c2.len_utf8();
                    continue;
                }
                if b[i] == b'"' {
                    out.push('"');
                    i += 1;
                    break;
                }
                let c = src[i..].chars().next().unwrap();
                out.push(c);
                i += c.len_utf8();
            }
            continue;
        }
        if ch == '\'' {
            // 带引号的表名前缀 'Sheet 1'! 整段原样搬（含紧跟的 !）
            let start = i;
            i += 1;
            while i < b.len() && b[i] != b'\'' {
                i += 1;
            }
            if i < b.len() {
                i += 1;
            }
            if i < b.len() && b[i] == b'!' {
                i += 1;
            }
            out.push_str(&src[start..i]);
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '$' || ch == '_' {
            let start = i;
            while i < b.len()
                && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$' || b[i] == b'.')
            {
                i += 1;
            }
            // 词后紧跟 `!` → 表名前缀（Sheet2!），连 ! 原样搬
            if i < b.len() && b[i] == b'!' {
                i += 1;
                out.push_str(&src[start..i]);
                continue;
            }
            let word = &src[start..i];
            let mut k = i;
            while k < b.len() && b[k] == b' ' {
                k += 1;
            }
            let is_call = k < b.len() && b[k] == b'(';
            if !is_call && !word.contains('.') {
                if let Some(newword) = translate_ref_word(word, dr, dc) {
                    out.push_str(&newword);
                    continue;
                }
            }
            out.push_str(word);
            continue;
        }
        out.push(ch);
        i += clen;
    }
    out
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
    /// v0.392：错误常量字面量（`#REF!` 等）——公式平移越界写出的 `#REF!` 也走这里。
    ErrLit(String),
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
        // v0.392：错误常量字面量（#REF! 等）——公式平移越界会写出 `#REF!`，也允许公式里直接写。
        if ch == '#' {
            const ERRS: [&str; 7] =
                ["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A"];
            let rest = &b[i..];
            let hit = ERRS.iter().find(|c| {
                c.len() <= rest.len()
                    && c.bytes().zip(rest.iter()).all(|(x, y)| x.eq_ignore_ascii_case(y))
            });
            if let Some(code) = hit {
                out.push(Tok::ErrLit((*code).to_string()));
                i += code.len();
                continue;
            }
            return Err(CmdError::Eval("无法识别的错误字面量".into()));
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
            // 纯 A1 引用（可带 $）优先认成 Ref；否则 Ident（函数名）。
            // v0.391：词后紧跟 `(` 的是函数调用——LOG10( / ATAN2( 这类「字母+数字」函数名
            // 以前被 parse_a1 认成引用（LOG 列 10 行），导致 LOG10 函数根本进不来。
            let mut k = i;
            while k < b.len() && b[k] == b' ' {
                k += 1;
            }
            let is_call = k < b.len() && b[k] == b'(';
            let bare = word.replace('$', "");
            if !word.starts_with('\'') && !is_call && parse_a1(&bare).is_ok() && !bare.contains('.') {
                out.push(Tok::Ref(word.to_string()));
            } else {
                out.push(Tok::Ident(word.to_string()));
            }
            continue;
        }
        // v0.385：命名区域允许 Unicode（「预算」「税率」）。此前分词器只认 ASCII 开头，
        // 非 ASCII 字节落到下面按 2 字节切 `src[i..i+2]`，在多字节字符中间切断直接 panic。
        if b[i] >= 0x80 {
            let ch = src[i..].chars().next().unwrap();
            if ch.is_alphabetic() {
                let start = i;
                let mut j = i;
                while j < b.len() {
                    let c = src[j..].chars().next().unwrap();
                    if c.is_alphanumeric() || c == '_' || c == '.' {
                        j += c.len_utf8();
                    } else {
                        break;
                    }
                }
                let word = &src[start..j];
                if j < b.len() && b[j] == b'!' {
                    out.push(Tok::SheetName(word.to_string()));
                    i = j + 1;
                } else {
                    out.push(Tok::Ident(word.to_string()));
                    i = j;
                }
                continue;
            }
            return Err(CmdError::Eval(format!("不支持的字符 {ch}")));
        }
        let two = if i + 1 < b.len() && b[i] < 0x80 && b[i + 1] < 0x80 {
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
    /// v0.400：与 vals 同序的「真空」标记——表里没这格，或这格既无值也无公式。
    /// 求值器对空格的取值是 `Val::Num(0.0)`，单看值分不出「0」与「空」；
    /// COUNTA / COUNTBLANK / ISBLANK 必须靠这个标记（Excel 口径）。
    blanks: Vec<bool>,
    /// 跨表引用（Sheet2!A1）时记表名；同表引用为 None（ISFORMULA/FOLLOWTEXT/SHEET 要用）。
    sheet: Option<String>,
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
    /// v0.428：条件统计的 blank 口径——Range 带逐格真空标记（空条件 "" 匹配空白格要用），
    /// Scalar/单值没有（恒 false）。
    fn vals_blanks(&self) -> (Vec<Val>, Option<Vec<bool>>) {
        match self {
            Arg::Scalar(v) => (vec![v.clone()], None),
            Arg::Range(r) => (r.vals.clone(), Some(r.blanks.clone())),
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

// v0.432（方向75）：逻辑族条件求值对齐 Excel / GridCraft。
// 与宽松的 Val::truthy（文本非空即真、错误静默为假）不同，IF/IFS/AND/OR/NOT/XOR/SWITCH 要求：
// 错误原样传播，数值按非 0 判定，标量文本仅 "TRUE"/"FALSE" 与空串可转，其余文本 #VALUE!；
// 引用区域中的文本与真空白格按微软 AND 文档忽略，有效逻辑值全无则 #VALUE!。
fn logical_bool(v: &Val) -> Val {
    match v {
        Val::Bool(b) => Val::Bool(*b),
        Val::Num(n) => Val::Bool(*n != 0.0),
        Val::Str(s) => {
            let t = s.trim();
            if t.eq_ignore_ascii_case("TRUE") {
                Val::Bool(true)
            } else if t.is_empty() || t.eq_ignore_ascii_case("FALSE") {
                Val::Bool(false)
            } else {
                Val::Err("#VALUE!".into())
            }
        }
        Val::Err(e) => Val::Err(e.clone()),
    }
}

fn logical_args(args: &[Arg]) -> Result<Vec<bool>, Val> {
    let mut out = Vec::new();
    for a in args {
        match a {
            Arg::Scalar(v) => match logical_bool(v) {
                Val::Bool(b) => out.push(b),
                e => return Err(e),
            },
            Arg::Range(r) => {
                for (i, v) in r.vals.iter().enumerate() {
                    if r.blanks.get(i).copied().unwrap_or(false) {
                        continue;
                    }
                    match v {
                        Val::Bool(b) => out.push(*b),
                        Val::Num(n) => out.push(*n != 0.0),
                        Val::Err(e) => return Err(Val::Err(e.clone())),
                        Val::Str(_) => {}
                    }
                }
            }
        }
    }
    if out.is_empty() {
        return Err(Val::Err("#VALUE!".into()));
    }
    Ok(out)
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
    index: &EvalIndex,
) -> Result<Val, CmdError> {
    // v0.390：查格走索引 O(1)（此前每查一次线性扫 `cells`；语义同为重复坐标取第一条）。
    // 非公式格（SUM 整列这类大量裸引用）直接取值：不拼 key、不进循环检测栈——
    // 它们不可能成环，进栈只是白付一次字符串分配。
    let cp = match index.cell(sheet, r, c) {
        None => return Ok(Val::Num(0.0)),
        Some(cp) if cp.f.is_none() => {
            return Ok(cp.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0)));
        }
        Some(cp) => cp,
    };
    let key = format!("{}!{}", sheet.name, a1_of(r, c));
    // v0.390：先看求值缓存——`workbook.recalc` 共用一份，链式公式不重复展开
    if let Some(v) = index.memo.borrow().get(&key) {
        return Ok(v.clone());
    }
    if !stack.insert(key.clone()) {
        return Err(CmdError::Cycle(key));
    }
    // 重算优先（对标 GridCraft 依赖图）：有公式就现算，不读 xlsx 里的过时缓存 v。
    // 函数不认识/语法不支持时回落缓存值，保持可读；但循环引用必须如实上抛。
    let f = cp.f.as_deref().unwrap_or("");
    let out = match eval_opt(f.trim_start_matches('='), book, sheet, stack, index, Some((r, c))) {
        Ok(v) => v,
        Err(e @ CmdError::Cycle(_)) => {
            stack.remove(&key);
            return Err(e);
        }
        Err(_) => cp.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0)),
    };
    stack.remove(&key);
    // 正常算完（含 Val::Err 结果）才入缓存；循环错误已在上方原样上抛
    index.memo.borrow_mut().insert(key, out.clone());
    Ok(out)
}

// ---------------------------------------------------------------------------
// 格子索引（v0.389 性能）：按坐标找格不再逐格线性扫
// ---------------------------------------------------------------------------

/// 坐标 → `cells` 里的下标。命令层按坐标找格的地方不少，逐格 `iter().position()`
/// 在万格量级是平方复杂度（v0.389 实测 1 万格刷格式 1,651.7 ms）；先建一次索引再查是线性的。
/// 同一坐标若有重复条目，索引保留**第一条**，与 `iter().find()` 的既有语义逐字一致。
type CellIndex = HashMap<(u32, u32), usize>;

fn cell_index(sheet: &crate::xlsx::SheetPayload) -> CellIndex {
    let mut idx = CellIndex::with_capacity(sheet.cells.len());
    for (i, c) in sheet.cells.iter().enumerate() {
        idx.entry((c.r, c.c)).or_insert(i);
    }
    idx
}

// ---------------------------------------------------------------------------
// 求值索引（v0.390）：把 cell_index 穿进公式求值（cell_val / Parser / eval_opt）
// ---------------------------------------------------------------------------

/// 一次求值周期共享的「表名 → 坐标索引」集合。
/// v0.389 只把 `cell_index` 接进命令层四处；`cell_val` 每查一格仍是
/// `sheet.cells.iter().find(...)`，公式的每次引用解析都是线性扫描，`workbook.recalc`
/// 几千条公式时为平方级。索引随求值链一路传下去：`eval_with` / `eval_in_book` 入口建一份，
/// `workbook.recalc` 整本只建一次、所有公式共用；`read_matrix` 遇第一条公式格才建。
/// 语义与 `cell_index` 一致：同坐标若有多条，保留第一条（与 `iter().find()` 同义）。
struct EvalIndex {
    by_sheet: HashMap<String, CellIndex>,
    /// 公式求值缓存（v0.390）：key 同循环检测栈（`表名!A1`）→ 已算出且已出栈的结果。
    /// 只在一次求值周期内有效：`cmd_recalc` 整本共用一份，所以链式公式只算一遍；
    /// 单条求值/每次 `eval_with` 各建一份，天然不会跨命令陈旧。
    /// 只缓存正常算完的公式格（含 `Val::Err` 错误值）；循环引用不进缓存。
    memo: std::cell::RefCell<HashMap<String, Val>>,
}

impl EvalIndex {
    fn from_book(book: &crate::xlsx::WorkbookPayload) -> Self {
        let mut by_sheet = HashMap::with_capacity(book.sheets.len());
        for sh in &book.sheets {
            // 重名表只认第一张（与 resolve_sheet 的 find 同义）
            by_sheet.entry(sh.name.clone()).or_insert_with(|| cell_index(sh));
        }
        Self { by_sheet, memo: std::cell::RefCell::new(HashMap::new()) }
    }
    fn from_sheet(sheet: &crate::xlsx::SheetPayload) -> Self {
        let mut by_sheet = HashMap::with_capacity(1);
        by_sheet.insert(sheet.name.clone(), cell_index(sheet));
        Self { by_sheet, memo: std::cell::RefCell::new(HashMap::new()) }
    }
    fn cell<'s>(
        &self,
        sheet: &'s crate::xlsx::SheetPayload,
        r: u32,
        c: u32,
    ) -> Option<&'s crate::xlsx::CellPayload> {
        self.by_sheet
            .get(sheet.name.as_str())?
            .get(&(r, c))
            .and_then(|&i| sheet.cells.get(i))
    }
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

/// v0.400：这格在表里是不是「真空」——没有这条记录，或记录里既无值也无公式。
/// 有公式的格不算空（哪怕公式算出 ""，COUNTA 仍计 1；COUNTBLANK 另按空文本计）。
fn cell_is_blank(
    sheet: &crate::xlsx::SheetPayload,
    index: &EvalIndex,
    r: u32,
    c: u32,
) -> bool {
    match index.cell(sheet, r, c) {
        None => true,
        Some(cp) => {
            let no_value = matches!(&cp.v, None | Some(Value::Null));
            no_value && cp.f.is_none()
        }
    }
}

struct Parser<'a> {
    toks: Vec<Tok>,
    pos: usize,
    sheet: &'a crate::xlsx::SheetPayload,
    book: Option<&'a crate::xlsx::WorkbookPayload>,
    stack: &'a mut HashSet<String>,
    index: &'a EvalIndex,
    /// v0.426：公式所在格的 0 基坐标（命令层「无格上下文」求值时是 None）。
    /// ROW()/COLUMN() 无参形式、CELL 缺省引用、INDIRECT 的 R1C1 相对坐标都靠它。
    at: Option<(u32, u32)>,
    /// v0.427：1904 日期系统（workbookPr date1904）。全部日期序列号换算按它进出。
    d1904: bool,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }
    /// 命名区域查找：当前表作用域优先，其次工作簿级；返回 (公式文本, 作用域键)。
    fn name_lookup(&self, name: &str) -> Option<(String, String)> {
        let book = self.book?;
        let local = book.defined_names.iter().find(|d| {
            d.sheet.as_deref() == Some(self.sheet.name.as_str())
                && d.name.eq_ignore_ascii_case(name)
        });
        let hit = local.or_else(|| {
            book.defined_names
                .iter()
                .find(|d| d.sheet.is_none() && d.name.eq_ignore_ascii_case(name))
        })?;
        Some((hit.value.clone(), hit.sheet.clone().unwrap_or_default()))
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
            Some(Tok::ErrLit(e)) => {
                self.pos += 1;
                Ok(Val::Err(e))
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
                cell_val(self.book, self.sheet, r, c, self.stack, self.index)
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
                            sum += cell_val(self.book, target, r, c, self.stack, self.index)?.as_num();
                        }
                    }
                    return Ok(Val::Num(sum));
                }
                let (r, c) = parse_a1(&first)?;
                cell_val(self.book, target, r, c, self.stack, self.index)
            }
            Some(Tok::Ident(name)) => {
                self.pos += 1;
                if self.eat(&Tok::LParen) {
                    self.call(&name)
                } else if let Some((raw, scope)) = self.name_lookup(&name) {
                    let key = format!("name:{}!{}", scope.to_lowercase(), name.to_lowercase());
                    if !self.stack.insert(key.clone()) {
                        return Err(CmdError::Cycle(key));
                    }
                    let expr = raw.strip_prefix('=').unwrap_or(&raw).trim();
                    let out = eval_opt(expr, self.book, self.sheet, self.stack, self.index, self.at);
                    self.stack.remove(&key);
                    out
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
                let mut blanks = Vec::new();
                for r in r1..=r2 {
                    for c in c1..=c2 {
                        blanks.push(cell_is_blank(target, self.index, r, c));
                        vals.push(cell_val(self.book, target, r, c, self.stack, self.index)?);
                    }
                }
                out.push(Arg::Range(RangeVal {
                    r1,
                    c1,
                    rows: (r2 - r1 + 1) as usize,
                    cols: (c2 - c1 + 1) as usize,
                    vals,
                    blanks,
                    sheet: Some(sn),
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
                let mut blanks = Vec::new();
                for r in r1..=r2 {
                    for c in c1..=c2 {
                        blanks.push(cell_is_blank(self.sheet, self.index, r, c));
                        vals.push(cell_val(self.book, self.sheet, r, c, self.stack, self.index)?);
                    }
                }
                out.push(Arg::Range(RangeVal {
                    r1,
                    c1,
                    rows: (r2 - r1 + 1) as usize,
                    cols: (c2 - c1 + 1) as usize,
                    vals,
                    blanks,
                    sheet: None,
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
                    let blank = cell_is_blank(self.sheet, self.index, r, c);
                    let v = cell_val(self.book, self.sheet, r, c, self.stack, self.index)?;
                    out.push(Arg::Range(RangeVal {
                        r1: r,
                        c1: c,
                        rows: 1,
                        cols: 1,
                        vals: vec![v],
                        blanks: vec![blank],
                        sheet: None,
                    }));
                }
            } else if let Some(fname) = self.whole_ref_call() {
                // v0.426：整枚实参是 INDIRECT(...)/OFFSET(...) 时收成 Arg::Range——
                // SUM(INDIRECT("A1:B2"))、ROW(OFFSET(A1,1,0)) 这类才拿得到「引用本身」。
                // 参与算术（INDIRECT("A1")+1）的仍走 expr()，由 call() 按标量取左上角。
                self.pos += 2; // 函数名与 (
                let sub = self.args()?; // 吃掉本次调用的 )
                let a = self.eval_ref_call(&fname, &sub)?;
                out.push(a);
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
                sum += cell_val(self.book, self.sheet, r, c, self.stack, self.index)?.as_num();
            }
        }
        Ok(Val::Num(sum))
    }
    /// v0.426：当前位置是否是一整枚引用型调用 `INDIRECT(...)` / `OFFSET(...)`。
    /// 条件：标识符 + `(`，配对括号之后紧跟 `,`、`)` 或输入结束（整枚实参就是它）。
    /// 是则返回大写函数名。只有整枚实参才收成引用；`INDIRECT("A1")+1` 仍走表达式按标量求值。
    fn whole_ref_call(&self) -> Option<String> {
        let name = match self.peek() {
            Some(Tok::Ident(n)) => n.to_ascii_uppercase(),
            _ => return None,
        };
        if !matches!(name.as_str(), "INDIRECT" | "OFFSET") {
            return None;
        }
        if self.toks.get(self.pos + 1) != Some(&Tok::LParen) {
            return None;
        }
        let mut depth = 0i32;
        let mut i = self.pos + 1;
        while i < self.toks.len() {
            match self.toks[i] {
                Tok::LParen => depth += 1,
                Tok::RParen => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        if i >= self.toks.len() {
            return None;
        }
        match self.toks.get(i + 1) {
            None | Some(Tok::Comma) | Some(Tok::RParen) => Some(name),
            _ => None,
        }
    }
    /// v0.426：求值引用型调用（INDIRECT/OFFSET）。成功产出 Arg::Range；
    /// 引用/参数错误按单元格错误值包成 Arg::Scalar(Val::Err)（上层函数自己决定怎么接）；
    /// 语法错误与循环引用等 CmdError 原样上抛。
    fn eval_ref_call(&mut self, fname: &str, args: &[Arg]) -> Result<Arg, CmdError> {
        match fname {
            "INDIRECT" => self.indirect_ref(args),
            "OFFSET" => self.offset_ref(args),
            _ => Ok(Arg::Scalar(Val::Err("#VALUE!".into()))),
        }
    }
    /// v0.426：INDIRECT(ref_text, [a1]) → 引用。a1 缺省 TRUE（A1 式，容许 `$` 与单引号表名）；
    /// FALSE 走 R1C1（绝对 R3C2、相对 R[-1]C[1]，相对坐标需格上下文 self.at）。
    /// 引用文本非法/表不存在/越界/格数超 REF_MAX_CELLS 一律 #REF!；参数错误传播。
    fn indirect_ref(&mut self, args: &[Arg]) -> Result<Arg, CmdError> {
        if args.is_empty() || args.len() > 2 {
            return Ok(Arg::Scalar(Val::Err("#VALUE!".into())));
        }
        let first = args[0].scalar();
        if let Val::Err(e) = first {
            return Ok(Arg::Scalar(Val::Err(e)));
        }
        let a1 = match args.get(1).map(|a| a.scalar()) {
            None => true,
            Some(Val::Bool(b)) => b,
            Some(Val::Num(n)) => n != 0.0,
            Some(Val::Str(s)) => {
                let t = s.trim();
                if t.eq_ignore_ascii_case("TRUE") || t == "1" {
                    true
                } else if t.eq_ignore_ascii_case("FALSE") || t == "0" {
                    false
                } else {
                    return Ok(Arg::Scalar(Val::Err("#VALUE!".into())));
                }
            }
            Some(Val::Err(e)) => return Ok(Arg::Scalar(Val::Err(e))),
        };
        let text = first.text();
        let s = text.trim();
        if s.is_empty() {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        let Some((sheet_part, ref_part)) = split_sheet_ref(s) else {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        };
        let target: &'a crate::xlsx::SheetPayload = match sheet_part.as_deref() {
            None => self.sheet,
            Some(sn) => match self.pick_sheet(sn) {
                Some(sh) => sh,
                None => return Ok(Arg::Scalar(Val::Err("#REF!".into()))),
            },
        };
        let rect = if a1 {
            parse_range(ref_part).ok()
        } else {
            parse_r1c1_range(ref_part, self.at)
        };
        let Some((r1, c1, r2, c2)) = rect else {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        };
        if r2 >= MAX_SHEET_ROWS || c2 >= MAX_SHEET_COLS {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        if (r2 - r1 + 1) as u64 * (c2 - c1 + 1) as u64 > REF_MAX_CELLS as u64 {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        let sheet = if sheet_part.is_some() { Some(target.name.clone()) } else { None };
        let rv = self.build_range(target, r1, c1, r2, c2, sheet)?;
        Ok(Arg::Range(rv))
    }
    /// v0.426：OFFSET(reference, rows, cols, [height], [width]) → 引用。
    /// reference 必须是引用；rows/cols 可负（截断取整）；height/width 缺省沿用原尺寸，
    /// 非正、越出工作表、或物化格数超 REF_MAX_CELLS 返回 #REF!；参数非数值 #VALUE!。
    fn offset_ref(&mut self, args: &[Arg]) -> Result<Arg, CmdError> {
        if args.len() < 3 || args.len() > 5 {
            return Ok(Arg::Scalar(Val::Err("#VALUE!".into())));
        }
        let base = match &args[0] {
            Arg::Range(r) => r,
            Arg::Scalar(_) => return Ok(Arg::Scalar(Val::Err("#VALUE!".into()))),
        };
        let mut nums: Vec<i64> = Vec::with_capacity(4);
        for a in &args[1..] {
            let v = a.scalar();
            if let Val::Err(e) = v {
                return Ok(Arg::Scalar(Val::Err(e)));
            }
            let n = match &v {
                Val::Num(x) if x.is_finite() => *x,
                Val::Bool(_) => v.as_num(),
                Val::Str(s) => match s.trim().parse::<f64>() {
                    Ok(x) if x.is_finite() => x,
                    _ => return Ok(Arg::Scalar(Val::Err("#VALUE!".into()))),
                },
                _ => return Ok(Arg::Scalar(Val::Err("#VALUE!".into()))),
            };
            // 截断取整：as i64 对超界值做饱和（随后越界检查会拒掉）
            nums.push(n.trunc() as i64);
        }
        let h = nums.get(2).copied().unwrap_or(base.rows as i64);
        let w = nums.get(3).copied().unwrap_or(base.cols as i64);
        if h <= 0 || w <= 0 {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        let r1 = base.r1 as i64 + nums[0];
        let c1 = base.c1 as i64 + nums[1];
        if r1 < 0 || c1 < 0 {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        let r2 = r1.saturating_add(h - 1);
        let c2 = c1.saturating_add(w - 1);
        if r2 >= MAX_SHEET_ROWS as i64 || c2 >= MAX_SHEET_COLS as i64 {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        if (h as u128) * (w as u128) > REF_MAX_CELLS as u128 {
            return Ok(Arg::Scalar(Val::Err("#REF!".into())));
        }
        let target: &'a crate::xlsx::SheetPayload = match base.sheet.as_deref() {
            None => self.sheet,
            Some(sn) => match self.pick_sheet(sn) {
                Some(sh) => sh,
                None => return Ok(Arg::Scalar(Val::Err("#REF!".into()))),
            },
        };
        let rv = self.build_range(
            target, r1 as u32, c1 as u32, r2 as u32, c2 as u32, base.sheet.clone(),
        )?;
        Ok(Arg::Range(rv))
    }
    /// v0.426：按表名取目标表（大小写不敏感）；无工作簿上下文或找不到返回 None。
    fn pick_sheet(&self, name: &str) -> Option<&'a crate::xlsx::SheetPayload> {
        let book: &'a crate::xlsx::WorkbookPayload = self.book?;
        book.sheets.iter().find(|s| s.name.eq_ignore_ascii_case(name))
    }
    /// v0.426：按（目标表, 0 基左上/右下坐标）现读一份 RangeVal（INDIRECT/OFFSET 共用）。
    fn build_range(
        &mut self,
        target: &'a crate::xlsx::SheetPayload,
        r1: u32,
        c1: u32,
        r2: u32,
        c2: u32,
        sheet: Option<String>,
    ) -> Result<RangeVal, CmdError> {
        let rows = (r2 - r1 + 1) as usize;
        let cols = (c2 - c1 + 1) as usize;
        let mut vals = Vec::with_capacity(rows * cols);
        let mut blanks = Vec::with_capacity(rows * cols);
        for r in r1..=r2 {
            for c in c1..=c2 {
                blanks.push(cell_is_blank(target, self.index, r, c));
                vals.push(cell_val(self.book, target, r, c, self.stack, self.index)?);
            }
        }
        Ok(RangeVal { r1, c1, rows, cols, vals, blanks, sheet })
    }
    /// v0.426：CELL(info_type, [reference])。info_type 小写口径；无 reference 时用当前格 self.at。
    /// v0.428：format/prefix/color/parentheses 四键接目标格真实样式（数字格式码与水平对齐），
    /// 其余未建模信息按 Excel 对「常规格式普通格」的默认值报：protect=1；width 由列宽像素
    /// (px−5)/7 四舍五入（缺省 64px→8）；filename 无工作簿文件名上下文、返回空串。
    /// 未知 info_type → #VALUE!。
    fn eval_cell(&mut self, args: &[Arg]) -> Result<Val, CmdError> {
        if args.is_empty() || args.len() > 2 {
            return Ok(Val::Err("#VALUE!".into()));
        }
        let info = args[0].scalar();
        let key = match &info {
            Val::Err(e) => return Ok(Val::Err(e.clone())),
            v => v.text().trim().to_ascii_lowercase(),
        };
        // (目标表, 行, 列, 显式表名, 缓存值/是否真空)——引用实参直接取区域里的首格；
        // 缺省引用（当前格）时值为 None 延迟读取：address/row/col/type 等不需要读值，
        // 否则 =CELL("address") 写在当前格会把自己当引用读出循环（Cycle）。
        let (target, r, c, explicit_sheet, cached): (
            &'a crate::xlsx::SheetPayload,
            u32,
            u32,
            Option<String>,
            Option<(Val, bool)>,
        ) = match args.get(1) {
            Some(Arg::Range(rv)) => {
                let target: &'a crate::xlsx::SheetPayload = match rv.sheet.as_deref() {
                    None => self.sheet,
                    Some(sn) => match self.pick_sheet(sn) {
                        Some(sh) => sh,
                        None => return Ok(Val::Err("#REF!".into())),
                    },
                };
                (
                    target,
                    rv.r1,
                    rv.c1,
                    rv.sheet.clone(),
                    Some((
                        rv.vals.first().cloned().unwrap_or(Val::Num(0.0)),
                        rv.blanks.first().copied().unwrap_or(true),
                    )),
                )
            }
            Some(Arg::Scalar(Val::Err(e))) => return Ok(Val::Err(e.clone())),
            Some(Arg::Scalar(_)) => return Ok(Val::Err("#VALUE!".into())),
            None => match self.at {
                Some((r, c)) => (self.sheet, r, c, None, None),
                None => return Ok(Val::Err("#VALUE!".into())),
            },
        };
        let has_formula = self
            .index
            .cell(target, r, c)
            .map(|cp| cp.f.is_some())
            .unwrap_or(false);
        let out = match key.as_str() {
            "address" => {
                let addr = format!("${}${}", col_letter(c), r + 1);
                let same_sheet = match explicit_sheet.as_deref() {
                    None => true,
                    Some(sn) => sn.eq_ignore_ascii_case(&self.sheet.name),
                };
                if same_sheet {
                    Val::Str(addr)
                } else {
                    Val::Str(format!("{}!{addr}", quote_sheet_name(&target.name)))
                }
            }
            "col" => Val::Num((c + 1) as f64),
            "row" => Val::Num((r + 1) as f64),
            "contents" => {
                let (val, blank) = match cached {
                    Some(x) => x,
                    None => {
                        let blank = cell_is_blank(self.sheet, self.index, r, c);
                        let val = cell_val(self.book, self.sheet, r, c, self.stack, self.index)?;
                        (val, blank)
                    }
                };
                if blank {
                    Val::Num(0.0)
                } else {
                    val
                }
            }
            "type" => {
                let blank = match &cached {
                    Some((_, b)) => *b,
                    None => cell_is_blank(self.sheet, self.index, r, c),
                };
                let t = if blank {
                    "b"
                } else if has_formula {
                    "v"
                } else {
                    // 非公式格：文本常量记 "l"（缓存值或表里存的 v 都行），其余记 "v"。
                    let is_text = match &cached {
                        Some((v, _)) => matches!(v, Val::Str(_)),
                        None => self
                            .index
                            .cell(target, r, c)
                            .and_then(|cp| cp.v.as_ref())
                            .map(|v| matches!(json_to_val(v), Val::Str(_)))
                            .unwrap_or(false),
                    };
                    if is_text {
                        "l"
                    } else {
                        "v"
                    }
                };
                Val::Str(t.to_string())
            }
            "width" => {
                let px = target.col_widths.get(&c).copied().unwrap_or(64.0);
                Val::Num(((px - 5.0) / 7.0).round().max(0.0))
            }
            // v0.428：format/color/parentheses 接目标格真实数字格式码（CellStyle.nf），
            // prefix 接水平对齐（left→'、right→"、center→^，Lotus 遗产语义）。
            // 无样式格按 Excel 对「常规格式普通格」的默认值：format="G"、color=0、parentheses=0。
            "format" => {
                let nf = self
                    .index
                    .cell(target, r, c)
                    .and_then(|cp| cp.s.as_ref())
                    .and_then(|s| s.nf.as_deref());
                Val::Str(cell_format_code(nf))
            }
            "prefix" => {
                let ho = self
                    .index
                    .cell(target, r, c)
                    .and_then(|cp| cp.s.as_ref())
                    .and_then(|s| s.ho.clone());
                Val::Str(match ho.as_deref() {
                    Some("left") => "'".into(),
                    Some("right") => "\"".into(),
                    Some("center") => "^".into(),
                    _ => String::new(),
                })
            }
            "protect" => Val::Num(1.0),
            "color" | "parentheses" => {
                let nf = self
                    .index
                    .cell(target, r, c)
                    .and_then(|cp| cp.s.as_ref())
                    .and_then(|s| s.nf.as_deref())
                    .unwrap_or("");
                Val::Num(if key == "color" { cell_format_color(nf) } else { cell_format_parens(nf) })
            }
            "filename" => Val::Str(String::new()),
            _ => Val::Err("#VALUE!".into()),
        };
        Ok(out)
    }
    /// v0.428：SUBTOTAL/AGGREGATE 的嵌套小计剔除——区域里公式为 SUBTOTAL/AGGREGATE 的格
    /// 从聚合收集中去掉（避免重复计数；Excel 官方口径）。Scalar 实参不剔（没有来源格）。
    fn collect_values_skip_nested(&self, args: &[Arg]) -> Vec<(Val, bool)> {
        let mut out = Vec::new();
        for arg in args {
            match arg {
                Arg::Scalar(v) => out.push((v.clone(), false)),
                Arg::Range(r) => {
                    let target = match r.sheet.as_deref() {
                        None => Some(self.sheet),
                        Some(sn) => self.pick_sheet(sn),
                    };
                    for (i, v) in r.vals.iter().enumerate() {
                        let blank = r.blanks.get(i).copied().unwrap_or(false);
                        // vals 行主序物化：按 idx 反算格坐标查公式文本
                        let nested = target
                            .and_then(|t| {
                                let row = r.r1 + (i / r.cols.max(1)) as u32;
                                let col = r.c1 + (i % r.cols.max(1)) as u32;
                                self.index.cell(t, row, col)
                            })
                            .and_then(|cp| cp.f.as_ref())
                            .map(|f| is_nested_agg_formula(f))
                            .unwrap_or(false);
                        if !nested {
                            out.push((v.clone(), blank));
                        }
                    }
                }
            }
        }
        out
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
            // v0.416：A 系列在直接参数中计入逻辑/数字文本，在区域中只额外计入逻辑值。
            "AVERAGEA" | "MAXA" | "MINA" => {
                let values = match collect_a_values(&args) {
                    Ok(v) => v,
                    Err(e) => return Ok(Val::Err(e)),
                };
                if u == "AVERAGEA" {
                    if values.is_empty() { return Ok(Val::Err("#DIV/0!".into())); }
                    Ok(Val::Num(values.iter().sum::<f64>() / values.len() as f64))
                } else if values.is_empty() {
                    Ok(Val::Num(0.0))
                } else if u == "MAXA" {
                    Ok(Val::Num(values.iter().copied().fold(f64::NEG_INFINITY, f64::max)))
                } else {
                    Ok(Val::Num(values.iter().copied().fold(f64::INFINITY, f64::min)))
                }
            }
            "MIN" => Ok(Val::Num(nums.iter().copied().fold(f64::INFINITY, f64::min))),
            "MAX" => Ok(Val::Num(nums.iter().copied().fold(f64::NEG_INFINITY, f64::max))),
            // v0.400：COUNT 改 Excel 口径——区域里只数数值格（真空格、文本、逻辑、错误都不计）；
            // 直接写进参数表的数字、逻辑值与「文本形式的数字」照旧计入。
            "COUNT" => {
                let mut n = 0.0;
                for a in &args {
                    match a {
                        Arg::Scalar(v) => {
                            let counts = match v {
                                Val::Num(_) | Val::Bool(_) => true,
                                Val::Str(s) => s.trim().parse::<f64>().is_ok(),
                                Val::Err(_) => false,
                            };
                            if counts {
                                n += 1.0;
                            }
                        }
                        Arg::Range(r) => {
                            for (i, v) in r.vals.iter().enumerate() {
                                let blank = r.blanks.get(i).copied().unwrap_or(false);
                                if !blank && matches!(v, Val::Num(_)) {
                                    n += 1.0;
                                }
                            }
                        }
                    }
                }
                Ok(Val::Num(n))
            }
            "ABS" => Ok(Val::Num(n0().abs())),
            "ROUND" => {
                let f = 10f64.powi(nums.get(1).copied().unwrap_or(0.0) as i32);
                Ok(Val::Num((n0() * f).round() / f))
            }
            "IF" => {
                let cond = match logical_bool(&scalars.first().cloned().unwrap_or(Val::Num(0.0))) {
                    Val::Bool(b) => b,
                    e => return Ok(e),
                };
                let hit = if cond { 1 } else { 2 };
                Ok(scalars.get(hit).cloned().unwrap_or_else(|| Val::Bool(cond)))
            }
            "LEN" => Ok(Val::Num(s0().chars().count() as f64)),
            // v0.421：布尔按 Excel 口径文本化为大写 TRUE/FALSE（CONCATENATE 本轮补注册进目录）。
            "CONCAT" | "CONCATENATE" => Ok(Val::Str(scalars.iter().map(|v| match v {
                Val::Bool(true) => "TRUE".to_string(),
                Val::Bool(false) => "FALSE".to_string(),
                other => other.text(),
            }).collect::<Vec<_>>().join(""))),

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
            // CEILING/FLOOR(x, [significance])：向上/向下取到 significance 的倍数，缺省 1。
            // v0.422 ECMA.CEILING 是 ECMA-376 语义的 CEILING（远离零），与 CEILING 完全同义。
            "CEILING" | "ECMA.CEILING" | "FLOOR" => {
                let x = n0();
                let sig = nums.get(1).copied().unwrap_or(1.0);
                Ok(if sig == 0.0 {
                    Val::Err("#DIV/0!".into())
                } else {
                    let q = x / sig;
                    let r = if u == "FLOOR" { q.floor() } else { q.ceil() };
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
            // v0.433：TRIM 只折叠 ASCII 空格 0x20（保留制表符/换行等，对齐 Excel / GridCraft）
            "TRIM" => Ok(Val::Str(s0().split(' ').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "))),
            "LEFT" => {
                let n = match text_index_arg(scalars.get(1), 1.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                if n < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                Ok(Val::Str(s0().chars().take(n.trunc() as usize).collect()))
            }
            "RIGHT" => {
                let n = match text_index_arg(scalars.get(1), 1.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                if n < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let s = s0();
                let len = s.chars().count();
                Ok(Val::Str(s.chars().skip(len.saturating_sub(n.trunc() as usize)).collect()))
            }
            "MID" => {
                // Excel MID 起点 1 基按字符计；起点 <1 或长度 <0 报 #VALUE!
                let start = match text_index_arg(scalars.get(1), 1.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                let len = match text_index_arg(scalars.get(2), 0.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                if start < 1.0 || len < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                Ok(Val::Str(s0().chars().skip(start.trunc() as usize - 1)
                    .take(len.trunc() as usize).collect()))
            }

            // --- v0.364 文本（查找/替换/拼接）；v0.433 严格起点校验 + SEARCH 通配符 ---
            // FIND(needle, haystack, [start])：区分大小写、无通配符；SEARCH 不区分大小写且支持 * ? ~。
            "FIND" | "SEARCH" => {
                let needle = scalars.first().map(|v| v.text()).unwrap_or_default();
                let hay = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let start = match text_index_arg(scalars.get(2), 1.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                let hc: Vec<char> = hay.chars().collect();
                let nc: Vec<char> = needle.chars().collect();
                if start < 1.0 || start > hc.len().max(1) as f64 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let st = start as usize - 1;
                let found = if u == "FIND" {
                    if nc.is_empty() {
                        Some(st)
                    } else {
                        (st..=hc.len()).find(|&i| i + nc.len() <= hc.len() && hc[i..i + nc.len()] == nc[..])
                    }
                } else {
                    wildcard_find_at(&hc, &nc, st)
                };
                Ok(match found {
                    Some(p) => Val::Num((p + 1) as f64),
                    None => Val::Err("#VALUE!".into()),
                })
            }
            // SUBSTITUTE(text, old, new, [instance])：给 instance 只换第 N 个，否则全换；
            // 给了 instance 却 <1 或非数报 #VALUE!（不再静默退化为全换）。
            "SUBSTITUTE" => {
                let text = scalars.first().map(|v| v.text()).unwrap_or_default();
                let old = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let new = scalars.get(2).map(|v| v.text()).unwrap_or_default();
                if old.is_empty() {
                    return Ok(Val::Str(text));
                }
                let instance = match scalars.get(3) {
                    None => None,
                    Some(v) => match text_index_arg(Some(v), 0.0) {
                        Ok(n) if n >= 1.0 => Some(n.trunc() as usize),
                        Err(e) => return Ok(e),
                        _ => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let out = match instance {
                    None => text.replace(&old, &new),
                    Some(target) => {
                        // 只替换第 n 个匹配：逐个扫描替换
                        let mut count = 0usize;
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
            // REPLACE(old_text, start_num, num_chars, new_text)：1 基起点按字符替换；
            // 起点 <1 或替换长度 <0 报 #VALUE!（起点越过末字符仍把新文本附到末尾）。
            "REPLACE" => {
                let text = scalars.first().map(|v| v.text()).unwrap_or_default();
                let start = match text_index_arg(scalars.get(1), 1.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                let nchars = match text_index_arg(scalars.get(2), 0.0) {
                    Ok(n) => n,
                    Err(e) => return Ok(e),
                };
                if start < 1.0 || nchars < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let new = scalars.get(3).map(|v| v.text()).unwrap_or_default();
                let head: String = text.chars().take(start.trunc() as usize - 1).collect();
                let tail: String = text.chars().skip(start.trunc() as usize - 1 + nchars.trunc() as usize).collect();
                Ok(Val::Str(format!("{head}{new}{tail}")))
            }

            // --- v0.422 B 族字节文本：LENB/LEFTB/RIGHTB/MIDB/REPLACEB/FINDB/SEARCHB ---
            // 字节模型：CJK 相关区段（假名/汉字/谚文/全角形式等）2 字节，其余 1 字节；
            // 双字节字符只被请求半个字节时按 Excel/LO 惯例以一个半角空格呈现。
            "LENB" => Ok(Val::Num(string_byte_len(&s0()) as f64)),
            "LEFTB" => {
                let n = nums.get(1).copied().unwrap_or(1.0).max(0.0) as usize;
                Ok(Val::Str(byte_left(&s0(), n)))
            }
            "RIGHTB" => {
                let n = nums.get(1).copied().unwrap_or(1.0).max(0.0) as usize;
                Ok(Val::Str(byte_right(&s0(), n)))
            }
            // MIDB(text, start_num, num_bytes)：字节窗内只保留完整字符；
            // 与 LO 同构：先 LeftB(start+count−1)，再对前缀做 RightB 回退到字节窗起点。
            "MIDB" => {
                let start = nums.get(1).copied().unwrap_or(1.0);
                let count = nums.get(2).copied().unwrap_or(0.0);
                if start < 1.0 || count < 0.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let prefix = byte_left(&s0(), (start + count - 1.0) as usize);
                let take = (string_byte_len(&prefix) as f64 - start + 1.0).max(0.0) as usize;
                Ok(Val::Str(byte_right(&prefix, take)))
            }
            // REPLACEB(old_text, start_num, num_bytes, new_text)：字节窗替换；
            // 起点越界或窗口越过末字节 #VALUE!（LO 守卫），窗界切进双字节字符按半字节→空格惯例补齐。
            "REPLACEB" => {
                let text = s0();
                let len = string_byte_len(&text) as f64;
                let pos = nums.get(1).copied().unwrap_or(1.0);
                let count = nums.get(2).copied().unwrap_or(0.0);
                let new = scalars.get(3).map(|v| v.text()).unwrap_or_default();
                if pos < 1.0 || pos > len || count < 0.0 || pos + count - 1.0 > len {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let head = byte_left(&text, pos as usize - 1);
                let tail = byte_right(&text, (len - pos - count + 1.0).max(0.0) as usize);
                Ok(Val::Str(format!("{head}{new}{tail}")))
            }
            // FINDB/SEARCHB(find, within, [start])：按字节返回 1 基起始位置；
            // FINDB 区分大小写且（同 FIND）不用通配符，SEARCHB 不区分大小写。
            "FINDB" | "SEARCHB" => {
                let needle = scalars.first().map(|v| v.text()).unwrap_or_default();
                let hay = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let start = scalars.get(2).map(|v| v.as_num()).unwrap_or(1.0);
                let hay_len = string_byte_len(&hay) as f64;
                let needle_len = string_byte_len(&needle) as f64;
                if start < 1.0 || start > hay_len - needle_len + 1.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                // 从字节 start 起的尾部（半字节补空格，保证字节计数与原串对齐）
                let buf = byte_right(&hay, (hay_len - start + 1.0).max(0.0) as usize);
                let found = if u == "FINDB" {
                    buf.find(&needle)
                } else {
                    buf.to_lowercase().find(&needle.to_lowercase())
                };
                Ok(match found {
                    Some(off) => Val::Num(string_byte_len(&buf[..off]) as f64 + start),
                    None => Val::Err("#VALUE!".into()),
                })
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

            // --- v0.397 文本族三期：CHAR/CODE/UNICHAR/UNICODE/CLEAN/FIXED/NUMBERVALUE/DOLLAR/VALUETOTEXT/ARRAYTOTEXT ---
            // CHAR(number)：1..255 转字符（截断取整；越界 #VALUE!）。
            "CHAR" => {
                let n = n0().trunc();
                if !(1.0..=255.0).contains(&n) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                Ok(match char::from_u32(n as u32) {
                    Some(c) => Val::Str(c.to_string()),
                    None => Val::Err("#VALUE!".into()),
                })
            }
            // CODE(text)：首字符的码点（Unicode 口径；空串 #VALUE!）。
            "CODE" => {
                let s = s0();
                match s.chars().next() {
                    Some(c) => Ok(Val::Num(c as u32 as f64)),
                    None => Ok(Val::Err("#VALUE!".into())),
                }
            }
            // UNICHAR(number)：Unicode 码点 → 字符（排除 0 与代理区 D800-DFFF）。
            "UNICHAR" => {
                let n = n0().trunc();
                if n < 1.0 || n > 1_114_111.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let cp = n as u32;
                if (0xD800..=0xDFFF).contains(&cp) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                Ok(match char::from_u32(cp) {
                    Some(c) => Val::Str(c.to_string()),
                    None => Val::Err("#VALUE!".into()),
                })
            }
            // UNICODE(text)：首字符的 Unicode 码点；空串 #VALUE!。
            "UNICODE" => {
                let s = s0();
                match s.chars().next() {
                    Some(c) => Ok(Val::Num(c as u32 as f64)),
                    None => Ok(Val::Err("#VALUE!".into())),
                }
            }
            // CLEAN(text)：去掉 ASCII 0-31 非打印控制字符。
            "CLEAN" => Ok(Val::Str(s0().chars().filter(|c| (*c as u32) >= 32).collect())),
            // FIXED(number, [decimals], [no_commas])：按 decimals（默认 2、截断取整）四舍五入
            // （半数远离零；负 decimals 舍到小数点左侧），千分位分隔（no_commas=TRUE 不加）。
            // v0.423 USDOLLAR：DOLLAR 的固定美元版（始终 $ 前缀、负数括号），无本地化差异。
            "FIXED" | "DOLLAR" | "USDOLLAR" => {
                let x = n0();
                let dec = scalars.get(1).map(|v| v.as_num().trunc() as i32).unwrap_or(2);
                let commas = if u == "FIXED" {
                    !args.get(2).map(|a| a.scalar().truthy()).unwrap_or(false)
                } else {
                    true
                };
                Ok(match fixed_text(x, dec, commas) {
                    None => Val::Err("#NUM!".into()),
                    Some(t) if u != "FIXED" => {
                        if let Some(rest) = t.strip_prefix('-') {
                            Val::Str(format!("(${rest})"))
                        } else {
                            Val::Str(format!("${t}"))
                        }
                    }
                    Some(t) => Val::Str(t),
                })
            }
            // NUMBERVALUE(text, [decimal_sep], [group_sep])：按本地分隔符解析数字；
            // 结尾 % 逐个除 100；空串→0；分隔符同字符或非法数字 #VALUE!。
            "NUMBERVALUE" => {
                let raw = scalars.first().map(|v| v.text()).unwrap_or_default();
                let dsep = scalars
                    .get(1)
                    .map(|v| v.text())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ".".to_string());
                let gsep = scalars
                    .get(2)
                    .map(|v| v.text())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ",".to_string());
                let dc = dsep.chars().next().unwrap();
                let gc = gsep.chars().next().unwrap();
                if dc == gc {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut t = raw.trim().to_string();
                let mut pct = 0u32;
                while let Some(stripped) = t.strip_suffix('%') {
                    pct += 1;
                    t = stripped.trim_end().to_string();
                }
                let cleaned: String = t
                    .chars()
                    .filter(|&c| c != gc)
                    .map(|c| if c == dc { '.' } else { c })
                    .collect();
                if cleaned.is_empty() {
                    return Ok(Val::Num(0.0));
                }
                Ok(match cleaned.parse::<f64>() {
                    Ok(v) if v.is_finite() => Val::Num(v / 100f64.powi(pct as i32)),
                    _ => Val::Err("#VALUE!".into()),
                })
            }
            // VALUETOTEXT(value, [format])：format 0 简洁（默认）/1 严格（文本加引号，内部 " 双写）。
            // ARRAYTOTEXT(array, [format])：数组元素按 ", " 连接，口径同上。
            "VALUETOTEXT" | "ARRAYTOTEXT" => {
                let fmt = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                if fmt != 0.0 && fmt != 1.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let strict = fmt == 1.0;
                let vals: Vec<Val> = if u == "VALUETOTEXT" {
                    vec![scalars.first().cloned().unwrap_or(Val::Num(0.0))]
                } else {
                    args.first().map(|a| a.vals()).unwrap_or_default()
                };
                let parts: Vec<String> = vals
                    .iter()
                    .map(|v| match v {
                        Val::Str(s) => {
                            if strict {
                                format!("\"{}\"", s.replace('"', "\"\""))
                            } else {
                                s.clone()
                            }
                        }
                        Val::Bool(b) => {
                            if *b {
                                "TRUE".to_string()
                            } else {
                                "FALSE".to_string()
                            }
                        }
                        other => other.text(),
                    })
                    .collect();
                Ok(Val::Str(parts.join(", ")))
            }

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
                Ok(ymd_to_serial(yy, mm, dd, self.d1904).map(Val::Num).unwrap_or(Val::Err("#VALUE!".into())))
            }
            // YEAR/MONTH/DAY(serial)：拆序列号
            "YEAR" | "MONTH" | "DAY" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                Ok(match serial_to_ymd(serial, self.d1904) {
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
                match serial_to_ymd(serial, self.d1904) {
                    Some((y, m, d)) => {
                        // 1970-01-01 是周四。计算该日距 1970-01-01 的天数，取 mod 7。
                        let days = days_from_civil(y, m, d) - days_from_civil(1970, 1, 1);
                        // 1970-01-01 周四 → Excel 默认口径（周日=1）是 5。
                        let sun1 = ((days % 7 + 7) % 7 + 4) % 7 + 1; // 0..6 -> 1..7，周日=1
                        let val = if typ == 2 {
                            if sun1 == 1 { 7 } else { sun1 - 1 } // 周一=1..周日=7
                        } else if typ == 3 {
                            (sun1 + 5) % 7 // v0.427：类型 3 周一=0..周日=6（周五 sun1=6 → 4）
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
                let (s, e) = (serial_to_ymd(start, self.d1904), serial_to_ymd(end, self.d1904));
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
                match serial_to_ymd(serial, self.d1904) {
                    Some((y, m, d)) => {
                        let total = (y as i64) * 12 + (m as i64 - 1) + months;
                        let ny = total.div_euclid(12) as i32;
                        let nm = (total.rem_euclid(12) + 1) as u32;
                        let nd = if u == "EOMONTH" {
                            days_in_month(ny, nm)
                        } else {
                            d.min(days_in_month(ny, nm))
                        };
                        Ok(ymd_to_serial(ny, nm, nd, self.d1904).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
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
                let serial = ymd_to_serial(d.year(), d.month(), d.day(), self.d1904).unwrap_or(0.0);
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
                match serial_to_ymd(serial, self.d1904) {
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
                let (s_d, e_d) = match (serial_to_civil_days(s, self.d1904), serial_to_civil_days(e, self.d1904)) {
                    (Some(a), Some(b)) => (a, b),
                    _ => return Ok(Val::Err("#NUM!".into())),
                };
                let hols: HashSet<i64> = args
                    .get(2)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor(), self.d1904))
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
                let cur = match serial_to_civil_days(start, self.d1904) {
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
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor(), self.d1904))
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
                Ok(ymd_to_serial(y, m, d, self.d1904).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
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
                let (sy, sm, sd) = match serial_to_ymd(s, self.d1904) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let (ey, em, ed) = match serial_to_ymd(e, self.d1904) {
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
            "RANK" | "RANK.EQ" | "RANK.AVG" => {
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
                let equal = |v: f64| (v - x).abs() < 1e-9;
                if !list.iter().copied().any(equal) {
                    return Ok(Val::Err("#N/A".into()));
                }
                let rank = if order == 0.0 {
                    list.iter().filter(|&&v| v > x + 1e-9).count() + 1
                } else {
                    list.iter().filter(|&&v| v < x - 1e-9).count() + 1
                };
                // RANK.EQ 取并列最优名次；RANK.AVG 取并列名次的平均值。
                let rank = if u == "RANK.AVG" {
                    let tied = list.iter().filter(|&&v| equal(v)).count();
                    rank as f64 + (tied - 1) as f64 / 2.0
                } else {
                    rank as f64
                };
                Ok(Val::Num(rank))
            }
            // QUARTILE(range, quart)（INC 口径）：0=min、2=中位、4=max，其余线性插值
            // 位置 (n-1)*quart/4。quart ∉ 0..4 或空集 #NUM!。
            "QUARTILE" | "QUARTILE.INC" | "QUARTILE.EXC" => {
                let q = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc();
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
                if u == "QUARTILE.EXC" {
                    // EXC 使用 1 基位置 (n+1)*q/4，不允许落在样本范围之外。
                    let pos = (n + 1) as f64 * q / 4.0;
                    if !(1.0..=n as f64).contains(&pos) {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    Ok(Val::Num(interp_sorted(&list, pos - 1.0)))
                } else {
                    Ok(Val::Num(interp_sorted(&list, (n - 1) as f64 * q / 4.0)))
                }
            }
            // PERCENTILE(range, k)：INC 位置 (n-1)*k；EXC 位置 (n+1)*k（1 基）。
            "PERCENTILE" | "PERCENTILE.INC" | "PERCENTILE.EXC" => {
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
                if u == "PERCENTILE.EXC" {
                    let pos = (n + 1) as f64 * k;
                    if !(1.0..=n as f64).contains(&pos) {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    Ok(Val::Num(interp_sorted(&list, pos - 1.0)))
                } else {
                    Ok(Val::Num(interp_sorted(&list, (n - 1) as f64 * k)))
                }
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
            "CORREL" | "PEARSON" => {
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
            "NORMDIST" | "NORM.DIST" => {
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
            "NORMINV" | "NORMSINV" | "NORM.INV" => {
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
            "FORECAST" | "FORECAST.LINEAR" => {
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
            // GAMMALN(x)/GAMMALN.PRECISE(x)：ln Γ(x)，Lanczos g=7；x<=0 #NUM!。
            "GAMMALN" | "GAMMALN.PRECISE" => {
                let x = n0();
                if x <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_lgamma(x)))
            }

            // --- v0.391 数学/三角二期（弧度三角、偶/奇取整、阶乘、倍数舍入、LOG10、SUMPRODUCT）---
            "SIN" => Ok(Val::Num(n0().sin())),
            "COS" => Ok(Val::Num(n0().cos())),
            "TAN" => Ok(Val::Num(n0().tan())),
            // 反三角定义域 [-1,1]，越界 #NUM!
            "ASIN" => {
                let x = n0();
                if !(-1.0..=1.0).contains(&x) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(x.asin()))
            }
            "ACOS" => {
                let x = n0();
                if !(-1.0..=1.0).contains(&x) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(x.acos()))
            }
            "ATAN" => Ok(Val::Num(n0().atan())),
            // ATAN2(x_num, y_num) = arctan(y/x)；Excel 参数序是 (x, y)；x=y=0 → #DIV/0!
            "ATAN2" => {
                let x = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let y = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                if x == 0.0 && y == 0.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                Ok(Val::Num(y.atan2(x)))
            }
            "RADIANS" => Ok(Val::Num(n0().to_radians())),
            "DEGREES" => Ok(Val::Num(n0().to_degrees())),
            // EVEN：远离零取最近偶数（EVEN(0)=0）；ODD：远离零取最近奇数（Excel 口径 ODD(0)=1）
            "EVEN" => {
                let x = n0();
                let a = (x.abs() / 2.0).ceil() * 2.0;
                Ok(Val::Num(if x < 0.0 { -a } else { a }))
            }
            "ODD" => {
                let x = n0();
                if x == 0.0 {
                    return Ok(Val::Num(1.0));
                }
                let c = x.abs().ceil();
                let a = if (c % 2.0).abs() < 1e-9 { c + 1.0 } else { c };
                Ok(Val::Num(if x < 0.0 { -a } else { a }))
            }
            // FACT(n)：Excel 先截断小数；n<0 #NUM!；171! 起 f64 溢出 → #NUM!
            "FACT" => {
                let raw = n0();
                if raw < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let x = raw.trunc();
                if x > 170.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut f = 1.0f64;
                let mut k = 2.0f64;
                while k <= x {
                    f *= k;
                    k += 1.0;
                }
                Ok(Val::Num(f))
            }
            // MROUND(n, multiple)：最近倍数（半数远离零）；multiple=0 → 0；异号 #NUM!
            "MROUND" => {
                let n = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let m = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                if m == 0.0 {
                    return Ok(Val::Num(0.0));
                }
                if n != 0.0 && (n < 0.0) != (m < 0.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((n / m).round() * m))
            }
            // LOG10(x)：v0.391 分词器修了「LOG10( 被认成 A1 引用 LOG 列 10 行」的旧坑
            "LOG10" => {
                let x = n0();
                if x <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(x.log10()))
            }
            // SUMPRODUCT(a1, [a2], ...)：逐位相乘再求和；各数组元素总数须一致，否则 #VALUE!
            "SUMPRODUCT" => {
                if args.is_empty() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let vecs: Vec<Vec<Val>> = args.iter().map(|a| a.vals()).collect();
                let len = vecs[0].len();
                if vecs.iter().any(|v| v.len() != len) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut sum = 0.0;
                for i in 0..len {
                    let mut prod = 1.0;
                    for v in &vecs {
                        prod *= v[i].as_num();
                    }
                    sum += prod;
                }
                Ok(Val::Num(sum))
            }

            // --- v0.393 条件聚合二期（AVERAGEIFS/MAXIFS/MINIFS）+ 查找补 LOOKUP + 统计四期（AVEDEV/DEVSQ/TRIMMEAN/PERCENTRANK/SKEW/KURT）---
            // AVERAGEIFS(avg_range, crit_range1, crit1, ...)：多条件均值（同 SUMIFS 配对口径）；
            // 无命中 #DIV/0!。空格按 0 参与（求值器既有语义）。
            "AVERAGEIFS" => {
                if args.len() < 3 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let avg_range = args.first().map(|a| a.vals()).unwrap_or_default();
                let pairs = (args.len() - 1) / 2;
                let cells: Vec<(Vec<Val>, Option<Vec<bool>>)> =
                    (0..pairs).map(|i| args[1 + i * 2].vals_blanks()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| {
                        let raw = scalars.get(2 + i * 2).map(|v| v.text()).unwrap_or_default();
                        criteria_limit(&raw, false).unwrap_or_default()
                    })
                    .collect();
                let n = cells.iter().map(|(v, _)| v.len()).min().unwrap_or(0);
                let matched = |row: usize| -> bool {
                    (0..pairs).all(|i| {
                        let (vals, blanks) = &cells[i];
                        let blank = blanks.as_ref().and_then(|b| b.get(row).copied()).unwrap_or(false);
                        criteria_matches_blank(&vals[row], &crits[i], blank, self.d1904)
                    })
                };
                let mut sum = 0.0;
                let mut cnt = 0usize;
                for row in 0..n {
                    if matched(row) {
                        sum += avg_range.get(row).map(|x| x.as_num()).unwrap_or(0.0);
                        cnt += 1;
                    }
                }
                Ok(if cnt == 0 {
                    Val::Err("#DIV/0!".into())
                } else {
                    Val::Num(sum / cnt as f64)
                })
            }
            // MAXIFS / MINIFS(max_range, crit_range1, crit1, ...)：多条件极值；无命中按 Excel 回 0
            "MAXIFS" | "MINIFS" => {
                if args.len() < 3 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let val_range = args.first().map(|a| a.vals()).unwrap_or_default();
                let pairs = (args.len() - 1) / 2;
                let cells: Vec<(Vec<Val>, Option<Vec<bool>>)> =
                    (0..pairs).map(|i| args[1 + i * 2].vals_blanks()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| {
                        let raw = scalars.get(2 + i * 2).map(|v| v.text()).unwrap_or_default();
                        criteria_limit(&raw, false).unwrap_or_default()
                    })
                    .collect();
                let n = cells.iter().map(|(v, _)| v.len()).min().unwrap_or(0);
                let matched = |row: usize| -> bool {
                    (0..pairs).all(|i| {
                        let (vals, blanks) = &cells[i];
                        let blank = blanks.as_ref().and_then(|b| b.get(row).copied()).unwrap_or(false);
                        criteria_matches_blank(&vals[row], &crits[i], blank, self.d1904)
                    })
                };
                let is_max = u == "MAXIFS";
                let mut best: Option<f64> = None;
                for row in 0..n {
                    if matched(row) {
                        let x = val_range.get(row).map(|v| v.as_num()).unwrap_or(0.0);
                        best = Some(match best {
                            None => x,
                            Some(b) => {
                                if is_max {
                                    b.max(x)
                                } else {
                                    b.min(x)
                                }
                            }
                        });
                    }
                }
                Ok(Val::Num(best.unwrap_or(0.0)))
            }
            // LOOKUP(lookup, lookup_vector, [result_vector])（v0.429 对齐 Excel/GridCraft）：
            // 三参向量形式在升序向量（二维取首列）上二分取 <= lookup 的末项，结果向量为一维取同位、
            // 二维取首列同位；两参数组形式：宽表首行取键返末行，否则首列取键返末列。
            "LOOKUP" => {
                let lookup = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                if let Val::Err(e) = &lookup {
                    return Ok(Val::Err(e.clone()));
                }
                let lv = arg_range(
                    args.get(1).ok_or_else(|| CmdError::Eval("LOOKUP 缺少查找向量".into()))?,
                    "LOOKUP",
                )?;
                match args.get(2) {
                    Some(a) => {
                        let rv = arg_range(a, "LOOKUP")?;
                        let keys: Vec<Val> = if lv.rows == 1 {
                            (0..lv.cols).map(|c| lv.at(0, c).cloned().unwrap_or(Val::Num(0.0))).collect()
                        } else {
                            (0..lv.rows).map(|r| lv.at(r, 0).cloned().unwrap_or(Val::Num(0.0))).collect()
                        };
                        let Some(hit) = bsearch_lookup(&lookup, &keys, false) else {
                            return Ok(Val::Err("#N/A".into()));
                        };
                        let out = if rv.rows == 1 || rv.cols == 1 {
                            if rv.vals.len() != keys.len() {
                                return Ok(Val::Err("#N/A".into()));
                            }
                            rv.vals.get(hit).cloned()
                        } else if rv.rows >= keys.len() {
                            rv.at(hit, 0).cloned()
                        } else {
                            None
                        };
                        Ok(out.unwrap_or(Val::Err("#N/A".into())))
                    }
                    None => {
                        if lv.cols > lv.rows {
                            let keys: Vec<Val> = (0..lv.cols)
                                .map(|c| lv.at(0, c).cloned().unwrap_or(Val::Num(0.0)))
                                .collect();
                            let Some(hit) = bsearch_lookup(&lookup, &keys, false) else {
                                return Ok(Val::Err("#N/A".into()));
                            };
                            Ok(lv.at(lv.rows - 1, hit).cloned().unwrap_or(Val::Num(0.0)))
                        } else {
                            let keys: Vec<Val> = (0..lv.rows)
                                .map(|r| lv.at(r, 0).cloned().unwrap_or(Val::Num(0.0)))
                                .collect();
                            let Some(hit) = bsearch_lookup(&lookup, &keys, false) else {
                                return Ok(Val::Err("#N/A".into()));
                            };
                            Ok(lv.at(hit, lv.cols - 1).cloned().unwrap_or(Val::Num(0.0)))
                        }
                    }
                }
            }
            // AVEDEV(...)：平均绝对偏差（只认数字格）；无数字 #NUM!
            "AVEDEV" => {
                let xs = stat_nums_args(&args);
                if xs.is_empty() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mean = xs.iter().sum::<f64>() / xs.len() as f64;
                let dev: f64 = xs.iter().map(|x| (x - mean).abs()).sum::<f64>() / xs.len() as f64;
                Ok(Val::Num(dev))
            }
            // DEVSQ(...)：离差平方和 Σ(x-mean)^2；无数字 #NUM!
            "DEVSQ" => {
                let xs = stat_nums_args(&args);
                if xs.is_empty() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mean = xs.iter().sum::<f64>() / xs.len() as f64;
                Ok(Val::Num(xs.iter().map(|x| (x - mean) * (x - mean)).sum()))
            }
            // TRIMMEAN(array, percent)：两端各截去 floor(n*percent/2) 个后求均值
            // （Excel 口径：去掉的总数是 2 的倍数）；percent ∉ [0,1) 或截完为空 #NUM!
            "TRIMMEAN" => {
                let mut xs = stat_nums(args.first().map(|a| a.vals()).unwrap_or_default());
                let p = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if !(0.0..1.0).contains(&p) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = xs.len();
                let k = ((n as f64 * p) / 2.0).floor() as usize;
                if n == 0 || k * 2 >= n {
                    return Ok(Val::Err("#NUM!".into()));
                }
                xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let kept = &xs[k..n - k];
                Ok(Val::Num(kept.iter().sum::<f64>() / kept.len() as f64))
            }
            // PERCENTRANK(array, x, [significance])：x 在升序数组的百分位（INC 插值口径）；
            // 有效位默认 3 位（截断非四舍五入）；x 越界 #N/A；空集/非法位 #NUM!
            "PERCENTRANK" | "PERCENTRANK.INC" | "PERCENTRANK.EXC" => {
                let exclusive = u == "PERCENTRANK.EXC";
                let mut xs = stat_nums(args.first().map(|a| a.vals()).unwrap_or_default());
                let x = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let sig = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(3.0);
                if sig < 1.0 || sig.fract() != 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = xs.len();
                let min_n = if exclusive { 2 } else { 1 };
                if n < min_n {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if n == 1 {
                    return Ok(if (xs[0] - x).abs() < 1e-12 {
                        Val::Num(1.0)
                    } else {
                        Val::Err("#N/A".into())
                    });
                }
                xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                if x < xs[0] - 1e-12 || x > xs[n - 1] + 1e-12 {
                    return Ok(Val::Err("#N/A".into()));
                }
                if exclusive && ((xs[0] - x).abs() <= 1e-12 || (xs[n - 1] - x).abs() <= 1e-12) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut below = 0usize;
                while below < n && xs[below] < x - 1e-12 {
                    below += 1;
                }
                let rank = if below < n && (xs[below] - x).abs() <= 1e-12 {
                    below as f64
                } else {
                    let lo = xs[below - 1];
                    let hi = xs[below];
                    (below - 1) as f64 + (x - lo) / (hi - lo)
                };
                let r = rank / if exclusive { (n + 1) as f64 } else { (n - 1) as f64 };
                let scale = 10f64.powi(sig as i32);
                Ok(Val::Num((r * scale).trunc() / scale))
            }
            // v0.416：PROB(x_range, prob_range, [lower], [upper]) 按区间返回 Σx·p。
            "PROB" => {
                let x_arg = match args.first() {
                    Some(a) => a,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let p_arg = match args.get(1) {
                    Some(a) => a,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let xs = x_arg.vals();
                let ps = p_arg.vals();
                if xs.len() != ps.len() { return Ok(Val::Err("#N/A".into())); }
                let lower = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let upper = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(1.0);
                if lower > upper { return Ok(Val::Err("#NUM!".into())); }
                let mut sum_p = 0.0;
                let mut result = 0.0;
                for (x, p) in xs.iter().zip(ps.iter()) {
                    if let Val::Err(e) = p { return Ok(Val::Err(e.clone())); }
                    let Some(pv) = num_strict(Some(p)) else { continue; };
                    if !pv.is_finite() || !(0.0..=1.0).contains(&pv) {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    // 概率和校验覆盖整张概率表；非数字 x 不参与加权，但仍占一个数据点。
                    sum_p += pv;
                    let xv = match x {
                        Val::Err(e) => return Ok(Val::Err(e.clone())),
                        Val::Num(v) => *v,
                        _ => continue,
                    };
                    if xv >= lower && xv <= upper { result += xv * pv; }
                }
                if sum_p <= 0.0 || sum_p > 1.0 + 1e-12 { return Ok(Val::Err("#NUM!".into())); }
                Ok(Val::Num(result))
            }
            // SKEW(...)：样本偏度（n<3 或标准差 0 #DIV/0!）
            "SKEW" => {
                let xs = stat_nums_args(&args);
                let n = xs.len();
                if n < 3 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let mean = xs.iter().sum::<f64>() / n as f64;
                let ss: f64 = xs.iter().map(|x| (x - mean) * (x - mean)).sum();
                let s = (ss / (n - 1) as f64).sqrt();
                if s == 0.0 || !s.is_finite() {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let m3: f64 = xs.iter().map(|x| ((x - mean) / s).powi(3)).sum();
                let skew = (n as f64) / ((n - 1) as f64 * (n - 2) as f64) * m3;
                Ok(Val::Num(skew))
            }
            // KURT(...)：样本超额峰度（n<4 或标准差 0 #DIV/0!）
            "KURT" => {
                let xs = stat_nums_args(&args);
                let n = xs.len();
                if n < 4 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let mean = xs.iter().sum::<f64>() / n as f64;
                let ss: f64 = xs.iter().map(|x| (x - mean) * (x - mean)).sum();
                let s = (ss / (n - 1) as f64).sqrt();
                if s == 0.0 || !s.is_finite() {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let m4: f64 = xs.iter().map(|x| ((x - mean) / s).powi(4)).sum();
                let nf = n as f64;
                let kurt = (nf * (nf + 1.0)) / ((nf - 1.0) * (nf - 2.0) * (nf - 3.0)) * m4
                    - 3.0 * (nf - 1.0) * (nf - 1.0) / ((nf - 2.0) * (nf - 3.0));
                Ok(Val::Num(kurt))
            }

            // --- v0.395 工程族一期：进制转换 12 枚 + 位运算 3 枚 ---
            // Excel 口径：BIN/HEX/OCT 输入最长 10 位；负数用补码（BIN 10 位 ±512、
            // OCT 30 位 ±2^29、HEX 40 位 ±2^39）；places 只作用于非负数（左补 0）。
            "BIN2DEC" | "OCT2DEC" | "HEX2DEC" => {
                let (radix, bits) = match u.as_str() {
                    "BIN2DEC" => (2, 10),
                    "OCT2DEC" => (8, 30),
                    _ => (16, 40),
                };
                Ok(match eng_from_base(&eng_text(scalars.first()), radix, 10, bits) {
                    Some(d) => Val::Num(d as f64),
                    None => Val::Err("#NUM!".into()),
                })
            }
            "DEC2BIN" | "DEC2OCT" | "DEC2HEX" => {
                let (radix, bits) = match u.as_str() {
                    "DEC2BIN" => (2, 10),
                    "DEC2OCT" => (8, 30),
                    _ => (16, 40),
                };
                let x = nums.first().copied().unwrap_or(0.0);
                let places = nums.get(1).copied();
                Ok(if !x.is_finite() {
                    Val::Err("#NUM!".into())
                } else {
                    match eng_to_base(x.trunc() as i64, radix, 10, bits, places) {
                        Ok(s) => Val::Str(s),
                        Err(e) => Val::Err(e.into()),
                    }
                })
            }
            "BIN2HEX" | "BIN2OCT" | "HEX2BIN" | "HEX2OCT" | "OCT2BIN" | "OCT2HEX" => {
                let (sradix, sbits, dradix, dbits) = match u.as_str() {
                    "BIN2HEX" => (2, 10, 16, 40),
                    "BIN2OCT" => (2, 10, 8, 30),
                    "HEX2BIN" => (16, 40, 2, 10),
                    "HEX2OCT" => (16, 40, 8, 30),
                    "OCT2BIN" => (8, 30, 2, 10),
                    _ => (8, 30, 16, 40), // OCT2HEX
                };
                let dec = match eng_from_base(&eng_text(scalars.first()), sradix, 10, sbits) {
                    Some(d) => d,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let places = nums.get(1).copied();
                Ok(match eng_to_base(dec, dradix, 10, dbits, places) {
                    Ok(s) => Val::Str(s),
                    Err(e) => Val::Err(e.into()),
                })
            }
            "BITAND" | "BITOR" | "BITXOR" => {
                if args.len() < 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                match (eng_bit(&scalars[0]), eng_bit(&scalars[1])) {
                    (Some(x), Some(y)) => Ok(Val::Num(match u.as_str() {
                        "BITAND" => (x & y) as f64,
                        "BITOR" => (x | y) as f64,
                        _ => (x ^ y) as f64,
                    })),
                    _ => Ok(Val::Err("#NUM!".into())),
                }
            }

            // --- v0.398 数学族三期：双曲函数 6 枚 + 平方和族 3 枚 + MULTINOMIAL ---
            // 双曲：SINH/COSH/TANH 直接算；ASINH/ACOSH/ATANH 用反双曲（ACOSH 域 x>=1、
            // ATANH 域 |x|<1，越界 #NUM!）；结果溢出（非有限）也回 #NUM!。
            "SINH" | "COSH" | "TANH" | "ASINH" | "ACOSH" | "ATANH" => {
                let x = n0();
                let bad = match u.as_str() {
                    "ACOSH" => x < 1.0,
                    "ATANH" => x.abs() >= 1.0,
                    _ => false,
                };
                if bad {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let r = match u.as_str() {
                    "SINH" => x.sinh(),
                    "COSH" => x.cosh(),
                    "TANH" => x.tanh(),
                    "ASINH" => x.asinh(),
                    "ACOSH" => x.acosh(),
                    _ => x.atanh(),
                };
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            // 平方和族：两区域逐位配对（元素总数不等 / 缺参 #VALUE!；空格按 0 参与）。
            // SUMX2MY2=Σ(x²−y²)、SUMX2PY2=Σ(x²+y²)、SUMXMY2=Σ(x−y)²。
            "SUMX2MY2" | "SUMX2PY2" | "SUMXMY2" => {
                if args.len() < 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let xs = args[0].vals();
                let ys = args[1].vals();
                if xs.len() != ys.len() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut acc = 0.0;
                for (a, b) in xs.iter().zip(ys.iter()) {
                    let (x, y) = (a.as_num(), b.as_num());
                    acc += match u.as_str() {
                        "SUMX2MY2" => x * x - y * y,
                        "SUMX2PY2" => x * x + y * y,
                        _ => (x - y) * (x - y),
                    };
                }
                Ok(Val::Num(acc))
            }
            // MULTINOMIAL(n1, ...)：(Σn)!/Πn!，小数截断取整，负数/溢出 #NUM!、无参 #VALUE!；
            // 用 lgamma 算对数阶乘避免阶乘溢出（结果四舍五入回整数）。
            "MULTINOMIAL" => {
                if args.is_empty() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut total = 0.0;
                let mut denom = 0.0;
                for v in &nums {
                    let n = v.trunc();
                    if !n.is_finite() || n < 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    total += n;
                    denom += stat_lgamma(n + 1.0);
                }
                let r = (stat_lgamma(total + 1.0) - denom).exp();
                Ok(if r.is_finite() {
                    Val::Num(r.round())
                } else {
                    Val::Err("#NUM!".into())
                })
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

            // --- v0.394 财务二期（IPMT/PPMT 付款拆分、SLN/SYD/DDB 折旧、EFFECT/NOMINAL 利率换算、CUMIPMT/CUMPRINC 累计、FVSCHEDULE）---
            // IPMT(rate, per, nper, pv, [fv], [type]) / PPMT(...)：指定期的利息 / 本金部分
            "IPMT" | "PPMT" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let per = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let nper = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(5).map(|v| v.as_num()).unwrap_or(0.0);
                if (typ != 0.0 && typ != 1.0)
                    || nper <= 0.0
                    || per < 1.0
                    || per > nper
                    || rate <= -1.0
                {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let Some(ip) = ipmt_core(rate, per, nper, pv, fv, typ) else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                if u == "IPMT" {
                    Ok(Val::Num(ip))
                } else {
                    let pmt =
                        -(pv * (1.0 + rate).powf(nper) + fv) / annuity_factor(rate, nper, typ);
                    Ok(Val::Num(pmt - ip))
                }
            }
            // SLN(cost, salvage, life)：直线折旧；(cost - salvage) / life；life=0 #DIV/0!
            "SLN" => {
                let cost = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let salvage = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let life = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                if life == 0.0 {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                Ok(Val::Num((cost - salvage) / life))
            }
            // SYD(cost, salvage, life, per)：年数总和折旧；per ∉ [1, life] #NUM!
            "SYD" => {
                let cost = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let salvage = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let life = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let per = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                if life <= 0.0 || per < 1.0 || per > life {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(
                    (cost - salvage) * (life - per + 1.0) * 2.0 / (life * (life + 1.0)),
                ))
            }
            // DDB(cost, salvage, life, period, [factor])：双倍余额递减；每期折 min(账面*factor/life, 账面-残值)
            "DDB" => {
                let cost = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let salvage = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let life = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let period = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let factor = scalars.get(4).map(|v| v.as_num()).unwrap_or(2.0);
                if cost < 0.0
                    || salvage < 0.0
                    || life <= 0.0
                    || period < 1.0
                    || period > life
                    || factor <= 0.0
                {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = period.trunc() as i64;
                let mut book = cost;
                let mut dep = 0.0;
                for _ in 0..n {
                    dep = (book * factor / life).min((book - salvage).max(0.0));
                    book -= dep;
                }
                Ok(Val::Num(dep))
            }
            // EFFECT(nominal_rate, npery)：(1 + nominal/npery)^npery - 1；npery 取整，<1 #NUM!
            "EFFECT" => {
                let nominal = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let npery = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0).trunc();
                if nominal <= 0.0 || npery < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((1.0 + nominal / npery).powf(npery) - 1.0))
            }
            // NOMINAL(effect_rate, npery)：npery * ((1+eff)^(1/npery) - 1)；eff<=0 或 npery<1 #NUM!
            "NOMINAL" => {
                let eff = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let npery = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0).trunc();
                if eff <= 0.0 || npery < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(npery * ((1.0 + eff).powf(1.0 / npery) - 1.0)))
            }
            // CUMIPMT / CUMPRINC(rate, nper, pv, start_period, end_period, type)：区间累计利息/本金
            // 条件：rate>0、nper>0、pv>0、1<=start<=end<=nper、type∈{0,1}，否则 #NUM!
            "CUMIPMT" | "CUMPRINC" => {
                let rate = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let nper = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let start = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let end = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let typ = scalars.get(5).map(|v| v.as_num()).unwrap_or(0.0);
                if rate <= 0.0
                    || nper <= 0.0
                    || pv <= 0.0
                    || start < 1.0
                    || end < 1.0
                    || start > end
                    || end > nper
                    || (typ != 0.0 && typ != 1.0)
                    || rate <= -1.0
                {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let pmt = -(pv * (1.0 + rate).powf(nper)) / annuity_factor(rate, nper, typ);
                let s_i = start.trunc() as i64;
                let e_i = end.trunc() as i64;
                let mut total = 0.0;
                for per in s_i..=e_i {
                    let Some(ip) = ipmt_core(rate, per as f64, nper, pv, 0.0, typ) else {
                        return Ok(Val::Err("#NUM!".into()));
                    };
                    total += if u == "CUMIPMT" { ip } else { pmt - ip };
                }
                Ok(Val::Num(total))
            }
            // FVSCHEDULE(principal, schedule)：按一组复合利率滚动终值 = principal * Π(1+r_i)
            "FVSCHEDULE" => {
                let principal = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let Some(sched) = args.get(1) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                let mut v = principal;
                for r in sched.vals() {
                    v *= 1.0 + r.as_num();
                }
                Ok(Val::Num(v))
            }

            // --- v0.358 逻辑（标量）；v0.432 对齐 Excel / GridCraft 逻辑强制转换与错误传播 ---
            "AND" | "OR" | "XOR" => {
                let bits = match logical_args(&args) {
                    Ok(b) => b,
                    Err(e) => return Ok(e),
                };
                Ok(Val::Bool(match u.as_str() {
                    "AND" => bits.iter().all(|b| *b),
                    "OR" => bits.iter().any(|b| *b),
                    _ => bits.iter().filter(|b| **b).count() % 2 == 1,
                }))
            }
            "NOT" => {
                let v = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                Ok(match logical_bool(&v) {
                    Val::Bool(b) => Val::Bool(!b),
                    e => e,
                })
            }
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
                if args.len() % 2 != 0 {
                    return Ok(Val::Err("#N/A".into()));
                }
                for pair in args.chunks(2) {
                    match logical_bool(&pair[0].scalar()) {
                        Val::Bool(true) => return Ok(pair[1].scalar()),
                        Val::Bool(false) => {}
                        e => return Ok(e),
                    }
                }
                Ok(Val::Err("#N/A".into()))
            }
            // SWITCH(expr, val1, res1, val2, res2, ..., [default])：表达式/case 错误传播
            "SWITCH" => {
                let subject = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                if let Val::Err(e) = &subject {
                    return Ok(Val::Err(e.clone()));
                }
                let mut i = 1;
                while i + 1 < scalars.len() {
                    if let Val::Err(e) = &scalars[i] {
                        return Ok(Val::Err(e.clone()));
                    }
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
            // CHOOSE(index, v1, v2, ...)：1 基索引取值，index 错误传播
            "CHOOSE" => {
                if let Val::Err(e) = scalars.first().unwrap_or(&Val::Num(0.0)) {
                    return Ok(Val::Err(e.clone()));
                }
                let idx = scalars.first().map(|v| v.as_num()).unwrap_or(0.0).trunc() as i64;
                if idx < 1 || (idx as usize) >= scalars.len() {
                    Ok(Val::Err("#VALUE!".into()))
                } else {
                    Ok(scalars[idx as usize].clone())
                }
            }

            // --- v0.371 信息 ---
            // v0.400：改为认空格标记——引用的真空格为 TRUE（此前取值 0 被误判为 FALSE）。
            "ISBLANK" => Ok(Val::Bool(match args.first() {
                None => true,
                Some(Arg::Range(r)) => {
                    r.blanks.first().copied().unwrap_or(false)
                        || matches!(r.vals.first(), Some(Val::Str(s)) if s.is_empty())
                }
                Some(Arg::Scalar(v)) => matches!(v, Val::Str(s) if s.is_empty()),
            })),
            "ISNUMBER" => Ok(Val::Bool(match args.first() {
                Some(Arg::Range(r)) => {
                    !r.blanks.first().copied().unwrap_or(false)
                        && matches!(r.vals.first(), Some(Val::Num(_)))
                }
                Some(Arg::Scalar(v)) => matches!(v, Val::Num(_)),
                None => false,
            })),
            "ISTEXT" => Ok(Val::Bool(match args.first() {
                Some(Arg::Range(r)) => {
                    !r.blanks.first().copied().unwrap_or(false)
                        && matches!(r.vals.first(), Some(Val::Str(_)))
                }
                Some(Arg::Scalar(v)) => matches!(v, Val::Str(_)),
                None => false,
            })),
            // v0.416：空白算非文本；错误不是文本但 Excel 口径返回 FALSE。
            "ISNONTEXT" => Ok(Val::Bool(match args.first() {
                Some(Arg::Range(r)) => {
                    r.blanks.first().copied().unwrap_or(false)
                        || matches!(r.vals.first(), Some(Val::Num(_) | Val::Bool(_)))
                }
                Some(Arg::Scalar(v)) => matches!(v, Val::Num(_) | Val::Bool(_)),
                None => false,
            })),
            "ISLOGICAL" => Ok(Val::Bool(match args.first() {
                Some(Arg::Range(r)) => {
                    !r.blanks.first().copied().unwrap_or(false)
                        && matches!(r.vals.first(), Some(Val::Bool(_)))
                }
                Some(Arg::Scalar(v)) => matches!(v, Val::Bool(_)),
                None => false,
            })),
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

            // --- v0.396 信息/地址族二期：ADDRESS/TYPE/ERROR.TYPE/ISREF/ISNA/ISERR/ISFORMULA/FORMULATEXT/SHEET/SHEETS ---
            // ADDRESS(row, column, [abs_num], [a1], [sheet_text])：1 基行列 → 地址串。
            // abs_num 1=$A$1 2=A$1 3=$A1 4=A1；a1=false 走 R1C1（相对轴写 [n]）；
            // sheet_text 非空加前缀（含非字母数字/下划线时加单引号并转义 ''）。
            "ADDRESS" => {
                let row = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let col = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let abs = scalars.get(2).map(|v| v.as_num()).unwrap_or(1.0);
                let a1 = args.get(3).map(|a| a.scalar().truthy()).unwrap_or(true);
                let sheet_txt = args
                    .get(4)
                    .map(|a| a.scalar().text())
                    .filter(|s| !s.is_empty());
                if row.fract() != 0.0
                    || col.fract() != 0.0
                    || abs.fract() != 0.0
                    || !(1.0..=1_048_576.0).contains(&row)
                    || !(1.0..=16_384.0).contains(&col)
                    || !(1.0..=4.0).contains(&abs)
                {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let (r, c, ab) = (row as u32, col as u32, abs as i32);
                let core = if a1 {
                    let cp = format!(
                        "{}{}",
                        if ab == 1 || ab == 3 { "$" } else { "" },
                        col_letter(c - 1)
                    );
                    let rp = format!("{}{}", if ab == 1 || ab == 2 { "$" } else { "" }, r);
                    format!("{cp}{rp}")
                } else {
                    let rp = if ab == 1 || ab == 3 {
                        format!("R{r}")
                    } else {
                        format!("R[{r}]")
                    };
                    let cp = if ab == 1 || ab == 2 {
                        format!("C{c}")
                    } else {
                        format!("C[{c}]")
                    };
                    format!("{rp}{cp}")
                };
                Ok(Val::Str(match sheet_txt {
                    Some(t) => {
                        let need_quote = t
                            .chars()
                            .any(|ch| !ch.is_alphanumeric() && ch != '_');
                        if need_quote {
                            format!("'{}'!{core}", t.replace('\'', "''"))
                        } else {
                            format!("{t}!{core}")
                        }
                    }
                    None => core,
                }))
            }
            // TYPE(value)：1 数值 2 文本 4 逻辑 16 错误 64 数组（多格区域）；单格引用按值判。
            "TYPE" => {
                let code = match args.first() {
                    Some(Arg::Range(rv)) if rv.rows > 1 || rv.cols > 1 => 64.0,
                    Some(Arg::Range(rv)) => val_type_code(rv.vals.first()),
                    Some(Arg::Scalar(v)) => val_type_code(Some(v)),
                    None => 1.0,
                };
                Ok(Val::Num(code))
            }
            // ERROR.TYPE(error)：错误值/错误串 → 1..7；非错误 #N/A。
            "ERROR.TYPE" => {
                let mapped = match scalars.first() {
                    Some(Val::Err(e)) => error_type_code(e),
                    Some(Val::Str(s)) => error_type_code(s),
                    _ => None,
                };
                Ok(match mapped {
                    Some(c) => Val::Num(c),
                    None => Val::Err("#N/A".into()),
                })
            }
            // ISREF：实参是否为引用（单格/多格引用在 args() 里收成 Arg::Range）。
            "ISREF" => Ok(Val::Bool(matches!(args.first(), Some(Arg::Range(_))))),
            // ISNA / ISERR：前者只认 #N/A，后者认除 #N/A 外的所有错误。
            "ISNA" => Ok(Val::Bool(
                matches!(scalars.first(), Some(Val::Err(e)) if e == "#N/A"),
            )),
            "ISERR" => Ok(Val::Bool(
                matches!(scalars.first(), Some(Val::Err(e)) if e != "#N/A"),
            )),
            // ISFORMULA(ref) / FORMULATEXT(ref)：看引用格的 f（含跨表）；非引用 #VALUE!，
            // 无公式时 ISFORMULA=false、FORMULATEXT=#N/A。
            "ISFORMULA" | "FORMULATEXT" => {
                let rv = match args.first() {
                    Some(Arg::Range(rv)) => rv,
                    _ => return Ok(Val::Err("#VALUE!".into())),
                };
                let target = match rv.sheet.as_deref() {
                    Some(sn) => resolve_sheet(self.book, sn)?,
                    None => self.sheet,
                };
                let f = self.index.cell(target, rv.r1, rv.c1).and_then(|c| c.f.clone());
                if u == "ISFORMULA" {
                    Ok(Val::Bool(f.is_some()))
                } else {
                    Ok(match f {
                        Some(f) => Val::Str(f),
                        None => Val::Err("#N/A".into()),
                    })
                }
            }
            // SHEET([value])：当前表序号（1 基）；字符串按表名找（大小写不敏感），
            // 引用按引用表的表名（跨表）/当前表（同表）；找不到 #N/A。
            "SHEET" => {
                let cur = self
                    .book
                    .and_then(|b| b.sheets.iter().position(|sh| sh.name == self.sheet.name))
                    .map(|i| i + 1)
                    .unwrap_or(1usize);
                let found = match args.first() {
                    None => Some(cur),
                    Some(Arg::Range(rv)) => match rv.sheet.as_deref() {
                        None => Some(cur),
                        Some(sn) => self
                            .book
                            .and_then(|b| b.sheets.iter().position(|sh| sh.name == sn))
                            .map(|i| i + 1),
                    },
                    Some(Arg::Scalar(Val::Str(sn))) => self
                        .book
                        .and_then(|b| {
                            b.sheets
                                .iter()
                                .position(|sh| sh.name.eq_ignore_ascii_case(sn.trim()))
                        })
                        .map(|i| i + 1),
                    Some(_) => None,
                };
                Ok(match found {
                    Some(i) => Val::Num(i as f64),
                    None => Val::Err("#N/A".into()),
                })
            }
            // SHEETS([reference])：无参回工作簿表数；带引用回该引用覆盖的表数（单表=1）。
            "SHEETS" => match args.first() {
                None => Ok(Val::Num(self.book.map(|b| b.sheets.len()).unwrap_or(1) as f64)),
                Some(Arg::Range(_)) => Ok(Val::Num(1.0)),
                Some(_) => Ok(Val::Err("#VALUE!".into())),
            },

            // --- v0.358 条件统计（区域 + 条件）；v0.428 对齐 Excel：通配符/不分大小写/blank 口径 ---
            "SUMIF" | "COUNTIF" => {
                let (range, blanks) = args.first().map(|a| a.vals_blanks()).unwrap_or_default();
                let raw = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let crit = match criteria_limit(&raw, true) {
                    Ok(c) => c,
                    Err(_) => return Ok(Val::Err("#VALUE!".into())),
                };
                let sum_range: Vec<Val> = if u == "SUMIF" {
                    args.get(2).map(|a| a.vals()).unwrap_or_else(|| range.clone())
                } else {
                    range.clone()
                };
                let mut total = 0.0;
                let mut count = 0.0;
                for (i, v) in range.iter().enumerate() {
                    let blank = blanks.as_ref().and_then(|b| b.get(i).copied()).unwrap_or(false);
                    if criteria_matches_blank(v, &crit, blank, self.d1904) {
                        count += 1.0;
                        total += sum_range.get(i).map(|x| x.as_num()).unwrap_or(0.0);
                    }
                }
                Ok(Val::Num(if u == "COUNTIF" { count } else { total }))
            }

            // --- v0.363 统计聚合 ---
            "MEDIAN" => Ok(median(&nums).map(Val::Num).unwrap_or(Val::Num(0.0))),
            "MODE" | "MODE.SNGL" => Ok(mode(&nums).map(Val::Num).unwrap_or(Val::Err("#N/A".into()))),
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
                let cells: Vec<(Vec<Val>, Option<Vec<bool>>)> =
                    (0..pairs).map(|i| args[i * 2].vals_blanks()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| {
                        let raw = scalars.get(i * 2 + 1).map(|v| v.text()).unwrap_or_default();
                        criteria_limit(&raw, false).unwrap_or_default()
                    })
                    .collect();
                let n = cells.iter().map(|(v, _)| v.len()).min().unwrap_or(0);
                let mut count = 0.0;
                for row in 0..n {
                    let all = (0..pairs).all(|i| {
                        let (vals, blanks) = &cells[i];
                        let blank = blanks.as_ref().and_then(|b| b.get(row).copied()).unwrap_or(false);
                        criteria_matches_blank(&vals[row], &crits[i], blank, self.d1904)
                    });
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
                let cells: Vec<(Vec<Val>, Option<Vec<bool>>)> =
                    (0..pairs).map(|i| args[1 + i * 2].vals_blanks()).collect();
                let crits: Vec<String> = (0..pairs)
                    .map(|i| {
                        let raw = scalars.get(2 + i * 2).map(|v| v.text()).unwrap_or_default();
                        criteria_limit(&raw, false).unwrap_or_default()
                    })
                    .collect();
                let n = cells.iter().map(|(v, _)| v.len()).min().unwrap_or(0);
                let mut total = 0.0;
                for row in 0..n {
                    let all = (0..pairs).all(|i| {
                        let (vals, blanks) = &cells[i];
                        let blank = blanks.as_ref().and_then(|b| b.get(row).copied()).unwrap_or(false);
                        criteria_matches_blank(&vals[row], &crits[i], blank, self.d1904)
                    });
                    if all {
                        total += sum_range.get(row).map(|x| x.as_num()).unwrap_or(0.0);
                    }
                }
                Ok(Val::Num(total))
            }
            // AVERAGEIF(条件区域, 条件, [均值区域])：满足条件的格求均值。
            "AVERAGEIF" => {
                let (range, blanks) = args.first().map(|a| a.vals_blanks()).unwrap_or_default();
                let raw = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let crit = match criteria_limit(&raw, true) {
                    Ok(c) => c,
                    Err(_) => return Ok(Val::Err("#VALUE!".into())),
                };
                let avg_range: Vec<Val> = args
                    .get(2)
                    .map(|a| a.vals())
                    .unwrap_or_else(|| range.clone());
                let mut sum = 0.0;
                let mut count = 0.0;
                for (i, v) in range.iter().enumerate() {
                    let blank = blanks.as_ref().and_then(|b| b.get(i).copied()).unwrap_or(false);
                    if criteria_matches_blank(v, &crit, blank, self.d1904) {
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
                if raw.is_nan() || raw < 1.0 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let index = raw.trunc() as usize; // Excel/GridCraft 对小数索引向零截断
                let approx = lookup_approx(&args, 3, true); // v0.429：Excel 默认 TRUE（近似升序）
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
                if let Val::Err(e) = &lookup {
                    return Ok(Val::Err(e.clone()));
                }
                let mt = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(1.0); // Excel 默认 1
                if mt.is_nan() {
                    return Ok(Val::Err("#N/A".into()));
                }
                // 只支持单行或单列的一维查找；返回 1 基位置
                let keys: Vec<Val> = if table.rows == 1 {
                    (0..table.cols).map(|c| table.at(0, c).cloned().unwrap_or(Val::Num(0.0))).collect()
                } else if table.cols == 1 {
                    (0..table.rows).map(|r| table.at(r, 0).cloned().unwrap_or(Val::Num(0.0))).collect()
                } else {
                    return Ok(Val::Err("#N/A".into()));
                };
                let pos = if mt == 0.0 {
                    find_lookup_exact(&lookup, &keys, true, false)
                } else if mt > 0.0 {
                    bsearch_lookup(&lookup, &keys, false)
                } else {
                    bsearch_lookup(&lookup, &keys, true)
                };
                Ok(pos.map(|p| Val::Num((p + 1) as f64)).unwrap_or(Val::Err("#N/A".into())))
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
                let mode_arg = match args.get(4) {
                    None => 0,
                    Some(a) => match num_strict(Some(&a.scalar())) {
                        Some(v) if v.is_finite() => v.trunc() as i64,
                        Some(_) => return Ok(Val::Err("#NUM!".into())),
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let search_arg = match args.get(5) {
                    None => 1,
                    Some(a) => match num_strict(Some(&a.scalar())) {
                        Some(v) if v.is_finite() => v.trunc() as i64,
                        Some(_) => return Ok(Val::Err("#NUM!".into())),
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                if !(-1..=2).contains(&mode_arg) || ![-2, -1, 1, 2].contains(&search_arg) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                // v0.430：引用空白格作为查找值时保持空白（不与 0 混淆），与 XMATCH 共用 xsearch。
                let needle: Option<Val> = if matches!(args.first(), Some(Arg::Range(r)) if r.blanks.first().copied().unwrap_or(false)) {
                    None
                } else {
                    Some(lookup)
                };
                let hay: Vec<Option<&Val>> = (0..len).map(|p| xl_blank_at(&la, p)).collect();
                let get = |p: usize| -> Val {
                    if vertical { ra.at(p, 0) } else { ra.at(0, p) }
                        .cloned()
                        .unwrap_or(Val::Err("#REF!".into()))
                };
                match xsearch(needle.as_ref(), &hay, mode_arg, search_arg) {
                    Some(p) => Ok(get(p)),
                    None => Ok(args
                        .get(3)
                        .map(|a| a.scalar())
                        .unwrap_or_else(|| Val::Err("#N/A".into()))),
                }
            }
            // ROW(ref)/COLUMN(ref)：引用的行号/列号（1 基，parse_a1 返回 0 基故 +1）。
            // v0.426：无参形式返回当前格的行/列（求值上下文带坐标时；命令层无格上下文仍 #VALUE!）。
            "ROW" | "COLUMN" => match args.first() {
                Some(Arg::Range(r)) => {
                    let n = if u == "ROW" { r.r1 + 1 } else { r.c1 + 1 };
                    Ok(Val::Num(n as f64))
                }
                None => match self.at {
                    Some((r, c)) => Ok(Val::Num((if u == "ROW" { r } else { c }) as f64 + 1.0)),
                    None => Ok(Val::Err("#VALUE!".into())),
                },
                _ => Ok(Val::Err("#VALUE!".into())),
            },
            // ROWS(ref)/COLUMNS(ref)：区域的行数/列数；标量宽容按 1 计。
            "ROWS" | "COLUMNS" => match args.first() {
                Some(Arg::Range(r)) => Ok(Val::Num(if u == "ROWS" { r.rows } else { r.cols } as f64)),
                Some(Arg::Scalar(_)) => Ok(Val::Num(1.0)),
                None => Ok(Val::Err("#VALUE!".into())),
            },

            // --- v0.399 工程族二期：任意进制 BASE/DECIMAL + 位移 BITLSHIFT/BITRSHIFT
            //     + 比较 DELTA/GESTEP + 误差函数 ERF/ERFC ---
            // BASE(number, radix, [min_length])：number 截断取整、须 0..=2^53-1；radix 2..=36；
            // min_length 0..=255（超出 #NUM!）；结果大写、左侧补零到 min_length。
            "BASE" => {
                let number = match num_strict(scalars.first()) {
                    Some(v) => v.trunc(),
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if !(0.0..=9_007_199_254_740_991.0).contains(&number) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let radix = match eng_radix_ok(scalars.get(1)) {
                    Some(r) => r,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let min_len = match scalars.get(2) {
                    None => 0usize,
                    Some(v) => {
                        let p = match num_strict(Some(v)) {
                            Some(p) => p.trunc(),
                            None => return Ok(Val::Err("#VALUE!".into())),
                        };
                        if !(0.0..=255.0).contains(&p) {
                            return Ok(Val::Err("#NUM!".into()));
                        }
                        p as usize
                    }
                };
                let mut s = eng_radix_str(number as u64, radix);
                while s.len() < min_len {
                    s.insert(0, '0');
                }
                Ok(Val::Str(s))
            }
            // DECIMAL(text, radix)：任意进制串 → 十进制；radix 2..=36，空串/非法字符/溢出 #NUM!。
            "DECIMAL" => {
                let txt = eng_text(scalars.first());
                let radix = match eng_radix_ok(scalars.get(1)) {
                    Some(r) => r,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                if txt.is_empty() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut acc: u128 = 0;
                for ch in txt.chars() {
                    let d = match ch.to_digit(radix) {
                        Some(d) => d as u128,
                        None => return Ok(Val::Err("#NUM!".into())),
                    };
                    acc = match acc.checked_mul(radix as u128).and_then(|v| v.checked_add(d)) {
                        Some(v) => v,
                        None => return Ok(Val::Err("#NUM!".into())),
                    };
                }
                Ok(Val::Num(acc as f64))
            }
            // BITLSHIFT/BITRSHIFT(number, shift_amount)：number 0..=2^48-1（eng_bit 口径）、
            // |shift| ≤ 53 否则 #NUM!；负位移反向（BITLSHIFT 负值即右移）；结果超 2^48-1 #NUM!。
            "BITLSHIFT" | "BITRSHIFT" => {
                if args.len() < 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let x = match eng_bit(&scalars[0]) {
                    Some(x) => x,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let sh = match num_strict(scalars.get(1)) {
                    Some(v) => v.trunc(),
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if sh.abs() > 53.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let left = if u == "BITLSHIFT" { sh as i64 } else { -(sh as i64) };
                let r = if left >= 0 {
                    let v = (x as u128) << (left as u32);
                    if v > 281_474_976_710_655u128 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    v as f64
                } else {
                    let rsh = (-left) as u32;
                    (if rsh >= 64 { 0 } else { x >> rsh }) as f64
                };
                Ok(Val::Num(r))
            }
            // DELTA(n1, [n2])：相等 1、否则 0；n2 缺省 0；非数值 #VALUE!。
            "DELTA" => {
                let a = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let b = match scalars.get(1) {
                    None => 0.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(x) => x,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                Ok(Val::Num(if a == b { 1.0 } else { 0.0 }))
            }
            // GESTEP(n, [step])：n >= step 为 1，否则 0；step 缺省 0；非数值 #VALUE!。
            "GESTEP" => {
                let a = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let b = match scalars.get(1) {
                    None => 0.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(x) => x,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                Ok(Val::Num(if a >= b { 1.0 } else { 0.0 }))
            }
            // ERF(lower, [upper])：省略 upper 时是 0→lower 的积分 erf(lower)；
            // 给了 upper 则是 erf(upper)−erf(lower)。
            "ERF" => {
                let lo = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = match scalars.get(1) {
                    None => stat_erf(lo),
                    Some(v) => match num_strict(Some(v)) {
                        Some(hi) => stat_erf(hi) - stat_erf(lo),
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            // ERFC(x) = 1−erf(x)（x<0 时用 2−erfc(|x|)，避免相消丢精度）。
            "ERFC" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = stat_erfc(x);
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }

            // --- v0.399 数学零散：SQRTPI / FACTDOUBLE ---
            // SQRTPI(x) = √(x·π)；x<0 #NUM!。
            "SQRTPI" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if x < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((x * std::f64::consts::PI).sqrt()))
            }
            // FACTDOUBLE(x)：双阶乘，截断取整；x<0 或溢出 #NUM!；0 与 1 都是 1。
            "FACTDOUBLE" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v.trunc(),
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if x < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut acc = 1.0f64;
                let mut k = x as u64;
                while k > 1 {
                    acc *= k as f64;
                    if !acc.is_finite() {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    k -= 2;
                }
                Ok(Val::Num(acc))
            }

            // --- v0.400 方向43：文本转换（TEXT/VALUE/PROPER/TEXTBEFORE/TEXTAFTER）
            //     + 计数补齐（COUNTA/COUNTBLANK）+ 罗马数字（ROMAN/ARABIC）+ SERIESSUM ---
            // TEXT(value, format_text)：数字格式码（0/#/?、千分位、尾逗号缩放、百分号、分段 ;
            // 与日期时间码）+ 文本段 @；颜色/条件段忽略；格式非法 #VALUE!。
            "TEXT" => {
                if args.len() < 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                if let Some(Val::Err(e)) = scalars.first() {
                    return Ok(Val::Err(e.clone()));
                }
                let fmt = scalars.get(1).map(|v| v.text()).unwrap_or_default();
                let v = scalars.first().cloned().unwrap_or(Val::Num(0.0));
                match text_format(&v, &fmt, self.d1904) {
                    Ok(s) => Ok(Val::Str(s)),
                    Err(e) => Ok(Val::Err(e.into())),
                }
            }
            // VALUE(text)：数字（含千分位/指数/结尾百分号）或日期时间；认不出 #VALUE!。
            "VALUE" => match scalars.first() {
                Some(Val::Num(n)) => Ok(Val::Num(*n)),
                Some(Val::Str(s)) => match value_parse(s, self.d1904) {
                    Some(v) => Ok(Val::Num(v)),
                    None => Ok(Val::Err("#VALUE!".into())),
                },
                Some(Val::Err(e)) => Ok(Val::Err(e.clone())),
                _ => Ok(Val::Err("#VALUE!".into())),
            },
            // PROPER(text)：每个词首字母大写、其余小写（词边界＝非字母字符）。
            "PROPER" => {
                let mut out = String::new();
                let mut prev_alpha = false;
                for ch in s0().chars() {
                    if ch.is_alphabetic() {
                        if prev_alpha {
                            out.extend(ch.to_lowercase());
                        } else {
                            out.extend(ch.to_uppercase());
                        }
                        prev_alpha = true;
                    } else {
                        out.push(ch);
                        prev_alpha = false;
                    }
                }
                Ok(Val::Str(out))
            }
            // TEXTBEFORE/TEXTAFTER(text, delimiter, [instance_num], [match_mode], [match_end])：
            // instance 缺省 1、正数从头数、负数从尾数、0 或越界 #N/A（0 另报 #VALUE!）；
            // match_mode 0 区分大小写 / 1 不区分；match_end 1 时把文本末尾也算一次分隔符；空分隔符 #VALUE!。
            // TEXTBEFORE/TEXTAFTER(text, delimiter, [instance_num], [match_mode], [match_end], [if_not_found])：
            // v0.433 支持多分隔符（区域）、match_end 按扫描方向置端、if_not_found。
            "TEXTBEFORE" | "TEXTAFTER" => {
                let text = s0();
                let delims: Vec<Vec<char>> = match args.get(1) {
                    Some(Arg::Range(r)) => r.vals.iter().map(|v| v.text().chars().collect())
                        .filter(|d: &Vec<char>| !d.is_empty()).collect(),
                    Some(a) => {
                        let s = a.scalar().text();
                        if s.is_empty() { Vec::new() } else { vec![s.chars().collect()] }
                    }
                    None => Vec::new(),
                };
                if delims.is_empty() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let inst = match text_index_arg(scalars.get(2), 1.0) {
                    Ok(x) => x.trunc(),
                    Err(e) => return Ok(e),
                };
                if inst == 0.0 || !inst.is_finite() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mode = match text_index_arg(scalars.get(3), 0.0) {
                    Ok(x) => x.trunc(),
                    Err(e) => return Ok(e),
                };
                let mend = match text_index_arg(scalars.get(4), 0.0) {
                    Ok(x) => x.trunc(),
                    Err(e) => return Ok(e),
                };
                if (mode != 0.0 && mode != 1.0) || (mend != 0.0 && mend != 1.0) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let hay: Vec<char> = text.chars().collect();
                if inst.abs() > hay.len().max(1) as f64 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut insts = text_instances_multi(&hay, &delims, mode == 1.0, inst < 0.0);
                if mend == 1.0 {
                    if inst > 0.0 {
                        if insts.last().is_none_or(|x| x.0 != hay.len()) {
                            insts.push((hay.len(), hay.len()));
                        }
                    } else if insts.first().is_none_or(|x| x.0 != 0) {
                        insts.insert(0, (0, 0));
                    }
                }
                let idx = if inst > 0.0 {
                    inst as i64 - 1
                } else {
                    insts.len() as i64 + inst as i64
                };
                if idx < 0 || idx as usize >= insts.len() {
                    return Ok(match args.get(5) {
                        Some(a) => a.scalar(),
                        None => Val::Err("#N/A".into()),
                    });
                }
                let (st, en) = insts[idx as usize];
                let picked: String = if u == "TEXTBEFORE" {
                    hay[..st].iter().collect()
                } else {
                    hay[en..].iter().collect()
                };
                Ok(Val::Str(picked))
            }
            // COUNTA(...)：非空计数——真空格不计，有公式的格计 1（哪怕算出 ""），标量实参计 1。
            "COUNTA" => {
                let mut n = 0.0;
                for a in &args {
                    match a {
                        Arg::Scalar(_) => n += 1.0,
                        Arg::Range(r) => {
                            for (i, _) in r.vals.iter().enumerate() {
                                if !r.blanks.get(i).copied().unwrap_or(false) {
                                    n += 1.0;
                                }
                            }
                        }
                    }
                }
                Ok(Val::Num(n))
            }
            // COUNTBLANK(range)：真空格 + 值为空文本的格（公式算出 "" 也算空）。
            "COUNTBLANK" => {
                let mut n = 0.0;
                for a in &args {
                    match a {
                        Arg::Scalar(v) => {
                            if matches!(v, Val::Str(s) if s.is_empty()) {
                                n += 1.0;
                            }
                        }
                        Arg::Range(r) => {
                            for (i, v) in r.vals.iter().enumerate() {
                                let blank = r.blanks.get(i).copied().unwrap_or(false);
                                if blank || matches!(v, Val::Str(s) if s.is_empty()) {
                                    n += 1.0;
                                }
                            }
                        }
                    }
                }
                Ok(Val::Num(n))
            }
            // ROMAN(number, [form])：0..=3999 整数（越界/非数值 #VALUE!），form 0..=4 逐级放宽减法对。
            "ROMAN" => {
                let n = match num_strict(scalars.first()) {
                    Some(v) => v.trunc(),
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if !(0.0..=3999.0).contains(&n) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let form = match scalars.get(1) {
                    None => 0.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(x) => x.trunc(),
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                if !(0.0..=4.0).contains(&form) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut left = n as u32;
                let mut out = String::new();
                for (val, sym) in roman_pairs(form as i64) {
                    while left >= val {
                        out.push_str(sym);
                        left -= val;
                    }
                }
                Ok(Val::Str(out))
            }
            // ARABIC(text)：罗马数字 → 数值（减法对按「小于后一位则减」通用规则解析）；
            // 空串回 0，前导 `-` 取负，非法字符 #VALUE!。
            "ARABIC" => {
                let t = s0();
                let t = t.trim();
                if t.is_empty() {
                    return Ok(Val::Num(0.0));
                }
                let (neg, body) = match t.strip_prefix('-') {
                    Some(rest) => (true, rest),
                    None => (false, t),
                };
                if body.is_empty() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let mut vals = Vec::with_capacity(body.len());
                for ch in body.chars() {
                    let v = match ch.to_ascii_uppercase() {
                        'I' => 1i64,
                        'V' => 5,
                        'X' => 10,
                        'L' => 50,
                        'C' => 100,
                        'D' => 500,
                        'M' => 1000,
                        _ => return Ok(Val::Err("#VALUE!".into())),
                    };
                    vals.push(v);
                }
                let mut total = 0i64;
                for i in 0..vals.len() {
                    let next = vals.get(i + 1).copied().unwrap_or(0);
                    if vals[i] < next {
                        total -= vals[i];
                    } else {
                        total += vals[i];
                    }
                }
                Ok(Val::Num(if neg { -total } else { total } as f64))
            }
            // SERIESSUM(x, n, m, coefficients)：Σ a_i · x^(n + i·m)；系数里的文本/错误 #VALUE!。
            "SERIESSUM" => {
                if args.len() < 4 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let n = match num_strict(scalars.get(1)) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let m = match num_strict(scalars.get(2)) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let mut acc = 0.0;
                for (i, cv) in args[3].vals().iter().enumerate() {
                    let a = match cv {
                        Val::Num(v) => *v,
                        Val::Bool(b) => {
                            if *b {
                                1.0
                            } else {
                                0.0
                            }
                        }
                        _ => return Ok(Val::Err("#VALUE!".into())),
                    };
                    acc += a * x.powf(n + i as f64 * m);
                }
                Ok(if acc.is_finite() {
                    Val::Num(acc)
                } else {
                    Val::Err("#NUM!".into())
                })
            }

            // --- v0.401 方向44：三角补齐 8 枚（COT/COTH/SEC/SECH/CSC/CSCH/ACOT/ACOTH）
            //     + 取整新版 2 枚（CEILING.MATH / FLOOR.MATH）---
            // 倒数三角：分母为 0 报 #DIV/0!（COT(0)、COTH(0)、CSC(0)、CSCH(0)）；SECH 恒有限。
            "COT" => {
                let t = n0().tan();
                Ok(if t == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(1.0 / t) })
            }
            "COTH" => {
                let t = n0().tanh();
                Ok(if t == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(1.0 / t) })
            }
            "SEC" => {
                let c = n0().cos();
                Ok(if c == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(1.0 / c) })
            }
            "SECH" => Ok(Val::Num(1.0 / n0().cosh())),
            "CSC" => {
                let s = n0().sin();
                Ok(if s == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(1.0 / s) })
            }
            "CSCH" => {
                let s = n0().sinh();
                Ok(if s == 0.0 { Val::Err("#DIV/0!".into()) } else { Val::Num(1.0 / s) })
            }
            // ACOT(x) = π/2 − atan(x)，值域 (0, π)：ACOT(0)=π/2、ACOT(-2)=π−atan(1/2)。
            "ACOT" => Ok(Val::Num(std::f64::consts::FRAC_PI_2 - n0().atan())),
            // ACOTH(x) = atanh(1/x)，仅 |x|>1 有定义，越界 #NUM!。
            "ACOTH" => {
                let x = n0();
                if x.abs() <= 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((1.0 / x).atanh()))
            }
            // CEILING.MATH(number, [significance], [mode]) / FLOOR.MATH(...)：
            // significance 缺省 1 且符号忽略、为 0 结果 0；正数照常进/舍，
            // 负数 CEILING.MATH 默认朝零（mode≠0 才远离零）、FLOOR.MATH 默认远离零（mode≠0 才朝零）。
            "CEILING.MATH" | "FLOOR.MATH" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let sig = match scalars.get(1) {
                    None => 1.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(s) => s,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let mode = match scalars.get(2) {
                    None => 0.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(m) => m.trunc(),
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let s = sig.abs();
                if s == 0.0 {
                    return Ok(Val::Num(0.0));
                }
                let q = math_snap_int(x / s);
                let r = if u == "CEILING.MATH" {
                    if x >= 0.0 || mode == 0.0 {
                        q.ceil()
                    } else {
                        q.floor()
                    }
                } else if x >= 0.0 || mode == 0.0 {
                    // FLOOR.MATH：正数向下；负数默认远离零（floor），mode 非零才朝零（ceil）
                    q.floor()
                } else {
                    q.ceil()
                };
                Ok(Val::Num(r * s))
            }

            // --- v0.402 复数族基础 ---
            // COMPLEX(real,[imaginary],[suffix])：实部必填、虚部缺省 0；
            // suffix 仅接受小写 "i"/"j"（Excel 口径），缺省 "i"。
            "COMPLEX" => {
                let re = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let im = match scalars.get(1) {
                    None => 0.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(x) => x,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let suffix = match scalars.get(2) {
                    None => 'i',
                    Some(Val::Str(s)) if s == "i" => 'i',
                    Some(Val::Str(s)) if s == "j" => 'j',
                    _ => return Ok(Val::Err("#VALUE!".into())),
                };
                Ok(Val::Str(format_complex(re, im, suffix)))
            }
            "IMAGINARY" | "IMREAL" | "IMABS" | "IMARGUMENT" | "IMCONJUGATE" => {
                let (a, b) = match scalars.first().and_then(|v| parse_complex(&v.text())) {
                    Some(z) => z,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                match u.as_str() {
                    "IMAGINARY" => Ok(Val::Num(b)),
                    "IMREAL" => Ok(Val::Num(a)),
                    "IMABS" => Ok(Val::Num(a.hypot(b))),
                    "IMARGUMENT" => {
                        if a == 0.0 && b == 0.0 {
                            Ok(Val::Err("#DIV/0!".into()))
                        } else {
                            Ok(Val::Num(b.atan2(a)))
                        }
                    }
                    _ => Ok(Val::Str(format_complex(a, -b, complex_suffix(&scalars[0])))),
                }
            }
            "IMSUM" | "IMSUB" | "IMPRODUCT" | "IMDIV" => {
                let mut zs = Vec::with_capacity(scalars.len());
                for v in &scalars {
                    match parse_complex(&v.text()) {
                        Some(z) => zs.push(z),
                        None => return Ok(Val::Err("#NUM!".into())),
                    }
                }
                if zs.is_empty() || (u == "IMSUB" || u == "IMDIV") && zs.len() != 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let suffix = complex_suffix(&scalars[0]);
                let (mut a, mut b) = zs[0];
                if u == "IMSUM" || u == "IMSUB" {
                    for (k, &(c, d)) in zs.iter().enumerate().skip(1) {
                        let sign = if u == "IMSUB" && k > 0 { -1.0 } else { 1.0 };
                        a += sign * c;
                        b += sign * d;
                    }
                } else if u == "IMPRODUCT" {
                    for &(c, d) in zs.iter().skip(1) {
                        (a, b) = (a * c - b * d, a * d + b * c);
                    }
                } else {
                    let (c, d) = zs[1];
                    let den = c * c + d * d;
                    if den == 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    (a, b) = ((a * c + b * d) / den, (b * c - a * d) / den);
                }
                Ok(Val::Str(format_complex(a, b, suffix)))
            }

            // --- v0.403 复数族二期：指数/对数/幂/平方根/三角（极坐标与双角公式）---
            "IMEXP" | "IMLN" | "IMLOG10" | "IMLOG2" | "IMSQRT" | "IMSIN" | "IMCOS" | "IMSINH" | "IMCOSH" => {
                let (a, b) = match scalars.first().and_then(|v| parse_complex(&v.text())) {
                    Some(z) => z,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let suffix = complex_suffix(&scalars[0]);
                let (re, im) = match u.as_str() {
                    // e^(a+bi) = e^a (cos b + i sin b)
                    "IMEXP" => {
                        let ea = a.exp();
                        (ea * b.cos(), ea * b.sin())
                    }
                    // ln(a+bi) = ln|z| + i·arg(z)；ln(0) 无定义 → #NUM!
                    "IMLN" | "IMLOG10" | "IMLOG2" => {
                        let r = a.hypot(b);
                        if r == 0.0 {
                            return Ok(Val::Err("#NUM!".into()));
                        }
                        let lr = r.ln();
                        let la = b.atan2(a);
                        match u.as_str() {
                            "IMLN" => (lr, la),
                            "IMLOG10" => (lr / std::f64::consts::LN_10, la / std::f64::consts::LN_10),
                            _ => (lr / std::f64::consts::LN_2, la / std::f64::consts::LN_2),
                        }
                    }
                    // √(a+bi) = √((r+a)/2) + i·sign(b)·√((r−a)/2)，r=|z|
                    "IMSQRT" => {
                        let r = a.hypot(b);
                        let x = ((r + a) / 2.0).sqrt();
                        let y = ((r - a) / 2.0).sqrt() * if b < 0.0 { -1.0 } else { 1.0 };
                        (x, y)
                    }
                    // 双角公式：sin(a+bi)=sin a·cosh b + i cos a·sinh b 等
                    "IMSIN" => (a.sin() * b.cosh(), a.cos() * b.sinh()),
                    "IMCOS" => (a.cos() * b.cosh(), -a.sin() * b.sinh()),
                    "IMSINH" => (a.sinh() * b.cos(), a.cosh() * b.sin()),
                    _ => (a.cosh() * b.cos(), a.sinh() * b.sin()), // IMCOSH
                };
                if !re.is_finite() || !im.is_finite() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Str(format_complex(re, im, suffix)))
            }
            // (a+bi)^n = r^n (cos nθ + i sin nθ)，n 可整数/分数/负数；非数值 #VALUE!
            "IMPOWER" => {
                let (a, b) = match scalars.first().and_then(|v| parse_complex(&v.text())) {
                    Some(z) => z,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let n = match num_strict(scalars.get(1)) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = a.hypot(b);
                if r == 0.0 && n < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let theta = b.atan2(a);
                let mag = r.powf(n);
                let re = mag * (n * theta).cos();
                let im = mag * (n * theta).sin();
                if !re.is_finite() || !im.is_finite() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Str(format_complex(re, im, complex_suffix(&scalars[0]))))
            }

            // --- v0.404 复数族收尾：倒数/正切 6 枚（Excel 复数族最后一档）---
            // 统一用双角公式的分母形式：tan=(sin2a+i·sinh2b)/(cos2a+cosh2b)，
            // cot=(sin2a−i·sinh2b)/(cosh2b−cos2a)，sec/csc/sech/csch 为对应分母的倒数。
            "IMTAN" | "IMCOT" | "IMSEC" | "IMCSC" | "IMSECH" | "IMCSCH" => {
                if matches!(scalars.first(), Some(Val::Bool(_))) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let (a, b) = match scalars.first().and_then(|v| parse_complex(&v.text())) {
                    Some(z) => z,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                let suffix = complex_suffix(&scalars[0]);
                let (re, im) = match u.as_str() {
                    "IMTAN" => {
                        let den = (2.0 * a).cos() + (2.0 * b).cosh();
                        ((2.0 * a).sin() / den, (2.0 * b).sinh() / den)
                    }
                    "IMCOT" => {
                        let den = (2.0 * b).cosh() - (2.0 * a).cos();
                        ((2.0 * a).sin() / den, -(2.0 * b).sinh() / den)
                    }
                    "IMSEC" => {
                        let den = (2.0 * a).cos() + (2.0 * b).cosh();
                        (2.0 * a.cos() * b.cosh() / den, 2.0 * a.sin() * b.sinh() / den)
                    }
                    "IMCSC" => {
                        let den = (2.0 * b).cosh() - (2.0 * a).cos();
                        (2.0 * a.sin() * b.cosh() / den, -2.0 * a.cos() * b.sinh() / den)
                    }
                    "IMSECH" => {
                        let den = (2.0 * a).cosh() + (2.0 * b).cos();
                        (2.0 * a.cosh() * b.cos() / den, -2.0 * a.sinh() * b.sin() / den)
                    }
                    _ => {
                        // IMCSCH
                        let den = (2.0 * a).cosh() - (2.0 * b).cos();
                        (2.0 * a.sinh() * b.cos() / den, -2.0 * a.cosh() * b.sin() / den)
                    }
                };
                if !re.is_finite() || !im.is_finite() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Str(format_complex(re, im, suffix)))
            }

            // --- v0.404 取整新版三兄弟：significance 符号忽略、number 或 significance 为 0 回 0 ---
            "ISO.CEILING" | "CEILING.PRECISE" | "FLOOR.PRECISE" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let sig = match scalars.get(1) {
                    None => 1.0,
                    Some(v) => match num_strict(Some(v)) {
                        Some(s) => s,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                };
                let s = sig.abs();
                if s == 0.0 || x == 0.0 {
                    return Ok(Val::Num(0.0));
                }
                let q = math_snap_int(x / s);
                // CEILING.PRECISE/ISO.CEILING 数学上限（负数朝零）；FLOOR.PRECISE 数学下限（负数远离零）
                let r = if u == "FLOOR.PRECISE" { q.floor() } else { q.ceil() };
                // 乘积再归一 15 位：3*0.1 在二进制下是 0.30000000000000004，Excel 给 0.3
                Ok(Val::Num(txt_norm15(r * s)))
            }

            // --- v0.404 GAMMA(x)=Γ(x)：负数非整数走反射公式 Γ(x)Γ(1−x)=π/sin(πx) ---
            "GAMMA" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if x == 0.0 || (x < 0.0 && x.fract() == 0.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let pi = std::f64::consts::PI;
                let g = if x > 0.0 && x.fract() == 0.0 && x <= 170.0 {
                    // Γ(n)=(n−1)!；小整数走迭代避免 Lanczos exp 的 23.99999999999996
                    (1..=(x as u64 - 1)).fold(1.0f64, |acc, k| acc * k as f64)
                } else if x > 0.0 {
                    stat_lgamma(x).exp()
                } else {
                    pi / ((pi * x).sin() * stat_lgamma(1.0 - x).exp())
                };
                if !g.is_finite() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(g))
            }

            // --- v0.405 工程/统计补充：贝塞尔四枚、ERF/ERFC 精确版、GAUSS/PHI、WEIBULL 双名 ---
            // 整数阶 n 截断；负阶 Excel 报 #NUM!。I/J 允许负 x，K/Y 要求 x>0。
            "BESSELI" | "BESSELJ" | "BESSELK" | "BESSELY" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let nf = match num_strict(scalars.get(1)) {
                    Some(v) => v.trunc(),
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if nf < 0.0 || nf > 150.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = nf as u32;
                if matches!(u.as_str(), "BESSELK" | "BESSELY") && x <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let r = match u.as_str() {
                    "BESSELI" => bessel_i(n, x),
                    "BESSELJ" => bessel_j(n, x),
                    "BESSELK" => bessel_k(n, x),
                    _ => bessel_y(n, x),
                };
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            // ERF.PRECISE/ERFC.PRECISE：单参版，等价于 ERF(x)/ERFC(x)，不接受 upper 参数。
            "ERF.PRECISE" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = stat_erf(x);
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            "ERFC.PRECISE" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = stat_erfc(x);
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            // GAUSS(z)=Φ(z)−0.5=½erf(z/√2)；PHI(x)=标准正态密度 e^{−x²/2}/√(2π)。
            "GAUSS" => {
                let z = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = 0.5 * stat_erf(z / std::f64::consts::SQRT_2);
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            "PHI" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = (-x * x / 2.0).exp() / (2.0 * std::f64::consts::PI).sqrt();
                Ok(if r.is_finite() {
                    Val::Num(r)
                } else {
                    Val::Err("#NUM!".into())
                })
            }
            // WEIBULL/WEIBULL.DIST(x,α,β,cumulative)：形状/尺度须为正，x<0 无定义。
            "WEIBULL" | "WEIBULL.DIST" => {
                let x = match num_strict(scalars.first()) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let alpha = match num_strict(scalars.get(1)) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let beta = match num_strict(scalars.get(2)) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                if x < 0.0 || alpha <= 0.0 || beta <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let cum = match scalars.get(3) {
                    Some(Val::Bool(b)) => *b,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => return Ok(Val::Err("#VALUE!".into())),
                };
                let r = (x / beta).powf(alpha);
                let v = if cum {
                    -(-r).exp_m1()
                } else {
                    alpha / beta * (x / beta).powf(alpha - 1.0) * (-r).exp()
                };
                Ok(if v.is_finite() {
                    Val::Num(v)
                } else {
                    Val::Err("#NUM!".into())
                })
            }

            // --- v0.406 日期/财务/对数正态补充 ---
            // DATEVALUE/TIMEVALUE：只认文本；DATEVALUE 取日期整数，TIMEVALUE 取当日小数。
            "DATEVALUE" => {
                match date_text_serial(scalars.first(), self.d1904) {
                    Some(v) => Ok(Val::Num(v)),
                    None => Ok(Val::Err("#VALUE!".into())),
                }
            }
            "TIMEVALUE" => {
                match time_text_frac(scalars.first()) {
                    Some(v) => Ok(Val::Num(v)),
                    None => Ok(Val::Err("#VALUE!".into())),
                }
            }
            // DAYS360(start,end,[method])：美国口径 method=FALSE 时月末按 30 日、
            // 结束为月末且开始非月末则顺延到次月 1 日；欧洲口径只把 31 日夹到 30 日。
            "DAYS360" => {
                let (Some(s), Some(e)) = (num_strict(scalars.first()), num_strict(scalars.get(1))) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                let (Some((sy, sm, mut sd)), Some((mut ey, mut em, mut ed))) =
                    (serial_to_ymd(s.floor(), self.d1904), serial_to_ymd(e.floor(), self.d1904))
                else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                let european = match scalars.get(2) {
                    Some(Val::Bool(b)) => *b,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => false,
                };
                if european {
                    if sd == 31 { sd = 30; }
                    if ed == 31 { ed = 30; }
                } else {
                    let s_last = sd == days_in_month(sy, sm);
                    let e_last = ed == days_in_month(ey, em);
                    if s_last {
                        sd = 30;
                    }
                    if e_last {
                        if s_last {
                            ed = 30;
                        } else {
                            em += 1;
                            ed = 1;
                            if em > 12 {
                                em = 1;
                                ey += 1;
                            }
                        }
                    }
                }
                Ok(Val::Num((360 * (ey - sy) + 30 * (em as i32 - sm as i32) + ed as i32 - sd as i32) as f64))
            }
            // NETWORKDAYS.INTL(start,end,[weekend],[holidays])：weekend 支持数字码 1..7/11..17
            // 或周一..周日 7 位串；start>end 返回负数。
            "NETWORKDAYS.INTL" => {
                let (Some(s), Some(e)) = (num_strict(scalars.first()), num_strict(scalars.get(1))) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                let (Some(lo), Some(hi)) = (serial_to_civil_days(s.floor(), self.d1904), serial_to_civil_days(e.floor(), self.d1904)) else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                let Some(off) = intl_weekend(scalars.get(2)) else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                let hols: HashSet<i64> = args
                    .get(3)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor(), self.d1904))
                    .collect();
                let sign = if lo <= hi { 1i64 } else { -1 };
                let (a, b) = if sign == 1 { (lo, hi) } else { (hi, lo) };
                let mut count = 0i64;
                let mut d = a;
                while d <= b {
                    let dow = (d + 4).rem_euclid(7) as usize;
                    if !off[dow] && !hols.contains(&d) {
                        count += 1;
                    }
                    d += 1;
                }
                Ok(Val::Num((sign * count) as f64))
            }
            // WORKDAY.INTL(start,days,[weekend],[holidays])：days=0 直接回 start（不校正）。
            "WORKDAY.INTL" => {
                let (Some(start), Some(days)) = (num_strict(scalars.first()), num_strict(scalars.get(1))) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                let Some(cur) = serial_to_civil_days(start.floor(), self.d1904) else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                let Some(off) = intl_weekend(scalars.get(2)) else {
                    return Ok(Val::Err("#NUM!".into()));
                };
                if days == 0.0 {
                    return Ok(Val::Num(start));
                }
                let hols: HashSet<i64> = args
                    .get(3)
                    .map(|a| a.vals())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|v| serial_to_civil_days(v.as_num().floor(), self.d1904))
                    .collect();
                let step = if days > 0.0 { 1i64 } else { -1 };
                let mut left = days.abs() as i64;
                let mut d = cur;
                while left > 0 {
                    d += step;
                    let dow = (d + 4).rem_euclid(7) as usize;
                    if !off[dow] && !hols.contains(&d) {
                        left -= 1;
                    }
                }
                let (y, m, day) = civil_from_days(d);
                Ok(ymd_to_serial(y, m, day, self.d1904).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
            }
            // MIRR(values,finance_rate,reinvest_rate)：正流按再投资利率滚到末期、
            // 负流按融资利率折到首期，几何平均期收益。
            "MIRR" => {
                let flows: Vec<f64> = args.first().map(|a| a.vals()).unwrap_or_default()
                    .iter().map(|v| v.as_num()).collect();
                let (Some(fr), Some(rr)) = (num_strict(scalars.get(1)), num_strict(scalars.get(2))) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                if flows.len() < 2 || fr <= -1.0 || rr <= -1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let n = flows.len() as i32;
                let mut pos = 0.0;
                let mut neg = 0.0;
                for (i, cf) in flows.iter().enumerate() {
                    if *cf > 0.0 {
                        pos += cf / (1.0 + rr).powi(i as i32);
                    } else if *cf < 0.0 {
                        neg += cf / (1.0 + fr).powi(i as i32);
                    }
                }
                if pos <= 0.0 || neg >= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let ratio = pos * (1.0 + rr).powi(n - 1) / -neg;
                let r = ratio.powf(1.0 / (n - 1) as f64) - 1.0;
                Ok(if r.is_finite() { Val::Num(r) } else { Val::Err("#NUM!".into()) })
            }
            // XNPV/XIRR：非等间隔现金流，按实际天数/365 贴现；日期必须与金额等长。
            "XNPV" | "XIRR" => {
                // XNPV 的首参是利率，XIRR 的首参是现金流；两者日期/金额位置不同。
                let (fi, di) = if u == "XNPV" { (1usize, 2usize) } else { (0usize, 1usize) };
                let flows: Vec<f64> = args.get(fi).map(|a| a.vals()).unwrap_or_default()
                    .iter().map(|v| v.as_num()).collect();
                let dates: Vec<f64> = args.get(di).map(|a| a.vals()).unwrap_or_default()
                    .iter().map(|v| v.as_num()).collect();
                if flows.is_empty() || flows.len() != dates.len() {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let mut days = Vec::with_capacity(dates.len());
                for d in &dates {
                    match serial_to_civil_days(d.floor(), self.d1904) {
                        Some(v) => days.push(v),
                        None => return Ok(Val::Err("#NUM!".into())),
                    }
                }
                let base = days[0];
                let npv = |r: f64| -> f64 {
                    if r <= -1.0 {
                        return f64::NAN;
                    }
                    flows.iter().zip(days.iter())
                        .map(|(cf, d)| cf / (1.0 + r).powf((*d - base) as f64 / 365.0))
                        .sum()
                };
                if u == "XNPV" {
                    let rate = match num_strict(scalars.first()) {
                        Some(v) => v,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    };
                    let v = npv(rate);
                    Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
                } else {
                    let guess = num_strict(scalars.get(2)).unwrap_or(0.1);
                    Ok(solve_root(npv, guess).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())))
                }
            }
            // LOGINV(p,mean,sd)=exp(mean+sd·z(p))；LOGNORMDIST 默认累计，可传第 4 参 FALSE 取密度。
            "LOGINV" | "LOGNORM.INV" => {
                let (Some(p), Some(mean), Some(sd)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                if p <= 0.0 || p >= 1.0 || sd <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = (mean + sd * stat_normsinv(p)).exp();
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "LOGNORMDIST" | "LOGNORM.DIST" => {
                let (Some(x), Some(mean), Some(sd)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else {
                    return Ok(Val::Err("#VALUE!".into()));
                };
                if x <= 0.0 || sd <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let z = (x.ln() - mean) / sd;
                let cum = match scalars.get(3) {
                    Some(Val::Bool(b)) => *b,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let v = if cum {
                    stat_normal_cdf(z)
                } else {
                    (-z * z / 2.0).exp() / (x * sd * (2.0 * std::f64::consts::PI).sqrt())
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }

            // v0.407 统计分布族：GAMMADIST/GAMMAINV、BETADIST、CHIDIST/CHIINV、
            // TDIST、FDIST、HYPGEOMDIST、NEGBINOMDIST、CONFIDENCE。
            "GAMMADIST" => {
                let (Some(x), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if x < 0.0 || a <= 0.0 || b <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let cum = match scalars.get(3) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let v = if cum {
                    stat_gamma_p(a, x / b)
                } else if x == 0.0 {
                    if a > 1.0 { 0.0 } else if (a - 1.0).abs() < 1e-15 { 1.0 / b } else { return Ok(Val::Err("#NUM!".into())); }
                } else {
                    ((a - 1.0) * x.ln() - x / b - a * b.ln() - stat_lgamma(a)).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "GAMMAINV" => {
                let (Some(p), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if p <= 0.0 || p >= 1.0 || a <= 0.0 || b <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = b * stat_gamma_inv_p(a, p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "BETADIST" => {
                let (Some(x), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let lo = match scalars.get(3) { Some(v) => num_strict(Some(v)), None => Some(0.0) };
                let hi = match scalars.get(4) { Some(v) => num_strict(Some(v)), None => Some(1.0) };
                let (Some(lo), Some(hi)) = (lo, hi) else { return Ok(Val::Err("#VALUE!".into())); };
                if a <= 0.0 || b <= 0.0 || hi <= lo {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let xn = (x - lo) / (hi - lo);
                if xn < 0.0 || xn > 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_beta_inc(a, b, xn)))
            }
            "CHIDIST" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if x < 0.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_gamma_q(df / 2.0, x / 2.0)))
            }
            "CHIINV" => {
                let (Some(p), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if p <= 0.0 || p >= 1.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                // CHIINV(p,df) = 右尾概率 p 对应的临界值：Q(df/2, x/2)=p ⇒ P(df/2, x/2)=1−p。
                let v = 2.0 * stat_gamma_inv_p(df / 2.0, 1.0 - p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "TDIST" => {
                let (Some(x), Some(df), Some(tails)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                let tails = tails.floor();
                if x < 0.0 || df < 1.0 || (tails != 1.0 && tails != 2.0) {
                    return Ok(Val::Err("#NUM!".into()));
                }
                // 右尾 = ½·I_{df/(df+x²)}(df/2, 1/2)；双尾翻倍。
                let ib = stat_beta_inc(df / 2.0, 0.5, df / (df + x * x));
                Ok(Val::Num(if tails == 1.0 { 0.5 * ib } else { ib }))
            }
            "FDIST" => {
                let (Some(x), Some(df1), Some(df2)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df1 = df1.floor();
                let df2 = df2.floor();
                if x < 0.0 || df1 < 1.0 || df2 < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_beta_inc(df2 / 2.0, df1 / 2.0, df2 / (df2 + df1 * x))))
            }
            "HYPGEOMDIST" | "HYPGEOM.DIST" => {
                let (Some(k), Some(n), Some(kp), Some(np)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                    num_strict(scalars.get(2)), num_strict(scalars.get(3)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let (k, n, kp, np) = (k.floor(), n.floor(), kp.floor(), np.floor());
                if k < 0.0 || n < 0.0 || kp < 0.0 || np < 0.0 || k > kp || n > np || k > n || kp > np
                    || k + (np - kp) < n || n - k > np - kp {
                    return Ok(Val::Err("#NUM!".into()));
                }
                // C(kp,k)·C(np−kp, n−k)/C(np,n)，走 lgamma 避免阶乘溢出。
                let lg = stat_lgamma(kp + 1.0) - stat_lgamma(k + 1.0) - stat_lgamma(kp - k + 1.0)
                    + stat_lgamma(np - kp + 1.0) - stat_lgamma(n - k + 1.0) - stat_lgamma(np - kp - (n - k) + 1.0)
                    - (stat_lgamma(np + 1.0) - stat_lgamma(n + 1.0) - stat_lgamma(np - n + 1.0));
                Ok(Val::Num(lg.exp()))
            }
            "NEGBINOMDIST" | "NEGBINOM.DIST" => {
                let (Some(k), Some(r), Some(p)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let r = r.floor();
                if k < 0.0 || k.floor() != k || r < 1.0 || p <= 0.0 || p >= 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                // C(k+r−1,k)·p^r·(1−p)^k
                let lg = stat_lgamma(k + r) - stat_lgamma(k + 1.0) - stat_lgamma(r)
                    + r * p.ln() + k * (1.0 - p).ln();
                Ok(Val::Num(lg.exp()))
            }
            "CONFIDENCE" => {
                let (Some(alpha), Some(sd), Some(n)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if alpha <= 0.0 || alpha >= 1.0 || sd < 0.0 || n <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_normsinv(1.0 - alpha / 2.0) * sd / n.sqrt()))
            }

            // v0.408 新版命名分布族：GAMMA.DIST/INV、BETA.DIST/INV、
            // CHISQ.DIST(.RT/.INV/.INV.RT)、T.DIST/.RT（Excel 2010+ 命名）。
            "GAMMA.DIST" => {
                let (Some(x), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if x < 0.0 || a <= 0.0 || b <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let cum = match scalars.get(3) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let v = if cum {
                    stat_gamma_p(a, x / b)
                } else if x == 0.0 {
                    if a > 1.0 { 0.0 } else if (a - 1.0).abs() < 1e-15 { 1.0 / b } else { return Ok(Val::Err("#NUM!".into())); }
                } else {
                    ((a - 1.0) * x.ln() - x / b - a * b.ln() - stat_lgamma(a)).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "GAMMA.INV" => {
                let (Some(p), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if p <= 0.0 || p >= 1.0 || a <= 0.0 || b <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = b * stat_gamma_inv_p(a, p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "BETA.DIST" => {
                let (Some(x), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let cum = match scalars.get(3) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let lo = match scalars.get(4) { Some(v) => num_strict(Some(v)), None => Some(0.0) };
                let hi = match scalars.get(5) { Some(v) => num_strict(Some(v)), None => Some(1.0) };
                let (Some(lo), Some(hi)) = (lo, hi) else { return Ok(Val::Err("#VALUE!".into())); };
                if a <= 0.0 || b <= 0.0 || hi <= lo {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let xn = (x - lo) / (hi - lo);
                if xn < 0.0 || xn > 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = if cum {
                    stat_beta_inc(a, b, xn)
                } else {
                    ((a - 1.0) * xn.ln() + (b - 1.0) * (1.0 - xn).ln()
                        + stat_lgamma(a + b) - stat_lgamma(a) - stat_lgamma(b)).exp() / (hi - lo)
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "BETA.INV" | "BETAINV" => {
                let (Some(p), Some(a), Some(b)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let lo = match scalars.get(3) { Some(v) => num_strict(Some(v)), None => Some(0.0) };
                let hi = match scalars.get(4) { Some(v) => num_strict(Some(v)), None => Some(1.0) };
                let (Some(lo), Some(hi)) = (lo, hi) else { return Ok(Val::Err("#VALUE!".into())); };
                if p <= 0.0 || p >= 1.0 || a <= 0.0 || b <= 0.0 || hi <= lo {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = lo + (hi - lo) * stat_beta_inv_p(a, b, p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "CHISQ.DIST" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if x < 0.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let cum = match scalars.get(2) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let k = df / 2.0;
                let v = if cum {
                    stat_gamma_p(k, x / 2.0)
                } else if x == 0.0 {
                    if df > 2.0 { 0.0 } else if (df - 2.0).abs() < 1e-15 { 0.5 } else { return Ok(Val::Err("#NUM!".into())); }
                } else {
                    (-k * 2.0_f64.ln() - stat_lgamma(k) + (k - 1.0) * x.ln() - x / 2.0).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "CHISQ.DIST.RT" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if x < 0.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_gamma_q(df / 2.0, x / 2.0)))
            }
            "CHISQ.INV" => {
                let (Some(p), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if p <= 0.0 || p >= 1.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = 2.0 * stat_gamma_inv_p(df / 2.0, p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "CHISQ.INV.RT" => {
                let (Some(p), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if p <= 0.0 || p >= 1.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = 2.0 * stat_gamma_inv_p(df / 2.0, 1.0 - p);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "T.DIST" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let cum = match scalars.get(2) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let v = if cum {
                    let ib = stat_beta_inc(df / 2.0, 0.5, df / (df + x * x));
                    if x >= 0.0 { 1.0 - 0.5 * ib } else { 0.5 * ib }
                } else {
                    (stat_lgamma((df + 1.0) / 2.0) - stat_lgamma(df / 2.0)
                        - 0.5 * (df * std::f64::consts::PI).ln()
                        - (df + 1.0) / 2.0 * (1.0 + x * x / df).ln()).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "T.DIST.RT" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let ib = stat_beta_inc(df / 2.0, 0.5, df / (df + x * x));
                Ok(Val::Num(0.5 * ib))
            }

            "F.DIST" | "F.DIST.RT" => {
                let (Some(x), Some(df1), Some(df2)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let (df1, df2) = (df1.floor(), df2.floor());
                if x < 0.0 || df1 < 1.0 || df2 < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if name == "F.DIST" {
                    let cum = match scalars.get(3) {
                        Some(Val::Bool(c)) => *c,
                        Some(v) => match num_strict(Some(v)) {
                            Some(c) => c != 0.0,
                            None => return Ok(Val::Err("#VALUE!".into())),
                        },
                        None => true,
                    };
                    let v = if cum {
                        stat_beta_inc(df2 / 2.0, df1 / 2.0, df2 / (df2 + x * df1))
                    } else if x == 0.0 {
                        if df1 < 2.0 { f64::INFINITY } else if df1 == 2.0 { 1.0 } else { 0.0 }
                    } else {
                        ((df1 / 2.0) * (df1 / df2).ln() + (df1 / 2.0 - 1.0) * x.ln()
                            + stat_lgamma((df1 + df2) / 2.0) - stat_lgamma(df1 / 2.0)
                            - stat_lgamma(df2 / 2.0)
                            - ((df1 + df2) / 2.0) * (1.0 + x * df1 / df2).ln()).exp()
                    };
                    Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
                } else {
                    Ok(Val::Num(stat_beta_inc(df1 / 2.0, df2 / 2.0,
                        x * df1 / (x * df1 + df2))))
                }
            }
            // v0.421：FINV 是 F.INV.RT（右尾）的兼容旧名。
            "FINV" | "F.INV" | "F.INV.RT" => {
                let (Some(p), Some(df1), Some(df2)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let (df1, df2) = (df1.floor(), df2.floor());
                if p <= 0.0 || p >= 1.0 || df1 < 1.0 || df2 < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let rt = u != "F.INV";
                let v = if rt {
                    let z = stat_beta_inv_p(df1 / 2.0, df2 / 2.0, p);
                    (df2 / df1) * z / (1.0 - z)
                } else {
                    let z = stat_beta_inv_p(df2 / 2.0, df1 / 2.0, p);
                    (df2 / df1) * (1.0 / z - 1.0)
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            // v0.421：TINV 是 T.INV.2T（双尾）的兼容旧名。
            // v0.421 修复 T.INV.2T 语义：双尾逆满足 P(|X|>t)=p（微软口径），此前误用 2p 求
            // beta 分位，返回了 P(T>t)=p 的单尾值（微软 T.INV.2T(0.546449,60)=0.606533076）。
            "TINV" | "T.INV" | "T.INV.2T" => {
                let (Some(p), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if p <= 0.0 || p >= 1.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if u != "T.INV" {
                    // 双尾：I_x = P(|X|>t) = p，x = df/(df+t²)。
                    let z = stat_beta_inv_p(df / 2.0, 0.5, p);
                    let v = (df * (1.0 / z - 1.0)).sqrt();
                    return Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) });
                }
                // 单尾 T.INV：CDF(t)=p；p>0.5 取 1-p 转 |t|，p<0.5 返回负值。
                let tail = if p > 0.5 { 1.0 - p } else { p };
                let z = stat_beta_inv_p(df / 2.0, 0.5, 2.0 * tail);
                let v = (df * (1.0 / z - 1.0)).sqrt();
                Ok(if v.is_finite() {
                    Val::Num(if p < 0.5 { -v } else { v })
                } else { Val::Err("#NUM!".into()) })
            }
            "POISSON.DIST" => {
                let (Some(x), Some(mean)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let k = x.floor();
                let cum = match scalars.get(2) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                if x < 0.0 || mean < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let v = if cum {
                    if mean == 0.0 { 1.0 } else { stat_gamma_q(k + 1.0, mean) }
                } else if mean == 0.0 {
                    if k == 0.0 { 1.0 } else { 0.0 }
                } else {
                    (-mean + k * mean.ln() - stat_lgamma(k + 1.0)).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "BINOM.DIST" => {
                let (Some(number_s), Some(trials), Some(probability_s)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let cum = match scalars.get(3) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                let (s, n) = (number_s.floor(), trials.floor());
                if s < 0.0 || n < 0.0 || s > n || probability_s < 0.0 || probability_s > 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let p = probability_s;
                let v = if cum {
                    if s >= n { 1.0 }
                    else if p == 0.0 { 1.0 }
                    else if p == 1.0 { 0.0 }
                    else { stat_beta_inc(n - s, s + 1.0, 1.0 - p) }
                } else if p == 0.0 {
                    if s == 0.0 { 1.0 } else { 0.0 }
                } else if p == 1.0 {
                    if s == n { 1.0 } else { 0.0 }
                } else {
                    (stat_lgamma(n + 1.0) - stat_lgamma(s + 1.0) - stat_lgamma(n - s + 1.0)
                        + s * p.ln() + (n - s) * (1.0 - p).ln()).exp()
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "EXPON.DIST" => {
                let (Some(x), Some(lambda)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let cum = match scalars.get(2) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                if x < 0.0 || lambda <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(if cum { -(-lambda * x).exp_m1() } else { lambda * (-lambda * x).exp() }))
            }
            "NORM.S.DIST" => {
                let Some(z) = num_strict(scalars.first())
                else { return Ok(Val::Err("#VALUE!".into())); };
                let cum = match scalars.get(1) {
                    Some(Val::Bool(c)) => *c,
                    Some(v) => match num_strict(Some(v)) {
                        Some(c) => c != 0.0,
                        None => return Ok(Val::Err("#VALUE!".into())),
                    },
                    None => true,
                };
                Ok(Val::Num(if cum { stat_normal_cdf(z) } else {
                    (-0.5 * z * z).exp() / (2.0 * std::f64::consts::PI).sqrt()
                }))
            }

            "NORM.S.INV" => {
                let Some(p) = num_strict(scalars.first())
                else { return Ok(Val::Err("#VALUE!".into())); };
                if p <= 0.0 || p >= 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_normsinv(p)))
            }
            "T.DIST.2T" => {
                let (Some(x), Some(df)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = df.floor();
                if df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_beta_inc(df / 2.0, 0.5, df / (df + x * x))))
            }
            "POISSON.DIST.RANGE" => {
                let (Some(lo), Some(hi), Some(mean)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let (lo, hi) = (lo.floor(), hi.floor());
                if mean < 0.0 || lo < 0.0 || hi < lo {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if mean == 0.0 {
                    return Ok(Val::Num(if lo == 0.0 { 1.0 } else { 0.0 }));
                }
                let v = stat_gamma_p(lo, mean) - stat_gamma_p(hi + 1.0, mean);
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "BINOM.DIST.RANGE" => {
                let (Some(trials), Some(probability_s), Some(lo), Some(hi)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)),
                    num_strict(scalars.get(2)), num_strict(scalars.get(3)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let (n, lo, hi) = (trials.floor(), lo.floor(), hi.floor());
                if n < 0.0 || probability_s < 0.0 || probability_s > 1.0
                    || lo < 0.0 || hi < lo || hi > n {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let p = probability_s;
                let v = if lo == 0.0 {
                    1.0 - stat_beta_inc(n - hi, hi + 1.0, 1.0 - p)
                } else {
                    stat_beta_inc(n - hi, hi + 1.0, 1.0 - p)
                        - stat_beta_inc(n - lo + 1.0, lo, 1.0 - p)
                };
                Ok(if v.is_finite() { Val::Num(v) } else { Val::Err("#NUM!".into()) })
            }
            "CONFIDENCE.NORM" => {
                let (Some(alpha), Some(sd), Some(n)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if alpha <= 0.0 || alpha >= 1.0 || sd < 0.0 || n <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(stat_normsinv(1.0 - alpha / 2.0) * sd / n.sqrt()))
            }
            "CONFIDENCE.T" => {
                let (Some(alpha), Some(sd), Some(n)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let df = (n - 1.0).floor();
                if alpha <= 0.0 || alpha >= 1.0 || sd < 0.0 || df < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let z = stat_beta_inv_p(df / 2.0, 0.5, alpha);
                let t = (df * (1.0 / z - 1.0)).sqrt();
                Ok(Val::Num(t * sd / n.sqrt()))
            }

            // --- v0.411 方向54：分布别名、二项逆函数、标准化与协方差/预测 ---
            // NORM.DIST/NORM.INV/FORECAST.LINEAR 已并入上面的同义分支。
            // BINOM.INV/CRITBINOM：最小 k 使 P(X<=k)>=alpha；用不完全 beta CDF 二分。
            "BINOM.INV" | "CRITBINOM" => {
                let (Some(trials), Some(probability_s), Some(alpha)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                let n = trials.floor();
                if !n.is_finite() || n < 0.0 || n > u64::MAX as f64
                    || !probability_s.is_finite() || probability_s < 0.0 || probability_s > 1.0
                    || !alpha.is_finite() || alpha < 0.0 || alpha > 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if alpha == 0.0 { return Ok(Val::Num(0.0)); }
                if alpha == 1.0 { return Ok(Val::Num(n)); }
                let p = probability_s;
                let cdf = |k: u64| -> f64 {
                    let k = k as f64;
                    if k >= n { 1.0 }
                    else if p == 0.0 { 1.0 }
                    else if p == 1.0 { 0.0 }
                    else { stat_beta_inc(n - k, k + 1.0, 1.0 - p) }
                };
                let (mut lo, mut hi) = (0_u64, n as u64);
                while lo < hi {
                    let mid = lo + (hi - lo) / 2;
                    if cdf(mid) >= alpha { hi = mid; } else { lo = mid + 1; }
                }
                Ok(Val::Num(lo as f64))
            }
            // STANDARDIZE(x, mean, sd) = (x-mean)/sd。
            "STANDARDIZE" => {
                let (Some(x), Some(mean), Some(sd)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if !x.is_finite() || !mean.is_finite() || !sd.is_finite() || sd <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((x - mean) / sd))
            }
            // FISHER/FISHERINV：Fisher z 变换；定义域 x∈(-1,1)，逆变换用 tanh 防溢出。
            "FISHER" => {
                let Some(x) = num_strict(scalars.first())
                    else { return Ok(Val::Err("#VALUE!".into())); };
                if !x.is_finite() || x <= -1.0 || x >= 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(0.5 * ((1.0 + x) / (1.0 - x)).ln()))
            }
            "FISHERINV" => {
                let Some(y) = num_strict(scalars.first())
                    else { return Ok(Val::Err("#VALUE!".into())); };
                if !y.is_finite() { return Ok(Val::Err("#NUM!".into())); }
                Ok(Val::Num(y.tanh()))
            }
            // COVARIANCE.P/S：成对只取数字格；总体除以 n，样本除以 n-1。
            "COVARIANCE.P" | "COVARIANCE.S" | "COVAR" => {
                let pairs = paired_vals(
                    args.first().ok_or_else(|| CmdError::Eval("COVARIANCE 缺少第 1 区域".into()))?,
                    args.get(1).ok_or_else(|| CmdError::Eval("COVARIANCE 缺少第 2 区域".into()))?,
                );
                let n = pairs.len() as f64;
                if n < 1.0 || (u == "COVARIANCE.S" && n < 2.0) {
                    return Ok(Val::Err("#DIV/0!".into()));
                }
                let mx = pairs.iter().map(|p| p.0).sum::<f64>() / n;
                let my = pairs.iter().map(|p| p.1).sum::<f64>() / n;
                let cross = pairs.iter().map(|(x, y)| (x - mx) * (y - my)).sum::<f64>();
                Ok(Val::Num(cross / if u == "COVARIANCE.P" || u == "COVAR" { n } else { n - 1.0 }))
            }
            // v0.413 财务三期：折旧、贴现与短期国债。
            "DB" => {
                let cost = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let salvage = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let life = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let period = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0).trunc();
                let month = scalars.get(4).map(|v| v.as_num()).unwrap_or(12.0).trunc();
                match db_depreciation(cost, salvage, life, period, month) {
                    Some(v) => Ok(Val::Num(v)), None => Ok(Val::Err("#NUM!".into())),
                }
            }
            "VDB" => {
                let cost = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let salvage = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let life = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let start = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let end = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0);
                let factor = scalars.get(5).map(|v| v.as_num()).unwrap_or(2.0);
                let no_switch = scalars.get(6).map(|v| v.as_num()).unwrap_or(0.0) != 0.0;
                match vdb_depreciation(cost, salvage, life, start, end, factor, no_switch) {
                    Some(v) => Ok(Val::Num(v)), None => Ok(Val::Err("#NUM!".into())),
                }
            }
            "INTRATE" | "DISC" | "RECEIVED" | "PRICEDISC" => {
                let settlement = norm_1904(scalars.first().map(|v| v.as_num()).unwrap_or(0.0), self.d1904).floor();
                let maturity = norm_1904(scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0), self.d1904).floor();
                let amount = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let other = scalars.get(3).map(|v| v.as_num()).unwrap_or(0.0);
                let basis = scalars.get(4).map(|v| v.as_num()).unwrap_or(0.0) as i32;
                let (days, year_days) = match finance_day_count(basis, settlement, maturity) {
                    Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                };
                if u == "PRICEDISC" {
                    let redemption = other;
                    let discount = amount;
                    if discount < 0.0 || redemption <= 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    Ok(Val::Num(redemption * (1.0 - discount * days / year_days / 100.0)))
                } else if u == "INTRATE" {
                    if amount <= 0.0 || other <= 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    Ok(Val::Num((other - amount) / amount * year_days / days))
                } else if u == "DISC" {
                    if amount < 0.0 || other <= 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    Ok(Val::Num(amount / other * year_days / days))
                } else {
                    if amount <= 0.0 || other < 0.0 {
                        return Ok(Val::Err("#NUM!".into()));
                    }
                    let denom = 1.0 - other * days / year_days / 100.0;
                    if denom <= 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    Ok(Val::Num(amount / denom))
                }
            }
            "TBILLYIELD" | "TBILLPRICE" | "TBILLEQ" => {
                let settlement = norm_1904(scalars.first().map(|v| v.as_num()).unwrap_or(0.0), self.d1904).floor();
                let maturity = norm_1904(scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0), self.d1904).floor();
                let rate = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                let days = match serial_to_civil_days(settlement, false).zip(serial_to_civil_days(maturity, false)) {
                    Some((s, m)) if m > s && m - s <= 366 => m - s,
                    _ => return Ok(Val::Err("#NUM!".into())),
                };
                let d = days as f64;
                let long = days > 182;
                let year_days = if long { 365.0 } else { 360.0 };
                let value = if u == "TBILLYIELD" {
                    if rate <= 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    (100.0 / rate - 1.0) * year_days / d
                } else if u == "TBILLPRICE" {
                    if rate < 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    let price = 100.0 * (1.0 - rate * d / year_days);
                    if price < 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    price
                } else {
                    if rate < 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    let denom = year_days - rate * d;
                    if denom <= 0.0 { return Ok(Val::Err("#NUM!".into())); }
                    100.0 * rate * d / denom
                };
                if !value.is_finite() { return Ok(Val::Err("#NUM!".into())); }
                Ok(Val::Num(value))
            }
            "RRI" => {
                let nper = scalars.first().map(|v| v.as_num()).unwrap_or(0.0);
                let pv = scalars.get(1).map(|v| v.as_num()).unwrap_or(0.0);
                let fv = scalars.get(2).map(|v| v.as_num()).unwrap_or(0.0);
                if nper <= 0.0 || pv == 0.0 || fv / pv <= 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num((fv / pv).powf(1.0 / nper) - 1.0))
            }
            "COUPDAYBS" | "COUPDAYS" | "COUPDAYSNC" | "COUPNUM" | "COUPPCD" | "COUPNCD" => {
                let settlement = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let maturity = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let frequency = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                if !(0..=4).contains(&basis) { return Ok(Val::Err("#NUM!".into())); }
                let (pcd, ncd) = match coupon_dates(settlement, maturity, frequency) {
                    Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                };
                let value = if u == "COUPPCD" { pcd } else if u == "COUPNCD" { ncd }
                    else if u == "COUPDAYBS" { settlement - pcd }
                    else if u == "COUPDAYSNC" { ncd - settlement }
                    else if u == "COUPDAYS" { ncd - pcd }
                    else {
                        let (my, mm, md) = match serial_to_ymd(maturity, false) {
                            Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                        };
                        let step = (12.0 / frequency) as i32;
                        let mut date = match serial_to_ymd(ncd, false) {
                            Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                        };
                        let mut count = 0.0;
                        let mut guard = 0u32;
                        loop {
                            let serial = match ymd_to_serial(date.0, date.1, date.2, false) {
                                Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                            };
                            if serial > maturity { break; }
                            count += 1.0;
                            if (date.0, date.1, date.2) == (my, mm, md) { break; }
                            date = match coupon_add_months_anchored(date.0, date.1, step,
                                md, md == days_in_month(my, mm)) {
                                Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                            };
                            guard += 1;
                            if guard > 120000 { return Ok(Val::Err("#NUM!".into())); }
                        }
                        count
                    };
                // COUPPCD/COUPNCD 产出的是 1900 口径序列号（输入已归一），1904 簿出口减回
                let value = if u == "COUPPCD" || u == "COUPNCD" { value - if self.d1904 { 1462.0 } else { 0.0 } } else { value };
                Ok(Val::Num(value))
            }
            "ACCRINT" => {
                let issue = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let first = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let settlement = norm_1904(args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let rate = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let par = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let frequency = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                let calc_method = args.get(7).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                if !(0.0..=1.0).contains(&rate) || par <= 0.0 || first < issue || settlement < issue
                    || ![1.0, 2.0, 4.0, 12.0].contains(&frequency)
                    || !(0..=4).contains(&basis) || !(0..=1).contains(&calc_method)
                { return Ok(Val::Err("#NUM!".into())); }
                let (pcd, ncd) = if settlement < first {
                    (issue, first)
                } else {
                    let (fy, fm, fd) = match serial_to_ymd(first, false) {
                        Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                    };
                    let step = (12.0 / frequency) as i32;
                    let mut date = (fy, fm, fd);
                    let mut prev = first;
                    let mut guard = 0u32;
                    loop {
                        let serial = match ymd_to_serial(date.0, date.1, date.2, false) {
                            Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                        };
                        if serial > settlement { break; }
                        prev = serial;
                        date = match coupon_add_months_anchored(date.0, date.1, step,
                            fd, fd == days_in_month(fy, fm)) {
                            Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                        };
                        guard += 1;
                        if guard > 120000 { return Ok(Val::Err("#NUM!".into())); }
                    }
                    let next = match ymd_to_serial(date.0, date.1, date.2, false) {
                        Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                    };
                    (prev, next)
                };
                let accrued = if settlement == pcd { 0.0 }
                    else {
                        let (a, _) = match finance_day_count(basis, pcd, settlement) {
                            Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                        };
                        // D 是本付息期的天数，不是年分母；30/360 取调整后期数，其余取实际天数。
                        let d = if basis == 0 || basis == 4 {
                            match finance_day_count(basis, pcd, ncd) {
                                Some((v, _)) => v, None => return Ok(Val::Err("#NUM!".into())),
                            }
                        } else { ncd - pcd };
                        if d <= 0.0 { return Ok(Val::Err("#NUM!".into())); }
                        a / d
                    };
                // calc_method=0 时 30/360 基期用 finance_day_count 的 A/D；其余保持实际计息口径。
                let _ = calc_method;
                Ok(Val::Num(par * rate * accrued / frequency))
            }
            "ACCRINTM" => {
                let issue = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let settlement = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let maturity = norm_1904(args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let rate = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let par = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                if !(0.0..=1.0).contains(&rate) || par <= 0.0 || !(0..=4).contains(&basis)
                    || settlement < issue
                { return Ok(Val::Err("#NUM!".into())); }
                let (days, year_days) = match finance_day_count(basis, settlement, maturity) {
                    Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                };
                Ok(Val::Num(par * rate * days / year_days))
            }
            "ISPMT" => {
                let rate = args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let per = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let nper = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let pv = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if rate < 0.0 || nper <= 0.0 || per < 1.0 || per > nper || per.fract() != 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                Ok(Val::Num(-pv * rate * (1.0 - rate * (per - 1.0) / nper)))
            }
            "PDURATION" => {
                let rate = args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let pv = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let fv = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                if rate <= 0.0 || pv <= 0.0 || fv <= 0.0 { return Ok(Val::Err("#NUM!".into())); }
                Ok(Val::Num((fv / pv).ln() / (1.0 + rate).ln()))
            }
            "PRICE" | "YIELD" | "DURATION" | "MDURATION" => {
                let settlement = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let maturity = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let rate = args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let fourth = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let redemption = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let frequency = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                let flows = match regular_bond_flows(settlement, maturity, rate, redemption, frequency, basis) {
                    Some(v) => v,
                    None => return Ok(Val::Err("#NUM!".into())),
                };
                if u == "PRICE" {
                    let price = bond_pv(&flows, fourth, frequency);
                    if !price.is_finite() || fourth <= -frequency { return Ok(Val::Err("#NUM!".into())); }
                    Ok(Val::Num(price))
                } else if u == "YIELD" {
                    match bond_yield(fourth, &flows, frequency) {
                        Some(y) => Ok(Val::Num(y)), None => Ok(Val::Err("#NUM!".into())),
                    }
                } else {
                    let yld = fourth;
                    let duration = match bond_duration(&flows, yld, frequency) {
                        Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                    };
                    Ok(Val::Num(if u == "MDURATION" { duration / (1.0 + yld / frequency) } else { duration }))
                }
            }
            "YIELDMAT" | "YIELDDISC" => {
                let settlement = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let maturity = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let issue = norm_1904(args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let rate = args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let price = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let redemption = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                if issue < 0.0 || issue > settlement || price <= 0.0 || redemption <= 0.0 || rate < 0.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let (days, year_days) = match finance_day_count(basis, settlement, maturity) {
                    Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                };
                let ratio = redemption / price - 1.0;
                let result = if u == "YIELDMAT" { ratio }
                    else { (redemption - price) / redemption };
                Ok(Val::Num(result * year_days / days))
            }
            "ODDFPRICE" | "ODDFYIELD" => {
                let settlement = norm_1904(args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let maturity = norm_1904(args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let issue = norm_1904(args.get(2).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let first_coupon = norm_1904(args.get(3).map(|a| a.scalar().as_num()).unwrap_or(0.0), self.d1904);
                let rate = args.get(4).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let fifth = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let redemption = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let frequency = args.get(7).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let basis = args.get(8).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
                let flows = match odd_bond_flows(settlement, maturity, issue, first_coupon,
                    rate, redemption, frequency, basis) {
                    Some(v) => v, None => return Ok(Val::Err("#NUM!".into())),
                };
                if u == "ODDFPRICE" {
                    let price = bond_pv(&flows, fifth, frequency);
                    if !price.is_finite() || fifth <= -frequency { return Ok(Val::Err("#NUM!".into())); }
                    Ok(Val::Num(price))
                } else {
                    match bond_yield(fifth, &flows, frequency) {
                        Some(y) => Ok(Val::Num(y)), None => Ok(Val::Err("#NUM!".into())),
                    }
                }
            }
            "DOLLARDE" | "DOLLARFR" => {
                let dollar = args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let fraction = args.get(1).map(|a| a.scalar().as_num()).unwrap_or(0.0);
                let denominator = fraction.trunc();
                if !dollar.is_finite() || !fraction.is_finite() || denominator < 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                let value = if u == "DOLLARDE" {
                    let integer = dollar.trunc();
                    let fractional = dollar - integer;
                    integer + fractional / denominator
                } else {
                    let integer = dollar.trunc();
                    let fractional = dollar - integer;
                    integer + fractional * denominator
                };
                Ok(Val::Num(value))
            }
            // --- v0.417 数据库函数、SUBTOTAL/AGGREGATE 与 ISO 周数 ---
            // --- v0.420 数据库族收尾（DPRODUCT/DSTDEV/DSTDEVP/DVAR/DVARP）---
            "DGET" | "DSUM" | "DAVERAGE" | "DCOUNT" | "DCOUNTA" | "DMAX" | "DMIN"
            | "DPRODUCT" | "DSTDEV" | "DSTDEVP" | "DVAR" | "DVARP" => {
                Ok(eval_database_function(&u, &args, self.d1904))
            }
            "SUBTOTAL" => {
                if args.len() < 2 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let raw_code = args[0].scalar().as_num();
                let code = raw_code.trunc();
                if !raw_code.is_finite() || raw_code.fract() != 0.0
                    || (!(1.0..=11.0).contains(&code) && !(101.0..=111.0).contains(&code)) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                // 101..111 的“忽略手动隐藏行”依赖工作簿隐藏元数据；当前求值器没有该信息，按基础代码处理。
                let code = (code as i32) % 100;
                // v0.428：区域内嵌套 SUBTOTAL/AGGREGATE 公式格剔除（Excel 口径，防重复计数）
                let values = self.collect_values_skip_nested(&args[1..]);
                Ok(aggregate_basic(code, &values))
            }
            "AGGREGATE" => {
                if args.len() < 3 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let raw_code = args[0].scalar().as_num();
                let code = raw_code.trunc();
                let raw_options = args[1].scalar().as_num();
                let options = raw_options.trunc();
                if !raw_code.is_finite() || raw_code.fract() != 0.0 || !(1.0..=19.0).contains(&code)
                    || !raw_options.is_finite() || raw_options.fract() != 0.0 || !(0.0..=7.0).contains(&options) {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                let code = code as i32;
                let ignore_errors = matches!(options as i32, 2 | 3 | 6 | 7);
                let extra = if code >= 14 {
                    if args.len() < 4 {
                        return Ok(Val::Err("#VALUE!".into()));
                    }
                    let k = args[3].scalar().as_num();
                    if !k.is_finite() || (k.fract() != 0.0 && !matches!(code, 16 | 17 | 18 | 19)) {
                        return Ok(Val::Err("#VALUE!".into()));
                    }
                    Some(k)
                } else {
                    None
                };
                let refs = if code >= 14 { &args[2..3] } else { &args[2..] };
                // v0.428：options 0~3 忽略嵌套 SUBTOTAL/AGGREGATE（Excel 口径），4~7 不忽略；
                // 隐藏行识别仍依赖工作簿隐藏元数据，当前按普通引用处理。
                let values = if matches!(options as i32, 0 | 1 | 2 | 3) {
                    self.collect_values_skip_nested(refs)
                } else {
                    collect_aggregate_values(refs)
                };
                Ok(aggregate_extended(code, &values, ignore_errors, extra))
            }
            "ISOWEEKNUM" => {
                let serial = args.first().map(|a| a.scalar().as_num()).unwrap_or(0.0);
                match serial_to_ymd(serial, self.d1904) {
                    Some((y, m, d)) => {
                        let day = days_from_civil(y, m, d);
                        let iso_dow = ((day + 3).rem_euclid(7)) as i64 + 1; // 周一=1
                        let thursday = day + 4 - iso_dow;
                        let (ty, _, _) = civil_from_days(thursday);
                        let jan4 = days_from_civil(ty, 1, 4);
                        let thursday_iso_dow = ((jan4 + 3).rem_euclid(7)) as i64 + 1;
                        let week1_thursday = jan4 + 4 - thursday_iso_dow;
                        Ok(Val::Num(((thursday - week1_thursday) / 7 + 1) as f64))
                    }
                    None => Ok(Val::Err("#NUM!".into())),
                }
            }
            // --- v0.418 统计推断、A 系列兼容与 XMATCH ---
            "STDEVA" | "STDEVPA" | "VARA" | "VARPA" => {
                let xs = match collect_a_values(&args) {
                    Ok(v) => v,
                    Err(e) => return Ok(Val::Err(e)),
                };
                let sample = u == "STDEVA" || u == "VARA";
                let result = if sample {
                    if xs.len() < 2 { return Ok(Val::Err("#DIV/0!".into())); }
                    var_sample(&xs)
                } else {
                    if xs.is_empty() { return Ok(Val::Err("#DIV/0!".into())); }
                    var_population(&xs)
                };
                let v = result.map(|v| if u.starts_with("STDEV") { v.sqrt() } else { v });
                Ok(v.map(Val::Num).unwrap_or(Val::Err("#DIV/0!".into())))
            }
            "Z.TEST" | "T.TEST" | "F.TEST" | "CHISQ.TEST"
            | "ZTEST" | "TTEST" | "FTEST" | "CHITEST" => Ok(eval_statistical_test(&u, &args)),
            "XMATCH" => Ok(eval_xmatch(&args)),
            "WEIBULL.INV" => {
                let (Some(p), Some(alpha), Some(beta)) = (
                    num_strict(scalars.first()), num_strict(scalars.get(1)), num_strict(scalars.get(2)),
                ) else { return Ok(Val::Err("#VALUE!".into())); };
                if !(0.0..=1.0).contains(&p) || alpha <= 0.0 || beta <= 0.0 || p == 1.0 {
                    return Ok(Val::Err("#NUM!".into()));
                }
                if p == 0.0 { return Ok(Val::Num(0.0)); }
                Ok(Val::Num(beta * (-(1.0 - p).ln()).powf(1.0 / alpha)))
            }
            // --- v0.419 现代标量：π 三角、含重复组合/排列、总体矩、回归标准误与 URL 编码 ---
            "PERCENTOF" | "SINPI" | "COSPI" | "TANPI" | "COMBINA" | "PERMUTATIONA"
            | "STEYX" | "SKEW.P" | "KURT.P" | "ENCODEURL" => Ok(eval_modern_scalar(&u, &args)),
            // --- v0.421 兼容收尾：逻辑常量、到期日债券、法式折旧与单位换算 ---
            "TRUE" | "FALSE" => {
                if !args.is_empty() { return Ok(Val::Err("#VALUE!".into())); }
                Ok(Val::Bool(u == "TRUE"))
            }
            // --- v0.422 末期付息日不固定债券：ODDLPRICE/ODDLYIELD ---
            "ODDLPRICE" | "ODDLYIELD" => Ok(eval_finance_phase20(&u, &args)),
            "PRICEMAT" | "AMORLINC" | "AMORDEGRC" | "CONVERT" => Ok(eval_compat_phase19(&u, &args)),
            // --- v0.423 文本本地化与正则：全半角、泰文泰铢、注音、欧元固定汇率与 REGEX 族 ---
            "ASC" | "JIS" | "DBCS" | "BAHTTEXT" | "PHONETIC" | "EUROCONVERT"
            | "REGEXTEST" | "REGEXEXTRACT" | "REGEXREPLACE" => Ok(eval_text_locale_phase21(&u, &args)),
            // --- v0.424 信息/矩阵/Web 与 Cube 族：INFO、HYPERLINK、MDETERM、FILTERXML（XPath 子集）、
            // WEBSERVICE（无网络 #VALUE! 桩）与 7 枚 Cube（无 OLAP 连接 #N/A）---
            "INFO" | "HYPERLINK" | "MDETERM" | "FILTERXML" | "WEBSERVICE"
            | "CUBEKPIMEMBER" | "CUBEMEMBER" | "CUBEMEMBERPROPERTY" | "CUBERANKEDMEMBER"
            | "CUBESET" | "CUBESETCOUNT" | "CUBEVALUE" => {
                let sheets = self.book.map(|b| b.sheets.len()).unwrap_or(1);
                Ok(eval_info_matrix_web_phase22(&u, &args, sheets))
            }
            // --- v0.425 时间序列预测：FORECAST.ETS 族（AAA 状态空间拟合 + 季节自相关检测 + 预测区间）---
            "FORECAST.ETS" | "FORECAST.ETS.CONFINT" | "FORECAST.ETS.SEASONALITY" | "FORECAST.ETS.STAT" => {
                Ok(eval_forecast_ets(&u, &args, self.d1904))
            }
            // --- v0.426 引用族与随机数：INDIRECT/OFFSET（动态构造引用）、AREAS、CELL、RAND/RANDBETWEEN ---
            "INDIRECT" | "OFFSET" => {
                // 标量上下文（=INDIRECT("A1")+1）取引用左上角的值；整枚实参引用在 args() 收成 Arg::Range。
                let a = self.eval_ref_call(&u, &args)?;
                Ok(match a {
                    Arg::Range(r) => r.vals.into_iter().next().unwrap_or(Val::Num(0.0)),
                    Arg::Scalar(v) => v,
                })
            }
            "AREAS" => {
                if args.len() != 1 {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                match &args[0] {
                    Arg::Range(_) => Ok(Val::Num(1.0)),
                    Arg::Scalar(Val::Err(e)) => Ok(Val::Err(e.clone())),
                    Arg::Scalar(_) => Ok(Val::Err("#VALUE!".into())),
                }
            }
            "RAND" => {
                if !args.is_empty() {
                    return Ok(Val::Err("#VALUE!".into()));
                }
                Ok(Val::Num(rand_unit()))
            }
            "RANDBETWEEN" => Ok(eval_randbetween(&args)),
            "CELL" => self.eval_cell(&args),
            // v0.420 统计兼容旧名 BETAINV/CHITEST/FTEST/TTEST/ZTEST 分别由上方 BETA.INV 与统计检验分支复用。
            // v0.421 兼容旧名 TINV/FINV/GAMMALN.PRECISE 与 CONCATENATE 分别由上方 T.INV.2T/F.INV.RT/GAMMALN/CONCAT 分支复用。
            _ => Err(CmdError::Eval(format!("不支持的函数 {name}"))),
        }
    }
}

/// v0.418：统计检验数组只取数字格；真实空白、文本和逻辑值忽略，错误向上传播。
fn stat_numbers_arg(arg: &Arg) -> Result<Vec<f64>, String> {
    let mut out = Vec::new();
    for (i, v) in arg.vals().iter().enumerate() {
        if let Arg::Range(r) = arg {
            if r.blanks.get(i).copied().unwrap_or(false) { continue; }
        }
        match v {
            Val::Num(n) if n.is_finite() => out.push(*n),
            Val::Num(_) => return Err("#NUM!".into()),
            Val::Err(e) => return Err(e.clone()),
            _ => {}
        }
    }
    Ok(out)
}

fn stat_t_two_tailed(t: f64, df: f64) -> f64 {
    stat_beta_inc(df / 2.0, 0.5, df / (df + t * t))
}

fn stat_t_right_tail(t: f64, df: f64) -> f64 {
    if t >= 0.0 {
        0.5 * stat_beta_inc(df / 2.0, 0.5, df / (df + t * t))
    } else {
        1.0 - 0.5 * stat_beta_inc(df / 2.0, 0.5, df / (df + t * t))
    }
}

/// Z.TEST / T.TEST / F.TEST / CHISQ.TEST。全部按 Excel 的单尾/双尾口径返回概率。
fn eval_statistical_test(name: &str, args: &[Arg]) -> Val {
    if args.len() < 2 { return Val::Err("#VALUE!".into()); }
    // v0.420：Excel 兼容旧名与新名同参同义。
    let name = match name {
        "ZTEST" => "Z.TEST",
        "TTEST" => "T.TEST",
        "FTEST" => "F.TEST",
        "CHITEST" => "CHISQ.TEST",
        _ => name,
    };
    let error = |e: String| Val::Err(e);
    match name {
        "Z.TEST" => {
            // Excel 语法为 Z.TEST(array, x, [sigma])；空数组 #N/A，省略 sigma 时至少需两点。
            let xs = match stat_numbers_arg(&args[0]) {
                Ok(v) => v,
                Err(e) => return error(e),
            };
            if xs.is_empty() { return Val::Err("#N/A".into()); }
            let x = match num_strict(Some(&args[1].scalar())) {
                Some(v) => v,
                None => return Val::Err("#VALUE!".into()),
            };
            let sigma = if args.len() >= 3 {
                match num_strict(Some(&args[2].scalar())) {
                    Some(v) => v,
                    None => return Val::Err("#VALUE!".into()),
                }
            } else {
                if xs.len() < 2 { return Val::Err("#DIV/0!".into()); }
                match var_sample(&xs) {
                    Some(v) if v > 0.0 => v.sqrt(),
                    _ => return Val::Err("#DIV/0!".into()),
                }
            };
            if sigma <= 0.0 { return Val::Err("#NUM!".into()); }
            let mean = xs.iter().sum::<f64>() / xs.len() as f64;
            let se = sigma / (xs.len() as f64).sqrt();
            Val::Num(1.0 - stat_normal_cdf((mean - x) / se))
        }
        "T.TEST" => {
            if args.len() < 4 { return Val::Err("#VALUE!".into()); }
            let (Some(raw_tails), Some(raw_type)) = (num_strict(Some(&args[2].scalar())), num_strict(Some(&args[3].scalar())))
            else { return Val::Err("#VALUE!".into()); };
            if !raw_tails.is_finite() || !raw_type.is_finite() { return Val::Err("#VALUE!".into()); }
            let tails = raw_tails.trunc();
            let kind = raw_type.trunc();
            if tails != 1.0 && tails != 2.0 { return Val::Err("#NUM!".into()); }
            if !(1.0..=3.0).contains(&kind) { return Val::Err("#NUM!".into()); }
            let a = match stat_numbers_arg(&args[0]) { Ok(v) => v, Err(e) => return error(e) };
            let b = match stat_numbers_arg(&args[1]) { Ok(v) => v, Err(e) => return error(e) };
            let (df, t) = if kind == 1.0 {
                // 成对检验按原始位置配对，只有两个位置都是数字时才形成一对。
                if args[0].vals().len() != args[1].vals().len() { return Val::Err("#N/A".into()); }
                let mut pairs = Vec::new();
                for (i, (x, y)) in args[0].vals().iter().zip(args[1].vals().iter()).enumerate() {
                    if let (Arg::Range(ra), Arg::Range(rb)) = (&args[0], &args[1]) {
                        if ra.blanks.get(i).copied().unwrap_or(false) || rb.blanks.get(i).copied().unwrap_or(false) { continue; }
                    }
                    if let (Val::Num(x), Val::Num(y)) = (x, y) { pairs.push((*x, *y)); }
                }
                if pairs.len() < 2 { return Val::Err("#DIV/0!".into()); }
                let diffs: Vec<f64> = pairs.iter().map(|(x, y)| x - y).collect();
                let n = diffs.len() as f64;
                let mean = diffs.iter().sum::<f64>() / n;
                let sd2 = sum_sq_dev(&diffs).unwrap_or(0.0) / (n - 1.0);
                if sd2 == 0.0 { return Val::Err("#DIV/0!".into()); }
                (n - 1.0, mean / (sd2 / n).sqrt())
            } else {
                if a.len() < 2 || b.len() < 2 { return Val::Err("#DIV/0!".into()); }
                let n1 = a.len() as f64;
                let n2 = b.len() as f64;
                let m1 = a.iter().sum::<f64>() / n1;
                let m2 = b.iter().sum::<f64>() / n2;
                let v1 = sum_sq_dev(&a).unwrap_or(0.0) / (n1 - 1.0);
                let v2 = sum_sq_dev(&b).unwrap_or(0.0) / (n2 - 1.0);
                let (se2, df) = if kind == 2.0 {
                    let pooled = ((n1 - 1.0) * v1 + (n2 - 1.0) * v2) / (n1 + n2 - 2.0);
                    (pooled * (1.0 / n1 + 1.0 / n2), n1 + n2 - 2.0)
                } else {
                    (v1 / n1 + v2 / n2, (v1 / n1 + v2 / n2).powi(2) / ((v1 / n1).powi(2) / (n1 - 1.0) + (v2 / n2).powi(2) / (n2 - 1.0)))
                };
                if se2 == 0.0 { return Val::Err("#DIV/0!".into()); }
                (df, (m1 - m2) / se2.sqrt())
            };
            // Excel T.TEST 以非负统计量计算“更高 t 值的概率”，单尾同样取 |t|。
            let p = stat_t_right_tail(t.abs(), df);
            Val::Num(if tails == 2.0 { stat_t_two_tailed(t, df) } else { p }.min(1.0))
        }
        "F.TEST" => {
            // Excel F.TEST 只有 array1/array2 两参，始终返回双尾概率。
            if args.len() != 2 { return Val::Err("#VALUE!".into()); }
            let a = match stat_numbers_arg(&args[0]) { Ok(v) => v, Err(e) => return error(e) };
            let b = match stat_numbers_arg(&args[1]) { Ok(v) => v, Err(e) => return error(e) };
            if a.len() < 2 || b.len() < 2 { return Val::Err("#DIV/0!".into()); }
            let v1 = match var_sample(&a) { Some(v) => v, None => return Val::Err("#DIV/0!".into()) };
            let v2 = match var_sample(&b) { Some(v) => v, None => return Val::Err("#DIV/0!".into()) };
            if v1 == 0.0 || v2 == 0.0 { return Val::Err("#DIV/0!".into()); }
            let f = v1 / v2;
            let df1 = (a.len() - 1) as f64;
            let df2 = (b.len() - 1) as f64;
            let right = stat_beta_inc(df1 / 2.0, df2 / 2.0, f * df1 / (f * df1 + df2));
            Val::Num(2.0 * right.min(1.0 - right))
        }
        "CHISQ.TEST" => {
            let (Arg::Range(actual), Arg::Range(expected)) = (&args[0], &args[1]) else { return Val::Err("#VALUE!".into()); };
            if actual.rows != expected.rows || actual.cols != expected.cols { return Val::Err("#N/A".into()); }
            if actual.rows * actual.cols <= 1 { return Val::Err("#N/A".into()); }
            let mut observed = Vec::new();
            let mut wanted = Vec::new();
            for i in 0..actual.vals.len() {
                if actual.blanks.get(i).copied().unwrap_or(false) || expected.blanks.get(i).copied().unwrap_or(false) { continue; }
                match (&actual.vals[i], &expected.vals[i]) {
                    (Val::Err(e), _) | (_, Val::Err(e)) => return Val::Err(e.clone()),
                    (Val::Num(a), Val::Num(e)) if a.is_finite() && e.is_finite() => { observed.push(*a); wanted.push(*e); }
                    (Val::Num(_), Val::Num(_)) => return Val::Err("#NUM!".into()),
                    _ => {}
                }
            }
            if observed.len() != wanted.len() || observed.is_empty() { return Val::Err("#N/A".into()); }
            let mut chi = 0.0;
            for (a, e) in observed.iter().zip(wanted.iter()) {
                if *e == 0.0 { return Val::Err("#DIV/0!".into()); }
                chi += (a - e).powi(2) / e;
            }
            let df = if actual.rows == 1 {
                (actual.cols - 1) as f64
            } else if actual.cols == 1 {
                (actual.rows - 1) as f64
            } else {
                ((actual.rows - 1) * (actual.cols - 1)) as f64
            };
            Val::Num(stat_gamma_q(df / 2.0, chi / 2.0))
        }
        _ => Val::Err("#VALUE!".into()),
    }
}

/// v0.430：XLOOKUP/XMATCH 共用的「空白格哨兵」——None 表示引用到真实空白格，
/// Some(v) 表示普通求值结果。Excel 的 XLOOKUP/XMATCH 引用空白格时按空白处理：
/// 空白查找值只匹配空白格，绝不与数值 0 混淆（GridCraft xneedle #4044）。
fn xl_blank_at(r: &RangeVal, p: usize) -> Option<&Val> {
    if r.blanks.get(p).copied().unwrap_or(false) {
        None
    } else {
        r.vals.get(p)
    }
}

/// 二分排序：空白总排最后，其余按 Excel 类型序（数字 < 文本 < 逻辑 < 错误），
/// 降序时非空白反序（GridCraft binary_order）。
fn xl_cmp(a: Option<&Val>, b: Option<&Val>, desc: bool) -> std::cmp::Ordering {
    match (a, b) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (Some(_), None) => std::cmp::Ordering::Less,
        (Some(x), Some(y)) => {
            let o = val_cmp(x, y);
            if desc { o.reverse() } else { o }
        }
    }
}

fn xl_eq(a: Option<&Val>, b: Option<&Val>, wild: bool) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => lookup_equal_exact(x, y, wild),
        _ => false,
    }
}

fn xl_same_type(a: Option<&Val>, b: Option<&Val>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => lookup_same_type(x, y),
        _ => false,
    }
}

/// 二分：首个 >= x（升序）/ <= x（降序）的位置。
fn xl_bsearch_first(x: Option<&Val>, hay: &[Option<&Val>], desc: bool) -> Option<usize> {
    let p = hay.partition_point(|v| xl_cmp(*v, x, desc) == std::cmp::Ordering::Less);
    (p < hay.len()).then_some(p)
}

/// 二分：最后 <= x（升序）/ >= x（降序）的位置。
fn xl_bsearch_upto(x: Option<&Val>, hay: &[Option<&Val>], desc: bool) -> Option<usize> {
    hay.partition_point(|v| xl_cmp(*v, x, desc) != std::cmp::Ordering::Greater)
        .checked_sub(1)
}

/// 二分精确：只接受排序位置相等；无序数组下与 Excel 同为二分结果（不保证找到）。
fn xl_bsearch_exact(x: Option<&Val>, hay: &[Option<&Val>], desc: bool) -> Option<usize> {
    let p = xl_bsearch_first(x, hay, desc)?;
    (xl_cmp(hay[p], x, desc) == std::cmp::Ordering::Equal).then_some(p)
}

/// XLOOKUP / XMATCH 共用搜索核心（0 基位置）：
/// ① search_mode ±2 走 Excel 二分（要求数据按对应方向排序；空白总排最后，
///    match_mode=2 通配符与空白查找值在二分下退化为精确）；
/// ② search_mode ±1 走线性：精确（含通配符）优先，近似只与同类型格比较，
///    -1 取最大的 < x，1 取最小的 > x，并列沿搜索方向先到。
fn xsearch(x: Option<&Val>, hay: &[Option<&Val>], match_mode: i64, search_mode: i64) -> Option<usize> {
    if search_mode.abs() == 2 {
        let desc = search_mode == -2;
        if x.is_none() || match_mode == 2 || match_mode == 0 {
            return xl_bsearch_exact(x, hay, desc);
        }
        return match match_mode {
            // next smaller：升序取最后 <= x，降序取首个 <= x
            -1 => {
                if desc { xl_bsearch_first(x, hay, true) } else { xl_bsearch_upto(x, hay, false) }
            }
            // next larger：升序取首个 >= x，降序取最后 >= x
            _ => {
                if desc { xl_bsearch_upto(x, hay, true) } else { xl_bsearch_first(x, hay, false) }
            }
        };
    }
    let reverse = search_mode == -1;
    let wild = match_mode == 2
        && matches!(x, Some(Val::Str(s)) if s.contains('*') || s.contains('?') || s.contains('~'));
    let exact = if reverse {
        hay.iter().rposition(|v| xl_eq(x, *v, wild))
    } else {
        hay.iter().position(|v| xl_eq(x, *v, wild))
    };
    if exact.is_some() || match_mode == 0 || match_mode == 2 {
        return exact;
    }
    let mut best: Option<usize> = None;
    let iter: Box<dyn Iterator<Item = usize>> = if reverse {
        Box::new((0..hay.len()).rev())
    } else {
        Box::new(0..hay.len())
    };
    for i in iter {
        let v = hay[i];
        if !xl_same_type(x, v) {
            continue;
        }
        let (Some(n), Some(cand)) = (x, v) else { continue };
        let o = val_cmp(cand, n);
        let candidate = if match_mode == -1 {
            o == std::cmp::Ordering::Less
        } else {
            o == std::cmp::Ordering::Greater
        };
        if !candidate {
            continue;
        }
        let better = match best.and_then(|b| hay[b]) {
            None => true,
            Some(bv) => {
                let c2 = val_cmp(cand, bv);
                if match_mode == -1 {
                    c2 == std::cmp::Ordering::Greater
                } else {
                    c2 == std::cmp::Ordering::Less
                }
            }
        };
        if better {
            best = Some(i);
        }
    }
    best
}

/// XMATCH(lookup,array,[match_mode],[search_mode])：返回 1 基位置，二维区域按行优先展平。
fn eval_xmatch(args: &[Arg]) -> Val {
    if args.len() < 2 { return Val::Err("#VALUE!".into()); }
    let lookup = args[0].scalar();
    if let Val::Err(e) = &lookup { return Val::Err(e.clone()); }
    let needle: Option<Val> = if matches!(args.first(), Some(Arg::Range(r)) if r.blanks.first().copied().unwrap_or(false)) {
        None
    } else {
        Some(lookup)
    };
    let array = match arg_range(&args[1], "XMATCH") { Ok(v) => v, Err(_) => return Val::Err("#VALUE!".into()) };
    let integer_arg = |idx: usize, default: f64| -> Result<i64, Val> {
        match args.get(idx) {
            None => Ok(default as i64),
            Some(a) => match num_strict(Some(&a.scalar())) {
                Some(v) if v.is_finite() => Ok(v.trunc() as i64),
                Some(_) => Err(Val::Err("#NUM!".into())),
                None => Err(Val::Err("#VALUE!".into())),
            },
        }
    };
    let mode = match integer_arg(2, 0.0) { Ok(v) => v, Err(e) => return e };
    let search = match integer_arg(3, 1.0) { Ok(v) => v, Err(e) => return e };
    if !(-1..=2).contains(&mode) || ![-2, -1, 1, 2].contains(&search) { return Val::Err("#VALUE!".into()); }
    let hay: Vec<Option<&Val>> = (0..array.vals.len()).map(|p| xl_blank_at(&array, p)).collect();
    match xsearch(needle.as_ref(), &hay, mode, search) {
        Some(p) => Val::Num((p + 1) as f64),
        None => Val::Err("#N/A".into()),
    }
}

/// v0.419：现代统计函数的参数口径。直接标量计数字文本与逻辑值；区域只计数字，
/// 文本/逻辑/真实空白忽略；错误沿原错误码传播。
fn modern_stat_values(args: &[Arg]) -> Result<Vec<f64>, Val> {
    let mut out = Vec::new();
    for arg in args {
        match arg {
            Arg::Scalar(Val::Err(e)) => return Err(Val::Err(e.clone())),
            Arg::Scalar(Val::Str(s)) => match s.parse::<f64>() {
                Ok(v) if v.is_finite() => out.push(v),
                Ok(_) => return Err(Val::Err("#NUM!".into())),
                Err(_) => return Err(Val::Err("#VALUE!".into())),
            },
            Arg::Scalar(v) => out.push(v.as_num()),
            Arg::Range(r) => {
                for (i, v) in r.vals.iter().enumerate() {
                    if r.blanks.get(i).copied().unwrap_or(false) { continue; }
                    match v {
                        Val::Err(e) => return Err(Val::Err(e.clone())),
                        Val::Num(n) if n.is_finite() => out.push(*n),
                        Val::Num(_) => return Err(Val::Err("#NUM!".into())),
                        Val::Str(_) | Val::Bool(_) => {}
                    }
                }
            }
        }
    }
    Ok(out)
}

/// STEYX 的成对取数：保持原位置配对，双方都有效才计入；区域维度不同或展平长度不同 #N/A。
fn modern_stat_pairs(a: &Arg, b: &Arg) -> Result<Vec<(f64, f64)>, Val> {
    if let (Arg::Range(ra), Arg::Range(rb)) = (a, b) {
        if ra.rows != rb.rows || ra.cols != rb.cols { return Err(Val::Err("#N/A".into())); }
    }
    let va = a.vals();
    let vb = b.vals();
    if va.len() != vb.len() { return Err(Val::Err("#N/A".into())); }
    let value = |arg: &Arg, i: usize, v: &Val| -> Result<Option<f64>, Val> {
        if let Arg::Range(r) = arg {
            if r.blanks.get(i).copied().unwrap_or(false) { return Ok(None); }
        }
        match v {
            Val::Err(e) => Err(Val::Err(e.clone())),
            Val::Num(n) if n.is_finite() => Ok(Some(*n)),
            Val::Num(_) => Err(Val::Err("#NUM!".into())),
            Val::Str(s) if matches!(arg, Arg::Scalar(_)) => match s.parse::<f64>() {
                Ok(n) if n.is_finite() => Ok(Some(n)),
                Ok(_) => Err(Val::Err("#NUM!".into())),
                Err(_) => Err(Val::Err("#VALUE!".into())),
            },
            Val::Str(_) => Ok(None),
            Val::Bool(_) if matches!(arg, Arg::Scalar(_)) => Ok(Some(v.as_num())),
            Val::Bool(_) => Ok(None),
        }
    };
    let mut out = Vec::new();
    for i in 0..va.len() {
        if let (Some(x), Some(y)) = (value(a, i, &va[i])?, value(b, i, &vb[i])?) { out.push((x, y)); }
    }
    Ok(out)
}

fn modern_scalar_number(arg: &Arg) -> Result<f64, Val> {
    match &arg.scalar() {
        Val::Err(e) => Err(Val::Err(e.clone())),
        Val::Str(s) => match s.parse::<f64>() {
            Ok(v) if v.is_finite() => Ok(v),
            Ok(_) => Err(Val::Err("#NUM!".into())),
            Err(_) => Err(Val::Err("#VALUE!".into())),
        },
        v => num_strict(Some(v)).ok_or_else(|| Val::Err("#VALUE!".into())),
    }
}

/// SINPI/COSPI/TANPI：先按 π 的周期化简，整数与半整数走精确分支，避免 sin(π) 的浮点残差。
fn modern_pi_trig(name: &str, x: f64) -> Val {
    let n = x.floor();
    let f = x - n;
    if name == "TANPI" {
        if f == 0.5 { return Val::Err("#NUM!".into()); }
        return Val::Num(match f {
            0.0 => 0.0,
            0.25 => 1.0,
            0.75 => -1.0,
            _ => (std::f64::consts::PI * f).tan(),
        });
    }
    // sin/cos 的周期是 2：整数部分为奇数时变号；TANPI 周期为 1，不需要此符号。
    let sign = if n.rem_euclid(2.0) == 0.0 { 1.0 } else { -1.0 };
    if name == "SINPI" {
        return Val::Num(match f {
            0.0 => 0.0,
            0.5 => sign,
            _ => sign * (std::f64::consts::PI * f).sin(),
        });
    }
    Val::Num(match f {
        0.0 => sign,
        0.5 => 0.0,
        _ => sign * (std::f64::consts::PI * f).cos(),
    })
}

fn encode_url(text: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(text.len());
    for &b in text.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

/// v0.419：十枚无需动态数组、网络或外部数据的现代标量函数。
fn eval_modern_scalar(name: &str, args: &[Arg]) -> Val {
    match name {
        "SINPI" | "COSPI" | "TANPI" | "ENCODEURL" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            if name == "ENCODEURL" {
                return match &args[0].scalar() {
                    Val::Err(e) => Val::Err(e.clone()),
                    v => Val::Str(encode_url(&v.text())),
                };
            }
            match modern_scalar_number(&args[0]) {
                Ok(x) => modern_pi_trig(name, x),
                Err(e) => e,
            }
        }
        "COMBINA" | "PERMUTATIONA" => {
            if args.len() != 2 { return Val::Err("#VALUE!".into()); }
            let n = match modern_scalar_number(&args[0]) { Ok(v) => v.trunc(), Err(e) => return e };
            let k = match modern_scalar_number(&args[1]) { Ok(v) => v.trunc(), Err(e) => return e };
            if n < 0.0 || k < 0.0 || k > n { return Val::Err("#NUM!".into()); }
            if name == "PERMUTATIONA" {
                let result = n.powf(k);
                return if result.is_finite() { Val::Num(result) } else { Val::Err("#NUM!".into()) };
            }
            if k == 0.0 { return Val::Num(1.0); }
            let result = if k <= 10_000.0 {
                let mut c = 1.0f64;
                for i in 1..=(k as i64) {
                    c *= (n + i as f64 - 1.0) / i as f64;
                    if !c.is_finite() { return Val::Err("#NUM!".into()); }
                }
                c
            } else {
                (stat_lgamma(n + k) - stat_lgamma(n) - stat_lgamma(k + 1.0)).exp()
            };
            if result.is_finite() { Val::Num(result) } else { Val::Err("#NUM!".into()) }
        }
        "PERCENTOF" => {
            if args.len() != 2 { return Val::Err("#VALUE!".into()); }
            let subset = match modern_stat_values(&args[..1]) { Ok(v) => v, Err(e) => return e };
            let all = match modern_stat_values(&args[1..]) { Ok(v) => v, Err(e) => return e };
            let total = all.iter().sum::<f64>();
            if total == 0.0 { return Val::Err("#DIV/0!".into()); }
            Val::Num(subset.iter().sum::<f64>() / total)
        }
        "STEYX" => {
            if args.len() != 2 { return Val::Err("#VALUE!".into()); }
            let pairs = match modern_stat_pairs(&args[0], &args[1]) { Ok(v) => v, Err(e) => return e };
            let n = pairs.len() as f64;
            if n < 3.0 { return Val::Err("#DIV/0!".into()); }
            let mx = pairs.iter().map(|p| p.1).sum::<f64>() / n;
            let my = pairs.iter().map(|p| p.0).sum::<f64>() / n;
            let sxx = pairs.iter().map(|p| (p.1 - mx).powi(2)).sum::<f64>();
            let sxy = pairs.iter().map(|p| (p.1 - mx) * (p.0 - my)).sum::<f64>();
            let syy = pairs.iter().map(|p| (p.0 - my).powi(2)).sum::<f64>();
            if sxx == 0.0 || syy == 0.0 { return Val::Err("#DIV/0!".into()); }
            let r2 = sxy * sxy / (sxx * syy);
            Val::Num(((1.0 - r2) * syy / (n - 2.0)).max(0.0).sqrt())
        }
        "SKEW.P" | "KURT.P" => {
            let xs = match modern_stat_values(args) { Ok(v) => v, Err(e) => return e };
            let min = if name == "SKEW.P" { 3 } else { 4 };
            if xs.len() < min { return Val::Err("#DIV/0!".into()); }
            let n = xs.len() as f64;
            let mean = xs.iter().sum::<f64>() / n;
            let m2 = xs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n;
            if m2 == 0.0 || !m2.is_finite() { return Val::Err("#DIV/0!".into()); }
            if name == "SKEW.P" {
                let m3 = xs.iter().map(|x| (x - mean).powi(3)).sum::<f64>() / n;
                Val::Num(m3 / m2.powf(1.5))
            } else {
                let m4 = xs.iter().map(|x| (x - mean).powi(4)).sum::<f64>() / n;
                Val::Num(m4 / (m2 * m2) - 3.0)
            }
        }
        _ => Val::Err("#VALUE!".into()),
    }
}

// ---------------------------------------------------------------------------------------------
// v0.421：PRICEMAT（到期日债券价格）、AMORLINC/AMORDEGRC（法式折旧）与 CONVERT（单位换算）

/// v0.421 到期日债券/折旧/换算入口。
fn eval_compat_phase19(name: &str, args: &[Arg]) -> Val {
    let num_at = |i: usize| args.get(i).map(|a| a.scalar().as_num()).unwrap_or(0.0);
    match name {
        "CONVERT" => eval_convert(args),
        "PRICEMAT" => {
            let (settlement, maturity, issue, rate, yld) =
                (num_at(0), num_at(1), num_at(2), num_at(3), num_at(4));
            let basis = args.get(5).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
            if issue < 0.0 || issue >= settlement || settlement >= maturity
                || rate < 0.0 || yld < 0.0 {
                return Val::Err("#NUM!".into());
            }
            // 应计段 issue→settlement、贴现段 settlement→maturity、全期段 issue→maturity
            // 各按 finance_day_count 的 (天数, 年分母) 独立取比例。
            let (ai_days, ai_year) = match finance_day_count(basis, issue, settlement) {
                Some(v) => v, None => return Val::Err("#NUM!".into()),
            };
            let (dsm_days, dsm_year) = match finance_day_count(basis, settlement, maturity) {
                Some(v) => v, None => return Val::Err("#NUM!".into()),
            };
            let (dim_days, dim_year) = match finance_day_count(basis, issue, maturity) {
                Some(v) => v, None => return Val::Err("#NUM!".into()),
            };
            let (ai, dsm, dim) = (ai_days / ai_year, dsm_days / dsm_year, dim_days / dim_year);
            // 微软公式：到期现金流贴现到结算日，再扣除归卖方的应计利息。
            let price = (100.0 + dim * rate * 100.0) / (1.0 + dsm * yld) - ai * rate * 100.0;
            if price.is_finite() { Val::Num(price) } else { Val::Err("#NUM!".into()) }
        }
        "AMORLINC" => {
            let (cost, purchased, first, salvage) = (num_at(0), num_at(1), num_at(2), num_at(3));
            let period = num_at(4).trunc();
            let rate = num_at(5);
            let basis = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
            if cost < 0.0 || salvage < 0.0 || salvage > cost || period < 0.0
                || rate <= 0.0 || purchased > first {
                return Val::Err("#NUM!".into());
            }
            let yf = match finance_year_frac(basis, purchased, first) {
                Some(v) => v, None => return Val::Err("#NUM!".into()),
            };
            let full = cost * rate;
            let limit = cost - salvage;
            // 首期（period=0）按购入日→首期末比例折算，封顶可折旧总额。
            if period == 0.0 {
                return Val::Num((full * yf).min(limit));
            }
            // 中间期全额直线折旧，末期补齐到 cost-salvage 为止。
            let remaining = limit - full * yf - (period - 1.0) * full;
            Val::Num(full.min(remaining.max(0.0)))
        }
        "AMORDEGRC" => {
            let (cost, purchased, first, salvage) = (num_at(0), num_at(1), num_at(2), num_at(3));
            let period = num_at(4).trunc();
            let rate = num_at(5);
            let basis = args.get(6).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
            if cost < 0.0 || salvage < 0.0 || salvage > cost || period < 0.0
                || rate <= 0.0 || purchased > first {
                return Val::Err("#NUM!".into());
            }
            // 微软系数表：寿命（1/rate）3~4 年 1.5、5~6 年 2、>6 年 2.5；0~3 与 4~5 年 #NUM!。
            let life = 1.0 / rate;
            let coef = if (3.0..=4.0).contains(&life) {
                1.5
            } else if (5.0..=6.0).contains(&life) {
                2.0
            } else if life > 6.0 {
                2.5
            } else {
                return Val::Err("#NUM!".into());
            };
            let r = rate * coef;
            let yf = match finance_year_frac(basis, purchased, first) {
                Some(v) => v, None => return Val::Err("#NUM!".into()),
            };
            // 首期按比例折算，返回值四舍五入且不超过可折旧总额。
            let dep0 = (yf * r * cost).round().min(cost - salvage);
            if period == 0.0 {
                return Val::Num(dep0);
            }
            // 账面用未舍入值推进（舍入不跨期累积），最后两期对半分摊剩余额。
            let mut book = cost - yf * r * cost;
            let mut rest = book - salvage;
            let mut dep = 0.0;
            let mut n = 1.0;
            while n <= period {
                dep = r * book;
                rest -= dep;
                if rest < 0.0 {
                    let left = period - n;
                    return Val::Num(if left <= 1.0 { (book * 0.5).round() } else { 0.0 });
                }
                book -= dep;
                n += 1.0;
            }
            Val::Num(dep.round())
        }
        _ => Val::Err("#VALUE!".into()),
    }
}

/// v0.421 CONVERT 的单位维度。
#[derive(Clone, Copy, PartialEq)]
enum ConvDim {
    Mass, Length, Time, Pressure, Force, Energy, Power,
    Magnetism, Temperature, Volume, Area, Information, Speed,
}

/// CONVERT 单位如何接受前缀：不接受、SI（面积/体积按幂次方）、SI+二进制。
#[derive(Clone, Copy, PartialEq)]
enum ConvPre { No, Si(i32), Bin }

/// CONVERT 单位表：（别名组、维度、以组基准单位计的系数、前缀接受方式）。
const CONV_UNITS: &[(&[&str], ConvDim, f64, ConvPre)] = &[
    // 质量（基准 g）
    (&["g"], ConvDim::Mass, 1.0, ConvPre::Si(1)),
    (&["sg"], ConvDim::Mass, 14_593.902_937_206_4, ConvPre::No),
    (&["lbm"], ConvDim::Mass, 453.592_37, ConvPre::No),
    (&["u"], ConvDim::Mass, 1.660_539_066_6e-24, ConvPre::Si(1)),
    (&["ozm"], ConvDim::Mass, 28.349_523_125, ConvPre::No),
    (&["grain"], ConvDim::Mass, 0.064_798_91, ConvPre::No),
    (&["cwt", "shweight"], ConvDim::Mass, 45_359.237, ConvPre::No),
    (&["uk_cwt", "lcwt", "hweight"], ConvDim::Mass, 50_802.345_44, ConvPre::No),
    (&["stone"], ConvDim::Mass, 6_350.293_18, ConvPre::No),
    (&["ton"], ConvDim::Mass, 907_184.74, ConvPre::No),
    (&["uk_ton", "LTON", "brton"], ConvDim::Mass, 1_016_046.908_8, ConvPre::No),
    // 长度（基准 m）
    (&["m"], ConvDim::Length, 1.0, ConvPre::Si(1)),
    (&["mi"], ConvDim::Length, 1_609.344, ConvPre::No),
    (&["Nmi"], ConvDim::Length, 1_852.0, ConvPre::No),
    (&["in"], ConvDim::Length, 0.025_4, ConvPre::No),
    (&["ft"], ConvDim::Length, 0.304_8, ConvPre::No),
    (&["yd"], ConvDim::Length, 0.914_4, ConvPre::No),
    (&["ang"], ConvDim::Length, 1e-10, ConvPre::Si(1)),
    (&["ell"], ConvDim::Length, 1.143, ConvPre::No),
    (&["ly"], ConvDim::Length, 9_460_730_472_580_800.0, ConvPre::Si(1)),
    (&["parsec", "pc"], ConvDim::Length, 30_856_775_814_913_673.0, ConvPre::Si(1)),
    (&["Picapt", "Pica"], ConvDim::Length, 0.025_4 / 72.0, ConvPre::No),
    (&["pica"], ConvDim::Length, 0.025_4 / 6.0, ConvPre::No),
    (&["survey_mi"], ConvDim::Length, 1_609.347_218_694_437, ConvPre::No),
    // 时间（基准 s）
    (&["yr"], ConvDim::Time, 31_557_600.0, ConvPre::No),
    (&["day", "d"], ConvDim::Time, 86_400.0, ConvPre::No),
    (&["hr"], ConvDim::Time, 3_600.0, ConvPre::No),
    (&["mn", "min"], ConvDim::Time, 60.0, ConvPre::No),
    (&["sec", "s"], ConvDim::Time, 1.0, ConvPre::Si(1)),
    // 压强（基准 Pa）
    (&["Pa", "p"], ConvDim::Pressure, 1.0, ConvPre::Si(1)),
    (&["atm", "at"], ConvDim::Pressure, 101_325.0, ConvPre::Si(1)),
    (&["mmHg"], ConvDim::Pressure, 133.322_387_415, ConvPre::Si(1)),
    (&["psi"], ConvDim::Pressure, 6_894.757_293_168_36, ConvPre::No),
    (&["Torr"], ConvDim::Pressure, 101_325.0 / 760.0, ConvPre::No),
    // 力（基准 N）
    (&["N"], ConvDim::Force, 1.0, ConvPre::Si(1)),
    (&["dyn", "dy"], ConvDim::Force, 1e-5, ConvPre::Si(1)),
    (&["lbf"], ConvDim::Force, 4.448_221_615_260_5, ConvPre::No),
    (&["pond"], ConvDim::Force, 0.009_806_65, ConvPre::Si(1)),
    // 能量（基准 J）
    (&["J"], ConvDim::Energy, 1.0, ConvPre::Si(1)),
    (&["e"], ConvDim::Energy, 1e-7, ConvPre::Si(1)),
    (&["c"], ConvDim::Energy, 4.184, ConvPre::Si(1)),
    (&["cal"], ConvDim::Energy, 4.186_8, ConvPre::Si(1)),
    (&["eV", "ev"], ConvDim::Energy, 1.602_176_634e-19, ConvPre::Si(1)),
    (&["HPh", "hh"], ConvDim::Energy, 2_684_519.537_696_17, ConvPre::No),
    (&["Wh", "wh"], ConvDim::Energy, 3_600.0, ConvPre::Si(1)),
    (&["flb"], ConvDim::Energy, 1.355_817_948_331_4, ConvPre::No),
    (&["BTU", "btu"], ConvDim::Energy, 1_055.055_852_62, ConvPre::No),
    // 功率（基准 W）
    (&["W", "w"], ConvDim::Power, 1.0, ConvPre::Si(1)),
    (&["HP", "h"], ConvDim::Power, 745.699_871_582_270_2, ConvPre::No),
    (&["PS"], ConvDim::Power, 735.498_75, ConvPre::No),
    // 磁（基准 T）
    (&["T"], ConvDim::Magnetism, 1.0, ConvPre::Si(1)),
    (&["ga"], ConvDim::Magnetism, 1e-4, ConvPre::Si(1)),
    // 温度（factor 未用，走开尔文换算）
    (&["C", "cel"], ConvDim::Temperature, 1.0, ConvPre::No),
    (&["F", "fah"], ConvDim::Temperature, 1.0, ConvPre::No),
    (&["K", "kel"], ConvDim::Temperature, 1.0, ConvPre::Si(1)),
    (&["Rank"], ConvDim::Temperature, 1.0, ConvPre::No),
    (&["Reau"], ConvDim::Temperature, 1.0, ConvPre::No),
    // 体积（基准 m³）
    (&["l", "L", "lt"], ConvDim::Volume, 0.001, ConvPre::Si(1)),
    (&["tsp"], ConvDim::Volume, 0.003_785_411_784 / 768.0, ConvPre::No),
    (&["tspm"], ConvDim::Volume, 5e-6, ConvPre::No),
    (&["tbs"], ConvDim::Volume, 0.003_785_411_784 / 256.0, ConvPre::No),
    (&["oz"], ConvDim::Volume, 0.003_785_411_784 / 128.0, ConvPre::No),
    (&["cup"], ConvDim::Volume, 0.003_785_411_784 / 16.0, ConvPre::No),
    (&["pt", "us_pt"], ConvDim::Volume, 0.003_785_411_784 / 8.0, ConvPre::No),
    (&["uk_pt"], ConvDim::Volume, 0.000_568_261_25, ConvPre::No),
    (&["qt"], ConvDim::Volume, 0.003_785_411_784 / 4.0, ConvPre::No),
    (&["uk_qt"], ConvDim::Volume, 0.001_136_522_5, ConvPre::No),
    (&["gal"], ConvDim::Volume, 0.003_785_411_784, ConvPre::No),
    (&["uk_gal"], ConvDim::Volume, 0.004_546_09, ConvPre::No),
    (&["m3"], ConvDim::Volume, 1.0, ConvPre::Si(3)),
    (&["mi3"], ConvDim::Volume, 1_609.344 * 1_609.344 * 1_609.344, ConvPre::No),
    (&["Nmi3"], ConvDim::Volume, 1_852.0 * 1_852.0 * 1_852.0, ConvPre::No),
    (&["yd3"], ConvDim::Volume, 0.914_4 * 0.914_4 * 0.914_4, ConvPre::No),
    (&["ft3"], ConvDim::Volume, 0.304_8 * 0.304_8 * 0.304_8, ConvPre::No),
    (&["in3"], ConvDim::Volume, 0.025_4 * 0.025_4 * 0.025_4, ConvPre::No),
    (&["ang3"], ConvDim::Volume, 1e-30, ConvPre::Si(3)),
    (&["ly3"], ConvDim::Volume,
        9_460_730_472_580_800.0 * 9_460_730_472_580_800.0 * 9_460_730_472_580_800.0, ConvPre::No),
    (&["Picapt3", "Pica3"], ConvDim::Volume,
        (0.025_4 / 72.0) * (0.025_4 / 72.0) * (0.025_4 / 72.0), ConvPre::No),
    (&["barrel"], ConvDim::Volume, 0.158_987_294_928, ConvPre::No),
    (&["bushel"], ConvDim::Volume, 0.035_239_070_166_88, ConvPre::No),
    (&["MTON"], ConvDim::Volume, 1.132_673_863_68, ConvPre::No),
    (&["GRT", "regton"], ConvDim::Volume, 2.831_684_659_2, ConvPre::No),
    // 面积（基准 m²）
    (&["m2"], ConvDim::Area, 1.0, ConvPre::Si(2)),
    (&["ha"], ConvDim::Area, 10_000.0, ConvPre::No),
    (&["ar"], ConvDim::Area, 100.0, ConvPre::Si(1)),
    (&["ft2"], ConvDim::Area, 0.304_8 * 0.304_8, ConvPre::No),
    (&["in2"], ConvDim::Area, 0.025_4 * 0.025_4, ConvPre::No),
    (&["yd2"], ConvDim::Area, 0.914_4 * 0.914_4, ConvPre::No),
    (&["mi2"], ConvDim::Area, 1_609.344 * 1_609.344, ConvPre::No),
    (&["Nmi2"], ConvDim::Area, 1_852.0 * 1_852.0, ConvPre::No),
    (&["ang2"], ConvDim::Area, 1e-20, ConvPre::Si(2)),
    (&["ly2"], ConvDim::Area,
        9_460_730_472_580_800.0 * 9_460_730_472_580_800.0, ConvPre::No),
    (&["Picapt2", "Pica2"], ConvDim::Area, (0.025_4 / 72.0) * (0.025_4 / 72.0), ConvPre::No),
    (&["uk_acre"], ConvDim::Area, 4_046.856_422_4, ConvPre::No),
    (&["us_acre"], ConvDim::Area, 4_046.872_609_874_252, ConvPre::No),
    (&["Morgen"], ConvDim::Area, 2_500.0, ConvPre::No),
    // 信息（基准 bit）
    (&["bit"], ConvDim::Information, 1.0, ConvPre::Bin),
    (&["byte"], ConvDim::Information, 8.0, ConvPre::Bin),
    // 速度（基准 m/s）
    (&["m/s", "m/sec"], ConvDim::Speed, 1.0, ConvPre::Si(1)),
    (&["m/h", "m/hr"], ConvDim::Speed, 1.0 / 3_600.0, ConvPre::Si(1)),
    (&["mph"], ConvDim::Speed, 1_609.344 / 3_600.0, ConvPre::No),
    (&["kn"], ConvDim::Speed, 1_852.0 / 3_600.0, ConvPre::No),
    (&["admkn"], ConvDim::Speed, 6_080.0 * 0.304_8 / 3_600.0, ConvPre::No),
];

/// CONVERT 的 SI 前缀（顺序影响歧义前缀解析，与 GridCraft 一致）。
const CONV_SI_PREFIXES: &[(&str, f64)] = &[
    ("da", 1e1), ("Y", 1e24), ("Z", 1e21), ("E", 1e18), ("P", 1e15), ("T", 1e12),
    ("G", 1e9), ("M", 1e6), ("k", 1e3), ("h", 1e2), ("e", 1e1), ("d", 1e-1),
    ("c", 1e-2), ("m", 1e-3), ("u", 1e-6), ("n", 1e-9), ("p", 1e-12), ("f", 1e-15),
    ("a", 1e-18), ("z", 1e-21), ("y", 1e-24),
];

/// CONVERT 的二进制前缀。
const CONV_BIN_PREFIXES: &[(&str, f64)] = &[
    ("ki", 1_024.0), ("Mi", 1_048_576.0), ("Gi", 1_073_741_824.0),
    ("Ti", 1_099_511_627_776.0), ("Pi", 1_125_899_906_842_624.0),
    ("Ei", 1_152_921_504_606_846_976.0), ("Zi", 1_180_591_620_717_411_303_424.0),
    ("Yi", 1_208_925_819_614_629_174_706_176.0),
];

// ---------------------------------------------------------------------------------------
// v0.422：B 族字节文本辅助、ECMA.CEILING 与 ODDLPRICE/ODDLYIELD（末期付息日不固定债券）

/// v0.422 DBCS 字节宽度：CJK 相关区段 2 字节，其余 1 字节。
/// 区段表与 LibreOffice 的 scriptList 一致（谚文字母、CJK 部首→谚文音节、CJK 兼容表意、
/// CJK 兼容形式、半角及全角形式、CJK 扩展 B→兼容表意补充、CJK 笔画）。
fn char_byte_width(c: char) -> usize {
    let cp = c as u32;
    if matches!(cp,
        0x1100..=0x11FF
        | 0x2E80..=0xD7A3
        | 0xF900..=0xFAFF
        | 0xFE30..=0xFE4F
        | 0xFF00..=0xFFEF
        | 0x20000..=0x2FA1F
        | 0x31C0..=0x31EF
    ) {
        2
    } else {
        1
    }
}

/// 字节总长（DBCS 口径）。
fn string_byte_len(s: &str) -> usize {
    s.chars().map(char_byte_width).sum()
}

/// LEFTB：字节预算内取完整字符；双字节字符只装得下半个字节时补一个半角空格（Excel/LO 惯例）。
fn byte_left(s: &str, n: usize) -> String {
    let mut out = String::new();
    let mut budget = n;
    for c in s.chars() {
        if budget == 0 {
            break;
        }
        let w = char_byte_width(c);
        if budget >= w {
            out.push(c);
            budget -= w;
        } else {
            // 半个字节：以空格呈现并终止
            out.push(' ');
            break;
        }
    }
    out
}

/// RIGHTB：从右按字节预算取完整字符，半字节以空格顶替。
fn byte_right(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut budget = n;
    let mut start = chars.len();
    let mut padded = false;
    for i in (0..chars.len()).rev() {
        if budget == 0 {
            break;
        }
        let w = char_byte_width(chars[i]);
        if budget >= w {
            start = i;
            budget -= w;
        } else {
            start = i + 1;
            padded = true;
            break;
        }
    }
    let suffix: String = chars[start..].iter().collect();
    if padded {
        format!(" {suffix}")
    } else {
        suffix
    }
}

/// v0.422 末期付息日不固定（odd last period）债券的价格与收益率。
/// 微软公式（经官方样例 99.8782860147213 / 0.0451922 核对，与 LibreOffice 同构）：
/// DCi/Ai/DSCi 分别是末期→到期、末期→结算、结算→到期三段年化比例 × 付息频率。
/// ODDLPRICE = (清偿 + DCi·期息)/(1 + DSCi·收益率/频率) − Ai·期息；
/// ODDLYIELD = ((清偿 + DCi·期息)/(价格 + Ai·期息) − 1)·频率/DSCi。
fn eval_finance_phase20(name: &str, args: &[Arg]) -> Val {
    let num_at = |i: usize| args.get(i).map(|a| a.scalar().as_num()).unwrap_or(0.0);
    let (settlement, maturity, last_interest, rate, fifth, redemption, frequency) =
        (num_at(0), num_at(1), num_at(2), num_at(3), num_at(4), num_at(5), num_at(6));
    let basis = args.get(7).map(|a| a.scalar().as_num()).unwrap_or(0.0).trunc() as i32;
    if rate < 0.0 || redemption <= 0.0 || !frequency.is_finite()
        || !matches!(frequency.trunc() as i64, 1 | 2 | 4) || !(0..=4).contains(&basis) {
        return Val::Err("#NUM!".into());
    }
    // 日期条件：maturity > settlement > last_interest
    if !(maturity > settlement && settlement > last_interest) {
        return Val::Err("#NUM!".into());
    }
    let f = frequency.trunc();
    let dc = match finance_year_frac(basis, last_interest, maturity) {
        Some(v) => v * f, None => return Val::Err("#NUM!".into()),
    };
    let dsc = match finance_year_frac(basis, settlement, maturity) {
        Some(v) => v * f, None => return Val::Err("#NUM!".into()),
    };
    let acc = match finance_year_frac(basis, last_interest, settlement) {
        Some(v) => v * f, None => return Val::Err("#NUM!".into()),
    };
    let coupon = 100.0 * rate / f;
    if name == "ODDLPRICE" {
        if fifth < 0.0 {
            return Val::Err("#NUM!".into());
        }
        let price = (redemption + dc * coupon) / (1.0 + dsc * fifth / f) - acc * coupon;
        if price.is_finite() { Val::Num(price) } else { Val::Err("#NUM!".into()) }
    } else {
        if fifth <= 0.0 {
            return Val::Err("#NUM!".into());
        }
        let denom = fifth + acc * coupon;
        if denom <= 0.0 || dsc == 0.0 {
            return Val::Err("#NUM!".into());
        }
        let y = ((redemption + dc * coupon) / denom - 1.0) * f / dsc;
        if y.is_finite() { Val::Num(y) } else { Val::Err("#NUM!".into()) }
    }
}

// ---------------------------------------------------------------------------------------------
// v0.423：ASC/JIS/DBCS（全半角）、BAHTTEXT（泰文泰铢）、PHONETIC（注音）、
// EUROCONVERT（欧元固定汇率）与 REGEXTEST/REGEXEXTRACT/REGEXREPLACE（正则族）

/// v0.423 文本本地化与正则入口。
fn eval_text_locale_phase21(name: &str, args: &[Arg]) -> Val {
    match name {
        // ASC：全角→半角；JIS/DBCS：半角→全角（DBCS 是 JIS 的兼容别名）。
        "ASC" | "JIS" | "DBCS" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            match args[0].scalar() {
                Val::Err(e) => Val::Err(e),
                v => Val::Str(if name == "ASC" { asc_text(&v.text()) } else { jis_text(&v.text()) }),
            }
        }
        // BAHTTEXT(number)：泰文泰铢拼写，四舍五入到萨当（半数远离零）；
        // 非数字文本 #VALUE!（数字文本按 Excel 口径接受并强转）。
        "BAHTTEXT" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            let num = match args[0].scalar() {
                Val::Err(e) => return Val::Err(e),
                Val::Str(t) => match t.trim().parse::<f64>() {
                    Ok(x) => x,
                    Err(_) => return Val::Err("#VALUE!".into()),
                },
                v => v.as_num(),
            };
            let x = (num * 100.0).round() / 100.0;
            if !x.is_finite() { return Val::Err("#NUM!".into()); }
            Val::Str(baht_text(x))
        }
        // PHONETIC(reference)：本引擎不存储注音（furigana）数据，按 Excel 无注音口径返回
        // 单元格文本本身；区域引用按行优先拼接（错误沿错误码传播）。
        "PHONETIC" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            let mut out = String::new();
            for v in args[0].vals() {
                if let Val::Err(e) = v { return Val::Err(e); }
                out.push_str(&v.text());
            }
            Val::Str(out)
        }
        // EUROCONVERT(number, source, target, [full_precision], [triangulation_precision])
        "EUROCONVERT" => eval_euroconvert(args),
        // REGEX 族：Excel 365 文档用 PCRE2 风格，regex crate 即 RE2（无反向引用/环视，
        // 文档列出的令牌全部支持）；非法模式返回 #VALUE!。
        "REGEXTEST" | "REGEXEXTRACT" | "REGEXREPLACE" => eval_regex_family(name, args),
        _ => Val::Err("#VALUE!".into()),
    }
}

/// 全角片假名基底 → 半角片假名（濁音/半濁音不在此表，另拆记号）。JIS X 0201 半角假名区。
const KANA_FULL_TO_HALF: &[(u32, u32)] = &[
    (0x30A1, 0xFF67), (0x30A2, 0xFF71), (0x30A3, 0xFF68), (0x30A4, 0xFF72),
    (0x30A5, 0xFF69), (0x30A6, 0xFF73), (0x30A7, 0xFF6A), (0x30A8, 0xFF74),
    (0x30A9, 0xFF6B), (0x30AA, 0xFF75), (0x30AB, 0xFF76), (0x30AD, 0xFF77),
    (0x30AF, 0xFF78), (0x30B1, 0xFF79), (0x30B3, 0xFF7A), (0x30B5, 0xFF7B),
    (0x30B7, 0xFF7C), (0x30B9, 0xFF7D), (0x30BB, 0xFF7E), (0x30BD, 0xFF7F),
    (0x30BF, 0xFF80), (0x30C1, 0xFF81), (0x30C3, 0xFF6F), (0x30C4, 0xFF82),
    (0x30C6, 0xFF83), (0x30C8, 0xFF84), (0x30CA, 0xFF85), (0x30CB, 0xFF86),
    (0x30CC, 0xFF87), (0x30CD, 0xFF88), (0x30CE, 0xFF89), (0x30CF, 0xFF8A),
    (0x30D2, 0xFF8B), (0x30D5, 0xFF8C), (0x30D8, 0xFF8D), (0x30DB, 0xFF8E),
    (0x30DE, 0xFF8F), (0x30DF, 0xFF90), (0x30E0, 0xFF91), (0x30E1, 0xFF92),
    (0x30E2, 0xFF93), (0x30E3, 0xFF6C), (0x30E4, 0xFF94), (0x30E5, 0xFF6D),
    (0x30E6, 0xFF95), (0x30E7, 0xFF6E), (0x30E8, 0xFF96), (0x30E9, 0xFF97),
    (0x30EA, 0xFF98), (0x30EB, 0xFF99), (0x30EC, 0xFF9A), (0x30ED, 0xFF9B),
    (0x30EF, 0xFF9C), (0x30F2, 0xFF66), (0x30F3, 0xFF9D), (0x30F6, 0xFF79),
];

/// 全角 CJK 标点 → 半角形式（ASC 方向；JIS 反向使用）。
const PUNCT_FULL_TO_HALF: &[(u32, u32)] = &[
    (0x3001, 0xFF64), // 、→､
    (0x3002, 0xFF61), // 。→｡
    (0x300C, 0xFF62), // 「→｢
    (0x300D, 0xFF63), // 」→｣
    (0x30FB, 0xFF65), // ・→･
    (0x30FC, 0xFF70), // ー→ｰ
];

/// 全角濁音码点（清音奇数尾、濁音偶数尾，基底 = 码点−1；ヴ例外基底为ウ）。
fn is_voiced_full(c: u32) -> bool {
    c == 0x30F4
        || ((0x30AC..=0x30BE).contains(&c) || (0x30C0..=0x30C8).contains(&c) || (0x30D0..=0x30DC).contains(&c))
            && c % 2 == 0
}
/// 全角半濁音码点（基底 = 码点−2）。
fn is_semivoiced_full(c: u32) -> bool {
    matches!(c, 0x30D1 | 0x30D4 | 0x30D7 | 0x30DA | 0x30DD)
}

fn kana_half_base(c: u32) -> Option<u32> {
    KANA_FULL_TO_HALF.iter().find(|(f, _)| *f == c).map(|(_, h)| *h)
}
fn kana_full_base(h: u32) -> Option<u32> {
    KANA_FULL_TO_HALF.iter().find(|(_, h2)| *h2 == h).map(|(f, _)| *f)
}

/// ASC：全角→半角。全角拉丁/符号（FF01–FF5E）走 −0xFEE0 平移；全角空格→半角空格；
/// 片假名与 CJK 标点查表；濁音/半濁音拆成基底假名 + ゛/゜；无半角形式的字符原样保留。
fn asc_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        let c = ch as u32;
        if c == 0x3000 {
            out.push(' ');
        } else if (0xFF01..=0xFF5E).contains(&c) {
            out.push(char::from_u32(c - 0xFEE0).unwrap_or(ch));
        } else if is_voiced_full(c) || is_semivoiced_full(c) {
            // ヴ(30F4) 的基底是ウ(30A6)，其余濁音基底 = 码点−1、半濁音 = 码点−2
            let base = if c == 0x30F4 { 0x30A6 } else if is_voiced_full(c) { c - 1 } else { c - 2 };
            match kana_half_base(base) {
                Some(h) => {
                    out.push(char::from_u32(h).unwrap_or(ch));
                    out.push(if is_voiced_full(c) { '\u{FF9E}' } else { '\u{FF9F}' });
                }
                None => out.push(ch),
            }
        } else if let Some(h) = kana_half_base(c).or_else(|| PUNCT_FULL_TO_HALF.iter().find(|(f, _)| *f == c).map(|(_, h)| *h)) {
            out.push(char::from_u32(h).unwrap_or(ch));
        } else {
            out.push(ch);
        }
    }
    out
}

/// 半角假名能否与 ゛ 合成濁音（カサタハ行与ウ；ツ/テ/ト 可、ナ行不可）。
fn half_can_voice(h: u32) -> bool {
    matches!(h, 0xFF73 | 0xFF76..=0xFF84 | 0xFF8A..=0xFF8E)
}

/// JIS/DBCS：半角→全角。半角拉丁/符号（21–7E）走 +0xFEE0 平移；空格→全角空格；
/// 基底假名 + ゛/゜序列合并为全角濁音/半濁音；孤立 ゛゜与无全角形式的字符保留。
fn jis_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let c = ch as u32;
        if c == 0x0020 {
            out.push('\u{3000}');
        } else if (0x0021..=0x007E).contains(&c) {
            out.push(char::from_u32(c + 0xFEE0).unwrap_or(ch));
        } else if (0xFF61..=0xFF9F).contains(&c) {
            // 基底假名后跟 ゛/゜：合并为濁音/半濁音全角（ｳﾞ→ヴ 特判）
            let mut merged = false;
            if i + 1 < chars.len() {
                let next = chars[i + 1] as u32;
                if next == 0xFF9E || next == 0xFF9F {
                    if let Some(full) = kana_full_base(c) {
                        let target = if next == 0xFF9E {
                            if c == 0xFF73 { Some(0x30F4) } else if half_can_voice(c) { Some(full + 1) } else { None }
                        } else if matches!(c, 0xFF8A..=0xFF8E) {
                            Some(full + 2)
                        } else {
                            None
                        };
                        if let Some(t) = target {
                            out.push(char::from_u32(t).unwrap_or(ch));
                            i += 2;
                            merged = true;
                        }
                    }
                }
            }
            if merged { continue; }
            match c {
                0xFF61 => out.push('\u{3002}'),
                0xFF62 => out.push('\u{300C}'),
                0xFF63 => out.push('\u{300D}'),
                0xFF64 => out.push('\u{3001}'),
                0xFF65 => out.push('\u{30FB}'),
                0xFF70 => out.push('\u{30FC}'),
                _ => match kana_full_base(c) {
                    Some(f) => out.push(char::from_u32(f).unwrap_or(ch)),
                    None => out.push(ch),
                },
            }
        } else {
            out.push(ch);
        }
        i += 1;
    }
    out
}

/// 泰文数字词：ศูนย์=0、หนึ่ง=1……เก้า=9。
const THAI_DIGITS: [&str; 10] = ["ศูนย์", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
/// 泰文位名（六位组内）：十、百、千、万、十万；百万（ล้าน）按六位一组追加。
const THAI_PLACES: [&str; 6] = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

/// 六位以内一组泰文数字（高位在前，全零为空）；十位 1 省略หนึ่ง、2 用ยี่สิบ，
/// 组尾 1 且高位（含前面组）有值读เอ็ด。
fn thai_group(digits: &[u8], after: bool) -> String {
    let n = digits.len();
    let higher = after || digits.iter().take(n.saturating_sub(1)).any(|d| *d != 0);
    let mut out = String::new();
    for (i, &d) in digits.iter().enumerate() {
        let place = n - 1 - i;
        match (place, d) {
            (_, 0) => {}
            (0, 1) if higher => out.push_str("เอ็ด"),
            (1, 1) => out.push_str("สิบ"),
            (1, 2) => out.push_str("ยี่สิบ"),
            _ => {
                out.push_str(THAI_DIGITS.get(d as usize).copied().unwrap_or_default());
                out.push_str(THAI_PLACES.get(place).copied().unwrap_or_default());
            }
        }
    }
    out
}

/// 整段数字（十进制字符串）泰文拼写：六位一组，组间追加ล้าน（10^12 读หนึ่งล้านล้าน）。
fn thai_number(digits: &str) -> String {
    let d: Vec<u8> = digits.bytes().filter(u8::is_ascii_digit).map(|b| b - b'0').skip_while(|x| *x == 0).collect();
    if d.is_empty() { return "ศูนย์".to_string(); }
    let first = match d.len() % 6 { 0 => 6, r => r };
    let mut out = String::new();
    let mut start = 0;
    let mut len = first;
    while let Some(group) = d.get(start..start + len) {
        out.push_str(&thai_group(group, start > 0));
        start += len;
        len = 6;
        if start < d.len() { out.push_str("ล้าน"); }
    }
    out
}

/// BAHTTEXT 数值→泰文：整数部分บาท、萨当สตางค์，整铢收尾ถ้วน；负数前缀ลบ；
/// 零铢零萨当读ศูนย์บาทถ้วน；无萨当时只读บาท（如 0.5 读ห้าสิบสตางค์）。
fn baht_text(x: f64) -> String {
    let fixed = format!("{:.2}", x.abs());
    let (whole, frac) = fixed.split_once('.').unwrap_or((fixed.as_str(), "00"));
    let has_baht = whole.bytes().any(|b| b != b'0');
    let has_satang = frac.bytes().any(|b| b != b'0');
    let mut out = String::new();
    if x < 0.0 && (has_baht || has_satang) { out.push_str("ลบ"); }
    if has_baht || !has_satang {
        out.push_str(&thai_number(whole));
        out.push_str("บาท");
    }
    if has_satang {
        out.push_str(&thai_number(frac));
        out.push_str("สตางค์");
    } else {
        out.push_str("ถ้วน");
    }
    out
}

/// 欧元区不可撤销固定汇率：(代码, 每欧元兑换量, 显示小数位)。
/// 大面额历史货币（BEF/LUF/ESP/ITL/GRD/PTE）显示 0 位小数，其余 2 位。
const EURO_RATES: &[(&str, f64, i32)] = &[
    ("ATS", 13.7603, 2), ("BEF", 40.3399, 0), ("CYP", 0.585274, 2), ("DEM", 1.95583, 2),
    ("EEK", 15.64666, 2), ("ESP", 166.386, 0), ("FIM", 5.94573, 2), ("FRF", 6.55957, 2),
    ("GRD", 340.75, 0), ("HRK", 7.53450, 2), ("IEP", 0.787564, 2), ("ITL", 1936.27, 0),
    ("LTL", 3.45280, 2), ("LUF", 40.3399, 0), ("LVL", 0.702804, 2), ("MTL", 0.429300, 2),
    ("NLG", 2.20371, 2), ("PTE", 200.482, 0), ("SIT", 239.64, 2), ("SKK", 30.1260, 2),
    ("EUR", 1.0, 2),
];

/// 四舍五入到 n 位有效数字（EUROCONVERT 三角精度；Rust round 即半数远离零）。
fn round_sig(x: f64, n: usize) -> f64 {
    if x == 0.0 || !x.is_finite() { return x; }
    let mag = x.abs().log10().floor() as i32 + 1;
    let scale = 10f64.powi(n as i32 - mag);
    (x * scale).round() / scale
}

/// EUROCONVERT：源→欧元→目标；三角精度只作用于「双非欧」转换的中间欧元值
/// （微软口径：需要三角转换时才舍入中间值）；full_precision=TRUE 跳过目标币显示位舍入。
fn eval_euroconvert(args: &[Arg]) -> Val {
    if args.len() < 3 || args.len() > 5 { return Val::Err("#VALUE!".into()); }
    let x = match args[0].scalar() {
        Val::Err(e) => return Val::Err(e),
        v => v.as_num(),
    };
    let lookup = |i: usize| -> Result<(&'static str, f64, i32), Val> {
        let code = args[i].scalar().text().trim().to_ascii_uppercase();
        EURO_RATES.iter().copied().find(|(c, _, _)| *c == code)
            .ok_or_else(|| Val::Err("#VALUE!".into()))
    };
    let (src, src_rate, _) = match lookup(1) { Ok(v) => v, Err(e) => return e };
    let (tgt, tgt_rate, tgt_prec) = match lookup(2) { Ok(v) => v, Err(e) => return e };
    let full = match args.get(3) {
        None => false,
        Some(a) => match a.scalar() {
            Val::Err(e) => return Val::Err(e),
            v => v.truthy(),
        },
    };
    let triang = match args.get(4) {
        None => None,
        Some(a) => match a.scalar() {
            Val::Err(e) => return Val::Err(e),
            v => {
                let t = v.as_num().trunc();
                if t < 3.0 { return Val::Err("#VALUE!".into()); }
                Some(t.min(17.0) as usize) // 超过 17 位有效数字舍入不再变化
            }
        },
    };
    if src == tgt { return Val::Num(x); }
    let mut euros = x / src_rate;
    if src != "EUR" && tgt != "EUR" {
        if let Some(t) = triang { euros = round_sig(euros, t); }
    }
    let out = euros * tgt_rate;
    let scaled = if full { out } else { (out * 10f64.powi(tgt_prec)).round() / 10f64.powi(tgt_prec) };
    if scaled.is_finite() { Val::Num(scaled) } else { Val::Err("#NUM!".into()) }
}

/// REGEX 族 case_sensitivity 参数：0=区分大小写（默认）、1=不区分；其它值 #VALUE!。
fn regex_case_flag(args: &[Arg], idx: usize) -> Result<bool, Val> {
    match args.get(idx) {
        None => Ok(false),
        Some(a) => match a.scalar() {
            Val::Err(e) => Err(Val::Err(e)),
            Val::Num(n) if n == 0.0 => Ok(false),
            Val::Num(n) if n == 1.0 => Ok(true),
            _ => Err(Val::Err("#VALUE!".into())),
        },
    }
}

/// REGEXTEST/REGEXEXTRACT/REGEXREPLACE。
/// return_mode 0=首个匹配（缺省）、1=全部匹配、2=首个匹配的捕获组；本引擎无动态数组，
/// mode 1 多匹配与 mode 2 多捕获组返回 #VALUE!（单元素数组按标量呈现）；无匹配 #N/A。
/// occurrence 0/缺省替换全部、正 n 替换第 n 个、负数从末尾数；实例不存在返回原文本。
fn eval_regex_family(name: &str, args: &[Arg]) -> Val {
    let text_arg = |i: usize| -> Result<String, Val> {
        match args.get(i) {
            None => Err(Val::Err("#VALUE!".into())),
            Some(a) => match a.scalar() {
                Val::Err(e) => Err(Val::Err(e)),
                v => Ok(v.text()),
            },
        }
    };
    let build = |pattern: &str, ci: bool| -> Result<regex::Regex, Val> {
        regex::RegexBuilder::new(pattern)
            .case_insensitive(ci)
            .build()
            .map_err(|_| Val::Err("#VALUE!".into()))
    };
    let pattern = match text_arg(1) { Ok(p) => p, Err(e) => return e };
    // case_sensitivity 槽位：REGEXTEST 第 3 参、REGEXEXTRACT 第 4 参、REGEXREPLACE 第 5 参。
    let case_slot = if name == "REGEXTEST" { 2 } else if name == "REGEXEXTRACT" { 3 } else { 4 };
    let ci = match regex_case_flag(args, case_slot) { Ok(v) => v, Err(e) => return e };
    let re = match build(&pattern, ci) { Ok(r) => r, Err(e) => return e };
    match name {
        "REGEXTEST" => {
            if args.len() < 2 || args.len() > 3 { return Val::Err("#VALUE!".into()); }
            let text = match text_arg(0) { Ok(t) => t, Err(e) => return e };
            Val::Bool(re.is_match(&text))
        }
        "REGEXEXTRACT" => {
            if args.len() < 2 || args.len() > 4 { return Val::Err("#VALUE!".into()); }
            let text = match text_arg(0) { Ok(t) => t, Err(e) => return e };
            let mode = match args.get(2) {
                None => 0.0,
                Some(a) => match a.scalar() {
                    Val::Err(e) => return Val::Err(e),
                    Val::Num(n) if n == 0.0 || n == 1.0 || n == 2.0 => n,
                    _ => return Val::Err("#VALUE!".into()),
                },
            };
            match mode {
                0.0 => match re.find(&text) {
                    Some(m) => Val::Str(m.as_str().to_string()),
                    None => Val::Err("#N/A".into()),
                },
                1.0 => {
                    let all: Vec<_> = re.find_iter(&text).collect();
                    if all.len() == 1 {
                        Val::Str(all[0].as_str().to_string())
                    } else if all.is_empty() {
                        Val::Err("#N/A".into())
                    } else {
                        Val::Err("#VALUE!".into()) // 多匹配为数组，无动态数组不支持
                    }
                }
                _ => {
                    let caps = match re.captures(&text) {
                        None => return Val::Err("#N/A".into()),
                        Some(c) => c,
                    };
                    let groups = caps.len() - 1;
                    if groups == 1 {
                        Val::Str(caps.get(1).map(|g| g.as_str()).unwrap_or("").to_string())
                    } else {
                        Val::Err("#VALUE!".into()) // 多捕获组为数组，无动态数组不支持
                    }
                }
            }
        }
        _ => {
            if args.len() < 3 || args.len() > 5 { return Val::Err("#VALUE!".into()); }
            let text = match text_arg(0) { Ok(t) => t, Err(e) => return e };
            let replacement = match text_arg(2) { Ok(t) => t, Err(e) => return e };
            let occ = match args.get(3) {
                None => 0.0,
                Some(a) => match a.scalar() {
                    Val::Err(e) => return Val::Err(e),
                    Val::Num(n) => n.trunc(),
                    _ => return Val::Err("#VALUE!".into()),
                },
            };
            if occ == 0.0 {
                return Val::Str(re.replace_all(&text, replacement.as_str()).into_owned());
            }
            let all: Vec<_> = re.captures_iter(&text).collect();
            if all.is_empty() { return Val::Str(text); }
            let len = all.len();
            let target = if occ > 0.0 {
                if occ as usize > len { return Val::Str(text); }
                Some(occ as usize - 1)
            } else {
                let back = (-occ) as usize;
                if back > len { return Val::Str(text); }
                Some(len - back)
            };
            let mut out = String::new();
            let mut last = 0usize;
            for (idx, caps) in all.iter().enumerate() {
                if Some(idx) != target { continue; }
                let m = caps.get(0).unwrap();
                let mut rep = String::new();
                caps.expand(&replacement, &mut rep); // $1/$2 捕获组引用展开
                out.push_str(&text[last..m.start()]);
                out.push_str(&rep);
                last = m.end();
            }
            out.push_str(&text[last..]);
            Val::Str(out)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// v0.424：INFO / HYPERLINK / MDETERM / FILTERXML（XPath 子集）/ WEBSERVICE 桩 / Cube 族 #N/A
// ---------------------------------------------------------------------------------------------

/// Excel 文本化：布尔按大写 TRUE/FALSE，其余沿用 Val::text（HYPERLINK 链接文本等）。
fn excel_scalar_text(v: &Val) -> String {
    match v {
        Val::Bool(true) => "TRUE".into(),
        Val::Bool(false) => "FALSE".into(),
        other => other.text(),
    }
}

fn os_version_text() -> String {
    if cfg!(target_os = "windows") {
        "Windows (32-bit) NT 10.00".into()
    } else if cfg!(target_os = "macos") {
        "macOS".into()
    } else {
        "Linux".into()
    }
}

/// v0.424 入口：环境信息、超链接显示文本、矩阵行列式、XML XPath 提取、Web/Cube 桩。
fn eval_info_matrix_web_phase22(name: &str, args: &[Arg], sheet_count: usize) -> Val {
    match name {
        "INFO" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            let key = match args[0].scalar() {
                Val::Err(e) => return Val::Err(e),
                v => v.text().trim().to_ascii_lowercase(),
            };
            match key.as_str() {
                "directory" => Val::Str("/".into()),
                "numfile" => Val::Num(sheet_count.max(1) as f64),
                "origin" => Val::Str("$A$1".into()),
                "osversion" => Val::Str(os_version_text()),
                "recalc" => Val::Str("Automatic".into()),
                "release" => Val::Str("16.0".into()),
                "system" => Val::Str(if cfg!(target_os = "macos") { "mac".into() } else { "pcdos".into() }),
                _ => Val::Err("#VALUE!".into()),
            }
        }
        "HYPERLINK" => {
            if args.is_empty() || args.len() > 2 { return Val::Err("#VALUE!".into()); }
            let link = match args[0].scalar() {
                Val::Err(e) => return Val::Err(e),
                v => excel_scalar_text(&v),
            };
            // 提供了 friendly_name 时显示该值本身（保留数字/逻辑类型）；否则显示链接文本。
            match args.get(1) {
                Some(a) => match a.scalar() {
                    Val::Err(e) => Val::Err(e),
                    v => v,
                },
                None => Val::Str(link),
            }
        }
        "MDETERM" => {
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            eval_mdeterm(&args[0])
        }
        "FILTERXML" => {
            if args.len() != 2 { return Val::Err("#VALUE!".into()); }
            let xml = match args[0].scalar() { Val::Err(e) => return Val::Err(e), v => v.text() };
            let xpath = match args[1].scalar() { Val::Err(e) => return Val::Err(e), v => v.text() };
            match filter_xml(&xml, &xpath) {
                None => Val::Err("#VALUE!".into()),
                Some(text) => xml_number_or_text(&text),
            }
        }
        "WEBSERVICE" => {
            // 表格引擎不发起网络请求（与 Excel for Mac / GridCraft 一致返回 #VALUE!）
            if args.len() != 1 { return Val::Err("#VALUE!".into()); }
            match args[0].scalar() {
                Val::Err(e) => Val::Err(e),
                _ => Val::Err("#VALUE!".into()),
            }
        }
        // Cube 族：无 OLAP 连接时 Excel 返回 #N/A；参数个数不符按 #VALUE!。
        "CUBEKPIMEMBER" => cube_stub(args, 3, 4),
        "CUBEMEMBER" => cube_stub(args, 2, 3),
        "CUBEMEMBERPROPERTY" => cube_stub(args, 3, 3),
        "CUBERANKEDMEMBER" => cube_stub(args, 3, 4),
        "CUBESET" => cube_stub(args, 2, 5),
        "CUBESETCOUNT" => cube_stub(args, 1, 1),
        "CUBEVALUE" => {
            if args.is_empty() { Val::Err("#VALUE!".into()) } else { Val::Err("#N/A".into()) }
        }
        _ => Val::Err("#VALUE!".into()),
    }
}

/// Cube 函数参数个数校验 + 无连接 #N/A。
fn cube_stub(args: &[Arg], min: usize, max: usize) -> Val {
    if args.len() < min || args.len() > max { Val::Err("#VALUE!".into()) } else { Val::Err("#N/A".into()) }
}

/// FILTERXML 节点文本：纯数值文本转数值（便于直接参与 SUM 等计算），其余保留原文本。
fn xml_number_or_text(text: &str) -> Val {
    let t = text.trim();
    if !t.is_empty() {
        let lower = t.to_ascii_lowercase();
        if !matches!(lower.as_str(), "nan" | "inf" | "+inf" | "-inf" | "infinity" | "-infinity" | "+infinity") {
            if let Ok(n) = t.parse::<f64>() {
                if n.is_finite() { return Val::Num(n); }
            }
        }
    }
    Val::Str(text.to_string())
}

/// MDETERM：方阵行列式（部分主元高斯消元）。空单元格、文本、逻辑值 #VALUE!，错误传播；
/// 结果按 15 位有效数字归一整除浮点尾差（0.9999999999999998 → 1）。
fn eval_mdeterm(arg: &Arg) -> Val {
    let (rows, cols, vals, blanks) = match arg {
        Arg::Scalar(v) => (1usize, 1usize, vec![v.clone()], vec![false]),
        Arg::Range(r) => (r.rows, r.cols, r.vals.clone(), r.blanks.clone()),
    };
    if rows == 0 || rows != cols { return Val::Err("#VALUE!".into()); }
    if rows > 512 { return Val::Err("#NUM!".into()); }
    let mut m = Vec::with_capacity(rows * cols);
    for i in 0..rows * cols {
        if let Some(Val::Err(e)) = vals.get(i) { return Val::Err(e.clone()); }
        if blanks.get(i).copied().unwrap_or(false) { return Val::Err("#VALUE!".into()); }
        match vals.get(i) {
            Some(Val::Num(n)) if n.is_finite() => m.push(*n),
            Some(Val::Num(_)) => return Val::Err("#NUM!".into()),
            _ => return Val::Err("#VALUE!".into()),
        }
    }
    let det = matrix_determinant(rows, &mut m);
    if !det.is_finite() { return Val::Err("#NUM!".into()); }
    if det == 0.0 { return Val::Num(0.0); }
    let mag = det.abs().log10().floor() as i32 + 1;
    Val::Num(if mag.abs() <= 290 { round_sig(det, 15) } else { det })
}

fn matrix_determinant(n: usize, m: &mut [f64]) -> f64 {
    let mut det = 1.0;
    for col in 0..n {
        let mut piv = col;
        let mut best = 0.0;
        for row in col..n {
            let v = m[row * n + col].abs();
            if v > best { best = v; piv = row; }
        }
        if best == 0.0 { return 0.0; }
        if piv != col {
            for k in 0..n { m.swap(piv * n + k, col * n + k); }
            det = -det;
        }
        let p = m[col * n + col];
        det *= p;
        for row in col + 1..n {
            let f = m[row * n + col] / p;
            if f != 0.0 {
                for k in col..n { m[row * n + k] -= f * m[col * n + k]; }
            }
        }
    }
    det
}

// ---------------------------------------------------------------------------------------------
// FILTERXML：纯 Rust 的轻量 XML 解析 + XPath 1.0 常用子集
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
enum XmlNode {
    Elem(XmlElem),
    Text(String),
}

#[derive(Debug)]
struct XmlElem {
    name: String,
    attrs: Vec<(String, String)>,
    content: Vec<XmlNode>,
}

const XML_MAX_DEPTH: usize = 128;
const XML_MAX_NODES: usize = 100_000;

fn xml_is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

fn xml_local(name: &str) -> &str {
    match name.rfind(':') {
        Some(i) => &name[i + 1..],
        None => name,
    }
}

fn xml_prefix_of(name: &str) -> Option<&str> {
    name.find(':').map(|i| &name[..i])
}

fn xml_name_ok(name: &str) -> bool {
    if name.is_empty() || name.starts_with(':') || name.ends_with(':') || name.contains("::") {
        return false;
    }
    let first = name.chars().next().unwrap_or(' ');
    let start = |c: char| c.is_alphabetic() || c == '_' || c == ':';
    if !start(first) { return false; }
    name.chars().all(|c| start(c) || c.is_ascii_digit() || c == '-' || c == '.')
}

fn xml_unescape(s: &str) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c != '&' {
            out.push(c);
            continue;
        }
        let mut ent = String::new();
        let mut closed = false;
        for ch in chars.by_ref() {
            if ch == ';' { closed = true; break; }
            if ch.is_whitespace() || ch == '&' || ch == '<' || ent.len() > 12 { return None; }
            ent.push(ch);
        }
        if !closed || ent.is_empty() { return None; }
        let decoded = match ent.as_str() {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32)
            }
            _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        out.push(decoded?);
    }
    Some(out)
}

struct XmlReader {
    chars: Vec<char>,
    pos: usize,
    nodes: usize,
}

impl XmlReader {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }
    fn eof(&self) -> bool {
        self.pos >= self.chars.len()
    }
    fn starts_with(&self, s: &str) -> bool {
        let mut i = self.pos;
        for c in s.chars() {
            if self.chars.get(i) != Some(&c) { return false; }
            i += 1;
        }
        true
    }
    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(c) if xml_is_ws(c)) {
            self.pos += 1;
        }
    }
    fn skip_until(&mut self, end: &str) -> bool {
        let end_chars: Vec<char> = end.chars().collect();
        while self.pos + end_chars.len() <= self.chars.len() {
            if self.chars[self.pos..self.pos + end_chars.len()] == end_chars[..] {
                self.pos += end_chars.len();
                return true;
            }
            self.pos += 1;
        }
        self.pos = self.chars.len();
        false
    }
    fn skip_comment(&mut self) -> Result<(), ()> {
        self.pos += 4; // "<!--"
        if self.skip_until("-->") { Ok(()) } else { Err(()) }
    }
    fn skip_pi(&mut self) -> Result<(), ()> {
        self.pos += 2; // "<?"
        if self.skip_until("?>") { Ok(()) } else { Err(()) }
    }
    fn skip_doctype(&mut self) -> Result<(), ()> {
        self.pos += 9; // "<!DOCTYPE"
        let mut depth = 0i32;
        let mut quote: Option<char> = None;
        while self.pos < self.chars.len() {
            let ch = self.chars[self.pos];
            self.pos += 1;
            if let Some(q) = quote {
                if ch == q { quote = None; }
                continue;
            }
            match ch {
                '"' | '\'' => quote = Some(ch),
                '[' => depth += 1,
                ']' => depth -= 1,
                '>' if depth <= 0 => return Ok(()),
                _ => {}
            }
        }
        Err(())
    }
    fn skip_prolog(&mut self) -> Result<(), ()> {
        loop {
            self.skip_ws();
            if self.starts_with("<?") {
                self.skip_pi()?;
            } else if self.starts_with("<!--") {
                self.skip_comment()?;
            } else if self.starts_with("<!DOCTYPE") {
                self.skip_doctype()?;
            } else {
                return Ok(());
            }
        }
    }
    fn read_name(&mut self) -> Result<String, ()> {
        let mut s = String::new();
        while let Some(c) = self.peek() {
            if xml_is_ws(c) || matches!(c, '/' | '>' | '<' | '=' | '"' | '\'' | '?' | '!') { break; }
            s.push(c);
            self.pos += 1;
        }
        if !xml_name_ok(&s) { return Err(()); }
        Ok(s)
    }
    fn parse_element(&mut self, scope: &mut Vec<(String, String)>, depth: usize) -> Result<XmlElem, ()> {
        if depth > XML_MAX_DEPTH { return Err(()); }
        self.nodes += 1;
        if self.nodes > XML_MAX_NODES { return Err(()); }
        if self.peek() != Some('<') { return Err(()); }
        self.pos += 1;
        let name = self.read_name()?;
        let mut attrs: Vec<(String, String)> = Vec::new();
        let self_closing;
        loop {
            self.skip_ws();
            if self.starts_with("/>") { self.pos += 2; self_closing = true; break; }
            if self.peek() == Some('>') { self.pos += 1; self_closing = false; break; }
            if self.eof() { return Err(()); }
            let aname = self.read_name()?;
            self.skip_ws();
            if self.peek() != Some('=') { return Err(()); }
            self.pos += 1;
            self.skip_ws();
            let quote = match self.peek() {
                Some(q @ ('"' | '\'')) => { self.pos += 1; q }
                _ => return Err(()),
            };
            let mut raw = String::new();
            let mut closed = false;
            while let Some(c) = self.peek() {
                self.pos += 1;
                if c == quote { closed = true; break; }
                if c == '<' { return Err(()); }
                raw.push(c);
            }
            if !closed { return Err(()); }
            if attrs.iter().any(|(k, _)| *k == aname) { return Err(()); }
            let value = xml_unescape(&raw).ok_or(())?;
            attrs.push((aname, value));
        }
        let mark = scope.len();
        for (k, v) in &attrs {
            if let Some(prefix) = k.strip_prefix("xmlns:") {
                if !xml_name_ok(prefix) { scope.truncate(mark); return Err(()); }
                scope.push((prefix.to_string(), v.clone()));
            }
        }
        let prefix_ok = |p: &str, scope: &[(String, String)]| p == "xml" || scope.iter().any(|(k, _)| k == p);
        if let Some(p) = xml_prefix_of(&name) {
            if !prefix_ok(p, scope) { scope.truncate(mark); return Err(()); }
        }
        for (k, _) in &attrs {
            if k == "xmlns" || k.starts_with("xmlns:") { continue; }
            if let Some(p) = xml_prefix_of(k) {
                if !prefix_ok(p, scope) { scope.truncate(mark); return Err(()); }
            }
        }
        let mut content: Vec<XmlNode> = Vec::new();
        if !self_closing {
            loop {
                if self.eof() { scope.truncate(mark); return Err(()); }
                if self.starts_with("</") {
                    self.pos += 2;
                    let close_name = match self.read_name() {
                        Ok(n) => n,
                        Err(e) => { scope.truncate(mark); return Err(e); }
                    };
                    self.skip_ws();
                    if self.peek() != Some('>') { scope.truncate(mark); return Err(()); }
                    self.pos += 1;
                    if close_name != name { scope.truncate(mark); return Err(()); }
                    break;
                } else if self.starts_with("<!--") {
                    if self.skip_comment().is_err() { scope.truncate(mark); return Err(()); }
                } else if self.starts_with("<![CDATA[") {
                    self.pos += 9;
                    let mut raw = String::new();
                    let mut closed = false;
                    while !self.eof() {
                        if self.starts_with("]]>") { self.pos += 3; closed = true; break; }
                        if let Some(c) = self.peek() { raw.push(c); self.pos += 1; }
                    }
                    if !closed { scope.truncate(mark); return Err(()); }
                    content.push(XmlNode::Text(raw));
                } else if self.starts_with("<?") {
                    if self.skip_pi().is_err() { scope.truncate(mark); return Err(()); }
                } else if self.peek() == Some('<') {
                    match self.parse_element(scope, depth + 1) {
                        Ok(child) => content.push(XmlNode::Elem(child)),
                        Err(e) => { scope.truncate(mark); return Err(e); }
                    }
                } else {
                    let mut raw = String::new();
                    while let Some(c) = self.peek() {
                        if c == '<' { break; }
                        raw.push(c);
                        self.pos += 1;
                    }
                    if raw.is_empty() { scope.truncate(mark); return Err(()); }
                    match xml_unescape(&raw) {
                        Some(t) => content.push(XmlNode::Text(t)),
                        None => { scope.truncate(mark); return Err(()); }
                    }
                }
            }
        }
        scope.truncate(mark);
        Ok(XmlElem { name, attrs, content })
    }
}

/// 解析整份 XML 文档（单根、良构校验）：返回根元素。
fn parse_xml(input: &str) -> Result<XmlElem, ()> {
    let body = input.trim_start_matches('\u{feff}');
    let mut r = XmlReader { chars: body.chars().collect(), pos: 0, nodes: 0 };
    r.skip_prolog()?;
    if r.eof() { return Err(()); }
    let mut scope: Vec<(String, String)> = Vec::new();
    let root = r.parse_element(&mut scope, 0)?;
    loop {
        r.skip_ws();
        if r.eof() { break; }
        if r.starts_with("<!--") { r.skip_comment()?; }
        else if r.starts_with("<?") { r.skip_pi()?; }
        else { return Err(()); }
    }
    Ok(root)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum XAxis {
    Child,
    Descendant,
}

#[derive(Debug, Clone)]
enum XTest {
    Name(String),
    AnyElement,
    SelfNode,
    TextNode,
    Attribute(String),
}

#[derive(Debug, Clone)]
enum XPred {
    /// `[n]`：位置等于 n（1 基）
    Position(usize),
    /// `[last()]` / `[last()-k]`：位置等于 len − k
    LastOffset(usize),
    /// `[position()=n]`
    PosEq(usize),
    /// `[@attr]`
    AttrExists(String),
    /// `[@attr='v']`
    AttrEq(String, String),
    /// `[child='v']`
    ChildEq(String, String),
}

/// 解析 XPath 字符串字面量（单引号或双引号），返回内容与剩余片段。
fn xpath_quoted(s: &str) -> Result<(String, &str), ()> {
    let s = s.trim_start();
    let q = s.chars().next().ok_or(())?;
    if q != '"' && q != '\'' { return Err(()); }
    let rest = &s[q.len_utf8()..];
    let end = rest.find(q).ok_or(())?;
    Ok((rest[..end].to_string(), &rest[end + q.len_utf8()..]))
}

fn xpath_pred(raw: &str) -> Result<XPred, ()> {
    let s = raw.trim();
    if s.is_empty() { return Err(()); }
    if s.chars().all(|c| c.is_ascii_digit()) {
        let n: usize = s.parse().map_err(|_| ())?;
        if n == 0 { return Err(()); }
        return Ok(XPred::Position(n));
    }
    if let Some(rest) = s.strip_prefix('@') {
        let (name_part, value_part) = match rest.find('=') {
            Some(i) => (&rest[..i], Some(&rest[i + 1..])),
            None => (rest, None),
        };
        let aname = name_part.trim();
        if !xml_name_ok(aname) { return Err(()); }
        return match value_part {
            None => Ok(XPred::AttrExists(aname.to_string())),
            Some(v) => {
                let (val, tail) = xpath_quoted(v)?;
                if !tail.trim().is_empty() { return Err(()); }
                Ok(XPred::AttrEq(aname.to_string(), val))
            }
        };
    }
    let compact: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if compact == "last()" {
        return Ok(XPred::LastOffset(0));
    }
    if let Some(rest) = compact.strip_prefix("position()=") {
        if let Some(k) = rest.strip_prefix("last()-") {
            let off: usize = k.parse().map_err(|_| ())?;
            return Ok(XPred::LastOffset(off));
        }
        if rest == "last()" { return Ok(XPred::LastOffset(0)); }
        let n: usize = rest.parse().map_err(|_| ())?;
        if n == 0 { return Err(()); }
        return Ok(XPred::PosEq(n));
    }
    if let Some(k) = compact.strip_prefix("last()-") {
        let off: usize = k.parse().map_err(|_| ())?;
        return Ok(XPred::LastOffset(off));
    }
    if let Some(i) = s.find('=') {
        let cname = s[..i].trim();
        if !xml_name_ok(cname) { return Err(()); }
        let (val, tail) = xpath_quoted(&s[i + 1..])?;
        if !tail.trim().is_empty() { return Err(()); }
        return Ok(XPred::ChildEq(cname.to_string(), val));
    }
    Err(())
}

type XStep = (XAxis, XTest, Vec<XPred>);

/// 解析 XPath 常用子集：`/`、`//`、元素名、`*`、`.`、`text()`、`@attr` 与谓词
/// `[n]`、`[last()]`、`[last()-k]`、`[position()=n]`、`[@a]`、`[@a='v']`、`[child='v']`。
fn xpath_steps(s: &str) -> Result<Vec<XStep>, ()> {
    let chars: Vec<char> = s.trim().chars().collect();
    let n = chars.len();
    if n == 0 { return Err(()); }
    let mut i = 0usize;
    let mut steps: Vec<XStep> = Vec::new();
    let mut axis = XAxis::Child;
    if chars[0] == '/' {
        if n > 1 && chars[1] == '/' { axis = XAxis::Descendant; i = 2; } else { i = 1; }
        if i >= n { return Err(()); }
    }
    loop {
        while i < n && xml_is_ws(chars[i]) { i += 1; }
        if i >= n { return Err(()); }
        let test = if chars[i] == '@' {
            i += 1;
            let start = i;
            while i < n && !xml_is_ws(chars[i]) && !matches!(chars[i], '[' | ']' | '/' | '@' | '*') { i += 1; }
            let name: String = chars[start..i].iter().collect();
            if !xml_name_ok(&name) { return Err(()); }
            XTest::Attribute(name)
        } else if chars[i] == '*' {
            i += 1;
            XTest::AnyElement
        } else if chars[i] == '.' {
            if i + 1 < n && chars[i + 1] == '.' { return Err(()); }
            i += 1;
            XTest::SelfNode
        } else if chars[i..].starts_with(&['t', 'e', 'x', 't', '(', ')']) {
            i += 6;
            XTest::TextNode
        } else {
            let start = i;
            while i < n && !xml_is_ws(chars[i]) && !matches!(chars[i], '[' | ']' | '/' | '@' | '*') { i += 1; }
            let name: String = chars[start..i].iter().collect();
            if !xml_name_ok(&name) { return Err(()); }
            XTest::Name(name)
        };
        let mut preds: Vec<XPred> = Vec::new();
        loop {
            while i < n && xml_is_ws(chars[i]) { i += 1; }
            if i >= n || chars[i] != '[' { break; }
            let start = i + 1;
            let mut j = start;
            let mut quote: Option<char> = None;
            let mut depth = 1usize;
            while j < n {
                let c = chars[j];
                if let Some(q) = quote {
                    if c == q { quote = None; }
                } else if c == '\'' || c == '"' {
                    quote = Some(c);
                } else if c == '[' {
                    depth += 1;
                } else if c == ']' {
                    depth -= 1;
                    if depth == 0 { break; }
                }
                j += 1;
            }
            if j >= n { return Err(()); }
            let raw: String = chars[start..j].iter().collect();
            preds.push(xpath_pred(&raw)?);
            i = j + 1;
        }
        steps.push((axis, test, preds));
        while i < n && xml_is_ws(chars[i]) { i += 1; }
        if i >= n { break; }
        if chars[i] != '/' { return Err(()); }
        if i + 1 < n && chars[i + 1] == '/' { axis = XAxis::Descendant; i += 2; } else { axis = XAxis::Child; i += 1; }
        if i >= n { return Err(()); }
    }
    for (idx, (_, test, _)) in steps.iter().enumerate() {
        let last = idx + 1 == steps.len();
        if !last && matches!(test, XTest::TextNode | XTest::Attribute(_)) {
            return Err(());
        }
    }
    Ok(steps)
}

fn xpred_ok(p: &XPred, e: &XmlElem, pos: usize, len: usize) -> bool {
    match p {
        XPred::Position(k) | XPred::PosEq(k) => pos == *k,
        XPred::LastOffset(k) => len >= *k && pos == len - *k,
        XPred::AttrExists(a) => e.attrs.iter().any(|(k, _)| xml_local(k) == xml_local(a)),
        XPred::AttrEq(a, v) => e.attrs.iter().any(|(k, val)| xml_local(k) == xml_local(a) && val == v),
        XPred::ChildEq(name, v) => e.content.iter().any(|c| match c {
            XmlNode::Elem(ch) if xml_local(&ch.name) == xml_local(name) => xml_string_value(ch) == *v,
            _ => false,
        }),
    }
}

fn xml_string_value(e: &XmlElem) -> String {
    let mut out = String::new();
    for c in &e.content {
        match c {
            XmlNode::Text(t) => out.push_str(t),
            XmlNode::Elem(ch) => out.push_str(&xml_string_value(ch)),
        }
    }
    out
}

fn xml_descendants_or_self<'a>(e: &'a XmlElem, out: &mut Vec<&'a XmlElem>) {
    out.push(e);
    for c in &e.content {
        if let XmlNode::Elem(ch) = c {
            xml_descendants_or_self(ch, out);
        }
    }
}

fn xml_child_matches<'a>(e: &'a XmlElem, test: &XTest) -> Vec<&'a XmlElem> {
    let mut out = Vec::new();
    for c in &e.content {
        if let XmlNode::Elem(ch) = c {
            let ok = match test {
                XTest::Name(n) => xml_local(&ch.name) == xml_local(n),
                XTest::AnyElement => true,
                _ => false,
            };
            if ok { out.push(ch); }
        }
    }
    out
}

fn filter_xml_apply_preds<'a>(group: Vec<&'a XmlElem>, preds: &[XPred]) -> Vec<&'a XmlElem> {
    let mut cur = group;
    for p in preds {
        let len = cur.len();
        cur = cur.into_iter().enumerate()
            .filter(|(i, e)| xpred_ok(p, e, i + 1, len))
            .map(|(_, e)| e)
            .collect();
    }
    cur
}

/// FILTERXML 核心：解析 XML 与 XPath 子集，返回首个匹配节点的文本（或属性值）；
/// 无效 XML/XPath、无匹配均返回 None（调用方转 #VALUE!）。
/// 本引擎无动态数组，多节点结果按遗留数组公式的隐式交集只取第一个。
fn filter_xml(xml: &str, xpath: &str) -> Option<String> {
    let root = parse_xml(xml).ok()?;
    let steps = xpath_steps(xpath).ok()?;
    let doc = XmlElem { name: "#document".to_string(), attrs: Vec::new(), content: vec![XmlNode::Elem(root)] };
    let mut nodes: Vec<&XmlElem> = vec![&doc];
    let last = steps.len() - 1;
    for (idx, (axis, test, preds)) in steps.iter().enumerate() {
        match test {
            XTest::Attribute(name) => {
                if idx != last { return None; }
                let mut out: Vec<String> = Vec::new();
                for n in &nodes {
                    let mut expanded: Vec<&XmlElem> = Vec::new();
                    match axis {
                        XAxis::Child => expanded.push(*n),
                        XAxis::Descendant => xml_descendants_or_self(n, &mut expanded),
                    }
                    for e in expanded {
                        let mut g: Vec<String> = e.attrs.iter()
                            .filter(|(k, _)| xml_local(k) == xml_local(name))
                            .map(|(_, v)| v.clone())
                            .collect();
                        for p in preds {
                            let len = g.len();
                            g = g.into_iter().enumerate()
                                .filter(|(i, _)| match p {
                                    XPred::Position(k) | XPred::PosEq(k) => i + 1 == *k,
                                    XPred::LastOffset(k) => len >= *k && i + 1 == len - *k,
                                    _ => false,
                                })
                                .map(|(_, v)| v)
                                .collect();
                        }
                        out.extend(g);
                    }
                }
                return out.into_iter().next();
            }
            XTest::TextNode => {
                if idx != last { return None; }
                for n in &nodes {
                    let mut expanded: Vec<&XmlElem> = Vec::new();
                    match axis {
                        XAxis::Child => expanded.push(*n),
                        XAxis::Descendant => xml_descendants_or_self(n, &mut expanded),
                    }
                    for e in expanded {
                        for c in &e.content {
                            if let XmlNode::Text(t) = c {
                                if !t.is_empty() { return Some(t.clone()); }
                            }
                        }
                    }
                }
                return None;
            }
            _ => {}
        }
        let mut next: Vec<&XmlElem> = Vec::new();
        for n in &nodes {
            match axis {
                XAxis::Child => {
                    if matches!(test, XTest::SelfNode) {
                        next.extend(filter_xml_apply_preds(vec![*n], preds));
                    } else {
                        next.extend(filter_xml_apply_preds(xml_child_matches(n, test), preds));
                    }
                }
                XAxis::Descendant => {
                    let mut expanded: Vec<&XmlElem> = Vec::new();
                    xml_descendants_or_self(n, &mut expanded);
                    if matches!(test, XTest::SelfNode) {
                        next.extend(filter_xml_apply_preds(expanded, preds));
                    } else {
                        for e in expanded {
                            let g = xml_child_matches(e, test);
                            if !g.is_empty() {
                                next.extend(filter_xml_apply_preds(g, preds));
                            }
                        }
                    }
                }
            }
        }
        nodes = next;
        if nodes.is_empty() { return None; }
    }
    nodes.first().map(|e| xml_string_value(e))
}

// ---------------------------------------------------------------------------------------------
// v0.425：FORECAST.ETS 族 —— ETS(A,A,A) 指数平滑、季节检测与预测区间
// ---------------------------------------------------------------------------------------------
//
// 模型（Hyndman/Koehler/Ord/Snyder《Forecasting with Exponential Smoothing》2008，分量形式）：
//   ŷ_t = l_{t−1} + b_{t−1} + s_{t−m}      e_t = y_t − ŷ_t
//   l_t = l_{t−1} + b_{t−1} + α·e_t
//   b_t = b_{t−1} + α·β·e_t
//   s_t = s_{t−m} + γ·e_t
// 初始状态用书 §2.6.1 的启发式：季节指数取经典分解（中心移动平均），不足两季时取直线残差按位置
// 归并；水平与趋势由前 10 个去季节值拟合直线得到。α、β、γ∈[0,1] 先粗网格再 Nelder-Mead 单纯形
// （盒约束），目标是一步向前误差平方和。Excel 未公开优化器，噪声数据末位可能与 Excel 不同；
// 精确直线与精确周期序列两边都给精确值。
// 季节长度：线性去趋势后的自相关，取 2/√n 阈值之上的最高局部峰，滞后 ≤ n/2 且 ≤ 8760。
// 预测区间：σ²·(1 + Σ_{j=1}^{h−1} (α + αβ·j + γ·[j mod m=0])²)，σ² = SSE/n（书中表 6.1 类 1）。
// 时间轴：等距数值步长（允许缺值点），或整日日期按自然月步进（全在同一「几号」或全在月末）。

const ETS_MAX_POINTS: usize = 200_000;
const ETS_MAX_SEASON: usize = 8_760;
const ETS_MAX_MISSING: f64 = 0.3;
const ETS_INIT_POINTS: usize = 10;
const ETS_NM_ITERS: usize = 400;

#[derive(Clone, Copy, PartialEq, Eq)]
enum EtsSeason {
    Detect,
    None,
    Fixed(usize),
}

/// 重复时间戳的归并方式（aggregation 参数）。
#[derive(Clone, Copy, PartialEq, Eq)]
enum EtsAgg {
    Average,
    Count,
    CountA,
    Max,
    Median,
    Min,
    Sum,
}

#[derive(Clone, Copy)]
struct EtsOpts {
    season: EtsSeason,
    /// true：缺值点按已知邻点线性插补；false：补 0。
    interpolate: bool,
    agg: EtsAgg,
    /// v0.427：1904 日期系统——时间轴月序号按它拆年月日。
    d1904: bool,
}

impl Default for EtsOpts {
    fn default() -> Self {
        EtsOpts { season: EtsSeason::Detect, interpolate: true, agg: EtsAgg::Average, d1904: false }
    }
}

/// 严格取数并传播已有错误：错误值原样上抛；数值/逻辑按数；其余 #VALUE!；非有限 #NUM!。
fn ets_num(v: &Val) -> Result<f64, String> {
    match v {
        Val::Err(e) => Err(e.clone()),
        Val::Num(n) if n.is_finite() => Ok(*n),
        Val::Num(_) => Err("#NUM!".into()),
        Val::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        _ => Err("#VALUE!".into()),
    }
}

fn ets_whole(args: &[Arg], i: usize) -> Result<Option<f64>, String> {
    match args.get(i) {
        None => Ok(None),
        Some(a) => Ok(Some(ets_num(&a.scalar())?.trunc())),
    }
}

/// [seasonality]：缺省或 1 自动检测；0 无季节；2..=8760 固定季节长度。
fn ets_season_arg(args: &[Arg], i: usize) -> Result<EtsSeason, String> {
    match ets_whole(args, i)? {
        None | Some(1.0) => Ok(EtsSeason::Detect),
        Some(0.0) => Ok(EtsSeason::None),
        Some(v) if (2.0..=ETS_MAX_SEASON as f64).contains(&v) => Ok(EtsSeason::Fixed(v as usize)),
        Some(_) => Err("#NUM!".into()),
    }
}

/// [data_completion]：1（缺省）插补，0 补零，其余 #NUM!。
fn ets_completion_arg(args: &[Arg], i: usize) -> Result<bool, String> {
    match ets_whole(args, i)? {
        None | Some(1.0) => Ok(true),
        Some(0.0) => Ok(false),
        Some(_) => Err("#NUM!".into()),
    }
}

/// [aggregation]：0/1 AVERAGE（缺省）、2 COUNT、3 COUNTA、4 MAX、5 MEDIAN、6 MIN、7 SUM。
fn ets_agg_arg(args: &[Arg], i: usize) -> Result<EtsAgg, String> {
    Ok(match ets_whole(args, i)? {
        None => EtsAgg::Average,
        Some(v) => match v as i64 {
            0 | 1 => EtsAgg::Average,
            2 => EtsAgg::Count,
            3 => EtsAgg::CountA,
            4 => EtsAgg::Max,
            5 => EtsAgg::Median,
            6 => EtsAgg::Min,
            7 => EtsAgg::Sum,
            _ => return Err("#NUM!".into()),
        },
    })
}

/// 时间轴：位置 0 = 第一个点。
#[derive(Clone, Copy)]
enum EtsAxis {
    /// 固定数值步长。
    Linear { t0: f64, step: f64 },
    /// 整日日期按自然月等步进；`day = Some(d)` 为每月同一号，`None` 为各月月末。
    /// v0.427：`d1904` 随轴走——月序号要按工作簿的日期系统拆年月日。
    Months { month0: i64, step: i64, day: Option<u32>, d1904: bool },
}

impl EtsAxis {
    fn position(&self, t: f64) -> Option<f64> {
        match *self {
            EtsAxis::Linear { t0, step } => Some((t - t0) / step),
            EtsAxis::Months { month0, step, day, d1904 } => {
                let (y, m, d) = serial_to_ymd(t.floor(), d1904)?;
                if d == 0 {
                    return None;
                }
                let dim = days_in_month(y, m);
                if dim == 0 {
                    return None;
                }
                let anchor = day.map_or(f64::from(dim), |a| f64::from(a).min(f64::from(dim)));
                let month = i64::from(y) * 12 + i64::from(m) - 1;
                let offset = (f64::from(d) - anchor + (t - t.floor())) / f64::from(dim);
                Some(((month - month0) as f64 + offset) / step as f64)
            }
        }
    }
}

fn ets_gcd(mut a: i64, mut b: i64) -> i64 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a.abs()
}

/// 由去重排序后的时间戳裁定时间轴：先试等距数值步长，再试整日日期按自然月步进。
fn ets_axis_detect(times: &[f64], d1904: bool) -> Option<EtsAxis> {
    if times.len() < 2 {
        return None;
    }
    let mut step = f64::INFINITY;
    for w in times.windows(2) {
        let d = w[1] - w[0];
        if d < step {
            step = d;
        }
    }
    if step.is_finite() && step > 0.0 {
        let even = times.windows(2).all(|w| {
            let r = (w[1] - w[0]) / step;
            (r - r.round()).abs() <= 1e-6
        });
        if even {
            return Some(EtsAxis::Linear { t0: times[0], step });
        }
    }
    // 整日日期：全在同一个「几号」（或全在月末）
    let mut months = Vec::with_capacity(times.len());
    let mut same_day: Option<u32> = None;
    let mut all_same = true;
    let mut all_end = true;
    for &t in times {
        if t.fract() != 0.0 {
            return None;
        }
        let (y, m, d) = serial_to_ymd(t, d1904)?;
        if d == 0 {
            return None;
        }
        months.push(i64::from(y) * 12 + i64::from(m) - 1);
        match same_day {
            None => same_day = Some(d),
            Some(x) if x != d => all_same = false,
            _ => {}
        }
        if d != days_in_month(y, m) {
            all_end = false;
        }
    }
    let day = if all_same {
        same_day
    } else if all_end {
        None
    } else {
        return None;
    };
    let mut g = 0i64;
    for w in months.windows(2) {
        let d = w[1] - w[0];
        if d <= 0 {
            return None;
        }
        g = ets_gcd(g, d);
    }
    if g <= 0 {
        return None;
    }
    let (y0, m0, _) = serial_to_ymd(times[0].floor(), d1904)?;
    let month0 = i64::from(y0) * 12 + i64::from(m0) - 1;
    Some(EtsAxis::Months { month0, step: g, day, d1904 })
}

/// 补齐到等距网格后的序列。
struct EtsSeries {
    y: Vec<f64>,
    axis: EtsAxis,
    /// 时间轴步长（自然月轴取首尾平均步长）。
    step: f64,
}

impl EtsSeries {
    /// 目标时间戳相对最后一点的步数（0 = 最后一点，1 = 下一步）；早于末点 #NUM!。
    fn horizon(&self, t: f64) -> Result<f64, String> {
        if !t.is_finite() {
            return Err("#NUM!".into());
        }
        let p = self.axis.position(t).ok_or_else(|| "#NUM!".to_string())?;
        let h = p - (self.y.len() as f64 - 1.0);
        if !h.is_finite() || h < -1e-9 {
            return Err("#NUM!".into());
        }
        Ok(h.max(0.0))
    }
}

/// 区域的逐格（值, 是否真空）序列；标量实参视作单格。
fn ets_cells(arg: &Arg) -> Vec<(Val, bool)> {
    match arg {
        Arg::Scalar(v) => vec![(v.clone(), false)],
        Arg::Range(r) => r
            .vals
            .iter()
            .cloned()
            .zip(r.blanks.iter().copied())
            .collect(),
    }
}

/// 重复时间戳归并；Count/CountA 对空组也给 0，其余空组为空缺。
fn ets_aggregate(kind: EtsAgg, xs: &mut [f64]) -> Option<f64> {
    let n = xs.len() as f64;
    match kind {
        EtsAgg::Count | EtsAgg::CountA => Some(n),
        _ if xs.is_empty() => None,
        EtsAgg::Average => Some(xs.iter().sum::<f64>() / n),
        EtsAgg::Sum => Some(xs.iter().sum()),
        EtsAgg::Max => xs.iter().copied().reduce(f64::max),
        EtsAgg::Min => xs.iter().copied().reduce(f64::min),
        EtsAgg::Median => {
            xs.sort_by(f64::total_cmp);
            let k = xs.len() / 2;
            let hi = xs.get(k).copied()?;
            if xs.len() % 2 == 1 {
                Some(hi)
            } else {
                let lo = xs.get(k.checked_sub(1)?).copied()?;
                Some((lo + hi) / 2.0)
            }
        }
    }
}

/// 缺值点按已知邻点线性插补；两端用最近的已知值；全缺给 0。
fn ets_interpolate(slots: &[Option<f64>]) -> Vec<f64> {
    let n = slots.len();
    let mut out = vec![0.0; n];
    // 前向：每个位置左侧（含自身）最近的已知点
    let mut pref: Vec<Option<(usize, f64)>> = vec![None; n];
    let mut prev: Option<(usize, f64)> = None;
    for i in 0..n {
        if let Some(v) = slots[i] {
            prev = Some((i, v));
        }
        pref[i] = prev;
    }
    // 后向：右侧最近的已知点
    let mut next: Option<(usize, f64)> = None;
    for i in (0..n).rev() {
        if let Some(v) = slots[i] {
            out[i] = v;
            next = Some((i, v));
            continue;
        }
        out[i] = match (pref[i], next) {
            (Some((a, va)), Some((b, vb))) => va + (vb - va) * (i - a) as f64 / (b - a) as f64,
            (Some((_, v)), None) | (None, Some((_, v))) => v,
            (None, None) => 0.0,
        };
    }
    out
}

/// 把 values/timeline 两列整理成补齐后的等距序列。
fn ets_build_series(values: &Arg, timeline: &Arg, opts: &EtsOpts) -> Result<EtsSeries, String> {
    let va = ets_cells(values);
    let ta = ets_cells(timeline);
    if va.len() != ta.len() {
        return Err("#N/A".into());
    }
    if va.len() > ETS_MAX_POINTS {
        return Err("#NUM!".into());
    }
    let mut points: Vec<(f64, Option<f64>)> = Vec::with_capacity(va.len());
    for ((tv, tblk), (vv, vblk)) in ta.iter().zip(va.iter()) {
        if let Val::Err(e) = tv {
            return Err(e.clone());
        }
        if let Val::Err(e) = vv {
            return Err(e.clone());
        }
        let value = if *vblk {
            None
        } else {
            match vv {
                Val::Num(x) if x.is_finite() => Some(*x),
                Val::Num(_) => return Err("#NUM!".into()),
                _ => return Err("#VALUE!".into()),
            }
        };
        let time = if *tblk {
            // 时间戳为空的整行忽略；只有时间戳空而值在才算 #VALUE!
            if value.is_none() {
                continue;
            }
            return Err("#VALUE!".into());
        } else {
            match tv {
                Val::Num(x) if x.is_finite() => *x,
                _ => return Err("#VALUE!".into()),
            }
        };
        points.push((time, value));
    }
    points.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut times: Vec<f64> = points.iter().map(|p| p.0).collect();
    times.dedup();
    if times.len() < 2 {
        return Err("#NUM!".into());
    }
    let axis = ets_axis_detect(&times, opts.d1904).ok_or_else(|| "#NUM!".to_string())?;
    let first = times[0];
    let last = *times.last().unwrap_or(&first);
    let span = axis.position(last).ok_or_else(|| "#NUM!".to_string())?.round();
    if !(span >= 1.0 && span < ETS_MAX_POINTS as f64) {
        return Err("#NUM!".into());
    }
    let len = span as usize + 1;
    let mut slots: Vec<Option<f64>> = vec![None; len];
    // 按网格位置分组归并（points 已按时间排序）
    let mut group: Vec<f64> = Vec::new();
    let mut group_at: Option<usize> = None;
    for (t, v) in &points {
        let p = axis.position(*t).ok_or_else(|| "#NUM!".to_string())?.round();
        if !(p >= 0.0 && p < len as f64) {
            return Err("#NUM!".into());
        }
        let p = p as usize;
        if group_at != Some(p) {
            if let Some(i) = group_at {
                slots[i] = ets_aggregate(opts.agg, &mut group);
            }
            group.clear();
            group_at = Some(p);
        }
        if let Some(x) = v {
            group.push(*x);
        }
    }
    if let Some(i) = group_at {
        slots[i] = ets_aggregate(opts.agg, &mut group);
    }
    let known = slots.iter().filter(|s| s.is_some()).count();
    if known == 0 || (len - known) as f64 > ETS_MAX_MISSING * len as f64 {
        return Err("#NUM!".into());
    }
    let y = if opts.interpolate {
        ets_interpolate(&slots)
    } else {
        slots.iter().map(|s| s.unwrap_or(0.0)).collect()
    };
    let step = match axis {
        EtsAxis::Linear { step, .. } => step,
        EtsAxis::Months { .. } => (last - first) / span,
    };
    Ok(EtsSeries { y, axis, step })
}

/// 最小二乘直线 (截距, 斜率)；单点斜率 0。
fn ets_line<I: Iterator<Item = (f64, f64)> + Clone>(points: I) -> (f64, f64) {
    let (mut n, mut sx, mut sy) = (0.0, 0.0, 0.0);
    for (x, y) in points.clone() {
        n += 1.0;
        sx += x;
        sy += y;
    }
    if n == 0.0 {
        return (0.0, 0.0);
    }
    let (mx, my) = (sx / n, sy / n);
    let (mut sxy, mut sxx) = (0.0, 0.0);
    for (x, y) in points {
        sxy += (x - mx) * (y - my);
        sxx += (x - mx) * (x - mx);
    }
    let b = if sxx > 0.0 { sxy / sxx } else { 0.0 };
    (my - b * mx, b)
}

/// 去直线趋势后的残差（x = 0, 1, 2…）。
fn ets_detrend(y: &[f64]) -> Vec<f64> {
    let (a, b) = ets_line(y.iter().enumerate().map(|(i, v)| (i as f64, *v)));
    y.iter().enumerate().map(|(i, v)| v - (a + b * i as f64)).collect()
}

/// 检测到的季节长度；0 表示无季节性。
fn ets_detect_season(y: &[f64]) -> usize {
    let n = y.len();
    if n < 4 {
        return 0;
    }
    let r = ets_detrend(y);
    let var: f64 = r.iter().map(|v| v * v).sum();
    let scale: f64 = y.iter().map(|v| v * v).sum();
    if !(var.is_finite() && var > 1e-20 * scale.max(f64::MIN_POSITIVE)) {
        return 0;
    }
    let max_lag = (n / 2).min(ETS_MAX_SEASON);
    let acf_len = max_lag.saturating_add(2).min(n);
    let mut acf = vec![0.0; acf_len];
    for (k, slot) in acf.iter_mut().enumerate() {
        *slot = r.iter().skip(k).zip(r.iter()).map(|(a, b)| a * b).sum::<f64>() / var;
    }
    let bound = 2.0 / (n as f64).sqrt();
    let mut best = 0usize;
    let mut best_r = bound;
    for k in 2..=max_lag {
        let (Some(&prev), Some(&here)) = (acf.get(k - 1), acf.get(k)) else { break };
        let next = acf.get(k + 1).copied().unwrap_or(f64::NEG_INFINITY);
        if here > prev && here >= next && here > best_r {
            best = k;
            best_r = here;
        }
    }
    best
}

/// 初始状态：水平、趋势与 m 个季节位（无季节时为空）。
struct EtsInit {
    level: f64,
    trend: f64,
    season: Vec<f64>,
}

/// 初始状态（Hyndman et al. 2008 §2.6.1）。
fn ets_initial(y: &[f64], m: usize) -> EtsInit {
    let n = y.len();
    let mut season = vec![0.0; m];
    if m >= 2 {
        if n >= 2 * m {
            // 前几个季节做经典分解：中心移动平均作趋势，季节指数取位置均值
            let len = n.min(4 * m).max(2 * m).min(n);
            let w = &y[..len];
            let mut prefix = vec![0.0; w.len() + 1];
            for (i, v) in w.iter().enumerate() {
                prefix[i + 1] = prefix[i] + v;
            }
            let h = m / 2;
            let mut totals = vec![0.0; m];
            let mut counts = vec![0usize; m];
            for t in h..w.len().saturating_sub(h) {
                let ma = if m % 2 == 1 {
                    (prefix[t + h + 1] - prefix[t - h]) / m as f64
                } else {
                    let ends = w[t - h] + w[t + h];
                    ((prefix[t + h] - prefix[t - h + 1]) + ends / 2.0) / m as f64
                };
                totals[t % m] += w[t] - ma;
                counts[t % m] += 1;
            }
            for j in 0..m {
                season[j] = if counts[j] > 0 { totals[j] / counts[j] as f64 } else { 0.0 };
            }
        } else {
            // 不足两个季节：直线残差按位置归并
            let r = ets_detrend(y);
            let mut counts = vec![0usize; m];
            for (t, v) in r.iter().enumerate() {
                season[t % m] += v;
                counts[t % m] += 1;
            }
            for j in 0..m {
                if counts[j] > 0 {
                    season[j] /= counts[j] as f64;
                }
            }
        }
        let mean: f64 = season.iter().sum::<f64>() / m as f64;
        for s in &mut season {
            *s -= mean;
        }
    }
    let k = n.min(ETS_INIT_POINTS);
    let adjusted = (0..k).map(|t| {
        let s = if m >= 2 { season.get(t % m).copied().unwrap_or(0.0) } else { 0.0 };
        ((t + 1) as f64, y[t] - s)
    });
    let (level, trend) = ets_line(adjusted);
    EtsInit { level, trend, season }
}

struct EtsState {
    level: f64,
    trend: f64,
    season: Vec<f64>,
    sse: f64,
}

/// 跑一遍滤波；给 `errors` 时同时收集一步误差。
fn ets_filter(y: &[f64], init: &EtsInit, p: [f64; 3], mut errors: Option<&mut Vec<f64>>) -> EtsState {
    let [alpha, beta, gamma] = p;
    let m = init.season.len();
    let (mut l, mut b) = (init.level, init.trend);
    let mut season = init.season.clone();
    let mut sse = 0.0;
    for (t, &v) in y.iter().enumerate() {
        let s = if m > 0 { season.get(t % m).copied().unwrap_or(0.0) } else { 0.0 };
        let e = v - (l + b + s);
        if m > 0 {
            if let Some(slot) = season.get_mut(t % m) {
                *slot = s + gamma * e;
            }
        }
        l += b + alpha * e;
        b += alpha * beta * e;
        sse += e * e;
        if let Some(errs) = errors.as_mut() {
            errs.push(e);
        }
    }
    EtsState { level: l, trend: b, season, sse }
}

fn ets_clamp(p: [f64; 3], active: usize) -> [f64; 3] {
    let mut q = [0.0; 3];
    for (i, v) in q.iter_mut().enumerate() {
        *v = if i < active { p[i].clamp(0.0, 1.0) } else { 0.0 };
    }
    q
}

/// 在 [0,1] 上最小化一步误差平方和：粗网格定位 + Nelder-Mead 单纯形（盒约束）。
fn ets_optimise(y: &[f64], init: &EtsInit) -> [f64; 3] {
    let active = if init.season.is_empty() { 2 } else { 3 };
    let objective = |p: [f64; 3]| -> f64 {
        let sse = ets_filter(y, init, ets_clamp(p, active), None).sse;
        if sse.is_finite() { sse } else { f64::INFINITY }
    };
    // 粗网格
    const GRID: [f64; 5] = [0.05, 0.25, 0.5, 0.75, 0.95];
    let mut best = ([0.5, 0.1, 0.1], f64::INFINITY);
    let gs: &[f64] = if active == 3 { &GRID[..] } else { &GRID[..1] };
    for &a in &GRID {
        for &b in &GRID {
            for &g in gs {
                let p = ets_clamp([a, b, g], active);
                let v = objective(p);
                if v < best.1 {
                    best = (p, v);
                }
            }
        }
    }
    // 单纯形：最佳网格点 + 各维 ±0.1
    let mut simplex: Vec<([f64; 3], f64)> = Vec::with_capacity(active + 1);
    simplex.push(best);
    for i in 0..active {
        let mut p = best.0;
        p[i] = if p[i] > 0.5 { p[i] - 0.1 } else { p[i] + 0.1 };
        let p = ets_clamp(p, active);
        simplex.push((p, objective(p)));
    }
    let lerp = |a: [f64; 3], b: [f64; 3], t: f64| -> [f64; 3] {
        let mut o = [0.0; 3];
        for i in 0..3 {
            o[i] = a[i] + t * (b[i] - a[i]);
        }
        ets_clamp(o, active)
    };
    for _ in 0..ETS_NM_ITERS {
        simplex.sort_by(|a, b| a.1.total_cmp(&b.1));
        let lo = simplex[0];
        let hi = simplex[simplex.len() - 1];
        let second = simplex[simplex.len() - 2].1;
        let size = simplex
            .iter()
            .map(|s| {
                s.0.iter()
                    .zip(lo.0.iter())
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0, f64::max)
            })
            .fold(0.0, f64::max);
        if (hi.1 - lo.1).abs() <= 1e-12 * lo.1.abs() + 1e-300 || size < 1e-7 {
            break;
        }
        let k = (simplex.len() - 1).max(1) as f64;
        let mut c = [0.0; 3];
        for s in simplex.iter().take(simplex.len() - 1) {
            for i in 0..3 {
                c[i] += s.0[i] / k;
            }
        }
        let reflected = lerp(c, hi.0, -1.0);
        let fr = objective(reflected);
        let replace = if fr < lo.1 {
            let expanded = lerp(c, hi.0, -2.0);
            let fe = objective(expanded);
            Some(if fe < fr { (expanded, fe) } else { (reflected, fr) })
        } else if fr < second {
            Some((reflected, fr))
        } else {
            let contracted = lerp(c, hi.0, 0.5);
            let fc = objective(contracted);
            if fc < hi.1 { Some((contracted, fc)) } else { None }
        };
        match replace {
            Some(v) => {
                if let Some(last) = simplex.last_mut() {
                    *last = v;
                }
            }
            None => {
                for s in simplex.iter_mut().skip(1) {
                    let p = lerp(lo.0, s.0, 0.5);
                    *s = (p, objective(p));
                }
            }
        }
    }
    simplex.sort_by(|a, b| a.1.total_cmp(&b.1));
    ets_clamp(simplex.first().map_or(best.0, |s| s.0), active)
}

/// 拟合结果。
struct EtsFit {
    alpha: f64,
    beta: f64,
    gamma: f64,
    m: usize,
    n: usize,
    state: EtsState,
    errors: Vec<f64>,
}

fn ets_fit(y: &[f64], m: usize) -> EtsFit {
    let m = if m >= 2 { m } else { 0 };
    let init = ets_initial(y, m);
    let p = ets_optimise(y, &init);
    let mut errors = Vec::with_capacity(y.len());
    let state = ets_filter(y, &init, p, Some(&mut errors));
    EtsFit { alpha: p[0], beta: p[1], gamma: p[2], m, n: y.len(), state, errors }
}

impl EtsFit {
    /// 末点之后 k 步的预测（k 可小数，需插值时由调用方处理）。
    fn at(&self, k: f64) -> f64 {
        let s = if self.m > 0 {
            let idxf = ((self.n as f64 - 1.0) + k).rem_euclid(self.m as f64);
            let idx = if idxf >= self.m as f64 { 0 } else { idxf as usize };
            self.state.season.get(idx).copied().unwrap_or(0.0)
        } else {
            0.0
        };
        self.state.level + k * self.state.trend + s
    }

    /// h 步（可小数）点预测。
    fn forecast(&self, h: f64) -> f64 {
        let lo = h.floor();
        let a = self.at(lo);
        if h == lo { a } else { a + (h - lo) * (self.at(lo + 1.0) - a) }
    }

    /// h 步预测误差的标准差。
    fn forecast_sd(&self, h: f64) -> f64 {
        let sigma2 = self.state.sse / self.n.max(1) as f64;
        let k = h.ceil().max(1.0) - 1.0;
        let (a, b, g) = (self.alpha, self.alpha * self.beta, self.gamma);
        let mut sum = k * a * a + a * b * k * (k + 1.0) + b * b * k * (k + 1.0) * (2.0 * k + 1.0) / 6.0;
        if self.m > 0 {
            let m = self.m as f64;
            let q = (k / m).floor();
            sum += 2.0 * g * (q * a + b * m * q * (q + 1.0) / 2.0) + g * g * q;
        }
        (sigma2 * (1.0 + sum)).max(0.0).sqrt()
    }
}

struct EtsPrepared {
    series: EtsSeries,
    m: usize,
}

fn ets_prepare(args: &[Arg], values_idx: usize, timeline_idx: usize, opts: EtsOpts) -> Result<EtsPrepared, String> {
    let (Some(values), Some(timeline)) = (args.get(values_idx), args.get(timeline_idx)) else {
        return Err("#VALUE!".into());
    };
    let series = ets_build_series(values, timeline, &opts)?;
    let m = match opts.season {
        EtsSeason::Detect => ets_detect_season(&series.y),
        EtsSeason::None => 0,
        EtsSeason::Fixed(m) => m,
    };
    Ok(EtsPrepared { series, m })
}

fn ets_options(
    args: &[Arg],
    season_at: Option<usize>,
    completion_at: usize,
    agg_at: usize,
    d1904: bool,
) -> Result<EtsOpts, String> {
    Ok(EtsOpts {
        season: match season_at {
            Some(i) => ets_season_arg(args, i)?,
            None => EtsSeason::Detect,
        },
        interpolate: ets_completion_arg(args, completion_at)?,
        agg: ets_agg_arg(args, agg_at)?,
        d1904,
    })
}

fn ets_val(x: f64) -> Val {
    if x.is_finite() { Val::Num(x) } else { Val::Err("#NUM!".into()) }
}

fn ets_forecast(args: &[Arg], d1904: bool) -> Result<Val, String> {
    let target = ets_num(&args[0].scalar())?;
    let opts = ets_options(args, Some(3), 4, 5, d1904)?;
    let p = ets_prepare(args, 1, 2, opts)?;
    let h = p.series.horizon(target)?;
    Ok(ets_val(ets_fit(&p.series.y, p.m).forecast(h)))
}

fn ets_confint(args: &[Arg], d1904: bool) -> Result<Val, String> {
    let target = ets_num(&args[0].scalar())?;
    let level = match args.get(3) {
        Some(a) => ets_num(&a.scalar())?,
        None => 0.95,
    };
    if !(level > 0.0 && level < 1.0) {
        return Err("#NUM!".into());
    }
    let opts = ets_options(args, Some(4), 5, 6, d1904)?;
    let p = ets_prepare(args, 1, 2, opts)?;
    let h = p.series.horizon(target)?;
    let z = stat_normsinv((1.0 + level) / 2.0);
    Ok(ets_val(z * ets_fit(&p.series.y, p.m).forecast_sd(h)))
}

fn ets_seasonality(args: &[Arg], d1904: bool) -> Result<Val, String> {
    let opts = ets_options(args, None, 2, 3, d1904)?;
    let p = ets_prepare(args, 0, 1, opts)?;
    Ok(Val::Num(p.m as f64))
}

fn ets_stat(args: &[Arg], d1904: bool) -> Result<Val, String> {
    let raw = ets_num(&args[2].scalar())?;
    let kind = raw.trunc();
    if !(1.0..9.0).contains(&kind) {
        return Err("#NUM!".into());
    }
    let kind = kind as u8;
    let opts = ets_options(args, Some(3), 4, 5, d1904)?;
    let p = ets_prepare(args, 0, 1, opts)?;
    if kind == 8 {
        return Ok(ets_val(p.series.step));
    }
    let y = &p.series.y;
    let f = ets_fit(y, p.m);
    let n = f.errors.len().max(1) as f64;
    let mae = f.errors.iter().map(|e| e.abs()).sum::<f64>() / n;
    let v = match kind {
        1 => f.alpha,
        2 => f.beta,
        3 => f.gamma,
        4 => {
            // MASE：一步误差均值 / 朴素预测（相邻差绝对值）均值
            let diffs: Vec<f64> = y.windows(2).map(|w| (w[1] - w[0]).abs()).collect();
            let d = diffs.iter().sum::<f64>() / diffs.len().max(1) as f64;
            if d == 0.0 {
                return Err("#DIV/0!".into());
            }
            mae / d
        }
        5 => {
            // SMAPE：只统计分母非零的点
            let mut sum = 0.0;
            let mut cnt = 0usize;
            for (v, e) in y.iter().zip(&f.errors) {
                let denom = (v.abs() + (v - e).abs()) / 2.0;
                if denom > 0.0 {
                    sum += e.abs() / denom;
                    cnt += 1;
                }
            }
            sum / cnt.max(1) as f64
        }
        6 => mae,
        7 => (f.errors.iter().map(|e| e * e).sum::<f64>() / n).sqrt(),
        _ => return Err("#NUM!".into()),
    };
    Ok(ets_val(v))
}

/// v0.425 入口：FORECAST.ETS 族四枚（参数个数按 Excel 各自的最小/最大实参）。
fn eval_forecast_ets(name: &str, args: &[Arg], d1904: bool) -> Val {
    let res = match name {
        "FORECAST.ETS" => {
            if args.len() < 3 || args.len() > 6 {
                Err("#VALUE!".to_string())
            } else {
                ets_forecast(args, d1904)
            }
        }
        "FORECAST.ETS.CONFINT" => {
            if args.len() < 3 || args.len() > 7 {
                Err("#VALUE!".to_string())
            } else {
                ets_confint(args, d1904)
            }
        }
        "FORECAST.ETS.SEASONALITY" => {
            if args.len() < 2 || args.len() > 4 {
                Err("#VALUE!".to_string())
            } else {
                ets_seasonality(args, d1904)
            }
        }
        "FORECAST.ETS.STAT" => {
            if args.len() < 3 || args.len() > 6 {
                Err("#VALUE!".to_string())
            } else {
                ets_stat(args, d1904)
            }
        }
        _ => Err("#VALUE!".to_string()),
    };
    match res {
        Ok(v) => v,
        Err(e) => Val::Err(e),
    }
}

fn conv_find_unit(name: &str) -> Option<&'static (&'static [&'static str], ConvDim, f64, ConvPre)> {
    CONV_UNITS.iter().find(|(names, _, _, _)| names.contains(&name))
}

/// 解析 CONVERT 单位名 →（维度、系数、前缀乘数、组首名）；精确命中优先于前缀。
fn conv_resolve(name: &str) -> Option<(ConvDim, f64, f64, &'static str)> {
    let name = name.replace("^2", "2").replace("^3", "3");
    if let Some((names, dim, factor, _)) = conv_find_unit(&name) {
        return Some((*dim, *factor, 1.0, names[0]));
    }
    for (p, f) in CONV_BIN_PREFIXES {
        if let Some(rest) = name.strip_prefix(p) {
            if let Some((names, dim, factor, ConvPre::Bin)) = conv_find_unit(rest) {
                return Some((*dim, *factor, *f, names[0]));
            }
        }
    }
    for (p, f) in CONV_SI_PREFIXES {
        if let Some(rest) = name.strip_prefix(p) {
            if let Some((names, dim, factor, pre)) = conv_find_unit(rest) {
                match pre {
                    ConvPre::Si(pow) => return Some((*dim, *factor, f.powi(*pow), names[0])),
                    ConvPre::Bin => return Some((*dim, *factor, *f, names[0])),
                    ConvPre::No => {}
                }
            }
        }
    }
    None
}

fn conv_to_kelvin(name: &str, x: f64) -> f64 {
    match name {
        "C" | "cel" => x + 273.15,
        "F" | "fah" => (x - 32.0) * 5.0 / 9.0 + 273.15,
        "Rank" => x * 5.0 / 9.0,
        "Reau" => x * 1.25 + 273.15,
        _ => x,
    }
}

fn conv_from_kelvin(name: &str, k: f64) -> f64 {
    match name {
        "C" | "cel" => k - 273.15,
        "F" | "fah" => (k - 273.15) * 9.0 / 5.0 + 32.0,
        "Rank" => k * 9.0 / 5.0,
        "Reau" => (k - 273.15) / 1.25,
        _ => k,
    }
}

/// v0.421 CONVERT(number, from_unit, to_unit)：未知单位或跨维度 #N/A，温度走开尔文中转。
fn eval_convert(args: &[Arg]) -> Val {
    let x = args.get(0).map(|a| a.scalar().as_num()).unwrap_or(0.0);
    let from = args.get(1).map(|a| a.scalar().text()).unwrap_or_default();
    let to = args.get(2).map(|a| a.scalar().text()).unwrap_or_default();
    let (fdim, ffac, fmul, fname) = match conv_resolve(&from) {
        Some(v) => v, None => return Val::Err("#N/A".into()),
    };
    let (tdim, tfac, tmul, tname) = match conv_resolve(&to) {
        Some(v) => v, None => return Val::Err("#N/A".into()),
    };
    if fdim != tdim {
        return Val::Err("#N/A".into());
    }
    if fdim == ConvDim::Temperature {
        if fname == tname && fmul == tmul {
            return Val::Num(x);
        }
        let k = conv_to_kelvin(fname, x * fmul);
        return Val::Num(conv_from_kelvin(tname, k) / tmul);
    }
    Val::Num(x * ffac * fmul / (tfac * tmul))
}

/// SUMIF/COUNTIF 的条件判定：支持 > >= < <= <> = 与裸值相等。
/// v0.358 条件比较；v0.428 对齐 Excel 口径（COUNTIF/SUMIF/COUNTIFS/SUMIFS/AVERAGEIF(S)/
/// MAXIFS/MINIFS 与命令层 sheet.filter 共用）；v0.431 补日期字符串条件：
/// ① 通配符 `*` `?` 与 `~` 转义（复用 database_wildcard_match，`=`/`<>` 与裸条件有效）；
/// ② 文本比较一律不区分大小写；
/// ③ 逻辑条件 TRUE/FALSE 匹配逻辑格；
/// ④ 文本条件的 > >= < <= 走字典序（不区分大小写），非文本格不参与；
/// ⑤ 数字/日期条件匹配数字格（数值比）；数字文本格与日期文本格按同口径参与（LibreOffice 同口径，
///    纯文本格不参与——Excel 更严格，这里如实放宽并记边界）；
/// ⑥ 空条件（"" 或 "="）匹配空白格（blank=true），真 0 不算；
/// ⑦ 日期字符串条件按当前工作簿日期系统（d1904）解析为序列号后参与数字/序比较。
fn criteria_matches(v: &Val, crit: &str, d1904: bool) -> bool {
    criteria_matches_blank(v, crit, false, d1904)
}

fn criteria_matches_blank(v: &Val, crit: &str, blank: bool, d1904: bool) -> bool {
    let c = crit.trim();
    for op in [">=", "<=", "<>", ">", "<", "="] {
        if let Some(rest) = c.strip_prefix(op) {
            let rhs = rest.trim();
            return match op {
                "<>" => !criteria_eq(v, rhs, blank, d1904),
                "=" => criteria_eq(v, rhs, blank, d1904),
                _ => criteria_ord(v, op, rhs, d1904),
            };
        }
    }
    criteria_eq(v, c, blank, d1904)
}

/// Excel 条件里的日期字符串 → 序列号（按工作簿日期系统）。
/// 优先复用 DATEVALUE 解析（yyyy-mm-dd / yyyy/mm/dd / m/d/yyyy），
/// 另支持两位年 m/d/yy / yy-m-d 与英文月名 d-mmm-yy(yy)、mmm d, yyyy。
fn criteria_date_serial(rhs: &str, d1904: bool) -> Option<f64> {
    let t = rhs.trim();
    if t.is_empty() || t.contains('*') || t.contains('?') {
        return None;
    }
    if let Some(v) = value_parse_date(t, d1904) {
        return Some(v);
    }
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let two_year = |y: i32| if y < 30 { 2000 + y } else { 1900 + y };
    let sep = if t.contains('/') {
        Some('/')
    } else if t.contains('-') {
        Some('-')
    } else {
        None
    };
    if let Some(sep) = sep {
        let p: Vec<&str> = t.split(sep).collect();
        if p.len() == 3 {
            let all_digits = p.iter().all(|x| !x.is_empty() && x.chars().all(|c| c.is_ascii_digit()));
            if all_digits {
                let a: i32 = p[0].parse().ok()?;
                let b: u32 = p[1].parse().ok()?;
                let c: i32 = p[2].parse().ok()?;
                let (y, m, d) = if p[0].len() == 2 {
                    (two_year(a), b, c as u32)
                } else if p[2].len() == 2 {
                    (two_year(c), a as u32, b)
                } else {
                    return None;
                };
                return ymd_to_serial(y, m, d, d1904);
            }
            if let Some(mi) = MONTHS.iter().position(|&mo| p[1].eq_ignore_ascii_case(mo)) {
                let d: u32 = p[0].parse().ok()?;
                let y = if p[2].len() == 4 {
                    p[2].parse::<i32>().ok()?
                } else if p[2].len() == 2 {
                    two_year(p[2].parse::<i32>().ok()?)
                } else {
                    return None;
                };
                return ymd_to_serial(y, mi as u32 + 1, d, d1904);
            }
        }
    }
    let parts: Vec<&str> = t.split(|ch: char| ch == ' ' || ch == ',').filter(|s| !s.is_empty()).collect();
    if parts.len() >= 3 {
        if let Some(mi) = MONTHS.iter().position(|&mo| parts[0].eq_ignore_ascii_case(mo)) {
            let d: u32 = parts[1].parse().ok()?;
            let ys = parts[2];
            let y = if ys.len() == 4 {
                ys.parse::<i32>().ok()?
            } else if ys.len() == 2 {
                two_year(ys.parse::<i32>().ok()?)
            } else {
                return None;
            };
            return ymd_to_serial(y, mi as u32 + 1, d, d1904);
        }
    }
    None
}

/// Excel 条件文本长度口径：单条件对文本 >255 字符报 #VALUE!；多条件对截断前 255 字符。
fn criteria_limit(crit: &str, single: bool) -> Result<String, ()> {
    if crit.chars().count() <= 255 {
        return Ok(crit.to_string());
    }
    if single {
        Err(())
    } else {
        Ok(crit.chars().take(255).collect())
    }
}

/// 等值口径：通配符、数字、日期、逻辑值、文本（不区分大小写）与空条件。
fn criteria_eq(v: &Val, rhs: &str, blank: bool, d1904: bool) -> bool {
    if rhs.is_empty() {
        return blank || matches!(v, Val::Str(s) if s.is_empty());
    }
    if rhs.contains('*') || rhs.contains('?') {
        // 通配符只对文本格有效；数字格按 Excel 类型序不参与
        return matches!(v, Val::Str(_)) && database_wildcard_match(&v.text(), rhs);
    }
    if let Ok(num) = rhs.parse::<f64>() {
        return match v {
            Val::Num(x) => (x - num).abs() < 1e-9,
            Val::Str(s) => s.trim().eq_ignore_ascii_case(rhs.trim()),
            _ => false,
        };
    }
    if let Some(num) = criteria_date_serial(rhs, d1904) {
        return match v {
            Val::Num(x) => (x - num).abs() < 1e-9,
            Val::Str(s) => {
                let st = s.trim();
                if st.eq_ignore_ascii_case(rhs.trim()) {
                    return true;
                }
                st.parse::<f64>()
                    .or_else(|_| criteria_date_serial(st, d1904).ok_or(()))
                    .map(|x| (x - num).abs() < 1e-9)
                    .unwrap_or(false)
            }
            _ => false,
        };
    }
    let rl = rhs.to_ascii_lowercase();
    match v {
        Val::Bool(b) => rl == if *b { "true" } else { "false" },
        Val::Str(s) => s.trim().to_ascii_lowercase() == rl,
        _ => false,
    }
}

/// 序口径：数字/日期条件只对数字格与可解析为数字/日期的文本格；其余文本条件走字典序。
fn criteria_ord(v: &Val, op: &str, rhs: &str, d1904: bool) -> bool {
    if rhs.is_empty() {
        return false;
    }
    let date_rhs = rhs.parse::<f64>().is_err();
    let num = match rhs.parse::<f64>() {
        Ok(n) => n,
        Err(_) => match criteria_date_serial(rhs, d1904) {
            Some(n) => n,
            None => {
                // 文本字典序（不区分大小写）；数字/逻辑/错误格不参与文本比较
                let s = match v {
                    Val::Str(s) => s.trim().to_ascii_lowercase(),
                    _ => return false,
                };
                let b = rhs.to_ascii_lowercase();
                return match op {
                    ">=" => s >= b,
                    "<=" => s <= b,
                    ">" => s > b,
                    _ => s < b,
                };
            }
        },
    };
    let a = match v {
        Val::Num(x) => *x,
        Val::Str(s) => {
            let st = s.trim();
            match st.parse::<f64>().or_else(|_| {
                if date_rhs {
                    criteria_date_serial(st, d1904).ok_or(())
                } else {
                    Err(())
                }
            }) {
                Ok(x) => x,
                Err(_) => return false,
            }
        }
        _ => return false,
    };
    match op {
        ">=" => a >= num,
        "<=" => a <= num,
        ">" => a > num,
        _ => a < num,
    }
}

/// v0.417：数据库条件比较。支持 =、<>、>、>=、<、<=、*、? 与 ~ 转义；
/// 文本比较不区分大小写，空白条件格表示不限制。
/// v0.431：日期字符串条件按工作簿日期系统解析为序列号后参与数值比较。
fn database_criterion_matches(value: &Val, criterion: &Val, d1904: bool) -> Result<bool, String> {
    if matches!(criterion, Val::Err(_)) {
        return Err(criterion.text());
    }
    let crit = criterion.text();
    let crit = crit.trim();
    if crit.is_empty() {
        return Ok(true);
    }
    let (op, rhs) = if let Some(rest) = crit.strip_prefix(">=") {
        (">=", rest.trim())
    } else if let Some(rest) = crit.strip_prefix("<=") {
        ("<=", rest.trim())
    } else if let Some(rest) = crit.strip_prefix("<>") {
        ("<>", rest.trim())
    } else if let Some(rest) = crit.strip_prefix('>') {
        (">", rest.trim())
    } else if let Some(rest) = crit.strip_prefix('<') {
        ("<", rest.trim())
    } else if let Some(rest) = crit.strip_prefix('=') {
        ("=", rest.trim())
    } else {
        ("=", crit)
    };
    if matches!(value, Val::Err(_)) {
        return Ok(false);
    }
    if rhs.contains('*') || rhs.contains('?') {
        let matched = database_wildcard_match(&value.text(), rhs);
        return Ok(match op {
            "<>" => !matched,
            "=" => matched,
            _ => false,
        });
    }
    let rhs_num = rhs.parse::<f64>().ok().or_else(|| criteria_date_serial(rhs, d1904));
    if let Some(b) = rhs_num {
        let a = database_numeric(value).ok().or_else(|| match value {
            Val::Str(s) => criteria_date_serial(s.trim(), d1904),
            _ => None,
        });
        if let Some(a) = a {
            return Ok(match op {
                "=" => a == b,
                "<>" => a != b,
                ">" => a > b,
                ">=" => a >= b,
                "<" => a < b,
                "<=" => a <= b,
                _ => false,
            });
        }
        // 日期条件不对纯文本格做字典序比较（不等号仍为真）
        if rhs.parse::<f64>().is_err() {
            return Ok(op == "<>");
        }
    }
    let a = value.text().to_lowercase();
    let b = rhs.to_lowercase();
    Ok(match op {
        "=" => a == b,
        "<>" => a != b,
        ">" => a > b,
        ">=" => a >= b,
        "<" => a < b,
        "<=" => a <= b,
        _ => false,
    })
}

fn database_numeric(value: &Val) -> Result<f64, ()> {
    match value {
        Val::Num(n) if n.is_finite() => Ok(*n),
        Val::Str(s) => s.trim().parse::<f64>().map_err(|_| ()),
        _ => Err(()),
    }
}

/// Excel 通配符：* 匹配任意长度，? 匹配单字符，~*、~?、~~ 表示字面量。
fn database_wildcard_match(value: &str, pattern: &str) -> bool {
    let text: Vec<char> = value.to_lowercase().chars().collect();
    let pat: Vec<char> = pattern.to_lowercase().chars().collect();
    let mut memo = vec![vec![None; pat.len() + 1]; text.len() + 1];
    fn go(i: usize, j: usize, text: &[char], pat: &[char], memo: &mut [Vec<Option<bool>>]) -> bool {
        if let Some(v) = memo[i][j] {
            return v;
        }
        let result = if j == pat.len() {
            i == text.len()
        } else if pat[j] == '*' {
            go(i, j + 1, text, pat, memo) || (i < text.len() && go(i + 1, j, text, pat, memo))
        } else if j + 1 < pat.len() && pat[j] == '~' {
            i < text.len() && text[i] == pat[j + 1] && go(i + 1, j + 2, text, pat, memo)
        } else if pat[j] == '?' {
            i < text.len() && go(i + 1, j + 1, text, pat, memo)
        } else {
            i < text.len() && text[i] == pat[j] && go(i + 1, j + 1, text, pat, memo)
        };
        memo[i][j] = Some(result);
        result
    }
    go(0, 0, &text, &pat, &mut memo)
}

fn database_field_index(database: &RangeVal, field: &Val) -> Result<usize, String> {
    if database.cols == 0 {
        return Err("#VALUE!".into());
    }
    if let Val::Num(n) = field {
        let idx = n.trunc();
        if n.fract() == 0.0 && (1.0..=database.cols as f64).contains(&idx) {
            return Ok(idx as usize - 1);
        }
    }
    if let Val::Str(name) = field {
        let wanted = name.trim().to_lowercase();
        for col in 0..database.cols {
            if database.at(0, col).map(|v| v.text().trim().to_lowercase()) == Some(wanted.clone()) {
                return Ok(col);
            }
        }
    }
    Err("#VALUE!".into())
}

/// 返回命中记录的 0 基行号。条件区首行是字段名；多行之间 OR，同一行多列 AND。
fn database_matching_rows(database: &RangeVal, criteria: &RangeVal, d1904: bool) -> Result<Vec<usize>, String> {
    if database.rows == 0 || criteria.rows == 0 || criteria.cols == 0 {
        return Err("#VALUE!".into());
    }
    let mut rules: Vec<(usize, usize)> = Vec::new(); // (条件区列, 数据库列)
    for c in 0..criteria.cols {
        let header = criteria.at(0, c).cloned().unwrap_or(Val::Num(0.0));
        if criteria.blanks.get(c).copied().unwrap_or(false) || matches!(header, Val::Str(ref s) if s.trim().is_empty()) {
            continue;
        }
        let field_idx = database_field_index(database, &header)?;
        rules.push((c, field_idx));
    }
    let mut out = Vec::new();
    for database_row in 1..database.rows {
        let mut record_matched = false;
        for criteria_row in 1..criteria.rows {
            let start = criteria_row * criteria.cols;
            let blank_row = criteria.blanks.get(start..start + criteria.cols).unwrap_or(&[]).iter().all(|b| *b);
            if blank_row {
                continue;
            }
            let mut matched = true;
            for (criteria_col, field_idx) in &rules {
                if criteria.blanks.get(criteria_row * criteria.cols + criteria_col).copied().unwrap_or(false) {
                    continue;
                }
                let criterion = criteria.at(criteria_row, *criteria_col).cloned().unwrap_or(Val::Num(0.0));
                if !database_criterion_matches(database.at(database_row, *field_idx).unwrap_or(&Val::Num(0.0)), &criterion, d1904)? {
                    matched = false;
                    break;
                }
            }
            if matched {
                record_matched = true;
                break;
            }
        }
        if record_matched {
            out.push(database_row);
        }
    }
    Ok(out)
}

fn eval_database_function(name: &str, args: &[Arg], d1904: bool) -> Val {
    if args.len() != 3 {
        return Val::Err("#VALUE!".into());
    }
    let (database, criteria) = match (&args[0], &args[2]) {
        (Arg::Range(db), Arg::Range(cr)) => (db, cr),
        _ => return Val::Err("#VALUE!".into()),
    };
    let field_idx = match database_field_index(database, &args[1].scalar()) {
        Ok(v) => v,
        Err(e) => return Val::Err(e),
    };
    let rows = match database_matching_rows(database, criteria, d1904) {
        Ok(v) => v,
        Err(e) => return Val::Err(e),
    };
    let values: Vec<Val> = rows.iter().map(|r| database.at(*r, field_idx).cloned().unwrap_or(Val::Num(0.0))).collect();
    match name {
        "DCOUNT" => Val::Num(rows.iter().filter(|row| {
            !database.blanks.get(**row * database.cols + field_idx).copied().unwrap_or(false)
                && matches!(database.at(**row, field_idx), Some(Val::Num(_)))
        }).count() as f64),
        "DCOUNTA" => Val::Num(rows.iter().filter(|row| {
            !database.blanks.get(**row * database.cols + field_idx).copied().unwrap_or(false)
        }).count() as f64),
        "DGET" => {
            if values.is_empty() {
                Val::Err("#VALUE!".into())
            } else if values.len() > 1 {
                Val::Err("#NUM!".into())
            } else {
                values[0].clone()
            }
        }
        // v0.420：DPRODUCT/DVAR/DVARP/DSTDEV/DSTDEVP 与既有聚合共用条件命中与数字格提取。
        "DSUM" | "DAVERAGE" | "DMAX" | "DMIN" | "DPRODUCT" | "DVAR" | "DVARP" | "DSTDEV" | "DSTDEVP" => {
            let mut nums = Vec::new();
            for (row, value) in rows.iter().zip(values.iter()) {
                if let Val::Err(e) = value {
                    return Val::Err(e.clone());
                }
                if matches!(value, Val::Num(n) if !database.blanks.get(*row * database.cols + field_idx).copied().unwrap_or(false)) {
                    nums.push(value.as_num());
                }
            }
            match name {
                "DSUM" => Val::Num(nums.iter().sum()),
                "DAVERAGE" if nums.is_empty() => Val::Err("#DIV/0!".into()),
                "DAVERAGE" => Val::Num(nums.iter().sum::<f64>() / nums.len() as f64),
                "DMAX" => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::NEG_INFINITY, f64::max) }),
                "DMIN" => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::INFINITY, f64::min) }),
                "DPRODUCT" => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().product() }),
                "DVAR" | "DVARP" | "DSTDEV" | "DSTDEVP" => {
                    let sample = matches!(name, "DVAR" | "DSTDEV");
                    let n = nums.len() as f64;
                    if n < if sample { 2.0 } else { 1.0 } {
                        return Val::Err("#DIV/0!".into());
                    }
                    let mean = nums.iter().sum::<f64>() / n;
                    let ss = nums.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>();
                    let v = ss / if sample { n - 1.0 } else { n };
                    Val::Num(if matches!(name, "DSTDEV" | "DSTDEVP") { v.sqrt() } else { v })
                }
                _ => unreachable!(),
            }
        }
        _ => unreachable!(),
    }
}

/// v0.428：区域里的 SUBTOTAL/AGGREGATE 公式格（嵌套小计）识别，聚合时剔除避免重复计数。
/// 公式文本形如 "=SUBTOTAL(9,A1:A10)"（读侧统一补 =，函数名大小写不敏感）。
fn is_nested_agg_formula(f: &str) -> bool {
    let f = f.trim().trim_start_matches('=').trim();
    let Some(i) = f.find('(') else { return false };
    let name = f[..i].trim();
    name.eq_ignore_ascii_case("SUBTOTAL") || name.eq_ignore_ascii_case("AGGREGATE")
}

fn collect_aggregate_values(args: &[Arg]) -> Vec<(Val, bool)> {    let mut out = Vec::new();
    for arg in args {
        match arg {
            Arg::Scalar(v) => out.push((v.clone(), false)),
            Arg::Range(r) => {
                for (i, v) in r.vals.iter().enumerate() {
                    out.push((v.clone(), r.blanks.get(i).copied().unwrap_or(false)));
                }
            }
        }
    }
    out
}

fn aggregate_numbers(values: &[(Val, bool)], ignore_errors: bool) -> Result<Vec<f64>, Val> {
    let mut nums = Vec::new();
    for (value, blank) in values {
        if let Val::Err(e) = value {
            if ignore_errors {
                continue;
            }
            return Err(Val::Err(e.clone()));
        }
        if !*blank {
            if let Val::Num(n) = value {
                nums.push(*n);
            }
        }
    }
    Ok(nums)
}

fn aggregate_basic(code: i32, values: &[(Val, bool)]) -> Val {
    if code == 3 {
        return Val::Num(values.iter().filter(|(_, blank)| !*blank).count() as f64);
    }
    let nums = match aggregate_numbers(values, false) {
        Ok(v) => v,
        Err(e) => return e,
    };
    if code == 2 {
        return Val::Num(nums.len() as f64);
    }
    match code {
        1 if nums.is_empty() => Val::Err("#DIV/0!".into()),
        1 => Val::Num(nums.iter().sum::<f64>() / nums.len() as f64),
        4 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::NEG_INFINITY, f64::max) }),
        5 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::INFINITY, f64::min) }),
        6 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().product() }),
        7 => var_sample(&nums).map(|v| Val::Num(v.sqrt())).unwrap_or(Val::Err("#DIV/0!".into())),
        8 => var_population(&nums).map(|v| Val::Num(v.sqrt())).unwrap_or(Val::Err("#DIV/0!".into())),
        // v0.428 修既有缺陷：SUBTOTAL 代码 9/10/11 此前误写成 VAR/VARP（9 应为 SUM、
        // 10 应为 VAR.S 样本方差、11 应为 VAR.P 总体方差，微软 SUBTOTAL 口径）。
        // CLI 断言当时也按错语义锁了自洽期望（v0.417 假绿案例，与 T.INV.2T 同型）。
        9 => Val::Num(nums.iter().sum()),
        10 => var_sample(&nums).map(Val::Num).unwrap_or(Val::Err("#DIV/0!".into())),
        11 => var_population(&nums).map(Val::Num).unwrap_or(Val::Num(0.0)),
        _ => Val::Err("#VALUE!".into()),
    }
}

fn aggregate_extended(code: i32, values: &[(Val, bool)], ignore_errors: bool, extra: Option<f64>) -> Val {
    if code == 3 {
        return Val::Num(values.iter().filter(|(_, blank)| !*blank).count() as f64);
    }
    let nums = match aggregate_numbers(values, ignore_errors) {
        Ok(v) => v,
        Err(e) => return e,
    };
    if code == 2 {
        return Val::Num(nums.len() as f64);
    }
    match code {
        1 if nums.is_empty() => Val::Err("#DIV/0!".into()),
        1 => Val::Num(nums.iter().sum::<f64>() / nums.len() as f64),
        4 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::NEG_INFINITY, f64::max) }),
        5 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().copied().fold(f64::INFINITY, f64::min) }),
        6 => Val::Num(if nums.is_empty() { 0.0 } else { nums.iter().product() }),
        7 => var_sample(&nums).map(|v| Val::Num(v.sqrt())).unwrap_or(Val::Err("#DIV/0!".into())),
        8 => var_population(&nums).map(|v| Val::Num(v.sqrt())).unwrap_or(Val::Err("#DIV/0!".into())),
        9 => Val::Num(nums.iter().sum()),
        10 => var_sample(&nums).map(Val::Num).unwrap_or(Val::Err("#DIV/0!".into())),
        11 => var_population(&nums).map(Val::Num).unwrap_or(Val::Err("#DIV/0!".into())),
        12 => median(&nums).map(Val::Num).unwrap_or(Val::Err("#NUM!".into())),
        13 => mode(&nums).map(Val::Num).unwrap_or(Val::Err("#N/A".into())),
        14 | 15 => {
            let k = extra.map(|v| v.trunc()).unwrap_or(0.0);
            if k < 1.0 || k.fract() != 0.0 {
                return Val::Err("#VALUE!".into());
            }
            let got = if code == 14 { kth_largest(&nums, k as usize) } else { kth_smallest(&nums, k as usize) };
            got.map(Val::Num).unwrap_or(Val::Err("#NUM!".into()))
        }
        16 | 17 | 18 | 19 => {
            let k = extra.unwrap_or(f64::NAN);
            if !k.is_finite() || if code == 17 || code == 19 { !(0.0..=4.0).contains(&k) || k.fract() != 0.0 } else { !(0.0..=1.0).contains(&k) } {
                return Val::Err("#NUM!".into());
            }
            if nums.is_empty() {
                return Val::Err("#NUM!".into());
            }
            let list = sorted_nums(&nums);
            let n = list.len();
            let pos = match code {
                16 => (n - 1) as f64 * k,
                17 => (n - 1) as f64 * k / 4.0,
                18 => (n + 1) as f64 * k,
                _ => (n + 1) as f64 * k / 4.0,
            };
            if matches!(code, 18 | 19) && !(1.0..=n as f64).contains(&pos) {
                return Val::Err("#NUM!".into());
            }
            let index = if matches!(code, 18 | 19) { pos - 1.0 } else { pos };
            Val::Num(interp_sorted(&list, index))
        }
        _ => Val::Err("#VALUE!".into()),
    }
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

/// v0.393：统计新函数统一「只认数字格」口径——展平后只留 Val::Num。
fn stat_nums(vals: Vec<Val>) -> Vec<f64> {
    vals.into_iter()
        .filter_map(|v| match v {
            Val::Num(n) => Some(n),
            _ => None,
        })
        .collect()
}

fn stat_nums_args(args: &[Arg]) -> Vec<f64> {
    stat_nums(args.iter().flat_map(|a| a.vals()).collect())
}

/// v0.416：AVERAGEA/MAXA/MINA 的 Excel 参数口径。
/// 直接标量：数字、数字文本与逻辑值都计入；区域：数字与逻辑值计入，文本/空白忽略。
/// 错误沿原错误码传播，不能像普通统计函数那样静默过滤。
fn collect_a_values(args: &[Arg]) -> Result<Vec<f64>, String> {
    let mut out = Vec::new();
    for arg in args {
        match arg {
            Arg::Scalar(Val::Err(e)) => return Err(e.clone()),
            Arg::Scalar(Val::Str(s)) => {
                if let Ok(v) = s.parse::<f64>() { out.push(v); }
            }
            Arg::Scalar(v) => out.push(v.as_num()),
            Arg::Range(r) => {
                for (i, v) in r.vals.iter().enumerate() {
                    if r.blanks.get(i).copied().unwrap_or(false) { continue; }
                    match v {
                        Val::Err(e) => return Err(e.clone()),
                        Val::Num(_) | Val::Bool(_) => out.push(v.as_num()),
                        Val::Str(_) => {}
                    }
                }
            }
        }
    }
    Ok(out)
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

/// Excel 序列号 → (年, 月, 日)。1900 系统：序列号 1 = 1900-01-01；
/// 1904 系统（v0.427）：序列号 0 = 1904-01-01，标准偏移 +1462 换到 1900 序
/// （1904-01-01 = 1900 系 1462，落在虚构 1900-02-29 之前段之外，偏移即完全对齐）。
/// 1900-01-01..1904-01-01 在 1904 系里是负序列号（-1461..-1），换到 1900 系
/// 1..1461 照常可解（1904 系统的最小日期就是 1900-01-01）。
/// 1899-12-31 对应 1900 系序列号 0；1900-03-01 起 = 61（跳过虚构的 2-29，故 1..59 与
/// 真实公历一致、60 之后偏移回 +1，这里用「序列号≤59 直接按 1899-12-31 加天数」实现）。
fn serial_to_ymd(serial: f64, d1904: bool) -> Option<(i32, u32, u32)> {
    let n = if d1904 {
        serial.floor() as i64 + 1462
    } else {
        serial.floor() as i64
    };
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
/// 1904 系统：1900 系结果 −1462（1904-01-01 → 0），允许负值（1900-01-01 → −1461，
/// Excel 1904 系统的最小日期）。
fn ymd_to_serial(y: i32, m: u32, d: u32, d1904: bool) -> Option<f64> {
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
    if d1904 {
        serial -= 1462;
    }
    Some(serial as f64)
}

/// v0.427：把 1904 系序列号归一到 1900 系（+1462）。财务/债券链只看天数差与年月日，
/// 归一后按 1900 口径行为不变；产出日期序列号的分支（COUPPCD/COUPNCD）出口自行减回。
fn norm_1904(serial: f64, d1904: bool) -> f64 {
    if d1904 { serial + 1462.0 } else { serial }
}

/// 序列号 → 距 1970-01-01 的 civil 天数（非法/负序列号返回 None）。
/// 判星期（(civil+4)%7，0=周日）与工作日循环用；虚构的序列号 60 会落到前一真实日。
fn serial_to_civil_days(serial: f64, d1904: bool) -> Option<i64> {
    serial_to_ymd(serial, d1904).map(|(y, m, d)| days_from_civil(y, m, d))
}

/// v0.406：WORKDAY.INTL / NETWORKDAYS.INTL 的周末口径。
/// 返回 [周日..周六] 是否为休息日；数字码 1=周六日、2=周日一…7=周五六，
/// 11=仅周日…17=仅周六；字符串按周一..周日 7 位，'1' 表示休息。
fn intl_weekend(v: Option<&Val>) -> Option<[bool; 7]> {
    let mut off = [false; 7];
    match v {
        None => {
            off[0] = true;
            off[6] = true;
        }
        Some(Val::Str(s)) => {
            let t = s.trim();
            if t.chars().count() != 7 || !t.chars().all(|c| c == '0' || c == '1') {
                return None;
            }
            for (i, c) in t.chars().enumerate() {
                if c == '1' {
                    off[(i + 1) % 7] = true; // i=0 周一 → dow=1；i=6 周日 → dow=0
                }
            }
        }
        Some(other) => {
            let code = num_strict(Some(other))?.trunc();
            if (1.0..=7.0).contains(&code) {
                let n = code as usize;
                off[(n + 5) % 7] = true;
                off[(n + 6) % 7] = true;
            } else if (11.0..=17.0).contains(&code) {
                off[(code - 11.0) as usize] = true;
            } else {
                return None;
            }
        }
    }
    Some(off)
}

/// v0.406：日期文本 → Excel 序列号；先试纯日期，再试带时间的日期串（取整数部分）。
fn date_text_serial(v: Option<&Val>, d1904: bool) -> Option<f64> {
    match v {
        Some(Val::Str(s)) => {
            let t = s.trim();
            value_parse_date(t, d1904).or_else(|| value_parse_datetime(t, d1904).map(|x| x.floor()))
        }
        _ => None,
    }
}

/// v0.406：时间文本 → 当日小数；必须含冒号，避免把纯日期串当 0 点。
fn time_text_frac(v: Option<&Val>) -> Option<f64> {
    match v {
        Some(Val::Str(s)) if s.contains(':') => value_parse_datetime(s.trim(), false).map(|x| x.fract()),
        _ => None,
    }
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

/// 财务日期函数的 (计息天数, 年分母)：0=US 30/360、1=实际/实际、2=实际/360、3=实际/365、4=欧洲 30/360。
fn finance_day_count(basis: i32, settlement: f64, maturity: f64) -> Option<(f64, f64)> {
    let (sy, sm, mut sd) = serial_to_ymd(settlement, false)?;
    let (my, mm, mut ed) = serial_to_ymd(maturity, false)?;
    if my < sy || (my == sy && (mm < sm || (mm == sm && ed <= sd))) {
        return None;
    }
    let days = match basis {
        0 | 4 => {
            let start_last = sd == 31;
            if start_last { sd = 30; }
            if basis == 0 && start_last && ed == 31 { ed = 30; }
            else if ed == 31 { ed = 30; }
            // v0.421：跨月/跨年时 mm<sm、ed<sd 合法（如 2007-11-11→2008-4-13），
            // 必须用有符号差，否则 u32 下溢 panic。
            (((my as i64 - sy as i64) * 360 + (mm as i64 - sm as i64) * 30
                + (ed as i64 - sd as i64)) as f64)
        }
        1 | 2 | 3 => (maturity.floor() - settlement.floor()),
        _ => return None,
    };
    let year_days = match basis {
        0 | 2 | 4 => 360.0,
        1 => (sy..=my).map(|y| if is_leap(y) { 366.0 } else { 365.0 }).sum::<f64>()
            / (my - sy + 1) as f64,
        3 => 365.0,
        _ => return None,
    };
    Some((days, year_days))
}

/// v0.421：财务函数的年份比例（起点>=终点按 0 计），供 AMORLINC/AMORDEGRC 首期折算。
fn finance_year_frac(basis: i32, start: f64, end: f64) -> Option<f64> {
    if end <= start {
        return Some(0.0);
    }
    finance_day_count(basis, start, end).map(|(days, year_days)| days / year_days)
}

/// 以原始锚定日/月末标志平移，避免 31 日或月末到期债券逐期回溯时日期漂移。
fn coupon_add_months_anchored(y: i32, m: u32, months: i32,
    anchor_day: u32, anchor_eom: bool) -> Option<(i32, u32, u32)> {
    let total = y as i64 * 12 + m as i64 - 1 + months as i64;
    let ny = total.div_euclid(12) as i32;
    let nm = total.rem_euclid(12) as u32 + 1;
    if !(1900..=9999).contains(&ny) { return None; }
    let last = days_in_month(ny, nm);
    Some((ny, nm, if anchor_eom { last } else { anchor_day.min(last) }))
}

/// v0.414：以到期日为锚生成结算日所在的上一/下一付息日。
fn coupon_dates(settlement: f64, maturity: f64, frequency: f64) -> Option<(f64, f64)> {
    if !(settlement.is_finite() && maturity.is_finite()) || settlement < 0.0 || settlement >= maturity
        || ![1.0, 2.0, 4.0, 12.0].contains(&frequency) { return None; }
    let (my, mm, md) = serial_to_ymd(maturity, false)?;
    let step = (12.0 / frequency) as i32;
    let mut current = (my, mm, md);
    let mut next: Option<f64> = None;
    let mut guard = 0u32;
    loop {
        let serial = ymd_to_serial(current.0, current.1, current.2, false)?;
        if serial <= settlement {
            return Some((serial, next?));
        }
        next = Some(serial);
        current = coupon_add_months_anchored(current.0, current.1, -step,
            md, md == days_in_month(my, mm))?;
        guard += 1;
        if guard > 120000 { return None; }
    }
}

/// v0.415：债券未来现金流。flows 中 exponent 以付息期为单位，amount 按 redemption 面值计。
struct BondFlows {
    dsc_over_e: f64,
    accrued: f64,
    flows: Vec<(f64, f64)>,
}

fn bond_pv(flows: &BondFlows, yld: f64, frequency: f64) -> f64 {
    let base = 1.0 + yld / frequency;
    if base <= 0.0 { return f64::NAN; }
    flows.flows.iter().map(|(exponent, amount)| {
        amount / base.powf(flows.dsc_over_e + exponent)
    }).sum::<f64>() - flows.accrued
}

fn bond_duration(flows: &BondFlows, yld: f64, frequency: f64) -> Option<f64> {
    let price = bond_pv(flows, yld, frequency);
    if !price.is_finite() || price <= 0.0 { return None; }
    let base = 1.0 + yld / frequency;
    let weighted = flows.flows.iter().map(|(exponent, amount)| {
        let years = (flows.dsc_over_e + exponent) / frequency;
        years * amount / base.powf(flows.dsc_over_e + exponent)
    }).sum::<f64>();
    Some(weighted / price)
}

/// 常规债券：以到期日锚定付息日，票息按固定频率且不修剪首末期。
fn regular_bond_flows(settlement: f64, maturity: f64, rate: f64,
    redemption: f64, frequency: f64, basis: i32) -> Option<BondFlows> {
    let (pcd, ncd) = coupon_dates(settlement, maturity, frequency)?;
    let (e, _) = finance_day_count(basis, pcd, ncd)?;
    let a = if pcd == settlement { 0.0 } else {
        finance_day_count(basis, pcd, settlement)?.0
    };
    let (dsc, _) = finance_day_count(basis, settlement, ncd)?;
    let (my, mm, md) = serial_to_ymd(maturity, false)?;
    let step = (12.0 / frequency) as i32;
    let coupon = redemption * rate / frequency;
    let mut flows = Vec::new();
    let mut date = (my, mm, md);
    let mut count = 0u32;
    loop {
        let serial = ymd_to_serial(date.0, date.1, date.2, false)?;
        if serial >= ncd {
            flows.push((count as f64, coupon + if serial == maturity { redemption } else { 0.0 }));
            count += 1;
        }
        if serial == ncd { break; }
        date = coupon_add_months_anchored(date.0, date.1, -step, md,
            md == days_in_month(my, mm))?;
        if count > 120000 { return None; }
    }
    if flows.is_empty() { return None; }
    flows.reverse();
    flows = flows.into_iter().enumerate().map(|(i, (_, amount))| (i as f64, amount)).collect();
    Some(BondFlows { dsc_over_e: dsc / e, accrued: coupon * a / e, flows })
}

/// 不规则息票：issue 与 first_coupon 界定首期，随后按 issue 的日/月末锚定生成计划。
/// 实际期数不是标准 frequency 的期按比例折算该期票息，因此可覆盖长短首末期。
fn odd_bond_flows(settlement: f64, maturity: f64, issue: f64, first_coupon: f64,
    rate: f64, redemption: f64, frequency: f64, basis: i32) -> Option<BondFlows> {
    if !(issue < first_coupon && first_coupon <= maturity && issue <= settlement && settlement < maturity)
        || !frequency.is_finite() || ![1.0, 2.0, 4.0, 12.0].contains(&frequency)
        || !(settlement.is_finite() && maturity.is_finite() && issue.is_finite() && first_coupon.is_finite())
        || !rate.is_finite() || !redemption.is_finite() || redemption <= 0.0 { return None; }
    let (iy, im, id) = serial_to_ymd(issue, false)?;
    let step = (12.0 / frequency) as i32;
    let eom = id == days_in_month(iy, im);
    let mut schedule = vec![issue, first_coupon];
    let mut date = serial_to_ymd(first_coupon, false)?;
    let mut guard = 0u32;
    loop {
        if schedule.last().copied()? == maturity { break; }
        date = coupon_add_months_anchored(date.0, date.1, step, id, eom)?;
        let serial = ymd_to_serial(date.0, date.1, date.2, false)?;
        if serial >= maturity { schedule.push(maturity); break; }
        schedule.push(serial);
        guard += 1;
        if guard > 120000 { return None; }
    }
    let pos = schedule.iter().position(|&d| d > settlement)?;
    if pos == 0 { return None; }
    let pcd = schedule[pos - 1];
    let ncd = schedule[pos];
    let mut start = if pos == 1 { issue } else { schedule[pos - 2] };
    let mut start_ymd = if pos == 1 { (iy, im, id) } else { serial_to_ymd(start, false)? };
    let ncd_ymd = serial_to_ymd(ncd, false)?;
    let months = (ncd_ymd.0 as i64 - start_ymd.0 as i64) * 12
        + ncd_ymd.1 as i64 - start_ymd.1 as i64;
    let periods = months as f64 / step as f64;
    if periods <= 0.0 { return None; }
    let current_coupon = redemption * rate / frequency * periods;
    let (e, _) = finance_day_count(basis, pcd, ncd)?;
    let a = if pcd == settlement { 0.0 } else {
        finance_day_count(basis, pcd, settlement)?.0
    };
    let (dsc, _) = finance_day_count(basis, settlement, ncd)?;
    let mut flows = Vec::new();
    for (i, &end) in schedule[pos..].iter().enumerate() {
        let end_ymd = serial_to_ymd(end, false)?;
        let months = (end_ymd.0 as i64 - start_ymd.0 as i64) * 12
            + end_ymd.1 as i64 - start_ymd.1 as i64;
        let periods = months as f64 / step as f64;
        if periods <= 0.0 { return None; }
        let coupon = redemption * rate / frequency * periods;
        flows.push((i as f64, coupon + if end == maturity { redemption } else { 0.0 }));
        start = end;
        start_ymd = end_ymd;
    }
    let _ = start;
    Some(BondFlows { dsc_over_e: dsc / e, accrued: current_coupon * a / e, flows })
}

fn bond_yield(target: f64, flows: &BondFlows, frequency: f64) -> Option<f64> {
    if !target.is_finite() || target < 0.0 { return None; }
    let mut lo = -frequency + 1e-10;
    let mut hi = 1.0;
    if !bond_pv(flows, lo, frequency).is_finite() || bond_pv(flows, lo, frequency) < target { return None; }
    for _ in 0..64 {
        if bond_pv(flows, hi, frequency) <= target { break; }
        hi *= 2.0;
        if hi > 1e12 { return None; }
    }
    for _ in 0..160 {
        let mid = (lo + hi) / 2.0;
        if bond_pv(flows, mid, frequency) > target { lo = mid; } else { hi = mid; }
    }
    Some((lo + hi) / 2.0)
}

/// 固定余额递减折旧率（Excel DB 先按三位小数取整）。
fn db_depreciation(cost: f64, salvage: f64, life: f64, period: f64, month: f64) -> Option<f64> {
    if cost <= 0.0 || salvage < 0.0 || salvage > cost || life <= 0.0 || period < 1.0
        || period > life || month < 1.0 || month > 12.0
    {
        return None;
    }
    let rate = ((1.0 - (salvage / cost).powf(1.0 / life)) * 1000.0).round() / 1000.0;
    let n = period.trunc();
    let mut book = cost;
    let mut dep = 0.0;
    for p in 1..=n as i64 {
        if p == life.trunc() as i64 {
            dep = (book - salvage).max(0.0);
        } else if p == 1 {
            dep = cost * rate * month / 12.0;
        } else {
            dep = book * rate;
        }
        dep = dep.min((book - salvage).max(0.0));
        book -= dep;
    }
    Some(dep)
}

/// 可变余额递减：逐期比较余额递减与直线法；no_switch=true 时禁止切换。
fn vdb_depreciation(cost: f64, salvage: f64, life: f64, start: f64, end: f64,
    factor: f64, no_switch: bool) -> Option<f64> {
    if cost < 0.0 || salvage < 0.0 || salvage > cost || life <= 0.0 || start < 0.0
        || end < start || end > life || factor < 0.0
    {
        return None;
    }
    let mut book = cost;
    let mut total = 0.0;
    let periods = end.ceil() as i64;
    for p in 1..=periods {
        let declining = book * factor / life;
        let straight = (book - salvage) / (life - (p as f64 - 1.0)).max(1e-12);
        let full = if no_switch { declining } else { declining.max(straight) };
        let full = full.min((book - salvage).max(0.0));
        if (p as f64) <= start {
            // start 之前的期间只推进账面，不计入本次返回的折旧区间。
            book -= full;
            continue;
        }
        let from = start.max(p as f64 - 1.0);
        let to = end.min(p as f64);
        let fraction = to - from;
        if fraction <= 0.0 { continue; }
        let dep = full * fraction;
        book -= dep;
        total += dep;
    }
    Some(total)
}

/// v0.394：IPMT 内核（Excel 口径；调用方先校验 type∈{0,1}、1<=per<=nper、rate>-1）。
/// 借款 pv 为正时利息为负（与 PMT 同号）；type=1（期初）第 1 期利息为 0。
fn ipmt_core(rate: f64, per: f64, nper: f64, pv: f64, fv: f64, typ: f64) -> Option<f64> {
    if rate <= -1.0 {
        return None;
    }
    let pmt = -(pv * (1.0 + rate).powf(nper) + fv) / annuity_factor(rate, nper, typ);
    if typ == 1.0 && per == 1.0 {
        return Some(0.0);
    }
    let fv_prev =
        -(pv * (1.0 + rate).powf(per - 1.0) + pmt * annuity_factor(rate, per - 1.0, typ));
    let mut ip = fv_prev * rate;
    if typ == 1.0 {
        ip /= 1.0 + rate;
    }
    Some(ip)
}

/// v0.397：固定小数位文本（FIXED/DOLLAR 共用）。四舍五入（半数远离零），
/// decimals<0 舍到小数点左侧；commas 加千分位；舍入为零不挂负号；非有限/过大 → None。
fn fixed_text(x: f64, decimals: i32, commas: bool) -> Option<String> {
    if !x.is_finite() {
        return None;
    }
    let neg = x < 0.0;
    let abs = x.abs();
    let (int_digits, frac_digits) = if decimals >= 0 {
        if decimals > 20 {
            return None;
        }
        let d = decimals as usize;
        let scale = 10f64.powi(decimals);
        let scaled = (abs * scale + 0.5).floor();
        if !scaled.is_finite() || scaled >= 1e30 {
            return None;
        }
        let s = (scaled as u128).to_string();
        if s.len() > d {
            (s[..s.len() - d].to_string(), s[s.len() - d..].to_string())
        } else {
            ("0".to_string(), format!("{}{}", "0".repeat(d - s.len()), s))
        }
    } else {
        let k = (-decimals) as u32;
        if k > 20 {
            return Some("0".to_string());
        }
        let scale = 10f64.powi(k as i32);
        let scaled = (abs / scale + 0.5).floor() * scale;
        if !scaled.is_finite() || scaled >= 1e30 {
            return None;
        }
        ((scaled as u128).to_string(), String::new())
    };
    let is_zero = int_digits.chars().all(|c| c == '0')
        && frac_digits.chars().all(|c| c == '0');
    let mut out = String::new();
    if neg && !is_zero {
        out.push('-');
    }
    if commas {
        let len = int_digits.len();
        for (i, ch) in int_digits.chars().enumerate() {
            if i > 0 && (len - i) % 3 == 0 {
                out.push(',');
            }
            out.push(ch);
        }
    } else {
        out.push_str(&int_digits);
    }
    if decimals > 0 {
        out.push('.');
        out.push_str(&frac_digits);
    }
    Some(out)
}

/// v0.395：工程函数的输入统一取文本——去空白、转大写（数字按整数文本，如 1010 → "1010"）。
fn eng_text(v: Option<&Val>) -> String {
    match v {
        Some(Val::Str(s)) => s.trim().to_ascii_uppercase(),
        Some(other) => other.text().trim().to_ascii_uppercase(),
        None => String::new(),
    }
}

/// 按进制解析无符号串（已大写）；空串/非法字符/溢出 → None。不接受正负号。
fn eng_radix_parse(s: &str, radix: u32) -> Option<u64> {
    if s.is_empty() {
        return None;
    }
    let mut acc: u64 = 0;
    for ch in s.chars() {
        let d = ch.to_digit(radix)?;
        acc = acc
            .checked_mul(radix as u64)?
            .checked_add(d as u64)?;
    }
    Some(acc)
}

/// 源进制文本 → 十进制整数（Excel 口径）：串最长 `digits` 位，原值达 `bits` 位
/// 符号位（BIN 512 / OCT 2^29 / HEX 2^39）即按补码解释为负数（满 10 位最高位为 1）。
fn eng_from_base(txt: &str, radix: u32, digits: usize, bits: u32) -> Option<i64> {
    if txt.is_empty() || txt.chars().count() > digits {
        return None;
    }
    let raw = eng_radix_parse(txt, radix)?;
    let sign = 1u64 << (bits - 1);
    if raw >= sign {
        Some(raw as i64 - (1u64 << bits) as i64)
    } else {
        Some(raw as i64)
    }
}

/// 无符号数 → 目标进制串（大写，0 时为 "0"）。
fn eng_radix_str(mut v: u64, radix: u32) -> String {
    if v == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while v > 0 {
        let d = (v % radix as u64) as u32;
        buf.push(
            std::char::from_digit(d, radix)
                .unwrap_or('0')
                .to_ascii_uppercase(),
        );
        v /= radix as u64;
    }
    buf.reverse();
    buf.into_iter().collect()
}

/// 十进制整数 → 目标进制文本（Excel 口径）：范围 ±2^(bits-1) 之外 #NUM!；
/// 负数按 `bits` 位补码输出满 `digits` 位（忽略 places）；非负数按 places（1..=digits）
/// 左补 0，places 不足所需位数或越界 #NUM!。
fn eng_to_base(
    dec: i64,
    radix: u32,
    digits: usize,
    bits: u32,
    places: Option<f64>,
) -> Result<String, &'static str> {
    let half = 1i64 << (bits - 1);
    if dec < -half || dec > half - 1 {
        return Err("#NUM!");
    }
    let places = match places {
        Some(p) => {
            if !p.is_finite() {
                return Err("#NUM!");
            }
            let p = p.trunc();
            if p < 1.0 || p > digits as f64 {
                return Err("#NUM!");
            }
            Some(p as usize)
        }
        None => None,
    };
    if dec < 0 {
        let raw = (dec + (1i64 << bits)) as u64;
        let mut s = eng_radix_str(raw, radix);
        while s.len() < digits {
            s.insert(0, '0');
        }
        return Ok(s);
    }
    let mut s = eng_radix_str(dec as u64, radix);
    if let Some(p) = places {
        if s.len() > p {
            return Err("#NUM!");
        }
        while s.len() < p {
            s.insert(0, '0');
        }
    }
    Ok(s)
}

/// v0.396：TYPE 的取值分类（None 视同空格的数值 0）。
fn val_type_code(v: Option<&Val>) -> f64 {
    match v {
        Some(Val::Num(_)) | None => 1.0,
        Some(Val::Str(_)) => 2.0,
        Some(Val::Bool(_)) => 4.0,
        Some(Val::Err(_)) => 16.0,
    }
}

/// v0.396：ERROR.TYPE 的错误码表（大小写不敏感）；非错误返回 None。
fn error_type_code(s: &str) -> Option<f64> {
    match s.trim().to_ascii_uppercase().as_str() {
        "#NULL!" => Some(1.0),
        "#DIV/0!" => Some(2.0),
        "#VALUE!" => Some(3.0),
        "#REF!" => Some(4.0),
        "#NAME?" => Some(5.0),
        "#NUM!" => Some(6.0),
        "#N/A" => Some(7.0),
        _ => None,
    }
}

/// 位运算实参：截断取整；非有限 / 负数 / 超 2^48-1 → None（调用侧报 #NUM!）。
fn eng_bit(v: &Val) -> Option<u64> {
    let x = v.as_num().trunc();
    if !x.is_finite() || x < 0.0 || x > 281_474_976_710_655.0 {
        return None;
    }
    Some(x as u64)
}

/// v0.402：复数文本解析——Excel 复数以 "a+bi"/"a+bj" 字符串为接口。
/// 返回 (实部, 虚部)；空串、缺后缀、非法系数或非有限值一律 None（调用侧报 #NUM!）。
/// 纯函数：不引入复数类型或新依赖，只在边界处把字符串拆成两个 f64。
fn parse_complex(s: &str) -> Option<(f64, f64)> {
    if s.is_empty() {
        return None;
    }
    let (body, suffixed) = match s.as_bytes().last()? {
        b'i' | b'I' | b'j' | b'J' => (&s[..s.len() - 1], true),
        _ => (s, false),
    };
    if body.is_empty() {
        // 只剩后缀字符："i"/"j"（及大写）即 0+1i；空串已在上文排除。
        return Some((0.0, 1.0));
    }
    // 分隔符从第二个字符起找（首字符可能是符号），取第一个；余下交给 parse 校验。
    let sep = body
        .char_indices()
        .find(|(i, ch)| *i > 0 && (*ch == '+' || *ch == '-'))
        .map(|(i, _)| i);
    let coeff = |t: &str| -> Option<f64> {
        match t {
            "" | "+" => Some(1.0),
            "-" => Some(-1.0),
            _ => {
                let v: f64 = t.parse().ok()?;
                v.is_finite().then_some(v)
            }
        }
    };
    let (re, im) = if let Some(i) = sep {
        if !suffixed {
            return None; // "3+4" 无虚部后缀不是合法复数
        }
        (body[..i].parse::<f64>().ok()?, coeff(&body[i..])?)
    } else if suffixed {
        (0.0, coeff(body)?)
    } else {
        (body.parse::<f64>().ok()?, 0.0)
    };
    if !re.is_finite() || !im.is_finite() {
        return None;
    }
    Some((re, im))
}

/// v0.402：复数输出后缀——沿用第一个实参的 i/j 口径（大小写统一小写，与 Excel 一致）。
fn complex_suffix(v: &Val) -> char {
    let t = v.text();
    if t.ends_with('j') || t.ends_with('J') {
        'j'
    } else {
        'i'
    }
}

/// v0.403：复数系数按 Excel 的 15 位有效数字口径归一（复用 v0.400 的 txt_norm15），
/// 否则 IMSQRT("1+i") 会输出 0.45508986056222733 而 Excel 给 0.455089860562227。
fn fmt_complex_num(n: f64) -> String {
    let n = txt_norm15(n);
    if n.fract() == 0.0 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// v0.402：复数格式化——复刻 Excel 的 0/±1 系数省略规则：
/// "0+0i"→"0"、"0+1i"→"i"、"3-1i"→"3-i"、"0-4i"→"-4i"。
fn format_complex(re: f64, im: f64, suffix: char) -> String {
    if re == 0.0 && im == 0.0 {
        return "0".into();
    }
    let mag = if im.abs() == 1.0 {
        String::new()
    } else {
        fmt_complex_num(im.abs())
    };
    if re == 0.0 {
        return format!("{}{}{}", if im < 0.0 { "-" } else { "" }, mag, suffix);
    }
    if im == 0.0 {
        return fmt_complex_num(re);
    }
    format!("{}{}{}{}", fmt_complex_num(re), if im < 0.0 { "-" } else { "+" }, mag, suffix)
}

/// v0.399：严格取数——只认数值与逻辑值，文本/错误/缺参一律 None（调用侧报 #VALUE!）。
/// 与 `Val::as_num()` 的区别：后者把文本按 0 吞掉，DELTA/GESTEP/ERF 这类函数要报错。
fn num_strict(v: Option<&Val>) -> Option<f64> {
    match v? {
        Val::Num(n) if n.is_finite() => Some(*n),
        Val::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

/// v0.399：BASE/DECIMAL 的进制校验——截断取整后须落在 2..=36，否则 None（#NUM!）。
fn eng_radix_ok(v: Option<&Val>) -> Option<u32> {
    let x = num_strict(v)?.trunc();
    if !(2.0..=36.0).contains(&x) {
        return None;
    }
    Some(x as u32)
}

/// v0.399：正则化不完全伽马 P(a,x)。x < a+1 走级数，否则 1−Q（连分数）——
/// 与 Numerical Recipes gser/gcf 同口径，双精度下误差 ~1e-15。
fn stat_gamma_p(a: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if x >= a + 1.0 {
        return 1.0 - stat_gamma_q(a, x);
    }
    let gln = stat_lgamma(a);
    let mut ap = a;
    let mut sum = 1.0 / a;
    let mut del = sum;
    for _ in 0..500 {
        ap += 1.0;
        del *= x / ap;
        sum += del;
        if del.abs() < sum.abs() * 1e-16 {
            break;
        }
    }
    sum * (-x + a * x.ln() - gln).exp()
}

/// v0.399：正则化不完全伽马 Q(a,x)。x >= a+1 走 Lentz 连分数，否则 1−P。
fn stat_gamma_q(a: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 1.0;
    }
    if x < a + 1.0 {
        return 1.0 - stat_gamma_p(a, x);
    }
    let gln = stat_lgamma(a);
    let fpmin = 1e-300;
    let mut b = x + 1.0 - a;
    let mut c = 1.0 / fpmin;
    let mut d = 1.0 / b;
    let mut h = d;
    for i in 1..=500 {
        let an = -(i as f64) * (i as f64 - a);
        b += 2.0;
        d = an * d + b;
        if d.abs() < fpmin {
            d = fpmin;
        }
        c = b + an / c;
        if c.abs() < fpmin {
            c = fpmin;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-16 {
            break;
        }
    }
    (-x + a * x.ln() - gln).exp() * h
}

/// v0.399：误差函数 erf(x) = sign(x)·P(1/2, x²)（|x| 大时走 1−Q 保精度）。
fn stat_erf(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let p = stat_gamma_p(0.5, x * x);
    if x < 0.0 {
        -p
    } else {
        p
    }
}

/// v0.399：余误差函数 erfc(x) = 1−erf(x)；x<0 用 erfc(−x)=2−erfc(x)，避免相消。
fn stat_erfc(x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let q = stat_gamma_q(0.5, x * x);
    if x < 0.0 {
        2.0 - q
    } else {
        q
    }
}

/// v0.407：正则化不完全 beta 的 Lentz 连分式（Numerical Recipes betacf）。
fn stat_beta_cf(a: f64, b: f64, x: f64) -> f64 {
    let fpmin = 1e-300;
    let qab = a + b;
    let qap = a + 1.0;
    let qam = a - 1.0;
    let mut c = 1.0;
    let mut d = 1.0 - qab * x / qap;
    if d.abs() < fpmin { d = fpmin; }
    d = 1.0 / d;
    let mut h = d;
    for m in 1..=500 {
        let m2 = (2 * m) as f64;
        let mf = m as f64;
        let mut aa = mf * (b - mf) * x / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if d.abs() < fpmin { d = fpmin; }
        c = 1.0 + aa / c;
        if c.abs() < fpmin { c = fpmin; }
        d = 1.0 / d;
        h *= d * c;
        aa = -(a + mf) * (qab + mf) * x / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if d.abs() < fpmin { d = fpmin; }
        c = 1.0 + aa / c;
        if c.abs() < fpmin { c = fpmin; }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-15 { break; }
    }
    h
}

/// v0.407：正则化不完全 beta I_x(a,b)。x<(a+1)/(a+b+2) 走连分式，否则取补。
fn stat_beta_inc(a: f64, b: f64, x: f64) -> f64 {
    if x <= 0.0 { return 0.0; }
    if x >= 1.0 { return 1.0; }
    let bt = (stat_lgamma(a + b) - stat_lgamma(a) - stat_lgamma(b)
        + a * x.ln() + b * (1.0 - x).ln()).exp();
    if x < (a + 1.0) / (a + b + 2.0) {
        bt * stat_beta_cf(a, b, x) / a
    } else {
        1.0 - bt * stat_beta_cf(b, a, 1.0 - x) / b
    }
}

/// v0.407：求 t 使 P(a,t)=p（GAMMAINV/CHIINV 共用），单调二分。
fn stat_gamma_inv_p(a: f64, p: f64) -> f64 {
    let mut hi = 1.0_f64.max(a + 10.0 * a.sqrt() + 10.0);
    while stat_gamma_p(a, hi) < p && hi < 1e12 { hi *= 2.0; }
    let mut lo = 0.0;
    for _ in 0..200 {
        let mid = (lo + hi) / 2.0;
        if stat_gamma_p(a, mid) < p { lo = mid; } else { hi = mid; }
    }
    (lo + hi) / 2.0
}

/// v0.408：求 x 使 I_x(a,b)=p（BETA.INV），在 [0,1] 上单调二分。
fn stat_beta_inv_p(a: f64, b: f64, p: f64) -> f64 {
    let mut lo = 0.0_f64;
    let mut hi = 1.0_f64;
    for _ in 0..200 {
        let mid = (lo + hi) / 2.0;
        if stat_beta_inc(a, b, mid) < p { lo = mid; } else { hi = mid; }
    }
    (lo + hi) / 2.0
}

// ---------------------------------------------------------------------------
// v0.405 贝塞尔函数与专用分布辅助（纯 f64，无新依赖）
// ---------------------------------------------------------------------------

const EULER_GAMMA: f64 = 0.5772156649015329;

/// I_n(x) 级数首项 (x/2)^n / n!；n 较大时逐项乘不影响整体精度。
fn bessel_i_first(n: u32, h: f64) -> f64 {
    let mut t = 1.0;
    for k in 1..=n {
        t *= h / k as f64;
    }
    t
}

/// 第一类修正贝塞尔 I_n(x)：|x|≤50 用收敛级数，大 x 用渐近展开；
/// I_{−n}=I_n 在整数阶下由 Excel 端拒绝负阶，这里只处理 n≥0。
fn bessel_i(n: u32, x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let ax = x.abs();
    let sign = if n % 2 == 1 && x < 0.0 { -1.0 } else { 1.0 };
    if ax <= 50.0 {
        let h = ax / 2.0;
        let mut term = bessel_i_first(n, h);
        let mut sum = term;
        for k in 1..=300 {
            term *= h * h / (k as f64 * (k + n) as f64);
            sum += term;
            if term.abs() < sum.abs() * 1e-16 {
                break;
            }
        }
        return sign * sum;
    }
    let mu = 4.0 * (n as f64) * (n as f64);
    let mut term = 1.0;
    let mut sum = 1.0;
    for k in 1..=16 {
        term *= -((2.0 * k as f64 - 1.0).powi(2) - mu) / (8.0 * k as f64 * ax);
        sum += term;
        if term.abs() < 1e-16 {
            break;
        }
    }
    sign * sum * ax.exp() / (2.0 * std::f64::consts::PI * ax).sqrt()
}

/// 第一类贝塞尔 J_n(x)：|x|≤50 用交错级数，大 x 用 P/Q 渐近展开。
fn bessel_j(n: u32, x: f64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let ax = x.abs();
    let sign = if n % 2 == 1 && x < 0.0 { -1.0 } else { 1.0 };
    if ax <= 50.0 {
        let h = ax / 2.0;
        let mut term = bessel_i_first(n, h);
        let mut sum = term;
        for k in 1..=300 {
            term *= -(h * h) / (k as f64 * (k + n) as f64);
            sum += term;
            if term.abs() < sum.abs() * 1e-16 {
                break;
            }
        }
        return sign * sum;
    }
    let mu = 4.0 * (n as f64) * (n as f64);
    let mut p = 1.0;
    let mut q = 0.0;
    let mut prod = 1.0;
    for k in 1..=12 {
        prod *= (mu - (2.0 * k as f64 - 1.0).powi(2)) / (8.0 * k as f64 * ax);
        if k % 2 == 1 {
            q += prod * (-1.0f64).powi(((k - 1) / 2) as i32);
        } else {
            p += prod * (-1.0f64).powi((k / 2) as i32);
        }
    }
    let phase = ax - (n as f64) * std::f64::consts::PI / 2.0 - std::f64::consts::FRAC_PI_4;
    let v = (2.0 / (std::f64::consts::PI * ax)).sqrt()
        * (phase.cos() * p - phase.sin() * q);
    sign * v
}

/// 第二类修正贝塞尔 K_n(x)：x≤30 用 ∫₀∞ e^{−x cosh t}cosh(nt)dt 的 Simpson 积分，
/// 大 x 用渐近展开；再用稳定向上的 K_{n+1}=K_{n−1}+2n/x·K_n 递推到目标阶。
fn bessel_k(n: u32, x: f64) -> f64 {
    if !x.is_finite() || x <= 0.0 {
        return f64::NAN;
    }
    let base = if x <= 10.0 {
        // K0 = −ln(x/2)·I0 + Σ (x²/4)^k (H_k−γ)/(k!)²；K1 = −K0′。
        // 相比数值积分，级数在 x≤10 时没有区间截断误差；x>10 改渐近避免相消。
        let z = x * x / 4.0;
        let mut term = 1.0;
        let mut h = 0.0;
        let mut s0 = 0.0;
        let mut s1 = 0.0;
        for k in 0..300 {
            if k > 0 {
                term *= z / (k as f64 * k as f64);
                h += 1.0 / k as f64;
            }
            let a = term * (h - EULER_GAMMA);
            s0 += a;
            s1 += k as f64 * a;
            if k > 12 && a.abs() < s0.abs() * 1e-16 {
                break;
            }
        }
        let mut k0 = -(x / 2.0).ln() * bessel_i(0, x) + s0;
        let mut k1 = bessel_i(0, x) / x + (x / 2.0).ln() * bessel_i(1, x) - 2.0 * s1 / x;
        for j in 1..n {
            let k2 = k0 + 2.0 * j as f64 / x * k1;
            k0 = k1;
            k1 = k2;
        }
        k1
    } else {
        let mu = 4.0 * (n as f64) * (n as f64);
        let mut term = 1.0;
        let mut sum = 1.0;
        for k in 1..=16 {
            term *= (mu - (2.0 * k as f64 - 1.0).powi(2)) / (8.0 * k as f64 * x);
            sum += term;
            if term.abs() < 1e-16 {
                break;
            }
        }
        sum * (std::f64::consts::PI / (2.0 * x)).sqrt() * (-x).exp()
    };
    base
}

/// 第二类贝塞尔 Y_0(x) 的 x<8 级数：
/// Y0 = (2/π)[(ln(x/2)+γ)J0 + Σ_{k≥1}(−1)^{k+1}H_k(x²/4)^k/(k!)²]
fn bessel_y0_small(x: f64) -> f64 {
    let z = x * x / 4.0;
    let mut term = 1.0; // (x²/4)^k/(k!)²
    let mut h = 0.0; // H_k
    let mut s = 0.0;
    for k in 1..=200 {
        term *= z / (k as f64 * k as f64);
        h += 1.0 / k as f64;
        let add = (-1.0f64).powi((k + 1) as i32) * h * term;
        s += add;
        if add.abs() < s.abs() * 1e-16 {
            break;
        }
    }
    2.0 / std::f64::consts::PI * (((x / 2.0).ln() + EULER_GAMMA) * bessel_j(0, x) + s)
}

/// Y_1(x)=−Y_0'(x)，由上级数逐项求导得到；避免直接套 DLMF 式时的 γ 符号陷阱。
fn bessel_y1_small(x: f64) -> f64 {
    let z = x * x / 4.0;
    let mut term = 1.0; // z^k/(k!)²
    let mut h = 0.0;
    let mut s = 0.0;
    for k in 1..=200 {
        term *= z / (k as f64 * k as f64);
        h += 1.0 / k as f64;
        // k/(k!)² = 1/(k!(k−1)!)，故相对 z^k/(k!)² 再乘 k
        let add = (-1.0f64).powi((k + 1) as i32) * h * term * k as f64;
        s += add;
        if add.abs() < s.abs() * 1e-16 {
            break;
        }
    }
    2.0 / std::f64::consts::PI
        * (((x / 2.0).ln() + EULER_GAMMA) * bessel_j(1, x)
            - bessel_j(0, x) / x
            - 2.0 * s / x)
}

/// 第二类贝塞尔 Y_n(x)：小 x 用 Y0/Y1 级数，大 x 用与 J 同 P/Q 的渐近展开，
/// n≥2 用 Y_{n+1}=2n/x·Y_n−Y_{n−1} 递推。
fn bessel_y(n: u32, x: f64) -> f64 {
    if !x.is_finite() || x <= 0.0 {
        return f64::NAN;
    }
    if n == 0 {
        return if x < 8.0 {
            bessel_y0_small(x)
        } else {
            bessel_y_asym(0, x)
        };
    }
    if n == 1 {
        return if x < 8.0 {
            bessel_y1_small(x)
        } else {
            bessel_y_asym(1, x)
        };
    }
    let (mut y0, mut y1) = if x < 8.0 {
        (bessel_y0_small(x), bessel_y1_small(x))
    } else {
        (bessel_y_asym(0, x), bessel_y_asym(1, x))
    };
    for k in 1..n {
        let y2 = 2.0 * k as f64 / x * y1 - y0;
        y0 = y1;
        y1 = y2;
    }
    y1
}

fn bessel_y_asym(n: u32, x: f64) -> f64 {
    let mu = 4.0 * (n as f64) * (n as f64);
    let mut p = 1.0;
    let mut q = 0.0;
    let mut prod = 1.0;
    for k in 1..=12 {
        prod *= (mu - (2.0 * k as f64 - 1.0).powi(2)) / (8.0 * k as f64 * x);
        if k % 2 == 1 {
            q += prod * (-1.0f64).powi(((k - 1) / 2) as i32);
        } else {
            p += prod * (-1.0f64).powi((k / 2) as i32);
        }
    }
    let phase = x - (n as f64) * std::f64::consts::PI / 2.0 - std::f64::consts::FRAC_PI_4;
    (2.0 / (std::f64::consts::PI * x)).sqrt() * (phase.sin() * p + phase.cos() * q)
}

// ---------------------------------------------------------------------------
// v0.400 文本转换（TEXT / VALUE）、罗马数字与文本切分
// ---------------------------------------------------------------------------

/// TEXT 数字占位：0 必显、# 可省、? 缺位补空格。
#[derive(Clone, Copy, PartialEq)]
enum TxtSlot {
    Zero,
    Hash,
    Question,
}

/// TEXT 的日期/时间码（第二字段是原样重复次数，决定是否补零）。
#[derive(Clone, Copy, PartialEq)]
enum TxtDate {
    Year4,
    Year2,
    MonthFull,
    MonthAbbr,
    MonthLetter,
    MonthNum,
    DayFull,
    DayAbbr,
    DayNum,
    Hour,
    Sec,
    AmPm,
    ElapsedH,
    ElapsedM,
    ElapsedS,
}

enum TxtTok {
    Lit(String),
    Slot(TxtSlot),
    Point,
    /// 逗号：数字占位之间 → 千分位；最后一个占位之后 → 按 1000 缩放（渲染前判定）。
    Comma,
    Percent,
    At,
    Date(TxtDate, usize),
    /// `_x` / `*x`：占位宽度，本实现不渲染任何字符。
    Skip,
}

const TXT_MONTHS: [&str; 12] = [
    "January", "February", "March", "April", "May", "June", "July", "August", "September",
    "October", "November", "December",
];
const TXT_WEEKDAYS: [&str; 7] = [
    "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/// 从 `i` 起数连续同名（大小写不敏感）字母的个数。
fn txt_run_len(cs: &[char], i: usize, want: char) -> usize {
    let mut n = 0;
    while i + n < cs.len() && cs[i + n].eq_ignore_ascii_case(&want) {
        n += 1;
    }
    n
}

/// 按 `;` 切格式段（引号、反斜杠转义与方括号内的分号不切）；超过 4 段算非法。
fn text_sections(fmt: &str) -> Result<Vec<String>, &'static str> {
    let cs: Vec<char> = fmt.chars().collect();
    let mut secs = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    while i < cs.len() {
        match cs[i] {
            '"' => {
                cur.push('"');
                i += 1;
                while i < cs.len() && cs[i] != '"' {
                    cur.push(cs[i]);
                    i += 1;
                }
                if i >= cs.len() {
                    return Err("#VALUE!");
                }
                cur.push('"');
                i += 1;
            }
            '\\' => {
                cur.push('\\');
                if i + 1 < cs.len() {
                    cur.push(cs[i + 1]);
                }
                i += 2;
            }
            '[' => {
                cur.push('[');
                i += 1;
                while i < cs.len() && cs[i] != ']' {
                    cur.push(cs[i]);
                    i += 1;
                }
                if i >= cs.len() {
                    return Err("#VALUE!");
                }
                cur.push(']');
                i += 1;
            }
            ';' => {
                secs.push(std::mem::take(&mut cur));
                i += 1;
            }
            c => {
                cur.push(c);
                i += 1;
            }
        }
    }
    secs.push(cur);
    if secs.len() > 4 {
        return Err("#VALUE!");
    }
    Ok(secs)
}

/// 格式段 → 记号序列。支持：引号字面量、`\x` 转义、`_x`/`*x` 跳过、`[Red]`/`[>100]`
/// 忽略、`[h]/[m]/[s]` 经过时间、0/#/? 占位、`.`、`,`、`%`、`@`，以及 y/m/d/h/s 与 AM/PM。
fn text_tokens(sec: &str) -> Result<Vec<TxtTok>, &'static str> {
    let cs: Vec<char> = sec.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        match ch {
            '"' => {
                let mut lit = String::new();
                i += 1;
                while i < cs.len() && cs[i] != '"' {
                    lit.push(cs[i]);
                    i += 1;
                }
                if i >= cs.len() {
                    return Err("#VALUE!");
                }
                i += 1;
                out.push(TxtTok::Lit(lit));
            }
            '\\' => {
                if i + 1 >= cs.len() {
                    return Err("#VALUE!");
                }
                out.push(TxtTok::Lit(cs[i + 1].to_string()));
                i += 2;
            }
            '_' | '*' => {
                if i + 1 >= cs.len() {
                    return Err("#VALUE!");
                }
                out.push(TxtTok::Skip);
                i += 2;
            }
            '[' => {
                let mut tag = String::new();
                i += 1;
                while i < cs.len() && cs[i] != ']' {
                    tag.push(cs[i]);
                    i += 1;
                }
                if i >= cs.len() {
                    return Err("#VALUE!");
                }
                i += 1;
                match tag.trim().to_ascii_lowercase().as_str() {
                    "h" => out.push(TxtTok::Date(TxtDate::ElapsedH, 1)),
                    "m" => out.push(TxtTok::Date(TxtDate::ElapsedM, 1)),
                    "s" => out.push(TxtTok::Date(TxtDate::ElapsedS, 1)),
                    // 颜色与条件段（[Red]、[>100]）不参与渲染，本实现如实忽略
                    _ => {}
                }
            }
            '0' => {
                out.push(TxtTok::Slot(TxtSlot::Zero));
                i += 1;
            }
            '#' => {
                out.push(TxtTok::Slot(TxtSlot::Hash));
                i += 1;
            }
            '?' => {
                out.push(TxtTok::Slot(TxtSlot::Question));
                i += 1;
            }
            '.' => {
                out.push(TxtTok::Point);
                i += 1;
            }
            ',' => {
                out.push(TxtTok::Comma);
                i += 1;
            }
            '%' => {
                out.push(TxtTok::Percent);
                i += 1;
            }
            '@' => {
                out.push(TxtTok::At);
                i += 1;
            }
            'y' | 'Y' => {
                let n = txt_run_len(&cs, i, 'y');
                out.push(TxtTok::Date(
                    if n >= 3 { TxtDate::Year4 } else { TxtDate::Year2 },
                    n,
                ));
                i += n;
            }
            'm' | 'M' => {
                let n = txt_run_len(&cs, i, 'm');
                out.push(TxtTok::Date(
                    match n {
                        1 | 2 => TxtDate::MonthNum,
                        3 => TxtDate::MonthAbbr,
                        4 => TxtDate::MonthFull,
                        _ => TxtDate::MonthLetter,
                    },
                    n,
                ));
                i += n;
            }
            'd' | 'D' => {
                let n = txt_run_len(&cs, i, 'd');
                out.push(TxtTok::Date(
                    match n {
                        1 | 2 => TxtDate::DayNum,
                        3 => TxtDate::DayAbbr,
                        _ => TxtDate::DayFull,
                    },
                    n,
                ));
                i += n;
            }
            'h' | 'H' => {
                let n = txt_run_len(&cs, i, 'h');
                out.push(TxtTok::Date(TxtDate::Hour, n));
                i += n;
            }
            's' | 'S' => {
                let n = txt_run_len(&cs, i, 's');
                out.push(TxtTok::Date(TxtDate::Sec, n));
                i += n;
            }
            'a' | 'A' => {
                let rest: String = cs[i..].iter().collect::<String>().to_ascii_lowercase();
                if rest.starts_with("am/pm") {
                    out.push(TxtTok::Date(TxtDate::AmPm, 5));
                    i += 5;
                } else if rest.starts_with("a/p") {
                    out.push(TxtTok::Date(TxtDate::AmPm, 3));
                    i += 3;
                } else {
                    out.push(TxtTok::Lit(ch.to_string()));
                    i += 1;
                }
            }
            _ => {
                out.push(TxtTok::Lit(ch.to_string()));
                i += 1;
            }
        }
    }
    Ok(out)
}

/// Excel 口径：先把数值归一到 15 位有效数字再参与四舍五入。
/// 二进制下 0.285*100 = 28.499999999999996，直接半数远离零会得到 28，
/// Excel 的 TEXT(0.285,"0%") 是 29%。
fn txt_norm15(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let e = x.abs().log10().floor() as i32;
    let f = 10f64.powi(14 - e);
    if !f.is_finite() || f == 0.0 {
        return x;
    }
    (x * f).round() / f
}

/// 数值按 `frac` 位小数四舍五入（半数远离零）后拆成 (整数串, 小数串)。
fn txt_split_digits(abs: f64, frac: usize) -> Option<(String, String)> {
    if !abs.is_finite() || frac > 20 {
        return None;
    }
    let v = txt_norm15(abs);
    let scale = 10f64.powi(frac as i32);
    let scaled = (v * scale + 0.5).floor();
    if !scaled.is_finite() || scaled >= 1e30 {
        return None;
    }
    let s = (scaled as u128).to_string();
    if frac == 0 {
        return Some((s, String::new()));
    }
    if s.len() > frac {
        Some((s[..s.len() - frac].to_string(), s[s.len() - frac..].to_string()))
    } else {
        Some(("0".to_string(), format!("{}{}", "0".repeat(frac - s.len()), s)))
    }
}

/// 数值段渲染：占位按位填充、千分位、尾逗号缩放、百分号；`neg` 为单段格式下的负号。
fn text_render_number(num: f64, toks: &[TxtTok], neg: bool) -> Result<String, &'static str> {
    let mut int_slots: Vec<TxtSlot> = Vec::new();
    let mut frac_slots: Vec<TxtSlot> = Vec::new();
    let mut after_point = false;
    let mut percents = 0i32;
    let mut scale_commas = 0i32;
    let mut group = false;
    for (i, t) in toks.iter().enumerate() {
        match t {
            TxtTok::Point => after_point = true,
            TxtTok::Slot(s) => {
                if after_point {
                    frac_slots.push(*s)
                } else {
                    int_slots.push(*s)
                }
            }
            TxtTok::Percent => percents += 1,
            TxtTok::Comma => {
                let before = toks[..i].iter().any(|x| matches!(x, TxtTok::Slot(_)));
                let after = toks[i + 1..]
                    .iter()
                    .take_while(|x| !matches!(x, TxtTok::Point))
                    .any(|x| matches!(x, TxtTok::Slot(_)));
                if before && after && !after_point {
                    group = true;
                } else if before {
                    scale_commas += 1;
                }
            }
            _ => {}
        }
    }
    let x = num.abs() * 100f64.powi(percents) / 1000f64.powi(scale_commas);
    if !x.is_finite() {
        return Err("#NUM!");
    }
    let (int_s, frac_s) = txt_split_digits(x, frac_slots.len()).ok_or("#NUM!")?;

    // 整数位：从右往左把数字填进占位，多出来的最高位挂在最前
    let int_digits: Vec<char> = int_s.chars().collect();
    let mut assign: Vec<Option<char>> = vec![None; int_slots.len()];
    let mut di = int_digits.len();
    for k in (0..int_slots.len()).rev() {
        if di > 0 {
            di -= 1;
            assign[k] = Some(int_digits[di]);
        }
    }
    let extra: String = int_digits[..di].iter().collect();
    // 「全 # 无 0」且整数部分为 0 → 不显示整数位（Excel：TEXT(0,"#") = ""）
    let has_zero_slot = int_slots.iter().any(|s| *s == TxtSlot::Zero);
    let show_int = !(int_s == "0" && !has_zero_slot);
    let int_total = extra.chars().count() + assign.iter().filter(|a| a.is_some()).count();

    let mut out = String::new();
    if neg {
        out.push('-');
    }
    let mut int_emitted = 0usize;
    let mut slot_i = 0usize;
    let mut extra_done = !show_int || extra.is_empty();
    let frac_digits: Vec<char> = frac_s.chars().collect();
    for t in toks {
        match t {
            TxtTok::Lit(s) => out.push_str(s),
            TxtTok::Percent => out.push('%'),
            TxtTok::Point => out.push('.'),
            TxtTok::Comma | TxtTok::Skip | TxtTok::At | TxtTok::Date(_, _) => {}
            TxtTok::Slot(kind) => {
                let in_frac = slot_i >= int_slots.len();
                if !in_frac {
                    if !extra_done {
                        for c in extra.chars() {
                            if group && int_emitted > 0 && (int_total - int_emitted) % 3 == 0 {
                                out.push(',');
                            }
                            out.push(c);
                            int_emitted += 1;
                        }
                        extra_done = true;
                    }
                    if show_int {
                        match assign[slot_i] {
                            Some(c) => {
                                if group && int_emitted > 0 && (int_total - int_emitted) % 3 == 0
                                {
                                    out.push(',');
                                }
                                out.push(c);
                                int_emitted += 1;
                            }
                            None => match kind {
                                TxtSlot::Zero => out.push('0'),
                                TxtSlot::Hash => {}
                                TxtSlot::Question => out.push(' '),
                            },
                        }
                    } else {
                        match kind {
                            TxtSlot::Zero => out.push('0'),
                            TxtSlot::Hash => {}
                            TxtSlot::Question => out.push(' '),
                        }
                    }
                    slot_i += 1;
                } else {
                    let k = slot_i - int_slots.len();
                    if k < frac_digits.len() {
                        out.push(frac_digits[k]);
                    } else {
                        match kind {
                            TxtSlot::Zero => out.push('0'),
                            TxtSlot::Hash => {}
                            TxtSlot::Question => out.push(' '),
                        }
                    }
                    slot_i += 1;
                }
            }
        }
    }
    Ok(out)
}

/// 日期/时间段渲染。分钟判定：m 紧跟 h 之后或紧挨 s 之前即当分钟。
fn text_render_date(v: &Val, toks: &[TxtTok], d1904: bool) -> Result<String, &'static str> {
    let num = match v {
        Val::Num(n) => *n,
        other => return Ok(other.text()),
    };
    let is_minute: Vec<bool> = (0..toks.len())
        .map(|i| {
            if !matches!(toks[i], TxtTok::Date(TxtDate::MonthNum, _)) {
                return false;
            }
            let prev = (0..i).rev().find_map(|k| match &toks[k] {
                TxtTok::Date(d, _) => Some(*d),
                _ => None,
            });
            let next = (i + 1..toks.len()).find_map(|k| match &toks[k] {
                TxtTok::Date(d, _) => Some(*d),
                _ => None,
            });
            matches!(prev, Some(TxtDate::Hour)) || matches!(next, Some(TxtDate::Sec))
        })
        .collect();
    let has_ymd = toks.iter().enumerate().any(|(i, t)| {
        matches!(t, TxtTok::Date(d, _) if !is_minute[i]
            && matches!(d, TxtDate::Year4 | TxtDate::Year2 | TxtDate::MonthNum
                | TxtDate::MonthFull | TxtDate::MonthAbbr | TxtDate::MonthLetter
                | TxtDate::DayNum | TxtDate::DayAbbr | TxtDate::DayFull))
    });
    let has_time = toks.iter().any(|t| {
        matches!(t, TxtTok::Date(TxtDate::Hour | TxtDate::Sec | TxtDate::ElapsedH
            | TxtDate::ElapsedM | TxtDate::ElapsedS, _))
    });
    if !num.is_finite() {
        return Err("#NUM!");
    }
    // 只有时间码时只看小数部分（TEXT(0.5,"hh:mm") = "12:00"，日期部分不参与）
    let serial = if has_ymd || !has_time { num } else { num - num.floor() };
    let (y, mo, d) = if has_ymd {
        serial_to_ymd(serial.floor(), d1904).ok_or("#NUM!")?
    } else {
        (1900, 1, 1)
    };
    let frac = serial - serial.floor();
    let total_secs = (frac * 86400.0).round() as i64;
    let h = (total_secs / 3600).rem_euclid(24);
    let mi = (total_secs % 3600) / 60;
    let s = total_secs % 60;
    let has_ampm = toks
        .iter()
        .any(|t| matches!(t, TxtTok::Date(TxtDate::AmPm, _)));
    let h12 = if h % 12 == 0 { 12 } else { h % 12 };
    let wd = serial_to_civil_days(serial.floor(), d1904)
        .map(|c| (c + 4).rem_euclid(7) as usize)
        .unwrap_or(0);

    let mut out = String::new();
    for (i, t) in toks.iter().enumerate() {
        match t {
            TxtTok::Lit(s) => out.push_str(s),
            TxtTok::Percent => out.push('%'),
            TxtTok::Point => out.push('.'),
            TxtTok::Comma => out.push(','),
            TxtTok::At => out.push_str(&v.text()),
            TxtTok::Slot(_) | TxtTok::Skip => {}
            TxtTok::Date(kind, width) => {
                let pad = *width >= 2;
                let piece = match kind {
                    TxtDate::Year4 => format!("{:04}", y),
                    TxtDate::Year2 => format!("{:02}", y.rem_euclid(100)),
                    TxtDate::MonthFull => TXT_MONTHS[(mo - 1) as usize].to_string(),
                    TxtDate::MonthAbbr => TXT_MONTHS[(mo - 1) as usize][..3].to_string(),
                    TxtDate::MonthLetter => TXT_MONTHS[(mo - 1) as usize][..1].to_string(),
                    TxtDate::MonthNum => {
                        let n = if is_minute[i] { mi } else { mo as i64 };
                        if pad {
                            format!("{:02}", n)
                        } else {
                            format!("{}", n)
                        }
                    }
                    TxtDate::DayFull => TXT_WEEKDAYS[wd].to_string(),
                    TxtDate::DayAbbr => TXT_WEEKDAYS[wd][..3].to_string(),
                    TxtDate::DayNum => {
                        if pad {
                            format!("{:02}", d)
                        } else {
                            format!("{}", d)
                        }
                    }
                    TxtDate::Hour => {
                        let hh = if has_ampm { h12 } else { h };
                        if pad {
                            format!("{:02}", hh)
                        } else {
                            format!("{}", hh)
                        }
                    }
                    TxtDate::Sec => {
                        if pad {
                            format!("{:02}", s)
                        } else {
                            format!("{}", s)
                        }
                    }
                    TxtDate::AmPm => {
                        if h < 12 {
                            "AM".to_string()
                        } else {
                            "PM".to_string()
                        }
                    }
                    TxtDate::ElapsedH => format!("{}", (serial * 24.0).floor() as i64),
                    TxtDate::ElapsedM => format!("{}", (serial * 1440.0).floor() as i64),
                    TxtDate::ElapsedS => format!("{}", (serial * 86400.0).floor() as i64),
                };
                out.push_str(&piece);
            }
        }
    }
    Ok(out)
}

/// TEXT(value, format_text) 主入口：选段 + 渲染。
fn text_format(v: &Val, fmt: &str, d1904: bool) -> Result<String, &'static str> {
    if fmt.trim().eq_ignore_ascii_case("general") {
        return Ok(v.text());
    }
    let secs = text_sections(fmt)?;
    let (idx, neg) = match v {
        Val::Str(_) | Val::Bool(_) => {
            if secs.len() >= 4 {
                (3, false)
            } else {
                // 没有文本段时，文本与逻辑值原样返回
                return Ok(v.text());
            }
        }
        Val::Err(e) => return Ok(e.clone()),
        Val::Num(n) => {
            if *n < 0.0 && secs.len() >= 2 {
                (1, false)
            } else if *n == 0.0 && secs.len() >= 3 {
                (2, false)
            } else {
                (0, *n < 0.0)
            }
        }
    };
    let toks = text_tokens(&secs[idx])?;
    let has_date = toks.iter().any(|t| matches!(t, TxtTok::Date(_, _)));
    if has_date {
        return text_render_date(v, &toks, d1904);
    }
    let has_slot = toks.iter().any(|t| matches!(t, TxtTok::Slot(_)));
    if !has_slot {
        // 纯字面量段（或文本段）：数字不参与显示，只把 @ 换成值
        let mut out = String::new();
        for t in &toks {
            match t {
                TxtTok::Lit(s) => out.push_str(s),
                TxtTok::At => out.push_str(&v.text()),
                TxtTok::Percent => out.push('%'),
                TxtTok::Point => out.push('.'),
                TxtTok::Comma => out.push(','),
                TxtTok::Slot(_) | TxtTok::Skip | TxtTok::Date(_, _) => {}
            }
        }
        return Ok(out);
    }
    match v {
        Val::Num(n) => text_render_number(*n, &toks, neg),
        other => Ok(other.text()),
    }
}

/// 纯数字（可带符号、千分位、小数、指数）。
fn value_parse_number(s: &str) -> Option<f64> {
    let cs: Vec<char> = s.chars().collect();
    let mut i = 0;
    let mut neg = false;
    if i < cs.len() && (cs[i] == '+' || cs[i] == '-') {
        neg = cs[i] == '-';
        i += 1;
    }
    let mut groups: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut digits = 0usize;
    while i < cs.len() {
        let c = cs[i];
        if c.is_ascii_digit() {
            cur.push(c);
            digits += 1;
            i += 1;
        } else if c == ',' {
            if cur.is_empty() {
                return None;
            }
            groups.push(std::mem::take(&mut cur));
            i += 1;
        } else {
            break;
        }
    }
    groups.push(cur);
    if groups.len() > 1 {
        if groups[0].is_empty() || groups[0].len() > 3 {
            return None;
        }
        if groups[1..].iter().any(|g| g.len() != 3) {
            return None;
        }
    }
    let int_part: String = groups.concat();
    let mut frac_part = String::new();
    let mut seen_dot = false;
    if i < cs.len() && cs[i] == '.' {
        seen_dot = true;
        i += 1;
        while i < cs.len() && cs[i].is_ascii_digit() {
            frac_part.push(cs[i]);
            digits += 1;
            i += 1;
        }
    }
    if digits == 0 {
        return None;
    }
    let mut exp = 0i32;
    if i < cs.len() && (cs[i] == 'e' || cs[i] == 'E') {
        i += 1;
        let mut sign = 1i32;
        if i < cs.len() && (cs[i] == '+' || cs[i] == '-') {
            if cs[i] == '-' {
                sign = -1;
            }
            i += 1;
        }
        let mut e = String::new();
        while i < cs.len() && cs[i].is_ascii_digit() {
            e.push(cs[i]);
            i += 1;
        }
        if e.is_empty() {
            return None;
        }
        exp = sign * e.parse::<i32>().ok()?;
    }
    if i != cs.len() {
        return None;
    }
    let mut body = String::new();
    if neg {
        body.push('-');
    }
    body.push_str(if int_part.is_empty() { "0" } else { &int_part });
    if seen_dot {
        body.push('.');
        body.push_str(if frac_part.is_empty() { "0" } else { &frac_part });
    }
    let base: f64 = body.parse().ok()?;
    Some(base * 10f64.powi(exp))
}

/// 日期串 → 序列号。只认 `yyyy-mm-dd` / `yyyy/mm/dd` 与 `m/d/yyyy`（年份必须 4 位）。
fn value_parse_date(p: &str, d1904: bool) -> Option<f64> {
    let sep = if p.contains('-') { '-' } else { '/' };
    let parts: Vec<&str> = p.split(sep).collect();
    if parts.len() != 3 {
        return None;
    }
    let a: i64 = parts[0].parse().ok()?;
    let b: i64 = parts[1].parse().ok()?;
    let c: i64 = parts[2].parse().ok()?;
    if parts[0].len() == 4 {
        ymd_to_serial(a as i32, b as u32, c as u32, d1904)
    } else if parts[2].len() == 4 {
        ymd_to_serial(c as i32, a as u32, b as u32, d1904)
    } else {
        None
    }
}

/// 时间串 `h:mm[:ss]` → (时, 分, 秒)。
fn value_parse_time(p: &str) -> Option<(i64, i64, i64)> {
    let cs: Vec<&str> = p.split(':').collect();
    if cs.len() < 2 || cs.len() > 3 {
        return None;
    }
    let h: i64 = cs[0].parse().ok()?;
    let m: i64 = cs[1].parse().ok()?;
    let s: i64 = if cs.len() == 3 { cs[2].parse().ok()? } else { 0 };
    if h < 0 || h > 24 || !(0..=59).contains(&m) || !(0..=59).contains(&s) {
        return None;
    }
    Some((h, m, s))
}

/// 日期 + 时间（空格分隔，可带 AM/PM）→ 序列号。
fn value_parse_datetime(s: &str, d1904: bool) -> Option<f64> {
    let mut date_serial: Option<f64> = None;
    let mut time: Option<(i64, i64, i64)> = None;
    let mut pm: Option<bool> = None;
    for p in s.split_whitespace() {
        let low = p.to_ascii_lowercase();
        if low == "am" || low == "pm" {
            pm = Some(low == "pm");
        } else if p.contains(':') {
            time = Some(value_parse_time(p)?);
        } else if p.contains('-') || p.contains('/') {
            date_serial = Some(value_parse_date(p, d1904)?);
        } else {
            return None;
        }
    }
    if date_serial.is_none() && time.is_none() {
        return None;
    }
    let frac = match time {
        None => 0.0,
        Some((mut h, m, s)) => {
            if let Some(is_pm) = pm {
                if is_pm && h < 12 {
                    h += 12;
                } else if !is_pm && h == 12 {
                    h = 0;
                }
            }
            (h * 3600 + m * 60 + s) as f64 / 86400.0
        }
    };
    Some(date_serial.unwrap_or(0.0) + frac)
}

/// VALUE(text)：数字（含千分位/指数/结尾百分号）或日期时间；认不出返回 None（#VALUE!）。
fn value_parse(text: &str, d1904: bool) -> Option<f64> {
    let mut body = text.trim();
    if body.is_empty() {
        return None;
    }
    let mut pcts = 0i32;
    while let Some(rest) = body.strip_suffix('%') {
        pcts += 1;
        body = rest.trim_end();
    }
    if body.is_empty() {
        return None;
    }
    let v = value_parse_datetime(body, d1904).or_else(|| value_parse_number(body))?;
    Some(v / 100f64.powi(pcts))
}

/// 罗马数字写法表：form 0 经典，1..4 逐级放宽减法对（与 Excel 文档示例一致）。
fn roman_pairs(form: i64) -> Vec<(u32, &'static str)> {
    let mut v: Vec<(u32, &'static str)> = vec![
        (1000, "M"), (900, "CM"), (500, "D"), (400, "CD"), (100, "C"), (90, "XC"),
        (50, "L"), (40, "XL"), (10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I"),
    ];
    if form >= 1 {
        v.extend([(950, "LM"), (450, "LD"), (95, "VC"), (45, "VL")]);
    }
    if form >= 2 {
        v.extend([(990, "XM"), (490, "XD"), (99, "IC"), (49, "IL")]);
    }
    if form >= 3 {
        v.extend([(995, "VM"), (495, "VD")]);
    }
    if form >= 4 {
        v.extend([(999, "IM"), (499, "ID")]);
    }
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v
}

/// v0.401：取整前的「商接近整数就视作整数」修正——0.3/0.1 在 f64 下是 2.9999999999999996，
/// 直接 floor 会得到 2 而不是 3（FLOOR.MATH(0.3,0.1) 应为 0.3）。容差按量级取相对 1e-12。
fn math_snap_int(q: f64) -> f64 {
    let r = q.round();
    if (q - r).abs() <= 1e-12 * r.abs().max(1.0) {
        r
    } else {
        q
    }
}

/// 在字符序列里找子串的全部不重叠出现位置（char 下标），`ci` 为大小写不敏感。
// v0.433（方向76）：文本族索引/分隔符口径对齐 Excel / GridCraft。
/// 文本位置与长度参数的严格数值转换：错误原样传播，文本数字与逻辑可转，其余 #VALUE!。
fn text_index_arg(v: Option<&Val>, default: f64) -> Result<f64, Val> {
    let n = match v {
        None => default,
        Some(Val::Err(e)) => return Err(Val::Err(e.clone())),
        Some(Val::Num(n)) => *n,
        Some(Val::Bool(b)) => if *b { 1.0 } else { 0.0 },
        Some(Val::Str(s)) => match value_parse_number(s.trim()) {
            Some(n) => n,
            None => return Err(Val::Err("#VALUE!".into())),
        },
    };
    if !n.is_finite() {
        return Err(Val::Err("#VALUE!".into()));
    }
    Ok(n)
}

/// 逐字符大小写折叠（1:1 保位，避免 to_lowercase 展开多字符造成下标错位）。
fn fold_char(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// SEARCH 通配符匹配：从 hay[start..] 找首个匹配 pat 的位置（0 基字符下标）。
/// `*` 任意串、`?` 任意单字符、`~` 转义，大小写不敏感；倒序 DP，O(n·m) 无递归栈风险。
fn wildcard_find_at(hay: &[char], pat: &[char], start: usize) -> Option<usize> {
    let n = hay.len();
    let m = pat.len();
    if m == 0 {
        return Some(start.min(n));
    }
    // dp[j] 表示从当前位置起 pat[j..] 能匹配该处后缀的某个前缀（SEARCH 不要求吞尽整串）。
    // 末尾 i=n 的初值：仅由 '*' 组成的剩余模式可匹配空前缀。
    let mut dp = vec![false; m + 1];
    let mut next = vec![false; m + 1];
    dp[m] = true;
    for j in (0..m).rev() {
        dp[j] = pat[j] == '*' && dp[j + 1];
    }
    let mut ans = None;
    for i in (0..=n).rev() {
        next[m] = true;
        for j in (0..m).rev() {
            let (advance, ch_ok) = if j + 1 < m && pat[j] == '~' {
                (j + 2, i < n && fold_char(hay[i]) == fold_char(pat[j + 1]))
            } else {
                (j + 1, i < n && (pat[j] == '?' || fold_char(hay[i]) == fold_char(pat[j])))
            };
            // `*` 匹配零字符退出到 pat[j+1..]（同轮 next[j+1] 已算好）；
            // 消耗 hay[i] 后仍需 pat[j..] 匹配 hay[i+1..]（上一轮 dp[j]）。
            let star = pat[j] == '*' && (next[j + 1] || (i < n && dp[j]));
            next[j] = star || (ch_ok && dp[advance]);
        }
        // 倒序扫描，最后一次命中的 i 即最小起点。
        if i >= start && next[0] {
            ans = Some(i);
        }
        std::mem::swap(&mut dp, &mut next);
    }
    ans
}

/// 多分隔符的非重叠匹配（返回升序 (start, end) 字符下标）；同一位置优先最长分隔符。
/// from_end=true 时自右向左扫描（供负 instance 使用）。空分隔符列表返回空。
fn text_instances_multi(hay: &[char], delims: &[Vec<char>], ci: bool, from_end: bool) -> Vec<(usize, usize)> {
    let mut ds: Vec<Vec<char>> = delims
        .iter()
        .filter(|d| !d.is_empty())
        .map(|d| if ci { d.iter().copied().map(fold_char).collect() } else { d.clone() })
        .collect();
    ds.sort_unstable();
    ds.dedup();
    if ds.is_empty() {
        return Vec::new();
    }
    let h: Vec<char> = if ci { hay.iter().copied().map(fold_char).collect() } else { hay.to_vec() };
    let longest_at = |pos: usize, before: bool| -> Option<usize> {
        ds.iter()
            .filter(|d| {
                if before {
                    pos >= d.len() && &h[pos - d.len()..pos] == d.as_slice()
                } else {
                    pos + d.len() <= h.len() && &h[pos..pos + d.len()] == d.as_slice()
                }
            })
            .map(Vec::len)
            .max()
    };
    let mut out = Vec::new();
    if from_end {
        let mut j = h.len();
        while j > 0 {
            match longest_at(j, true) {
                Some(l) => {
                    out.push((j - l, j));
                    j -= l;
                }
                None => j -= 1,
            }
        }
        out.reverse();
    } else {
        let mut i = 0;
        while i < h.len() {
            match longest_at(i, false) {
                Some(l) => {
                    out.push((i, i + l));
                    i += l;
                }
                None => i += 1,
            }
        }
    }
    out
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

/// 查找用的值相等（v0.429 文本不区分大小写；数字沿用 1e-9 容差供 SWITCH 等 `=` 语义）：
/// 与 criteria_matches 的条件语义分开——不解析比较符。
fn lookup_eq(a: &Val, b: &Val) -> bool {
    match (a, b) {
        (Val::Num(x), Val::Num(y)) => (x - y).abs() < 1e-9,
        (Val::Bool(x), Val::Bool(y)) => x == y,
        (Val::Err(_), _) | (_, Val::Err(_)) => false,
        _ => a.text().to_lowercase() == b.text().to_lowercase(),
    }
}

/// v0.429 查找族统一序：Excel 类型序（数字 < 文本 < 逻辑 < 错误），文本不区分大小写，
/// 数字按精确值比（不做 1e-9 容差——Excel 的 MATCH/VLOOKUP 近似二分对 0.30000000000000004 > 0.3 敏感）。
fn val_cmp(a: &Val, b: &Val) -> std::cmp::Ordering {
    fn rank(v: &Val) -> u8 {
        match v {
            Val::Num(_) => 0,
            Val::Str(_) => 1,
            Val::Bool(_) => 2,
            Val::Err(_) => 3,
        }
    }
    let (ra, rb) = (rank(a), rank(b));
    if ra != rb {
        return ra.cmp(&rb);
    }
    match (a, b) {
        (Val::Num(x), Val::Num(y)) => x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal),
        (Val::Str(x), Val::Str(y)) => x.to_lowercase().cmp(&y.to_lowercase()),
        (Val::Bool(x), Val::Bool(y)) => x.cmp(y),
        (Val::Err(x), Val::Err(y)) => x.cmp(y),
        _ => std::cmp::Ordering::Equal,
    }
}

fn lookup_same_type(a: &Val, b: &Val) -> bool {
    matches!(
        (a, b),
        (Val::Num(_), Val::Num(_)) | (Val::Str(_), Val::Str(_)) | (Val::Bool(_), Val::Bool(_))
    )
}

/// v0.429 精确匹配口径：数字精确相等、文本不区分大小写、逻辑相等，异类型/错误不匹配；
/// wild=true 且 needle 含 `*` `?` `~` 时走 Excel 通配符（仅文本对文本）。
fn lookup_equal_exact(needle: &Val, candidate: &Val, wild: bool) -> bool {
    match (needle, candidate) {
        (Val::Num(x), Val::Num(y)) => x == y,
        (Val::Str(x), Val::Str(y)) => {
            if wild && (x.contains('*') || x.contains('?') || x.contains('~')) {
                database_wildcard_match(y, x)
            } else {
                x.to_lowercase() == y.to_lowercase()
            }
        }
        (Val::Bool(x), Val::Bool(y)) => x == y,
        _ => false,
    }
}

fn find_lookup_exact(needle: &Val, hay: &[Val], wild: bool, reverse: bool) -> Option<usize> {
    let wild = wild && matches!(needle, Val::Str(s) if s.contains('*') || s.contains('?') || s.contains('~'));
    if reverse {
        hay.iter().rposition(|v| lookup_equal_exact(needle, v, wild))
    } else {
        hay.iter().position(|v| lookup_equal_exact(needle, v, wild))
    }
}

/// v0.429 Excel 近似二分（VLOOKUP/HLOOKUP/LOOKUP/MATCH match_type ±1）：
/// 跳过与 needle 异类型的格（故 `LOOKUP(9.9E+307, range)` 能取到末个数字）；
/// 相等时取连续相等段的最后一格；asc 取 <= needle 的最大项，desc 取 >= needle 的最小项。
fn bsearch_lookup(needle: &Val, hay: &[Val], desc: bool) -> Option<usize> {
    let mut lo = 0usize;
    let mut hi = hay.len().checked_sub(1)?;
    let mut best: Option<usize> = None;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let Some(j) = (lo..=mid).rev().find(|&j| lookup_same_type(needle, &hay[j])) else {
            lo = mid + 1;
            continue;
        };
        let o = val_cmp(&hay[j], needle);
        if o == std::cmp::Ordering::Equal {
            let mut k = j;
            while hay.get(k + 1).is_some_and(|w| lookup_same_type(needle, w) && val_cmp(w, needle) == std::cmp::Ordering::Equal) {
                k += 1;
            }
            return Some(k);
        }
        let before = if desc { o == std::cmp::Ordering::Greater } else { o == std::cmp::Ordering::Less };
        if before {
            best = Some(j);
            lo = mid + 1;
        } else if j == 0 {
            break;
        } else {
            hi = j - 1;
        }
    }
    best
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

/// VLOOKUP / HLOOKUP 共用（v0.429 按 Excel/GridCraft 口径重写）：
/// 首列（或首行）取键；approx=true 走 bsearch_lookup 近似二分，false 走精确（支持通配符、
/// 不区分大小写）；lookup 自身为错误直接传播。index 是 1 基列/行号。
fn lookup_scan(table: &RangeVal, lookup: &Val, index: usize, horizontal: bool, approx: bool) -> Val {
    if let Val::Err(e) = lookup {
        return Val::Err(e.clone());
    }
    let span = if horizontal { table.rows } else { table.cols };
    if index == 0 || index > span {
        return Val::Err("#REF!".into());
    }
    let keys: Vec<Val> = if horizontal {
        (0..table.cols).map(|c| table.at(0, c).cloned().unwrap_or(Val::Num(0.0))).collect()
    } else {
        (0..table.rows).map(|r| table.at(r, 0).cloned().unwrap_or(Val::Num(0.0))).collect()
    };
    let pos = if approx {
        bsearch_lookup(lookup, &keys, false)
    } else {
        find_lookup_exact(lookup, &keys, true, false)
    };
    match pos {
        Some(p) => if horizontal { table.at(index - 1, p) } else { table.at(p, index - 1) }
            .cloned()
            .unwrap_or(Val::Err("#N/A".into())),
        None => Val::Err("#N/A".into()),
    }
}

// ---------------------------------------------------------------------------
// v0.426 引用族与随机数：INDIRECT/OFFSET/AREAS/CELL/RAND/RANDBETWEEN
// ---------------------------------------------------------------------------

/// 动态构造引用单次最多物化的格数。求值器把区域展开成 `Vec<Val>`+`Vec<bool>`，
/// 整表级引用（A1:XFD1048576 ≈ 171 亿格）会直接耗尽内存；超出按 #REF! 拒绝（记边界）。
const REF_MAX_CELLS: usize = 1_000_000;
/// Excel 工作表行列上限（0 基：行 0..=1048575、列 0..=16383）。
const MAX_SHEET_ROWS: u32 = 1_048_576;
const MAX_SHEET_COLS: u32 = 16_384;

/// v0.426：把 INDIRECT 的引用文本拆成（表名, 地址部分）。
/// 表名可裸写（`Sheet2!A1`）或用单引号包裹（`'My Sheet'!A1`，内部 `''` 还原为 `'`）。
/// 外簿引用（`[Book]Sheet!A1`）、空表名、缺 `!` 的怪串返回 None（调用方报 #REF!）。
fn split_sheet_ref(s: &str) -> Option<(Option<String>, &str)> {
    if let Some(rest) = s.strip_prefix('\'') {
        let mut name = String::new();
        let mut chars = rest.char_indices().peekable();
        while let Some((i, ch)) = chars.next() {
            if ch == '\'' {
                if let Some(&(_, '\'')) = chars.peek() {
                    chars.next();
                    name.push('\'');
                    continue;
                }
                let tail = rest[i + 1..].strip_prefix('!')?;
                if name.is_empty() || tail.is_empty() || name.contains(['[', ']']) {
                    return None;
                }
                return Some((Some(name), tail));
            }
            name.push(ch);
        }
        None
    } else {
        match s.split_once('!') {
            Some((sn, rest)) => {
                if sn.is_empty() || rest.is_empty() || sn.contains(['[', ']']) {
                    None
                } else {
                    Some((Some(sn.to_string()), rest))
                }
            }
            None => Some((None, s)),
        }
    }
}

/// v0.426：R1C1 引用解析（`R3C2`、`R[-1]C[1]`、`R3C2:R5C4`，亦接受 `RC` 相对零偏移）。
/// 绝对行列 1 基；`[k]` 为相对当前格的偏移（at 为 None 时相对引用判非法）。
/// 返回规范化后的 0 基 (r1,c1,r2,c2)；任何一段非法、越出 0 基下界返回 None（调用方报 #REF!）。
fn parse_r1c1_range(s: &str, at: Option<(u32, u32)>) -> Option<(u32, u32, u32, u32)> {
    let (a, b) = match s.split_once(':') {
        Some((x, y)) => (x, y),
        None => (s, s),
    };
    let (r1, c1) = parse_r1c1_cell(a, at)?;
    let (r2, c2) = parse_r1c1_cell(b, at)?;
    if r1 < 0 || c1 < 0 || r2 < 0 || c2 < 0 {
        return None;
    }
    let (r1, c1, r2, c2) = (r1 as u32, c1 as u32, r2 as u32, c2 as u32);
    Some((r1.min(r2), c1.min(c2), r1.max(r2), c1.max(c2)))
}

fn parse_r1c1_cell(s: &str, at: Option<(u32, u32)>) -> Option<(i64, i64)> {
    let t = s.trim().to_ascii_uppercase();
    let rest = t.strip_prefix('R')?;
    let (r, rest) = parse_r1c1_part(rest, at.map(|(r, _)| r as i64))?;
    let rest = rest.strip_prefix('C')?;
    let (c, rest) = parse_r1c1_part(rest, at.map(|(_, c)| c as i64))?;
    if !rest.is_empty() {
        return None;
    }
    Some((r, c))
}

/// R/C 之后的一段：`<数字>` 绝对（1 基，返回 <数字>−1）、`[<偏移>]` 相对、或省略（相对 0）。
fn parse_r1c1_part<'s>(s: &'s str, base: Option<i64>) -> Option<(i64, &'s str)> {
    if let Some(stripped) = s.strip_prefix('[') {
        let close = stripped.find(']')?;
        let off: i64 = stripped[..close].parse().ok()?;
        let b = base?;
        return Some((b.checked_add(off)?, &stripped[close + 1..]));
    }
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return Some((base?, s));
    }
    let n: i64 = s[..i].parse().ok()?;
    if n < 1 {
        return None;
    }
    Some((n - 1, &s[i..]))
}

/// v0.426：表名在公式里的写法复用 `quote_sheet_name`（裸写或单引号包裹，内部 `'` 双写）。

/// v0.426：RAND/RANDBETWEEN 的伪随机数（[0,1)），无新依赖：splitmix64 步进 + 全局原子计数，
/// 每次调用序列不重（并发求值也不撞）；进程内首次调用混入纳秒时间戳做种子。
fn rand_unit() -> f64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static STATE: AtomicU64 = AtomicU64::new(0);
    let mut s = STATE.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed);
    if s == 0 {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        s = t ^ 0x243F_6A88_85A3_08D3;
        if s == 0 {
            s = 0xD1B5_4A32_D192_ED03;
        }
    }
    let mut z = s.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    ((z >> 11) as f64) * (1.0 / 9_007_199_254_740_992.0)
}

/// v0.426：RANDBETWEEN(bottom, top)——下界向上取整、上界向下取整后取闭区间整数。
/// 下界大于上界或跨度超 2^53 → #NUM!；非数值 → #VALUE!；错误值原样传播。
fn eval_randbetween(args: &[Arg]) -> Val {
    if args.len() != 2 {
        return Val::Err("#VALUE!".into());
    }
    let mut ends = [0.0f64; 2];
    for (i, a) in args.iter().enumerate() {
        let v = a.scalar();
        if let Val::Err(e) = v {
            return Val::Err(e);
        }
        let parsed = num_strict(Some(&v)).or_else(|| match &v {
            Val::Str(s) => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
            _ => None,
        });
        match parsed {
            Some(x) => ends[i] = x,
            None => return Val::Err("#VALUE!".into()),
        }
    }
    let lo = ends[0].ceil();
    let hi = ends[1].floor();
    if !lo.is_finite() || !hi.is_finite() || lo > hi {
        return Val::Err("#NUM!".into());
    }
    if hi - lo >= 9_007_199_254_740_992.0 {
        return Val::Err("#NUM!".into());
    }
    let v = (lo + (rand_unit() * (hi - lo + 1.0)).floor()).min(hi);
    Val::Num(v)
}

/// 求值入口（单表，无跨表上下文）。既有测试用它；生产路径都走 eval_opt（带 at）。
#[allow(dead_code)]
fn eval_with(src: &str, sheet: &crate::xlsx::SheetPayload, stack: &mut HashSet<String>) -> Result<Val, CmdError> {
    // v0.390：单表求值只建本表一份索引
    let index = EvalIndex::from_sheet(sheet);
    eval_opt(src, None, sheet, stack, &index, None)
}

/// 求值入口（带可选工作簿上下文，跨表引用靠它；index 为求值链共享的坐标索引；
/// `at` 为公式所在格的 0 基坐标，v0.426 起供 ROW()/COLUMN() 无参、CELL 缺省引用与 R1C1 相对坐标用）。
fn eval_opt(
    src: &str,
    book: Option<&crate::xlsx::WorkbookPayload>,
    sheet: &crate::xlsx::SheetPayload,
    stack: &mut HashSet<String>,
    index: &EvalIndex,
    at: Option<(u32, u32)>,
) -> Result<Val, CmdError> {
    let toks = tokenize(src)?;
    // v0.427：日期系统随工作簿走；无簿上下文（单表求值/纯文本）按 1900。
    let d1904 = book.is_some_and(|b| b.date_1904);
    let mut p = Parser { toks, pos: 0, sheet, book, stack, index, at, d1904 };
    p.expr()
}

/// 求值入口（整本工作簿 + 目标表名），供命令层在跨表场景下调用。
fn eval_in_book(
    src: &str,
    book: &crate::xlsx::WorkbookPayload,
    sheet_name: &str,
    stack: &mut HashSet<String>,
) -> Result<Val, CmdError> {
    // 单条公式求值：入口建一份整本索引（v0.390）；批量求值（recalc）走 indexed 版共用一份
    let index = EvalIndex::from_book(book);
    eval_in_book_indexed(src, book, sheet_name, stack, &index, None)
}

/// v0.426：带「公式所在格」上下文的整本求值入口（命令层 formula.eval 传 cell 时用）。
fn eval_in_book_at(
    src: &str,
    book: &crate::xlsx::WorkbookPayload,
    sheet_name: &str,
    at: Option<(u32, u32)>,
) -> Result<Val, CmdError> {
    let index = EvalIndex::from_book(book);
    let mut stack = HashSet::new();
    eval_in_book_indexed(src, book, sheet_name, &mut stack, &index, at)
}

/// v0.390：带现成索引的整本求值入口——`workbook.recalc` 几千条公式共用一份索引。
/// v0.426：加 `at`（公式所在格坐标，缺省 None）。
fn eval_in_book_indexed(
    src: &str,
    book: &crate::xlsx::WorkbookPayload,
    sheet_name: &str,
    stack: &mut HashSet<String>,
    index: &EvalIndex,
    at: Option<(u32, u32)>,
) -> Result<Val, CmdError> {
    let sheet = book
        .sheets
        .iter()
        .find(|s| s.name == sheet_name)
        .ok_or_else(|| CmdError::NoSheet(sheet_name.to_string()))?;
    eval_opt(src, Some(book), sheet, stack, index, at)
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
            // v0.379：布局信息一并回，Agent 不必再读文件就能核对合并/隐藏/尺寸。
            let heights: serde_json::Map<String, Value> = sh
                .row_heights
                .iter()
                .map(|(r, h)| ((r + 1).to_string(), json!(h)))
                .collect();
            let widths: serde_json::Map<String, Value> = sh
                .col_widths
                .iter()
                .map(|(c, w)| ((c + 1).to_string(), json!(w)))
                .collect();
            json!({
                "name": sh.name, "rows": max_r, "cols": max_c, "cells": sh.cells.len(),
                "merges": sh.merges.len(),
                "notes": sh.notes.len(), "links": sh.links.len(),
                "dataValidations": sh.data_validations.len(),
                "condFormats": sh.cond_formats.len(),
                "hiddenRows": sh.hidden_rows.iter().map(|x| x + 1).collect::<Vec<_>>(),
                "hiddenCols": sh.hidden_cols.iter().map(|x| x + 1).collect::<Vec<_>>(),
                "rowHeights": heights, "colWidths": widths,
                "freeze": freeze_value(sh),
                "filter": sh.filter.as_ref().map(|f| rect_a1(&f.range)),
            })
        })
        .collect();
    Ok(json!({
        "sheets": sheets, "path": s.path, "dirty": s.dirty,
        "definedNames": s.workbook.defined_names.len()
    }))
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
    let mut out = json!({ "sheet": name, "range": a1, "values": rows });
    // v0.376：可选样式矩阵。缺省不回样式（保持旧输出形状），styles:true 时每格一枚
    // CellStyle 对象或 null——与 values 同形，便于 Agent 一格一格对读。
    if p.get("styles").and_then(|v| v.as_bool()).unwrap_or(false) {
        let index = cell_index(sh);
        let mut styles: Vec<Value> = Vec::with_capacity((r2 - r1 + 1) as usize);
        for r in r1..=r2 {
            let mut line: Vec<Value> = Vec::with_capacity((c2 - c1 + 1) as usize);
            for c in c1..=c2 {
                let st = index
                    .get(&(r, c))
                    .map(|&i| &sh.cells[i])
                    .and_then(|x| x.s.as_ref())
                    .filter(|x| x.has_any());
                line.push(match st {
                    Some(st) => serde_json::to_value(st).unwrap_or(Value::Null),
                    None => Value::Null,
                });
            }
            styles.push(Value::Array(line));
        }
        out["styles"] = Value::Array(styles);
    }
    Ok(out)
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
    let mut index = cell_index(sh);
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
            let key = (r, c);
            let (v, f) = cell_from_json(val);
            match index.get(&key).copied() {
                Some(k) => {
                    sh.cells[k].v = v;
                    sh.cells[k].f = f;
                }
                None => {
                    index.insert(key, sh.cells.len());
                    sh.cells.push(CellPayload { r, c, v, f, s: None });
                }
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

// ---------------------------------------------------------------------------
// v0.376 区域格式（对标 GridCraft 的 format_range）
// ---------------------------------------------------------------------------

/// 一格样式的差量：外层 `Option` 管「这一字段有没有出现在参数里」，
/// 内层管「值是 null（清除）还是真值」。缺省字段一律不动，便于多轮叠加。
#[derive(Default)]
struct StylePatch {
    bold: Option<Option<bool>>,
    italic: Option<Option<bool>>,
    font_size: Option<Option<f64>>,
    font_name: Option<Option<String>>,
    font_color: Option<Option<String>>,
    fill_color: Option<Option<String>>,
    number_format: Option<Option<String>>,
    h_align: Option<Option<String>>,
    v_align: Option<Option<String>>,
    wrap: Option<Option<bool>>,
    border: Option<Option<(String, Option<String>)>>,
}

impl StylePatch {
    fn is_empty(&self) -> bool {
        self.bold.is_none()
            && self.italic.is_none()
            && self.font_size.is_none()
            && self.font_name.is_none()
            && self.font_color.is_none()
            && self.fill_color.is_none()
            && self.number_format.is_none()
            && self.h_align.is_none()
            && self.v_align.is_none()
            && self.wrap.is_none()
            && self.border.is_none()
    }

    fn fields(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if self.bold.is_some() { out.push("bold"); }
        if self.italic.is_some() { out.push("italic"); }
        if self.font_size.is_some() { out.push("fontSize"); }
        if self.font_name.is_some() { out.push("fontName"); }
        if self.font_color.is_some() { out.push("fontColor"); }
        if self.fill_color.is_some() { out.push("fillColor"); }
        if self.number_format.is_some() { out.push("numberFormat"); }
        if self.h_align.is_some() { out.push("horizontalAlign"); }
        if self.v_align.is_some() { out.push("verticalAlign"); }
        if self.wrap.is_some() { out.push("wrapText"); }
        if self.border.is_some() { out.push("border"); }
        out
    }

    /// 合并进一格现有样式：只覆盖说了话的字段，主题色与显式色互斥（显式色赢）。
    fn apply(&self, st: &mut CellStyle) {
        if let Some(v) = self.bold {
            st.bl = v.unwrap_or(false);
        }
        if let Some(v) = self.italic {
            st.it = v.unwrap_or(false);
        }
        if let Some(v) = self.font_size {
            st.fs = v;
        }
        if let Some(v) = &self.font_name {
            st.ff = v.clone();
        }
        if let Some(v) = &self.font_color {
            st.cl = v.clone();
            st.cl_theme = None;
        }
        if let Some(v) = &self.fill_color {
            st.bg = v.clone();
            st.bg_theme = None;
        }
        if let Some(v) = &self.number_format {
            st.nf = v.clone();
        }
        if let Some(v) = &self.h_align {
            st.ho = v.clone();
        }
        if let Some(v) = &self.v_align {
            st.vo = v.clone();
        }
        if let Some(v) = self.wrap {
            st.wb = v.unwrap_or(false);
        }
        if let Some(v) = &self.border {
            match v {
                Some((style, color)) => {
                    let side = BorderSide { s: Some(style.clone()), c: color.clone() };
                    st.bd = Some(CellBorder {
                        t: Some(side.clone()),
                        r: Some(side.clone()),
                        b: Some(side.clone()),
                        l: Some(side),
                    });
                }
                None => st.bd = None,
            }
        }
    }
}

fn field_bool(p: &Value, key: &str) -> Result<Option<Option<bool>>, CmdError> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::Bool(b)) => Ok(Some(Some(*b))),
        Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是布尔值或 null"))),
    }
}

fn field_text(p: &Value, key: &str) -> Result<Option<Option<String>>, CmdError> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(Some(Some(s.clone()))),
        Some(Value::String(_)) => Err(CmdError::BadArgs(format!("{key} 不能是空串"))),
        Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是字符串或 null"))),
    }
}

/// 颜色：`#rrggbb` / `rrggbb` / `#rgb` 三档，统一成小写 `#rrggbb` 落进模型。
fn norm_hex(raw: &str, key: &str) -> Result<String, CmdError> {
    let s = raw.trim();
    let body = s.strip_prefix('#').unwrap_or(s);
    let is_hex = |x: &str| x.chars().all(|c| c.is_ascii_hexdigit());
    if body.len() == 3 && is_hex(body) {
        let mut out = String::from('#');
        for ch in body.chars() {
            out.push(ch);
            out.push(ch);
        }
        return Ok(out.to_ascii_lowercase());
    }
    if body.len() == 6 && is_hex(body) {
        return Ok(format!("#{}", body.to_ascii_lowercase()));
    }
    Err(CmdError::BadArgs(format!("{key} 必须是 #rrggbb / #rgb 形式的颜色")))
}

fn field_color(p: &Value, key: &str) -> Result<Option<Option<String>>, CmdError> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(norm_hex(s, key)?))),
        Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是颜色字符串或 null"))),
    }
}

fn field_size(p: &Value, key: &str) -> Result<Option<Option<f64>>, CmdError> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() && n > 0.0 && n <= 409.0 => Ok(Some(Some(n))),
            _ => Err(CmdError::BadArgs(format!("{key} 必须是 (0,409] 的字号"))),
        },
    }
}

fn field_align(p: &Value, key: &str, allowed: &[&str]) -> Result<Option<Option<String>>, CmdError> {
    match p.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => {
            if allowed.contains(&s.as_str()) {
                Ok(Some(Some(s.clone())))
            } else {
                Err(CmdError::BadArgs(format!("{key} 只认 {}", allowed.join(" / "))))
            }
        }
        Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是字符串或 null"))),
    }
}

fn field_border(p: &Value) -> Result<Option<Option<(String, Option<String>)>>, CmdError> {
    match p.get("border") {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(style)) => {
            if crate::xlsx::border_type(style).is_none() {
                return Err(CmdError::BadArgs(format!("border 不认这种线型 {style}")));
            }
            Ok(Some(Some((style.clone(), None))))
        }
        Some(Value::Object(obj)) => {
            let style = match obj.get("style") {
                None => "thin".to_string(),
                Some(Value::String(s)) if crate::xlsx::border_type(s).is_some() => s.clone(),
                Some(Value::String(s)) => {
                    return Err(CmdError::BadArgs(format!("border.style 不认这种线型 {s}")));
                }
                Some(_) => return Err(CmdError::BadArgs("border.style 必须是字符串".into())),
            };
            let color = match obj.get("color") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(norm_hex(s, "border.color")?),
                Some(_) => return Err(CmdError::BadArgs("border.color 必须是颜色字符串".into())),
            };
            Ok(Some(Some((style, color))))
        }
        Some(_) => Err(CmdError::BadArgs("border 必须是线型字符串、{style,color} 对象或 null".into())),
    }
}

impl StylePatch {
    fn parse(p: &Value) -> Result<Self, CmdError> {
        Ok(Self {
            bold: field_bool(p, "bold")?,
            italic: field_bool(p, "italic")?,
            font_size: field_size(p, "fontSize")?,
            font_name: field_text(p, "fontName")?,
            font_color: field_color(p, "fontColor")?,
            fill_color: field_color(p, "fillColor")?,
            number_format: field_text(p, "numberFormat")?,
            h_align: field_align(p, "horizontalAlign", &["left", "center", "right", "justify"])?,
            v_align: field_align(p, "verticalAlign", &["top", "middle", "bottom"])?,
            wrap: field_bool(p, "wrapText")?,
            border: field_border(p)?,
        })
    }
}

/// range.format：把一组格式差量铺到区域里每一格（含空格的「只带样式」格），
/// 只改内存工作簿，写盘仍由 workbook.save 决定。与 GridCraft format_range 同形：
/// 缺省字段不动、显式 null 清除，多轮叠加不会把上一轮的字色/底色洗掉。
fn cmd_format(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let patch = StylePatch::parse(p)?;
    if patch.is_empty() {
        return Err(CmdError::BadArgs(
            "没有可应用的格式字段（支持 bold/italic/fontSize/fontName/fontColor/fillColor/numberFormat/horizontalAlign/verticalAlign/wrapText/border）".into(),
        ));
    }
    // 防一枚 "A1:XFD1048576" 把内存铺穿：格式是「逐格长格」，比读/写更怕大区域
    let count = (u64::from(r2) - u64::from(r1) + 1) * (u64::from(c2) - u64::from(c1) + 1);
    if count > 100_000 {
        return Err(CmdError::BadArgs(format!(
            "区域 {a1} 有 {count} 格，超过单次格式上限 100000；请分块调用"
        )));
    }
    let sh = s.sheet_mut(&name)?;
    let mut index = cell_index(sh);
    let mut touched = 0usize;
    for r in r1..=r2 {
        for c in c1..=c2 {
            let key = (r, c);
            let k = match index.get(&key).copied() {
                Some(k) => k,
                None => {
                    index.insert(key, sh.cells.len());
                    sh.cells.push(CellPayload { r, c, v: None, f: None, s: None });
                    sh.cells.len() - 1
                }
            };
            let cell = &mut sh.cells[k];
            let mut st = cell.s.take().unwrap_or_default();
            patch.apply(&mut st);
            // 全清之后不留一枚空样式：has_any=false 的 s 会让写手多写一张 s= 索引
            cell.s = if st.has_any() { Some(st) } else { None };
            touched += 1;
        }
    }
    s.dirty = true;
    Ok(json!({
        "sheet": name, "range": a1,
        "covered": format!("{}:{}", a1_of(r1, c1), a1_of(r2, c2)),
        "cells": touched,
        "fields": patch.fields(),
    }))
}

// ---------------------------------------------------------------------------
// v0.384 工作簿起点与导出：create / exportCsv / cell.get
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// v0.385 命名区域：name.set / name.list / name.delete
// ---------------------------------------------------------------------------

fn check_defined_name(name: &str) -> Result<(), CmdError> {
    let n = name.trim();
    if n.is_empty() {
        return Err(CmdError::BadArgs("name 不能为空".into()));
    }
    if n.chars().count() > 255 {
        return Err(CmdError::BadArgs("name 最长 255 个字符".into()));
    }
    let mut it = n.chars();
    let first = it.next().unwrap();
    if !(first.is_alphabetic() || first == '_') {
        return Err(CmdError::BadArgs(
            "name 必须以字母或下划线开头".into(),
        ));
    }
    if !n
        .chars()
        .all(|ch| ch.is_alphanumeric() || ch == '_' || ch == '.')
    {
        return Err(CmdError::BadArgs(
            "name 只能含字母、数字、下划线与点".into(),
        ));
    }
    let bare = n.replace('$', "");
    if parse_a1(&bare).is_ok() {
        return Err(CmdError::BadArgs("name 不能长得像单元格引用".into()));
    }
    let up = n.to_ascii_uppercase();
    if up == "R" || up == "C" {
        return Err(CmdError::BadArgs("name 不能是 R 或 C".into()));
    }
    if let Some(rest) = up.strip_prefix('R') {
        if let Some((row, col)) = rest.split_once('C') {
            if !row.is_empty()
                && !col.is_empty()
                && row.chars().all(|c| c.is_ascii_digit())
                && col.chars().all(|c| c.is_ascii_digit())
            {
                return Err(CmdError::BadArgs("name 不能是 R1C1 引用".into()));
            }
        }
    }
    if up == "TRUE" || up == "FALSE" {
        return Err(CmdError::BadArgs("name 不能是 TRUE/FALSE".into()));
    }
    Ok(())
}

fn name_scope(s: &Session, p: &Value) -> Result<Option<String>, CmdError> {
    match p.get("sheet") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let name = raw.trim();
            if name.is_empty() {
                return Err(CmdError::BadArgs("sheet 为空；要工作簿级名字请省略".into()));
            }
            if !s.workbook.sheets.iter().any(|x| x.name == name) {
                return Err(CmdError::NoSheet(name.to_string()));
            }
            Ok(Some(name.to_string()))
        }
        Some(_) => Err(CmdError::BadArgs("sheet 必须是字符串或 null".into())),
    }
}

fn cmd_name_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "name")?.trim().to_string();
    check_defined_name(&name)?;
    let scope = name_scope(s, p)?;
    let raw = param_str(p, "value")?.trim();
    let value = raw.strip_prefix('=').unwrap_or(raw).trim().to_string();
    if value.is_empty() {
        return Err(CmdError::BadArgs("value 不能为空".into()));
    }
    if value.chars().count() > 8192 {
        return Err(CmdError::BadArgs("value 最长 8192 个字符".into()));
    }
    let hidden = match p.get("hidden") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(CmdError::BadArgs("hidden 必须是布尔".into())),
    };
    let comment = opt_text(p, "comment", 255)?;
    let d = crate::xlsx_names::DefinedName {
        name: name.clone(),
        value,
        sheet: scope.clone(),
        hidden,
        comment,
    };
    let pos = s
        .workbook
        .defined_names
        .iter()
        .position(|x| x.name.eq_ignore_ascii_case(&name) && x.sheet == scope);
    let created = pos.is_none();
    match pos {
        Some(i) => s.workbook.defined_names[i] = d,
        None => s.workbook.defined_names.push(d),
    }
    s.dirty = true;
    Ok(json!({
        "name": name, "sheet": scope, "created": created,
        "total": s.workbook.defined_names.len()
    }))
}

fn cmd_name_list(s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    let mut list: Vec<&crate::xlsx_names::DefinedName> = s.workbook.defined_names.iter().collect();
    list.sort_by(|a, b| {
        a.sheet
            .as_deref()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b.sheet.as_deref().unwrap_or("").to_lowercase())
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    let items: Vec<Value> = list
        .iter()
        .map(|d| {
            json!({
                "name": d.name, "value": d.value, "sheet": d.sheet,
                "hidden": d.hidden, "comment": d.comment
            })
        })
        .collect();
    Ok(json!({ "count": items.len(), "names": items }))
}

fn cmd_name_delete(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "name")?.trim().to_string();
    if name.is_empty() {
        return Err(CmdError::BadArgs("name 不能为空".into()));
    }
    let scope = name_scope(s, p)?;
    let pos = s
        .workbook
        .defined_names
        .iter()
        .position(|x| x.name.eq_ignore_ascii_case(&name) && x.sheet == scope);
    let Some(i) = pos else {
        return Err(CmdError::BadArgs(format!(
            "没有名字「{name}」{}",
            scope.as_deref().map(|x| format!("（作用域 {x}）")).unwrap_or_default()
        )));
    };
    s.workbook.defined_names.remove(i);
    s.dirty = true;
    Ok(json!({
        "name": name, "sheet": scope, "removed": true,
        "total": s.workbook.defined_names.len()
    }))
}

// ---------------------------------------------------------------------------
// v0.386 冻结窗格：freeze.get / freeze.set / freeze.clear
// ---------------------------------------------------------------------------

fn freeze_value(sh: &crate::xlsx::SheetPayload) -> Value {
    match &sh.freeze {
        Some(f) => json!({
            "rows": f.rows, "cols": f.cols,
            // 冻结带右下角就是可滚动区的左上格；rows=1,cols=0 → A2
            "cell": a1_of(f.rows, f.cols)
        }),
        None => Value::Null,
    }
}

fn freeze_axis(p: &Value, key: &str, max: u64) -> Result<u32, CmdError> {
    let n = match p.get(key) {
        None | Some(Value::Null) => 0,
        Some(v) => v
            .as_u64()
            .ok_or_else(|| CmdError::BadArgs(format!("{key} 必须是 0 基非负整数")))?,
    };
    if n > max {
        return Err(CmdError::BadArgs(format!("{key} 超出上限 {max}")));
    }
    Ok(n as u32)
}

fn cmd_freeze_get(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let sh = s.sheet(name)?;
    Ok(json!({ "sheet": name, "freeze": freeze_value(sh) }))
}

fn cmd_freeze_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let rows = freeze_axis(p, "rows", 1_048_575)?;
    let cols = freeze_axis(p, "cols", 16_383)?;
    if rows == 0 && cols == 0 {
        return Err(CmdError::BadArgs(
            "rows 与 cols 至少要有一个 >0；清冻请用 freeze.clear".into(),
        ));
    }
    let sh = s.sheet_mut(&name)?;
    sh.freeze = Some(crate::xlsx::Freeze { rows, cols });
    let fz = freeze_value(sh);
    s.dirty = true;
    Ok(json!({ "sheet": name, "freeze": fz, "changed": true }))
}

fn cmd_freeze_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let sh = s.sheet_mut(&name)?;
    let changed = sh.freeze.take().is_some();
    if changed {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "freeze": Value::Null, "cleared": changed }))
}

// ---------------------------------------------------------------------------
// v0.387 自动筛选：filter.get / filter.set / filter.clear
// ---------------------------------------------------------------------------

fn filter_scalar_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn filter_op_ok(op: &str) -> bool {
    matches!(
        op,
        "equal"
            | "notEqual"
            | "greaterThan"
            | "greaterThanOrEqual"
            | "lessThan"
            | "lessThanOrEqual"
            | "beginsWith"
            | "notBeginsWith"
            | "doesNotBeginWith"
            | "endsWith"
            | "notEndsWith"
            | "doesNotEndWith"
            | "contains"
            | "notContains"
            | "doesNotContain"
    )
}

fn filter_out_a1(out: &Option<Vec<u32>>) -> Value {
    match out {
        Some(rows) => json!(rows.iter().map(|r| r + 1).collect::<Vec<_>>()),
        None => Value::Null,
    }
}

fn filter_value(sh: &crate::xlsx::SheetPayload) -> Value {
    let Some(f) = &sh.filter else {
        return Value::Null;
    };
    let columns: Vec<Value> = f
        .columns
        .iter()
        .map(|fc| {
            let rel = fc.col.saturating_sub(f.range.start_column) + 1;
            json!({
                "col": rel,
                "list": fc.list.clone(),
                "blank": fc.blank,
                "custom": fc.custom.as_ref().map(|cu| json!({
                    "and": cu.and,
                    "items": cu.items.iter().map(|it| json!({"op": it.op.clone(), "v": it.v.clone()})).collect::<Vec<_>>()
                }))
            })
        })
        .collect();
    json!({
        "range": rect_a1(&f.range),
        "columns": columns,
        "filteredOut": filter_out_a1(&f.filtered_out),
    })
}

fn cmd_filter_get(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?;
    let sh = s.sheet(name)?;
    Ok(json!({ "sheet": name, "filter": filter_value(sh) }))
}

fn cmd_filter_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let width = c2 - c1 + 1;
    let items = match p.get("columns") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(a)) => a.as_slice(),
        Some(_) => return Err(CmdError::BadArgs("columns 必须是数组".into())),
    };
    let mut columns: Vec<crate::xlsx::FilterColumnPayload> = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    for item in items {
        let obj = item
            .as_object()
            .ok_or_else(|| CmdError::BadArgs("columns 的每一项必须是对象".into()))?;
        let rel = obj
            .get("col")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| CmdError::BadArgs("每列必须给 1 基 col".into()))?;
        if rel == 0 || rel > u64::from(width) {
            return Err(CmdError::BadArgs(format!(
                "col={rel} 超出筛选区列数 {width}"
            )));
        }
        let abs = c1 + (rel - 1) as u32;
        if !seen.insert(abs) {
            return Err(CmdError::BadArgs(format!("col={rel} 重复")));
        }
        let mut fc = crate::xlsx::FilterColumnPayload {
            col: abs,
            ..Default::default()
        };
        let list = match obj.get("list") {
            None | Some(Value::Null) => None,
            Some(Value::Array(a)) => {
                if a.is_empty() {
                    return Err(CmdError::BadArgs("list 不能是空数组".into()));
                }
                let mut vals = Vec::new();
                for v in a {
                    let s = filter_scalar_text(v)
                        .ok_or_else(|| CmdError::BadArgs("list 只能放字符串/数字/布尔".into()))?;
                    vals.push(s);
                }
                Some(vals)
            }
            Some(_) => return Err(CmdError::BadArgs("list 必须是数组".into())),
        };
        let blank = match obj.get("blank") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(CmdError::BadArgs("blank 必须是布尔".into())),
        };
        let custom = match obj.get("custom") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let cu = v
                    .as_object()
                    .ok_or_else(|| CmdError::BadArgs("custom 必须是对象".into()))?;
                let its = cu
                    .get("items")
                    .and_then(|x| x.as_array())
                    .ok_or_else(|| CmdError::BadArgs("custom.items 必须是数组".into()))?;
                if its.is_empty() || its.len() > 2 {
                    return Err(CmdError::BadArgs(
                        "custom.items 需要 1~2 条（OOXML 上限两条）".into(),
                    ));
                }
                let mut out_items = Vec::new();
                for it in its {
                    let io = it
                        .as_object()
                        .ok_or_else(|| CmdError::BadArgs("custom.items 的每条必须是对象".into()))?;
                    let op = match io.get("op") {
                        None | Some(Value::Null) => "equal".to_string(),
                        Some(Value::String(s)) if filter_op_ok(s) => s.clone(),
                        Some(Value::String(_)) => {
                            return Err(CmdError::BadArgs(
                                "custom.op 不认；可用 equal/notEqual/greaterThan/…/contains".into(),
                            ))
                        }
                        Some(_) => return Err(CmdError::BadArgs("custom.op 必须是字符串".into())),
                    };
                    let val = io
                        .get("v")
                        .and_then(filter_scalar_text)
                        .ok_or_else(|| CmdError::BadArgs("custom.items 每条要给 v".into()))?;
                    out_items.push(crate::xlsx::CustomFilterItem {
                        op: Some(op),
                        v: val,
                    });
                }
                let and = match cu.get("and") {
                    None | Some(Value::Null) => None,
                    Some(Value::Bool(b)) => Some(*b),
                    Some(_) => return Err(CmdError::BadArgs("custom.and 必须是布尔".into())),
                };
                Some(crate::xlsx::CustomFilters {
                    and,
                    items: out_items,
                })
            }
        };
        if list.is_some() && custom.is_some() {
            return Err(CmdError::BadArgs(
                "同一列不能同时给 list 与 custom（OOXML 只装得下一类）".into(),
            ));
        }
        let has = list.is_some() || custom.is_some() || blank == Some(true);
        if !has {
            return Err(CmdError::BadArgs(
                "每列至少给 list、custom 或 blank:true 之一".into(),
            ));
        }
        fc.list = list;
        fc.blank = blank;
        fc.custom = custom;
        columns.push(fc);
    }
    let sh = s.sheet_mut(&name)?;
    // 旧筛选藏起来的行先放回来；用户自己藏的行不在 filtered_out 里，保持原样。
    if let Some(old) = sh.filter.take() {
        if let Some(out) = old.filtered_out {
            let gone: HashSet<u32> = out.into_iter().collect();
            sh.hidden_rows.retain(|r| !gone.contains(r));
        }
    }
    sh.filter = Some(crate::xlsx::SheetFilterPayload {
        range: rect_of(r1, c1, r2, c2),
        columns,
        filtered_out: None,
    });
    let fv = filter_value(sh);
    s.dirty = true;
    Ok(json!({ "sheet": name, "filter": fv, "changed": true }))
}

fn cmd_filter_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let sh = s.sheet_mut(&name)?;
    let Some(old) = sh.filter.take() else {
        return Ok(json!({ "sheet": name, "filter": Value::Null, "cleared": false }));
    };
    if let Some(out) = old.filtered_out {
        let gone: HashSet<u32> = out.into_iter().collect();
        sh.hidden_rows.retain(|r| !gone.contains(r));
    }
    s.dirty = true;
    Ok(json!({ "sheet": name, "filter": Value::Null, "cleared": true }))
}

fn cmd_workbook_create(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let path = param_str(p, "path")?.to_string();
    let mut names: Vec<String> = match p.get("sheets") {
        None | Some(Value::Null) => vec!["Sheet1".into()],
        Some(Value::Array(a)) => {
            let mut out = Vec::new();
            for v in a {
                let name = v
                    .as_str()
                    .ok_or_else(|| CmdError::BadArgs("sheets 里必须全是字符串".into()))?;
                check_sheet_name(name)?;
                out.push(name.to_string());
            }
            out
        }
        Some(_) => return Err(CmdError::BadArgs("sheets 必须是字符串数组".into())),
    };
    if names.is_empty() {
        names.push("Sheet1".into());
    }
    let mut seen = HashSet::new();
    names.retain(|n| seen.insert(n.to_lowercase()));
    let sheets: Vec<SheetPayload> = names
        .iter()
        .map(|n| SheetPayload { name: n.clone(), ..Default::default() })
        .collect();
    s.workbook = WorkbookPayload { sheets, ..Default::default() };
    s.path = Some(path.clone());
    s.dirty = true;
    Ok(json!({ "path": path, "sheets": names }))
}

fn cmd_export_csv(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let path = param_str(p, "path")?.to_string();
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let mut temp = WorkbookPayload::default();
    temp.sheets.push(sh.clone());
    let text = crate::csv::to_csv(&temp);
    let bytes = text.len();
    let rows = sh.cells.iter().map(|c| c.r + 1).max().unwrap_or(0);
    let cols = sh.cells.iter().map(|c| c.c + 1).max().unwrap_or(0);
    std::fs::write(&path, text.as_bytes()).map_err(|e| CmdError::Io(e.to_string()))?;
    Ok(json!({ "sheet": name, "path": path, "rows": rows, "cols": cols, "bytes": bytes }))
}

fn cmd_cell_get(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let cell = param_str(p, "cell")?.to_string();
    let (r, c) = parse_a1(&cell)?;
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let found = sh.cells.iter().find(|x| x.r == r && x.c == c);
    let value = read_matrix(sh, Some(&s.workbook), r, c, r, c)?[0][0].to_json();
    let note = sh.notes.iter().find(|n| n.r == r && n.c == c);
    let link = sh.links.iter().find(|l| l.r == r && l.c == c);
    let val_rules: Vec<Value> = sh
        .data_validations
        .iter()
        .filter(|d| d.ranges.iter().any(|m| r >= m.start_row && r <= m.end_row && c >= m.start_column && c <= m.end_column))
        .map(|d| {
            let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
            v["ranges"] = json!(d.ranges.iter().map(rect_a1).collect::<Vec<_>>());
            v
        })
        .collect();
    let cf_rules: Vec<Value> = sh
        .cond_formats
        .iter()
        .filter(|d| d.ranges.iter().any(|m| r >= m.start_row && r <= m.end_row && c >= m.start_column && c <= m.end_column))
        .map(|d| {
            let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
            v["ranges"] = json!(d.ranges.iter().map(rect_a1).collect::<Vec<_>>());
            v
        })
        .collect();
    Ok(json!({
        "sheet": name, "cell": cell, "present": found.is_some(),
        "value": value,
        "formula": found.and_then(|x| x.f.clone()),
        "style": found.and_then(|x| x.s.clone()),
        "note": note.map(|n| json!({"text": n.text, "author": n.author})),
        "link": link.map(|l| json!({"url": l.url, "location": l.location, "tip": l.tip})),
        "validations": val_rules,
        "condFormats": cf_rules,
    }))
}

// ---------------------------------------------------------------------------
// v0.383 打印设置：get / set / clear（对标 GridCraft 的 page setup）
// ---------------------------------------------------------------------------

fn print_value(sh: &SheetPayload) -> Value {
    match &sh.print {
        Some(p) => {
            let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
            // 三枚 bool 在载荷里是「false 就省略」；回给 Agent 时补齐，
            // 免得把「没勾」读成 null 再猜。
            if let Some(obj) = v.as_object_mut() {
                for key in ["fitToPage", "oddEven", "firstDiffers"] {
                    obj.entry(key.to_string()).or_insert(json!(false));
                }
            }
            v
        }
        None => Value::Null,
    }
}

fn cmd_print_get(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    Ok(json!({ "sheet": name, "print": print_value(sh) }))
}

fn cmd_print_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let obj = p
        .as_object()
        .ok_or_else(|| CmdError::BadArgs("参数必须是对象".into()))?;
    let mut patch = obj.clone();
    patch.remove("sheet");
    // printArea 收 A1 串或 {startRow…} 对象两形；串形在这里换成 RangeRect
    if let Some(v) = patch.get("printArea").cloned() {
        if let Some(a1) = v.as_str() {
            let (r1, c1, r2, c2) = parse_range(a1)?;
            patch.insert("printArea".into(), json!({
                "startRow": r1, "startColumn": c1, "endRow": r2, "endColumn": c2,
            }));
        }
    }
    let sh = s.sheet_mut(&name)?;
    let mut merged = match &sh.print {
        Some(x) => serde_json::to_value(x)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        None => serde_json::Map::new(),
    };
    for (k, v) in patch {
        if v.is_null() {
            merged.remove(&k);
        } else {
            merged.insert(k, v);
        }
    }
    let payload: SheetPrintPayload = serde_json::from_value(Value::Object(merged))
        .map_err(|e| CmdError::BadArgs(format!("打印设置形状不对: {e}")))?;
    if let Some(o) = &payload.orientation {
        if !matches!(o.as_str(), "landscape" | "portrait") {
            return Err(CmdError::BadArgs("orientation 只认 landscape / portrait".into()));
        }
    }
    if let Some(sc) = payload.scale {
        if !(10..=400).contains(&sc) {
            return Err(CmdError::BadArgs("scale 必须在 10~400".into()));
        }
    }
    if let Some(po) = &payload.page_order {
        if !matches!(po.as_str(), "downThenOver" | "overThenDown") {
            return Err(CmdError::BadArgs("pageOrder 只认 downThenOver / overThenDown".into()));
        }
    }
    if let Some(a) = payload.title_rows {
        if a[0] > a[1] {
            return Err(CmdError::BadArgs("titleRows 的起止顺序反了".into()));
        }
    }
    if let Some(b) = payload.title_cols {
        if b[0] > b[1] {
            return Err(CmdError::BadArgs("titleCols 的起止顺序反了".into()));
        }
    }
    let cleared = payload.is_empty();
    sh.print = if cleared { None } else { Some(payload) };
    let out = print_value(sh);
    s.dirty = true;
    Ok(json!({ "sheet": name, "cleared": cleared, "print": out }))
}

fn cmd_print_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let sh = s.sheet_mut(&name)?;
    let had = sh.print.is_some();
    sh.print = None;
    if had {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "cleared": had }))
}

// ---------------------------------------------------------------------------
// v0.382 条件格式：add / list / clear（对标 GridCraft 的 conditional formatting）
// ---------------------------------------------------------------------------

const CF_KINDS: [&str; 4] = ["cell", "colorScale", "dataBar", "iconSet"];
const CF_CELL_SUBS: [&str; 8] = [
    "number", "text", "timePeriod", "rank", "average",
    "uniqueValues", "duplicateValues", "formula",
];

fn cmd_condfmt_add(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let obj = p
        .as_object()
        .ok_or_else(|| CmdError::BadArgs("参数必须是对象".into()))?;
    let mut rule = obj.clone();
    rule.remove("sheet");
    rule.remove("range");
    rule.insert(
        "ranges".into(),
        json!([{
            "startRow": r1, "startColumn": c1, "endRow": r2, "endColumn": c2,
        }]),
    );
    let rule_val = Value::Object(rule);
    let cf: CondFormatPayload = serde_json::from_value(rule_val.clone())
        .map_err(|e| CmdError::BadArgs(format!("规则形状不对: {e}")))?;
    if !CF_KINDS.contains(&cf.kind.as_str()) {
        return Err(CmdError::BadArgs(format!("kind 只认 {}", CF_KINDS.join(" / "))));
    }
    match cf.kind.as_str() {
        "cell" => {
            let sub = cf
                .sub
                .as_deref()
                .ok_or_else(|| CmdError::BadArgs("cell 规则必须给 sub".into()))?;
            if !CF_CELL_SUBS.contains(&sub) {
                return Err(CmdError::BadArgs(format!("sub 只认 {}", CF_CELL_SUBS.join(" / "))));
            }
            let has_fmt = rule_val
                .get("fmt")
                .and_then(|v| v.as_object())
                .map(|m| !m.is_empty())
                .unwrap_or(false);
            if !has_fmt {
                return Err(CmdError::BadArgs("cell 规则必须给非空 fmt（如 {\"bg\":\"#ffcccc\"}）".into()));
            }
        }
        "colorScale" => {
            if cf.scale.as_ref().map(|s| s.len() < 2).unwrap_or(true) {
                return Err(CmdError::BadArgs("colorScale 的 scale 至少要两档".into()));
            }
        }
        "dataBar" => {
            if cf.bar.is_none() {
                return Err(CmdError::BadArgs("dataBar 必须给 bar".into()));
            }
        }
        _ => {
            if cf.icon_style.as_deref().map(|x| x.trim().is_empty()).unwrap_or(true) {
                return Err(CmdError::BadArgs("iconSet 必须给 iconStyle".into()));
            }
        }
    }
    let sh = s.sheet_mut(&name)?;
    sh.cond_formats.push(cf);
    let count = sh.cond_formats.len();
    s.dirty = true;
    Ok(json!({ "sheet": name, "range": a1, "rules": count, "index": count - 1 }))
}

fn cmd_condfmt_list(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let bounds = match p.get("range") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let a1 = v.as_str().ok_or_else(|| CmdError::BadArgs("range 必须是 A1 区域串".into()))?;
            let (r1, c1, r2, c2) = parse_range(a1)?;
            Some(rect_of(r1, c1, r2, c2))
        }
    };
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let items: Vec<Value> = sh
        .cond_formats
        .iter()
        .filter(|d| match &bounds {
            None => true,
            Some(b) => d.ranges.iter().any(|x| rect_intersects(x, b)),
        })
        .map(|d| {
            let mut v = serde_json::to_value(d).unwrap_or_else(|_| json!({}));
            v["ranges"] = json!(d.ranges.iter().map(rect_a1).collect::<Vec<_>>());
            v
        })
        .collect();
    Ok(json!({ "sheet": name, "count": items.len(), "rules": items }))
}

fn cmd_condfmt_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let target = rect_of(r1, c1, r2, c2);
    let sh = s.sheet_mut(&name)?;
    let before = sh.cond_formats.len();
    sh.cond_formats
        .retain(|d| !d.ranges.iter().any(|x| rect_intersects(x, &target)));
    let removed = before - sh.cond_formats.len();
    let count = sh.cond_formats.len();
    if removed > 0 {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "range": a1, "removed": removed, "rules": count }))
}

// ---------------------------------------------------------------------------
// v0.381 数据验证：set / list / clear（对标 GridCraft 的 data validation）
// ---------------------------------------------------------------------------

const DV_TYPES: [&str; 6] = ["whole", "decimal", "textLength", "list", "date", "custom"];
const DV_OPS: [&str; 8] = [
    "between", "notBetween", "equal", "notEqual",
    "greaterThan", "greaterThanOrEqual", "lessThan", "lessThanOrEqual",
];

fn rect_of(r1: u32, c1: u32, r2: u32, c2: u32) -> RangeRect {
    RangeRect { start_row: r1, start_column: c1, end_row: r2, end_column: c2 }
}

fn rect_a1(m: &RangeRect) -> String {
    format!("{}:{}", a1_of(m.start_row, m.start_column), a1_of(m.end_row, m.end_column))
}

fn rect_intersects(a: &RangeRect, b: &RangeRect) -> bool {
    !(a.end_row < b.start_row
        || a.start_row > b.end_row
        || a.end_column < b.start_column
        || a.start_column > b.end_column)
}

fn cmd_validation_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let dv_type = param_str(p, "type")?.to_string();
    if !DV_TYPES.contains(&dv_type.as_str()) {
        return Err(CmdError::BadArgs(format!(
            "type 只认 {}",
            DV_TYPES.join(" / ")
        )));
    }
    let is_list = dv_type == "list";
    let is_custom = dv_type == "custom";
    let op = if is_list || is_custom {
        None
    } else {
        let o = p.get("op").and_then(|v| v.as_str()).unwrap_or("between").to_string();
        if !DV_OPS.contains(&o.as_str()) {
            return Err(CmdError::BadArgs(format!("op 只认 {}", DV_OPS.join(" / "))));
        }
        Some(o)
    };
    let f1 = match p.get("f1").and_then(|v| v.as_str()).map(|x| x.trim()).filter(|x| !x.is_empty()) {
        Some(x) => x.to_string(),
        None => return Err(CmdError::BadArgs("f1 必填（list/custom 是判定串或表达式）".into())),
    };
    if f1.chars().count() > 255 && !is_custom {
        return Err(CmdError::BadArgs("f1 超过 255 字".into()));
    }
    let needs_two = matches!(op.as_deref(), Some("between") | Some("notBetween"));
    let f2 = if needs_two {
        match p.get("f2").and_then(|v| v.as_str()).map(|x| x.trim()).filter(|x| !x.is_empty()) {
            Some(x) => Some(x.to_string()),
            None => return Err(CmdError::BadArgs("between/notBetween 需要 f2".into())),
        }
    } else {
        None
    };
    let bool_field = |key: &str| -> Result<Option<bool>, CmdError> {
        match p.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Bool(b)) => Ok(Some(*b)),
            Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是布尔"))),
        }
    };
    let blank = bool_field("blank")?;
    let dropdown = if is_list { bool_field("dropdown")? } else { None };
    let err_style = opt_text(p, "errStyle", 20)?;
    if let Some(e) = &err_style {
        if !matches!(e.as_str(), "stop" | "warning" | "information") {
            return Err(CmdError::BadArgs("errStyle 只认 stop / warning / information".into()));
        }
    }
    let err_title = opt_text(p, "errTitle", 32)?;
    let err = opt_text(p, "err", 255)?;
    let prompt_title = opt_text(p, "promptTitle", 32)?;
    let prompt = opt_text(p, "prompt", 255)?;

    let dv = DataValidationPayload {
        ranges: vec![rect_of(r1, c1, r2, c2)],
        dv_type: dv_type.clone(),
        op,
        f1: Some(f1),
        f2,
        blank,
        dropdown,
        err_style,
        err_title,
        err,
        prompt_title,
        prompt,
    };
    let sh = s.sheet_mut(&name)?;
    let before = sh.data_validations.len();
    sh.data_validations
        .retain(|d| !d.ranges.iter().any(|x| rect_intersects(x, &dv.ranges[0])));
    let replaced = before - sh.data_validations.len();
    sh.data_validations.push(dv);
    let count = sh.data_validations.len();
    s.dirty = true;
    Ok(json!({
        "sheet": name, "range": a1, "type": dv_type,
        "validations": count, "replaced": replaced,
    }))
}

fn cmd_validation_list(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let bounds = match p.get("range") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let a1 = v.as_str().ok_or_else(|| CmdError::BadArgs("range 必须是 A1 区域串".into()))?;
            let (r1, c1, r2, c2) = parse_range(a1)?;
            Some(rect_of(r1, c1, r2, c2))
        }
    };
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let mut list: Vec<&DataValidationPayload> = sh
        .data_validations
        .iter()
        .filter(|d| match &bounds {
            None => true,
            Some(b) => d.ranges.iter().any(|x| rect_intersects(x, b)),
        })
        .collect();
    list.sort_by_key(|d| d.ranges.first().map(|x| (x.start_row, x.start_column)).unwrap_or((0, 0)));
    let items: Vec<Value> = list
        .iter()
        .map(|d| {
            // OOXML 的 operator 缺省就是 between，crate 落笔时会省掉这枚属性；
            // 列表回读时归一成 between，免得 Agent 看到 null 以为「没设判定符」。
            let op = d.op.clone().or_else(|| {
                if matches!(d.dv_type.as_str(), "list" | "custom") {
                    None
                } else {
                    Some("between".to_string())
                }
            });
            json!({
                "ranges": d.ranges.iter().map(rect_a1).collect::<Vec<_>>(),
                "type": d.dv_type, "op": op, "f1": d.f1, "f2": d.f2,
                "blank": d.blank, "dropdown": d.dropdown,
                "errStyle": d.err_style, "errTitle": d.err_title, "err": d.err,
                "promptTitle": d.prompt_title, "prompt": d.prompt,
            })
        })
        .collect();
    Ok(json!({ "sheet": name, "count": items.len(), "validations": items }))
}

fn cmd_validation_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let target = rect_of(r1, c1, r2, c2);
    let sh = s.sheet_mut(&name)?;
    let before = sh.data_validations.len();
    sh.data_validations
        .retain(|d| !d.ranges.iter().any(|x| rect_intersects(x, &target)));
    let removed = before - sh.data_validations.len();
    let count = sh.data_validations.len();
    if removed > 0 {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "range": a1, "removed": removed, "validations": count }))
}

// ---------------------------------------------------------------------------
// v0.380 批注与链接：写入 + 列表（对标 GridCraft 的 comments / hyperlinks）
// ---------------------------------------------------------------------------

fn opt_text(p: &Value, key: &str, max: usize) -> Result<Option<String>, CmdError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                return Ok(None);
            }
            if t.chars().count() > max {
                return Err(CmdError::BadArgs(format!("{key} 超过 {max} 字")));
            }
            if t.contains('\n') || t.contains('\r') {
                return Err(CmdError::BadArgs(format!("{key} 不能含换行")));
            }
            Ok(Some(t.to_string()))
        }
        Some(_) => Err(CmdError::BadArgs(format!("{key} 必须是字符串"))),
    }
}

fn cmd_note_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let cell = param_str(p, "cell")?.to_string();
    let (r, c) = parse_a1(&cell)?;
    let text = param_str(p, "text")?.trim().to_string();
    if text.is_empty() {
        return Err(CmdError::BadArgs("text 不能为空；删批注请用 range.clear what=comments".into()));
    }
    if text.chars().count() > 32767 {
        return Err(CmdError::BadArgs("text 超过 Excel 批注上限 32767 字".into()));
    }
    let author = opt_text(p, "author", 255)?;
    let width = field_num(p, "width", 1.0, 1000.0)?;
    let height = field_num(p, "height", 1.0, 1000.0)?;
    let show = match p.get("show") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(CmdError::BadArgs("show 必须是布尔".into())),
    };
    let sh = s.sheet_mut(&name)?;
    let created = match sh.notes.iter_mut().find(|n| n.r == r && n.c == c) {
        Some(n) => {
            n.text = text;
            if author.is_some() {
                n.author = author;
            }
            if width.is_some() {
                n.width = width;
            }
            if height.is_some() {
                n.height = height;
            }
            if show.is_some() {
                n.show = show;
            }
            false
        }
        None => {
            sh.notes.push(CellNotePayload {
                r,
                c,
                text,
                author,
                width,
                height,
                show,
            });
            true
        }
    };
    let count = sh.notes.len();
    s.dirty = true;
    Ok(json!({ "sheet": name, "cell": cell, "created": created, "notes": count }))
}

fn cmd_note_list(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let bounds = match p.get("range") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let a1 = v.as_str().ok_or_else(|| CmdError::BadArgs("range 必须是 A1 区域串".into()))?;
            Some(parse_range(a1)?)
        }
    };
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let mut list: Vec<&CellNotePayload> = sh
        .notes
        .iter()
        .filter(|n| match bounds {
            None => true,
            Some((r1, c1, r2, c2)) => n.r >= r1 && n.r <= r2 && n.c >= c1 && n.c <= c2,
        })
        .collect();
    list.sort_by_key(|n| (n.r, n.c));
    let items: Vec<Value> = list
        .iter()
        .map(|n| {
            json!({
                "cell": a1_of(n.r, n.c), "text": n.text, "author": n.author,
                "width": n.width, "height": n.height, "show": n.show,
            })
        })
        .collect();
    Ok(json!({ "sheet": name, "count": items.len(), "notes": items }))
}

fn cmd_link_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let cell = param_str(p, "cell")?.to_string();
    let (r, c) = parse_a1(&cell)?;
    let url = opt_text(p, "url", 2083)?;
    let location = opt_text(p, "location", 500)?;
    let tip = opt_text(p, "tip", 255)?;
    if url.is_none() && location.is_none() {
        return Err(CmdError::BadArgs(
            "url 与 location 至少给一个；删链接请用 range.clear what=hyperlinks".into(),
        ));
    }
    if let Some(u) = &url {
        if u.to_ascii_lowercase().starts_with("javascript:") {
            return Err(CmdError::BadArgs("不接受 javascript: 链接".into()));
        }
    }
    let sh = s.sheet_mut(&name)?;
    let created = match sh.links.iter_mut().find(|l| l.r == r && l.c == c) {
        Some(l) => {
            l.url = url;
            l.location = location;
            l.tip = tip;
            false
        }
        None => {
            sh.links.push(CellLinkPayload { r, c, url, location, tip });
            true
        }
    };
    let count = sh.links.len();
    s.dirty = true;
    Ok(json!({ "sheet": name, "cell": cell, "created": created, "links": count }))
}

fn cmd_link_list(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let bounds = match p.get("range") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let a1 = v.as_str().ok_or_else(|| CmdError::BadArgs("range 必须是 A1 区域串".into()))?;
            Some(parse_range(a1)?)
        }
    };
    let sh = resolve_sheet(Some(&s.workbook), &name)?;
    let mut list: Vec<&CellLinkPayload> = sh
        .links
        .iter()
        .filter(|l| match bounds {
            None => true,
            Some((r1, c1, r2, c2)) => l.r >= r1 && l.r <= r2 && l.c >= c1 && l.c <= c2,
        })
        .collect();
    list.sort_by_key(|l| (l.r, l.c));
    let items: Vec<Value> = list
        .iter()
        .map(|l| {
            json!({
                "cell": a1_of(l.r, l.c), "url": l.url, "location": l.location, "tip": l.tip,
            })
        })
        .collect();
    Ok(json!({ "sheet": name, "count": items.len(), "links": items }))
}

// ---------------------------------------------------------------------------
// v0.379 布局族：合并区 + 行列尺寸/隐藏（对标 GridCraft 的 merge / set_row_height…）
// ---------------------------------------------------------------------------

fn cmd_range_merge(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    if r1 == r2 && c1 == c2 {
        return Err(CmdError::BadArgs("合并区至少要两格".into()));
    }
    let (already, merges) = {
        let sh = s.sheet_mut(&name)?;
        let nr = MergeRange { start_row: r1, start_column: c1, end_row: r2, end_column: c2 };
        let same = |m: &MergeRange| {
            m.start_row == r1 && m.start_column == c1 && m.end_row == r2 && m.end_column == c2
        };
        let overlaps = |m: &MergeRange| {
            !(r2 < m.start_row || r1 > m.end_row || c2 < m.start_column || c1 > m.end_column)
        };
        if sh.merges.iter().any(same) {
            (true, sh.merges.len())
        } else {
            if let Some(m) = sh.merges.iter().find(|m| overlaps(m)) {
                return Err(CmdError::BadArgs(format!(
                    "与已有合并区 R{}C{}:R{}C{} 相交",
                    m.start_row + 1, m.start_column + 1, m.end_row + 1, m.end_column + 1
                )));
            }
            sh.merges.push(nr);
            (false, sh.merges.len())
        }
    };
    if !already {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "range": a1, "already": already, "merges": merges }))
}

fn cmd_range_unmerge(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let (removed, merges) = {
        let sh = s.sheet_mut(&name)?;
        let before = sh.merges.len();
        sh.merges.retain(|m| {
            r2 < m.start_row || r1 > m.end_row || c2 < m.start_column || c1 > m.end_column
        });
        (before - sh.merges.len(), sh.merges.len())
    };
    if removed > 0 {
        s.dirty = true;
    }
    Ok(json!({ "sheet": name, "range": a1, "removed": removed, "merges": merges }))
}

// ---------------------------------------------------------------------------
// v0.388 区域复制（对标 GridCraft 的 copy_range）
// ---------------------------------------------------------------------------

/// 把源矩形里的内容复制到目标左上格。`what`：
/// - `all`（缺省）：值/公式/样式/批注/链接，以及**完全落在源矩形内**的合并区；
/// - `values`：只搬值与公式，目标原有样式、批注、链接、合并区不动；
/// - `formats`：只搬样式，目标原值、批注、链接、合并区不动。
///
/// 目标矩形先按 `what` 清空再写。公式默认原样搬；`adjust:true` 时按位移平移相对引用
/// （Excel 剪贴板语义：`$` 锁定列/行不动，越界写 `#REF!`；见 `translate_formula`）。
/// 行高/列宽、数据验证、条件格式不跟着走。
fn cmd_range_copy(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let src_name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let dst_name = p
        .get("toSheet")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&src_name)
        .to_string();
    let to = param_str(p, "to")?.to_string();
    let (dr, dc) = parse_a1(&to)?;
    let what = p.get("what").and_then(|v| v.as_str()).unwrap_or("all");
    if !matches!(what, "all" | "values" | "formats") {
        return Err(CmdError::BadArgs(
            "what 只认 all / values / formats".into(),
        ));
    }
    // v0.392：adjust=true 时公式里的相对引用按 (目标左上 - 源左上) 平移
    let adjust = p.get("adjust").and_then(|v| v.as_bool()).unwrap_or(false);
    let shift_r = i64::from(dr) - i64::from(r1);
    let shift_c = i64::from(dc) - i64::from(c1);

    // Excel 的边界：0 基行 ≤ 1,048,575，0 基列 ≤ 16,383。源和目标都查，避免把不可能的区域搬进模型。
    if r2 > 1_048_575 || c2 > 16_383 {
        return Err(CmdError::BadArgs("源区域超出 Excel 表格界限".into()));
    }
    let h = u64::from(r2 - r1) + 1;
    let w = u64::from(c2 - c1) + 1;
    if u64::from(dr) + h > 1_048_576 || u64::from(dc) + w > 16_384 {
        return Err(CmdError::BadArgs("目标区域超出 Excel 表格界限".into()));
    }

    let (src_idx, dst_idx) = {
        let src = s
            .workbook
            .sheets
            .iter()
            .position(|sh| sh.name == src_name)
            .ok_or_else(|| CmdError::NoSheet(src_name.clone()))?;
        let dst = s
            .workbook
            .sheets
            .iter()
            .position(|sh| sh.name == dst_name)
            .ok_or_else(|| CmdError::NoSheet(dst_name.clone()))?;
        (src, dst)
    };

    // 先克隆源，再动目标：同表重叠复制时清目标会把源格扫掉。
    let src_sheet = &s.workbook.sheets[src_idx];
    let src_cells: Vec<CellPayload> = src_sheet
        .cells
        .iter()
        .filter(|x| x.r >= r1 && x.r <= r2 && x.c >= c1 && x.c <= c2)
        .cloned()
        .collect();
    let src_notes: Vec<CellNotePayload> = src_sheet
        .notes
        .iter()
        .filter(|x| x.r >= r1 && x.r <= r2 && x.c >= c1 && x.c <= c2)
        .cloned()
        .collect();
    let src_links: Vec<CellLinkPayload> = src_sheet
        .links
        .iter()
        .filter(|x| x.r >= r1 && x.r <= r2 && x.c >= c1 && x.c <= c2)
        .cloned()
        .collect();
    let src_merges: Vec<MergeRange> = src_sheet
        .merges
        .iter()
        .filter(|m| {
            m.start_row >= r1
                && m.start_row <= r2
                && m.end_row >= r1
                && m.end_row <= r2
                && m.start_column >= c1
                && m.start_column <= c2
                && m.end_column >= c1
                && m.end_column <= c2
        })
        .copied()
        .collect();
    let source_rect = rect_of(r1, c1, r2, c2);
    let skipped_merges = if what == "all" {
        src_sheet
            .merges
            .iter()
            .filter(|m| {
                !(m.start_row >= r1
                    && m.start_row <= r2
                    && m.end_row >= r1
                    && m.end_row <= r2
                    && m.start_column >= c1
                    && m.start_column <= c2
                    && m.end_column >= c1
                    && m.end_column <= c2)
                    && rect_intersects(
                        &rect_of(m.start_row, m.start_column, m.end_row, m.end_column),
                        &source_rect,
                    )
            })
            .count()
    } else {
        0
    };

    let target = rect_of(dr, dc, dr + (h - 1) as u32, dc + (w - 1) as u32);
    let in_target = |r: u32, c: u32| {
        r >= target.start_row
            && r <= target.end_row
            && c >= target.start_column
            && c <= target.end_column
    };
    let sh = &mut s.workbook.sheets[dst_idx];

    // 目标格：all 整格删掉；values/formats 只清对应那一层，另一层留在原格上。
    if what == "all" {
        sh.cells.retain(|x| !in_target(x.r, x.c));
    } else if what == "values" {
        for x in &mut sh.cells {
            if in_target(x.r, x.c) {
                x.v = None;
                x.f = None;
            }
        }
        sh.cells
            .retain(|x| !(in_target(x.r, x.c) && x.s.is_none() && x.v.is_none() && x.f.is_none()));
    } else {
        for x in &mut sh.cells {
            if in_target(x.r, x.c) {
                x.s = None;
            }
        }
        sh.cells
            .retain(|x| !(in_target(x.r, x.c) && x.s.is_none() && x.v.is_none() && x.f.is_none()));
    }

    let mut copied_cells = 0usize;
    let mut formulas_shifted = 0usize;
    // 公式搬运：adjust=true 时逐条平移相对引用（all/values 两路共用）
    let moved_formula = |f: &Option<String>, shifted: &mut usize| -> Option<String> {
        f.as_ref().map(|formula| {
            if adjust {
                *shifted += 1;
                translate_formula(formula, shift_r, shift_c)
            } else {
                formula.clone()
            }
        })
    };
    // 目标表在这之前刚做过 retain/清层，索引要在那之后再建；all 分支只 push 不查，用不上它
    let mut didx = cell_index(sh);
    for sc in &src_cells {
        let nr = dr + (sc.r - r1);
        let nc = dc + (sc.c - c1);
        match what {
            "all" => {
                let f = moved_formula(&sc.f, &mut formulas_shifted);
                sh.cells.push(CellPayload {
                    r: nr,
                    c: nc,
                    v: sc.v.clone(),
                    f,
                    s: sc.s.clone(),
                });
                copied_cells += 1;
            }
            "values" => {
                if sc.v.is_none() && sc.f.is_none() {
                    continue;
                }
                let f = moved_formula(&sc.f, &mut formulas_shifted);
                match didx.get(&(nr, nc)).copied() {
                    Some(k) => {
                        sh.cells[k].v = sc.v.clone();
                        sh.cells[k].f = f;
                    }
                    None => {
                        didx.insert((nr, nc), sh.cells.len());
                        sh.cells.push(CellPayload {
                            r: nr,
                            c: nc,
                            v: sc.v.clone(),
                            f,
                            s: None,
                        });
                    }
                }
                copied_cells += 1;
            }
            _ => {
                let Some(style) = sc.s.clone() else { continue };
                match didx.get(&(nr, nc)).copied() {
                    Some(k) => sh.cells[k].s = Some(style),
                    None => {
                        didx.insert((nr, nc), sh.cells.len());
                        sh.cells.push(CellPayload {
                            r: nr,
                            c: nc,
                            v: None,
                            f: None,
                            s: Some(style),
                        });
                    }
                }
                copied_cells += 1;
            }
        }
    }

    let mut copied_notes = 0usize;
    let mut copied_links = 0usize;
    let mut copied_merges = 0usize;
    if what == "all" {
        sh.notes.retain(|n| !in_target(n.r, n.c));
        for n in &src_notes {
            sh.notes.push(CellNotePayload {
                r: dr + (n.r - r1),
                c: dc + (n.c - c1),
                ..n.clone()
            });
            copied_notes += 1;
        }
        sh.links.retain(|l| !in_target(l.r, l.c));
        for l in &src_links {
            sh.links.push(CellLinkPayload {
                r: dr + (l.r - r1),
                c: dc + (l.c - c1),
                ..l.clone()
            });
            copied_links += 1;
        }
        sh.merges.retain(|m| !rect_intersects(&rect_of(m.start_row, m.start_column, m.end_row, m.end_column), &target));
        for m in &src_merges {
            sh.merges.push(MergeRange {
                start_row: dr + (m.start_row - r1),
                start_column: dc + (m.start_column - c1),
                end_row: dr + (m.end_row - r1),
                end_column: dc + (m.end_column - c1),
            });
            copied_merges += 1;
        }
    }

    s.dirty = true;
    let covered = format!(
        "{}:{}",
        a1_of(dr, dc),
        a1_of(dr + (h - 1) as u32, dc + (w - 1) as u32)
    );
    Ok(json!({
        "sheet": src_name,
        "range": a1,
        "toSheet": dst_name,
        "to": to,
        "covered": covered,
        "what": what,
        "adjust": adjust,
        "cells": copied_cells,
        "formulasShifted": formulas_shifted,
        "notes": copied_notes,
        "links": copied_links,
        "merges": copied_merges,
        "skippedMerges": skipped_merges,
    }))
}

fn field_num(p: &Value, key: &str, lo: f64, hi: f64) -> Result<Option<f64>, CmdError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() && n >= lo && n <= hi => Ok(Some(n)),
            _ => Err(CmdError::BadArgs(format!("{key} 必须落在 [{lo},{hi}]"))),
        },
    }
}

fn cmd_rows_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let start = param(p, "start")?.as_u64().ok_or_else(|| CmdError::BadArgs("start 必须是 1 基整数".into()))?;
    if start == 0 {
        return Err(CmdError::BadArgs("start 是 1 基，不能是 0".into()));
    }
    let count = match p.get("count") {
        None | Some(Value::Null) => 1u64,
        Some(v) => v.as_u64().filter(|n| *n > 0).ok_or_else(|| CmdError::BadArgs("count 必须是正整数".into()))?,
    };
    let idx = (start - 1) as u32;
    if u64::from(idx) + count > 1_048_576 {
        return Err(CmdError::BadArgs("行号超出 Excel 上限 1048576".into()));
    }
    let height = field_num(p, "height", 1.0, 1000.0)?;
    let hidden = match p.get("hidden") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(CmdError::BadArgs("hidden 必须是布尔".into())),
    };
    if height.is_none() && hidden.is_none() {
        return Err(CmdError::BadArgs("height 与 hidden 至少要给一个".into()));
    }
    let sh = s.sheet_mut(&name)?;
    for r in idx..idx + count as u32 {
        if let Some(h) = height {
            sh.row_heights.insert(r, h);
        }
        if let Some(h) = hidden {
            if h {
                if !sh.hidden_rows.contains(&r) {
                    sh.hidden_rows.push(r);
                }
            } else {
                sh.hidden_rows.retain(|x| *x != r);
            }
        }
    }
    sh.hidden_rows.sort_unstable();
    sh.hidden_rows.dedup();
    let hidden_now: Vec<u32> = sh.hidden_rows.iter().map(|x| x + 1).collect();
    s.dirty = true;
    Ok(json!({
        "sheet": name, "start": start, "count": count,
        "height": height, "hidden": hidden, "hiddenRows": hidden_now,
    }))
}

fn cmd_cols_set(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let start = param(p, "start")?.as_u64().ok_or_else(|| CmdError::BadArgs("start 必须是 1 基整数".into()))?;
    if start == 0 {
        return Err(CmdError::BadArgs("start 是 1 基，不能是 0".into()));
    }
    let count = match p.get("count") {
        None | Some(Value::Null) => 1u64,
        Some(v) => v.as_u64().filter(|n| *n > 0).ok_or_else(|| CmdError::BadArgs("count 必须是正整数".into()))?,
    };
    let idx = (start - 1) as u32;
    if u64::from(idx) + count > 16_384 {
        return Err(CmdError::BadArgs("列号超出 Excel 上限 16384".into()));
    }
    let width = field_num(p, "width", 1.0, 2000.0)?;
    let hidden = match p.get("hidden") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(CmdError::BadArgs("hidden 必须是布尔".into())),
    };
    if width.is_none() && hidden.is_none() {
        return Err(CmdError::BadArgs("width 与 hidden 至少要给一个".into()));
    }
    let sh = s.sheet_mut(&name)?;
    for c in idx..idx + count as u32 {
        if let Some(w) = width {
            sh.col_widths.insert(c, w);
        }
        if let Some(h) = hidden {
            if h {
                if !sh.hidden_cols.contains(&c) {
                    sh.hidden_cols.push(c);
                }
            } else {
                sh.hidden_cols.retain(|x| *x != c);
            }
        }
    }
    sh.hidden_cols.sort_unstable();
    sh.hidden_cols.dedup();
    let hidden_now: Vec<u32> = sh.hidden_cols.iter().map(|x| x + 1).collect();
    s.dirty = true;
    Ok(json!({
        "sheet": name, "start": start, "count": count,
        "width": width, "hidden": hidden, "hiddenCols": hidden_now,
    }))
}

// ---------------------------------------------------------------------------
// v0.378 区域清扫与查找替换（对标 GridCraft 的 clear_range / find_replace）
// ---------------------------------------------------------------------------

fn cmd_range_clear(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let a1 = param_str(p, "range")?.to_string();
    let (r1, c1, r2, c2) = parse_range(&a1)?;
    let what = p.get("what").and_then(|v| v.as_str()).unwrap_or("all");
    if !matches!(what, "all" | "contents" | "formats" | "comments" | "hyperlinks") {
        return Err(CmdError::BadArgs(
            "what 只认 all / contents / formats / comments / hyperlinks".into(),
        ));
    }
    let in_range = |r: u32, c: u32| r >= r1 && r <= r2 && c >= c1 && c <= c2;
    let sh = s.sheet_mut(&name)?;
    let mut cells = 0usize;
    if what != "comments" && what != "hyperlinks" {
        for cell in &mut sh.cells {
            if !in_range(cell.r, cell.c) {
                continue;
            }
            let had = cell.v.is_some() || cell.f.is_some() || cell.s.is_some();
            match what {
                "all" => {
                    cell.v = None;
                    cell.f = None;
                    cell.s = None;
                }
                "contents" => {
                    cell.v = None;
                    cell.f = None;
                }
                "formats" => cell.s = None,
                _ => {}
            }
            if had {
                cells += 1;
            }
        }
        // 清完只剩空壳的格子直接摘掉，别在文件里留一堆 <c/>
        sh.cells
            .retain(|c| !(in_range(c.r, c.c) && c.v.is_none() && c.f.is_none() && c.s.is_none()));
    }
    let notes_before = sh.notes.len();
    let links_before = sh.links.len();
    if what == "all" || what == "comments" {
        sh.notes.retain(|n| !in_range(n.r, n.c));
    }
    if what == "all" || what == "hyperlinks" {
        sh.links.retain(|l| !in_range(l.r, l.c));
    }
    let notes_removed = notes_before - sh.notes.len();
    let links_removed = links_before - sh.links.len();
    if cells > 0 || notes_removed > 0 || links_removed > 0 {
        s.dirty = true;
    }
    Ok(json!({
        "sheet": name, "range": a1, "what": what, "cells": cells,
        "notesRemoved": notes_removed, "linksRemoved": links_removed,
    }))
}

/// 一段文本里的替换：wholeCell 只认整格相等；matchCase=false 时按字符做大小写不敏感，
/// 保留原文里没命中的那段。返回（新串, 命中次数）。
fn replace_in_text(text: &str, find: &str, rep: &str, match_case: bool, whole: bool) -> (String, usize) {
    if find.is_empty() {
        return (text.to_string(), 0);
    }
    if whole {
        let same = if match_case {
            text == find
        } else {
            text.to_lowercase() == find.to_lowercase()
        };
        return if same { (rep.to_string(), 1) } else { (text.to_string(), 0) };
    }
    let hay: Vec<char> = text.chars().collect();
    let ndl: Vec<char> = find.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut hits = 0usize;
    while i < hay.len() {
        let mut hit = i + ndl.len() <= hay.len();
        if hit {
            for k in 0..ndl.len() {
                let a = hay[i + k];
                let b = ndl[k];
                let eq = if match_case { a == b } else { a.to_lowercase().eq(b.to_lowercase()) };
                if !eq {
                    hit = false;
                    break;
                }
            }
        }
        if hit {
            out.push_str(rep);
            i += ndl.len();
            hits += 1;
        } else {
            out.push(hay[i]);
            i += 1;
        }
    }
    (out, hits)
}

fn cmd_range_replace(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let find = param_str(p, "find")?.to_string();
    if find.is_empty() {
        return Err(CmdError::BadArgs("find 不能是空串".into()));
    }
    let rep = p.get("replace").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let match_case = p.get("matchCase").and_then(|v| v.as_bool()).unwrap_or(false);
    let whole = p.get("wholeCell").and_then(|v| v.as_bool()).unwrap_or(false);
    let in_formulas = p.get("inFormulas").and_then(|v| v.as_bool()).unwrap_or(false);
    let sh = s.sheet_mut(&name)?;
    let (r1, c1, r2, c2) = match p.get("range").and_then(|v| v.as_str()) {
        Some(a1) => parse_range(a1)?,
        None => {
            if sh.cells.is_empty() {
                return Ok(json!({ "sheet": name, "range": "", "replacements": 0, "cells": 0, "inFormulas": in_formulas }));
            }
            let r1 = sh.cells.iter().map(|c| c.r).min().unwrap_or(0);
            let c1 = sh.cells.iter().map(|c| c.c).min().unwrap_or(0);
            let r2 = sh.cells.iter().map(|c| c.r).max().unwrap_or(0);
            let c2 = sh.cells.iter().map(|c| c.c).max().unwrap_or(0);
            (r1, c1, r2, c2)
        }
    };
    let mut replacements = 0usize;
    let mut cells = 0usize;
    for cell in &mut sh.cells {
        if cell.r < r1 || cell.r > r2 || cell.c < c1 || cell.c > c2 {
            continue;
        }
        if in_formulas {
            if let Some(f) = cell.f.as_mut() {
                let (nf, n) = replace_in_text(f, &find, &rep, match_case, whole);
                if n > 0 {
                    *f = nf;
                    replacements += n;
                    cells += 1;
                }
            }
        } else if let Some(Value::String(t)) = cell.v.as_mut() {
            let (nt, n) = replace_in_text(t, &find, &rep, match_case, whole);
            if n > 0 {
                *t = nt;
                replacements += n;
                cells += 1;
            }
        }
    }
    if replacements > 0 {
        s.dirty = true;
    }
    Ok(json!({
        "sheet": name,
        "range": format!("{}:{}", a1_of(r1, c1), a1_of(r2, c2)),
        "replacements": replacements, "cells": cells, "inFormulas": in_formulas,
    }))
}

// ---------------------------------------------------------------------------
// v0.377 工作表结构族（对标 GridCraft 的 sheet.add/rename/delete/duplicate/reorder）
// ---------------------------------------------------------------------------

/// Excel 的表名分寸：非空、≤31 字、不含 `[]:*?/\`、不以单引号收尾。
fn check_sheet_name(name: &str) -> Result<(), CmdError> {
    let t = name.trim();
    if t.is_empty() {
        return Err(CmdError::BadArgs("表名不能为空".into()));
    }
    if t.chars().count() > 31 {
        return Err(CmdError::BadArgs("表名最长 31 个字符".into()));
    }
    if t.chars().any(|c| matches!(c, '[' | ']' | ':' | '*' | '?' | '/' | '\\')) {
        return Err(CmdError::BadArgs("表名不能含 [ ] : * ? / \\ 这几个字符".into()));
    }
    if t.starts_with('\'') || t.ends_with('\'') {
        return Err(CmdError::BadArgs("表名不能以单引号开头或结尾".into()));
    }
    Ok(())
}

/// 表名比对的唯一口径：Excel 表名大小写不敏感，中文按原样比。
fn same_sheet_name(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

fn sheet_name_taken(wb: &WorkbookPayload, name: &str, except: Option<&str>) -> bool {
    wb.sheets
        .iter()
        .any(|s| Some(s.name.as_str()) != except && same_sheet_name(&s.name, name))
}

fn default_sheet_name(wb: &WorkbookPayload) -> String {
    for n in 1..=9999u32 {
        let cand = format!("Sheet{n}");
        if !sheet_name_taken(wb, &cand, None) {
            return cand;
        }
    }
    "Sheet".to_string()
}

/// 复制出来的默认名：`原名 (2)`、`原名 (3)`…… 超 31 字时截原名让位给后缀。
fn default_copy_name(wb: &WorkbookPayload, base: &str) -> String {
    for n in 2..=9999u32 {
        let suffix = format!(" ({n})");
        let keep: String = base
            .chars()
            .take(31usize.saturating_sub(suffix.chars().count()))
            .collect();
        let cand = format!("{keep}{suffix}");
        if !sheet_name_taken(wb, &cand, None) {
            return cand;
        }
    }
    base.to_string()
}

/// 写进公式里的表名：只有「字母/下划线开头，且全是字母数字下划线点」才裸写，其余加引号。
fn quote_sheet_name(name: &str) -> String {
    let mut it = name.chars();
    let simple = it
        .next()
        .map(|c| c.is_alphabetic() || c == '_')
        .unwrap_or(false)
        && name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.');
    if simple {
        name.to_string()
    } else {
        format!("'{}'", name.replace('\'', "''"))
    }
}

// v0.428 CELL 格式四键：format/color/parentheses 接真实数字格式码。

/// CELL("format") 数字格式码 → 微软 CELL 格式代码表（Microsoft Learn CELL 函数，2027-01 核对）：
/// General→G、0→F0、#,##0→,0、0.00→F2、#,##0.00→,2、$#,##0_);($#,##0)→C0、
/// …[Red]…→C0-、$#,##0.00_);($#,##0.00)→C2、…[Red]…→C2-、0%→P0、0.00%→P2、
/// 0.00E+00→S2、# ?/?→G、# ??/??→G、m/d/yy（含 h:mm、mm/dd/yy）→D4、d-mmm-yy→D1、
/// d-mmm→D2、mmm-yy→D3、mm/dd→D5、h:mm AM/PM→D7、h:mm:ss AM/PM→D6、h:mm→D9、h:mm:ss→D8。
/// 匹配口径：剥前导 [ ] 段（locale [$-409]、颜色 [Red]）→ 去空白 + ASCII 小写比对；表外自定义格式按 Excel 回 "G"。
fn cell_format_code(nf: Option<&str>) -> String {
    use std::sync::OnceLock;
    static TABLE: OnceLock<Vec<(String, &'static str)>> = OnceLock::new();
    let table = TABLE.get_or_init(|| {
        [
            ("General", "G"),
            ("0", "F0"),
            ("#,##0", ",0"),
            ("0.00", "F2"),
            ("#,##0.00", ",2"),
            ("$#,##0_);($#,##0)", "C0"),
            ("$#,##0_);[Red]($#,##0)", "C0-"),
            ("$#,##0.00_);($#,##0.00)", "C2"),
            ("$#,##0.00_);[Red]($#,##0.00)", "C2-"),
            ("0%", "P0"),
            ("0.00%", "P2"),
            ("0.00E+00", "S2"),
            ("# ?/?", "G"),
            ("# ??/??", "G"),
            ("m/d/yy", "D4"),
            ("m/d/yy h:mm", "D4"),
            ("mm/dd/yy", "D4"),
            ("d-mmm-yy", "D1"),
            ("dd-mmm-yy", "D1"),
            ("d-mmm", "D2"),
            ("dd-mmm", "D2"),
            ("mmm-yy", "D3"),
            ("mm/dd", "D5"),
            ("h:mm AM/PM", "D7"),
            ("h:mm:ss AM/PM", "D6"),
            ("h:mm", "D9"),
            ("h:mm:ss", "D8"),
        ]
        .iter()
        .map(|(a, b)| (cell_fmt_norm(a), *b))
        .collect()
    });
    let Some(raw) = nf else {
        return "G".into();
    };
    let norm = cell_fmt_norm(strip_leading_bracket_sections(raw));
    table
        .iter()
        .find(|(k, _)| *k == norm)
        .map(|(_, code)| code.to_string())
        .unwrap_or_else(|| "G".into())
}

fn cell_fmt_norm(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase()
}

/// 剥前导 [ ] 段（[$-409] locale、[Red] 颜色、[>=100] 条件都可能出现）；不成对的 [ 原样返回。
fn strip_leading_bracket_sections(s: &str) -> &str {
    let mut rest = s;
    while let Some(stripped) = rest.strip_prefix('[') {
        match stripped.find(']') {
            Some(end) => rest = &stripped[end + 1..],
            None => break,
        }
    }
    rest
}

/// CELL("color")——格式码里第一个颜色段是 [Red] → 1，否则 0（Excel 口径「第一个或唯一颜色是红色」）。
/// 条件段（[>100]，含数字/比较符）与 locale 段（[$-409]，含 $-）跳过不当作颜色。
fn cell_format_color(nf: &str) -> f64 {
    let mut rest = nf;
    while let Some(idx) = rest.find('[') {
        let Some(end) = rest[idx + 1..].find(']') else { break };
        let seg = &rest[idx + 1..idx + 1 + end];
        let is_cond = seg
            .chars()
            .any(|c| c.is_ascii_digit() || matches!(c, '>' | '<' | '=' | '$' | '-'));
        if !is_cond {
            return if seg.eq_ignore_ascii_case("red") { 1.0 } else { 0.0 };
        }
        rest = &rest[idx + 1 + end + 1..];
    }
    0.0
}

/// CELL("parentheses")——格式码含圆括号（负数/全部值括号样式，C0/C2 家族都算）→ 1。
fn cell_format_parens(nf: &str) -> f64 {
    if nf.contains('(') && nf.contains(')') { 1.0 } else { 0.0 }
}

/// 把公式里的 `旧表名!` / `'旧 表名'!` 换成新名，**不进双引号字面量**。
/// 返回（新公式, 替换次数）。删除表时用 old→old 只数不换，算「悬空公式」。
fn rewrite_sheet_refs(src: &str, old: &str, new: &str) -> (String, usize) {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len() + 8);
    let mut i = 0usize;
    let mut hits = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            out.push(c);
            i += 1;
            while i < chars.len() {
                let d = chars[i];
                out.push(d);
                i += 1;
                if d == '"' {
                    if i < chars.len() && chars[i] == '"' {
                        out.push('"');
                        i += 1;
                    } else {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\'' {
            let start = i;
            i += 1;
            let mut name = String::new();
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '\'' {
                    if i + 1 < chars.len() && chars[i + 1] == '\'' {
                        name.push('\'');
                        i += 2;
                    } else {
                        i += 1;
                        closed = true;
                        break;
                    }
                } else {
                    name.push(chars[i]);
                    i += 1;
                }
            }
            if closed && i < chars.len() && chars[i] == '!' {
                i += 1;
                if same_sheet_name(&name, old) {
                    out.push_str(&quote_sheet_name(new));
                    out.push('!');
                    hits += 1;
                } else {
                    out.extend(chars[start..i].iter());
                }
                continue;
            }
            out.extend(chars[start..i].iter());
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let start = i;
            i += 1;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '.') {
                i += 1;
            }
            if i < chars.len() && chars[i] == '!' {
                let name: String = chars[start..i].iter().collect();
                i += 1;
                if same_sheet_name(&name, old) {
                    out.push_str(&quote_sheet_name(new));
                    out.push('!');
                    hits += 1;
                } else {
                    out.extend(chars[start..i].iter());
                }
                continue;
            }
            out.extend(chars[start..i].iter());
            continue;
        }
        out.push(c);
        i += 1;
    }
    (out, hits)
}

fn rewrite_book_refs(wb: &mut WorkbookPayload, old: &str, new: &str) -> usize {
    let mut hits = 0usize;
    for sh in &mut wb.sheets {
        for cell in &mut sh.cells {
            if let Some(old_f) = cell.f.take() {
                let (nf, n) = rewrite_sheet_refs(&old_f, old, new);
                if n > 0 {
                    hits += n;
                    cell.f = Some(nf);
                } else {
                    cell.f = Some(old_f);
                }
            }
        }
    }
    hits
}

fn param_sheet_name(p: &Value, key: &str) -> Result<String, CmdError> {
    let name = param_str(p, key)?.to_string();
    check_sheet_name(&name)?;
    Ok(name)
}

fn cmd_sheet_add(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = match p.get("name").and_then(|v| v.as_str()) {
        Some(n) => {
            check_sheet_name(n)?;
            if sheet_name_taken(&s.workbook, n, None) {
                return Err(CmdError::BadArgs(format!("表名已存在: {n}")));
            }
            n.to_string()
        }
        None => default_sheet_name(&s.workbook),
    };
    let len = s.workbook.sheets.len();
    let index = match p.get("index") {
        None => len,
        Some(v) => v
            .as_u64()
            .ok_or_else(|| CmdError::BadArgs("index 必须是非负整数".into()))? as usize,
    };
    if index > len {
        return Err(CmdError::BadArgs(format!("index 超出范围 0..={len}")));
    }
    s.workbook
        .sheets
        .insert(index, SheetPayload { name: name.clone(), ..Default::default() });
    s.dirty = true;
    Ok(json!({
        "sheet": name, "index": index,
        "sheets": s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>(),
    }))
}

fn cmd_sheet_rename(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let old = param_str(p, "sheet")?.to_string();
    let new = param_sheet_name(p, "name")?;
    let pos = s
        .workbook
        .sheets
        .iter()
        .position(|x| x.name == old)
        .ok_or_else(|| CmdError::NoSheet(old.clone()))?;
    if sheet_name_taken(&s.workbook, &new, Some(&old)) {
        return Err(CmdError::BadArgs(format!("表名已存在: {new}")));
    }
    // 先把所有公式里的旧名换掉，再改表名——反过来的话扫描时已经找不到旧名
    let formulas = rewrite_book_refs(&mut s.workbook, &old, &new);
    s.workbook.sheets[pos].name = new.clone();
    s.dirty = true;
    Ok(json!({
        "sheet": new, "renamedFrom": old, "formulas": formulas,
        "sheets": s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>(),
    }))
}

fn cmd_sheet_delete(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let pos = s
        .workbook
        .sheets
        .iter()
        .position(|x| x.name == name)
        .ok_or_else(|| CmdError::NoSheet(name.clone()))?;
    if s.workbook.sheets.len() == 1 {
        return Err(CmdError::BadArgs("不能删掉最后一枚工作表".into()));
    }
    // old→old 只数不换：告诉调用方有多少公式会悬空（本轮不把引用改写成 #REF!）。
    // 只数「留下来的表」——被删表自己身上的公式跟着表一起走，不算悬空。
    let mut dangling = 0usize;
    for sh in s.workbook.sheets.iter().filter(|x| x.name != name) {
        for cell in &sh.cells {
            if let Some(f) = &cell.f {
                dangling += rewrite_sheet_refs(f, &name, &name).1;
            }
        }
    }
    s.workbook.sheets.remove(pos);
    s.dirty = true;
    Ok(json!({
        "sheet": name, "deleted": true, "danglingFormulas": dangling,
        "sheets": s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>(),
    }))
}

fn cmd_sheet_duplicate(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let from = param_str(p, "sheet")?.to_string();
    let src_pos = s
        .workbook
        .sheets
        .iter()
        .position(|x| x.name == from)
        .ok_or_else(|| CmdError::NoSheet(from.clone()))?;
    let name = match p.get("name").and_then(|v| v.as_str()) {
        Some(n) => {
            check_sheet_name(n)?;
            if sheet_name_taken(&s.workbook, n, None) {
                return Err(CmdError::BadArgs(format!("表名已存在: {n}")));
            }
            n.to_string()
        }
        None => default_copy_name(&s.workbook, &from),
    };
    let len = s.workbook.sheets.len();
    let index = match p.get("index") {
        None => src_pos + 1,
        Some(v) => v
            .as_u64()
            .ok_or_else(|| CmdError::BadArgs("index 必须是非负整数".into()))? as usize,
    };
    if index > len {
        return Err(CmdError::BadArgs(format!("index 超出范围 0..={len}")));
    }
    let mut copy = s.workbook.sheets[src_pos].clone();
    copy.name = name.clone();
    // 复制品内部指向自己那一半要跟着改名；指向别的表原样留着
    let mut formulas = 0usize;
    for cell in &mut copy.cells {
        if let Some(old_f) = cell.f.take() {
            let (nf, n) = rewrite_sheet_refs(&old_f, &from, &name);
            if n > 0 {
                formulas += n;
                cell.f = Some(nf);
            } else {
                cell.f = Some(old_f);
            }
        }
    }
    let cells = copy.cells.len();
    s.workbook.sheets.insert(index, copy);
    s.dirty = true;
    Ok(json!({
        "sheet": name, "duplicatedFrom": from, "index": index, "cells": cells, "formulas": formulas,
        "sheets": s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>(),
    }))
}

fn cmd_sheet_move(s: &mut Session, p: &Value) -> Result<Value, CmdError> {
    let name = param_str(p, "sheet")?.to_string();
    let pos = s
        .workbook
        .sheets
        .iter()
        .position(|x| x.name == name)
        .ok_or_else(|| CmdError::NoSheet(name.clone()))?;
    let len = s.workbook.sheets.len();
    let index = param(p, "index")?
        .as_u64()
        .ok_or_else(|| CmdError::BadArgs("index 必须是非负整数".into()))? as usize;
    if index >= len {
        return Err(CmdError::BadArgs(format!("index 超出范围 0..={}", len - 1)));
    }
    if pos != index {
        let sh = s.workbook.sheets.remove(pos);
        s.workbook.sheets.insert(index, sh);
        s.dirty = true;
    }
    Ok(json!({
        "sheet": name, "index": index,
        "sheets": s.workbook.sheets.iter().map(|x| &x.name).collect::<Vec<_>>(),
    }))
}

/// workbook.recalc：把整本工作簿所有公式格现算一遍，把数值结果写回缓存 v。
/// 两阶段：先借 `&workbook` 收集 (表序, 格序, 公式, 算出的值)，再借 `&mut workbook` 写回——
/// 避开「不可变借整本查公式 / 可变改写」的冲突。非数值结果（文本/布尔/错误）不写回缓存，
/// 只统计数量——xlsx 写手的 `<v>` 缓存只认数字，写别的会被当成非公式格落盘。
fn cmd_recalc(s: &mut Session, _p: &Value) -> Result<Value, CmdError> {
    // 阶段一：只读收集
    let mut updates: Vec<(usize, usize, Val)> = Vec::new();
    let mut formula_cells = 0usize;
    // v0.390：整本索引只建一次，所有公式共用（此前每条公式的每次引用都线性扫 cells，
    // 几千条公式时为平方级）。
    let index = EvalIndex::from_book(&s.workbook);
    for (si, sh) in s.workbook.sheets.iter().enumerate() {
        let sheet_name = sh.name.clone();
        for (ci, cell) in sh.cells.iter().enumerate() {
            let Some(f) = cell.f.as_ref() else { continue };
            formula_cells += 1;
            // 逐格现算：eval_in_book_indexed 借 &s.workbook（与 sh 同为不可变，允许多重共享）
            let v = eval_in_book_indexed(
                f.trim_start_matches('='),
                &s.workbook,
                &sheet_name,
                &mut HashSet::new(),
                &index,
                Some((cell.r, cell.c)),
            )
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
    // v0.426：可选 cell（A1 地址）给出公式所在格——ROW()/COLUMN() 无参、CELL 缺省引用、
    // INDIRECT 的 R1C1 相对坐标靠它；不给时这三处按 #VALUE! 报（没有格上下文）。
    let at = match p.get("cell").and_then(|v| v.as_str()) {
        Some(a1) => Some(parse_a1(a1)?),
        None => None,
    };
    // 带整本工作簿上下文：formula 里可跨表引用 Sheet2!A1
    let v = match at {
        Some(pos) => eval_in_book_at(formula.trim_start_matches('='), &s.workbook, name, Some(pos))?,
        None => eval_in_book(formula.trim_start_matches('='), &s.workbook, name, &mut HashSet::new())?,
    };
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
        "NORMDIST", "NORMSDIST", "NORMINV", "NORMSINV", "BINOMDIST", "POISSON", "EXPONDIST", "FORECAST", "RSQ", "GAMMALN",
        "SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN", "ATAN2", "RADIANS", "DEGREES", "EVEN", "ODD", "FACT", "MROUND", "LOG10", "SUMPRODUCT",
        "AVERAGEIFS", "MAXIFS", "MINIFS", "LOOKUP", "AVEDEV", "DEVSQ", "TRIMMEAN", "PERCENTRANK", "SKEW", "KURT",
        "IPMT", "PPMT", "SLN", "SYD", "DDB", "EFFECT", "NOMINAL", "CUMIPMT", "CUMPRINC", "FVSCHEDULE",
        "BIN2DEC", "DEC2BIN", "HEX2DEC", "DEC2HEX", "OCT2DEC", "DEC2OCT", "BIN2HEX", "BIN2OCT", "HEX2BIN", "HEX2OCT", "OCT2BIN", "OCT2HEX", "BITAND", "BITOR", "BITXOR",
        "ADDRESS", "TYPE", "ERROR.TYPE", "ISREF", "ISNA", "ISERR", "ISFORMULA", "FORMULATEXT", "SHEET", "SHEETS",
        "CHAR", "CODE", "UNICHAR", "UNICODE", "CLEAN", "FIXED", "NUMBERVALUE", "DOLLAR", "VALUETOTEXT", "ARRAYTOTEXT",
        "SINH", "COSH", "TANH", "ASINH", "ACOSH", "ATANH", "SUMX2MY2", "SUMX2PY2", "SUMXMY2", "MULTINOMIAL",
        "BASE", "DECIMAL", "BITLSHIFT", "BITRSHIFT", "DELTA", "GESTEP", "ERF", "ERFC", "SQRTPI", "FACTDOUBLE",
        "TEXT", "VALUE", "PROPER", "TEXTBEFORE", "TEXTAFTER", "COUNTA", "COUNTBLANK", "ROMAN", "ARABIC", "SERIESSUM",
        "COT", "COTH", "SEC", "SECH", "CSC", "CSCH", "ACOT", "ACOTH", "CEILING.MATH", "FLOOR.MATH",
        "COMPLEX", "IMAGINARY", "IMREAL", "IMABS", "IMARGUMENT", "IMCONJUGATE", "IMSUM", "IMSUB", "IMPRODUCT", "IMDIV",
        "IMEXP", "IMLN", "IMLOG10", "IMLOG2", "IMSQRT", "IMSIN", "IMCOS", "IMSINH", "IMCOSH", "IMPOWER",
        "IMTAN", "IMCOT", "IMSEC", "IMCSC", "IMSECH", "IMCSCH", "ISO.CEILING", "CEILING.PRECISE", "FLOOR.PRECISE", "GAMMA",
        "BESSELI", "BESSELJ", "BESSELK", "BESSELY", "ERF.PRECISE", "ERFC.PRECISE", "GAUSS", "PHI", "WEIBULL", "WEIBULL.DIST",
        "DATEVALUE", "TIMEVALUE", "DAYS360", "WORKDAY.INTL", "NETWORKDAYS.INTL", "MIRR", "XNPV", "XIRR", "LOGINV", "LOGNORMDIST",
        "GAMMADIST", "GAMMAINV", "BETADIST", "CHIDIST", "CHIINV", "TDIST", "FDIST", "HYPGEOMDIST", "NEGBINOMDIST", "CONFIDENCE",
        "GAMMA.DIST", "GAMMA.INV", "BETA.DIST", "BETA.INV", "CHISQ.DIST", "CHISQ.DIST.RT", "CHISQ.INV", "CHISQ.INV.RT", "T.DIST", "T.DIST.RT",
        "F.DIST", "F.DIST.RT", "F.INV", "F.INV.RT", "T.INV", "T.INV.2T", "POISSON.DIST", "BINOM.DIST", "EXPON.DIST", "NORM.S.DIST",
        "NORM.S.INV", "LOGNORM.INV", "LOGNORM.DIST", "HYPGEOM.DIST", "NEGBINOM.DIST", "POISSON.DIST.RANGE", "BINOM.DIST.RANGE", "CONFIDENCE.NORM", "CONFIDENCE.T", "T.DIST.2T",
        "NORM.DIST", "NORM.INV", "BINOM.INV", "CRITBINOM", "STANDARDIZE", "FISHER", "FISHERINV", "COVARIANCE.P", "COVARIANCE.S", "FORECAST.LINEAR",
        "STDEV.S", "STDEV.P", "VAR.S", "VAR.P", "PERCENTILE.INC", "PERCENTILE.EXC", "QUARTILE.INC", "QUARTILE.EXC", "RANK.EQ", "RANK.AVG",
        "DB", "VDB", "INTRATE", "DISC", "RECEIVED", "PRICEDISC", "TBILLYIELD", "TBILLPRICE", "TBILLEQ", "RRI",
        "COUPDAYBS", "COUPDAYS", "COUPDAYSNC", "COUPNUM", "COUPPCD", "COUPNCD", "ACCRINT", "ACCRINTM", "ISPMT", "PDURATION",
        "PRICE", "YIELD", "DURATION", "MDURATION", "YIELDMAT", "YIELDDISC", "ODDFPRICE", "ODDFYIELD", "DOLLARDE", "DOLLARFR",
        "MODE.SNGL", "PERCENTRANK.INC", "PERCENTRANK.EXC", "AVERAGEA", "MAXA", "MINA", "PROB", "COVAR", "PEARSON", "ISNONTEXT",
        "DGET", "DSUM", "DAVERAGE", "DCOUNT", "DCOUNTA", "DMAX", "DMIN", "SUBTOTAL", "AGGREGATE", "ISOWEEKNUM",
        "STDEVA", "STDEVPA", "VARA", "VARPA", "Z.TEST", "T.TEST", "F.TEST", "CHISQ.TEST", "XMATCH", "WEIBULL.INV",
        "PERCENTOF", "SINPI", "COSPI", "TANPI", "COMBINA", "PERMUTATIONA", "STEYX", "SKEW.P", "KURT.P", "ENCODEURL",
        "DPRODUCT", "DSTDEV", "DSTDEVP", "DVAR", "DVARP", "BETAINV", "CHITEST", "FTEST", "TTEST", "ZTEST",
        "CONCATENATE", "TRUE", "FALSE", "TINV", "FINV", "GAMMALN.PRECISE", "PRICEMAT", "AMORLINC", "AMORDEGRC", "CONVERT",
        "LENB", "LEFTB", "RIGHTB", "MIDB", "REPLACEB", "FINDB", "SEARCHB", "ECMA.CEILING", "ODDLPRICE", "ODDLYIELD",
        "ASC", "JIS", "DBCS", "BAHTTEXT", "PHONETIC", "USDOLLAR", "EUROCONVERT", "REGEXTEST", "REGEXEXTRACT", "REGEXREPLACE",
        "INFO", "HYPERLINK", "MDETERM", "FILTERXML", "WEBSERVICE", "CUBEKPIMEMBER", "CUBEMEMBER", "CUBEMEMBERPROPERTY", "CUBERANKEDMEMBER", "CUBESET", "CUBESETCOUNT", "CUBEVALUE",
        "FORECAST.ETS", "FORECAST.ETS.CONFINT", "FORECAST.ETS.SEASONALITY", "FORECAST.ETS.STAT",
        "INDIRECT", "OFFSET", "AREAS", "CELL", "RAND", "RANDBETWEEN"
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
    let index = cell_index(sheet);
    // v0.390：求值索引只在遇到公式格时才建（纯值区域不付这份钱）；整本或单表按上下文。
    let mut eval_index: Option<EvalIndex> = None;
    let mut rows = Vec::with_capacity((r2 - r1 + 1) as usize);
    for r in r1..=r2 {
        let mut row = Vec::with_capacity((c2 - c1 + 1) as usize);
        for c in c1..=c2 {
            let v = match index.get(&(r, c)) {
                None => Val::Num(0.0),
                Some(&i) => {
                    let cp = &sheet.cells[i];
                    // 无公式的格直接取缓存值——与 cell_val 的非公式分支同义，省掉一次按坐标的线性查找。
                    // 公式格仍走完整求值（循环检测与跨表引用都在那条路上）。
                    if cp.f.is_some() {
                        let idx = eval_index.get_or_insert_with(|| match book {
                            Some(b) => EvalIndex::from_book(b),
                            None => EvalIndex::from_sheet(sheet),
                        });
                        cell_val(book, sheet, r, c, &mut HashSet::new(), idx)?
                    } else {
                        cp.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0))
                    }
                }
            };
            row.push(v);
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
    let criteria_raw = param_str(p, "criteria")?;
    let criteria = criteria_limit(criteria_raw, false).unwrap_or_default();
    let d1904 = s.workbook.date_1904;
    let sh = resolve_sheet(Some(&s.workbook), name)?;
    let rows = read_matrix(sh, Some(&s.workbook), r1, c1, r2, c2)?;
    let k = col - 1;
    let kept: Vec<Value> = rows
        .iter()
        .filter(|row| criteria_matches(&row[k], &criteria, d1904))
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
        CommandSpec { id: "sheet.add", label: "新建工作表（可指定名字与插入位置）", run: cmd_sheet_add },
        CommandSpec { id: "sheet.rename", label: "重命名工作表并跟改公式里的表名", run: cmd_sheet_rename },
        CommandSpec { id: "sheet.delete", label: "删除工作表（报悬空公式数）", run: cmd_sheet_delete },
        CommandSpec { id: "sheet.duplicate", label: "复制工作表（可指定新名与位置）", run: cmd_sheet_duplicate },
        CommandSpec { id: "sheet.move", label: "调整工作表顺序", run: cmd_sheet_move },
        CommandSpec { id: "range.read", label: "读单元格区域", run: cmd_read },
        CommandSpec { id: "cell.set", label: "写单个单元格", run: cmd_set },
        CommandSpec { id: "range.write", label: "批量写区域（值/公式）", run: cmd_write_range },
        CommandSpec { id: "range.format", label: "区域格式（粗斜体/字号/字族/颜色/数字格式/对齐/换行/边框）", run: cmd_format },
        CommandSpec { id: "range.clear", label: "区域清扫（内容/格式/批注/链接）", run: cmd_range_clear },
        CommandSpec { id: "range.replace", label: "区域查找替换（可选大小写/整格/公式）", run: cmd_range_replace },
        CommandSpec { id: "range.merge", label: "合并单元格区域", run: cmd_range_merge },
        CommandSpec { id: "range.unmerge", label: "取消与区域相交的合并", run: cmd_range_unmerge },
        CommandSpec { id: "range.copy", label: "复制区域（值/公式/样式/批注/链接/合并；可跨表）", run: cmd_range_copy },
        CommandSpec { id: "rows.set", label: "行高/隐藏（1 基 start + count）", run: cmd_rows_set },
        CommandSpec { id: "cols.set", label: "列宽/隐藏（1 基 start + count）", run: cmd_cols_set },
        CommandSpec { id: "note.set", label: "写单元格批注（同格再写即改）", run: cmd_note_set },
        CommandSpec { id: "note.list", label: "列批注（可按区域过滤）", run: cmd_note_list },
        CommandSpec { id: "link.set", label: "写单元格超链接（url 或本簿 location）", run: cmd_link_set },
        CommandSpec { id: "link.list", label: "列超链接（可按区域过滤）", run: cmd_link_list },
        CommandSpec { id: "validation.set", label: "写数据验证（list/whole/decimal/textLength/date/custom）", run: cmd_validation_set },
        CommandSpec { id: "validation.list", label: "列数据验证（可按区域过滤）", run: cmd_validation_list },
        CommandSpec { id: "validation.clear", label: "清与区域相交的数据验证", run: cmd_validation_clear },
        CommandSpec { id: "condfmt.add", label: "加条件格式（cell/colorScale/dataBar/iconSet）", run: cmd_condfmt_add },
        CommandSpec { id: "condfmt.list", label: "列条件格式（可按区域过滤）", run: cmd_condfmt_list },
        CommandSpec { id: "condfmt.clear", label: "清与区域相交的条件格式", run: cmd_condfmt_clear },
        CommandSpec { id: "print.get", label: "读打印设置", run: cmd_print_get },
        CommandSpec { id: "print.set", label: "改打印设置（增量，null 清字段）", run: cmd_print_set },
        CommandSpec { id: "print.clear", label: "清整张表的打印设置", run: cmd_print_clear },
        CommandSpec { id: "name.set", label: "定义/替换命名区域（工作簿级或工作表级）", run: cmd_name_set },
        CommandSpec { id: "name.list", label: "列命名区域（按作用域与名字排序）", run: cmd_name_list },
        CommandSpec { id: "name.delete", label: "删除指定作用域的命名区域", run: cmd_name_delete },
        CommandSpec { id: "freeze.get", label: "读冻结窗格（rows/cols 与可滚动区左上格）", run: cmd_freeze_get },
        CommandSpec { id: "freeze.set", label: "设冻结窗格（rows/cols 均 0 基计数）", run: cmd_freeze_set },
        CommandSpec { id: "freeze.clear", label: "清冻结窗格", run: cmd_freeze_clear },
        CommandSpec { id: "filter.get", label: "读自动筛选（区域/列条件/被筛掉行）", run: cmd_filter_get },
        CommandSpec { id: "filter.set", label: "设自动筛选（区域 + 列条件）", run: cmd_filter_set },
        CommandSpec { id: "filter.clear", label: "清自动筛选并放回筛掉的行", run: cmd_filter_clear },
        CommandSpec { id: "workbook.create", label: "新建空工作簿（内存，存盘由调用方做）", run: cmd_workbook_create },
        CommandSpec { id: "workbook.exportCsv", label: "把一张表导出成 CSV", run: cmd_export_csv },
        CommandSpec { id: "cell.get", label: "读单格：值/公式/样式/批注/链接/规则", run: cmd_cell_get },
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
        // v0.429：VLOOKUP 第 4 参省略 = TRUE（近似升序，Excel/GridCraft 口径）
        assert_eq!(ev("VLOOKUP(\"Banana\",A1:C3,2)").as_num(), 20.0);
        assert_eq!(ev("VLOOKUP(\"Cherry\",A1:C3,3)"), Val::Str("red".into()));
        assert_eq!(ev("VLOOKUP(\"Banana\",A1:C3,2,FALSE)").as_num(), 20.0);
        // VLOOKUP 近似：升序，取 <= lookup 的最后一行
        assert_eq!(ev("VLOOKUP(\"Blueberry\",A1:C3,2,TRUE)").as_num(), 20.0);
        assert_eq!(ev("VLOOKUP(\"Durian\",A1:C3,2)").as_num(), 30.0); // 省略=近似，大于末项取末行
        // 精确找不到 → #N/A
        assert_eq!(ev("VLOOKUP(\"Durian\",A1:C3,2,FALSE)"), Val::Err("#N/A".into()));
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
        let expect = ymd_to_serial(d.year(), d.month(), d.day(), false).unwrap();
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
    fn eval_indexed_refs_memo_and_recalc_chain() {
        // ① 重复坐标：索引保留第一条（与 iter().find() 同义）——首条是公式时也算公式
        let s = session(vec![
            (0, 0, json!(0), Some("=1+1".into())),
            (0, 0, json!(99), None),
        ]);
        let sh = &s.workbook.sheets[0];
        assert_eq!(eval_with("A1", sh, &mut HashSet::new()).unwrap().as_num(), 2.0);

        // ② 链式公式 + 跨表：recalc 共享索引与求值缓存（memo），整条链只展开一遍
        let mut s = session(vec![
            (0, 0, json!(1), None),                         // A1 = 1
            (1, 0, json!(0), Some("=A1+1".into())),         // A2
            (2, 0, json!(0), Some("=A2+1".into())),         // A3
            (3, 0, json!(0), Some("=A3+1".into())),         // A4
            (4, 0, json!(0), Some("=A4+1".into())),         // A5
            (0, 1, json!(0), Some("=Sheet2!A1*2".into())),  // B1（跨表引用）
        ]);
        s.workbook.sheets.push(crate::xlsx::SheetPayload {
            name: "Sheet2".into(),
            cells: vec![crate::xlsx::CellPayload {
                r: 0,
                c: 0,
                v: Some(json!(0)),
                f: Some("=Sheet1!A5+1".into()),
                s: None,
            }],
            ..Default::default()
        });
        let r = execute(&mut s, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(r["formula_cells"], 6);
        assert_eq!(r["written"], 6);
        assert_eq!(r["errors"], 0);
        assert_eq!(s.workbook.sheets[0].cells[4].v, Some(json!(5.0))); // A5 = 5
        assert_eq!(s.workbook.sheets[1].cells[0].v, Some(json!(6.0))); // Sheet2!A1 = A5+1
        assert_eq!(s.workbook.sheets[0].cells[5].v, Some(json!(12.0))); // B1 = Sheet2!A1*2

        // ③ 循环引用：memo 不得掩盖环——两条公式都报错、不写缓存
        let mut c = session(vec![
            (0, 0, json!(0), Some("=A2".into())),
            (1, 0, json!(0), Some("=A1".into())),
        ]);
        let rc = execute(&mut c, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(rc["formula_cells"], 2);
        assert_eq!(rc["written"], 0);
        assert_eq!(rc["errors"], 2);

        // ④ 两次 recalc 各自新建索引/缓存：改输入后再算不会读到旧值
        let mut t = session(vec![
            (0, 0, json!(2), None),
            (0, 1, json!(0), Some("=A1*10".into())),
        ]);
        execute(&mut t, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(t.workbook.sheets[0].cells[1].v, Some(json!(20.0)));
        execute(
            &mut t,
            "range.write",
            &json!({"sheet":"Sheet1","range":"A1","values":[[3]]}),
        )
        .unwrap();
        execute(&mut t, "workbook.recalc", &json!({})).unwrap();
        assert_eq!(t.workbook.sheets[0].cells[1].v, Some(json!(30.0)));
    }

    #[test]
    fn eval_trig_and_math_functions_ext() {
        let s = session(vec![
            (0, 0, json!(2), None),
            (1, 0, json!(3), None),
            (0, 1, json!(4), None),
            (1, 1, json!(5), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let near = |f: &str, want: f64| (ev(f).as_num() - want).abs() < 1e-9;

        // 三角（弧度制）与反三角
        assert!(near("SIN(PI()/2)", 1.0));
        assert!(near("COS(PI())", -1.0));
        assert!(near("TAN(PI()/4)", 1.0));
        assert!(near("ASIN(1)", std::f64::consts::FRAC_PI_2));
        assert!(near("ACOS(0)", std::f64::consts::FRAC_PI_2));
        assert!(near("ATAN(1)", std::f64::consts::FRAC_PI_4));
        assert!(near("ATAN2(1,1)", std::f64::consts::FRAC_PI_4)); // Excel 参数序 (x, y)
        assert_eq!(ev("ATAN2(0,0)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("ASIN(2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ACOS(-1.5)"), Val::Err("#NUM!".into()));
        assert!(near("RADIANS(180)", std::f64::consts::PI));
        assert!(near("DEGREES(PI())", 180.0));

        // EVEN / ODD（远离零）
        assert_eq!(ev("EVEN(1.5)").as_num(), 2.0);
        assert_eq!(ev("EVEN(3)").as_num(), 4.0);
        assert_eq!(ev("EVEN(-1)").as_num(), -2.0);
        assert_eq!(ev("EVEN(0)").as_num(), 0.0);
        assert_eq!(ev("ODD(1.5)").as_num(), 3.0);
        assert_eq!(ev("ODD(2)").as_num(), 3.0);
        assert_eq!(ev("ODD(3)").as_num(), 3.0);
        assert_eq!(ev("ODD(-2)").as_num(), -3.0);
        assert_eq!(ev("ODD(0)").as_num(), 1.0);

        // FACT（先截断小数；负/越界 #NUM!）
        assert_eq!(ev("FACT(5)").as_num(), 120.0);
        assert_eq!(ev("FACT(0)").as_num(), 1.0);
        assert_eq!(ev("FACT(5.9)").as_num(), 120.0);
        assert_eq!(ev("FACT(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FACT(171)"), Val::Err("#NUM!".into()));

        // MROUND
        assert_eq!(ev("MROUND(10,3)").as_num(), 9.0);
        assert_eq!(ev("MROUND(7,3)").as_num(), 6.0);
        assert_eq!(ev("MROUND(-10,-3)").as_num(), -9.0);
        assert_eq!(ev("MROUND(2.5,1)").as_num(), 3.0);
        assert_eq!(ev("MROUND(5,0)").as_num(), 0.0);
        assert_eq!(ev("MROUND(1,-2)"), Val::Err("#NUM!".into()));

        // LOG10：分词器不再把 LOG10( 认成「LOG 列 10 行」的引用
        assert!(near("LOG10(1000)", 3.0));
        assert!(near("LOG10(1)", 0.0));
        assert_eq!(ev("LOG10(0)"), Val::Err("#NUM!".into()));

        // SUMPRODUCT：A1:B2 = [[2,4],[3,5]]
        assert_eq!(ev("SUMPRODUCT(A1:B2)").as_num(), 14.0);
        assert_eq!(ev("SUMPRODUCT(A1:B2,A1:B2)").as_num(), 54.0);
        assert_eq!(ev("SUMPRODUCT(A1:A2,B1:B2)").as_num(), 23.0);
        assert_eq!(ev("SUMPRODUCT(A1:A2,B1:B2,A1:A2)").as_num(), 61.0);
        assert_eq!(ev("SUMPRODUCT(A1:B2,A1:A2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("SUMPRODUCT()"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_conditional_and_stats_phase4() {
        let mut cells: Vec<(u32, u32, Value, Option<String>)> = vec![
            (0, 0, json!("甲"), None),
            (0, 1, json!(10), None),
            (0, 2, json!(1), None),
            (0, 3, json!(1), None),
            (0, 4, json!(10), None),
            (1, 0, json!("乙"), None),
            (1, 1, json!(20), None),
            (1, 2, json!(2), None),
            (1, 3, json!(2), None),
            (1, 4, json!(20), None),
            (2, 0, json!("甲"), None),
            (2, 1, json!(30), None),
            (2, 2, json!(2), None),
            (2, 3, json!(3), None),
            (2, 4, json!(30), None),
            (3, 0, json!("乙"), None),
            (3, 1, json!(40), None),
            (3, 2, json!(1), None),
            (3, 3, json!(4), None),
            (3, 4, json!(40), None),
        ];
        for r in 0..10u32 {
            cells.push((r, 5, json!(r + 1), None)); // F1:F10 = 1..10
        }
        let s = session(cells);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let near = |f: &str, want: f64| (ev(f).as_num() - want).abs() < 1e-9;

        // AVERAGEIFS / MAXIFS / MINIFS：多条件（对称于 SUMIFS 的配对口径）
        assert_eq!(ev("AVERAGEIFS(B1:B4,A1:A4,\"甲\")").as_num(), 20.0);
        assert_eq!(ev("AVERAGEIFS(B1:B4,A1:A4,\"甲\",C1:C4,2)").as_num(), 30.0);
        assert_eq!(ev("AVERAGEIFS(B1:B4,A1:A4,\"丙\")"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("AVERAGEIFS(B1:B4)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MAXIFS(B1:B4,A1:A4,\"甲\")").as_num(), 30.0);
        assert_eq!(ev("MAXIFS(B1:B4,A1:A4,\"甲\",C1:C4,1)").as_num(), 10.0);
        assert_eq!(ev("MAXIFS(B1:B4,A1:A4,\"丙\")").as_num(), 0.0); // 无命中回 0
        assert_eq!(ev("MINIFS(B1:B4,A1:A4,\"甲\")").as_num(), 10.0);
        assert_eq!(ev("MINIFS(B1:B4,A1:A4,\"乙\",C1:C4,1)").as_num(), 40.0);
        assert_eq!(ev("MINIFS(B1:B4,A1:A4,\"丙\")").as_num(), 0.0);

        // LOOKUP：升序向量取 <= lookup 的最后一项；可带 result_vector
        assert_eq!(ev("LOOKUP(2.5,D1:D4)").as_num(), 2.0);
        assert_eq!(ev("LOOKUP(2.5,D1:D4,E1:E4)").as_num(), 20.0);
        assert_eq!(ev("LOOKUP(2,D1:D4,E1:E4)").as_num(), 20.0);
        assert_eq!(ev("LOOKUP(5,D1:D4,E1:E4)").as_num(), 40.0);
        assert_eq!(ev("LOOKUP(0.5,D1:D4,E1:E4)"), Val::Err("#N/A".into()));
        assert_eq!(ev("LOOKUP(2,D1:D4,E1:E3)"), Val::Err("#N/A".into())); // 结果向量长度不等
        assert_eq!(ev("LOOKUP(2,A1:B2)"), Val::Err("#N/A".into())); // 二维向量不支持

        // AVEDEV / DEVSQ（只认数字格）
        assert!(near("AVEDEV(1,2,3,4)", 1.0));
        assert!(near("DEVSQ(1,2,3,4)", 5.0));
        assert_eq!(ev("AVEDEV(\"x\")"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DEVSQ(\"x\")"), Val::Err("#NUM!".into()));

        // TRIMMEAN：1..10 各截 1 个（percent=0.2）→ 均值 5.5
        assert!(near("TRIMMEAN(F1:F10,0.2)", 5.5));
        assert!(near("TRIMMEAN(F1:F10,0)", 5.5));
        assert_eq!(ev("TRIMMEAN(F1:F10,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("TRIMMEAN(F1:F10,-0.1)"), Val::Err("#NUM!".into()));

        // PERCENTRANK
        assert!(near("PERCENTRANK(F1:F10,3)", 0.222)); // 2/9 截断 3 位
        assert!(near("PERCENTRANK(F1:F10,3.5)", 0.277)); // 3.5 在 3(序2) 与 4(序3) 正中 → 2.5/9=0.2777… 截 0.277
        assert!(near("PERCENTRANK(F1:F10,3,5)", 0.22222));
        assert_eq!(ev("PERCENTRANK(F1:F10,0)"), Val::Err("#N/A".into()));
        assert_eq!(ev("PERCENTRANK(F1:F10,11)"), Val::Err("#N/A".into()));
        assert!(near("PERCENTRANK(F1:F10,1)", 0.0));
        assert!(near("PERCENTRANK(F1:F10,10)", 1.0));

        // SKEW / KURT
        assert!(near("SKEW(1,2,3,4,5)", 0.0));
        assert!((ev("SKEW(1,2,3,4,10)").as_num() - 1.6970562748477).abs() < 1e-6);
        assert_eq!(ev("SKEW(1,2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("SKEW(5,5,5)"), Val::Err("#DIV/0!".into()));
        assert!(near("KURT(1,2,3,4,5)", -1.2));
        assert_eq!(ev("KURT(1,2,3)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("KURT(5,5,5,5)"), Val::Err("#DIV/0!".into()));
    }

    #[test]
    fn eval_finance_functions_ext() {
        // D1:D3 = 0.09 / 0.11 / 0.10（FVSCHEDULE 的 schedule）
        let s = session(vec![
            (0, 3, json!(0.09), None),
            (1, 3, json!(0.11), None),
            (2, 3, json!(0.10), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let near = |f: &str, want: f64| (ev(f).as_num() - want).abs() < 1e-6;

        // IPMT / PPMT：Excel 文档例 IPMT(10%/12, 1, 3*12, 8000) = -66.67
        assert!((ev("IPMT(0.1/12,1,36,8000)").as_num() + 66.6666666667).abs() < 1e-6);
        assert!((ev("PPMT(0.1/12,1,36,8000)").as_num() - (ev("PMT(0.1/12,36,8000)").as_num() + 66.6666666667)).abs() < 1e-6);
        // 各期 IPMT+PPMT 恒等于 PMT；本金合计正好还清 8000
        let mut sum_ip = 0.0;
        let mut sum_pp = 0.0;
        for p in 1..=36 {
            sum_ip += ev(&format!("IPMT(0.1/12,{p},36,8000)")).as_num();
            sum_pp += ev(&format!("PPMT(0.1/12,{p},36,8000)")).as_num();
        }
        assert!((sum_ip + sum_pp - ev("PMT(0.1/12,36,8000)").as_num() * 36.0).abs() < 1e-6);
        assert!((sum_pp + 8000.0).abs() < 1e-6);
        // type=1（期初）：第 1 期利息为 0，本金部分 = PMT
        assert_eq!(ev("IPMT(0.1/12,1,36,8000,0,1)").as_num(), 0.0);
        assert!((ev("PPMT(0.1/12,1,36,8000,0,1)").as_num() - ev("PMT(0.1/12,36,8000,0,1)").as_num()).abs() < 1e-9);
        // 越界 / 非法 type
        assert_eq!(ev("IPMT(0.1/12,0,36,8000)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("IPMT(0.1/12,37,36,8000)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("IPMT(0.1/12,1,36,8000,0,2)"), Val::Err("#NUM!".into()));

        // SLN / SYD
        assert_eq!(ev("SLN(30000,7500,10)").as_num(), 2250.0);
        assert_eq!(ev("SLN(30000,7500,0)"), Val::Err("#DIV/0!".into()));
        assert!(near("SYD(30000,7500,10,1)", 4090.909090909091));
        assert!(near("SYD(30000,7500,10,10)", 409.0909090909091));
        assert_eq!(ev("SYD(30000,7500,10,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("SYD(30000,7500,10,11)"), Val::Err("#NUM!".into()));

        // DDB：文档例 DDB(2400,300,10,1)=480、p2=384、尾期 10=22.12
        assert_eq!(ev("DDB(2400,300,10,1)").as_num(), 480.0);
        assert_eq!(ev("DDB(2400,300,10,2)").as_num(), 384.0);
        assert!((ev("DDB(2400,300,10,10)").as_num() - 22.1225472).abs() < 1e-6);
        assert_eq!(ev("DDB(2400,300,10,1,1.5)").as_num(), 360.0);
        assert_eq!(ev("DDB(2400,300,10,11)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DDB(2400,300,10,1,0)"), Val::Err("#NUM!".into()));

        // EFFECT / NOMINAL：文档例 EFFECT(0.0525,4)≈0.053543
        assert!((ev("EFFECT(0.0525,4)").as_num() - 0.053543).abs() < 1e-6);
        assert!((ev("NOMINAL(EFFECT(0.0525,4),4)").as_num() - 0.0525).abs() < 1e-9);
        assert_eq!(ev("EFFECT(0,4)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("NOMINAL(0.05,0)"), Val::Err("#NUM!".into()));

        // CUMIPMT / CUMPRINC：与逐期 IPMT/PPMT 求和一致 + 条件守卫
        let mut ci = 0.0;
        let mut cp = 0.0;
        for p in 13..=24 {
            ci += ev(&format!("IPMT(0.09/12,{p},360,125000)")).as_num();
            cp += ev(&format!("PPMT(0.09/12,{p},360,125000)")).as_num();
        }
        assert!((ev("CUMIPMT(0.09/12,360,125000,13,24,0)").as_num() - ci).abs() < 1e-6);
        assert!((ev("CUMPRINC(0.09/12,360,125000,13,24,0)").as_num() - cp).abs() < 1e-6);
        assert_eq!(ev("CUMIPMT(0,360,125000,1,12,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("CUMIPMT(0.09/12,360,125000,12,12,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("CUMPRINC(0.09/12,360,125000,13,361,0)"), Val::Err("#NUM!".into()));

        // FVSCHEDULE：文档例 FVSCHEDULE(1, {0.09,0.11,0.1}) = 1.33089
        assert!((ev("FVSCHEDULE(1,D1:D3)").as_num() - 1.33089).abs() < 1e-6);
        assert_eq!(ev("FVSCHEDULE(1)"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_engineering_functions_ext() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.to_string());

        // BIN2DEC：普通 / 10 位补码负数 / 位数上限 / 非法字符
        assert_eq!(ev("BIN2DEC(\"1100100\")").as_num(), 100.0);
        assert_eq!(ev("BIN2DEC(\"1111111111\")").as_num(), -1.0);
        assert_eq!(ev("BIN2DEC(\"1000000000\")").as_num(), -512.0);
        assert_eq!(ev("BIN2DEC(\"111111111\")").as_num(), 511.0);
        assert_eq!(ev("BIN2DEC(1010)").as_num(), 10.0);
        assert_eq!(ev("BIN2DEC(\"2\")"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BIN2DEC(\"11111111111\")"), Val::Err("#NUM!".into()));

        // DEC2BIN：基本 / 补零 / places 不足或 >10 / 负数 10 位补码 / 越界
        assert_eq!(ev("DEC2BIN(9)"), st("1001"));
        assert_eq!(ev("DEC2BIN(9,6)"), st("001001"));
        assert_eq!(ev("DEC2BIN(9,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DEC2BIN(-100)"), st("1110011100"));
        assert_eq!(ev("DEC2BIN(512)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DEC2BIN(9,11)"), Val::Err("#NUM!".into()));

        // HEX：普通 / 40 位补码 / 非法字符 / 负数输出 / 补零
        assert_eq!(ev("HEX2DEC(\"FF\")").as_num(), 255.0);
        assert_eq!(ev("HEX2DEC(\"ffffffffff\")").as_num(), -1.0);
        assert_eq!(ev("HEX2DEC(\"G\")"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DEC2HEX(100,4)"), st("0064"));
        assert_eq!(ev("DEC2HEX(-54)"), st("FFFFFFFFCA"));

        // OCT：普通 / 30 位补码 / 负、正输出
        assert_eq!(ev("OCT2DEC(\"54\")").as_num(), 44.0);
        assert_eq!(ev("OCT2DEC(\"7777777777\")").as_num(), -1.0);
        assert_eq!(ev("OCT2DEC(\"8\")"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DEC2OCT(58)"), st("72"));
        assert_eq!(ev("DEC2OCT(58,3)"), st("072"));
        assert_eq!(ev("DEC2OCT(-100)"), st("7777777634"));

        // 跨进制转换：先按源位宽解释，再按目标位宽校验
        assert_eq!(ev("BIN2HEX(\"11111011\",4)"), st("00FB"));
        assert_eq!(ev("BIN2HEX(\"1110\")"), st("E"));
        assert_eq!(ev("BIN2OCT(\"1001\")"), st("11"));
        assert_eq!(ev("HEX2BIN(\"F\",8)"), st("00001111"));
        assert_eq!(ev("HEX2BIN(\"FFFFFFFFFF\")"), st("1111111111"));
        assert_eq!(ev("HEX2BIN(\"FFFFF\")"), Val::Err("#NUM!".into())); // 1048575 超出 BIN 范围
        assert_eq!(ev("HEX2OCT(\"F\",3)"), st("017"));
        assert_eq!(ev("OCT2BIN(\"3\")"), st("11"));
        assert_eq!(ev("OCT2BIN(\"7777777777\")"), st("1111111111"));
        assert_eq!(ev("OCT2HEX(\"100\")"), st("40"));
        assert_eq!(ev("OCT2HEX(\"7777777777\")"), st("FFFFFFFFFF"));

        // 位运算：截断取整、负数/超 2^48-1/#NUM!、缺参 #VALUE!
        assert_eq!(ev("BITAND(13,25)").as_num(), 9.0);
        assert_eq!(ev("BITAND(13.9,25.2)").as_num(), 9.0);
        assert_eq!(ev("BITOR(23,10)").as_num(), 31.0);
        assert_eq!(ev("BITXOR(5,3)").as_num(), 6.0);
        assert_eq!(ev("BITAND(-1,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BITAND(281474976710656,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BITAND(1)"), Val::Err("#VALUE!".into()));
    }

    /// v0.399 方向42：工程族二期（BASE/DECIMAL/BITLSHIFT/BITRSHIFT/DELTA/GESTEP/ERF/ERFC）
    /// + 数学零散（SQRTPI/FACTDOUBLE）。数值断言用 1e-9 容差比对 Excel 口径。
    #[test]
    fn eval_engineering_functions_phase2() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.to_string());
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // BASE：进制 2..36、截断取整、补零到 min_length、越界 #NUM!
        assert_eq!(ev("BASE(15,2)"), st("1111"));
        assert_eq!(ev("BASE(100,16)"), st("64"));
        assert_eq!(ev("BASE(15,2,10)"), st("0000001111"));
        assert_eq!(ev("BASE(0,2,3)"), st("000"));
        assert_eq!(ev("BASE(35,36)"), st("Z"));
        assert_eq!(ev("BASE(15.9,2)"), st("1111")); // 截断
        assert_eq!(ev("BASE(-1,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BASE(15,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BASE(15,37)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BASE(15,2,-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BASE(15,2,256)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BASE(\"x\",2)"), Val::Err("#VALUE!".into()));

        // DECIMAL：大小写不敏感、任意进制、空串/非法字符/进制越界 #NUM!
        assert_eq!(ev("DECIMAL(\"FF\",16)").as_num(), 255.0);
        assert_eq!(ev("DECIMAL(\"ff\",16)").as_num(), 255.0);
        assert_eq!(ev("DECIMAL(\"z\",36)").as_num(), 35.0);
        assert_eq!(ev("DECIMAL(\"111\",2)").as_num(), 7.0);
        assert_eq!(ev("DECIMAL(255,16)").as_num(), 597.0); // 数字实参按文本读作 "255"
        assert_eq!(ev("DECIMAL(\"G\",16)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DECIMAL(\"\",2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DECIMAL(\"1\",1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DECIMAL(\"1\",37)"), Val::Err("#NUM!".into()));

        // 位移：负位移反向、|shift|>53 与结果超 2^48-1 报 #NUM!、缺参 #VALUE!
        assert_eq!(ev("BITLSHIFT(4,2)").as_num(), 16.0);
        assert_eq!(ev("BITRSHIFT(13,2)").as_num(), 3.0);
        assert_eq!(ev("BITLSHIFT(16,-2)").as_num(), 4.0);
        assert_eq!(ev("BITRSHIFT(4,-2)").as_num(), 16.0);
        assert_eq!(ev("BITRSHIFT(0,53)").as_num(), 0.0);
        assert_eq!(ev("BITLSHIFT(1,47)").as_num(), 140_737_488_355_328.0);
        assert_eq!(ev("BITLSHIFT(1,48)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BITLSHIFT(1,54)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BITLSHIFT(-1,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BITLSHIFT(4)"), Val::Err("#VALUE!".into()));

        // DELTA/GESTEP：缺省第二参按 0；文本实参 #VALUE!
        assert_eq!(ev("DELTA(5,5)").as_num(), 1.0);
        assert_eq!(ev("DELTA(5,4)").as_num(), 0.0);
        assert_eq!(ev("DELTA(0.5,0)").as_num(), 0.0);
        assert_eq!(ev("DELTA(5)").as_num(), 0.0);
        assert_eq!(ev("DELTA(\"5\",5)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("GESTEP(5,4)").as_num(), 1.0);
        assert_eq!(ev("GESTEP(4,5)").as_num(), 0.0);
        assert_eq!(ev("GESTEP(-4,-5)").as_num(), 1.0);
        assert_eq!(ev("GESTEP(-1)").as_num(), 0.0);
        assert_eq!(ev("GESTEP(\"a\")"), Val::Err("#VALUE!".into()));

        // ERF/ERFC：单参 = erf(x)；双参 = erf(upper)−erf(lower)
        assert!(close(ev("ERF(0)").as_num(), 0.0));
        assert!(close(ev("ERF(1)").as_num(), 0.842_700_792_949_714_9));
        assert!(close(ev("ERF(-1)").as_num(), -0.842_700_792_949_714_9));
        assert!(close(ev("ERF(0.5,1)").as_num(), 0.322_200_915_136_668_4));
        assert!(close(ev("ERF(3)").as_num(), 0.999_977_909_503_001_4));
        assert!(close(ev("ERFC(1)").as_num(), 0.157_299_207_050_285_13));
        assert!(close(ev("ERFC(0)").as_num(), 1.0));
        assert!(close(ev("ERFC(-1)").as_num(), 1.842_700_792_949_714_9));
        assert_eq!(ev("ERF(\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ERFC(\"x\")"), Val::Err("#VALUE!".into()));

        // SQRTPI / FACTDOUBLE
        assert!(close(ev("SQRTPI(1)").as_num(), 1.772_453_850_905_515_9));
        assert_eq!(ev("SQRTPI(0)").as_num(), 0.0);
        assert_eq!(ev("SQRTPI(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FACTDOUBLE(6)").as_num(), 48.0);
        assert_eq!(ev("FACTDOUBLE(7)").as_num(), 105.0);
        assert_eq!(ev("FACTDOUBLE(0)").as_num(), 1.0);
        assert_eq!(ev("FACTDOUBLE(1)").as_num(), 1.0);
        assert_eq!(ev("FACTDOUBLE(6.9)").as_num(), 48.0); // 截断
        assert_eq!(ev("FACTDOUBLE(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FACTDOUBLE(300)").as_num(), 8.154_414_069_380_598e307); // 仍有限
        assert_eq!(ev("FACTDOUBLE(400)"), Val::Err("#NUM!".into())); // 溢出
    }

    /// v0.400 方向43：文本转换（TEXT/VALUE/PROPER/TEXTBEFORE/TEXTAFTER）、计数补齐
    /// （COUNTA/COUNTBLANK + ISBLANK/ISNUMBER/ISTEXT 认空格）、罗马数字（ROMAN/ARABIC）
    /// 与 SERIESSUM。夹具里 A5 是真空格、A4 是公式算出的空文本。
    #[test]
    fn eval_text_convert_and_count_phase4() {
        let s = session(vec![
            (0, 0, json!(10), None),                       // A1 数值
            (1, 0, json!("abc"), None),                    // A2 文本
            (2, 0, json!(0), None),                        // A3 数值 0（不是空）
            (3, 0, json!(null), Some("=\"\"".into())),     // A4 公式 → 空文本
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.to_string());
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 计数补齐 + 信息族认空格
        assert_eq!(ev("COUNTA(A1:A5)").as_num(), 4.0); // A5 真空不计，A4 有公式计 1
        assert_eq!(ev("COUNTBLANK(A1:A5)").as_num(), 2.0); // A5 真空 + A4 空文本
        assert_eq!(ev("COUNTBLANK(A1:A3)").as_num(), 0.0);
        assert_eq!(ev("COUNT(A1:A5)").as_num(), 2.0); // 只数数值格：A1=10、A3=0
        assert_eq!(ev("COUNT(1,\"2\",TRUE,\"x\")").as_num(), 3.0); // 标量里的文本数字与逻辑值照计
        assert_eq!(ev("COUNTA(1,\"\")").as_num(), 2.0);
        assert_eq!(ev("COUNTBLANK(\"\")").as_num(), 1.0);
        assert_eq!(ev("ISBLANK(A5)"), Val::Bool(true));
        assert_eq!(ev("ISBLANK(A3)"), Val::Bool(false)); // 0 不是空
        assert_eq!(ev("ISNUMBER(A5)"), Val::Bool(false));
        assert_eq!(ev("ISNUMBER(A1)"), Val::Bool(true));
        assert_eq!(ev("ISTEXT(A5)"), Val::Bool(false));

        // TEXT 数字段（格式码里含 "#"，原始字符串用 r##"…"## 免得被 `"#` 截断）
        assert_eq!(ev(r##"TEXT(1234.567,"0.00")"##), st("1234.57"));
        assert_eq!(ev(r##"TEXT(1234.567,"#,##0.00")"##), st("1,234.57"));
        assert_eq!(ev(r##"TEXT(1234.567,"0.0")"##), st("1234.6"));
        assert_eq!(ev(r##"TEXT(0.285,"0%")"##), st("29%"));
        assert_eq!(ev(r##"TEXT(0.5,"#.00")"##), st(".50"));
        assert_eq!(ev(r##"TEXT(0,"#")"##), st(""));
        assert_eq!(ev(r##"TEXT(1234567,"0.0,,")"##), st("1.2"));
        assert_eq!(ev(r##"TEXT(1234.5,"$#,##0.00")"##), st("$1,234.50"));
        assert_eq!(ev(r##"TEXT(-1234.5,"0.00")"##), st("-1234.50"));
        assert_eq!(ev(r##"TEXT(-1234.5,"0.00;(0.00)")"##), st("(1234.50)"));
        assert_eq!(ev(r##"TEXT(0,"0.00;0.00;零")"##), st("零"));
        assert_eq!(ev(r##"TEXT(1234.567,"General")"##), st("1234.567"));
        assert_eq!(ev(r##"TEXT(1,"abc")"##), st("abc"));
        // TEXT 日期时间段
        assert_eq!(ev(r##"TEXT(45292,"yyyy-mm-dd")"##), st("2024-01-01"));
        assert_eq!(ev(r##"TEXT(45292,"dddd")"##), st("Monday"));
        assert_eq!(ev(r##"TEXT(0.5,"hh:mm")"##), st("12:00"));
        assert_eq!(ev(r##"TEXT(0.75,"h:mm AM/PM")"##), st("6:00 PM"));
        // TEXT 文本段与非法格式
        assert_eq!(ev(r##"TEXT("abc","@")"##), st("abc"));
        assert_eq!(ev(r##"TEXT("abc","0.00;0.00;0.00;@!")"##), st("abc!"));
        assert_eq!(ev(r##"TEXT(1,"0;0;0;0;0")"##), Val::Err("#VALUE!".into()));
        // 未闭合引号在公式分词阶段就被拒（走不到 TEXT），如实断言求值器报错
        assert!(eval_with(r##"TEXT(1,"abc)"##, sh, &mut HashSet::new()).is_err());
        assert_eq!(ev("TEXT(1)"), Val::Err("#VALUE!".into()));

        // VALUE
        assert_eq!(ev(r#"VALUE("1234.5")"#).as_num(), 1234.5);
        assert_eq!(ev(r#"VALUE("1,234.5")"#).as_num(), 1234.5);
        assert_eq!(ev(r#"VALUE("1,23.5")"#), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"VALUE("3.5%")"#).as_num(), 0.035);
        assert_eq!(ev(r#"VALUE("1.5E3")"#).as_num(), 1500.0);
        assert_eq!(ev(r#"VALUE("2024-01-01")"#).as_num(), 45292.0);
        assert_eq!(ev(r#"VALUE("2024-01-01 12:00")"#).as_num(), 45292.5);
        assert!(close(ev(r#"VALUE("12:30")"#).as_num(), 45000.0 / 86400.0));
        assert!(close(ev(r#"VALUE("1:30 PM")"#).as_num(), 0.5625));
        assert_eq!(ev(r#"VALUE("abc")"#), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"VALUE("")"#), Val::Err("#VALUE!".into()));
        assert_eq!(ev("VALUE(5)").as_num(), 5.0);

        // PROPER
        assert_eq!(ev(r#"PROPER("hello world")"#), st("Hello World"));
        assert_eq!(ev(r#"PROPER("2-cent's worth")"#), st("2-Cent'S Worth"));
        assert_eq!(ev(r#"PROPER("ABC")"#), st("Abc"));

        // TEXTBEFORE / TEXTAFTER
        assert_eq!(ev(r#"TEXTBEFORE("a-b-c","-")"#), st("a"));
        assert_eq!(ev(r#"TEXTAFTER("a-b-c","-")"#), st("b-c"));
        assert_eq!(ev(r#"TEXTBEFORE("a-b-c","-",2)"#), st("a-b")); // 第 2 个分隔符之前的全部文本
        assert_eq!(ev(r#"TEXTAFTER("a-b-c","-",-1)"#), st("c"));
        assert_eq!(ev(r#"TEXTBEFORE("a-b-c","-",3)"#), Val::Err("#N/A".into()));
        assert_eq!(ev(r#"TEXTBEFORE("A-b","a",1,1)"#), st(""));
        assert_eq!(ev(r#"TEXTAFTER("abc","-")"#), Val::Err("#N/A".into()));
        assert_eq!(ev(r#"TEXTBEFORE("abc","")"#), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"TEXTBEFORE("a-b","-",0)"#), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"TEXTAFTER("abc","-",1,0,1)"#), st(""));

        // ROMAN：Excel 文档示例 499 五档 + 常规
        assert_eq!(ev("ROMAN(499)"), st("CDXCIX"));
        assert_eq!(ev("ROMAN(499,1)"), st("LDVLIV"));
        assert_eq!(ev("ROMAN(499,2)"), st("XDIX"));
        assert_eq!(ev("ROMAN(499,3)"), st("VDIV"));
        assert_eq!(ev("ROMAN(499,4)"), st("ID"));
        assert_eq!(ev("ROMAN(2024)"), st("MMXXIV"));
        assert_eq!(ev("ROMAN(0)"), st(""));
        assert_eq!(ev("ROMAN(4000)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ROMAN(-1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ROMAN(5,5)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"ROMAN("x")"#), Val::Err("#VALUE!".into()));

        // ARABIC
        assert_eq!(ev(r#"ARABIC("MCMXII")"#).as_num(), 1912.0);
        assert_eq!(ev(r#"ARABIC("CDXCIX")"#).as_num(), 499.0);
        assert_eq!(ev(r#"ARABIC("ID")"#).as_num(), 499.0);
        assert_eq!(ev(r#"ARABIC("")"#).as_num(), 0.0);
        assert_eq!(ev(r#"ARABIC("-X")"#).as_num(), -10.0);
        assert_eq!(ev(r#"ARABIC("ABC")"#), Val::Err("#VALUE!".into()));

        // SERIESSUM：标量系数 + 区域系数
        assert_eq!(ev("SERIESSUM(2,0,1,3)").as_num(), 3.0);
        let s2 = session(vec![
            (0, 1, json!(1), None),
            (1, 1, json!(2), None),
            (2, 1, json!(3), None),
        ]);
        let sh2 = &s2.workbook.sheets[0];
        let ev2 = |f: &str| eval_with(f, sh2, &mut HashSet::new()).unwrap();
        assert_eq!(ev2("SERIESSUM(2,0,1,B1:B3)").as_num(), 17.0); // 1·1+2·2+3·4
        assert_eq!(ev2("SERIESSUM(2,0,1)"), Val::Err("#VALUE!".into()));
    }

    /// v0.401 方向44：三角补齐（COT/COTH/SEC/SECH/CSC/CSCH/ACOT/ACOTH）与取整新版
    /// （CEILING.MATH/FLOOR.MATH）：对照 MS 文档示例与定义域/除零错误。
    #[test]
    fn eval_trig_and_math_phase4() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 倒数三角
        assert!(close(ev("COT(PI()/4)").as_num(), 1.0));
        assert_eq!(ev("COT(0)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("COTH(1)").as_num(), 1.313_035_285_499_331_2));
        assert_eq!(ev("COTH(0)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("SEC(0)").as_num(), 1.0));
        assert!(close(ev("SEC(1)").as_num(), 1.850_815_717_680_925_5));
        assert!(close(ev("SECH(0)").as_num(), 1.0));
        assert!(close(ev("SECH(1)").as_num(), 0.648_054_273_663_885_5));
        assert!(close(ev("CSC(1)").as_num(), 1.188_395_105_778_121_2));
        assert_eq!(ev("CSC(0)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("CSCH(1)").as_num(), 0.850_918_128_239_321_6));
        assert_eq!(ev("CSCH(0)"), Val::Err("#DIV/0!".into()));

        // 反三角：ACOT 值域 (0, π)；ACOTH 仅 |x|>1
        assert!(close(ev("ACOT(2)").as_num(), 0.463_647_609_000_806_1));
        assert!(close(ev("ACOT(0)").as_num(), std::f64::consts::FRAC_PI_2));
        assert!(close(ev("ACOT(-2)").as_num(), 2.677_945_044_588_987));
        assert!(close(ev("ACOTH(2)").as_num(), 0.549_306_144_334_054_9));
        assert!(close(ev("ACOTH(-2)").as_num(), -0.549_306_144_334_054_9));
        assert_eq!(ev("ACOTH(1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ACOTH(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ACOTH(0.5)"), Val::Err("#NUM!".into()));

        // CEILING.MATH：MS 文档示例 25 / 7 / -8 / -6，另测 mode 反向、significance 0 与负号忽略
        assert!(close(ev("CEILING.MATH(24.3,5)").as_num(), 25.0));
        assert!(close(ev("CEILING.MATH(6.7)").as_num(), 7.0));
        assert!(close(ev("CEILING.MATH(-8.1,2)").as_num(), -8.0));
        assert!(close(ev("CEILING.MATH(-5.5,2,-1)").as_num(), -6.0));
        assert!(close(ev("CEILING.MATH(-8.1,2,1)").as_num(), -10.0));
        assert!(close(ev("CEILING.MATH(6.7,-1)").as_num(), 7.0)); // significance 符号忽略
        assert_eq!(ev("CEILING.MATH(5,0)").as_num(), 0.0);
        assert!(close(ev("CEILING.MATH(0.3,0.1)").as_num(), 0.3)); // 小数误差修正

        // FLOOR.MATH：MS 文档示例 20 / 6 / -10 / -4
        assert!(close(ev("FLOOR.MATH(24.3,5)").as_num(), 20.0));
        assert!(close(ev("FLOOR.MATH(6.7)").as_num(), 6.0));
        assert!(close(ev("FLOOR.MATH(-8.1,2)").as_num(), -10.0));
        assert!(close(ev("FLOOR.MATH(-5.5,2,-1)").as_num(), -4.0));
        assert!(close(ev("FLOOR.MATH(10,2)").as_num(), 10.0));
        assert!(close(ev("FLOOR.MATH(0.3,0.1)").as_num(), 0.3));
        assert!(close(ev("FLOOR.MATH(-6.3,1,-1)").as_num(), -6.0));
        assert_eq!(ev("FLOOR.MATH(5,0)").as_num(), 0.0);

        // 非数值 / 缺参
        assert_eq!(ev("CEILING.MATH(\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FLOOR.MATH(\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CEILING.MATH()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FLOOR.MATH()"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_complex_functions_phase4() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        let st = |x: &str| Val::Str(x.into());

        // parse_complex：纯函数直接测（含缺省系数、i/j、负数实部、边界）
        assert_eq!(parse_complex("3+4i"), Some((3.0, 4.0)));
        assert_eq!(parse_complex("3-4i"), Some((3.0, -4.0)));
        assert_eq!(parse_complex("-3+4i"), Some((-3.0, 4.0)));
        assert_eq!(parse_complex("-3-4i"), Some((-3.0, -4.0)));
        assert_eq!(parse_complex("i"), Some((0.0, 1.0)));
        assert_eq!(parse_complex("-i"), Some((0.0, -1.0)));
        assert_eq!(parse_complex("j"), Some((0.0, 1.0)));
        assert_eq!(parse_complex("4i"), Some((0.0, 4.0)));
        assert_eq!(parse_complex("3"), Some((3.0, 0.0)));
        assert_eq!(parse_complex("3+i"), Some((3.0, 1.0)));
        assert_eq!(parse_complex("3-i"), Some((3.0, -1.0)));
        assert_eq!(parse_complex(""), None);
        assert_eq!(parse_complex("3+4"), None); // 无后缀
        assert_eq!(parse_complex("hello"), None);
        assert_eq!(parse_complex("i+4i"), None); // 实部非数字
        assert_eq!(parse_complex("3+4k"), None); // 非法后缀
        assert_eq!(parse_complex("1e2i"), Some((0.0, 100.0)));

        // format_complex：0/±1 系数省略规则
        for (re, im, suf, want) in [
            (0.0, 0.0, 'i', "0"),
            (0.0, 1.0, 'i', "i"),
            (0.0, -1.0, 'i', "-i"),
            (3.0, 1.0, 'i', "3+i"),
            (3.0, -1.0, 'i', "3-i"),
            (3.0, 4.0, 'i', "3+4i"),
            (3.0, -4.0, 'i', "3-4i"),
            (3.0, 0.0, 'i', "3"),
            (0.0, 4.0, 'i', "4i"),
            (0.0, -4.0, 'i', "-4i"),
            (3.0, 4.0, 'j', "3+4j"),
        ] {
            assert_eq!(format_complex(re, im, suf), want, "format {re},{im},{suf}");
        }

        // COMPLEX
        assert_eq!(ev("COMPLEX(3,4)"), st("3+4i"));
        assert_eq!(ev("COMPLEX(3,-4)"), st("3-4i"));
        assert_eq!(ev("COMPLEX(3,4,\"j\")"), st("3+4j"));
        assert_eq!(ev("COMPLEX(3,0)"), st("3"));
        assert_eq!(ev("COMPLEX(0,1)"), st("i"));
        assert_eq!(ev("COMPLEX(0,-1)"), st("-i"));
        assert_eq!(ev("COMPLEX(0,0)"), st("0"));
        assert_eq!(ev("COMPLEX(3,1)"), st("3+i"));
        assert_eq!(ev("COMPLEX(3)"), st("3"));
        assert_eq!(ev("COMPLEX(3,4,\"I\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("COMPLEX(3,4,\"k\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("COMPLEX()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("COMPLEX(\"3\",4)"), Val::Err("#VALUE!".into()));

        // 分量 / 极坐标 / 共轭
        assert_eq!(ev(r##"IMAGINARY("3+4i")"##), Val::Num(4.0));
        assert_eq!(ev(r##"IMREAL("3+4i")"##), Val::Num(3.0));
        assert_eq!(ev(r##"IMAGINARY("i")"##), Val::Num(1.0));
        assert_eq!(ev(r##"IMREAL("3")"##), Val::Num(3.0));
        assert_eq!(ev(r##"IMABS("3+4i")"##), Val::Num(5.0));
        assert_eq!(ev(r##"IMABS("i")"##), Val::Num(1.0));
        assert!(close(ev(r##"IMARGUMENT("3+4i")"##).as_num(), 0.927_295_218_001_612_2));
        assert!(close(ev(r##"IMARGUMENT("i")"##).as_num(), std::f64::consts::FRAC_PI_2));
        assert_eq!(ev(r##"IMARGUMENT("0")"##), Val::Err("#DIV/0!".into()));
        assert_eq!(ev(r##"IMARGUMENT("0+0i")"##), Val::Err("#DIV/0!".into()));
        assert_eq!(ev(r##"IMCONJUGATE("3+4i")"##), st("3-4i"));
        assert_eq!(ev(r##"IMCONJUGATE("3+4j")"##), st("3-4j"));
        assert_eq!(ev(r##"IMCONJUGATE("3-4i")"##), st("3+4i"));

        // 四则
        assert_eq!(ev(r##"IMSUM("3+4i","1-2i")"##), st("4+2i"));
        assert_eq!(ev(r##"IMSUM("3+4i",1)"##), st("4+4i"));
        assert_eq!(ev(r##"IMSUB("3+4i","1-2i")"##), st("2+6i"));
        assert_eq!(ev(r##"IMPRODUCT("3+4i","1-2i")"##), st("11-2i"));
        assert_eq!(ev(r##"IMPRODUCT("3+4i",2)"##), st("6+8i"));
        assert_eq!(ev(r##"IMDIV("3+4i","1-2i")"##), st("-1+2i"));
        assert_eq!(ev(r##"IMDIV("3+4i","3+4i")"##), st("1"));

        // 错误口径
        assert_eq!(ev(r##"IMAGINARY("abc")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMREAL("")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMDIV("3+4i","0")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMSUM("bad")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev("IMSUM()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r##"IMSUB("3+4i")"##), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r##"IMDIV("3+4i")"##), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_complex_functions_phase5() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-12;
        // 复数结果按 (re,im) 近似比较，避免 15 位归一后的末位差异
        let cz = |f: &str| -> (f64, f64) {
            match ev(f) {
                Val::Str(s) => parse_complex(&s).unwrap_or((f64::NAN, f64::NAN)),
                _ => (f64::NAN, f64::NAN),
            }
        };

        // IMSQRT：MS 文档示例逐字对照 + 纯实数/纯虚数
        assert_eq!(ev(r##"IMSQRT("1+i")"##), Val::Str("1.09868411346781+0.455089860562227i".into()));
        assert_eq!(ev(r##"IMSQRT("4")"##), Val::Str("2".into()));
        assert_eq!(ev(r##"IMSQRT("-4")"##), Val::Str("2i".into()));
        {
            let (x, y) = cz(r##"IMSQRT("3+4i")"##);
            assert!(close(x, 2.0) && close(y, 1.0), "sqrt(3+4i)={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMSQRT("1-i")"##);
            assert!(close(x, 1.09868411346781) && close(y, -0.455089860562227), "sqrt(1-i)={x}+{y}i");
        }

        // IMLN / IMLOG10 / IMLOG2：ln(3+4i)=ln5 + i·atan2(4,3)
        assert_eq!(ev(r##"IMLN("3+4i")"##), Val::Str("1.6094379124341+0.927295218001612i".into()));
        assert_eq!(ev(r##"IMLN("1")"##), Val::Str("0".into()));
        assert_eq!(ev(r##"IMLN("0")"##), Val::Err("#NUM!".into()));
        {
            let (x, y) = cz(r##"IMLOG10("3+4i")"##);
            let ln5 = 5f64.ln();
            let th = (4.0f64).atan2(3.0);
            assert!(close(x, ln5 / std::f64::consts::LN_10) && close(y, th / std::f64::consts::LN_10), "log10={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMLOG2("3+4i")"##);
            let ln5 = 5f64.ln();
            let th = (4.0f64).atan2(3.0);
            assert!(close(x, ln5 / std::f64::consts::LN_2) && close(y, th / std::f64::consts::LN_2), "log2={x}+{y}i");
        }
        assert_eq!(ev(r##"IMLOG10("0")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMLOG2("0")"##), Val::Err("#NUM!".into()));

        // IMEXP：exp(a+bi)=e^a(cos b + i sin b)
        assert_eq!(ev(r##"IMEXP("0")"##), Val::Str("1".into()));
        {
            let (x, y) = cz(r##"IMEXP("1")"##);
            assert!(close(x, std::f64::consts::E) && close(y, 0.0), "exp(1)={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMEXP("0+3.141592653589793i")"##);
            assert!(close(x, -1.0) && close(y.abs(), 0.0), "exp(iπ)={x}+{y}i");
        }
        assert_eq!(ev(r##"IMEXP("1000")"##), Val::Err("#NUM!".into())); // 溢出

        // IMPOWER：r^n(cos nθ + i sin nθ)，指数可整数/分数/负数
        {
            let (x, y) = cz(r##"IMPOWER("3+4i",2)"##);
            assert!(close(x, -7.0) && close(y, 24.0), "(3+4i)^2={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMPOWER("1+i",0.5)"##);
            // (1+i)^0.5 = 2^(1/4)(cos π/8 + i sin π/8)
            let mag = 2f64.powf(0.25);
            assert!(close(x, mag * (std::f64::consts::PI / 8.0).cos()) && close(y, mag * (std::f64::consts::PI / 8.0).sin()), "(1+i)^0.5={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMPOWER("3+4i",-1)"##);
            assert!(close(x, 0.12) && close(y, -0.16), "(3+4i)^-1={x}+{y}i");
        }
        assert_eq!(ev(r##"IMPOWER("3+4i","x")"##), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r##"IMPOWER("3+4i")"##), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r##"IMPOWER("0",-1)"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMPOWER("bad",2)"##), Val::Err("#NUM!".into()));

        // 复数三角/双曲（双角公式）
        assert_eq!(ev(r##"IMSIN("0")"##), Val::Str("0".into()));
        assert_eq!(ev(r##"IMCOS("0")"##), Val::Str("1".into()));
        assert_eq!(ev(r##"IMSINH("0")"##), Val::Str("0".into()));
        assert_eq!(ev(r##"IMCOSH("0")"##), Val::Str("1".into()));
        {
            // sin(1+i) = sin1·cosh1 + i cos1·sinh1
            let (x, y) = cz(r##"IMSIN("1+i")"##);
            assert!(close(x, 1f64.sin() * 1f64.cosh()) && close(y, 1f64.cos() * 1f64.sinh()), "sin(1+i)={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMCOS("1+i")"##);
            assert!(close(x, 1f64.cos() * 1f64.cosh()) && close(y, -1f64.sin() * 1f64.sinh()), "cos(1+i)={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMSINH("1+i")"##);
            assert!(close(x, 1f64.sinh() * 1f64.cos()) && close(y, 1f64.cosh() * 1f64.sin()), "sinh(1+i)={x}+{y}i");
        }
        {
            let (x, y) = cz(r##"IMCOSH("1+i")"##);
            assert!(close(x, 1f64.cosh() * 1f64.cos()) && close(y, 1f64.sinh() * 1f64.sin()), "cosh(1+i)={x}+{y}i");
        }
        assert_eq!(ev(r##"IMSIN("bad")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMCOS("bad")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMSQRT("bad")"##), Val::Err("#NUM!".into()));

        // j 后缀贯穿
        assert_eq!(ev(r##"IMLN("3+4j")"##), Val::Str("1.6094379124341+0.927295218001612j".into()));
    }

    #[test]
    fn eval_complex_wrap_and_rounding_phase6() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.into());

        // 复数倒数/正切 6 枚——参考值由 Python cmath 独立算出（tan=sin/cos、cot=cos/sin、sec=1/cos 等）
        // 结果按 (re,im) 近似比较，避免 15 位归一后 Rust/Python 末位表示差异
        let close = |a: f64, b: f64| (a - b).abs() < 1e-12;
        let cz = |f: &str| -> (f64, f64) {
            match ev(f) {
                Val::Str(t) => parse_complex(&t).unwrap_or((f64::NAN, f64::NAN)),
                _ => (f64::NAN, f64::NAN),
            }
        };
        // IMTAN("4+3i") 逐字对齐 MS 文档示例
        assert_eq!(ev(r##"IMTAN("4+3i")"##), st("0.00490825806749606+1.00070953606723i"));
        for (f, wr, wi) in [
            (r##"IMTAN("3+4i")"##, -0.000187346204629478, 0.999355987381473),
            (r##"IMCOT("3+4i")"##, -0.000187587737983659, -1.000644392471559),
            (r##"IMCOT("4+3i")"##, 0.00490118239430447, -0.999266927805902),
            (r##"IMSEC("3+4i")"##, -0.0362534969158689, 0.00516434460775318),
            (r##"IMCSC("3+4i")"##, 0.0051744731840194, 0.036275889628626),
            (r##"IMSECH("3+4i")"##, -0.065294027857947, 0.0752249603027732),
            (r##"IMCSCH("3+4i")"##, -0.0648774713706355, 0.0754898329158637),
        ] {
            let (x, y) = cz(f);
            assert!(close(x, wr) && close(y, wi), "{f} => {x}+{y}i");
        }
        // j 后缀沿用
        assert_eq!(ev(r##"IMTAN("4+3j")"##).text().ends_with('j'), true);
        // 纯实数输入退化为实函数
        { let (x, y) = cz(r##"IMTAN("1")"##); assert!(close(x, 1.5574077246549) && y == 0.0, "IMTAN(1)"); }
        { let (x, y) = cz(r##"IMCOT("1")"##); assert!(close(x, 0.642092615934331) && y == 0.0, "IMCOT(1)"); }
        // 错误口径：逻辑值 #VALUE!、非法文本 #NUM!、IMCOT(0) 分母 0 #NUM!
        assert_eq!(ev("IMTAN(TRUE)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r##"IMSEC("abc")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMCOT("0")"##), Val::Err("#NUM!".into()));
        assert_eq!(ev(r##"IMCSCH("0")"##), Val::Err("#NUM!".into()));

        // 取整新版三兄弟：significance 符号忽略、0 回 0、CEILING 数学上限 / FLOOR 数学下限
        assert_eq!(ev("ISO.CEILING(4.3)"), Val::Num(5.0));
        assert_eq!(ev("ISO.CEILING(-4.3)"), Val::Num(-4.0));
        assert_eq!(ev("ISO.CEILING(4.3,2)"), Val::Num(6.0));
        assert_eq!(ev("ISO.CEILING(4.3,-2)"), Val::Num(6.0));
        assert_eq!(ev("ISO.CEILING(-4.3,2)"), Val::Num(-4.0));
        assert_eq!(ev("CEILING.PRECISE(-4.3,-2)"), Val::Num(-4.0));
        assert_eq!(ev("CEILING.PRECISE(0,5)"), Val::Num(0.0));
        assert_eq!(ev("CEILING.PRECISE(5,0)"), Val::Num(0.0));
        assert_eq!(ev("FLOOR.PRECISE(-3.2,-1)"), Val::Num(-4.0));
        assert_eq!(ev("FLOOR.PRECISE(3.2,1)"), Val::Num(3.0));
        assert_eq!(ev("FLOOR.PRECISE(-3.2,1)"), Val::Num(-4.0));
        assert_eq!(ev("FLOOR.PRECISE(3.2,-1)"), Val::Num(3.0));
        assert_eq!(ev("FLOOR.PRECISE(3.2)"), Val::Num(3.0));
        assert_eq!(ev("FLOOR.PRECISE(0.3,0.1)"), Val::Num(0.3)); // snap 修正
        assert_eq!(ev("FLOOR.PRECISE(\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ISO.CEILING()"), Val::Err("#VALUE!".into()));

        // GAMMA：正数整数/半整数、负数非整数走反射公式、0 与负整数 #NUM!
        assert_eq!(ev("GAMMA(5)"), Val::Num(24.0));
        assert_eq!(ev("GAMMA(1)"), Val::Num(1.0));
        assert!((ev("GAMMA(0.5)").as_num() - 1.77245385090552).abs() < 1e-12);
        assert!((ev("GAMMA(-0.5)").as_num() + 3.54490770181103).abs() < 1e-12);
        assert!((ev("GAMMA(-1.5)").as_num() - 2.36327180120735).abs() < 1e-12);
        assert_eq!(ev("GAMMA(0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("GAMMA(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("GAMMA(\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("GAMMA()"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_engineering_functions_phase3() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 贝塞尔四枚：与独立级数/积分参考值核对；阶数截断，负阶 #NUM!
        assert!(close(ev("BESSELI(1.5,1)").as_num(), 0.9816664285779076));
        assert!(close(ev("BESSELI(-1.5,1)").as_num(), -0.9816664285779076));
        assert!(close(ev("BESSELI(2,0)").as_num(), 2.2795853023360673));
        assert!(close(ev("BESSELJ(1.9,2)").as_num(), 0.3299257276923872));
        assert!(close(ev("BESSELJ(0,0)").as_num(), 1.0));
        assert!(close(ev("BESSELK(1.5,1)").as_num(), 0.2773878004568439));
        assert!(close(ev("BESSELK(1,2)").as_num(), 1.6248388986351772)); // K₂(1)
        assert!(close(ev("BESSELY(2.5,1)").as_num(), 0.1459181379667859));
        assert!(close(ev("BESSELY(1,1)").as_num(), -0.7812128213002888));
        assert!(close(ev("BESSELY(2.5,2.9)").as_num(), ev("BESSELY(2.5,2)").as_num()));
        assert_eq!(ev("BESSELJ(1,-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BESSELK(0,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BESSELY(-1,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BESSELI(\"x\",1)"), Val::Err("#VALUE!".into()));

        // ERF.PRECISE / ERFC.PRECISE：单参，负 x 保号；与 ERF/ERFC 同口径
        assert!(close(ev("ERF.PRECISE(0.745)").as_num(), ev("ERF(0.745)").as_num()));
        assert!(close(ev("ERFC.PRECISE(0.745)").as_num(), ev("ERFC(0.745)").as_num()));
        assert!(ev("ERF.PRECISE(-0.5)").as_num() < 0.0);
        assert!(ev("ERFC.PRECISE(-0.5)").as_num() > 1.0);
        assert_eq!(ev("ERF.PRECISE(\"x\")"), Val::Err("#VALUE!".into()));

        // GAUSS / PHI：正态 CDF 中心化与密度
        assert!(close(ev("GAUSS(2)").as_num(), 0.4772498680518208));
        assert!(close(ev("GAUSS(0)").as_num(), 0.0));
        assert!(close(ev("PHI(2)").as_num(), 0.05399096651318806));
        assert!(close(ev("PHI(0)").as_num(), 0.3989422804014327));
        assert_eq!(ev("PHI()"), Val::Err("#VALUE!".into()));

        // WEIBULL / WEIBULL.DIST：分布函数与密度，同名双拼一致
        assert!(close(ev("WEIBULL(2.5,1.5,2.5,TRUE)").as_num(), 0.6321205588285577));
        assert!(close(ev("WEIBULL(2.5,1.5,2.5,FALSE)").as_num(), 0.2207276647028654));
        assert_eq!(ev("WEIBULL.DIST(2.5,1.5,2.5,1)"), ev("WEIBULL(2.5,1.5,2.5,TRUE)"));
        assert_eq!(ev("WEIBULL(-1,1.5,2.5,TRUE)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("WEIBULL(1,0,2.5,TRUE)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("WEIBULL(1,1.5,-2.5,TRUE)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("WEIBULL(1,1.5,2.5)"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_date_finance_lognormal_phase4() {
        let d = |y, m, day| ymd_to_serial(y, m, day, false).unwrap();
        let s = session(vec![
            (0, 0, json!(d(2026, 1, 5)), None),  // A1 周一
            (0, 1, json!(d(2026, 1, 6)), None),  // B1 周二
            (0, 2, json!(d(2026, 1, 9)), None),  // C1 周五
            (2, 0, json!(-120000.0), None),      // A3:F3 MIRR 现金流
            (2, 1, json!(39000.0), None),
            (2, 2, json!(30000.0), None),
            (2, 3, json!(21000.0), None),
            (2, 4, json!(37000.0), None),
            (2, 5, json!(46000.0), None),
            (3, 0, json!(d(2008, 1, 1)), None),  // A4:D4 XNPV/XIRR 日期
            (3, 1, json!(d(2008, 3, 1)), None),
            (3, 2, json!(d(2008, 10, 30)), None),
            (3, 3, json!(d(2009, 2, 15)), None),
            (4, 0, json!(-10000.0), None),       // A5:D5 XNPV/XIRR 现金流
            (4, 1, json!(2750.0), None),
            (4, 2, json!(4250.0), None),
            (4, 3, json!(3250.0), None),
            (5, 0, json!(d(2026, 1, 7)), None),  // A6 假日（周三）
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-8;

        // DATEVALUE / TIMEVALUE：只认文本，日期取整数、时间取当日小数
        assert_eq!(ev(r#"DATEVALUE("2026-01-05")"#), ev("A1"));
        assert_eq!(ev(r#"DATEVALUE("1/5/2026")"#), ev("A1"));
        assert_eq!(ev(r#"TIMEVALUE("13:30:00")"#), Val::Num(0.5625));
        assert_eq!(ev(r#"TIMEVALUE("3:30 PM")"#), Val::Num(0.6458333333333334));
        assert_eq!(ev("DATEVALUE(1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev(r#"TIMEVALUE("2026-01-05")"#), Val::Err("#VALUE!".into()));

        // DAYS360：美国口径月末顺延，欧洲口径只夹 31 日
        assert_eq!(ev("DAYS360(DATE(2026,1,1),DATE(2026,2,28))").as_num(), 60.0);
        assert_eq!(ev("DAYS360(DATE(2026,1,1),DATE(2026,2,28),TRUE)").as_num(), 57.0);
        assert_eq!(ev("DAYS360(DATE(2026,1,31),DATE(2026,2,28))").as_num(), 30.0);

        // INTL 工作日：数字码、单日码与 7 位串三套口径；含假日
        assert_eq!(ev("NETWORKDAYS.INTL(A1,C1)").as_num(), 5.0);
        assert_eq!(ev("NETWORKDAYS.INTL(A1,C1,12)").as_num(), 4.0); // 周一休
        assert_eq!(ev(r#"NETWORKDAYS.INTL(A1,C1,"0000011")"#).as_num(), 5.0);
        assert_eq!(ev("NETWORKDAYS.INTL(A1,C1,1,A6:A6)").as_num(), 4.0);
        assert_eq!(ev("WORKDAY.INTL(C1,1)"), ev("DATE(2026,1,12)"));
        assert_eq!(ev("WORKDAY.INTL(C1,1,12)"), ev("DATE(2026,1,10)")); // 周六
        assert_eq!(ev("WORKDAY.INTL(A1,0)"), ev("A1"));
        assert_eq!(ev("NETWORKDAYS.INTL(A1,C1,99)"), Val::Err("#NUM!".into()));
        assert_eq!(ev(r#"WORKDAY.INTL(A1,1,"01")"#), Val::Err("#NUM!".into()));

        // MIRR / XNPV / XIRR：非等间隔现金流
        assert!(close(ev("MIRR(A3:F3,0.1,0.12)").as_num(), 0.1260941303659051));
        assert!(close(ev("XNPV(0.09,A5:D5,A4:D4)").as_num(), -382.66007140899865));
        assert!(close(ev("XIRR(A5:D5,A4:D4)").as_num(), 0.0337913776450417));
        assert_eq!(ev("XNPV(-1,A5:D5,A4:D4)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("MIRR(A3:F3,0.1)"), Val::Err("#VALUE!".into()));

        // LOGINV / LOGNORMDIST：中位数 exp(mean)=1，累计与密度互补口径
        assert_eq!(ev("LOGINV(0.5,0,1)"), Val::Num(1.0));
        assert!(close(ev("LOGINV(0.5,0,0.8)").as_num(), 1.0));
        assert!(close(ev("LOGNORMDIST(1,0,0.8)").as_num(), 0.5));
        assert!(close(ev("LOGNORMDIST(1,0,0.8,FALSE)").as_num(), 1.0 / (0.8 * (2.0 * std::f64::consts::PI).sqrt())));
        assert_eq!(ev("LOGINV(0,0,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("LOGNORMDIST(-1,0,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("LOGNORMDIST(1,0,0)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_address_and_info_phase2() {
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
                    (1, 0, json!(20), Some("=A1*2".into())),
                    (2, 0, json!(30), None),
                ]),
                mk("Sheet2", vec![(0, 0, json!(11), Some("=Sheet1!A1+1".into()))]),
            ],
            ..Default::default()
        };
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        let ev2 = |f: &str| eval_in_book(f, &book, "Sheet2", &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.to_string());

        // ADDRESS：A1 四档 / R1C1 四档 / 表名前缀含引号转义 / 越界与非法 abs
        assert_eq!(ev("ADDRESS(2,3)"), st("$C$2"));
        assert_eq!(ev("ADDRESS(2,3,2)"), st("C$2"));
        assert_eq!(ev("ADDRESS(2,3,3)"), st("$C2"));
        assert_eq!(ev("ADDRESS(2,3,4)"), st("C2"));
        assert_eq!(ev("ADDRESS(2,3,1,FALSE)"), st("R2C3"));
        assert_eq!(ev("ADDRESS(2,3,4,FALSE)"), st("R[2]C[3]"));
        assert_eq!(ev("ADDRESS(2,3,1,TRUE,\"Sheet1\")"), st("Sheet1!$C$2"));
        assert_eq!(ev("ADDRESS(2,3,1,TRUE,\"Sheet 1\")"), st("'Sheet 1'!$C$2"));
        assert_eq!(ev("ADDRESS(0,1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ADDRESS(1,16385)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ADDRESS(1,1,5)"), Val::Err("#VALUE!".into()));

        // TYPE：数值 / 文本 / 逻辑 / 错误 / 数组（多格区域）
        assert_eq!(ev("TYPE(1)").as_num(), 1.0);
        assert_eq!(ev("TYPE(\"a\")").as_num(), 2.0);
        assert_eq!(ev("TYPE(TRUE)").as_num(), 4.0);
        assert_eq!(ev("TYPE(#DIV/0!)").as_num(), 16.0);
        assert_eq!(ev("TYPE(A1:A2)").as_num(), 64.0);
        assert_eq!(ev("TYPE(A1)").as_num(), 1.0);

        // ERROR.TYPE：错误值与错误串；非错误 #N/A
        assert_eq!(ev("ERROR.TYPE(#DIV/0!)").as_num(), 2.0);
        assert_eq!(ev("ERROR.TYPE(#N/A)").as_num(), 7.0);
        assert_eq!(ev("ERROR.TYPE(\"#REF!\")").as_num(), 4.0);
        assert_eq!(ev("ERROR.TYPE(1)"), Val::Err("#N/A".into()));

        // ISREF / ISNA / ISERR
        assert_eq!(ev("ISREF(A1)"), Val::Bool(true));
        assert_eq!(ev("ISREF(1)"), Val::Bool(false));
        assert_eq!(ev("ISREF(A1:A2)"), Val::Bool(true));
        assert_eq!(ev("ISREF(\"A1\")"), Val::Bool(false));
        assert_eq!(ev("ISNA(#N/A)"), Val::Bool(true));
        assert_eq!(ev("ISNA(#DIV/0!)"), Val::Bool(false));
        assert_eq!(ev("ISNA(NA())"), Val::Bool(true));
        assert_eq!(ev("ISERR(#DIV/0!)"), Val::Bool(true));
        assert_eq!(ev("ISERR(#N/A)"), Val::Bool(false));
        assert_eq!(ev("ISERR(1)"), Val::Bool(false));

        // ISFORMULA / FORMULATEXT：本表 / 无公式 / 非引用 / 跨表
        assert_eq!(ev("ISFORMULA(A2)"), Val::Bool(true));
        assert_eq!(ev("ISFORMULA(A1)"), Val::Bool(false));
        assert_eq!(ev("ISFORMULA(1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ISFORMULA(Sheet2!A1)"), Val::Bool(true));
        assert_eq!(ev("FORMULATEXT(A2)"), st("=A1*2"));
        assert_eq!(ev("FORMULATEXT(A1)"), Val::Err("#N/A".into()));
        assert_eq!(ev("FORMULATEXT(1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FORMULATEXT(Sheet2!A1)"), st("=Sheet1!A1+1"));

        // SHEET / SHEETS：当前表 / 跨表引用 / 表名（大小写不敏感）/ 表数
        assert_eq!(ev("SHEET()").as_num(), 1.0);
        assert_eq!(ev2("SHEET()").as_num(), 2.0);
        assert_eq!(ev("SHEET(Sheet2!A1)").as_num(), 2.0);
        assert_eq!(ev("SHEET(\"Sheet2\")").as_num(), 2.0);
        assert_eq!(ev("SHEET(\"sheet1\")").as_num(), 1.0);
        assert_eq!(ev("SHEET(\"Nope\")"), Val::Err("#N/A".into()));
        assert_eq!(ev2("SHEET(A1)").as_num(), 2.0);
        assert_eq!(ev("SHEETS()").as_num(), 2.0);
        assert_eq!(ev("SHEETS(A1)").as_num(), 1.0);
        assert_eq!(ev("SHEETS(\"Sheet1\")"), Val::Err("#VALUE!".into()));
    }

    #[test]
    fn eval_text_functions_phase3() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let st = |x: &str| Val::Str(x.to_string());

        // CHAR / CODE / CLEAN
        assert_eq!(ev("CHAR(65)"), st("A"));
        assert_eq!(ev("CHAR(10)"), st("\n"));
        assert_eq!(ev("CHAR(0)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CHAR(256)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CODE(\"A\")").as_num(), 65.0);
        assert_eq!(ev("CODE(\"\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CLEAN(\"a\u{7}b\")"), st("ab"));

        // UNICHAR / UNICODE（含代理区拒绝与中文码点）
        assert_eq!(ev("UNICHAR(9731)"), st("☃"));
        assert_eq!(ev("UNICHAR(0)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("UNICHAR(55296)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("UNICODE(\"中\")").as_num(), 20013.0);

        // FIXED：默认两位 + 千分位 / 指定小数 / 负小数舍到左侧 / 关千分位 / 负数 / 舍零去负号
        assert_eq!(ev("FIXED(1234.567)"), st("1,234.57"));
        assert_eq!(ev("FIXED(1234.567,1)"), st("1,234.6"));
        assert_eq!(ev("FIXED(1234.567,-1)"), st("1,230"));
        assert_eq!(ev("FIXED(1234.567,2,TRUE)"), st("1234.57"));
        assert_eq!(ev("FIXED(-1234.567,2)"), st("-1,234.57"));
        assert_eq!(ev("FIXED(0.5,0)"), st("1"));
        assert_eq!(ev("FIXED(-0.4,0)"), st("0"));

        // DOLLAR：千分位 + $ + 负数括号
        assert_eq!(ev("DOLLAR(1234.567)"), st("$1,234.57"));
        assert_eq!(ev("DOLLAR(1234.567,-2)"), st("$1,200"));
        assert_eq!(ev("DOLLAR(-1234.567,2)"), st("($1,234.57)"));
        assert_eq!(ev("DOLLAR(0)"), st("$0.00"));

        // NUMBERVALUE：本地分隔符 / 百分号 / 默认分隔符 / 非法与分隔符相同
        assert_eq!(ev("NUMBERVALUE(\"2.500,27\",\",\",\".\")").as_num(), 2500.27);
        assert_eq!(ev("NUMBERVALUE(\"3.5%\")").as_num(), 0.035);
        assert_eq!(ev("NUMBERVALUE(\"1,000\")").as_num(), 1000.0);
        assert_eq!(ev("NUMBERVALUE(\"abc\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("NUMBERVALUE(\"1\",\",\",\",\")"), Val::Err("#VALUE!".into()));

        // VALUETOTEXT / ARRAYTOTEXT：简洁与严格（文本加引号）、布尔大写、错误串、非法 format
        assert_eq!(ev("VALUETOTEXT(\"hi\")"), st("hi"));
        assert_eq!(ev("VALUETOTEXT(\"hi\",1)"), st("\"hi\""));
        assert_eq!(ev("VALUETOTEXT(TRUE,0)"), st("TRUE"));
        assert_eq!(ev("VALUETOTEXT(#DIV/0!)"), st("#DIV/0!"));
        assert_eq!(ev("VALUETOTEXT(1,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("ARRAYTOTEXT(\"x\",0)"), st("x"));
        assert_eq!(ev("ARRAYTOTEXT(\"x\",1)"), st("\"x\""));
        assert_eq!(ev("ARRAYTOTEXT(A1:B1)"), st("0, 0"));
    }

    #[test]
    fn eval_math_functions_phase3() {
        // A1:C1 = 3,4,5；A2:C2 = 2,3,4（平方和族配对）
        let s = session(vec![
            (0, 0, json!(3), None),
            (0, 1, json!(4), None),
            (0, 2, json!(5), None),
            (1, 0, json!(2), None),
            (1, 1, json!(3), None),
            (1, 2, json!(4), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let near = |f: &str, want: f64| (ev(f).as_num() - want).abs() < 1e-9;

        // 双曲：数值对齐标准库、恒等式、反双曲域与溢出
        assert!(near("SINH(1)", 1.1752011936438014));
        assert!(near("COSH(1)", 1.5430806348152437));
        assert!(near("TANH(1)", 0.7615941559557649));
        assert!(near("POWER(COSH(1),2)-POWER(SINH(1),2)", 1.0));
        assert!(near("ASINH(1)", 0.8813735870195430));
        assert!(near("ASINH(-1)", -0.8813735870195430));
        assert!(near("ACOSH(2)", 1.3169578969248166));
        assert!(near("ATANH(0.5)", 0.5493061443340549));
        assert_eq!(ev("ACOSH(0.5)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ATANH(1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ATANH(-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("SINH(1000)"), Val::Err("#NUM!".into()));

        // 平方和族：SUMX2MY2=21 / SUMX2PY2=79 / SUMXMY2=3；长度不等与缺参 #VALUE!
        assert_eq!(ev("SUMX2MY2(A1:C1,A2:C2)").as_num(), 21.0);
        assert_eq!(ev("SUMX2PY2(A1:C1,A2:C2)").as_num(), 79.0);
        assert_eq!(ev("SUMXMY2(A1:C1,A2:C2)").as_num(), 3.0);
        assert_eq!(ev("SUMX2MY2(A1:A2,A2:C2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("SUMX2MY2(A1:C1)"), Val::Err("#VALUE!".into()));

        // MULTINOMIAL：9!/(2!3!4!)=1260、单参数=1、小数截断、负数 #NUM!、无参 #VALUE!
        assert_eq!(ev("MULTINOMIAL(2,3,4)").as_num(), 1260.0);
        assert_eq!(ev("MULTINOMIAL(3)").as_num(), 1.0);
        assert_eq!(ev("MULTINOMIAL(2.9,0.9)").as_num(), 1.0);
        assert_eq!(ev("MULTINOMIAL(-1,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("MULTINOMIAL()"), Val::Err("#VALUE!".into()));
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
    fn range_format_merges_and_clears() {
        let mut s = session(vec![(0, 0, json!(1), None), (1, 0, json!(2), None)]);
        // A2 先带一枚底色：后面的 patch 不能把它洗掉
        s.workbook.sheets[0].cells[1].s = Some(crate::xlsx::CellStyle {
            bg: Some("#eeeeee".into()),
            ..Default::default()
        });
        let r = execute(
            &mut s,
            "range.format",
            &json!({
                "sheet":"Sheet1","range":"A1:B2",
                "bold":true,"fontSize":14,"fontColor":"#FF0000","numberFormat":"0.00",
                "horizontalAlign":"center","wrapText":true,"border":"thin"
            }),
        )
        .unwrap();
        assert_eq!(r["cells"], 4);
        assert_eq!(r["covered"], "A1:B2");
        assert_eq!(r["fields"].as_array().unwrap().len(), 7);
        // 空 B1/B2 也长出「只带样式」的格
        let sh = &s.workbook.sheets[0];
        assert_eq!(sh.cells.len(), 4);
        for cell in &sh.cells {
            let st = cell.s.as_ref().expect("每格都该有样式");
            assert!(st.bl && st.wb);
            assert_eq!(st.fs, Some(14.0));
            assert_eq!(st.cl.as_deref(), Some("#ff0000"));
            assert_eq!(st.ho.as_deref(), Some("center"));
            assert_eq!(st.nf.as_deref(), Some("0.00"));
            let bd = st.bd.as_ref().expect("四边都该有线型");
            assert!(bd.t.as_ref().unwrap().s.as_deref() == Some("thin"));
            assert!(bd.l.as_ref().unwrap().s.as_deref() == Some("thin"));
        }
        // A2 原有底色仍在
        let a2 = sh.cells.iter().find(|x| x.r == 1 && x.c == 0).unwrap();
        assert_eq!(a2.s.as_ref().unwrap().bg.as_deref(), Some("#eeeeee"));
        // 显式 null 只清 bold，其余字段留着
        execute(&mut s, "range.format", &json!({"sheet":"Sheet1","range":"A1","bold":null})).unwrap();
        let a1 = s.workbook.sheets[0].cells.iter().find(|x| x.r == 0 && x.c == 0).unwrap();
        let st = a1.s.as_ref().unwrap();
        assert!(!st.bl);
        assert_eq!(st.fs, Some(14.0));
        // 空 patch 不能悄悄成功
        assert!(execute(&mut s, "range.format", &json!({"sheet":"Sheet1","range":"A1"})).is_err());
        assert!(execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","horizontalAlign":"middle"})
        )
        .is_err());
        assert!(execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","fontColor":"red"})
        )
        .is_err());
        assert!(execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","fontSize":0})
        )
        .is_err());
        assert!(execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","border":"wavy"})
        )
        .is_err());
        // 大区域要挡住，不能按格铺开
        assert!(execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1:A200000","bold":true})
        )
        .is_err());
    }

    #[test]
    fn range_read_styles_matrix() {
        let mut s = session(vec![(0, 0, json!(3), None)]);
        execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","italic":true,"fillColor":"#abc"}),
        )
        .unwrap();
        let r = execute(
            &mut s,
            "range.read",
            &json!({"sheet":"Sheet1","range":"A1:A2","styles":true}),
        )
        .unwrap();
        assert_eq!(r["styles"][0][0]["it"], json!(true));
        assert_eq!(r["styles"][0][0]["bg"], json!("#aabbcc"));
        assert_eq!(r["styles"][1][0], Value::Null);
        // 不传 styles 时输出形状不变
        let plain = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":"A1"})).unwrap();
        assert!(plain.get("styles").is_none());
    }

    #[test]
    fn range_clear_and_replace() {
        let mut s = session(vec![
            (0, 0, json!("Apple"), None),
            (0, 1, json!("apple pie"), None),
            (1, 0, json!("APPLE"), None),
            (1, 1, json!(0), Some("=A1".into())),
        ]);
        execute(
            &mut s,
            "range.format",
            &json!({"sheet":"Sheet1","range":"A1","fillColor":"#abc","bold":true}),
        )
        .unwrap();
        // 批注/链接各一枚，验证 comments/hyperlinks 两档只清自己那一味
        s.workbook.sheets[0].notes.push(crate::xlsx::CellNotePayload {
            r: 0,
            c: 0,
            text: "n".into(),
            ..Default::default()
        });
        s.workbook.sheets[0].links.push(crate::xlsx::CellLinkPayload {
            r: 0,
            c: 0,
            url: Some("https://example.com".into()),
            ..Default::default()
        });
        let cnote = execute(
            &mut s,
            "range.clear",
            &json!({"sheet":"Sheet1","range":"A1:B2","what":"comments"}),
        )
        .unwrap();
        assert_eq!(cnote["notesRemoved"], 1);
        assert_eq!(cnote["linksRemoved"], 0);
        let clink = execute(
            &mut s,
            "range.clear",
            &json!({"sheet":"Sheet1","range":"A1:B2","what":"hyperlinks"}),
        )
        .unwrap();
        assert_eq!(clink["linksRemoved"], 1);
        // 清内容：字与公式走，样式留
        let c1 = execute(
            &mut s,
            "range.clear",
            &json!({"sheet":"Sheet1","range":"A1:B2","what":"contents"}),
        )
        .unwrap();
        assert_eq!(c1["cells"], 4);
        let a1 = s.workbook.sheets[0].cells.iter().find(|x| x.r == 0 && x.c == 0).unwrap();
        assert!(a1.v.is_none() && a1.f.is_none());
        assert_eq!(a1.s.as_ref().unwrap().bg.as_deref(), Some("#aabbcc"));
        // 清格式：样式走，内容不动（先写回一枚值）
        execute(&mut s, "cell.set", &json!({"sheet":"Sheet1","cell":"A1","value":"keep"})).unwrap();
        let c2 = execute(
            &mut s,
            "range.clear",
            &json!({"sheet":"Sheet1","range":"A1","what":"formats"}),
        )
        .unwrap();
        assert_eq!(c2["cells"], 1);
        let a1b = s.workbook.sheets[0].cells.iter().find(|x| x.r == 0 && x.c == 0).unwrap();
        assert_eq!(a1b.v, Some(json!("keep")));
        assert!(a1b.s.is_none());
        // 非法 what
        assert!(execute(&mut s, "range.clear", &json!({"sheet":"Sheet1","range":"A1","what":"colors"})).is_err());
        // 替换：默认大小写不敏感、不碰公式
        execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"A1:B2","values":[["Apple","apple pie"],["APPLE","=A1"]]}),
        )
        .unwrap();
        let rep = execute(
            &mut s,
            "range.replace",
            &json!({"sheet":"Sheet1","range":"A1:B2","find":"apple","replace":"Pear"}),
        )
        .unwrap();
        assert_eq!(rep["replacements"], 3);
        assert_eq!(rep["cells"], 3);
        let vals = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":"A1:B2"})).unwrap();
        assert_eq!(vals["values"][0][0], json!("Pear"));
        assert_eq!(vals["values"][0][1], json!("Pear pie"));
        assert_eq!(vals["values"][1][0], json!("Pear"));
        let b2 = s.workbook.sheets[0].cells.iter().find(|x| x.r == 1 && x.c == 1).unwrap();
        assert_eq!(b2.f.as_deref(), Some("=A1"));
        // wholeCell 只认整格
        let rep2 = execute(
            &mut s,
            "range.replace",
            &json!({"sheet":"Sheet1","range":"A1:B2","find":"pear pie","replace":"Tart","wholeCell":true}),
        )
        .unwrap();
        assert_eq!(rep2["replacements"], 1);
        // matchCase 只认大写 P 的那两格
        let rep3 = execute(
            &mut s,
            "range.replace",
            &json!({"sheet":"Sheet1","range":"A1:B1","find":"Pear","replace":"Plum","matchCase":true}),
        )
        .unwrap();
        assert_eq!(rep3["replacements"], 1);
        // 公式里替换
        let rep4 = execute(
            &mut s,
            "range.replace",
            &json!({"sheet":"Sheet1","range":"B2","find":"A1","replace":"B1","inFormulas":true}),
        )
        .unwrap();
        assert_eq!(rep4["replacements"], 1);
        let b2b = s.workbook.sheets[0].cells.iter().find(|x| x.r == 1 && x.c == 1).unwrap();
        assert_eq!(b2b.f.as_deref(), Some("=B1"));
        // 空 find 要报错
        assert!(execute(&mut s, "range.replace", &json!({"sheet":"Sheet1","find":"","replace":"x"})).is_err());
    }

    #[test]
    fn range_copy_commands() {
        let mut s = session(vec![
            (0, 0, json!("甲"), None),
            (0, 1, json!(90), None),
            (1, 0, json!("乙"), None),
            (1, 1, json!(0), Some("=A1".into())),
        ]);
        execute(&mut s, "sheet.add", &json!({"name":"Data"})).unwrap();
        execute(&mut s, "range.format", &json!({"sheet":"Sheet1","range":"A1:B1","bold":true})).unwrap();
        execute(&mut s, "note.set", &json!({"sheet":"Sheet1","cell":"A1","text":"源批注"})).unwrap();
        execute(&mut s, "link.set", &json!({"sheet":"Sheet1","cell":"B1","url":"https://example.com"})).unwrap();
        execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"A1:B1"})).unwrap();

        // all：值与公式、样式、批注、链接、合并区一起跨表搬
        let all = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A1:B2","toSheet":"Data","to":"D4"
        })).unwrap();
        assert_eq!(all["what"], "all");
        assert_eq!(all["covered"], "D4:E5");
        assert_eq!(all["cells"], 4);
        assert_eq!(all["notes"], 1);
        assert_eq!(all["links"], 1);
        assert_eq!(all["merges"], 1);
        let one = execute(&mut s, "cell.get", &json!({"sheet":"Data","cell":"D4"})).unwrap();
        assert_eq!(one["value"], "甲");
        assert_eq!(one["style"]["bl"], true);
        assert_eq!(one["note"]["text"], "源批注");
        let link = execute(&mut s, "cell.get", &json!({"sheet":"Data","cell":"E4"})).unwrap();
        assert_eq!(link["link"]["url"], "https://example.com");
        let f = execute(&mut s, "cell.get", &json!({"sheet":"Data","cell":"E5"})).unwrap();
        assert_eq!(f["formula"], "=A1");

        // values：只搬值与公式，目标已有样式留下；批注/链接/合并区不跟
        execute(&mut s, "range.format", &json!({"sheet":"Data","range":"G4","italic":true})).unwrap();
        let vals = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A1:B2","toSheet":"Data","to":"G4","what":"values"
        })).unwrap();
        assert_eq!(vals["notes"], 0);
        assert_eq!(vals["links"], 0);
        assert_eq!(vals["merges"], 0);
        let g4 = execute(&mut s, "cell.get", &json!({"sheet":"Data","cell":"G4"})).unwrap();
        assert_eq!(g4["value"], "甲");
        assert_eq!(g4["style"]["it"], true);
        assert_eq!(g4["note"], Value::Null);

        // formats：只搬样式，目标原值留下
        execute(&mut s, "cell.set", &json!({"sheet":"Data","cell":"J4","value":"保留"})).unwrap();
        let fmts = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A1:B2","toSheet":"Data","to":"J4","what":"formats"
        })).unwrap();
        assert_eq!(fmts["cells"], 2);
        let j4 = execute(&mut s, "cell.get", &json!({"sheet":"Data","cell":"J4"})).unwrap();
        assert_eq!(j4["value"], "保留");
        assert_eq!(j4["style"]["bl"], true);

        // 同表重叠：先克隆源再清目标，不能把源格扫掉
        let overlap = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A1:B2","to":"B2","what":"values"
        })).unwrap();
        assert_eq!(overlap["cells"], 4);
        let b2 = execute(&mut s, "cell.get", &json!({"sheet":"Sheet1","cell":"B2"})).unwrap();
        assert_eq!(b2["value"], "甲");

        // 源合并区只探进源矩形一半就不复制，报在 skippedMerges 上
        execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"A3:B3"})).unwrap();
        let partial = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A3","toSheet":"Data","to":"M4"
        })).unwrap();
        assert_eq!(partial["merges"], 0);
        assert_eq!(partial["skippedMerges"], 1);

        // 目标已有合并区先摘掉再落新合并
        execute(&mut s, "range.merge", &json!({"sheet":"Data","range":"P5:Q5"})).unwrap();
        let replace = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"A1:B2","toSheet":"Data","to":"P4"
        })).unwrap();
        let merges = execute(&mut s, "range.merge", &json!({"sheet":"Data","range":"P5:Q5"})).unwrap();
        assert_eq!(merges["already"], false, "旧合并应已被目标清场摘掉");
        assert_eq!(replace["merges"], 1);

        // 参数与边界
        assert!(execute(&mut s, "range.copy", &json!({"sheet":"Sheet1","range":"A1","to":"B2","what":"wat"})).is_err());
        assert!(execute(&mut s, "range.copy", &json!({"sheet":"Sheet1","range":"A1","toSheet":"NoSuch","to":"B2"})).is_err());
        assert!(execute(&mut s, "range.copy", &json!({"sheet":"Sheet1","range":"A1","to":"A1048577"})).is_err());
        assert!(execute(&mut s, "range.copy", &json!({"sheet":"Sheet1","range":"A1048577:B1048577","to":"C1"})).is_err());
        assert!(execute(&mut s, "range.copy", &json!({"sheet":"Sheet1","range":"A1"})).is_err());
    }

    #[test]
    fn range_copy_adjust_translates_refs() {
        // 复制 B1:E1 到第 3 行（下移 2 行）——adjust=true 按 Excel 剪贴板语义平移公式引用
        let mut s = session(vec![
            (0, 0, json!(10), None),
            (0, 1, json!(0), Some("=A1*2".into())),
            (0, 2, json!(0), Some("=$A$1+$A1+A$1".into())),
            (0, 3, json!(0), Some("=\"A1\"&A1".into())),
            (0, 4, json!(0), Some("=Sheet2!A1+LOG10(100)".into())),
        ]);
        s.workbook.sheets.push(crate::xlsx::SheetPayload {
            name: "Sheet2".into(),
            cells: vec![crate::xlsx::CellPayload { r: 0, c: 0, v: Some(json!(7)), f: None, s: None }],
            ..Default::default()
        });
        let r = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"B1:E1","toSheet":"Sheet1","to":"B3","adjust":true
        })).unwrap();
        assert_eq!(r["adjust"], true);
        assert_eq!(r["formulasShifted"], 4);
        let f_at = |s: &Session, row: u32, col: u32| -> String {
            s.workbook.sheets[0]
                .cells
                .iter()
                .find(|c| c.r == row && c.c == col)
                .and_then(|c| c.f.clone())
                .unwrap_or_default()
        };
        assert_eq!(f_at(&s, 2, 1), "=A3*2"); // 相对引用平移
        assert_eq!(f_at(&s, 2, 2), "=$A$1+$A3+A$1"); // $ 锁定列/行
        assert_eq!(f_at(&s, 2, 3), "=\"A1\"&A3"); // 字符串里的 A1 不动
        assert_eq!(f_at(&s, 2, 4), "=Sheet2!A3+LOG10(100)"); // 跨表前缀平移、函数名不动

        // 默认（无 adjust）公式原样搬——向后兼容
        let r0 = execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"B1","to":"F1","what":"values"
        })).unwrap();
        assert_eq!(r0["adjust"], false);
        assert_eq!(r0["formulasShifted"], 0);
        assert_eq!(f_at(&s, 0, 5), "=A1*2");

        // 越界 → #REF!（左移一列：A$1 的 A 列→-1 越界）且作为错误字面量可求值
        execute(&mut s, "range.copy", &json!({
            "sheet":"Sheet1","range":"C1","to":"B1","what":"values","adjust":true
        })).unwrap();
        let shifted = f_at(&s, 0, 1);
        assert!(shifted.contains("#REF!"), "越界应写 #REF!，实得 {shifted}");
        assert_eq!(shifted, "=$A$1+$A1+#REF!");
        let v = eval_with("#REF!", &s.workbook.sheets[0], &mut HashSet::new()).unwrap();
        assert_eq!(v, Val::Err("#REF!".into()));
    }

    #[test]
    fn sheet_add_rename_and_move() {
        let mut s = session(vec![]);
        let r = execute(&mut s, "sheet.add", &json!({"name":"Data"})).unwrap();
        assert_eq!(r["index"], 1);
        assert_eq!(r["sheets"], json!(["Sheet1", "Data"]));
        // 插到头部
        let r2 = execute(&mut s, "sheet.add", &json!({"name":"Cover","index":0})).unwrap();
        assert_eq!(r2["sheets"], json!(["Cover", "Sheet1", "Data"]));
        // 重名/非法名/越界都要挡住
        assert!(execute(&mut s, "sheet.add", &json!({"name":"Cover"})).is_err());
        assert!(execute(&mut s, "sheet.add", &json!({"name":"A[B]"})).is_err());
        assert!(execute(&mut s, "sheet.add", &json!({"index":99})).is_err());
        // 缺省名 SheetN
        let r3 = execute(&mut s, "sheet.add", &json!({})).unwrap();
        assert_eq!(r3["sheet"], "Sheet2");
        // 在 Data 写 A1=7，Sheet1 B1 引用它；改名后公式跟着换，且求值仍对
        execute(&mut s, "cell.set", &json!({"sheet":"Data","cell":"A1","value":7})).unwrap();
        execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"B1","values":[["=Data!A1"]]}),
        )
        .unwrap();
        let rn = execute(&mut s, "sheet.rename", &json!({"sheet":"Data","name":"月 报"})).unwrap();
        assert_eq!(rn["formulas"], 1);
        let f = s.workbook.sheets.iter().find(|x| x.name == "Sheet1").unwrap()
            .cells.iter().find(|x| x.r == 0 && x.c == 1).unwrap().f.clone().unwrap();
        assert_eq!(f, "='月 报'!A1");
        let ev = execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"='月 报'!A1"})).unwrap();
        assert_eq!(ev["result"], json!(7.0));
        // 只改大小写也允许
        let rn2 = execute(&mut s, "sheet.rename", &json!({"sheet":"Sheet1","name":"SHEET1"})).unwrap();
        assert_eq!(rn2["sheets"], json!(["Cover", "SHEET1", "月 报", "Sheet2"]));
        // 移到末尾
        let mv = execute(&mut s, "sheet.move", &json!({"sheet":"Cover","index":3})).unwrap();
        assert_eq!(mv["sheets"], json!(["SHEET1", "月 报", "Sheet2", "Cover"]));
        assert!(execute(&mut s, "sheet.move", &json!({"sheet":"Cover","index":4})).is_err());
    }

    #[test]
    fn sheet_duplicate_and_delete() {
        let mut s = session(vec![(0, 0, json!(5), None), (0, 1, json!(0), Some("=Sheet1!A1+1".into()))]);
        let d = execute(&mut s, "sheet.duplicate", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(d["sheet"], "Sheet1 (2)");
        assert_eq!(d["index"], 1);
        assert_eq!(d["formulas"], 1);
        // 复制品内部引用改成自己；源表一个字没动
        let copy = s.workbook.sheets.iter().find(|x| x.name == "Sheet1 (2)").unwrap();
        assert_eq!(copy.cells.iter().find(|x| x.r == 0 && x.c == 1).unwrap().f.as_deref(), Some("='Sheet1 (2)'!A1+1"));
        execute(&mut s, "cell.set", &json!({"sheet":"Sheet1 (2)","cell":"A1","value":9})).unwrap();
        let src = s.workbook.sheets.iter().find(|x| x.name == "Sheet1").unwrap();
        assert_eq!(src.cells.iter().find(|x| x.r == 0 && x.c == 0).unwrap().v, Some(json!(5)));
        // 源表再引用复制品：删复制品时报一枚悬空公式
        execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"C1","values":[["='Sheet1 (2)'!A1"]]}),
        )
        .unwrap();
        let del = execute(&mut s, "sheet.delete", &json!({"sheet":"Sheet1 (2)"})).unwrap();
        assert_eq!(del["danglingFormulas"], 1);
        assert_eq!(del["sheets"], json!(["Sheet1"]));
        // 最后一枚不能删
        assert!(execute(&mut s, "sheet.delete", &json!({"sheet":"Sheet1"})).is_err());
        // 表名不能和别的表撞（大小写不敏感）
        execute(&mut s, "sheet.add", &json!({"name":"Data"})).unwrap();
        assert!(execute(&mut s, "sheet.rename", &json!({"sheet":"Data","name":"sheet1"})).is_err());
    }

    #[test]
    fn filter_commands() {
        let mut s = session(vec![(0, 0, json!("姓名"), None), (0, 1, json!("分数"), None)]);
        assert_eq!(
            execute(&mut s, "filter.get", &json!({"sheet":"Sheet1"}))
                .unwrap()["filter"],
            Value::Null
        );
        let set = execute(&mut s, "filter.set", &json!({
            "sheet":"Sheet1","range":"A1:B4",
            "columns":[{"col":2,"list":[90,70]}]
        })).unwrap();
        assert_eq!(set["filter"]["range"], "A1:B4");
        assert_eq!(set["filter"]["columns"][0]["col"], 2);
        assert_eq!(set["filter"]["columns"][0]["list"][0], "90");
        assert_eq!(
            execute(&mut s, "workbook.info", &json!({}))
                .unwrap()["sheets"][0]["filter"],
            "A1:B4"
        );
        let custom = execute(&mut s, "filter.set", &json!({
            "sheet":"Sheet1","range":"A1:B4",
            "columns":[{"col":2,"custom":{"and":false,"items":[
                {"op":"greaterThanOrEqual","v":70},{"op":"lessThan","v":95}
            ]}}]
        })).unwrap();
        assert_eq!(custom["filter"]["columns"][0]["custom"]["items"][0]["op"], "greaterThanOrEqual");
        assert_eq!(custom["filter"]["columns"][0]["custom"]["items"][1]["v"], "95");
        let blank = execute(&mut s, "filter.set", &json!({
            "sheet":"Sheet1","range":"A1:B4",
            "columns":[{"col":1,"blank":true}]
        })).unwrap();
        assert_eq!(blank["filter"]["columns"][0]["blank"], true);
        for bad in [
            json!({"col":0}),
            json!({"col":3,"list":["x"]}),
            json!({"col":1,"list":[]}),
            json!({"col":1,"list":["x"],"custom":{"items":[{"v":"x"}]}}),
            json!({"col":1}),
            json!({"col":1,"custom":{"items":[{"op":"wat","v":"x"}]}}),
            json!({"col":1,"custom":{"items":[{"v":"a"},{"v":"b"},{"v":"c"}]}}),
        ] {
            assert!(
                execute(&mut s, "filter.set", &json!({"sheet":"Sheet1","range":"A1:B4","columns":[bad]})).is_err()
            );
        }
        let clear = execute(&mut s, "filter.clear", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(clear["cleared"], true);
        assert_eq!(clear["filter"], Value::Null);
        assert_eq!(
            execute(&mut s, "filter.clear", &json!({"sheet":"Sheet1"}))
                .unwrap()["cleared"],
            false
        );
    }

    #[test]
    fn freeze_commands() {
        let mut s = session(vec![(0, 0, json!(2), None)]);
        assert_eq!(
            execute(&mut s, "freeze.get", &json!({"sheet":"Sheet1"}))
                .unwrap()["freeze"],
            Value::Null
        );
        let set = execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1","rows":1})).unwrap();
        assert_eq!(set["freeze"]["rows"], 1);
        assert_eq!(set["freeze"]["cols"], 0);
        assert_eq!(set["freeze"]["cell"], "A2");
        assert_eq!(
            execute(&mut s, "freeze.get", &json!({"sheet":"Sheet1"}))
                .unwrap()["freeze"]["cell"],
            "A2"
        );
        let both = execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1","rows":1,"cols":1})).unwrap();
        assert_eq!(both["freeze"]["cell"], "B2");
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["freeze"]["rows"], 1);
        assert_eq!(info["sheets"][0]["freeze"]["cols"], 1);
        assert!(execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1"})).is_err());
        assert!(execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1","rows":-1})).is_err());
        assert!(execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1","cols":20000})).is_err());
        assert!(execute(&mut s, "freeze.set", &json!({"sheet":"Sheet1","rows":"一"})).is_err());
        let clear = execute(&mut s, "freeze.clear", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(clear["cleared"], true);
        assert_eq!(clear["freeze"], Value::Null);
        assert_eq!(
            execute(&mut s, "freeze.clear", &json!({"sheet":"Sheet1"}))
                .unwrap()["cleared"],
            false
        );
    }

    #[test]
    fn defined_names_commands_and_eval() {
        let mut s = session(vec![
            (0, 0, json!(2), None),
            (1, 0, json!(3), None),
            (2, 0, json!("=A1+A2"), None),
        ]);
        // 工作簿级名字 → 单元格；规则：value 可带前导 =
        execute(&mut s, "name.set", &json!({
            "name": "预算", "value": "=Sheet1!$A$1"
        })).unwrap();
        assert_eq!(
            execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=预算"}))
                .unwrap()["result"],
            json!(2.0)
        );
        // 表级优先于工作簿级
        execute(&mut s, "name.set", &json!({"name":"税率","value":"0.1","sheet":"Sheet1"})).unwrap();
        execute(&mut s, "name.set", &json!({"name":"税率","value":"0.2"})).unwrap();
        assert_eq!(
            execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=税率"}))
                .unwrap()["result"],
            json!(0.1)
        );
        // 名字指向区域，可直接进 SUM
        execute(&mut s, "name.set", &json!({"name":"数据","value":"Sheet1!$A$1:$A$2"})).unwrap();
        assert_eq!(
            execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=SUM(数据)"}))
                .unwrap()["result"],
            json!(5.0)
        );
        let list = execute(&mut s, "name.list", &json!({})).unwrap();
        assert_eq!(list["count"], 4);
        // 同名同作用域再写是改，不是加
        let upd = execute(&mut s, "name.set", &json!({"name":"预算","value":"7","comment":"说明"})).unwrap();
        assert_eq!(upd["created"], false);
        assert_eq!(upd["total"], 4);
        assert_eq!(
            execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=预算"}))
                .unwrap()["result"],
            json!(7.0)
        );
        // 删错作用域不能误删另一条
        let del = execute(&mut s, "name.delete", &json!({"name":"预算"})).unwrap();
        assert_eq!(del["removed"], true);
        assert_eq!(del["total"], 3);
        assert!(execute(&mut s, "name.delete", &json!({"name":"预算"})).is_err());
        for bad in ["A1", "R1C1", "1x", "A B", "TRUE"] {
            assert!(
                execute(&mut s, "name.set", &json!({"name":bad,"value":"1"})).is_err(),
                "{bad} 应被挡"
            );
        }
        // 名字互指成环要报 Cycle，而不是栈溢出
        execute(&mut s, "name.set", &json!({"name":"甲","value":"=乙"})).unwrap();
        execute(&mut s, "name.set", &json!({"name":"乙","value":"=甲"})).unwrap();
        assert!(
            execute(&mut s, "formula.eval", &json!({"sheet":"Sheet1","formula":"=甲"}))
                .unwrap_err()
                .to_string()
                .contains("循环")
        );
        assert_eq!(execute(&mut s, "name.list", &json!({})).unwrap()["count"], 5);
    }

    #[test]
    fn workbook_create_export_and_cell_get() {
        let dir = std::env::temp_dir();
        let xlsx = dir.join(format!("oo-create-{}.xlsx", std::process::id()));
        let csv = dir.join(format!("oo-create-{}.csv", std::process::id()));
        let xp = xlsx.to_string_lossy().to_string();
        let mut s = Session {
            workbook: Default::default(),
            path: None,
            dirty: false,
        };
        let c = execute(&mut s, "workbook.create", &json!({
            "path": xp, "sheets":["Sheet1","Data","sheet1"]
        })).unwrap();
        assert_eq!(c["sheets"], json!(["Sheet1", "Data"]));
        assert_eq!(s.workbook.sheets.len(), 2);
        assert!(s.dirty);
        // 单格详情：值/公式/样式/批注/链接
        execute(&mut s, "cell.set", &json!({"sheet":"Sheet1","cell":"A1","value":2})).unwrap();
        execute(&mut s, "cell.set", &json!({"sheet":"Sheet1","cell":"A2","value":3})).unwrap();
        execute(&mut s, "range.write", &json!({"sheet":"Sheet1","range":"B1","values":[["=A1+A2"]]})).unwrap();
        execute(&mut s, "range.format", &json!({"sheet":"Sheet1","range":"B1","bold":true})).unwrap();
        execute(&mut s, "note.set", &json!({"sheet":"Sheet1","cell":"B1","text":"看这里"})).unwrap();
        execute(&mut s, "link.set", &json!({"sheet":"Sheet1","cell":"B1","url":"https://example.com"})).unwrap();
        let one = execute(&mut s, "cell.get", &json!({"sheet":"Sheet1","cell":"B1"})).unwrap();
        assert_eq!(one["present"], true);
        assert_eq!(one["value"], json!(5.0));
        assert_eq!(one["formula"], "=A1+A2");
        assert_eq!(one["style"]["bl"], true);
        assert_eq!(one["note"]["text"], "看这里");
        assert_eq!(one["link"]["url"], "https://example.com");
        let absent = execute(&mut s, "cell.get", &json!({"sheet":"Sheet1","cell":"D9"})).unwrap();
        assert_eq!(absent["present"], false);

        // CSV 导出：只导选中的表，值按 CSV 引号规则
        execute(&mut s, "cell.set", &json!({"sheet":"Data","cell":"A1","value":"甲,乙"})).unwrap();
        execute(&mut s, "cell.set", &json!({"sheet":"Data","cell":"B2","value":"丙"})).unwrap();
        let cp = csv.to_string_lossy().to_string();
        let ex = execute(&mut s, "workbook.exportCsv", &json!({"sheet":"Data","path":cp})).unwrap();
        assert_eq!(ex["rows"], 2);
        assert_eq!(ex["cols"], 2);
        let text = std::fs::read_to_string(&csv).unwrap();
        assert!(text.contains("\"甲,乙\""));
        assert!(text.contains("丙"));
        assert!(ex["bytes"].as_u64().unwrap() > 0);
        std::fs::remove_file(&csv).ok();
        std::fs::write(&xlsx, b"x").ok();
        std::fs::remove_file(&xlsx).ok();
    }

    #[test]
    fn print_commands() {
        let mut s = session(vec![]);
        let empty = execute(&mut s, "print.get", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(empty["print"], Value::Null);
        let set = execute(&mut s, "print.set", &json!({
            "sheet":"Sheet1","orientation":"landscape","paperSize":9,
            "fitToPage":true,"fitToWidth":1,"printArea":"A1:F20",
            "titleRows":[0,0],"margins":{"top":0.5,"left":0.4},
            "gridLines":false,"hCentered":true
        })).unwrap();
        assert_eq!(set["cleared"], false);
        let got = execute(&mut s, "print.get", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(got["print"]["orientation"], "landscape");
        assert_eq!(got["print"]["paperSize"], 9);
        assert_eq!(got["print"]["fitToWidth"], 1);
        assert_eq!(got["print"]["printArea"]["startRow"], 0);
        assert_eq!(got["print"]["printArea"]["endColumn"], 5);
        assert_eq!(got["print"]["titleRows"], json!([0, 0]));
        assert_eq!(got["print"]["margins"]["top"], 0.5);
        assert_eq!(got["print"]["gridLines"], false);
        // 增量：只改 scale，并把 fitToPage 用 null 摘掉
        execute(&mut s, "print.set", &json!({
            "sheet":"Sheet1","scale":80,"fitToPage":null
        })).unwrap();
        let got2 = execute(&mut s, "print.get", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(got2["print"]["scale"], 80);
        assert_eq!(got2["print"]["fitToPage"], false);
        assert_eq!(got2["print"]["orientation"], "landscape");
        // 守卫
        assert!(execute(&mut s, "print.set", &json!({"sheet":"Sheet1","orientation":"diagonal"})).is_err());
        assert!(execute(&mut s, "print.set", &json!({"sheet":"Sheet1","scale":5})).is_err());
        assert!(execute(&mut s, "print.set", &json!({"sheet":"Sheet1","titleRows":[3,1]})).is_err());
        // 清
        let cl = execute(&mut s, "print.clear", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(cl["cleared"], true);
        let after = execute(&mut s, "print.get", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(after["print"], Value::Null);
    }

    #[test]
    fn condfmt_commands() {
        let mut s = session(vec![]);
        let c1 = execute(&mut s, "condfmt.add", &json!({
            "sheet":"Sheet1","range":"A1:A10","kind":"cell","sub":"number",
            "op":"greaterThan","v1":90,"fmt":{"bg":"#ffcccc","cl":"#990000"}
        })).unwrap();
        assert_eq!(c1["rules"], 1);
        assert_eq!(c1["index"], 0);
        let list = execute(&mut s, "condfmt.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["rules"][0]["ranges"], json!(["A1:A10"]));
        assert_eq!(list["rules"][0]["kind"], "cell");
        assert_eq!(list["rules"][0]["sub"], "number");
        assert_eq!(list["rules"][0]["fmt"]["bg"], "#ffcccc");

        // 四条族都能落
        execute(&mut s, "condfmt.add", &json!({
            "sheet":"Sheet1","range":"A1:A10","kind":"colorScale",
            "scale":[{"color":"#63be7b","t":"min"},{"color":"#f8696b","t":"max"}]
        })).unwrap();
        execute(&mut s, "condfmt.add", &json!({
            "sheet":"Sheet1","range":"A1:A10","kind":"dataBar",
            "bar":{"min":{"t":"min"},"max":{"t":"max"},"pos":"#638ec6"}
        })).unwrap();
        execute(&mut s, "condfmt.add", &json!({
            "sheet":"Sheet1","range":"A1:A10","kind":"iconSet","iconStyle":"3TrafficLights1"
        })).unwrap();
        let four = execute(&mut s, "condfmt.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(four["count"], 4);
        assert_eq!(four["rules"][3]["kind"], "iconSet");
        // 区域过滤
        let empty = execute(&mut s, "condfmt.list", &json!({"sheet":"Sheet1","range":"B1:B2"})).unwrap();
        assert_eq!(empty["count"], 0);
        // 形状守卫
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"sparkline"})).is_err());
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"cell","fmt":{"bg":"#fff"}})).is_err());
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"cell","sub":"number"})).is_err());
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"colorScale","scale":[{"color":"#fff","t":"min"}]})).is_err());
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"dataBar"})).is_err());
        assert!(execute(&mut s, "condfmt.add", &json!({"sheet":"Sheet1","range":"C1","kind":"iconSet"})).is_err());
        // 清
        let cleared = execute(&mut s, "condfmt.clear", &json!({"sheet":"Sheet1","range":"A1:A10"})).unwrap();
        assert_eq!(cleared["removed"], 4);
        assert_eq!(cleared["rules"], 0);
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["condFormats"], 0);
    }

    #[test]
    fn validation_commands() {
        let mut s = session(vec![]);
        let v1 = execute(&mut s, "validation.set", &json!({
            "sheet":"Sheet1","range":"A1:A5","type":"list","f1":"甲,乙,丙",
            "blank":true,"dropdown":false,"errStyle":"warning",
            "errTitle":"输入有误","err":"请从下拉里选","promptTitle":"选择","prompt":"甲乙丙"
        })).unwrap();
        assert_eq!(v1["validations"], 1);
        let list = execute(&mut s, "validation.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["validations"][0]["ranges"], json!(["A1:A5"]));
        assert_eq!(list["validations"][0]["type"], "list");
        assert_eq!(list["validations"][0]["f1"], "甲,乙,丙");
        assert_eq!(list["validations"][0]["dropdown"], false);
        assert_eq!(list["validations"][0]["errStyle"], "warning");

        // whole 缺省 between，两枚判定值都记下
        execute(&mut s, "validation.set", &json!({
            "sheet":"Sheet1","range":"B1:B3","type":"whole","f1":"1","f2":"10"
        })).unwrap();
        let two = execute(&mut s, "validation.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(two["count"], 2);
        assert_eq!(two["validations"][1]["op"], "between");
        assert_eq!(two["validations"][1]["f2"], "10");

        // 相交写会替换旧规则而不是叠一层
        let v3 = execute(&mut s, "validation.set", &json!({
            "sheet":"Sheet1","range":"A1:A2","type":"list","f1":"是,否"
        })).unwrap();
        assert_eq!(v3["replaced"], 1);
        assert_eq!(v3["validations"], 2);
        let after = execute(&mut s, "validation.list", &json!({"sheet":"Sheet1","range":"A2:A2"})).unwrap();
        assert_eq!(after["count"], 1);
        assert_eq!(after["validations"][0]["f1"], "是,否");

        // custom 不要求 op
        execute(&mut s, "validation.set", &json!({
            "sheet":"Sheet1","range":"C1:C2","type":"custom","f1":"=LEN(C1)>0"
        })).unwrap();
        // 参数守卫
        assert!(execute(&mut s, "validation.set", &json!({"sheet":"Sheet1","range":"D1","type":"number","f1":"1"})).is_err());
        assert!(execute(&mut s, "validation.set", &json!({"sheet":"Sheet1","range":"D1","type":"whole","f1":"1","f2":"2","op":"between","errStyle":"loud"})).is_err());
        assert!(execute(&mut s, "validation.set", &json!({"sheet":"Sheet1","range":"D1","type":"whole","f1":"1"})).is_err());
        assert!(execute(&mut s, "validation.set", &json!({"sheet":"Sheet1","range":"D1","type":"list"})).is_err());

        // 区域过滤按相交算；clear 摘掉相交规则
        let filtered = execute(&mut s, "validation.list", &json!({"sheet":"Sheet1","range":"B2:B2"})).unwrap();
        assert_eq!(filtered["count"], 1);
        let cleared = execute(&mut s, "validation.clear", &json!({"sheet":"Sheet1","range":"A1:A5"})).unwrap();
        assert_eq!(cleared["removed"], 1);
        assert_eq!(cleared["validations"], 2);
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["dataValidations"], 2);
    }

    #[test]
    fn note_and_link_commands() {
        let mut s = session(vec![]);
        // 批注：新建 → 同格再写是改，不传的字段保留
        let n1 = execute(&mut s, "note.set", &json!({
            "sheet":"Sheet1","cell":"A1","text":"复核这一列","author":"Ana","width":160,"height":80
        })).unwrap();
        assert_eq!(n1["created"], true);
        assert_eq!(n1["notes"], 1);
        let n2 = execute(&mut s, "note.set", &json!({
            "sheet":"Sheet1","cell":"A1","text":"复核这一列（改）"
        })).unwrap();
        assert_eq!(n2["created"], false);
        let list = execute(&mut s, "note.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(list["count"], 1);
        assert_eq!(list["notes"][0]["cell"], "A1");
        assert_eq!(list["notes"][0]["text"], "复核这一列（改）");
        assert_eq!(list["notes"][0]["author"], "Ana");
        assert_eq!(list["notes"][0]["width"], json!(160.0));
        // 区域过滤
        let empty = execute(&mut s, "note.list", &json!({"sheet":"Sheet1","range":"B1:B2"})).unwrap();
        assert_eq!(empty["count"], 0);
        assert!(execute(&mut s, "note.set", &json!({"sheet":"Sheet1","cell":"A1","text":"  "})).is_err());
        assert!(execute(&mut s, "note.set", &json!({"sheet":"Sheet1","cell":"A1","text":"x","author":"a\nb"})).is_err());

        // 链接：外链 → 改成内跳转（url 被清掉是预期）
        let l1 = execute(&mut s, "link.set", &json!({
            "sheet":"Sheet1","cell":"B2","url":"https://example.com","tip":"官网"
        })).unwrap();
        assert_eq!(l1["created"], true);
        assert_eq!(l1["links"], 1);
        let l2 = execute(&mut s, "link.set", &json!({
            "sheet":"Sheet1","cell":"B2","location":"Sheet1!A1"
        })).unwrap();
        assert_eq!(l2["created"], false);
        let links = execute(&mut s, "link.list", &json!({"sheet":"Sheet1"})).unwrap();
        assert_eq!(links["count"], 1);
        assert_eq!(links["links"][0]["cell"], "B2");
        assert_eq!(links["links"][0]["url"], Value::Null);
        assert_eq!(links["links"][0]["location"], "Sheet1!A1");
        // 两味都给也不行，javascript: 要挡
        assert!(execute(&mut s, "link.set", &json!({"sheet":"Sheet1","cell":"B2"})).is_err());
        assert!(execute(&mut s, "link.set", &json!({
            "sheet":"Sheet1","cell":"B2","url":"javascript:alert(1)"
        })).is_err());
        // 清扫命令仍能把两味单独摘掉
        execute(&mut s, "range.clear", &json!({"sheet":"Sheet1","range":"A1","what":"comments"})).unwrap();
        execute(&mut s, "range.clear", &json!({"sheet":"Sheet1","range":"B2","what":"hyperlinks"})).unwrap();
        let after = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(after["sheets"][0]["notes"], 0);
        assert_eq!(after["sheets"][0]["links"], 0);
    }

    #[test]
    fn layout_merge_and_row_cols() {
        let mut s = session(vec![]);
        // 单格不能合并
        assert!(execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"A1"})).is_err());
        let m = execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"A1:B2"})).unwrap();
        assert_eq!(m["merges"], 1);
        assert_eq!(m["already"], false);
        // 同一块再来一次：幂等，不报错
        let m2 = execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"A1:B2"})).unwrap();
        assert_eq!(m2["already"], true);
        // 相交挡掉，相邻放行
        assert!(execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"B2:C3"})).is_err());
        execute(&mut s, "range.merge", &json!({"sheet":"Sheet1","range":"C1:D2"})).unwrap();
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["merges"], 2);
        // 取消 B2:C3 会同时命中两块
        let u = execute(&mut s, "range.unmerge", &json!({"sheet":"Sheet1","range":"B2:C3"})).unwrap();
        assert_eq!(u["removed"], 2);
        assert_eq!(u["merges"], 0);

        // 行高 + 隐藏两行
        let r = execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":2,"count":2,"height":30,"hidden":true})).unwrap();
        assert_eq!(r["hiddenRows"], json!([2, 3]));
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["rowHeights"]["2"], json!(30.0));
        assert_eq!(info["sheets"][0]["rowHeights"]["3"], json!(30.0));
        // 单独取消第 2 行隐藏，高度留着
        execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":2,"hidden":false})).unwrap();
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["hiddenRows"], json!([3]));
        assert_eq!(info["sheets"][0]["rowHeights"]["2"], json!(30.0));

        // 列宽 + 隐藏 A:C
        let c = execute(&mut s, "cols.set", &json!({"sheet":"Sheet1","start":1,"count":3,"width":120,"hidden":true})).unwrap();
        assert_eq!(c["hiddenCols"], json!([1, 2, 3]));
        let info = execute(&mut s, "workbook.info", &json!({})).unwrap();
        assert_eq!(info["sheets"][0]["colWidths"]["2"], json!(120.0));
        assert_eq!(info["sheets"][0]["hiddenCols"], json!([1, 2, 3]));

        // 参数守卫
        assert!(execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":0})).is_err());
        assert!(execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":1,"count":0,"height":20})).is_err());
        assert!(execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":1,"height":0})).is_err());
        assert!(execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":1})).is_err());
        assert!(execute(&mut s, "rows.set", &json!({"sheet":"Sheet1","start":1048576,"count":2,"height":20})).is_err());
        assert!(execute(&mut s, "cols.set", &json!({"sheet":"Sheet1","start":1,"width":-1})).is_err());
        assert!(execute(&mut s, "cols.set", &json!({"sheet":"Sheet1","start":16384,"count":2,"width":80})).is_err());
    }

    #[test]
    fn rewrite_sheet_refs_keeps_string_literals() {
        // 双引号里的文字不是引用
        let (out, n) = rewrite_sheet_refs("=\"Sheet1!A1\"&Sheet1!A1", "Sheet1", "Data");
        assert_eq!(out, "=\"Sheet1!A1\"&Data!A1");
        assert_eq!(n, 1);
        // 带空格/引号的表名要重新加引号，内部单引号翻倍
        let (out2, n2) = rewrite_sheet_refs("='My Sheet'!A1+'It''s'!B2", "My Sheet", "New Name");
        assert_eq!(out2, "='New Name'!A1+'It''s'!B2");
        assert_eq!(n2, 1);
        let (out3, n3) = rewrite_sheet_refs("='It''s'!A1", "It's", "Now");
        assert_eq!(out3, "=Now!A1");
        assert_eq!(n3, 1);
        // 函数名后面没有 !，不能被当成表名
        let (out4, n4) = rewrite_sheet_refs("SUM(Sheet1!A1:A2)", "Sheet1", "S");
        assert_eq!(out4, "SUM(S!A1:A2)");
        assert_eq!(n4, 1);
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

    /// 性能基准（默认 ignore，不进常规门禁）：
    /// `cargo test --lib -- --ignored bench_cell_ops --nocapture`
    ///
    /// 量四件常做的事：写一万格、读一万格、给一万格刷格式、复制一万格。
    /// 只打毫秒数、不做断言——它的用途是同一台机器上「改前 / 改后」的对照。
    #[test]
    #[ignore]
    fn bench_cell_ops() {
        use std::time::Instant;
        const ROWS: u32 = 200;
        const COLS: u32 = 50;
        let mut s = session(vec![]);
        execute(&mut s, "sheet.add", &json!({"name":"Data"})).unwrap();

        let values: Vec<Vec<Value>> = (0..ROWS)
            .map(|r| (0..COLS).map(|c| json!(u64::from(r) * 50 + u64::from(c) + 1)).collect())
            .collect();
        let area = format!("A1:{}", a1_of(ROWS - 1, COLS - 1));

        let t = Instant::now();
        let w = execute(
            &mut s,
            "range.write",
            &json!({"sheet":"Sheet1","range":"A1","values":values}),
        )
        .unwrap();
        println!(
            "bench write {} cells: {:.1} ms",
            w["written"],
            t.elapsed().as_secs_f64() * 1000.0
        );

        let t = Instant::now();
        let rd = execute(&mut s, "range.read", &json!({"sheet":"Sheet1","range":area})).unwrap();
        println!(
            "bench read {} rows x {COLS} cols: {:.1} ms",
            rd["values"].as_array().map(|a| a.len()).unwrap_or(0),
            t.elapsed().as_secs_f64() * 1000.0
        );

        let t = Instant::now();
        execute(&mut s, "range.format", &json!({"sheet":"Sheet1","range":area,"bold":true})).unwrap();
        println!(
            "bench format {} cells: {:.1} ms",
            ROWS * COLS,
            t.elapsed().as_secs_f64() * 1000.0
        );

        let t = Instant::now();
        let cp = execute(
            &mut s,
            "range.copy",
            &json!({"sheet":"Sheet1","range":area,"toSheet":"Data","to":"A1"}),
        )
        .unwrap();
        println!(
            "bench copy {} cells: {:.1} ms",
            cp["cells"],
            t.elapsed().as_secs_f64() * 1000.0
        );
    }

    /// 性能基准（默认 ignore，不进常规门禁）：
    /// `cargo test --lib -- --ignored bench_recalc --nocapture`
    ///
    /// 量 `workbook.recalc`：一张表 3000 行数 + 3000 条公式（每条引用同行 A 列）。
    /// v0.390 把格子索引穿进公式求值前后的对照用它。
    #[test]
    #[ignore]
    fn bench_recalc() {
        use std::time::Instant;
        const ROWS: u32 = 3000;
        let mut cells: Vec<(u32, u32, Value, Option<String>)> =
            Vec::with_capacity(ROWS as usize * 2);
        for r in 0..ROWS {
            cells.push((r, 0, json!(f64::from(r) + 1.0), None));
            cells.push((r, 1, json!(0), Some(format!("=A{}*2+1", r + 1))));
        }
        let mut s = session(cells);
        let t = Instant::now();
        let out = execute(&mut s, "workbook.recalc", &json!({})).unwrap();
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        println!(
            "bench recalc {} formulas ({} cells): {:.1} ms (written={}, errors={})",
            out["formula_cells"], ROWS * 2, ms, out["written"], out["errors"]
        );
        // 顺手对值：B1 = A1*2+1 = 3，末行 = 3000*2+1 = 6001
        assert_eq!(s.workbook.sheets[0].cells[1].v, Some(json!(3.0)));
        assert_eq!(
            s.workbook.sheets[0].cells[(ROWS * 2 - 1) as usize].v,
            Some(json!(f64::from(ROWS) * 2.0 + 1.0))
        );

        // 场景 B：20 条整列聚合公式（每条 =SUM(A1:A3000)，要解析 3000 个引用）
        const AGG: u32 = 20;
        let mut cells2: Vec<(u32, u32, Value, Option<String>)> =
            Vec::with_capacity(ROWS as usize + AGG as usize);
        for r in 0..ROWS {
            cells2.push((r, 0, json!(f64::from(r) + 1.0), None));
        }
        for r in 0..AGG {
            cells2.push((r, 1, json!(0), Some(format!("=SUM(A1:A{ROWS})"))));
        }
        let mut s2 = session(cells2);
        let t2 = Instant::now();
        let out2 = execute(&mut s2, "workbook.recalc", &json!({})).unwrap();
        println!(
            "bench recalc B: {} formulas x SUM(A1:A{ROWS}) ({} cells): {:.1} ms (written={}, errors={})",
            AGG,
            ROWS + AGG,
            t2.elapsed().as_secs_f64() * 1000.0,
            out2["written"],
            out2["errors"]
        );
        // 1+2+...+3000 = 4,501,500（B1 在 cells 向量里排在前 3000 个数据格之后）
        assert_eq!(s2.workbook.sheets[0].cells[ROWS as usize].v, Some(json!(4_501_500.0)));

        // 场景 C：300 级依赖链（A1=1；A2..A301 每条 =A{r-1}+1）——recalc 外层逐格求值，
        // 每条都把整条链重算一遍是平方级；求值缓存（v0.390 memo）后应近似线性。
        // （300 级而不是上千：递归展开深度大，debug 构建在 500 级就踩栈溢出。）
        const CHAIN: u32 = 80;
        let mut cells3: Vec<(u32, u32, Value, Option<String>)> = Vec::with_capacity(CHAIN as usize + 1);
        cells3.push((0, 0, json!(1), None));
        for r in 1..=CHAIN {
            cells3.push((r, 0, json!(0), Some(format!("=A{r}+1"))));
        }
        let mut s3 = session(cells3);
        let t3 = Instant::now();
        let out3 = execute(&mut s3, "workbook.recalc", &json!({})).unwrap();
        println!(
            "bench recalc C: {CHAIN}-step chain ({} cells): {:.1} ms (written={}, errors={})",
            CHAIN + 1,
            t3.elapsed().as_secs_f64() * 1000.0,
            out3["written"],
            out3["errors"]
        );
        assert_eq!(
            s3.workbook.sheets[0].cells[CHAIN as usize].v,
            Some(json!(f64::from(CHAIN) + 1.0))
        );
    }

    #[test]
    fn eval_stats_distributions_phase5() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-7;

        // GAMMADIST / GAMMAINV：累计与密度，逆函数回代
        assert!(close(ev("GAMMADIST(2,3,2,TRUE)").as_num(), 0.0803013970713942));
        assert!(close(ev("GAMMADIST(2,3,2,FALSE)").as_num(), 0.09196986029286064));
        assert!(close(ev("GAMMADIST(2,3,2)").as_num(), 0.0803013970713942)); // 默认累计
        assert!(close(ev("GAMMAINV(0.7,3,2)").as_num(), 7.231135331731975));
        assert!(close(ev("GAMMADIST(GAMMAINV(0.7,3,2),3,2,TRUE)").as_num(), 0.7));
        assert_eq!(ev("GAMMADIST(-1,3,2,TRUE)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("GAMMAINV(1,3,2)"), Val::Err("#NUM!".into()));

        // BETADIST：默认 [0,1] 与自定义 [A,B]
        assert!(close(ev("BETADIST(0.5,2,3)").as_num(), 0.6875));
        assert!(close(ev("BETADIST(0.7,2,3,0,10)").as_num(), 0.02672802999999999));
        assert_eq!(ev("BETADIST(1.5,2,3)"), Val::Err("#NUM!".into()));

        // CHIDIST / CHIINV：右尾与临界值
        assert!(close(ev("CHIDIST(10,5)").as_num(), 0.07523524614651206));
        assert!(close(ev("CHIINV(0.05,5)").as_num(), 11.070497693516348));
        assert!(close(ev("CHIDIST(CHIINV(0.05,5),5)").as_num(), 0.05));
        assert_eq!(ev("CHIDIST(-1,5)"), Val::Err("#NUM!".into()));

        // TDIST：单尾/双尾，负 x 报错
        assert!(close(ev("TDIST(2,10,1)").as_num(), 0.036694017385370224));
        assert!(close(ev("TDIST(2,10,2)").as_num(), 0.07338803477074045));
        assert_eq!(ev("TDIST(-2,10,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("TDIST(2,10,3)"), Val::Err("#NUM!".into()));

        // FDIST：F 分布右尾
        assert!(close(ev("FDIST(3,5,10)").as_num(), 0.0655575620938442));
        assert_eq!(ev("FDIST(-1,5,10)"), Val::Err("#NUM!".into()));

        // HYPGEOMDIST / NEGBINOMDIST / CONFIDENCE
        assert!(close(ev("HYPGEOMDIST(3,10,5,20)").as_num(), 0.3482972136222903));
        assert_eq!(ev("HYPGEOMDIST(8,10,5,20)"), Val::Err("#NUM!".into()));
        assert!(close(ev("NEGBINOMDIST(3,2,0.5)").as_num(), 0.125));
        assert_eq!(ev("NEGBINOMDIST(3,2,1)"), Val::Err("#NUM!".into()));
        assert!(close(ev("CONFIDENCE(0.05,10,100)").as_num(), 1.9599639845400545));
        assert_eq!(ev("CONFIDENCE(1,10,100)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_stats_dist_new_names_phase6() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-7;

        // GAMMA.DIST / GAMMA.INV：与旧名同口径
        assert!(close(ev("GAMMA.DIST(2,3,2,TRUE)").as_num(), 0.0803013970713942));
        assert!(close(ev("GAMMA.DIST(2,3,2,FALSE)").as_num(), 0.09196986029286064));
        assert!(close(ev("GAMMA.INV(0.7,3,2)").as_num(), 7.231135331731975));
        assert!(close(ev("GAMMA.DIST(GAMMA.INV(0.7,3,2),3,2,TRUE)").as_num(), 0.7));
        assert_eq!(ev("GAMMA.DIST(-1,3,2,TRUE)"), Val::Err("#NUM!".into()));

        // BETA.DIST：第4参是 cumulative，第5/6参是 [A,B]；BETA.INV 回代
        assert!(close(ev("BETA.DIST(0.5,2,3,TRUE)").as_num(), 0.6875));
        assert!(close(ev("BETA.DIST(0.5,2,3,FALSE)").as_num(), 1.5));
        assert!(close(ev("BETA.DIST(0.7,2,3,TRUE,0,10)").as_num(), 0.02672802999999999));
        assert!(close(ev("BETA.INV(0.6875,2,3)").as_num(), 0.5));
        assert!(close(ev("BETA.DIST(BETA.INV(0.6875,2,3),2,3,TRUE)").as_num(), 0.6875));
        assert!(close(ev("BETA.INV(0.02672802999999999,2,3,0,10)").as_num(), 0.7));
        assert_eq!(ev("BETA.DIST(1.5,2,3,TRUE)"), Val::Err("#NUM!".into()));

        // CHISQ.DIST（累计/密度）、.RT、.INV、.INV.RT
        assert!(close(ev("CHISQ.DIST(10,5,TRUE)").as_num(), 0.924764753853488));
        assert!(close(ev("CHISQ.DIST(10,5,FALSE)").as_num(), 0.02833455534173446));
        assert!(close(ev("CHISQ.DIST.RT(10,5)").as_num(), 0.07523524614651206));
        assert!(close(ev("CHISQ.INV(0.05,5)").as_num(), 1.1454762260617697));
        assert!(close(ev("CHISQ.INV.RT(0.05,5)").as_num(), 11.070497693516348));
        assert!(close(ev("CHISQ.DIST.RT(CHISQ.INV.RT(0.05,5),5)").as_num(), 0.05));
        assert_eq!(ev("CHISQ.DIST(-1,5,TRUE)"), Val::Err("#NUM!".into()));

        // T.DIST（累计/密度）、T.DIST.RT
        assert!(close(ev("T.DIST(2,10,TRUE)").as_num(), 0.9633059826146297));
        assert!(close(ev("T.DIST(2,10,FALSE)").as_num(), 0.06114576632121823));
        assert!(close(ev("T.DIST.RT(2,10)").as_num(), 0.036694017385370224));
        assert!(close(ev("T.DIST(-2,10,TRUE)").as_num(), 0.036694017385370224));
        assert_eq!(ev("T.DIST(2,0,TRUE)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_stats_dist_modern_phase7() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-7;

        // F 分布：累计/密度与右尾互补，逆函数回代
        assert!(close(ev("F.DIST(2,5,10,TRUE)").as_num(), 0.16419495089973873));
        assert!(close(ev("F.DIST(2,5,10,FALSE)").as_num(), 0.16200574218011515));
        assert!(close(ev("F.DIST.RT(2,5,10)").as_num(), 0.8358050491002613));
        assert!(close(ev("F.DIST(2,5,10,TRUE)+F.DIST.RT(2,5,10)").as_num(), 1.0));
        assert!(close(ev("F.DIST(F.INV(0.05,5,10),5,10,TRUE)").as_num(), 0.05));
        assert!(close(ev("F.DIST.RT(F.INV.RT(0.05,5,10),5,10)").as_num(), 0.05));
        assert_eq!(ev("F.DIST(-1,5,10,TRUE)"), Val::Err("#NUM!".into()));

        // t 逆分布：单尾按左尾概率，双尾按两侧总概率（v0.421 修正 T.INV.2T 双尾语义）
        assert!(close(ev("T.DIST(T.INV(0.05,10),10,TRUE)").as_num(), 0.05));
        assert!(close(ev("2*T.DIST.RT(T.INV.2T(0.05,10),10)").as_num(), 0.05));
        assert!(close(ev("T.INV.2T(0.546449,60)").as_num(), 0.606533076));
        assert!(close(ev("T.INV(0.5,10)").as_num(), 0.0));
        assert_eq!(ev("T.INV.2T(1,10)"), Val::Err("#NUM!".into()));

        // 泊松：累计用正则化下不完全 gamma，均值 0 单独处理
        assert!(close(ev("POISSON.DIST(3,4,TRUE)").as_num(), 0.43347012036670884));
        assert!(close(ev("POISSON.DIST(3,4,FALSE)").as_num(), 0.19536681481316456));
        assert_eq!(ev("POISSON.DIST(0,0,TRUE)"), Val::Num(1.0));
        assert_eq!(ev("POISSON.DIST(0,0,FALSE)"), Val::Num(1.0));
        assert_eq!(ev("POISSON.DIST(-1,4,TRUE)"), Val::Err("#NUM!".into()));

        // 二项：累计用不完全 beta 恒等式，p=0/1 不取对数
        assert!(close(ev("BINOM.DIST(3,10,0.4,TRUE)").as_num(), 0.38228060159999994));
        assert!(close(ev("BINOM.DIST(3,10,0.4,FALSE)").as_num(), 0.21499084799999998));
        assert_eq!(ev("BINOM.DIST(0,10,0,TRUE)"), Val::Num(1.0));
        assert_eq!(ev("BINOM.DIST(10,10,1,TRUE)"), Val::Num(1.0));
        assert_eq!(ev("BINOM.DIST(11,10,0.4,TRUE)"), Val::Err("#NUM!".into()));

        // 指数分布用 exp_m1 保小 x 精度；标准正态密度
        assert!(close(ev("EXPON.DIST(2,0.5,TRUE)").as_num(), 0.6321205588285577));
        assert!(close(ev("EXPON.DIST(2,0.5,FALSE)").as_num(), 0.18393972058572117));
        assert_eq!(ev("EXPON.DIST(1,0,TRUE)"), Val::Err("#NUM!".into()));
        assert!(close(ev("NORM.S.DIST(1.5,TRUE)").as_num(), 0.9331927987311419));
        assert!(close(ev("NORM.S.DIST(1.5,FALSE)").as_num(), 0.12951759566589174));
        assert_eq!(ev("NORM.S.DIST(0,TRUE)"), Val::Num(0.5));
    }

    #[test]
    fn eval_stats_dist_ranges_phase8() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-7;

        // 新名别名与旧名同口径；标准正态逆函数回代
        assert!(close(ev("NORM.S.INV(0.9)").as_num(), 1.2815515655446004));
        assert!(close(ev("NORM.S.DIST(NORM.S.INV(0.9),TRUE)").as_num(), 0.9));
        assert_eq!(ev("NORM.S.INV(0)"), Val::Err("#NUM!".into()));
        assert!(close(ev("LOGNORM.INV(0.5,0,1)").as_num(), 1.0));
        assert!(close(ev("LOGNORM.DIST(2,0,1,TRUE)").as_num(), 0.7558914042144173));
        assert!(close(ev("LOGNORM.DIST(2,0,1,FALSE)").as_num(), 0.1568740192789811));
        assert!(close(ev("HYPGEOM.DIST(3,10,5,20)").as_num(), 0.3482972136222903));
        assert!(close(ev("NEGBINOM.DIST(3,2,0.5)").as_num(), 0.125));
        assert_eq!(ev("NEGBINOM.DIST(3,2,1)"), Val::Err("#NUM!".into()));

        // 闭区间概率：用两个 CDF 相减，避免逐项累加
        assert!(close(ev("POISSON.DIST.RANGE(2,4,3)").as_num(), 0.6161149710523163));
        assert!(close(ev("BINOM.DIST.RANGE(10,0.4,2,4)").as_num(), 0.586745856));
        assert_eq!(ev("POISSON.DIST.RANGE(0,0,0)"), Val::Num(1.0));
        assert_eq!(ev("POISSON.DIST.RANGE(4,2,3)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BINOM.DIST.RANGE(10,0.4,2,11)"), Val::Err("#NUM!".into()));

        // 置信区间半宽：正态与 t 双侧分位
        assert!(close(ev("CONFIDENCE.NORM(0.05,2,50)").as_num(), 0.5543615297398712));
        assert!(close(ev("CONFIDENCE.T(0.05,2,10)").as_num(), 1.4307138119051444));
        assert_eq!(ev("CONFIDENCE.T(0.05,2,1)"), Val::Err("#NUM!".into()));
        assert!(close(ev("T.DIST.2T(2,10)").as_num(), 0.07338803477074045));
        assert_eq!(ev("T.DIST.2T(2,0)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_stats_inverse_covariance_phase9() {
        let s = session(vec![
            (0, 0, json!(1), None), (1, 0, json!(2), None), (2, 0, json!(3), None),
            (0, 1, json!(10), None), (1, 1, json!(20), None), (2, 1, json!(30), None),
            (3, 0, json!("x"), None), (3, 1, json!(100), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 新名正态分布与旧名同参同义，FORECAST.LINEAR 复用最小二乘预测。
        assert!(close(ev("NORM.DIST(2,1,2,TRUE)").as_num(), 0.6914624612740131));
        assert!(close(ev("NORM.DIST(2,1,2,FALSE)").as_num(), 0.17603266338214932));
        assert!(close(ev("NORM.INV(0.9,1,2)").as_num(), 3.5631031310892008));
        assert!(close(ev("NORM.DIST(NORM.INV(0.9,1,2),1,2,TRUE)").as_num(), 0.9));
        assert_eq!(ev("NORM.DIST(2,1,0,TRUE)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("NORM.INV(0,1,2)"), Val::Err("#NUM!".into()));
        assert!(close(ev("FORECAST.LINEAR(4,B1:B3,A1:A3)").as_num(), 40.0));

        // 二项逆函数返回累计概率首次达到 alpha 的最小成功次数。
        assert_eq!(ev("BINOM.INV(10,0.4,0.5)"), Val::Num(4.0));
        assert_eq!(ev("CRITBINOM(10,0.4,0.5)"), Val::Num(4.0));
        assert_eq!(ev("BINOM.INV(10,0.4,0.2)"), Val::Num(3.0));
        assert_eq!(ev("BINOM.INV(10,0.4,0)"), Val::Num(0.0));
        assert_eq!(ev("BINOM.INV(10,0.4,1)"), Val::Num(10.0));
        assert_eq!(ev("BINOM.INV(10,0,0.5)"), Val::Num(0.0));
        assert_eq!(ev("BINOM.INV(10,1,0.5)"), Val::Num(10.0));
        assert_eq!(ev("BINOM.INV(10,1.1,0.5)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("BINOM.INV(-1,0.4,0.5)"), Val::Err("#NUM!".into()));

        // 标准化与 Fisher 变换：定义域外报 #NUM!，逆变换在极大 |y| 下仍有限。
        assert_eq!(ev("STANDARDIZE(8,5,3)"), Val::Num(1.0));
        assert_eq!(ev("STANDARDIZE(8,5,0)"), Val::Err("#NUM!".into()));
        assert!(close(ev("FISHER(0.5)").as_num(), 0.5493061443340548));
        assert!(close(ev("FISHERINV(FISHER(0.5))").as_num(), 0.5));
        assert!(close(ev("FISHERINV(1000)").as_num(), 1.0));
        assert_eq!(ev("FISHER(1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FISHER(-1)"), Val::Err("#NUM!".into()));

        // 协方差按成对数字格计算；文本对不参与，样本除以 n-1。
        assert!(close(ev("COVARIANCE.P(A1:A4,B1:B4)").as_num(), 20.0 / 3.0));
        assert_eq!(ev("COVARIANCE.S(A1:A4,B1:B4)"), Val::Num(10.0));
        assert_eq!(ev("COVARIANCE.S(A1:A1,B1:B1)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("COVARIANCE.P(A1:A1,B1:B1)"), Val::Num(0.0));
    }

    #[test]
    fn eval_stats_percentile_rank_phase10() {
        let s = session(vec![
            (0, 0, json!(10), None), (1, 0, json!(20), None),
            (2, 0, json!(20), None), (3, 0, json!(30), None),
            (4, 0, json!(40), None), (5, 0, json!("x"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 新名标准差/方差与旧名同口径，且已进入函数目录。
        assert!(close(ev("VAR.S(A1:A5)").as_num(), 130.0));
        assert!(close(ev("VAR.P(A1:A5)").as_num(), 104.0));
        assert!(close(ev("STDEV.S(A1:A5)").as_num(), 130.0_f64.sqrt()));
        assert!(close(ev("STDEV.P(A1:A5)").as_num(), 104.0_f64.sqrt()));
        assert_eq!(ev("STDEV.S(A1:A1)"), Val::Err("#DIV/0!".into()));

        // INC 使用 (n-1)k；EXC 使用 (n+1)k，1 基位置必须落在 [1,n]。
        assert_eq!(ev("PERCENTILE.INC(A1:A5,0.25)"), Val::Num(20.0));
        assert_eq!(ev("PERCENTILE.EXC(A1:A5,0.5)"), Val::Num(20.0));
        assert_eq!(ev("PERCENTILE.EXC(A1:A5,0.25)"), Val::Num(15.0));
        assert_eq!(ev("QUARTILE.INC(A1:A5,1)"), Val::Num(20.0));
        assert_eq!(ev("QUARTILE.INC(A1:A5,1.9)"), Val::Num(20.0));
        assert_eq!(ev("QUARTILE.EXC(A1:A5,1)"), Val::Num(15.0));
        assert_eq!(ev("QUARTILE.EXC(A1:A5,3)"), Val::Num(35.0));
        assert_eq!(ev("PERCENTILE.EXC(A1:A5,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERCENTILE.EXC(A1:A5,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("QUARTILE.EXC(A1:A5,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("QUARTILE.EXC(A1:A5,4)"), Val::Err("#NUM!".into()));

        // RANK.EQ 取并列最优；RANK.AVG 取并列名次平均，order=1 为升序。
        assert_eq!(ev("RANK.EQ(20,A1:A5)"), Val::Num(3.0));
        assert_eq!(ev("RANK.AVG(20,A1:A5)"), Val::Num(3.5));
        assert_eq!(ev("RANK.EQ(20,A1:A5,1)"), Val::Num(2.0));
        assert_eq!(ev("RANK.AVG(20,A1:A5,1)"), Val::Num(2.5));
        assert_eq!(ev("RANK.AVG(99,A1:A5)"), Val::Err("#N/A".into()));
    }

    #[test]
    fn eval_finance_bonds_depreciation_phase11() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-8;

        // DB：固定率先按三位小数取整；最后一期把账面压到残值。
        assert!(close(ev("DB(100000,10000,5,1)").as_num(), 36900.0));
        assert!(close(ev("DB(100000,10000,5,2)").as_num(), 23283.9));
        assert!(close(ev("DB(100000,10000,5,5)").as_num(), 5853.2181921), "DB5={}", ev("DB(100000,10000,5,5)").as_num());
        assert!(close(ev("DB(100000,10000,5,1,6)").as_num(), 18450.0));
        assert_eq!(ev("DB(100000,10000,5,0)"), Val::Err("#NUM!".into()));

        // VDB：允许切换到直线法；no_switch=1 时只走余额递减，可按小数期截取。
        assert!(close(ev("VDB(100000,10000,5,1,3)").as_num(), 38400.0));
        assert!(close(ev("VDB(100000,10000,5,1,3,0.5)").as_num(), 36000.0));
        assert!(close(ev("VDB(100000,10000,5,1,3,0.5,1)").as_num(), 17100.0));
        assert!(close(ev("VDB(100000,10000,5,0,0.5)").as_num(), 20000.0));
        assert_eq!(ev("VDB(100000,10000,5,2,1)"), Val::Err("#NUM!".into()));

        // 贴现类函数：金额、票息与日计数基期分别校验。
        assert!(close(ev("INTRATE(DATE(2026,1,1),DATE(2027,1,1),10000,11000,0)").as_num(), 0.1));
        assert!(close(ev("DISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,0)").as_num(), 0.0005 * 2.0));
        assert!(close(ev("RECEIVED(DATE(2026,1,1),DATE(2026,7,1),10000,5,0)").as_num(), 10000.0 / (1.0 - 5.0 * 180.0 / 360.0 / 100.0)));
        assert!(close(ev("PRICEDISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,0)").as_num(), 9750.0));
        assert!(close(ev("PRICEDISC(DATE(2026,1,1),DATE(2026,7,1),5,10000,2)").as_num(), 10000.0 * (1.0 - 5.0 * 181.0 / 360.0 / 100.0)));
        assert_eq!(ev("DISC(DATE(2026,7,1),DATE(2026,1,1),5,10000,0)"), Val::Err("#NUM!".into()));

        // 短期国债：≤182 天用 360 天年化，>182 天用 365 天年化。
        assert!(close(ev("TBILLPRICE(DATE(2026,1,1),DATE(2026,7,1),0.05)").as_num(), 100.0 * (1.0 - 0.05 * 181.0 / 360.0)));
        assert!(close(ev("TBILLYIELD(DATE(2026,1,1),DATE(2026,7,1),75)").as_num(), (100.0 / 75.0 - 1.0) * 360.0 / 181.0));
        assert!(close(ev("TBILLEQ(DATE(2026,1,1),DATE(2026,7,1),0.05)").as_num(), 100.0 * 0.05 * 181.0 / (360.0 - 0.05 * 181.0)));
        assert!(close(ev("TBILLPRICE(DATE(2026,1,1),DATE(2027,1,1),0.05)").as_num(), 95.0));
        assert_eq!(ev("TBILLPRICE(DATE(2026,1,1),DATE(2026,1,1),0.05)"), Val::Err("#NUM!".into()));

        assert!(close(ev("RRI(10,1000,2000)").as_num(), 2.0_f64.powf(0.1) - 1.0));
        assert_eq!(ev("RRI(0,1000,2000)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_finance_coupon_accrual_phase12() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-8;

        // 以到期日反推付息日历：结算日落在上一/下一付息日之间。
        assert!(close(ev("COUPPCD(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(),
            ev("DATE(2025,12,31)").as_num()));
        assert!(close(ev("COUPNCD(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(),
            ev("DATE(2026,6,30)").as_num()));
        assert!(close(ev("COUPDAYBS(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(), 135.0));
        assert!(close(ev("COUPDAYSNC(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(), 46.0));
        assert!(close(ev("COUPDAYS(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(), 181.0));
        assert!(close(ev("COUPNUM(DATE(2026,5,15),DATE(2026,12,31),2,1)").as_num(), 2.0));
        assert!(close(ev("COUPPCD(DATE(2026,8,15),DATE(2026,8,31),2,1)").as_num(),
            ev("DATE(2026,2,28)").as_num()));
        assert!(close(ev("COUPNCD(DATE(2026,8,15),DATE(2026,8,31),2,1)").as_num(),
            ev("DATE(2026,8,31)").as_num()));
        assert_eq!(ev("COUPDAYS(DATE(2026,5,15),DATE(2026,12,31),3)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("COUPDAYS(DATE(2027,1,1),DATE(2026,12,31),2)"), Val::Err("#NUM!".into()));

        // 应计利息按实际/实际 A/D；到期一次付息按结算日至到期日年化。
        assert!(close(ev("ACCRINT(DATE(2026,1,1),DATE(2026,6,30),DATE(2026,5,15),0.05,1000,2,1)").as_num(),
            1000.0 * 0.05 * 134.0 / 180.0 / 2.0));
        assert!(close(ev("ACCRINTM(DATE(2026,1,1),DATE(2026,5,15),DATE(2026,12,31),0.05,1000,1)").as_num(),
            1000.0 * 0.05 * 230.0 / 365.0));
        assert!(close(ev("ISPMT(0.1,1,12,100000)").as_num(), -10000.0));
        assert!(close(ev("ISPMT(0.1,12,12,100000)").as_num(), -10000.0 * (1.0 - 0.1 * 11.0 / 12.0)));
        assert!(close(ev("PDURATION(0.1,1000,2000)").as_num(), 2.0_f64.ln() / 1.1_f64.ln()));
        assert_eq!(ev("PDURATION(0,1000,2000)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_finance_bond_price_yield_phase13() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-8;

        // 付息日结算、票息等于收益率时，常规债券价格等于面值。
        let pricev = ev("PRICE(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)");
        assert!(close(pricev.as_num(), 100.0), "PRICE={pricev:?}");
        assert!(close(ev("YIELD(DATE(2026,6,30),DATE(2027,6,30),0.05,100,100,2,0)").as_num(), 0.05));
        // 两期现金流：0.5 年付 2.5，1 年付 102.5；Macaulay duration 按年计。
        let expected_duration = (0.5 * 2.5 / 1.025 + 102.5 / 1.025_f64.powi(2)) / 100.0;
        let actual_duration = ev("DURATION(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)").as_num();
        assert!(close(actual_duration, expected_duration), "DURATION={actual_duration} expected={expected_duration}");
        assert!(close(ev("MDURATION(DATE(2026,6,30),DATE(2027,6,30),0.05,0.05,100,2,0)").as_num(), expected_duration / 1.025));
        // 到期一次付息：YIELDMAT 以投资额为分母，YIELDDISC 以赎回额为分母。
        assert!(close(ev("YIELDMAT(DATE(2026,1,1),DATE(2027,1,1),DATE(2026,1,1),0.1,1000,1100,0)").as_num(), 0.1));
        assert!(close(ev("YIELDDISC(DATE(2026,1,1),DATE(2027,1,1),DATE(2026,1,1),0.1,1000,1100,0)").as_num(), 1.0 / 11.0));

        // 不规则首期：issue=1/15、首付息=7/15，末期按实际月数折算票息。
        let odd = ev("ODDFPRICE(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,1,15),DATE(2026,7,15),0.05,0.05,100,2,1)").as_num();
        assert!(odd.is_finite() && odd > 90.0 && odd < 110.0, "ODDFPRICE={odd}");
        let back = ev("ODDFYIELD(DATE(2026,5,15),DATE(2027,3,31),DATE(2026,1,15),DATE(2026,7,15),0.05,98,100,2,1)").as_num();
        assert!(back.is_finite() && back > -2.0 && back < 2.0, "ODDFYIELD={back}");

        assert!(close(ev("DOLLARDE(1.125,8)").as_num(), 1.015625));
        assert!(close(ev("DOLLARDE(1.5,2)").as_num(), 1.25));
        assert!(close(ev("DOLLARFR(1.125,8)").as_num(), 2.0));
        assert!(close(ev("DOLLARFR(1.5,8)").as_num(), 5.0));
        assert_eq!(ev("DOLLARDE(1.5,0.5)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PRICE(DATE(2026,1,1),DATE(2026,1,1),0.05,0.05,100,2,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("YIELD(DATE(2026,1,1),DATE(2027,1,1),0.05,-1,100,2,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("YIELDMAT(DATE(2026,1,1),DATE(2027,1,1),DATE(2026,1,1),0.1,0,1100,0)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_stats_compatibility_phase14() {
        let s = session(vec![
            (0, 0, json!(1), None), (0, 1, json!(2), None),
            (1, 0, json!(2), None), (1, 1, json!(4), None),
            (2, 0, json!(2), None), (2, 1, json!(4), None),
            (3, 0, json!(4), None), (3, 1, json!(8), None),
            (4, 0, json!(8), None), (4, 1, json!(10), None),
            (0, 2, json!(10), None), (1, 2, json!(true), None),
            (2, 2, json!("5"), None), (3, 2, json!("abc"), None),
            (4, 2, json!(false), None),
            (0, 3, json!(0.25), None), (1, 3, json!(0.75), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-10;

        assert!(close(ev("MODE.SNGL(A1:A5)").as_num(), 2.0));
        assert!(close(ev("PERCENTRANK.INC(A1:A5,3)").as_num(), 0.625));
        assert!(close(ev("PERCENTRANK.INC(A1:A5,3)").as_num(), ev("PERCENTRANK(A1:A5,3)").as_num()));
        assert!(close(ev("PERCENTRANK.EXC(A1:A5,3)").as_num(), 0.416));
        assert!(close(ev("PERCENTRANK.EXC(A1:A5,3,5)").as_num(), 0.41666));
        assert_eq!(ev("PERCENTRANK.INC(A1:A5,1)"), Val::Num(0.0));
        assert_eq!(ev("PERCENTRANK.EXC(A1:A5,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERCENTRANK.EXC(A1:A5,8)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERCENTRANK.EXC(A1:A1,1)"), Val::Err("#NUM!".into()));

        // 直接参数计入数字文本/逻辑；区域只额外计入逻辑，文本与空白忽略。
        assert!(close(ev("AVERAGEA(1,TRUE,\"5\",\"abc\")").as_num(), 7.0 / 3.0));
        assert!(close(ev("AVERAGEA(C1:C5)").as_num(), 11.0 / 3.0));
        assert!(close(ev("MAXA(C1:C5)").as_num(), 10.0));
        assert!(close(ev("MINA(C1:C5)").as_num(), 0.0));
        assert_eq!(ev("AVERAGEA(\"abc\")"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("MAXA(\"abc\")"), Val::Num(0.0));
        assert_eq!(ev("MINA(\"abc\")"), Val::Num(0.0));
        assert_eq!(ev("AVERAGEA(1,1/0)"), Val::Err("#DIV/0!".into()));

        assert!(close(ev("PROB(A1:A2,D1:D2,1,2)").as_num(), 1.75));
        assert_eq!(ev("PROB(A1:A2,D1:D2,3,4)"), Val::Num(0.0));
        assert_eq!(ev("PROB(A1:A2,D1:D2,2,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PROB(A1:A2,D1:D2,0,1)"), Val::Num(0.25));
        assert_eq!(ev("PROB(A1:A2,D1:D2)"), Val::Num(0.25)); // 默认 [0,1]，只含 x=1
        assert_eq!(ev("PROB(1,1.1,0,2)"), Val::Err("#NUM!".into())); // 概率不得超过 1
        assert!(close(ev("COVAR(A1:A5,B1:B5)").as_num(), 6.96));
        assert!(close(ev("PEARSON(A1:A5,B1:B5)").as_num(), ev("CORREL(A1:A5,B1:B5)").as_num()));
        assert_eq!(ev("PEARSON(A1:A5,A1:A5)"), Val::Num(1.0));
        assert_eq!(ev("ISNONTEXT(1)"), Val::Bool(true));
        assert_eq!(ev("ISNONTEXT(\"1\")"), Val::Bool(false));
        assert_eq!(ev("ISNONTEXT(1/0)"), Val::Bool(false));
        assert_eq!(ev("ISNONTEXT(C10)"), Val::Bool(true));
    }

    #[test]
    fn eval_database_aggregate_iso_phase15() {
        let s = session(vec![
            (0, 0, json!("Name"), None), (0, 1, json!("Score"), None), (0, 2, json!("Group"), None),
            (1, 0, json!("Alice"), None), (1, 1, json!(10), None), (1, 2, json!("red"), None),
            (2, 0, json!("Bob"), None), (2, 1, json!(20), None), (2, 2, json!("blue"), None),
            (3, 0, json!("Cara"), None), (3, 1, json!(20), None), (3, 2, json!("red"), None),
            (4, 0, json!("Dan"), None), (4, 1, json!(30), None), (4, 2, json!("blue"), None),
            (0, 4, json!("Group"), None), (1, 4, json!("red"), None),
            (0, 5, json!("Name"), None), (1, 5, json!("B*"), None),
            (0, 6, json!("Group"), None), (0, 7, json!("Score"), None),
            (1, 6, json!("red"), None), (1, 7, json!(">=20"), None),
            (2, 6, json!("blue"), None), (2, 7, json!("<=20"), None),
            (1, 10, json!(10), None), (2, 10, json!(0), Some("=1/0".into())), (3, 10, json!(30), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-10;

        // 数据库：字段名/列号、通配符、多条件 OR 与单记录 DGET。
        assert!(close(ev("DCOUNT(A1:C5,\"Score\",E1:E2)").as_num(), 2.0), "DCOUNT={:?}", ev("DCOUNT(A1:C5,\"Score\",E1:E2)"));
        assert!(close(ev("DCOUNT(A1:C5,2,E1:E2)").as_num(), 2.0));
        assert!(close(ev("DCOUNTA(A1:C5,\"Name\",E1:E2)").as_num(), 2.0));
        assert!(close(ev("DSUM(A1:C5,\"Score\",E1:E2)").as_num(), 30.0));
        assert!(close(ev("DAVERAGE(A1:C5,\"Score\",E1:E2)").as_num(), 15.0));
        assert!(close(ev("DMAX(A1:C5,\"Score\",E1:E2)").as_num(), 20.0));
        assert!(close(ev("DMIN(A1:C5,\"Score\",E1:E2)").as_num(), 10.0));
        assert!(close(ev("DGET(A1:C5,\"Score\",F1:F2)").as_num(), 20.0));
        assert!(close(ev("DAVERAGE(A1:C5,\"Score\",G1:H3)").as_num(), 20.0));
        assert_eq!(ev("DGET(A1:C5,\"Score\",E1:E2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DGET(A1:C5,\"Name\",E1:E2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("DSUM(A1:C5,\"Score\",E1:E2)").as_num(), 30.0);
        assert_eq!(ev("DSUM(A1:C5,\"Missing\",E1:E2)"), Val::Err("#VALUE!".into()));

        // SUBTOTAL：真实空白不计入 COUNT/COUNTA，样本/总体统计分开。
        assert!(close(ev("SUBTOTAL(1,B2:B6)").as_num(), 20.0));
        assert!(close(ev("SUBTOTAL(2,B2:B6)").as_num(), 4.0));
        assert!(close(ev("SUBTOTAL(3,B2:B6)").as_num(), 4.0));
        assert!(close(ev("SUBTOTAL(4,B2:B6)").as_num(), 30.0));
        assert!(close(ev("SUBTOTAL(5,B2:B6)").as_num(), 10.0));
        assert!(close(ev("SUBTOTAL(6,B2:B6)").as_num(), 120000.0));
        // v0.428 修既有缺陷：SUBTOTAL 9/10/11=SUM/VAR/VARP（此前 9/10 误写成 VAR/VARP，
        // 旧断言按错语义锁了自洽期望，属「假绿」案例，与 v0.421 的 T.INV.2T 同型）
        assert!(close(ev("SUBTOTAL(9,B2:B6)").as_num(), 80.0));
        assert!(close(ev("SUBTOTAL(10,B2:B6)").as_num(), 200.0 / 3.0));
        assert!(close(ev("SUBTOTAL(11,B2:B6)").as_num(), 50.0));
        assert_eq!(ev("SUBTOTAL(12,B2:B6)"), Val::Err("#VALUE!".into()));

        // AGGREGATE：options=6 忽略错误；数组形式提供 k。
        assert!(close(ev("AGGREGATE(9,6,K2:K4)").as_num(), 40.0));
        assert_eq!(ev("AGGREGATE(9,0,K2:K4)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("AGGREGATE(14,6,K2:K4,2)").as_num(), 10.0));
        assert!(close(ev("AGGREGATE(15,6,K2:K4,1)").as_num(), 10.0));
        assert!(close(ev("AGGREGATE(16,6,B2:B5,0.5)").as_num(), 20.0), "AGG16={:?}", ev("AGGREGATE(16,6,B2:B5,0.5)"));
        assert_eq!(ev("AGGREGATE(18,6,B2:B5,0.1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("AGGREGATE(15,6,K2:K4)"), Val::Err("#VALUE!".into()));

        // ISO 周：跨年周属于上一 ISO 年；2024-12-30 属于 2025 年第 1 周。
        assert!(close(ev("ISOWEEKNUM(DATE(2026,1,1))").as_num(), 1.0));
        assert!(close(ev("ISOWEEKNUM(DATE(2021,1,1))").as_num(), 53.0));
        assert!(close(ev("ISOWEEKNUM(DATE(2024,12,30))").as_num(), 1.0));
    }

    #[test]
    fn eval_statistical_inference_phase16() {
        let s = session(vec![
            (0, 0, json!(3), None), (1, 0, json!(4), None), (2, 0, json!(5), None),
            (3, 0, json!(8), None), (4, 0, json!(9), None), (5, 0, json!(1), None),
            (6, 0, json!(2), None), (7, 0, json!(4), None), (8, 0, json!(5), None),
            (0, 1, json!(6), None), (1, 1, json!(19), None), (2, 1, json!(3), None),
            (3, 1, json!(2), None), (4, 1, json!(14), None), (5, 1, json!(4), None),
            (6, 1, json!(5), None), (7, 1, json!(17), None), (8, 1, json!(1), None),
            (0, 2, json!(1), None), (1, 2, json!(2), None), (2, 2, json!(3), None),
            (3, 2, json!(4), None), (4, 2, json!(8), None),
            (0, 3, json!(2), None), (1, 3, json!(4), None), (2, 3, json!(4), None),
            (3, 3, json!(8), None), (4, 3, json!(10), None),
            (0, 4, json!(10), None), (1, 4, json!(20), None), (2, 4, json!(30), None),
            (3, 4, json!(20), None), (4, 4, json!(20), None), (5, 4, json!(20), None),
            (0, 6, json!("Alice"), None), (1, 6, json!("Bob"), None), (2, 6, json!("Cara"), None),
            (0, 8, json!(10), None), (0, 9, json!(20), None),
            (1, 8, json!(30), None), (1, 9, json!(40), None),
            (0, 10, json!(6), None), (1, 10, json!(7), None), (2, 10, json!(9), None),
            (3, 10, json!(15), None), (4, 10, json!(21), None),
            (0, 11, json!(20), None), (1, 11, json!(28), None), (2, 11, json!(31), None),
            (3, 11, json!(38), None), (4, 11, json!(40), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-10;

        // A 系列：直接数字文本/逻辑值计入；样本和总体分母分别为 n-1/n。
        assert!(close(ev("VARA(1,2,3,\"4\",TRUE)").as_num(), 1.7));
        assert!(close(ev("VARPA(1,2,3,\"4\",TRUE)").as_num(), 1.36));
        assert!(close(ev("STDEVA(1,2,3,\"4\",TRUE)").as_num(), 1.7_f64.sqrt()));
        assert!(close(ev("STDEVPA(1,2,3,\"4\",TRUE)").as_num(), 1.36_f64.sqrt()));
        assert!(close(ev("VARA(C1:C5)").as_num(), 7.3), "VARA(C1:C5)={:?}", ev("VARA(C1:C5)"));
        assert!(close(ev("VARPA(C1:C5)").as_num(), 5.84));
        assert_eq!(ev("VARA(TRUE)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("STDEVA(NA())"), Val::Err("#N/A".into()));

        // Z.TEST(array,x,[sigma])：1 - Φ((xbar-x)/(σ/√n))；显式 σ 与默认样本 σ 分开验证。
        assert!(close(ev("Z.TEST(C1:C5,3,1)").as_num(), 0.08985624743949992));
        assert!(close(ev("Z.TEST(C1:C5,3)").as_num(), 0.30974843716931055));
        assert_eq!(ev("Z.TEST(C1:C5,3,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("Z.TEST(C6:C6,3,1)"), Val::Err("#N/A".into()));
        assert!(close(ev("Z.TEST(C1:C1,1,1)").as_num(), 0.5));
        assert_eq!(ev("Z.TEST(C1:C1,3)"), Val::Err("#DIV/0!".into()));

        // T.TEST：微软文档成对样例 0.196016；type 2/3 与 F 右尾交叉核对。
        assert!((ev("T.TEST(A1:A9,B1:B9,2,1)").as_num() - 0.196016).abs() < 1e-6, "T paired={:?}", ev("T.TEST(A1:A9,B1:B9,2,1)"));
        assert!((ev("T.TEST(A1:A9,B1:B9,1,1)").as_num() - 0.098008).abs() < 1e-6);
        let t2 = ev("T.TEST(C1:C5,D1:D5,2,2)").as_num();
        let t3 = ev("T.TEST(C1:C5,D1:D5,2,3)").as_num();
        assert!((0.0..=1.0).contains(&t2) && (0.0..=1.0).contains(&t3));
        assert!(close(ev("T.TEST(C1:C5,D1:D5,2,3)").as_num(), t3));
        assert_eq!(ev("T.TEST(C1:C5,D1:D5,3,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("T.TEST(C1:C5,D1:D4,2,1)"), Val::Err("#N/A".into()));

        // F.TEST 只有两参且始终为双尾：2·min(P(F≤f), P(F≥f))。
        let right = ev("F.DIST.RT(7.3/10.8,4,4)").as_num();
        assert!(close(ev("F.TEST(C1:C5,D1:D5)").as_num(), 2.0 * right.min(1.0 - right)));
        assert!(close(ev("F.TEST(K1:K5,L1:L5)").as_num(), 0.6483178467861747));
        assert_eq!(ev("F.TEST(C1:C5,D1:D5,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("F.TEST(C1:C1,D1:D5)"), Val::Err("#DIV/0!".into()));

        // χ²=10、df=2 的右尾概率为 exp(-5)；维度不符或 1×1 报 #N/A。
        assert!(close(ev("CHISQ.TEST(E1:E3,E4:E6)").as_num(), (-5.0_f64).exp()), "CHISQ={:?}", ev("CHISQ.TEST(E1:E3,E4:E6)"));
        assert_eq!(ev("CHISQ.TEST(E1:E3,E4:E5)"), Val::Err("#N/A".into()));
        assert_eq!(ev("CHISQ.TEST(E1:E1,E1:E1)"), Val::Err("#N/A".into()));

        // XMATCH：精确/近似/通配符、反向搜索与二维行优先展平。
        assert!(close(ev("XMATCH(4,A1:A9)").as_num(), 2.0));
        assert!(close(ev("XMATCH(4.5,A1:A9,1)").as_num(), 3.0), "XMATCH next larger={:?}", ev("XMATCH(4.5,A1:A9,1)"));
        assert!(close(ev("XMATCH(9,A1:A9,0,-1)").as_num(), 5.0), "XMATCH reverse={:?}", ev("XMATCH(9,A1:A9,0,-1)"));
        assert!(close(ev("XMATCH(\"B*\",G1:G3,2)").as_num(), 2.0));
        assert!(close(ev("XMATCH(30,I1:J2)").as_num(), 3.0));
        assert_eq!(ev("XMATCH(99,A1:A9)"), Val::Err("#N/A".into()));
        assert_eq!(ev("XMATCH(4,A1:A9,3)"), Val::Err("#VALUE!".into()));

        // Weibull 逆函数：x = β·[-ln(1-p)]^(1/α)。
        assert!(close(ev("WEIBULL.INV(0.5,2,10)").as_num(), 10.0 * std::f64::consts::LN_2.sqrt()));
        assert!(close(ev("WEIBULL.INV(0,2,10)").as_num(), 0.0));
        assert_eq!(ev("WEIBULL.INV(1,2,10)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("WEIBULL.INV(0.5,0,10)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_modern_scalar_phase17() {
        let s = session(vec![
            (0, 0, json!(3), None), (1, 0, json!(4), None), (2, 0, json!(5), None),
            (3, 0, json!(2), None), (4, 0, json!(3), None), (5, 0, json!(4), None),
            (6, 0, json!(5), None), (7, 0, json!(6), None), (8, 0, json!(4), None),
            (9, 0, json!(7), None),
            (0, 1, json!(2), None), (1, 1, json!(3), None), (2, 1, json!(9), None),
            (3, 1, json!(1), None), (4, 1, json!(8), None), (5, 1, json!(7), None),
            (6, 1, json!(5), None),
            (0, 2, json!(6), None), (1, 2, json!(5), None), (2, 2, json!(11), None),
            (3, 2, json!(7), None), (4, 2, json!(5), None), (5, 2, json!(4), None),
            (6, 2, json!(4), None),
            (0, 3, json!(10), None), (1, 3, json!(20), None), (2, 3, json!(30), None),
            (3, 3, json!(40), None),
            (0, 4, json!(1), None), (1, 4, json!("9"), None), (2, 4, json!(true), None),
            (3, 4, json!(3), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-10;

        assert!(close(ev("SUM(D1:D4)").as_num(), 100.0), "SUM={:?}", ev("SUM(D1:D4)"));
        assert!(close(ev("PERCENTOF(10,100)").as_num(), 0.1), "scalar={:?}", ev("PERCENTOF(10,100)"));
        assert!(close(ev("PERCENTOF(D1:D2,D1:D4)").as_num(), 0.3), "range={:?}", ev("PERCENTOF(D1:D2,D1:D4)"));
        assert!(close(ev("PERCENTOF(D1:D4,D1:D4)").as_num(), 1.0));
        assert_eq!(ev("PERCENTOF(D1:D2,D10:D10)"), Val::Err("#DIV/0!".into()));

        assert_eq!(ev("SINPI(0.5)"), Val::Num(1.0));
        assert_eq!(ev("SINPI(1)"), Val::Num(0.0));
        assert!(close(ev("SINPI(-0.25)").as_num(), -std::f64::consts::FRAC_1_SQRT_2));
        assert_eq!(ev("COSPI(1)"), Val::Num(-1.0));
        assert_eq!(ev("COSPI(0.5)"), Val::Num(0.0));
        assert!(close(ev("COSPI(0.25)").as_num(), std::f64::consts::FRAC_1_SQRT_2));
        assert_eq!(ev("TANPI(0.25)"), Val::Num(1.0));
        assert_eq!(ev("TANPI(1)"), Val::Num(0.0));
        assert_eq!(ev("TANPI(0.5)"), Val::Err("#NUM!".into()));

        assert_eq!(ev("COMBINA(4,3)"), Val::Num(20.0));
        assert_eq!(ev("COMBINA(10,3)"), Val::Num(220.0));
        assert_eq!(ev("COMBINA(0,0)"), Val::Num(1.0));
        assert_eq!(ev("COMBINA(3.9,2.9)"), Val::Num(6.0));
        assert_eq!(ev("COMBINA(2,3)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERMUTATIONA(3,2)"), Val::Num(9.0));
        assert_eq!(ev("PERMUTATIONA(2,2)"), Val::Num(4.0));
        assert_eq!(ev("PERMUTATIONA(0,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PERMUTATIONA(3,4)"), Val::Err("#NUM!".into()));

        assert!(close(ev("STEYX(B1:B7,C1:C7)").as_num(), 3.3057189502100415));
        assert_eq!(ev("STEYX(B1:B6,C1:C7)"), Val::Err("#N/A".into()));
        assert_eq!(ev("STEYX(B1:B2,C1:C2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("STEYX(B1:B4,B1:B4)"), Val::Num(0.0));

        assert!(close(ev("SKEW.P(A1:A10)").as_num(), 0.303193339354144));
        assert!(close(ev("SKEW.P(1,\"9\",TRUE)").as_num(), std::f64::consts::FRAC_1_SQRT_2));
        assert_eq!(ev("SKEW.P(E1:E4)"), Val::Err("#DIV/0!".into())); // 区域中的文本/逻辑忽略，只剩 1 和 3
        assert_eq!(ev("SKEW.P(1,1,1)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("KURT.P(A1:A10)").as_num(), -0.63132100690577));
        assert!(close(ev("KURT.P(1,2,3,4)").as_num(), -1.36));
        assert_eq!(ev("KURT.P(1,1,1,1)"), Val::Err("#DIV/0!".into()));

        assert_eq!(ev("ENCODEURL(\"http://contoso.sharepoint.com/Finance/Profit 和遗失 Statement.xlsx\")"),
            Val::Str("http%3A%2F%2Fcontoso.sharepoint.com%2FFinance%2FProfit%20%E5%92%8C%E9%81%97%E5%A4%B1%20Statement.xlsx".into()));
        assert_eq!(ev("ENCODEURL(\"a b/中\")"), Val::Str("a%20b%2F%E4%B8%AD".into()));
        assert_eq!(ev("ENCODEURL(NA())"), Val::Err("#N/A".into()));
        assert_eq!(ev("SINPI(1,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("COMBINA(-1,2)"), Val::Err("#NUM!".into()));
    }

    #[test]
    fn eval_database_completion_phase18() {
        let s = session(vec![
            (0, 0, json!("Name"), None), (0, 1, json!("Score"), None), (0, 2, json!("Group"), None),
            (1, 0, json!("Alice"), None), (1, 1, json!(10), None), (1, 2, json!("red"), None),
            (2, 0, json!("Bob"), None), (2, 1, json!(20), None), (2, 2, json!("blue"), None),
            (3, 0, json!("Cara"), None), (3, 1, json!(20), None), (3, 2, json!("red"), None),
            (4, 0, json!("Dan"), None), (4, 1, json!(30), None), (4, 2, json!("blue"), None),
            (0, 4, json!("Group"), None), (1, 4, json!("red"), None),
            (0, 5, json!("Name"), None), (1, 5, json!("B*"), None),
            (0, 6, json!("Group"), None), (1, 6, json!("green"), None),
            (0, 7, json!(10), None), (1, 7, json!(20), None), (2, 7, json!(30), None),
            (3, 7, json!(20), None), (4, 7, json!(20), None), (5, 7, json!(20), None),
            (0, 8, json!(1), None), (1, 8, json!(2), None), (2, 8, json!(3), None),
            (3, 8, json!(4), None), (4, 8, json!(8), None),
            (0, 9, json!(2), None), (1, 9, json!(4), None), (2, 9, json!(4), None),
            (3, 9, json!(8), None), (4, 9, json!(10), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-10;

        // 数据库族收尾：red 命中 10/20；B* 命中单条 20；green 无命中。
        assert!(close(ev("DPRODUCT(A1:C5,\"Score\",E1:E2)").as_num(), 200.0));
        assert!(close(ev("DVAR(A1:C5,\"Score\",E1:E2)").as_num(), 50.0));
        assert!(close(ev("DVARP(A1:C5,\"Score\",E1:E2)").as_num(), 25.0));
        assert!(close(ev("DSTDEV(A1:C5,\"Score\",E1:E2)").as_num(), 50.0_f64.sqrt()));
        assert!(close(ev("DSTDEVP(A1:C5,\"Score\",E1:E2)").as_num(), 5.0));
        assert!(close(ev("DPRODUCT(A1:C5,2,E1:E2)").as_num(), 200.0));
        assert!(close(ev("DPRODUCT(A1:C5,\"Score\",F1:F2)").as_num(), 20.0));
        assert_eq!(ev("DVAR(A1:C5,\"Score\",F1:F2)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("DVARP(A1:C5,\"Score\",F1:F2)").as_num(), 0.0));
        assert_eq!(ev("DSTDEV(A1:C5,\"Score\",F1:F2)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("DSTDEVP(A1:C5,\"Score\",F1:F2)").as_num(), 0.0));
        assert!(close(ev("DPRODUCT(A1:C5,\"Score\",G1:G2)").as_num(), 0.0));
        assert_eq!(ev("DVAR(A1:C5,\"Score\",G1:G2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("DVARP(A1:C5,\"Score\",G1:G2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("DSTDEV(A1:C5,\"Score\",G1:G2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("DSTDEVP(A1:C5,\"Score\",G1:G2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("DPRODUCT(A1:C5,\"Missing\",E1:E2)"), Val::Err("#VALUE!".into()));

        // 统计兼容旧名：与新版同名同参同义，错误码一致。
        assert_eq!(ev("BETAINV(0.5,2,3)"), ev("BETA.INV(0.5,2,3)"));
        assert_eq!(ev("BETAINV(0.25,2,3,0,2)"), ev("BETA.INV(0.25,2,3,0,2)"));
        assert_eq!(ev("BETAINV(0,2,3)"), Val::Err("#NUM!".into()));
        assert!(close(ev("ZTEST(B2:B5,20,5)").as_num(), 0.5));
        assert_eq!(ev("ZTEST(H10:H10,20,5)"), Val::Err("#N/A".into()));
        assert_eq!(ev("TTEST(I1:I5,J1:J5,2,1)"), ev("T.TEST(I1:I5,J1:J5,2,1)"));
        assert_eq!(ev("TTEST(I1:I4,J1:J5,2,1)"), Val::Err("#N/A".into()));
        assert_eq!(ev("FTEST(I1:I5,J1:J5)"), ev("F.TEST(I1:I5,J1:J5)"));
        assert_eq!(ev("FTEST(I1:I5,J1:J5,2)"), Val::Err("#VALUE!".into()));
        assert!(close(ev("CHITEST(H1:H3,H4:H6)").as_num(), (-5.0_f64).exp()));
        assert_eq!(ev("CHITEST(H1:H3,H4:H5)"), Val::Err("#N/A".into()));
    }

    /// v0.421：兼容旧名（TINV/FINV/GAMMALN.PRECISE/CONCATENATE）、逻辑常量、
    /// 到期日债券 PRICEMAT、法式折旧 AMORLINC/AMORDEGRC 与单位换算 CONVERT。
    #[test]
    fn eval_compat_phase19() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // 逻辑常量：无参返回布尔，带参 #VALUE!；裸字面量不受影响。
        assert_eq!(ev("TRUE()"), Val::Bool(true));
        assert_eq!(ev("FALSE()"), Val::Bool(false));
        assert_eq!(ev("TRUE(1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FALSE(0)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("IF(TRUE(),1,2)"), Val::Num(1.0));
        assert_eq!(ev("TRUE"), Val::Bool(true));

        // CONCATENATE：目录补注册后与 CONCAT 同义（数字/逻辑按文本转换拼接）。
        assert_eq!(ev("CONCATENATE(\"a\",1,TRUE)"), Val::Str("a1TRUE".into()));
        assert_eq!(ev("CONCATENATE(\"x\",\"y\")"), Val::Str("xy".into()));

        // 统计兼容旧名：TINV=双尾 t 反函数、FINV=F 右尾反函数、GAMMALN.PRECISE=GAMMALN。
        assert_eq!(ev("TINV(0.054644927,10)"), ev("T.INV.2T(0.054644927,10)"));
        assert!(close(ev("2.0*T.DIST.RT(TINV(0.054644927,10),10)").as_num(), 0.054644927));
        assert_eq!(ev("FINV(0.4,4,6)"), ev("F.INV.RT(0.4,4,6)"));
        assert_eq!(ev("TINV(0,10)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FINV(-0.1,4,6)"), Val::Err("#NUM!".into()));
        assert!(close(ev("GAMMALN.PRECISE(4)").as_num(), 6.0f64.ln()));
        assert_eq!(ev("GAMMALN.PRECISE(0)"), Val::Err("#NUM!".into()));

        // PRICEMAT 微软样例（basis 0 省略与显式一致）：到期现金流贴现后扣除应计利息。
        // 公式精确值 99.9844989，微软文档显示 99.984497（6 位小数显示舍入差 1.9e-6），
        // 结构性偏差（如日数差一天）量级为 1e-2，故用 2e-6 容差。
        let pricemat = ev("PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061)").as_num();
        assert!((pricemat - 99.984497).abs() < 2e-6, "PRICEMAT sample = {pricemat}");
        let pricemat0 = ev("PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0)").as_num();
        assert!((pricemat0 - pricemat).abs() < 1e-12);
        assert_eq!(ev("PRICEMAT(DATE(2008,4,13),DATE(2008,2,15),DATE(2007,11,11),0.061,0.061)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2008,2,20),0.061,0.061)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),-0.06,0.06)"), Val::Err("#NUM!".into()));

        // AMORLINC 微软样例：首期按 134/366 折算、中间满额、末期补齐、超寿命期 0。
        assert!(close(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,0,0.15,1)").as_num(), 360.0 * 134.0 / 366.0));
        assert!(close(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)").as_num(), 360.0));
        assert!(close(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,6,0.15,1)").as_num(), 2100.0 - 360.0 * 134.0 / 366.0 - 5.0 * 360.0));
        assert!(close(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,7,0.15,1)").as_num(), 0.0));
        assert_eq!(ev("AMORLINC(2400,DATE(2008,12,31),DATE(2008,8,19),300,1,0.15,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("AMORLINC(-1,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),2500,1,0.15,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0,1)"), Val::Err("#NUM!".into()));

        // AMORDEGRC 微软样例（寿命 6.67 年 → 系数 2.5，r=0.375）：首期 330、满期 776/485。
        assert!(close(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,0,0.15,1)").as_num(), 330.0));
        assert!(close(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)").as_num(), 776.0));
        assert!(close(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,2,0.15,1)").as_num(), 485.0));
        // 倒数第二期与最后一期对半分摊剩余可折旧额，其后各期为 0。
        assert!(close(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,6,0.15,1)").as_num(), 158.0));
        assert_eq!(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,7,0.15,1)"), Val::Num(0.0));
        // 微软系数表：寿命 0~3 与 4~5 年之间 #NUM!；3~4 年 1.5、5~6 年 2 可正常计算。
        assert_eq!(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.5,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,2/9,1)"), Val::Err("#NUM!".into()));
        assert!(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,1/3,1)").as_num().is_finite());
        assert!(ev("AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,1/5.5,1)").as_num().is_finite());

        // CONVERT：质量/长度/时间/面积/信息与温度换算，未知单位与跨维度 #N/A。
        assert!(close(ev("CONVERT(1,\"lbm\",\"kg\")").as_num(), 0.45359237));
        assert!(close(ev("CONVERT(100,\"km\",\"mi\")").as_num(), 62.13711922373337));
        assert!(close(ev("CONVERT(1,\"mi\",\"km\")").as_num(), 1.609344));
        assert!(close(ev("CONVERT(1,\"day\",\"hr\")").as_num(), 24.0));
        assert!(close(ev("CONVERT(1,\"km2\",\"ha\")").as_num(), 100.0));
        assert!(close(ev("CONVERT(0,\"C\",\"F\")").as_num(), 32.0));
        assert!(close(ev("CONVERT(100,\"C\",\"F\")").as_num(), 212.0));
        assert!(close(ev("CONVERT(1,\"K\",\"C\")").as_num(), -272.15));
        assert!(close(ev("CONVERT(64,\"bit\",\"byte\")").as_num(), 8.0));
        assert_eq!(ev("CONVERT(1,\"m\",\"s\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CONVERT(1,\"foo\",\"m\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CONVERT(1,\"mi\",\"kmi\")"), Val::Err("#N/A".into()));
    }

    /// v0.422：B 族字节文本（LENB/LEFTB/RIGHTB/MIDB/REPLACEB/FINDB/SEARCHB）、
    /// ECMA.CEILING 与 ODDLPRICE/ODDLYIELD。字节模型：CJK 区段 2 字节、其余 1 字节；
    /// 部分字节按 Excel/LO 惯例以半角空格呈现；ODDL 公式经微软官方样例核对。
    #[test]
    fn eval_text_bytes_oddl_phase20() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // LENB：汉字/全角 2 字节、ASCII 1 字节
        assert_eq!(ev("LENB(\"東京都\")"), Val::Num(6.0));
        assert_eq!(ev("LENB(\"AB日本\")"), Val::Num(6.0));
        assert_eq!(ev("LENB(\"abc\")"), Val::Num(3.0));
        assert_eq!(ev("LENB(\"\")"), Val::Num(0.0));
        assert_eq!(ev("LENB(\"\u{3000}\")"), Val::Num(2.0));
        assert_eq!(ev("LENB(\"Ａ\")"), Val::Num(2.0));

        // LEFTB：完整字符优先，半字节以空格呈现
        assert_eq!(ev("LEFTB(\"東京都\",4)"), Val::Str("東京".into()));
        assert_eq!(ev("LEFTB(\"東京都\",3)"), Val::Str("東 ".into()));
        assert_eq!(ev("LEFTB(\"東京都\",1)"), Val::Str(" ".into()));
        assert_eq!(ev("LEFTB(\"東京都\",0)"), Val::Str("".into()));
        // 缺省 num_bytes=1：双字节字符的半个字节 → 空格
        assert_eq!(ev("LEFTB(\"東京都\")"), Val::Str(" ".into()));
        assert_eq!(ev("LEFTB(\"東京都\",99)"), Val::Str("東京都".into()));
        // RIGHTB：从右取完整字符，半字节以空格顶替
        assert_eq!(ev("RIGHTB(\"東京都\",4)"), Val::Str("京都".into()));
        assert_eq!(ev("RIGHTB(\"東京都\",3)"), Val::Str(" 都".into()));
        assert_eq!(ev("RIGHTB(\"東京都\",1)"), Val::Str(" ".into()));
        // MIDB：字节窗内只保留完整字符
        assert_eq!(ev("MIDB(\"東京都\",1,4)"), Val::Str("東京".into()));
        assert_eq!(ev("MIDB(\"東京都\",3,2)"), Val::Str("京".into()));
        assert_eq!(ev("MIDB(\"AB日本\",3,2)"), Val::Str("日".into()));
        assert_eq!(ev("MIDB(\"東京都\",2,2)"), Val::Str("  ".into()));
        assert_eq!(ev("MIDB(\"東京都\",20,4)"), Val::Str("".into()));
        assert_eq!(ev("MIDB(\"東京都\",0,4)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MIDB(\"東京都\",1,-1)"), Val::Err("#VALUE!".into()));
        // REPLACEB：字节窗替换，窗界半字节补空格；越界 #VALUE!
        assert_eq!(ev("REPLACEB(\"東京都\",3,2,\"X\")"), Val::Str("東X都".into()));
        assert_eq!(ev("REPLACEB(\"动态数据\",1,4,\"超\")"), Val::Str("超数据".into()));
        assert_eq!(ev("REPLACEB(\"東京都\",1,1,\"X\")"), Val::Str("X 京都".into()));
        assert_eq!(ev("REPLACEB(\"東京都\",7,2,\"X\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REPLACEB(\"東京都\",1,9,\"X\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REPLACEB(\"東京都\",1,-1,\"X\")"), Val::Err("#VALUE!".into()));
        // FINDB：字节位置、区分大小写、start 越界 #VALUE!
        assert_eq!(ev("FINDB(\"爱好者\",\"电脑爱好者\")"), Val::Num(5.0));
        assert_eq!(ev("FINDB(\"京\",\"東京都\",2)"), Val::Num(3.0));
        assert_eq!(ev("FINDB(\"都\",\"東京都\",5)"), Val::Num(5.0));
        assert_eq!(ev("FINDB(\"a\",\"ABC\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FINDB(\"京\",\"東京都\",7)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FINDB(\"京\",\"東京都\",0)"), Val::Err("#VALUE!".into()));
        // SEARCHB：不区分大小写
        assert_eq!(ev("SEARCHB(\"B\",\"abc\")"), Val::Num(2.0));
        assert_eq!(ev("SEARCHB(\"x\",\"abc\")"), Val::Err("#VALUE!".into()));

        // ECMA.CEILING：ECMA-376 语义的 CEILING，与 CEILING 同义
        // （负数+正 significance 朝零、负数+负 significance 远离零，微软 CEILING 样例口径）
        assert_eq!(ev("ECMA.CEILING(2.1)"), Val::Num(3.0));
        assert_eq!(ev("ECMA.CEILING(-2.5,1)"), Val::Num(-2.0));
        assert_eq!(ev("ECMA.CEILING(-2.5,-2)"), Val::Num(-4.0));
        assert_eq!(ev("ECMA.CEILING(7,5)"), Val::Num(10.0));
        assert_eq!(ev("ECMA.CEILING(1,0)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("ECMA.CEILING(-2.5,-2)"), ev("CEILING(-2.5,-2)"));

        // ODDLPRICE 微软官方样例（DAX 文档 15 位全精度 99.8782860147213）
        let oddlp = ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,2,0)").as_num();
        assert!(close(oddlp, 99.8782860147213), "ODDLPRICE sample = {oddlp}");
        // basis 省略默认 0，与显式 0 一致
        let oddlp0 = ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,2)").as_num();
        assert!(close(oddlp0, oddlp));
        // ODDLYIELD 微软官方样例：0.045192235629169（文档显示 0.04519 / 4.52%）
        let oddlv = ev("ODDLYIELD(DATE(2008,4,20),DATE(2008,6,15),DATE(2007,12,24),0.0375,99.875,100,2,0)").as_num();
        assert!(close(oddlv, 0.045192235629169), "ODDLYIELD sample = {oddlv}");
        // 日期条件 maturity > settlement > last_interest、rate/yld/pr/red/freq 边界
        assert_eq!(ev("ODDLPRICE(DATE(2008,6,15),DATE(2008,2,7),DATE(2007,10,15),0.0375,0.0405,100,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2008,2,20),0.0375,0.0405,100,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLYIELD(DATE(2008,4,20),DATE(2008,6,15),DATE(2008,4,20),0.0375,99.875,100,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),-0.01,0.0405,100,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,-0.01,100,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,0,2,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),0.0375,0.0405,100,3,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("ODDLYIELD(DATE(2008,4,20),DATE(2008,6,15),DATE(2007,12,24),0.0375,0,100,2,0)"), Val::Err("#NUM!".into()));
    }

    /// v0.423：ASC/JIS/DBCS 全半角、BAHTTEXT、PHONETIC、USDOLLAR、EUROCONVERT 与 REGEX 族。
    #[test]
    fn eval_text_locale_phase21() {
        let s = session(vec![]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // ASC：全角拉丁/数字/符号 −0xFEE0，全角空格→半角空格（微软样例）
        assert_eq!(ev("ASC(\"ＥＸＣＥＬ\")"), Val::Str("EXCEL".into()));
        assert_eq!(ev("ASC(\"１２３\")"), Val::Str("123".into()));
        assert_eq!(ev("ASC(\"　\")"), Val::Str(" ".into()));
        assert_eq!(ev("ASC(\"＃＄％\")"), Val::Str("#$%".into()));
        // ASC：片假名→半角片假名；濁音/半濁音拆记号；无半角形式保留
        assert_eq!(ev("ASC(\"カタカナ\")"), Val::Str("ｶﾀｶﾅ".into()));
        assert_eq!(ev("ASC(\"ガ\")"), Val::Str("ｶﾞ".into()));
        assert_eq!(ev("ASC(\"パ\")"), Val::Str("ﾊﾟ".into()));
        assert_eq!(ev("ASC(\"ヴ\")"), Val::Str("ｳﾞ".into()));
        assert_eq!(ev("ASC(\"ヶ\")"), Val::Str("ｹ".into()));
        assert_eq!(ev("ASC(\"、\")"), Val::Str("､".into()));
        assert_eq!(ev("ASC(\"ー\")"), Val::Str("ｰ".into()));
        assert_eq!(ev("ASC(\"漢字\")"), Val::Str("漢字".into()));

        // JIS/DBCS：半角→全角（含 ゛゜序列合并为濁音/半濁音）
        assert_eq!(ev("JIS(\"EXCEL\")"), Val::Str("ＥＸＣＥＬ".into()));
        assert_eq!(ev("JIS(\"123\")"), Val::Str("１２３".into()));
        assert_eq!(ev("JIS(\" \")"), Val::Str("\u{3000}".into()));
        assert_eq!(ev("JIS(\"ｶﾞ\")"), Val::Str("ガ".into()));
        assert_eq!(ev("JIS(\"ﾊﾟ\")"), Val::Str("パ".into()));
        assert_eq!(ev("JIS(\"ｳﾞ\")"), Val::Str("ヴ".into()));
        assert_eq!(ev("JIS(\"､\")"), Val::Str("、".into()));
        assert_eq!(ev("DBCS(\"EXCEL\")"), ev("JIS(\"EXCEL\")"));
        // 全半角往返无损（濁音拆合闭环）
        assert_eq!(ev("JIS(ASC(\"カタカナガパヴ\"))"), Val::Str("カタカナガパヴ".into()));

        // BAHTTEXT：微软样例与整数/萨当/负数/边界
        assert_eq!(ev("BAHTTEXT(1234)"), Val::Str("หนึ่งพันสองร้อยสามสิบสี่บาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(0)"), Val::Str("ศูนย์บาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(21.25)"), Val::Str("ยี่สิบเอ็ดบาทยี่สิบห้าสตางค์".into()));
        assert_eq!(ev("BAHTTEXT(-15.5)"), Val::Str("ลบสิบห้าบาทห้าสิบสตางค์".into()));
        assert_eq!(ev("BAHTTEXT(0.5)"), Val::Str("ห้าสิบสตางค์".into()));
        assert_eq!(ev("BAHTTEXT(1.999)"), Val::Str("สองบาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(-0.001)"), Val::Str("ศูนย์บาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(101)"), Val::Str("หนึ่งร้อยเอ็ดบาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(11000000)"), Val::Str("สิบเอ็ดล้านบาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(1000000000000)"), Val::Str("หนึ่งล้านล้านบาทถ้วน".into()));
        assert_eq!(ev("BAHTTEXT(\"abc\")"), Val::Err("#VALUE!".into()));

        // PHONETIC：无注音数据返回文本本身，数字文本化
        assert_eq!(ev("PHONETIC(\"東京都\")"), Val::Str("東京都".into()));
        assert_eq!(ev("PHONETIC(123)"), Val::Str("123".into()));
        assert_eq!(ev("PHONETIC(\"a\",\"b\")"), Val::Err("#VALUE!".into()));

        // USDOLLAR：DOLLAR 固定美元版
        assert_eq!(ev("USDOLLAR(1)"), Val::Str("$1.00".into()));
        assert_eq!(ev("USDOLLAR(1234.567)"), Val::Str("$1,234.57".into()));
        assert_eq!(ev("USDOLLAR(-1234.567,1)"), Val::Str("($1,234.6)".into()));

        // EUROCONVERT：固定汇率、显示位舍入、full_precision、三角精度、错误码
        assert!(close(ev("EUROCONVERT(1.47,\"EUR\",\"FRF\")").as_num(), 9.64));
        assert!(close(ev("EUROCONVERT(1.47,\"EUR\",\"FRF\",TRUE)").as_num(), 9.6425679));
        assert!(close(ev("EUROCONVERT(1,\"FRF\",\"DEM\")").as_num(), 0.3));
        assert!(close(ev("EUROCONVERT(1,\"FRF\",\"DEM\",TRUE,3)").as_num(), 0.29728616));
        assert!(close(ev("EUROCONVERT(1,\"EUR\",\"DEM\",FALSE,3)").as_num(), 1.96));
        assert!(close(ev("EUROCONVERT(5,\"FRF\",\"FRF\")").as_num(), 5.0));
        assert!(close(ev("EUROCONVERT(100,\"EUR\",\"ITL\")").as_num(), 193627.0));
        assert_eq!(ev("EUROCONVERT(1,\"EUR\",\"USD\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("EUROCONVERT(1,\"frf\",\"dem\")"), ev("EUROCONVERT(1,\"FRF\",\"DEM\")"));
        assert_eq!(ev("EUROCONVERT(1,\"EUR\",\"DEM\",FALSE,2)"), Val::Err("#VALUE!".into()));

        // REGEXTEST：存在匹配 TRUE、大小写 0 区分（默认）/1 不区分、非法模式 #VALUE!
        assert_eq!(ev("REGEXTEST(\"alfalfa\",\"a\")"), Val::Bool(true));
        assert_eq!(ev("REGEXTEST(\"alfalfa\",\"[A-Z]\")"), Val::Bool(false));
        assert_eq!(ev("REGEXTEST(\"alfalfa\",\"[A-Z]\",1)"), Val::Bool(true));
        assert_eq!(ev("REGEXTEST(\"alfalfa\",\"[A-Z]\",0)"), Val::Bool(false));
        assert_eq!(ev("REGEXTEST(\"alfalfa\",\"(\")"), Val::Err("#VALUE!".into()));

        // REGEXEXTRACT：首个匹配、单匹配数组降级、捕获组、无匹配 #N/A
        assert_eq!(ev("REGEXEXTRACT(\"DylanWilliams\",\"[A-Z][a-z]+\")"), Val::Str("Dylan".into()));
        assert_eq!(ev("REGEXEXTRACT(\"Dylan\",\"[A-Z][a-z]+\",1)"), Val::Str("Dylan".into()));
        assert_eq!(ev("REGEXEXTRACT(\"DylanWilliams\",\"[A-Z][a-z]+\",1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REGEXEXTRACT(\"DylanWilliams\",\"([A-Z][a-z]+)\",2)"), Val::Str("Dylan".into()));
        assert_eq!(ev("REGEXEXTRACT(\"DylanWilliams\",\"([A-Z][a-z]+)([A-Z][a-z]+)\",2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REGEXEXTRACT(\"abc\",\"[0-9]+\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("REGEXEXTRACT(\"alfalfa\",\"[A-Z]\",0,1)"), Val::Str("a".into()));

        // REGEXREPLACE：微软样例 $n 引用、全部/第 n/倒数第 n、超界原样、大小写开关
        assert_eq!(ev("REGEXREPLACE(\"SoniaBrown\",\"([A-Z][a-z]+)([A-Z][a-z]+)\",\"$2, $1\")"), Val::Str("Brown, Sonia".into()));
        assert_eq!(ev("REGEXREPLACE(\"Sonia Rees(378) 555-4195\",\"[0-9]+-\",\"***-\")"), Val::Str("Sonia Rees(378) ***-4195".into()));
        assert_eq!(ev("REGEXREPLACE(\"a-b-c\",\"-\",\"+\")"), Val::Str("a+b+c".into()));
        assert_eq!(ev("REGEXREPLACE(\"a-b-c\",\"-\",\"+\",2)"), Val::Str("a-b+c".into()));
        assert_eq!(ev("REGEXREPLACE(\"a-b-c\",\"-\",\"+\",-1)"), Val::Str("a-b+c".into()));
        assert_eq!(ev("REGEXREPLACE(\"a-b-c\",\"-\",\"+\",9)"), Val::Str("a-b-c".into()));
        assert_eq!(ev("REGEXREPLACE(\"ABC\",\"b\",\"x\",0,1)"), Val::Str("AxC".into()));
        assert_eq!(ev("REGEXREPLACE(\"ABC\",\"b\",\"x\")"), Val::Str("ABC".into()));
    }

    /// v0.424：INFO / HYPERLINK / MDETERM / FILTERXML / WEBSERVICE 桩与 Cube 族 #N/A 桩。
    #[test]
    fn eval_info_matrix_web_phase22() {
        let s = session(vec![
            // 2x2：det = -2
            (0, 0, json!(1), None), (0, 1, json!(2), None),
            (1, 0, json!(3), None), (1, 1, json!(4), None),
            // 3x3：det = -3
            (4, 0, json!(1), None), (4, 1, json!(2), None), (4, 2, json!(3), None),
            (5, 0, json!(4), None), (5, 1, json!(5), None), (5, 2, json!(6), None),
            (6, 0, json!(7), None), (6, 1, json!(8), None), (6, 2, json!(10), None),
            // 奇异 2x2
            (0, 4, json!(1), None), (0, 5, json!(2), None),
            (1, 4, json!(2), None), (1, 5, json!(4), None),
            // 含空格的 2x2（E5 缺失）
            (4, 4, json!(1), None), (4, 5, json!(2), None),
            (5, 5, json!(4), None),
            // 含文本的 2x2
            (0, 7, json!("a"), None), (0, 8, json!(2), None),
            (1, 7, json!(3), None), (1, 8, json!(4), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;

        // INFO：七类键与未知键
        assert_eq!(ev("INFO(\"recalc\")"), Val::Str("Automatic".into()));
        assert_eq!(ev("INFO(\"release\")"), Val::Str("16.0".into()));
        assert_eq!(ev("INFO(\"directory\")"), Val::Str("/".into()));
        assert_eq!(ev("INFO(\"origin\")"), Val::Str("$A$1".into()));
        assert_eq!(ev("INFO(\"numfile\")"), Val::Num(1.0));
        assert_eq!(ev("INFO(\"system\")"), Val::Str(if cfg!(target_os = "macos") { "mac".into() } else { "pcdos".into() }));
        assert!(matches!(ev("INFO(\"OSVERSION\")"), Val::Str(v) if !v.is_empty()));
        assert_eq!(ev("INFO(\"bogus\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("INFO(\"memavail\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("INFO()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("INFO(NA())"), Val::Err("#N/A".into()));

        // HYPERLINK：无 friendly_name 显示链接文本（布尔大写），有则显示该值本身
        assert_eq!(ev("HYPERLINK(\"http://x.com\")"), Val::Str("http://x.com".into()));
        assert_eq!(ev("HYPERLINK(\"http://x.com\",\"Click\")"), Val::Str("Click".into()));
        assert_eq!(ev("HYPERLINK(\"http://x.com\",5)"), Val::Num(5.0));
        assert_eq!(ev("HYPERLINK(1)"), Val::Str("1".into()));
        assert_eq!(ev("HYPERLINK(1.5)"), Val::Str("1.5".into()));
        assert_eq!(ev("HYPERLINK(TRUE)"), Val::Str("TRUE".into()));
        assert_eq!(ev("HYPERLINK(NA())"), Val::Err("#N/A".into()));
        assert_eq!(ev("HYPERLINK(\"u\",NA())"), Val::Err("#N/A".into()));
        assert_eq!(ev("HYPERLINK()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("HYPERLINK(\"a\",\"b\",\"c\")"), Val::Err("#VALUE!".into()));

        // MDETERM：2x2、3x3、奇异、标量与 1x1
        assert!(close(ev("MDETERM(A1:B2)").as_num(), -2.0));
        assert!(close(ev("MDETERM(A5:C7)").as_num(), -3.0));
        assert!(close(ev("MDETERM(E1:F2)").as_num(), 0.0));
        assert_eq!(ev("MDETERM(A1)"), Val::Num(1.0));
        assert_eq!(ev("MDETERM(5)"), Val::Num(5.0));
        // 错误路径：非方阵 / 空格 / 文本 / 错误传播 / 多余参数
        assert_eq!(ev("MDETERM(A1:B3)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MDETERM(E5:F6)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MDETERM(H1:I2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MDETERM(NA())"), Val::Err("#N/A".into()));
        assert_eq!(ev("MDETERM(TRUE)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MDETERM(A1:B2,1)"), Val::Err("#VALUE!".into()));

        // FILTERXML：元素路径、位置谓词、属性、条件谓词、通配与 text()
        let menu = "<breakfast_menu><food><name>Belgian Waffles</name><price>5.95</price><calories>650</calories></food><food><name>Strawberry Belgian Waffles</name><price>7.95</price></food></breakfast_menu>";
        let q = |x: &str, p: &str| ev(&format!("FILTERXML(\"{x}\",\"{p}\")"));
        assert_eq!(q(menu, "//food/name"), Val::Str("Belgian Waffles".into()));
        assert!(close(q(menu, "//food[1]/price").as_num(), 5.95));
        assert_eq!(q(menu, "//food[2]/name"), Val::Str("Strawberry Belgian Waffles".into()));
        assert!(close(q(menu, "//food[last()]/price").as_num(), 7.95));
        assert!(close(q(menu, "/breakfast_menu/food/calories").as_num(), 650.0));
        assert_eq!(q(menu, "//food[position()=2]/name"), Val::Str("Strawberry Belgian Waffles".into()));

        let rss = "<rss><channel><rc title='Alpha' timestamp='2024-01-01'/><rc title='Beta' timestamp='2024-01-02'/></channel></rss>";
        assert_eq!(q(rss, "//rc/@title"), Val::Str("Alpha".into()));
        assert_eq!(q(rss, "//rc[@title='Beta']/@timestamp"), Val::Str("2024-01-02".into()));
        assert_eq!(q(rss, "//rc[2]/@title"), Val::Str("Beta".into()));
        assert_eq!(q(rss, "//rc[@title]/@title"), Val::Str("Alpha".into()));

        let books = "<books><book><title>Go</title><price>10</price></book><book><title>Rust</title><price>20</price></book></books>";
        assert!(close(q(books, "//book[title='Rust']/price").as_num(), 20.0));
        assert_eq!(q(books, "//book[1]/title"), Val::Str("Go".into()));
        assert_eq!(q(books, "//* /title"), Val::Str("Go".into()));

        // 文本节点、实体、CDATA、声明/注释/DOCTYPE、命名空间
        assert_eq!(q("<a>hi</a>", "//a/text()"), Val::Str("hi".into()));
        assert_eq!(q("<a>hi</a>", "a"), Val::Str("hi".into()));
        assert_eq!(q("<a>x &amp; y &lt;z&gt; &#65;&#x42;</a>", "//a"), Val::Str("x & y <z> AB".into()));
        assert_eq!(q("<a><![CDATA[<raw>&]]></a>", "//a"), Val::Str("<raw>&".into()));
        assert_eq!(q("<?xml version='1.0'?><!-- c --><a>ok</a>", "//a"), Val::Str("ok".into()));
        assert_eq!(q("<!DOCTYPE a [<!ENTITY x 'y'>]><a>ok</a>", "//a"), Val::Str("ok".into()));
        assert!(close(q("<r xmlns:p='urn:x'><p:a>1</p:a></r>", "//p:a").as_num(), 1.0));
        assert!(close(q("<r xmlns:p='urn:x'><p:a>1</p:a></r>", "//a").as_num(), 1.0));
        assert_eq!(q("<a><b>1</b><c>2</c></a>", "//a/*"), Val::Num(1.0));
        // 数字文本转数值，普通文本保留字符串
        assert!(close(q("<a><n> 12 </n></a>", "//n").as_num(), 12.0));
        assert_eq!(q("<a><t>true</t></a>", "//t"), Val::Str("true".into()));

        // 无效 XML / 无效命名空间前缀 / 无效或不支持的 XPath / 无匹配 → #VALUE!
        assert_eq!(q("<a><b></a>", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("<a>", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("<a/><b/>", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("not xml", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("<a>&bogus;</a>", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("<p:a>1</p:a>", "//a"), Val::Err("#VALUE!".into()));
        assert_eq!(q("<a>1</a>", "//b"), Val::Err("#VALUE!".into()));
        assert_eq!(q(menu, "//food[9]"), Val::Err("#VALUE!".into()));
        assert_eq!(q(menu, ""), Val::Err("#VALUE!".into()));
        assert_eq!(q(menu, "//food["), Val::Err("#VALUE!".into()));
        assert_eq!(q(menu, "//food[contains(name,'x')]"), Val::Err("#VALUE!".into()));
        assert_eq!(q(menu, "//food/@x/y"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FILTERXML(NA(),\"//a\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("FILTERXML(\"<a/>\")"), Val::Err("#VALUE!".into()));

        // WEBSERVICE 与 Cube 族：无网络 / 无 OLAP 连接桩
        assert_eq!(ev("WEBSERVICE(\"http://example.com\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("WEBSERVICE(NA())"), Val::Err("#N/A".into()));
        assert_eq!(ev("WEBSERVICE()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CUBEMEMBER(\"conn\",\"[Dim].[All]\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBEMEMBER(\"conn\",\"[Dim].[All]\",\"cap\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBEMEMBER(\"conn\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CUBEVALUE(\"conn\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBEVALUE()"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("CUBESET(\"conn\",\"set\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBESETCOUNT(\"s\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBERANKEDMEMBER(\"c\",\"s\",1)"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBEMEMBERPROPERTY(\"c\",\"m\",\"p\")"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBEKPIMEMBER(\"c\",\"k\",1)"), Val::Err("#N/A".into()));
        assert_eq!(ev("CUBESET(\"c\",\"s\",\"cap\",0,\"m\",\"extra\")"), Val::Err("#VALUE!".into()));
    }

    /// v0.425：FORECAST.ETS 族四枚 —— 直线/季节精确外推、季节检测、月度日期轴、
    /// 缺值插补与补零、重复时间戳归并、缺值上限、参数与错误口径、统计量与预测区间。
    /// v0.427：1904 日期系统。DATE/拆解/星期/文本日期/TEXT/财务出口反算/ETS 月轴
    /// 全按工作簿 date_1904 走；1900 系回归由既有断言（ymd_to_serial(…, false)）锁住。
    #[test]
    fn eval_date1904_phase25() {
        // A4 = 44620 = 1904 系 DATE(2026,3,1)（= 1900 系 46082 − 1462）
        let mut book = wb(vec![
            (0, 0, json!(0.0), None),
            (3, 0, json!(44620.0), None),
            (4, 0, json!("2026-3-1"), None),
        ]);
        book.date_1904 = true;
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        // 1900 簇对照
        let book1900 = wb(vec![(0, 0, json!(0.0), None)]);
        let ev1900 = |f: &str| eval_in_book(f, &book1900, "Sheet1", &mut HashSet::new()).unwrap();

        // DATE 产出按 1904 基准（serial 0 = 1904-01-01；1900-01-01 = −1461）
        assert!(close(ev("DATE(1904,1,1)").as_num(), 0.0), "DATE(1904,1,1)");
        assert!(close(ev("DATE(1904,1,2)").as_num(), 1.0));
        assert!(close(ev("DATE(1900,1,1)").as_num(), -1461.0));
        // 拆解往返
        assert!(close(ev("YEAR(DATE(2026,3,15))").as_num(), 2026.0));
        assert!(close(ev("MONTH(DATE(2026,3,15))").as_num(), 3.0));
        assert!(close(ev("DAY(DATE(2026,3,15))").as_num(), 15.0));
        assert!(close(ev("YEAR(A4)").as_num(), 2026.0));
        assert!(close(ev("MONTH(A4)").as_num(), 3.0));
        assert!(close(ev("DAY(A4)").as_num(), 1.0));
        // 负序列号段（1900-01-01 = −1461 → 1900 系 1）
        assert!(close(ev("YEAR(A3)".replace("A3", "DATE(1900,1,1)").as_str()).as_num(), 1900.0));
        assert!(close(ev("MONTH(DATE(1900,1,1))").as_num(), 1.0));
        assert!(close(ev("DAY(DATE(1900,1,1))").as_num(), 1.0));
        // 星期平移不变：1904-01-01 是星期五（WEEKDAY=6；类型 3 周一=0 → 4）
        assert!(close(ev("WEEKDAY(A1)").as_num(), 6.0), "WEEKDAY(A1)");
        assert!(close(ev("WEEKDAY(A1,3)").as_num(), 4.0));
        // TODAY/NOW 同一瞬间两系统差 1462，星期一致
        assert!(close(
            ev1900("TODAY()").as_num().floor() - ev("TODAY()").as_num().floor(),
            1462.0,
        ), "TODAY 差 1462");
        assert!(close(ev("WEEKDAY(TODAY())").as_num(), ev1900("WEEKDAY(TODAY())").as_num()));
        // 文本日期按 1904；纯时间不受影响
        assert!(close(ev("DATEVALUE(A5)").as_num(), 44620.0), "DATEVALUE");
        assert!(close(ev("VALUE(\"2026-3-1\")").as_num(), 44620.0));
        assert!(close(ev("VALUE(\"12:00\")").as_num(), 0.5));
        // TEXT 日期格式化按 1904
        assert_eq!(ev("TEXT(A4,\"yyyy-mm-dd\")").text(), "2026-03-01");
        // 财务：输入归一 → 天数差平移不变；COUPNCD 出口反算 −1462
        assert!(close(
            ev("COUPNCD(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num(),
            ev1900("COUPNCD(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num() - 1462.0,
        ), "COUPNCD 出口");
        assert!(close(
            ev("COUPPCD(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num(),
            ev1900("COUPPCD(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num() - 1462.0,
        ), "COUPPCD 出口");
        assert!(close(
            ev("COUPDAYBS(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num(),
            ev1900("COUPDAYBS(DATE(2026,3,1),DATE(2027,3,1),4,0)").as_num(),
        ), "COUPDAYBS 平移不变");
        assert!(close(
            ev("PRICE(DATE(2026,3,1),DATE(2030,3,1),0.05,0.04,100,4,0)").as_num(),
            ev1900("PRICE(DATE(2026,3,1),DATE(2030,3,1),0.05,0.04,100,4,0)").as_num(),
        ), "PRICE 平移不变");
        // YEARFRAC 平移不变
        assert!(close(
            ev("YEARFRAC(DATE(2026,3,1),DATE(2026,9,1))").as_num(),
            ev1900("YEARFRAC(DATE(2026,3,1),DATE(2026,9,1))").as_num(),
        ));
        // 1904 簿的 ETS 月度日期轴：12 点月度（1904 系 DATE 产出）无季节、步长 1、直线外推
        let mut book12 = wb(Vec::new());
        book12.date_1904 = true;
        let mut cells12 = Vec::new();
        for i in 0..12u32 {
            cells12.push((i, 0, json!(100.0 + 5.0 * i as f64), None));
            // timeline 公式格 =DATE(2025,1+i,1)
            cells12.push((i, 1, json!(null), Some(format!("DATE(2025,{},{})", 1 + i, 1))));
        }
        book12.sheets[0].cells = cells12
            .into_iter()
            .map(|(r, c, v, f)| CellPayload { r, c, v: Some(v.clone()), f, s: None })
            .collect();
        let ev12 = |f: &str| eval_in_book(f, &book12, "Sheet1", &mut HashSet::new()).unwrap();
        assert!(close(ev12("FORECAST.ETS.SEASONALITY(A1:A12,B1:B12)").as_num(), 0.0), "1904 月轴");
        assert!(close(ev12("FORECAST.ETS.STAT(A1:A12,B1:B12,8)").as_num(), 334.0 / 11.0), "1904 月步长(天)");
        assert!(close(ev12("FORECAST.ETS(DATE(2026,1,1),A1:A12,B1:B12)").as_num(), 160.0), "1904 月外推");
        assert!(ev12("FORECAST.ETS(13,A1:A12,B1:B12)") == Val::Err("#NUM!".into()), "月轴外数值目标 #NUM!");
    }

    #[test]
    fn eval_forecast_ets_phase23() {
        fn put(cells: &mut Vec<(u32, u32, Value, Option<String>)>, col: u32, vals: &[f64]) {
            for (i, v) in vals.iter().enumerate() {
                cells.push((i as u32, col, json!(v), None));
            }
        }
        let pattern = [4.0, -2.0, 7.0, -9.0];
        let line_y: Vec<f64> = (1..=20).map(|t| 3.0 + 2.0 * t as f64).collect();
        let line_t: Vec<f64> = (1..=20).map(|t| t as f64).collect();
        let seas_y: Vec<f64> = (1..=24).map(|t| 3.0 + 2.0 * t as f64 + pattern[(t - 1) % 4]).collect();
        let seas_t: Vec<f64> = (1..=24).map(|t| t as f64).collect();
        let noisy_y: Vec<f64> = (1..=48)
            .map(|t| 3.0 + 2.0 * t as f64 + pattern[(t - 1) % 4] + ((t * 37 % 11) as f64 - 5.0) * 0.4)
            .collect();
        let noisy_t: Vec<f64> = (1..=48).map(|t| t as f64).collect();
        // 月度日期：2024-01-01 起整月（首日锚定）
        let mut months_t = Vec::new();
        let mut months_y = Vec::new();
        let (mut y, mut m) = (2024i32, 1u32);
        for i in 0..24 {
            months_t.push(ymd_to_serial(y, m, 1, false).unwrap());
            months_y.push(100.0 + 5.0 * i as f64);
            m += 1;
            if m > 12 {
                m = 1;
                y += 1;
            }
        }
        // 缺值时间戳：1,2,4,5,6,8,9,10（缺 3 与 7）
        let gaps_t = [1.0, 2.0, 4.0, 5.0, 6.0, 8.0, 9.0, 10.0];
        let gaps_y: Vec<f64> = gaps_t.iter().map(|t| 10.0 * t).collect();
        // 缺值格：时间戳 1..6 齐全，值缺第 4 格
        let mid_t = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0];
        let mid_y = [10.0, 20.0, 30.0, 50.0, 60.0];

        let mut cells: Vec<(u32, u32, Value, Option<String>)> = Vec::new();
        put(&mut cells, 0, &line_y);
        put(&mut cells, 1, &line_t);
        put(&mut cells, 2, &seas_y);
        put(&mut cells, 3, &seas_t);
        put(&mut cells, 4, &months_y);
        put(&mut cells, 5, &months_t);
        put(&mut cells, 6, &gaps_y);
        put(&mut cells, 7, &gaps_t);
        put(&mut cells, 8, &[2.0, 3.0, 5.0, 6.0, 8.0, 10.0]);
        put(&mut cells, 9, &[1.0, 2.0, 2.0, 3.0, 4.0, 5.0]);
        put(&mut cells, 10, &[5.0, 5.0, 5.0, 5.0]);
        put(&mut cells, 11, &[1.0, 2.0, 3.0, 4.0]);
        put(&mut cells, 12, &noisy_y);
        put(&mut cells, 13, &noisy_t);
        // 倒序的季节序列（V/W 列）
        let mut rev_y = seas_y.clone();
        let mut rev_t = seas_t.clone();
        rev_y.reverse();
        rev_t.reverse();
        put(&mut cells, 21, &rev_y);
        put(&mut cells, 22, &rev_t);
        // 中段缺值格（X/Y 列）：Y 列第 4 行不落盘（真空）
        put(&mut cells, 23, &mid_t);
        put(&mut cells, 24, &mid_y[..3]);
        cells.push((4, 24, json!(mid_y[3]), None));
        cells.push((5, 24, json!(mid_y[4]), None));
        // 非等距时间轴（Z/AA 列）
        put(&mut cells, 25, &[1.0, 2.0, 3.0]);
        put(&mut cells, 26, &[1.0, 2.0, 4.5]);
        // 缺值过多（AB/AC 列）
        put(&mut cells, 27, &[1.0, 2.0, 3.0]);
        put(&mut cells, 28, &[1.0, 2.0, 20.0]);
        // 文本时间戳（AD/AE 列）
        cells.push((0, 29, json!(1), None));
        cells.push((1, 29, json!("x"), None));
        put(&mut cells, 30, &[1.0, 2.0]);
        // 错误值传播（AF/AG 列）：第 2 行是 =NA()
        cells.push((0, 31, json!(1), None));
        cells.push((1, 31, json!(null), Some("NA()".into())));
        put(&mut cells, 32, &[1.0, 2.0]);
        // 极大跨度（AH/AI 列）
        put(&mut cells, 33, &[1.0, 2.0, 3.0]);
        put(&mut cells, 34, &[0.0, 1.0, 1000000000000.0]);

        let s = session(cells);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        let close_tol = |a: f64, b: f64, tol: f64| (a - b).abs() < tol;

        // 直线 y=3+2t：点预测、小数步插值、无季节、零区间、步长与 MAE
        assert!(close_tol(ev("FORECAST.ETS(25,A1:A20,B1:B20)").as_num(), 53.0, 1e-9));
        assert!(close_tol(ev("FORECAST.ETS(20.5,A1:A20,B1:B20,0)").as_num(), 44.0, 1e-9));
        assert!(close(ev("FORECAST.ETS.SEASONALITY(A1:A20,B1:B20)").as_num(), 0.0));
        assert!(close_tol(ev("FORECAST.ETS.CONFINT(25,A1:A20,B1:B20)").as_num(), 0.0, 1e-9));
        assert!(close(ev("FORECAST.ETS.STAT(A1:A20,B1:B20,8)").as_num(), 1.0));
        assert!(close_tol(ev("FORECAST.ETS.STAT(A1:A20,B1:B20,6)").as_num(), 0.0, 1e-9));
        // 参数区：季节固定 0 与省略同值；统计量 1..3 在 [0,1]
        assert!(close_tol(
            ev("FORECAST.ETS(25,A1:A20,B1:B20,0)").as_num(),
            ev("FORECAST.ETS(25,A1:A20,B1:B20)").as_num(), 1e-12));
        for k in 1..=3 {
            let v = ev(&format!("FORECAST.ETS.STAT(C1:C24,D1:D24,{k})")).as_num();
            assert!((0.0..=1.0).contains(&v), "参数 {k} 越界: {v}");
        }

        // 季节序列：自动检出 4、外推到第 27/28 点（含固定季节参数）、倒序输入同值
        assert_eq!(ev("FORECAST.ETS.SEASONALITY(C1:C24,D1:D24)").as_num(), 4.0);
        assert!(close_tol(ev("FORECAST.ETS(27,C1:C24,D1:D24)").as_num(), 64.0, 1e-7));
        assert!(close_tol(ev("FORECAST.ETS(28,C1:C24,D1:D24,4)").as_num(), 50.0, 1e-7));
        assert!(close_tol(ev("FORECAST.ETS(27,V1:V24,W1:W24)").as_num(), 64.0, 1e-7));

        // 月度日期轴：2026-01-01（=46023）外推到 220，2026-03-01（=46082）到 230
        assert_eq!(ymd_to_serial(2026, 1, 1, false), Some(46023.0));
        assert_eq!(ymd_to_serial(2026, 3, 1, false), Some(46082.0));
        assert!(close_tol(ev("FORECAST.ETS(46023,E1:E24,F1:F24,0)").as_num(), 220.0, 1e-9));
        assert!(close_tol(ev("FORECAST.ETS(46082,E1:E24,F1:F24,0)").as_num(), 230.0, 1e-9));

        // 缺值时间戳：插补（默认）得 120；data_completion=0 补零后不同
        assert!(close_tol(ev("FORECAST.ETS(12,G1:G8,H1:H8,0)").as_num(), 120.0, 1e-9));
        assert_ne!(ev("FORECAST.ETS(12,G1:G8,H1:H8,0,0)"), Val::Num(120.0));
        // 中段真空格：插补为 40 → 线性继续到 70
        assert!(close_tol(ev("FORECAST.ETS(7,Y1:Y6,X1:X6,0)").as_num(), 70.0, 1e-9));

        // 重复时间戳：默认取均值（12）；aggregation=7 取和后不同
        assert!(close_tol(ev("FORECAST.ETS(6,I1:I6,J1:J6,0)").as_num(), 12.0, 1e-9));
        assert!(close(ev("FORECAST.ETS.STAT(I1:I6,J1:J6,8)").as_num(), 1.0));
        assert_ne!(ev("FORECAST.ETS(6,I1:I6,J1:J6,0,1,7)"), Val::Num(12.0));

        // 常数序列：朴素预测差为 0 → MASE #DIV/0!
        assert_eq!(ev("FORECAST.ETS.STAT(K1:K4,L1:L4,4)"), Val::Err("#DIV/0!".into()));
        assert!(close(ev("FORECAST.ETS.STAT(K1:K4,L1:L4,5)").as_num(), 0.0));

        // 带噪序列：统计量自洽，预测区间随步长/置信度变宽，点预测贴近无噪续值
        let stat = |k: u32| ev(&format!("FORECAST.ETS.STAT(M1:M48,N1:N48,{k})")).as_num();
        let (mase, smape, mae, rmse) = (stat(4), stat(5), stat(6), stat(7));
        assert!(mae > 0.0 && rmse >= mae && mase > 0.0 && smape > 0.0 && smape < 2.0, "{mase} {smape} {mae} {rmse}");
        let conf = |t: f64, c: f64| ev(&format!("FORECAST.ETS.CONFINT({t},M1:M48,N1:N48,{c})")).as_num();
        assert!(conf(49.0, 0.95) > 0.0);
        assert!(conf(60.0, 0.95) > conf(49.0, 0.95), "区间须随步长变宽");
        assert!(conf(49.0, 0.99) > conf(49.0, 0.95));
        let f51 = ev("FORECAST.ETS(51,M1:M48,N1:N48)").as_num();
        assert!((f51 - 112.0).abs() < 3.0, "forecast {f51}");

        // 文档口径错误：目标早于末点 / 尺寸不等 / 步长不恒定 / 参数越界 / 缺值超 30% / 文本 / 错误传播 / 跨度失控
        assert_eq!(ev("FORECAST.ETS(5,C1:C24,D1:D24)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(13,C1:C24,D1:D23)"), Val::Err("#N/A".into()));
        assert_eq!(ev("FORECAST.ETS(5,Z1:Z3,AA1:AA3)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(25,A1:A20,B1:B20,8761)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(25,A1:A20,B1:B20,-1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(25,A1:A20,B1:B20,1,2)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(25,A1:A20,B1:B20,1,1,8)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(30,AB1:AB3,AC1:AC3)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS(13,AE1:AE2,AD1:AD2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FORECAST.ETS(13,AF1:AF2,AG1:AG2)"), Val::Err("#N/A".into()));
        assert_eq!(ev("FORECAST.ETS(1000000000000000,AH1:AH3,AI1:AI3)"), Val::Err("#NUM!".into()));
        // 公式禁写科学计数法：1e308 写成 1 后跟 308 个 0
        let huge_target = format!("FORECAST.ETS(1{},A1:A20,B1:B20)", "0".repeat(308));
        assert_eq!(ev(&huge_target), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS.CONFINT(25,A1:A20,B1:B20,1)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS.CONFINT(25,A1:A20,B1:B20,0)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS.STAT(A1:A20,B1:B20,9)"), Val::Err("#NUM!".into()));
        assert_eq!(ev("FORECAST.ETS.STAT(A1:A20,B1:B20,0)"), Val::Err("#NUM!".into()));
        // 实参个数：最少/最多
        assert_eq!(ev("FORECAST.ETS(25,A1:A20)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FORECAST.ETS.SEASONALITY(A1:A20)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FORECAST.ETS.STAT(A1:A20,B1:B20)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FORECAST.ETS.CONFINT(25,A1:A20,B1:B20,0.95,1,1,1,1)"), Val::Err("#VALUE!".into()));
    }

    /// v0.426：引用族与随机数 —— INDIRECT（A1/R1C1/跨表/带引号表名/错误码）、OFFSET（正负偏移/
    /// 缺省尺寸/跨表/嵌套/越界）、AREAS、CELL（全部 info_type 与缺省引用）、ROW()/COLUMN() 无参、
    /// RAND/RANDBETWEEN（值域、整数、错误传播与 #NUM!）。
    #[test]
    fn eval_ref_random_phase24() {
        let cells: Vec<(u32, u32, Value, Option<String>)> = vec![
            (0, 0, json!(10), None),
            (1, 0, json!(20), None),
            (2, 0, json!(30), None),
            (3, 0, json!(40), None),
            (0, 1, json!("hello"), None),
            (1, 1, json!("world"), None),
            (3, 1, json!(30), Some("A1+A2".into())),
            (0, 2, json!(1.5), None),
            (2, 2, json!(0), Some("ROW()".into())),
            (3, 2, json!(0), Some("COLUMN()".into())),
            (4, 2, json!(0), Some("CELL(\"address\")".into())),
            (5, 2, json!(0), Some("INDIRECT(\"R[-5]C[-2]\",FALSE)".into())),
            (6, 2, json!(0), Some("CELL(\"row\")".into())),
            (0, 3, json!(1), None),
            (1, 3, json!(2), None),
            (0, 4, json!(3), None),
            (1, 4, json!(4), None),
        ];
        let mut book = wb(cells);
        book.sheets[0].col_widths.insert(0, 140.0);
        book.sheets.push(crate::xlsx::SheetPayload {
            name: "Sheet2".into(),
            cells: vec![
                CellPayload { r: 0, c: 0, v: Some(json!(7)), f: None, s: None },
                CellPayload { r: 1, c: 0, v: Some(json!(8)), f: None, s: None },
            ],
            ..Default::default()
        });
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        let at = |f: &str, r: u32, c: u32| {
            eval_in_book_at(f, &book, "Sheet1", Some((r, c))).unwrap()
        };
        let err = |code: &str| Val::Err(code.into());

        // ---- INDIRECT：A1 式、绝对符、跨表、带引号表名（大小写不敏感）----
        assert_eq!(ev("INDIRECT(\"A1\")").as_num(), 10.0);
        assert_eq!(ev("SUM(INDIRECT(\"A1:A3\"))").as_num(), 60.0);
        assert_eq!(ev("SUM(INDIRECT(\"$A$2:$A$4\"))").as_num(), 90.0);
        assert_eq!(ev("AVERAGE(INDIRECT(\"A1:A4\"))").as_num(), 25.0);
        assert_eq!(ev("INDIRECT(\"sheet2!A1\")").as_num(), 7.0);
        assert_eq!(ev("SUM(INDIRECT(\"'Sheet2'!A1:A2\"))").as_num(), 15.0);
        assert_eq!(ev("ROWS(INDIRECT(\"A1:C2\"))").as_num(), 2.0);
        assert_eq!(ev("COLUMNS(INDIRECT(\"A1:C2\"))").as_num(), 3.0);
        assert_eq!(ev("ROW(INDIRECT(\"A3:B5\"))").as_num(), 3.0);
        assert_eq!(ev("COLUMN(INDIRECT(\"B2:D4\"))").as_num(), 2.0);
        assert_eq!(ev("ISREF(INDIRECT(\"A1\"))"), Val::Bool(true));
        assert_eq!(ev("ISREF(INDIRECT(\"A1\")+1)"), Val::Bool(false));
        assert_eq!(ev("ISREF(1)"), Val::Bool(false));
        assert_eq!(ev("INDEX(INDIRECT(\"A1:A4\"),3)").as_num(), 30.0);
        assert_eq!(ev("ISFORMULA(INDIRECT(\"B4\"))"), Val::Bool(true));
        assert_eq!(ev("ISFORMULA(INDIRECT(\"A1\"))"), Val::Bool(false));
        assert_eq!(ev("FORMULATEXT(INDIRECT(\"B4\"))"), Val::Str("A1+A2".into()));
        assert_eq!(ev("SHEET(INDIRECT(\"Sheet2!A1\"))").as_num(), 2.0);
        // R1C1：绝对式、范围、相对式需格上下文
        assert_eq!(ev("INDIRECT(\"R1C1\",FALSE)").as_num(), 10.0);
        assert_eq!(ev("SUM(INDIRECT(\"R2C1:R4C1\",0))").as_num(), 90.0);
        assert_eq!(at("INDIRECT(\"R[-1]C[-1]\",FALSE)", 2, 2), Val::Str("world".into()));
        assert_eq!(ev("INDIRECT(\"R[-1]C[-1]\",FALSE)"), err("#REF!"));
        // 标量上下文取左上角；算术式走 call() 标量路径；同一调用多枚动态引用
        assert_eq!(ev("INDIRECT(\"A1\")+5").as_num(), 15.0);
        assert_eq!(ev("INDIRECT(\"A1\")+INDIRECT(\"A2\")").as_num(), 30.0);
        assert_eq!(ev("INDIRECT(\"A1:B2\")").as_num(), 10.0);
        assert_eq!(ev("SUM(INDIRECT(\"A1:A2\"),INDIRECT(\"A3:A4\"))").as_num(), 100.0);
        // 错误：空串/坏地址/缺表/多冒号/整列/外簿/越界列 → #REF!；实参个数/坏 a1 → #VALUE!；错误传播
        assert_eq!(ev("INDIRECT(\"\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"A0\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"Nope!A1\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"A1:B2:C3\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"A:A\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"[Book1]Sheet1!A1\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"ZZZZ1\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT(\"'Bad''Name'!A1\")"), err("#REF!"));
        assert_eq!(ev("INDIRECT()"), err("#VALUE!"));
        assert_eq!(ev("INDIRECT(\"A1\",TRUE,1)"), err("#VALUE!"));
        assert_eq!(ev("INDIRECT(\"A1\",\"maybe\")"), err("#VALUE!"));
        assert_eq!(ev("INDIRECT(NA())"), err("#N/A"));
        assert_eq!(ev("INDIRECT(\"A1\",NA())"), err("#N/A"));
        assert_eq!(ev("ISREF(INDIRECT(\"Nope!A1\"))"), Val::Bool(false));

        // ---- OFFSET：偏移/尺寸/负偏移/缺省尺寸/嵌套/跨表/文本数值入参 ----
        assert_eq!(ev("OFFSET(A1,1,0)").as_num(), 20.0);
        assert_eq!(ev("SUM(OFFSET(A1,0,0,3,1))").as_num(), 60.0);
        assert_eq!(ev("SUM(OFFSET(D1,0,0,2,2))").as_num(), 10.0);
        assert_eq!(ev("SUM(OFFSET(A1,0,3,2,2))").as_num(), 10.0);
        assert_eq!(ev("OFFSET(E2,-1,-1)").as_num(), 1.0);
        assert_eq!(ev("ROWS(OFFSET(A1,0,0,3,4))").as_num(), 3.0);
        assert_eq!(ev("COLUMNS(OFFSET(A1,0,0,3,4))").as_num(), 4.0);
        assert_eq!(ev("ROW(OFFSET(A1,2,0))").as_num(), 3.0);
        assert_eq!(ev("COLUMN(OFFSET(A1,0,2))").as_num(), 3.0);
        assert_eq!(ev("SUM(OFFSET(A1,2,0,1,2))").as_num(), 30.0);
        assert_eq!(ev("SUM(OFFSET(OFFSET(A1,1,0),1,0,2,1))").as_num(), 70.0);
        assert_eq!(ev("ISREF(OFFSET(A1,0,0))"), Val::Bool(true));
        assert_eq!(ev("SUM(OFFSET(Sheet2!A1,0,0,2,1))").as_num(), 15.0);
        assert_eq!(ev("OFFSET(A1,\"1\",\"0\")").as_num(), 20.0);
        assert_eq!(ev("OFFSET(A1,1.9,0)").as_num(), 20.0);
        assert_eq!(ev("OFFSET(A1,1048575,0)").as_num(), 0.0);
        assert_eq!(ev("OFFSET(A1,1048576,0)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,-1,0)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,0,0,0,1)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,0,0,-1,1)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,0,0,1048577,1)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,0,16384)"), err("#REF!"));
        assert_eq!(ev("OFFSET(A1,0,0,2000000,1)"), err("#REF!"));
        assert_eq!(ev("OFFSET(5,1,1)"), err("#VALUE!"));
        assert_eq!(ev("OFFSET(A1,NA(),0)"), err("#N/A"));
        assert_eq!(ev("OFFSET(A1,1)"), err("#VALUE!"));
        assert_eq!(ev("OFFSET(A1,1,1,1,1,1)"), err("#VALUE!"));
        assert_eq!(ev("OFFSET(A1,\"x\",0)"), err("#VALUE!"));

        // ---- AREAS ----
        assert_eq!(ev("AREAS(A1:B2)").as_num(), 1.0);
        assert_eq!(ev("AREAS(OFFSET(A1,0,0))").as_num(), 1.0);
        assert_eq!(ev("AREAS(INDIRECT(\"A1:A2\"))").as_num(), 1.0);
        assert_eq!(ev("AREAS(1)"), err("#VALUE!"));
        assert_eq!(ev("AREAS()"), err("#VALUE!"));
        assert_eq!(ev("AREAS(NA())"), err("#N/A"));

        // ---- CELL：全 info_type、宽高/默认值、跨表、缺省引用走 at ----
        assert_eq!(ev("CELL(\"row\",C5)").as_num(), 5.0);
        assert_eq!(ev("CELL(\"col\",C5)").as_num(), 3.0);
        assert_eq!(ev("CELL(\"Row\",C5)").as_num(), 5.0);
        assert_eq!(ev("CELL(\"address\",C5)"), Val::Str("$C$5".into()));
        assert_eq!(ev("CELL(\"address\",Sheet2!B3)"), Val::Str("Sheet2!$B$3".into()));
        assert_eq!(ev("CELL(\"contents\",A1)").as_num(), 10.0);
        assert_eq!(ev("CELL(\"contents\",B1)"), Val::Str("hello".into()));
        assert_eq!(ev("CELL(\"contents\",B4)").as_num(), 30.0);
        assert_eq!(ev("CELL(\"contents\",C2)").as_num(), 0.0);
        assert_eq!(ev("CELL(\"type\",A1)"), Val::Str("v".into()));
        assert_eq!(ev("CELL(\"type\",B1)"), Val::Str("l".into()));
        assert_eq!(ev("CELL(\"type\",C2)"), Val::Str("b".into()));
        assert_eq!(ev("CELL(\"type\",B4)"), Val::Str("v".into()));
        assert_eq!(ev("CELL(\"width\",A1)").as_num(), 19.0);
        assert_eq!(ev("CELL(\"width\",B1)").as_num(), 8.0);
        assert_eq!(ev("CELL(\"format\",A1)"), Val::Str("G".into()));
        assert_eq!(ev("CELL(\"prefix\",B1)"), Val::Str(String::new()));
        assert_eq!(ev("CELL(\"protect\",A1)").as_num(), 1.0);
        assert_eq!(ev("CELL(\"color\",A1)").as_num(), 0.0);
        assert_eq!(ev("CELL(\"parentheses\",A1)").as_num(), 0.0);
        assert_eq!(ev("CELL(\"filename\",A1)"), Val::Str(String::new()));
        assert_eq!(ev("CELL(\"row\",Sheet2!A2)").as_num(), 2.0);
        assert_eq!(ev("CELL(\"contents\",Sheet2!A1)").as_num(), 7.0);
        assert_eq!(at("CELL(\"address\")", 4, 2), Val::Str("$C$5".into()));
        assert_eq!(at("CELL(\"row\")", 4, 2).as_num(), 5.0);
        assert_eq!(at("CELL(\"contents\")", 0, 0).as_num(), 10.0);
        assert_eq!(at("CELL(\"type\")", 2, 2), Val::Str("v".into()));
        assert_eq!(ev("CELL(\"row\")"), err("#VALUE!"));
        assert_eq!(ev("CELL(\"row\",5)"), err("#VALUE!"));
        assert_eq!(ev("CELL(\"bogus\",A1)"), err("#VALUE!"));
        assert_eq!(ev("CELL()"), err("#VALUE!"));
        assert_eq!(ev("CELL(\"row\",A1,1)"), err("#VALUE!"));
        assert_eq!(ev("CELL(NA(),A1)"), err("#N/A"));

        // ---- ROW()/COLUMN() 无参：at 上下文与格内公式（cell_val 传递坐标）----
        assert_eq!(at("ROW()", 2, 2).as_num(), 3.0);
        assert_eq!(at("COLUMN()", 2, 4).as_num(), 5.0);
        assert_eq!(ev("ROW()"), err("#VALUE!"));
        assert_eq!(ev("COLUMN()"), err("#VALUE!"));
        assert_eq!(ev("C3").as_num(), 3.0);
        assert_eq!(ev("C4").as_num(), 3.0);
        assert_eq!(ev("C5"), Val::Str("$C$5".into()));
        assert_eq!(ev("C6").as_num(), 10.0);
        assert_eq!(ev("C7").as_num(), 7.0);

        // ---- RAND / RANDBETWEEN ----
        let r1 = ev("RAND()").as_num();
        let r2 = ev("RAND()").as_num();
        assert!((0.0..1.0).contains(&r1) && (0.0..1.0).contains(&r2) && r1 != r2, "{r1} {r2}");
        assert_eq!(ev("RAND(1)"), err("#VALUE!"));
        assert_eq!(ev("RANDBETWEEN(5,5)").as_num(), 5.0);
        let mut seen = [false; 2];
        for _ in 0..40 {
            let v = ev("RANDBETWEEN(1,2)").as_num();
            assert!(v == 1.0 || v == 2.0, "1..2 越界: {v}");
            seen[(v - 1.0) as usize] = true;
        }
        assert!(seen[0] && seen[1], "40 次采样应覆盖 1 与 2");
        for _ in 0..20 {
            let v = ev("RANDBETWEEN(1.2,3.8)").as_num();
            assert!(v == 2.0 || v == 3.0, "取整后应只出 2/3: {v}");
            let n = ev("RANDBETWEEN(-5,-3)").as_num();
            assert!(n == -5.0 || n == -4.0 || n == -3.0, "-5..-3 越界: {n}");
            let t = ev("RANDBETWEEN(\"1\",\"3\")").as_num();
            assert!((1.0..=3.0).contains(&t) && t.fract() == 0.0, "数字文本入参: {t}");
        }
        assert_eq!(ev("RANDBETWEEN(TRUE,TRUE)").as_num(), 1.0);
        assert_eq!(ev("AND(RAND()>=0,RAND()<1)"), Val::Bool(true));
        assert_eq!(ev("RANDBETWEEN(5,1)"), err("#NUM!"));
        assert_eq!(ev("RANDBETWEEN(\"a\",2)"), err("#VALUE!"));
        assert_eq!(ev("RANDBETWEEN(NA(),2)"), err("#N/A"));
        assert_eq!(ev("RANDBETWEEN(1)"), err("#VALUE!"));
        assert_eq!(ev("RANDBETWEEN(1,2,3)"), err("#VALUE!"));
    }

    /// v0.428：条件统计口径（通配符/不区分大小写/逻辑值/字典序/blank）、XLOOKUP 通配符、
    /// CELL format/prefix/color/parentheses 接真实样式、SUBTOTAL/AGGREGATE 嵌套小计剔除。
    #[test]
    fn eval_criteria_cell_phase26() {
        // ---- criteria_matches 纯函数口径 ----
        // 通配符（* ? ~）+ 不区分大小写；通配符只对文本格有效
        assert!(criteria_matches(&Val::Str("Apple".into()), "a*", false));
        assert!(criteria_matches(&Val::Str("apple".into()), "A*", false));
        assert!(criteria_matches(&Val::Str("AB1".into()), "a?1", false));
        assert!(!criteria_matches(&Val::Str("AB12".into()), "a?1", false));
        assert!(criteria_matches(&Val::Str("a*b".into()), "a~*b", false));
        assert!(!criteria_matches(&Val::Num(5.0), "a*", false));
        assert!(criteria_matches(&Val::Str("cx".into()), "<>b*", false));
        assert!(!criteria_matches(&Val::Str("b1".into()), "<>b*", false));
        // 逻辑条件（TRUE/FALSE 不区分大小写）
        assert!(criteria_matches(&Val::Bool(true), "TRUE", false));
        assert!(criteria_matches(&Val::Bool(false), "false", false));
        assert!(!criteria_matches(&Val::Bool(false), "TRUE", false));
        // 数字条件：数值格数值比、数字文本格文本比、纯文本/逻辑格不参与
        assert!(criteria_matches(&Val::Num(5.0), "5", false));
        assert!(criteria_matches(&Val::Str("5".into()), "5", false));
        assert!(!criteria_matches(&Val::Str("abc".into()), "5", false));
        assert!(!criteria_matches(&Val::Bool(true), "1", false));
        // 序比较：数字、数字文本参与；纯文本格走字典序；数字格不参与文本序比较
        assert!(criteria_matches(&Val::Num(7.0), ">=5", false));
        assert!(criteria_matches(&Val::Str("7".into()), ">=5", false));
        assert!(!criteria_matches(&Val::Str("abc".into()), ">=5", false));
        assert!(criteria_matches(&Val::Str("pear".into()), ">=m", false));
        assert!(criteria_matches(&Val::Str("PEAR".into()), ">=m", false));
        assert!(!criteria_matches(&Val::Str("apple".into()), ">=m", false));
        assert!(!criteria_matches(&Val::Num(7.0), ">=m", false));
        // 空条件：匹配空白格（blank）与空文本格；真 0 不算
        assert!(criteria_matches(&Val::Str("".into()), "", false));
        assert!(!criteria_matches(&Val::Num(0.0), "", false));
        assert!(criteria_matches_blank(&Val::Num(0.0), "", true, false));
        assert!(criteria_matches_blank(&Val::Num(0.0), "=", true, false));
        assert!(!criteria_matches(&Val::Num(0.0), "=", false));

        // ---- cell_format_code / color / parens 纯函数（微软 CELL 格式代码表）----
        assert_eq!(cell_format_code(None), "G");
        assert_eq!(cell_format_code(Some("General")), "G");
        assert_eq!(cell_format_code(Some("general")), "G");
        assert_eq!(cell_format_code(Some("0")), "F0");
        assert_eq!(cell_format_code(Some("#,##0")), ",0");
        assert_eq!(cell_format_code(Some("0.00")), "F2");
        assert_eq!(cell_format_code(Some("#,##0.00")), ",2");
        assert_eq!(cell_format_code(Some("$#,##0_);($#,##0)")), "C0");
        assert_eq!(cell_format_code(Some("$#,##0_);[Red]($#,##0)")), "C0-");
        assert_eq!(cell_format_code(Some("$#,##0.00_);[Red]($#,##0.00)")), "C2-");
        assert_eq!(cell_format_code(Some("0%")), "P0");
        assert_eq!(cell_format_code(Some("0.00%")), "P2");
        assert_eq!(cell_format_code(Some("0.00E+00")), "S2");
        assert_eq!(cell_format_code(Some("m/d/yy")), "D4");
        assert_eq!(cell_format_code(Some("[$-409]m/d/yy")), "D4");
        assert_eq!(cell_format_code(Some("d-mmm-yy")), "D1");
        assert_eq!(cell_format_code(Some("d-mmm")), "D2");
        assert_eq!(cell_format_code(Some("mmm-yy")), "D3");
        assert_eq!(cell_format_code(Some("mm/dd")), "D5");
        assert_eq!(cell_format_code(Some("h:mm AM/PM")), "D7");
        assert_eq!(cell_format_code(Some("h:mm:ss AM/PM")), "D6");
        assert_eq!(cell_format_code(Some("h:mm")), "D9");
        assert_eq!(cell_format_code(Some("h:mm:ss")), "D8");
        assert_eq!(cell_format_code(Some("# ?/?")), "G");
        assert_eq!(cell_format_code(Some("0;[Red]0")), "G");
        assert_eq!(cell_format_color("[Red]0.0"), 1.0);
        assert_eq!(cell_format_color("0.0_);[Red](0.0)"), 1.0);
        assert_eq!(cell_format_color("[$-409]0;[Blue]0"), 0.0);
        assert_eq!(cell_format_color("[>100][Red]0"), 1.0);
        assert_eq!(cell_format_color("0.00"), 0.0);
        assert_eq!(cell_format_parens("0.00_);(0.00)"), 1.0);
        assert_eq!(cell_format_parens("0.00"), 0.0);

        // ---- session：COUNTIF/SUMIF/AVERAGEIF 新口径 + SUBTOTAL 嵌套 + XLOOKUP 通配符 + CELL 四键 ----
        let mut book = wb(vec![
            (0, 0, json!("Apple"), None),
            (1, 0, json!("banana"), None),
            (2, 0, json!("Cherry"), None),
            (3, 0, json!("avocado"), None),
            (4, 0, json!(10), None),
            (5, 0, json!(20), None),
            (6, 0, json!(30), None),
            (0, 1, json!(1), None),
            (1, 1, json!(2), None),
            (2, 1, json!(4), None),
            (3, 1, json!(8), None),
        ]);
        // D 列：SUBTOTAL 嵌套链（D4 是嵌套小计）
        book.sheets[0].cells.push(CellPayload { r: 0, c: 3, v: Some(json!(1)), f: None, s: None });
        book.sheets[0].cells.push(CellPayload { r: 1, c: 3, v: Some(json!(2)), f: None, s: None });
        book.sheets[0].cells.push(CellPayload { r: 2, c: 3, v: Some(json!(3)), f: None, s: None });
        book.sheets[0].cells.push(CellPayload {
            r: 3, c: 3, v: Some(json!(6)), f: Some("=SUBTOTAL(9,D1:D3)".into()), s: None,
        });
        // F 列：带样式格（nf + 水平对齐）给 CELL 四键
        book.sheets[0].cells.push(CellPayload {
            r: 0, c: 5, v: Some(json!(0.25)), f: None,
            s: Some(crate::xlsx::CellStyle { nf: Some("0.00%".into()), ho: Some("left".into()), ..Default::default() }),
        });
        book.sheets[0].cells.push(CellPayload {
            r: 1, c: 5, v: Some(json!(1234.5)), f: None,
            s: Some(crate::xlsx::CellStyle { nf: Some("$#,##0_);[Red]($#,##0)".into()), ho: Some("right".into()), ..Default::default() }),
        });
        book.sheets[0].cells.push(CellPayload {
            r: 2, c: 5, v: Some(json!(45)), f: None,
            s: Some(crate::xlsx::CellStyle { nf: Some("m/d/yy".into()), ..Default::default() }),
        });
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        let at = |f: &str, r: u32, c: u32| {
            eval_in_book_at(f, &book, "Sheet1", Some((r, c))).unwrap()
        };

        // COUNTIF：通配符、大小写不敏感、字典序、数字序
        assert_eq!(ev("COUNTIF(A1:A4,\"a*\")").as_num(), 2.0);
        assert_eq!(ev("COUNTIF(A1:A4,\"?a*\")").as_num(), 1.0);
        assert_eq!(ev("COUNTIF(A1:A4,\"APPLE\")").as_num(), 1.0);
        assert_eq!(ev("COUNTIF(A1:A4,\">=b\")").as_num(), 2.0);
        assert_eq!(ev("COUNTIF(A5:A7,\">=20\")").as_num(), 2.0);
        // SUMIF：条件匹配 + 对应求和
        assert_eq!(ev("SUMIF(A5:A7,\">=20\")").as_num(), 50.0);
        assert_eq!(ev("SUMIF(A1:A4,\"a*\",B1:B4)").as_num(), 9.0);
        // AVERAGEIF
        assert_eq!(ev("AVERAGEIF(A5:A7,\">=20\")").as_num(), 25.0);
        // 空条件匹配空白格：E1:E3 全真空（blank=true）→ 3
        assert_eq!(ev("COUNTIF(E1:E3,\"\")").as_num(), 3.0);
        // MAXIFS 同口径
        assert_eq!(ev("MAXIFS(B1:B4,A1:A4,\"a*\")").as_num(), 8.0);

        // SUBTOTAL：嵌套小计剔除——SUBTOTAL(9,D1:D4)=6（D4 自身被剔）；
        // 9/10/11=SUM/VAR/VARP（v0.428 修既有缺陷：此前 9/10 误写成 VAR/VARP）
        assert_eq!(ev("SUBTOTAL(9,D1:D3)").as_num(), 6.0);
        assert_eq!(ev("SUBTOTAL(9,D1:D4)").as_num(), 6.0);
        assert!((ev("SUBTOTAL(10,D1:D4)").as_num() - 1.0).abs() < 1e-9);
        assert!((ev("SUBTOTAL(11,D1:D4)").as_num() - 2.0 / 3.0).abs() < 1e-9);
        // SUM 不剔嵌套（Excel 同口径）
        assert_eq!(ev("SUM(D1:D4)").as_num(), 12.0);
        // AGGREGATE：options 0~3 忽略嵌套、4~7 不忽略；12=MEDIAN（微软官方 code 表）
        assert_eq!(ev("AGGREGATE(1,0,D1:D4)").as_num(), 2.0);
        assert_eq!(ev("AGGREGATE(1,4,D1:D4)").as_num(), 3.0);
        assert_eq!(ev("AGGREGATE(9,2,D1:D4)").as_num(), 6.0);
        // options=6 只忽略错误不忽略嵌套 → [1,2,3,6] 中位数 2.5
        assert_eq!(ev("AGGREGATE(12,6,D1:D4)").as_num(), 2.5);

        // XLOOKUP match_mode=2 通配符（XMATCH 同口径既有；match_mode=2 需显式传）
        assert_eq!(ev("XLOOKUP(\"b*\",A1:A4,B1:B4,\"x\",2)").as_num(), 2.0);
        assert_eq!(ev("XMATCH(\"c?*\",A1:A4,2)").as_num(), 3.0);
        assert_eq!(ev("XLOOKUP(\"zz*\",A1:A4,B1:B4,\"x\",2)"), Val::Str("x".into()));

        // CELL 四键接真实样式
        assert_eq!(ev("CELL(\"format\",F1)"), Val::Str("P2".into()));
        assert_eq!(ev("CELL(\"prefix\",F1)"), Val::Str("'".into()));
        assert_eq!(ev("CELL(\"format\",F2)"), Val::Str("C0-".into()));
        assert_eq!(ev("CELL(\"color\",F2)").as_num(), 1.0);
        assert_eq!(ev("CELL(\"parentheses\",F2)").as_num(), 1.0);
        assert_eq!(ev("CELL(\"format\",F3)"), Val::Str("D4".into()));
        assert_eq!(ev("CELL(\"format\",A1)"), Val::Str("G".into()));
        assert_eq!(ev("CELL(\"color\",A1)").as_num(), 0.0);
        assert_eq!(ev("CELL(\"parentheses\",A1)").as_num(), 0.0);
        assert_eq!(ev("CELL(\"prefix\",A1)"), Val::Str(String::new()));
        // 缺省引用（写在带格式格上）
        assert_eq!(at("CELL(\"format\")", 0, 5), Val::Str("P2".into()));
        assert_eq!(at("CELL(\"prefix\")", 1, 5), Val::Str("\"".into()));
    }

    #[test]
    fn eval_lookup_semantics_phase27() {
        // v0.429：查找引用族对齐 Excel/GridCraft 语义
        let s = session(vec![
            // A1:A5 升序含重复键；B1:B5 返回值
            (0, 0, json!(2), None),  (0, 1, json!("a"), None),
            (1, 0, json!(10), None), (1, 1, json!("b"), None),
            (2, 0, json!(10), None), (2, 1, json!("c"), None),
            (3, 0, json!(30), None), (3, 1, json!("d"), None),
            (4, 0, json!(50), None), (4, 1, json!("e"), None),
            // C1:C5 降序；D1:E3 文本键表
            (0, 2, json!(50), None), (1, 2, json!(40), None), (2, 2, json!(30), None),
            (3, 2, json!(20), None), (4, 2, json!(10), None),
            (0, 3, json!("Apple"), None),  (0, 4, json!(10), None),
            (1, 3, json!("Banana"), None), (1, 4, json!(20), None),
            (2, 3, json!("Cherry"), None), (2, 4, json!(30), None),
            // F1:F3 精确数字（0.30000000000000004 与 0.3 不等）
            (0, 5, json!(0.3), None), (1, 5, json!(0.30000000000000004), None), (2, 5, json!(0.4), None),
            // G1:G5 结果向量供 LOOKUP；H1:J2 横表供 HLOOKUP
            (0, 6, json!(100), None), (1, 6, json!(200), None), (2, 6, json!(300), None),
            (3, 6, json!(400), None), (4, 6, json!(500), None),
            (0, 7, json!(2), None), (0, 8, json!(10), None), (0, 9, json!(30), None),
            (1, 7, json!("p"), None), (1, 8, json!("q"), None), (1, 9, json!("r"), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // 近似：数值精确比（旧文本序把 "10" < "9" 判错）
        assert_eq!(ev("MATCH(9,A1:A5,1)").as_num(), 1.0);
        assert_eq!(ev("MATCH(10,A1:A5,1)").as_num(), 3.0); // 重复键取最后
        assert_eq!(ev("MATCH(10,A1:A5,0)").as_num(), 2.0); // 精确取首个（A2=10, A3=10）
        assert_eq!(ev("MATCH(35,A1:A5,1)").as_num(), 4.0);
        assert_eq!(ev("MATCH(1,A1:A5,1)"), Val::Err("#N/A".into()));
        // MATCH match_type=-1 降序近似
        assert_eq!(ev("MATCH(35,C1:C5,-1)").as_num(), 2.0);
        assert_eq!(ev("MATCH(45,C1:C5,-1)").as_num(), 1.0);
        assert_eq!(ev("MATCH(60,C1:C5,-1)"), Val::Err("#N/A".into()));
        assert_eq!(ev("MATCH(5,C1:C5,-1)").as_num(), 5.0); // 降序取 >= 5 的最小项（末行 10）
        // VLOOKUP：近似默认、数字精确、重复取最后、小数索引截断、错误传播
        assert_eq!(ev("VLOOKUP(9,A1:B5,2,TRUE)"), Val::Str("a".into()));
        assert_eq!(ev("VLOOKUP(10,A1:B5,2,TRUE)"), Val::Str("c".into()));
        assert_eq!(ev("VLOOKUP(10,A1:B5,2,FALSE)"), Val::Str("b".into()));
        assert_eq!(ev("VLOOKUP(\"banana\",D1:E3,2,FALSE)").as_num(), 20.0);
        assert_eq!(ev("VLOOKUP(\"B*\",D1:E3,2,FALSE)").as_num(), 20.0);
        assert_eq!(ev("VLOOKUP(\"Apple\",D1:E3,2.7,FALSE)").as_num(), 10.0);
        assert_eq!(ev("VLOOKUP(1/0,A1:B5,2)"), Val::Err("#DIV/0!".into()));
        // HLOOKUP 近似默认
        assert_eq!(ev("HLOOKUP(15,H1:J2,2)"), Val::Str("q".into()));
        // LOOKUP：二分跳过异类型；两参数组形式
        assert_eq!(ev("LOOKUP(999999999999,A1:A5)").as_num(), 50.0);
        assert_eq!(ev("LOOKUP(35,A1:B5,G1:G5)").as_num(), 400.0);
        // XLOOKUP / XMATCH：不区分大小写、通配符、数字精确比
        assert_eq!(ev("XMATCH(\"banana\",D1:D3)").as_num(), 2.0);
        assert_eq!(ev("XMATCH(\"B*\",D1:D3,2)").as_num(), 2.0);
        assert_eq!(ev("XMATCH(0.3,F1:F3)").as_num(), 1.0);
        assert_eq!(ev("XLOOKUP(\"banana\",D1:D3,E1:E3)").as_num(), 20.0);
        assert_eq!(ev("XLOOKUP(\"B*\",D1:D3,E1:E3,\"\",2)").as_num(), 20.0);
        assert_eq!(ev("XLOOKUP(0.35,F1:F3,E1:E3,\"\",1)").as_num(), 30.0);
        assert_eq!(ev("XLOOKUP(1,F1:F3,E1:E3,\"\",0,9)"), Val::Err("#VALUE!".into()));
        // SWITCH 文本不区分大小写
        assert_eq!(ev("SWITCH(\"apple\",\"Apple\",1,0)").as_num(), 1.0);
        // 纯函数：通配符与 ~ 转义
        assert!(lookup_equal_exact(&Val::Str("b*".into()), &Val::Str("Banana".into()), true));
        assert!(!lookup_equal_exact(&Val::Str("b*".into()), &Val::Num(2.0), true));
        assert!(lookup_equal_exact(&Val::Str("~x".into()), &Val::Str("x".into()), true));
        assert_eq!(find_lookup_exact(&Val::Str("b*".into()), &[Val::Str("Apple".into()), Val::Str("Banana".into())], true, false), Some(1));
    }

    #[test]
    fn eval_xlookup_binary_phase28() {
        // v0.430：XLOOKUP/XMATCH 二分（search_mode ±2）与空白格语义对齐 Excel/GridCraft
        let s = session(vec![
            // A1:A5 升序数字，B1:B5 返回值
            (0, 0, json!(10), None), (0, 1, json!("a"), None),
            (1, 0, json!(20), None), (1, 1, json!("b"), None),
            (2, 0, json!(30), None), (2, 1, json!("c"), None),
            (3, 0, json!(40), None), (3, 1, json!("d"), None),
            (4, 0, json!(50), None), (4, 1, json!("e"), None),
            // C1:C5 降序数字
            (0, 2, json!(50), None), (1, 2, json!(40), None), (2, 2, json!(30), None),
            (3, 2, json!(20), None), (4, 2, json!(10), None),
            // E1:E5 混合类型（E2 真空白）；F1:F5 返回值
            (0, 4, json!(0), None), (0, 5, json!(100), None),
            (1, 5, json!(200), None),
            (2, 4, json!(10), None), (2, 5, json!(300), None),
            (3, 4, json!("x"), None), (3, 5, json!(400), None),
            (4, 4, json!(true), None), (4, 5, json!(500), None),
            // G1:G5 升序含重复键
            (0, 6, json!(10), None), (1, 6, json!(20), None), (2, 6, json!(30), None),
            (3, 6, json!(30), None), (4, 6, json!(50), None),
            // H1:H5 Excel 升序（数字 < 逻辑 < 空白），H4/H5 真空白；I1:I5 返回值
            (0, 7, json!(10), None), (0, 8, json!(100), None),
            (1, 7, json!(20), None), (1, 8, json!(200), None),
            (2, 7, json!(true), None), (2, 8, json!(300), None),
            (3, 8, json!(400), None), (4, 8, json!(500), None),
            // J1:J3 文本键，K1:K3 返回值
            (0, 9, json!("Apple"), None), (0, 10, json!(10), None),
            (1, 9, json!("Banana"), None), (1, 10, json!(20), None),
            (2, 9, json!("Cherry"), None), (2, 10, json!(30), None),
        ]);
        let sh = &s.workbook.sheets[0];
        let ev = |f: &str| eval_with(f, sh, &mut HashSet::new()).unwrap();
        // 二分精确（升序/降序）
        assert_eq!(ev("XMATCH(30,A1:A5,0,2)").as_num(), 3.0);
        assert_eq!(ev("XMATCH(40,C1:C5,0,-2)").as_num(), 2.0);
        assert_eq!(ev("XLOOKUP(40,C1:C5,B1:B5,\"\",0,-2)"), Val::Str("b".into()));
        // 二分近似 match_mode=-1（next smaller）：升序取最后 <= x；降序取首个 <= x
        assert_eq!(ev("XMATCH(35,A1:A5,-1,2)").as_num(), 3.0);
        assert_eq!(ev("XMATCH(35,C1:C5,-1,-2)").as_num(), 3.0);
        assert_eq!(ev("XLOOKUP(35,A1:A5,B1:B5,\"\",-1,2)"), Val::Str("c".into()));
        assert_eq!(ev("XMATCH(1,A1:A5,-1,2)"), Val::Err("#N/A".into()));
        // 二分近似 match_mode=1（next larger）：升序取首个 >= x；降序取最后 >= x
        assert_eq!(ev("XMATCH(35,A1:A5,1,2)").as_num(), 4.0);
        assert_eq!(ev("XMATCH(35,C1:C5,1,-2)").as_num(), 2.0);
        assert_eq!(ev("XLOOKUP(35,A1:A5,B1:B5,\"\",1,2)"), Val::Str("d".into()));
        assert_eq!(ev("XMATCH(60,A1:A5,1,2)"), Val::Err("#N/A".into()));
        // 重复键二分精确取首个；近似取末个 <= x
        assert_eq!(ev("XMATCH(30,G1:G5,0,2)").as_num(), 3.0);
        assert_eq!(ev("XMATCH(30,G1:G5,-1,2)").as_num(), 4.0);
        // 二分不支持通配符，退化为精确
        assert_eq!(ev("XLOOKUP(\"b*\",J1:J3,K1:K3,\"none\",2,2)"), Val::Str("none".into()));
        // 线性近似只与同类型格比较（不再让文本/逻辑格参与 val_cmp）
        assert_eq!(ev("XMATCH(5,E1:E5,-1)").as_num(), 1.0);
        assert_eq!(ev("XMATCH(25,E1:E5,1)"), Val::Err("#N/A".into()));
        // 空白格查找值只匹配空白格，绝不与 0 混淆
        assert_eq!(ev("XMATCH(E2,E1:E5)").as_num(), 2.0);
        assert_eq!(ev("XLOOKUP(E2,E1:E5,F1:F5,\"none\")").as_num(), 200.0);
        assert_eq!(ev("XLOOKUP(0,E1:E5,F1:F5,\"none\")").as_num(), 100.0);
        // 空白在二分排序中总排最后（H4 是首个空白）
        assert_eq!(ev("XMATCH(E2,H1:H5,0,2)").as_num(), 4.0);
        assert_eq!(ev("XLOOKUP(E2,H1:H5,I1:I5,\"none\",0,2)").as_num(), 400.0);
        assert_eq!(ev("XMATCH(0,H1:H5,0,2)"), Val::Err("#N/A".into()));
        // 线性反向 + 通配符 + 参数校验
        assert_eq!(ev("XLOOKUP(\"b*\",J1:J3,K1:K3,\"\",2,-1)").as_num(), 20.0);
        assert_eq!(ev("XMATCH(1,A1:A5,0,3)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("XMATCH(1,A1:A5,9)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("XMATCH(1,A1:A5,\"x\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("XLOOKUP(1,A1:A5,B1:B5,\"\",0,3)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("XLOOKUP(1,A1:A5,B1:B5,\"\",\"x\",1)"), Val::Err("#VALUE!".into()));
        // 纯函数：空白总排最后（升序/降序）
        let blank = None;
        let num = Some(&Val::Num(1.0));
        assert_eq!(xl_cmp(blank, num, false), std::cmp::Ordering::Greater);
        assert_eq!(xl_cmp(blank, num, true), std::cmp::Ordering::Greater);
        assert_eq!(xl_cmp(blank, blank, true), std::cmp::Ordering::Equal);
    }

    #[test]
    fn eval_criteria_date_phase29() {
        let s25 = ymd_to_serial(2025, 1, 1, false).unwrap();
        let s26 = ymd_to_serial(2025, 1, 2, false).unwrap();
        let s24 = ymd_to_serial(2024, 12, 31, false).unwrap();
        // ---- criteria_date_serial 纯函数 ----
        assert_eq!(criteria_date_serial("2025-01-01", false), Some(s25));
        assert_eq!(criteria_date_serial("2025/1/1", false), Some(s25));
        assert_eq!(criteria_date_serial("1/1/2025", false), Some(s25));
        assert_eq!(criteria_date_serial("1/1/25", false), Some(s25));
        assert_eq!(criteria_date_serial("25-1-1", false), Some(s25));
        assert_eq!(criteria_date_serial("1-Jan-2025", false), Some(s25));
        assert_eq!(criteria_date_serial("Jan 1, 2025", false), Some(s25));
        assert_eq!(criteria_date_serial("95-1-1", false), Some(ymd_to_serial(1995, 1, 1, false).unwrap()));
        assert_eq!(criteria_date_serial("not a date", false), None);
        assert_eq!(criteria_date_serial("a*b/2025", false), None);
        assert_eq!(criteria_date_serial("2025-01-01", true), Some(s25 - 1462.0));
        // ---- criteria_matches 日期等值/序口径 ----
        assert!(criteria_matches(&Val::Num(s25 + 1.0), ">2025/1/1", false));
        assert!(!criteria_matches(&Val::Num(s25), ">2025/1/1", false));
        assert!(criteria_matches(&Val::Num(s25), ">=1/1/25", false));
        assert!(criteria_matches(&Val::Str("2025-01-02".into()), ">2025/1/1", false));
        assert!(!criteria_matches(&Val::Str("hello".into()), ">2025/1/1", false));
        assert!(criteria_matches(&Val::Num(s25 - 1462.0), "2025-01-01", true));
        // ---- criteria_limit 255 字符口径 ----
        assert_eq!(criteria_limit(&"a".repeat(255), true), Ok("a".repeat(255)));
        assert_eq!(criteria_limit(&"a".repeat(256), true), Err(()));
        assert_eq!(criteria_limit(&"a".repeat(256), false), Ok("a".repeat(255)));
        // ---- session 全链：条件统计 + 数据库条件 + 255 限制 ----
        let mut book = wb(vec![
            (0, 0, json!(s24), None),
            (1, 0, json!(s25), None),
            (2, 0, json!(s26), None),
            (3, 0, json!("notes"), None),
            (0, 1, json!(10), None),
            (1, 1, json!(20), None),
            (2, 1, json!(30), None),
            (3, 1, json!(40), None),
            // 数据库 A5:B7 + 条件 D5:E6
            (4, 0, json!("Date"), None), (4, 1, json!("Amount"), None),
            (5, 0, json!(s25), None), (5, 1, json!(100), None),
            (6, 0, json!(s26), None), (6, 1, json!(200), None),
            (4, 3, json!("Date"), None), (4, 4, json!("Amount"), None),
            (5, 3, json!(">=2025/1/1"), None),
        ]);
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        assert_eq!(ev("COUNTIF(A1:A4,\">2024/12/31\")").as_num(), 2.0);
        assert_eq!(ev("COUNTIF(A1:A4,\"2025-01-01\")").as_num(), 1.0);
        assert_eq!(ev("SUMIF(A1:A4,\">=1/1/25\",B1:B4)").as_num(), 50.0);
        assert_eq!(ev("AVERAGEIF(A1:A4,\">2024/12/31\",B1:B4)").as_num(), 25.0);
        assert_eq!(ev("COUNTIFS(A1:A4,\">=1/1/25\",B1:B4,\">=20\")").as_num(), 2.0);
        assert_eq!(ev("SUMIFS(B1:B4,A1:A4,\">=1/1/25\",B1:B4,\"<30\")").as_num(), 20.0);
        assert_eq!(ev("MAXIFS(B1:B4,A1:A4,\">=1/1/25\")").as_num(), 30.0);
        assert_eq!(ev("MINIFS(B1:B4,A1:A4,\">=1/1/25\")").as_num(), 20.0);
        assert_eq!(ev("DSUM(A5:B7,\"Amount\",D5:E6)").as_num(), 300.0);
        assert_eq!(ev("COUNTIF(A1:A4,\"<>2025-01-01\")").as_num(), 3.0);
        assert_eq!(ev(&format!("COUNTIF(A1:A4,\"{}\")", "a".repeat(256))), Val::Err("#VALUE!".into()));
        assert_eq!(ev(&format!("COUNTIFS(A1:A4,\"{}\",B1:B4,\">0\")", "a".repeat(256))).as_num(), 0.0);
        // 1904 工作簿：日期条件按系统解析
        let mut b04 = wb(vec![(0, 0, json!(ymd_to_serial(2025, 1, 1, true).unwrap()), None)]);
        b04.date_1904 = true;
        assert_eq!(eval_in_book("COUNTIF(A1:A1,\"2025-01-01\")", &b04, "Sheet1", &mut HashSet::new()).unwrap().as_num(), 1.0);
    }

    #[test]
    fn eval_logic_semantics_phase30() {
        // ---- logical_bool 纯函数口径 ----
        assert_eq!(logical_bool(&Val::Bool(true)), Val::Bool(true));
        assert_eq!(logical_bool(&Val::Num(0.0)), Val::Bool(false));
        assert_eq!(logical_bool(&Val::Num(-2.5)), Val::Bool(true));
        assert_eq!(logical_bool(&Val::Str("true".into())), Val::Bool(true));
        assert_eq!(logical_bool(&Val::Str(" FALSE ".into())), Val::Bool(false));
        assert_eq!(logical_bool(&Val::Str("".into())), Val::Bool(false));
        assert_eq!(logical_bool(&Val::Str("abc".into())), Val::Err("#VALUE!".into()));
        assert_eq!(logical_bool(&Val::Err("#DIV/0!".into())), Val::Err("#DIV/0!".into()));
        // ---- logical_args 引用文本/空白忽略、错误传播 ----
        let mut book = wb(vec![
            (0, 0, json!(true), None),
            (1, 0, json!("ignore me"), None),
            (2, 0, json!(0), None), // 下方改为真空白格
            (3, 0, json!("x"), None),
            (4, 0, json!(10), None),
        ]);
        book.sheets[0].cells[2].v = None;
        let rng = |r1: u32, r2: u32| Arg::Range(RangeVal {
            r1,
            c1: 0,
            rows: (r2 - r1 + 1) as usize,
            cols: 1,
            vals: book.sheets[0].cells.iter().filter(|c| c.c == 0 && c.r >= r1 && c.r <= r2)
                .map(|c| c.v.as_ref().map(json_to_val).unwrap_or(Val::Num(0.0))).collect(),
            blanks: (r1..=r2).map(|r| book.sheets[0].cells.iter()
                .any(|c| c.r == r && c.c == 0 && c.v.is_none())).collect(),
            sheet: None,
        });
        assert_eq!(logical_args(&[rng(0, 2)]), Ok(vec![true]));
        assert_eq!(logical_args(&[rng(3, 4)]), Ok(vec![true]));
        assert_eq!(logical_args(&[rng(3, 3)]), Err(Val::Err("#VALUE!".into())));
        assert_eq!(logical_args(&[Arg::Scalar(Val::Str("abc".into()))]), Err(Val::Err("#VALUE!".into())));
        assert_eq!(logical_args(&[]), Err(Val::Err("#VALUE!".into())));
        // ---- session 全链 ----
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        assert_eq!(ev("IF(1/0,1,2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("IF(\"abc\",1,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("IF(\"TRUE\",1,2)"), Val::Num(1.0));
        assert_eq!(ev("IF(TRUE)"), Val::Bool(true));
        assert_eq!(ev("IF(FALSE)"), Val::Bool(false));
        assert_eq!(ev("IF(0,1)"), Val::Bool(false));
        assert_eq!(ev("IFS(1/0,1,TRUE,2)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("IFS(\"x\",1,TRUE,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("IFS(TRUE,1,2)"), Val::Err("#N/A".into()));
        assert_eq!(ev("AND(1/0,TRUE)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("AND(\"abc\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("AND(A1:A3)"), Val::Bool(true));
        assert_eq!(ev("AND(A4:A4)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("OR(FALSE,A1:A3)"), Val::Bool(true));
        assert_eq!(ev("XOR(1/0,TRUE)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("NOT(1/0)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("NOT(\"abc\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("NOT(0)"), Val::Bool(true));
        assert_eq!(ev("SWITCH(1/0,1,\"a\",\"d\")"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("SWITCH(1,1/0,\"a\",\"d\")"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("CHOOSE(1/0,\"a\",\"b\")"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("IFERROR(1/0,9)"), Val::Num(9.0));
        assert_eq!(ev("IFNA(1/0,9)"), Val::Err("#DIV/0!".into()));
    }

    #[test]
    fn eval_text_index_phase31() {
        let ch = |s: &str| s.chars().collect::<Vec<char>>();
        // ---- wildcard_find_at 纯函数 ----
        assert_eq!(wildcard_find_at(&ch("Banana"), &ch("a*a"), 0), Some(1));
        assert_eq!(wildcard_find_at(&ch("Banana"), &ch("B?n"), 0), Some(0));
        assert_eq!(wildcard_find_at(&ch("a*b"), &ch("a~*b"), 0), Some(0));
        assert_eq!(wildcard_find_at(&ch("abc"), &ch("*z"), 0), None);
        assert_eq!(wildcard_find_at(&ch("abc"), &[], 2), Some(2));
        assert_eq!(wildcard_find_at(&ch("a1b1c"), &ch("?1*"), 1), Some(2));
        assert_eq!(wildcard_find_at(&ch("a1b2"), &ch("?1*"), 1), None);
        // ---- text_instances_multi：多分隔符、最长优先、负向扫描 ----
        assert_eq!(text_instances_multi(&ch("a-b_c"), &[ch("-"), ch("_")], false, false), vec![(1, 2), (3, 4)]);
        assert_eq!(text_instances_multi(&ch("a--b"), &[ch("-"), ch("--")], false, false), vec![(1, 3)]);
        assert_eq!(text_instances_multi(&ch("A-B"), &[ch("-")], true, false), vec![(1, 2)]);
        assert_eq!(text_instances_multi(&ch("a-b_c"), &[ch("-"), ch("_")], false, true), vec![(1, 2), (3, 4)]);
        assert_eq!(text_instances_multi(&ch("abc"), &[], false, false), Vec::<(usize, usize)>::new());
        // ---- text_index_arg 纯函数 ----
        assert_eq!(text_index_arg(Some(&Val::Num(2.7)), 1.0), Ok(2.7));
        assert_eq!(text_index_arg(Some(&Val::Bool(true)), 0.0), Ok(1.0));
        assert_eq!(text_index_arg(Some(&Val::Str("3".into())), 0.0), Ok(3.0));
        assert_eq!(text_index_arg(Some(&Val::Str("bad".into())), 0.0), Err(Val::Err("#VALUE!".into())));
        assert_eq!(text_index_arg(Some(&Val::Err("#DIV/0!".into())), 0.0), Err(Val::Err("#DIV/0!".into())));
        // ---- session 全链 ----
        let book = wb(vec![(0, 0, json!("-"), None), (1, 0, json!("_"), None)]);
        let ev = |f: &str| eval_in_book(f, &book, "Sheet1", &mut HashSet::new()).unwrap();
        assert_eq!(ev("LEFT(\"Hello\",-1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("LEFT(\"Hello\",\"bad\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("LEFT(\"Hello\",TRUE)"), Val::Str("H".into()));
        assert_eq!(ev("RIGHT(\"Hello\",-1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MID(\"Hello\",0,2)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("MID(\"Hello\",1,-1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REPLACE(\"Hello\",0,2,\"X\")"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("REPLACE(\"Hello\",1,-1,\"X\")"), Val::Err("#VALUE!".into()));
        let trim_tab = format!("TRIM(\"  a\t b  \")");
        assert_eq!(ev(&trim_tab), Val::Str("a\t b".into()));
        assert_eq!(ev("FIND(\"a\",\"Banana\",0)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FIND(\"a\",\"Banana\",7)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("FIND(\"\",\"abc\",2)").as_num(), 2.0);
        assert_eq!(ev("SEARCH(\"a*a\",\"Banana\")").as_num(), 2.0);
        assert_eq!(ev("SEARCH(\"b?n\",\"Banana\")").as_num(), 1.0);
        assert_eq!(ev("SEARCH(\"~*\",\"a*b\")").as_num(), 2.0);
        assert_eq!(ev("FIND(\"*\",\"a*b\")").as_num(), 2.0);
        assert_eq!(ev("SUBSTITUTE(\"a-a-a\",\"a\",\"b\",0)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("SUBSTITUTE(\"a-a-a\",\"a\",\"b\",-1)"), Val::Err("#VALUE!".into()));
        assert_eq!(ev("SUBSTITUTE(\"a-a-a\",\"a\",\"b\",2.9)"), Val::Str("a-b-a".into()));
        assert_eq!(ev("SUBSTITUTE(\"a-a-a\",\"a\",\"b\",1/0)"), Val::Err("#DIV/0!".into()));
        assert_eq!(ev("TEXTAFTER(\"a-b_c\",A1:A2,1)"), Val::Str("b_c".into()));
        assert_eq!(ev("TEXTBEFORE(\"c_b-a\",A1:A2,-1)"), Val::Str("c_b".into()));
        assert_eq!(ev("TEXTBEFORE(\"x\",\"-\",1,0,0,\"none\")"), Val::Str("none".into()));
        assert_eq!(ev("TEXTBEFORE(\"abc\",\"-\",1,0,1)"), Val::Str("abc".into()));
    }
}
