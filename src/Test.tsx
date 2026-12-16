import { useEffect, useMemo, useRef, useState } from 'react'
import type { GazeMonitoring, PointResult, Settings } from './types'
import { pxPerDeg } from './types'
import { CALIBRATION_MS, useGazeMonitor } from './useGazeMonitor'
import {
  createShuffledTrialPlan,
  FIXATION_DOT_RADIUS_DEG,
  MAX_STIMULUS_RADIUS_DEG,
  MEASUREMENT_LOCATIONS,
  REPETITIONS_PER_LOCATION,
  BOTTOM_RESERVED_PX,
  REQUIRED_EXTENT_DEG,
  TOP_MARGIN_PX,
  TOTAL_TRIAL_COUNT,
  fixationTopPx,
} from './measurementPlan'
import type { MeasurementLocation } from './measurementPlan'
import LandoltRing from './LandoltRing'
import { ARROW_KEY_DIRECTION, randomGapDirection } from './landolt'

interface Props {
  settings: Settings
  /**
   * 測定が終わったとき。gazeMonitoring は実際によそ見を見張れたか
   * （見張ろうとしてカメラが使えなかったときは 'unavailable'）
   */
  onFinish: (results: PointResult[], gazeMonitoring: GazeMonitoring | undefined) => void
  onCancel: () => void
}

/** よそ見などでその回の答えを無効にした理由 */
type Warning = 'glance' | 'face'

/** 答えを押した時点の記録。よそ見の判定が追いつくまで確定を待つ */
interface PendingAnswer {
  /** 押した時刻（performance.now()） */
  time: number
  radiusDeg: number
  wrongCount: number
}

interface Viewport {
  w: number
  h: number
}

interface TestPoint {
  locationId: string
  /** 画面上の位置（px） */
  x: number
  y: number
  /** 固視点を原点とする位置（視角、度。右・上が正） */
  xDeg: number
  yDeg: number
}

interface TrialResult extends PointResult {
  locationId: string
}

const GROWTH_DEG_PER_SECOND = 0.15
const EDGE_MARGIN_PX = 20
/** よそ見を見つけたときに、警告を出して輪を止めておく時間（ミリ秒） */
const GLANCE_WARNING_MS = 2000
/** 顔が映るようになってから、測定を再開するまでの時間（ミリ秒） */
const FACE_RESUME_MS = 1000
/**
 * 同じ地点を、よそ見で最後に回して測り直す回数の上限。これを超えたら、
 * 測定が終わらなくならないよう、最後に回さずその場で測り直す
 */
const MAX_REQUEUE_PER_LOCATION = 3
/**
 * 答えを確定する前に、押した時刻からこの時間まで、よそ見の判定が済むのを待つ（ミリ秒）。
 * 押した瞬間もまだ目がそれていれば、その直後のコマでも見つかるため少し先まで見る
 */
const ANSWER_CHECK_AFTER_MS = 150
/** 判定が追いつかないとき（コマが届かない等）でも、これ以上は待たない（ミリ秒） */
const ANSWER_MAX_WAIT_MS = 1500

/** 今の回の地点を最後に回した、新しい順番 */
function moveToEnd<T>(items: T[], index: number): T[] {
  return [...items.slice(0, index), ...items.slice(index + 1), items[index]]
}

const round2 = (value: number) => Math.round(value * 100) / 100

/**
 * 最外周の環が最大まで広がっても欠けずに収まる、最小の画面サイズ（px）。
 * 固視点はできるだけ上に置く（fixationTopPx）ため、縦は上の余白と下の表示欄のぶんだけ要る
 */
function requiredViewport(ppd: number): Viewport {
  const extentPx = Math.ceil(REQUIRED_EXTENT_DEG * ppd)
  return {
    w: (extentPx + EDGE_MARGIN_PX) * 2,
    h: TOP_MARGIN_PX + extentPx * 2 + BOTTOM_RESERVED_PX,
  }
}

function fitsViewport(viewport: Viewport, ppd: number): boolean {
  const required = requiredViewport(ppd)
  return viewport.w >= required.w && viewport.h >= required.h
}

