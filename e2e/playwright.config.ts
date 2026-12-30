import { defineConfig, devices } from '@playwright/test'

// 本番と同じビルドを、手元だけで配って試す。ふだんの開発サーバー（5173）とは別の番号を使う
const PORT = 5399

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.e2e\.ts$/,
  outputDir: './.results',
  fullyParallel: true,
  workers: '50%',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    // 測定は 20cm の距離で、パソコンの画面で受ける
    viewport: { width: 1280, height: 800 },
    // 画面（モニター）の大きさは決めておき、ウィンドウの大きさだけを変えて試す。
    // 画面の大きさが変わると、アプリは画面の大きさを合わせ直させる（src/calibrationStore.ts）
    screen: { width: 1920, height: 1200 },
    deviceScaleFactor: 1,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    actionTimeout: 5_000,
    // 外へは何も出さない（顔を見つける仕組みのモデルも読み込まない）。
    // テストが受け止め忘れた通信は、行き先のないプロキシへ向かって必ず失敗する
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
    baseURL: `http://127.0.0.1:${PORT}`,
  },
  webServer: {
    command: `npx vite build --outDir e2e/dist --emptyOutDir --logLevel error && npx vite preview --outDir e2e/dist --host 127.0.0.1 --port ${PORT} --strictPort --logLevel error`,
    cwd: '..',
    port: PORT,
    reuseExistingServer: false,
  },
})
