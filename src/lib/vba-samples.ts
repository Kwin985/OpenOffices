// VBA 样例（v0.329）
//
// 这两个字符串原先住在 vba.ts，而 macro.ts 又要拿表格样例当内置宏，
// 于是 macro ↔ vba 形成环。静态打包时求值顺序恰好成立，改成按需加载后
// 这个环会变成 TDZ（Cannot access 'VBA_BOOK_SAMPLE' before initialization）。
// 样例只是字符串，搬到独立模块即可：macro 与 vba 都向下依赖它，不再互相依赖。

/** 一条能跑的 VBA 样例（文档侧）。既是面板上一键填入的工具，
 *  也是"VBA 宏长什么样"的活样子：过程、Dim、With、Find、字符串函数、MsgBox 都在里面。 */
export const VBA_SAMPLE = `' 把全篇的 "old" 换成 "new"，顺带报告换了几处
Sub Main()
    Dim n As Long
    With ActiveDocument.Content.Find
        .Text = "old"
        .Replacement.Text = "new"
        .Execute Replace:=wdReplaceAll
    End With
    n = ActiveDocument.Words.Count
    MsgBox "换完了，全文现在有 " & n & " 个词"
End Sub`

/** 一条能跑的 VBA 样例（表格侧）。把 A 列前 6 行的平均写进 A8，
 *  超过平均的格子刷红：Set / With / Cells / Range / Value / For Each /
 *  Interior.Color / IsNumeric 这一套都在里面。 */
export const VBA_BOOK_SAMPLE = `' A1:A6 的平均写进 A8，超过平均的格子刷成红色
Sub Main()
    Dim ws As Worksheet
    Set ws = ThisWorkbook.ActiveSheet
    Dim i As Long, n As Long
    Dim sum As Double
    n = 0
    sum = 0
    For i = 1 To 6
        If IsNumeric(ws.Cells(i, 1).Value) Then
            sum = sum + ws.Cells(i, 1).Value
            n = n + 1
        End If
    Next i
    If n = 0 Then
        MsgBox "A1:A6 里一个数都没有"
        Exit Sub
    End If
    ws.Range("A8").Value = sum / n
    Dim c As Range
    For Each c In ws.Range("A1:A6")
        If IsNumeric(c.Value) Then
            If c.Value > ws.Range("A8").Value Then c.Interior.Color = vbRed
        End If
    Next c
    MsgBox "平均 " & ws.Range("A8").Value & "，超过平均的已标红"
End Sub`
