// Renders the bench scenes at the size Dive sends (1600x900 JPEG of a 1920x1080 display).
// Run with Electron: electron render.cjs <outDir>
const { app, BrowserWindow } = require("electron");
const { writeFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const out = process.argv.at(-1);
app.commandLine.appendSwitch("force-device-scale-factor", "1");

app.whenReady().then(async () => {
  mkdirSync(out, { recursive: true });
  const win = new BrowserWindow({ show: false, width: 1920, height: 1080, useContentSize: true, frame: false, enableLargerThanScreen: true, webPreferences: { offscreen: true } });
  win.webContents.setFrameRate(30);
  const manifest = {};
  for (const scene of ["mail", "ide", "finder", "settings"]) {
    for (const ruler of [0, 1]) {
      await win.loadFile(join(__dirname, "scenes.html"), { query: { scene, ruler: String(ruler) } });
      await new Promise((r) => setTimeout(r, 500));
      const image = (await win.webContents.capturePage()).resize({ width: 1600, height: 900, quality: "best" });
      writeFileSync(join(out, `${scene}${ruler ? "-ruler" : ""}.jpg`), image.toJPEG(72));
      manifest[scene] = await win.webContents.executeJavaScript("window.benchTargets");
    }
  }
  writeFileSync(join(out, "targets.json"), JSON.stringify(manifest, null, 1));
  app.quit();
});
