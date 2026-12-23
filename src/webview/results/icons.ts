/** Stroke icons on a 16 px grid. Inline, because the panel's CSP allows no icon font from VS Code. */
const PATHS = {
    play: 'M5 3.2v9.6L12.8 8z',
    stop: 'M4 4h8v8H4z',
    chevron: 'M4.5 6.5 8 10l3.5-3.5',
    check: 'M3.5 8.5 6.5 11.5 12.5 4.5',
    error: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
    warning: 'M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1',
    shield: 'M8 2 13 4v4c0 3-2.1 5-5 6-2.9-1-5-3-5-6V4z',
    muted: 'M2.5 4.5h11v7h-11zM2.5 5l5.5 4 5.5-4M2 14 14 2',
    reload: 'M13 8a5 5 0 1 1-1.6-3.7M13.2 2.2v2.6h-2.6',
    history: 'M8 5v3.2l2.2 1.3M3 8a5 5 0 1 0 1.6-3.7M2.8 2.2v2.6h2.6',
    collapse: 'M4 6l4-3.5L12 6M4 10l4 3.5 4-3.5M2.5 8h11',
    expand: 'M4 5l4-3 4 3M4 11l4 3 4-3',
    trash: 'M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.6 9h5.8l.6-9',
    close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
    pause: 'M6 4v8M10 4v8',
    ended: 'M3.5 8h9M9 4.5 12.5 8 9 11.5',
} as const;

export type IconName = keyof typeof PATHS;

const FILLED = new Set<IconName>(['play', 'stop']);
const SVG = 'http://www.w3.org/2000/svg';

/** Decorative: whatever it stands for is also written out or in a label. */
export function icon(name: IconName): SVGSVGElement {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', `icon icon-${name}${FILLED.has(name) ? ' filled' : ''}`);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', PATHS[name]);
    svg.append(path);
    return svg;
}
