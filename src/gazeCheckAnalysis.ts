/**
 * 目の動きの確認（試作）の集計。画面（GazeCheck.tsx）から分け、
 * カメラなしでも作ったデータで確かめられるようにしている。
 *
 * 判定の考え方（1 回目の試行の分析から）:
 * - 左右と上下で、目の動きの大きさも値のばらつきも大きく違う
 *   （上下は動きが半分・ばらつきが約 2.5 倍）。そのため左右と上下を別々に、
 *   それぞれのばらつきで割った値で判定する
 * - 中心を見ていても、目の位置の値はゆっくりずれていく（3.5 秒で最大 4° 相当）。
 *   よそ見は急に大きく動くので、直前の数秒の平均を基準にし続け、急な動きだけを拾う
 * - まばたきの前後は、閉じかけのまぶたが虹彩にかかって値が大きくずれる
 *   （2 回目の試行で、中心を見ているのに「動いた」と出たのはほぼこれだった）。
 *   まばたきやコマの抜けの前後 BLINK_PAD_MS は判定に使わない
 */
import type { EyeSample, Vec2 } from './gazeTracker'
import { VIEWING_DISTANCE_CM } from './types'
import { RINGS } from './measurementPlan'

// ---- 平均・ばらつき ----

export const mean = (values: Vec2[]): Vec2 => ({
  x: values.reduce((sum, v) => sum + v.x, 0) / values.length,
  y: values.reduce((sum, v) => sum + v.y, 0) / values.length,
})

const standardDeviation = (values: number[]): number => {
  const average = values.reduce((sum, v) => sum + v, 0) / values.length
  return Math.sqrt(values.reduce((sum, v) => sum + (v - average) ** 2, 0) / values.length)
}

// ---- まばたき ----

/**
 * これ以上ならまばたき中（閉じかけを含む）とみなす。以前は 0.5 で切っていたが、
 * 閉じかけのコマがすり抜けて、目の位置の値が上下に大きくずれていたため下げた
 */
export const BLINK_THRESHOLD = 0.35

export const isBlinking = (sample: EyeSample) => sample.blink >= BLINK_THRESHOLD

// ---- 確かめる流れ ----

/** 確かめる位置。測定点のリングと同じ離心度を、上下左右の 4 方向で見る */
export const ECCENTRICITIES = RINGS.map((ring) => ring.eccentricityDeg)
export const DIRECTIONS: readonly { label: string; unit: Vec2; axis: Axis }[] = [
  { label: '右', unit: { x: 1, y: 0 }, axis: 'horizontal' },
  { label: '左', unit: { x: -1, y: 0 }, axis: 'horizontal' },
  { label: '上', unit: { x: 0, y: 1 }, axis: 'vertical' },
  { label: '下', unit: { x: 0, y: -1 }, axis: 'vertical' },
]
/** 各目印を見る回数。回数が少ないと偶然の結果と区別できないため */
export const REPETITIONS = 3

/**
 * はじめに中心を見続ける時間（ミリ秒）。実際の測定の 1 回（輪が大きくなりきるまで
 * 最大 30 秒ほど）と同じくらいの長さで、中心を見ているのに「動いた」と出ないかを確かめる
 */
export const HOLD_MS = 30000
/** 目印と目印の間に中心を見る時間 */
export const CENTER_MS = 1500
/** 目印を見る時間 */
export const TARGET_MS = 2000

// ---- 判定 ----

export type Axis = 'horizontal' | 'vertical'
export const AXIS_LABEL: Record<Axis, string> = { horizontal: '左右', vertical: '上下' }

/** 直近この時間の目の位置を平均して判定する（ミリ秒） */
export const SMOOTH_MS = 300
/** 基準にする時間の長さと、今からどれだけ前までを基準にするか（ミリ秒） */
export const BASELINE_MS = 3000
export const BASELINE_GAP_MS = 500
/** 試すしきい値。中心を見ているときの 1 コマごとのばらつきの何倍か */
export const THRESHOLDS_SIGMA = [2, 3, 4, 5, 6]
/**
 * 測定に組み込むときに使う予定のしきい値。2 回目の試行で、まばたきの前後を除くと
 * 30 秒間の誤検出が 0 回のまま、左右・上下とも 5° 以上を全部見分けられた値
 */
