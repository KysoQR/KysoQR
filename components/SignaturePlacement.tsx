'use client';

import {
  type Dispatch,
  type SetStateAction,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
// pdf.js "legacy" build (library + worker below): the default build touches
// the global `Iterator` at load time, which Safari/iOS < 18.4 (and every
// in-app browser on those iPhones) doesn't have -- that crashed the whole
// page. The legacy build ships the needed polyfills.
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react';
import {
  clamp,
  fitField,
  makeAvailableField,
  type SignatureFieldProps,
  type VisibleBand,
} from '@/lib/domain/SignatureField';

if (!GlobalWorkerOptions.workerSrc) {
  GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
    import.meta.url
  ).toString();
}

/**
 * Ported from x-sign-web/src/components/SignaturePlacement.tsx originally;
 * rewritten this session to show every page stacked in one continuously
 * scrollable panel (was: one page at a time + "Trang trước"/"Trang sau"
 * buttons) -- matches how continuous-scroll document viewers (Google Docs,
 * Notion, PDF readers) behave. Pages are lazily rasterized as they scroll
 * near the viewport (IntersectionObserver), never all at once, so this
 * stays cheap regardless of document length. The "add signature box" action
 * targets whichever page is currently most visible while scrolling. A box
 * only ever moves by dragging it (or its resize handle): clicking the page
 * just deselects -- an earlier "the next click places the new box" mode was
 * removed (per explicit request), since a stray click would jump the box.
 *
 * Also supports manual +/- zoom (`zoomFactor`, independent of the
 * container-width auto-fit scale) -- zooming in makes rendered pages wider
 * than the stage; each page's wrapper gets an explicit pixel width
 * (`containerWidth * BASE_PAGE_SCALE * zoomFactor`) rather than `w-full` so its CSS
 * `aspect-ratio`-derived height keeps matching the (now wider) canvas
 * instead of clipping it.
 *
 * The page/zoom toolbar and "add signature box" button used to render
 * inside this component; they now render in SigningWizard.tsx's own toolbar
 * row (below the site header), so this component exposes its display state
 * via the `on*Change` callbacks below and its actions via `ref` (a plain
 * controlled-props API doesn't fit `addFieldToPage`/`scrollToPage`, which
 * depend on internal refs like `pageWrapperRefs`/`pageMetrics` that aren't
 * practical to lift up to the parent). The stage itself no longer clamps or
 * scrolls its own height -- it grows to its natural content height and
 * scrolls along with the rest of the page (see SigningWizard.tsx's single
 * page-level scroll).
 */
type SignaturePlacementProps = {
  file: File;
  fields: SignatureFieldProps[];
  onFieldsChange: Dispatch<SetStateAction<SignatureFieldProps[]>>;
  disabled?: boolean;
  onVisiblePageChange?: (page: number) => void;
  onPageCountChange?: (count: number | null) => void;
  /** Pages the PDF itself turns (`/Rotate` 90/180/270 -- typical of scans),
   * as page -> degrees; `{}` when none (or while loading). */
  onPageRotationsChange?: (rotations: Record<number, number>) => void;
  onZoomFactorChange?: (zoom: number) => void;
  onCanAddFieldChange?: (canAdd: boolean) => void;
  /** Height (px) of whatever sticks to the top of the viewport above the
   * pages (the wizard's header + toolbar). Excluded when deciding which page
   * is "visible", and used as the offset when jumping to a page. */
  topInset?: number;
  /** Height (px) of whatever floats over the bottom of the viewport (the
   * wizard's phone action bar). Like `topInset`, only used while the window
   * scrolls: that strip doesn't count as "visible", a dragged box keeps
   * auto-scrolling until it clears it, and a box released under it is
   * scrolled back into view. */
  bottomInset?: number;
  /** A toolbar floats over the stage's top edge (wide screens): extra room
   * above page 1 so it starts clear of it; scrolls away with the pages. */
  toolbarOverlay?: boolean;
  /** The element the pages scroll inside (the wizard's own PDF pane on
   * wide screens). `null`/omitted: the window scrolls, as on phones --
   * `topInset` then applies. With a scroll root, the visible area and
   * page jumps are measured against that element instead. */
  scrollRoot?: HTMLElement | null;
  /** Second line inside each box; defaults to "Signer approves in Cas ID" (`sign.fieldSubLabel`). */
  fieldSubLabel?: string;
  /** Per-box color + label (business workflow: one color per signer). A box
   * it returns null for keeps the default look. */
  fieldAppearance?: (field: SignatureFieldProps) => FieldAppearance | null;
};

export type FieldAppearance = {
  /** Any CSS color, e.g. "#2563eb". */
  color: string;
  /** Replaces "Signature #N" -- shown as "{label} · #N". */
  label: string;
  /** Replaces `fieldSubLabel` for this box. */
  subLabel?: string;
};

export type SignaturePlacementHandle = {
  zoomIn: () => void;
  zoomOut: () => void;
  /** `extra` is merged into the new box (e.g. the signer it belongs to);
   * moves/resizes keep it. */
  addField: (extra?: Record<string, unknown>) => void;
  goToPage: (page: number) => void;
  /** Select a box and scroll it into view (the wizard's field list). */
  focusField: (index: number) => void;
  /** Same as the box's own "Xoá" button. */
  removeField: (index: number) => void;
};

/**
 * 1-based number shown on each box, counted across the whole document
 * (page order, then creation order within a page) so it matches the
 * wizard's total "N ô ký" counter and its field list. Deliberately not by
 * on-page position: that would renumber boxes while one is being dragged
 * up or down. Returns `ordinals[fieldIndex]`.
 */
export function fieldOrdinals(fields: readonly SignatureFieldProps[]): number[] {
  const indexesByPage = new Map<number, number[]>();
  fields.forEach((field, index) => {
    const list = indexesByPage.get(field.page) ?? [];
    list.push(index);
    indexesByPage.set(field.page, list);
  });
  const ordinals: number[] = [];
  let next = 1;
  [...indexesByPage.keys()]
    .sort((a, b) => a - b)
    .forEach((page) => {
      for (const index of indexesByPage.get(page) ?? []) ordinals[index] = next++;
    });
  return ordinals;
}

