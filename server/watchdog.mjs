// Detached watchdog: kills the audio.cpp server once the Parley bridge that started it is gone.
// Covers the cases the bridge can't handle itself: console window closed, crash, force-kill.
// Usage: node watchdog.mjs <bridgePid> <childPid>
import { execFileSync } from 'node:child_process';

const [bridgePid, childPid] = process.argv.slice(2).map(Number);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists but not ours to signal
  }
};

const timer = setInterval(() => {
  if (!alive(childPid)) process.exit(0); // audio.cpp already stopped: nothing to guard
  if (!alive(bridgePid)) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(childPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        process.kill(childPid, 'SIGTERM');
      }
    } catch { /* already gone */ }
    clearInterval(timer);
    process.exit(0);
  }
}, 1000);