export const PLANNED_SIGMA = 4
/**
 * まばたきやコマの抜けの前後で、判定に使わない時間（ミリ秒）。まばたきの前のコマも
 * 外すため、実際の測定では判定をこの時間だけ遅らせることになる
 */
export const BLINK_PAD_MS = 250
/**
 * 前のコマからこの時間より空いたら、コマが抜けた（顔が見つからなかった等）とみなす。
 * 端末によってコマの間隔が違うため、ふだんの間隔の何倍かで決める（ただし 50ms 以上）
 */
const GAP_FACTOR = 2.5
const MIN_GAP_MS = 50
/**
 * 目印から中心へ目が戻りきるまでの時間（ミリ秒）。中心を見る段階の最初の
 * この時間は、基準に使わない
 */
export const CENTER_SETTLE_MS = 500
/** 平均や基準に使う値がこれより少ないときは判定しない */
const MIN_SMOOTH_SAMPLES = 3
const MIN_BASELINE_SAMPLES = 10

export type Phase = 'hold' | 'center' | 'target'

export interface Step {
  eccentricityDeg: number
  direction: (typeof DIRECTIONS)[number]
  /** 何回目か（1 から） */
  rep: number
  /** 画面の中心からの位置（px、右・上が正） */
  offsetPx: Vec2
}

export interface Recorded {
  /** 目印の番号。はじめに中心を見続けている間は -1 */
  stepIndex: number
  phase: Phase
  /** その段階が始まってからの時間（ミリ秒） */
  elapsedMs: number
  sample: EyeSample
}

export const stepLabel = (step: Pick<Step, 'eccentricityDeg' | 'direction'>) =>
  `${step.eccentricityDeg}°・${step.direction.label}`

/** 各コマでの「基準からのずれ」（直近の平均 − 基準）。基準が取れないコマは null */
interface Deviation {
  record: Recorded
  /** 基準そのもの（直近の平均ではない、1 コマの値とのずれを見るのに使う） */
  baseline: Vec2
  shift: Vec2 | null
}

/** 中心を見ているはずのコマか。基準にはこのコマだけを使う */
const isFixating = (r: Recorded) =>
  r.phase === 'hold' || (r.phase === 'center' && r.elapsedMs >= CENTER_SETTLE_MS)

/** 時刻の順に並んだ値の、ある範囲の平均を累積和ですばやく求める */
function rangeAverager(records: Recorded[]) {
  const times = records.map((r) => r.sample.t)
  const sumX = [0]
  const sumY = [0]
  for (const r of records) {
    sumX.push(sumX[sumX.length - 1] + r.sample.iris.x)
    sumY.push(sumY[sumY.length - 1] + r.sample.iris.y)
  }
  // times[index] > t となる最初の位置
  const upperBound = (t: number) => {
    let low = 0
    let high = times.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (times[middle] <= t) low = middle + 1
      else high = middle
    }
    return high
  }
  /** (from, to] の範囲の平均と、その範囲のコマ数 */
  return (from: number, to: number): { value: Vec2; count: number } | null => {
    const start = upperBound(from)
    const end = upperBound(to)
    const count = end - start
    if (count <= 0) return null
    return {
      value: { x: (sumX[end] - sumX[start]) / count, y: (sumY[end] - sumY[start]) / count },
      count,
    }
  }
}

/** 並べた数の中央値 */
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

interface Exclusion {
  /** 判定に使うコマ（時刻の順） */
  valid: Recorded[]
  /** まばたき（閉じかけを含む）やコマの抜けが起きた回数 */
  blinkEvents: number
  /** 判定に使わなかったコマの割合 */
  excludedRatio: number
}

