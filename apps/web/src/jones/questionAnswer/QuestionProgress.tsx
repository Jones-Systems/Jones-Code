import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";

export function QuestionProgress({
  index,
  answered,
  covered,
  questionIds,
  disabled,
  onSelect,
}: {
  index: number;
  answered: ReadonlyArray<boolean>;
  /** Questions an active recording answers. */
  covered?: ReadonlySet<string> | undefined;
  questionIds: ReadonlyArray<string>;
  disabled: boolean;
  onSelect?: ((index: number) => void) | undefined;
}) {
  const gt = useGT();
  if (answered.length < 2) return null;
  const total = answered.length;
  const mark = (i: number) => {
    if (covered?.has(questionIds[i]!)) {
      return (
        <AudioLinesIcon
          aria-hidden
          data-question-covered
          className={`size-3.5 text-destructive ${i === index ? "rounded-xs ring-2 ring-primary/40" : ""}`}
        />
      );
    }
    const color =
      i === index ? "bg-primary" : answered[i] ? "bg-foreground/60" : "bg-muted-foreground/25";
    return (
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${color} ${onSelect && i === index ? "ring-2 ring-primary/20" : ""}`}
      />
    );
  };
  const label = (i: number) => {
    const number = i + 1;
    if (covered?.has(questionIds[i]!)) {
      return answered[i]
        ? gt`Question ${{ number }} of ${{ total }}, answered, in the current recording`
        : gt`Question ${{ number }} of ${{ total }}, in the current recording`;
    }
    return answered[i]
      ? gt`Question ${{ number }} of ${{ total }}, answered`
      : gt`Question ${{ number }} of ${{ total }}, unanswered`;
  };
  return (
    <div className="flex shrink-0 items-center gap-0.5" aria-label={gt`Question progress`}>
      {answered.map((_, i) =>
        onSelect ? (
          <button
            key={questionIds[i]}
            type="button"
            disabled={disabled}
            aria-label={label(i)}
            aria-current={i === index ? "step" : undefined}
            className="flex size-6 items-center justify-center rounded focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
            onClick={() => onSelect(i)}
          >
            {mark(i)}
          </button>
        ) : (
          <span key={questionIds[i]} aria-hidden className="mx-1 flex">
            {mark(i)}
          </span>
        ),
      )}
      <span className="ms-1 text-xs tabular-nums text-muted-foreground">
        {index + 1}/{answered.length}
      </span>
    </div>
  );
}
