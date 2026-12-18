# 設計メモ

## データの流れ

```
入力（タップ／キーボード／鍵盤／手書き／PDF取り込み）
        │
        ▼
   Editor（src/editor/editor.ts） ── 元に戻す用のスナップショット
        │ 変更通知
        ├──▶ render（VexFlowでSVG描画） ──▶ 画面 / PDF
        └──▶ storage（IndexedDBに自動保存。バックアップは src/storage/backup.ts）
```

楽譜データ（`src/model/score.ts`）は JSON にそのまま書ける形で、`schemaVersion` を持ちます。
形を変えるときは `schemaVersion` を上げ、`src/storage/local.ts` の `migrate()` に変換を足します。

- 長さはティック（4分音符 = 480、MIDIと同じ）
- 音高は `{ step, alter, octave }`。`toMidi()` / `fromMidi()` で MIDI 番号と変換
- 全パートの小節数は常に同じ。小節はいつも音符と休符でちょうど埋まっている
- 1段に声部は2つまで。`Measure.events` が声部1、省略できる `Measure.voice2` が声部2（どちらも小節をちょうど埋める）。
  声部2が休符だけになったら `normalizeMeasure()` が消すので、古いデータ・声部2のない小節は今までと同じ形。
  声部を問わず読むときは `voiceEvents(m, voice)`（なければ空）、書き換える前は `ensureVoice()`、全声部をなめるときは `measureEvents(m)`。
  `EventLocation` / `Cursor` の `voice`（省略=0）で声部を指す。音符に新しい情報を足す機能（連符・歌詞など）も、声部2の音に同じように付く

### 小節ごとの記号と弱起

- `Score.measureAttrs`：小節番号つきで、その小節からの拍子（`timeSignature`）・調号（`keyFifths`）の変更、
  リピート（`repeatStart` / `repeatEnd` / `repeatTimes`）、番号付きカッコ（`volta`）を持つ。全パート共通
- `Score.pickup`：弱起。1小節目の長さ（ティック）
- 小節の長さ・拍子・調号は必ず `capacityAt()` / `timeSigAt()` / `keyAt()` で小節ごとに求める
  （`score.timeSignature` / `score.keyFifths` は曲頭の値）
- 小節を足す・消すときは `shiftMeasureMarks()` でテンポ変更と小節の記号の番号をずらす
- 再生の順番は `playOrder()`（リピートと番号付きカッコをたどる）。`buildSchedule()` はこの順に鳴らす
- 途中の拍子変更は `Editor.setTimeSignatureAt()`。その小節から次の拍子変更の手前までを引き直す
- 途中の調号変更 `Editor.setKeyAt()` は音の高さを変えない

### 保存先（`src/storage/local.ts`）

- IndexedDB（データベース `mobile-score-editor`、ストア `scores`、行は `{ id, title, updatedAt, json }`）。
  起動時に `initStorage()`（main.ts の top-level await）が全曲をメモリに読み込むので、`listScores()` / `loadScore()` / `saveScore()` は同期のまま使える。
  書き込みは順番に IndexedDB へ流し、失敗は `onStorageError()` で知らせる。`flushStorage()` で書き込みを待てる
- 以前の版が localStorage に置いた楽譜（`score-editor:score:*` と `score-editor:index`）は、`initStorage()` が IndexedDB へ移してから消す（同じ id は新しいほう）
- 書き込みに失敗したら接続を開き直して1回やり直す（iPad は裏に回すと接続が切れる）。open は5秒で諦めて localStorage で始める（次の起動で移す）
- 書いたら BroadcastChannel（`score-editor`）で知らせ、ほかのタブは `refreshStorage()` で読み直す。画面に戻ったときも読み直す。
  開いている楽譜があちらで新しくなっていて、こちらに保存前の変更がなければ読み込む（main.ts の `pickUpExternal()`）