/** まばたき中のコマと、まばたきやコマの抜けの前後 BLINK_PAD_MS を除く */
function excludeBlinks(records: Recorded[]): Exclusion {
  if (records.length < 2) return { valid: records, blinkEvents: 0, excludedRatio: 0 }
  const intervals = records.slice(1).map((r, i) => r.sample.t - records[i].sample.t)
  const gapMs = Math.max(MIN_GAP_MS, median(intervals) * GAP_FACTOR)

  // 使わない時間帯を集める
  const bad: [number, number][] = []
  let blinkEvents = 0
  let blinking = false
  records.forEach((record, index) => {
    const t = record.sample.t
    const previous = records[index - 1]
    const gap = previous !== undefined && t - previous.sample.t > gapMs
    if (gap) bad.push([previous.sample.t - BLINK_PAD_MS, t + BLINK_PAD_MS])
    const now = isBlinking(record.sample)
    if (now) bad.push([t - BLINK_PAD_MS, t + BLINK_PAD_MS])
    if ((now && !blinking) || (gap && !now && !blinking)) blinkEvents += 1
    blinking = now
  })
  bad.sort((a, b) => a[0] - b[0])

  // 時刻の順に、使わない時間帯に入っていないコマだけを残す
  const valid: Recorded[] = []
  let k = 0
  let reach = -Infinity
  for (const record of records) {
    const t = record.sample.t
    while (k < bad.length && bad[k][0] <= t) {
      reach = Math.max(reach, bad[k][1])
      k += 1
    }
    if (t > reach) valid.push(record)
  }
  return { valid, blinkEvents, excludedRatio: 1 - valid.length / records.length }
}

/**
 * 記録した順に、直近 SMOOTH_MS の平均と、BASELINE_GAP_MS 前までの BASELINE_MS の
 * 平均（基準）との差を求める。基準には中心を見ているはずのコマだけを使う
 * （目印を見ていたときの値が基準に混ざらないように。実際の測定では、
 * よそ見が見つかるまでは中心を見ている前提なので同じ考え方になる）
 */
function computeDeviations(records: Recorded[]): Deviation[] {
  const averageAll = rangeAverager(records)
  const averageFixating = rangeAverager(records.filter(isFixating))

  const deviations: Deviation[] = []
  const firstTime = records[0]?.sample.t ?? 0
  records.forEach((record) => {
    const t = record.sample.t
    // 記録の始めは基準に使う時間がそろっていないため、判定しない
    if (t - firstTime < BASELINE_MS + BASELINE_GAP_MS) return
    const base = averageFixating(t - BASELINE_GAP_MS - BASELINE_MS, t - BASELINE_GAP_MS)
    if (base === null || base.count < MIN_BASELINE_SAMPLES) return
    const recent = averageAll(t - SMOOTH_MS, t)
    deviations.push({
      record,
      baseline: base.value,
      shift:
        recent === null || recent.count < MIN_SMOOTH_SAMPLES
          ? null
          : { x: recent.value.x - base.value.x, y: recent.value.y - base.value.y },
    })
  })
  return deviations
}

const axisValue = (v: Vec2, axis: Axis) => (axis === 'horizontal' ? v.x : v.y)

export interface AxisRow {
  sigma: number
  /** 離心度ごとの、この軸の向きの目印を見たときに「動いた」と分かった数 */
  hits: { eccentricityDeg: number; count: number; total: number }[]
  /** はじめに中心を見続けている間に「動いた」と出た回数 */
  falseAlarmEvents: number
}

export interface AxisReport {
  /** 中心を見ているときの 1 コマごとのばらつき（基準からのずれの標準偏差） */
  noise: number
  /** 中心を見続けている間の、ずれの最大値（ばらつきの何倍か） */
  maxHoldSigma: number | null
  rows: AxisRow[]
}

