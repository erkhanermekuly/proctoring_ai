/** ICE-серверы для WebRTC берутся с сервера (WEBRTC_ICE_SERVERS): TURN кампуса задаёт оператор стенда. */
import { api } from '@/shared/api/client';

let cached: Promise<RTCIceServer[]> | null = null;

export function iceServers(): Promise<RTCIceServer[]> {
  cached ??= api
    .get<{ ice_servers?: RTCIceServer[] }>('/webrtc/config')
    .then((r) => r.ice_servers ?? [])
    .catch(() => {
      cached = null; // временная ошибка — в следующий раз спросим снова
      return [];
    });
  return cached;
}
