import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

let worker;
let queue = Promise.resolve();
function select(port) {
  if (!worker) {
    const script = fileURLToPath(new URL('./focus-roundtable-tab.ps1', import.meta.url));
    const child = spawn('powershell.exe', ['-NoProfile','-NonInteractive','-File',script,'-Worker'], {
      windowsHide: true, stdio: ['pipe','pipe','ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    worker = { child, lines };
    child.on('exit', () => { if (worker?.child === child) worker = null; });
    child.stdin.on('error', () => {});
  }
  const { child, lines } = worker;
  return new Promise(resolve => {
    const finish = status => {
      clearTimeout(timer);
      lines.off('line', finish);
      child.off('error', missing);
      child.off('exit', missing);
      resolve(['selected','focused'].includes(status) ? status : 'missing');
    };
    const missing = () => { if (worker?.child === child) worker = null; finish('missing'); };
    const timer = setTimeout(() => { child.kill(); missing(); }, 12000);
    lines.once('line', finish);
    child.once('exit', missing);
    child.once('error', missing);
    child.stdin.write(String(port) + '\n');
  });
}
export function focusTab(port) {
  queue = queue.then(() => select(port));
  return queue;
}
