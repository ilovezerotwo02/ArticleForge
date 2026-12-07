/**
 * ArticleForge 桌面版主进程（CommonJS，Electron 兼容性最稳）
 * - 复用同一份 Express 服务（内置，起在本地空闲端口）
 * - 数据写到 %APPDATA%/ArticleForge/data，不污染安装目录
 * - 监控命中走系统通知，外链走系统浏览器，托盘常驻
 */
const { app, BrowserWindow, Menu, Tray, shell, nativeImage, Notification, dialog, screen, ipcMain, clipboard, globalShortcut } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const SHOT = process.env.AF_SHOT || '';

let win = null;
let todoWin = null;
const TITLEBAR_H = 38;
let tray = null;
let serverPort = 0;
let isQuitting = false;
const START_HIDDEN = process.argv.includes('--hidden');

const DEFAULT_DESKTOP_TODO = {
  open: false,
  x: null,
  y: null,
  width: 310,
  height: 400,
  pinned: false,
  alwaysOnTop: true,
  editable: false,
  clickThrough: false,
  opacity: 0.76,
  theme: 'frosted',
};

function readSettingsRaw() {
  try {
    const dir = process.env.AF_DATA_DIR || path.join(ROOT, 'data');
    return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

function writeSettingsPatch(patch) {
  try {
    const dir = process.env.AF_DATA_DIR || path.join(ROOT, 'data');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'settings.json');
    const cur = readSettingsRaw();
    const next = {
      ...cur,
      ...patch,
      app: { ...(cur.app || {}), ...(patch.app || {}) },
      ui: {
        ...(cur.ui || {}),
        ...(patch.ui || {}),
        desktopTodo: {
          ...DEFAULT_DESKTOP_TODO,
          ...(cur.ui?.desktopTodo || {}),
          ...(patch.ui?.desktopTodo || {}),
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
    return next;
  } catch {
    return null;
  }
}

function getAutoLaunchExe() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function getAutoLaunchInfo() {
  const s = readSettingsRaw();
  let sysOpen = Boolean(s.app?.autoLaunch);
  try {
    const login = app.getLoginItemSettings({ path: getAutoLaunchExe() });
    if (typeof login?.openAtLogin === 'boolean') sysOpen = login.openAtLogin;
  } catch {}
  return {
    supported: process.platform === 'win32' || process.platform === 'darwin',
    openAtLogin: sysOpen,
    startMinimized: Boolean(s.app?.startMinimized),
    exePath: getAutoLaunchExe(),
  };
}

function applyAutoLaunch(enabled, startMinimized = false) {
  const openAtLogin = Boolean(enabled);
  const minimized = Boolean(startMinimized);
  const exePath = getAutoLaunchExe();
  try {
    app.setLoginItemSettings({
      openAtLogin,
      path: exePath,
      args: openAtLogin && minimized ? ['--hidden'] : [],
    });
  } catch {}
  writeSettingsPatch({ app: { autoLaunch: openAtLogin, startMinimized: minimized } });
  refreshTrayMenu();
  return getAutoLaunchInfo();
}

function getDesktopTodoState() {
  const s = readSettingsRaw();
  return { ...DEFAULT_DESKTOP_TODO, ...(s.ui?.desktopTodo || {}) };
}

function broadcastDesktopTodoState(state) {
  for (const w of [win, todoWin]) {
    if (w && !w.isDestroyed()) {
      w.webContents.send('af:desktop-todo-changed', state);
    }
  }
  refreshTrayMenu();
}

function syncDesktopTodoShortcut(clickThrough) {
  try {
    globalShortcut.unregister('CommandOrControl+Shift+L');
    if (clickThrough && todoWin && !todoWin.isDestroyed()) {
      globalShortcut.register('CommandOrControl+Shift+L', () => {
        setDesktopTodoState({ clickThrough: false });
      });
    }
  } catch {}
}

function applyDesktopTodoWindow(state) {
  if (!state.open) {
    syncDesktopTodoShortcut(false);
    if (todoWin && !todoWin.isDestroyed()) todoWin.close();
    return;
  }
  if (!todoWin || todoWin.isDestroyed()) {
    const wa = screen.getPrimaryDisplay().workArea;
    const w = Math.max(240, Math.min(680, Number(state.width) || 310));
    const h = Math.max(180, Math.min(820, Number(state.height) || 400));
    const x = Number.isFinite(state.x) ? Math.min(Math.max(wa.x, state.x), wa.x + wa.width - w) : wa.x + wa.width - w - 28;
    const y = Number.isFinite(state.y) ? Math.min(Math.max(wa.y, state.y), wa.y + wa.height - h) : wa.y + 44;

    todoWin = new BrowserWindow({
      width: w,
      height: h,
      x,
      y,
      minWidth: 240,
      minHeight: 180,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: !state.clickThrough,
      movable: !state.pinned && !state.clickThrough,
      skipTaskbar: true,
      alwaysOnTop: Boolean(state.alwaysOnTop),
      backgroundColor: '#00000000',
      icon: path.join(ROOT, 'build', 'icon.png'),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        preload: path.join(__dirname, 'preload.cjs'),
      },
    });
    todoWin.loadURL(`http://127.0.0.1:${serverPort}/desktop-todo.html`);

    let boundsTimer = 0;
    const saveBounds = () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => {
        if (!todoWin || todoWin.isDestroyed()) return;
        const b = todoWin.getBounds();
        const cur = getDesktopTodoState();
        writeSettingsPatch({ ui: { desktopTodo: { ...cur, x: b.x, y: b.y, width: b.width, height: b.height } } });
      }, 240);
    };
    todoWin.on('move', saveBounds);
    todoWin.on('resize', saveBounds);
    todoWin.on('closed', () => {
      clearTimeout(boundsTimer);
      todoWin = null;
      syncDesktopTodoShortcut(false);
    });
  }

  try {
    todoWin.setAlwaysOnTop(Boolean(state.alwaysOnTop), 'floating');
    todoWin.setMovable(!state.pinned && !state.clickThrough);
    todoWin.setResizable(!state.clickThrough);
    todoWin.setIgnoreMouseEvents(Boolean(state.clickThrough));
    if (Number.isFinite(state.width) && Number.isFinite(state.height) && !todoWin.isDestroyed()) {
      const b = todoWin.getBounds();
      if (Math.abs(b.width - state.width) > 2 || Math.abs(b.height - state.height) > 2) {
        todoWin.setSize(Math.max(240, Math.round(state.width)), Math.max(180, Math.round(state.height)));
      }
    }
  } catch {}
  syncDesktopTodoShortcut(Boolean(state.clickThrough));
}

function setDesktopTodoState(patch) {
  const cur = getDesktopTodoState();
  const next = { ...cur, ...(patch || {}) };
  if (next.clickThrough) next.editable = false;
  writeSettingsPatch({ ui: { desktopTodo: next } });
  applyDesktopTodoWindow(next);
  broadcastDesktopTodoState(next);
  return next;
}

// 少数环境（虚拟机 / 远程桌面 / 沙箱）GPU 进程会崩溃，用软件渲染更稳
app.disableHardwareAcceleration();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  start().catch((e) => {
    dialog.showErrorBox('ArticleForge 启动失败', String(e && e.stack ? e.stack : e));
    app.quit();
  });
}

