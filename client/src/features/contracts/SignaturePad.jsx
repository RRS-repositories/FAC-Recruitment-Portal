import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/cn';
import { signatureQuality } from './signatureQuality';

/**
 * The signature pad -- ported from the CRM's IntakeForm/SignaturePad.tsx, the
 * one its LOA page signs with, keeping the three fixes that file records:
 *
 *  1. The strokes are kept and REPLAYED. Resizing a canvas clears it, and a
 *     phone resizes constantly (rotation, the address bar sliding away); the
 *     CRM once lost signatures mid-stroke that way.
 *  2. The drawing is judged before it is handed over (./signatureQuality.js),
 *     and the candidate is told at once to sign again larger.
 *  3. Pointer events with capture, including cancel, so an interrupted
 *     gesture still closes its stroke.
 *
 * `onChange` receives a PNG data URL when the drawing is usable, otherwise
 * null. The background is transparent; the server treats transparent pixels
 * as paper, so light ink from a dark-mode phone still counts.
 */

const PAD_HEIGHT = 180;
// Enough for a crisp signature in the PDF, and keeps the upload small: a
// 3x phone screen would otherwise make an image several times the size.
const MAX_RATIO = 2;

export function SignaturePad({ onChange, disabled = false, invalid = false, labelledBy }) {
  const canvasRef = useRef(null);
  const strokesRef = useRef([]);
  const drawingRef = useRef(false);
  const [hasInk, setHasInk] = useState(false);
  const [hint, setHint] = useState(null);

  const ratio = () => Math.min(window.devicePixelRatio || 1, MAX_RATIO);

  /** Repaint every stroke. After any resize, so nothing is ever lost. */
  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const r = ratio();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.scale(r, r);
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0f172a';
    for (const stroke of strokesRef.current) {
      if (!stroke.length) continue;
      ctx.beginPath();
      ctx.moveTo(stroke[0].x, stroke[0].y);
      // A single point is drawn so the candidate sees it; the quality check
      // is what refuses it.
      if (stroke.length === 1) ctx.lineTo(stroke[0].x + 0.1, stroke[0].y);
      else for (let i = 1; i < stroke.length; i += 1) ctx.lineTo(stroke[i].x, stroke[i].y);
      ctx.stroke();
    }
  }, []);

  // Sizing. Depends on nothing that changes while drawing: re-running it
  // would resize, and resizing clears. That was the CRM's original bug.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const resize = () => {
      const width = canvas.parentElement?.clientWidth ?? 0;
      if (width <= 0) return;
      const r = ratio();
      canvas.width = Math.round(width * r);
      canvas.height = Math.round(PAD_HEIGHT * r);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${PAD_HEIGHT}px`;
      redraw();
    };
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', resize);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    if (observer && canvas.parentElement) observer.observe(canvas.parentElement);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('orientationchange', resize);
      observer?.disconnect();
    };
  }, [redraw]);

  const pointFrom = (event) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const commit = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const verdict = signatureQuality(strokesRef.current, canvas.parentElement?.clientWidth ?? 0);
    if (verdict.ok) {
      setHint(null);
      onChange?.(canvas.toDataURL('image/png'));
    } else {
      // The drawing stays, so they can add to it rather than start again.
      setHint(verdict.message);
      onChange?.(null);
    }
  };

  const down = (event) => {
    if (disabled) return;
    event.preventDefault();
    canvasRef.current?.setPointerCapture?.(event.pointerId);
    drawingRef.current = true;
    strokesRef.current = [...strokesRef.current, [pointFrom(event)]];
    setHasInk(true);
    setHint(null);
  };

  const move = (event) => {
    if (!drawingRef.current) return;
    event.preventDefault();
    strokesRef.current[strokesRef.current.length - 1]?.push(pointFrom(event));
    redraw();
  };

  const up = (event) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    canvasRef.current?.releasePointerCapture?.(event.pointerId);
    redraw();
    commit();
  };

  const clear = () => {
    strokesRef.current = [];
    drawingRef.current = false;
    setHasInk(false);
    setHint(null);
    redraw();
    onChange?.(null);
  };

  const problem = Boolean(hint) || invalid;

  return (
    <div className="w-full">
      <div
        className={cn(
          'relative h-[180px] w-full touch-none overflow-hidden rounded-panel border-2 bg-white transition-colors',
          problem ? 'border-danger bg-red-50' : 'border-line hover:border-violet',
          disabled && 'opacity-60',
        )}
      >
        <canvas
          ref={canvasRef}
          role="img"
          aria-labelledby={labelledBy}
          aria-describedby="signature-pad-help"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
          onPointerLeave={up}
          className="h-full w-full cursor-crosshair touch-none"
          style={{ touchAction: 'none' }}
        />
        {!hasInk ? (
          <div className="pointer-events-none absolute inset-0 flex select-none flex-col items-center justify-center">
            <span className="font-serif text-3xl italic text-slate-300">Sign here</span>
            <span className="mt-1 text-xs text-slate-400">Use most of the box</span>
          </div>
        ) : null}
      </div>
      <div className="mt-2 flex items-start justify-between gap-3 px-1">
        <p
          id="signature-pad-help"
          aria-live="polite"
          className={cn('text-[0.8rem] font-medium', problem ? 'text-danger' : 'text-muted')}
        >
          {hint || (invalid ? 'Please sign in the box.' : 'Draw your signature with your finger or mouse.')}
        </p>
        <button
          type="button"
          onClick={clear}
          disabled={disabled || !hasInk}
          className="min-h-[44px] shrink-0 rounded-control px-3 text-[0.82rem] font-bold text-violet-deep hover:bg-lav-soft disabled:opacity-40"
        >
          Clear
        </button>
      </div>
    </div>
  );
}

export default SignaturePad;
