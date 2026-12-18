// Only fixed descriptions may leave the workspace. The desktop plugin reports whether the
// bridge is available, not whether the user allows banners in their system settings.
import { notificationFor } from './control.js';

const KEY = 'scranton.notify';
const REVIEW = { tool: 'Tool approval needed', plan: 'Plan ready for review', delivery: 'Changes ready for review' };

export function createRunAlerts({ topbar, store, say, env = globalThis }) {
  const desktop = env.__TAURI__;
  const plugin = desktop?.notification;
  const native = typeof plugin?.isPermissionGranted === 'function'
    && (typeof desktop.core?.invoke === 'function' || typeof plugin.sendNotification === 'function');
  const web = !desktop && typeof env.Notification === 'function';
  const recent = new Set();
  let active = true;
  let revision = 0;
  let asking = false;
  let failed = false;
  if (native) {
    try { active = env.sessionStorage?.getItem(KEY) !== 'off'; } catch { /* Window memory still works. */ }
  }

  function enabled() {
    return native ? active : web && env.Notification.permission === 'granted' && store.get(KEY) === 'on';
  }

  function render() {
    if (!native && !web) return topbar.set('bell', { shown: false });
    const blocked = web && env.Notification.permission === 'denied';
    const pressed = enabled();
    const help = 'Alerts for the selected chat while Scranton is in the background.';
    const hint = native
      ? (failed ? 'Delivery failed. Check your system notification settings.' : help + ' This window only. System notification settings still apply.')
      : asking ? 'Waiting for browser permission' : failed ? 'Check your browser notification settings.' : blocked ? '' : help;
    topbar.set('bell', {
      shown: true, pressed, disabled: blocked || asking, hint,
      title: blocked ? 'Notifications are blocked for this page in the browser settings'
        : pressed ? 'Turn off desktop notifications' : help,
    });
  }

  topbar.on('bell', async () => {
    if (asking || (!native && (!web || env.Notification.permission === 'denied'))) return;
    revision++;
    failed = false;
    if (native) {
      active = !active;
      try { env.sessionStorage?.setItem(KEY, active ? 'on' : 'off'); } catch { /* Keep this choice in memory. */ }
    } else {
      try {
        asking = true;
        render();
        const on = !enabled() && (env.Notification.permission === 'granted' || await env.Notification.requestPermission() === 'granted');
        failed = !store.set(KEY, on ? 'on' : 'off');
      } catch {
        failed = true;
      } finally { asking = false; }
    }
    render();
    say(failed ? 'Notification settings could not be saved' : enabled() ? 'Notifications on' : 'Notifications off');
  });

  async function send({ title, body }, current) {
    const mine = revision;
    const relevant = () => mine === revision && enabled() && (env.document.hidden || !env.document.hasFocus?.()) && current();
    try {
      if (!relevant()) return;
      if (native) {
        const allowed = await plugin.isPermissionGranted();
        if (!relevant()) return;
        if (!allowed) throw new Error('Notifications unavailable');
        // In the desktop plugin sendNotification discards the promise. Await the same
        // capability directly so a rejected delivery cannot escape as an unhandled error.
        if (desktop.core?.invoke) await desktop.core.invoke('plugin:notification|notify', { options: { title, body } });
        else await plugin.sendNotification({ title, body });
      } else {
        new env.Notification(title, { body });
      }
      if (mine === revision && failed) { failed = false; render(); }
    } catch {
      if (mine === revision) { failed = true; render(); }
    }
  }

  function event(raw, options, current) {
    const alert = notificationFor(raw, options);
    if (!alert || recent.has(alert.tag)) return;
    recent.add(alert.tag);
    if (recent.size > 512) recent.delete(recent.values().next().value);
    void send(alert, () => current() && Boolean(notificationFor(raw, options)));
  }

  function review(kind, current) {
    if (!Object.hasOwn(REVIEW, kind)) return;
    void send({ title: REVIEW[kind], body: 'Open Scranton to review the request.' }, current);
  }

  return { render, event, review, invalidate() { revision++; } };
}
