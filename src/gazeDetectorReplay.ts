/**
 * 「目の動きの確認（試作）」で記録したコマを、測定中と同じ判定（gazeDetector.ts）に
 * 1 コマずつ流して、測定でどう判定されるかを調べる。
 *
 * - はじめの CALIBRATION_MS を、測定の始めと同じく「目の位置を測る」時間として使う
 * - その後に中心を見続けた間と、目印から中心に戻って落ち着いた後（CENTER_SETTLED_MS 以降）に
 *   よそ見と判定されたら誤検出とする
 * - 目印を見ている間か、次に中心へ戻った直後（CENTER_SETTLED_MS まで）に見つかれば、
 *   その目印は見分けられたとする
 */
import type { Recorded, Step } from './gazeCheckAnalysis'
import { ECCENTRICITIES, estimateNoise } from './gazeCheckAnalysis'
import type { Axis } from './gazeCheckAnalysis'
import { CALIBRATION_MS, GazeDetector, MIN_NOISE } from './gazeDetector'

/** 目印から中心へ戻って、目が落ち着いたとみなすまでの時間（ミリ秒） */
const CENTER_SETTLED_MS = 800

export interface DetectorEvaluation {
  /** 判定できたか（目の位置を測る時間ぶんのコマがない等で判定できなければ false） */
  ok: boolean
  /** 目の位置を測った後に、中心を見続けた時間（秒）と、その間の誤検出の回数 */
  holdSeconds: number
  holdFalseAlarms: number
  /** 目印から中心に戻って落ち着いた後の誤検出の回数と、その時間の合計（秒） */
  centerFalseAlarms: number
  centerSeconds: number
  /** 軸・離心度ごとの、見分けられた数 */
  hits: { axis: Axis; eccentricityDeg: number; count: number; total: number }[]
  /** 目印が出てから見つけるまでの時間の中央値（ミリ秒） */
  medianLatencyMs: number | null
}

export function evaluateDetector(steps: Step[], recorded: Recorded[]): DetectorEvaluation {
  const records = [...recorded].sort((a, b) => a.sample.t - b.sample.t)
  const empty: DetectorEvaluation = {
    ok: false,
    holdSeconds: 0,
    holdFalseAlarms: 0,
    centerFalseAlarms: 0,
    centerSeconds: 0,
    hits: [],
    medianLatencyMs: null,
  }
  const start = records[0]?.sample.t
  if (start === undefined) return empty
  const calibration = records.filter(
    (r) => r.phase === 'hold' && r.sample.t - start < CALIBRATION_MS,
  )
  const noise = estimateNoise(calibration)
  if (noise.count === 0) return empty

  const detector = new GazeDetector({
    x: Math.max(MIN_NOISE, noise.x),
    y: Math.max(MIN_NOISE, noise.y),
  })
  detector.reanchor(start, CALIBRATION_MS)

  // 1 回のよそ見で何度も数えないよう、同じ段階（目印・中心）では最初の 1 回だけ数える
  const events: Recorded[] = []
  let lastKey = ''
  const byTime = new Map(records.map((r) => [r.sample.t, r]))
  for (const record of records) {
    detector.push(record.sample)
    const event = detector.update(record.sample.t)
    if (event === null) continue
    const at = byTime.get(event.t) ?? record
    if (at.sample.t - start < CALIBRATION_MS) continue
    const key = `${at.stepIndex}-${at.phase}`
    if (key === lastKey) continue
    lastKey = key
    events.push(at)
  }

  const holdAfter = records.filter(
    (r) => r.phase === 'hold' && r.sample.t - start >= CALIBRATION_MS,
  )
  const holdSeconds =
    holdAfter.length > 1
      ? (holdAfter[holdAfter.length - 1].sample.t - holdAfter[0].sample.t) / 1000
      : 0
  const settledCenter = records.filter(
    (r) => r.phase === 'center' && r.elapsedMs >= CENTER_SETTLED_MS,
  )
  // 中心の段階ごとの、落ち着いた後の時間を合計する
  const centerSeconds =
    steps.reduce((sum, _, index) => {
      const frames = settledCenter.filter((r) => r.stepIndex === index)
      return frames.length > 1 ? sum + frames[frames.length - 1].sample.t - frames[0].sample.t : sum
    }, 0) / 1000

  const latencies: number[] = []
  const found = steps.map((_, index) => {
    const event = events.find(
      (e) =>
        (e.stepIndex === index && e.phase === 'target') ||
        (e.stepIndex === index + 1 && e.phase === 'center' && e.elapsedMs < CENTER_SETTLED_MS),
    )
    const onset = records.find((r) => r.stepIndex === index && r.phase === 'target')
    if (event !== undefined && onset !== undefined) {
      latencies.push(event.sample.t - onset.sample.t)
    }
    return event !== undefined
  })
  latencies.sort((a, b) => a - b)

  return {
    ok: true,
    holdSeconds,
    holdFalseAlarms: events.filter((e) => e.phase === 'hold').length,
    centerFalseAlarms: events.filter(
      (e) => e.phase === 'center' && e.elapsedMs >= CENTER_SETTLED_MS,
    ).length,
    centerSeconds,
    hits: (['horizontal', 'vertical'] as Axis[]).flatMap((axis) =>
      ECCENTRICITIES.map((eccentricityDeg) => {
        const indexes = steps
          .map((step, index) => ({ step, index }))
          .filter((s) => s.step.eccentricityDeg === eccentricityDeg && s.step.direction.axis === axis)
        return {
          axis,
          eccentricityDeg,
          count: indexes.filter((s) => found[s.index]).length,
          total: indexes.length,
        }
      }),
    ),
    medianLatencyMs:
      latencies.length > 0 ? latencies[Math.floor(latencies.length / 2)] : null,
  }
}
