const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const fs = require('fs');

// Configure environment for server and transcoding
// Do NOT force a default PORT here; we use a default range (4000-4010) below
process.env.ELECTRON_TRANSCODE = process.env.ELECTRON_TRANSCODE || 'false';
process.env.NODE_ENV = 'production';

let mainWindow;
let serverInfo = null;

async function waitForServer(maxWaitMs = 15000, host = '127.0.0.1', port = 3001) {
  const start = Date.now();
  const http = require('http');
  while (Date.now() - start < maxWaitMs) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get({ host, port, path: '/api/health', timeout: 1500 }, res => {
          res.resume();
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 500) resolve(); else reject(new Error('bad status'));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('timeout')); });
      });
      return true;
    } catch (_) {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return false;
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false, // Allow loading external content for video streaming
    }
  });

  const host = (serverInfo && serverInfo.host) || process.env.HOST || '127.0.0.1';
  const port = (serverInfo && serverInfo.port) || Number(process.env.PORT) || 3001;
  await waitForServer(20000, host, port);
  const url = `http://${host}:${port}`;
  mainWindow.loadURL(url);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Handle navigation and external links
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Allow external links to open in default browser
    require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });

  // Prevent in-app navigation to external domains (e.g., OAuth pages); open externally
  const appOrigin = `http://${host}:${port}`;
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      if (!String(targetUrl).startsWith(appOrigin)) {
        event.preventDefault();
        require('electron').shell.openExternal(targetUrl);
      }
    } catch (_) {}
  });

  // IPC: open external media player (mpv/vlc)
  const { ipcMain } = require('electron');
  const { spawn } = require('child_process');
  ipcMain.handle('open-external-player', async (_evt, url) => {
    try {
      const trySpawn = (cmd, args) => new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        child.on('error', reject);
        child.unref();
        resolve(true);
      });
      // Prefer mpv, then vlc
      try {
        await trySpawn('mpv', ['--no-terminal', url]);
        return { ok: true, player: 'mpv' };
      } catch (_) {}
      try {
        await trySpawn('vlc', ['--quiet', url]);
        return { ok: true, player: 'vlc' };
      } catch (e2) {
        // Fallback: open in default browser if no player
        require('electron').shell.openExternal(url);
        return { ok: true, player: 'browser' };
      }
    } catch (e) {
      console.error('Failed to open external player:', e);
      return { ok: false, error: e?.message || String(e) };
    }
  });

  // --------- Embedded mpv player (in-app MKV playback) ---------
  // Strategy: create a frameless child BrowserWindow parented to the main
  // window, positioned over the React player container. Spawn mpv with
  // --wid=<native window handle> so it renders inside the child window.
  // React sends the container bounds; we keep the child window in sync.
  const net = require('net');
  const os = require('os');
  const crypto = require('crypto');

  /** @type {{child: BrowserWindow|null, mpv: any, socketPath: string|null, reqId: number, pending: Map<number, any>, state: any}} */
  const mpvState = {
    child: null,
    mpv: null,
    socketPath: null,
    reqId: 0,
    pending: new Map(),
    socket: null,
    state: { paused: false, position: 0, duration: 0, volume: 100 },
  };

  const broadcastMpvEvent = (channel, payload) => {
    try { mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send(channel, payload); } catch (_) {}
  };

  const connectMpvSocket = (socketPath) => {
    return new Promise((resolve, reject) => {
      const attempt = (tries) => {
        const sock = net.createConnection(socketPath);
        let buf = '';
        sock.on('connect', () => {
          mpvState.socket = sock;
          // Observe key properties
          const observe = (name, id) => sendMpv({ command: ['observe_property', id, name] }).catch(()=>{});
          observe('pause', 1);
          observe('time-pos', 2);
          observe('duration', 3);
          observe('volume', 4);
          observe('eof-reached', 5);
          resolve(sock);
        });
        sock.on('data', (data) => {
          buf += data.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.request_id && mpvState.pending.has(msg.request_id)) {
                const { resolve: res } = mpvState.pending.get(msg.request_id);
                mpvState.pending.delete(msg.request_id);
                res(msg);
              } else if (msg.event === 'property-change') {
                if (msg.name === 'pause') mpvState.state.paused = !!msg.data;
                if (msg.name === 'time-pos') mpvState.state.position = Number(msg.data) || 0;
                if (msg.name === 'duration') mpvState.state.duration = Number(msg.data) || 0;
                if (msg.name === 'volume') mpvState.state.volume = Number(msg.data) || 0;
                broadcastMpvEvent('mpv:property', { name: msg.name, data: msg.data });
              } else if (msg.event) {
                broadcastMpvEvent('mpv:event', msg);
              }
            } catch (_) { /* ignore non-JSON */ }
          }
        });
        sock.on('error', (err) => {
          if (tries > 0) { setTimeout(() => attempt(tries - 1), 150); return; }
          reject(err);
        });
        sock.on('close', () => {
          mpvState.socket = null;
        });
      };
      attempt(40); // up to ~6 seconds
    });
  };

  const sendMpv = (payload) => {
    return new Promise((resolve, reject) => {
      if (!mpvState.socket) return reject(new Error('mpv not connected'));
      const id = ++mpvState.reqId;
      const msg = { ...payload, request_id: id };
      mpvState.pending.set(id, { resolve, reject });
      try { mpvState.socket.write(JSON.stringify(msg) + '\n'); }
      catch (e) { mpvState.pending.delete(id); reject(e); }
    });
  };

  const readNativeHandle = (winHandle) => {
    // Returns integer suitable for mpv --wid on Linux (X11 XID) or Windows (HWND)
    try {
      if (process.platform === 'linux') {
        // X11 XID is 32-bit unsigned
        return winHandle.readUInt32LE(0);
      }
      if (process.platform === 'win32') {
        // HWND is pointer-sized; 64-bit systems
        if (winHandle.length >= 8) return winHandle.readBigUInt64LE(0).toString();
        return winHandle.readUInt32LE(0);
      }
    } catch (_) {}
    return null;
  };

  const stopMpv = async () => {
    try { mpvState.mpv && mpvState.mpv.kill && mpvState.mpv.kill('SIGTERM'); } catch (_) {}
    mpvState.mpv = null;
    try { mpvState.socket && mpvState.socket.destroy(); } catch (_) {}
    mpvState.socket = null;
    mpvState.pending.clear();
    if (mpvState.socketPath) {
      try { fs.existsSync(mpvState.socketPath) && fs.unlinkSync(mpvState.socketPath); } catch (_) {}
    }
    mpvState.socketPath = null;
    try { mpvState.child && !mpvState.child.isDestroyed() && mpvState.child.close(); } catch (_) {}
    mpvState.child = null;
  };

  // Compute absolute screen position from content-relative bounds
  const toScreenBounds = (bounds) => {
    if (!mainWindow) return null;
    const content = mainWindow.getContentBounds();
    const x = Math.round(content.x + (bounds.x || 0));
    const y = Math.round(content.y + (bounds.y || 0));
    const width = Math.max(2, Math.round(bounds.width || 0));
    const height = Math.max(2, Math.round(bounds.height || 0));
    return { x, y, width, height };
  };

  ipcMain.handle('mpv:start', async (_evt, { url, bounds }) => {
    try {
      if (!url) throw new Error('missing url');
      if (process.platform === 'darwin') {
        // macOS does not support mpv --wid embedding
        return { ok: false, error: 'embedded mpv not supported on macOS; use external player' };
      }
      await stopMpv();

      const sb = toScreenBounds(bounds || { x: 0, y: 0, width: 640, height: 360 });
      const child = new BrowserWindow({
        parent: mainWindow,
        x: sb.x, y: sb.y, width: sb.width, height: sb.height,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        focusable: false,
        skipTaskbar: true,
        backgroundColor: '#000000',
        hasShadow: false,
        show: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      });
      try { child.setMenuBarVisibility(false); } catch (_) {}
      await child.loadURL('about:blank');
      mpvState.child = child;

      const wid = readNativeHandle(child.getNativeWindowHandle());
      if (wid == null) throw new Error('failed to get native window handle');

      const socketPath = process.platform === 'win32'
        ? `\\\\.\\pipe\\mpv-${crypto.randomBytes(6).toString('hex')}`
        : path.join(os.tmpdir(), `mpv-${crypto.randomBytes(6).toString('hex')}.sock`);
      mpvState.socketPath = socketPath;

      const mpvArgs = [
        `--wid=${wid}`,
        `--input-ipc-server=${socketPath}`,
        '--idle=no',
        '--force-window=yes',
        '--no-terminal',
        '--no-osc',
        '--osd-level=0',
        '--hwdec=auto-safe',
        '--keep-open=no',
        // Audio: force unmuted, full volume; let mpv auto-select output backend
        '--volume=100',
        '--mute=no',
        '--audio-display=no',
        url,
      ];

      const tryBinaries = ['mpv'];
      let spawned = null;
      for (const bin of tryBinaries) {
        try {
          const proc = spawn(bin, mpvArgs, { stdio: 'ignore' });
          await new Promise((resolve, reject) => {
            let settled = false;
            proc.once('error', (e) => { if (!settled) { settled = true; reject(e); } });
            // Give it a tick to fail synchronously on spawn errors
            setTimeout(() => { if (!settled) { settled = true; resolve(); } }, 120);
          });
          spawned = proc;
          break;
        } catch (_) { /* try next */ }
      }
      if (!spawned) {
        await stopMpv();
        return { ok: false, error: 'mpv not found; please install mpv (e.g. sudo apt install mpv)' };
      }
      mpvState.mpv = spawned;
      spawned.on('exit', (code) => {
        broadcastMpvEvent('mpv:exit', { code });
        mpvState.mpv = null;
      });

      try { await connectMpvSocket(socketPath); }
      catch (e) { /* mpv may still be playing without IPC; continue */ }

      return { ok: true };
    } catch (e) {
      console.error('mpv:start error', e);
      await stopMpv();
      return { ok: false, error: e?.message || String(e) };
    }
  });

  ipcMain.handle('mpv:stop', async () => {
    await stopMpv();
    return { ok: true };
  });

  ipcMain.handle('mpv:bounds', async (_evt, bounds) => {
    try {
      if (!mpvState.child || mpvState.child.isDestroyed()) return { ok: false };
      const sb = toScreenBounds(bounds);
      if (!sb) return { ok: false };
      mpvState.child.setBounds(sb);
      return { ok: true };
    } catch (e) { return { ok: false, error: e?.message || String(e) }; }
  });

  ipcMain.handle('mpv:command', async (_evt, command) => {
    try {
      if (!Array.isArray(command)) throw new Error('command must be array');
      const r = await sendMpv({ command });
      return { ok: true, data: r };
    } catch (e) { return { ok: false, error: e?.message || String(e) }; }
  });

  ipcMain.handle('mpv:set-property', async (_evt, name, value) => {
    try { const r = await sendMpv({ command: ['set_property', name, value] }); return { ok: true, data: r }; }
    catch (e) { return { ok: false, error: e?.message || String(e) }; }
  });

  ipcMain.handle('mpv:get-state', async () => ({ ok: true, state: mpvState.state }));

  // Keep child window in sync when the main window moves/resizes
  const syncChildBounds = () => {
    if (!mpvState.child || mpvState.child.isDestroyed()) return;
    const cur = mpvState.child.getBounds();
    const content = mainWindow.getContentBounds();
    // Preserve relative position from last known; we rely on React to re-send bounds.
    // As a safety, ensure child stays within content area.
    if (cur.x < content.x || cur.y < content.y) {
      mpvState.child.setBounds({ x: content.x, y: content.y, width: cur.width, height: cur.height });
    }
  };
  mainWindow.on('move', syncChildBounds);
  mainWindow.on('resize', syncChildBounds);
  mainWindow.on('closed', () => { stopMpv(); });
}