/* ---------------- 工具 ---------------- */

function copyDir(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else if (ent.isFile()) {
      try {
        fs.copyFileSync(s, d);
      } catch {}
    }
  }
}

function freePort(start) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(freePort(start + 1)));
    srv.once('listening', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.listen(start, '127.0.0.1');
  });
}

async function waitServer(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

const importEsm = (absPath) => import(pathToFileURL(absPath).href);

/* ---------------- 启动 ---------------- */

async function start() {
  await app.whenReady();
  app.setAppUserModelId('com.articleforge.app');

  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.AF_DATA_DIR = dataDir;

  // 首次启动：把安装包内的示例数据搬过来（不覆盖已有）
  const bundledData = path.join(ROOT, 'data');
  if (!fs.existsSync(path.join(dataDir, 'library.json')) && fs.existsSync(bundledData)) {
    try {
      copyDir(bundledData, dataDir);
    } catch {}
  }

  serverPort = await freePort(Number(process.env.PORT) || 5178);
  process.env.PORT = String(serverPort);

  await importEsm(path.join(ROOT, 'server.js'));

  const ok = await waitServer(serverPort);
  if (!ok) dialog.showErrorBox('服务未就绪', '本地服务启动超时，请重试。');

  createWindow();
  createMenu();
  try {
    createTray();
  } catch {}
  const dtState = getDesktopTodoState();
  if (dtState.open) applyDesktopTodoWindow(dtState);
  listenWatchEvents();

  if (SHOT) {
    setTimeout(async () => {
      try {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(SHOT, img.toPNG());
      } catch (e) {
        fs.writeFileSync(SHOT + '.err.txt', String(e));
      }
      app.quit();
    }, 5500);
  }
}

function createWindow() {
  // 按屏幕可用区域自适应，避免小屏上窗口超出边界
  const wa = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(1580, Math.max(1024, wa.width - 80));
  const height = Math.min(1000, Math.max(680, wa.height - 80));

  win = new BrowserWindow({
    width,
    height,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#f6f7f9',
    title: 'ArticleForge',
    icon: path.join(ROOT, 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    // 隐藏系统标题栏，由页面自绘顶栏（待办 / 两侧收起按钮在最上面），右上角保留系统窗口按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#4b5563', height: TITLEBAR_H },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  win.once('ready-to-show', () => {
    if (!START_HIDDEN) {
      win.show();
      if (!SHOT) win.focus();
    }
  });

  win.loadURL(`http://127.0.0.1:${serverPort}/`);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.includes(`127.0.0.1:${serverPort}`)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${serverPort}`)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  // iframe（正文预览）里点链接要交给系统浏览器，否则原站拒绝内嵌会变白页
  win.webContents.on('will-frame-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${serverPort}`)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  win.on('closed', () => {
    win = null;
    if (todoWin && !todoWin.isDestroyed()) {
      isQuitting = true;
      todoWin.destroy();
    }
  });
}

/* ---------------- 页面 ↔ 主进程：顶栏菜单、应用内网页窗口 ---------------- */

ipcMain.on('af:menu', (e, pos) => {
  const menu = Menu.getApplicationMenu();
  if (!menu || !win) return;
  menu.popup({ window: win, x: Math.round(pos?.x || 12), y: Math.round(pos?.y || TITLEBAR_H) });
});

ipcMain.on('af:overlay', (e, opt) => {
  try {
    if (win && opt) win.setTitleBarOverlay({ color: opt.color || '#00000000', symbolColor: opt.symbol || '#4b5563' });
  } catch {}
});

/**
 * 在本软件里直接打开网页原样（不跳系统浏览器）：只用一个复用的子窗口，带返回/前进/外部打开。
 * 修复：
 * - 网页注册了 beforeunload 时 Electron 默认会静默取消关闭 → 点 × 没反应。这里一律放行关闭。
 * - 每点一次就新开一个窗口 → 改成复用同一个窗口，只换网址。
 * - Electron 默认 UA 带 "Electron/xx"，不少站点（含公众号）会给白页 → 换成普通 Chrome UA。
 * - 加载失败不再是一片白，显示原因和网址；Esc 直接关闭。
 */
let webWin = null;
const CHROME_UA = () => {
  const v = process.versions.chrome || '130.0.0.0';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
};

function openInAppWindow(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  if (webWin && !webWin.isDestroyed()) {
    webWin.loadURL(url, { userAgent: CHROME_UA() });
    if (webWin.isMinimized()) webWin.restore();
    webWin.show();
    webWin.focus();
    return;
  }
  const child = new BrowserWindow({
    width: Math.min(1280, (win && win.getBounds().width) || 1200),
    height: Math.min(900, (win && win.getBounds().height) || 860),
    title: '网页查看 · 加载中…',
    icon: path.join(ROOT, 'build', 'icon.png'),
    autoHideMenuBar: false,
    backgroundColor: '#ffffff',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  webWin = child;
  const wc = child.webContents;
  const forceClose = () => {
    if (!child.isDestroyed()) child.destroy();
  };
  child.setMenu(
    Menu.buildFromTemplate([
      { label: '← 后退', accelerator: 'Alt+Left', click: () => wc.navigationHistory?.canGoBack() && wc.navigationHistory.goBack() },
      { label: '前进 →', accelerator: 'Alt+Right', click: () => wc.navigationHistory?.canGoForward() && wc.navigationHistory.goForward() },
      { label: '刷新', accelerator: 'F5', click: () => wc.reload() },
      { label: '在系统浏览器打开', click: () => shell.openExternal(wc.getURL()) },
      { label: '收入资料库', click: () => {
          const u = wc.getURL();
          if (win) {
            win.show();
            win.webContents.executeJavaScript(`window.afConvertUrl && window.afConvertUrl(${JSON.stringify(u)})`).catch(() => {});
          }
        } },
      { label: '关闭（Esc）', click: forceClose },
    ])
  );
  child.setMenuBarVisibility(true);
  // 页面拦截关闭（beforeunload）一律放行，保证 × 一定能关掉
  wc.on('will-prevent-unload', (e) => e.preventDefault());
  // 兜底：页面卡死不响应时，点关闭 1 秒后强制销毁
  child.on('close', () => setTimeout(forceClose, 1000));
  child.on('closed', () => {
    if (webWin === child) webWin = null;
  });
  wc.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      e.preventDefault();
      forceClose();
    }
  });
  wc.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:\/\//.test(u)) child.loadURL(u, { userAgent: CHROME_UA() });
    return { action: 'deny' };
  });
  wc.on('page-title-updated', (e, t) => {
    e.preventDefault();
    child.setTitle(`${t} · 网页查看`);
  });
  wc.on('did-fail-load', (e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = 被新的跳转打断，不算失败
    const safe = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const html = `<!doctype html><meta charset="utf-8"><title>打开失败</title>
      <body style="font:14px/1.8 'Microsoft YaHei UI',sans-serif;color:#333;padding:48px;max-width:720px;margin:auto">
      <h2 style="margin:0 0 8px">网页没有打开</h2>
      <p>原因：${safe(desc)}（${code}）</p>
      <p style="word-break:break-all;color:#666">${safe(failedUrl)}</p>
      <p>可以点上方菜单「刷新」重试，或「在系统浏览器打开」；按 Esc 关闭这个窗口。</p></body>`;
    wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  });
  child.loadURL(url, { userAgent: CHROME_UA() });
}

