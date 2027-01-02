import {
  type MouseEventHandler,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BiChevronLeft,
  BiChevronRight,
  BiCollapse,
  BiExpand,
  BiFullscreen,
  BiGridAlt,
  BiMoveHorizontal,
} from "react-icons/bi";
import { CgClose } from "react-icons/cg";
import { useSwipeable } from "react-swipeable";
import screenfull from "screenfull";
import styles from "./ComicViewer.module.css";

// `useLayoutEffect` warns when rendered on the server, and there is nothing to
// measure there anyway.
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The box the viewer lays its pages out in.
 *
 * `width` is the wrapper's own width, so the viewer fits whatever container it
 * is placed in: a sidebar, a modal, a column. It is measured with a
 * ResizeObserver, which also catches container changes that are not a window
 * resize.
 *
 * `height` is the viewport's. The wrapper sets its own height from it (see
 * `wrapperStyle`), so measuring the wrapper's height would feed back into
 * itself, and a parent whose height follows its content would do the same.
 *
 * Before the wrapper can be measured — on the first client render, or when
 * the element has no layout box (`display: none`, jsdom) — the width falls back
 * to the window's. Leaving it at zero made the first render look like a spread,
 * and `initialCurrentPage` was rounded down to an even page even when the
 * viewer went on to open a single view. Nothing is painted before
 * `isMounted`, so this cannot mismatch hydration.
 */
function useViewerSize(
  ref: { current: HTMLElement | null },
  isMounted: boolean,
) {
  const [size, setSize] = useState(() =>
    typeof window === "undefined"
      ? { width: 0, height: 0 }
      : { width: window.innerWidth, height: window.innerHeight },
  );
  useIsomorphicLayoutEffect(() => {
    if (!isMounted) return;
    const measure = () => {
      const measured = ref.current?.getBoundingClientRect().width ?? 0;
      const width = measured > 0 ? measured : window.innerWidth;
      const height = window.innerHeight;
      setSize((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height },
      );
    };
    measure();
    window.addEventListener("resize", measure);
    const el = ref.current;
    const observer =
      el && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measure)
        : undefined;
    if (el) observer?.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [isMounted, ref]);
  return size;
}

/**
 * Wrapper height, outside full screen and expansion: the viewport height
 * minus `VIEWPORT_MARGIN`, kept between `MIN_HEIGHT` and `MAX_HEIGHT`.
 *
 * - `VIEWPORT_MARGIN` leaves room for a site header above the viewer, so the
 *   controller at its bottom edge stays on screen without scrolling.
 * - `MAX_HEIGHT` stops the viewer from growing past a comfortable reading
 *   height on tall screens; "Expansion" lifts it.
 * - `MIN_HEIGHT` keeps a spread usable in a short window.
 */
const VIEWPORT_MARGIN = 95;
const MAX_HEIGHT = 840;
const MIN_HEIGHT = 440;

/**
 * Pages within this many turns of the current one, either way, are mounted
 * and fetched. The ones ahead are the preload: by the time the reader turns,
 * the image is already decoded. Pages further away are not fetched until the
 * reader gets near them.
 */
const EAGER_TURNS = 2;

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  ) {
    return true;
  }
  return (
    target.isContentEditable ||
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function useOnClickOutside(
  ref: { current: HTMLElement | null },
  handler: (event: MouseEvent | TouchEvent) => void,
) {
  useEffect(() => {
    const listener = (event: MouseEvent | TouchEvent) => {
      const el = ref.current;
      if (!el || el.contains(event.target as Node)) return;
      handler(event);
    };
    document.addEventListener("mousedown", listener);
    document.addEventListener("touchstart", listener);
    return () => {
      document.removeEventListener("mousedown", listener);
      document.removeEventListener("touchstart", listener);
    };
  }, [ref, handler]);
}

function PageImage({
  src,
  className,
  errorClassName,
  loadingClassName,
}: {
  src: string;
  className: string;
  errorClassName: string;
  loadingClassName: string;
}) {
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);

  const handleLoad = () => {
    setIsLoading(false);
  };

  const handleError = (_: SyntheticEvent<HTMLImageElement>) => {
    setIsLoading(false);
    setHasError(true);
  };

  if (hasError) {
    return <div className={errorClassName}>Failed to load image</div>;
  }

  return (
    <>
      {isLoading && (
        <div className={loadingClassName}>
          <div className={styles.spinner} />
        </div>
      )}
      <img
        src={src}
        alt=""
        decoding="async"
        className={className}
        style={{ opacity: isLoading ? 0 : 1 }}
        onLoad={handleLoad}
        onError={handleError}
      />
    </>
  );
}

