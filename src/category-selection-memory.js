const MANUAL_KEY = 'weekly-time-budget:last-manual-category';

export function lastManualCategory() {
  try { return localStorage.getItem(MANUAL_KEY) || ''; }
  catch { return ''; }
}

export function rememberManualCategory(categoryId) {
  try { localStorage.setItem(MANUAL_KEY, categoryId); }
  catch { /* The record itself is already saved. */ }
}
