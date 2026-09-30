import { ChoiceEditor } from "./ChoiceEditor";
import type { EditorProps } from "./EditorProps";
import { FillBlankEditor } from "./FillBlankEditor";
import { ManualEditor } from "./ManualEditor";
import { MatchingEditor } from "./MatchingEditor";
import { NumericEditor } from "./NumericEditor";
import { OrderingEditor } from "./OrderingEditor";
import { TrueFalseEditor } from "./TrueFalseEditor";

/** Correct-answer editor for the draft's question type (all ten types of ТЗ §11). */
export function AnswerEditor(props: EditorProps) {
  switch (props.draft.type) {
    case "SINGLE_CHOICE":
    case "MULTIPLE_CHOICE":
      return <ChoiceEditor {...props} />;
    case "ORDERING":
      return <OrderingEditor {...props} />;
    case "MATCHING":
      return <MatchingEditor {...props} />;
    case "TRUE_FALSE":
      return <TrueFalseEditor {...props} />;
    case "NUMERIC":
      return <NumericEditor {...props} />;
    case "FILL_IN_THE_BLANK":
      return <FillBlankEditor {...props} />;
    default:
      return <ManualEditor {...props} />;
  }
}
