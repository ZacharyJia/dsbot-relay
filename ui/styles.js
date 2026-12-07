// The page's own look, on the app's theme tokens (the `--bt-*` custom properties the app sets
// for light and dark). Only what the tokens do not give is written out: sizes, spacing, layout.
// The names are the plugin's own, so a change to the app's class names cannot reach in here.
export const CSS = `
.dsbot-relay{display:flex;flex-direction:column;gap:14px;padding:4px 0 8px;font:inherit;font-size:13px;line-height:18px;color:var(--bt-ink);container-type:inline-size}
.dsbot-relay *,.dsbot-relay *::before,.dsbot-relay *::after{box-sizing:border-box}
.dsbot-relay-card{border:.5px solid var(--bt-line);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow);display:flex;flex-direction:column;overflow:clip}
.dsbot-relay-head{display:flex;flex-direction:column;gap:3px;padding:14px 16px 12px}
.dsbot-relay-title{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.dsbot-relay-hint{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3)}
.dsbot-relay-body{display:flex;flex-direction:column;gap:12px;padding:0 16px 16px}
.dsbot-relay-plain{padding:14px 16px 16px;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.dsbot-relay-state{display:flex;align-items:center;gap:8px;min-height:34px;padding:6px 12px;border-radius:10px;background:var(--bt-hover);font-size:12.5px;line-height:18px;color:var(--bt-ink-2)}
.dsbot-relay-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--bt-ink-3)}
.dsbot-relay-dot[data-state="online"]{background:var(--bt-green)}
.dsbot-relay-dot[data-state="connecting"]{background:var(--bt-warn)}
.dsbot-relay-dot[data-state="offline"],.dsbot-relay-dot[data-state="unauthorized"]{background:var(--bt-danger)}
.dsbot-relay-as{margin-left:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-3)}
.dsbot-relay-facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 16px;margin:0}
.dsbot-relay-facts dt{color:var(--bt-ink-3);white-space:nowrap}
.dsbot-relay-facts dd{margin:0;min-width:0;overflow-wrap:anywhere;color:var(--bt-ink)}
.dsbot-relay-mono{font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12.5px}
.dsbot-relay-sub{display:flex;flex-direction:column;gap:6px}
.dsbot-relay-sub-title{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.dsbot-relay-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.dsbot-relay-bot{display:flex;align-items:center;gap:8px;min-height:30px;padding:5px 10px;border:.5px solid var(--bt-line);border-radius:10px;font-size:12.5px}
.dsbot-relay-dot--bot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--bt-ink-3)}
.dsbot-relay-dot--bot[data-online="true"]{background:var(--bt-green)}
.dsbot-relay-ellipsis{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsbot-relay-dim{color:var(--bt-ink-3)}
.dsbot-relay-push{margin-left:auto}
.dsbot-relay-field{display:flex;flex-direction:column;gap:5px}
.dsbot-relay-label{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink)}
.dsbot-relay-input{width:100%;height:36px;border:.5px solid var(--bt-line-2);border-radius:8px;padding:0 11px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;outline:none}
.dsbot-relay-input::placeholder{color:var(--bt-ink-3);opacity:1}
.dsbot-relay-input:focus{border-color:var(--bt-accent)}
.dsbot-relay-input:disabled{opacity:.6}
.dsbot-relay-note{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3)}
.dsbot-relay-note--ok{color:var(--bt-green)}
.dsbot-relay-alert{display:flex;flex-direction:column;gap:3px;margin:0;padding:8px 12px;border-radius:10px;font-size:12.5px;line-height:18px;background:var(--bt-danger-soft);background:color-mix(in srgb,var(--bt-danger) 12%,transparent);color:var(--bt-danger)}
.dsbot-relay-alert[data-kind="warn"]{background:var(--bt-hover);background:color-mix(in srgb,var(--bt-warn) 16%,transparent);color:var(--bt-ink)}
.dsbot-relay-alert[data-kind="info"]{background:var(--bt-accent-soft);color:var(--bt-ink)}
.dsbot-relay-detail{font-size:11.5px;line-height:16px;opacity:.8;overflow-wrap:anywhere}
.dsbot-relay-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsbot-relay-btn{display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 16px;border:0;border-radius:999px;font:inherit;font-size:13.5px;line-height:18px;font-weight:500;cursor:pointer;background:var(--bt-hover);color:var(--bt-ink);white-space:nowrap}
.dsbot-relay-btn:hover{background:var(--bt-active)}
.dsbot-relay-btn:disabled{opacity:.5;cursor:default}
.dsbot-relay-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.dsbot-relay-btn[data-kind="primary"]{background:var(--bt-accent);color:var(--bt-accent-ink)}
.dsbot-relay-btn[data-kind="primary"]:hover{background:var(--bt-accent);filter:brightness(1.08)}
.dsbot-relay-btn[data-kind="danger"]{background:var(--bt-danger-soft);color:var(--bt-danger)}
.dsbot-relay-btn[data-kind="danger"]:hover{background:var(--bt-danger-soft);filter:brightness(.96)}
.dsbot-relay-btn[data-kind="quiet"]{height:28px;padding:0 12px;font-size:12.5px}
.dsbot-relay-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:12px;border-top:.5px solid var(--bt-line)}
.dsbot-relay-instance{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:.5px solid var(--bt-line);border-radius:10px}
.dsbot-relay-instance[data-self="true"]{border-color:var(--bt-accent)}
.dsbot-relay-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.dsbot-relay-name{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow-wrap:anywhere}
.dsbot-relay-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;line-height:14px;white-space:nowrap}
.dsbot-relay-tag[data-tone="green"]{background:var(--bt-hover);background:color-mix(in srgb,var(--bt-green) 16%,transparent);color:var(--bt-green)}
.dsbot-relay-tag[data-tone="accent"]{background:var(--bt-accent-soft);color:var(--bt-accent)}
.dsbot-relay-confirm{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border-radius:8px;background:var(--bt-danger-soft)}
@container (width < 440px){
.dsbot-relay-facts{grid-template-columns:minmax(0,1fr);gap:2px}
.dsbot-relay-facts dd{margin-bottom:6px}
.dsbot-relay-state{flex-wrap:wrap}
.dsbot-relay-as{flex-basis:100%;margin-left:0}
}
`
