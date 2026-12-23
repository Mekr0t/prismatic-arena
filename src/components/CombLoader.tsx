import type { CSSProperties } from 'react';

/** Cells in placement order, 1st to 8th. Same geometry as public/brand/symbol.svg. */
const CELLS = [
  'M41.57 0L83.14 24L83.14 72L41.57 96L0 72L0 24Z',
  'M128.89 0L170.46 24L170.46 72L128.89 96L87.32 72L87.32 24Z',
  'M216.21 0L257.78 24L257.78 72L216.21 96L174.64 72L174.64 24Z',
  'M303.52 0L345.09 24L345.09 72L303.52 96L261.96 72L261.96 24Z',
  'M85.23 75.62L126.8 99.62L126.8 147.62L85.23 171.62L43.66 147.62L43.66 99.62Z',
  'M172.55 75.62L214.12 99.62L214.12 147.62L172.55 171.62L130.98 147.62L130.98 99.62Z',
  'M259.87 75.62L301.43 99.62L301.43 147.62L259.87 171.62L218.3 147.62L218.3 99.62Z',
  'M347.18 75.62L388.75 99.62L388.75 147.62L347.18 171.62L305.61 147.62L305.61 99.62Z',
] as const;
const CROWN =
  'M16.63 32.98L31.4 43.6L41.57 28.8L51.73 43.6L66.51 32.98L62.92 53.42L20.22 53.42ZM20.22 60.54L62.92 60.54L62.92 67.2L20.22 67.2Z';

const fill = (place: number) => (place === 1 ? '#F9C440' : place <= 4 ? '#2F7F7A' : '#5E564A');

interface CombLoaderProps {
  /** Width in px. */
  size?: number;
  /** Set to true once the data is in; the finish takes about 420 ms. */
  done?: boolean;
  /** Read out by screen readers. */
  label?: string;
}

export default function CombLoader({ size = 160, done = false, label = 'Loading' }: CombLoaderProps) {
  return (
    <span className="comb-loader" role="status" aria-label={done ? 'Loaded' : label} data-done={done} style={{ width: size }}>
      <svg viewBox="0 0 388.75 171.62" aria-hidden="true">
        {/* 8th to 1st, so the gold cell is painted last and slides over the others */}
        {[8, 7, 6, 5, 4, 3, 2, 1].map((place) => (
          <g key={place} className={place === 1 ? 'cell first' : 'cell'} style={{ '--place': place } as CSSProperties}>
            <path d={CELLS[place - 1]} fill={fill(place)} />
            {place === 1 && <path d={CROWN} fill="#1A1815" />}
          </g>
        ))}
      </svg>
    </span>
  );
}
