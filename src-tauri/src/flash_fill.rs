//! 快速填充 / Flash Fill（v0.358，对标 GridCraft 方向 2）
//!
//! 用户在新列手填 1~2 个例子，从例子反推转换规则，应用到整列。
//! 纯函数、零依赖、可独立测试：只认「有明确算法语义」的几类变换，不猜自然语言。
//!
//! 支持的变换（按推断优先级）：
//!   - Upper / Lower —— 大小写
//!   - ExtractDigits —— 抽数字
//!   - SplitReorder —— 按分隔符切分、按序重排、用连接符拼回
//!     （覆盖 "Doe, John" → "John Doe"、"a-b" → "a b" 这类经典 Flash Fill）
//!
//! 诚实边界：不做正则合成、不做 OCR 式模式、不做跨列多字段融合。
//! 例子不足以唯一确定规则时返回 None，让调用方如实告知用户，不猜一个错答案。

/// 一种可从例子反推的字符串变换。
#[derive(Debug, Clone, PartialEq)]
pub enum Transform {
    Upper,
    Lower,
    ExtractDigits,
    SplitReorder {
        sep: String,
        order: Vec<usize>,
        join: String,
    },
}

impl Transform {
    pub fn describe(&self) -> String {
        match self {
            Transform::Upper => "转大写".into(),
            Transform::Lower => "转小写".into(),
            Transform::ExtractDigits => "提取数字".into(),
            Transform::SplitReorder { sep, order, join } => {
                format!("按 {sep:?} 切分→重排 {order:?}→用 {join:?} 拼接")
            }
        }
    }
}

/// 应用一种变换到单个字符串。
pub fn apply_one(t: &Transform, s: &str) -> String {
    match t {
        Transform::Upper => s.to_uppercase(),
        Transform::Lower => s.to_lowercase(),
        Transform::ExtractDigits => s.chars().filter(|c| c.is_ascii_digit()).collect(),
        Transform::SplitReorder { sep, order, join } => {
            let parts: Vec<&str> = s.split(sep).collect();
            order
                .iter()
                .filter_map(|&i| parts.get(i).copied())
                .collect::<Vec<_>>()
                .join(join)
        }
    }
}

/// 给定切分后的 parts 与目标串，猜「按什么顺序、用什么连接符拼出目标」。
/// 只试长度 ≤ 5 的排列（Flash Fill 的例子 typically 就两三段），不做重复取段。
fn guess_order(parts: &[&str], target: &str, join: &str) -> Option<Vec<usize>> {
    fn permute(
        parts: &[&str],
        target: &str,
        join: &str,
        chosen: &mut Vec<usize>,
        used: &mut Vec<bool>,
    ) -> Option<Vec<usize>> {
        // 当前已选段拼出来正好等于目标即成功——允许只用部分段（如 "a-b-c"→"c-a" 丢中段）
        let got = chosen.iter().map(|&i| parts[i]).collect::<Vec<_>>().join(join);
        if got == target {
            return Some(chosen.clone());
        }
        // 已拼出的前缀必须是目标前缀，否则再加段也只会更长、更不可能相等
        if !target.starts_with(&got) {
            return None;
        }
        for i in 0..parts.len() {
            if used[i] {
                continue;
            }
            let next = if chosen.is_empty() {
                parts[i].to_string()
            } else {
                format!("{got}{join}{}", parts[i])
            };
            if !target.starts_with(&next) {
                continue;
            }
            used[i] = true;
            chosen.push(i);
            if let Some(found) = permute(parts, target, join, chosen, used) {
                return Some(found);
            }
            chosen.pop();
            used[i] = false;
        }
        None
    }

    if parts.len() > 5 {
        return None;
    }
    let mut chosen = Vec::new();
    let mut used = vec![false; parts.len()];
    permute(parts, target, join, &mut chosen, &mut used)
}

/// 从若干 (源, 例子) 对里推断唯一成立的变换。
/// 全部例子都满足才算成功；只要有一条对不上就换规则；没有规则满足则 None。
pub fn infer(pairs: &[(String, String)]) -> Option<Transform> {
    if pairs.is_empty() {
        return None;
    }
    // 一、大小写 / 抽数字这类无参数变换
    for t in [Transform::Upper, Transform::Lower, Transform::ExtractDigits] {
        if pairs.iter().all(|(s, o)| apply_one(&t, s) == *o) {
            return Some(t);
        }
    }
    // 二、切分重排：分隔符 × 连接符的笛卡尔积，从第一对猜序、再验证全部对
    const SEPS: [&str; 6] = [", ", " ", ",", "-", "_", "/"];
    const JOINS: [&str; 5] = [" ", ", ", ",", "", "-"];
    for sep in SEPS {
        let parts: Vec<&str> = pairs[0].0.split(sep).collect();
        if parts.len() < 2 || parts.len() > 5 {
            continue;
        }
        for join in JOINS {
            if let Some(order) = guess_order(&parts, &pairs[0].1, join) {
                let t = Transform::SplitReorder {
                    sep: sep.to_string(),
                    order,
                    join: join.to_string(),
                };
                if pairs.iter().all(|(s, o)| apply_one(&t, s) == *o) {
                    return Some(t);
                }
            }
        }
    }
    None
}

/// 把推断出的变换应用到一串源值。
pub fn apply_all(t: &Transform, sources: &[String]) -> Vec<String> {
    sources.iter().map(|s| apply_one(t, s)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(xs: &[(&str, &str)]) -> Vec<(String, String)> {
        xs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn infers_case_and_digits() {
        assert_eq!(infer(&pairs(&[("abc", "ABC"), ("hello", "HELLO")])), Some(Transform::Upper));
        assert_eq!(infer(&pairs(&[("ABC", "abc")])), Some(Transform::Lower));
        assert_eq!(
            infer(&pairs(&[("a1b2", "12"), ("x-99", "99")])),
            Some(Transform::ExtractDigits)
        );
    }

    #[test]
    fn infers_split_reorder() {
        // "Doe, John" → "John Doe"
        let t = infer(&pairs(&[("Doe, John", "John Doe"), ("Smith, Ann", "Ann Smith")]));
        assert_eq!(
            t,
            Some(Transform::SplitReorder {
                sep: ", ".into(),
                order: vec![1, 0],
                join: " ".into(),
            })
        );
        if let Some(t) = t {
            assert_eq!(apply_one(&t, "Lee, Bruce"), "Bruce Lee");
        }
    }

    #[test]
    fn infers_three_part_reorder() {
        let t = infer(&pairs(&[("a-b-c", "c-a")]));
        assert!(matches!(t, Some(Transform::SplitReorder { .. })), "得到 {t:?}");
        if let Some(t) = t {
            assert_eq!(apply_one(&t, "x-y-z"), "z-x");
        }
    }

    #[test]
    fn ambiguous_or_unsupported_returns_none() {
        // 两条例子对不上任何统一规则
        assert_eq!(infer(&pairs(&[("abc", "XYZ"), ("q", "?")])), None);
        // 空例子不猜
        assert_eq!(infer(&[]), None);
        // 自然语言式改写不在能力集
        assert_eq!(infer(&pairs(&[("hello world", "hi")])), None);
    }

    #[test]
    fn apply_all_maps_each_source() {
        let t = Transform::ExtractDigits;
        assert_eq!(
            apply_all(&t, &["a1".into(), "b22".into(), "none".into()]),
            vec!["1", "22", ""]
        );
    }
}
