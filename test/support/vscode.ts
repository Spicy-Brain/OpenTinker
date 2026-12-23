// Minimal stand-in for the 'vscode' module in unit tests.
export const window = {};
export const workspace = {};
export const commands = {};
export const ViewColumn = { Active: -1, Beside: -2, One: 1 };
export class Uri {}
export class Range {}
export class CodeLens {
    constructor(
        readonly range: Range,
        readonly command?: { title: string; command: string },
    ) {}
}
export class EventEmitter<T> {
    private readonly listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void): void => {
        this.listeners.push(listener);
    };
    fire(value: T): void {
        for (const listener of this.listeners) listener(value);
    }
}
