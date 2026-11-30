// Inside a shadow root, so host-page CSS cannot clash with it.
export const STYLES = `
:host { all: initial; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 14px; color: #1f2328; }
* { box-sizing: border-box; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.launcher { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; border: 0; border-radius: 24px;
  padding: 12px 20px; background: #1f6feb; color: #fff; font: inherit; font-weight: 600; cursor: pointer;
  box-shadow: 0 4px 12px rgba(0,0,0,.2); }
.launcher:focus-visible, button:focus-visible, textarea:focus-visible { outline: 3px solid #9ec5fe; outline-offset: 2px; }
.panel { position: fixed; right: 20px; bottom: 76px; z-index: 2147483000; width: 360px; max-width: calc(100vw - 40px);
  height: 520px; max-height: calc(100vh - 100px); display: flex; flex-direction: column; background: #fff;
  border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.22); overflow: hidden; }
.panel[hidden] { display: none; }
header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; background: #1f6feb; color: #fff; font-weight: 600; }
.close { background: none; border: 0; color: #fff; font-size: 22px; line-height: 1; cursor: pointer; }
.messages { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f6f8fa; }
.empty { color: #59636e; margin: auto; text-align: center; }
.msg { max-width: 80%; padding: 8px 12px; border-radius: 12px; white-space: pre-wrap; word-wrap: break-word; }
.mine { align-self: flex-end; background: #1f6feb; color: #fff; }
.theirs { align-self: flex-start; background: #fff; border: 1px solid #d1d9e0; }
.pending { opacity: .6; }
.error { margin: 0; padding: 8px 12px; background: #ffebe9; color: #82071e; }
.composer { display: flex; gap: 8px; padding: 10px; border-top: 1px solid #d1d9e0; }
textarea { flex: 1; resize: none; border: 1px solid #d1d9e0; border-radius: 8px; padding: 8px; font: inherit; }
.composer button { border: 0; border-radius: 8px; padding: 0 14px; background: #1f6feb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
`;
