/**
 * 測定中に、Web カメラで目の動き（よそ見）を見張る。
 *
 * 流れ: カメラと顔の点の検出を準備（starting）→ 準備完了（ready）→
 * 中心を見てもらってその人のばらつきを測る（calibrating）→ 見張る（monitoring）。
 * 使えないとき（カメラが許可されない等）は unavailable になり、測定は見張りなしで続ける。
 *
 * 判定は gazeDetector.ts（中心を見ているコマだけで基準を作り、素早い動きと続くずれの
 * 2 つで判定する）。まばたきの前のコマも除くため、判定は少し（0.2 秒ほど）遅れる。
 * 答えを確定する前に、押した時刻まで判定が済んだかを getEvaluatedUntil で確かめる。
 * 映像はブラウザの中で処理し、外へは送らない。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { Recorded } from './gazeCheckAnalysis'
import { estimateNoise } from './gazeCheckAnalysis'
import { CALIBRATION_MS, GazeDetector, MIN_NOISE } from './gazeDetector'

export type MonitorStatus =
  | 'off'
  | 'starting'
  | 'ready'
  | 'calibrating'
  | 'monitoring'
  | 'unavailable'

export { CALIBRATION_MS } from './gazeDetector'
/** 目の位置を測る時間が足りなければ、ここまで延ばす（ミリ秒） */
const CALIBRATION_MAX_MS = 20000
/** ばらつきを求めるのに要る、判定に使えたコマの数（まばたきの前後などを除いたもの） */
const MIN_CALIBRATION_FRAMES = 120
/** 顔がこの時間より長く見つからなければ、見張れないとして知らせる（ミリ秒） */
const FACE_LOST_MS = 1500
/** よそ見の警告のあと、目が中心に戻った前提で基準を作り直す時間（ミリ秒） */
const REANCHOR_MS = 1000

interface Options {
  enabled: boolean
  /** よそ見を見つけたとき */
  onGlance: () => void
  /** 顔が見つからなくなったとき */
  onFaceLost: () => void
}

export interface GazeMonitor {
  status: MonitorStatus
  /** unavailable になった理由 */
  unavailableReason: string | null
  /** 顔が見えているか（見張っている間だけ意味がある） */
  faceVisible: boolean
  /** 映像を流す video 要素。画面には見えなくてよいが、文書の中に置く必要がある */
  videoRef: React.RefObject<HTMLVideoElement | null>
  /** ばらつきを測り始める（ready のときだけ） */
  startCalibration: () => void
  /** 基準を作り直す（よそ見の警告のあと、目が中心に戻った前提で） */
  resetDetection: () => void
  /** 判定を終えたコマの時刻（performance.now()）。見張っていないときは null */
  getEvaluatedUntil: () => number | null
}

const toRecorded = (sample: Recorded['sample']): Recorded => ({
  stepIndex: 0,
  phase: 'hold',
  elapsedMs: 0,
  sample,
})

