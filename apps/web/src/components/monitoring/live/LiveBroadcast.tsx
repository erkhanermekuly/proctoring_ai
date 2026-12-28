import { LiveStage } from "./LiveStage";
import { useLiveStream } from "./useLiveStream";

/**
 * Прямой эфир одной идущей попытки (страница «Разбор сессий»): монитор и камера студента в полном
 * качестве, подключение сразу при открытии и автоматическое переподключение. Видео идёт напрямую
 * от студента и не записывается.
 */
export function LiveBroadcast({ sessionId, studentName }: { sessionId: string; studentName: string }) {
  const stream = useLiveStream(sessionId, true, "full");
  return <LiveStage stream={stream} name={studentName} />;
}
