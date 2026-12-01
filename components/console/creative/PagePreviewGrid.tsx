"use client";

import { useEffect, useState } from "react";
import { creativeArtifactBlob, type CreativePaperSize } from "@/lib/api";
import { Icon } from "@/lib/kit-ui";
import { useLoadSession } from "@/lib/load";
import { COPY, PAPER_SIZES } from "./creativeCopy";
import { flagText, pageHeading, tileStatusLine, type PageTile } from "./creativeFlow";

/* --------------------------- Artifact thumbnail ------------------------- */
/* Fetches the image with the auth header into an object URL so it can render in an
   <img>, and revokes it on unmount. `rev` re-reads a preview whose address did
   not change when its page was set again. A full web address (a signed link)
   needs no header and is drawn as it is. */
export function ArtifactThumb({
  art,
  className = "crea-thumb__img",
  rev = 0,
}: {
  art: { url: string; name: string };
  className?: string;
  rev?: number;
}) {
  const direct = /^https?:\/\//i.test(art.url);
  const [src, setSrc] = useState<string | null>(null);
  const session = useLoadSession();
  useEffect(() => {
    if (direct) return;
    let url: string | null = null;
    const attempt = session.begin("thumb");
    creativeArtifactBlob(art.url)
      .then((u) => {
        url = u;
        // Hand the object URL over, or revoke it — never leak it.
        if (attempt.current()) setSrc(u);
        else URL.revokeObjectURL(u);
      })
      .catch(() => {});
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [art.url, rev, direct, session]);
  const shown = direct ? art.url : src;
  return shown ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img className={className} src={shown} alt={art.name} />
  ) : (
    <span className="crea-thumb__loading">
      <Icon name="loader-circle" size={16} />
    </span>
  );
}

/** The class that gives a preview its paper's proportions: the first size is
 *  the plain rule, every other size its own modifier. The first is also what a
 *  size not known yet gets — the sizes differ by a few percent, and the picture
 *  is drawn whole either way. */
export const paperClass = (paper: CreativePaperSize | null): string =>
  paper && paper !== PAPER_SIZES[0] ? `crea-paper crea-paper--${paper}` : "crea-paper";

/* ------------------------------ Page tiles ------------------------------ */
/* One tile per page, in order: while the piece is made (its status, then the
   preview as it lands) and on the result (preview, flags, "Edit words").
   A flag is always a sentence under its page — never a colour alone. */
export function PagePreviewGrid({
  tiles,
  paper,
  making = false,
  rev = 0,
  onEdit,
  canEdit,
  editDisabled = false,
}: {
  tiles: PageTile[];
  paper: CreativePaperSize | null;
  /** The piece is still being made: show each page's status. */
  making?: boolean;
  rev?: number;
  /** Result only: open a page's words. */
  onEdit?: (tile: PageTile) => void;
  /** Which pages have words to edit. A page without any gets no button. */
  canEdit?: (tile: PageTile) => boolean;
  editDisabled?: boolean;
}) {
  return (
    <ol className="crea-pages">
      {tiles.map((tile) => {
        const caption = pageHeading(tile.pageNo, tile.title);
        const edit = onEdit && (canEdit?.(tile) ?? true) ? () => onEdit(tile) : null;
        const status = making ? tileStatusLine(tile) : null;
        return (
          <li key={tile.pageNo} className="crea-page">
            <div className={paperClass(paper)}>
              {tile.previewUrl ? (
                <ArtifactThumb
                  art={{ url: tile.previewUrl, name: COPY.result.preview(caption) }}
                  className="crea-paper__img"
                  rev={rev}
                />
              ) : (
                <div className="crea-thumb--ph crea-paper__ph" aria-hidden="true" />
              )}
            </div>
            <div className="crea-page__cap">{caption}</div>
            {status ? <div className="crea-page__status">{status}</div> : null}
            {tile.flags.map((flag) => {
              const text = flagText(flag);
              return text ? (
                <p key={flag.code} className="crea-page__flag">
                  <Icon name="triangle-alert" size={12} /> {text}
                </p>
              ) : null;
            })}
            {edit ? (
              <button type="button" className="gdminibtn" disabled={editDisabled} onClick={edit}>
                {COPY.result.editWords}<span className="crea-sr">, {caption}</span>
              </button>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
