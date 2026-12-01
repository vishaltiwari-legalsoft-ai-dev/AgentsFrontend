"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ToastFn } from "@/components/console/ConsoleApp";
import {
  creativeAcknowledge,
  creativeAnswer,
  creativeApprove,
  creativeArtifactBlob,
  creativeAutonomous,
  creativeCreate,
  creativeGenerate,
  creativeGet,
  creativeIntent,
  creativeOverride,
  creativePlan,
  creativeRenderPage,
  creativeSavePlan,
  creativeTypes,
  creativeUpdatePlanText,
  type CreativeArtifact,
  type CreativeNeed,
  type CreativePaperSize,
  type CreativePlan,
  type CreativeQuestion,
  type CreativeRun,
  type CreativeStep,
  type CreativeTypeMeta,
  type CreativeTypesReply,
  type GdBrandSummary,
} from "@/lib/api";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
import { Button, Icon } from "@/lib/kit-ui";
import { describeFailure, useLoadSession } from "@/lib/load";
import { useReportWork } from "@/lib/work";
import { DetailsSection } from "@/components/console/creative/DetailsSection";
import { NeedsList } from "@/components/console/creative/NeedsList";
import { PageCopyEditor } from "@/components/console/creative/PageCopyEditor";
import { ArtifactThumb, PagePreviewGrid, paperClass } from "@/components/console/creative/PagePreviewGrid";
import { QuestionsList } from "@/components/console/creative/QuestionsList";
import {
  CHECK_EVERY_MS, CHECK_TIMEOUT_MS, CLOCK_TICK_MS, COPY, DOWNLOAD_URL_LIFE_MS, FLOW_STEPS, FLYER_KINDS,
  PAPER_LABEL, PERCENT, PIECE_TRAITS, PLANNING_CARDS, TEXT_ROWS, UNREACHABLE_AFTER_CHECKS,
} from "@/components/console/creative/creativeCopy";
import {
  PressGate,
  addRefusedLine, addedLine, afterGenerateRejected, agentDropped, answerPiece, answersBody, applyNeed, awaitsTypeList,
  blankLine, briefEcho, changedPages, checkShowsPress, connectionLine, connectionNote, copyNotPlaced,
  costLine, defaultPaperSize, detailsWithAnswers, earlierAnswered, emptyDetails, factsOf, failedLine,
  fewerPagesLine, fileStandIn, fitMarks, flyerKindLine, fmtBytes, hasEnded, hasKnownState,
  isAnswered, isPaperSize, isPieceType, isRunReply, keepChecking, leaveConfirm, leftOutItems, leftOutLine,
  leftOutRows, makePiece, makingNotice, markLines, marksSummary, needGone, notEnoughLine, notEnoughMaterial,
  notSuppliedLine, openNeeds, openQuestions, ownSectionLine, pageHeading, pageNumber, pageTiles, paperSizesOf, pdfOf, pdfToolDown,
  photosMissing, pictureLine, pieceWords, planHeading, planKindOf, planLeftOutLine, planPiece, planningSlow,
  pressOnce, progressLine, progressMark, questionsHeading, questionsMode, questionsStory, refusalSentence,
  refusedSlots, rememberQuestions, reopenedQuestions, resultSummary, reusableRun, reviewPages, screenFor, seedEdits,
  setupProblem, slotId, sourceLine, standInRetryLine, standInSummary, stepIndex, switchedOff, typedOnPages,
  unplacedLine, warnOnUnload, withKitWebsite,
  type Answers, type DetailsContext, type FlowPhase, type LeaveState, type MakeApi,
  type MakeOutcome, type OpenPress, type PageTile, type PendingDecision, type PieceDetails, type PieceType,
  type PlanApi, type PlanOutcome, type SlotEdits, type SlotMark,
} from "@/components/console/creative/creativeFlow";

/* --------------------------------------------------------------------------
   Creative Agent — the dedicated rail for brochures, decks, carousels & blog
   visuals. Routed here from the Studio start screen when the user picks a type
   beyond a standard social post. Plans the piece (reviewable), grounds it in
   brand precedent, then generates a real PDF / PPTX / image set — manually or
   autonomously (with the mandatory warning + acknowledgement), and logs every
   decision. Human override is always one click away.

   Two journeys share this file. A brochure or a flyer is `PieceFlow`: one
   question, the planner's own questions when the material is thin, a page plan
   whose every word is read before anything is paid for, real per-page
   progress, and a result that can be edited a page at a time.
   Carousel, presentation and blog visuals are `OtherCreative`, the screen they
   have always had. Both take the brief from the studio, so text typed there
   arrives here and goes back with "All creative types".
   -------------------------------------------------------------------------- */

const STEP_BY_STATE: Record<string, number> = {
  INTENT: 0,
  STRATEGY: 1,
  LAYOUT: 2,
  OUTPUT: 3,
  DONE: 3,
};

export interface CreativeAgentProps {
  brandId: string | null;
  brandName?: string;
  creativeType: string;
  /** The brief, owned by the studio's setup screen and shared with it. */
  brief: string;
  onBriefChange: (brief: string) => void;
  briefMax: number;
  /** The studio's brand list and how its load stands — brochure and flyer
   *  draw their own picker from it. */
  brands: GdBrandSummary[];
  brandsLoad: { phase: "loading" | "ready" | "failed"; error: string | null };
  /** The chosen brand has left the list; its name, to say so. */
  missingBrandName: string | null;
  onBrandChange: (brandId: string) => void;
  onRefreshBrands: () => void;
  onRetryBrands: () => void;
  /** Open another creative type's flow ("Make a brochure instead"). */
  onOpenType: (key: string) => void;
  onToast: ToastFn;
  onBack: () => void;
}

export function CreativeAgent(props: CreativeAgentProps) {
  // Keyed by type: a flyer's details and run are not a brochure's.
  return isPieceType(props.creativeType)
    ? <PieceFlow key={props.creativeType} {...props} type={props.creativeType} />
    : <OtherCreative {...props} />;
}

/* ====================== Carousel · presentation · blog ==================== */

