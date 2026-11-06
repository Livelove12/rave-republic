export interface PublicPracticeRoom {
  code: string;
  hostName: string;
  limit: number;
  occupied: number;
  status: "open" | "playing";
}

async function request(body?: object, signal?: AbortSignal) {
  const response = await fetch("/api/rooms", {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
    cache: "no-store",
    keepalive: !!body,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Room directory is unavailable");
  return result;
}

export async function listPracticeRooms(signal?: AbortSignal): Promise<PublicPracticeRoom[]> {
  const result = await request(undefined, signal);
  return result.rooms;
}

export async function createPracticeRoom(hostName: string, limit: number): Promise<string> {
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((n) => n.toString(16).padStart(2, "0")).join("");
  const result = await request({ op: "create", key, hostName, limit });
  sessionStorage.setItem(`rave-room-host:${result.code}`, key);
  return result.code;
}

export async function publishPracticeRoom(code: string, occupied: number, status: "open" | "playing" | "closed", signal?: AbortSignal): Promise<"open" | "playing" | "closed" | undefined> {
  const key = sessionStorage.getItem(`rave-room-host:${code}`);
  if (!key) return; // Older, unlisted invite rooms remain playable.
  return (await request({ op: "update", key, code, occupied, status }, signal)).status;
}

export async function touchPracticeRoom(code: string): Promise<void> {
  const key = sessionStorage.getItem(`rave-room-host:${code}`);
  if (key) await request({ op: "activity", key, code });
}
