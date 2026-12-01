"use client";

import { useState } from "react";
import type { CreativeNeed } from "@/lib/api";
import { Button } from "@/lib/kit-ui";
import { COPY, TEXT_ROWS } from "./creativeCopy";
import { needFields, needReady } from "./creativeFlow";

/* --------------------------- "You can also add" --------------------------- */
/* Optional extras a piece like this can carry that were not supplied — a
   testimonial, a phone number, a call to action. Each is a row with its inputs
   and "Add". Nothing here blocks making: a blank left blank is left out, and
   nothing is made up to fill it. (What the piece cannot do without is not
   here: the planner asks for that before it writes anything.)

   What was typed into a row stays in the row until the save says it landed:
   a refusal (too long to fit, or a failed save) keeps the row and its text.
   An extra this screen has no input for is shown as a line, not given a field
   that would go nowhere. */
export function NeedsList({
  needs,
  added,
  busyKey,
  problems,
  onAdd,
  onClearProblem,
}: {
  needs: CreativeNeed[];
  /** "Added to page 3." — one line per extra that has landed. */
  added: string[];
  /** The extra being saved now. Every "Add" waits for it. */
  busyKey: string | null;
  /** What to say under an extra whose save was refused. */
  problems: Record<string, string>;
  onAdd: (need: CreativeNeed, values: Record<string, string>) => void;
  onClearProblem: (key: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});

  const setValue = (key: string, name: string, value: string) => {
    setDrafts((d) => ({ ...d, [key]: { ...(d[key] ?? {}), [name]: value } }));
    if (problems[key]) onClearProblem(key);
  };

  if (needs.length === 0 && added.length === 0) return null;

  return (
    // The warning tint is for blanks still open. With none left, the card
    // only reports what was added.
    <div className={needs.length > 0 ? "crea-card crea-needs" : "crea-card"}>
      {needs.length > 0 ? (
        <>
          <h3 className="crea-card__h">{COPY.plan.extrasTitle(needs.length)}</h3>
          <p className="crea-note">{COPY.plan.extrasIntro}</p>
        </>
      ) : null}
      <div role="status">
        {added.map((line, i) => (
          <p key={`${line}-${i}`} className="crea-needs__added">{line}</p>
        ))}
      </div>
      {needs.length > 0 ? (
        <ul className="crea-needs__list">
          {needs.map((need) => {
            const fields = needFields(need);
            if (!fields) {
              return (
                <li key={need.key} className="crea-need">
                  <span className="crea-need__label">{need.label}</span>
                </li>
              );
            }
            const values = drafts[need.key] ?? {};
            const problem = problems[need.key];
            const baseId = `crea-need-${need.key.replace(/[^\w-]/g, "_")}`;
            const single = fields.length === 1;
            return (
              <li key={need.key} className="crea-need">
                {single ? null : <span className="crea-need__label">{need.label}</span>}
                <div className="crea-need__fields">
                  {fields.map((f) => {
                    const id = `${baseId}-${f.name}`;
                    const common = {
                      id,
                      value: values[f.name] ?? "",
                      disabled: busyKey !== null,
                      "aria-invalid": problem ? true : undefined,
                      "aria-describedby": problem ? `${baseId}-problem` : undefined,
                    };
                    return (
                      <div key={f.name} className="gdfield">
                        <label className={single ? "crea-need__label" : "gdfield__label"} htmlFor={id}>{f.label}</label>
                        {f.multiline ? (
                          <textarea
                            {...common}
                            className="gdselect crea-textarea"
                            rows={TEXT_ROWS.slot}
                            onChange={(e) => setValue(need.key, f.name, e.target.value)}
                          />
                        ) : (
                          <input
                            {...common}
                            className="gdselect"
                            type="text"
                            onChange={(e) => setValue(need.key, f.name, e.target.value)}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                {problem ? (
                  <p className="crea-slot__note" id={`${baseId}-problem`} role="alert">{problem}</p>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busyKey !== null || !needReady(need.key, values)}
                  onClick={() => onAdd(need, values)}
                >
                  {busyKey === need.key ? COPY.plan.adding : COPY.plan.add}
                  <span className="crea-sr">, {need.label}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
