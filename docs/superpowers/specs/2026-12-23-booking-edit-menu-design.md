# 編輯預約、登錄預約視窗：按鈕重新設計（C 清單列）

業主 2026-12-23：原本的按鈕大小不一、字體不一、排版亂，要重新設計成手機和電腦都工整一致、配色俐落。看過三版後先選 C，用起來不喜歡再改成 A。

三版對照圖：https://claude.ai/artifact/1EZ4HNk3Mbqucp3sfAvqxu （私人連結）

## 現在的設計（C）

- 一個動作一行，行高 48px，行與行之間一條髮絲線。順序：改時段、改客人/方案、（一對二）設定同行、移除同行、取消預約、（連續預約）取消全部預約。
- 前面幾行右側有箭頭，點了在那一行下面展開，再點一次收合，同時只開一個。「移除同行」和兩顆取消沒有箭頭，直接執行（取消會先跳確認）。
- 展開區裡的按鈕和輸入框一律 44px 高、直角，兩欄對齊或佔滿整行。日期和時間並排。
- 視窗裡所有按鈕同一種字：14px／700。
- 顏色：主要動作 `--brand-700` 實心白字（比 `--brand-600` 深一階，白字較清楚）；次要動作 `--brand-700` 框線；展開中的那行文字轉 `--brand-700`；取消類只有文字是 `--err-fg`。

## 登錄預約視窗（同一套）

業主看過 C 之後要求「確認登錄」「新增客人」「建立方案」「新增同行客人」也改成同一套，看過再決定要不要合併。

- 四顆都是主要動作：44px 高、直角、深天藍實心、14px／700。「預覽」和「確認登錄」左右等寬；其他三顆佔滿整行。
- 「新增方案」原本是右上角的小按鈕，改成選方案下面的一行，點了在下面展開。「開啟循環」也是一行，勾了在下面展開。
- 循環的欄位排成同一組欄線：每＿週、共＿次、到＿日期，星期七格等寬。
- 視窗裡的輸入框與下拉一律 44px、直角、16px 字，提示字 14px。
- 選套裝的元件（`package-plan-picker.js`）和後台共用，直角樣式只套在 `#regm-body` 裡，後台不變。
- 視窗寬度小於 360px 時，外圍留白從 16px 縮成 8px，日期和方案金額才放得下。兩個視窗都適用。

## 不變的

每個動作做的事、確認訊息、API、通知都不變。

## 如果要改成 A（分頁＋線框）

資料與動作都一樣，只換 `public/booking-edit-view.js` 的結構和這幾條樣式；`.bke-btn`、`.bke-field`、`.bke-grid` 照用。登錄預約視窗只有「新增方案」「開啟循環」兩行用到清單列，改 A 時再一起決定。

- 「改時段｜改客人/方案」（一對二多「同行」）連成一條等寬分頁，展開區固定在分頁正下方。「移除同行」收進「同行」分頁。
- 取消類兩顆等寬放最下面，上方一條髮絲線。

```css
.bke-tabs{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);border:1px solid var(--ink);}
.bke-tab{height:42px;border:0;background:#fff;color:var(--ink);}
.bke-tab+.bke-tab{border-left:1px solid var(--ink);}
.bke-tab[aria-expanded="true"]{background:var(--ink);color:#fff;}
.bke-panel{padding:16px 0 0;}
.bke-danger-zone{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:20px;padding-top:16px;border-top:1px solid var(--line);}
.bke-danger-zone .bke-btn{border-color:var(--err-line);color:var(--err-fg);}
```
