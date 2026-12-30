import { expect, test as base, type Page } from '@playwright/test'
import { DEFAULT_PX_PER_MM_FOR_TEST, TOTAL_TRIALS } from './plan'

/** 切れ目の向き（環を回す角度）と、それを答える矢印キー（src/LandoltRing.tsx） */
const KEY_FOR_ROTATION: Record<string, string> = {
  'rotate(0)': 'ArrowRight',
  'rotate(90)': 'ArrowDown',
  'rotate(180)': 'ArrowLeft',
  'rotate(270)': 'ArrowUp',
}

/** 画面の操作でよく使うもの */
export class App {
  readonly page: Page
  constructor(page: Page) {
    this.page = page
  }

  async open() {
    await this.page.goto('/')
    await expect(this.title('視野マッパー')).toBeVisible()
  }
  title(name: string | RegExp) {
    return this.page.getByRole('heading', { level: 1, name })
  }
  button(name: string | RegExp) {
    return this.page.getByRole('button', { name, exact: typeof name === 'string' })
  }

  /** 最初の画面から測定を始める（眼は初めから選ばれている両眼のまま） */
  async startTest({ monitorGaze }: { monitorGaze: boolean }) {
    await this.page.getByRole('checkbox', { name: /よそ見を見張る/ }).setChecked(monitorGaze)
    await this.button('測定をはじめる').click()
  }

  // ---- 測定画面 ----
  ring() {
    return this.page.getByRole('img', { name: '大きくなるランドルト環' })
  }
  fixationDot() {
    return this.page.getByRole('img', { name: /中心の赤い丸/ })
  }
  /** 何回目か（例: 「3 / 56 回目」） */
  trial(n: number) {
    return this.page.locator('.test-hud').getByText(`${n} / ${TOTAL_TRIALS} 回目`)
  }
  /** 今出ている輪の切れ目の向きを答える矢印キー */
  async correctKey() {
    await expect(this.ring()).toBeVisible()
    const transform = await this.ring().locator('path').getAttribute('transform')
    const key = KEY_FOR_ROTATION[transform ?? '']
    expect(key, `切れ目の向き（${transform}）`).toBeDefined()
    return key
  }
  /** from 回目から最後まで、正しい向きを答えていく */
  async answerAll(from = 1) {
    for (let n = from; n <= TOTAL_TRIALS; n++) {
      await expect(this.trial(n)).toBeVisible()
      await this.page.keyboard.press(await this.correctKey())
    }
  }
  /** 赤い丸の中心（px、画面の左上から） */
  async fixationCenter() {
    const box = await this.fixationDot().boundingBox()
    expect(box).not.toBeNull()
    return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
  }

  /** 保存されている測定履歴（新しい順） */
  history() {
    return this.page.evaluate(() =>
      JSON.parse(localStorage.getItem('visual-field-mapper-history') ?? '[]'),
    )
  }
}

interface Options {
  /** 画面の大きさを合わせ済みにしておくか（false なら初めて使う端末） */
  calibrated: boolean
  /** 外への通信のうち、このテストで起きてよいもの（実際にはつながず失敗させる） */
  allowExternal: RegExp[]
}

/**
 * どのテストでも、画面のエラーがないことと、外への通信がない（起きてよいものだけ）ことを
 * 最後に確かめる。外への通信は止めて失敗させる
 */
export const test = base.extend<Options & { app: App; external: string[] }>({
  calibrated: [true, { option: true }],
  allowExternal: [[], { option: true }],
  // 2 つ目の引数は Playwright では use と書くことが多いが、React の use と見分けられず lint が誤るため名前を変える
  external: async ({ page, allowExternal }, provide) => {
    const external: string[] = []
    await page.route(
      (url) => url.hostname !== '127.0.0.1',
      (route) => {
        external.push(route.request().url())
        return route.abort('internetdisconnected')
      },
    )
    await provide(external)
    const unexpected = external.filter((url) => !allowExternal.some((re) => re.test(url)))
    expect(unexpected, '外への通信').toEqual([])
  },
  app: async ({ page, calibrated, external: _external }, provide) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    if (calibrated) {
      // 今の画面・表示倍率で、初めの大きさ（96dpi）のまま合わせたことにする
      await page.addInitScript((pxPerMm) => {
        if (localStorage.getItem('visual-field-mapper-calibration') !== null) return
        localStorage.setItem(
          'visual-field-mapper-calibration',
          JSON.stringify({
            pxPerMm,
            devicePixelRatio: window.devicePixelRatio,
            screenWidth: window.screen.width,
            screenHeight: window.screen.height,
            calibratedAt: '2026-12-01T10:00:00.000Z',
          }),
        )
      }, DEFAULT_PX_PER_MM_FOR_TEST)
    }
    const app = new App(page)
    await app.open()
    await provide(app)
    expect(errors, '画面のエラー').toEqual([])
  },
})
export { expect }
