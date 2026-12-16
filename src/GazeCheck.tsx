import { useEffect, useRef, useState } from 'react'
import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { EyeSample, Vec2 } from './gazeTracker'
import {
  cameraErrorMessage,
  createFaceLandmarker,
  extractEyeSample,
  eyeLandmarkPoints,
  openCamera,
} from './gazeTracker'
import { VIEWING_DISTANCE_CM, pxPerDeg } from './types'
import { FIXATION_DOT_RADIUS_DEG, fixationTopPx } from './measurementPlan'
import type { Axis, Phase, Recorded, Report, Step } from './gazeCheckAnalysis'
import {
  AXIS_LABEL,
  BASELINE_GAP_MS,
  BASELINE_MS,
  CENTER_MS,
  DIRECTIONS,
  ECCENTRICITIES,
  BLINK_PAD_MS,
  HOLD_MS,
  REPETITIONS,
  SMOOTH_MS,
  TARGET_MS,
  buildReport,
  isBlinking,
  mean,
  stepLabel,
} from './gazeCheckAnalysis'
import { downloadJson } from './download'
import type { DetectorEvaluation } from './gazeDetectorReplay'
import { evaluateDetector } from './gazeDetectorReplay'

/**
 * 目の動きの確認（試作）。Web カメラで、中心を見ているときと、
 * 測定点と同じ離れた位置を見たときとで、目の位置の値が見分けられるかを確かめる。
 * 測定中に中心から目が動いたことを見張れるかどうかを判断するための画面
 */

interface Props {
  /** 画面の 1mm あたりのピクセル数 */
  pxPerMm: number
  /** pxPerMm がこの画面で合わせた値か。false なら角度は目安 */
  isCalibrated: boolean
  onBack: () => void
}


/** 「いまの位置を基準にする」に必要なコマ数 */
const MIN_BASELINE_SAMPLES = 5

/** 目印（黒い丸）の半径（視角、度） */
const TARGET_RADIUS_DEG = 1
/** 画面の端からこれだけ離れていない目印は、画面に収まらないとして飛ばす */
const EDGE_MARGIN_PX = 10

/** 画面に出す値を書き換える間隔（ミリ秒）。毎コマ書き換えると重くなるため */
const LIVE_UPDATE_MS = 150
/** 「いまの位置を基準にする」で平均する時間（ミリ秒） */
const BASELINE_WINDOW_MS = 1000
/** 動きの図の端に当たる値（目の横幅に対する虹彩のずれ） */
const PLOT_RANGE = 0.15

