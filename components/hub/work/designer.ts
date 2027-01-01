import { workspaceBySlug } from "../workspaces";

export type DesignerView = "home" | "all" | "studio" | "book";
/** `design` is whether a design is open in the studio, which gives it a tab. */
export interface DesignerPlace { brand: string; view: DesignerView; design?: boolean }

export const DESIGNER_TABS = workspaceBySlug("designer")!.sections;

/** The place a route names: `#/w/designer/<brand>/<tab>`. Ctrl K opens a tab
 *  without a brand, which a reload reads back as the brand, so both are looked
 *  at. Anything else is the first tab. */
export function designerPlace(subject: string, section: string): DesignerPlace {
  const isTab = (v: string): v is DesignerView => DESIGNER_TABS.some((t) => t.id === v);
  if (isTab(section)) return { brand: subject, view: section };
  return isTab(subject) ? { brand: "", view: subject } : { brand: subject, view: "home" };
}
