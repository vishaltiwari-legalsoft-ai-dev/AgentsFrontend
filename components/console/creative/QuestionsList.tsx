"use client";

import type { CreativeQuestion } from "@/lib/api";
import { COPY, TEXT_ROWS } from "./creativeCopy";
import { fieldKind, type Answers } from "./creativeFlow";

/* ------------------------- What the planner asks -------------------------- */
/* One field per question, in the order sent. The planner asks only for what
   the brief, the details and the brand kit do not hold, and it has written
   nothing yet — so nothing here is a warning, nothing is marked required, and
   a field left blank is simply not sent.

   Each field is labelled by its question and described by its "why" line. The
   kind the question carries picks the field: one line, several lines, or a
   choice between cards. A question that names no kind gets a text box that
   grows with what is typed. */
export function QuestionsList({
  questions,
  answers,
  onChange,
  idPrefix,
  disabled = false,
  problem = null,
  firstRef,
}: {
  questions: CreativeQuestion[];
  answers: Answers;
  onChange: (key: string, value: string) => void;
  /** Distinct wherever a list is drawn, so labels and notes pair up. */
  idPrefix: string;
  disabled?: boolean;
  /** Said under the first field: nothing has been answered. */
  problem?: string | null;
  /** The first field's element, so that line can move focus to it. */
  firstRef?: (el: HTMLElement | null) => void;
}) {
  return (
    <div className="crea-questions">
      {questions.map((q, at) => {
        const id = `${idPrefix}-${q.key.replace(/[^\w-]/g, "_")}`;
        const value = answers[q.key] ?? "";
        const kind = fieldKind(q);
        const first = at === 0;
        const showProblem = first && !!problem;
        const describedBy = [
          q.why ? `${id}-why` : null,
          kind === "list" ? `${id}-hint` : null,
          showProblem ? `${id}-problem` : null,
        ].filter(Boolean).join(" ") || undefined;
        const placeholder = q.example ? COPY.example(q.example) : undefined;
        const ref = first && firstRef ? firstRef : undefined;
        return (
          <div key={q.key} className="crea-question">
            {kind === "choice" ? (
              <span className="crea-question__label" id={`${id}-label`}>{q.question}</span>
            ) : (
              <label className="crea-question__label" htmlFor={id}>{q.question}</label>
            )}
            {q.why ? <p className="crea-hint" id={`${id}-why`}>{q.why}</p> : null}

            {kind === "choice" ? (
              <div className="crea-choice" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={describedBy}>
                {(q.choices ?? []).map((choice, n) => (
                  <button
                    key={choice.value}
                    ref={n === 0 ? ref : undefined}
                    type="button"
                    role="radio"
                    aria-checked={value === choice.value}
                    className={"crea-choice__opt" + (value === choice.value ? " is-active" : "")}
                    disabled={disabled}
                    onClick={() => onChange(q.key, choice.value)}
                  >
                    <span className="crea-choice__t">{choice.label}</span>
                  </button>
                ))}
              </div>
            ) : kind === "line" ? (
              <input
                id={id}
                ref={ref}
                className="gdselect"
                type="text"
                value={value}
                placeholder={placeholder}
                disabled={disabled}
                aria-describedby={describedBy}
                onChange={(e) => onChange(q.key, e.target.value)}
              />
            ) : (
              <textarea
                id={id}
                ref={ref}
                className="gdselect crea-textarea"
                // A list starts with room for a few lines; a free answer
                // starts small. Both grow a row for every line typed.
                rows={Math.max(kind === "list" ? TEXT_ROWS.list : TEXT_ROWS.answer, value.split("\n").length)}
                value={value}
                placeholder={placeholder}
                disabled={disabled}
                aria-describedby={describedBy}
                onChange={(e) => onChange(q.key, e.target.value)}
              />
            )}

            {kind === "list" ? <p className="crea-hint" id={`${id}-hint`}>{COPY.questions.listHint}</p> : null}
            {showProblem ? (
              <p className="crea-question__problem" id={`${id}-problem`} role="alert">{problem}</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
