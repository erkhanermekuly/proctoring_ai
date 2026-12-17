import { ReviewQueue } from "../components/review/ReviewQueue";
import { SessionReview } from "../components/review/SessionReview";
import { useNavigation } from "../lib/navigation";
import "../styles/proctoring.css";
import "../styles/review.css";

/**
 * «Разбор сессий»: без параметров — очередь попыток с событиями для решения, с
 * `params.sessionId` (из очереди, монитора или отчётов) — экран разбора одной попытки.
 */
export function ReviewPage() {
  const { params } = useNavigation();
  return params.sessionId ? <SessionReview key={params.sessionId} sessionId={params.sessionId} /> : <ReviewQueue />;
}
