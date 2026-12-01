"use client";

import type { CreativePlanPage } from "@/lib/api";
import { COPY, TEXT_ROWS } from "./creativeCopy";
import { overBy, overLine, slotId, slotTag, slotValue, type SlotEdits } from "./creativeFlow";

/* --------------------------- One page's words ---------------------------- */
/* A labelled field per text slot, driven by the plan: the page says which
   slots it has, how long each should be, and whose words are in it. Drawn for
   every page on the plan review and for the one open page on the result — the
   carousel's own editor is a different, fixed shape and is left alone.

   Two notes can sit under a field, both in the warning colour and both text:
   the running "over the suggested length" count, which blocks nothing, and
   the server's refusal — too long to fit, or a detail it cannot use as
   written — which does until the text is changed. */
export function PageCopyEditor({
  page,
  edits,
  touched,
  onChange,
  idPrefix,
  disabled = false,
  marks,
  fieldRef,
}: {
  page: CreativePlanPage;
  edits: SlotEdits;
  /** Slot ids the person has edited: those words are theirs from then on. */
  touched: ReadonlySet<string>;
  onChange: (slotKey: string, value: string) => void;
  /** Distinct wherever a page is drawn, so labels and notes pair up. */
  idPrefix: string;
  disabled?: boolean;
  /** The slots the server refused, by key, and what to say under each. */
  marks?: ReadonlyMap<string, string>;
  /** Hands each field's element back, so a refused slot can take focus. */
  fieldRef?: (slotKey: string, el: HTMLInputElement | HTMLTextAreaElement | null) => void;
}) {
  if (page.slots.length === 0) {
    return <p className="crea-hint">{COPY.plan.noWords}</p>;
  }
  return (
    <div className="crea-slots">
      {page.slots.map((slot) => {
        const id = `${idPrefix}-${page.index}-${slot.key.replace(/[^\w-]/g, "_")}`;
        const value = slotValue(edits, page.index, slot);
        const tag = slotTag(slot, value, touched.has(slotId(page.index, slot.key)));
        const over = overBy(slot, value);
        const refused = marks?.get(slot.key);
        const describedBy = [
          tag ? `${id}-tag` : null,
          over > 0 ? `${id}-over` : null,
          refused ? `${id}-mark` : null,
        ].filter(Boolean).join(" ") || undefined;
        const common = {
          id,
          value,
          disabled,
          "aria-invalid": !!refused || undefined,
          "aria-describedby": describedBy,
        };
        return (
          <div key={slot.key} className="gdfield crea-slot">
            <div className="crea-slot__head">
              <label className="gdfield__label" htmlFor={id}>{slot.label}</label>
              {tag ? <span className="crea-slot__tag" id={`${id}-tag`}>{tag}</span> : null}
            </div>
            {slot.multiline ? (
              <textarea
                {...common}
                ref={(el) => fieldRef?.(slot.key, el)}
                className="gdselect crea-textarea"
                rows={TEXT_ROWS.slot}
                onChange={(e) => onChange(slot.key, e.target.value)}
              />
            ) : (
              <input
                {...common}
                ref={(el) => fieldRef?.(slot.key, el)}
                className="gdselect"
                type="text"
                onChange={(e) => onChange(slot.key, e.target.value)}
              />
            )}
            {over > 0 ? <span className="crea-slot__note" id={`${id}-over`}>{overLine(over)}</span> : null}
            {refused ? <span className="crea-slot__note" id={`${id}-mark`}>{refused}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