export interface Report {
  axes: Record<Axis, AxisReport>
  /** 中心を見続けて判定できた時間（秒） */
  holdSeconds: number
  /** まばたき（閉じかけを含む）やコマの抜けが起きた回数 */
  blinkEvents: number
  /** まばたきの前後などで判定に使わなかったコマの割合 */
  excludedRatio: number
  /** 顔が取れたコマの、1 秒あたりの数 */
  fps: number
  /** 映像の中の目の横幅（px）の平均 */
  eyeWidthPx: number
  video: { width: number; height: number }
  /** 画面に収まらず飛ばした目印 */
  skipped: string[]
  /** 保存用の生データ */
  raw: RawData
}

export interface RunInfo {
  pxPerMm: number
  isCalibrated: boolean
  ppd: number
  viewport: { width: number; height: number }
  /** 赤い丸の縦の位置（px、画面の上端から） */
  fixationTopPx: number
  video: { width: number; height: number }
}

function buildAxisReport(
  axis: Axis,
  steps: Step[],
  deviations: Deviation[],
): AxisReport {
  const hold = deviations.filter((d) => d.record.phase === 'hold')
  // 1 コマの値と基準とのずれのばらつき（平均する前の値で測る）
  const noise =
    hold.length > 1
      ? standardDeviation(
          hold.map((d) => axisValue(d.record.sample.iris, axis) - axisValue(d.baseline, axis)),
        )
      : 0
  const sigmaOf = (d: Deviation) =>
    d.shift === null || noise <= 0 ? null : Math.abs(axisValue(d.shift, axis)) / noise

  const holdSigmas = hold.map(sigmaOf)
  const validHoldSigmas = holdSigmas.filter((s): s is number => s !== null)
  const maxHoldSigma = validHoldSigmas.length > 0 ? Math.max(...validHoldSigmas) : null

  // 目印ごとの、目印を見ている間のずれの最大値
  const targetMax = steps.map((_, index) => {
    const sigmas = deviations
      .filter((d) => d.record.phase === 'target' && d.record.stepIndex === index)
      .map(sigmaOf)
      .filter((s): s is number => s !== null)
    return sigmas.length > 0 ? Math.max(...sigmas) : null
  })

  const rows = THRESHOLDS_SIGMA.map((sigma) => {
    // しきい値を超えた瞬間の数（超えている間は 1 回と数える）
    let events = 0
    let above = false
    for (const s of holdSigmas) {
      const now = s !== null && s >= sigma
      if (now && !above) events += 1
      above = now
    }
    return {
      sigma,
      falseAlarmEvents: events,
      hits: ECCENTRICITIES.map((eccentricityDeg) => {
        const values = steps
          .map((step, index) => ({ step, max: targetMax[index] }))
          .filter(
            (v) =>
              v.step.eccentricityDeg === eccentricityDeg &&
              v.step.direction.axis === axis &&
              v.max !== null,
          )
        return {
          eccentricityDeg,
          count: values.filter((v) => (v.max ?? 0) >= sigma).length,
          total: values.length,
        }
      }),
    }
  })

  return { noise, maxHoldSigma, rows }
}

// ---- 保存する生データ ----

/** あとから分析するために保存する生データ */
export interface RawData {
  format: 'visual-field-mapper-gaze-check'
  version: 3
  createdAt: string
  settings: {
    distanceCm: number
    pxPerMm: number
    isCalibrated: boolean
    pxPerDeg: number
    viewport: { width: number; height: number }
    fixationTopPx: number
    video: { width: number; height: number }
    holdMs: number
    blinkThreshold: number
    blinkPadMs: number
    centerMs: number
    targetMs: number
    repetitions: number
  }
  steps: { index: number; eccentricityDeg: number; direction: string; rep: number }[]
  /** コマごとの値。t は確かめ始めてからの時間（ミリ秒）。小数は 5 桁に丸める */
  samples: {
    t: number
    step: number
    phase: Phase
    elapsedMs: number
    irisX: number
    irisY: number
    blendX: number
    blendY: number
    yawDeg: number
    pitchDeg: number
    eyeWidthPx: number
    blink: number
  }[]
}