/** 視角で決まっている測定地点を、現在の画面内の座標へ変換する */
function resolvePoint(
  location: MeasurementLocation,
  ppd: number,
  viewport: Viewport,
): TestPoint {
  const xDeg = Math.cos(location.angleRad) * location.eccentricityDeg
  const yDeg = Math.sin(location.angleRad) * location.eccentricityDeg

  return {
    locationId: location.id,
    x: viewport.w / 2 + xDeg * ppd,
    y: fixationTopPx(viewport.h, ppd) - yDeg * ppd,
    xDeg,
    yDeg,
  }
}

/**
 * 各地点の複数回ぶんの結果を、地点ごとの平均へまとめる。
 * retryCounts は地点ごとの、よそ見などで測り直した回数（見張らなかったときは null）
 */
function averageLocationResults(
  results: TrialResult[],
  retryCounts: Map<string, number> | null,
): PointResult[] {
  return MEASUREMENT_LOCATIONS.map((location) => {
    const samples = results.filter(
      (result) => result.locationId === location.id,
    )
    const average = (key: 'xDeg' | 'yDeg' | 'radiusDeg') =>
      samples.reduce((sum, sample) => sum + sample[key], 0) / samples.length

    return {
      xDeg: round2(average('xDeg')),
      yDeg: round2(average('yDeg')),
      radiusDeg: round2(average('radiusDeg')),
      sampleCount: samples.length,
      maxRadiusDeg: MAX_STIMULUS_RADIUS_DEG,
      wrongCount: samples.reduce((sum, sample) => sum + (sample.wrongCount ?? 0), 0),
      ...(retryCounts !== null && { glanceCount: retryCounts.get(location.id) ?? 0 }),
    }
  })
}