/**
 * Keeps a piece of state that the consumer may or may not control.
 *
 * When `controlledValue` is `undefined` the state lives here and `onChange` is
 * a notification. When it is provided the state lives in the parent: nothing is
 * written locally and `onChange` becomes a request the parent is free to ignore.
 */
function useControllableState<T>(
  controlledValue: T | undefined,
  defaultValue: T,
  onChange?: (value: T) => void,
) {
  const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue);
  const isControlled = controlledValue !== undefined;
  const value = isControlled ? controlledValue : uncontrolledValue;

  // Read the latest value and callback through refs so the setter stays stable
  // even when the consumer passes an inline `onChange`.
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved =
        typeof next === "function"
          ? (next as (prev: T) => T)(valueRef.current)
          : next;
      if (resolved === valueRef.current) return;
      if (!isControlled) setUncontrolledValue(resolved);
      onChangeRef.current?.(resolved);
    },
    [isControlled],
  );

  return [value, setValue] as const;
}

export type PageRenderer = (props: { className: string }) => ReactNode;

/** The elements whose class name can be extended through `className`. */
export type ComicViewerClassNameKey =
  | "centerButton"
  | "closeButton"
  | "controller"
  | "expansionControlButton"
  | "fullScreenControlButton"
  | "img"
  | "mainController"
  | "nextNavigationButton"
  | "page"
  | "pageIndicator"
  | "pagesWrapper"
  | "prevNavigationButton"
  | "rangeInput"
  | "scaleController"
  | "showMoveControlButton"
  | "subController"
  | "thumbnailItem"
  | "thumbnailsContainer"
  | "thumbnailsControlButton"
  | "viewer"
  | "wrapper";

/**
 * Extra class names per element. The known keys complete in the editor; any
 * other string key is still accepted, as it was before the keys were listed.
 */
export type ComicViewerClassNames = Partial<
  Record<ComicViewerClassNameKey, string>
> & { [key: string]: string | undefined };

export type ComicViewerText = {
  /** Accessible name of the center button. Default "Center action". */
  centerAction?: string;
  /** Accessible name of the button that closes the thumbnails. Default "Close". */
  close?: string;
  /** Accessible name of the full screen close button. Default "Exit full screen". */
  exitFullScreen?: string;
  expansion?: string;
  fullScreen?: string;
  move?: string;
  /** Accessible name of the next page button. Default "Next page". */
  nextPage?: string;
  normal?: string;
  /** Accessible name of the page slider. Default "Page". */
  pageSlider?: string;
  /** Accessible name of the previous page button. Default "Previous page". */
  prevPage?: string;
  thumbnails?: string;
};

export type ComicViewerProps = {
  className?: ComicViewerClassNames;
  /** Controls the current page. Omit to let the viewer own it. */
  currentPage?: number;
  direction?: "ltr" | "rtl";
  initialCurrentPage?: number;
  initialIsExpansion?: boolean;
  /** Controls the expansion state. Omit to let the viewer own it. */
  isExpansion?: boolean;
  onChangeCurrentPage?: (currentPage: number) => void;
  onChangeExpansion?: (isExpansion: boolean) => void;
  onClickCenter?: MouseEventHandler<HTMLButtonElement>;
  /** Fired before moving forward. The move itself still goes through `onChangeCurrentPage`. */
  onTryMoveNextPage?: (nextPage: number) => void;
  /** Fired before moving back. The move itself still goes through `onChangeCurrentPage`. */
  onTryMovePrevPage?: (prevPage: number) => void;
  pages: Array<PageRenderer | ReactNode | string>;
  showPageIndicator?: boolean;
  switchingRatio?: number;
  text?: ComicViewerText;
};

