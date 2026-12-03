import { useEffect, useRef, useState } from 'react';

/**
 * The contract, drawn page by page with pdf.js.
 *
 * Phones are why this exists: an <iframe> of a PDF shows one page, or
 * nothing, on most mobile browsers, and a candidate must be able to read the
 * whole contract before signing it.
 *
 * - pdf.js is imported here, lazily, so it only ever loads on this page.
 * - The legacy build, because candidates' phones are not all recent.
 * - Pages are drawn as they come near the screen, at the width available and
 *   at most 2x pixel density, so a long contract does not exhaust a phone.
 * - Script evaluation is off: the PDF is ours, but nothing needs it.
 *
 * `data` is the PDF's bytes. The page offers a download link alongside, which
 * is also the way to read it with a screen reader.
 */

const MAX_RATIO = 2;
const GAP_PX = 12;

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjs, worker]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjs;
    });
    // A failed load (offline for a moment) must be retryable, not cached.
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

function Page({ doc, number, aspect, width }) {
  const wrap = useRef(null);
  const canvas = useRef(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return undefined;
    }
    // Drawn a screen ahead, so scrolling never meets a blank page.
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setVisible(true), {
      rootMargin: '100% 0px',
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !width) return undefined;
    let task = null;
    let cancelled = false;
    (async () => {
      const page = await doc.getPage(number);
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / base.width });
      const r = Math.min(window.devicePixelRatio || 1, MAX_RATIO);
      const c = canvas.current;
      c.width = Math.floor(viewport.width * r);
      c.height = Math.floor(viewport.height * r);
      task = page.render({ canvas: c, viewport, transform: r === 1 ? undefined : [r, 0, 0, r, 0, 0] });
      await task.promise.catch(() => {});
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, number, visible, width]);

  return (
    <div
      ref={wrap}
      className="relative w-full overflow-hidden rounded-[6px] bg-white shadow-card"
      style={{ aspectRatio: aspect }}
    >
      <canvas ref={canvas} className="block h-full w-full" aria-hidden="true" />
      <span className="sr-only">Page {number}</span>
    </div>
  );
}

export function PdfViewer({ data, onError }) {
  const box = useRef(null);
  const [doc, setDoc] = useState(null);
  const [aspects, setAspects] = useState([]);
  const [width, setWidth] = useState(0);
  const [failed, setFailed] = useState(false);

  // Measure, and re-measure on rotation; debounced so a resize drag does
  // not redraw every page on every frame.
  useEffect(() => {
    const el = box.current;
    if (!el) return undefined;
    let t = null;
    const measure = () => setWidth(Math.floor(el.clientWidth));
    measure();
    const observer = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(measure, 150);
    });
    observer.observe(el);
    return () => {
      clearTimeout(t);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let task = null;
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        if (cancelled) return;
        // pdf.js takes ownership of the buffer it is given, so it gets a copy.
        task = pdfjs.getDocument({ data: new Uint8Array(data).slice(), isEvalSupported: false });
        const loaded = await task.promise;
        const sizes = [];
        for (let n = 1; n <= loaded.numPages; n += 1) {
          const v = (await loaded.getPage(n)).getViewport({ scale: 1 });
          sizes.push(v.width / v.height);
        }
        if (cancelled) return;
        setDoc(loaded);
        setAspects(sizes);
      } catch (err) {
        if (cancelled) return;
        setFailed(true);
        onError?.(err);
      }
    })();
    return () => {
      cancelled = true;
      // The LOADING TASK owns the worker and the document; in pdf.js 6 the
      // document itself has no destroy(). Unmounting -- which is what signing
      // does -- must never throw: it once blanked the success screen.
      try {
        task?.destroy()?.catch?.(() => {});
      } catch {
        /* nothing to release */
      }
    };
    // `onError` is a notification, not an input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  return (
    <div ref={box} className="w-full">
      {failed ? null : !doc ? (
        <p role="status" className="py-16 text-center text-[0.9rem] text-muted">Loading the contract…</p>
      ) : (
        <div className="flex flex-col" style={{ gap: GAP_PX }} aria-label={`Contract, ${aspects.length} pages`} role="document">
          {aspects.map((aspect, i) => (
            <Page key={i} doc={doc} number={i + 1} aspect={aspect} width={width} />
          ))}
        </div>
      )}
    </div>
  );
}

export default PdfViewer;
