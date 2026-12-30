// テストで使う、測定の決まりごと。数はアプリと同じものを使う
import { DEFAULT_PX_PER_MM } from '../src/calibrationStore'
import { MEASUREMENT_LOCATIONS, TOTAL_TRIAL_COUNT } from '../src/measurementPlan'
import { VIEWING_DISTANCE_CM } from '../src/types'

export const TOTAL_TRIALS = TOTAL_TRIAL_COUNT
export const DEFAULT_PX_PER_MM_FOR_TEST = DEFAULT_PX_PER_MM

/** 履歴に入れておく、見張りなしで両眼を測った記録（どの地点も半径 1°で分かった） */
export function sampleRecord(id = 'sample-1') {
  return {
    id,
    savedAt: '2026-12-01T10:00:00.000Z',
    settings: {
      distanceCm: VIEWING_DISTANCE_CM,
      pxPerMm: DEFAULT_PX_PER_MM,
      eye: 'both',
      stimulus: 'landolt',
      gazeMonitoring: 'off',
    },
    results: MEASUREMENT_LOCATIONS.map((location) => ({
      xDeg: Math.round(Math.cos(location.angleRad) * location.eccentricityDeg * 100) / 100,
      yDeg: Math.round(Math.sin(location.angleRad) * location.eccentricityDeg * 100) / 100,
      radiusDeg: 1,
      sampleCount: 1,
      maxRadiusDeg: 5,
      wrongCount: 0,
    })),
  }
}
