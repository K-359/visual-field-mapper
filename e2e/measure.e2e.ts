import { expect, test } from './fixtures'
import { TOTAL_TRIALS } from './plan'

test.describe('初めて使う端末', () => {
  test.use({ calibrated: false })

  test('画面の大きさを合わせてから、見張りなしで全部答えると、結果が出て履歴に残る', async ({ app, page }) => {
    // 眼は両眼が一番左で、初めから選ばれている
    const eyes = page.getByRole('radio')
    await expect(eyes.first()).toHaveAccessibleName('両眼')
    await expect(page.getByRole('radio', { name: '両眼' })).toBeChecked()

    await app.startTest({ monitorGaze: false })
    await expect(app.title('画面の大きさを合わせる')).toBeVisible()
    await app.button('この大きさで決定して測定へ').click()

    // 1 回目で一度だけ違う向きを答える。輪は消えずに、切れ目の向きが変わる
    await expect(app.trial(1)).toBeVisible()
    const correct = await app.correctKey()
    const wrong = correct === 'ArrowUp' ? 'ArrowDown' : 'ArrowUp'
    await page.keyboard.press(wrong)
    await expect(app.trial(1)).toBeVisible()
    await expect(app.ring()).toBeVisible()
    await expect.poll(() => app.correctKey()).not.toBe(correct)

    await app.answerAll(1)

    await expect(app.title('測定結果（両眼）')).toBeVisible()
    await expect(page.getByText('カメラが使えなかったため')).toHaveCount(0)
    const [record] = await app.history()
    expect(record.settings).toMatchObject({ eye: 'both', stimulus: 'landolt', gazeMonitoring: 'off' })
    expect(record.results).toHaveLength(TOTAL_TRIALS)
    expect(record.results.reduce((sum: number, r: { wrongCount: number }) => sum + r.wrongCount, 0)).toBe(1)
    // 見張らなかった測定には、測り直しの回数を残さない
    expect(record.results.some((r: object) => 'glanceCount' in r)).toBe(false)

    await app.button('測定履歴').click()
    await expect(app.title('測定履歴')).toBeVisible()
    await expect(page.locator('.history-item')).toHaveCount(1)

    // 次からは合わせ直さずに測定へ進む
    await app.button('もどる').first().click()
    await expect(page.getByText(/画面の大きさ: 合わせ済み/)).toBeVisible()
    await app.startTest({ monitorGaze: false })
    await expect(app.trial(1)).toBeVisible()
  })
})

test('カメラが使えないときは、Space で見張りなしで始められ、記録にもそう残る', async ({ app, page }) => {
  await app.startTest({ monitorGaze: true })

  // 確かめるまでは輪を出さず、答えも受け付けない
  const message = page.getByRole('status')
  await expect(message).toContainText('Space キーを押すと、よそ見の見張りなしで測定を始めます。')
  await expect(app.ring()).toHaveCount(0)
  await page.keyboard.press('ArrowUp')
  await expect(app.trial(1)).toBeVisible()

  await page.keyboard.press(' ')
  await expect(message).toHaveCount(0)
  await expect(page.locator('.test-hud')).toContainText('よそ見の見張りなし')
  await app.answerAll()

  await expect(app.title('測定結果（両眼）')).toBeVisible()
  await expect(page.getByText('カメラが使えなかったため、よそ見の見張りなしで測定しました。')).toBeVisible()
  const [record] = await app.history()
  expect(record.settings.gazeMonitoring).toBe('unavailable')
  expect(record.results.some((r: object) => 'glanceCount' in r)).toBe(false)

  // 測り直すときも、見張りを試みる
  await app.button('同じ設定でもう一度').click()
  await expect(page.getByRole('status')).toContainText('見張りなしで測定を始めます')
})

test('測定は Esc で中止して、最初の画面へ戻れる', async ({ app, page }) => {
  await app.startTest({ monitorGaze: false })
  await page.keyboard.press(await app.correctKey())
  await expect(app.trial(2)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(app.title('視野マッパー')).toBeVisible()
  expect(await app.history()).toEqual([])
})