function OtherCreative({
  brandId,
  brandName,
  creativeType,
  brief,
  onBriefChange: setBrief,
  onToast,
  onBack,
}: CreativeAgentProps) {
  const [meta, setMeta] = useState<{
    types: CreativeTypeMeta[];
    steps: CreativeStep[];
    warning: string;
    engines: Record<string, boolean>;
  } | null>(null);
  const [run, setRun] = useState<CreativeRun | null>(null);
  const [autonomous, setAutonomous] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  // Carousel only: whether each slide carries copy ("text") or is the on-brand
  // image with just the brand logo ("images_only").
  const [textMode, setTextMode] = useState<"text" | "images_only">("text");
  // Per-slide copy the user edits before generation (text mode), keyed by frame index.
  const [frameEdits, setFrameEdits] = useState<Record<number, { headline: string; body: string }>>(
    {},
  );
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  useReportWork(busy || generating);
  const [showWarning, setShowWarning] = useState(false);
  const [showLog, setShowLog] = useState(true);
  const session = useLoadSession();

  useEffect(() => {
    const attempt = session.begin("types");
    creativeTypes()
      .then((d) => {
        if (!attempt.current()) return;
        setMeta({ types: d.types, steps: d.steps, warning: d.autonomous_warning, engines: d.engines });
      })
      // Was `(e as Error).message`, which renders the word "undefined" for any
      // rejection that is not an Error.
      .catch((e: unknown) => {
        const message = attempt.failure(e, "Couldn't load the creative types");
        if (message) onToast(message, "error");
      });
  }, [onToast, session]);

  // Drive a long generation (manual generate OR autonomous) while polling the run
  // so slides appear as they finish instead of after one long blocking spinner.
  const runWithProgress = useCallback(
    async (runId: string, fire: () => Promise<CreativeRun>, doneToast: string) => {
      const attempt = session.begin("generate");
      setGenerating(true);
      let active = true;
      const poll = async () => {
        while (active) {
          await sleep(2000);
          try {
            const r = await creativeGet(runId);
            if (attempt.current()) setRun(r);
            if (r.state === "DONE") active = false;
          } catch {
            /* transient — keep polling */
          }
        }
      };
      const polling = poll();
      try {
        const final = await fire();
        if (!attempt.current()) return;
        setRun(final);
        onToast(doneToast);
      } catch (e) {
        const message = attempt.failure(e, "The run failed");
        if (message) onToast(message, "error");
      } finally {
        active = false;
        await polling;
        if (attempt.current()) setGenerating(false);
      }
    },
    [onToast, session],
  );

  const typeMeta = meta?.types.find((t) => t.key === creativeType);
  const engineReady = meta ? meta.engines[creativeType] !== false : true;
  const activeStep = run ? STEP_BY_STATE[run.state] ?? 0 : -1;
  const isCarousel = creativeType === "carousel";
  // Whether the user is editing per-slide copy (carousel in text mode, plan ready).
  const editingCopy = isCarousel && run?.text_mode !== "images_only";

  // Seed the editable per-slide fields whenever a fresh plan arrives (initial plan
  // or a regenerate). User keystrokes update frameEdits only, not run.plan, so this
  // effect does not fight typing — it re-fires solely when the server plan changes.
  useEffect(() => {
    const frames = run?.plan?.frames;
    if (!frames) return;
    const seed: Record<number, { headline: string; body: string }> = {};
    for (const f of frames) seed[f.index] = { headline: f.headline ?? "", body: f.body ?? "" };
    setFrameEdits(seed);
  }, [run?.plan]);

  const wrap = useCallback(
    async (fn: () => Promise<CreativeRun>, toast?: string) => {
      setBusy(true);
      try {
        const r = await fn();
        setRun(r);
        if (toast) onToast(toast);
        return r;
      } catch (e) {
        onToast((e as Error).message, "error");
        return null;
      } finally {
        setBusy(false);
      }
    },
    [onToast],
  );

  // Begin: manual → create + plan; autonomous → create, then gate on the warning.
  const begin = async () => {
    if (autonomous) {
      setShowWarning(true);
      return;
    }
    const r = await wrap(() =>
      creativeCreate({
        creative_type: creativeType,
        brand_id: brandId,
        brief,
        text_mode: isCarousel ? textMode : "text",
      }),
    );
    if (r) await wrap(() => creativePlan(r.id, { count }), "Plan ready — review it below");
  };

  // User acknowledged the autonomous warning → create, ack, run end-to-end.
  const confirmAutonomous = async () => {
    setShowWarning(false);
    const r = await wrap(() =>
      creativeCreate({
        creative_type: creativeType,
        brand_id: brandId,
        brief,
        autonomous: true,
        text_mode: isCarousel ? textMode : "text",
      }),
    );
    if (!r) return;
    const acked = await wrap(() => creativeAcknowledge(r.id));
    if (!acked) return;
    // Autonomous plans + approves + generates in one call — poll so the user sees
    // slides stream in rather than staring at a spinner for minutes.
    await runWithProgress(
      acked.id,
      () => creativeAutonomous(acked.id, { count }),
      "Autonomous run complete",
    );
  };

  const regenerate = () => run && wrap(() => creativePlan(run.id, { count }), "Plan regenerated");
  const approveAndGenerate = async () => {
    if (!run) return;
    // Carousel text mode: push the user's exact per-slide copy into the plan first,
    // so the rendered slides carry the headlines/sub-text they typed.
    if (editingCopy && run.plan?.frames) {
      const frames = run.plan.frames.map((f) => ({
        index: f.index,
        headline: frameEdits[f.index]?.headline ?? f.headline,
        body: frameEdits[f.index]?.body ?? f.body,
      }));
      const updated = await wrap(() => creativeUpdatePlanText(run.id, frames));
      if (!updated) return;
    }
    const a = await wrap(() => creativeApprove(run.id));
    if (a) await runWithProgress(a.id, () => creativeGenerate(a.id), "Creative generated");
  };
  const takeControl = () => run && wrap(() => creativeOverride(run.id), "You now have manual control");

  const download = async (art: CreativeArtifact) => {
    try {
      const url = await creativeArtifactBlob(art.url);
      const a = document.createElement("a");
      a.href = url;
      a.download = art.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) {
      onToast((e as Error).message, "error");
    }
  };

  /* ------------------------------- SETUP -------------------------------- */
  if (!run) {
    return (
      <div className="gdwrap gdwrap--idle">
        <div className="gdlaunch crea-setup">
          <button className="gdminibtn" onClick={onBack}>
            <Icon name="arrow-left" size={14} /> Back to creative types
          </button>
          <span className="gdlaunch__eyebrow">
            <Icon name="sparkles" size={12} /> Creative Agent
          </span>
          <h2 className="gdlaunch__title">{typeMeta?.label ?? creativeType}</h2>
          {typeMeta && (
            <p className="crea-note">
              {typeMeta.notes}
              <br />
              <strong>Output:</strong> {typeMeta.output_format.toUpperCase()} ·{" "}
              {typeMeta.aspect_ratio} · {brandName ?? brandId}
            </p>
          )}

          {!engineReady && (
            <div className="crea-banner crea-banner--warn">
              <Icon name="triangle-alert" size={14} /> The {typeMeta?.output_format.toUpperCase()}{" "}
              engine isn’t installed on the server. You can still plan; generation needs the
              dependency added.
            </div>
          )}

          <div className="gdfield gdlaunch__field">
            <span className="gdfield__label">What is this creative for?</span>
            <textarea
              className="gdselect crea-textarea"
              rows={3}
              placeholder="e.g. A hiring-drive carousel for law firms highlighting our virtual legal staff."
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
            />
          </div>

          {isCarousel && (
            <div className="gdfield gdlaunch__field">
              <span className="gdfield__label">What goes on each slide?</span>
              <div className="crea-choice" role="radiogroup" aria-label="Carousel content mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={textMode === "text"}
                  className={"crea-choice__opt" + (textMode === "text" ? " is-active" : "")}
                  onClick={() => setTextMode("text")}
                >
                  <Icon name="type" size={15} />
                  <span className="crea-choice__t">Text on images</span>
                  <span className="crea-choice__d">
                    Add a headline &amp; sub-text to each slide — you’ll set the exact wording next.
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={textMode === "images_only"}
                  className={"crea-choice__opt" + (textMode === "images_only" ? " is-active" : "")}
                  onClick={() => setTextMode("images_only")}
                >
                  <Icon name="image" size={15} />
                  <span className="crea-choice__t">Images with brand logo only</span>
                  <span className="crea-choice__d">
                    On-brand images with just the logo — no headline or body copy.
                  </span>
                </button>
              </div>
            </div>
          )}

          {typeMeta && (
            <div className="gdfield gdlaunch__field">
              <span className="gdfield__label">
                {typeMeta.unit[0].toUpperCase() + typeMeta.unit.slice(1)} count
              </span>
              <input
                className="gdselect"
                type="number"
                min={typeMeta.min_count}
                max={typeMeta.max_count}
                placeholder={`Auto (${typeMeta.default_count})`}
                value={count ?? ""}
                onChange={(e) => setCount(e.target.value ? Number(e.target.value) : null)}
              />
            </div>
          )}

          <label className="crea-toggle">
            <input
              type="checkbox"
              checked={autonomous}
              onChange={(e) => setAutonomous(e.target.checked)}
            />
            <span>
              <strong>Autonomous mode</strong> — let the agent handle all 4 steps end-to-end.
            </span>
          </label>

          <Button
            onClick={begin}
            disabled={busy}
            size="lg"
            variant="brand"
            fullWidth
            iconLeft={<Icon name="sparkles" size={16} />}
          >
            {busy ? "Working…" : autonomous ? "Start autonomous run" : "Plan this creative"}
          </Button>
        </div>

        {showWarning && meta && (
          <AutonomousWarning
            text={meta.warning}
            onCancel={() => setShowWarning(false)}
            onConfirm={confirmAutonomous}
          />
        )}
      </div>
    );
  }

  /* ------------------------------- WORKSPACE ---------------------------- */
  return (
    <div className="gdwrap crea-wrap">
      <div className="crea-head">
        <button className="gdminibtn" onClick={onBack}>
          <Icon name="arrow-left" size={14} /> Exit
        </button>
        <h2 className="crea-title">
          {typeMeta?.label ?? creativeType}
          <span className="crea-badge">{run.output_format.toUpperCase()}</span>
          {run.autonomous && <span className="crea-badge crea-badge--auto">Autonomous</span>}
        </h2>
        {run.autonomous && run.state !== "DONE" && (
          <Button onClick={takeControl} disabled={busy} size="sm" variant="ghost">
            <Icon name="shield-alert" size={14} /> Take manual control
          </Button>
        )}
      </div>

      {/* Stepper */}
      <ol className="crea-steps">
        {(meta?.steps ?? []).map((s, i) => (
          <li
            key={s.key}
            className={
              "crea-step" +
              (i === activeStep ? " is-active" : "") +
              (i < activeStep || run.state === "DONE" ? " is-done" : "")
            }
          >
            <span className="crea-step__n">
              {i < activeStep || run.state === "DONE" ? <Icon name="check" size={12} /> : i + 1}
            </span>
            <span className="crea-step__label">{s.label}</span>
          </li>
        ))}
      </ol>

      <div className="crea-grid">
        <div className="crea-main">
          {/* Grounding / references */}
          {run.references.length > 0 && (
            <div className="crea-card">
              <h3 className="crea-card__h">
                <Icon name="shield-check" size={14} /> Grounded in {run.references.length} brand
                reference{run.references.length > 1 ? "s" : ""}
              </h3>
              <div className="crea-refs">
                {run.references.map((r) => (
                  <span key={r.id} className="crea-ref">
                    {r.file_name}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Plan review */}
          {run.plan && (
            <div className="crea-card">
              <h3 className="crea-card__h">
                <Icon name="layout-grid" size={14} /> Plan
                <span className="crea-src">
                  {run.plan.source === "agent+llm" ? "AI-planned" : "drafted"}
                </span>
              </h3>
              <p className="crea-rationale">{run.plan.rationale}</p>
              {editingCopy && run.plan.frames && run.state !== "DONE" && !generating ? (
                <CarouselTextEditor
                  frames={run.plan.frames}
                  edits={frameEdits}
                  disabled={busy}
                  onChange={(index, field, value) =>
                    setFrameEdits((prev) => ({
                      ...prev,
                      [index]: { ...(prev[index] ?? { headline: "", body: "" }), [field]: value },
                    }))
                  }
                />
              ) : isCarousel && run.text_mode === "images_only" && run.plan.frames ? (
                <ImagesOnlyPlanView frames={run.plan.frames} />
              ) : (
                <PlanView plan={run.plan} />
              )}

              {run.state !== "DONE" && !run.autonomous && !generating && (
                <div className="crea-actions">
                  <Button onClick={regenerate} disabled={busy} size="sm" variant="ghost">
                    <Icon name="refresh-cw" size={14} /> Regenerate
                  </Button>
                  <Button
                    onClick={approveAndGenerate}
                    disabled={busy || !engineReady}
                    size="sm"
                    variant="brand"
                  >
                    <Icon name="check" size={14} /> Approve &amp; generate
                  </Button>
                </div>
              )}
              {!engineReady && run.state !== "DONE" && (
                <p className="crea-hint">
                  Generation is disabled until the {run.output_format.toUpperCase()} engine is
                  installed on the server.
                </p>
              )}
            </div>
          )}

          {/* Output — progress while generating, live thumbnails as frames land */}
          {(generating || run.artifacts.length > 0) && (
            <div className="crea-card">
              <h3 className="crea-card__h">
                {generating ? (
                  <>
                    <Icon name="loader-circle" size={14} /> Generating
                    {run.progress ? ` — ${run.progress.done}/${run.progress.total}` : "…"}
                  </>
                ) : (
                  <>
                    <Icon name="check" size={14} /> Output ({run.artifacts.length})
                  </>
                )}
              </h3>

              {generating && run.progress && run.progress.total > 0 && (
                <div className="crea-progress" aria-label="generation progress">
                  <div
                    className="crea-progress__bar"
                    style={{ width: `${(run.progress.done / run.progress.total) * 100}%` }}
                  />
                </div>
              )}

              {/* Image previews (carousel slides / blog images) appear as they finish */}
              {run.artifacts.some((a) => a.mime.startsWith("image/")) && (
                <div className="crea-thumbs">
                  {[...run.artifacts]
                    .filter((a) => a.mime.startsWith("image/"))
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((a) => (
                      <button
                        key={a.name}
                        className="crea-thumb"
                        onClick={() => download(a)}
                        title={`Download ${a.name}`}
                      >
                        <ArtifactThumb art={a} />
                        <span className="crea-thumb__cap">{a.name}</span>
                      </button>
                    ))}
                  {generating &&
                    run.progress &&
                    Array.from({
                      length: Math.max(
                        0,
                        run.progress.total -
                          run.artifacts.filter((a) => a.mime.startsWith("image/")).length,
                      ),
                    }).map((_, i) => <div key={`ph-${i}`} className="crea-thumb crea-thumb--ph" />)}
                </div>
              )}

              {/* Downloads — every artifact incl. the bundled zip */}
              {run.artifacts.length > 0 && (
                <ul className="crea-files">
                  {[...run.artifacts]
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((a) => (
                      <li key={a.name} className="crea-file">
                        <span className="crea-file__name">{a.name}</span>
                        <span className="crea-file__meta">{fmtBytes(a.bytes)}</span>
                        <button className="gdminibtn" onClick={() => download(a)}>
                          <Icon name="download" size={14} /> Download
                        </button>
                      </li>
                    ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Decision log — the audit trail */}
        <aside className="crea-side">
          <button className="crea-log__toggle" onClick={() => setShowLog((v) => !v)}>
            <Icon name={showLog ? "chevron-down" : "chevron-right"} size={14} /> Decision log (
            {run.decision_log.length})
          </button>
          {showLog && (
            <ol className="crea-log">
              {run.decision_log.map((d, i) => (
                <li key={i} className={"crea-log__item crea-log__item--" + d.source}>
                  <div className="crea-log__top">
                    <span className="crea-log__step">{d.step}</span>
                    <span className="crea-log__src">{d.source}</span>
                  </div>
                  <div className="crea-log__decision">{d.decision}</div>
                  <div className="crea-log__why">{d.rationale}</div>
                </li>
              ))}
            </ol>
          )}
        </aside>
      </div>
    </div>
  );
}

/* ----------------------------- Plan renderer ---------------------------- */
function PlanView({ plan }: { plan: CreativePlan }) {
  if (plan.frames) {
    return (
      <div className="crea-plan-grid">
        {plan.frames.map((f) => (
          <div key={f.index} className="crea-frame">
            <div className="crea-frame__role">
              {f.index}. {f.role}
            </div>
            <div className="crea-frame__head">{f.headline}</div>
            <div className="crea-frame__body">{f.body}</div>
            <div className="crea-frame__visual">{f.visual}</div>
          </div>
        ))}
      </div>
    );
  }
  if (plan.slides) {
    return (
      <div className="crea-plan-grid">
        {plan.slides.map((s) => (
          <div key={s.index} className="crea-frame">
            <div className="crea-frame__role">Slide {s.index}</div>
            <div className="crea-frame__head">{s.title}</div>
            <ul className="crea-bullets">
              {s.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
            {s.notes && <div className="crea-frame__visual">Notes: {s.notes}</div>}
          </div>
        ))}
      </div>
    );
  }
  if (plan.cover) {
    return (
      <div className="crea-plan-list">
        <div className="crea-frame crea-frame--cover">
          <div className="crea-frame__role">Cover</div>
          <div className="crea-frame__head">{plan.cover.title}</div>
          <div className="crea-frame__body">{plan.cover.subtitle}</div>
          <div className="crea-frame__visual">{plan.cover.visual}</div>
        </div>
        {(plan.inline ?? []).map((inl, i) => (
          <div key={i} className="crea-frame">
            <div className="crea-frame__role">In-article {i + 1}</div>
            <div className="crea-frame__head">{inl.caption}</div>
            <div className="crea-frame__visual">{inl.visual}</div>
          </div>
        ))}
      </div>
    );
  }
  return null;
}

/* ------------------- Carousel per-slide copy editor --------------------- */
/* Text mode: the agent drafts a headline + sub-text per slide; the user sets the
   EXACT wording here before generation. Empty fields simply render no text. */
function CarouselTextEditor({
  frames,
  edits,
  disabled,
  onChange,
}: {
  frames: NonNullable<CreativePlan["frames"]>;
  edits: Record<number, { headline: string; body: string }>;
  disabled: boolean;
  onChange: (index: number, field: "headline" | "body", value: string) => void;
}) {
  return (
    <div className="crea-copy">
      <p className="crea-hint">
        Set the exact text for each slide. The agent drafted a starting point — edit it
        freely. Leave a field blank to omit that line.
      </p>
      <div className="crea-copy-grid">
        {frames.map((f) => {
          const e = edits[f.index] ?? { headline: f.headline ?? "", body: f.body ?? "" };
          return (
            <div key={f.index} className="crea-copy-card">
              <div className="crea-frame__role">
                Slide {f.index} · {f.role}
              </div>
              <label className="gdfield">
                <span className="gdfield__label">Headline</span>
                <input
                  className="gdselect"
                  value={e.headline}
                  disabled={disabled}
                  placeholder="Slide headline"
                  onChange={(ev) => onChange(f.index, "headline", ev.target.value)}
                />
              </label>
              <label className="gdfield">
                <span className="gdfield__label">Sub-text</span>
                <textarea
                  className="gdselect crea-textarea"
                  rows={2}
                  value={e.body}
                  disabled={disabled}
                  placeholder="Supporting line (optional)"
                  onChange={(ev) => onChange(f.index, "body", ev.target.value)}
                />
              </label>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* Images-only carousel: no copy is drawn, so preview each slide's subject + the
   single shared element (brand logo). */
function ImagesOnlyPlanView({ frames }: { frames: NonNullable<CreativePlan["frames"]> }) {
  return (
    <div className="crea-copy">
      <p className="crea-hint">
        <Icon name="image" size={13} /> Images-only mode — each slide is an on-brand image with
        just the brand logo. No headline or body copy is added.
      </p>
      <div className="crea-plan-grid">
        {frames.map((f) => (
          <div key={f.index} className="crea-frame">
            <div className="crea-frame__role">Slide {f.index}</div>
            <div className="crea-frame__visual">{f.visual}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* -------------------------- Autonomous warning -------------------------- */
function AutonomousWarning({
  text,
  onCancel,
  onConfirm,
}: {
  text: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="crea-modal" role="dialog" aria-modal="true">
      <div className="crea-modal__box">
        <h3 className="crea-modal__h">
          <Icon name="shield-alert" size={18} /> Autonomous Mode
        </h3>
        <p className="crea-modal__text">{text}</p>
        <div className="crea-modal__actions">
          <Button onClick={onCancel} variant="ghost" size="sm">
            Cancel
          </Button>
          <Button onClick={onConfirm} variant="brand" size="sm">
            I understand — let the agent proceed
          </Button>
        </div>
      </div>
    </div>
  );
}

/* ============================ Brochure · flyer ============================ */
/* Seven screens in one column: setup (one question), planning, the planner's
   questions when the material is thin, the plan (every page's words, read
   before the paid step), making, the result, and one page open for editing.
   Which screen is up, what a press may send and what follows a refused
   request are decided in `creative/creativeFlow.ts`; every word, wire code
   and number is named in `creative/creativeCopy.ts`. This component holds the
   state and draws it.

   The run cannot be reopened after a refresh yet, so the screens say so, and
   the browser is asked to warn before a tab that still holds unsaved work is
   closed. */

const PLAN_API: PlanApi = {
  create: creativeCreate,
  intent: creativeIntent,
  plan: creativePlan,
  answer: creativeAnswer,
};

const MAKE_API: MakeApi = {
  save: creativeSavePlan,
  approve: creativeApprove,
  generate: creativeGenerate,
  read: (id) => creativeGet(id),
};

type MadeFrom = "plan" | "failed" | "stalled";

/** The press in charge: what it was pressed from, whether its request has
 *  been answered, and a refusal still waiting for one read of the run. */
interface PressRecord extends OpenPress {
  from: MadeFrom;
  pending: PendingDecision | null;
  /** A status check already showed this press's generation. */
  following: boolean;
}

type PageUpdate =
  | { kind: "idle" }
  | { kind: "updating" }
  | { kind: "done" }
  | { kind: "refused"; marks: SlotMark[] }
  | { kind: "no_photos" }
  | { kind: "failed"; reason: string };

/** The page open for editing: the plan page whose words they are, and the
 *  rendered page it was opened from. */
interface OpenPage {
  planIndex: number;
  pageNo: number;
}

type FieldEl = HTMLInputElement | HTMLTextAreaElement;

function Stepper({ at }: { at: number }) {
  return (
    <ol className="crea-steps" aria-label={COPY.steps}>
      {FLOW_STEPS.map((label, i) => (
        <li
          key={label}
          className={"crea-step" + (i === at ? " is-active" : "") + (i < at ? " is-done" : "")}
          aria-current={i === at ? "step" : undefined}
        >
          <span className="crea-step__n">{i < at ? <Icon name="check" size={12} /> : i + 1}</span>
          <span className="crea-step__label">{label}</span>
        </li>
      ))}
    </ol>
  );
}

function Fold({
  id,
  label,
  open,
  onToggle,
  children,
}: {
  id: string;
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <>
      <button type="button" className="bw-collapse" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} /> {label}
      </button>
      {open ? <div id={id}>{children}</div> : null}
    </>
  );
}

function PieceFlow({
  type,
  brandId,
  brief,
  onBriefChange,
  briefMax,
  brands,
  brandsLoad,
  missingBrandName,
  onBrandChange,
  onRefreshBrands,
  onRetryBrands,
  onOpenType,
  onToast,
  onBack,
}: CreativeAgentProps & { type: PieceType }) {
  const { Piece, piece } = pieceWords(type);
  const session = useLoadSession();

  // React runs an effect's cleanup and body again in development; the flag has
  // to be raised by the body or it stays down after that first pass.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /* ---------------------- what the backend offers ----------------------- */
  const [meta, setMeta] = useState<CreativeTypesReply | null>(null);
  const [metaSettled, setMetaSettled] = useState(false);
  useEffect(() => {
    const attempt = session.begin("types");
    creativeTypes()
      .then((d) => {
        if (!attempt.current()) return;
        setMeta(d);
        setMetaSettled(true);
      })
      .catch((e: unknown) => {
        const message = attempt.failure(e, COPY.setup.typesFailed);
        if (message === null) return;
        setMetaSettled(true);
        onToast(message, "error");
      });
  }, [onToast, session]);

  const paperSizes = useMemo(() => paperSizesOf(meta), [meta]);
  const defaultPaper = useMemo(() => defaultPaperSize(meta), [meta]);
  const kitWebsite = brands.find((b) => b.brand_id === brandId)?.website ?? "";
  const ctx: DetailsContext = useMemo(
    () => ({ kitWebsite, paperSizes, defaultPaper }),
    [kitWebsite, paperSizes, defaultPaper],
  );

  /* -------------------------------- setup ------------------------------- */
  const [details, setDetails] = useState<PieceDetails>(emptyDetails);
  const [briefProblem, setBriefProblem] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [cantOpen, setCantOpen] = useState(false);
  const briefField = useRef<HTMLTextAreaElement>(null);

  // The paper size starts on the backend's default once it says what it offers.
  useEffect(() => {
    if (defaultPaper) setDetails((d) => (d.paperSize ? d : { ...d, paperSize: defaultPaper }));
  }, [defaultPaper]);

  // The contact website follows the chosen brand's kit until the person types
  // their own, or clears it.
  const lastKit = useRef("");
  useEffect(() => {
    const previous = lastKit.current;
    lastKit.current = kitWebsite;
    setDetails((d) => withKitWebsite(d, previous, kitWebsite));
  }, [kitWebsite]);

  /* ------------------------------- the run ------------------------------ */
  const [run, setRun] = useState<CreativeRun | null>(null);
  const [phase, setPhase] = useState<FlowPhase>("setup");
  const screen = screenFor(phase, run);
  // The run to plan again after "Edit the brief" or a refused plan, instead of
  // filing another. Dropped whenever a plan call might still be running on the
  // server (the person backed out, or the request was cut): planning that run
  // again would race it.
  const draftRun = useRef<CreativeRun | null>(null);
  const planTicket = useRef<object | null>(null);
  // What "Try again" on a failed plan sends again: the plan, or the answers.
  const lastAsk = useRef<{ answers: false; flyerKind?: string } | { answers: true; proceedWithGaps: boolean }>(
    { answers: false },
  );
  const [planReason, setPlanReason] = useState("");
  const [planSince, setPlanSince] = useState(0);
  const [planFromAnswers, setPlanFromAnswers] = useState(false);

  // A clock for the two screens that wait: "still planning", "still working",
  // "no progress for 5 minutes".
  const [now, setNow] = useState(() => Date.now());
  const waiting = screen === "planning" || screen === "making";
  useEffect(() => {
    if (!waiting) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);

  /* ----------------------------- the questions -------------------------- */
  // What has been typed, by question key — kept across rounds and across
  // "Edit the brief", so a question that comes back comes back answered.
  const [answers, setAnswers] = useState<Answers>({});
  // Every question seen so far. The planner sends only what is still open.
  const [asked, setAsked] = useState<CreativeQuestion[]>([]);
  const [answerProblem, setAnswerProblem] = useState<string | null>(null);
  const [earlierOpen, setEarlierOpen] = useState(false);
  const firstQuestion = useRef<HTMLElement | null>(null);

  /* ---------------------------- the plan's words ------------------------ */
  const pages = useMemo(() => reviewPages(run?.plan), [run?.plan]);
  const [edits, setEdits] = useState<SlotEdits>({});
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [marks, setMarks] = useState<SlotMark[]>([]);
  const [markFocus, setMarkFocus] = useState(0);
  const [makeProblem, setMakeProblem] = useState<{ kind: "not_saved" | "not_started"; reason: string } | null>(null);
  const slotFields = useRef(new Map<string, FieldEl>());
  const [added, setAdded] = useState<string[]>([]);
  const [needBusy, setNeedBusy] = useState<string | null>(null);
  const [needProblems, setNeedProblems] = useState<Record<string, string>>({});
  const [decidedOpen, setDecidedOpen] = useState(false);
  const [droppedOpen, setDroppedOpen] = useState(false);

  // Seed the fields whenever the server's plan changes — a fresh plan, or the
  // reply to a save. Keystrokes change `edits` only, so this never fights them.
  useEffect(() => {
    setEdits(seedEdits(pages ?? []));
  }, [pages]);

  /* -------------------------------- making ------------------------------ */
  const gate = useRef<PressGate | null>(null);
  if (!gate.current) gate.current = new PressGate();
  const press = useRef<PressRecord | null>(null);
  const [fresh, setFresh] = useState(false);
  const [dropped, setDropped] = useState(false);
  const [failedChecks, setFailedChecks] = useState(0);
  const [stillRunning, setStillRunning] = useState(false);
  const [quietSince, setQuietSince] = useState(() => Date.now());

  /* -------------------------------- result ------------------------------ */
  const [downloaded, setDownloaded] = useState(false);
  const [changedSince, setChangedSince] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [thumbRev, setThumbRev] = useState(0);
  const [openPage, setOpenPage] = useState<OpenPage | null>(null);
  // The open page's words as last set on the page, and as typed since.
  const [pageBase, setPageBase] = useState<SlotEdits>({});
  const [pageEdits, setPageEdits] = useState<SlotEdits>({});
  const [pageTouched, setPageTouched] = useState<ReadonlySet<string>>(new Set());
  const [pageUpdate, setPageUpdate] = useState<PageUpdate>({ kind: "idle" });
  // Where focus should go in the open page: a slot, or its heading. `n` makes
  // asking twice for the same place count as asking twice.
  const [pageFocus, setPageFocus] = useState<{ key: string | null; n: number }>({ key: null, n: 0 });
  const pageFields = useRef(new Map<string, FieldEl>());
  const editHeading = useRef<HTMLHeadingElement>(null);

  useReportWork(
    starting || screen === "planning" || screen === "making" || needBusy !== null || pageUpdate.kind === "updating",
  );

  /* ------------------------------ leave guard --------------------------- */
  const leave: LeaveState = {
    screen,
    answersTyped: asked.some((q) => isAnswered(answers, q)),
    planEdited: touched.size > 0,
    downloaded: downloaded && !changedSince,
  };
  const warnLeaving = warnOnUnload(leave);
  useEffect(() => {
    if (!warnLeaving) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [warnLeaving]);

  /* -------------------------------- focus ------------------------------- */
  // Each screen change moves focus to the new heading, so a keyboard or a
  // screen reader lands on what just happened rather than on nothing.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [screen]);

  // A refused Make: the first marked slot, in view and focused. Declared after
  // the heading's effect so the slot is where focus ends up.
  useEffect(() => {
    if (!markFocus) return;
    const first = marks[0];
    if (!first) return;
    const el = slotFields.current.get(slotId(first.page_index, first.slot_key));
    el?.scrollIntoView({ block: "center" });
    el?.focus();
    // Only a new refusal moves focus; editing the marked text must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markFocus]);

  // The open page: focus goes to the slot that was asked for (an "Add" from the
  // left-out list, or a slot the update refused), else to the page's heading.
  // It runs after the render that re-enabled the fields, which is why a
  // refused update asks here rather than focusing where it failed.
  useEffect(() => {
    if (!pageFocus.n) return;
    const el = pageFocus.key ? pageFields.current.get(pageFocus.key) : null;
    const target = el ?? editHeading.current;
    target?.scrollIntoView({ block: el ? "center" : "nearest" });
    target?.focus();
  }, [pageFocus]);

  /* ------------------------------- planning ----------------------------- */
  // What a plan or an answers request came to, drawn. Shared by both.
  const showPlanOutcome = async (outcome: PlanOutcome, current: () => boolean) => {
    draftRun.current = reusableRun(outcome);
    setStarting(false);
    if (outcome.kind === "in_progress" && outcome.run) {
      // The run is being made right now: follow it, do not plan under it.
      try {
        const read = await creativeGet(outcome.run.id);
        if (!current()) return;
        setRun(read);
        setPhase("follow");
        return;
      } catch {
        if (!current()) return;
      }
    }
    if (outcome.kind === "plan") {
      setRun(outcome.run);
      setTouched(new Set());
      setMarks([]);
      setMakeProblem(null);
      setAdded([]);
      setNeedProblems({});
      setAnswerProblem(null);
      setPhase("plan");
      return;
    }
    // The planner asked, or said there is not enough: no plan and no copy
    // exist, and the run's questions are the screen.
    const waiting = outcome.kind === "questions" || outcome.kind === "not_enough" ? outcome.run : null;
    if (waiting) {
      setRun(waiting);
      setAsked((seen) => rememberQuestions(seen, openQuestions(waiting)));
      setAnswerProblem(null);
      setPhase("plan");
      return;
    }
    setPlanReason(outcome.kind === "questions" ? "" : outcome.reason);
    setPhase("plan_failed");
  };

  const startPlan = async (flyerKind?: string) => {
    if (planTicket.current) return;
    const problem = setupProblem(type, brief, details);
    if (problem) {
      setBriefProblem(problem);
      briefField.current?.focus();
      return;
    }
    const ticket = {};
    planTicket.current = ticket;
    lastAsk.current = { answers: false, flyerKind };
    const attempt = session.begin("plan");
    setPlanReason("");
    setPlanFromAnswers(false);
    // From setup the button reads "Starting…" until the run is filed; from the
    // plan or a failed plan, the planning screen is up at once.
    if (screen === "setup") {
      setStarting(true);
    } else {
      setPlanSince(Date.now());
      setPhase("planning");
    }
    const outcome = await planPiece(
      PLAN_API,
      {
        type,
        brandId,
        brief: brief.trim(),
        facts: factsOf(details, type, ctx),
        paperSize: details.paperSize,
        pageCount: details.pageCount,
        run: draftRun.current,
        flyerKind,
      },
      () => {
        if (!attempt.current()) return;
        setStarting(false);
        setPlanSince((since) => (screen === "setup" ? Date.now() : since));
        setPhase("planning");
      },
    );
    if (planTicket.current === ticket) planTicket.current = null;
    // "Back to the brief", or the screen is gone: the late reply is ignored,
    // and so is its run.
    if (!attempt.current()) return;
    await showPlanOutcome(outcome, attempt.current);
  };

  // The questions on screen: the ones the run is waiting on — or, back from a
  // plan ("Answer these"), the ones it left out.
  const mode = questionsMode(run);
  const open = mode === "reopened" ? reopenedQuestions(asked, leftOutRows(run?.plan)) : openQuestions(run);
  const earlier = earlierAnswered(asked, open, answers);

  // "Plan my piece" and "Make it with what I gave": the same call, with or
  // without leave to plan around what is still missing.
  const sendAnswers = async (proceedWithGaps: boolean) => {
    if (!run || planTicket.current) return;
    if (!proceedWithGaps && !open.some((q) => isAnswered(answers, q))) {
      setAnswerProblem(COPY.questions.nothingAnswered);
      firstQuestion.current?.focus();
      return;
    }
    const everything = rememberQuestions(asked, open);
    // An answer that is a single fact — a date, a link — is a fact from now
    // on, so the saves that follow carry it rather than wipe it.
    setDetails((d) => detailsWithAnswers(d, everything, answers));
    const ticket = {};
    planTicket.current = ticket;
    lastAsk.current = { answers: true, proceedWithGaps };
    const attempt = session.begin("plan");
    setAsked(everything);
    setAnswerProblem(null);
    setPlanReason("");
    setPlanFromAnswers(true);
    setPlanSince(Date.now());
    setPhase("planning");
    const outcome = await answerPiece(PLAN_API, {
      run,
      answers: answersBody(everything, answers),
      proceedWithGaps,
    });
    if (planTicket.current === ticket) planTicket.current = null;
    if (!attempt.current()) return;
    await showPlanOutcome(outcome, attempt.current);
  };

  const changeAnswer = (key: string, value: string) => {
    setAnswers((a) => ({ ...a, [key]: value }));
    if (answerProblem) setAnswerProblem(null);
  };

  const backToBrief = () => {
    planTicket.current = null;
    // The plan call left behind may still land on its run; the next plan gets
    // a run of its own.
    draftRun.current = null;
    session.begin("plan");
    setStarting(false);
    setPhase("setup");
  };

  const editBrief = () => {
    if (touched.size > 0 && !window.confirm(COPY.plan.editBriefConfirm)) return;
    setPhase("setup");
  };

  const answerThese = () => {
    if (touched.size > 0 && !window.confirm(COPY.plan.answerTheseConfirm)) return;
    setAnswerProblem(null);
    setPhase("questions");
  };

  const retryPlan = () => {
    const last = lastAsk.current;
    // Answers go again to the same run only when that run is safe to plan
    // again. If the last request was cut, its plan may still be running there:
    // then a new run is planned instead, and the answers typed are kept here
    // for when it asks.
    if (last.answers && draftRun.current) void sendAnswers(last.proceedWithGaps);
    else void startPlan(last.answers ? undefined : last.flyerKind);
  };

  const kind = planKindOf(type, run?.plan);
  const changeKind = (next: string) => {
    if (next === kind) return;
    if (touched.size > 0 && !window.confirm(COPY.plan.kindConfirm)) return;
    void startPlan(next);
  };

  /* ----------------------------- plan review ---------------------------- */
  const changeSlot = (pageIndex: number, slotKey: string, value: string) => {
    const id = slotId(pageIndex, slotKey);
    setEdits((e) => ({ ...e, [id]: value }));
    setTouched((t) => (t.has(id) ? t : new Set(t).add(id)));
    // A refused slot's mark clears when its text changes.
    setMarks((m) => m.filter((x) => !(x.page_index === pageIndex && x.slot_key === slotKey)));
  };

  const addNeed = async (need: CreativeNeed, values: Record<string, string>) => {
    if (!run || !pages || needBusy !== null) return;
    const next = applyNeed(details, need.key, values);
    if (!next) return;
    const attempt = session.begin("save");
    setNeedBusy(need.key);
    try {
      // Pending edits go with it, and the reply's plan is the truth: the page
      // list and the image count are whatever it says.
      const reply = await creativeSavePlan(run.id, {
        pages: changedPages(pages, edits),
        facts: factsOf(next, type, ctx),
        ...(next.paperSize ? { paper_size: next.paperSize } : {}),
      });
      if (!attempt.current()) return;
      const replyPages = reviewPages(reply.plan);
      setDetails(next);
      // A page may have been added; marks keyed by page would then be wrong.
      if ((replyPages?.length ?? 0) !== pages.length) setTouched(new Set());
      setRun(reply);
      if (needGone(reply.plan, need.key)) {
        const landed = typeof need.page_index === "number" ? pageNumber(replyPages ?? [], need.page_index) : null;
        setAdded((lines) => [...lines, addedLine(landed)]);
      } else {
        setNeedProblems((p) => ({ ...p, [need.key]: COPY.plan.addNotPlaced }));
      }
    } catch (e) {
      if (!attempt.current()) return;
      const refused = refusedSlots(e);
      // A refused fact is text already typed on a page: it is marked there too.
      const typed = refused ? typedOnPages(refused) : [];
      if (typed.length) setMarks(typed);
      const message = refused
        ? addRefusedLine(type, refused, refused.map((mark) => pageNumber(pages, mark.page_index)))
        : `${COPY.plan.addFailed} ${refusalSentence(e, COPY.plan.saveFallback)}`;
      setNeedProblems((p) => ({ ...p, [need.key]: message }));
    } finally {
      if (attempt.current()) setNeedBusy(null);
    }
  };

  /* -------------------------------- making ------------------------------ */
  const settle = (outcome: MakeOutcome) => {
    const rec = press.current;
    if (!rec) return;
    switch (outcome.kind) {
      case "cannot_fit":
      case "fact_refused":
        press.current = null;
        setFresh(false);
        setMarks(outcome.kind === "cannot_fit" ? fitMarks(outcome.fits) : outcome.marks);
        setMarkFocus((n) => n + 1);
        setPhase("plan");
        return;
      case "not_saved":
        press.current = null;
        setFresh(false);
        setMakeProblem({ kind: "not_saved", reason: outcome.reason });
        setPhase("plan");
        return;
      case "not_started":
        press.current = null;
        setFresh(false);
        setRun(outcome.run);
        setMakeProblem({ kind: "not_started", reason: outcome.reason });
        setPhase(rec.from === "plan" ? "plan" : "follow");
        return;
      case "attached":
        setRun(outcome.run);
        setDropped(outcome.why === "dropped");
        setStillRunning(outcome.why === "in_progress");
        setFailedChecks(0);
        if (hasKnownState(outcome.run)) {
          press.current = null;
          setFresh(false);
          setPhase("follow");
        } else {
          // Accepted, but the reply names no state yet: stay on the making
          // screen until a status check does.
          rec.accepted = true;
        }
        return;
      case "unknown":
        rec.pending = outcome.pending;
        setFailedChecks(UNREACHABLE_AFTER_CHECKS);
        return;
    }
  };

  const make = (from: MadeFrom) => {
    if (!run || !gate.current) return;
    const before = run;
    const save = from === "plan" && pages
      ? {
          pages: changedPages(pages, edits),
          facts: factsOf(details, type, ctx),
          ...(details.paperSize ? { paper_size: details.paperSize } : {}),
        }
      : null;
    void pressOnce(
      gate.current,
      async (pressId) => {
        // The making screen replaces the button before the first network call.
        press.current = { before, pressId, accepted: false, from, pending: null, following: false };
        setPhase("making");
        // A new attempt starts with every page waiting. "Make it again" does
        // not: the pages on screen are the run's own until the server says a
        // new generation has begun.
        setFresh(from !== "stalled");
        setMarks([]);
        setMakeProblem(null);
        setDropped(false);
        setFailedChecks(0);
        setStillRunning(false);
        setQuietSince(Date.now());
        setDownloaded(false);
        setChangedSince(false);
        setOpenPage(null);
        const outcome = await makePiece(MAKE_API, { run: before, pressId, save });
        // Superseded by "Make it again", or the screen is gone.
        if (!alive.current || press.current?.pressId !== pressId) return;
        settle(outcome);
      },
      from === "stalled",
    );
  };

  // One status check came back. Read through a ref by the loop below, so it
  // always sees the press as it stands now.
  const onCheck = (read: CreativeRun) => {
    setFailedChecks(0);
    const rec = press.current;
    if (rec?.pending) {
      const pending = rec.pending;
      rec.pending = null;
      settle(afterGenerateRejected(pending, read));
      return;
    }
    if (rec && !rec.following) {
      // The press has not been answered. Only its own generation may take the
      // screen — a "failed" or "done" still on the run is an earlier attempt's.
      if (!checkShowsPress(rec, read)) return;
      rec.following = true;
      setFresh(false);
      setPhase("follow");
    }
    // A check that was already in flight must not undo a finished run.
    setRun((current) => (!press.current && current && hasEnded(current) ? current : read));
  };
  const onCheckRef = useRef(onCheck);
  useEffect(() => {
    onCheckRef.current = onCheck;
  });

  // Status checks run for as long as the making screen is up: past a dropped
  // request and past a failed check, until the server says done or failed.
  const runId = run?.id ?? null;
  const checking = keepChecking(screen) && runId !== null;
  useEffect(() => {
    if (!checking || !runId) return;
    let stop = false;
    const attempt = session.begin("check");
    void (async () => {
      while (!stop) {
        await sleep(CHECK_EVERY_MS);
        if (stop) return;
        try {
          const read = await creativeGet(runId, { signal: attempt.signal, timeoutMs: CHECK_TIMEOUT_MS });
          if (stop || !attempt.current()) return;
          onCheckRef.current(read);
        } catch {
          if (stop || !attempt.current()) return;
          setFailedChecks((n) => n + 1);
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [checking, runId, session]);

  // The quiet clock restarts whenever a page starts or lands.
  const mark = progressMark(run);
  useEffect(() => {
    setQuietSince(Date.now());
  }, [mark]);
  const notice = screen === "making" ? makingNotice(run, now - quietSince) : "none";

  const keepWaiting = () => {
    setQuietSince(Date.now());
    setStillRunning(false);
  };

  /* -------------------------------- result ------------------------------ */
  const tiles = useMemo(() => (run ? pageTiles(run, { fresh }) : []), [run, fresh]);
  const pdf = run ? pdfOf(run) : null;
  const filePaper = pdf?.paper_size;
  const planPaper = run?.plan?.paper_size;
  const paper: CreativePaperSize | null = isPaperSize(filePaper) ? filePaper
    : isPaperSize(planPaper) ? planPaper
      : details.paperSize;

  const download = async () => {
    if (!pdf) return;
    try {
      const url = await creativeArtifactBlob(pdf.url);
      const a = document.createElement("a");
      a.href = url;
      a.download = pdf.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFE_MS);
      setDownloaded(true);
      setChangedSince(false);
      onToast(COPY.result.downloaded(pdf.name));
    } catch (e) {
      onToast(describeFailure(e, COPY.result.downloadFailed), "error");
    }
  };

  const mayLeaveResult = (): boolean => {
    const question = leaveConfirm(type, leave);
    return !question || window.confirm(question);
  };

  const startNew = () => {
    if (!mayLeaveResult()) return;
    draftRun.current = null;
    press.current = null;
    setRun(null);
    setPhase("setup");
    setOpenPage(null);
    setTouched(new Set());
    setMarks([]);
    setAdded([]);
    setNeedProblems({});
    setMakeProblem(null);
    setBriefProblem(null);
    setAnswers({});
    setAsked([]);
    setAnswerProblem(null);
    setDetails(withKitWebsite({ ...emptyDetails(), paperSize: defaultPaper }, "", kitWebsite));
    onBriefChange("");
  };

  const planFromResult = () => {
    if (!mayLeaveResult()) return;
    setOpenPage(null);
    setMakeProblem(null);
    setPhase("plan");
  };

  const openEditor = (planIndex: number, pageNo: number, slotKey: string | null = null) => {
    const page = pages?.find((p) => p.index === planIndex);
    if (!page || pageUpdate.kind === "updating") return;
    const seeded = seedEdits([page]);
    setPageBase(seeded);
    setPageEdits(seeded);
    setPageTouched(new Set());
    setPageUpdate({ kind: "idle" });
    setOpenPage({ planIndex, pageNo });
    setPageFocus((f) => ({ key: slotKey, n: f.n + 1 }));
  };

  // The open page as it was last set: the plan's page with the words that are
  // on the made page now.
  const openBase = useMemo(() => {
    const page = openPage ? pages?.find((p) => p.index === openPage.planIndex) : undefined;
    if (!page) return null;
    return { ...page, slots: page.slots.map((s) => ({ ...s, value: pageBase[slotId(page.index, s.key)] ?? s.value })) };
  }, [pages, openPage, pageBase]);
  const pageChanges = openBase ? changedPages([openBase], pageEdits)[0] ?? null : null;

  const changePageSlot = (slotKey: string, value: string) => {
    if (!openBase) return;
    const id = slotId(openBase.index, slotKey);
    setPageEdits((e) => ({ ...e, [id]: value }));
    setPageTouched((t) => (t.has(id) ? t : new Set(t).add(id)));
    // A refusal or a result clears when the text changes.
    setPageUpdate((u) => {
      if (u.kind === "updating") return u;
      if (u.kind !== "refused") return { kind: "idle" };
      const left = u.marks.filter((mark) => mark.slot_key !== slotKey);
      return left.length ? { kind: "refused", marks: left } : { kind: "idle" };
    });
  };

  const updatePage = async () => {
    if (!run || !openBase || !pageChanges || pageUpdate.kind === "updating") return;
    const sent = pageEdits;
    const attempt = session.begin("page");
    setPageUpdate({ kind: "updating" });
    try {
      const reply = await creativeRenderPage(run.id, openBase.index, pageChanges.slots);
      // The page is set. If the reply is not the whole run, read the run; and
      // if that read fails, keep the one on screen — the page still updated,
      // and its preview is fetched again below.
      let next: CreativeRun | null = isRunReply(reply) ? reply : null;
      if (!next) {
        try {
          next = await creativeGet(run.id);
        } catch {
          next = null;
        }
      }
      if (!attempt.current()) return;
      if (next) setRun(next);
      setPageBase(sent);
      setThumbRev((n) => n + 1);
      setChangedSince(true);
      setPageUpdate({ kind: "done" });
    } catch (e) {
      if (!attempt.current()) return;
      const refused = refusedSlots(e);
      if (refused) {
        const here = refused.filter((mark) => mark.page_index === openBase.index);
        const shown = here.length ? here : refused;
        setPageUpdate({ kind: "refused", marks: shown });
        setPageFocus((f) => ({ key: shown[0].slot_key, n: f.n + 1 }));
      } else if (photosMissing(e)) {
        // Not something to try again: the piece has to be made again.
        setPageUpdate({ kind: "no_photos" });
      } else {
        setPageUpdate({ kind: "failed", reason: refusalSentence(e, COPY.editPage.fallback) });
      }
    }
  };

  /* ================================ SETUP ================================ */
  if (screen === "setup") {
    const off = switchedOff(type, meta);
    const toolDown = pdfToolDown(type, meta);
    const brandsLoading = brandsLoad.phase === "loading" && brands.length === 0;
    const brandsDown = brandsLoad.phase === "failed" && brands.length === 0;
    return (
      <div className="gdwrap gdwrap--idle">
        <form
          className="gdlaunch crea-setup crea-setup--piece"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void startPlan();
          }}
        >
          {off ? null : (
            <button type="button" className="gdminibtn" onClick={onBack}>
              <Icon name="arrow-left" size={14} /> {COPY.setup.back}
            </button>
          )}
          <h2 className="gdlaunch__title" tabIndex={-1} ref={heading}>{Piece}</h2>

          {awaitsTypeList(type, metaSettled) ? (
            <p className="crea-note" role="status">{COPY.loading}</p>
          ) : off ? (
            <>
              <p className="crea-note" role="status">{off.line}</p>
              <div className="crea-actions crea-actions--start">
                <Button type="button" variant="brand" size="sm" onClick={() => onOpenType(off.instead)}>
                  {off.insteadLabel}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={onBack}>
                  {COPY.setup.back}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="crea-note">{COPY.setup.story[type]}</p>

              {toolDown ? (
                <div className="crea-banner crea-banner--warn" role="alert">
                  <Icon name="triangle-alert" size={14} />
                  <span>{COPY.setup.toolDown(Piece)}</span>
                </div>
              ) : null}

              <div className="gdfield gdlaunch__field">
                <label className="gdfield__label" htmlFor="crea-brand">{COPY.setup.brand}</label>
                {brandsDown ? (
                  <p className="crea-note" role="alert">
                    {COPY.setup.brandsFailed} {brandsLoad.error ?? COPY.setup.brandsFailedNoReason}{" "}
                    <button type="button" className="crea-inline-btn" onClick={onRetryBrands}>{COPY.tryAgain}</button>
                  </p>
                ) : (
                  <select
                    id="crea-brand"
                    className="gdselect"
                    value={brandId ?? ""}
                    disabled={brandsLoading || starting}
                    aria-invalid={missingBrandName ? true : undefined}
                    aria-describedby={missingBrandName ? "crea-brand-note" : undefined}
                    onFocus={onRefreshBrands}
                    onChange={(e) => onBrandChange(e.target.value)}
                  >
                    {brandsLoading ? <option value="">{COPY.setup.brandsLoading}</option> : null}
                    {missingBrandName ? (
                      <option value={brandId ?? ""} disabled>{COPY.setup.brandGoneOption(missingBrandName)}</option>
                    ) : null}
                    {brands.map((b) => (
                      <option key={b.brand_id} value={b.brand_id}>{b.name}</option>
                    ))}
                  </select>
                )}
                {missingBrandName ? (
                  <p id="crea-brand-note" className="crea-slot__note" role="alert">
                    {COPY.setup.brandGone(missingBrandName)}
                  </p>
                ) : null}
              </div>

              <div className="gdfield gdlaunch__field">
                <label className="gdfield__label" htmlFor="crea-brief">{COPY.setup.briefLabel(piece)}</label>
                <textarea
                  id="crea-brief"
                  ref={briefField}
                  className="gdselect crea-textarea"
                  rows={TEXT_ROWS.brief}
                  maxLength={briefMax}
                  placeholder={COPY.setup.briefExample[type]}
                  value={brief}
                  disabled={starting}
                  aria-invalid={briefProblem ? true : undefined}
                  aria-describedby={briefProblem ? "crea-brief-problem" : undefined}
                  onChange={(e) => {
                    onBriefChange(e.target.value);
                    if (briefProblem) setBriefProblem(null);
                  }}
                />
                {briefProblem ? (
                  <p id="crea-brief-problem" className="crea-slot__note" role="alert">{briefProblem}</p>
                ) : null}
              </div>

              <DetailsSection
                type={type}
                details={details}
                ctx={ctx}
                disabled={starting}
                onChange={(next) => {
                  setDetails(next);
                  if (briefProblem) setBriefProblem(null);
                }}
              />

              <Fold id="crea-cant" label={COPY.setup.cantYet} open={cantOpen} onToggle={() => setCantOpen((v) => !v)}>
                <ul className="crea-cant">
                  {COPY.setup.cantYetItems(piece).map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </Fold>

              <Button
                type="submit"
                size="lg"
                variant="brand"
                fullWidth
                disabled={starting || toolDown || !brandId || !!missingBrandName}
              >
                {starting ? COPY.setup.starting : COPY.setup.plan(piece)}
              </Button>
              <p className="crea-hint">{COPY.setup.underPlan}</p>
            </>
          )}
        </form>
      </div>
    );
  }

  const shell = (body: ReactNode) => (
    <div className="gdwrap crea-wrap">
      <div className="crea-col">
        <Stepper at={stepIndex(screen) ?? 0} />
        {body}
      </div>
    </div>
  );

  /* =============================== PLANNING ============================== */
  if (screen === "planning") {
    const echo = briefEcho(brief);
    const cards = pages?.length ?? (PIECE_TRAITS[type].onePage ? 1 : details.pageCount ?? PLANNING_CARDS);
    return shell(
      <>
        <h2 className="crea-title" tabIndex={-1} ref={heading}>{COPY.planning.heading(piece)}</h2>
        <div className="crea-note" role="status">
          <p>{planFromAnswers ? COPY.planning.bodyAfterAnswers : COPY.planning.body}</p>
          {planningSlow(now - planSince) ? <p>{COPY.planning.slow}</p> : null}
        </div>
        {echo ? <p className="crea-note">{COPY.planning.echo(echo)}</p> : null}
        <div className="crea-pages" aria-hidden="true">
          {Array.from({ length: cards }, (_, i) => (
            <div key={i} className={paperClass(details.paperSize)}>
              <div className="crea-thumb--ph crea-paper__ph" />
            </div>
          ))}
        </div>
        <div className="crea-actions crea-actions--start">
          <Button type="button" variant="ghost" size="sm" onClick={backToBrief}>{COPY.planning.back}</Button>
        </div>
      </>,
    );
  }

  if (screen === "plan_failed") {
    return shell(
      <>
        <h2 className="crea-title crea-title--danger" tabIndex={-1} ref={heading}>{COPY.planFailed.heading}</h2>
        <div className="crea-banner crea-banner--danger crea-banner--stack" role="alert">
          <p>{planReason || COPY.planFailed.fallback}</p>
          <p>{COPY.planFailed.nothingMade}</p>
        </div>
        <div className="crea-actions crea-actions--start">
          <Button type="button" variant="brand" size="sm" onClick={retryPlan}>
            {COPY.planFailed.tryAgain}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setPhase("setup")}>
            {COPY.planFailed.editBrief}
          </Button>
        </div>
      </>,
    );
  }

  // Every screen past this point has a run.
  if (!run) return null;
  const plan = run.plan;

  /* ============================== QUESTIONS ============================== */
  if (screen === "questions") {
    // Asking is not a warning: the only status colour here is the "not
    // enough" line.
    const blank = blankLine(open, answers, mode);
    return shell(
      <>
        <h2 className="crea-title" tabIndex={-1} ref={heading}>{questionsHeading(type, mode, open.length)}</h2>
        {notEnoughMaterial(run) ? (
          <div className="crea-banner crea-banner--warn" role="alert">
            <Icon name="triangle-alert" size={14} />
            <span>{notEnoughLine(type)}</span>
          </div>
        ) : null}
        <p className="crea-note">{questionsStory(type, mode)}</p>

        <QuestionsList
          questions={open}
          answers={answers}
          idPrefix="crea-q"
          problem={answerProblem}
          onChange={changeAnswer}
          firstRef={(el) => {
            firstQuestion.current = el;
          }}
        />
        {blank ? <p className="crea-note" role="status">{blank}</p> : null}

        {earlier.length > 0 ? (
          <Fold
            id="crea-earlier"
            label={COPY.questions.earlier(earlier.length)}
            open={earlierOpen}
            onToggle={() => setEarlierOpen((v) => !v)}
          >
            <QuestionsList questions={earlier} answers={answers} idPrefix="crea-q-earlier" onChange={changeAnswer} />
          </Fold>
        ) : null}

        <div className="crea-actions crea-actions--start">
          <Button type="button" variant="brand" size="sm" onClick={() => void sendAnswers(false)}>
            {COPY.questions.plan(piece)}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => void sendAnswers(true)}>
            {COPY.questions.withGaps}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setPhase("setup")}>
            {COPY.questions.editBrief}
          </Button>
        </div>
        <p className="crea-hint">{COPY.questions.withGapsNote(piece)}</p>
      </>,
    );
  }

  /* ============================== PLAN REVIEW ============================ */
  if (screen === "plan") {
    if (!pages) {
      // The words cannot be read here, so the paid step is not offered.
      return shell(
        <>
          <h2 className="crea-title" tabIndex={-1} ref={heading}>{COPY.plan.headingUnread}</h2>
          <div className="crea-banner crea-banner--warn crea-banner--stack" role="alert">
            <p>{COPY.plan.unread}</p>
          </div>
          <div className="crea-actions crea-actions--start">
            <Button type="button" variant="ghost" size="sm" onClick={editBrief}>{COPY.plan.editBrief}</Button>
          </div>
        </>,
      );
    }
    const extras = openNeeds(plan);
    const leftOut = leftOutRows(plan);
    const leftOutSentence = planLeftOutLine(type, leftOut);
    const unplaced = copyNotPlaced(plan);
    const dropped = agentDropped(plan);
    const source = sourceLine(plan?.source);
    const kindLine = flyerKindLine(kind);
    const fewer = fewerPagesLine(details.pageCount, pages.length);
    const notSupplied = notSuppliedLine(leftOut, extras);
    const markedPages = marks
      .map((mark) => pageNumber(pages, mark.page_index))
      .filter((n): n is number => n !== null);
    const decisions = run.decision_log ?? [];
    const references = run.references ?? [];
    return shell(
      <>
        <h2 className="crea-title" tabIndex={-1} ref={heading}>{planHeading(pages.length)}</h2>
        <div className="crea-note">
          <p>{COPY.plan.story}</p>
          {source ? <p>{source}</p> : null}
          {fewer ? <p>{fewer}</p> : null}
        </div>

        {kindLine ? (
          <div className="crea-kind">
            <p className="crea-note">{kindLine}</p>
            <label className="gdfield__label" htmlFor="crea-kind">{COPY.plan.kindChange}</label>
            <select
              id="crea-kind"
              className="gdselect"
              value={kind ?? ""}
              disabled={needBusy !== null}
              onChange={(e) => changeKind(e.target.value)}
            >
              {FLYER_KINDS.map((k) => (
                <option key={k.key} value={k.key}>{k.label}</option>
              ))}
            </select>
          </div>
        ) : null}

        {unplaced.length > 0 ? (
          <div className="crea-banner crea-banner--warn crea-banner--stack" role="status">
            <p>{unplacedLine(unplaced.length)}</p>
            <ul>
              {unplaced.map((part, i) => (
                <li key={i}>{part}</li>
              ))}
            </ul>
            <p>{COPY.plan.unplacedHint}</p>
          </div>
        ) : null}

        {leftOutSentence ? (
          <div className="crea-banner crea-banner--warn crea-banner--stack">
            <h3 className="crea-card__h">{COPY.plan.leftOutTitle(leftOut.length)}</h3>
            <p>{leftOutSentence}</p>
            <Button type="button" variant="secondary" size="sm" disabled={needBusy !== null} onClick={answerThese}>
              {COPY.plan.answerThese}
            </Button>
          </div>
        ) : null}

        <NeedsList
          needs={extras}
          added={added}
          busyKey={needBusy}
          problems={needProblems}
          onAdd={(need, values) => void addNeed(need, values)}
          onClearProblem={(key) =>
            setNeedProblems((p) => {
              const rest = { ...p };
              delete rest[key];
              return rest;
            })
          }
        />

        {pages.map((page, at) => {
          const pageNo = at + 1;
          const pageMarks = markLines(marks.filter((mark) => mark.page_index === page.index), type, pageNo, "make");
          const picture = pictureLine(page.image);
          return (
            <section key={page.index} className="crea-card crea-pagecard" aria-labelledby={`crea-page-${page.index}`}>
              <h3 className="crea-card__h" id={`crea-page-${page.index}`}>{pageHeading(pageNo, page.title)}</h3>
              <PageCopyEditor
                page={page}
                edits={edits}
                touched={touched}
                idPrefix="crea-plan"
                disabled={needBusy !== null}
                marks={pageMarks}
                onChange={(key, value) => changeSlot(page.index, key, value)}
                fieldRef={(key, el) => {
                  const id = slotId(page.index, key);
                  if (el) slotFields.current.set(id, el);
                  else slotFields.current.delete(id);
                }}
              />
              {picture ? <p className="crea-pagecard__picture">{picture}</p> : null}
            </section>
          );
        })}

        <div className="crea-card crea-actionbar">
          {paperSizes.length > 0 && details.paperSize ? (
            <div className="gdfield">
              <label className="gdfield__label" htmlFor="crea-paper">{COPY.plan.paperSize}</label>
              <select
                id="crea-paper"
                className="gdselect"
                value={details.paperSize}
                onChange={(e) => {
                  const size = e.target.value;
                  if (isPaperSize(size)) setDetails((d) => ({ ...d, paperSize: size }));
                }}
              >
                {paperSizes.map((size) => (
                  <option key={size} value={size}>{PAPER_LABEL[size]}</option>
                ))}
              </select>
            </div>
          ) : null}
          <p className="crea-actionbar__cost">{costLine(type, plan?.image_count)}</p>
          {notSupplied ? <p className="crea-slot__note">{notSupplied}</p> : null}
          {marks.length > 0 ? <p className="crea-slot__note" role="alert">{marksSummary(marks, markedPages)}</p> : null}
          {makeProblem ? (
            <div className="crea-banner crea-banner--danger crea-banner--stack" role="alert">
              <p>
                {makeProblem.kind === "not_saved" ? COPY.plan.notSaved : COPY.plan.notStarted(piece)}{" "}
                {makeProblem.reason}
              </p>
              <button type="button" className="gdminibtn" onClick={() => make("plan")}>{COPY.plan.tryAgain}</button>
            </div>
          ) : null}
          <div className="crea-actions">
            <Button type="button" variant="ghost" size="sm" onClick={editBrief}>{COPY.plan.editBrief}</Button>
            <Button
              type="button"
              variant="brand"
              size="sm"
              disabled={needBusy !== null || pdfToolDown(type, meta)}
              onClick={() => make("plan")}
            >
              {COPY.plan.make(piece)}
            </Button>
          </div>
        </div>

        {/* The agent's own lines that nothing the person gave backs up. Shown
            apart from their copy and folded away: not theirs, not a warning,
            and nothing to paste. */}
        {dropped.length > 0 ? (
          <Fold
            id="crea-dropped"
            label={COPY.plan.agentDropped(dropped.length)}
            open={droppedOpen}
            onToggle={() => setDroppedOpen((v) => !v)}
          >
            <ul className="crea-cant">
              {dropped.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Fold>
        ) : null}

        <Fold
          id="crea-decided"
          label={COPY.plan.decided(decisions.length)}
          open={decidedOpen}
          onToggle={() => setDecidedOpen((v) => !v)}
        >
          <div className="crea-decided">
            {references.length > 0 ? (
              <div>
                <p className="crea-note">{COPY.plan.grounded(references.length)}</p>
                <div className="crea-refs">
                  {references.map((r) => (
                    <span key={r.id} className="crea-ref">{r.file_name}</span>
                  ))}
                </div>
              </div>
            ) : null}
            <ol className="crea-log">
              {decisions.map((d, i) => (
                <li key={i} className={"crea-log__item crea-log__item--" + d.source}>
                  <div className="crea-log__top">
                    <span className="crea-log__step">{d.step}</span>
                    <span className="crea-log__src">{d.source}</span>
                  </div>
                  <div className="crea-log__decision">{d.decision}</div>
                  <div className="crea-log__why">{d.rationale}</div>
                </li>
              ))}
            </ol>
          </div>
        </Fold>
      </>,
    );
  }

  /* ================================ MAKING =============================== */
  if (screen === "making") {
    const progress = progressLine(type, run, { fresh });
    const connection = connectionLine(type, connectionNote({ dropped, failedChecks }));
    return shell(
      <>
        <h2 className="crea-title" tabIndex={-1} ref={heading}>{COPY.making.heading(piece)}</h2>
        <div className="crea-note" role="status">
          {progress.line ? <p>{progress.line}</p> : null}
        </div>
        {/* Neutral on purpose: the run is still going, so neither of these is
            a failure, and neither is a toast that could be dismissed unread. */}
        {connection || stillRunning ? (
          <div className="crea-banner crea-banner--info crea-banner--stack" role="status">
            {connection ? <p>{connection}</p> : null}
            {stillRunning ? <p>{COPY.making.stillRunning}</p> : null}
          </div>
        ) : null}
        {progress.percent !== null ? (
          <div
            className="crea-progress"
            role="progressbar"
            aria-label={COPY.making.barLabel(piece)}
            aria-valuemin={0}
            aria-valuemax={PERCENT}
            aria-valuenow={progress.percent}
          >
            <div className="crea-progress__bar" style={{ width: `${progress.percent}%` }} />
          </div>
        ) : null}
        <PagePreviewGrid tiles={tiles} paper={paper} making rev={thumbRev} />
        {notice === "slow" ? (
          <div className="crea-banner crea-banner--warn" role="status">
            <Icon name="triangle-alert" size={14} />
            <span>{COPY.making.slow}</span>
          </div>
        ) : null}
        {/* Only when the server itself calls the run stale. A clock on this
            page never offers "Make it again": during a long but live
            generation that press would pay for the images twice. */}
        {notice === "stalled" ? (
          <div className="crea-banner crea-banner--warn crea-banner--stack" role="status">
            <p>{COPY.making.stalled}</p>
            <div className="crea-actions crea-actions--start">
              <Button type="button" variant="secondary" size="sm" onClick={keepWaiting}>{COPY.making.keepWaiting}</Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => make("stalled")}>
                {COPY.making.makeAgain}
              </Button>
            </div>
          </div>
        ) : null}
        <p className="crea-hint">{COPY.making.tabNote(piece)}</p>
      </>,
    );
  }

  if (screen === "make_failed") {
    return shell(
      <>
        <h2 className="crea-title crea-title--danger" tabIndex={-1} ref={heading}>
          {COPY.makeFailed.heading(piece)}
        </h2>
        <div className="crea-banner crea-banner--danger crea-banner--stack" role="alert">
          {run.progress?.reason ? <p>{run.progress.reason}</p> : null}
          <p>{failedLine(run)}</p>
          {makeProblem ? <p>{COPY.makeFailed.notStarted} {makeProblem.reason}</p> : null}
        </div>
        <div className="crea-actions crea-actions--start">
          <Button type="button" variant="brand" size="sm" onClick={() => make("failed")}>
            {COPY.makeFailed.tryAgain}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setMakeProblem(null);
              setPhase("plan");
            }}
          >
            {COPY.makeFailed.backToPlan}
          </Button>
        </div>
      </>,
    );
  }

  /* ================================ RESULT =============================== */
  const leftOut = leftOutItems(run);
  const leftOutSentence = leftOutLine(leftOut);
  const ownSection = ownSectionLine(type, leftOut);
  const standIn = standInSummary(tiles) ?? fileStandIn(pdf);
  const updating = pageUpdate.kind === "updating";
  const openTile: PageTile | null = openPage ? tiles.find((t) => t.pageNo === openPage.pageNo) ?? null : null;
  const openNo = openBase && openPage ? openPage.pageNo : null;
  const openMarks = markLines(pageUpdate.kind === "refused" ? pageUpdate.marks : [], type, openNo, "page");
  const hasPreviews = tiles.some((t) => t.previewUrl);
  const planPageOf = (tile: PageTile) =>
    tile.planIndex === null ? undefined : pages?.find((p) => p.index === tile.planIndex);
  // The rendered page a plan page is first seen on: where "Add" opens it.
  const pageNoOf = (planIndex: number) =>
    tiles.find((t) => t.planIndex === planIndex)?.pageNo ?? pageNumber(pages ?? [], planIndex);
  return shell(
    <>
      <h2 className="crea-title" tabIndex={-1} ref={heading}>
        <Icon name="check" size={16} className="crea-ready" /> {COPY.result.heading(piece)}
      </h2>
      <p className="crea-note">{resultSummary(run)}</p>

      {standIn ? (
        <div className="crea-banner crea-banner--warn crea-banner--stack" role="status">
          <p>{standIn}</p>
          <p>{standInRetryLine(type)}</p>
        </div>
      ) : null}

      {hasPreviews ? (
        <PagePreviewGrid
          tiles={tiles}
          paper={paper}
          rev={thumbRev}
          editDisabled={updating}
          canEdit={(tile) => (planPageOf(tile)?.slots.length ?? 0) > 0}
          onEdit={(tile) => {
            if (tile.planIndex !== null) openEditor(tile.planIndex, tile.pageNo);
          }}
        />
      ) : (
        <p className="crea-note">{COPY.result.noPreviews(piece)}</p>
      )}

      {openBase && openNo !== null ? (
        <section className="crea-card crea-pagecard" aria-labelledby="crea-edit-h">
          <h3 className="crea-card__h" id="crea-edit-h" tabIndex={-1} ref={editHeading}>
            {pageHeading(openNo, openBase.title)}
          </h3>
          <div className="crea-edit">
            <div className={paperClass(paper)}>
              {openTile?.previewUrl ? (
                <ArtifactThumb
                  art={{ url: openTile.previewUrl, name: COPY.result.preview(pageHeading(openNo, openBase.title)) }}
                  className="crea-paper__img"
                  rev={thumbRev}
                />
              ) : (
                <div className="crea-thumb--ph crea-paper__ph" aria-hidden="true" />
              )}
              {updating ? <div className="crea-paper__veil" role="status">{COPY.editPage.updating(openNo)}</div> : null}
            </div>
            <div className="crea-edit__side">
              <p className="crea-note">{COPY.editPage.note}</p>
              <PageCopyEditor
                page={openBase}
                edits={pageEdits}
                touched={pageTouched}
                idPrefix="crea-edit"
                disabled={updating}
                marks={openMarks}
                onChange={changePageSlot}
                fieldRef={(key, el) => {
                  if (el) pageFields.current.set(key, el);
                  else pageFields.current.delete(key);
                }}
              />
              {pageUpdate.kind === "done" ? (
                <p className="crea-note" role="status">{COPY.editPage.done(openNo)}</p>
              ) : null}
              {pageUpdate.kind === "no_photos" ? (
                <div className="crea-banner crea-banner--warn crea-banner--stack" role="alert">
                  <p>{COPY.editPage.photosMissing(piece)}</p>
                  <button type="button" className="gdminibtn" onClick={planFromResult}>{COPY.editPage.backToPlan}</button>
                </div>
              ) : null}
              {pageUpdate.kind === "failed" ? (
                <div className="crea-banner crea-banner--danger crea-banner--stack" role="alert">
                  <p>{COPY.editPage.failed(openNo)} {pageUpdate.reason}</p>
                  <button type="button" className="gdminibtn" onClick={() => void updatePage()}>{COPY.editPage.tryAgain}</button>
                </div>
              ) : null}
              <div className="crea-actions crea-actions--start">
                <Button
                  type="button"
                  variant="brand"
                  size="sm"
                  disabled={updating || !pageChanges || pageUpdate.kind === "no_photos"}
                  onClick={() => void updatePage()}
                >
                  {COPY.editPage.update}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={updating} onClick={() => setOpenPage(null)}>
                  {COPY.editPage.close}
                </Button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {leftOutSentence ? (
        <div className="crea-banner crea-banner--warn crea-banner--stack">
          <p>{leftOutSentence}</p>
          {leftOut.map((item) => {
            const target = item.pageIndex;
            const at = target === null ? null : pageNoOf(target);
            if (!item.canAdd || target === null || at === null) return null;
            return (
              <p key={item.key}>
                {item.label}{" "}
                <button
                  type="button"
                  className="gdminibtn"
                  disabled={updating}
                  onClick={() => openEditor(target, at, item.slotKey)}
                >
                  {COPY.result.add}<span className="crea-sr">, {item.label}</span>
                </button>
              </p>
            );
          })}
          {ownSection ? (
            <p>
              {ownSection}{" "}
              <button type="button" className="crea-inline-btn" disabled={updating} onClick={planFromResult}>
                {COPY.result.backToPlan}
              </button>
            </p>
          ) : null}
        </div>
      ) : null}

      <p className="crea-hint">{COPY.result.tabNote(piece)}</p>

      <Fold id="crea-about" label={COPY.result.about} open={aboutOpen} onToggle={() => setAboutOpen((v) => !v)}>
        <ul className="crea-cant">
          {COPY.result.aboutItems.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Fold>

      {pdf ? null : (
        <div className="crea-banner crea-banner--warn" role="alert">
          <Icon name="triangle-alert" size={14} />
          <span>{COPY.result.noPdf}</span>
        </div>
      )}
      <div className="crea-actions crea-actions--start">
        <Button type="button" variant="brand" size="sm" disabled={!pdf || updating} onClick={() => void download()}>
          {updating && openNo !== null ? COPY.editPage.updating(openNo) : COPY.result.download}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={updating} onClick={startNew}>
          {COPY.result.startNew}
        </Button>
      </div>
      {downloaded && changedSince ? <p className="crea-note" role="status">{COPY.result.changed}</p> : null}
    </>,
  );
}