- 削除はゴミ箱（`trashedAt`）。30日たったら起動時に `purgeTrash()` が消す。`listScores()` はゴミ箱を除く
- IndexedDB が使えないときと `initStorage()` の前（単体テスト）は localStorage のまま。最後に開いた曲（`score-editor:last`）と画面の設定はいつも localStorage

### 予期しないエラー

- 元に戻す履歴（`Snapshot`）は小節ごとの JSON 文字列。直前の写しと同じ小節は同じ文字列を使い回すので、長い曲でも1回の操作で増えるのは変わった小節の分だけ。
  元に戻す・やり直しでも `updatedAt` は今の時刻にする
- `Editor.mutate()` は操作の途中で例外が出たら操作前の状態に戻してから投げ直す（楽譜を壊れたまま保存しない）
- main.ts の `showError()` が window の error / unhandledrejection と描画の失敗を拾ってお知らせを出す

### オフラインと更新（`public/sw.js`）

- ビルドのあと `vite.config.ts` の `precacheList()` が、dist の全ファイルの一覧と版の印（中身のハッシュ）を sw.js に書き込む。
  サービスワーカーは版ごとのキャッシュに全部を前もって入れ、古い版のキャッシュは消す
- 新しい版は待機させ（`skipWaiting` しない）、画面上に「開き直す」を出す。押したら `skip-waiting` を送って切り替え、読み込み直す。
  「あとで」の間は古い版のキャッシュが残るので、古いページの部品（PDF・取り込み）も読める

### 保存の安全策（`src/storage/backup.ts`）

- 起動時に `navigator.storage.persist()` で「消さないで」と頼む（Safari はホーム画面から開くと日数でデータを消さない）
- ファイル画面の「すべての楽譜をバックアップ」：全曲を1つの JSON（`format: "mobile-score-editor-backup"`）にまとめ、
  タッチ端末では共有シート（「"ファイル"に保存」）、それ以外はダウンロード（`saveFileToDevice()`）
- 「バックアップから戻す」：同じ id の楽譜は新しいほうを残す（`planRestore()`）。1曲だけの .json も読める
- 最後のバックアップ時刻は `score-editor:backup-at`。そのあと書き換えがあり7日たったら上に声かけを出す（`shouldRemindBackup()`）
- 保存に失敗したら（容量いっぱいなど）上のバーで知らせる。画面を離れるときは待っている自動保存をすぐ済ませる

## 描画（画面とPDF）

- PDF は `renderPage()` でページごとに描く。画面は `src/render/view.ts` の `ScoreView` が段（システム）ごとに別の SVG（`.score-system`）に描き、
  見た目が変わった段だけを描き直す（200小節の大譜表でも1打鍵あたり数ミリ秒）。
  段を描き直すかは「その段の見た目を決めるもの」を文字列にしたキー（`ScoreView.systemKey`）で決める。
  パートの音符以外の `Score` の項目（タイトル・テンポ・小節ごとの記号など）・描く幅・倍率が変わるとすべて描き直す。
  **段の見た目に効く新しい情報を足すとき**：`Score` の直下に置けば自動でキーに入る。
  段の外の音や別の段とつながるもの（スパナーのように id で指すもの）を足すときは、`systemKey` に足す
- 小節の幅は `measureContentWidth()` が小節の中身・拍子・調号・長さをキーに覚えておく
- 段・ページをまたぐタイとスラー・ヘアピンは、それぞれの段（ページ）で自分の分だけ描く

### レイアウト（改行・改ページ・1段の小節数）

- 改行・改ページは `MeasureAttrs.systemBreak` / `pageBreak`（その小節の**あと**で切る）。`Editor.setBreak()` / `toggleSystemBreak()`
- 1段の小節数は `Score.layout.measuresPerSystem`（省略で自動）。`Editor.setMeasuresPerSystem()`
- 段の分け方は `render.ts` の `breakSystems(score, fits)` だけが決める（改行の指定 → 小節数の指定 → 幅の判定 `fits`）。
  幅の計算は `layoutSystems()`、ページ分けは `paginate()`（`SystemLayout.pageBreak` で次のページへ）。画面とPDFは同じ処理