ipcMain.on('af:open-in-app', (e, url) => openInAppWindow(url));

// 右键菜单：编辑命令直接交给当前页面的 webContents（对输入框、可编辑区、编辑器都有效）
ipcMain.on('af:edit', (e, cmd) => {
  const wc = e.sender;
  if (cmd === 'cut') wc.cut();
  else if (cmd === 'copy') wc.copy();
  else if (cmd === 'paste') wc.paste();
  else if (cmd === 'pastePlain') wc.pasteAndMatchStyle();
  else if (cmd === 'selectAll') wc.selectAll();
  else if (cmd === 'undo') wc.undo();
  else if (cmd === 'redo') wc.redo();
});
ipcMain.handle('af:clip-write', (e, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});
ipcMain.handle('af:clip-read', () => clipboard.readText());
ipcMain.on('af:focus-window', (e) => {
  try {
    const bw = BrowserWindow.fromWebContents(e.sender);
    if (bw && !bw.isDestroyed()) {
      if (!bw.isFocused()) bw.focus();
      e.sender.focus();
    }
  } catch {}
});

ipcMain.handle('af:get-autolaunch', () => getAutoLaunchInfo());
ipcMain.handle('af:set-autolaunch', (e, opts) => applyAutoLaunch(opts?.openAtLogin, opts?.startMinimized));
ipcMain.handle('af:desktop-todo-get', () => getDesktopTodoState());
ipcMain.handle('af:desktop-todo-set', (e, patch) => setDesktopTodoState(patch));