// Start Express server inside Electron process (dynamic port and host; try a list of ports)
async function startServer() {
  try {
    const serverEntry = path.join(__dirname, '..', 'server', 'index.js');
    const srv = require(serverEntry);
    const host = process.env.HOST || process.env.BIND_HOST || '127.0.0.1';
    const rangeEnv = process.env.PORT_RANGE || '';
    const ports = [];
    // 1) If PORT is set, try it first, but do not fail if busy
    const envPort = parseInt(process.env.PORT || '', 10);
    if (!isNaN(envPort) && envPort > 0) ports.push(envPort);
    // 2) If PORT_RANGE provided, append that sequence
    if (rangeEnv && /\d+-\d+/.test(rangeEnv)) {
      const [a, b] = rangeEnv.split('-').map(x => parseInt(x, 10));
      if (!isNaN(a) && !isNaN(b) && a <= b) {
        for (let p = a; p <= b; p++) ports.push(p);
      }
    } else {
      // 3) Default range 4000-4010
      for (let p = 4000; p <= 4010; p++) ports.push(p);
    }
    // Deduplicate while preserving order
    const seen = new Set();
    const tryPorts = ports.filter(p => (p && !seen.has(p)) ? (seen.add(p), true) : false);
    let lastError = null;
    for (const p of tryPorts) {
      try {
        serverInfo = await srv.startServer(p, host, { allowRandomFallback: false });
        break;
      } catch (e) {
        lastError = e;
        if (!(e && e.code === 'EADDRINUSE')) throw e;
        // else try next port
      }
    }
    if (!serverInfo) throw lastError || new Error('Failed to bind any port');
    console.log('Server started successfully in Electron process at', serverInfo);
  } catch (error) {
    console.error('Failed to start server:', error);
    throw error;
  }
}

app.whenReady().then(async () => {
  // Allow mixed content for debrid video origins if needed
  const ses = session.defaultSession;
  try {
    await ses.setPermissionCheckHandler(() => true);
  } catch (_) {}

  try {
    await startServer();
    await createWindow();
  } catch (e) {
    console.error('Fatal: could not start server or create window', e);
    const { dialog } = require('electron');
    try {
      await dialog.showErrorBox('Flake Wire', `Failed to start server: ${e && e.message ? e.message : e}`);
    } catch (_) {}
    app.quit();
    return;
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
