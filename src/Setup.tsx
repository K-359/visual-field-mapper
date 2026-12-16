import { useState } from 'react'
import type { Eye } from './types'
import { EYE_LABEL } from './types'
import LandoltRing from './LandoltRing'
import {
  MEASUREMENT_LOCATIONS,
  REPETITIONS_PER_LOCATION,
  TOTAL_TRIAL_COUNT,
} from './measurementPlan'
import type { Calibration } from './calibrationStore'
import { isCalibrationCurrent } from './calibrationStore'
import { formatSavedAt } from './historyStore'

interface Props {
  calibration: Calibration | null
  /** monitorGaze: Web カメラでよそ見を見張るか */
  onStart: (eye: Eye, monitorGaze: boolean) => void
  onDemo: (eye: Eye) => void
  onCalibrate: () => void
  onHistory: () => void
  /** 目の動きの確認（試作）を開く */
  onGazeCheck: () => void
}

export default function Setup({
  calibration,
  onStart,
  onDemo,
  onCalibrate,
  onHistory,
  onGazeCheck,
}: Props) {
  const [eye, setEye] = useState<Eye>('both')
  const [monitorGaze, setMonitorGaze] = useState(true)
  const calibrated = calibration !== null && isCalibrationCurrent(calibration)

  return (
    <div className="setup">
      <h1>視野マッパー</h1>
      <p className="lead">
        画面から約20cmの距離で中心の赤い丸を見続けてください。
        決められた{MEASUREMENT_LOCATIONS.length}箇所に、だんだん大きくなる黒い輪
        （ランドルト環）が出ます。輪の切れ目の向きが分かったら、その向きの矢印キー
        （↑ ↓ ← →）を押します（各{REPETITIONS_PER_LOCATION}回、全{TOTAL_TRIAL_COUNT}回）。
        違う向きを押したときは、輪は大きくなり続け、切れ目の向きが変わります。
        正しい向きを押すと次の場所へ進みます。
      </p>

      <figure className="landolt-example">
        <LandoltRing diameterPx={72} direction="right" label="切れ目が右のランドルト環" />
        <figcaption>切れ目が右なら → キー</figcaption>
      </figure>

      <div className="eye-select">
        {(['both', 'right', 'left'] as Eye[]).map((e) => (
          <label key={e}>
            <input
              type="radio"
              name="eye"
              checked={eye === e}
              onChange={() => setEye(e)}
            />
            {EYE_LABEL[e]}
          </label>
        ))}
      </div>

      <label className="gaze-option">
        <input
          type="checkbox"
          checked={monitorGaze}
          onChange={(e) => setMonitorGaze(e.target.checked)}
        />
        <span>
          カメラでよそ見を見張る（試作）
          <small>
            測定中に赤い丸から目が動いたら、その回は無効にして、あとで測り直します。
            映像はこの端末の中だけで使い、外へは送りません。
          </small>
        </span>
      </label>

      <div className={`calibration-status${calibrated ? '' : ' needed'}`}>
        <p>
          {calibrated
            ? `画面の大きさ: 合わせ済み（${formatSavedAt(calibration.calibratedAt)}）`
            : calibration !== null
            ? '画面またはブラウザの表示倍率が変わったため、画面の大きさを合わせ直す必要があります。'
            : '画面の大きさがまだ合わせられていません。測定をはじめると、最初にカードで合わせます。'}
        </p>
        <button onClick={onCalibrate}>
          {calibrated ? '画面の大きさを合わせ直す' : '画面の大きさを合わせる'}
        </button>
      </div>

      <div className="button-row">
        <button className="primary" onClick={() => onStart(eye, monitorGaze)}>
          測定をはじめる
        </button>
        <button onClick={() => onDemo(eye)}>結果のサンプル</button>
        <button onClick={onHistory}>測定履歴</button>
        <button onClick={onGazeCheck}>目の動きの確認（試作）</button>
      </div>

      <p className="note">
        ※ 医療機器ではありません。結果は目安です。正確な評価は眼科で受けてください。
      </p>
    </div>
  )
}
