import { icon, type IconName } from './icons';

type Child = Node | string | number | null | undefined | false;

export interface Props {
    class?: string;
    text?: string;
    title?: string;
    attrs?: Record<string, string>;
    on?: Partial<Record<keyof HTMLElementEventMap, (event: Event) => void>>;
}

/** Creates an element. Text is always set as text, never parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Props = {},
    ...children: Child[]
): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    if (props.class) element.className = props.class;
    if (props.text !== undefined) element.textContent = props.text;
    if (props.title) element.title = props.title;
    for (const [name, value] of Object.entries(props.attrs ?? {}))
        element.setAttribute(name, value);
    for (const [event, handler] of Object.entries(props.on ?? {})) {
        if (handler) element.addEventListener(event, handler);
    }
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        element.append(child instanceof Node ? child : String(child));
    }
    return element;
}

export function button(
    label: Child | Child[],
    onClick: (event: Event) => void,
    options: { class?: string; title?: string } = {},
): HTMLButtonElement {
    return h(
        'button',
        {
            class: options.class ?? 'link-button',
            title: options.title,
            attrs: { type: 'button' },
            on: {
                click: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onClick(event);
                },
            },
        },
        ...(Array.isArray(label) ? label : [label]),
    );
}

/** A button that is only an icon; its name is read out and shown on hover. */
export function iconButton(name: IconName, label: string, onClick: () => void): HTMLButtonElement {
    const element = button(icon(name), onClick, { class: 'icon-button', title: label });
    element.setAttribute('aria-label', label);
    return element;
}

const MAC = /mac/i.test(navigator.platform);

/** "⌘F" on a Mac, "Ctrl+F" elsewhere. Asked of the window, which may run elsewhere than the extension. */
export function shortcut(key: string, shift = false): string {
    if (MAC) return `${shift ? '⇧' : ''}⌘${key === 'Enter' ? '↵' : key}`;
    return `Ctrl+${shift ? 'Shift+' : ''}${key}`;
}

/** Cmd on a Mac, Ctrl elsewhere. */
export function commandKey(event: KeyboardEvent): boolean {
    return MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function shortClass(name: string): string {
    return name.split('\\').at(-1) ?? name;
}
