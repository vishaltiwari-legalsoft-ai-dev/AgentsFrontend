"use client";

import { useState } from "react";
import { Icon } from "@/lib/kit-ui";
import { COPY, DETAIL_FIELDS, DETAIL_GROUPS, PAGE_COUNTS, PAPER_LABEL, PIECE_TRAITS, TEXT_ROWS } from "./creativeCopy";
import {
  detailGroups, detailsAdded, detailsToggleLabel, groupSummary, isPaperSize, splitCopy,
  type DetailGroup, type DetailsContext, type FieldGroup, type PieceDetails, type PieceType,
} from "./creativeFlow";

/* ------------------------- "I have details to include" -------------------- */
/* One toggle, closed by default. Inside, each group is its own row with its
   name and its state, and only the groups you have need opening. Nothing here
   blocks planning, and nothing in it is rewritten: dates, times and prices are
   plain text because they are printed as written.

   The values live with the caller, so they survive collapsing and "Edit the
   brief". Which rows are open is this component's own business. Which groups
   exist, what their fields are called and what is said under them is all in
   `creativeCopy.ts`; this only draws them. */

const isFieldGroup = (g: DetailGroup): g is FieldGroup => g in DETAIL_FIELDS;

export function DetailsSection({
  type,
  details,
  onChange,
  ctx,
  disabled = false,
}: {
  type: PieceType;
  details: PieceDetails;
  onChange: (next: PieceDetails) => void;
  ctx: DetailsContext;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<DetailGroup>>(new Set());
  const groups = detailGroups(type, ctx);
  const words = COPY.details;

  const toggleGroup = (g: DetailGroup) =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });

  const fields = (group: FieldGroup) =>
    DETAIL_FIELDS[group].map((f) => {
      const id = `crea-d-${group}-${f.name}`;
      const record: Record<string, string> = details[group];
      const set = (value: string) => onChange({ ...details, [group]: { ...record, [f.name]: value } });
      return (
        <div key={f.name} className="gdfield">
          <label className="gdfield__label" htmlFor={id}>{f.label}</label>
          {f.multiline ? (
            <textarea
              id={id}
              className="gdselect crea-textarea"
              rows={TEXT_ROWS.slot}
              value={record[f.name] ?? ""}
              disabled={disabled}
              onChange={(e) => set(e.target.value)}
            />
          ) : (
            <input
              id={id}
              className="gdselect"
              type="text"
              value={record[f.name] ?? ""}
              placeholder={f.example ? COPY.example(f.example) : undefined}
              disabled={disabled}
              onChange={(e) => set(e.target.value)}
            />
          )}
        </div>
      );
    });

  const body = (g: DetailGroup) => {
    if (isFieldGroup(g)) return fields(g);
    if (g === "copy") {
      return (
        <>
          <div className="gdfield">
            <label className="gdfield__label" htmlFor="crea-d-copy">{words.finalCopy}</label>
            <textarea
              id="crea-d-copy"
              className="gdselect crea-textarea crea-textarea--tall"
              rows={TEXT_ROWS.copy}
              value={details.finalCopy}
              disabled={disabled}
              onChange={(e) => onChange({ ...details, finalCopy: e.target.value })}
            />
          </div>
          {splitCopy(details.finalCopy).length > 0 ? (
            <label className="crea-toggle">
              <input
                type="checkbox"
                checked={details.exactOnly}
                disabled={disabled}
                onChange={(e) => onChange({ ...details, exactOnly: e.target.checked })}
              />
              <span>{words.exactOnly}</span>
            </label>
          ) : null}
        </>
      );
    }
    if (g === "price") {
      return (
        <div className="gdfield">
          <label className="gdfield__label" htmlFor="crea-d-price">{words.priceLine}</label>
          <input
            id="crea-d-price"
            className="gdselect"
            type="text"
            value={details.priceLine}
            placeholder={COPY.example(words.priceExample)}
            disabled={disabled}
            onChange={(e) => onChange({ ...details, priceLine: e.target.value })}
          />
        </div>
      );
    }
    return (
      <>
        {ctx.paperSizes.length > 0 ? (
          <div className="gdfield">
            <label className="gdfield__label" htmlFor="crea-d-paper">{words.paperSize}</label>
            <select
              id="crea-d-paper"
              className="gdselect"
              value={details.paperSize ?? ""}
              disabled={disabled}
              onChange={(e) => {
                if (isPaperSize(e.target.value)) onChange({ ...details, paperSize: e.target.value });
              }}
            >
              {ctx.paperSizes.map((size) => (
                <option key={size} value={size}>{PAPER_LABEL[size]}</option>
              ))}
            </select>
          </div>
        ) : null}
        {PIECE_TRAITS[type].pageCount ? (
          <div className="gdfield">
            <label className="gdfield__label" htmlFor="crea-d-pages">{words.pageCount}</label>
            <select
              id="crea-d-pages"
              className="gdselect"
              value={details.pageCount ?? ""}
              disabled={disabled}
              onChange={(e) => onChange({ ...details, pageCount: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">{words.pagesAgent}</option>
              {PAGE_COUNTS.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </div>
        ) : null}
      </>
    );
  };

  return (
    <div className="crea-details">
      <button
        type="button"
        className="bw-collapse"
        aria-expanded={open}
        aria-controls="crea-details-groups"
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
        {detailsToggleLabel(detailsAdded(details, type, ctx))}
      </button>
      {open ? (
        <div className="crea-details__groups" id="crea-details-groups">
          {groups.map((g) => {
            const isOpen = openGroups.has(g);
            const def = DETAIL_GROUPS[g];
            return (
              <div key={g} className="crea-group">
                <button
                  type="button"
                  className="bw-collapse crea-group__toggle"
                  aria-expanded={isOpen}
                  aria-controls={`crea-group-${g}`}
                  onClick={() => toggleGroup(g)}
                >
                  <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} />
                  <span className="crea-group__name">{def.title}</span>
                  <span className="crea-group__state">{groupSummary(details, g, ctx)}</span>
                </button>
                {isOpen ? (
                  <div className="crea-group__body" id={`crea-group-${g}`}>
                    {body(g)}
                    {def.hint ? <p className="crea-hint">{def.hint}</p> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
