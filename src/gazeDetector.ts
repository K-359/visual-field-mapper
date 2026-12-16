/**
 * 測定中のよそ見を、1 コマずつ判定する。
 *
 * 以前の判定（確認画面の「しきい値ごとの比較」と同じもの）には、測定で使うと困る点があった。
 * - 基準を「直前の数秒の平均」で更新し続けたため、中心に近い所をずっと見ていると、
 *   そこが新しい基準になって見つからなくなる
 * - 0.3 秒の平均だけで判定したため、小さくても続くずれは見逃し、反映も遅い
 *
 * そこで次のようにする。
 * - 基準には「中心を見ている」と判定したコマ（ずれが GATE_SIGMA 未満）だけを使う。
 *   よそ見している間の位置は基準に入らないので、ずっと見ていても見つかり続ける。
 *   ゆっくりしたずれ（頭の動きなど）は小さいので基準に入り、吸収される
 * - 2 つの判定を組み合わせる。短い平均（smoothMs）で大きく素早い動きを、
 *   長い平均（sustainMs）で小さくても続くずれを拾う
 * - まばたきやコマの抜けの前 blinkPreMs・後 blinkPostMs は使わない。まばたきの後は
 *   まぶたが戻りきるまで値がずれるため、後ろを長めにする。判定は blinkPreMs 遅れる
 *
 * 値は「ばらつき（中心を見ているときの 1 コマごとのばらつき）の何倍か」で表す。
 *
 * 既定値は、視力が正常な 1 人の確認画面のデータ 2 回分で決めた。中心を見ているつもりでも
 * 目の位置は 1〜2° ほど揺れるため、長い平均のしきい値を下げすぎると、中心を見ているのに
 * よそ見と判定されてしまう。3.5 倍では誤検出 0 回のまま、左右は 5° 以上（2.5° も 4/6）、
 * 上下は 10° 以上を全部見分けた（上下 5° は 3/6、2.5° は 2/6）。
 */
import type { EyeSample, Vec2 } from './gazeTracker'
import { isBlinking } from './gazeCheckAnalysis'

export interface DetectorParams {
  /** 素早い動きを見る平均の長さ（ミリ秒）と、そのしきい値（ばらつきの何倍か） */
  smoothMs: number
  quickSigma: number
  /** 続くずれを見る平均の長さ（ミリ秒）と、そのしきい値 */
  sustainMs: number
  sustainSigma: number
  /** ずれがこれ未満のコマだけを「中心を見ている」として基準に使う */
  gateSigma: number
  /** 基準にする時間の長さと、今からどれだけ前までを基準にするか（ミリ秒） */
  baselineMs: number
  baselineGapMs: number
  /** まばたきやコマの抜けの前・後で、判定に使わない時間（ミリ秒） */
  blinkPreMs: number
  blinkPostMs: number
}

export const DEFAULT_DETECTOR_PARAMS: DetectorParams = {
  smoothMs: 150,
  quickSigma: 5,
  sustainMs: 1000,
  sustainSigma: 3.5,
  gateSigma: 2,
  baselineMs: 3000,
  baselineGapMs: 500,
  blinkPreMs: 200,
  blinkPostMs: 450,
}

/** 測定の始めに、中心を見てもらってばらつきを測る時間（ミリ秒） */
export const CALIBRATION_MS = 10000
/**
 * ばらつきの下限。ばらつきがほぼ 0 と測られると、わずかな揺れでも
 * よそ見とされてしまうため（試行では 0.0013 以上だった）
 */
export const MIN_NOISE = 0.0005

export type GlanceKind = 'quick' | 'sustained'

export interface GlanceEvent {
  kind: GlanceKind
  /** よそ見と判定したコマの時刻 */
  t: number
  /** そのときのずれ（ばらつきの何倍か。右・上が正） */
  z: Vec2
}

interface Frame {
  t: number
  x: number
  y: number
}

/** 平均や基準に使うコマがこれより少ないときは判定しない */
const MIN_SMOOTH_FRAMES = 3
const MIN_BASELINE_FRAMES = 10
/** 前のコマからこの時間より空いたら、コマが抜けた（顔が見つからない等）とみなす */
const DEFAULT_GAP_MS = 50

const average = (frames: Frame[]): Vec2 => ({
  x: frames.reduce((sum, f) => sum + f.x, 0) / frames.length,
  y: frames.reduce((sum, f) => sum + f.y, 0) / frames.length,
})

export class GazeDetector {
  /** 受け取ったコマ（まばたき中も含む）。まばたきの前後を判断するため少し残す */
  private raw: EyeSample[] = []
  /** 判定を終えたコマの時刻 */
  private processedUntil = -Infinity
  /** 判定に使えるコマ（まばたきの前後を除いたもの） */
  private valid: Frame[] = []
  /** 「中心を見ている」と判定したコマ。基準はこれだけで作る */
  private fixation: Frame[] = []
  /** 各コマのずれ（ばらつきの何倍か） */
  private zHistory: { t: number; z: Vec2 }[] = []
  /** この時刻までは判定せず、来たコマをそのまま基準に使う（基準の作り直し中） */
  private warmupUntil = -Infinity
  private readonly noise: Vec2
  private readonly params: DetectorParams
  private readonly gapMs: number

  constructor(
    noise: Vec2,
    params: DetectorParams = DEFAULT_DETECTOR_PARAMS,
    gapMs = DEFAULT_GAP_MS,
  ) {
    this.noise = noise
    this.params = params
    this.gapMs = gapMs
  }