- 指定どおりだと入りきらない段は幅を比例で縮める。小節数指定時の最後の段は、上の段と小節の幅がそろうように広げる
- 画面だけ `RenderOptions.showBreaks` で段の右端に目印（↵・紙＋破線）を描く。PDFには出さない
- MusicXML では次の小節の `<print new-system="yes"/>` / `<print new-page="yes"/>`

## 画面の配置

- `header.topbar`：アプリ全体の操作（ファイル・再生・元に戻す・設定・書き出し）
- `#stage`：楽譜（`#score-wrap`）と、その上に浮かぶ表示倍率・モードの説明・お知らせ（`toast()`）
- `footer#dock`：道具バー（`.modes` に入力方法、`#palette` に道具のグループ）と入力パネル（`#input-panel`）
- アイコンは `src/ui/icons.ts`。HTML で `data-icon="名前"` を付けると `applyIcons()` が入れる

道具を足すときは `#palette` に `.group` を足すか、既存のグループに `button.tool`（アイコン＋短い名前）を足す。
ポップアップのメニューは `#measure-menu` と同じ形で作れる。

## 挿入・パート譜

- 挿入は `range.ts` の `insertEvents()`：入力位置から後ろ（その譜表・声部）を取り出し、休符にしてから「入れた音＋取り出した音」を書き直す。
  曲の終わりの休符は入れた長さまで捨てる。ずらすと連符が小節線をまたぐときは何もしない（`Editor.lastNotice` で知らせる）
- パート譜は `extractParts()`（score.ts）で選んだ譜表だけの楽譜を作り、`exportPdf(score, { partLabel })` で書き出す

## 範囲選択とコピー・貼り付け

- `src/editor/range.ts`：範囲は「パートの範囲 × 曲頭からのティック（start〜end）」（`RangeSel`）。
  パートごとに音の区切りが違っても、範囲の端で音を分け（`splitPartAt`、音符はタイでつなぐ）、
  `writeEvents()` で上書きする。小節線をまたぐ音はタイで分ける。範囲外へのタイはコピーに持ち出さない
- `Editor` の `range` / `copy()` / `cut()` / `paste()` / `deleteRange()`。範囲を使わない編集操作をすると範囲は解ける。
  貼る位置は「範囲の頭 → 選択中の音 → （入力モードでは）入力位置」
- 範囲は両方の声部を含む（MuseScore と同じ）。コピーは `Clip.parts`（声部1）と `Clip.voice2`（声部2、休符だけなら null）。
  貼るときは声部1→声部1、声部2→声部2で、コピーに声部2がなければ貼り先の声部2は休符になる（休符だけなら消える）。
  1音だけを選んでのコピー・切り取り・削除はその音の声部だけ（`RangeSel.voice` / `Clip.voice`）で、貼り先の音（入力位置）の声部へ貼る。
  `range.ts` の `placed` / `splitPartAt` / `writeEvents` は `voice` 引数で声部を選ぶ（声部2のない小節は休符で作ってから書く）
- 画面：選択モードで長押ししてなぞる、「範囲」ボタンを押してからタップ、Shift+タップ、Shift+←→、Ctrl+A、小節メニューの「小節を範囲選択」
- 音符に項目を足すとき（連符・スラー・歌詞など）は、`cutEvent()` で分けたかけらに何を引き継ぐかを決める（今はすべて複製する）

## 今後のステップの差し込み口

### ステップ2：iPad鍵盤入力と再生（実装済み）
- `src/input/keyboard.ts` の `PianoKeyboard` が `#input-panel` に鍵盤を描き、押された MIDI 番号を返す。
  `main.ts` が `editor.inputMidi(midi, chord)` を呼ぶ（他の鍵を押さえたまま押したら chord=true）
