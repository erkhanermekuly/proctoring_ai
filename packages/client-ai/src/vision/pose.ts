/**
 * Углы головы из facialTransformationMatrix MediaPipe FaceLandmarker (4×4, column-major).
 * Конвенция (Tait–Bryan ZYX): pitch — вокруг X (кивок), yaw — вокруг Y (поворот влево/вправо),
 * roll — вокруг Z (наклон). Детектор HEAD_AWAY использует отклонение от индивидуальной калибровки,
 * поэтому знак yaw важен только для активных liveness-челленджей (см. опцию `mirrored`).
 */
export interface HeadPose {
  yaw: number;
  pitch: number;
  roll: number;
}

const RAD2DEG = 180 / Math.PI;

export function poseFromMatrix(data: ArrayLike<number>, columnMajor = true): HeadPose | null {
  if (data.length < 16) return null;
  const r = (row: number, col: number): number => (columnMajor ? data[col * 4 + row] : data[row * 4 + col]);
  const r00 = r(0, 0);
  const r10 = r(1, 0);
  const r20 = r(2, 0);
  const r21 = r(2, 1);
  const r22 = r(2, 2);
  const pitch = Math.atan2(r21, r22) * RAD2DEG;
  const yaw = Math.atan2(-r20, Math.hypot(r21, r22)) * RAD2DEG;
  const roll = Math.atan2(r10, r00) * RAD2DEG;
  if (![yaw, pitch, roll].every(Number.isFinite)) return null;
  return { yaw, pitch, roll };
}

/** Построение матрицы (column-major 4×4) из углов — для тестов и калибровки. */
export function matrixFromPose(pose: HeadPose): Float32Array {
  const y = (pose.yaw / RAD2DEG);
  const p = (pose.pitch / RAD2DEG);
  const z = (pose.roll / RAD2DEG);
  const cy = Math.cos(y), sy = Math.sin(y);
  const cp = Math.cos(p), sp = Math.sin(p);
  const cz = Math.cos(z), sz = Math.sin(z);
  // R = Rz(roll) · Ry(yaw) · Rx(pitch)
  const rows = [
    [cz * cy, cz * sy * sp - sz * cp, cz * sy * cp + sz * sp],
    [sz * cy, sz * sy * sp + cz * cp, sz * sy * cp - cz * sp],
    [-sy, cy * sp, cy * cp],
  ];
  const m = new Float32Array(16);
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) m[col * 4 + row] = rows[row][col];
  m[15] = 1;
  return m;
}

/** Оценка позы по 2D-ландмаркам, если матрица недоступна (грубый fallback: асимметрия носа/щёк). */
export function poseFromLandmarks(landmarks: ArrayLike<{ x: number; y: number }>): HeadPose | null {
  if (landmarks.length < 468) return null;
  const nose = landmarks[1];
  const left = landmarks[234];
  const right = landmarks[454];
  const top = landmarks[10];
  const chin = landmarks[152];
  const width = right.x - left.x;
  const height = chin.y - top.y;
  if (width <= 0 || height <= 0) return null;
  const yawRatio = ((nose.x - left.x) / width - 0.5) * 2; // -1..1
  const pitchRatio = ((nose.y - top.y) / height - 0.5) * 2;
  const roll = Math.atan2(right.y - left.y, right.x - left.x) * RAD2DEG;
  return { yaw: yawRatio * 60, pitch: pitchRatio * 45, roll };
}
