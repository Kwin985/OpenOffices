    /// v0.243 产物对撞：把固定夹具的 ods_xml 写到环境变量指定文件，供两版源码 md5 比对。
    #[test]
    #[ignore]
    fn dump_index_collision_xml() {
        use crate::xlsx::{CellPayload, CellLinkPayload, CellNotePayload, MergeRange, SheetPayload, WorkbookPayload};
        let mut cells = Vec::new();
        for r in 0..40u32 {
            for c in 0..12u32 {
                cells.push(CellPayload {
                    r, c,
                    v: Some(serde_json::json!(format!("v{}_{}", r, c))),
                    ..Default::default()
                });
            }
        }
        // 重复键 + 合并 + 批注 + 链接：覆盖索引四条查询腿
        cells.push(CellPayload { r: 7, c: 7, v: Some(serde_json::json!("dup")), ..Default::default() });
        let sheet = SheetPayload {
            name: "对撞".into(),
            cells,
            merges: vec![MergeRange { start_row: 2, start_column: 2, end_row: 5, end_column: 6 }],
            notes: vec![CellNotePayload { r: 3, c: 4, text: "注".into(), ..Default::default() }],
            links: vec![CellLinkPayload { r: 9, c: 8, url: Some("https://e.com/x".into()), ..Default::default() }],
            ..Default::default()
        };
        let wb = WorkbookPayload { sheets: vec![sheet], ..Default::default() };
        let (content, styles) = crate::ods::ods_xml(&wb);
        let path = std::env::var("ODS_DUMP_PATH").expect("ODS_DUMP_PATH");
        std::fs::write(path, format!("{}\n<!--STYLE-->\n{}", content, styles)).expect("write dump");
    }