- 再生は `src/audio/`。`buildSchedule()` が楽譜を秒単位の音の一覧にし（タイは1音にまとめる）、
  `Player` が少し先までを Web Audio で予約していく。音色はパートの `instrument`（`INSTRUMENTS` の7種。合成のしかたは `synth.ts`）
- メトロノームは `Schedule.beats`（`beatUnitTicks()`：x/8 で3の倍数の拍子は付点4分）、カウントは `countInBeats()`（負の時刻）。どちらも `playClick()`
- MIDI 書き出し `src/export/midi.ts` は `buildSchedule()` の結果をそのまま音にする（曲頭のテンポで拍に直す）。音色は `GM_PROGRAM`

### ステップ3：五線への手書き入力（実装済み）
- `src/handwriting/pen.ts` の `PenLayer`：手書きモード（`Mode` の `'pen'`）の間だけ `#score` の上に canvas を重ね、
  線を集める。書き終えて 650ms 待つか、前の記号から右に離れて書き始めたら `onRecognize` に渡す。
  `pointerType` が `pen` ならいつも書く。`touch` は「指で書く」がオンのときだけ（安価なスタイラスは `touch` で届く）。
  2本指は書きかけを捨てて手動でスクロール、接触面の大きいもの（手のひら）は無視
- `src/handwriting/recognize.ts`：機械学習なしの図形判定。長さは五線の間隔を単位に比べる。
  `clusterStrokes()` で横に離れた線を別の記号に分け、`recognizeCluster()` が
  符幹（長い縦の線分）→ 頭（塗りつぶしか輪か）→ 旗・付点・臨時記号、の順に調べる。
  符幹がなければ全音符・黒丸・休符・臨時記号・点・消しゴムを調べる
- `src/handwriting/apply.ts`：読み取り結果を `Editor` の操作に変える（入力位置より右なら続けて入れる、
  既存の音符の真上・真下なら和音、点・臨時記号は近くの音符へ、消しゴムは `editor.eraseEvents()`）
- 精度を上げるときは `tests/handwriting.test.ts` に形を足してから `recognize.ts` のしきい値を変える。
  手ぶれ（乱数のずれ）を入れた試験もある

### ステップ4：PDF楽譜の取り込み（実装済み）
- 入口は `src/import/index.ts` の `importFile()`。中身を見て種類を判断する
  - MusicXML（.musicxml / .xml）→ `src/import/musicxml.ts` の `parseMusicXml()`。.mxl（zip）は `mxl.ts` で展開（fflate）
  - このアプリの PDF → 書き出し時に文書情報（Keywords）へ `MSE-SCORE1:` + base64 の楽譜JSONを入れてある（`embed.ts`）。それを取り出すだけ
  - ほかの PDF・写真 → `needs-omr` を返し、画面（`#dlg-import-help`）で Audiveris（パソコンの無料OMR）→ .mxl → 取り込み の手順を案内
- MusicXML → Score は「曲頭からのティック付きの音の並び」（`timeline.ts`）を作ってから小節に詰め直す。
  1段1声部、2段のパートは段ごとに別パート、拍子は最初のものだけ、連符は連符のまま取り込む（入れ子や7連符などティックが割り切れないものは32分音符の格子に丸める）。弱起は1小節目の後ろに寄せる
- 逆向き（Score → MusicXML）は `src/export/musicxml.ts`。MuseScore などへ持っていける
- ブラウザ内だけでの OMR（画像から直接読む）は未実装。やるなら `importBytes()` の `needs-omr` の所に差し込む

### 記号（スラー・強弱・アーティキュレーション）
- 音符1つに付く記号は `MusicEvent` の `articulations` / `dynamic`。複数の音符にまたがる記号（スラー・クレッシェンド・ディミヌエンド）は
  `Score.spanners`（始まりと終わりの音符の id）。音符が消えたスパナーは残っていても `resolveSpanners()` で無視する（`src/model/marks.ts`）
