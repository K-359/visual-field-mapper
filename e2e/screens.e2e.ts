import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { sampleRecord } from './plan'

/** 測定履歴を入れて読み込み直す */
async function seedHistory(page: Page, value: unknown) {
  await page.evaluate(
    (raw) => localStorage.setItem('visual-field-mapper-history', raw),
    typeof value === 'string' ? value : JSON.stringify(value),
  )
  await page.reload()
}

test('測定履歴が多くても、上の「もどる」ですぐ最初の画面へ戻れる', async ({ app, page }) => {
  await seedHistory(page, Array.from({ length: 20 }, (_, i) => sampleRecord(`sample-${i}`)))
  await app.button('測定履歴').click()
  await expect(app.title('測定履歴')).toBeVisible()
  await expect(page.locator('.history-item')).toHaveCount(20)

  const top = page.locator('.history-header').getByRole('button', { name: 'もどる' })
  await expect(top).toBeInViewport()
  await top.click()
  await expect(app.title('視野マッパー')).toBeVisible()
})

test('保存された履歴が壊れていても、読める記録だけを出す', async ({ app, page }) => {
  await seedHistory(page, [{ id: 1, broken: true }, sampleRecord('ok'), null])
  await app.button('測定履歴').click()
  await expect(page.locator('.history-item')).toHaveCount(1)

  await seedHistory(page, '{壊れた')
  await app.button('測定履歴').click()
  await expect(page.getByText('保存された測定履歴はまだありません。')).toBeVisible()
})

test('体験の画面は、Space で設定を隠して出し、Esc でも出せる', async ({ app, page }) => {
  await seedHistory(page, [sampleRecord()])
  await app.button('測定履歴').click()
  await app.button('体験する').click()

  const toolbar = page.locator('.simulation-toolbar')
  const effect = toolbar.getByRole('button', { name: /^効果/ })
  await expect(effect).toHaveAttribute('aria-pressed', 'true')

  await page.keyboard.press(' ')
  await expect(toolbar).toBeHidden()
  await page.keyboard.press(' ')
  await expect(toolbar).toBeVisible()

  // ボタンにフォーカスがあっても、Space はそのボタンを押さずに隠すのに使う
  await effect.focus()
  await page.keyboard.press(' ')
  await expect(toolbar).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(toolbar).toBeVisible()
  await expect(effect).toHaveAttribute('aria-pressed', 'true')

  await toolbar.getByRole('button', { name: /^隠す/ }).click()
  await expect(toolbar).toBeHidden()
  await page.keyboard.press('Escape')
  await toolbar.getByRole('button', { name: 'もどる' }).click()
  await expect(app.title('測定履歴')).toBeVisible()
})