const round = (value: number) => Math.round(value * 1e5) / 1e5

function buildRawData(steps: Step[], recorded: Recorded[], info: RunInfo): RawData {
  const startTime = recorded[0]?.sample.t ?? 0
  return {
    format: 'visual-field-mapper-gaze-check',
    version: 3,
    createdAt: new Date().toISOString(),
    settings: {
      distanceCm: VIEWING_DISTANCE_CM,
      pxPerMm: info.pxPerMm,
      isCalibrated: info.isCalibrated,
      pxPerDeg: round(info.ppd),
      viewport: info.viewport,
      fixationTopPx: Math.round(info.fixationTopPx),
      video: info.video,
      holdMs: HOLD_MS,
      blinkThreshold: BLINK_THRESHOLD,
      blinkPadMs: BLINK_PAD_MS,
      centerMs: CENTER_MS,
      targetMs: TARGET_MS,
      repetitions: REPETITIONS,
    },
    steps: steps.map((step, index) => ({
      index,
      eccentricityDeg: step.eccentricityDeg,
      direction: step.direction.label,
      rep: step.rep,
    })),
    samples: recorded.map((r) => ({
      t: Math.round(r.sample.t - startTime),
      step: r.stepIndex,
      phase: r.phase,
      elapsedMs: Math.round(r.elapsedMs),
      irisX: round(r.sample.iris.x),
      irisY: round(r.sample.iris.y),
      blendX: round(r.sample.blend.x),
      blendY: round(r.sample.blend.y),
      yawDeg: round(r.sample.head.yawDeg),
      pitchDeg: round(r.sample.head.pitchDeg),
      eyeWidthPx: round(r.sample.eyeWidthPx),
      blink: round(r.sample.blink),
    })),
  }
}

export function buildReport(
  steps: Step[],
  skipped: string[],
  recorded: Recorded[],
  info: RunInfo,
): Report {
  const sorted = [...recorded].sort((a, b) => a.sample.t - b.sample.t)
  const exclusion = excludeBlinks(sorted)
  const deviations = computeDeviations(exclusion.valid)
  const holdDeviations = deviations.filter((d) => d.record.phase === 'hold')
  const holdSeconds =
    holdDeviations.length > 1
      ? (holdDeviations[holdDeviations.length - 1].record.sample.t -
          holdDeviations[0].record.sample.t) /
        1000
      : 0
  const durationMs =
    recorded.length > 1 ? recorded[recorded.length - 1].sample.t - recorded[0].sample.t : 0

  return {
    axes: {
      horizontal: buildAxisReport('horizontal', steps, deviations),
      vertical: buildAxisReport('vertical', steps, deviations),
    },
    holdSeconds,
    blinkEvents: exclusion.blinkEvents,
    excludedRatio: exclusion.excludedRatio,
    fps: durationMs > 0 ? (recorded.length - 1) / (durationMs / 1000) : 0,
    eyeWidthPx:
      recorded.length > 0
        ? recorded.reduce((sum, r) => sum + r.sample.eyeWidthPx, 0) / recorded.length
        : 0,
    video: info.video,
    skipped,
    raw: buildRawData(steps, recorded, info),
  }
}

// ---- 測定中の見張りに使う ----

/**
 * 中心を見続けている間のコマ（時刻の順）から、左右・上下それぞれのばらつき
 * （1 コマの値と基準とのずれの標準偏差）を求める。count は計算に使えたコマの数
 */
export function estimateNoise(records: Recorded[]): { x: number; y: number; count: number } {
  const deviations = computeDeviations(excludeBlinks(records).valid)
  if (deviations.length < 2) return { x: 0, y: 0, count: deviations.length }
  return {
    x: standardDeviation(deviations.map((d) => d.record.sample.iris.x - d.baseline.x)),
    y: standardDeviation(deviations.map((d) => d.record.sample.iris.y - d.baseline.y)),
    count: deviations.length,
  }
}