export function ComicViewer({
  className,
  currentPage: currentPageProp,
  direction = "rtl",
  initialCurrentPage = 0,
  initialIsExpansion = false,
  isExpansion: isExpansionProp,
  onChangeCurrentPage,
  onChangeExpansion,
  onClickCenter,
  onTryMoveNextPage,
  onTryMovePrevPage,
  pages: pagesProp,
  showPageIndicator = false,
  switchingRatio = 1,
  text = {},
}: ComicViewerProps): ReactElement {
  const {
    centerAction: centerActionText = "Center action",
    close: closeText = "Close",
    exitFullScreen: exitFullScreenText = "Exit full screen",
    expansion: expansionText = "Expansion",
    fullScreen: fullScreenText = "Full screen",
    move: moveText = "Move",
    nextPage: nextPageText = "Next page",
    normal: normalText = "Normal",
    pageSlider: pageSliderText = "Page",
    prevPage: prevPageText = "Previous page",
    thumbnails: thumbnailsText = "Thumbnails",
  } = text;

  const isRtl = direction === "rtl";
  const [isMounted, setIsMounted] = useState(false);
  useEffect(() => {
    setIsMounted(true);
  }, []);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const { width, height } = useViewerSize(wrapperRef, isMounted);
  const isSingleView = height > width * switchingRatio;
  const pageWidth = isSingleView ? width : width / 2;

  // State
  const [isExpansion, setIsExpansion] = useControllableState(
    isExpansionProp,
    initialIsExpansion,
    onChangeExpansion,
  );
  const [currentPage, setCurrentPage] = useControllableState(
    currentPageProp,
    isSingleView ? initialCurrentPage : Math.floor(initialCurrentPage / 2) * 2,
    onChangeCurrentPage,
  );
  const [showMove, setShowMove] = useState(false);
  const [switchingFullScreen, setSwitchingFullScreen] = useState(false);
  const [prevIsExpansion, setPrevIsExpansion] = useState<boolean | undefined>();
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [showUI, setShowUI] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [zoomPosition, setZoomPosition] = useState({ x: 0, y: 0 });
  const [showThumbnails, setShowThumbnails] = useState(false);

  // Refs
  const prevIsSingleView = useRef(isSingleView);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(
    null,
  );
  const thumbnailsRef = useRef<HTMLDivElement>(null);
  const thumbnailsCloseRef = useRef<HTMLButtonElement>(null);
  const thumbnailsTitleId = useId();

  // Fullscreen handlers
  const enterFullScreen = useCallback(() => {
    if (screenfull.isEnabled && wrapperRef.current) {
      screenfull.request(wrapperRef.current);
    }
  }, []);

  const exitFullScreen = useCallback(() => {
    if (screenfull.isEnabled) {
      screenfull.exit();
    }
  }, []);

  // Listen for fullscreen changes
  useEffect(() => {
    if (!screenfull.isEnabled) return;

    const handleChange = () => {
      setIsFullScreen(screenfull.isFullscreen);
    };

    screenfull.on("change", handleChange);
    return () => {
      screenfull.off("change", handleChange);
    };
  }, []);

  // Pages
  const pages = useMemo(() => {
    if (isRtl) return pagesProp;
    const reversed = [...pagesProp].reverse();
    if (isSingleView || reversed.length % 2 === 0) return reversed;
    return [null, ...reversed];
  }, [isRtl, pagesProp, isSingleView]);

  // Navigation
  const canGoNext = isSingleView
    ? currentPage < pages.length - 1
    : currentPage < pages.length - 2;
  const canGoPrev = currentPage > 0;
  const step = isSingleView ? 1 : 2;

  const goNext = useCallback(() => {
    if (!canGoNext) return;
    setSwitchingFullScreen(false);
    onTryMoveNextPage?.(currentPage + step);
    setCurrentPage(currentPage + step);
  }, [canGoNext, currentPage, step, setCurrentPage, onTryMoveNextPage]);

  const goPrev = useCallback(() => {
    if (!canGoPrev) return;
    setSwitchingFullScreen(false);
    onTryMovePrevPage?.(currentPage - step);
    setCurrentPage(currentPage - step);
  }, [canGoPrev, currentPage, step, setCurrentPage, onTryMovePrevPage]);

  // Swipe handlers (RTL: left=prev, right=next / LTR: left=next, right=prev)
  const { ref: swipeRef, ...swipeHandlers } = useSwipeable({
    onSwipedLeft: isZoomed ? undefined : isRtl ? goPrev : goNext,
    onSwipedRight: isZoomed ? undefined : isRtl ? goNext : goPrev,
    onTap: ({ event }) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("button, input, aside, [role='dialog']")) return;

      const now = Date.now();
      const touch = (event as TouchEvent).changedTouches?.[0];
      const clientX = touch?.clientX ?? (event as MouseEvent).clientX;
      const clientY = touch?.clientY ?? (event as MouseEvent).clientY;

      const lastTap = lastTapRef.current;
      const isDoubleTap =
        lastTap &&
        now - lastTap.time < 300 &&
        Math.abs(clientX - lastTap.x) < 30 &&
        Math.abs(clientY - lastTap.y) < 30;

      if (isDoubleTap) {
        // Double tap: toggle zoom
        lastTapRef.current = null;
        if (isZoomed) {
          setIsZoomed(false);
        } else {
          const rect = wrapperRef.current?.getBoundingClientRect();
          if (rect) {
            const x = ((clientX - rect.left) / rect.width) * 100;
            const y = ((clientY - rect.top) / rect.height) * 100;
            setZoomPosition({ x, y });
          }
          setIsZoomed(true);
          setShowUI(false);
        }
      } else {
        // Single tap: toggle UI (with delay to check for double tap)
        lastTapRef.current = { time: now, x: clientX, y: clientY };
        if (isZoomed) {
          setIsZoomed(false);
        } else {
          setShowUI((prev) => !prev);
        }
      }
    },
  });

  // Outside click for move slider and thumbnails
  const moveSliderRef = useRef<HTMLDivElement>(null);
  useOnClickOutside(moveSliderRef, () => setShowMove(false));
  useOnClickOutside(thumbnailsRef, () => setShowThumbnails(false));

  // Handle range input
  const handleRangeChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = parseInt(e.target.value, 10);
      setSwitchingFullScreen(false);
      setCurrentPage(isSingleView ? value - 1 : (value - 1) * 2);
    },
    [isSingleView, setCurrentPage],
  );

  // Handle thumbnail click
  const handleThumbnailClick = useCallback(
    (index: number) => {
      setSwitchingFullScreen(false);
      setCurrentPage(isSingleView ? index : Math.floor(index / 2) * 2);
      setShowThumbnails(false);
    },
    [isSingleView, setCurrentPage],
  );

  // Fullscreen sync for expansion state
  useEffect(() => {
    if (!isFullScreen) {
      if (typeof prevIsExpansion === "boolean") {
        setIsExpansion(prevIsExpansion);
        setPrevIsExpansion(undefined);
      }
    } else if (prevIsExpansion === undefined) {
      setPrevIsExpansion(isExpansion);
      setIsExpansion(true);
    }
  }, [isFullScreen, isExpansion, prevIsExpansion, setIsExpansion]);

  // Adjust currentPage when switching between single/double view
  useEffect(() => {
    if (prevIsSingleView.current !== isSingleView && !isSingleView) {
      setCurrentPage((prev) => Math.floor(prev / 2) * 2);
    }
    prevIsSingleView.current = isSingleView;
  }, [isSingleView, setCurrentPage]);

  // Keyboard navigation. It listens on the window so that a viewer filling the
  // page needs no focus, but leaves keys alone while the reader is typing
  // elsewhere on the page or using a shortcut.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (isEditableTarget(e.target)) return;
      if (showThumbnails) {
        if (e.key === "Escape") setShowThumbnails(false);
        return;
      }
      if (e.key === "ArrowLeft") {
        isRtl ? goNext() : goPrev();
      } else if (e.key === "ArrowRight") {
        isRtl ? goPrev() : goNext();
      } else if (e.key === "Escape" && isFullScreen) {
        exitFullScreen();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isRtl, goNext, goPrev, isFullScreen, exitFullScreen, showThumbnails]);

  // Thumbnails dialog: move focus in on open, give it back on close.
  useEffect(() => {
    if (!showThumbnails) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    thumbnailsCloseRef.current?.focus();
    return () => {
      previous?.focus();
    };
  }, [showThumbnails]);

  // Keep Tab inside the thumbnails dialog while it is open.
  const handleThumbnailsKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "Tab") return;
      const focusables =
        e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [],
  );

  // Which pages to fetch. `currentPage` counts in reading order in both
  // directions, while `pages` is reversed in LTR, so an index into `pages` has
  // to be turned back into reading order before it is compared. Image pages
  // that have been near once stay mounted, so turning back never shows the
  // spinner again.
  const fetchedSrcs = useRef(new Set<string>()).current;
  const eagerFrom = currentPage - EAGER_TURNS * step;
  const eagerTo = currentPage + step + EAGER_TURNS * step;
  const shouldMountPage = (page: unknown, index: number) => {
    if (typeof page !== "string") return true;
    const readingIndex = isRtl ? index : pages.length - 1 - index;
    if (readingIndex >= eagerFrom && readingIndex < eagerTo) {
      fetchedSrcs.add(page);
    }
    return fetchedSrcs.has(page);
  };

  // Reset zoom when page changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentPage is what triggers the reset
  useEffect(() => {
    setIsZoomed(false);
  }, [currentPage]);

  // `onChangeCurrentPage` / `onChangeExpansion` are fired by the state setters
  // themselves, so that they also reach the parent while the value is
  // controlled from the outside.

  // Computed values
  const rangeMax = isSingleView ? pages.length : Math.ceil(pages.length / 2);
  const rangeValue = isSingleView
    ? currentPage + 1
    : Math.floor(currentPage / 2) + 1;

  const hideController = isFullScreen || !showUI;
  const wrapperStyle: React.CSSProperties = {
    gridTemplate: `1fr ${hideController ? "0" : "40px"} / 1fr`,
    height: isFullScreen
      ? "100vh"
      : `${height - (isExpansion ? 0 : VIEWPORT_MARGIN)}px`,
    maxHeight: isFullScreen
      ? "100vh"
      : `${isExpansion ? height : MAX_HEIGHT}px`,
    minHeight: isFullScreen ? "100vh" : `${isExpansion ? 0 : MIN_HEIGHT}px`,
  };

  const pagesWrapperStyle: React.CSSProperties = {
    transform: isZoomed
      ? `scale(2) translateX(${
          isRtl
            ? currentPage * pageWidth
            : (pages.length - (isSingleView ? 1 : 2) - currentPage) * pageWidth
        }px)`
      : `translateX(${
          isRtl
            ? currentPage * pageWidth
            : (pages.length - (isSingleView ? 1 : 2) - currentPage) * pageWidth
        }px)`,
    transformOrigin: isZoomed
      ? `${zoomPosition.x}% ${zoomPosition.y}%`
      : "center",
    transition: switchingFullScreen ? "0ms" : "250ms",
  };

  // Avoid hydration mismatches: render nothing until window measurements are
  // available on the client. The viewer's layout depends on viewport size
  // (single vs double page, indicator total, etc.), which differs between
  // SSR (0×0) and the real client viewport.
  if (!isMounted) {
    return <div className={`${styles.wrapper} ${className?.wrapper ?? ""}`} />;
  }

  return (
    <div
      ref={(el) => {
        wrapperRef.current = el;
        swipeRef(el);
      }}
      className={`${styles.wrapper} ${className?.wrapper ?? ""}`}
      style={wrapperStyle}
      {...swipeHandlers}
    >
      <div className={`${styles.viewer} ${className?.viewer ?? ""}`}>
        <div
          className={`${styles.pagesWrapper} ${className?.pagesWrapper ?? ""}`}
          style={pagesWrapperStyle}
        >
          {pages.map((page, index) => {
            const imgClassName = `${styles.img} ${
              isSingleView
                ? styles.imgSingle
                : index % 2 === 0
                  ? styles.imgOdd
                  : styles.imgEven
            } ${className?.img ?? ""}`;

            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: a page has no id of its own
                key={index}
                className={`${styles.page} ${className?.page ?? ""}`}
                style={{ width: pageWidth }}
              >
                {typeof page === "string"
                  ? shouldMountPage(page, index) && (
                      <PageImage
                        src={page}
                        className={imgClassName}
                        errorClassName={styles.imgError}
                        loadingClassName={styles.imgLoading}
                      />
                    )
                  : typeof page === "function"
                    ? (page as PageRenderer)({ className: imgClassName })
                    : page}
              </div>
            );
          })}
        </div>

        {canGoNext && (
          <button
            type="button"
            aria-label={nextPageText}
            className={`${styles.navigationButton} ${
              isRtl
                ? styles.navigationButtonNext
                : styles.navigationButtonNextLtr
            } ${className?.nextNavigationButton ?? ""}`}
            onClick={goNext}
          >
            {isRtl ? (
              <BiChevronLeft className={styles.navigationIcon} />
            ) : (
              <BiChevronRight className={styles.navigationIcon} />
            )}
          </button>
        )}

        {onClickCenter && (
          <button
            type="button"
            aria-label={centerActionText}
            className={`${styles.centerButton} ${
              className?.centerButton ?? ""
            }`}
            onClick={onClickCenter}
          />
        )}

        {canGoPrev && (
          <button
            type="button"
            aria-label={prevPageText}
            className={`${styles.navigationButton} ${
              isRtl
                ? styles.navigationButtonPrev
                : styles.navigationButtonPrevLtr
            } ${className?.prevNavigationButton ?? ""}`}
            onClick={goPrev}
          >
            {isRtl ? (
              <BiChevronRight className={styles.navigationIcon} />
            ) : (
              <BiChevronLeft className={styles.navigationIcon} />
            )}
          </button>
        )}

        {showPageIndicator && showUI && (
          <div
            className={`${styles.pageIndicator} ${
              className?.pageIndicator ?? ""
            }`}
          >
            {rangeValue} / {rangeMax}
          </div>
        )}
      </div>

      {isFullScreen
        ? showUI && (
            <button
              aria-label={exitFullScreenText}
              className={`${styles.closeButton} ${className?.closeButton ?? ""}`}
              onClick={() => {
                setSwitchingFullScreen(true);
                exitFullScreen();
              }}
              type="button"
            >
              <CgClose color="#fff" size={36} />
            </button>
          )
        : showUI && (
            <aside
              className={`${styles.controller} ${className?.controller ?? ""}`}
            >
              {showMove ? (
                <div
                  ref={moveSliderRef}
                  className={`${styles.subController} ${
                    className?.subController ?? ""
                  }`}
                >
                  <input
                    aria-label={pageSliderText}
                    type="range"
                    min={1}
                    max={rangeMax}
                    step={1}
                    value={rangeValue}
                    onChange={handleRangeChange}
                    className={`${styles.rangeInput} ${
                      isRtl ? styles.rangeInputRtl : ""
                    } ${className?.rangeInput ?? ""}`}
                  />
                </div>
              ) : (
                <div
                  className={`${styles.mainController} ${
                    className?.mainController ?? ""
                  }`}
                >
                  <div
                    className={`${styles.scaleController} ${
                      className?.scaleController ?? ""
                    }`}
                  >
                    <button
                      className={`${styles.controlButton} ${
                        className?.expansionControlButton ?? ""
                      }`}
                      onClick={() => setIsExpansion((prev) => !prev)}
                      type="button"
                    >
                      {isExpansion ? (
                        <BiCollapse color="#fff" size={24} />
                      ) : (
                        <BiExpand color="#fff" size={24} />
                      )}
                      {isExpansion ? normalText : expansionText}
                    </button>

                    {screenfull.isEnabled && (
                      <button
                        className={`${styles.controlButton} ${
                          className?.fullScreenControlButton ?? ""
                        }`}
                        onClick={() => {
                          setSwitchingFullScreen(true);
                          enterFullScreen();
                        }}
                        type="button"
                      >
                        <BiFullscreen color="#fff" size={24} />
                        {fullScreenText}
                      </button>
                    )}
                  </div>

                  <div
                    className={`${styles.scaleController} ${
                      className?.scaleController ?? ""
                    }`}
                  >
                    <button
                      className={`${styles.controlButton} ${
                        className?.showMoveControlButton ?? ""
                      }`}
                      onClick={() => setShowMove(true)}
                      type="button"
                    >
                      <BiMoveHorizontal color="#fff" size={24} />
                      {moveText}
                    </button>

                    <button
                      className={`${styles.controlButton} ${
                        className?.thumbnailsControlButton ?? ""
                      }`}
                      onClick={() => setShowThumbnails(true)}
                      type="button"
                    >
                      <BiGridAlt color="#fff" size={24} />
                      {thumbnailsText}
                    </button>
                  </div>
                </div>
              )}
            </aside>
          )}

      {showThumbnails && (
        <div className={styles.thumbnailsOverlay}>
          <div
            ref={thumbnailsRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={thumbnailsTitleId}
            className={`${styles.thumbnailsContainer} ${
              className?.thumbnailsContainer ?? ""
            }`}
            onKeyDown={handleThumbnailsKeyDown}
          >
            <div className={styles.thumbnailsHeader}>
              <span id={thumbnailsTitleId}>{thumbnailsText}</span>
              <button
                ref={thumbnailsCloseRef}
                aria-label={closeText}
                className={styles.thumbnailsCloseButton}
                onClick={() => setShowThumbnails(false)}
                type="button"
              >
                <CgClose color="#fff" size={24} />
              </button>
            </div>
            <div className={styles.thumbnailsGrid}>
              {pagesProp.map((page, index) => (
                <button
                  // biome-ignore lint/suspicious/noArrayIndexKey: a page has no id of its own
                  key={index}
                  className={`${styles.thumbnailItem} ${
                    (
                      isSingleView
                        ? index === currentPage
                        : Math.floor(index / 2) * 2 === currentPage
                    )
                      ? styles.thumbnailItemActive
                      : ""
                  } ${className?.thumbnailItem ?? ""}`}
                  onClick={() => handleThumbnailClick(index)}
                  type="button"
                >
                  {typeof page === "string" ? (
                    <img
                      src={page}
                      alt={`Page ${index + 1}`}
                      loading="lazy"
                      decoding="async"
                      className={styles.thumbnailImage}
                    />
                  ) : typeof page === "function" ? (
                    (page as PageRenderer)({ className: styles.thumbnailImage })
                  ) : (
                    <div className={styles.thumbnailPlaceholder}>
                      {index + 1}
                    </div>
                  )}
                  <span className={styles.thumbnailNumber}>{index + 1}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ComicViewer;
