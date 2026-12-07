/**
 * 预加载：只暴露窄接口给页面（顶栏菜单、标题栏按钮配色、应用内网页窗口、开机自启、桌面待办浮窗），不给页面任何 Node 能力
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('afNative', {
  isDesktop: true,
  titlebarHeight: 38,
  popupMenu: (x, y) => ipcRenderer.send('af:menu', { x, y }),
  setOverlay: (color, symbol) => ipcRenderer.send('af:overlay', { color, symbol }),
  openInApp: (url) => ipcRenderer.send('af:open-in-app', String(url || '')),
  // 右键菜单用：原生剪切 / 复制 / 粘贴 / 全选，以及读写剪贴板文本
  edit: (cmd) => ipcRenderer.send('af:edit', String(cmd || '')),
  clipWrite: (text) => ipcRenderer.invoke('af:clip-write', String(text ?? '')),
  clipRead: () => ipcRenderer.invoke('af:clip-read'),
  focusWindow: () => ipcRenderer.send('af:focus-window'),
  // 开机自启动
  getAutoLaunch: () => ipcRenderer.invoke('af:get-autolaunch'),
  setAutoLaunch: (opts) => ipcRenderer.invoke('af:set-autolaunch', opts || {}),
  // Mac 风格桌面待办浮窗
  getDesktopTodoState: () => ipcRenderer.invoke('af:desktop-todo-get'),
  setDesktopTodoState: (patch) => ipcRenderer.invoke('af:desktop-todo-set', patch || {}),
  onDesktopTodoState: (cb) => {
    const handler = (_, state) => cb && cb(state);
    ipcRenderer.on('af:desktop-todo-changed', handler);
    return () => ipcRenderer.removeListener('af:desktop-todo-changed', handler);
  },
});
