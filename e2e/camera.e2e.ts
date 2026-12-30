import { expect, test } from './fixtures'

// Chromium の偽のカメラ（動く模様の映像）を、許可した状態で使う。
// 顔を見つける仕組みのモデルは外から読むため、ここでは必ず読み込めない
test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
  permissions: ['camera'],
  allowExternal: [/^https:\/\/storage\.googleapis\.com\/mediapipe-models\//],
})

test('カメラは映っても顔を見つける仕組みを読み込めなければ、カメラを止めて見張りなしで続けられる', async ({
  app,
  page,
  external,
}) => {
  await app.startTest({ monitorGaze: true })

  const message = page.getByRole('status')
  await expect(message).toContainText('顔を見つける仕組みを読み込めませんでした。', { timeout: 15_000 })
  await expect(message).toContainText('見張りなしで測定を始めます')
  expect(external.some((url) => url.endsWith('face_landmarker.task'))).toBe(true)

  // 開いたカメラは閉じている
  const tracks = await page
    .locator('video.test-camera')
    .evaluate((video: HTMLVideoElement) =>
      (video.srcObject as MediaStream | null)?.getTracks().map((track) => track.readyState) ?? [],
    )
  expect(tracks.length).toBeGreaterThan(0)
  expect(tracks.every((state) => state === 'ended')).toBe(true)

  await app.button('見張りなしで始める（Space）').click()
  await expect(message).toHaveCount(0)
  await expect(app.trial(1)).toBeVisible()
  await page.keyboard.press(await app.correctKey())
  await expect(app.trial(2)).toBeVisible()
})