function createMenu() {
  const dataDir = process.env.AF_DATA_DIR;
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '打开数据目录', click: () => shell.openPath(dataDir) },
        { label: '打开导出目录', click: () => shell.openPath(path.join(dataDir, 'exports')) },
        { type: 'separator' },
        { label: '在浏览器中打开', click: () => shell.openExternal(`http://127.0.0.1:${serverPort}/`) },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '使用说明', click: () => shell.openPath(path.join(ROOT, 'README.md')) },
        {
          label: '关于 ArticleForge',
          click: () =>
            dialog.showMessageBox({
              type: 'info',
              title: '关于',
              message: 'ArticleForge',
              detail: `版本 ${app.getVersion()}\n文章 → PDF / DOCX / Markdown，AI 阅读与 Obsidian 沉淀。\n\n数据目录：${dataDir}\n服务端口：${serverPort}`,
              buttons: ['好'],
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function refreshTrayMenu() {
  if (!tray) return;
  const dt = getDesktopTodoState();
  const al = getAutoLaunchInfo();
  const items = [
    { label: '显示主窗口', click: () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } else createWindow(); } },
    { label: '隐藏主窗口到托盘', click: () => { if (win && !win.isDestroyed()) win.hide(); } },
    { type: 'separator' },
    {
      label: dt.open ? '关闭桌面待办浮窗' : '开启 Mac 桌面待办浮窗',
      click: () => setDesktopTodoState({ open: !dt.open }),
    },
    ...(dt.open
      ? [
          {
            label: dt.clickThrough ? '✓ 已开启只显示防触碰（点此解锁）' : '开启只显示防触碰（鼠标穿透）',
            click: () => setDesktopTodoState({ clickThrough: !dt.clickThrough }),
          },
        ]
      : []),
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: al.openAtLogin,
      click: (menuItem) => applyAutoLaunch(menuItem.checked, al.startMinimized),
    },
    { type: 'separator' },
    { label: '打开导出目录', click: () => shell.openPath(path.join(process.env.AF_DATA_DIR, 'exports')) },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  const iconPath = path.join(ROOT, 'build', 'icon.png');
  if (!fs.existsSync(iconPath)) return;
  const img = nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 });
  tray = new Tray(img);
  tray.setToolTip('ArticleForge');
  refreshTrayMenu();
  tray.on('click', () => (win ? (win.show(), win.focus()) : createWindow()));
}

