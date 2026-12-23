/** The look shared by the target form and the snippet form. */
export const FORM_STYLES = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 20px 24px; max-width: 640px; line-height: 1.4; }
h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 4px; }
p.lead { color: var(--vscode-descriptionForeground); margin: 0 0 20px; }
fieldset { border: 0; padding: 0; margin: 0 0 20px; min-width: 0; }
legend { padding: 0; font-weight: 600; }
label { display: block; margin: 14px 0 0; font-weight: 600; }
small { display: block; font-weight: normal; color: var(--vscode-descriptionForeground); margin-top: 4px; }
input, select, textarea { box-sizing: border-box; display: block; width: 100%; margin-top: 5px; padding: 5px 8px; font: inherit; font-weight: normal; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
textarea { font-family: var(--vscode-editor-font-family); resize: vertical; }
input::placeholder, textarea::placeholder { color: var(--vscode-input-placeholderForeground); }
:is(input, select, textarea, button, summary):focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.row { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0 14px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 24px; }
button.btn { font: inherit; padding: 5px 14px; border-radius: 3px; border: 1px solid var(--vscode-button-border, transparent); cursor: pointer; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button.primary:hover { background: var(--vscode-button-hoverBackground); }
button.danger { margin-left: auto; color: var(--vscode-errorForeground); background: transparent; }
button.danger:hover { background: var(--vscode-toolbar-hoverBackground); }
button:disabled { opacity: .5; cursor: default; }
[hidden] { display: none !important; }
`;