- 編集は `Editor.toggleArticulation()` / `setDynamic()` / `toggleSpanner()`。道具は `src/ui/marks-palette.ts` が `#palette` に足す
- 描画は `src/render/marks.ts`（アーティキュレーションは VexFlow、スラー・ヘアピンは自前の線、強弱記号は Bravura の字形。段をまたぐ記号は段の端で切る）
- 再生は `src/audio/expression.ts`（強さ・スタッカートの長さ・フェルマータの間）
- MusicXML は `src/export/musicxml-marks.ts` と `src/import/musicxml-marks.ts`
- 範囲コピーなどで音符を複製するときは、id を付け直すならスパナーも付け直すこと
- スラーなどは同じパートの同じ声部の音どうしをつなぐ（`flatEvents(score, part, voice)` の並びでたどる。声部をまたぐものは無効）。
  `ResolvedSpanner.voice` を持つ。2声部の小節では声部1のスラーは上、声部2は下に描く。再生のヘアピンは声部1のものだけ使う

### 記号 第2弾（装飾音・オクターブ記号・ペダル・D.S.／コーダ・途中の音部記号）
- 装飾音：`NoteEvent.graces`（`GraceNote { pitches, duration: '8'|'16', slash }`、左から順）。小節の長さには数えない。
  `Editor.addGrace(slash)` / `shiftGrace()` / `setGraceAccidental()` / `removeGraces()` は選んだ音符（入力モードでは直前に入れた音符）に効く。
  音を分けるとき（`reflowEvents`・`range.ts` の `cutEvent`）は最初のかけらだけに残す。
  描画は `src/render/notation.ts` の `attachGraces()`（VexFlow の `GraceNoteGroup`）、再生は `expression.ts` の `graceTimes()`（本音符の頭から鳴らし、本音符を遅らせる）
- オクターブ記号・ペダル：スパナーの種類 `'8va' | '8vb' | 'pedal'`。音符は書いた高さのまま持ち、鳴らす高さは `ottavaShifts()`（同じパートのもう一方の声部にも時刻で効かせる）。
  同じ組（`spannerGroup()`：スラー／ヘアピン／オクターブ／ペダル）どうしは重ねない。描画は `notation.ts` の `drawLineSpanner()`。
  ペダルは再生で、踏んでいる間に鳴り始めた同じパートの音をペダルを上げるまで伸ばす。8va がかかるいちばん上のパートの小節ではテンポ表記などを上げる
- D.C./D.S.・セーニョ・コーダ・To Coda・Fine：`MeasureAttrs` の `segno` / `coda`（小節の頭）、`toCoda` / `fine` / `jump`（小節の終わり、`JumpKind`）。
  `playOrder()` がたどる（戻るのは1回、戻ったあとはリピートせず最後のカッコだけ、Fine で終わり、To Coda から次のコーダ記号の小節へ）。
  編集は `Editor.setFlow()`、画面は小節の記号ダイアログ。描画は `drawFlowMarks()`（文字はラテン文字だけなので PDF でもそのまま）
- 途中の音部記号：`Measure.clef`（パートごと。省略＝前のまま）。必ず `clefAt(part, mi)` / `clefChangeAt()` で読む（`part.clef` は曲頭の音部記号）。
  `Editor.setClefAt()`。小節を消すと次の小節へ引き継ぎ、拍子を変えて引き直すと同じ時刻の小節へ移る（`reflowMeasures`）
- MusicXML：`<grace>`、途中の `<clef>`、`<octave-shift>`、`<pedal>`、`<segno>`・`<coda>`・`<sound dalsegno/dacapo/fine/tocoda>`。
  取り込みでは「D.S. al Coda」などの `<words>` を `readFlowWords()` で小節の記号に読み替える

