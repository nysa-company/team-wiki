import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { hideToast, norm, stemWord, useToast } from './store';
import { tr } from '../../shared/i18n.ts';

/** Floating panel anchored under an element/rect. Closes on outside press and Escape. */
export function Popover({ anchor, onClose, children, className = '', align = 'left', width }: { anchor: HTMLElement | DOMRect | null; onClose: () => void; children: ReactNode; className?: string; align?: 'left' | 'right'; width?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const r = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor;
    const el = ref.current;
    if (!r || !el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = align === 'right' ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
    setPos({ left, top });
  }, [anchor, align, children]);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(anchor instanceof HTMLElement && anchor.contains(e.target as Node))) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true); };
  }, [anchor, onClose]);
  return createPortal(
    <div ref={ref} className={`n-pop ${className}`} role="dialog" style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width }}>{children}</div>,
    document.body,
  );
}

export function Toast() {
  const t = useToast();
  useEffect(() => { const ms = t?.action ? t.action.ms : 5000; if (t && ms) { const id = setTimeout(hideToast, ms); return () => clearTimeout(id); } }, [t]);
  if (!t) return null;
  return (
    <div className="n-toast" role="alert">
      <span>{t.text}</span>
      {t.action && <button className="n-toast-btn" onClick={t.action.run}>{t.action.label}</button>}
      <button className="n-toast-x" aria-label={tr('Cerrar aviso')} onClick={hideToast}>×</button>
    </div>
  );
}

export const PageIcon = ({ icon, size = 16 }: { icon: string; size?: number }) =>
  icon ? <span className="n-emoji" style={{ fontSize: size }}>{icon}</span>
    : <svg className="n-docicon" width={size + 2} height={size + 2} viewBox="0 0 18 18" aria-hidden><path d="M4.75 2.25h5.5l3.5 3.5v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11.5a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /><path d="M10.25 2.25v3.5h3.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>;

export const SearchIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden><circle cx="8" cy="8" r="4.75" /><path d="m11.6 11.6 3.4 3.4" /></svg>;
export const HomeIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden><path d="M2.75 8.25 9 3l6.25 5.25M4.25 7.5v6.75a.75.75 0 0 0 .75.75h8a.75.75 0 0 0 .75-.75V7.5M7.5 15v-4h3v4" /></svg>;
export const TrashIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3.5 5h11M7 5V3.5h4V5M5 5l.6 9a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9L12 5M7.5 8v4M10.5 8v4" /></svg>;
export const GlobeIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden><circle cx="9" cy="9" r="6.4" /><path d="M2.6 9h12.8M9 2.6c2 2 2.7 4 2.7 6.4S11 13.400 9 15.400C7 13.400 6.300 11.400 6.300 9S7 4.600 9 2.600z" /></svg>;
export const GearIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden><circle cx="9" cy="9" r="2.3" /><path d="M9 2.2l1.2 1.5 1.9-.3.8 1.8 1.8.8-.3 1.9L15.8 9l-1.5 1.2.3 1.9-1.8.8-.8 1.8-1.9-.3L9 15.8l-1.2-1.5-1.9.3-.8-1.8-1.8-.8.3-1.9L2.2 9l1.5-1.2-.3-1.9 1.8-.8.8-1.8 1.9.3z" /></svg>;
export const LockIcon = ({ title }: { title?: string }) => <svg className="n-lock" width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" role="img" aria-label={title ?? tr('Página restringida')}><rect x="2.5" y="6" width="9" height="6.5" rx="1.3" /><path d="M4.7 6V4.4a2.3 2.3 0 0 1 4.6 0V6" /></svg>;

/** Text with the searched words highlighted (accents/case/plural ignored). */
export function Marked({ text, q }: { text: string; q: string }) {
  const terms = norm(q).split(/\s+/).filter(Boolean).map(stemWord);
  const f = norm(text);
  const hit: boolean[] = f.length === text.length ? Array(text.length).fill(false) : [];
  if (hit.length) for (const t of terms) for (let i = f.indexOf(t); i >= 0; i = f.indexOf(t, i + 1)) for (let k = i; k < i + t.length; k++) hit[k] = true;
  if (!hit.includes(true)) return <>{text}</>;
  const out: ReactNode[] = [];
  for (let i = 0; i < text.length;) { let j = i; while (j < text.length && hit[j] === hit[i]) j++; out.push(hit[i] ? <mark key={i}>{text.slice(i, j)}</mark> : text.slice(i, j)); i = j; }
  return <>{out}</>;
}
