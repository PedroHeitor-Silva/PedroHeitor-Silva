import type { NotificationRecord, RadarStatus, SubscriptionPrefs, TrackedServer } from "../shared/types";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  status: () => req<RadarStatus>("/api/status"),
  servers: (maxAgeMin = 60) => req<TrackedServer[]>(`/api/servers?maxAgeMin=${maxAgeMin}`),
  history: () => req<NotificationRecord[]>("/api/notifications?limit=100"),
  vapid: () => req<{ publicKey: string }>("/api/vapid"),
  subscribe: (subscription: PushSubscriptionJSON, prefs: SubscriptionPrefs) =>
    req<{ ok: boolean }>("/api/subscriptions", { method: "POST", body: JSON.stringify({ subscription, prefs }) }),
  prefs: (endpoint: string) => req<{ prefs: SubscriptionPrefs | null }>("/api/subscriptions/prefs", { method: "POST", body: JSON.stringify({ endpoint }) }),
  unsubscribe: (endpoint: string) => req<{ ok: boolean }>("/api/subscriptions", { method: "DELETE", body: JSON.stringify({ endpoint }) }),
  test: (endpoint: string) => req<{ ok: boolean; status?: number }>("/api/subscriptions/test", { method: "POST", body: JSON.stringify({ endpoint }) }),
};
