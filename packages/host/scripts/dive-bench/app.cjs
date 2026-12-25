// The pretend desktop for the operator bench: an offscreen page driven over loopback HTTP.
// Run with Electron: electron app.cjs — prints "PORT <n>" once it listens.
const { app, BrowserWindow } = require("electron");
const { createServer } = require("node:http");
const { join } = require("node:path");

app.commandLine.appendSwitch("force-device-scale-factor", "1");

app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, width: 1600, height: 900, useContentSize: true, frame: false, enableLargerThanScreen: true, webPreferences: { offscreen: true } });
  const page = (code) => win.webContents.executeJavaScript(code);
  const commands = {
    load: ({ task }) => win.loadFile(join(__dirname, "tasks.html"), { query: { task } }),
    shot: async () => {
      await new Promise((r) => setTimeout(r, 150));
      return (await win.webContents.capturePage()).resize({ width: 1600, height: 900 }).toJPEG(80).toString("base64");
    },
    // Like a real click: whatever is on top at that point takes it, and text fields get focus.
    click: ({ x, y }) => page(`{ const t = document.elementFromPoint(${Number(x)} * 1600, ${Number(y)} * 900); t?.focus(); t?.click(); (t?.outerHTML ?? "").slice(0, 80) }`),
    type: ({ text }) => page(`{ const f = document.activeElement; if (f && "value" in f) { f.value += ${JSON.stringify(String(text))}; f.dispatchEvent(new Event("input")); true } else false }`),
    key: ({ key }) => page(`{ const f = document.activeElement; if (${JSON.stringify(String(key))} === "Return" && f?.tagName === "TEXTAREA") document.querySelector("main button:last-child, main > div:last-child button")?.click(); true }`),
    state: () => page("window.state"),
  };
  createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const { command, ...args } = JSON.parse(body);
      res.end(JSON.stringify({ result: (await commands[command](args)) ?? null }));
    } catch (error) {
      res.end(JSON.stringify({ error: String(error) }));
    }
  }).listen(0, "127.0.0.1", function () {
    console.log(`PORT ${this.address().port}`);
  });
});
