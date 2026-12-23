import { h } from './dom';
import { icon } from './icons';

export interface MenuItem {
    label: string;
    run(): void;
}

/**
 * A button that opens a menu. The menu is a popover, so it sits above
 * everything, is never cut off by a card, and closes on Escape or a click
 * elsewhere without any code here.
 */
export function menuButton(label: string, title: string, items: MenuItem[]): HTMLElement {
    const menu = h('div', {
        class: 'menu',
        attrs: { popover: 'auto', role: 'menu', 'aria-label': title },
    });
    const trigger = h(
        'button',
        {
            class: 'link-button copy-button',
            title,
            attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
        },
        label,
        icon('chevron'),
    );
    trigger.popoverTargetElement = menu;

    let enter = false;
    const buttons = (): HTMLButtonElement[] => [...menu.querySelectorAll('button')];
    const fill = (): void => {
        if (menu.firstChild) return;
        for (const item of items) {
            menu.append(
                h('button', {
                    class: 'menu-item',
                    text: item.label,
                    attrs: { type: 'button', role: 'menuitem', tabindex: '-1' },
                    on: {
                        click: () => {
                            menu.hidePopover?.();
                            item.run();
                        },
                    },
                }),
            );
        }
    };
    const place = (): void => {
        const at = trigger.getBoundingClientRect();
        const { width, height } = menu.getBoundingClientRect();
        const below = at.bottom + 2;
        const fits = below + height <= window.innerHeight - 4;
        menu.style.top = `${Math.max(4, fits ? below : at.top - height - 2)}px`;
        menu.style.left = `${Math.max(4, Math.min(at.right, window.innerWidth - 4) - width)}px`;
    };
    // The menu does not move with its button, so scrolling puts it away.
    const close = (event: Event): void => {
        if (event.target !== menu) menu.hidePopover();
    };

    trigger.addEventListener('click', (event) => {
        fill();
        // A click without a pointer came from Enter or Space: go into the menu.
        enter = event.detail === 0;
    });
    trigger.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        if (trigger.getAttribute('aria-expanded') === 'true') buttons()[0]?.focus();
        else trigger.click();
    });
    menu.addEventListener('beforetoggle', (event) => {
        // Placed once it is laid out, but before it is first painted.
        if ((event as ToggleEvent).newState === 'open') requestAnimationFrame(place);
    });
    menu.addEventListener('toggle', (event) => {
        const open = (event as ToggleEvent).newState === 'open';
        trigger.setAttribute('aria-expanded', String(open));
        if (open) window.addEventListener('scroll', close, true);
        else window.removeEventListener('scroll', close, true);
        if (open && enter) buttons()[0]?.focus();
    });
    menu.addEventListener('keydown', (event) => {
        const all = buttons();
        const index = all.indexOf(document.activeElement as HTMLButtonElement);
        const next: Record<string, number> = {
            ArrowDown: (index + 1) % all.length,
            ArrowUp: (index - 1 + all.length) % all.length,
            Home: 0,
            End: all.length - 1,
        };
        if (event.key in next) {
            event.preventDefault();
            all[next[event.key] ?? 0]?.focus();
        } else if (event.key === 'Tab') menu.hidePopover();
    });
    // One highlighted item, whichever way it was reached.
    menu.addEventListener('pointermove', (event) => {
        const item = (event.target as Element).closest<HTMLButtonElement>('.menu-item');
        if (item && item !== document.activeElement) item.focus({ preventScroll: true });
    });
    return h('span', { class: 'copy-menu' }, trigger, menu);
}