export function useGazeMonitor({ enabled, onGlance, onFaceLost }: Options): GazeMonitor {
  const [status, setStatus] = useState<MonitorStatus>(enabled ? 'starting' : 'off')
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null)
  const [faceVisible, setFaceVisible] = useState(true)
  const videoRef = useRef<HTMLVideoElement>(null)
  // コマごとの処理は描画と関係なく動くため、今の状態は ref でも持つ
  const statusRef = useRef<MonitorStatus>(status)
  const detectorRef = useRef<GazeDetector | null>(null)
  const calibrationRef = useRef<{ start: number; frames: Recorded[] } | null>(null)
  const callbacksRef = useRef({ onGlance, onFaceLost })

  useEffect(() => {
    callbacksRef.current = { onGlance, onFaceLost }
  }, [onGlance, onFaceLost])

  const updateStatus = useCallback((next: MonitorStatus) => {
    statusRef.current = next
    setStatus(next)
  }, [])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let stream: MediaStream | null = null
    let landmarker: FaceLandmarker | null = null
    let frame = 0

    const stopCamera = () => {
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach((track) => track.stop())
      stream = null
      landmarker?.close()
      landmarker = null
    }
    const fail = (reason: string) => {
      if (cancelled) return
      stopCamera()
      setUnavailableReason(reason)
      updateStatus('unavailable')
    }

    const start = async () => {
      // MediaPipe は大きいため、見張りを使うときだけ読み込む
      let tracker: typeof import('./gazeTracker')
      try {
        tracker = await import('./gazeTracker')
      } catch {
        fail('目の動きを見張る仕組みを読み込めませんでした。')
        return
      }
      try {
        stream = await tracker.openCamera()
      } catch (error) {
        fail(tracker.cameraErrorMessage(error))
        return
      }
      const video = videoRef.current
      if (cancelled || video === null) {
        stopCamera()
        return
      }
      video.srcObject = stream
      await video.play().catch(() => undefined)
      try {
        landmarker = await tracker.createFaceLandmarker()
      } catch {
        fail(
          '顔を見つける仕組みを読み込めませんでした。インターネットにつながっているか確かめてください。',
        )
        return
      }
      if (cancelled) {
        stopCamera()
        return
      }
      updateStatus('ready')

      let lastVideoTime = -1
      let lastFaceTime = performance.now()
      let faceLostReported = false

      const handleFrame = () => {
        if (cancelled || landmarker === null) return
        frame = requestAnimationFrame(handleFrame)
        if (video.readyState < 2 || video.currentTime === lastVideoTime) return
        lastVideoTime = video.currentTime
        const t = performance.now()
        const result = landmarker.detectForVideo(video, t)
        const sample = tracker.extractEyeSample(result, video.videoWidth, video.videoHeight, t)
        const current = statusRef.current

        // 目の位置を測っている間は、顔が映っていなくても時間切れを確かめる
        // （顔の映ったコマだけで確かめると、映らないままでは終わらない）
        const calibration = calibrationRef.current
        if (
          current === 'calibrating' &&
          calibration !== null &&
          t - calibration.start >= CALIBRATION_MAX_MS
        ) {
          fail(
            '目の位置を十分に取れなかったため、よそ見の見張りを使えませんでした（顔が映っていない、まばたきが多い等）。',
          )
          return
        }

        if (sample === null) {
          if (current === 'monitoring' && !faceLostReported && t - lastFaceTime > FACE_LOST_MS) {
            faceLostReported = true
            setFaceVisible(false)
            callbacksRef.current.onFaceLost()
          }
          return
        }
        lastFaceTime = t
        if (faceLostReported) {
          faceLostReported = false
          setFaceVisible(true)
        }

        if (current === 'calibrating') {
          if (calibration === null) return
          calibration.frames.push(toRecorded(sample))
          if (t - calibration.start < CALIBRATION_MS) return
          // 足りなければ CALIBRATION_MAX_MS まで延ばす（時間切れは上で確かめる）
          const noise = estimateNoise(calibration.frames)
          if (noise.count < MIN_CALIBRATION_FRAMES) return
          // 目の位置を測った間のコマを、そのまま最初の基準にする
          const detector = new GazeDetector({
            x: Math.max(MIN_NOISE, noise.x),
            y: Math.max(MIN_NOISE, noise.y),
          })
          detector.reanchor(calibration.start, t - calibration.start)
          for (const record of calibration.frames) detector.push(record.sample)
          detector.update(t)
          detectorRef.current = detector
          calibrationRef.current = null
          updateStatus('monitoring')
          return
        }

        const detector = detectorRef.current
        if (current !== 'monitoring' || detector === null) return
        detector.push(sample)
        // 見つけたら知らせる（1 コマにつき 1 回。知らせた後の扱いは呼び出し側が決める）
        if (detector.update(t) !== null) callbacksRef.current.onGlance()
      }
      handleFrame()
    }
    void start()

    return () => {
      cancelled = true
      stopCamera()
    }
  }, [enabled, updateStatus])

  const startCalibration = useCallback(() => {
    if (statusRef.current !== 'ready') return
    calibrationRef.current = { start: performance.now(), frames: [] }
    updateStatus('calibrating')
  }, [updateStatus])

  const resetDetection = useCallback(() => {
    detectorRef.current?.reanchor(performance.now(), REANCHOR_MS)
  }, [])

  const getEvaluatedUntil = useCallback(
    () => (statusRef.current === 'monitoring' ? (detectorRef.current?.evaluatedUntil ?? null) : null),
    [],
  )

  return {
    status,
    unavailableReason,
    faceVisible,
    videoRef,
    startCalibration,
    resetDetection,
    getEvaluatedUntil,
  }
}
