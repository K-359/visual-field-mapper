/** 文字列を JSON ファイルとして保存する（ブラウザのダウンロードを使う） */
export function downloadJson(text: string, fileName: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  // ダウンロードが始まる前に URL を無効にしないよう、少し待ってから解放する
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