type Status =
  | { kind: 'loading'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready' }

type Run =
  | { kind: 'idle' }
  | {
      kind: 'running'
      steps: Step[]
      skipped: string[]
      /** はじめに中心を見続けている間（phase が 'hold'）は使わない */
      stepIndex: number
      phase: Phase
    }
  | { kind: 'done'; report: Report; evaluation: DetectorEvaluation }

interface Live {
  sample: EyeSample | null
  fps: number
  video: { width: number; height: number }
}

/** 配列を並べ替えた新しい配列（Fisher–Yates） */
function shuffled<T>(items: readonly T[]): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

export default function GazeCheck({ pxPerMm, isCalibrated, onBack }: Props) {
  const [status, setStatus] = useState<Status>({
    kind: 'loading',
    message: 'カメラを準備しています…',
  })
  const [run, setRun] = useState<Run>({ kind: 'idle' })
  const [live, setLive] = useState<Live>({
    sample: null,
    fps: 0,
    video: { width: 0, height: 0 },
  })
  const [baseline, setBaseline] = useState<Vec2 | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const latestRef = useRef<EyeSample | null>(null)
  const recentRef = useRef<EyeSample[]>([])
  const frameTimesRef = useRef<number[]>([])
  const runRef = useRef<Run>(run)
  const phaseStartRef = useRef(0)
  const recordedRef = useRef<Recorded[]>([])
  /** 実際に取れた映像の大きさ（求めた大きさになるとは限らない） */
  const videoSizeRef = useRef({ width: 0, height: 0 })

  const ppd = pxPerDeg({ distanceCm: VIEWING_DISTANCE_CM, pxPerMm, eye: 'both' })
  // 赤い丸は測定画面と同じ位置（その画面で、測定の環が収まる範囲でいちばん上）に置く
  const [viewportHeight, setViewportHeight] = useState(window.innerHeight)
  const fixationTop = fixationTopPx(viewportHeight, ppd)

  useEffect(() => {
    const onResize = () => setViewportHeight(window.innerHeight)
    // resize イベントが起きない環境もあるため、ルート要素の大きさの変化も見る
    const observer = new ResizeObserver(onResize)
    observer.observe(document.documentElement)
    window.addEventListener('resize', onResize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [])

  useEffect(() => {
    runRef.current = run
  }, [run])

  // カメラと顔の点の検出を準備し、コマごとに目の位置を取る
  useEffect(() => {
    let cancelled = false
    let stream: MediaStream | null = null
    let landmarker: FaceLandmarker | null = null
    let frame = 0

    const start = async () => {
      try {
        stream = await openCamera()
      } catch (error) {
        if (!cancelled) setStatus({ kind: 'error', message: cameraErrorMessage(error) })
        return
      }
      const video = videoRef.current
      if (cancelled || video === null) return
      video.srcObject = stream
      await video.play().catch(() => undefined)

      setStatus({ kind: 'loading', message: '顔を見つける仕組みを読み込んでいます…' })
      try {
        landmarker = await createFaceLandmarker()
      } catch {
        if (!cancelled) {
          setStatus({
            kind: 'error',
            message:
              '顔を見つける仕組みを読み込めませんでした。インターネットにつながっているか確かめてください。',
          })
        }
        return
      }
      if (cancelled) return
      setStatus({ kind: 'ready' })

      let lastVideoTime = -1
      const loop = () => {
        if (cancelled || landmarker === null) return
        frame = requestAnimationFrame(loop)
        if (video.readyState < 2 || video.currentTime === lastVideoTime) return
        lastVideoTime = video.currentTime
        videoSizeRef.current = { width: video.videoWidth, height: video.videoHeight }
        const t = performance.now()
        const result = landmarker.detectForVideo(video, t)
        const sample = extractEyeSample(result, video.videoWidth, video.videoHeight, t)
        latestRef.current = sample
        frameTimesRef.current = [...frameTimesRef.current.filter((x) => t - x < 1000), t]
        if (sample !== null) {
          // 「いまの位置を基準にする」には、まばたき中のコマを使わない
          recentRef.current = [
            ...recentRef.current.filter((s) => t - s.t < BASELINE_WINDOW_MS),
            ...(isBlinking(sample) ? [] : [sample]),
          ]
          const current = runRef.current
          if (current.kind === 'running') {
            recordedRef.current.push({
              stepIndex: current.phase === 'hold' ? -1 : current.stepIndex,
              phase: current.phase,
              elapsedMs: t - phaseStartRef.current,
              sample,
            })
          }
        }

        // 確認用に、目頭・目尻・虹彩の点を映像の上へ描く
        const canvas = canvasRef.current
        const context = canvas?.getContext('2d')
        if (canvas && context) {
          canvas.width = video.videoWidth
          canvas.height = video.videoHeight
          context.clearRect(0, 0, canvas.width, canvas.height)
          context.fillStyle = '#00e5ff'
          for (const p of eyeLandmarkPoints(result)) {
            context.beginPath()
            context.arc(p.x * canvas.width, p.y * canvas.height, 3, 0, Math.PI * 2)
            context.fill()
          }
        }
      }
      loop()
    }
    void start()

    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach((track) => track.stop())
      landmarker?.close()
    }
  }, [])

  // 画面に出す値は、間引いて書き換える
  useEffect(() => {
    const timer = window.setInterval(() => {
      setLive({
        sample: latestRef.current,
        fps: frameTimesRef.current.length,
        video: videoSizeRef.current,
      })
    }, LIVE_UPDATE_MS)
    return () => window.clearInterval(timer)
  }, [])

  // 確かめている間は、決まった時間ごとに「中心」と「目印」を切り替える
  useEffect(() => {
    if (run.kind !== 'running') return
    phaseStartRef.current = performance.now()
    const duration =
      run.phase === 'hold' ? HOLD_MS : run.phase === 'center' ? CENTER_MS : TARGET_MS
    const timer = window.setTimeout(
      () => {
        if (run.phase === 'hold') {
          setRun({ ...run, stepIndex: 0, phase: 'center' })
        } else if (run.phase === 'center') {
          setRun({ ...run, phase: 'target' })
        } else if (run.stepIndex + 1 < run.steps.length) {
          setRun({ ...run, stepIndex: run.stepIndex + 1, phase: 'center' })
        } else {
          setRun({
            kind: 'done',
            evaluation: evaluateDetector(run.steps, recordedRef.current),
            report: buildReport(run.steps, run.skipped, recordedRef.current, {
              pxPerMm,
              isCalibrated,
              ppd,
              viewport: { width: window.innerWidth, height: window.innerHeight },
              fixationTopPx: fixationTop,
              video: videoSizeRef.current,
            }),
          })
        }
      },
      duration,
    )
    return () => window.clearTimeout(timer)
  }, [run, pxPerMm, isCalibrated, ppd, fixationTop])

  // Esc で確かめるのを中止する
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && runRef.current.kind === 'running') {
        setRun({ kind: 'idle' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const startRun = () => {
    const halfW = window.innerWidth / 2 - EDGE_MARGIN_PX
    const topLimit = EDGE_MARGIN_PX
    const bottomLimit = window.innerHeight - EDGE_MARGIN_PX
    const radiusPx = TARGET_RADIUS_DEG * ppd
    const targets: Omit<Step, 'rep'>[] = []
    const skipped: string[] = []
    for (const eccentricityDeg of ECCENTRICITIES) {
      for (const direction of DIRECTIONS) {
        const target = {
          eccentricityDeg,
          direction,
          offsetPx: {
            x: direction.unit.x * eccentricityDeg * ppd,
            y: direction.unit.y * eccentricityDeg * ppd,
          },
        }
        const fits =
          Math.abs(target.offsetPx.x) + radiusPx <= halfW &&
          fixationTop - target.offsetPx.y - radiusPx >= topLimit &&
          fixationTop - target.offsetPx.y + radiusPx <= bottomLimit
        if (fits) targets.push(target)
        else skipped.push(stepLabel(target))
      }
    }
    // 次にどこへ出るかを読めないよう、1 巡ごとに順番を混ぜる
    const steps: Step[] = Array.from({ length: REPETITIONS }, (_, index) =>
      shuffled(targets).map((target) => ({ ...target, rep: index + 1 })),
    ).flat()
    recordedRef.current = []
    setRun({ kind: 'running', steps, skipped, stepIndex: 0, phase: 'hold' })
  }

  const setBaselineNow = () => {
    const samples = recentRef.current
    if (samples.length >= MIN_BASELINE_SAMPLES) setBaseline(mean(samples.map((s) => s.iris)))
  }

  const running = run.kind === 'running'
  const activeStep = running && run.phase === 'target' ? run.steps[run.stepIndex] : null
  const sample = live.sample
  const plotPoint =
    sample !== null && baseline !== null && !isBlinking(sample)
      ? {
          x: Math.max(-1, Math.min(1, (sample.iris.x - baseline.x) / PLOT_RANGE)),
          y: Math.max(-1, Math.min(1, (sample.iris.y - baseline.y) / PLOT_RANGE)),
        }
      : null

  return (
    <div className={`gaze-check${running ? ' running' : ''}`}>
      <div
        className="fixation-dot"
        style={{
          width: FIXATION_DOT_RADIUS_DEG * ppd * 2,
          height: FIXATION_DOT_RADIUS_DEG * ppd * 2,
          top: fixationTop,
        }}
        aria-label="中心の赤い丸"
      />
      {activeStep !== null && (
        <div
          className="gaze-target"
          style={{
            width: TARGET_RADIUS_DEG * ppd * 2,
            height: TARGET_RADIUS_DEG * ppd * 2,
            left: `calc(50% + ${activeStep.offsetPx.x}px)`,
            top: fixationTop - activeStep.offsetPx.y,
          }}
          aria-label={`目印（${stepLabel(activeStep)}）`}
        />
      )}

      {/* 映像は確かめている間も処理を続けるため、見えなくするだけにする */}
      <div className="gaze-panel">
        {running ? (
          <p className="gaze-progress">
            {run.phase === 'hold' ? '中心' : `${run.stepIndex + 1} / ${run.steps.length}`}
            （Esc で中止）
          </p>
        ) : (
          <>
            <h1>目の動きの確認（試作）</h1>
            <p>
              画面から約{VIEWING_DISTANCE_CM}cm で、中心の赤い丸を見てください。
              「確かめる」を押すと、はじめの{HOLD_MS / 1000}秒は赤い丸を見続けます。
              そのあと黒い丸が上下左右に出るので、黒い丸が出たらそれを見て、
              消えたら赤い丸に目を戻してください（約
              {Math.ceil(
                (HOLD_MS +
                  ECCENTRICITIES.length * DIRECTIONS.length * REPETITIONS * (CENTER_MS + TARGET_MS)) /
                  60000,
              )}
              分）。頭は動かさず、目だけを動かします。
            </p>
            {!isCalibrated && (
              <p className="gaze-warning">
                画面の大きさが合わせられていないため、角度は目安です。
              </p>
            )}
            {status.kind === 'loading' && <p>{status.message}</p>}
            {status.kind === 'error' && <p className="gaze-error">{status.message}</p>}
            <div className="button-row">
              <button onClick={onBack}>もどる</button>
              <button
                className="primary"
                disabled={status.kind !== 'ready'}
                onClick={startRun}
              >
                確かめる
              </button>
            </div>
          </>
        )}
        <div className={`gaze-camera${running ? ' hidden' : ''}`}>
          <video ref={videoRef} muted playsInline />
          <canvas ref={canvasRef} />
        </div>
        {!running && status.kind === 'ready' && (
          <div className="gaze-live">
            <p>
              {sample === null
                ? '顔が見つかりません'
                : isBlinking(sample)
                ? 'まばたき中'
                : `目の幅 ${sample.eyeWidthPx.toFixed(0)}px ・ ${live.fps}コマ/秒 ・ 映像 ${live.video.width}×${live.video.height}`}
            </p>
            {sample !== null && (
              <p>
                頭の向き 左右 {sample.head.yawDeg.toFixed(1)}° ・ 上下{' '}
                {sample.head.pitchDeg.toFixed(1)}°
              </p>
            )}
            <div className="gaze-plot-row">
              <svg className="gaze-plot" viewBox="-1 -1 2 2" aria-hidden="true">
                <line x1={-1} y1={0} x2={1} y2={0} />
                <line x1={0} y1={-1} x2={0} y2={1} />
                {plotPoint !== null && <circle cx={plotPoint.x} cy={-plotPoint.y} r={0.08} />}
              </svg>
              <div>
                <button onClick={setBaselineNow} disabled={sample === null}>
                  いまの位置を基準にする
                </button>
                <p>赤い丸を見ながら押すと、目の動きを図に出します。</p>
              </div>
            </div>
          </div>
        )}
      </div>

      {run.kind === 'done' && (
        <ReportView
          report={run.report}
          evaluation={run.evaluation}
          onRetry={startRun}
          onClose={() => setRun({ kind: 'idle' })}
        />
      )}
    </div>
  )
}

function ReportView({
  report,
  evaluation,
  onRetry,
  onClose,
}: {
  report: Report
  evaluation: DetectorEvaluation
  onRetry: () => void
  onClose: () => void
}) {
  // ファイル名に日時を入れ、何度か試しても上書きされないようにする
  const saveRaw = () => {
    const stamp = report.raw.createdAt.replace(/[:.]/g, '-').slice(0, 19)
    downloadJson(JSON.stringify(report.raw), `gaze-check-${stamp}.json`)
  }

  return (
    <div className="gaze-report" role="dialog" aria-label="確かめた結果">
      <h2>結果</h2>
      <p>
        映像 {report.video.width}×{report.video.height} ・ 目の幅 {report.eyeWidthPx.toFixed(0)}px
        ・ 顔が取れたコマ {report.fps.toFixed(0)}コマ/秒 ・ 中心を見続けて判定できた時間{' '}
        {report.holdSeconds.toFixed(0)}秒 ・ まばたき {report.blinkEvents}回（前後{BLINK_PAD_MS / 1000}秒を除き、
        全体の{(report.excludedRatio * 100).toFixed(0)}%のコマを判定に使わず）
      </p>
      <h3>測定と同じ判定での結果</h3>
      {evaluation.ok ? (
        <>
          <p>
            測定と同じく、はじめの10秒で目の位置を測ってから、1コマずつ判定しました。
            中心を見ているのに「よそ見」とされた回数: 中心を見続けた{evaluation.holdSeconds.toFixed(0)}秒で
            {evaluation.holdFalseAlarms}回、目印から中心に戻って落ち着いた後（計
            {evaluation.centerSeconds.toFixed(0)}秒）で{evaluation.centerFalseAlarms}回。
            {evaluation.medianLatencyMs !== null &&
              `目印が出てから見つけるまで 約${(evaluation.medianLatencyMs / 1000).toFixed(1)}秒（中央値）。`}
          </p>
          <table className="gaze-summary">
            <thead>
              <tr>
                <th>見分けられた数</th>
                {ECCENTRICITIES.map((eccentricityDeg) => (
                  <th key={eccentricityDeg}>{eccentricityDeg}°</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(['horizontal', 'vertical'] as Axis[]).map((axis) => (
                <tr key={axis}>
                  <td>{AXIS_LABEL[axis]}</td>
                  {evaluation.hits
                    .filter((hit) => hit.axis === axis)
                    .map((hit) => (
                      <td key={hit.eccentricityDeg}>
                        {hit.count} / {hit.total}
                      </td>
                    ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p>目の位置を十分に取れなかったため、測定と同じ判定はできませんでした。</p>
      )}

      <h3>しきい値ごとの比較（以前の判定）</h3>
      <p>
        直近{SMOOTH_MS / 1000}秒の目の位置の平均が、基準（{BASELINE_GAP_MS / 1000}秒前までの
        {BASELINE_MS / 1000}秒間に中心を見ていた位置の平均）から、しきい値より離れたら「動いた」とします。
        左右と上下は、それぞれのばらつき（中心を見ているときの 1 コマごとのばらつき）の何倍かで別々に判定します。
        目印の数は、その向きの目印を見たときに「動いた」と分かった数です。右端は、はじめに中心を見続けていた間に
        「動いた」と出てしまった回数で、0 であるべきです。
      </p>

      {(['horizontal', 'vertical'] as Axis[]).map((axis) => {
        const axisReport = report.axes[axis]
        return (
          <section key={axis}>
            <h3>
              {AXIS_LABEL[axis]}の判定（ばらつき {axisReport.noise.toFixed(4)}
              {axisReport.maxHoldSigma !== null &&
                `・中心を見続けた間の最大 ${axisReport.maxHoldSigma.toFixed(1)}倍`}
              ）
            </h3>
            <table className="gaze-summary">
              <thead>
                <tr>
                  <th>しきい値（ばらつきの何倍か）</th>
                  {ECCENTRICITIES.map((eccentricityDeg) => (
                    <th key={eccentricityDeg}>{eccentricityDeg}°</th>
                  ))}
                  <th>中心なのに「動いた」</th>
                </tr>
              </thead>
              <tbody>
                {axisReport.rows.map((row) => (
                  <tr key={row.sigma}>
                    <td>{row.sigma}倍</td>
                    {row.hits.map((hit) => (
                      <td key={hit.eccentricityDeg}>
                        {hit.count} / {hit.total}
                      </td>
                    ))}
                    <td>{row.falseAlarmEvents}回</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )
      })}

      {report.skipped.length > 0 && (
        <p>画面に収まらず飛ばした目印: {report.skipped.join('、')}</p>
      )}

      <div className="button-row">
        <button onClick={onClose}>閉じる</button>
        <button onClick={saveRaw}>データを保存</button>
        <button className="primary" onClick={onRetry}>
          もう一度確かめる
        </button>
      </div>
    </div>
  )
}
