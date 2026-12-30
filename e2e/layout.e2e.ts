import { expect, test } from './fixtures'

// 合わせた大きさは初めの値（96dpi）で、20cm の距離では 1° が約 13.2px。
// 最外周（15°）の輪が最大（半径 5°）まで広がると、赤い丸から 20° = 264px まで届く。
// 赤い丸は、上の余白 20px を残してそれが欠けない所（上から 284px）まで上げる
const EXTENT_PX = 264
const HIGHEST_TOP_PX = 20 + EXTENT_PX

// page.setViewportSize は window.screen も変えてしまい、画面の大きさを合わせ直す画面に
// なるため、測定を始める前のウィンドウの大きさは test.use で決める
for (const height of [800, 1200, 650]) {
  test.describe(`縦 ${height}px`, () => {
    test.use({ viewport: { width: 1280, height } })

    test('赤い丸は、輪が上で欠けない範囲でできるだけ上に出る', async ({ app, page }) => {
      await app.startTest({ monitorGaze: false })
      await expect(app.ring()).toBeVisible()

      const center = await app.fixationCenter()
      expect(center.x).toBeCloseTo(640, 0)
      expect(center.y).toBeCloseTo(HIGHEST_TOP_PX, 0)

      // 輪が一番下まで広がっても、下の表示欄に重ならない
      const hud = await page.locator('.test-hud').boundingBox()
      expect(hud!.y).toBeGreaterThanOrEqual(center.y + EXTENT_PX)
    })
  })
}

test('画面が低すぎるときは測定を止めて知らせ、広げると同じ回から続ける', async ({ app, page }) => {
  await app.startTest({ monitorGaze: false })
  await page.keyboard.press(await app.correctKey())
  await expect(app.trial(2)).toBeVisible()

  // 必要な縦の大きさは 20 + 264 × 2 + 100 = 648px。測定中なら window.screen が変わってもよい
  await page.setViewportSize({ width: 1280, height: 640 })
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('画面が小さすぎるため、測定を一時停止しています。')
  await expect(alert).toContainText('縦648px')
  await expect(app.ring()).toHaveCount(0)
  // 止めている間の答えは受け付けない
  await page.keyboard.press('ArrowUp')
  await expect(app.trial(2)).toBeVisible()

  // 284px まで上げられない（縦 568px 未満の）ときは、赤い丸は真ん中に出る
  await page.setViewportSize({ width: 1280, height: 500 })
  await expect.poll(async () => (await app.fixationCenter()).y).toBeCloseTo(250, 0)

  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(alert).toHaveCount(0)
  await expect(app.ring()).toBeVisible()
  await expect(app.trial(2)).toBeVisible()
  expect((await app.fixationCenter()).y).toBeCloseTo(HIGHEST_TOP_PX, 0)
})

test.describe('横 560px', () => {
  test.use({ viewport: { width: 560, height: 800 } })

  test('画面が狭すぎるときも測定を止めて知らせる', async ({ app, page }) => {
    // 必要な横の大きさは (264 + 20) × 2 = 568px
    await app.startTest({ monitorGaze: false })
    await expect(page.getByRole('alert')).toContainText('横568')
    await expect(app.ring()).toHaveCount(0)
  })
})
