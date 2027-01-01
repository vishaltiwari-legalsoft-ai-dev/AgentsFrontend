"use client";

/** Graphic Designer 2.0: the second design agent.
 *
 *  Its studio is a package of its own, because it is drawn with a styling
 *  system this console does not use. It is shown here in a frame that fills the
 *  workspace, under this console's address (`/designer`, see `next.config.mjs`)
 *  and with this console's sign-in. The navigation stays the console's: the
 *  studio draws none, and the two tell each other where they are.
 */

import { useEffect, useRef, useState } from "react";
import { useHub, useWorkNav } from "../context";
import { DESIGNER_TABS, designerPlace, type DesignerPlace } from "./designer";

export function DesignerWorkspace({ subject, section }: { subject: string; section: string }) {
  const { openWork } = useHub();
  const want = designerPlace(subject, section);
  const frame = useRef<HTMLIFrameElement>(null);
  /** Where the studio says it is. Empty until it has opened. */
  const [at, setAt] = useState<DesignerPlace | null>(null);
  // Only the first address goes into the frame; later moves are messages, so
  // the frame is never loaded twice and Back never lands inside it.
  const [src] = useState(() => `/designer#${want.brand}/${want.view}`);
  const go = (to: DesignerPlace) => frame.current?.contentWindow?.postMessage({ go: to }, window.location.origin);
  // Read when used: the work bar keeps the handler it was first given for as
  // long as it looks the same, and a move of brand does not change its look.
  const now = useRef({ at, want });
  now.current = { at, want };

  useWorkNav({
    agentId: "a14",
    subjects: [],
    subject: "",
    sections: DESIGNER_TABS.filter((t) => t.id !== "studio" || at?.design).map((t) => ({ ...t, count: null })),
    section: at?.view ?? want.view,
    onSubject: () => undefined,
    // Asked of the studio, which knows the brand on stage; the address follows it.
    onSection: (id) => (now.current.at ? go({ view: id as DesignerPlace["view"], brand: "" }) : openWork("designer", now.current.want.brand, id)),
  });

  // The studio moved: the address follows.
  useEffect(() => {
    const heard = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== window.location.origin) return;
      const said = e.data?.designer;
      if (said === "search") window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      else if (said?.view) {
        setAt(said);
        if (said.view !== want.view || (want.brand && said.brand !== want.brand)) openWork("designer", said.brand, said.view);
      }
    };
    window.addEventListener("message", heard);
    return () => window.removeEventListener("message", heard);
  }, [want.brand, want.view, openWork]);

  // The address moved (a tab, Back, a link): the studio follows.
  useEffect(() => {
    const is = now.current.at;
    if (is && (is.view !== want.view || (want.brand && is.brand !== want.brand))) go(want);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want.brand, want.view]);

  // A press inside the frame is a press outside this console's open menus.
  useEffect(() => {
    const away = () => document.dispatchEvent(new MouseEvent("mousedown"));
    window.addEventListener("blur", away);
    return () => window.removeEventListener("blur", away);
  }, []);

  return <iframe ref={frame} className="designer" src={src} title="Graphic Designer 2.0 studio" />;
}