### 連符
- 音符・休符の `tuplet?: { id, actual, normal }`（3連符なら 3:2）。同じ `id` が小節内で続いた音が1つの連符。
  `duration` は楽譜に書く音価のまま持ち、鳴る長さは `eventTicks()` が `normal/actual` 倍にする（`writtenTicks()` は縮めない長さ）
- 作れる種類は `TUPLET_NORMAL`（2:3, 3:2, 4:3, 5:4, 6:4）。4分音符=480 で長さが整数になるものだけ。7連符などは未対応
- `Editor.createTuplet(n)`：入力モードは今の音価の長さ、選択モードは選んだ音の長さで作る。カーソルが連符の中にある間の入力は
  `overwriteInTuplet()` で連符の中だけを上書きする（はみ出さない）。連符にかかる普通の上書きは `overwriteAt()` が連符ごと消す
- 描画は `render.ts` の `buildTuplets()`（VexFlow の `Tuplet`、Voice に入れる前に作る）と `tupletBeams()`

### 歌詞・コードネーム・文字・練習番号
- データ：音符・休符の `EventTexts`（`lyrics`（番ごと、末尾 `-` で次の音節とハイフン）・`chord`・`text`）と、
  いちばん上のパートの小節の `rehearsal`。どれも省略できるので `schemaVersion` は変えていない
- 共通処理は `src/model/texts.ts`（次の音符の探し方、コードネームの読み取りと ♯♭ 表示、練習番号の続き）
- 入力は `src/ui/text-entry.ts`。パレットに「歌詞・コード・文字・練習番号」を足し、楽譜の上端に入力欄を出す。
  歌詞はスペース／Enter で同じ声部の次の音符（休符とタイの続きはとばす）、`-` でハイフン。日本語の変換中のスペース・Enter は変換に使う。
  楽譜の文字をタップすると直せる（`main.ts` の pointerdown／up から `texts.pointerDown/Up` を呼ぶ）
- 描画は `src/render/texts.ts`。文字の幅のぶん見えない Annotation を音符に付けて間隔を空け、段ごとに高さをそろえて描く。
  歌詞・文字のあるパートは譜表の間を広げる（`partOffsets()`）。声部2の歌詞は、声部1の歌詞の行の下に続けて書く（`PartSpacing.voice1Verses`）
- PDF は日本語の標準フォントがないため、`renderPage()` の `textSink` で文字を集めて、1つずつ画像にして載せる
- MusicXML は `<lyric>`・`<harmony>`・`<words>`・`<rehearsal>` で読み書きする

## 2声部と移調

- 声部の切り替えは `editor.setVoice()`。カーソルは同じ拍の位置のまま移る。声部2の休符の途中は `setCursorAtTick()` が休符を分けて位置を作る
  （音は変わらないので元に戻すには残さない）。声部2の音符を選ぶと、入力も声部2になる
- 描画（`render.ts`）は声部2のある小節だけ、声部1の符尾を上・声部2を下にし、休符も上下に離す。臨時記号は声部をまたいで時間順に判定。
  `MeasureHit.voices[v]` に声部ごとの当たり判定（`tick` 付き）。`events` は声部1のまま
- 再生は両方の声部を鳴らす（再生位置の目印は声部1）。MusicXML は `<backup>` と `<voice>2</voice>` で書き出し、取り込みは段ごとに最初の2声部まで
- 範囲コピー・貼り付け、スラー、歌詞は声部2でも使える（上のそれぞれの節を参照）
- 手書き入力は今は声部1だけ
- 移調は `src/model/transpose.ts`。音程は `{ steps（白鍵の数）, semitones }` で、綴りまで正しく動かす。
  `editor.transpose(interval, scope)`：楽譜全体なら調号も変え（7つを超えたら異名同音の調）、譜表・音符だけなら臨時記号で書く。
  範囲選択を足すときは `editor.selectionIds()` を広げれば移調も対応する。画面は `src/ui/transpose.ts`（#dlg-transpose）
