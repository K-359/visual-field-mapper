/**
 * Web カメラの映像から、目が中心からどれだけ動いたかを見るための処理（試作）。
 *
 * MediaPipe Face Landmarker で顔の点（虹彩を含む 478 点）を取り、
 * 目頭・目尻に対する虹彩の位置を「目の位置」とする。画面のどこを見ているか
 * （視線の位置）は求めず、中心を見ているときの位置から動いたかだけを見る。
 * 映像はブラウザの中で処理し、外へは送らない。
 */
import { FaceLandmarker } from '@mediapipe/tasks-vision'
import type { FaceLandmarkerResult, WasmFileset } from '@mediapipe/tasks-vision'
// WASM は手元から配信する（測定中にインターネットへ取りに行かないように）
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url'
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url'

/**
 * 顔の点を求めるモデル。Google が公開している公式のモデルを読み込む
 * （約 3.6MB。読み込むのはモデルだけで、カメラの映像は送らない）
 */
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'

/** 画面の向きで表した 2 次元の値（右・上が正） */
export interface Vec2 {
  x: number
  y: number
}

/** 1 コマぶんの目の位置 */
export interface EyeSample {
  /** 取った時刻（performance.now()、ミリ秒） */
  t: number
  /**
   * 虹彩の位置。目頭と目尻の中点から虹彩の中心までのずれを、目の横幅で
   * 割った値（両眼の平均）。画面の右・上を見ると正になる
   */
  iris: Vec2
  /** MediaPipe の目の向きの値（eyeLookIn/Out/Up/Down、0〜1）から求めた向き */
  blend: Vec2
  /** 頭の向き（度）。左右（yaw）と上下（pitch） */
  head: { yawDeg: number; pitchDeg: number }
  /** 映像の中の目の横幅（px、両眼の平均）。小さいほど精度が落ちる */
  eyeWidthPx: number
  /**
   * まばたきの度合い（MediaPipe の eyeBlinkLeft/Right の大きいほう、0〜1）。
   * 閉じかけのまぶたが虹彩にかかると目の位置の値が大きくずれるため、
   * 判定ではこの値が高いコマの前後を使わない（gazeCheckAnalysis.ts の isBlinking）
   */
  blink: number
}

/** 点の番号（MediaPipe の顔の点 478 点のうち、目に関わるもの） */
const EYE_CORNERS = [
  [33, 133], // 本人の右眼の目尻・目頭
  [362, 263], // 本人の左眼の目頭・目尻
] as const
const IRIS_CENTERS = [468, 473] as const


/**
 * カメラに求める映像の大きさ。目が小さく映ると虹彩の動きが数 px しかなく
 * 精度が落ちる（1280×720 を求めたとき、目の横幅は約 50px だった）ため、大きめにする
 */
export const VIDEO_IDEAL = { width: 1920, height: 1080 }

/** 前面のカメラを開く */
export function openCamera(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: 'user',
      width: { ideal: VIDEO_IDEAL.width },
      height: { ideal: VIDEO_IDEAL.height },
    },
    audio: false,
  })
}

/** カメラを開けなかったときに出す説明 */
export function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError') {
    return 'カメラの使用が許可されませんでした。アドレスバーの左のボタンからカメラを許可して、読み込み直してください。'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'カメラが見つかりませんでした。'
  }
  if (name === 'NotReadableError') {
    return 'カメラをほかのアプリが使っているため、使えませんでした。'
  }
  return 'カメラを使えませんでした。'
}

export async function createFaceLandmarker(): Promise<FaceLandmarker> {
  const fileset: WasmFileset = { wasmLoaderPath, wasmBinaryPath }
  const options = (delegate: 'GPU' | 'CPU') => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO' as const,
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  })
  try {
    return await FaceLandmarker.createFromOptions(fileset, options('GPU'))
  } catch {
    // GPU が使えない環境では CPU で動かす
    return await FaceLandmarker.createFromOptions(fileset, options('CPU'))
  }
}

