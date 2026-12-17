// Client-side helpers for the partner pages. The pages are static shells;
// functions/_middleware.js checks the sign-in and returns only the projects
// the signed-in partner can see.
// type 'page' is an interactive page (a folder in storage, opened in place, never downloadable);
// type 'file' is a single file that can be opened or downloaded. folder groups items on the page.
export type PartnerItem = { title: string; path: string; kind?: string; updated?: string; description?: string; folder?: string; type?: 'file' | 'page'; size?: number | null };
export type PartnerProject = { slug: string; name: string; location?: string; summary?: string; items: PartnerItem[] };
export type PartnerData = { email: string; manager?: boolean; projects: PartnerProject[] };

export async function loadPartnerData(): Promise<PartnerData | null> {
  try {
    const res = await fetch('/partners/api/projects', { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

export function formatDate(iso?: string) {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

export function showSession(email: string) {
  document.querySelectorAll<HTMLElement>('[data-partner-email]').forEach((n) => { n.textContent = email; });
  document.querySelectorAll<HTMLElement>('[data-partner-session]').forEach((n) => { n.hidden = false; });
}