/* ---------------- 监控命中 → 系统通知 ---------------- */

async function listenWatchEvents() {
  if (!Notification.isSupported()) return;
  try {
    const res = await fetch(`http://127.0.0.1:${serverPort}/api/events`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const chunks = buf.split('\n\n');
      buf = chunks.pop() || '';
      for (const chunk of chunks) {
        if (!chunk.includes('event: watch:hit')) continue;
        const dataLine = /^data:\s*(.+)$/m.exec(chunk);
        if (!dataLine) continue;
        try {
          const d = JSON.parse(dataLine[1]);
          const n = new Notification({
            title: '监控发现新文章',
            body: `「${d.query}」新增 ${d.count} 篇：${(d.items && d.items[0] && d.items[0].title) || ''}`,
            icon: path.join(ROOT, 'build', 'icon.png'),
          });
          n.on('click', () => {
            if (!win) createWindow();
            win.show();
            win.focus();
            win.webContents.executeJavaScript("window.switchView && window.switchView('watch')").catch(() => {});
          });
          n.show();
        } catch {}
      }
    }
  } catch {}
}

/* ---------------- 生命周期 ---------------- */

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', async () => {
  isQuitting = true;
  try {
    globalShortcut.unregisterAll();
  } catch {}
  try {
    const m = await importEsm(path.join(ROOT, 'src/fetchPage.js'));
    await m.closeBrowser();
  } catch {}
});