export default function Test({ settings, onFinish, onCancel }: Props) {
  const ppd = pxPerDeg(settings)
  const initialViewport = {
    w: window.innerWidth,
    h: window.innerHeight,
  }
  const [viewport, setViewport] = useState<Viewport>(initialViewport)
  // よそ見で測り直す地点は最後に回すため、順番は変えられるようにしておく
  const [trialPlan, setTrialPlan] = useState(createShuffledTrialPlan)
  const [activeIndex, setActiveIndex] = useState(0)
  const activePoint = useMemo(
    () => resolvePoint(trialPlan[activeIndex], ppd, viewport),
    [activeIndex, ppd, trialPlan, viewport],
  )
  const [radiusDeg, setRadiusDeg] = useState(0)
  const [gapDirection, setGapDirection] = useState(() => randomGapDirection())
  // この地点で、正しく答えるまでに違う向きを答えた回数
  const wrongCountRef = useRef(0)
  const startTimeRef = useRef(performance.now())
  const radiusRef = useRef(0)
  const resultsRef = useRef<TrialResult[]>([])
  const fits = fitsViewport(viewport, ppd)

  // ---- よそ見の見張り ----
  const monitoringRequested = settings.gazeMonitoring === 'on'
  const [warning, setWarning] = useState<Warning | null>(null)
  // カメラが使えなかったことを、見張りなしで続けると確かめたか
  const [unavailableAcknowledged, setUnavailableAcknowledged] = useState(false)
  // 地点ごとの、よそ見などで測り直した回数
  const retryCountsRef = useRef(new Map<string, number>())
  const [retryTotal, setRetryTotal] = useState(0)
  // 答えを押してから、確定するまでの間の記録
  const [pending, setPending] = useState<PendingAnswer | null>(null)
  // 輪を出している、または答えの確定を待っている（よそ見で無効にできる）回か
  const trialOpenRef = useRef(false)

  /** 今の回の答えを無効にし、警告を出す。地点は最後に回して測り直す */
  const invalidateTrial = (reason: Warning) => {
    // 同じ回を二度無効にしないよう、すぐに閉じる
    trialOpenRef.current = false
    setPending(null)
    const id = activePoint.locationId
    const count = (retryCountsRef.current.get(id) ?? 0) + 1
    retryCountsRef.current.set(id, count)
    setRetryTotal((total) => total + 1)
    if (count <= MAX_REQUEUE_PER_LOCATION) {
      setTrialPlan((plan) => moveToEnd(plan, activeIndex))
    }
    setGapDirection(randomGapDirection())
    setWarning(reason)
  }
  const monitor = useGazeMonitor({
    enabled: monitoringRequested,
    onGlance: () => {
      if (trialOpenRef.current) invalidateTrial('glance')
    },
    // 顔が映らなくなったら、いつでも映るまで止める。輪を出していた回は無効にする
    onFaceLost: () => {
      if (trialOpenRef.current) invalidateTrial('face')
      else setWarning('face')
    },
  })
  const monitorReady =
    monitor.status === 'off' ||
    monitor.status === 'monitoring' ||
    (monitor.status === 'unavailable' && unavailableAcknowledged)
  // 輪を出して答えを受け付けてよいか
  const active = fits && monitorReady && warning === null && pending === null

  useEffect(() => {
    trialOpenRef.current = active || pending !== null
  }, [active, pending])

  // 輪を出せない間（画面が小さすぎる、見張りの準備中、よそ見の警告中）は測定を止め、
  // 出せるようになったら今の地点を最初からやり直す
  useEffect(() => {
    if (!active) return
    startTimeRef.current = performance.now()
    radiusRef.current = 0
    wrongCountRef.current = 0
    setRadiusDeg(0)
  }, [active])

  // よそ見の警告は少し出してから、目が戻った前提で測定に戻る
  const {
    resetDetection,
    faceVisible,
    startCalibration,
    getEvaluatedUntil,
    status: monitorStatus,
  } = monitor
  useEffect(() => {
    if (warning !== 'glance') return
    const timer = window.setTimeout(() => {
      resetDetection()
      setWarning(null)
    }, GLANCE_WARNING_MS)
    return () => window.clearTimeout(timer)
  }, [warning, resetDetection])

  // 顔が映らなくなったときは、映るようになってから少し待って測定に戻る
  useEffect(() => {
    if (warning !== 'face' || !faceVisible) return
    const timer = window.setTimeout(() => {
      resetDetection()
      setWarning(null)
    }, FACE_RESUME_MS)
    return () => window.clearTimeout(timer)
  }, [warning, faceVisible, resetDetection])

  /** 実際によそ見を見張れたか（記録に残す） */
  const finalGazeMonitoring: GazeMonitoring | undefined = !monitoringRequested
    ? settings.gazeMonitoring
    : monitor.status === 'unavailable'
    ? 'unavailable'
    : 'on'

  useEffect(() => {
    const onResize = () => {
      const next = { w: window.innerWidth, h: window.innerHeight }
      setViewport(next)
    }
    // window の resize イベントが発火しない環境（ビューポートエミュレーション等）
    // もあるため、ルート要素のサイズ変化を ResizeObserver で監視する
    const observer = new ResizeObserver(onResize)
    observer.observe(document.documentElement)
    window.addEventListener('resize', onResize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [ppd])

  useEffect(() => {
    let frameId = 0
    const animate = (now: number) => {
      // requestAnimationFrame の時刻はそのコマの始まりの時刻で、地点を切り替えたときに
      // performance.now() で取り直した開始時刻より前になることがあるため、0 未満にしない
      const nextRadius = Math.min(
        MAX_STIMULUS_RADIUS_DEG,
        Math.max(0, ((now - startTimeRef.current) / 1000) * GROWTH_DEG_PER_SECOND),
      )
      radiusRef.current = nextRadius
      setRadiusDeg(nextRadius)
      frameId = requestAnimationFrame(animate)
    }
    frameId = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(frameId)
  }, [])

  /** 今の回の答えを記録して、次の回へ進む（最後なら測定を終える） */
  const confirmTrial = (radiusDeg: number, wrongCount: number) => {
    const result: TrialResult = {
      locationId: activePoint.locationId,
      xDeg: round2(activePoint.xDeg),
      yDeg: round2(activePoint.yDeg),
      radiusDeg: round2(radiusDeg),
      wrongCount,
    }
    const updated = [...resultsRef.current, result]
    resultsRef.current = updated

    if (updated.length === TOTAL_TRIAL_COUNT) {
      onFinish(
        averageLocationResults(
          updated,
          finalGazeMonitoring === 'on' ? retryCountsRef.current : null,
        ),
        finalGazeMonitoring,
      )
    } else {
      // 答えの処理中に時計をリセットし、次の環の拡大を直ちに開始する。
      startTimeRef.current = performance.now()
      radiusRef.current = 0
      wrongCountRef.current = 0
      setRadiusDeg(0)
      setGapDirection(randomGapDirection())
      setActiveIndex(updated.length)
    }
  }
  // 確定を待つ処理からは、その時点の最新の confirmTrial を呼ぶ
  const confirmTrialRef = useRef(confirmTrial)
  useEffect(() => {
    confirmTrialRef.current = confirmTrial
  })

  // 答えを押した時刻（の少し後）まで、よそ見の判定が済んだら確定する。
  // その前によそ見が見つかれば invalidateTrial で取り消される
  useEffect(() => {
    if (pending === null) return
    const timer = window.setInterval(() => {
      const evaluated = getEvaluatedUntil()
      const waited = performance.now() - pending.time
      if (
        evaluated === null ||
        evaluated >= pending.time + ANSWER_CHECK_AFTER_MS ||
        waited >= ANSWER_MAX_WAIT_MS
      ) {
        window.clearInterval(timer)
        setPending(null)
        confirmTrialRef.current(pending.radiusDeg, pending.wrongCount)
      }
    }, 30)
    return () => window.clearInterval(timer)
  }, [pending, getEvaluatedUntil])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCancel()
        return
      }
      // Space キーで、見張りの準備（ばらつきの測定）を始める、
      // またはカメラが使えないまま見張りなしで始める
      if (e.key === ' ') {
        e.preventDefault()
        if (e.repeat) return
        if (monitorStatus === 'ready') startCalibration()
        else if (monitorStatus === 'unavailable') setUnavailableAcknowledged(true)
        return
      }
      const answer = ARROW_KEY_DIRECTION[e.key]
      if (answer === undefined) return
      // 矢印キーで画面がスクロールしないようにする
      e.preventDefault()
      // 押しっぱなしの連続入力や、輪を出していない間の入力は答えとして扱わない
      if (e.repeat || !active) return

      const correct = answer === gapDirection
      if (!correct) wrongCountRef.current += 1
      // 正しい向きを答えたときだけ、その大きさで分かったとみなす。
      // 最大の大きさでも分からない場所で先へ進めるよう、最大に達した後は
      // どの向きでも次へ進む（記録は最大の半径になる）
      if (correct || radiusRef.current >= MAX_STIMULUS_RADIUS_DEG) {
        if (monitorStatus === 'monitoring') {
          // 輪を消して、押した時刻までのよそ見の判定が済むのを待ってから確定する
          setPending({
            time: performance.now(),
            radiusDeg: radiusRef.current,
            wrongCount: wrongCountRef.current,
          })
        } else {
          confirmTrialRef.current(radiusRef.current, wrongCountRef.current)
        }
      } else {
        // 違う向きを答えたら、環は大きくし続けたまま切れ目の向きを変える
        // （順に押して当てることができないようにする）
        setGapDirection(randomGapDirection(gapDirection))
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, gapDirection, monitorStatus, startCalibration, onCancel])

  const diameterPx = radiusDeg * ppd * 2
  const reachedMax = radiusDeg >= MAX_STIMULUS_RADIUS_DEG
  const required = requiredViewport(ppd)
  const fixationDiameterPx = FIXATION_DOT_RADIUS_DEG * ppd * 2
  const fixationTop = fixationTopPx(viewport.h, ppd)

  // 赤い丸のすぐ下に出す案内（見張りの準備やよそ見の警告）。読むために目を動かさなくて
  // 済むよう、赤い丸の近くに出す
  const message: { text: string; action?: { label: string; onClick: () => void } } | null =
    !fits
      ? null
      : warning === 'glance'
      ? { text: '中心の赤い丸を見てください。この回は、あとで測り直します。' }
      : warning === 'face'
      ? {
          text: '顔がカメラに映っていません。画面から約20cmの位置で、赤い丸を見てください。',
        }
      : monitor.status === 'starting'
      ? { text: 'カメラを準備しています…' }
      : monitor.status === 'ready'
      ? {
          text: `赤い丸を見続けてください。Space キーを押すと、${
            CALIBRATION_MS / 1000
          }秒ほど目の位置を測ってから測定が始まります。`,
          action: { label: 'はじめる（Space）', onClick: monitor.startCalibration },
        }
      : monitor.status === 'unavailable' && !unavailableAcknowledged
      ? {
          text: `${monitor.unavailableReason ?? ''} Space キーを押すと、よそ見の見張りなしで測定を始めます。`,
          action: {
            label: '見張りなしで始める（Space）',
            onClick: () => setUnavailableAcknowledged(true),
          },
        }
      : null

  const monitorLabel = !monitoringRequested
    ? null
    : monitor.status === 'monitoring'
    ? `よそ見の見張り中${retryTotal > 0 ? `（測り直し${retryTotal}回）` : ''}`
    : monitor.status === 'calibrating'
    ? '目の位置を測っています（赤い丸を見続けてください）'
    : monitor.status === 'unavailable'
    ? 'よそ見の見張りなし'
    : '見張りの準備中'

  return (
    <div className="test-screen">
      <div
        className="fixation-dot"
        style={{
          width: fixationDiameterPx,
          height: fixationDiameterPx,
          top: fixationTop,
        }}
        role="img"
        aria-label="中心の赤い丸（ここを見続ける）"
      />

      {/* 見張りの映像は画面に出さないが、処理のために文書の中に置く */}
      {monitoringRequested && (
        <video ref={monitor.videoRef} className="test-camera" muted playsInline />
      )}

      {message !== null && (
        <div
          className={`test-message${warning !== null ? ' warning' : ''}`}
          style={{ top: fixationTop + fixationDiameterPx / 2 + 24 }}
          role={warning !== null ? 'alert' : 'status'}
        >
          <p>{message.text}</p>
          {message.action !== undefined && (
            <button type="button" className="primary" onClick={message.action.onClick}>
              {message.action.label}
            </button>
          )}
        </div>
      )}

      {fits ? (
        active && (
          <LandoltRing
            key={activeIndex}
            className="landolt-target"
            style={{ left: activePoint.x, top: activePoint.y }}
            diameterPx={diameterPx}
            direction={gapDirection}
            label="大きくなるランドルト環"
          />
        )
      ) : (
        <div className="test-too-small" role="alert">
          <p>画面が小さすぎるため、測定を一時停止しています。</p>
          <p>
            ウィンドウを広げるか、全画面表示にしてください
            （必要な大きさ: 横{required.w} × 縦{required.h}px、
            現在: 横{viewport.w} × 縦{viewport.h}px）。
          </p>
          {document.fullscreenElement === null &&
            document.documentElement.requestFullscreen !== undefined && (
              <button
                type="button"
                onClick={() => void document.documentElement.requestFullscreen()}
              >
                全画面表示にする
              </button>
            )}
        </div>
      )}

      <div className="test-hud">
        <span>
          {activeIndex + 1} / {TOTAL_TRIAL_COUNT} 回目
        </span>
        <span>
          {reachedMax
            ? '最大サイズです（どの矢印キーでも次へ進みます）　'
            : '切れ目の向きを矢印キー（↑ ↓ ← →）で答える　'}
          各地点{REPETITIONS_PER_LOCATION}回　Esc 中止
        </span>
        {monitorLabel !== null && <span>{monitorLabel}</span>}
        <button type="button" onClick={onCancel}>
          測定を中止
        </button>
      </div>
    </div>
  )
}
