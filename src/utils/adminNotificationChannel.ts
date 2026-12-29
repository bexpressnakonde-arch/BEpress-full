/**
 * Immediate Admin Escalation Notification Channel
 * Triggers an immediate audible chime + high-priority browser/OS notification
 * whenever a driver creates or updates a subscription renewal (especially from
 * an expired or inactive period), routing the admin directly to the Subscriptions
 * review panel for rapid approval.
 */

export interface AdminSubscriptionEscalationPayload {
  subscriptionId: string;
  driverName: string;
  driverCar?: string;
  planType?: string;
  amountZmw?: number;
  isExpiredRenewal?: boolean;
  onReviewClick?: () => void;
}

const notifiedSubscriptionKeys = new Set<string>();

function playAdminEscalationChime(): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [
      { freq: 880, start: 0, dur: 0.14 },
      { freq: 1174.66, start: 0.16, dur: 0.16 },
      { freq: 1318.51, start: 0.34, dur: 0.24 },
    ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.start);
      gain.gain.setValueAtTime(0.001, now + note.start);
      gain.gain.exponentialRampToValueAtTime(0.22, now + note.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + note.start + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.start);
      osc.stop(now + note.start + note.dur + 0.02);
    }

    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 900);
  } catch {
    // Non-fatal if browser autoplay policy blocks sound before first user gesture
  }
}

export function requestAdminNotificationPermission(): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => {});
  }
}

/**
 * Fires an immediate alert (audio chime + OS push notification) once per unique
 * subscription escalation version key.
 */
export function notifyAdminSubscriptionEscalation(
  payload: AdminSubscriptionEscalationPayload,
  dedupeKey?: string
): boolean {
  const key = dedupeKey || payload.subscriptionId;
  if (!key || notifiedSubscriptionKeys.has(key)) {
    return false;
  }
  notifiedSubscriptionKeys.add(key);

  playAdminEscalationChime();

  if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const planLabel = payload.planType === 'monthly' ? 'Monthly (30 Days)' : 'Weekly (7 Days)';
      const amountLabel =
        typeof payload.amountZmw === 'number' && payload.amountZmw > 0
          ? ` · K${Math.round(payload.amountZmw)}`
          : '';
      const title = payload.isExpiredRenewal
        ? `URGENT Renewal Escalation — ${payload.driverName}`
        : `Subscription Approval Needed — ${payload.driverName}`;
      const body = `${planLabel}${amountLabel}${payload.driverCar ? ` · ${payload.driverCar}` : ''}. Driver dispatch is locked until you approve.`;

      const notif = new Notification(title, {
        body,
        tag: `bexpress-admin-sub-${payload.subscriptionId}`,
        requireInteraction: true,
      });
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus restrictions
        }
        payload.onReviewClick?.();
        notif.close();
      };
    } catch {
      // Non-fatal if OS Notification API is restricted in iframe
    }
  }

  return true;
}

export function clearNotifiedSubscriptionKey(subscriptionId: string): void {
  for (const key of Array.from(notifiedSubscriptionKeys)) {
    if (key === subscriptionId || key.startsWith(`${subscriptionId}:`)) {
      notifiedSubscriptionKeys.delete(key);
    }
  }
}