  /** 判定を終えた時刻。答えを確定する前に、押した時刻まで判定が済んだかを見るのに使う */
  get evaluatedUntil(): number {
    return this.processedUntil
  }

  /** 新しいコマを渡す（時刻の順に） */
  push(sample: EyeSample): void {
    this.raw.push(sample)
  }

  /**
   * 基準を作り直す。よそ見の警告のあとなど、目が中心に戻った前提で、
   * これから durationMs の間は判定せず、その間のコマを基準にする
   */
  reanchor(now: number, durationMs: number): void {
    this.fixation = []
    this.zHistory = []
    this.warmupUntil = now + durationMs
  }

  /**
   * そのコマがまばたきやコマの抜けの近くか（近ければ判定に使わない）。
   * まばたき（またはコマの抜け）の blinkPreMs 前から blinkPostMs 後までを除く
   */
  private isExcluded(index: number, now: number): boolean {
    const { blinkPreMs, blinkPostMs } = this.params
    const t = this.raw[index].t
    // このコマより前の blinkPostMs 以内に、まばたきかコマの抜けがあったか
    for (let i = index; i >= 0 && t - this.raw[i].t <= blinkPostMs; i--) {
      if (isBlinking(this.raw[i])) return true
      if (i > 0 && this.raw[i].t - this.raw[i - 1].t > this.gapMs) return true
    }
    // このコマより後の blinkPreMs 以内に、まばたきかコマの抜けがあるか
    for (let i = index + 1; i < this.raw.length && this.raw[i].t - t <= blinkPreMs; i++) {
      if (isBlinking(this.raw[i])) return true
      if (this.raw[i].t - this.raw[i - 1].t > this.gapMs) return true
    }
    // まだ次のコマが来ていない（顔が見つからない）間も、抜けとみなす
    const last = this.raw[this.raw.length - 1]
    if (now - last.t > this.gapMs && last.t - t <= blinkPreMs) return true
    return false
  }

  /**
   * 時刻 now の時点で判定できるコマ（blinkPreMs より前のもの）を処理し、
   * よそ見を見つけたら返す（見つけたコマまでで処理を止める）
   */
  update(now: number): GlanceEvent | null {
    const event = this.process(now)
    // 処理中に配列を詰めると位置がずれるため、処理を終えてから古いコマを捨てる
    this.prune()
    return event
  }

  private process(now: number): GlanceEvent | null {
    const p = this.params
    for (let index = 0; index < this.raw.length; index++) {
      const sample = this.raw[index]
      if (sample.t <= this.processedUntil) continue
      if (now - sample.t < p.blinkPreMs) break
      this.processedUntil = sample.t
      if (this.isExcluded(index, now)) continue

      const frame = { t: sample.t, x: sample.iris.x, y: sample.iris.y }
      this.valid.push(frame)

      // 基準: baselineGapMs 前までの baselineMs の間に「中心を見ている」とした位置の平均
      const baseFrames = this.fixation.filter(
        (f) => f.t > frame.t - p.baselineGapMs - p.baselineMs && f.t <= frame.t - p.baselineGapMs,
      )
      if (frame.t < this.warmupUntil || baseFrames.length < MIN_BASELINE_FRAMES) {
        // 基準を作っている間は、来たコマをそのまま基準に使う
        this.fixation.push(frame)
        continue
      }
      const base = average(baseFrames)

      const recent = this.valid.filter((f) => f.t > frame.t - p.smoothMs)
      if (recent.length < MIN_SMOOTH_FRAMES) continue
      const smoothed = average(recent)
      const z = {
        x: (smoothed.x - base.x) / this.noise.x,
        y: (smoothed.y - base.y) / this.noise.y,
      }
      if (Math.abs(z.x) < p.gateSigma && Math.abs(z.y) < p.gateSigma) this.fixation.push(frame)
      this.zHistory.push({ t: frame.t, z })

      if (Math.abs(z.x) >= p.quickSigma || Math.abs(z.y) >= p.quickSigma) {
        return { kind: 'quick', t: frame.t, z }
      }
      // 長い平均は、その長さのほとんどを判定できたときだけ使う
      const sustained = this.zHistory.filter((h) => h.t > frame.t - p.sustainMs)
      if (
        sustained.length >= MIN_BASELINE_FRAMES &&
        sustained[0].t <= frame.t - p.sustainMs * 0.8
      ) {
        const meanZ = {
          x: sustained.reduce((sum, h) => sum + h.z.x, 0) / sustained.length,
          y: sustained.reduce((sum, h) => sum + h.z.y, 0) / sustained.length,
        }
        if (Math.abs(meanZ.x) >= p.sustainSigma || Math.abs(meanZ.y) >= p.sustainSigma) {
          return { kind: 'sustained', t: frame.t, z: meanZ }
        }
      }
    }
    return null
  }

  /** 判定に要らなくなった古いコマを捨てる */
  private prune(): void {
    const p = this.params
    const t = this.processedUntil
    if (!Number.isFinite(t)) return
    const keepFrom = t - p.baselineGapMs - p.baselineMs - 1000
    this.valid = this.valid.filter((f) => f.t >= keepFrom)
    this.fixation = this.fixation.filter((f) => f.t >= keepFrom)
    this.zHistory = this.zHistory.filter((h) => h.t >= t - p.sustainMs - 1000)
    // まばたきの前後を判断するため、判定を終えたコマの少し前までは残す
    this.raw = this.raw.filter((s) => s.t >= t - p.blinkPostMs - 1000)
  }
}