/** 画像上の点（px） */
interface Point {
  x: number
  y: number
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

/**
 * 検出結果から目の位置を取り出す。顔が見つからないときは null。
 * まばたき中のコマも、まばたきの値を残すため返す（使うかどうかは呼び出し側で決める）
 * @param width 映像の横幅（px）。点は 0〜1 で返るため、縦横の比をそろえるのに使う
 */
export function extractEyeSample(
  result: FaceLandmarkerResult,
  width: number,
  height: number,
  t: number,
): EyeSample | null {
  const landmarks = result.faceLandmarks[0]
  if (landmarks === undefined) return null
  const point = (index: number): Point => ({
    x: landmarks[index].x * width,
    y: landmarks[index].y * height,
  })

  const scores = new Map(
    (result.faceBlendshapes[0]?.categories ?? []).map((c) => [c.categoryName, c.score]),
  )
  const score = (name: string) => scores.get(name) ?? 0

  // 虹彩の点は、目頭・目尻の中点に近いほうの目に対応させる
  // （点の番号と左右の対応をまちがえても結果が崩れないように）
  const eyes = EYE_CORNERS.map(([a, b]) => {
    const cornerA = point(a)
    const cornerB = point(b)
    return {
      mid: { x: (cornerA.x + cornerB.x) / 2, y: (cornerA.y + cornerB.y) / 2 },
      width: distance(cornerA, cornerB),
    }
  })
  const irises = IRIS_CENTERS.map(point)
  const offsets = eyes.map((eye) => {
    const iris = irises.reduce((best, p) =>
      distance(p, eye.mid) < distance(best, eye.mid) ? p : best,
    )
    return {
      x: (iris.x - eye.mid.x) / eye.width,
      y: (iris.y - eye.mid.y) / eye.width,
    }
  })

  // カメラは本人と向かい合うため、本人が画面の右を見ると虹彩は映像の左へ動く。
  // 映像の座標は下が正なので、上下も反転して画面の向き（右・上が正）にそろえる
  const iris = {
    x: -(offsets[0].x + offsets[1].x) / 2,
    y: -(offsets[0].y + offsets[1].y) / 2,
  }

  // 目の向きの値。Right/Left は本人から見た左右。本人の右眼が外（Out）を
  // 見ると画面の右、本人の左眼が内（In）を見ると画面の右になる
  const blend = {
    x:
      (score('eyeLookOutRight') -
        score('eyeLookInRight') +
        score('eyeLookInLeft') -
        score('eyeLookOutLeft')) /
      2,
    y:
      (score('eyeLookUpRight') +
        score('eyeLookUpLeft') -
        score('eyeLookDownRight') -
        score('eyeLookDownLeft')) /
      2,
  }

  // 顔の向きの行列（4x4、列優先）から、左右と上下の回転を求める
  const m = result.facialTransformationMatrixes?.[0]?.data
  const head =
    m === undefined
      ? { yawDeg: 0, pitchDeg: 0 }
      : {
          yawDeg: (Math.asin(Math.max(-1, Math.min(1, -m[2]))) * 180) / Math.PI,
          pitchDeg: (Math.atan2(m[6], m[10]) * 180) / Math.PI,
        }

  return {
    t,
    iris,
    blend,
    head,
    eyeWidthPx: (eyes[0].width + eyes[1].width) / 2,
    blink: Math.max(score('eyeBlinkLeft'), score('eyeBlinkRight')),
  }
}

/** 目頭・目尻・虹彩の点（確認用に映像の上へ描く）。0〜1 の座標 */
export function eyeLandmarkPoints(result: FaceLandmarkerResult): Point[] {
  const landmarks = result.faceLandmarks[0]
  if (landmarks === undefined) return []
  return [...EYE_CORNERS.flat(), ...IRIS_CENTERS, 469, 470, 471, 472, 474, 475, 476, 477].map(
    (index) => ({ x: landmarks[index].x, y: landmarks[index].y }),
  )
}
