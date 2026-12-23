# CLAUDE.md

## Design Context

設計相關工作先讀這兩份文件：

- **PRODUCT.md**（策略層）：register 預設 `brand`（公開頁是招生門面；員工工具頁逐任務切 product）。定位：「小健身房全自動營運＋零門檻預約」。個性：俐落、可靠、運動感。信念階梯：專業→真實→簡單。反面清單：過時的土網頁、AI 樣板感。
- **DESIGN.md**（視覺層）：北極星「天空下的訓練場」。競速天藍單一強調色、Archivo tabular 數字錨點、6px 狀態點、方角實心鈕、髮絲線分層（平面優先，陰影留給懸浮層）。Named Rules：One-Sky／White-on-Sky／Tabular／Hairline／Rail／Dot。
- 視覺分兩層：門面層「天藍海報」（`public/facade.css`）用在 index／group／coaches／login／line-bind；工具層「Nike 技術美學」用在 my-schedule／admin／coach／checkin。quote.html 是正式文件白紙風，不載入 facade.css。
- 佐證素材放 `.impeccable/assets/proof/`（目前僅規劃引用 Google 評論）。
