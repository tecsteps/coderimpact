// Smoke test for the Mac app (see macos/README.md): open a folder, edit main.ts with completion, save.
// Run: dist-mac/CoderImpact.app/Contents/MacOS/CoderImpact --automation macos/smoke/edit.js <folder with src/main.ts and src/slug.ts>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t > ms) throw new Error("timeout waiting for " + fn); await sleep(100); } };
const out = {};
const t0 = performance.now();
await until(() => location.pathname.startsWith("/~/"));
await until(() => document.body.innerText.includes("main.ts") || document.body.innerText.includes("src"));
out.treeMs = Math.round(performance.now() - t0);
out.url = location.pathname;
const id = location.pathname.split("/")[4];
const go = (u) => { history.pushState(null, "", u); dispatchEvent(new PopStateEvent("popstate")); };
go(`/~/proj/blob/${id}/src/main.ts?edit#L4`);
const content = await until(() => document.querySelector(".cm-content"));
const view = document.querySelector(".cm-editor").cmEditorView;
out.cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
await sleep(1500); // let the index catch up
const end = view.state.doc.length;
view.dispatch({ changes: { from: end, insert: "\nnorm" }, selection: { anchor: end + 5 }, userEvent: "input.type" });
await until(() => document.querySelector(".cm-tooltip-autocomplete li"), 5000);
out.suggestions = [...document.querySelectorAll(".cm-tooltip-autocomplete li")].slice(0, 5).map((li) => li.innerText.replace(/\s+/g, " "));
await sleep(120); content.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", keyCode: 9, bubbles: true, cancelable: true }));
await sleep(100);
out.afterTab = view.state.doc.toString().split("\n").pop();
const n = view.state.doc.length;
const ins = '("x");\nslugger.';
view.dispatch({ changes: { from: n, insert: ins }, selection: { anchor: n + ins.length }, userEvent: "input.type" });
await until(() => document.querySelector(".cm-tooltip-autocomplete li"), 5000);
out.members = [...document.querySelectorAll(".cm-tooltip-autocomplete li")].map((li) => li.innerText.replace(/\s+/g, " "));
content.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
content.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", keyCode: 83, metaKey: true, bubbles: true, cancelable: true }));
await until(() => document.body.innerText.includes("Saved to disk"), 5000);
out.saved = true;
return out;
