import type { DeliveryLimits, DeliveryQuestion } from "../../../lib/types/delivery";

export interface QuestionInputProps {
  question: DeliveryQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
  /** id of the element holding the question prompt (used for aria-labelledby). */
  labelId: string;
  number: number;
  disabled?: boolean;
  /** Session of the attempt (IMAGE_FILE uploads the file into it). */
  sessionId: string;
  /** Size limits of the attempt reported by the server (with defaults), see `attemptLimits()`. */
  limits: DeliveryLimits;
}