type PageMetrics = { widthPx: number; heightPx: number };
type PdfPage = Awaited<ReturnType<PDFDocumentProxy['getPage']>>;
type PdfRenderTask = ReturnType<PdfPage['render']>;
type FieldEntry = { field: SignatureFieldProps; index: number };

const RENDER_ROOT_MARGIN = '800px 0px';
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
/** Dragging a box this close to the top/bottom of the visible PDF area
 * scrolls it, up to AUTO_SCROLL_MAX_PX per frame (faster nearer the edge). */
const AUTO_SCROLL_EDGE_PX = 56;
const AUTO_SCROLL_MAX_PX = 14;
/** Gap kept between a box scrolled back into view and the visible area's edge. */
const REVEAL_MARGIN_PX = 8;
/** 100% = the page fits the stage's inner width (see renderPage). */
const DEFAULT_ZOOM = 1;
/**
 * What "100%" means: a page this fraction of the stage width, so a page at
 * the default zoom leaves some grey around it instead of filling the whole
 * stage. The toolbar still labels it 100%; +/- zoom scales from here.
 */
const BASE_PAGE_SCALE = 0.9;

function SignaturePlacementInner(
  {
    file,
    fields,
    onFieldsChange,
    disabled,
    onVisiblePageChange,
    onPageCountChange,
    onPageRotationsChange,
    onZoomFactorChange,
    onCanAddFieldChange,
    topInset = 0,
    bottomInset = 0,
    toolbarOverlay = false,
    scrollRoot = null,
    fieldSubLabel,
    fieldAppearance,
  }: SignaturePlacementProps,
  ref: React.Ref<SignaturePlacementHandle>
) {
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** The pages inside the stage: what a pinch preview scales (the grey stage
   * itself keeps its size, so zooming out never shows the pane behind it). */
  const pagesRef = useRef<HTMLDivElement | null>(null);
  /** `scrollRoot` for the (mount-only) pinch listeners. */
  const scrollRootRef = useRef<HTMLElement | null>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const canvasRefs = useRef(new Map<number, HTMLCanvasElement>());
  const overlayRefs = useRef(new Map<number, HTMLDivElement>());
  const pageWrapperRefs = useRef(new Map<number, HTMLDivElement>());
  const renderTasksRef = useRef(new Map<number, PdfRenderTask>());
  const renderCallIdsRef = useRef(new Map<number, number>());
  const renderedPagesRef = useRef(new Set<number>());
  const suppressClickUntilRef = useRef(0);
  const endGestureRef = useRef<(() => void) | null>(null);
  const zoomFactorRef = useRef(DEFAULT_ZOOM);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [pageAspect, setPageAspect] = useState<Record<number, number>>({});
  const [pageRotations, setPageRotations] = useState<Record<number, number>>({});
  const [pageMetrics, setPageMetrics] = useState<Record<number, PageMetrics>>({});
  const [isDragging, setIsDragging] = useState(false);
  const [visiblePage, setVisiblePage] = useState(1);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [zoomFactor, setZoomFactor] = useState(DEFAULT_ZOOM);
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    zoomFactorRef.current = zoomFactor;
  }, [zoomFactor]);
  useEffect(() => {
    scrollRootRef.current = scrollRoot;
  }, [scrollRoot]);

  /** Where a trackpad pinch happened, so the point under the pointer stays
   * put: the page under it and the spot on that page (as fractions). */
  const pinchAnchorRef = useRef<{
    clientX: number;
    clientY: number;
    page: HTMLElement | null;
    fx: number;
    fy: number;
  } | null>(null);

  const fieldsByPage = useMemo(() => {
    const map = new Map<number, FieldEntry[]>();
    fields.forEach((field, index) => {
      const list = map.get(field.page) ?? [];
      list.push({ field, index });
      map.set(field.page, list);
    });
    return map;
  }, [fields]);

  // See fieldOrdinals: shared with the wizard's field list.
  const ordinalByIndex = useMemo(() => fieldOrdinals(fields), [fields]);

  const fieldsOnVisiblePage = useMemo(
    () => fieldsByPage.get(visiblePage) ?? [],
    [fieldsByPage, visiblePage]
  );

  const renderPage = useCallback(async (pageNumber: number) => {
    const callId = (renderCallIdsRef.current.get(pageNumber) ?? 0) + 1;
    renderCallIdsRef.current.set(pageNumber, callId);
    const priorTask = renderTasksRef.current.get(pageNumber);
    if (priorTask) {
      priorTask.cancel();
      try {
        await priorTask.promise;
      } catch {
        // Ignore cancellation errors
      } finally {
        if (renderTasksRef.current.get(pageNumber) === priorTask) {
          renderTasksRef.current.delete(pageNumber);
        }
      }
    }
    const pdf = pdfRef.current;
    const canvas = canvasRefs.current.get(pageNumber);
    const stage = stageRef.current;
    if (!pdf || !canvas || !stage) return;
    const page = await pdf.getPage(pageNumber);
    if (renderCallIdsRef.current.get(pageNumber) !== callId) return;

    const baseViewport = page.getViewport({ scale: 1 });
    // `clientWidth` includes the stage's own left/right padding, but the
    // page wrapper renders *inside* that padding -- fitting to the raw
    // clientWidth left the canvas ~16px wider than the actual available
    // space, which is exactly what a "100%" zoom showing a horizontal
    // scrollbar looked like. Subtract the real padding so 100% == no
    // horizontal overflow.
    const stageStyle = getComputedStyle(stage);
    const horizontalPadding =
      parseFloat(stageStyle.paddingLeft || '0') + parseFloat(stageStyle.paddingRight || '0');
    const stageWidth = stage.clientWidth - horizontalPadding || baseViewport.width;
    setContainerWidth((current) => (current === stageWidth ? current : stageWidth));
    const fitScale = stageWidth / baseViewport.width;
    const scale = Math.min(fitScale * BASE_PAGE_SCALE * zoomFactorRef.current, 5);
    const viewport = page.getViewport({ scale });
    // Drawn off screen, then copied in one go: resizing the visible canvas
    // clears it, so doing that before pdf.js finishes flashed the page blank
    // (and made it jump) on every zoom. Until the copy, the old bitmap just
    // stretches to the page's new size.
    const buffer = document.createElement('canvas');
    const context = buffer.getContext('2d');
    if (!context) return;

    // Render the bitmap at the screen's real pixel density (Retina = 2x):
    // a canvas sized only in CSS pixels gets upscaled by the browser and
    // looks blurry. Layout (style size, pageMetrics, field positions) stays
    // in CSS pixels. Capped so a high zoom on a dense screen never exceeds
    // iOS Safari's ~16.7M-pixel canvas limit (which renders blank instead).
    const MAX_CANVAS_PIXELS = 16_000_000;
    const ratio = Math.min(
      window.devicePixelRatio || 1,
      Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))
    );
    buffer.width = Math.floor(viewport.width * ratio);
    buffer.height = Math.floor(viewport.height * ratio);
    // No inline CSS size: the canvas fills its page wrapper (whose width is
    // stage × zoom, height from the page's aspect ratio).
    const renderTask = page.render({
      canvas: buffer,
      canvasContext: context,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
    });
    renderTasksRef.current.set(pageNumber, renderTask);
    try {
      await renderTask.promise;
    } catch (err) {
      const isCancelled =
        err instanceof Error &&
        (err.name === 'RenderingCancelledException' || err.message === 'Rendering cancelled');
      if (!isCancelled) throw err;
    } finally {
      if (renderTasksRef.current.get(pageNumber) === renderTask) {
        renderTasksRef.current.delete(pageNumber);
      }
    }
    if (renderCallIdsRef.current.get(pageNumber) !== callId) return;
    canvas.width = buffer.width;
    canvas.height = buffer.height;
    canvas.getContext('2d')?.drawImage(buffer, 0, 0);
    renderedPagesRef.current.add(pageNumber);
    setPageMetrics((current) => ({
      ...current,
      [pageNumber]: { widthPx: viewport.width, heightPx: viewport.height },
    }));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadPdf = async () => {
      setLoading(true);
      setError(null);
      setPageCount(null);
      setPageAspect({});
      setPageRotations({});
      setPageMetrics({});
      setVisiblePage(1);
      setSelectedIndex(null);
      setZoomFactor(DEFAULT_ZOOM);
      canvasRefs.current.clear();
      overlayRefs.current.clear();
      pageWrapperRefs.current.clear();
      renderedPagesRef.current.clear();
      try {
        const data = await file.arrayBuffer();
        void pdfRef.current?.cleanup();
        const task = getDocument({ data });
        const pdf = await task.promise;
        if (cancelled) {
          task.destroy();
          return;
        }
        pdfRef.current = pdf;
        setPageCount(pdf.numPages);

        // Cheap metadata-only pass (no rasterizing) so every page's wrapper
        // can reserve its correct height up front via CSS aspect-ratio --
        // avoids the scrollbar/layout jumping around as pages lazily render.
        const aspects: Record<number, number> = {};
        const rotations: Record<number, number> = {};
        await Promise.all(
          Array.from({ length: pdf.numPages }, async (_, i) => {
            const pageNumber = i + 1;
            const page = await pdf.getPage(pageNumber);
            const viewport = page.getViewport({ scale: 1 });
            aspects[pageNumber] = viewport.height / viewport.width;
            // The page's own /Rotate (pdf.js normalizes it to 0/90/180/270).
            const rotate = ((page.rotate % 360) + 360) % 360;
            if (rotate !== 0) rotations[pageNumber] = rotate;
          })
        );
        if (!cancelled) {
          setPageAspect(aspects);
          setPageRotations(rotations);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Unable to read PDF preview');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    loadPdf();
    const renderTasks = renderTasksRef.current;
    return () => {
      cancelled = true;
      for (const task of renderTasks.values()) task.cancel();
      renderTasks.clear();
      void pdfRef.current?.cleanup();
      pdfRef.current = null;
    };
  }, [file]);

  // Lazy-render pages as they scroll near the visible area: the wizard's
  // PDF pane when it scrolls on its own (`scrollRoot`, wide screens), else
  // the viewport (`root: null`, phones -- the page itself scrolls).
  useEffect(() => {
    if (!stageRef.current || !pageCount) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageNumber = Number((entry.target as HTMLElement).dataset.page);
          if (!pageNumber) continue;
          if (entry.isIntersecting && !renderedPagesRef.current.has(pageNumber)) {
            renderedPagesRef.current.add(pageNumber);
            renderPage(pageNumber);
          }
        }
      },
      { root: scrollRoot, rootMargin: RENDER_ROOT_MARGIN }
    );
    for (const el of pageWrapperRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [pageCount, renderPage, scrollRoot]);

  // Which page is "visible" (drives the page readout + the "Add signature position"
  // target page). Measured against the REAL visible area -- below the sticky
  // header/toolbar, inside the window. It used to reuse the lazy-render
  // observer above, whose 800px rootMargin made every short (landscape) page
  // count as 100% visible, so page 1 always won and the last page could
  // never become the current one.
  useEffect(() => {
    if (!pageCount) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const rootRect = scrollRoot?.getBoundingClientRect();
      const viewTop = rootRect ? rootRect.top : topInset;
      const viewBottom = rootRect ? rootRect.bottom : window.innerHeight - bottomInset;
      // Scrolled all the way down: the last page that shows at all is the
      // one being looked at, even if it can't fill most of the screen.
      const atBottom = scrollRoot
        ? scrollRoot.clientHeight + scrollRoot.scrollTop >= scrollRoot.scrollHeight - 2
        : window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      let bestPage = 0;
      let bestVisible = 0;
      for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
        const el = pageWrapperRefs.current.get(pageNumber);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const visible = Math.min(rect.bottom, viewBottom) - Math.max(rect.top, viewTop);
        if (visible <= 0) continue;
        if (atBottom || visible > bestVisible) {
          bestVisible = visible;
          bestPage = pageNumber;
        }
      }
      if (bestPage > 0) setVisiblePage((current) => (current === bestPage ? current : bestPage));
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    schedule();
    const scrollTarget: HTMLElement | Window = scrollRoot ?? window;
    scrollTarget.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      scrollTarget.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [pageCount, pageMetrics, zoomFactor, topInset, bottomInset, scrollRoot]);

  // The render scale is derived from container width (see renderPage above),
  // so already-rendered pages need re-rasterizing when the container resizes.
  useEffect(() => {
    if (!stageRef.current) return;
    // Width only: the stage also grows taller on every zoom, and re-drawing
    // all pages for that too drew each zoom twice.
    let lastWidth = stageRef.current.clientWidth;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (Math.abs(width - lastWidth) < 1) return;
      lastWidth = width;
      for (const pageNumber of renderedPagesRef.current) renderPage(pageNumber);
    });
    observer.observe(stageRef.current);
    return () => observer.disconnect();
  }, [renderPage]);

  // Re-rasterize every already-rendered page at the new zoom level. Skipped
  // on mount (nothing rendered yet at that point) via the empty-set check.
  useEffect(() => {
    if (renderedPagesRef.current.size === 0) return;
    for (const pageNumber of renderedPagesRef.current) renderPage(pageNumber);
  }, [zoomFactor, renderPage]);

  // Trackpad pinch (and Ctrl + mouse wheel) over the PDF zooms the PDF, not
  // the whole page: browsers send a pinch as a wheel event with ctrlKey set
  // (Chrome, Edge, Firefox) or as gesture events (Safari). While the fingers
  // move, the stage is only scaled visually (a CSS transform around the
  // pointer: no layout, no re-render); once they rest (PINCH_SETTLE_MS without
  // an event, or Safari's gestureend) the zoom is committed and the pages are
  // re-drawn once, sharp.
  useEffect(() => {
    const stage = stageRef.current;
    const pages = pagesRef.current;
    if (!stage || !pages) return;
    const PINCH_SETTLE_MS = 150;
    let pinch: {
      from: number;
      target: number;
      clientX: number;
      clientY: number;
      page: HTMLElement | null;
      fx: number;
      fy: number;
    } | null = null;
    const clearPreview = () => {
      pages.style.transform = '';
      pages.style.transformOrigin = '';
      pages.style.willChange = '';
    };
    let settleTimer = 0;

    const commit = () => {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
      if (!pinch) return;
      const { from, target, clientX, clientY, page, fx, fy } = pinch;
      pinch = null;
      const to = Math.round(target * 100) / 100;
      if (to === from) {
        clearPreview();
        return;
      }
      // The scale preview stays on until the new size is laid out: the layout
      // effect below drops it in the same frame (dropping it here showed the
      // old size for a frame -- the "jump" on release).
      pinchAnchorRef.current = { clientX, clientY, page, fx, fy };
      // The anchor scroll below is the only scroll correction: the browser's
      // own scroll anchoring would shift the view again on the new layout.
      setOverflowAnchor(scrollRootRef.current, 'none');
      zoomFactorRef.current = to;
      setZoomFactor(to);
    };
    const preview = (target: (from: number, current: number) => number, x: number, y: number) => {
      // The last commit isn't laid out yet: measuring now would anchor this
      // pinch on the old layout (and the layout effect would wipe its
      // preview). Skip the event -- the next one comes a frame later.
      if (!pinch && pinchAnchorRef.current) return;
      if (!pinch) {
        const rect = pages.getBoundingClientRect();
        const from = zoomFactorRef.current;
        const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-page]') ?? null;
        // Off the pages (the grey around them): anchor on the stage itself.
        const page = hit && stage.contains(hit) ? hit : pages;
        const pageRect = page?.getBoundingClientRect();
        pinch = {
          from,
          target: from,
          clientX: x,
          clientY: y,
          page,
          fx: pageRect && pageRect.width ? (x - pageRect.left) / pageRect.width : 0,
          fy: pageRect && pageRect.height ? (y - pageRect.top) / pageRect.height : 0,
        };
        pages.style.transformOrigin = `${x - rect.left}px ${y - rect.top}px`;
        pages.style.willChange = 'transform';
      }
      pinch.target = clamp(target(pinch.from, pinch.target), ZOOM_MIN, ZOOM_MAX);
      pages.style.transform = `scale(${pinch.target / pinch.from})`;
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(commit, PINCH_SETTLE_MS);
    };

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.01);
      preview((_, current) => current * factor, event.clientX, event.clientY);
    };
    type SafariGesture = Event & { scale: number; clientX: number; clientY: number };
    const onGesture = (event: Event) => {
      event.preventDefault();
      const gesture = event as SafariGesture;
      preview((from) => from * gesture.scale, gesture.clientX, gesture.clientY);
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      commit();
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('gesturestart', onGesture);
    stage.addEventListener('gesturechange', onGesture);
    stage.addEventListener('gestureend', onGestureEnd);
    return () => {
      window.clearTimeout(settleTimer);
      clearPreview();
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('gesturestart', onGesture);
      stage.removeEventListener('gesturechange', onGesture);
      stage.removeEventListener('gestureend', onGestureEnd);
    };
  }, []);

  // After a pinch zoom, in the same frame as the new layout: drop the scale
  // preview and scroll so the spot that was under the pointer is under it
  // again (measured on the real page, so gaps/padding that don't scale
  // can't drift it).
  useLayoutEffect(() => {
    const anchor = pinchAnchorRef.current;
    const stage = stageRef.current;
    if (!anchor || !stage) return;
    pinchAnchorRef.current = null;
    const pages = pagesRef.current;
    if (pages) {
      pages.style.transform = '';
      pages.style.transformOrigin = '';
      pages.style.willChange = '';
    }
    if (!anchor.page || !anchor.page.isConnected) {
      setOverflowAnchor(scrollRoot, '');
      return;
    }
    const rect = anchor.page.getBoundingClientRect();
    const dx = rect.left + anchor.fx * rect.width - anchor.clientX;
    const dy = rect.top + anchor.fy * rect.height - anchor.clientY;
    stage.scrollLeft += dx;
    if (scrollRoot) scrollRoot.scrollBy({ top: dy, behavior: 'instant' });
    else window.scrollBy({ top: dy, behavior: 'instant' });
    window.requestAnimationFrame(() => setOverflowAnchor(scrollRoot, ''));
  }, [zoomFactor, scrollRoot]);

  const updateField = useCallback(
    (index: number, next: SignatureFieldProps) => {
      onFieldsChange((current) => current.map((field, i) => (i === index ? next : field)));
    },
    [onFieldsChange]
  );

  // Safety net: the new box is placed inside the visible part of the page
  // (below), so normally nothing scrolls -- but if the layout shifts right
  // after adding (e.g. a pane resizing), it is brought back into view.
  const pendingScrollIndexRef = useRef<number | null>(null);

  /** The part of `pageNumber` currently on screen, as fractions of its
   * height -- measured against the same visible area as the "current page"
   * readout (the PDF pane on wide screens, else the window between
   * `topInset` and `bottomInset`). `undefined` if the page isn't laid out
   * or not in view. */
  const visibleBandOf = useCallback(
    (pageNumber: number): VisibleBand | undefined => {
      const el = pageWrapperRefs.current.get(pageNumber);
      if (!el) return undefined;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return undefined;
      const rootRect = scrollRoot?.getBoundingClientRect();
      const viewTop = rootRect ? rootRect.top : topInset;
      const viewBottom = rootRect ? rootRect.bottom : window.innerHeight - bottomInset;
      const top = (Math.max(rect.top, viewTop) - rect.top) / rect.height;
      const bottom = (Math.min(rect.bottom, viewBottom) - rect.top) / rect.height;
      return bottom > top ? { top, bottom } : undefined;
    },
    [scrollRoot, topInset, bottomInset]
  );

  /** Scrolls just enough for the whole box `index` to sit inside the same
   * visible area (with a small margin) -- e.g. after it was dropped half
   * under the phone's floating bar. A box already in view doesn't move it. */
  const revealField = useCallback(
    (index: number) => {
      const box = stageRef.current?.querySelector<HTMLElement>(`[data-field-index="${index}"]`);
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const rootRect = scrollRoot?.getBoundingClientRect();
      const viewTop = (rootRect ? rootRect.top : topInset) + REVEAL_MARGIN_PX;
      const viewBottom =
        (rootRect ? rootRect.bottom : window.innerHeight - bottomInset) - REVEAL_MARGIN_PX;
      let dy = 0;
      if (rect.bottom > viewBottom) dy = rect.bottom - viewBottom;
      // A box taller than the visible area shows its top.
      if (rect.top - dy < viewTop) dy = rect.top - viewTop;
      if (Math.abs(dy) < 1) return;
      if (scrollRoot) scrollRoot.scrollBy({ top: dy, behavior: 'smooth' });
      else window.scrollBy({ top: dy, behavior: 'smooth' });
    },
    [scrollRoot, topInset, bottomInset]
  );

  const addFieldToPage = useCallback(
    (extra?: Record<string, unknown>) => {
      const metrics = pageMetrics[visiblePage];
      if (disabled || !metrics) return;
      // Lands in the part of the page the user is looking at (not a fixed
      // slot near the page bottom, which made the view jump down).
      const placed = fitField(
        makeAvailableField(
          visiblePage,
          fieldsOnVisiblePage.map(({ field }) => field),
          visibleBandOf(visiblePage)
        ),
        metrics.widthPx / metrics.heightPx
      );
      const next: SignatureFieldProps = extra ? { ...extra, ...placed } : placed;
      onFieldsChange((current) => [...current, next]);
      setSelectedIndex(fields.length);
      pendingScrollIndexRef.current = fields.length;
    },
    [
      disabled,
      pageMetrics,
      visiblePage,
      fieldsOnVisiblePage,
      fields.length,
      onFieldsChange,
      visibleBandOf,
    ]
  );

  // Waits until the layout stops changing (each re-render updates
  // `containerWidth`/`pageMetrics`, re-running this effect and restarting the
  // timer), then makes sure the new box is in view. `nearest`: a box that is
  // already visible -- the normal case -- doesn't move the view at all.
  useEffect(() => {
    const index = pendingScrollIndexRef.current;
    if (index == null || !fields[index]) return;
    const id = window.setTimeout(() => {
      pendingScrollIndexRef.current = null;
      stageRef.current
        ?.querySelector(`[data-field-index="${index}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 250);
    return () => window.clearTimeout(id);
  }, [fields, pageMetrics, containerWidth]);

  const removeField = useCallback(
    (index: number) => {
      if (disabled) return;
      onFieldsChange((current) => current.filter((_, i) => i !== index));
      setSelectedIndex(null);
    },
    [disabled, onFieldsChange]
  );

  // Clicking the page (not a box) only deselects. Boxes move by drag only;
  // the click right after a drag/resize is swallowed (suppressClickUntil).
  const handlePageOverlayClick = useCallback(() => {
    if (disabled) return;
    if (Date.now() < suppressClickUntilRef.current) return;
    setSelectedIndex(null);
  }, [disabled]);

  const startGesture = useCallback(
    (event: React.PointerEvent<HTMLElement>, index: number, mode: 'move' | 'resize') => {
      const field = fields[index];
      const metrics = field ? pageMetrics[field.page] : undefined;
      const overlay = field ? overlayRefs.current.get(field.page) : undefined;
      if (disabled || !field || !metrics || !overlay) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClickUntilRef.current = Date.now() + 250;
      setSelectedIndex(index);
      setIsDragging(true);

      const pointerId = event.pointerId;
      const bounds = overlay.getBoundingClientRect();
      const grab =
        mode === 'move'
          ? {
              x: event.clientX - (bounds.left + field.xRatio * metrics.widthPx),
              y: event.clientY - (bounds.top + field.yRatio * metrics.heightPx),
            }
          : { x: 0, y: 0 };

      /** The page under `clientY` (its overlay and size), else the box's
       * current page -- so a box dragged past a page's edge lands on the next. */
      let currentPage = field.page;
      const pageAt = (clientY: number) => {
        for (const [pageNumber, el] of overlayRefs.current) {
          const size = pageMetrics[pageNumber];
          if (!size) continue;
          const rect = el.getBoundingClientRect();
          if (clientY >= rect.top && clientY <= rect.bottom) {
            return { pageNumber, el, size };
          }
        }
        const el = overlayRefs.current.get(currentPage);
        const size = pageMetrics[currentPage];
        return el && size ? { pageNumber: currentPage, el, size } : null;
      };

      const moveTo = (clientX: number, clientY: number) => {
        const target = pageAt(clientY);
        if (!target) return;
        currentPage = target.pageNumber;
        const live = target.el.getBoundingClientRect();
        // Pages can differ in size: the box is fitted to the one it is over.
        updateField(
          index,
          fitField(
            {
              ...field,
              page: target.pageNumber,
              xRatio: (clientX - live.left - grab.x) / target.size.widthPx,
              yRatio: (clientY - live.top - grab.y) / target.size.heightPx,
            },
            target.size.widthPx / target.size.heightPx
          )
        );
      };

      // Holding a box blocks touch scrolling (`touch-none`), so near the top
      // or bottom edge of the PDF's scroller the view scrolls by itself and
      // the box follows -- that is how it reaches the next page on a phone.
      let lastPointer: { x: number; y: number } | null = null;
      let autoScrollFrame = 0;
      let moved = false;
      const autoScrollStep = () => {
        autoScrollFrame = 0;
        if (!lastPointer) return;
        const root = scrollRootRef.current;
        const rootRect = root?.getBoundingClientRect();
        // Without a scroller the page scrolls; its sticky toolbar covers
        // `topInset` and, on phones, the floating action bar `bottomInset`
        // (so the view keeps going until a box clears the bar).
        const top = rootRect ? rootRect.top : topInset;
        const bottom = rootRect ? rootRect.bottom : window.innerHeight - bottomInset;
        const zone = AUTO_SCROLL_EDGE_PX;
        // The pointer can be past the edge (over the header or the bar):
        // full speed there, never faster.
        const speed = (depth: number) =>
          Math.min(AUTO_SCROLL_MAX_PX, Math.ceil((depth / zone) * AUTO_SCROLL_MAX_PX));
        let delta = 0;
        if (lastPointer.y < top + zone) delta = -speed(top + zone - lastPointer.y);
        else if (lastPointer.y > bottom - zone) delta = speed(lastPointer.y - (bottom - zone));
        // Only while there is more PDF to reveal: never scroll past the
        // last (or first) page into the rest of the screen.
        const stageRect = stageRef.current?.getBoundingClientRect();
        if (stageRect && delta > 0 && stageRect.bottom <= bottom) delta = 0;
        if (stageRect && delta < 0 && stageRect.top >= top) delta = 0;
        if (delta === 0) return;
        const before = root ? root.scrollTop : window.scrollY;
        (root ?? window).scrollBy({ top: delta, behavior: 'instant' });
        // Already at the end (no room left to scroll): stop instead of
        // re-running every frame; the next pointer move tries again.
        if ((root ? root.scrollTop : window.scrollY) === before) return;
        moveTo(lastPointer.x, lastPointer.y);
        autoScrollFrame = window.requestAnimationFrame(autoScrollStep);
      };

      const handleMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        moveEvent.preventDefault();
        moved = true;
        if (mode === 'move') {
          lastPointer = { x: moveEvent.clientX, y: moveEvent.clientY };
          moveTo(moveEvent.clientX, moveEvent.clientY);
          if (!autoScrollFrame) autoScrollFrame = window.requestAnimationFrame(autoScrollStep);
          return;
        }
        const live = overlay.getBoundingClientRect();
        // The top-left corner stays put: the box grows up to the page's edge.
        const right = Math.min((moveEvent.clientX - live.left) / metrics.widthPx, 1);
        const bottom = Math.min((moveEvent.clientY - live.top) / metrics.heightPx, 1);
        updateField(
          index,
          fitField(
            {
              ...field,
              widthRatio: right - field.xRatio,
              heightRatio: bottom - field.yRatio,
            },
            metrics.widthPx / metrics.heightPx
          )
        );
      };

      const endGesture = (endEvent?: Event) => {
        if (endEvent instanceof PointerEvent && endEvent.pointerId !== pointerId) return;
        setIsDragging(false);
        lastPointer = null;
        if (autoScrollFrame) window.cancelAnimationFrame(autoScrollFrame);
        autoScrollFrame = 0;
        suppressClickUntilRef.current = Date.now() + 250;
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', endGesture);
        window.removeEventListener('pointercancel', endGesture);
        window.removeEventListener('blur', endGesture);
        endGestureRef.current = null;
        // Let go with part of the box out of sight -- typically hanging under
        // the phone's floating bar -- bring it back in (after the last move
        // has rendered).
        if (moved) window.requestAnimationFrame(() => revealField(index));
      };

      endGestureRef.current = () => endGesture();
      window.addEventListener('pointermove', handleMove, { passive: false });
      window.addEventListener('pointerup', endGesture);
      window.addEventListener('pointercancel', endGesture);
      window.addEventListener('blur', endGesture);
    },
    [disabled, fields, pageMetrics, topInset, bottomInset, updateField, revealField]
  );

  useEffect(() => () => endGestureRef.current?.(), []);

  const scrollToPage = useCallback(
    (pageNumber: number) => {
      if (!pageCount) return;
      const safe = clamp(Math.trunc(pageNumber), 1, pageCount);
      const el = pageWrapperRefs.current.get(safe);
      if (!el) return;
      // Explicit vertical scroll (not scrollIntoView) so the page top lands
      // just below the sticky header/toolbar (window) or the pane's top
      // edge (scrollRoot), and the stage's own horizontal scroll position
      // is left alone.
      if (scrollRoot) {
        const top =
          el.getBoundingClientRect().top -
          scrollRoot.getBoundingClientRect().top +
          scrollRoot.scrollTop -
          8;
        scrollRoot.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        return;
      }
      const top = el.getBoundingClientRect().top + window.scrollY - topInset - 8;
      window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    },
    [pageCount, topInset, scrollRoot]
  );

  const zoomOut = useCallback(() => {
    setZoomFactor((z) => Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 100) / 100));
  }, []);

  const zoomIn = useCallback(() => {
    setZoomFactor((z) => Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 100) / 100));
  }, []);

  const registerWrapperRef = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) pageWrapperRefs.current.set(pageNumber, el);
    else pageWrapperRefs.current.delete(pageNumber);
  }, []);

  const registerCanvasRef = useCallback((pageNumber: number, el: HTMLCanvasElement | null) => {
    if (el) canvasRefs.current.set(pageNumber, el);
    else canvasRefs.current.delete(pageNumber);
  }, []);

  const registerOverlayRef = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) overlayRefs.current.set(pageNumber, el);
    else overlayRefs.current.delete(pageNumber);
  }, []);

  const pageNumbers = useMemo(
    () => (pageCount ? Array.from({ length: pageCount }, (_, i) => i + 1) : []),
    [pageCount]
  );

  // Mirror display state up to the parent, which now owns the toolbar UI
  // that shows/controls it (see the module comment).
  useEffect(() => {
    onVisiblePageChange?.(visiblePage);
  }, [visiblePage, onVisiblePageChange]);
  useEffect(() => {
    onPageCountChange?.(pageCount);
  }, [pageCount, onPageCountChange]);
  useEffect(() => {
    onPageRotationsChange?.(pageRotations);
  }, [pageRotations, onPageRotationsChange]);
  useEffect(() => {
    onZoomFactorChange?.(zoomFactor);
  }, [zoomFactor, onZoomFactorChange]);
  useEffect(() => {
    // No per-page cap any more: adding only needs the visible page rendered.
    const canAdd = !disabled && Boolean(pageMetrics[visiblePage]);
    onCanAddFieldChange?.(canAdd);
  }, [disabled, pageMetrics, visiblePage, onCanAddFieldChange]);

  useImperativeHandle(
    ref,
    () => ({
      zoomIn,
      zoomOut,
      addField: addFieldToPage,
      goToPage: scrollToPage,
      focusField: (index: number) => {
        if (!fields[index]) return;
        setSelectedIndex(index);
        const box = stageRef.current?.querySelector<HTMLElement>(`[data-field-index="${index}"]`);
        if (!box) return;
        if (scrollRoot) {
          // Only the PDF pane scrolls: `scrollIntoView` would also scroll the
          // window and pull the page footer up. Centered in the part of the
          // pane not covered by what sits over its bottom (its padding-bottom
          // reserves that room, e.g. the sign link page's action bar).
          const rootRect = scrollRoot.getBoundingClientRect();
          const boxRect = box.getBoundingClientRect();
          const covered = parseFloat(getComputedStyle(scrollRoot).paddingBottom) || 0;
          const visible = Math.max(0, scrollRoot.clientHeight - covered);
          const top =
            boxRect.top - rootRect.top + scrollRoot.scrollTop - (visible - boxRect.height) / 2;
          scrollRoot.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
          return;
        }
        box.scrollIntoView({ block: 'center', behavior: 'smooth' });
      },
      removeField,
    }),
    [zoomIn, zoomOut, addFieldToPage, scrollToPage, removeField, fields, scrollRoot]
  );

  return (
    <div className="space-y-2">
      {/* Only while the preview is loading -- the always-on "scroll to see
          pages" / "no field yet" lines and the "click where you want the
          box" hint were dropped (per explicit request) so the PDF is all
          this pane shows. */}
      {loading && <p className="text-xs italic text-gray-600">{t('sign.renderingPreview')}</p>}
      {error && <p className="text-xs text-red-600">{error}</p>}
      <div
        ref={stageRef}
        // Light gray stage (was near-black, which felt heavy next to the
        // light app UI) -- each white page gets a shadow + hairline ring
        // (PdfPageBlock) so its edges stay obvious against the stage,
        // especially once zoomed in, like light-mode PDF viewers do. Grows
        // to its natural height; the wizard's PDF pane (wide screens) or the
        // page (phones) does the vertical scrolling. `overflow-x-auto`:
        // zoomed past 100% a page is wider than the stage; scroll it
        // sideways here instead of letting it spill over the signer pane.
        className={`relative mx-auto w-full max-w-none overflow-x-auto rounded-xl [overflow-anchor:none] border border-border-subtle bg-gray-100 p-2 ${
          toolbarOverlay ? 'pt-14' : 'pt-5'
        }`}
      >
        <div ref={pagesRef} className="space-y-4">
          {pageNumbers.map((pageNumber) => (
            <PdfPageBlock
              key={pageNumber}
              pageNumber={pageNumber}
              aspect={pageAspect[pageNumber]}
              widthPx={containerWidth ? containerWidth * BASE_PAGE_SCALE * zoomFactor : undefined}
              metrics={pageMetrics[pageNumber]}
              fieldsHere={fieldsByPage.get(pageNumber) ?? []}
              ordinalByIndex={ordinalByIndex}
              selectedIndex={selectedIndex}
              isDragging={isDragging}
              disabled={disabled}
              registerWrapperRef={registerWrapperRef}
              registerCanvasRef={registerCanvasRef}
              registerOverlayRef={registerOverlayRef}
              onOverlayClick={handlePageOverlayClick}
              onFieldPointerDown={startGesture}
              onFieldSelect={setSelectedIndex}
              onFieldRemove={removeField}
              fieldSubLabel={fieldSubLabel ?? t('sign.fieldSubLabel')}
              fieldAppearance={fieldAppearance}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/** Turns the browser's scroll anchoring off ('none') or back on ('') on the
 * PDF's scroller (`scrollRoot`, else the page) around a pinch zoom's own
 * anchor scroll. */
function setOverflowAnchor(scrollRoot: HTMLElement | null, value: '' | 'none') {
  (scrollRoot ?? document.documentElement).style.overflowAnchor = value;
}

const SignaturePlacement = forwardRef(SignaturePlacementInner);
export default SignaturePlacement;

function PdfPageBlock({
  pageNumber,
  aspect,
  widthPx,
  metrics,
  fieldsHere,
  ordinalByIndex,
  selectedIndex,
  isDragging,
  disabled,
  registerWrapperRef,
  registerCanvasRef,
  registerOverlayRef,
  onOverlayClick,
  onFieldPointerDown,
  onFieldSelect,
  onFieldRemove,
  fieldSubLabel,
  fieldAppearance,
}: {
  pageNumber: number;
  aspect: number | undefined;
  /** Explicit pixel width = stage width × zoom -- lets the wrapper (and its
   * CSS `aspect-ratio`-derived height) grow past 100% when zoomed in, rather
   * than clipping the (wider) rendered canvas. Falls back to `w-full` via
   * the className below until the stage has been measured at least once. */
  widthPx: number | undefined;
  metrics: PageMetrics | undefined;
  fieldsHere: FieldEntry[];
  /** Document-wide 1-based number per field index (see `ordinalByIndex`). */
  ordinalByIndex: number[];
  selectedIndex: number | null;
  isDragging: boolean;
  disabled: boolean | undefined;
  registerWrapperRef: (pageNumber: number, el: HTMLDivElement | null) => void;
  registerCanvasRef: (pageNumber: number, el: HTMLCanvasElement | null) => void;
  registerOverlayRef: (pageNumber: number, el: HTMLDivElement | null) => void;
  onOverlayClick: () => void;
  onFieldPointerDown: (
    event: React.PointerEvent<HTMLElement>,
    index: number,
    mode: 'move' | 'resize'
  ) => void;
  onFieldSelect: (index: number) => void;
  onFieldRemove: (index: number) => void;
  fieldSubLabel: string;
  fieldAppearance?: (field: SignatureFieldProps) => FieldAppearance | null;
}) {
  const { t } = useTranslation();
  return (
    <div
      ref={(el) => registerWrapperRef(pageNumber, el)}
      data-page={pageNumber}
      className="relative mx-auto w-full bg-white shadow-md ring-1 ring-black/5"
      style={{
        aspectRatio: aspect ? `1 / ${aspect}` : undefined,
        width: widthPx,
      }}
    >
      <div className="relative h-full w-full" onClick={onOverlayClick}>
        <canvas
          ref={(el) => registerCanvasRef(pageNumber, el)}
          className="block h-full w-full select-none"
          aria-label={t('sign.aria.pdfPreview')}
        />
        {metrics && (
          <div
            ref={(el) => registerOverlayRef(pageNumber, el)}
            className="pointer-events-none absolute left-0 top-0"
            style={{
              width: metrics.widthPx,
              height: metrics.heightPx,
              // Mid-zoom (re-render pending) the page is already at its new
              // width: scale the boxes along with the stretched bitmap.
              ...(widthPx && Math.abs(widthPx - metrics.widthPx) > 0.5
                ? { transform: `scale(${widthPx / metrics.widthPx})`, transformOrigin: '0 0' }
                : {}),
            }}
          >
            {fieldsHere.map(({ field, index }) => {
              const box = {
                leftPx: field.xRatio * metrics.widthPx,
                topPx: field.yRatio * metrics.heightPx,
                widthPx: field.widthRatio * metrics.widthPx,
                heightPx: field.heightRatio * metrics.heightPx,
              };
              const isSelected = selectedIndex === index;
              const ordinal = ordinalByIndex[index] ?? index + 1;
              // Small boxes (min size, low zoom) only fit the icon + "#N".
              const compact = box.widthPx < 150 || box.heightPx < 44;
              // Near the top edge of the page, the toolbar goes below the
              // box instead so it isn't clipped by the page/canvas above.
              const toolbarBelow = box.topPx < 28;
              const look = fieldAppearance?.(field) ?? null;
              return (
                <div
                  key={`field-${index}`}
                  data-field-index={index}
                  role="button"
                  tabIndex={disabled ? -1 : 0}
                  aria-label={t('sign.aria.signaturePlacement')}
                  aria-pressed={isSelected}
                  data-field-label={look?.label}
                  className={`pointer-events-auto absolute left-0 top-0 touch-none rounded-md border-2 border-dashed transition-colors ${
                    look
                      ? isSelected
                        ? 'z-10 shadow-lg'
                        : ''
                      : // Near-opaque fill so the PDF text underneath doesn't
                        // bleed through and make the box's own label unreadable.
                        isSelected
                        ? 'z-10 border-primary bg-surface-soft-strong/95 shadow-lg shadow-primary/20'
                        : 'border-primary/70 bg-surface-soft/90 hover:border-primary hover:bg-surface-soft-strong/95'
                  } ${disabled ? 'cursor-not-allowed' : isDragging && isSelected ? 'cursor-grabbing' : 'cursor-grab'}`}
                  style={{
                    width: box.widthPx,
                    height: box.heightPx,
                    transform: `translate(${box.leftPx}px, ${box.topPx}px)`,
                    ...(look
                      ? {
                          borderColor: look.color,
                          // ~93% white over the signer's color: readable, still tinted.
                          backgroundColor: `color-mix(in srgb, ${look.color} ${isSelected ? 14 : 8}%, white)`,
                        }
                      : {}),
                  }}
                  onPointerDown={(event) => onFieldPointerDown(event, index, 'move')}
                  onClick={(event) => {
                    event.stopPropagation();
                    onFieldSelect(index);
                  }}
                >
                  <div
                    className="pointer-events-none flex h-full w-full flex-col items-center justify-center gap-0.5 overflow-hidden px-1 text-center text-primary-strong"
                    style={look ? { color: look.color } : undefined}
                  >
                    <span className="inline-flex max-w-full items-center gap-1 whitespace-nowrap text-xs font-semibold leading-tight">
                      <Icon icon="lucide:pen-line" className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        {compact
                          ? `#${ordinal}`
                          : look
                            ? `${look.label} · #${ordinal}`
                            : t('sign.fieldLabel', { n: ordinal })}
                      </span>
                    </span>
                    {!compact && (
                      <span className="whitespace-nowrap text-[10px] leading-tight opacity-70">
                        {look?.subLabel ?? fieldSubLabel}
                      </span>
                    )}
                  </div>
                  {!disabled && isSelected && (
                    // Toolbar riding on the selected box. The drag label has
                    // no handler of its own: its pointerdown bubbles to the
                    // box, so grabbing it moves the box like the box itself.
                    <div
                      className={`absolute left-0 flex w-max min-w-full items-center justify-between gap-2 ${
                        toolbarBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-primary px-1.5 py-0.5 text-[11px] font-semibold text-white shadow-sm">
                        <Icon icon="lucide:grip-vertical" className="h-3 w-3" />
                        {t('sign.dragToMove')}
                      </span>
                      <button
                        type="button"
                        aria-label={t('sign.removeField')}
                        title={t('sign.removeField')}
                        className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border border-red-500 bg-white px-1.5 py-0.5 text-[11px] font-semibold text-red-600 shadow-sm transition-colors hover:bg-red-600 hover:text-white"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onFieldRemove(index);
                        }}
                      >
                        <Icon icon="lucide:trash-2" className="h-3 w-3" />
                        {t('sign.removeFieldShort')}
                      </button>
                    </div>
                  )}
                  {!disabled && (
                    <div
                      role="presentation"
                      aria-hidden="true"
                      title={t('sign.aria.resizeField')}
                      className="absolute -bottom-1.5 -right-1.5 flex h-4 w-4 cursor-nwse-resize items-center justify-center rounded-sm border-2 border-white bg-primary text-white shadow-md hover:bg-primary-strong"
                      onPointerDown={(event) => onFieldPointerDown(event, index, 'resize')}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Icon
                        icon="lucide:move-diagonal-2"
                        className="pointer-events-none h-2.5 w-2.5"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
